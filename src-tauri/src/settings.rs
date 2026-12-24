//! Read-only migration of Electron profiles and workspaces into a separate Rust store.
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Read, Write},
    path::Path,
};
use tauri::{AppHandle, Manager};


pub(crate) fn ui_scale(value: &Value) -> u64 {
    value.as_u64().filter(|value| (80..=140).contains(value) && value % 5 == 0).unwrap_or(100)
}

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
    "mediaFolders",
];

pub fn profile_id(url: &str, user: &str) -> String {
    storage_profile_id("synology",url,user)
}
pub fn storage_profile_id(provider:&str,url:&str,user:&str)->String {
    let profile = json!({ "provider": provider, "url": url, "user": user });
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
        Ok(mut data) => {
            if data["rustMigrationVersion"].as_u64().unwrap_or(0)<2 {
                let source=app.path().config_dir().map_err(|e|e.to_string())?.join("sonac launcher/settings.json");
                if let Ok(legacy)=read(&source) {
                    let imported=import(&legacy);
                    for key in ["usageMode","usageFeatures","terminalCommands","extractInPlace","extractPromptPreference","launchAtLogin","hideMenuBarIcon","serverFiles","monitoring","activeProfile","autoLoginPaused"] {
                        if data.get(key).is_none_or(|value|value.is_null()) {data[key]=imported[key].clone();}
                    }
                    if let Some(rows)=imported["profiles"].as_array(){for row in rows{if data["profiles"].as_array().is_some_and(|profiles|profiles.len()<30&&!profiles.iter().any(|profile|profile["id"]==row["id"])){data["profiles"].as_array_mut().unwrap().push(row.clone());}}}
                    if let Some(workspaces)=imported["workspaces"].as_object(){for(id,workspace)in workspaces{if data["workspaces"][id].is_null(){data["workspaces"][id]=workspace.clone();}}}
                }
                data["rustMigrationVersion"]=json!(2);write(app,&data)?;
            }
            return Ok(data);
        },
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
        "version": 1, "rustMigrationVersion":2, "profiles": [], "workspaces": {},
        "autoLoginPaused":source["autoLoginPaused"]==true,
        "usageMode": source["usageMode"], "usageFeatures": source["usageFeatures"],
        "terminalCommands": source["terminalCommands"].as_array().cloned().unwrap_or_default(),
        "extractInPlace": source["extractInPlace"] == true,
        "launchAtLogin": source["launchAtLogin"] == true,
        "hideMenuBarIcon": source["hideMenuBarIcon"] == true,
        "extractPromptPreference": source["extractPromptPreference"],
        "lightMode": source["lightMode"] == true,
        "uiScale": ui_scale(&source["uiScale"]),
        "skipFileConfirmations": source["skipFileConfirmations"] == true,
        "syncConflictPolicy": source["syncConflictPolicy"].as_str().unwrap_or("ask")
    });
    let mut scopes=vec![source];
    if let Some(old)=source["launcherNas"].as_object(){scopes.extend(old.values());}
    for scope in scopes {
        let profiles=scope["connections"].as_array().map(|rows|rows.iter().map(|row|&row["profile"]).collect::<Vec<_>>()).unwrap_or_else(||vec![&scope["profile"]]);
        for profile in profiles {
            let(Some(url),Some(user))=(profile["url"].as_str(),profile["user"].as_str())else{continue;};
            let Some(provider)=profile["provider"].as_str().filter(|provider|["synology","webdav"].contains(provider))else{continue;};
            if user.is_empty(){continue;}let id=storage_profile_id(provider,url,user);
            if destination["profiles"].as_array().is_none_or(|rows|rows.len()>=30||rows.iter().any(|row|row["id"]==id)){continue;}
            destination["profiles"].as_array_mut().unwrap().push(json!({"id":id,"provider":provider,"url":url,"user":user,"name":profile["name"].as_str().unwrap_or("NAS"),"pin":profile["pin"].as_str().unwrap_or_default(),"saved":false}));
            let mut workspace=workspace_defaults();if let Some(old)=scope["workspaces"][&id].as_object(){for key in WORKSPACE_FIELDS{if let Some(value)=old.get(*key){workspace[*key]=value.clone();}}}
            destination["workspaces"][&id]=workspace;
            if scope["profile"]["url"]==url&&scope["profile"]["user"]==user&&destination["activeProfile"].is_null(){destination["activeProfile"]=json!(id);}
        }
    }
    // Public project metadata is retained; encrypted credentials are imported
    // separately over the native migration pipe.
    for key in ["serverFiles", "monitoring", "updateServerResume"] {
        if source[key].is_object() { destination[key] = source[key].clone(); }
    }
    if let Some(scopes) = destination["monitoring"].as_object_mut() {
        for value in scopes.values_mut() { if let Some(fields) = value.as_object_mut() { fields.remove("webhook"); } }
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
    #[test]
    fn ui_scale_has_safe_bounds_and_survives_import() {
        for scale in [80, 100, 125, 140] {
            assert_eq!(super::ui_scale(&serde_json::json!(scale)), scale);
            assert_eq!(super::import(&serde_json::json!({"uiScale":scale}))["uiScale"], scale);
        }
        for value in [serde_json::json!(null), serde_json::json!("120"), serde_json::json!(-80), serde_json::json!(75), serde_json::json!(145), serde_json::json!(101)] {
            assert_eq!(super::ui_scale(&value), 100);
        }
    }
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
