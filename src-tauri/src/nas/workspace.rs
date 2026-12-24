use super::*;
use std::path::{Path, PathBuf};
use tauri::ipc::Channel;

fn identifier() -> String {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    format!(
        "rust-{}-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    )
}

fn label(input: &Value) -> Result<&str> {
    input["name"]
        .as_str()
        .map(str::trim)
        .filter(|name| {
            !name.is_empty() && name.chars().count() <= 60 && !name.chars().any(char::is_control)
        })
        .ok_or_else(|| "이름을 60자 이내로 입력하세요.".into())
}

fn overlaps(left: &Path, right: &Path) -> bool {
    #[cfg(target_os = "windows")]
    let (left, right) = (
        PathBuf::from(left.to_string_lossy().to_lowercase()),
        PathBuf::from(right.to_string_lossy().to_lowercase()),
    );
    left.starts_with(&right) || right.starts_with(&left)
}

// These edits only change registration data; no local or NAS file is deleted.
fn edit(workspace: &mut Value, action: &str, input: &Value) -> Result<Value> {
    let id = input["id"].as_str().unwrap_or_default();
    match action {
        "favorite" => {
            let folder = input["folder"].as_str().ok_or("NAS 폴더를 확인하세요.")?;
            if folder == "/" || !valid_folder(folder) || !input["enabled"].is_boolean() {
                return Err("즐겨찾기 폴더를 확인하세요.".into());
            }
            let favorites = workspace["folderFavorites"]
                .as_array_mut()
                .ok_or("즐겨찾기 설정을 확인하세요.")?;
            favorites.retain(|row| row != folder);
            if input["enabled"] == true {
                if favorites.len() >= 40 {
                    return Err("폴더 즐겨찾기는 최대 40개까지 추가할 수 있습니다.".into());
                }
                favorites.push(json!(folder));
            }
            Ok(Value::Null)
        }
        "groupSave" => {
            let name = label(input)?;
            let groups = workspace["syncGroups"]
                .as_array_mut()
                .ok_or("영역 설정을 확인하세요.")?;
            if groups
                .iter()
                .any(|group| group["id"] != id && group["name"] == name)
            {
                return Err("같은 이름의 영역이 이미 있습니다.".into());
            }
            if !id.is_empty() {
                let previous = groups
                    .iter_mut()
                    .find(|row| row["id"] == id)
                    .ok_or("영역을 찾을 수 없습니다.")?;
                previous["name"] = json!(name);
                return Ok(json!(id));
            }
            if groups.len() >= 40 {
                return Err("최대 40개 영역을 만들 수 있습니다.".into());
            }
            let id = identifier();
            groups.push(json!({"id":id,"name":name}));
            Ok(json!(id))
        }
        "groupMove" => {
            let groups = workspace["syncGroups"]
                .as_array_mut()
                .ok_or("영역 설정을 확인하세요.")?;
            let position = groups
                .iter()
                .position(|row| row["id"] == id)
                .ok_or("영역을 찾을 수 없습니다.")?;
            let target = groups
                .iter()
                .position(|row| row["id"] == input["targetId"])
                .ok_or("이동할 영역을 찾을 수 없습니다.")?;
            let group = groups.remove(position);
            groups.insert(target, group);
            Ok(Value::Null)
        }
        "groupRemove" => {
            let groups = workspace["syncGroups"]
                .as_array_mut()
                .ok_or("영역 설정을 확인하세요.")?;
            if !groups.iter().any(|row| row["id"] == id) {
                return Err("영역을 찾을 수 없습니다.".into());
            }
            groups.retain(|row| row["id"] != id);
            workspace["areas"]
                .as_array_mut()
                .ok_or("동기화 설정을 확인하세요.")?
                .retain(|row| row["groupId"] != id);
            Ok(json!(true))
        }
        "areaRemove" if id == "base" => {
            for field in ["remote", "local"] {
                workspace[field] = json!("");
            }
            workspace["automatic"] = json!(false);
            for field in ["last", "integrityKey", "integrityRevision"] {
                workspace[field] = Value::Null;
            }
            Ok(json!(true))
        }
        "areaRemove" => {
            let areas = workspace["areas"]
                .as_array_mut()
                .ok_or("동기화 설정을 확인하세요.")?;
            if !areas.iter().any(|row| row["id"] == id) {
                return Err("동기화 항목을 찾을 수 없습니다.".into());
            }
            areas.retain(|row| row["id"] != id);
            Ok(json!(true))
        }
        _ => Err("동기화 설정 작업을 확인하세요.".into()),
    }
}

#[tauri::command]
pub async fn nas_workspace(
    app: AppHandle,
    state: State<'_, NasState>,
    action: String,
    input: Value,
    updates: Channel<Value>,
) -> Result<Value> {
    let _guard = state
        .transfers
        .try_lock()
        .map_err(|_| "진행 중인 파일 작업이 끝난 뒤 설정을 변경하세요.")?;
    let session = connection(&state).await?;
    let mut data = app_settings(&app, &state).await?;
    let id = session.id();
    if data["workspaces"][&id].is_null() {
        data["workspaces"][&id] = settings::workspace_defaults();
    }
    let workspace = &mut data["workspaces"][&id];
    if matches!(action.as_str(), "areaRemove" | "groupRemove") {
        let answer = super::prompts::ask(&state, &updates, json!({
            "title":"동기화 등록을 해제할까요?", "message":"등록 설정만 삭제합니다. 실제 PC·NAS 폴더와 파일은 유지합니다.",
            "choices":[{"value":"keep","label":"취소"},{"value":"replace","label":"동기화 해제","style":"danger"}]
        })).await?;
        if answer["value"] != "replace" {
            return Ok(json!(false));
        }
    }
    let result = if action == "areaSave" {
        let name = label(&input)?.to_owned();
        let source = input["source"].as_str().filter(|value| ["nas","github"].contains(value)).ok_or("NAS 또는 GitHub를 선택하세요.")?;
        let old_id = input["id"].as_str().unwrap_or_default();
        let previous = workspace["areas"]
            .as_array()
            .and_then(|areas| areas.iter().find(|row| row["id"] == old_id))
            .cloned();
        if !old_id.is_empty() && previous.is_none() {
            return Err("동기화 항목을 찾을 수 없습니다.".into());
        }
        let local = PathBuf::from(input["local"].as_str().ok_or("저장 폴더를 선택하세요.")?);
        if previous.as_ref().and_then(|row| row["local"].as_str()) != local.to_str()
            && state.picked.lock().await.as_deref() != Some(&local)
        {
            return Err("이 PC의 저장 폴더를 먼저 선택하세요.".into());
        }
        if super::transfers::canonical_directory(&local).await? != local {
            return Err("저장 폴더가 변경됐습니다.".into());
        }
        let remote = if source == "nas" {
            let remote = input["remote"].as_str().filter(|remote| (*remote != "/" || session.provider=="webdav") && valid_folder(remote)).ok_or("NAS 공유 폴더를 선택하세요.")?;
            list_with_recovery(&state,remote).await?; remote
        } else {
            let repository=input["repository"].as_str().ok_or("GitHub 저장소를 선택하세요.")?;
            super::github::source_access(&app,&state,repository).await?;
            let branch=input["branch"].as_str().unwrap_or_default();
            if branch.len()>255 || branch.chars().any(char::is_control) {return Err("GitHub 브랜치를 확인하세요.".into());} ""
        };
        let group = input["groupId"]
            .as_str()
            .ok_or("동기화 영역을 선택하세요.")?;
        if !workspace["syncGroups"]
            .as_array()
            .is_some_and(|groups| groups.iter().any(|row| row["id"] == group))
        {
            return Err("동기화 영역을 찾을 수 없습니다.".into());
        }
        let mut registered: Vec<_> = workspace["areas"]
            .as_array()
            .ok_or("동기화 설정을 확인하세요.")?
            .iter()
            .filter(|row| row["id"] != old_id)
            .filter_map(|row| row["local"].as_str())
            .collect();
        if let Some(base) = workspace["local"].as_str().filter(|path| !path.is_empty()) {
            registered.push(base);
        }
        if registered
            .iter()
            .any(|path| overlaps(&local, Path::new(path)))
        {
            return Err("다른 동기화 항목과 저장 폴더가 겹칩니다.".into());
        }
        let area_id = previous
            .as_ref()
            .and_then(|row| row["id"].as_str())
            .map(str::to_owned)
            .unwrap_or_else(identifier);
        let mut area = json!({"id":area_id,"name":name,"source":source,"groupId":group,"local":local,"remote":remote,"automatic":input["automatic"]==true});
        if source=="github" {area["repository"]=input["repository"].clone();area["branch"]=input["branch"].as_str().unwrap_or_default().into();}
        if let Some(previous) = &previous {
            if previous["remote"] != remote
                && previous["integrityKey"]
                    .as_str()
                    .is_some_and(|key| !key.is_empty())
            {
                return Err("서명 검증이 설정된 항목은 동기화를 해제한 뒤 새 폴더로 다시 등록하세요.".into());
            }
            if previous["local"] == input["local"] && previous["remote"] == remote {
                for field in ["last", "integrityKey", "integrityRevision"] {
                    area[field] = previous[field].clone();
                }
            }
        }
        let areas = workspace["areas"].as_array_mut().unwrap();
        if let Some(position) = areas.iter().position(|row| row["id"] == old_id) {
            areas[position] = area;
        } else {
            if areas.len() >= 40 {
                return Err("최대 40개 동기화 항목을 만들 수 있습니다.".into());
            }
            areas.push(area);
        }
        Value::Null
    } else {
        edit(workspace, &action, &input)?
    };
    settings::write(&app, &data)?;
    *state.settings.lock().await = Some(data);
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn removing_group_only_removes_its_registrations() {
        let mut workspace = settings::workspace_defaults();
        workspace["syncGroups"] = json!([{"id":"a","name":"A"},{"id":"b","name":"B"}]);
        workspace["areas"] = json!([{"id":"one","groupId":"a","local":"/kept"},{"id":"two","groupId":"b","local":"/also-kept"}]);
        assert_eq!(
            edit(&mut workspace, "groupRemove", &json!({"id":"a"})).unwrap(),
            true
        );
        assert_eq!(workspace["areas"].as_array().unwrap().len(), 1);
        assert_eq!(workspace["areas"][0]["id"], "two");
        assert_eq!(workspace["syncGroups"][0]["id"], "b");
    }
    #[test]
    fn nested_local_targets_overlap_but_neighboring_names_do_not() {
        assert!(overlaps(
            Path::new("/work/code"),
            Path::new("/work/code/src")
        ));
        assert!(!overlaps(
            Path::new("/work/code"),
            Path::new("/work/code-other")
        ));
    }
}
