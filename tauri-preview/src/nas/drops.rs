use super::*;
use std::path::PathBuf;
use tauri::{Manager,Emitter};
pub(super) struct DropFiles{pub id:String,pub at:std::time::Instant,pub paths:Vec<PathBuf>}
pub(crate) fn register(app:&AppHandle){if let Some(window)=app.get_webview_window("main"){let app=app.clone();window.on_webview_event(move|event|{if let tauri::WebviewEvent::DragDrop(tauri::DragDropEvent::Drop{paths,..})=event{if paths.is_empty()||paths.len()>1000{return;}let id=uuid::Uuid::new_v4().to_string();let state=app.state::<NasState>();if let Ok(mut pending)=state.dropped.lock(){*pending=Some(DropFiles{id:id.clone(),at:std::time::Instant::now(),paths:paths.clone()});}let _=app.emit("launcher-drop",json!({"id":id}));}});}}
pub(super) fn take(state:&NasState,id:&str)->Result<Vec<PathBuf>>{let mut pending=state.dropped.lock().map_err(|_|"놓은 파일을 읽을 수 없습니다.")?;if pending.as_ref().is_none_or(|pending|pending.id!=id||pending.at.elapsed()>Duration::from_secs(120)){return Err("파일 탐색기에서 파일을 다시 놓으세요.".into());}Ok(pending.take().unwrap().paths)}
