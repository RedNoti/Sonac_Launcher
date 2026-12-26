use super::*;
use tauri::{ipc::Channel, Manager};
#[derive(Default)]
pub struct DesktopState {
    visible: AtomicBool,
    background: AtomicBool,
}
#[derive(Clone, Copy, Debug, PartialEq)]
struct Preferences {
    visible: bool,
    background: bool,
}
fn preferences(data: &Value, independent: bool) -> Preferences {
    let background = data["backgroundExecution"]
        .as_bool()
        .unwrap_or(data["hideMenuBarIcon"] != true);
    Preferences {
        background,
        visible: data["hideMenuBarIcon"] != true || (!independent && background),
    }
}
fn update_preferences(
    data: &mut Value,
    name: &str,
    value: bool,
    independent: bool,
) -> Result<Preferences> {
    // Freeze the migrated default before changing icon visibility, otherwise
    // older settings without an explicit background value would still couple them.
    if independent && name == "trayVisible" {
        data["backgroundExecution"] = json!(preferences(data, true).background);
    }
    match name {
        "trayVisible" => {
            data["hideMenuBarIcon"] = json!(!value);
            if !independent && !value {
                data["backgroundExecution"] = json!(false);
            }
        }
        "backgroundExecution" => {
            data["backgroundExecution"] = json!(value);
            if !independent && value {
                data["hideMenuBarIcon"] = json!(false);
            }
        }
        _ => return Err("데스크톱 설정을 확인하세요.".into()),
    }
    Ok(preferences(data, independent))
}
fn keep_running(background: bool, visible: bool, independent: bool) -> bool {
    background && (independent || visible)
}
#[cfg(desktop)]
pub(super) fn tray(app: &AppHandle, visible: bool) -> Result<()> {
    if let Some(tray) = app.tray_by_id("launcher") {
        tray.set_visible(visible)
            .map_err(|_| "트레이 아이콘을 변경할 수 없습니다.")?;
        return Ok(());
    }
    if !visible {
        return Ok(());
    }
    use tauri::{
        menu::{Menu, MenuItem},
        tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    };
    let background =
        MenuItem::with_id(app, "background", "백그라운드로 보내기", true, None::<&str>)
            .map_err(|e| e.to_string())?;
    let open = MenuItem::with_id(app, "open", "소낙 런처 열기", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let quit =
        MenuItem::with_id(app, "quit", "종료", true, None::<&str>).map_err(|e| e.to_string())?;
    let menu = Menu::with_items(app, &[&open, &background, &quit]).map_err(|e| e.to_string())?;
    let mut builder = TrayIconBuilder::with_id("launcher")
        .tooltip("sonac launcher")
        .menu(&menu)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
            "background" => {
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    let state = handle.state::<NasState>();
                    if send_background(&handle, &state).await.is_ok() {
                        server::publish(&handle).await;
                    }
                });
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                if let Some(window) = tray.app_handle().get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder
        .build(app)
        .map_err(|_| "트레이 아이콘을 만들 수 없습니다.")?;
    Ok(())
}
pub(crate) fn initialize(app: &AppHandle, state: &NasState) -> Result<()> {
    #[cfg(desktop)]
    {
        let data = settings::load(app)?;
        if let Some(window) = app.get_webview_window("main") {
            window
                .set_zoom(settings::ui_scale(&data["uiScale"]) as f64 / 100.0)
                .map_err(|_| "화면 배율을 적용할 수 없습니다.")?;
        }
        let prefs = preferences(&data, cfg!(target_os = "macos"));
        state
            .desktop
            .background
            .store(prefs.background, Ordering::Release);
        tray(app, prefs.visible)?;
        state
            .desktop
            .visible
            .store(prefs.visible, Ordering::Release);
        if let Some(window) = app.get_webview_window("main") {
            let handle = app.clone();
            window.on_window_event(move |event| {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    let state = handle.state::<NasState>();
                    if keep_running(
                        state.desktop.background.load(Ordering::Acquire),
                        state.desktop.visible.load(Ordering::Acquire),
                        cfg!(target_os = "macos"),
                    ) {
                        api.prevent_close();
                        if let Some(window) = handle.get_webview_window("main") {
                            let _ = window.hide();
                        }
                    }
                }
            });
        }
    }
    Ok(())
}
pub(super) fn enrich(state: &NasState, value: &mut Value) {
    value["trayVisible"] = json!(state.desktop.visible.load(Ordering::Acquire));
    value["backgroundExecution"] = json!(state.desktop.background.load(Ordering::Acquire));
}
pub(super) async fn preference(
    app: &AppHandle,
    state: &NasState,
    name: &str,
    value: bool,
) -> Result<()> {
    #[cfg(desktop)]
    {
        let mut data = app_settings(app, state).await?;
        let mut behavior = None;
        if name == "launchAtLogin" {
            use tauri_plugin_autostart::ManagerExt;
            if value {
                app.autolaunch().enable()
            } else {
                app.autolaunch().disable()
            }
            .map_err(|_| "시작 프로그램 설정을 변경할 수 없습니다.")?;
            data["launchAtLogin"] = json!(value);
        } else if matches!(name, "trayVisible" | "backgroundExecution") {
            let prefs = update_preferences(&mut data, name, value, cfg!(target_os = "macos"))?;
            tray(app, prefs.visible)?;
            behavior = Some(prefs);
        } else {
            return Err("데스크톱 설정을 확인하세요.".into());
        }
        if let Err(error) = settings::write(app, &data) {
            if behavior.is_some() {
                let _ = tray(app, state.desktop.visible.load(Ordering::Acquire));
            }
            return Err(error);
        }
        if let Some(prefs) = behavior {
            state
                .desktop
                .visible
                .store(prefs.visible, Ordering::Release);
            state
                .desktop
                .background
                .store(prefs.background, Ordering::Release);
        }
        *state.settings.lock().await = Some(data);
        return Ok(());
    }
    #[cfg(mobile)]
    {
        let _ = (app, state, name, value);
        Err("이 설정은 데스크톱에서 사용할 수 있습니다.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn mac_hidden_menu_bar_and_background_survive_toggles_and_restart() {
        let mut legacy = json!({});
        assert_eq!(
            update_preferences(&mut legacy, "trayVisible", false, true).unwrap(),
            Preferences {
                visible: false,
                background: true
            }
        );
        let mut data = json!({"hideMenuBarIcon":true,"backgroundExecution":false});
        let on = update_preferences(&mut data, "backgroundExecution", true, true).unwrap();
        assert_eq!(
            on,
            Preferences {
                visible: false,
                background: true
            }
        );
        assert!(keep_running(on.background, on.visible, true));
        assert_eq!(preferences(&data, true), on);
        update_preferences(&mut data, "trayVisible", true, true).unwrap();
        assert_eq!(
            update_preferences(&mut data, "trayVisible", false, true).unwrap(),
            on
        );
        let off = update_preferences(&mut data, "backgroundExecution", false, true).unwrap();
        assert!(!keep_running(off.background, off.visible, true));
        assert!(!off.visible);
    }
    #[test]
    fn other_desktops_keep_an_accessible_tray_for_hidden_windows() {
        let mut data = json!({"hideMenuBarIcon":true});
        assert_eq!(
            update_preferences(&mut data, "backgroundExecution", true, false).unwrap(),
            Preferences {
                visible: true,
                background: true
            }
        );
        let hidden = update_preferences(&mut data, "trayVisible", false, false).unwrap();
        assert_eq!(
            hidden,
            Preferences {
                visible: false,
                background: false
            }
        );
        assert!(!keep_running(true, false, false));
    }
}
#[tauri::command]
pub async fn uninstall_mac(
    app: AppHandle,
    state: State<'_, NasState>,
    updates: Channel<Value>,
) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        if cfg!(debug_assertions) {
            return Err("설치된 macOS 앱에서 삭제할 수 있습니다.".into());
        }
        if state.sync_running.load(Ordering::Acquire) {
            return Err("동기화가 끝난 뒤 삭제하세요.".into());
        }
        let _transfer = state
            .transfers
            .try_lock()
            .map_err(|_| "파일 작업이 끝난 뒤 삭제하세요.")?;
        let executable =
            std::env::current_exe().map_err(|_| "앱 설치 위치를 확인할 수 없습니다.")?;
        let bundle = executable
            .ancestors()
            .find(|path| path.extension().is_some_and(|extension| extension == "app"))
            .ok_or("앱 설치 위치를 확인할 수 없습니다.")?
            .to_path_buf();
        let answer=prompts::ask(&state,&updates,json!({"title":"소낙 런처 삭제","message":"소낙 런처를 휴지통으로 이동할까요?","detail":"이전 버전을 포함한 로컬 데이터(로그인, 설정, 메일, AI 대화, 캐시, 서버 배포 데이터)를 삭제합니다. 지정한 PC 동기화·다운로드 폴더의 파일은 유지합니다.","choices":[{"value":"keep","label":"취소"},{"value":"replace","label":"앱만 삭제"},{"value":"overwrite","label":"앱 및 로컬 데이터 삭제","style":"danger"}]})).await?;
        let choice = answer["value"].as_str().unwrap_or("keep");
        if choice == "keep" {
            return Ok(());
        }
        server::stop_all(&state).await;
        state.ai.cancel().await;
        state.media.clear();
        use tauri_plugin_autostart::ManagerExt;
        let _ = app.autolaunch().disable();
        // A separate native process waits for WebKit and this app to exit, so
        // their shutdown cannot recreate the files we just deleted.
        let mut cleanup = if choice == "overwrite" {
            Some(
                std::process::Command::new(&executable)
                    .args(["--uninstall-cleanup-mac", &std::process::id().to_string()])
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .spawn()
                    .map_err(|_| "종료 후 데이터 정리 도우미를 시작할 수 없습니다.")?,
            )
        } else {
            None
        };
        if trash::delete(&bundle).is_err() {
            if let Some(child) = cleanup.as_mut() {
                let _ = child.kill();
                let _ = child.wait();
            }
            return Err("앱을 휴지통으로 옮길 수 없습니다.".into());
        }
        app.exit(0);
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, state, updates);
        Err("macOS에서만 사용할 수 있습니다.".into())
    }
}

async fn send_background(app: &AppHandle, state: &NasState) -> Result<()> {
    preference(app, state, "backgroundExecution", true).await?;
    if let Some(window) = app.get_webview_window("main") {
        window.hide().map_err(|_| "창을 숨길 수 없습니다.")?;
    }
    Ok(())
}
#[tauri::command]
pub async fn desktop_background(app: AppHandle, state: State<'_, NasState>) -> Result<Value> {
    send_background(&app, &state).await?;
    super::nas_state(app, state).await
}
#[tauri::command]
pub async fn uninstall_launcher(
    app: AppHandle,
    state: State<'_, NasState>,
    updates: Channel<Value>,
) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        uninstall_mac(app, state, updates).await
    }
    #[cfg(target_os = "windows")]
    {
        let _ = (state, updates);
        use tauri_plugin_opener::OpenerExt;
        app.opener()
            .open_url("ms-settings:appsfeatures", None::<&str>)
            .map_err(|_| "Windows 설정의 설치된 앱에서 소낙 런처를 제거하세요.".into())
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (app, state, updates);
        Err("설치된 패키지 관리자로 런처를 제거하세요.".into())
    }
}
