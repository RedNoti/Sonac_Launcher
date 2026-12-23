use super::*;
use std::path::PathBuf;
use tauri::{Emitter, Manager};

pub(super) struct DropFiles {
    pub id: String,
    pub at: std::time::Instant,
    pub paths: Vec<PathBuf>,
}

pub(crate) fn register(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let app = app.clone();
        // A top-level WebviewWindow receives native drops as WindowEvent,
        // whereas embedded child webviews receive WebviewEvent.
        window.on_window_event(move |event| {
            let tauri::WindowEvent::DragDrop(event) = event else { return; };
            let scale = app.get_webview_window("main").and_then(|window| window.scale_factor().ok()).unwrap_or(1.0);
            let position = |point: &tauri::PhysicalPosition<f64>| json!({ "x": point.x / scale, "y": point.y / scale });
            let payload = match event {
                tauri::DragDropEvent::Enter { position: point, .. } | tauri::DragDropEvent::Over { position: point } =>
                    json!({"phase":"over", "position": position(point)}),
                tauri::DragDropEvent::Leave => json!({"phase":"leave"}),
                tauri::DragDropEvent::Drop { paths, position: point } => {
                    if paths.is_empty() || paths.len() > 1000 { return; }
                    let id = uuid::Uuid::new_v4().to_string();
                    let state = app.state::<NasState>();
                    let Ok(mut pending) = state.dropped.lock() else { return; };
                    *pending = Some(DropFiles { id: id.clone(), at: std::time::Instant::now(), paths: paths.clone() });
                    json!({"phase":"drop", "id": id, "position": position(point)})
                }
                _ => return,
            };
            let _ = app.emit("launcher-drop", payload);
        });
    }
}

pub(super) fn take(state: &NasState, id: &str) -> Result<Vec<PathBuf>> {
    let mut pending = state.dropped.lock().map_err(|_| "놓은 파일을 읽을 수 없습니다.")?;
    if pending.as_ref().is_none_or(|pending| pending.id != id || pending.at.elapsed() > Duration::from_secs(120)) {
        return Err("파일 탐색기에서 파일을 다시 놓으세요.".into());
    }
    Ok(pending.take().unwrap().paths)
}
