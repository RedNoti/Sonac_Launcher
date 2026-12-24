use super::*;
use tauri::{Manager,ipc::Channel};
#[derive(Default)]pub struct DesktopState{visible:AtomicBool}
#[cfg(desktop)]
pub(super) fn tray(app:&AppHandle,visible:bool)->Result<()>{
    if let Some(tray)=app.tray_by_id("launcher"){tray.set_visible(visible).map_err(|_|"트레이 아이콘을 변경할 수 없습니다.")?;return Ok(());}if !visible{return Ok(());}
    use tauri::{menu::{Menu,MenuItem},tray::{TrayIconBuilder,TrayIconEvent,MouseButton,MouseButtonState}};
    let open=MenuItem::with_id(app,"open","소낙 런처 열기",true,None::<&str>).map_err(|e|e.to_string())?;let quit=MenuItem::with_id(app,"quit","종료",true,None::<&str>).map_err(|e|e.to_string())?;let menu=Menu::with_items(app,&[&open,&quit]).map_err(|e|e.to_string())?;
    let mut builder=TrayIconBuilder::with_id("launcher").tooltip("sonac launcher").menu(&menu).on_menu_event(|app,event|match event.id().as_ref(){"open"=>{if let Some(window)=app.get_webview_window("main"){let _=window.show();let _=window.set_focus();}},"quit"=>app.exit(0),_=>{}}).on_tray_icon_event(|tray,event|{if matches!(event,TrayIconEvent::Click{button:MouseButton::Left,button_state:MouseButtonState::Up,..}){if let Some(window)=tray.app_handle().get_webview_window("main"){let _=window.show();let _=window.set_focus();}}});
    if let Some(icon)=app.default_window_icon(){builder=builder.icon(icon.clone());}builder.build(app).map_err(|_|"트레이 아이콘을 만들 수 없습니다.")?;Ok(())
}
pub(crate) fn initialize(app:&AppHandle,state:&NasState)->Result<()>{
    #[cfg(desktop)]{
        let data=settings::load(app)?;
        if let Some(window)=app.get_webview_window("main"){window.set_zoom(settings::ui_scale(&data["uiScale"]) as f64 / 100.0).map_err(|_|"화면 배율을 적용할 수 없습니다.")?;}
        let visible=data["hideMenuBarIcon"]!=true;tray(app,visible)?;state.desktop.visible.store(visible,Ordering::Release);
        if let Some(window)=app.get_webview_window("main"){let handle=app.clone();window.on_window_event(move|event|{if let tauri::WindowEvent::CloseRequested{api,..}=event{let state=handle.state::<NasState>();if state.desktop.visible.load(Ordering::Acquire){api.prevent_close();if let Some(window)=handle.get_webview_window("main"){let _=window.hide();}}}});}
    }Ok(())
}
pub(super) fn enrich(state:&NasState,value:&mut Value){value["trayVisible"]=json!(state.desktop.visible.load(Ordering::Acquire));}
pub(super) async fn preference(app:&AppHandle,state:&NasState,name:&str,value:bool)->Result<()> {
    #[cfg(desktop)]{
        let mut data=app_settings(app,state).await?;
        if name=="launchAtLogin"{use tauri_plugin_autostart::ManagerExt;if value{app.autolaunch().enable()}else{app.autolaunch().disable()}.map_err(|_|"시작 프로그램 설정을 변경할 수 없습니다.")?;data["launchAtLogin"]=json!(value);}
        else if name=="trayVisible"{tray(app,value)?;state.desktop.visible.store(value,Ordering::Release);data["hideMenuBarIcon"]=json!(!value);}else{return Err("데스크톱 설정을 확인하세요.".into());}
        settings::write(app,&data)?;*state.settings.lock().await=Some(data);return Ok(());
    }
    #[cfg(mobile)]{let _=(app,state,name,value);Err("이 설정은 데스크톱에서 사용할 수 있습니다.".into())}
}
#[tauri::command]
pub async fn uninstall_mac(app:AppHandle,state:State<'_,NasState>,updates:Channel<Value>)->Result<()> {
    #[cfg(target_os="macos")]{
        if cfg!(debug_assertions){return Err("설치된 macOS 앱에서 삭제할 수 있습니다.".into());}let _transfer=state.transfers.try_lock().map_err(|_|"파일 작업이 끝난 뒤 삭제하세요.")?;
        let executable=std::env::current_exe().map_err(|_|"앱 설치 위치를 확인할 수 없습니다.")?;let bundle=executable.ancestors().find(|path|path.extension().is_some_and(|extension|extension=="app")).ok_or("앱 설치 위치를 확인할 수 없습니다.")?.to_path_buf();
        let answer=prompts::ask(&state,&updates,json!({"title":"소낙 런처 삭제","message":"소낙 런처를 휴지통으로 이동할까요?","detail":"로컬 데이터에는 로그인, 설정, AI 대화와 서버 배포 데이터가 포함됩니다. 지정한 PC 동기화·다운로드 폴더의 파일은 유지합니다.","choices":[{"value":"keep","label":"취소"},{"value":"replace","label":"앱만 삭제"},{"value":"overwrite","label":"앱 및 로컬 데이터 삭제","style":"danger"}]})).await?;
        let choice=answer["value"].as_str().unwrap_or("keep");if choice=="keep"{return Ok(());}server::stop_all(&state).await;state.ai.cancel().await;state.media.clear();use tauri_plugin_autostart::ManagerExt;let _=app.autolaunch().disable();
        trash::delete(&bundle).map_err(|_|"앱을 휴지통으로 옮길 수 없습니다.")?;
        if choice=="overwrite"{let data=app_settings(&app,&state).await?;if let Some(profiles)=data["profiles"].as_array(){for profile in profiles{if let Some(id)=profile["id"].as_str(){let _=credentials::remove(id);}}}let mut ids=Vec::new();fn collect(value:&Value,ids:&mut Vec<String>){match value{Value::Object(object)=>for(key,value)in object{if ["credentialId","webhookCredential"].contains(&key.as_str()){if let Some(id)=value.as_str(){ids.push(id.to_owned());}}else{collect(value,ids);}},Value::Array(rows)=>for row in rows{collect(row,ids)},_=>{}}}collect(&data,&mut ids);for id in ids{let _=credentials::account_remove(&id);}let directory=app.path().app_config_dir().map_err(|e|e.to_string())?;let _=tokio::fs::remove_dir_all(directory).await;}
        app.exit(0);Ok(())
    }
    #[cfg(not(target_os="macos"))]{let _=(app,state,updates);Err("macOS에서만 사용할 수 있습니다.".into())}
}
