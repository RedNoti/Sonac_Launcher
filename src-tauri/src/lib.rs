use serde_json::{json, Value};
mod benchmark;
mod credentials;
mod nas;
mod settings;
mod terminal;
mod update_scripts;
mod uninstall;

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
    #[cfg(target_os="macos")]
    if let Some(pid)=std::env::args().skip_while(|arg|arg!="--uninstall-cleanup-mac").nth(1){std::process::exit(uninstall::mac_cleanup(&pid));}
    #[cfg(windows)]
    if std::env::args().any(|arg|matches!(arg.as_str(),"--uninstall-cleanup"|"--uninstall-cleanup-silent")) {std::process::exit(uninstall::windows_cleanup(std::env::args().any(|arg|arg=="--uninstall-cleanup-silent")));}

    let builder = tauri::Builder::default();
    // Migration and isolated package probes must keep their own command process.
    #[cfg(desktop)]
    let builder = if std::env::args().any(|arg| arg == "--import-nas-accounts")
        || std::env::var_os("SONAC_UPGRADE_SMOKE_OUTPUT").is_some() {
        builder
    } else {
        builder.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if args.iter().any(|arg|arg=="--uninstall-stop"){app.exit(0);return;}
            use tauri::Manager;
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
    };
    builder
        .manage(nas::NasState::default())
        .manage(terminal::TerminalState::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())

        .setup(|app| {
            #[cfg(windows)]
            if std::env::args().any(|arg|arg=="--uninstall-stop"){app.handle().exit(0);return Ok(());}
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
            #[cfg(desktop)] app.handle().plugin(tauri_plugin_autostart::Builder::new().app_name("sonac launcher").build())?;
            use tauri::Manager;
            nas::desktop::initialize(app.handle(), &app.state::<nas::NasState>()).map_err(std::io::Error::other)?;
            nas::drops::register(app.handle());
            nas::monitor::schedule(app.handle().clone());
            nas::background::schedule(app.handle().clone());
            nas::updater::schedule(app.handle().clone());
            Ok(())
        })
        .invoke_handler({
            let handler: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
            preview_state,
            preview_files,
            terminal::terminal_open,
            terminal::terminal_hide,
            terminal::terminal_start,
            terminal::terminal_write,
            terminal::terminal_resize,
            terminal::terminal_close,
            terminal::terminal_commands,
            nas::nas_state,
            nas::desktop::uninstall_mac,
            nas::desktop::uninstall_launcher,
            nas::desktop::desktop_background,
            nas::updater::update_check,
            nas::updater::update_install,
            nas::server::server_action,
            nas::monitor::monitor_action,
            nas::mail::mail_action,
            nas::ai::ai_action,
            nas::ai::ai_chat,
            nas::ai::ai_cancel,
            nas::preferences::usage_mode,
            nas::preferences::usage_feature,
            nas::auth::firebase_login,
            nas::auth::firebase_logout,
            nas::auth::firebase_restore,
            nas::media::media_open,
            nas::media::hls::media_video_open,
            nas::media::media_compatible,
            nas::media::media_close,
            nas::media::media_folder,
            nas::media::media_metadata,
            nas::media::media_subtitle,
            nas::github::github_action,
            nas::layout::nas_layout,
            nas::layout::nas_open_link,
            nas::nas_login,
            nas::nas_logout,
            nas::nas_remove_profile,
            nas::nas_list,
            nas::nas_remote_writes,
            nas::nas_preference,
            nas::thumbnails::nas_thumbnail,
            nas::backup::nas_settings_backup,
            nas::prompts::nas_prompt_answer,
            nas::workspace::nas_workspace,
            nas::admin::nas_admin_status,
            nas::admin::nas_admin_read,
            nas::files::nas_mkdir,
            nas::files::nas_rename,
            nas::files::nas_share,
            nas::files::nas_delete,
            nas::files::nas_move,
            nas::files::nas_extract,
            nas::transfers::nas_choose_local,
            nas::transfers::nas_list_local,
            nas::transfers::nas_settings,
            nas::transfers::nas_download,
            nas::transfers::nas_upload,
            nas::transfers::nas_sync,
            benchmark::benchmark_list,
            benchmark::benchmark_copy,
            benchmark::benchmark_report,
            ];
            move |invoke: tauri::ipc::Invoke<tauri::Wry>| {
                if !["main", "terminal"].contains(&invoke.message.webview().label()) {
                    invoke.resolver.reject("외부 페이지에서는 앱 기능을 호출할 수 없습니다.");
                    return true;
                }
                handler(invoke)
            }
        })
        .build(tauri::generate_context!())
        .expect("failed to start the sonac launcher")
        .run(|app,event| {
            #[cfg(target_os="macos")]
            if matches!(event,tauri::RunEvent::Reopen{..}){use tauri::Manager;if let Some(window)=app.get_webview_window("main"){let _=window.show();let _=window.unminimize();let _=window.set_focus();}}
            if matches!(event,tauri::RunEvent::Exit) {
                credentials::clear_session();
                use tauri::Manager;
                nas::server::shutdown(&app.state::<nas::NasState>());
                app.state::<terminal::TerminalState>().shutdown();
            }
        });
}
