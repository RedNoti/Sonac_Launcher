//! Optional SPKI pinning adds a restriction to normal certificate/hostname
//! validation; it never replaces trust-chain or TLS handshake verification.
use super::*;
use base64::{engine::general_purpose::STANDARD,Engine};
use rustls::{client::danger::{ServerCertVerifier,ServerCertVerified,HandshakeSignatureValid},pki_types::{CertificateDer,ServerName,UnixTime},DigitallySignedStruct,SignatureScheme};
use sha2::{Digest,Sha256};
#[derive(Debug)]struct Pinned{normal:Arc<rustls::client::WebPkiServerVerifier>,pin:Vec<u8>}
impl ServerCertVerifier for Pinned{
    fn verify_server_cert(&self,end:&CertificateDer<'_>,intermediates:&[CertificateDer<'_>],name:&ServerName<'_>,ocsp:&[u8],now:UnixTime)->std::result::Result<ServerCertVerified,rustls::Error>{
        let verified=self.normal.verify_server_cert(end,intermediates,name,ocsp,now)?;
        let(_,certificate)=x509_parser::parse_x509_certificate(end.as_ref()).map_err(|_|rustls::Error::General("NAS 인증서 공개 키를 읽을 수 없습니다.".into()))?;
        if Sha256::digest(certificate.tbs_certificate.subject_pki.raw).as_slice()!=self.pin.as_slice(){return Err(rustls::Error::General("NAS 인증서 공개 키가 등록한 값과 다릅니다.".into()));}Ok(verified)
    }
    fn verify_tls12_signature(&self,message:&[u8],certificate:&CertificateDer<'_>,signature:&DigitallySignedStruct)->std::result::Result<HandshakeSignatureValid,rustls::Error>{self.normal.verify_tls12_signature(message,certificate,signature)}
    fn verify_tls13_signature(&self,message:&[u8],certificate:&CertificateDer<'_>,signature:&DigitallySignedStruct)->std::result::Result<HandshakeSignatureValid,rustls::Error>{self.normal.verify_tls13_signature(message,certificate,signature)}
    fn supported_verify_schemes(&self)->Vec<SignatureScheme>{self.normal.supported_verify_schemes()}
}
pub(super) fn client(pin:&str)->Result<Client>{
    let mut builder=Client::builder().https_only(true).redirect(reqwest::redirect::Policy::none()).connect_timeout(Duration::from_secs(8)).timeout(Duration::from_secs(30));
    if !pin.trim().is_empty(){let text=pin.trim().strip_prefix("sha256/").ok_or("NAS 인증서 지문은 sha256/Base64 형식으로 입력하세요.")?;let pin=STANDARD.decode(text).map_err(|_|"NAS 인증서 지문을 확인하세요.")?;if pin.len()!=32||STANDARD.encode(&pin)!=text{return Err("NAS 인증서 지문을 확인하세요.".into());}
        let mut roots=rustls::RootCertStore::empty();roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());let roots=Arc::new(roots);let normal=rustls::client::WebPkiServerVerifier::builder(roots.clone()).build().map_err(|_|"인증서 검증기를 만들 수 없습니다.")?;
        let mut config=rustls::ClientConfig::builder().with_root_certificates(roots).with_no_client_auth();config.dangerous().set_certificate_verifier(Arc::new(Pinned{normal,pin}));builder=builder.use_preconfigured_tls(config);
    }builder.build().map_err(network_error)
}
pub(super) async fn quick_connect(origin:&Url)->Result<Url>{
    let Some(host)=origin.host_str()else{return Err("NAS 주소를 확인하세요.".into());};let Some(alias)=host.strip_suffix(".quickconnect.to").filter(|alias|!alias.is_empty()&&alias.len()<=63&&alias.as_bytes()[0].is_ascii_lowercase()&&alias.bytes().all(|b|b.is_ascii_lowercase()||b.is_ascii_digit()||b==b'-')&&origin.port().is_none())else{return Ok(origin.clone());};
    let client=client("")?;
    async fn discover(client:&Client,host:&str,command:&str,alias:&str)->Result<Value>{let mut response=client.post(format!("https://{host}/Serv.php")).timeout(Duration::from_secs(30)).json(&json!([{"version":1,"command":command,"id":"mainapp_https","serverID":alias,"stop_when_error":false,"stop_when_success":command=="request_tunnel","is_gofile":false,"path":""}])).send().await.map_err(|_|"QuickConnect 연결 정보를 읽을 수 없습니다.")?;if !response.status().is_success(){return Err("QuickConnect 연결 요청이 실패했습니다.".into());}let mut bytes=Vec::new();while let Some(chunk)=response.chunk().await.map_err(|_|"QuickConnect 응답이 끊겼습니다.")?{if bytes.len()+chunk.len()>65536{return Err("QuickConnect 응답이 너무 큽니다.".into());}bytes.extend_from_slice(&chunk);}let data:Value=serde_json::from_slice(&bytes).map_err(|_|"QuickConnect 응답을 읽을 수 없습니다.")?;Ok(data[0].clone())}
    let info=discover(&client,"global.quickconnect.to","get_server_info",alias).await?;if info["errno"]!=0{return Err("QuickConnect ID와 NAS의 QuickConnect 설정을 확인하세요.".into());}
    let mut region=info["env"]["relay_region"].as_str().unwrap_or_default().to_owned();if info["service"]["relay_dn"].as_str().is_none_or(|value|value.is_empty()){let control=info["env"]["control_host"].as_str().filter(|value|value.strip_suffix(".quickconnect.to").is_some_and(|prefix|!prefix.is_empty()&&prefix.bytes().all(|b|b.is_ascii_lowercase()||b.is_ascii_digit()||b==b'-'))).ok_or("QuickConnect 중계 제어 주소를 확인할 수 없습니다.")?;let tunnel=discover(&client,control,"request_tunnel",alias).await?;if tunnel["errno"]!=0{return Err("NAS의 QuickConnect 중계 서비스를 확인하세요.".into());}region=tunnel["env"]["relay_region"].as_str().unwrap_or_default().to_owned();}
    if !(3..=5).contains(&region.len())||!region.as_bytes()[..2].iter().all(|b|b.is_ascii_lowercase())||!region.as_bytes()[2..].iter().all(|b|b.is_ascii_digit()){return Err("QuickConnect HTTPS 중계 주소를 확인할 수 없습니다.".into());}Url::parse(&format!("https://{alias}.{region}.quickconnect.to")).map_err(|_|"QuickConnect 주소를 확인하세요.".into())
}
