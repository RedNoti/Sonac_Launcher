use serde_json::{json, Value};
mod benchmark;
mod credentials;
mod nas;
mod settings;

#[tauri::command]
fn preview_state() -> Value {
    json!({
        "connected": true,
        "usageMode": "both",
        "device": "Tauri 미리보기",
        "profile": {"provider": "synology", "url": "https://nas.example.test", "user": "demo"},
        "settings": {
            "remote": "", "local": "", "interval": 5, "automatic": false,
            "layout": {"version": 1, "links": {}, "shortcuts": []},
            "syncGroups": [{"id": "preview-group", "name": "샘플 동기화 영역"}],
            "areas": [{
                "id": "preview", "name": "샘플 동기화 영역", "source": "nas",
                "groupId": "preview-group",
                "remote": "/Shared", "automatic": false,
                "last": {"fileCount": 2, "files": ["README.txt", "media/demo.txt"]}
            }]
        },
        "runningAreas": []
    })
}

#[tauri::command]
fn preview_files(folder: &str) -> Vec<Value> {
    match folder {
        "/" => vec![json!({"name": "Shared", "path": "/Shared", "directory": true})],
        "/Shared" => vec![
            json!({"name": "media", "path": "/Shared/media", "directory": true}),
            json!({"name": "README.txt", "path": "/Shared/README.txt", "directory": false, "size": 128}),
        ],
        "/Shared/media" => vec![
            json!({"name": "demo.txt", "path": "/Shared/media/demo.txt", "directory": false, "size": 96}),
        ],
        _ => Vec::new(),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(nas::NasState::default())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            #[cfg(desktop)]
            if let Some(output) = std::env::var_os("SONAC_UPGRADE_SMOKE_OUTPUT") {
                let migrated = settings::load(app.handle())?;
                std::fs::write(
                    output,
                    serde_json::to_vec(&json!({
                        "version": app.package_info().version.to_string(),
                        "identifier": app.config().identifier,
                        "profiles": migrated["profiles"].as_array().map_or(0, Vec::len),
                        "workspaces": migrated["workspaces"].as_object().map_or(0, |rows| rows.len()),
                        "lightMode": migrated["lightMode"],
                        "executable": std::env::current_exe()?.to_string_lossy()
                    }))?,
                )?;
                app.handle().exit(0);
                return Ok(());
            }
            #[cfg(desktop)]
            if std::env::args().any(|arg| arg == "--import-nas-accounts") {
                use tauri::Manager;
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.hide();
                }
                let status = match credentials::import_stdin(app.handle()) {
                    Ok((moved, skipped)) => {
                        println!("이전 또는 기존 보안 저장소 확인 {moved}개, 건너뜀 {skipped}개");
                        0
                    }
                    Err(error) => {
                        eprintln!("{error}");
                        1
                    }
                };
                app.handle().exit(status);
            }
            let _ = app;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            preview_state,
            preview_files,
            nas::nas_state,
            nas::nas_login,
            nas::nas_logout,
            nas::nas_list,
            nas::nas_remote_writes,
            nas::nas_preference,
            nas::prompts::nas_prompt_answer,
            nas::workspace::nas_workspace,
            nas::admin::nas_admin_status,
            nas::admin::nas_admin_read,
            nas::files::nas_mkdir,
            nas::files::nas_rename,
            nas::transfers::nas_choose_local,
            nas::transfers::nas_list_local,
            nas::transfers::nas_settings,
            nas::transfers::nas_download,
            nas::transfers::nas_upload,
            nas::transfers::nas_sync,
            benchmark::benchmark_list,
            benchmark::benchmark_copy,
            benchmark::benchmark_report,
        ])
        .run(tauri::generate_context!())
        .expect("failed to start the sonac launcher Tauri preview");
}
