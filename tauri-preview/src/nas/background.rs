use super::*;
use tauri::{Manager,Emitter,ipc::{Channel,InvokeResponseBody}};
pub(crate) fn schedule(app:AppHandle){tauri::async_runtime::spawn(async move{
    tokio::time::sleep(Duration::from_secs(2)).await;
    let state=app.state::<NasState>();
    let _=auth::firebase_restore(app.clone(),state.clone()).await;
    if state.current.lock().await.is_none(){if let Ok(data)=app_settings(&app,&state).await{if data["autoLoginPaused"]!=true {if let Some(profile)=data["profiles"].as_array().and_then(|rows|rows.iter().find(|row|row["id"]==data["activeProfile"]&&row["saved"]==true)).cloned(){
        let input=LoginInput{provider:profile["provider"].as_str().unwrap_or("synology").into(),url:profile["url"].as_str().unwrap_or_default().into(),name:profile["name"].as_str().unwrap_or("NAS").into(),user:profile["user"].as_str().unwrap_or_default().into(),password:String::new(),otp:String::new(),pin:profile["pin"].as_str().unwrap_or_default().into(),remember:true};let _=super::nas_login(app.clone(),state.clone(),input).await;
    }}}}
    server::publish(&app).await;
    loop{
        tokio::time::sleep(Duration::from_secs(30)).await;
        let state=app.state::<NasState>();if state.current.lock().await.is_none(){continue;}
        // This read also renews the session after sleep/network recovery.
        if list_with_recovery(&state,"/").await.is_err(){continue;}
        let handle=app.clone();let updates=Channel::new(move|message|{if let InvokeResponseBody::Json(value)=message{if let Ok(value)=serde_json::from_str::<Value>(&value){let _=handle.emit("launcher-sync",value);}}Ok(())});
        let _=super::transfers::nas_sync(app.clone(),state.clone(),uuid::Uuid::new_v4().to_string(),None,Some(true),updates).await;
    }
});}
