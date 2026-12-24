use super::*;
use tauri::ipc::Channel;
fn web_link(value: &Value) -> Result<String> {
    let value = value
        .as_str()
        .filter(|s| s.len() <= 2048 && !s.chars().any(char::is_control))
        .ok_or("바로가기 주소를 확인하세요.")?;
    let url = Url::parse(value).map_err(|_| "HTTP 또는 HTTPS 주소를 입력하세요.")?;
    if !["https", "http"].contains(&url.scheme())
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("계정 정보가 없는 HTTP 또는 HTTPS 주소를 입력하세요.".into());
    }
    Ok(url.into())
}
pub(super) fn clean(input: &Value) -> Result<Value> {
    let shortcuts = input["shortcuts"]
        .as_array()
        .filter(|rows| rows.len() <= 30)
        .ok_or("런처 구성 형식을 확인하세요.")?;
    if input["version"] != 1 {
        return Err("런처 구성 버전을 확인하세요.".into());
    }
    let mut result = json!({"version":1,"links":{},"shortcuts":[]});
    for id in ["dsm", "drive", "photos", "containers", "github", "nas-git"] {
        if input["links"][id].as_str().is_some_and(|v| !v.is_empty()) {
            result["links"][id] = json!(web_link(&input["links"][id])?);
        }
    }
    let mut ids = std::collections::HashSet::new();
    for item in shortcuts {
        let id = item["id"].as_str().unwrap_or_default();
        let label = item["name"].as_str().unwrap_or_default().trim();
        let group = item["group"].as_str().unwrap_or_default();
        if id.is_empty()
            || id.len() > 48
            || !id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            || !ids.insert(id)
            || label.is_empty()
            || label.chars().count() > 40
            || label.chars().any(char::is_control)
            || !["synology", "files", "git"].contains(&group)
        {
            return Err("바로가기 이름이나 그룹을 확인하세요.".into());
        }
        result["shortcuts"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":id,"name":label,"group":group,"url":web_link(&item["url"])?}));
    }
    Ok(result)
}
#[tauri::command]
pub async fn nas_layout(
    app: AppHandle,
    state: State<'_, NasState>,
    input: Value,
    updates: Channel<Value>,
) -> Result<Value> {
    let value = clean(&input)?;
    let _guard = state
        .transfers
        .try_lock()
        .map_err(|_| "진행 중인 작업이 끝난 뒤 구성을 저장하세요.")?;
    let session = connection(&state).await?;
    let id = session.id();
    let mut data = app_settings(&app, &state).await?;
    if data["workspaces"][&id].is_null() {
        data["workspaces"][&id] = settings::workspace_defaults();
    }
    if let Some(folder) = data["workspaces"][&id]["remote"]
        .as_str()
        .filter(|folder| !folder.is_empty())
    {
        if !valid_folder(folder) || folder == "/" {
            return Err("구성을 게시할 공유 폴더를 확인하세요.".into());
        }
        if session.remote_writes.load(Ordering::Relaxed) && files::confirm(&app,&state,&updates,json!({"title":"런처 구성 게시","message":"바로가기 설정을 NAS에 게시할까요?","detail":format!("{folder}/sonac-launcher.config.json"),"action":"게시"})).await? {
            let mut file=tempfile::NamedTempFile::new().map_err(|e|e.to_string())?;
            serde_json::to_writer_pretty(&mut file,&value).map_err(|e|e.to_string())?;
            if !session.remote_writes.load(Ordering::Relaxed){return Err("NAS 쓰기가 꺼져 있습니다.".into());}
            session.upload_file(folder,file.path(),"sonac-launcher.config.json",true,&updates,0).await?;
        }
    }
    // Prompt may have changed skipFileConfirmations in the same settings record.
    data = app_settings(&app, &state).await?;
    if data["workspaces"][&id].is_null() {
        data["workspaces"][&id] = settings::workspace_defaults();
    }
    data["workspaces"][&id]["layout"] = value;
    settings::write(&app, &data)?;
    *state.settings.lock().await = Some(data.clone());
    nas_state(app, state.clone()).await
}
#[tauri::command]
pub async fn nas_open_link(
    app: AppHandle,
    state: State<'_, NasState>,
    action: String,
) -> Result<()> {
    let url=match action.as_str(){
        "githubClassicToken"=>"https://github.com/settings/tokens/new?scopes=repo".to_owned(),
        "githubToken"|"serverGitHubToken"=>"https://github.com/settings/personal-access-tokens/new?name=sonac%20launcher&contents=read&metadata=read".to_owned(),
        "githubShortcut"=>{
            let session=connection(&state).await?;let id=session.id();
            let data=app_settings(&app,&state).await?;let url=web_link(&data["workspaces"][&id]["layout"]["links"]["github"])?;
            let parsed=Url::parse(&url).map_err(|_|"GitHub 주소를 확인하세요.")?;
            if parsed.origin().ascii_serialization()!="https://github.com" || parsed.query().is_some() || parsed.fragment().is_some() {return Err("쿼리가 없는 github.com HTTPS 주소를 사용하세요.".into());} url
        },_=>return Err("지원하지 않는 바로가기입니다.".into())
    };
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|_| "브라우저에서 주소를 열 수 없습니다.".into())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn layouts_reject_unsafe_urls_and_duplicate_ids() {
        let row = json!({"id":"demo","name":"NAS","group":"synology","url":"https://example.test"});
        assert!(clean(&json!({"version":1,"links":{},"shortcuts":[row.clone()]})).is_ok());
        assert!(clean(&json!({"version":1,"links":{},"shortcuts":[row.clone(),row]})).is_err());
        for url in [
            "javascript:alert(1)",
            "file:///tmp/x",
            "https://user:password@example.test",
        ] {
            assert!(web_link(&json!(url)).is_err());
        }
    }
}
