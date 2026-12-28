use crate::{nas, settings};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::io::{self, Read};
use tauri::AppHandle;

type Result<T> = std::result::Result<T, String>;

#[cfg(any(target_os = "windows", test))]
mod windows;
#[cfg(any(target_os = "macos", test))]
mod macos;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NasSecret {
    pub password: String,
    #[serde(default)]
    pub device_id: String,
}

impl NasSecret {
    fn validate(&self) -> Result<()> {
        if self.password.is_empty() || self.password.len() > 4096 || self.device_id.len() > 1024 {
            return Err("저장된 NAS 로그인 정보가 올바르지 않습니다.".into());
        }
        Ok(())
    }
}

#[cfg(any(
    target_os = "macos",
    target_os = "windows",
    target_os = "ios",
    target_os = "linux"
))]
fn entry(id: &str) -> Result<keyring::Entry> {
    keyring::Entry::new("kr.sonac.launcher.preview.nas", id)
        .map_err(|_| "운영체제 보안 저장소를 열 수 없습니다.".into())
}

pub fn read(id: &str) -> Result<Option<NasSecret>> {
    #[cfg(target_os = "macos")]
    {
        return macos::read(id)?.map(|record| {
            let secret: NasSecret = serde_json::from_str(&record).map_err(|_| "저장된 NAS 로그인 정보를 확인할 수 없습니다.")?;
            secret.validate()?;
            Ok(secret)
        }).transpose();
    }
    #[cfg(any(
        target_os = "windows",
        target_os = "ios",
        target_os = "linux"
    ))]
    {
        match entry(id)?.get_password() {
            Ok(record) => {
                let secret: NasSecret = serde_json::from_str(&record)
                    .map_err(|_| "저장된 NAS 로그인 정보를 확인할 수 없습니다.")?;
                secret.validate()?;
                Ok(Some(secret))
            }
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err("운영체제 보안 저장소에서 로그인 정보를 읽을 수 없습니다.".into()),
        }
    }
    #[cfg(not(any(
        target_os = "macos",
        target_os = "windows",
        target_os = "ios",
        target_os = "linux"
    )))]
    {
        let _ = id;
        Err("이 플랫폼의 보안 저장소는 아직 연결되지 않았습니다.".into())
    }
}

pub fn store(id: &str, secret: &NasSecret) -> Result<()> {
    secret.validate()?;
    #[cfg(target_os = "macos")]
    {
        let record = serde_json::to_string(secret).map_err(|_| "NAS 로그인 정보를 저장할 수 없습니다.")?;
        return macos::store(id, &record);
    }
    #[cfg(any(
        target_os = "windows",
        target_os = "ios",
        target_os = "linux"
    ))]
    {
        let record =
            serde_json::to_string(secret).map_err(|_| "NAS 로그인 정보를 저장할 수 없습니다.")?;
        entry(id)?
            .set_password(&record)
            .map_err(|_| "운영체제 보안 저장소에 로그인 정보를 저장할 수 없습니다.".into())
    }
    #[cfg(not(any(
        target_os = "macos",
        target_os = "windows",
        target_os = "ios",
        target_os = "linux"
    )))]
    {
        let _ = id;
        Err("이 플랫폼의 보안 저장소는 아직 연결되지 않았습니다.".into())
    }
}

#[derive(Deserialize)]
struct LegacyAccount {
    #[serde(default="legacy_provider")]
    provider: String,
    #[serde(default)]
    name: String,
    url: String,
    user: String,
    pin: String,
    secret: NasSecret,
}

fn legacy_provider()->String {"synology".into()}

// A local migration process feeds a private stdin pipe. This is not an IPC
// command and has no route from the webview to read credentials.
pub fn import_stdin(app: &AppHandle) -> Result<(usize, usize)> {
    use serde_json::Value;
    use tauri::Manager;
    let mut input=Vec::new();io::stdin().lock().take(2*1024*1024+1).read_to_end(&mut input).map_err(|_|"이전할 계정 정보를 받을 수 없습니다.")?;
    if input.len()>2*1024*1024 {input.fill(0);return Err("계정 이전 정보가 너무 큽니다.".into());}
    let payload=serde_json::from_slice::<Value>(&input);input.fill(0);let payload=payload.map_err(|_|"계정 이전 형식을 확인하세요.")?;
    let rows=if payload.is_array(){payload.clone()}else{payload["nas"].clone()};let accounts:Vec<LegacyAccount>=serde_json::from_value(rows).map_err(|_|"NAS 계정 이전 형식을 확인하세요.")?;
    let records=payload["accounts"].as_array().cloned().unwrap_or_default();if accounts.len()>30||records.len()>256{return Err("이전할 계정이 너무 많습니다.".into());}
    let mut data=settings::load(app)?;let mut transferred=0;let mut skipped=0;
    for account in accounts{
        let valid=if account.provider=="webdav"{nas::dav::endpoint(&account.url).is_ok()}else{account.provider=="synology"&&nas::endpoint(&account.url).is_ok()};
        if !valid||account.secret.validate().is_err(){skipped+=1;continue;}
        let id=settings::storage_profile_id(&account.provider,&account.url,&account.user);
        let profiles=data["profiles"].as_array_mut().ok_or("NAS 설정 목록을 확인하세요.")?;
        if !profiles.iter().any(|row|row["id"]==id)&&profiles.len()<30 {profiles.push(json!({"id":id,"provider":account.provider,"url":account.url,"user":account.user,"name":if account.name.is_empty(){"NAS"}else{&account.name},"pin":account.pin,"saved":false}));}
        let Some(profile)=profiles.iter_mut().find(|row|row["id"]==id&&row["pin"].as_str().unwrap_or_default()==account.pin)else{skipped+=1;continue;};
        let stored=match read(&id){Ok(Some(_))=>true,Ok(None)=>store(&id,&account.secret).is_ok(),Err(_)=>false};if stored{profile["saved"]=json!(true);transferred+=1;}else{skipped+=1;}
        if data["workspaces"][&id].is_null(){data["workspaces"][&id]=settings::workspace_defaults();}
    }
    for record in records{
        let outcome:Result<()>= (||{
            let kind=record["kind"].as_str().ok_or("계정 종류를 확인하세요.")?;let meta=&record["metadata"];let value=&record["value"];
            let key=format!("legacy-{kind}:{}",uuid::Uuid::new_v4());
            match kind{
                "github"=>{
                    let id=meta["profileId"].as_str().ok_or("NAS 계정을 확인하세요.")?;if !data["profiles"].as_array().is_some_and(|rows|rows.iter().any(|row|row["id"]==id)){return Err("등록한 NAS 계정만 이전할 수 있습니다.".into());}
                    if data["workspaces"][id]["github"]["credentialId"].as_str().is_some_and(|key|account_read(key).ok().flatten().is_some()){return Ok(());}
                    let token=value.as_str().filter(|value|(16..=512).contains(&value.len())&&value.bytes().all(|b|b.is_ascii_alphanumeric()||b"_-".contains(&b))).ok_or("GitHub 계정을 확인하세요.")?;account_store(&key,token)?;
                    if data["workspaces"][id].is_null(){data["workspaces"][id]=settings::workspace_defaults();}data["workspaces"][id]["github"]=json!({"login":meta["login"],"tracked":meta["tracked"].as_array().cloned().unwrap_or_default(),"credentialId":key});
                },
                "firebase"=>{
                    if data["firebaseAccount"]["credentialId"].as_str().is_some_and(|key|account_read(key).ok().flatten().is_some()){return Ok(());}
                    let uid=value["uid"].as_str().filter(|value|!value.is_empty()&&value.len()<=256).ok_or("AI 계정을 확인하세요.")?;let email=value["email"].as_str().filter(|value|!value.is_empty()&&value.len()<=254).ok_or("AI 계정 이메일을 확인하세요.")?;let refresh=value["refreshToken"].as_str().filter(|value|!value.is_empty()&&value.len()<=8192).ok_or("AI 세션을 확인하세요.")?;
                    let saved=json!({"uid":uid,"email":email,"refreshToken":refresh,"idToken":"","expiresAt":0,"credentialId":key,"projectId":meta["projectId"]});account_store(&key,&saved.to_string())?;data["firebaseAccount"]=json!({"uid":uid,"email":email,"credentialId":key});
                },
                "serverGithub"=>{
                    let uid=meta["uid"].as_str().filter(|value|!value.is_empty()&&value.len()<=256).ok_or("서버 계정을 확인하세요.")?;
                    if data["serverGitHub"][uid]["credentialId"].as_str().is_some_and(|key|account_read(key).ok().flatten().is_some()){return Ok(());}
                    let token=value.as_str().filter(|value|(16..=512).contains(&value.len())&&value.bytes().all(|b|b.is_ascii_alphanumeric()||b"_-".contains(&b))).ok_or("GitHub 계정을 확인하세요.")?;account_store(&key,token)?;if !data["serverGitHub"].is_object(){data["serverGitHub"]=json!({});}data["serverGitHub"][uid]=json!({"login":meta["login"],"credentialId":key});
                },
                "webhook"=>{
                    let uid=meta["uid"].as_str().filter(|value|!value.is_empty()&&value.len()<=256).ok_or("서버 계정을 확인하세요.")?;
                    if data["monitoring"][uid]["webhookCredential"].as_str().is_some_and(|key|account_read(key).ok().flatten().is_some()){return Ok(());}
                    let url=value.as_str().filter(|value|value.len()<512&&value.starts_with("https://discord.com/api/")).ok_or("Discord 웹후크를 확인하세요.")?;account_store(&key,url)?;if !data["monitoring"].is_object(){data["monitoring"]=json!({});}if !data["monitoring"][uid].is_object(){data["monitoring"][uid]=json!({"enabled":false,"time":"09:00","targets":[]});}data["monitoring"][uid]["webhookCredential"]=json!(key);
                },
                "mail"=>{
                    let owner=meta["owner"].as_str().filter(|owner|owner.len()==64&&owner.bytes().all(|b|b.is_ascii_hexdigit())).ok_or("메일 소유 범위를 확인하세요.")?;let id=meta["id"].as_str().filter(|id|uuid::Uuid::parse_str(id).is_ok()).ok_or("메일 계정 ID를 확인하세요.")?;
                    let directory=app.path().app_config_dir().map_err(|e|e.to_string())?.join("mail");let destination=directory.join(format!("{owner}.json"));let source=if destination.exists(){destination.clone()}else{app.path().config_dir().map_err(|e|e.to_string())?.join("sonac launcher/mail").join(format!("{owner}.json"))};
                    let mut bytes=Vec::new();std::fs::File::open(source).map_err(|_|"이전할 메일 계정 정보를 찾을 수 없습니다.")?.take(64*1024*1024+1).read_to_end(&mut bytes).map_err(|_|"메일 계정 정보를 읽을 수 없습니다.")?;if bytes.len()>64*1024*1024{return Err("메일 캐시가 너무 큽니다.".into());}let mut mail:Value=serde_json::from_slice(&bytes).map_err(|_|"메일 캐시를 확인하세요.")?;
                    let rows=mail["accounts"].as_array_mut().ok_or("메일 계정 정보를 확인하세요.")?;for account in rows.iter_mut(){account.as_object_mut().ok_or("메일 계정을 확인하세요.")?.remove("secret");}
                    let account=rows.iter_mut().find(|row|row["id"]==id).ok_or("이전할 메일 계정을 찾을 수 없습니다.")?;if account["credentialId"].as_str().is_some_and(|key|account_read(key).ok().flatten().is_some()){return Ok(());}
                    let password=value.as_str().filter(|value|!value.is_empty()&&value.len()<=4096).ok_or("메일 비밀번호를 확인하세요.")?;account_store(&key,password)?;account["credentialId"]=json!(key);
                    std::fs::create_dir_all(&directory).map_err(|_|"메일 이전 폴더를 만들 수 없습니다.")?;#[cfg(unix)]{use std::os::unix::fs::PermissionsExt;std::fs::set_permissions(&directory,std::fs::Permissions::from_mode(0o700)).map_err(|_|"메일 폴더 권한을 설정할 수 없습니다.")?;}
                    let mut file=tempfile::NamedTempFile::new_in(&directory).map_err(|e|e.to_string())?;serde_json::to_writer(&mut file,&mail).map_err(|e|e.to_string())?;file.as_file().sync_all().map_err(|e|e.to_string())?;file.persist(destination).map_err(|e|e.to_string())?;
                },_=>return Err("지원하지 않는 계정 종류입니다.".into())
            }Ok(())
        })();if outcome.is_ok(){transferred+=1;}else{skipped+=1;}
    }
    settings::write(app,&data)?;Ok((transferred,skipped))
}

// Service-separated records for non-NAS accounts. Never exposed through IPC.
#[cfg(any(
    target_os = "macos",
    target_os = "windows",
    target_os = "ios",
    target_os = "linux"
))]
fn account_entry(id: &str) -> Result<keyring::Entry> {
    keyring::Entry::new("kr.sonac.launcher.accounts", id)
        .map_err(|_| "운영체제 보안 저장소를 열 수 없습니다.".into())
}
pub fn account_read(id: &str) -> Result<Option<String>> {
    #[cfg(target_os = "windows")]
    { return windows::read(id); }
    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "linux"
    ))]
    {
        match account_entry(id)?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err("운영체제 보안 저장소에서 계정을 읽을 수 없습니다.".into()),
        }
    }
    #[cfg(not(any(
        target_os = "windows",
        target_os = "macos",
        target_os = "ios",
        target_os = "linux"
    )))]
    {
        let _ = id;
        Err("이 플랫폼의 보안 저장소는 아직 연결되지 않았습니다.".into())
    }
}
pub fn account_store(id: &str, value: &str) -> Result<()> {
    if value.is_empty() || value.len() > 65536 {
        return Err("계정 정보를 확인하세요.".into());
    }
    #[cfg(target_os = "windows")]
    { return windows::store(id, value); }
    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "linux"
    ))]
    {
        account_entry(id)?
            .set_password(value)
            .map_err(|_| "운영체제 보안 저장소에 계정을 저장할 수 없습니다.".into())
    }
    #[cfg(not(any(
        target_os = "windows",
        target_os = "macos",
        target_os = "ios",
        target_os = "linux"
    )))]
    {
        let _ = (id, value);
        Err("이 플랫폼의 보안 저장소는 아직 연결되지 않았습니다.".into())
    }
}
pub fn account_remove(id: &str) -> Result<()> {
    #[cfg(target_os = "windows")]
    { return windows::remove(id); }
    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "linux"
    ))]
    {
        match account_entry(id)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err("운영체제 보안 저장소에서 계정을 지울 수 없습니다.".into()),
        }
    }
    #[cfg(not(any(
        target_os = "windows",
        target_os = "macos",
        target_os = "ios",
        target_os = "linux"
    )))]
    {
        let _ = id;
        Ok(())
    }
}

pub fn remove(id: &str) -> Result<()> {
    #[cfg(target_os="macos")]
    { return macos::remove(id); }
    #[cfg(any(target_os="windows",target_os="ios",target_os="linux"))]
    { match entry(id)?.delete_credential() { Ok(())|Err(keyring::Error::NoEntry)=>Ok(()),Err(_)=>Err("운영체제 보안 저장소에서 NAS 계정을 지울 수 없습니다.".into()) } }
    #[cfg(not(any(target_os="macos",target_os="windows",target_os="ios",target_os="linux")))]
    { let _=id; Ok(()) }
}

/// Drop native session-only credential data during normal app shutdown.
pub(crate) fn clear_session() {
    #[cfg(target_os="macos")]
    macos::clear_session();
}
