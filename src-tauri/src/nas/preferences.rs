use super::*;
fn features(value:&Value)->Result<Vec<&'static str>>{
    let choices=if let Some(rows)=value.as_array(){rows.clone()}else{match value.as_str(){Some("nas")=>json!(["nas","mail"]),Some("server")=>json!(["server"]),Some("both")=>json!(["nas","server","mail"]),Some("mail")=>json!(["mail"]),_=>return Err("사용할 기능을 하나 이상 선택하세요.".into())}.as_array().cloned().unwrap()};
    if choices.is_empty()||choices.len()>3||choices.iter().any(|item|!matches!(item.as_str(),Some("nas"|"server"|"mail"))){return Err("사용할 기능을 하나 이상 선택하세요.".into());}
    let selected:Vec<_>=["nas","server","mail"].into_iter().filter(|name|choices.iter().any(|item|item==*name)).collect();if selected.len()!=choices.len(){return Err("기능 선택이 중복됐습니다.".into());}Ok(selected)
}
#[tauri::command]
pub async fn usage_mode(app:AppHandle,state:State<'_,NasState>,selection:Value,preparing:bool)->Result<Value>{
    if preparing&&selection.is_null(){*state.pending_usage.lock().await=None;return super::nas_state(app,state).await;}
    let selected=features(&selection)?;let value=json!(selected);
    if preparing{*state.pending_usage.lock().await=Some(value);return super::nas_state(app,state).await;}
    let pending=state.pending_usage.lock().await.take();
    if pending.as_ref()!=Some(&value)&&(state.current.lock().await.is_some()||state.auth.current.lock().await.is_some()){return Err("연결을 종료한 뒤 사용 모드를 변경하세요.".into());}
    let mode=if selected.contains(&"nas"){if selected.contains(&"server"){"both"}else{"nas"}}else if selected.contains(&"server"){"server"}else{"mail"};
    let mut data=app_settings(&app,&state).await?;data["usageMode"]=json!(mode);data["usageFeatures"]=value;settings::write(&app,&data)?;*state.settings.lock().await=Some(data);super::nas_state(app,state).await
}
