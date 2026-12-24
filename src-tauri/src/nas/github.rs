//! GitHub tokens stay in the OS credential store, never in webview state/settings.
use super::*;
fn repository(value: &str) -> Result<String> {
    let parts: Vec<_> = value.split('/').collect();
    if parts.len() != 2
        || parts[0].is_empty()
        || parts[1].is_empty()
        || [".", ".."].contains(&parts[1])
        || !parts[0]
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        || !parts[1]
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.')
        || value.len() > 256
    {
        return Err("GitHub 저장소를 선택하세요.".into());
    }
    Ok(format!("/repos/{value}"))
}
async fn request(path: &str, token: &str) -> Result<Value> {
    let client = Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(network_error)?;
    let mut response = client
        .get(format!("https://api.github.com{path}"))
        .bearer_auth(token)
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .header("User-Agent", "sonac-launcher")
        .send()
        .await
        .map_err(|_| "GitHub에 연결할 수 없습니다.")?;
    if !response.status().is_success() {
        return Err(match response.status().as_u16() {
            401 => "GitHub 토큰을 다시 연결하세요.",
            403 | 429 => "GitHub 저장소 권한과 API 사용 한도를 확인하세요.",
            404 => "GitHub 저장소나 브랜치를 찾을 수 없습니다.",
            409 => "저장소에 커밋이 없습니다.",
            _ => "GitHub 요청에 실패했습니다.",
        }
        .into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "GitHub 응답이 끊겼습니다.")?
    {
        if bytes.len() + chunk.len() > MAX_JSON {
            return Err("GitHub 응답이 너무 큽니다.".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| "GitHub 응답을 읽을 수 없습니다.".into())
}
#[tauri::command]
pub async fn github_action(
    app: AppHandle,
    state: State<'_, NasState>,
    action: String,
    input: Value,
) -> Result<Value> {
    let _guard = state
        .transfers
        .try_lock()
        .map_err(|_| "진행 중인 파일 작업이 끝난 뒤 다시 시도하세요.")?;
    let session = connection(&state).await?;
    let id = session.id();
    let mut data = app_settings(&app, &state).await?;
    if data["workspaces"][&id].is_null() {
        data["workspaces"][&id] = settings::workspace_defaults();
    }
    let account = &data["workspaces"][&id]["github"];
    let key = account["credentialId"].as_str().unwrap_or_default();
    match action.as_str() {
        "connect" => {
            let token = input.as_str().unwrap_or_default().trim();
            if !(16..=512).contains(&token.len())
                || !token
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
            {
                return Err("GitHub 개인 액세스 토큰을 입력하세요.".into());
            }
            let user = request("/user", token).await?;
            let login = user["login"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 100)
                .ok_or("GitHub 계정 정보를 읽을 수 없습니다.")?;
            let nextkey = format!("github:{id}:{}", uuid::Uuid::new_v4());
            credentials::account_store(&nextkey, token)?;
            let tracked = if account["login"] == login {
                account["tracked"].as_array().cloned().unwrap_or_default()
            } else {
                Vec::new()
            };
            let oldkey = key.to_owned();
            data["workspaces"][&id]["github"] =
                json!({"login":login,"credentialId":nextkey,"tracked":tracked});
            if let Err(error) = settings::write(&app, &data) {
                let _ = credentials::account_remove(&nextkey);
                return Err(error);
            }
            *state.settings.lock().await = Some(data);
            if !oldkey.is_empty() {
                let _ = credentials::account_remove(&oldkey);
            }
            return Ok(Value::Null);
        }
        "disconnect" => {
            let oldkey = key.to_owned();
            data["workspaces"][&id]
                .as_object_mut()
                .unwrap()
                .remove("github");
            settings::write(&app, &data)?;
            *state.settings.lock().await = Some(data);
            if !oldkey.is_empty() {
                credentials::account_remove(&oldkey)?;
            }
            return Ok(Value::Null);
        }
        _ => {}
    }
    let token = credentials::account_read(key)?.ok_or("GitHub 계정을 연결하세요.")?;
    match action.as_str() {
        "repos" => {
            let mut result = Vec::new();
            for page in 1..=100 {
                let rows=request(&format!("/user/repos?affiliation=owner,collaborator,organization_member&sort=full_name&per_page=100&page={page}"),&token).await?;
                let rows = rows.as_array().ok_or("저장소 목록을 확인할 수 없습니다.")?;
                for row in rows {
                    if let Some(name) = row["full_name"]
                        .as_str()
                        .filter(|name| repository(name).is_ok())
                    {
                        result.push(json!({"name":name,"branch":row["default_branch"],"private":row["private"]==true}));
                    }
                }
                if rows.len() < 100 {
                    return Ok(json!(result));
                }
            }
            Err("저장소 목록이 너무 큽니다.".into())
        }
        "commit" => {
            let repo = input.as_str().ok_or("저장소를 선택하세요.")?;
            let path = repository(repo)?;
            if !account["tracked"]
                .as_array()
                .is_some_and(|rows| rows.iter().any(|row| row == repo))
            {
                return Err("목록에 저장소를 추가하세요.".into());
            }
            let rows = request(&format!("{path}/commits?per_page=1"), &token).await?;
            let row = &rows[0];
            let sha = row["sha"]
                .as_str()
                .filter(|sha| sha.len() == 40 && sha.bytes().all(|b| b.is_ascii_hexdigit()))
                .ok_or("저장소에 커밋이 없습니다.")?;
            Ok(
                json!({"sha":sha,"message":row["commit"]["message"].as_str().unwrap_or_default().lines().next().unwrap_or_default(),"author":row["commit"]["author"]["name"],"date":row["commit"]["committer"]["date"]}),
            )
        }
        "track" => {
            let repo = input["repository"].as_str().ok_or("저장소를 선택하세요.")?;
            let path = repository(repo)?;
            let mut tracked = account["tracked"].as_array().cloned().unwrap_or_default();
            if input["track"] == true {
                if !tracked.iter().any(|row| row == repo) {
                    if tracked.len() >= 30 {
                        return Err("최대 30개 저장소를 표시할 수 있습니다.".into());
                    }
                    request(&path, &token).await?;
                    tracked.push(json!(repo));
                }
            } else if input["track"] == false {
                tracked.retain(|row| row != repo);
            } else {
                return Err("저장소 선택을 확인하세요.".into());
            }
            data["workspaces"][&id]["github"]["tracked"] = json!(tracked);
            settings::write(&app, &data)?;
            *state.settings.lock().await = Some(data);
            Ok(Value::Null)
        }
        _ => Err("지원하지 않는 GitHub 작업입니다.".into()),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn repository_cannot_escape_api_origin() {
        for value in [
            "a/../b",
            "a/..",
            "https://host/repo",
            "a/b?x",
            "a/b#x",
            "a/b\\c",
        ] {
            assert!(repository(value).is_err());
        }
        assert_eq!(
            repository("RedNoti/Sonac_Launcher").unwrap(),
            "/repos/RedNoti/Sonac_Launcher"
        );
    }
}

pub(super) async fn source_archive(app:&AppHandle,state:&NasState,repository:&str,branch:&str)->Result<Vec<u8>>{
    let path=self::repository(repository)?;let session=connection(state).await?;let id=session.id();let data=app_settings(app,state).await?;let credential=data["workspaces"][&id]["github"]["credentialId"].as_str().ok_or("GitHub 계정을 연결하세요.")?;let token=credentials::account_read(credential)?.ok_or("GitHub 계정을 다시 연결하세요.")?;
    let mut commits=Url::parse(&format!("https://api.github.com{path}/commits")).map_err(|_|"GitHub 주소를 확인하세요.")?;commits.query_pairs_mut().append_pair("per_page","1");if !branch.is_empty(){commits.query_pairs_mut().append_pair("sha",branch);}
    let rows=request(&format!("{}?{}",commits.path(),commits.query().unwrap_or_default()),&token).await?;let sha=rows[0]["sha"].as_str().filter(|sha|sha.len()==40&&sha.bytes().all(|b|b.is_ascii_hexdigit())).ok_or("저장소에 커밋이 없습니다.")?;
    let client=Client::builder().https_only(true).redirect(reqwest::redirect::Policy::none()).connect_timeout(Duration::from_secs(8)).timeout(Duration::from_secs(300)).build().map_err(network_error)?;
    let response=client.get(format!("https://api.github.com{path}/zipball/{sha}")).bearer_auth(&token).header("User-Agent","sonac-launcher").send().await.map_err(|_|"GitHub 파일에 연결할 수 없습니다.")?;
    let mut response=if response.status()==302{let url=response.headers().get(header::LOCATION).and_then(|value|value.to_str().ok()).and_then(|value|Url::parse(value).ok()).filter(|url|url.origin().ascii_serialization()=="https://codeload.github.com"&&url.username().is_empty()&&url.password().is_none()).ok_or("GitHub 압축 파일 주소를 확인할 수 없습니다.")?;client.get(url).header("User-Agent","sonac-launcher").send().await.map_err(|_|"GitHub 압축 파일에 연결할 수 없습니다.")?}else{response};
    if !response.status().is_success(){return Err("GitHub 압축 파일을 내려받을 수 없습니다.".into());}let mut bytes=Vec::new();while let Some(chunk)=response.chunk().await.map_err(|_|"GitHub 파일 전송이 끊겼습니다.")?{if bytes.len()+chunk.len()>128*1024*1024{return Err("GitHub 압축 파일이 128 MiB를 초과합니다.".into());}bytes.extend_from_slice(&chunk);}Ok(bytes)
}
pub(super) async fn source_access(app:&AppHandle,state:&NasState,repository:&str)->Result<()> {
    let path=self::repository(repository)?;let session=connection(state).await?;let id=session.id();let data=app_settings(app,state).await?;let credential=data["workspaces"][&id]["github"]["credentialId"].as_str().ok_or("GitHub 계정을 연결하세요.")?;let token=credentials::account_read(credential)?.ok_or("GitHub 계정을 다시 연결하세요.")?;request(&path,&token).await?;Ok(())
}
