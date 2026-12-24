//! IMAP/POP3/SMTP transport in Rust. TLS is always required before credentials.
use super::*;
use serde::{Deserialize,Serialize};
use std::{io::{Read,Write,BufRead,BufReader},net::{TcpStream,ToSocketAddrs}};
use base64::{engine::general_purpose::{STANDARD,URL_SAFE_NO_PAD},Engine};
pub(super) const MESSAGE_LIMIT:usize=12*1024*1024;
#[derive(Clone,Deserialize,Serialize)]
#[serde(rename_all="camelCase")]
pub(super) struct Config{
    pub protocol:String,pub email:String,pub host:String,pub port:u16,pub secure:bool,
    #[serde(skip_serializing)]pub password:String,
    #[serde(default)]pub smtp_host:String,#[serde(default)]pub smtp_port:u16,#[serde(default)]pub smtp_secure:bool,
}
pub(super) fn config(value:&Value)->Result<Config>{
    let host=|key:&str,required:bool|->Result<String>{let host=value[key].as_str().unwrap_or_default().trim();if (!required&&host.is_empty())||!host.is_empty()&&host.len()<=254&&!host.chars().any(|c|c.is_whitespace()||c.is_control()||"/@:#?\\".contains(c)){Ok(host.to_owned())}else{Err("메일 서버에는 호스트 이름만 입력하세요.".into())}};
    let port=|key:&str|->Result<u16>{value[key].as_u64().or_else(||value[key].as_str()?.parse().ok()).filter(|value|*value>0&&*value<=65535).map(|value|value as u16).ok_or("메일 포트를 확인하세요.".into())};
    let protocol=value["protocol"].as_str().filter(|value|["imap","pop3"].contains(value)).ok_or("IMAP 또는 POP3를 선택하세요.")?;
    let email=value["email"].as_str().unwrap_or_default().trim();if email.len()>254||!email.contains('@')||email.chars().any(|c|c.is_whitespace()||c.is_control())||email.parse::<lettre::Address>().is_err(){return Err("이메일 주소를 확인하세요.".into());}
    let password=value["password"].as_str().filter(|value|!value.is_empty()&&value.len()<=4096&&!value.contains(['\r','\n','\0'])).ok_or("비밀번호를 확인하세요.")?;
    let smtp=host("smtpHost",false)?;
    Ok(Config{protocol:protocol.into(),email:email.into(),host:host("host",true)?,port:port("port")?,secure:value["secure"]!=false,password:password.into(),smtp_port:if smtp.is_empty(){0}else{port("smtpPort")?},smtp_host:smtp,smtp_secure:value["smtpSecure"]==true})
}
fn failure()->String{"메일 서버 연결·인증에 실패했습니다. 서버 주소·포트, 인증서와 앱 비밀번호를 확인하세요.".into()}
fn socket(host:&str,port:u16)->Result<TcpStream>{let addresses=(host,port).to_socket_addrs().map_err(|_|failure())?;for address in addresses.take(4){if let Ok(socket)=TcpStream::connect_timeout(&address,Duration::from_secs(5)){socket.set_read_timeout(Some(Duration::from_secs(20))).map_err(|_|failure())?;socket.set_write_timeout(Some(Duration::from_secs(20))).map_err(|_|failure())?;return Ok(socket);}}Err(failure())}
fn tls()->Result<native_tls::TlsConnector>{native_tls::TlsConnector::builder().min_protocol_version(Some(native_tls::Protocol::Tlsv12)).build().map_err(|_|failure())}
type Imap=imap::Session<native_tls::TlsStream<TcpStream>>;
fn imap(config:&Config)->Result<Imap>{
    let socket=socket(&config.host,config.port)?;let tls=tls()?;
    let mut client=if config.secure{let stream=tls.connect(&config.host,socket).map_err(|_|failure())?;let mut client=imap::Client::new(stream);client.read_greeting().map_err(|_|failure())?;client}else{let mut client=imap::Client::new(socket);client.read_greeting().map_err(|_|failure())?;client.secure(&config.host,&tls).map_err(|_|failure())?};
    client.debug=false;client.login(&config.email,&config.password).map_err(|_|failure())
}
fn folder_decode(value:&str)->String{
    let mut result=String::new();let mut rest=value;while let Some(index)=rest.find('&'){result.push_str(&rest[..index]);rest=&rest[index+1..];let Some(end)=rest.find('-')else{result.push('&');result.push_str(rest);return result;};let part=&rest[..end];if part.is_empty(){result.push('&');}else{let mut encoded=part.replace(',',"/");while encoded.len()%4!=0{encoded.push('=');}if let Ok(bytes)=STANDARD.decode(encoded){let units=bytes.chunks_exact(2).map(|bytes|u16::from_be_bytes([bytes[0],bytes[1]])).collect::<Vec<_>>();result.push_str(&String::from_utf16_lossy(&units));}else{result.push_str(part);}}rest=&rest[end+1..];}result.push_str(rest);result
}
fn folder_encode(value:&str)->String{
    let mut result=String::new();let mut pending=String::new();let flush=|pending:&mut String,result:&mut String|{if !pending.is_empty(){let bytes=pending.encode_utf16().flat_map(|unit|unit.to_be_bytes()).collect::<Vec<_>>();result.push('&');result.push_str(STANDARD.encode(bytes).trim_end_matches('=').replace('/',",").as_str());result.push('-');pending.clear();}};
    for c in value.chars(){if (' '..='~').contains(&c){flush(&mut pending,&mut result);if c=='&'{result.push_str("&-");}else{result.push(c);}}else{pending.push(c);}}flush(&mut pending,&mut result);result
}
fn parse(bytes:&[u8])->Result<Value>{
    use mailparse::MailHeaderMap;
    if bytes.len()>MESSAGE_LIMIT{return Err("메일 본문 크기가 수신 한도를 초과했습니다.".into());}
    let parsed=mailparse::parse_mail(bytes).map_err(|_|"메일 본문 형식을 확인하세요.")?;let mut plain=Vec::new();let mut html=Vec::new();let mut attachments=Vec::new();let mut images=std::collections::HashMap::new();
    fn walk(mail:&mailparse::ParsedMail<'_>,plain:&mut Vec<String>,html:&mut Vec<String>,attachments:&mut Vec<Value>,images:&mut std::collections::HashMap<String,String>)->Result<()>{
        if let Some(id)=mail.headers.get_first_value("Content-ID") {
            if mail.ctype.mimetype.starts_with("image/") && images.len()<20 {
                let bytes=mail.get_body_raw().map_err(|_|"메일 이미지를 읽을 수 없습니다.")?;
                if images.values().map(String::len).sum::<usize>()+bytes.len()*4/3<=4*1024*1024 {
                    if let Some(data)=super::mail_content::raster_data(&mail.ctype.mimetype,&bytes) {
                        images.insert(id.trim().trim_matches(['<','>']).to_owned(),data);
                        return Ok(());
                    }
                }
            }
        }
        let disposition=mail.get_content_disposition();let filename=disposition.params.get("filename").or_else(||mail.ctype.params.get("name"));
        if filename.is_some()||disposition.disposition==mailparse::DispositionType::Attachment{let size=mail.get_body_raw().map_err(|_|"첨부 정보를 읽을 수 없습니다.")?.len();attachments.push(json!({"name":filename.map(|s|s.chars().take(255).collect::<String>()).unwrap_or_else(||"첨부파일".into()),"size":size}));return Ok(());}
        if !mail.subparts.is_empty(){for part in &mail.subparts{walk(part,plain,html,attachments,images)?;}return Ok(());}
        if mail.ctype.mimetype=="text/plain"{plain.push(mail.get_body().map_err(|_|"메일 텍스트를 읽을 수 없습니다.")?);}else if mail.ctype.mimetype=="text/html"{html.push(mail.get_body().map_err(|_|"메일 HTML을 읽을 수 없습니다.")?);}Ok(())
    }
    walk(&parsed,&mut plain,&mut html,&mut attachments,&mut images)?;
    let content=super::mail_content::render(&html.join("\n"),&images);
    let text=if !plain.is_empty(){plain.join("\n")}else{let mut output=String::new();let mut tag=false;for c in html.join("\n").chars(){if c=='<'{tag=true;output.push(' ');}else if c=='>'{tag=false;}else if !tag{output.push(c);}}output.replace("&nbsp;"," ").replace("&lt;","<").replace("&gt;",">").replace("&amp;","&")};
    let date=parsed.headers.get_first_value("Date").and_then(|value|mailparse::dateparse(&value).ok()).and_then(|seconds|chrono::DateTime::<chrono::Utc>::from_timestamp(seconds,0)).map(|date|date.to_rfc3339()).unwrap_or_default();
    Ok(json!({"subject":parsed.headers.get_first_value("Subject").unwrap_or_else(||"(제목 없음)".into()).chars().take(1000).collect::<String>(),"from":parsed.headers.get_first_value("From").unwrap_or_else(||"보낸 사람 없음".into()),"to":parsed.headers.get_first_value("To").unwrap_or_default(),"date":date,"text":if text.trim().is_empty(){"텍스트 본문이 없는 메일입니다.".into()}else{text.chars().take(300000).collect::<String>()},"attachments":attachments,"content":content,"bodyFormat":2}))
}
struct Pop<S:Read+Write>{input:BufReader<S>}
impl<S:Read+Write> Pop<S>{
    fn line(&mut self)->Result<Vec<u8>>{let mut line=Vec::new();let count=self.input.by_ref().take((MESSAGE_LIMIT+1)as u64).read_until(b'\n',&mut line).map_err(|_|failure())?;if count==0||line.len()>MESSAGE_LIMIT||!line.ends_with(b"\r\n"){return Err(failure());}line.truncate(line.len()-2);Ok(line)}
    fn reply(&mut self,multi:bool)->Result<Vec<u8>>{if !self.line()?.starts_with(b"+OK"){return Err(failure());}if !multi{return Ok(Vec::new());}let mut result=Vec::new();loop{let line=self.line()?;if line==b"."{break;}let line=if line.starts_with(b".."){&line[1..]}else{&line[..]};if result.len()+line.len()+2>MESSAGE_LIMIT{return Err("메일 크기가 수신 한도를 초과했습니다.".into());}result.extend_from_slice(line);result.extend_from_slice(b"\r\n");}Ok(result)}
    fn command(&mut self,value:&str,multi:bool)->Result<Vec<u8>>{if value.contains(['\r','\n','\0']){return Err("잘못된 메일 명령입니다.".into());}self.input.get_mut().write_all(format!("{value}\r\n").as_bytes()).and_then(|_|self.input.get_mut().flush()).map_err(|_|failure())?;self.reply(multi)}
}
fn pop(config:&Config)->Result<Pop<native_tls::TlsStream<TcpStream>>>{
    let socket=socket(&config.host,config.port)?;let tls=tls()?;
    let mut client=if config.secure{let stream=tls.connect(&config.host,socket).map_err(|_|failure())?;let mut client=Pop{input:BufReader::new(stream)};client.reply(false)?;client}else{let mut plain=Pop{input:BufReader::new(socket)};plain.reply(false)?;plain.command("STLS",false)?;if !plain.input.buffer().is_empty(){return Err("POP3 암호화 전환 응답을 확인하세요.".into());}let stream=tls.connect(&config.host,plain.input.into_inner()).map_err(|_|failure())?;Pop{input:BufReader::new(stream)}};
    client.command(&format!("USER {}",config.email),false)?;client.command(&format!("PASS {}",config.password),false)?;Ok(client)
}
fn smtp(config:&Config)->Result<lettre::SmtpTransport>{
    use lettre::transport::smtp::authentication::Credentials;
    if config.smtp_host.is_empty(){return Err("SMTP 발송 서버를 먼저 설정하세요.".into());}
    let transport=if config.smtp_secure{lettre::SmtpTransport::relay(&config.smtp_host)}else{lettre::SmtpTransport::starttls_relay(&config.smtp_host)}.map_err(|_|failure())?;
    Ok(transport.port(config.smtp_port).timeout(Some(Duration::from_secs(20))).credentials(Credentials::new(config.email.clone(),config.password.clone())).build())
}
pub(super) fn test(config:&Config)->Result<Vec<String>>{
    let checks=if config.protocol=="imap"{let mut session=imap(config)?;session.list(None,Some("INBOX")).map_err(|_|failure())?;let _=session.logout();vec!["IMAP 연결과 로그인 확인".to_owned()]}else{let mut session=pop(config)?;session.command("STAT",false)?;let _=session.command("QUIT",false);vec!["POP3 연결과 로그인 확인".to_owned()]};
    let mut checks=checks;if !config.smtp_host.is_empty(){smtp(config)?.test_connection().map_err(|_|failure())?;checks.push("SMTP 발송 서버 연결 확인".into());}Ok(checks)
}
pub(super) fn sync(config:&Config,account:&Value,folder:&str)->Result<Value>{
    let old=account["messages"].as_array().cloned().unwrap_or_default();
    if config.protocol=="pop3"{let mut session=pop(config)?;let uidl=session.command("UIDL",true)?;let sizes=session.command("LIST",true)?;let sizes=String::from_utf8_lossy(&sizes).lines().filter_map(|line|line.split_once(' ').map(|(id,size)|(id.to_owned(),size.trim().parse::<usize>().unwrap_or(usize::MAX)))).collect::<std::collections::HashMap<_,_>>();let rows=String::from_utf8_lossy(&uidl).lines().filter_map(|line|line.split_once(' ').map(|(id,uid)|(id.to_owned(),uid.trim().to_owned()))).collect::<Vec<_>>();let mut messages=Vec::new();
        for(number,uid)in rows.into_iter().rev().take(100){if !number.bytes().all(|b|b.is_ascii_digit())||uid.len()>512{continue;}let id=format!("pop:{uid}");if let Some(previous)=old.iter().find(|row|row["id"]==id){
                let mut row=previous.clone();
                if row["bodyFormat"]!=2 && sizes.get(&number).copied().unwrap_or(usize::MAX)<=MESSAGE_LIMIT {
                    if let Ok(body)=session.command(&format!("RETR {number}"),true).and_then(|bytes|parse(&bytes)) {
                        for(key,value)in body.as_object().unwrap(){row[key]=value.clone();}
                    }
                }
                messages.push(row);continue;
            }
            let mut message=if sizes.get(&number).copied().unwrap_or(usize::MAX)>MESSAGE_LIMIT{json!({"subject":"용량이 큰 메일","text":"12 MiB를 초과하는 메일은 본문을 가져오지 않습니다.","from":config.email,"date":""})}else{parse(&session.command(&format!("RETR {number}"),true)?)?};
            message["id"]=json!(id);message["uid"]=json!(uid);message["folder"]=json!("INBOX");message["read"]=json!(false);message["star"]=json!(false);messages.push(message);
        }let _=session.command("QUIT",false);return Ok(json!({"folders":[{"path":"INBOX","name":"받은 편지함"}],"messages":messages,"retain":true,"downloadedFolders":["INBOX"]}));
    }
    let mut session=imap(config)?;let folders=session.list(None,Some("*")).map_err(|_|failure())?.iter().filter(|name|!name.attributes().contains(&imap::types::NameAttribute::NoSelect)).take(200).map(|name|{let path=folder_decode(name.name());let special=name.attributes().iter().find_map(|attribute|if let imap::types::NameAttribute::Custom(value)=attribute{let lower=value.to_lowercase();["\\sent","\\drafts","\\trash","\\junk","\\archive"].contains(&lower.as_str()).then_some(value.to_string())}else{None});json!({"path":path,"name":path.rsplit(name.delimiter().unwrap_or("/")).next().unwrap_or(&path),"specialUse":special})}).collect::<Vec<_>>();
    let targets=if folder=="*"{folders.iter().filter_map(|row|row["path"].as_str().map(str::to_owned)).collect::<Vec<_>>()}else{vec![folder.to_owned()]};let mut messages=Vec::new();
    for target in &targets{
        let mailbox=session.select(folder_encode(target)).map_err(|_|failure())?;let validity=mailbox.uid_validity.ok_or("메일함 식별자를 확인할 수 없습니다.")?.to_string();if mailbox.exists==0{continue;}
        let pending = old.iter().filter(|row| row["folder"].as_str() == Some(target.as_str())
            && row["validity"] == validity && row["pendingRead"] == true)
            .filter_map(|row| row["uid"].as_u64().filter(|uid| (1..=u32::MAX as u64).contains(uid)))
            .map(|uid| uid.to_string()).collect::<Vec<_>>();
        for uids in pending.chunks(100) {
            session.uid_store(uids.join(","), "+FLAGS.SILENT (\\Seen)").map_err(|_| failure())?;
        }

        let fetched=session.fetch(format!("{}:*",mailbox.exists.saturating_sub(99).max(1)),"(UID FLAGS RFC822.SIZE BODY.PEEK[HEADER]<0.65536>)").map_err(|_|failure())?;
        let mut batch=Vec::new();for item in fetched.iter(){let Some(uid)=item.uid else{continue;};let id=format!("{}:{validity}:{uid}",URL_SAFE_NO_PAD.encode(target));let previous=old.iter().find(|row|row["id"]==id);let mut row=previous.cloned().unwrap_or_else(||json!({}));let header=parse(item.header().unwrap_or_default()).unwrap_or_else(|_|json!({"subject":"(제목 없음)","from":"","date":""}));for key in ["subject","from","to","date"]{row[key]=header[key].clone();}row["id"]=json!(id);row["uid"]=json!(uid);row["validity"]=json!(validity);row["folder"]=json!(target);row["size"]=json!(item.size.unwrap_or(0));row["read"]=json!(row["pendingRead"]==true||item.flags().contains(&imap::types::Flag::Seen));row["star"]=if row["pendingStar"].is_boolean(){row["pendingStar"].clone()}else{json!(item.flags().contains(&imap::types::Flag::Flagged))};batch.push(row);}drop(fetched);
        for mut row in batch{
            let uid=row["uid"].as_u64().unwrap().to_string();
            row.as_object_mut().unwrap().remove("pendingRead");
            if row["pendingStar"].is_boolean(){session.uid_store(&uid,if row["pendingStar"]==true{"+FLAGS.SILENT (\\Flagged)"}else{"-FLAGS.SILENT (\\Flagged)"}).map_err(|_|failure())?;row.as_object_mut().unwrap().remove("pendingStar");}
            if !row["text"].is_string()||row["bodyFormat"]!=2{if row["size"].as_u64().unwrap_or(0)>MESSAGE_LIMIT as u64{row["text"]=json!("이 메일은 용량이 커 본문을 저장하지 못했습니다. 서버 메일함에서 확인하세요.");}else{let body=session.uid_fetch(&uid,format!("BODY.PEEK[]<0.{}>",MESSAGE_LIMIT+1)).map_err(|_|failure())?;let source=body.iter().next().and_then(|row|row.body()).ok_or("메일이 이동되었거나 삭제됐습니다.")?;let parsed=parse(source)?;for(key,value)in parsed.as_object().unwrap(){row[key]=value.clone();}}}messages.push(row);
        }
    }
    let _=session.logout();Ok(json!({"folders":folders,"messages":messages,"downloadedFolders":targets,"retain":false}))
}
pub(super) fn read_message(config: &Config, row: &Value) -> Result<Value> {
    let folder = row["folder"].as_str().ok_or("메일함을 확인하세요.")?;
    let uid = row["uid"].as_u64().filter(|uid| (1..=u32::MAX as u64).contains(uid))
        .ok_or("메일 식별자를 확인하세요.")?.to_string();
    if config.protocol != "imap" || row["size"].as_u64().unwrap_or(0) > MESSAGE_LIMIT as u64 {
        return Err("이 메일의 본문을 가져올 수 없습니다.".into());
    }
    let mut session = imap(config)?;
    let inbox = session.select(folder_encode(folder)).map_err(|_| failure())?;
    let validity = inbox.uid_validity.ok_or("메일함 식별자를 확인할 수 없습니다.")?.to_string();
    if row["validity"] != validity {
        return Err("메일함이 변경됐습니다. 새로고침하세요.".into());
    }
    let fetched = session.uid_fetch(&uid, format!("BODY.PEEK[]<0.{}>", MESSAGE_LIMIT + 1))
        .map_err(|_| failure())?;
    let body = fetched.iter().next().and_then(|entry| entry.body())
        .ok_or("메일이 이동되었거나 삭제됐습니다.")?;
    let mut result = parse(body)?;
    drop(fetched);
    result["pendingRead"] = json!(session.uid_store(&uid, "+FLAGS.SILENT (\\Seen)").is_err());
    let _ = session.logout();
    Ok(result)
}
pub(super) fn mark_read(config:&Config,messages:&[Value])->Result<()>{
    if config.protocol!="imap"||messages.is_empty(){return Ok(());}let mut session=imap(config)?;let mut folders=std::collections::BTreeMap::<String,Vec<&Value>>::new();for row in messages{let folder=row["folder"].as_str().ok_or("메일함을 확인하세요.")?;folders.entry(folder.to_owned()).or_default().push(row);}
    for(folder,rows)in folders{let mailbox=session.select(folder_encode(&folder)).map_err(|_|failure())?;let validity=mailbox.uid_validity.ok_or("메일함 식별자를 확인하세요.")?.to_string();if rows.iter().any(|row|row["validity"]!=validity){return Err("메일함이 변경됐습니다. 새로고침하세요.".into());}let ids=rows.iter().map(|row|row["uid"].as_u64().filter(|uid|*uid>0&&*uid<=u32::MAX as u64).map(|uid|uid.to_string()).ok_or("메일 식별자를 확인하세요.")).collect::<std::result::Result<Vec<_>,_>>()?.join(",");session.uid_store(ids,"+FLAGS.SILENT (\\Seen)").map_err(|_|failure())?;}
    let _=session.logout();Ok(())
}
pub(super) fn send(config:&Config,input:&Value,attachments:Vec<(String,Vec<u8>)>)->Result<()>{
    use lettre::{message::{header::ContentType,Mailbox,Mailboxes,MultiPart,SinglePart,Attachment},Message,Transport};
    let recipients=input["to"].as_str().filter(|value|!value.contains(['\r','\n','\0'])).ok_or("받는 사람을 확인하세요.")?.parse::<Mailboxes>().map_err(|_|"받는 사람을 확인하세요.")?;
    let subject=input["subject"].as_str().filter(|value|value.chars().count()<=1000&&!value.contains(['\r','\n','\0'])).ok_or("메일 제목을 확인하세요.")?;let text=input["text"].as_str().filter(|value|value.chars().count()<=300000).ok_or("메일 본문을 확인하세요.")?;
    let mut builder=Message::builder().from(config.email.parse::<Mailbox>().map_err(|_|"발신 주소를 확인하세요.")?).subject(subject);for recipient in recipients{builder=builder.to(recipient);}
    let mut body=MultiPart::mixed().singlepart(SinglePart::plain(text.to_owned()));for(name,bytes)in attachments{body=body.singlepart(Attachment::new(name).body(bytes,ContentType::parse("application/octet-stream").map_err(|_|"첨부 형식을 확인하세요.")?));}
    let message=builder.multipart(body).map_err(|_|"메일 메시지를 만들 수 없습니다.")?;smtp(config)?.send(&message).map_err(|_|"메일 발송에 실패했습니다. SMTP 설정과 인증서를 확인하세요.")?;Ok(())
}


#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn mime_keeps_html_activation_links_and_named_cid_images() {
        let image=STANDARD.encode(b"\x89PNG\r\n\x1a\nfixture");
        let raw=format!("From: Test <mail@example.test>\r\nSubject: Activation\r\nMIME-Version: 1.0\r\nContent-Type: multipart/related; boundary=parts\r\n\r\n--parts\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Hello <a href=\"https://example.test/activate?k=fixture\">Activate</a><img src=\"cid:logo\"></p>\r\n--parts\r\nContent-Type: image/png; name=logo.png\r\nContent-Disposition: inline; filename=logo.png\r\nContent-ID: <logo>\r\nContent-Transfer-Encoding: base64\r\n\r\n{image}\r\n--parts--\r\n");
        let message=parse(raw.as_bytes()).unwrap();
        assert_eq!(message["bodyFormat"],2);
        let content=message["content"].to_string();
        assert!(content.contains("https://example.test/activate?k=fixture"));
        assert!(content.contains("data:image/png;base64,"));
        assert_eq!(message["attachments"].as_array().unwrap().len(),0);
    }
    #[test]
    fn plain_mail_remains_available_for_automatic_link_detection() {
        let message=parse(b"Content-Type: text/plain; charset=utf-8\r\n\r\nOpen https://example.test/activate?code=fixture").unwrap();
        assert!(message["text"].as_str().unwrap().contains("https://example.test/activate?code=fixture"));
        assert!(message["content"].as_array().unwrap().is_empty());
    }
}
