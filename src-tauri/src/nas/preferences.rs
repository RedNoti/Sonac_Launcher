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


fn change_feature(data: &mut Value, name: &str, enabled: bool) -> Result<()> {
    if !matches!(name, "mail" | "server") {
        return Err("메일 또는 서버 업데이터를 선택하세요.".into());
    }
    let mut selected = features(if data["usageFeatures"].is_array() { &data["usageFeatures"] } else { &data["usageMode"] })?;
    selected.retain(|item| *item != name);
    if enabled { selected.push(if name == "mail" { "mail" } else { "server" }); }
    let selected = features(&json!(selected))?;
    let mode = if selected.contains(&"nas") { if selected.contains(&"server") { "both" } else { "nas" } } else if selected.contains(&"server") { "server" } else { "mail" };
    data["usageMode"] = json!(mode);
    data["usageFeatures"] = json!(selected);
    Ok(())
}

/// Change optional apps without disconnecting NAS or replacing account settings.
#[tauri::command]
pub async fn usage_feature(app: AppHandle, state: State<'_, NasState>, name: String, enabled: bool) -> Result<Value> {
    app_settings(&app, &state).await?;
    let mut cache = state.settings.lock().await;
    let mut data = cache.as_ref().ok_or("설정을 불러오세요.")?.clone();
    change_feature(&mut data, &name, enabled)?;
    settings::write(&app, &data)?;
    *cache = Some(data);
    drop(cache);
    super::nas_state(app, state).await
}

#[cfg(test)]
mod feature_tests {
    use super::*;
    #[test]
    fn toggling_optional_apps_preserves_nas_and_accounts() {
        let mut data = json!({"usageMode":"nas","usageFeatures":["nas"],"profiles":[{"id":"nas-1"}],"firebaseAccount":{"credentialId":"saved"},"serverFiles":{"user":[]},"workspaces":{"nas-1":{"remote":"/shared"}}});
        let before = data.clone();
        change_feature(&mut data,"mail",true).unwrap();
        change_feature(&mut data,"server",true).unwrap();
        assert_eq!(data["usageFeatures"],json!(["nas","server","mail"]));
        assert_eq!(data["usageMode"],"both");
        for key in ["profiles","firebaseAccount","serverFiles","workspaces"] { assert_eq!(data[key],before[key]); }
        change_feature(&mut data,"server",false).unwrap();
        change_feature(&mut data,"mail",false).unwrap();
        assert_eq!(data,before);
        assert!(change_feature(&mut data,"nas",false).is_err());
    }
    #[test]
    fn optional_apps_work_for_mail_only_and_legacy_modes() {
        let mut data=json!({"usageMode":"mail","usageFeatures":["mail"]});
        let before=data.clone();
        assert!(change_feature(&mut data,"mail",false).is_err());
        assert_eq!(data,before);
        change_feature(&mut data,"server",true).unwrap();
        assert_eq!(data["usageFeatures"],json!(["server","mail"]));
        change_feature(&mut data,"mail",false).unwrap();
        assert_eq!(data["usageMode"],"server");
        assert!(change_feature(&mut data,"server",false).is_err());
        let mut legacy=json!({"usageMode":"nas"});
        change_feature(&mut legacy,"server",true).unwrap();
        assert_eq!(legacy["usageFeatures"],json!(["nas","server","mail"]));
    }
}
