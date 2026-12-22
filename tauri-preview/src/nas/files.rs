use super::*;
use tauri::ipc::Channel;

async fn discover(session: &NasSession, name: &'static str) -> Result<Api> {
    let response = session
        .client
        .get(
            session
                .origin
                .join("/webapi/query.cgi")
                .map_err(|_| "DSM 주소를 확인하세요.")?,
        )
        .query(&[
            ("api", "SYNO.API.Info"),
            ("version", "1"),
            ("method", "query"),
            ("query", name),
        ])
        .send()
        .await
        .map_err(network_error)?;
    api(&dsm_data(response).await?, &session.origin, name, 2)
}

fn name(input: &str) -> Result<&str> {
    let name = super::transfers::local_name(input.trim())?;
    if ["sonac-launcher.config.json", ".sonac-files.json"]
        .iter()
        .any(|reserved| name.eq_ignore_ascii_case(reserved))
    {
        return Err("런처에서 관리하는 설정 파일은 변경할 수 없습니다.".into());
    }
    Ok(name)
}

fn require_writes(session: &NasSession) -> Result<()> {
    if session.remote_writes.load(Ordering::Relaxed) {
        Ok(())
    } else {
        Err("NAS 쓰기가 꺼져 있습니다.".into())
    }
}

pub(super) async fn confirm(
    app: &AppHandle,
    state: &NasState,
    updates: &Channel<Value>,
    mut details: Value,
) -> Result<bool> {
    if app_settings(app, state).await?["skipFileConfirmations"] == true {
        return Ok(true);
    }
    details["confirm"] = json!(true);
    details["fileOperation"] = json!(true);
    details["allowSkipFileConfirmation"] = json!(true);
    let result = super::prompts::ask(state, updates, details).await?;
    let accepted = result == true || result["accepted"] == true;
    if accepted && result["skipNext"] == true {
        let mut data = app_settings(app, state).await?;
        data["skipFileConfirmations"] = json!(true);
        settings::write(app, &data)?;
        *state.settings.lock().await = Some(data);
    }
    Ok(accepted)
}

#[tauri::command]
pub async fn nas_mkdir(
    app: AppHandle,
    state: State<'_, NasState>,
    folder: String,
    input: String,
    updates: Channel<Value>,
) -> Result<bool> {
    let _guard = state
        .transfers
        .try_lock()
        .map_err(|_| "진행 중인 파일 작업이 끝난 뒤 다시 시도하세요.")?;
    if folder == "/" || !valid_folder(&folder) {
        return Err("공유 폴더 안에서 새 폴더를 만드세요.".into());
    }
    let name = name(&input)?;
    let entries = list_with_recovery(&state, &folder).await?;
    if entries.iter().any(|entry| {
        entry["name"]
            .as_str()
            .is_some_and(|item| item.to_lowercase() == name.to_lowercase())
    }) {
        return Err("같은 이름의 항목이 이미 있습니다.".into());
    }
    let session = connection(&state).await?;
    require_writes(&session)?;
    if !confirm(&app,&state,&updates,json!({"title":"NAS 폴더 만들기","message":"새 폴더를 만들까요?","detail":format!("{folder}/{name}"),"action":"폴더 만들기"})).await? { return Ok(false); }
    require_writes(&session)?;
    let endpoint = session
        .mkdir
        .as_ref()
        .ok_or("이 NAS에서 폴더 만들기를 사용할 수 없습니다.")?;
    session
        .request(
            endpoint,
            "create",
            &[
                ("folder_path", &json!([folder]).to_string()),
                ("name", &json!([name]).to_string()),
            ],
        )
        .await?;
    Ok(true)
}

#[tauri::command]
pub async fn nas_rename(
    state: State<'_, NasState>,
    folder: String,
    selected: String,
    input: String,
) -> Result<bool> {
    let _guard = state
        .transfers
        .try_lock()
        .map_err(|_| "진행 중인 파일 작업이 끝난 뒤 다시 시도하세요.")?;
    if folder == "/" || !valid_folder(&folder) {
        return Err("공유 폴더 안에서 이름을 바꿀 항목을 선택하세요.".into());
    }
    let target = name(&input)?;
    let entries = list_with_recovery(&state, &folder).await?;
    let entry = entries
        .iter()
        .find(|entry| entry["path"] == selected)
        .ok_or("선택한 파일이 바뀌었습니다. 새로고침하세요.")?;
    name(
        entry["name"]
            .as_str()
            .ok_or("NAS 파일 이름을 확인하세요.")?,
    )?;
    if entry["name"] == target {
        return Ok(true);
    }
    if entries.iter().any(|row| {
        row["path"] != selected
            && row["name"]
                .as_str()
                .is_some_and(|item| item.to_lowercase() == target.to_lowercase())
    }) {
        return Err("같은 이름의 항목이 이미 있습니다.".into());
    }
    let session = connection(&state).await?;
    require_writes(&session)?;
    let endpoint = discover(&session, "SYNO.FileStation.Rename").await?;
    let field = |value: &str| {
        if endpoint.version == "2" {
            json!([value]).to_string()
        } else {
            value.to_owned()
        }
    };
    session
        .request(
            &endpoint,
            "rename",
            &[("path", &field(&selected)), ("name", &field(target))],
        )
        .await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn mutations_cannot_change_launcher_metadata_or_reserved_paths() {
        for value in [
            "../other",
            ".sonac-files.json",
            "SONAC-LAUNCHER.CONFIG.JSON",
            ".ssh",
            "CON.txt",
        ] {
            assert!(name(value).is_err());
        }
        assert_eq!(name(" 새 폴더 ").unwrap(), "새 폴더");
    }
}
