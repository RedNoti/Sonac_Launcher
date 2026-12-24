//! Account-scoped mail cache and composition; credentials never enter UI state.
use super::*;
use super::mail_transport as transport;
use std::{collections::HashMap,path::{Path,PathBuf},time::SystemTime};
use tauri::{Manager,ipc::Channel};
use tauri_plugin_dialog::DialogExt;
#[derive(Default)]
pub struct MailState{operation:Mutex<()>,tickets:Mutex<HashMap<String,Ticket>>,attachments:Mutex<HashMap<String,Attachment>>}
struct Ticket{owner:String,config:transport::Config,expires:std::time::Instant}
#[derive(Clone)]struct Attachment{owner:String,account:String,id:String,name:String,size:u64,local:Option<PathBuf>,modified:Option<SystemTime>,remote:Option<String>,url:Option<String>}
struct Context{owner:String,file:PathBuf}
async fn context(app:&AppHandle,state:&NasState)->Result<Context>{
    use sha2::{Digest,Sha256};let current=state.current.lock().await;
    let binding=if let Some(session)=current.as_ref(){json!([session.provider,session.profile_url,session.user])}else{let data=app_settings(app,state).await?;let features=data["usageFeatures"].as_array().cloned().unwrap_or_default();if data["usageMode"]!="mail"&&!features.iter().any(|feature|feature=="mail"){return Err("사용할 기능에서 메일을 선택하세요.".into());}json!(["mail","local://mail","local"])};
    let owner=format!("{:x}",Sha256::digest(binding.to_string().as_bytes()));let file=app.path().app_config_dir().map_err(|e|e.to_string())?.join("mail").join(format!("{owner}.json"));Ok(Context{owner,file})
}
fn load(context:&Context,app:&AppHandle)->Result<Value>{
    use std::io::Read;
    let source=if context.file.exists(){context.file.clone()}else{app.path().config_dir().map_err(|e|e.to_string())?.join("sonac launcher/mail").join(context.file.file_name().unwrap())};
    let file=match std::fs::File::open(source){Ok(file)=>file,Err(error)if error.kind()==std::io::ErrorKind::NotFound=>return Ok(json!({"accounts":[]})),Err(_)=>return Err("저장된 메일 정보를 읽을 수 없습니다.".into())};
    let mut bytes=Vec::new();file.take(64*1024*1024+1).read_to_end(&mut bytes).map_err(|_|"메일 캐시를 읽을 수 없습니다.")?;if bytes.len()>64*1024*1024{return Err("메일 캐시가 너무 큽니다.".into());}let mut data:Value=serde_json::from_slice(&bytes).map_err(|_|"메일 캐시 형식을 확인하세요.")?;
    let accounts=data["accounts"].as_array_mut().filter(|rows|rows.len()<=10).ok_or("메일 계정 정보를 확인하세요.")?;
    for account in accounts{account.as_object_mut().ok_or("메일 계정을 확인하세요.")?.remove("secret");}Ok(data)
}
fn save(context:&Context,data:&Value)->Result<()>{
    use std::io::Write;let folder=context.file.parent().ok_or("메일 저장 폴더를 확인하세요.")?;std::fs::create_dir_all(folder).map_err(|_|"메일 저장 폴더를 만들 수 없습니다.")?;
    #[cfg(unix)]{use std::os::unix::fs::PermissionsExt;std::fs::set_permissions(folder,std::fs::Permissions::from_mode(0o700)).map_err(|_|"메일 폴더 권한을 설정할 수 없습니다.")?;}
    let mut file=tempfile::NamedTempFile::new_in(folder).map_err(|_|"메일 캐시를 저장할 수 없습니다.")?;serde_json::to_writer(&mut file,data).map_err(|_|"메일 캐시를 저장할 수 없습니다.")?;file.flush().and_then(|_|file.as_file().sync_all()).map_err(|_|"메일 캐시를 저장할 수 없습니다.")?;if file.as_file().metadata().map_err(|_|"메일 캐시 크기를 확인할 수 없습니다.")?.len()>64*1024*1024{return Err("메일 캐시가 저장 한도(64 MiB)를 초과해 기존 메일을 보존했습니다.".into());}file.persist(&context.file).map_err(|_|"메일 캐시 저장을 마칠 수 없습니다.")?;Ok(())
}
fn account_index(data:&Value,id:&str)->Result<usize>{data["accounts"].as_array().and_then(|rows|rows.iter().position(|row|row["id"]==id)).ok_or("메일 계정을 다시 선택하세요.".into())}
fn view(data:&Value,id:Option<&str>)->Value{
    let accounts=data["accounts"].as_array().cloned().unwrap_or_default();let selected=id.and_then(|id|accounts.iter().find(|row|row["id"]==id)).or_else(||accounts.first());
    let public=accounts.iter().map(|account|{let mut value=account.clone();let messages=value.as_object_mut().unwrap().remove("messages").unwrap_or(json!([]));value.as_object_mut().unwrap().remove("credentialId");value.as_object_mut().unwrap().remove("password");value.as_object_mut().unwrap().remove("secret");value["loggedOut"]=json!(!account["credentialId"].is_string());value["count"]=json!(messages.as_array().map_or(0,|rows|rows.iter().filter(|row|row["read"]!=true&&row["bucket"].is_null()&&row["folder"]=="INBOX").count()));value}).collect::<Vec<_>>();
    let messages=selected.and_then(|row|row["messages"].as_array()).map(|rows|rows.iter().map(|row|{let mut value=row.clone();value.as_object_mut().unwrap().remove("text");value.as_object_mut().unwrap().remove("content");value["cachedBody"]=json!(row["text"].is_string());value["snippet"]=json!(row["text"].as_str().unwrap_or_default().split_whitespace().collect::<Vec<_>>().join(" ").chars().take(120).collect::<String>());value}).collect::<Vec<_>>()).unwrap_or_default();
    json!({"accounts":public,"selected":selected.map(|row|row["id"].clone()),"folders":selected.map(|row|row["folders"].clone()).unwrap_or(json!([])),"messages":messages})
}
fn config(account:&Value)->Result<transport::Config>{let id=account["credentialId"].as_str().ok_or("메일 계정에 다시 로그인하세요.")?;let password=credentials::account_read(id)?.ok_or("메일 계정에 다시 로그인하세요.")?;let mut input=account.clone();input["password"]=json!(password);transport::config(&input)}
fn tokens(value:&Value)->Result<Vec<String>>{let rows=value.as_array().ok_or("첨부파일 목록을 확인하세요.")?;if rows.len()>100{return Err("첨부파일은 최대 100개까지 가능합니다.".into());}let mut result=Vec::new();for row in rows{let id=row.as_str().ok_or("첨부파일 ID를 확인하세요.")?;if result.iter().any(|value|value==id){return Err("첨부파일이 중복됐습니다.".into());}result.push(id.to_owned());}Ok(result)}
async fn attachments(state:&NasState,context:&Context,account:&str,ids:&[String])->Result<Vec<Attachment>>{let guard=state.mail.attachments.lock().await;ids.iter().map(|id|guard.get(id).filter(|file|file.owner==context.owner&&file.account==account).cloned().ok_or("첨부파일을 다시 선택하세요.".into())).collect()}
async fn prepare(state:&NasState,context:&Context,account:&str,mut file:Attachment,ids:&[String],updates:&Channel<Value>)->Result<Value>{
    let current=attachments(state,context,account,ids).await?;if current.len()>=100{return Err("첨부파일은 최대 100개까지 가능합니다.".into());}let total=current.iter().filter(|file|file.url.is_none()).map(|file|file.size).sum::<u64>();
    if total.saturating_add(file.size)>=15_000_000{
        let session=connection(state).await.map_err(|_|"메일 단독 모드에서는 총 15MB 미만만 첨부할 수 있습니다. 대용량 첨부는 NAS 연결이 필요합니다.")?;
        if !session.remote_writes.load(Ordering::Relaxed){return Err("대용량 첨부에는 NAS 쓰기 권한이 필요합니다.".into());}
        if file.remote.is_none(){let local=file.local.as_ref().ok_or("첨부 파일을 확인하세요.")?;let name=format!("{}-{}",uuid::Uuid::new_v4(),file.name);session.upload_file("/home",local,&name,false,updates,0).await?;file.remote=Some(format!("/home/{name}"));}
        let endpoint=files::discover(&session,"SYNO.FileStation.Sharing").await?;let data=session.request(&endpoint,"create",&[("path",&json!(file.remote.as_ref().unwrap()).to_string())]).await?;let link=data["links"][0]["url"].as_str().or_else(||data["url"].as_str()).ok_or("NAS 공유 링크를 만들 수 없습니다.")?;let url=Url::parse(link).map_err(|_|"NAS 공유 링크를 확인하세요.")?;if !["http","https"].contains(&url.scheme())||!url.username().is_empty()||url.password().is_some(){return Err("NAS 공유 링크를 확인하세요.".into());}file.url=Some(url.to_string());
    }
    let public=json!({"id":file.id,"name":file.name,"size":file.size,"kind":if file.url.is_some(){"link"}else{"file"},"url":file.url});state.mail.attachments.lock().await.insert(file.id.clone(),file);Ok(public)
}
#[tauri::command]
pub async fn mail_action(app:AppHandle,state:State<'_,NasState>,action:String,input:Value,updates:Channel<Value>)->Result<Value>{
    let _guard=state.mail.operation.lock().await;let context=context(&app,&state).await?;let mut data=load(&context,&app)?;let id=input["id"].as_str();
    match action.as_str(){
        "reviewLink"|"openLink"=>{
            let review=super::mail_content::review_link(input["url"].as_str().unwrap_or_default())?;
            if action=="reviewLink"{return Ok(review);}
            if review["known"]!=true && input["confirmed"]!=true{return Err("접속 주소를 확인한 뒤 접속하기를 눌러 주세요.".into());}
            use tauri_plugin_opener::OpenerExt;
            app.opener().open_url(review["url"].as_str().unwrap(),None::<&str>).map_err(|_|"메일 링크를 브라우저에서 열 수 없습니다.")?;
            return Ok(Value::Null);
        },
        "state"=>return Ok(view(&data,id)),
        "test"=>{
            let config=transport::config(&input)?;let selected=config.clone();let checks=tauri::async_runtime::spawn_blocking(move||transport::test(&selected)).await.map_err(|_|"메일 서버에 연결할 수 없습니다.")??;let ticket=uuid::Uuid::new_v4().to_string();let mut guard=state.mail.tickets.lock().await;guard.retain(|_,ticket|ticket.expires>std::time::Instant::now());if guard.len()>=20{guard.clear();}guard.insert(ticket.clone(),Ticket{owner:context.owner,config,expires:std::time::Instant::now()+Duration::from_secs(300)});return Ok(json!({"ticket":ticket,"checks":checks}));
        },
        "add"=>{
            let ticket=input["ticket"].as_str().ok_or("메일 연결 확인을 다시 실행하세요.")?;let ticket=state.mail.tickets.lock().await.remove(ticket).filter(|ticket|ticket.owner==context.owner&&ticket.expires>std::time::Instant::now()).ok_or("메일 연결 확인을 다시 실행하세요.")?;
            let editing=input["editingId"].as_str();let index=editing.map(|id|account_index(&data,id)).transpose()?;let rows=data["accounts"].as_array_mut().unwrap();if index.is_none()&&rows.len()>=10{return Err("메일 계정은 최대 10개까지 추가할 수 있습니다.".into());}
            if rows.iter().enumerate().any(|(i,row)|Some(i)!=index&&row["email"]==ticket.config.email&&row["host"]==ticket.config.host&&row["protocol"]==ticket.config.protocol){return Err("이미 등록한 메일 계정입니다.".into());}
            let old=index.map(|i|rows[i].clone());let id=editing.map(str::to_owned).unwrap_or_else(||uuid::Uuid::new_v4().to_string());let credential=format!("mail:{}:{id}:{}",context.owner,uuid::Uuid::new_v4());credentials::account_store(&credential,&ticket.config.password)?;
            let mut value=serde_json::to_value(&ticket.config).map_err(|_|"메일 설정을 저장할 수 없습니다.")?;value["id"]=json!(id);value["credentialId"]=json!(credential);let same=old.as_ref().is_some_and(|old|old["email"]==value["email"]&&old["host"]==value["host"]&&old["protocol"]==value["protocol"]);
            for key in ["messages","folders","downloadedFolders"]{value[key]=if same{old.as_ref().unwrap()[key].clone()}else{json!([])};}
            if let Some(index)=index{rows[index]=value;}else{rows.push(value);}if let Err(error)=save(&context,&data){let _=credentials::account_remove(&credential);return Err(error);}if let Some(old)=old.and_then(|old|old["credentialId"].as_str().map(str::to_owned)){let _=credentials::account_remove(&old);}return Ok(view(&data,Some(&id)));
        },
        "logout"|"remove"=>{
            let id=id.ok_or("메일 계정을 선택하세요.")?;let erase=action=="remove"||input["erase"]==true;let mut credentials=Vec::new();
            for row in data["accounts"].as_array_mut().unwrap(){if id=="*"||row["id"]==id{if let Some(key)=row["credentialId"].as_str(){credentials.push(key.to_owned());}row.as_object_mut().unwrap().remove("credentialId");}}
            if erase{data["accounts"].as_array_mut().unwrap().retain(|row|id!="*"&&row["id"]!=id);}save(&context,&data)?;for key in credentials{let _=credentials::account_remove(&key);}state.mail.attachments.lock().await.retain(|_,file|file.owner!=context.owner||(id!="*"&&file.account!=id));state.mail.tickets.lock().await.retain(|_,ticket|ticket.owner!=context.owner);return Ok(view(&data,None));
        },_=>{}
    }
    let id=id.ok_or("메일 계정을 선택하세요.")?;let index=account_index(&data,id)?;
    match action.as_str(){
        "sync"=>{
            let folder=input["folder"].as_str().unwrap_or("INBOX");if folder.len()>1024||folder.contains(['\r','\n','\0']){return Err("메일함을 확인하세요.".into());}
            let config=config(&data["accounts"][index])?;let old=data["accounts"][index].clone();let folder=folder.to_owned();let result=tauri::async_runtime::spawn_blocking(move||transport::sync(&config,&old,&folder)).await.map_err(|_|"메일 동기화를 완료할 수 없습니다.")??;
            let account=&mut data["accounts"][index];let mut messages=account["messages"].as_array().cloned().unwrap_or_default();let targets=result["downloadedFolders"].as_array().cloned().unwrap_or_default();
            if result["retain"]!=true{messages.retain(|row|!targets.iter().any(|target|*target==row["folder"]));}
            for message in result["messages"].as_array().ok_or("메일 목록을 확인하세요.")?{if let Some(index)=messages.iter().position(|old|old["id"]==message["id"]){messages[index]=message.clone();}else{messages.push(message.clone());}}
            if messages.len()>1000{messages.drain(..messages.len()-1000);}account["messages"]=json!(messages);account["folders"]=result["folders"].clone();let mut downloaded=account["downloadedFolders"].as_array().cloned().unwrap_or_default();for target in targets{if !downloaded.contains(&target){downloaded.push(target);}}account["downloadedFolders"]=json!(downloaded);account["syncedAt"]=json!(chrono::Utc::now().timestamp_millis());save(&context,&data)?;Ok(view(&data,Some(id)))
        },
        "read"=>{
            let message = input["messageId"].as_str().ok_or("메일을 선택하세요.")?;
            let account = &mut data["accounts"][index];
            let position = account["messages"].as_array()
                .and_then(|rows| rows.iter().position(|row| row["id"] == message))
                .ok_or("메일을 다시 선택하세요.")?;
            let is_imap = account["protocol"] == "imap";
            let mut row = account["messages"][position].clone();
            if !row["text"].is_string() || (row["bodyFormat"] != 2 && is_imap && account["credentialId"].is_string()) {
                let cached = row.clone();
                let fetched = match config(account) {
                    Ok(config) => tauri::async_runtime::spawn_blocking(move || transport::read_message(&config, &cached))
                        .await.map_err(|_| "메일 본문을 읽을 수 없습니다.".to_owned()).and_then(|result| result),
                    Err(error) => Err(error),
                };
                let body = match fetched {
                    Ok(body) => body,
                    Err(_) if row["text"].is_string() => {
                        if is_imap && row["read"] != true { row["pendingRead"] = json!(true); }
                        json!({})
                    },
                    Err(error) => return Err(error),
                };
                for (key, value) in body.as_object().ok_or("메일 본문을 읽을 수 없습니다.")? {
                    row[key] = value.clone();
                }
                if row["pendingRead"] != true {
                    row.as_object_mut().unwrap().remove("pendingRead");
                }
            } else if row["read"] != true && is_imap {
                row["pendingRead"] = json!(true);
            }
            row["read"] = json!(true);
            account["messages"][position] = row.clone();
            save(&context, &data)?;
            Ok(row)
        },
        "messageAction"=>{
            let operation=input["action"].as_str().filter(|action|["read","star","unstar","archive","spam","trash","inbox"].contains(action)).ok_or("메일 작업을 확인하세요.")?;let ids=input["ids"].as_array().filter(|ids|ids.len()<=if operation=="read"{1000}else{100}).ok_or("선택한 메일 수를 확인하세요.")?;
            let account=&mut data["accounts"][index];let is_imap=account["protocol"]=="imap";let mut selected=Vec::new();
            for row in account["messages"].as_array_mut().ok_or("메일 목록을 확인하세요.")?{if !ids.iter().any(|id|*id==row["id"]){continue;}
                match operation{"read"=>{row["read"]=json!(true);if is_imap{row["pendingRead"]=json!(true);}},"star"|"unstar"=>{row["star"]=json!(operation=="star");if is_imap{row["pendingStar"]=row["star"].clone();}},"inbox"=>{row.as_object_mut().unwrap().remove("bucket");},value=>row["bucket"]=json!(value)}selected.push(row.clone());
            }save(&context,&data)?;
            let mut error=None;if operation=="read"&&is_imap{match config(&data["accounts"][index]){Ok(config)=>{let request=selected.clone();match tauri::async_runtime::spawn_blocking(move||transport::mark_read(&config,&request)).await{Ok(Ok(()))=>{for row in data["accounts"][index]["messages"].as_array_mut().unwrap(){if selected.iter().any(|selected|selected["id"]==row["id"]){row.as_object_mut().unwrap().remove("pendingRead");}}save(&context,&data)?;},Ok(Err(message))=>error=Some(message),Err(_)=>error=Some("읽음 상태를 서버에 반영하지 못했습니다.".into())}},Err(message)=>error=Some(message)}}
            let mut result=view(&data,Some(id));result["readSyncError"]=json!(error);Ok(result)
        },
        "attachRelease"=>{let ids=tokens(&input["tokens"])?;let records=attachments(&state,&context,id,&ids).await?;let mut guard=state.mail.attachments.lock().await;for file in records{guard.remove(&file.id);}Ok(Value::Null)},
        "attachPick"=>{
            let mut ids=tokens(&input["tokens"])?;attachments(&state,&context,id,&ids).await?;let picked=tauri::async_runtime::spawn_blocking({let app=app.clone();move||app.dialog().file().set_title("메일에 첨부할 파일 선택").blocking_pick_files()}).await.map_err(|_|"파일 선택창을 열 수 없습니다.")?;let Some(picked)=picked else{return Ok(json!({"files":[],"errors":[]}));};let mut files=Vec::new();let mut errors=Vec::new();
            for picked in picked{let path=picked.into_path().map_err(|_|"로컬 파일을 선택하세요.")?;let name=path.file_name().and_then(|s|s.to_str()).unwrap_or("첨부파일").to_owned();let result=async{let info=tokio::fs::symlink_metadata(&path).await.map_err(|_|"첨부 파일을 읽을 수 없습니다.")?;if !info.is_file(){return Err("일반 파일을 선택하세요.".into());}let file=Attachment{owner:context.owner.clone(),account:id.into(),id:uuid::Uuid::new_v4().to_string(),name:name.clone(),size:info.len(),modified:info.modified().ok(),local:Some(path),remote:None,url:None};prepare(&state,&context,id,file,&ids,&updates).await}.await;
                match result{Ok(file)=>{ids.push(file["id"].as_str().unwrap().to_owned());files.push(file);},Err(error)=>errors.push(format!("{name} · {error}"))}
            }Ok(json!({"files":files,"errors":errors}))
        },
        "attachNas"=>{
            let ids=tokens(&input["tokens"])?;let folder=input["folder"].as_str().ok_or("NAS 폴더를 선택하세요.")?;let filename=input["filename"].as_str().ok_or("NAS 파일을 선택하세요.")?;
            let entry=list_with_recovery(&state,folder).await?.into_iter().find(|row|row["path"]==filename&&row["directory"]!=true).ok_or("NAS 파일을 다시 선택하세요.")?;
            let file=Attachment{owner:context.owner.clone(),account:id.into(),id:uuid::Uuid::new_v4().to_string(),name:entry["name"].as_str().ok_or("파일 이름을 확인하세요.")?.into(),size:entry["size"].as_u64().ok_or("파일 크기를 확인하세요.")?,local:None,modified:None,remote:Some(filename.into()),url:None};prepare(&state,&context,id,file,&ids,&updates).await
        },
        "send"=>{
            let ids=tokens(&input["message"]["attachmentIds"])?;let files=attachments(&state,&context,id,&ids).await?;let mut prepared=Vec::new();let mut total=0;let mut message=input["message"].clone();let mut text=message["text"].as_str().ok_or("메일 본문을 확인하세요.")?.to_owned();let mut descriptors=Vec::new();
            for file in files{descriptors.push(json!({"name":file.name,"size":file.size,"url":file.url}));if let Some(url)=file.url{text.push_str(&format!("\n\n대용량 첨부파일\n{}\n{url}",file.name));continue;}
                total+=file.size;if total>=15_000_000{return Err("일반 첨부는 총 15MB 미만이어야 합니다.".into());}
                let bytes=if let Some(path)=file.local{let info=tokio::fs::metadata(&path).await.map_err(|_|"첨부 파일을 읽을 수 없습니다.")?;if info.len()!=file.size||info.modified().ok()!=file.modified{return Err("첨부 파일이 변경됐습니다. 다시 선택하세요.".into());}let mut file=tokio::fs::File::open(path).await.map_err(|_|"첨부 파일을 열 수 없습니다.")?;use tokio::io::AsyncReadExt;let mut bytes=Vec::new();file.take(15_000_000).read_to_end(&mut bytes).await.map_err(|_|"첨부 파일을 읽을 수 없습니다.")?;bytes}else{let mut response=connection(&state).await?.file_response(file.remote.as_deref().ok_or("NAS 첨부 파일을 확인하세요.")?).await?;let mut bytes=Vec::new();while let Some(chunk)=response.chunk().await.map_err(network_error)?{if bytes.len()+chunk.len()>=15_000_000{return Err("NAS 파일이 커졌습니다. 다시 첨부하세요.".into());}bytes.extend_from_slice(&chunk);}bytes};if bytes.len()as u64!=file.size{return Err("첨부 파일 크기가 바뀌었습니다. 다시 선택하세요.".into());}prepared.push((file.name,bytes));
            }
            message["text"]=json!(text);let config=config(&data["accounts"][index])?;let selected=message.clone();tauri::async_runtime::spawn_blocking(move||transport::send(&config,&selected,prepared)).await.map_err(|_|"메일 발송을 마칠 수 없습니다.")??;
            let sender=data["accounts"][index]["email"].clone();data["accounts"][index]["messages"].as_array_mut().ok_or("메일 캐시를 확인하세요.")?.push(json!({"id":uuid::Uuid::new_v4().to_string(),"folder":"$sent","bucket":"sent","subject":message["subject"],"from":sender,"to":message["to"],"text":message["text"],"attachments":descriptors,"date":chrono::Utc::now().to_rfc3339(),"read":true,"star":false}));save(&context,&data)?;let mut guard=state.mail.attachments.lock().await;for id in ids{guard.remove(&id);}Ok(view(&data,Some(id)))
        },_=>Err("지원하지 않는 메일 작업입니다.".into())
    }
}
