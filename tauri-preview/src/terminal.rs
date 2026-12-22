//! Native PTYs: shells/SSH receive a real terminal on every desktop platform.
use crate::{nas::NasState, settings};
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{Read, Write},
    sync::{Arc, Mutex},
};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
type Result<T> = std::result::Result<T, String>;
struct Session {
    generation: uuid::Uuid,
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    killer: Box<dyn ChildKiller + Send + Sync>,
}
impl Drop for Session {
    fn drop(&mut self) {
        let _ = self.killer.kill();
    }
}
#[derive(Default, Clone)]
pub struct TerminalState(Arc<Mutex<HashMap<u32, Session>>>);
impl TerminalState { pub fn shutdown(&self) { if let Ok(mut rows)=self.0.lock() { rows.clear(); } } }
fn terminal_only(window: &WebviewWindow) -> Result<()> {
    if window.label() != "terminal" {
        return Err("터미널 창에서만 실행할 수 있습니다.".into());
    }
    Ok(())
}
fn size(cols: u16, rows: u16) -> Result<PtySize> {
    if !(1..=1000).contains(&cols) || !(1..=500).contains(&rows) {
        return Err("터미널 크기를 확인하세요.".into());
    }
    Ok(PtySize {
        cols,
        rows,
        pixel_width: 0,
        pixel_height: 0,
    })
}
#[tauri::command]
pub fn terminal_open(app: AppHandle, state: State<'_, TerminalState>) -> Result<()> {
    if let Some(window) = app.get_webview_window("terminal") {
        return window.set_focus().map_err(|e| e.to_string());
    }
    let window = tauri::WebviewWindowBuilder::new(
        &app,
        "terminal",
        tauri::WebviewUrl::App("terminal/terminal.html".into()),
    )
    .title("소낙 런처 · 터미널")
    .inner_size(1000.0, 720.0)
    .build()
    .map_err(|e| e.to_string())?;
    let sessions = state.0.clone();
    window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            if let Ok(mut rows) = sessions.lock() {
                rows.clear();
            }
        }
    });
    Ok(())
}
#[tauri::command]
pub fn terminal_start(
    window: WebviewWindow,
    state: State<'_, TerminalState>,
    id: u32,
    cols: u16,
    rows: u16,
    updates: Channel<Value>,
) -> Result<()> {
    terminal_only(&window)?;
    if id == 0 {
        return Err("터미널 탭을 확인하세요.".into());
    }
    let mut sessions = state
        .0
        .lock()
        .map_err(|_| "터미널 상태를 읽을 수 없습니다.")?;
    if sessions.contains_key(&id) || sessions.len() >= 8 {
        return Err("터미널 탭은 최대 8개까지 열 수 있습니다.".into());
    }
    let pair = native_pty_system()
        .openpty(size(cols, rows)?)
        .map_err(|e| format!("터미널을 열 수 없습니다. · {e}"))?;
    #[cfg(target_os = "windows")]
    let mut command = CommandBuilder::new(
        std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap_or("C:\\Windows".into()))
            .join("System32/WindowsPowerShell/v1.0/powershell.exe"),
    );
    #[cfg(not(target_os = "windows"))]
    let mut command = CommandBuilder::new(if cfg!(target_os = "macos") {
        "/bin/zsh"
    } else {
        "/bin/bash"
    });
    command.arg(if cfg!(target_os = "windows") {
        "-NoLogo"
    } else {
        "-l"
    });
    command.env_clear();
    for (key, value) in std::env::vars_os() {
        let name = key.to_string_lossy().to_ascii_uppercase();
        if [
            "PATH",
            "HOME",
            "USER",
            "LOGNAME",
            "LANG",
            "SHELL",
            "TMP",
            "TMPDIR",
            "TEMP",
            "USERPROFILE",
            "SYSTEMROOT",
            "WINDIR",
            "COMSPEC",
            "APPDATA",
            "LOCALAPPDATA",
            "PATHEXT",
            "HOMEDRIVE",
            "HOMEPATH",
            "SSH_AUTH_SOCK",
        ]
        .contains(&name.as_str())
            || name.starts_with("LC_")
        {
            command.env(key, value);
        }
    }
    command.env("TERM", "xterm-256color");
    if let Ok(home) = window.app_handle().path().home_dir() {
        command.cwd(home);
    }
    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;
    let mut child = pair
        .slave
        .spawn_command(command)
        .map_err(|e| format!("셸을 시작하지 못했습니다. · {e}"))?;
    let killer = child.clone_killer();
    drop(pair.slave);
    let generation = uuid::Uuid::new_v4();
    sessions.insert(
        id,
        Session {
            generation,
            master: pair.master,
            writer,
            killer,
        },
    );
    let shared = state.0.clone();
    std::thread::spawn(move || {
        // Keep incomplete UTF-8 sequences between reads (Korean/emoji often cross chunks).
        let mut pending = Vec::new();
        let mut buffer = [0u8; 16384];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(count) => {
                    pending.extend_from_slice(&buffer[..count]);
                    let mut offset = 0;
                    while offset < pending.len() {
                        match std::str::from_utf8(&pending[offset..]) {
                            Ok(text) => {
                                let _ = updates.send(json!({"id":id,"data":text}));
                                offset = pending.len();
                            }
                            Err(error) => {
                                let valid = error.valid_up_to();
                                if valid > 0 {
                                    let _ = updates.send(json!({"id":id,"data":std::str::from_utf8(&pending[offset..offset+valid]).unwrap_or_default()}));
                                    offset += valid;
                                }
                                if let Some(invalid) = error.error_len() {
                                    let _ = updates.send(json!({"id":id,"data":"�"}));
                                    offset += invalid;
                                } else {
                                    break;
                                }
                            }
                        }
                    }
                    pending.drain(..offset);
                }
            }
        }
        let status = child.wait().map(|s| s.exit_code()).unwrap_or(1);
        if let Ok(mut rows) = shared.lock() {
            if rows
                .get(&id)
                .is_some_and(|row| row.generation == generation)
            {
                rows.remove(&id);
            }
        }
        let _ = updates.send(json!({"id":id,"exitCode":status}));
    });
    Ok(())
}
#[tauri::command]
pub fn terminal_write(
    window: WebviewWindow,
    state: State<'_, TerminalState>,
    id: u32,
    data: String,
) -> Result<()> {
    terminal_only(&window)?;
    if data.len() > 65536 {
        return Err("터미널 입력이 너무 큽니다.".into());
    }
    let mut rows = state
        .0
        .lock()
        .map_err(|_| "터미널 상태를 읽을 수 없습니다.")?;
    let session = rows
        .get_mut(&id)
        .ok_or("터미널이 종료됐습니다. 새 탭을 여세요.")?;
    session
        .writer
        .write_all(data.as_bytes())
        .and_then(|_| session.writer.flush())
        .map_err(|_| "터미널 입력을 보낼 수 없습니다.".into())
}
#[tauri::command]
pub fn terminal_resize(
    window: WebviewWindow,
    state: State<'_, TerminalState>,
    id: u32,
    cols: u16,
    rows: u16,
) -> Result<()> {
    terminal_only(&window)?;
    state
        .0
        .lock()
        .map_err(|_| "터미널 상태를 읽을 수 없습니다.")?
        .get(&id)
        .ok_or("터미널이 종료됐습니다.")?
        .master
        .resize(size(cols, rows)?)
        .map_err(|_| "터미널 크기를 바꿀 수 없습니다.".into())
}
#[tauri::command]
pub fn terminal_close(
    window: WebviewWindow,
    state: State<'_, TerminalState>,
    id: Option<u32>,
) -> Result<()> {
    terminal_only(&window)?;
    let mut sessions = state
        .0
        .lock()
        .map_err(|_| "터미널 상태를 읽을 수 없습니다.")?;
    if let Some(id) = id {
        sessions.remove(&id);
    } else {
        sessions.clear();
        drop(sessions);
        window.close().map_err(|e| e.to_string())?;
    }
    Ok(())
}
fn validate(value: &Value) -> Result<Value> {
    let name = value["name"].as_str().unwrap_or_default().trim();
    let category = value["category"].as_str().unwrap_or_default().trim();
    let command = value["command"].as_str().unwrap_or_default();
    if name.is_empty()
        || name.chars().count() > 60
        || category.chars().count() > 40
        || name.chars().chain(category.chars()).any(char::is_control)
        || command.trim().is_empty()
        || command.len() > 16384
        || command.chars().count() > 4096
        || command
            .chars()
            .any(|c| c.is_control() || c == '\u{2028}' || c == '\u{2029}')
    {
        return Err("이름 60자, 분류 40자, 명령어는 4,096자 이내의 한 줄로 입력하세요.".into());
    }
    Ok(json!({"name":name,"category":category,"command":command}))
}
#[tauri::command]
pub async fn terminal_commands(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, NasState>,
    action: String,
    input: Option<Value>,
) -> Result<Value> {
    terminal_only(&window)?;
    let mut settings_guard = state.settings.lock().await;
    let mut data = match settings_guard.as_ref() {
        Some(data) => data.clone(),
        None => settings::load(&app)?,
    };
    let mut commands = data["terminalCommands"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let value = input.unwrap_or(Value::Null);
    let result = match action.as_str() {
        "list" => return Ok(json!(commands)),
        "appearance" => return Ok(json!(data["lightMode"] == true)),
        "save" => {
            let mut row = validate(&value)?;
            if let Some(id) = value["id"].as_str() {
                let index = commands
                    .iter()
                    .position(|item| item["id"] == id)
                    .ok_or("명령어를 찾을 수 없습니다.")?;
                row["id"] = json!(id);
                commands[index] = row;
            } else {
                if commands.len() >= 100 {
                    return Err("명령어는 최대 100개까지 저장할 수 있습니다.".into());
                }
                row["id"] = json!(uuid::Uuid::new_v4().to_string());
                commands.push(row);
            }
            json!(commands)
        }
        "remove" => {
            commands.retain(|item| item["id"] != value);
            json!(commands)
        }
        "export" => {
            let Some(path) = app
                .dialog()
                .file()
                .add_filter("소낙 런처 명령어 백업", &["json"])
                .set_file_name("sonac-terminal-commands.json")
                .blocking_save_file()
            else {
                return Ok(Value::Null);
            };
            let path = path.into_path().map_err(|_| "저장 위치를 확인하세요.")?;
            let mut file =
                tempfile::NamedTempFile::new_in(path.parent().ok_or("저장 폴더를 확인하세요.")?)
                    .map_err(|e| e.to_string())?;
            serde_json::to_writer_pretty(
                &mut file,
                &json!({"format":"sonac-terminal-commands","version":1,"commands":commands}),
            )
            .map_err(|e| e.to_string())?;
            file.as_file().sync_all().map_err(|e| e.to_string())?;
            file.persist(&path).map_err(|e| e.to_string())?;
            return Ok(
                json!({"filename":path.file_name().unwrap_or_default().to_string_lossy(),"count":commands.len()}),
            );
        }
        "import" => {
            let Some(path) = app
                .dialog()
                .file()
                .add_filter("소낙 런처 명령어 백업", &["json"])
                .blocking_pick_file()
            else {
                return Ok(Value::Null);
            };
            let file =
                std::fs::File::open(path.into_path().map_err(|_| "파일 위치를 확인하세요.")?)
                    .map_err(|e| e.to_string())?;
            let mut bytes = Vec::new();
            file.take(4 * 1024 * 1024 + 1)
                .read_to_end(&mut bytes)
                .map_err(|e| e.to_string())?;
            if bytes.len() > 4 * 1024 * 1024 {
                return Err("4MB 이하의 백업 파일을 선택하세요.".into());
            }
            let imported: Value =
                serde_json::from_slice(bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes))
                    .map_err(|_| "올바른 JSON 백업 파일을 선택하세요.")?;
            let rows = imported["commands"]
                .as_array()
                .filter(|r| r.len() <= 100)
                .ok_or("명령어 백업을 확인하세요.")?;
            if imported["format"] != "sonac-terminal-commands" || imported["version"] != 1 {
                return Err("소낙 런처 명령어 백업을 선택하세요.".into());
            }
            let mut added = 0;
            let mut skipped = 0;
            for entry in rows {
                let mut row = validate(entry)?;
                if commands.iter().any(|old| {
                    old["name"] == row["name"]
                        && old["category"].as_str().unwrap_or_default()
                            == row["category"].as_str().unwrap_or_default()
                        && old["command"] == row["command"]
                }) {
                    skipped += 1;
                    continue;
                }
                if commands.len() >= 100 {
                    return Err("합치면 100개를 초과합니다. 명령어를 정리하세요.".into());
                }
                row["id"] = json!(uuid::Uuid::new_v4().to_string());
                commands.push(row);
                added += 1;
            }
            json!({"commands":commands,"added":added,"skipped":skipped})
        }
        _ => return Err("지원하지 않는 명령어 작업입니다.".into()),
    };
    data["terminalCommands"] = json!(commands);
    settings::write(&app, &data)?;
    *settings_guard = Some(data);
    Ok(result)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn commands_never_allow_multiline_or_control_characters() {
        assert!(validate(&json!({"name":"SSH","command":"ssh user@example.test"})).is_ok());
        for command in ["ssh host\nrm file", "echo\u{2028}bad", "\t"] {
            assert!(validate(&json!({"name":"x","command":command})).is_err());
        }
        assert!(size(0, 24).is_err());
        assert!(size(80, 24).is_ok());
    }
}

#[cfg(all(test, unix))]
mod pty_tests {
    use super::*;
    #[test]
    fn native_shell_gets_a_tty_and_preserves_korean_output() {
        let pair = native_pty_system().openpty(size(91, 27).unwrap()).unwrap();
        let mut command = CommandBuilder::new("/bin/sh");
        command.args(["-c", "test -t 0 && stty size && printf '소낙 터미널\\n'"]);
        let mut child = pair.slave.spawn_command(command).unwrap();
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader().unwrap();
        let (send, receive) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            let _ = reader.read_to_end(&mut bytes);
            let _ = send.send(bytes);
        });
        let output = receive.recv_timeout(std::time::Duration::from_secs(10));
        if output.is_err() {
            let _ = child.kill();
        }
        let text = String::from_utf8(output.unwrap()).unwrap();
        assert!(text.contains("27 91"), "{text}");
        assert!(text.contains("소낙 터미널"), "{text}");
        assert!(child.wait().unwrap().success());
    }
}
