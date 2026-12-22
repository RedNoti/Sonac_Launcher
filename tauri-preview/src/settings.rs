//! Read-only migration of Electron profiles and workspaces into a separate Rust store.
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Read, Write},
    path::Path,
};
use tauri::{AppHandle, Manager};

const MAX_SETTINGS: u64 = 16 * 1024 * 1024;
const WORKSPACE_FIELDS: &[&str] = &[
    "remote",
    "local",
    "interval",
    "automatic",
    "layout",
    "areas",
    "syncGroups",
    "folderFavorites",
    "last",
    "integrityKey",
    "integrityRevision",
    "videoFolder",
    "musicFolder",
];

pub fn profile_id(url: &str, user: &str) -> String {
    let profile = json!({ "provider": "synology", "url": url, "user": user });
    format!("{:x}", Sha256::digest(profile.to_string()))
}

fn read(path: &Path) -> io::Result<Value> {
    let mut content = Vec::new();
    fs::File::open(path)?
        .take(MAX_SETTINGS + 1)
        .read_to_end(&mut content)?;
    if content.len() as u64 > MAX_SETTINGS {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Settings are too large",
        ));
    }
    Ok(serde_json::from_slice(&content)?)
}

pub fn write(app: &AppHandle, data: &Value) -> Result<(), String> {
    let directory = app.path().app_config_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
    let mut file = tempfile::NamedTempFile::new_in(&directory).map_err(|e| e.to_string())?;
    serde_json::to_writer(&mut file, data).map_err(|e| e.to_string())?;
    file.flush().map_err(|e| e.to_string())?;
    if file.as_file().metadata().map_err(|e| e.to_string())?.len() > MAX_SETTINGS {
        return Err("설정 파일이 너무 커서 기존 설정을 보존했습니다.".into());
    }
    file.as_file().sync_all().map_err(|e| e.to_string())?;
    file.persist(directory.join("settings.json"))
        .map_err(|e| e.error.to_string())?;
    Ok(())
}

pub fn load(app: &AppHandle) -> Result<Value, String> {
    let destination = app
        .path()
        .app_config_dir()
        .map_err(|e| e.to_string())?
        .join("settings.json");
    match read(&destination) {
        Ok(data) => return Ok(data),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(_) => return Err("Rust 설정 파일을 읽을 수 없습니다.".into()),
    }
    let source = app
        .path()
        .config_dir()
        .map_err(|e| e.to_string())?
        .join("sonac launcher")
        .join("settings.json");
    match read(&source) {
        Ok(data) if data["version"] == 1 => {
            let migrated = import(&data);
            write(app, &migrated)?;
            Ok(migrated)
        }
        Ok(_) => Err("기존 런처 설정 버전을 확인하세요.".into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(import(&Value::Null)),
        Err(_) => Err("기존 런처 설정 파일을 읽을 수 없습니다.".into()),
    }
}

fn import(source: &Value) -> Value {
    let mut destination = json!({
        "version": 1, "profiles": [], "workspaces": {},
        "lightMode": source["lightMode"] == true,
        "skipFileConfirmations": source["skipFileConfirmations"] == true,
        "syncConflictPolicy": source["syncConflictPolicy"].as_str().unwrap_or("ask")
    });
    // The legacy app supports both top-level NAS data and a single older scope.
    // Multiple account scopes need account selection before they can be imported.
    let old_scopes = source["launcherNas"].as_object();
    let scope = if source["connections"].is_array() || source["workspaces"].is_object() {
        source
    } else if let Some(scopes) = old_scopes.filter(|scopes| scopes.len() == 1) {
        scopes.values().next().unwrap_or(source)
    } else {
        if old_scopes.is_some_and(|scopes| scopes.len() > 1) {
            destination["migrationNotice"] = json!(
                "기존 계정별 설정이 여러 개입니다. Rust 개발판에서 사용할 계정을 다시 등록하세요."
            );
        }
        source
    };
    let profiles = scope["connections"]
        .as_array()
        .map(|rows| rows.iter().map(|row| &row["profile"]).collect::<Vec<_>>())
        .unwrap_or_else(|| vec![&scope["profile"]]);
    for profile in profiles.into_iter().take(30) {
        let (Some(url), Some(user)) = (profile["url"].as_str(), profile["user"].as_str()) else {
            continue;
        };
        if profile["provider"] != "synology" || user.is_empty() {
            continue;
        }
        let id = profile_id(url, user);
        destination["profiles"].as_array_mut().unwrap().push(json!({
            "id": id, "provider": "synology", "url": url, "user": user,
            "name": profile["name"].as_str().unwrap_or("NAS"),
            "pin": profile["pin"].as_str().unwrap_or_default(), "saved": false
        }));
        let mut workspace = workspace_defaults();
        if let Some(old) = scope["workspaces"][&id].as_object() {
            for key in WORKSPACE_FIELDS {
                if let Some(value) = old.get(*key) {
                    workspace[*key] = value.clone();
                }
            }
        }
        destination["workspaces"][&id] = workspace;
    }
    destination
}

pub fn workspace_defaults() -> Value {
    json!({
        "remote": "", "local": "", "interval": 5, "automatic": false,
        "layout": { "version": 1, "links": {}, "shortcuts": [] },
        "areas": [], "syncGroups": [], "folderFavorites": []
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_identity_matches_existing_javascript_workspace_keys() {
        assert_eq!(
            profile_id("https://nas.example.test", "user"),
            "fe04a36681fc5090317ff9a01416efadc9f9f6936c59c5383f0cbd1a9b35c9ac"
        );
    }

    #[test]
    fn imports_workspace_without_exporting_legacy_ciphertext_or_overwriting_protection() {
        let url = "https://nas.example.test";
        let id = profile_id(url, "user");
        let legacy = json!({
            "connections": [{ "profile": { "provider": "synology", "url": url, "user": "user" },
                "remembered": { "version": 2, "ciphertext": "private-fixture" } }],
            "workspaces": { (&id): { "remote": "/Shared", "local": "/tmp/Share", "integrityKey": "signed",
                "github": { "token": "private-fixture" } } }
        });
        let migrated = import(&legacy);
        assert_eq!(migrated["profiles"][0]["saved"], false);
        assert_eq!(migrated["workspaces"][&id]["remote"], "/Shared");
        assert_eq!(migrated["workspaces"][&id]["integrityKey"], "signed");
        assert!(!migrated.to_string().contains("private-fixture"));
    }
}
