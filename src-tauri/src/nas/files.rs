use super::*;
use tauri::ipc::Channel;

pub(super) async fn discover(session: &NasSession, name: &'static str) -> Result<Api> {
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
    api(&dsm_data(response).await?, &session.origin, name, if name == "SYNO.FileStation.Sharing" { 3 } else { 2 })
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
    if (folder == "/" && connection(&state).await?.provider=="synology") || !valid_folder(&folder) {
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
    if session.dav.is_some(){session.create_folder(&folder,name).await?;return Ok(true);}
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
    if (folder == "/" && connection(&state).await?.provider=="synology") || !valid_folder(&folder) {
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
    if let Some(dav)=&session.dav{dav.move_file(&selected,&format!("{}/{target}",folder.trim_end_matches('/')),entry["directory"]==true,false).await?;return Ok(true);}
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

fn selected(entries: &[Value], paths: &[String]) -> Result<Vec<Value>> {
    let mut seen = std::collections::HashSet::new();
    if paths.is_empty() || paths.len() > 1000 {
        return Err("작업할 항목을 선택하세요. (최대 1,000개)".into());
    }
    paths
        .iter()
        .map(|path| {
            if !seen.insert(path) {
                return Err("선택 항목이 중복됐습니다.".into());
            }
            let entry = entries
                .iter()
                .find(|row| row["path"] == *path)
                .ok_or("선택한 항목이 바뀌었습니다. 새로고침하세요.")?;
            name(entry["name"].as_str().ok_or("파일 이름을 확인하세요.")?)?;
            Ok(entry.clone())
        })
        .collect()
}
fn task_id(data: &Value) -> Result<&str> {
    data["taskid"]
        .as_str()
        .or_else(|| data["task_id"].as_str())
        .filter(|id| !id.is_empty() && id.len() <= 256 && !id.chars().any(char::is_control))
        .ok_or_else(|| "NAS 작업 ID를 확인할 수 없습니다.".into())
}
async fn wait_task(
    session: &NasSession,
    endpoint: &Api,
    task: &str,
    updates: &Channel<Value>,
    direction: &str,
    folder: &str,
) -> Result<()> {
    let deadline = std::time::Instant::now() + Duration::from_secs(3600);
    loop {
        let data = session
            .request(endpoint, "status", &[("taskid", &json!(task).to_string())])
            .await?;
        if data["errors"]
            .as_array()
            .is_some_and(|rows| !rows.is_empty())
            || data["error"].is_object()
        {
            return Err(
                "NAS 파일 작업을 완료하지 못했습니다. 파일 목록과 권한을 확인하세요.".into(),
            );
        }
        match data["finished"].as_bool() {
            Some(true) => return Ok(()),
            Some(false) => {}
            None => return Err("NAS 작업 상태를 읽을 수 없습니다.".into()),
        }
        let percent = data["progress"]
            .as_f64()
            .filter(|value| value.is_finite() && *value >= 0.0 && *value <= 1.0)
            .map(|value| (value * 100.0).round() as u64);
        let _=updates.send(json!({"direction":direction,"name":folder,"bytes":percent.unwrap_or(0),"total":percent.map(|_|100)}));
        if std::time::Instant::now() >= deadline {
            return Err(
                "NAS 작업 확인 시간이 초과됐습니다. NAS에서 작업 상태를 확인하세요.".into(),
            );
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}
#[tauri::command]
pub async fn nas_move(
    app: AppHandle,
    state: State<'_, NasState>,
    folder: String,
    paths: Vec<String>,
    destination: String,
    copy: bool,
    updates: Channel<Value>,
) -> Result<Value> {
    let _guard = state
        .transfers
        .try_lock()
        .map_err(|_| "진행 중인 파일 작업이 끝난 뒤 다시 시도하세요.")?;
    if folder == "/"
        || destination == "/"
        || folder == destination
        || !valid_folder(&folder)
        || !valid_folder(&destination)
    {
        return Err("다른 NAS 폴더를 선택하세요.".into());
    }
    let entries = selected(&list_with_recovery(&state, &folder).await?, &paths)?;
    if paths
        .iter()
        .any(|path| destination == *path || destination.starts_with(&format!("{path}/")))
    {
        return Err("폴더를 자기 자신이나 하위 폴더로 옮길 수 없습니다.".into());
    }
    let session = connection(&state).await?;
    require_writes(&session)?;
    let action = if copy { "복사" } else { "이동" };
    if !confirm(&app,&state,&updates,json!({"title":format!("NAS 항목 {action}"),"message":format!("{}개 항목을 {action}할까요?",entries.len()),"detail":destination,"action":action})).await? { return Ok(Value::Null); }
    let siblings = list_with_recovery(&state, &destination).await?;
    if entries.iter().any(|row| {
        siblings.iter().any(|sibling| {
            sibling["name"].as_str().unwrap_or_default().to_lowercase()
                == row["name"].as_str().unwrap_or_default().to_lowercase()
        })
    }) {
        return Err("대상 폴더에 같은 이름의 항목이 있습니다.".into());
    }
    let session = connection(&state).await?;
    require_writes(&session)?;
    if let Some(dav)=&session.dav{let mut moved=0;for entry in &entries{let path=entry["path"].as_str().ok_or("이동할 파일 경로를 확인하세요.")?;let name=entry["name"].as_str().ok_or("이동할 파일 이름을 확인하세요.")?;require_writes(&session)?;dav.move_file(path,&format!("{}/{name}",destination.trim_end_matches('/')),entry["directory"]==true,copy).await?;moved+=1;}return Ok(json!({"moved":moved,"total":entries.len()}));}
    let endpoint = discover(&session, "SYNO.FileStation.CopyMove").await?;
    let data = session
        .request(
            &endpoint,
            "start",
            &[
                ("path", &json!(paths).to_string()),
                ("dest_folder_path", &json!(destination).to_string()),
                ("remove_src", if copy { "false" } else { "true" }),
                ("overwrite", "false"),
                ("accurate_progress", "true"),
            ],
        )
        .await?;
    wait_task(
        &session,
        &endpoint,
        task_id(&data)?,
        &updates,
        if copy { "copy" } else { "move" },
        &destination,
    )
    .await?;
    let listing = list_with_recovery(&state, if copy { &destination } else { &folder }).await?;
    let completed = entries
        .iter()
        .filter(|entry| listing.iter().any(|row| row["name"] == entry["name"]) == copy)
        .count();
    Ok(json!({"moved":completed,"total":entries.len()}))
}
#[tauri::command]
pub async fn nas_extract(
    app: AppHandle,
    state: State<'_, NasState>,
    folder: String,
    selected: String,
    destination: String,
    updates: Channel<Value>,
) -> Result<Value> {
    let _guard = state
        .transfers
        .try_lock()
        .map_err(|_| "진행 중인 파일 작업이 끝난 뒤 다시 시도하세요.")?;
    if folder == "/"
        || !valid_folder(&folder)
        || !["here", "folder"].contains(&destination.as_str())
    {
        return Err("공유 폴더 안에서 ZIP 파일과 압축을 풀 위치를 선택하세요.".into());
    }
    let listing = list_with_recovery(&state, &folder).await?;
    let entries = self::selected(&listing, &[selected.clone()])?;
    let entry = &entries[0];
    let filename = entry["name"].as_str().unwrap_or_default();
    if entry["directory"] == true || !filename.to_lowercase().ends_with(".zip") {
        return Err("ZIP 파일을 선택하세요.".into());
    }
    let session = connection(&state).await?;
    require_writes(&session)?;
    let dirname = if destination == "folder" {
        Some(name(&filename[..filename.len() - 4])?.to_owned())
    } else {
        None
    };
    if dirname.as_ref().is_some_and(|name| {
        listing.iter().any(|row| {
            row["name"].as_str().unwrap_or_default().to_lowercase() == name.to_lowercase()
        })
    }) {
        return Err("같은 이름의 폴더가 이미 있습니다.".into());
    }
    if !confirm(&app,&state,&updates,json!({"title":"NAS 압축 풀기","message":"ZIP 파일의 압축을 풀까요?","detail":selected,"action":"압축 풀기"})).await? { return Ok(Value::Null); }
    if session.dav.is_some(){return extract_webdav(&session,entry,&folder,dirname.as_deref(),&updates).await;}
    let target = dirname
        .as_ref()
        .map(|name| format!("{folder}/{name}"))
        .unwrap_or(folder.clone());
    if let Some(dirname) = &dirname {
        let endpoint = session
            .mkdir
            .as_ref()
            .ok_or("폴더 만들기 API를 사용할 수 없습니다.")?;
        require_writes(&session)?;
        session
            .request(
                endpoint,
                "create",
                &[
                    ("folder_path", &json!([folder]).to_string()),
                    ("name", &json!([dirname]).to_string()),
                ],
            )
            .await?;
    }
    let endpoint = discover(&session, "SYNO.FileStation.Extract").await?;
    require_writes(&session)?;
    let data = session
        .request(
            &endpoint,
            "start",
            &[
                ("file_path", &json!(selected).to_string()),
                ("dest_folder_path", &json!(target).to_string()),
                ("keep_dir", "true"),
                ("create_subfolder", "false"),
                ("overwrite", "false"),
            ],
        )
        .await?;
    wait_task(
        &session,
        &endpoint,
        task_id(&data)?,
        &updates,
        "extract",
        &target,
    )
    .await?;
    Ok(json!(dirname))
}
#[tauri::command]
pub async fn nas_delete(
    app: AppHandle,
    state: State<'_, NasState>,
    source: String,
    folder: String,
    paths: Vec<String>,
    updates: Channel<Value>,
) -> Result<Value> {
    let _guard = state
        .transfers
        .try_lock()
        .map_err(|_| "진행 중인 파일 작업이 끝난 뒤 다시 시도하세요.")?;
    if !valid_folder(&folder)
        || !["remote", "local"].contains(&source.as_str())
        || (source == "remote" && folder == "/" && connection(&state).await?.provider=="synology")
    {
        return Err("삭제할 항목을 확인하세요.".into());
    }
    let (entries, directory) = if source == "remote" {
        (
            selected(&list_with_recovery(&state, &folder).await?, &paths)?,
            None,
        )
    } else {
        let listing =
            super::transfers::nas_list_local(app.clone(), state.clone(), folder.clone()).await?;
        let root =
            std::path::PathBuf::from(listing["root"].as_str().ok_or("저장 폴더를 확인하세요.")?);
        let target = root.join(folder.trim_start_matches('/'));
        (
            selected(
                listing["entries"]
                    .as_array()
                    .ok_or("파일 목록을 확인하세요.")?,
                &paths,
            )?,
            Some(target),
        )
    };
    let session = connection(&state).await?;
    if source == "remote" {
        require_writes(&session)?;
    }
    if !confirm(&app,&state,&updates,json!({"title":"항목 삭제","message":format!("선택한 {}개 항목을 삭제할까요?",entries.len()),"detail":if source=="local" {"이 PC의 휴지통으로 이동합니다."} else {"NAS에서 폴더 내부 파일까지 삭제합니다."},"action":"삭제"})).await? { return Ok(Value::Null); }
    let refreshed = if source == "remote" {
        list_with_recovery(&state, &folder).await?
    } else {
        super::transfers::nas_list_local(app.clone(), state.clone(), folder.clone()).await?
            ["entries"]
            .as_array()
            .cloned()
            .unwrap_or_default()
    };
    let latest = selected(&refreshed, &paths)?;
    if entries != latest {
        return Err("확인하는 동안 파일이 변경됐습니다. 다시 선택하세요.".into());
    }
    let session = connection(&state).await?;
    let endpoint = if source == "remote" && session.dav.is_none() {
        Some(discover(&session, "SYNO.FileStation.Delete").await?)
    } else {
        None
    };
    let mut deleted = 0;
    let mut errors = Vec::new();
    for row in entries {
        let result = if let (Some(directory), None) = (&directory, &endpoint) {
            let path = directory.join(row["name"].as_str().ok_or("파일 이름을 확인하세요.")?);
            let canonical = tokio::fs::canonicalize(&path)
                .await
                .map_err(|_| "선택한 파일을 확인하세요.")?;
            if dunce::simplified(&canonical).parent() != Some(dunce::simplified(directory)) {
                return Err("저장 폴더 밖의 항목은 삭제할 수 없습니다.".into());
            }
            tauri::async_runtime::spawn_blocking(move || {
                trash::delete(&path).map_err(|_| "파일을 휴지통으로 옮길 수 없습니다.".to_owned())
            })
            .await
            .map_err(|e| e.to_string())?
        } else if let Some(dav)=&session.dav {
            require_writes(&session)?;
            let response=dav.send("DELETE",row["path"].as_str().ok_or("파일 경로를 확인하세요.")?,row["directory"]==true,&[],None).await;
            response.and_then(|response|if response.status().as_u16()==207{Err("WebDAV에서 일부 항목을 삭제하지 못했습니다.".into())}else{Ok(())})
        } else {
            require_writes(&session)?;
            session
                .request(
                    endpoint.as_ref().unwrap(),
                    "delete",
                    &[
                        ("path", &json!([row["path"]]).to_string()),
                        (
                            "recursive",
                            if row["directory"] == true {
                                "true"
                            } else {
                                "false"
                            },
                        ),
                    ],
                )
                .await
                .map(|_| ())
        };
        match result {
            Ok(()) => deleted += 1,
            Err(error) => errors.push(format!(
                "{} · {error}",
                row["name"].as_str().unwrap_or_default()
            )),
        }
    }
    Ok(json!({"deleted":deleted,"errors":errors}))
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

async fn extract_webdav(session:&NasSession,entry:&Value,folder:&str,dirname:Option<&str>,updates:&Channel<Value>)->Result<Value>{
    let dav=session.dav.as_ref().ok_or("WebDAV 연결을 확인하세요.")?;
    if entry["size"].as_u64().unwrap_or(u64::MAX)>128*1024*1024{return Err("WebDAV에서는 128 MiB 이하의 ZIP을 선택하세요.".into());}
    let mut response=session.file_response(entry["path"].as_str().ok_or("ZIP 경로를 확인하세요.")?).await?;let mut bytes=Vec::new();while let Some(chunk)=response.chunk().await.map_err(network_error)?{if bytes.len()+chunk.len()>128*1024*1024{return Err("ZIP 파일이 너무 큽니다.".into());}bytes.extend_from_slice(&chunk);}
    let temp=tempfile::tempdir().map_err(|e|e.to_string())?;let local=temp.path().to_path_buf();let unpack=local.clone();tauri::async_runtime::spawn_blocking(move||super::server::extract(&bytes,&unpack)).await.map_err(|_|"ZIP 압축을 풀 수 없습니다.")??;
    let staged=dirname.map(|_|format!("sonac-extract-{}",uuid::Uuid::new_v4()));let target=staged.as_ref().map(|name|if folder=="/"{format!("/{name}")}else{format!("{folder}/{name}")}).unwrap_or(folder.to_owned());
    if let Some(name)=staged.as_ref(){require_writes(session)?;session.create_folder(folder,name).await?;}else{let rows=session.files(folder).await?;let mut entries=tokio::fs::read_dir(&local).await.map_err(|_|"압축 파일 목록을 읽을 수 없습니다.")?;while let Some(entry)=entries.next_entry().await.map_err(|_|"압축 파일 목록을 읽을 수 없습니다.")?{if rows.iter().any(|row|row["name"].as_str().unwrap_or_default().to_lowercase()==entry.file_name().to_string_lossy().to_lowercase()){return Err("같은 이름의 항목이 이미 있습니다.".into());}}}
    let result:Result<()>=async{let mut pending=vec![(local,target.clone())];let mut index=0;while let Some((local,remote))=pending.pop(){let mut entries=tokio::fs::read_dir(local).await.map_err(|_|"압축 파일을 읽을 수 없습니다.")?;while let Some(entry)=entries.next_entry().await.map_err(|_|"압축 파일을 읽을 수 없습니다.")?{index+=1;if index>20000{return Err("압축 파일 항목이 너무 많습니다.".into());}let name=entry.file_name().to_str().ok_or("압축 파일 이름을 확인하세요.")?.to_owned();require_writes(session)?;if entry.file_type().await.map_err(|_|"압축 파일을 확인하세요.")?.is_dir(){session.create_folder(&remote,&name).await?;pending.push((entry.path(),format!("{}/{name}",remote.trim_end_matches('/'))));}else{session.upload_file(&remote,&entry.path(),&name,false,updates,index).await?;}}}
        if let Some(dirname)=dirname{let final_path=format!("{}/{dirname}",folder.trim_end_matches('/'));dav.move_file(&target,&final_path,true,false).await?;}Ok(())}.await;
    if result.is_err()&&staged.is_some(){let _=dav.send("DELETE",&target,true,&[],None).await;}result?;Ok(json!(dirname))
}


/// Create DSM's own sharing link using the current authenticated NAS session.
#[tauri::command]
pub async fn nas_share(
    state: State<'_, NasState>, folder: String, selected: String,
    password: String, expires: String,
) -> Result<Value> {
    let session = connection(&state).await?;
    if session.provider != "synology" || session.dav.is_some() {
        return Err("공유 링크는 Synology NAS에서 사용할 수 있습니다.".into());
    }
    if !valid_folder(&folder) || !valid_folder(&selected) || selected == "/" {
        return Err("공유할 파일 또는 폴더를 선택하세요.".into());
    }
    if password.len() > 128 || !valid_share_date(&expires) {
        return Err("비밀번호 또는 만료일을 확인하세요.".into());
    }
    let entries = list_with_recovery(&state, &folder).await?;
    if !entries.iter().any(|entry| entry["path"] == selected) {
        return Err("선택한 항목이 바뀌었습니다. 새로고침하세요.".into());
    }
    create_sharing(&session, &selected, &password, &expires).await
}
async fn create_sharing(session: &NasSession, selected: &str, password: &str, expires: &str) -> Result<Value> {
    let endpoint = discover(session, "SYNO.FileStation.Sharing").await?;
    let paths = json!([selected]).to_string();
    let secret = json!(password).to_string();
    let date = json!(if expires.is_empty() { "0" } else { expires }).to_string();
    let result = session.request(&endpoint, "create", &[("path", &paths), ("password", &secret), ("date_expired", &date)]).await?;
    let link = result["links"].as_array().and_then(|links| links.first()).ok_or("NAS가 공유 링크를 반환하지 않았습니다.")?;
    if link["error"].as_u64().unwrap_or(0) != 0 {
        return Err("NAS에서 공유 링크를 만들지 못했습니다. 공유 권한을 확인하세요.".into());
    }
    let url = link["url"].as_str().ok_or("공유 링크 주소를 확인하세요.")?;
    let parsed = Url::parse(url).map_err(|_| "공유 링크 주소를 확인하세요.")?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() || !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("공유 링크 주소를 확인하세요.".into());
    }
    Ok(json!({"url":url,"path":selected}))
}
fn valid_share_date(value: &str) -> bool {
    if value.is_empty() { return true; }
    let bytes = value.as_bytes();
    if bytes.len()!=10 || bytes[4]!=b'-' || bytes[7]!=b'-' { return false; }
    if !bytes.iter().enumerate().all(|(i,b)| i==4 || i==7 || b.is_ascii_digit()) { return false; }
    let year = value[..4].parse::<u32>().unwrap_or(0);
    let month = value[5..7].parse::<u32>().unwrap_or(0);
    let day = value[8..].parse::<u32>().unwrap_or(0);
    let max = match month { 4|6|9|11=>30, 2=>if year%4==0 && (year%100!=0 || year%400==0) {29} else {28}, 1|3|5|7|8|10|12=>31, _=>0 };
    year>=1970 && day>0 && day<=max
}
#[cfg(test)]
mod sharing_tests {
    use super::*;
    #[test]
    fn creates_file_and_folder_links_with_authenticated_dsm_v3() {
        use std::{io::{BufRead, BufReader, Read, Write}, net::TcpListener};
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let server = std::thread::spawn(move || {
            for step in 0..8 {
                let (socket, _) = listener.accept().unwrap();
                socket.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let mut reader = BufReader::new(socket);
                let mut request = String::new(); reader.read_line(&mut request).unwrap();
                let mut headers = String::new();
                loop { let mut line=String::new(); reader.read_line(&mut line).unwrap(); if line=="\r\n" { break; } assert!(!line.is_empty()); headers.push_str(&line.to_ascii_lowercase()); }
                let length = headers.lines().find_map(|line| line.strip_prefix("content-length:")?.trim().parse::<usize>().ok()).unwrap_or(0);
                let mut body=vec![0;length]; reader.read_exact(&mut body).unwrap();
                let form: std::collections::HashMap<String,String> = Url::parse(&format!("http://test/?{}",String::from_utf8(body).unwrap())).unwrap().query_pairs().into_owned().collect();
                let data = if request.starts_with("GET ") {
                    json!({(AUTH):{"path":"auth.cgi","minVersion":3,"maxVersion":7},(LIST):{"path":"entry.cgi","minVersion":2,"maxVersion":2},"SYNO.FileStation.Sharing":{"path":"entry.cgi","minVersion":1,"maxVersion":3}})
                } else {
                    match form["method"].as_str() {
                        "login"=>json!({"sid":"sharing-session","synotoken":"sharing-token"}),
                        "list_share"=>json!({"shares":[],"total":0}),
                        "logout"=>json!({}),
                        "create"=>{
                            assert!(headers.contains("cookie: id=sharing-session"));
                            assert!(headers.contains("x-syno-token: sharing-token"));
                            assert_eq!(form["api"],"SYNO.FileStation.Sharing"); assert_eq!(form["version"],"3");
                            let expected = if step==4 { "/Shared/clip.mp4" } else { "/Shared/영상" };
                            assert_eq!(serde_json::from_str::<Value>(&form["path"]).unwrap(), json!([expected]));
                            assert_eq!(form["password"], if step==4 { "\"sample\"" } else { "\"\"" });
                            assert_eq!(form["date_expired"], if step==4 { "\"2027-01-31\"" } else { "\"0\"" });
                            json!({"links":[{"path":expected,"error":0,"url":"https://nas.test/sharing/example"}]})
                        },
                        method=>panic!("Unexpected {method}"),
                    }
                };
                let body=json!({"success":true,"data":data}).to_string();
                write!(reader.into_inner(),"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",body.len()).unwrap();
            }
        });
        tauri::async_runtime::block_on(async {
            let secret=credentials::NasSecret{password:"fixture".into(),device_id:String::new()};
            let session=NasSession::authenticate(Client::builder().timeout(Duration::from_secs(5)).build().unwrap(),origin,"Test","fixture",&secret,"",false).await.unwrap();
            for (path,password,expires) in [("/Shared/clip.mp4","sample","2027-01-31"),("/Shared/영상","","")] {
                assert_eq!(create_sharing(&session,path,password,expires).await.unwrap()["url"],"https://nas.test/sharing/example");
            }
            session.logout().await.unwrap();
        });
        server.join().unwrap();
    }
    #[test]
    fn validates_share_expiration() {
        for value in ["", "2028-02-29", "2026-12-31"] { assert!(valid_share_date(value)); }
        for value in ["2026-02-29", "2026-04-31", "2026-00-10", "2026-12-00", "２０２６-01-01", "2026-1-01"] { assert!(!valid_share_date(value)); }
    }
}
