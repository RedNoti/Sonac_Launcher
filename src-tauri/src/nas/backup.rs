//! Portable launcher configuration. OS credential-store entries never leave the device.
use super::*;
use std::io::{Read, Write};
use tauri::ipc::Channel;
use tauri_plugin_dialog::DialogExt;

const LIMIT: usize = 8 * 1024 * 1024;
const FIELDS: &[&str] = &[
    "usageMode", "usageFeatures", "profiles", "activeProfile", "workspaces", "uiScale",
    "lightMode", "subtitleSettings", "skipFileConfirmations", "extractInPlace", "extractPromptPreference",
    "syncConflictPolicy", "syncSchedule", "terminalCommands", "serverFiles", "monitoring",
    "launchAtLogin", "backgroundExecution", "hideMenuBarIcon", "videoStreaming", "mediaServerUrl",
];
fn scrub(value: &mut Value) {
    match value {
        Value::Object(map) => {
            map.retain(|key, _| !key.to_ascii_lowercase().contains("credential") && !matches!(key.to_ascii_lowercase().as_str(),
                "password" | "token" | "accesstoken" | "refreshtoken" | "credentialid" |
                "integritykey" | "sid" | "synotoken" | "secret" | "deployment" |
                "pending" | "reports" | "history" | "latest"));
            for child in map.values_mut() { scrub(child); }
        }
        Value::Array(rows) => for child in rows { scrub(child); },
        _ => {}
    }
}
fn portable(data: &Value) -> Value {
    let mut config = json!({});
    for key in FIELDS { if let Some(value) = data.get(key) { config[*key] = value.clone(); } }
    scrub(&mut config);
    if let Some(rows) = config.get_mut("profiles").and_then(Value::as_array_mut) {
        for row in rows { row["saved"] = json!(false); }
    }
    config
}
fn export(data: &Value) -> Value {
    json!({"format":"sonac-launcher-settings","version":1,"launcherVersion":env!("CARGO_PKG_VERSION"),"settings":portable(data)})
}
fn restore(current: &Value, backup: &Value) -> Result<Value> {
    if backup["format"] != "sonac-launcher-settings" || backup["version"] != 1 || !backup["settings"].is_object() {
        return Err("지원하는 소낙 런처 설정 백업 파일을 선택하세요.".into());
    }
    let config = portable(&backup["settings"]);
    if !config["usageMode"].is_null() && !matches!(config["usageMode"].as_str(), Some("nas" | "server" | "both" | "mail")) {
        return Err("백업의 사용 용도를 확인하세요.".into());
    }
    for field in ["lightMode", "skipFileConfirmations", "extractInPlace", "launchAtLogin", "backgroundExecution", "hideMenuBarIcon"] {
        if config.get(field).is_some_and(|value| !value.is_boolean()) {
            return Err("백업의 화면 및 동작 설정을 확인하세요.".into());
        }
    }
    if let Some(features) = config.get("usageFeatures") {
        if !features.is_null() && !features.as_array().is_some_and(|rows| rows.len() <= 3 && rows.iter().all(|row| matches!(row.as_str(), Some("nas"|"server"|"mail")))) {
            return Err("백업의 사용 기능을 확인하세요.".into());
        }
    }
    if let Some(value)=config.get("subtitleSettings"){subtitles::validate(value)?;}
    if let Some(schedule) = config.get("syncSchedule") { background::validate_schedule(schedule)?; }
    let mut updated = current.clone();
    for key in FIELDS {
        if let Some(value) = config.get(key) {
            if !matches!(*key, "profiles" | "workspaces" | "serverFiles") { updated[*key] = value.clone(); }
        }
    }
    let mut profiles = current["profiles"].as_array().cloned().unwrap_or_default();
    if let Some(rows) = config.get("profiles") {
        let rows = rows.as_array().ok_or("백업의 NAS 목록을 확인하세요.")?;
        for row in rows {
            let provider = row["provider"].as_str().unwrap_or("synology");
            let address = row["url"].as_str().ok_or("백업의 NAS 주소를 확인하세요.")?;
            let user = row["user"].as_str().filter(|user| !user.is_empty()).ok_or("백업의 NAS 사용자를 확인하세요.")?;
            let url = Url::parse(address).map_err(|_| "백업의 NAS 주소를 확인하세요.")?;
            if !matches!(provider,"synology"|"webdav") || url.scheme() != "https" || url.host_str().is_none() || !url.username().is_empty() || url.password().is_some()
                || row["id"] != settings::storage_profile_id(provider,address,user) {
                return Err("백업의 NAS 연결 정보를 확인하세요.".into());
            }
            if let Some(existing) = profiles.iter_mut().find(|existing| existing["id"] == row["id"]) {
                let saved = existing["saved"].clone(); *existing = row.clone(); existing["saved"] = saved;
            } else { profiles.push(row.clone()); }
        }
    }
    if profiles.len() > 30 { return Err("NAS 목록은 30개까지 불러올 수 있습니다.".into()); }
    updated["profiles"] = json!(profiles);
    for field in ["workspaces", "serverFiles"] {
        if let Some(entries) = config.get(field) {
            let entries = entries.as_object().ok_or("백업의 설정 구성을 확인하세요.")?;
            if !updated[field].is_object() { updated[field] = json!({}); }
            for (id, value) in entries {
                if field == "workspaces" {
                    if !value.is_object() { return Err("백업의 동기화 설정을 확인하세요.".into()); }
                    let integrity = updated[field][id]["integrityKey"].clone();
                    updated[field][id] = value.clone();
                    if !integrity.is_null() { updated[field][id]["integrityKey"] = integrity; }
                    else { updated[field][id].as_object_mut().unwrap().remove("integrityRevision"); }
                } else {
                    let rows = value.as_array().ok_or("백업의 프로젝트 목록을 확인하세요.")?;
                    let mut projects = updated[field][id].as_array().cloned().unwrap_or_default();
                    for row in rows {
                        if !row.is_object() || row["id"].as_str().and_then(|id| uuid::Uuid::parse_str(id).ok()).is_none() {
                            return Err("백업의 프로젝트 정보를 확인하세요.".into());
                        }
                        if let Some(existing) = projects.iter_mut().find(|existing| existing["id"] == row["id"]) {
                            let deployment = existing["deployment"].clone(); *existing = row.clone();
                            if !deployment.is_null() { existing["deployment"] = deployment; }
                        } else { projects.push(row.clone()); }
                    }
                    updated[field][id] = json!(projects);
                }
            }
        }
    }
    if let Some(accounts) = current["monitoring"].as_object() {
        for (id, account) in accounts {
            if updated["monitoring"][id].is_object() && account["webhookCredential"].is_string() {
                updated["monitoring"][id]["webhookCredential"] = account["webhookCredential"].clone();
            }
        }
    }
    updated["uiScale"] = json!(settings::ui_scale(&updated["uiScale"]));
    if updated["mediaServerUrl"]!=current["mediaServerUrl"] { updated["videoStreaming"]=json!(false); }
    updated["autoLoginPaused"] = json!(true);
    Ok(updated)
}

#[tauri::command]
pub async fn nas_settings_backup(app: AppHandle, state: State<'_, NasState>, action: String, updates: Channel<Value>) -> Result<Value> {
    if !matches!(action.as_str(), "export" | "import") { return Err("백업 작업을 선택하세요.".into()); }
    let exporting = action == "export";
    let picked = tauri::async_runtime::spawn_blocking({let app=app.clone(); move || {
        let dialog = app.dialog().file().add_filter("소낙 런처 설정", &["json"]);
        if exporting { dialog.set_title("런처 설정 백업").set_file_name("sonac-launcher-settings.json").blocking_save_file() }
        else { dialog.set_title("런처 설정 불러오기").blocking_pick_file() }
    }}).await.map_err(|_| "백업 파일 선택창을 열 수 없습니다.")?;
    let Some(picked) = picked else { return Ok(Value::Null); };
    let path = picked.into_path().map_err(|_| "로컬 설정 파일을 선택하세요.")?;
    if exporting {
        let bytes = serde_json::to_vec_pretty(&export(&app_settings(&app,&state).await?)).map_err(|_| "백업을 만들 수 없습니다.")?;
        if bytes.len() > LIMIT { return Err("백업 파일이 너무 큽니다.".into()); }
        tauri::async_runtime::spawn_blocking(move || -> Result<()> {
            let parent=path.parent().ok_or("백업 저장 위치를 확인하세요.")?;
            let mut file=tempfile::NamedTempFile::new_in(parent).map_err(|_|"백업 파일을 만들 수 없습니다.")?;
            file.write_all(&bytes).and_then(|_|file.as_file().sync_all()).map_err(|_|"백업 파일을 저장할 수 없습니다.")?;
            file.persist(path).map_err(|_|"백업 파일을 저장할 수 없습니다.")?;Ok(())
        }).await.map_err(|_|"백업 저장을 완료할 수 없습니다.")??;
        return Ok(json!({"exported":true}));
    }
    let backup: Value = tauri::async_runtime::spawn_blocking(move || -> Result<Value> {
        let file=std::fs::File::open(path).map_err(|_|"백업 파일을 읽을 수 없습니다.")?;
        let mut bytes=Vec::new();file.take((LIMIT+1) as u64).read_to_end(&mut bytes).map_err(|_|"백업 파일을 읽을 수 없습니다.")?;
        if bytes.len()>LIMIT{return Err("백업 파일은 8 MiB 이하여야 합니다.".into());}
        serde_json::from_slice(&bytes).map_err(|_|"올바른 JSON 백업 파일을 선택하세요.".into())
    }).await.map_err(|_|"백업 파일을 읽을 수 없습니다.")??;
    restore(&app_settings(&app,&state).await?,&backup)?;
    let answer=prompts::ask(&state,&updates,json!({"confirm":true,"title":"런처 설정 불러오기","message":"백업의 설정을 적용할까요?","detail":"화면·동기화·저장소·프로젝트 설정을 복원하고 NAS 연결을 종료합니다. 기존 등록 항목과 이 PC의 보안 저장소는 유지됩니다. 다른 PC에서는 비밀번호를 다시 입력해야 합니다.","action":"불러오기"})).await?;
    if answer!=true && answer["accepted"]!=true{return Ok(Value::Null);}
    let _login=state.login_operation.try_lock().map_err(|_|"로그인이 끝나거나 취소한 뒤 불러오세요.")?;
    let _transfer=state.transfers.try_lock().map_err(|_|"파일 작업이 끝난 뒤 불러오세요.")?;
    let _server=state.server.operation.try_lock().map_err(|_|"서버 작업이 끝난 뒤 불러오세요.")?;
    let mut current=state.current.lock().await;
    let mut data=state.settings.lock().await;
    let existing=match data.as_ref(){Some(data)=>data.clone(),None=>settings::load(&app)?};
    let updated=restore(&existing,&backup)?;
    settings::write(&app,&updated)?;
    *data=Some(updated.clone());drop(data);
    state.auto_login_cancelled.store(true,Ordering::Release);
    let session=current.take();drop(current);
    if let Some(session)=session{let _=session.logout().await;}
    state.media.clear();
    *state.pending_usage.lock().await=None;
    if let Some(window)=app.get_webview_window("main"){let _=window.set_zoom(settings::ui_scale(&updated["uiScale"]) as f64/100.0);}
    desktop::preference(&app,&state,"trayVisible",updated["hideMenuBarIcon"]!=true).await?;
    desktop::preference(&app,&state,"backgroundExecution",updated["backgroundExecution"].as_bool().unwrap_or(updated["hideMenuBarIcon"]!=true)).await?;
    desktop::preference(&app,&state,"launchAtLogin",updated["launchAtLogin"]==true).await?;
    drop(_login);drop(_transfer);drop(_server);
    Ok(json!({"state":nas_state(app,state.clone()).await?}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn subtitle_preferences_round_trip_and_reject_invalid_imports() {
        let value=json!({"subtitleSettings":{"fontSize":32,"backgroundOpacity":70,"offsetSeconds":-0.5,"position":"top","lines":[true,false,true]}});
        let backup=export(&value);
        assert_eq!(restore(&json!({}),&backup).unwrap()["subtitleSettings"],value["subtitleSettings"]);
        let mut invalid=backup;invalid["settings"]["subtitleSettings"]["offsetSeconds"]=json!(0.1);
        assert!(restore(&value,&invalid).is_err());
    }
    #[test]
    fn backup_round_trip_preserves_settings_without_exporting_credentials() {
        let url="https://nas.example.test:5001";let id=settings::storage_profile_id("synology",url,"user");
        let original=json!({"usageMode":"nas","lightMode":true,"uiScale":125,"profiles":[{"id":id,"provider":"synology","url":url,"user":"user","saved":true,"password":"never-export"}],"activeProfile":id,"workspaces":{&id:{"remote":"/work","automatic":true,"integrityKey":"private"}},"firebaseAccount":{"credentialId":"private"},"serverGitHub":{"token":"private"}});
        let backup=export(&original);let text=backup.to_string();assert!(!text.contains("private"));assert!(!text.contains("never-export"));
        let restored=restore(&json!({}),&backup).unwrap();assert_eq!(restored["uiScale"],125);assert_eq!(restored["profiles"][0]["saved"],false);assert_eq!(restored["workspaces"][&id]["remote"],"/work");assert_eq!(restored["autoLoginPaused"],true);
        let same_pc=restore(&original,&backup).unwrap();assert_eq!(same_pc["profiles"][0]["saved"],true);assert_eq!(same_pc["workspaces"][&id]["integrityKey"],"private");assert_eq!(same_pc["firebaseAccount"],original["firebaseAccount"]);
    }
    #[test]
    fn imported_media_origin_requires_explicit_streaming_opt_in() {
        let current=json!({"mediaServerUrl":"https://media.example.test","videoStreaming":true});
        let other=json!({"format":"sonac-launcher-settings","version":1,"settings":{"mediaServerUrl":"https://other.example.test","videoStreaming":true}});
        assert_eq!(restore(&current,&other).unwrap()["videoStreaming"],false);
        let same=export(&current);assert_eq!(restore(&current,&same).unwrap()["videoStreaming"],true);
    }
    #[test]
    fn rejects_invalid_backup_and_ignores_injected_credentials() {
        assert!(restore(&json!({}),&json!({"format":"other","version":1})).is_err());
        assert!(restore(&json!({}),&json!({"format":"sonac-launcher-settings","version":2,"settings":{}})).is_err());
        let restored=restore(&json!({}),&json!({"format":"sonac-launcher-settings","version":1,"settings":{"firebaseAccount":{"credentialId":"injected"},"workspaces":{"x":{"integrityKey":"injected"}}}})).unwrap();
        assert!(restored["firebaseAccount"].is_null());assert!(restored["workspaces"]["x"]["integrityKey"].is_null());
    }
}
