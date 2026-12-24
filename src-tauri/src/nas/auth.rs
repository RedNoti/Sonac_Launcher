//! Firebase authentication through HTTPS REST. Refresh tokens remain native.
use super::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD,Engine};
use serde::{Deserialize,Serialize};
use tauri::Manager;
#[derive(Default)]
pub struct AuthState { pub(super) current:Mutex<Option<Session>> }
#[derive(Clone,Deserialize,Serialize)]
#[serde(rename_all="camelCase")]
pub struct Session {
    pub uid:String,pub email:String,
    #[serde(default, skip_serializing)]
    pub id_token:String,
    pub refresh_token:String,
    #[serde(default, skip_serializing)]
    pub expires_at:u64,
    #[serde(default)] pub credential_id:String,
    #[serde(default)]pub project_id:String,
}
fn now()->u64 {std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis()as u64}
async fn config(app:&AppHandle)->Result<Value> {
    let bundled:Value=serde_json::from_str(option_env!("SONAC_FIREBASE_PUBLIC").unwrap_or("{}")).unwrap_or(json!({}));
    let path=std::env::var_os("SONAC_SERVER_AUTH_CONFIG").map(std::path::PathBuf::from).unwrap_or(app.path().app_config_dir().map_err(|e|e.to_string())?.join("server-auth.json"));
    let mut value=bundled;
    match tokio::fs::read(path).await {
        Ok(bytes)=>{if bytes.len()>65536{return Err("Firebase 설정 파일이 너무 큽니다.".into());}let local:Value=serde_json::from_slice(&bytes).map_err(|_|"Firebase 설정 파일을 확인하세요.")?;if let Some(fields)=local["firebaseConfig"].as_object(){for(key,item)in fields{value[key]=item.clone();}}},
        Err(error)if error.kind()==std::io::ErrorKind::NotFound=>{},Err(_)=>return Err("Firebase 설정 파일을 읽을 수 없습니다.".into())
    }
    let key=value["apiKey"].as_str().unwrap_or_default();if !(20..=120).contains(&key.len())||!key.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'_'||b==b'-'){return Err("Firebase 웹 앱 설정을 확인하세요.".into());}Ok(value)
}
fn client()->Result<Client>{Client::builder().https_only(true).redirect(reqwest::redirect::Policy::none()).connect_timeout(Duration::from_secs(8)).timeout(Duration::from_secs(15)).build().map_err(network_error)}
async fn response(mut response:Response)->Result<Value>{
    let status=response.status();let mut bytes=Vec::new();while let Some(chunk)=response.chunk().await.map_err(|_|"Firebase 응답을 읽을 수 없습니다.")?{if bytes.len()+chunk.len()>65536{return Err("Firebase 응답이 너무 큽니다.".into());}bytes.extend_from_slice(&chunk);}
    let value:Value=serde_json::from_slice(&bytes).map_err(|_|"Firebase 응답 형식을 확인하세요.")?;
    if !status.is_success(){return Err(match value["error"]["message"].as_str().unwrap_or_default(){"INVALID_LOGIN_CREDENTIALS"|"INVALID_PASSWORD"|"EMAIL_NOT_FOUND"|"INVALID_EMAIL"=>"이메일 또는 비밀번호를 확인하세요.","USER_DISABLED"=>"사용할 수 없는 계정입니다.","TOO_MANY_ATTEMPTS_TRY_LATER"=>"로그인 시도가 너무 많습니다. 잠시 후 다시 시도하세요.","TOKEN_EXPIRED"|"INVALID_REFRESH_TOKEN"|"USER_NOT_FOUND"|"PROJECT_NUMBER_MISMATCH"|"INVALID_GRANT"=>"저장된 로그인이 만료됐습니다. 다시 로그인하세요.",_=>"Firebase 로그인 요청에 실패했습니다. 설정과 네트워크를 확인하세요."}.into());}Ok(value)
}
fn session(value:&Value,old:Option<&Session>,config:&Value)->Result<Session>{
    let invalid="Firebase 로그인 세션을 확인할 수 없습니다.";
    let token=value["idToken"].as_str().or_else(||value["id_token"].as_str()).filter(|v|!v.is_empty()&&v.len()<=16384).ok_or(invalid)?;
    let payload=token.split('.').nth(1).and_then(|s|URL_SAFE_NO_PAD.decode(s).ok()).and_then(|s|serde_json::from_slice::<Value>(&s).ok()).ok_or(invalid)?;
    let uid=value["localId"].as_str().or_else(||value["user_id"].as_str()).filter(|s|!s.is_empty()&&s.len()<=256).ok_or(invalid)?;
    let email=value["email"].as_str().or_else(||payload["email"].as_str()).or_else(||old.map(|old|old.email.as_str())).filter(|s|!s.is_empty()&&s.len()<=254).ok_or(invalid)?;
    if payload["sub"]!=uid || config["projectId"].as_str().is_some_and(|project|payload["aud"]!=project) || old.is_some_and(|old|old.uid!=uid){return Err(invalid.into());}
    let refresh=value["refreshToken"].as_str().or_else(||value["refresh_token"].as_str()).filter(|s|!s.is_empty()&&s.len()<=8192).ok_or(invalid)?;
    let lifetime=value["expiresIn"].as_str().or_else(||value["expires_in"].as_str()).and_then(|s|s.parse::<u64>().ok()).filter(|s|*s>0&&*s<=86400).ok_or(invalid)?;
    Ok(Session{uid:uid.into(),email:email.into(),id_token:token.into(),refresh_token:refresh.into(),expires_at:now()+lifetime*1000,credential_id:old.map(|old|old.credential_id.clone()).unwrap_or_default(),project_id:config["projectId"].as_str().or_else(||config["apiKey"].as_str()).unwrap_or_default().to_owned()})
}
pub(super) async fn token(app:&AppHandle,state:&NasState)->Result<Session>{
    let mut guard=state.auth.current.lock().await;let current=guard.as_ref().ok_or("AI 채팅 또는 서버 업데이터에 로그인하세요.")?;
    if current.expires_at>now()+60000{return Ok(current.clone());}
    let config=config(app).await?;
    let result=response(client()?.post("https://securetoken.googleapis.com/v1/token").query(&[("key",config["apiKey"].as_str().unwrap())]).form(&[("grant_type","refresh_token"),("refresh_token",&current.refresh_token)]).send().await.map_err(|_|"Firebase 세션을 갱신할 수 없습니다. 네트워크를 확인하세요.")?).await?;
    let next=session(&result,Some(current),&config)?;
    if !next.credential_id.is_empty(){credentials::account_store(&next.credential_id,&serde_json::to_string(&next).map_err(|e|e.to_string())?)?;}
    *guard=Some(next.clone());Ok(next)
}
pub(super) async fn enrich(state:&NasState,value:&mut Value){
    let guard=state.auth.current.lock().await;
    value["serverRemembered"]=json!(state.settings.lock().await.as_ref().is_some_and(|data|data["firebaseAccount"]["credentialId"].is_string()));
    if let Some(session)=guard.as_ref(){value["aiEmail"]=json!(session.email);if value["usageFeatures"].as_array().is_some_and(|features|features.iter().any(|v|v=="server")){value["serverUpdaterAccount"]=json!({"email":session.email,"files":[],"monitoring":null});}}
}
#[tauri::command]
pub async fn firebase_login(app:AppHandle,state:State<'_,NasState>,input:Value)->Result<Value>{
    let mut guard=state.auth.current.lock().await;if guard.is_some(){return Err("기존 AI 계정을 먼저 로그아웃하세요.".into());}
    let email=input["email"].as_str().unwrap_or_default().trim();let password=input["password"].as_str().unwrap_or_default();
    if email.is_empty()||email.len()>254||!email.contains('@')||email.chars().any(char::is_control)||password.is_empty()||password.len()>4096{return Err("이메일 또는 비밀번호를 확인하세요.".into());}
    let config=config(&app).await?;
    let result=response(client()?.post("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword").query(&[("key",config["apiKey"].as_str().unwrap())]).json(&json!({"email":email,"password":password,"returnSecureToken":true})).send().await.map_err(|_|"Firebase에 연결할 수 없습니다. 네트워크를 확인하세요.")?).await?;
    let mut next=session(&result,None,&config)?;
    let mut data=app_settings(&app,&state).await?;
    if input["remember"]==true {
        let id=format!("firebase:{}",uuid::Uuid::new_v4());next.credential_id=id.clone();
        credentials::account_store(&id,&serde_json::to_string(&next).map_err(|e|e.to_string())?)?;
        let old=data["firebaseAccount"]["credentialId"].as_str().map(str::to_owned);
        data["firebaseAccount"]=json!({"uid":next.uid,"email":next.email,"credentialId":id});
        if let Err(error)=settings::write(&app,&data){let _=credentials::account_remove(&id);return Err(error);}
        if let Some(old)=old{let _=credentials::account_remove(&old);}
    }else{
        let old=data["firebaseAccount"]["credentialId"].as_str().map(str::to_owned);data.as_object_mut().unwrap().remove("firebaseAccount");settings::write(&app,&data)?;if let Some(old)=old{let _=credentials::account_remove(&old);}
    }
    *state.settings.lock().await=Some(data);*guard=Some(next);drop(guard);state.startup_errors.lock().await.1=None;super::server::resume(&app,&state).await?;super::nas_state(app,state).await
}
#[tauri::command]
pub async fn firebase_restore(app:AppHandle,state:State<'_,NasState>)->Result<Value>{
    if state.auth.current.lock().await.is_none(){let data=app_settings(&app,&state).await?;
        if let Some(id)=data["firebaseAccount"]["credentialId"].as_str(){if let Some(record)=credentials::account_read(id)?{
            let mut saved:Session=serde_json::from_str(&record).map_err(|_|"저장된 AI 계정을 확인하세요.")?;
            if data["firebaseAccount"]["uid"]!=saved.uid{return Err("저장된 AI 계정이 일치하지 않습니다.".into());}
            saved.expires_at=0;*state.auth.current.lock().await=Some(saved);
            if let Err(error)=token(&app,&state).await{*state.auth.current.lock().await=None;return Err(error);}
        }}
    }state.startup_errors.lock().await.1=None;super::server::resume(&app,&state).await?;super::nas_state(app,state).await
}
#[tauri::command]
pub async fn firebase_logout(app:AppHandle,state:State<'_,NasState>,forget:bool)->Result<Value>{
    state.ai.cancel().await;
    super::server::stop_all(&state).await;
    *state.auth.current.lock().await=None;
    if forget{let mut data=app_settings(&app,&state).await?;let old=data["firebaseAccount"]["credentialId"].as_str().map(str::to_owned);data.as_object_mut().unwrap().remove("firebaseAccount");settings::write(&app,&data)?;*state.settings.lock().await=Some(data);if let Some(old)=old{credentials::account_remove(&old)?;}}
    super::nas_state(app,state).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remembered_credentials_keep_refresh_token_without_persisting_id_token() {
        let session = Session {
            uid: "fixture-user".into(), email: "fixture@example.test".into(),
            id_token: "id-token-fixture".repeat(300),
            refresh_token: "refresh-token-fixture".repeat(25),
            expires_at: 123456789,
            credential_id: "firebase:fixture".into(), project_id: "fixture-project".into(),
        };
        let encoded = serde_json::to_string(&session).unwrap();
        let record: Value = serde_json::from_str(&encoded).unwrap();
        assert!(record.get("idToken").is_none());
        assert!(record.get("expiresAt").is_none());
        assert_eq!(record["refreshToken"], session.refresh_token);
        let restored: Session = serde_json::from_str(&encoded).unwrap();
        assert!(restored.id_token.is_empty());
        assert_eq!(restored.expires_at, 0);
        assert_eq!(restored.refresh_token, session.refresh_token);

        let mut legacy = record;
        legacy["idToken"] = json!("legacy-id-token");
        legacy["expiresAt"] = json!(1000);
        let restored: Session = serde_json::from_value(legacy).unwrap();
        assert_eq!(restored.id_token, "legacy-id-token");
    }
}
