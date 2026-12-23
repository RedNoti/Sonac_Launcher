use super::*;
use reqwest::{multipart, Body};
use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    time::Instant,
};
use tauri::{ipc::Channel, Manager};
use tauri_plugin_dialog::DialogExt;
use tokio::{
    fs,
    io::{AsyncReadExt, AsyncWriteExt},
};
use tokio_util::io::ReaderStream;

const MAX_TREE: usize = 50_000;
const MAX_FILE: u64 = 64 * 1024 * 1024 * 1024;

#[derive(Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Counts {
    pending: bool,
    downloaded: usize,
    skipped: usize,
    errors: usize,
    message: String,
    files: Vec<String>,
    file_count: usize,
}

#[derive(Default, serde::Serialize)]
pub struct UploadCounts {
    #[serde(skip_serializing_if="Option::is_none")]
    retry_id: Option<String>,
    uploaded: usize,
    folders: usize,
    skipped: usize,
    errors: Vec<String>,
}

pub(super) struct UploadRetry {
    profile: String, folder: String, at: Instant, paths: Vec<(PathBuf,String)>,
}
struct UploadReader {
    file: fs::File,
    channel: Channel<Value>,
    name: String,
    index: usize,
    total: u64,
    bytes: u64,
    last: Instant,
}

impl tokio::io::AsyncRead for UploadReader {
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buffer: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let reader = self.get_mut();
        let before = buffer.filled().len();
        let result = std::pin::Pin::new(&mut reader.file).poll_read(cx, buffer);
        if matches!(result, std::task::Poll::Ready(Ok(()))) {
            reader.bytes += (buffer.filled().len() - before) as u64;
            if reader.last.elapsed() >= Duration::from_millis(150) {
                progress(
                    &reader.channel,
                    "upload",
                    &reader.name,
                    reader.bytes,
                    Some(reader.total),
                    reader.index,
                    false,
                );
                reader.last = Instant::now();
            }
        }
        result
    }
}

pub(super) fn local_name(name: &str) -> Result<&str> {
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.chars().count() == 4
            && matches!(stem.chars().last(), Some('1'..='9' | '¹' | '²' | '³'));
    let folded = name.to_lowercase();
    let protected = matches!(folded.as_str(), ".git" | ".ssh" | ".gnupg" | "autorun.inf")
        || folded.starts_with(".sonac-stage-")
        || folded.starts_with(".sonac-") && folded.ends_with(".part");
    if !valid_component(name)
        || name.len() > 255
        || name.ends_with([' ', '.'])
        || name.contains(['<', '>', ':', '"', '|', '?', '*'])
        || reserved
        || protected
        || name
            .chars()
            .any(|c| matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
    {
        return Err("이 PC에 저장할 수 없는 파일 이름입니다.".into());
    }
    Ok(name)
}

fn child(folder: &str, name: &str) -> Result<String> {
    Ok(format!(
        "{}/{}",
        folder.trim_end_matches('/'),
        local_name(name)?
    ))
}

fn available_name(name: &str, siblings: &[Value]) -> Result<String> {
    let (stem, extension) = name
        .rsplit_once('.')
        .filter(|(stem, _)| !stem.is_empty())
        .map(|(stem, ext)| (stem, format!(".{ext}")))
        .unwrap_or((name, String::new()));
    for index in 2..=50_000 {
        let candidate = format!("{stem} ({index}){extension}");
        local_name(&candidate)?;
        if !siblings.iter().any(|row| {
            row["name"]
                .as_str()
                .is_some_and(|n| n.to_lowercase() == candidate.to_lowercase())
        }) {
            return Ok(candidate);
        }
    }
    Err("사용할 수 있는 파일 이름을 찾지 못했습니다.".into())
}

fn path_error(error: std::io::Error) -> String {
    format!("로컬 파일을 처리하지 못했습니다. ({})", error.kind())
}

pub(super) async fn canonical_directory(path: &Path) -> Result<PathBuf> {
    let canonical = fs::canonicalize(path).await.map_err(path_error)?;
    if !fs::metadata(&canonical).await.map_err(path_error)?.is_dir() {
        return Err("저장 폴더를 다시 선택하세요.".into());
    }
    Ok(dunce::simplified(&canonical).to_owned())
}

async fn nested_directory(parent: &Path, name: &str) -> Result<PathBuf> {
    let target = parent.join(local_name(name)?);
    match fs::create_dir(&target).await {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(path_error(error)),
    }
    let info = fs::symlink_metadata(&target).await.map_err(path_error)?;
    if !info.is_dir() || info.file_type().is_symlink() {
        return Err("같은 이름의 파일 또는 링크가 있습니다.".into());
    }
    let resolved = canonical_directory(&target).await?;
    if resolved.parent() != Some(parent) {
        return Err("저장 폴더가 변경됐습니다.".into());
    }
    Ok(resolved)
}

fn progress(
    channel: &Channel<Value>,
    direction: &str,
    name: &str,
    bytes: u64,
    total: Option<u64>,
    index: usize,
    done: bool,
) {
    let _ = channel.send(json!({
        "direction": direction, "name": name, "bytes": bytes, "total": total, "index": index,
        "status": if done { "done" } else { "transferring" }
    }));
}

impl NasSession {
    pub(super) async fn file_response(&self,path:&str)->Result<Response>{
        let active=self.recovery.lock().await.clone();let current=active.as_deref().unwrap_or(self);
        match current.file_response_once(path).await{Err(error)if expired_session(&error)&&self.renewable.load(Ordering::Acquire)=>self.renew(active).await?.file_response_once(path).await,result=>result}
    }
    async fn file_response_once(&self, path: &str) -> Result<Response> {
        if let Some(dav)=&self.dav{return dav.send("GET",path,false,&[],None).await;}
        let api = self
            .download
            .as_ref()
            .ok_or("DSM 다운로드 API를 찾을 수 없습니다.")?;
        let filename = serde_json::to_string(&[path]).map_err(|_| "파일 경로를 확인하세요.")?;
        let mut fields = vec![
            ("api", api.name),
            ("version", api.version.as_str()),
            ("method", "download"),
            ("path", &filename),
            ("mode", "download"),
        ];
        if let Some(token) = &self.token {
            fields.push(("SynoToken", token));
        }
        let response = self
            .client
            .post(api.url.clone())
            .header(header::COOKIE, &self.cookie)
            .timeout(Duration::from_secs(3600))
            .form(&fields)
            .send()
            .await
            .map_err(network_error)?;
        let content_type = response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if !response.status().is_success()
            || (!response.headers().contains_key(header::CONTENT_DISPOSITION)
                && (content_type.starts_with("application/json")
                    || content_type.starts_with("text/html")))
        {
            dsm_data(response).await?;
            return Err("DSM이 파일 대신 상태 응답을 반환했습니다.".into());
        }
        Ok(response)
    }

    pub(super) async fn upload_file(&self,folder:&str,path:&Path,name:&str,overwrite:bool,channel:&Channel<Value>,index:usize)->Result<()>{
        if !self.remote_writes.load(Ordering::Relaxed){return Err("NAS 쓰기가 꺼져 있습니다.".into());}
        let active=self.recovery.lock().await.clone();let current=active.as_deref().unwrap_or(self);
        // Retry only an explicit DSM authentication rejection, never an uncertain
        // network failure after an upload may already have been committed.
        match current.upload_file_once(folder,path,name,overwrite,channel,index).await{Err(error)if expired_session(&error)&&self.renewable.load(Ordering::Acquire)=>self.renew(active).await?.upload_file_once(folder,path,name,overwrite,channel,index).await,result=>result}
    }
    async fn upload_file_once(
        &self,
        folder: &str,
        path: &Path,
        name: &str,
        overwrite: bool,
        channel: &Channel<Value>,
        index: usize,
    ) -> Result<()> {
        if !self.remote_writes.load(Ordering::Relaxed) {
            return Err("NAS 쓰기가 꺼져 있습니다.".into());
        }
        if let Some(dav)=&self.dav {
            let info=fs::symlink_metadata(path).await.map_err(path_error)?;if !info.is_file()||info.file_type().is_symlink()||info.len()>MAX_FILE{return Err("업로드할 일반 파일을 선택하세요.".into());}
            let name=local_name(name)?;let file=fs::File::open(path).await.map_err(path_error)?;let reader=UploadReader{file,channel:channel.clone(),name:name.to_owned(),index,total:info.len(),bytes:0,last:Instant::now()};let mut headers=vec![("Content-Type","application/octet-stream".into()),("Content-Length",info.len().to_string())];if !overwrite{headers.push(("If-None-Match","*".into()));}dav.send("PUT",&child(folder,name)?,false,&headers,Some(Body::wrap_stream(ReaderStream::new(reader)))).await?;progress(channel,"upload",name,info.len(),Some(info.len()),index,true);return Ok(());
        }
        let api = self
            .upload
            .as_ref()
            .ok_or("DSM 업로드 API를 찾을 수 없습니다.")?;
        let info = fs::symlink_metadata(path).await.map_err(path_error)?;
        if !info.is_file() || info.file_type().is_symlink() || info.len() > MAX_FILE {
            return Err("업로드할 파일의 종류 또는 용량을 확인하세요.".into());
        }
        let file = fs::File::open(path).await.map_err(path_error)?;
        let reader = UploadReader {
            file,
            channel: channel.clone(),
            name: name.to_owned(),
            index,
            total: info.len(),
            bytes: 0,
            last: Instant::now(),
        };
        let part = multipart::Part::stream_with_length(
            Body::wrap_stream(ReaderStream::new(reader)),
            info.len(),
        )
        .file_name(local_name(name)?.to_owned());
        let mut body = multipart::Form::new()
            .text("api", api.name)
            .text("version", api.version.clone())
            .text("method", "upload")
            .text("path", folder.to_owned())
            .text("overwrite", overwrite.to_string())
            .text("create_parents", "false");
        if let Some(token) = &self.token {
            body = body.text("SynoToken", token.clone());
        }
        progress(channel, "upload", name, 0, Some(info.len()), index, false);
        let response = self
            .client
            .post(api.url.clone())
            .header(header::COOKIE, &self.cookie)
            .timeout(Duration::from_secs(3600))
            .multipart(body.part("file", part))
            .send()
            .await
            .map_err(network_error)?;
        dsm_data(response).await?;
        progress(
            channel,
            "upload",
            name,
            info.len(),
            Some(info.len()),
            index,
            true,
        );
        Ok(())
    }
}

pub(super) struct SyncChoice<'a> {
    state: &'a NasState,
    updates: &'a Channel<Value>,
    policy: Mutex<String>,
}

async fn file_hash(path: &Path) -> Result<Vec<u8>> {
    let mut input = fs::File::open(path).await.map_err(path_error)?;
    let mut digest = Sha256::new();
    let mut buffer = vec![0; 128 * 1024];
    loop {
        let size = input.read(&mut buffer).await.map_err(path_error)?;
        if size == 0 {
            break;
        }
        digest.update(&buffer[..size]);
    }
    Ok(digest.finalize().to_vec())
}

// Some removable and network volumes cannot create hard links. Keep exclusive
// destination creation when falling back from tempfile's no-clobber publish.
async fn publish_new(temp: tempfile::NamedTempFile, target: PathBuf) -> Result<bool> {
    tauri::async_runtime::spawn_blocking(move || {
        let failed = match temp.persist_noclobber(&target) {
            Ok(_) => return Ok(true),
            Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => {
                return Ok(false)
            }
            Err(error) => error,
        };
        use std::io::ErrorKind;
        if !matches!(
            failed.error.kind(),
            ErrorKind::PermissionDenied
                | ErrorKind::Unsupported
                | ErrorKind::InvalidInput
                | ErrorKind::IsADirectory
                | ErrorKind::CrossesDevices
        ) {
            return Err(path_error(failed.error));
        }
        let mut source = failed.file.reopen().map_err(path_error)?;
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut destination = match options.open(&target) {
            Ok(file) => file,
            Err(error) if error.kind() == ErrorKind::AlreadyExists => return Ok(false),
            Err(error) => return Err(path_error(error)),
        };
        let copied =
            std::io::copy(&mut source, &mut destination).and_then(|_| destination.sync_all());
        if let Err(error) = copied {
            // Only remove the incomplete file if the destination still names
            // the file we created. Never remove a replacement or symbolic link.
            let own = destination.metadata().ok();
            let current = std::fs::symlink_metadata(&target).ok();
            if let (Some(own), Some(current)) = (own, current) {
                #[cfg(unix)]
                let same = {
                    use std::os::unix::fs::MetadataExt;
                    own.dev() == current.dev() && own.ino() == current.ino()
                };
                #[cfg(not(unix))]
                let same = own
                    .created()
                    .ok()
                    .zip(current.created().ok())
                    .is_some_and(|(a, b)| a == b)
                    && own.len() == current.len();
                if same && current.is_file() && !current.file_type().is_symlink() {
                    drop(destination);
                    let _ = std::fs::remove_file(&target);
                }
            }
            return Err(path_error(error));
        }
        if let Ok(modified) = source.metadata().and_then(|info| info.modified()) {
            destination.set_modified(modified).map_err(path_error)?;
        }
        Ok(true)
    })
    .await
    .map_err(|_| "파일 저장 작업이 종료됐습니다.".to_owned())?
}

struct LocalSnapshot {
    size: u64,
    modified: std::time::SystemTime,
    hash: Vec<u8>,
}
impl LocalSnapshot {
    async fn read(path: &Path) -> Result<Option<Self>> {
        let info = match fs::symlink_metadata(path).await {
            Ok(info) => info,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(path_error(error)),
        };
        if !info.is_file() || info.file_type().is_symlink() {
            return Err("저장 위치에 폴더 또는 링크가 있습니다.".into());
        }
        Ok(Some(Self {
            size: info.len(),
            modified: info.modified().map_err(path_error)?,
            hash: file_hash(path).await?,
        }))
    }
    async fn unchanged(&self, path: &Path) -> Result<()> {
        let current = Self::read(path).await?;
        if current.is_none_or(|current| {
            current.size != self.size
                || current.modified != self.modified
                || current.hash != self.hash
        }) {
            return Err("확인하는 동안 PC 파일이 변경되어 보존했습니다.".into());
        }
        Ok(())
    }
}

pub(super) async fn download_file(
    session: &NasSession,
    row: &Value,
    target: &Path,
    replace: bool,
    choice: Option<&SyncChoice<'_>>,
    mut report: impl FnMut(u64, Option<u64>, bool),
) -> Result<bool> {
    match fs::symlink_metadata(target).await {
        Ok(metadata) if !metadata.is_file() || metadata.file_type().is_symlink() => {
            return Err("저장 위치에 폴더 또는 링크가 있습니다.".into())
        }
        Ok(_) if !replace && choice.is_none() => return Ok(false),
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(path_error(error)),
    }
    let original = LocalSnapshot::read(target).await?;
    let parent = target.parent().ok_or("저장 폴더를 확인하세요.")?;
    if canonical_directory(parent).await? != parent {
        return Err("저장 폴더가 변경됐습니다.".into());
    }
    let remote = row["path"].as_str().ok_or("파일 경로를 확인하세요.")?;
    let known = row["size"].as_u64();
    if known.is_some_and(|size| size > MAX_FILE) {
        return Err("파일 용량 제한을 초과했습니다.".into());
    }
    let temp = tempfile::NamedTempFile::new_in(parent).map_err(path_error)?;
    let mut output = fs::File::from_std(temp.reopen().map_err(path_error)?);
    let mut response = session.file_response(remote).await?;
    let mut bytes = 0;
    let mut digest = Sha256::new();
    let mut last_report = Instant::now();
    report(0, known, false);
    while let Some(chunk) = response.chunk().await.map_err(network_error)? {
        bytes += chunk.len() as u64;
        if bytes > known.unwrap_or(MAX_FILE) {
            return Err("다운로드가 예상 파일 크기를 초과했습니다.".into());
        }
        digest.update(&chunk);
        output.write_all(&chunk).await.map_err(path_error)?;
        if last_report.elapsed() >= Duration::from_millis(150) {
            report(bytes, known, false);
            last_report = Instant::now();
        }
    }
    if known.is_some_and(|size| bytes != size) {
        return Err("다운로드한 크기가 NAS의 파일 목록과 다릅니다.".into());
    }
    output.sync_all().await.map_err(path_error)?;
    drop(output);
    publish_file(temp, original, row, target, replace, choice, digest.finalize().to_vec(), bytes, known, report).await
}

async fn publish_file(
    temp: tempfile::NamedTempFile, original: Option<LocalSnapshot>, row: &Value,
    target: &Path, replace: bool, choice: Option<&SyncChoice<'_>>, hash: Vec<u8>,
    bytes: u64, known: Option<u64>, mut report: impl FnMut(u64, Option<u64>, bool),
) -> Result<bool> {
    let parent=target.parent().ok_or("저장 폴더를 확인하세요.")?;
    if let Some(expected) = row["sha256"].as_str() {
        if expected
            != hash
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>()
        {
            return Err("다운로드한 파일이 서명 목록의 해시와 다릅니다.".into());
        }
    }
    if canonical_directory(parent).await? != parent {
        return Err("저장 폴더가 변경됐습니다.".into());
    }
    let mut replace = replace;
    if let Some(original) = &original {
        original.unchanged(target).await?;
        if original.hash == hash {
            return Ok(false);
        }
        if let Some(choice) = choice {
            let local_ms = original
                .modified
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64;
            let newer = row["modified"]
                .as_u64()
                .is_some_and(|remote| remote > local_ms.saturating_add(1000));
            let policy = choice.policy.lock().await.clone();
            replace = if newer || policy == "replace" {
                true
            } else if policy == "keep" {
                false
            } else {
                let answer = super::prompts::ask(choice.state, choice.updates, json!({
                        "title": "PC 파일을 유지할까요?",
                        "message": if row["modified"].is_null() { "서버 파일과 PC 파일의 최신 여부를 비교할 수 없습니다." } else { "서버 파일이 PC 파일보다 최신이 아닙니다." },
                        "detail": format!("{}\n서버 파일로 교체하면 PC의 수정 내용이 덮어써집니다.", target.display()),
                        "rememberChoice": true,
                        "rememberLabel": "앞으로 이 선택으로 고정하기 · 설정에서 변경 가능",
                        "choices": [{"value":"replace","label":"서버 파일로 교체","style":"danger"},{"value":"keep","label":"PC 파일 유지"}]
                    })).await?;
                let value = answer["value"].as_str().unwrap_or("keep");
                if answer["applyToRemaining"] == true {
                    *choice.policy.lock().await = value.to_owned();
                }
                value == "replace"
            };
            if !replace {
                return Ok(false);
            }
        }
        original.unchanged(target).await?;
    }
    if let Some(ms) = row["modified"].as_u64() {
        if let Some(modified) = std::time::UNIX_EPOCH.checked_add(Duration::from_millis(ms)) {
            temp.as_file().set_modified(modified).map_err(path_error)?;
        }
    }
    if replace && original.is_some() {
        temp.persist(target).map_err(|e| path_error(e.error))?;
    } else if !publish_new(temp, target.to_owned()).await? {
        return Ok(false);
    }
    report(bytes, known.or(Some(bytes)), true);
    Ok(true)
}

async fn pick_directory(app: AppHandle, title: &'static str) -> Result<Option<PathBuf>> {
    #[cfg(desktop)]
    {
        let picked = tauri::async_runtime::spawn_blocking(move || {
            app.dialog().file().set_title(title).blocking_pick_folder()
        })
        .await
        .map_err(|error| error.to_string())?;
        return picked
            .map(|value| {
                value
                    .into_path()
                    .map_err(|_| "로컬 폴더를 선택하세요.".into())
            })
            .transpose();
    }
    #[cfg(mobile)]
    {
        let _ = (app, title);
        Err("이 개발판의 폴더 선택은 데스크톱에서 사용할 수 있습니다.".into())
    }
}

#[tauri::command]
pub async fn nas_choose_local(app: AppHandle, state: State<'_, NasState>) -> Result<String> {
    connection(&state).await?;
    let Some(folder) = pick_directory(app, "동기화 폴더 선택").await? else {
        return Ok(String::new());
    };
    let folder = canonical_directory(&folder).await?;
    let visible = folder
        .to_str()
        .ok_or("이 폴더 경로를 표시할 수 없습니다.")?
        .to_owned();
    *state.picked.lock().await = Some(folder);
    Ok(visible)
}

#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
pub struct SyncInput {
    automatic: Option<bool>,
    launch_at_login: Option<bool>,
    remote: String,
    local: String,
    interval: Value,
}

#[tauri::command]
pub async fn nas_settings(
    app: AppHandle,
    state: State<'_, NasState>,
    input: SyncInput,
) -> Result<Value> {
    let _guard = state
        .transfers
        .try_lock()
        .map_err(|_| "파일 작업이 끝난 뒤 설정을 저장하세요.")?;
    let session = connection(&state).await?;
    let old = app_settings(&app, &state).await?;
    let id = session.id();
    let mut data = old.clone();
    if data["workspaces"][&id].is_null() {
        data["workspaces"][&id] = settings::workspace_defaults();
    }
    let existing = &mut data["workspaces"][&id];
    let local = PathBuf::from(&input.local);
    if existing["local"].as_str() != Some(&input.local)
        && state.picked.lock().await.as_deref() != Some(&local)
    {
        return Err("이 PC의 동기화 폴더를 먼저 선택하세요.".into());
    }
    if (input.remote == "/" && session.provider=="synology")
        || !valid_folder(&input.remote)
        || canonical_directory(&local).await? != local
    {
        return Err("동기화 폴더를 확인하세요.".into());
    }
    if existing["remote"].as_str() != Some(&input.remote)
        && existing["integrityKey"]
            .as_str()
            .is_some_and(|key| !key.is_empty())
    {
        return Err("서명 검증이 설정된 항목은 동기화를 해제한 뒤 새 폴더로 다시 등록하세요.".into());
    }
    session.files(&input.remote).await?;
    let interval = input
        .interval
        .as_u64()
        .or_else(|| input.interval.as_str()?.parse().ok())
        .filter(|n| (1..=1440).contains(n))
        .ok_or("동기화 간격을 확인하세요.")?;
    if existing["remote"] != input.remote || existing["local"] != input.local {
        existing["last"] = Value::Null;
    }
    existing["remote"] = json!(input.remote);
    existing["local"] = json!(input.local);
    existing["interval"] = json!(interval);
    if let Some(value)=input.automatic {existing["automatic"]=json!(value);}
    if let Some(value)=input.launch_at_login {super::desktop::preference(&app,&state,"launchAtLogin",value).await?;data["launchAtLogin"]=json!(value);}
    settings::write(&app, &data)?;
    *state.settings.lock().await = Some(data.clone());
    drop(_guard);
    nas_state(app, state).await
}

async fn scan_missing(session: &NasSession, remote: &str, root: &Path) -> Result<Counts> {
    let mut counts = Counts::default();
    let mut folders = vec![(remote.to_owned(), root.to_owned(), 0)];
    let mut visited = 0;
    while let Some((remote, directory, depth)) = folders.pop() {
        if canonical_directory(&directory).await? != directory {
            return Err("동기화 폴더가 변경됐습니다.".into());
        }
        for row in session.files(&remote).await? {
            visited += 1;
            if visited > MAX_TREE || depth >= 40 {
                return Err("동기화 폴더의 크기 또는 깊이 한도를 초과했습니다.".into());
            }
            let name = local_name(row["name"].as_str().ok_or("파일 이름을 확인하세요.")?)?;
            if name.eq_ignore_ascii_case(".sonac-files.json")
                || (depth == 0 && name == "sonac-launcher.config.json") {
                continue;
            }
            let destination = directory.join(name);
            let info = match fs::symlink_metadata(&destination).await {
                Ok(info) => info,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    counts.pending = true;
                    return Ok(counts);
                }
                Err(error) => return Err(path_error(error)),
            };
            if info.is_dir() && row["directory"] == true {
                let child = row["path"].as_str().ok_or("NAS 폴더를 확인하세요.")?;
                folders.push((child.to_owned(), destination, depth + 1));
                continue;
            }
            if !info.is_file() || row["directory"] == true {
                return Err("저장 위치에 같은 이름의 폴더, 파일 또는 링크가 있습니다.".into());
            }
            let modified = info.modified().ok().and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|time| time.as_millis() as u64);
            counts.pending |= row["modified"].as_u64().zip(modified)
                .is_some_and(|(remote, local)| remote > local.saturating_add(1000));
            counts.skipped += 1;
            counts.file_count += 1;
            if counts.files.len() < 300 {
                if let Ok(relative) = destination.strip_prefix(root) {
                    counts.files.push(relative.to_string_lossy().replace('\\', "/"));
                }
            }
        }
    }
    counts.files.sort();
    Ok(counts)
}

async fn scan_signed(record: &Value, directory: &Path) -> Result<Counts> {
    let mut counts = Counts::default();
    for entry in record["files"].as_array().ok_or("서명 파일 목록을 확인하세요.")? {
        let name = local_name(entry["name"].as_str().ok_or("서명 파일 이름을 확인하세요.")?)?;
        if name == "sonac-launcher.config.json" { continue; }
        let path = directory.join(name);
        let info = match fs::symlink_metadata(&path).await {
            Ok(info) => info,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                counts.pending = true;
                return Ok(counts);
            }
            Err(error) => return Err(path_error(error)),
        };
        if !info.is_file() { return Err("같은 이름의 폴더 또는 링크가 있습니다.".into()); }
        if entry["size"].as_u64() != Some(info.len())
            || file_hash(&path).await?.iter().map(|byte| format!("{byte:02x}")).collect::<String>()
                != entry["sha256"].as_str().unwrap_or_default()
        {
            counts.pending = true;
            return Ok(counts);
        }
        counts.skipped += 1;
        counts.file_count += 1;
        if counts.files.len() < 300 { counts.files.push(name.to_owned()); }
    }
    Ok(counts)
}

async fn copy_tree(
    session: &NasSession,
    entries: Vec<Value>,
    directory: PathBuf,
    sync: bool,
    choice: Option<&SyncChoice<'_>>,
    mut report: impl FnMut(usize, &str, u64, Option<u64>, bool),
) -> Result<Counts> {
    let root = directory.clone();
    let root_depth = directory.components().count();
    let mut pending: Vec<_> = entries
        .into_iter()
        .rev()
        .map(|row| (row, directory.clone()))
        .collect();
    let mut counts = Counts::default();
    let mut count = 0;
    while let Some((row, directory)) = pending.pop() {
        if count >= MAX_TREE {
            return Err("선택한 파일이 너무 많습니다.".into());
        }
        let index = count;
        count += 1;
        let name = row["name"].as_str().ok_or("파일 이름을 확인하세요.")?;
        if directory.components().count().saturating_sub(root_depth) >= 40 {
            return Err("동기화 폴더의 깊이가 너무 큽니다.".into());
        }
        if sync
            && ["sonac-launcher.config.json", ".sonac-files.json"]
                .iter()
                .any(|n| name.eq_ignore_ascii_case(n))
        {
            continue;
        }
        let outcome = async {
            if row["directory"] == true {
                let child = nested_directory(&directory, name).await?;
                let subfolder = row["path"].as_str().ok_or("NAS 폴더를 확인하세요.")?;
                let files = session.files(subfolder).await?;
                if pending.len() + files.len() + count > MAX_TREE {
                    return Err("선택한 파일이 너무 많습니다.".into());
                }
                pending.extend(files.into_iter().rev().map(|item| (item, child.clone())));
                Ok(None)
            } else {
                download_file(
                    session,
                    &row,
                    &directory.join(local_name(name)?),
                    false,
                    choice,
                    |bytes, total, done| report(index, name, bytes, total, done),
                )
                .await
                .map(Some)
            }
        }
        .await;
        if matches!(outcome, Ok(Some(_))) {
            counts.file_count += 1;
            if counts.files.len() < 300 {
                let path = directory.join(name);
                if let Ok(relative) = path.strip_prefix(&root) {
                    counts.files.push(
                        relative
                            .components()
                            .map(|part| part.as_os_str().to_string_lossy())
                            .collect::<Vec<_>>()
                            .join("/"),
                    );
                }
            }
        }
        match outcome {
            Ok(Some(true)) => counts.downloaded += 1,
            Ok(Some(false)) => counts.skipped += 1,
            Ok(None) => {}
            Err(error) => {
                counts.errors += 1;
                if counts.message.is_empty() {
                    counts.message = format!("{name} · {error}");
                }
            }
        }
    }
    counts.files.sort();
    Ok(counts)
}

async fn github_tree(app:&AppHandle,state:&NasState,job:&Value,directory:PathBuf,choice:&SyncChoice<'_>,mut report:impl FnMut(usize,&str,u64,Option<u64>,bool))->Result<Counts>{
    let repository=job["repository"].as_str().ok_or("GitHub 저장소를 확인하세요.")?;let bytes=super::github::source_archive(app,state,repository,job["branch"].as_str().unwrap_or_default()).await?;
    let temp=tempfile::tempdir().map_err(path_error)?;let unpack=temp.path().to_path_buf();let root=unpack.clone();tauri::async_runtime::spawn_blocking(move||super::server::extract(&bytes,&root)).await.map_err(|_|"GitHub 압축 파일을 풀 수 없습니다.")??;
    let mut top=fs::read_dir(&unpack).await.map_err(path_error)?;let root=top.next_entry().await.map_err(path_error)?.filter(|row|row.path().is_dir()).ok_or("GitHub 압축 폴더를 확인하세요.")?.path();if top.next_entry().await.map_err(path_error)?.is_some(){return Err("GitHub 압축 파일의 루트 폴더를 확인하세요.".into());}
    let mut pending=vec![(root.clone(),directory.clone())];let mut counts=Counts::default();let mut visited=0;
    while let Some((source,destination))=pending.pop(){let mut rows=fs::read_dir(&source).await.map_err(path_error)?;while let Some(row)=rows.next_entry().await.map_err(path_error)?{
        visited+=1;if visited>MAX_TREE{return Err("GitHub 동기화 항목이 너무 많습니다.".into());}let name=row.file_name();let name=local_name(name.to_str().ok_or("GitHub 파일 이름을 확인하세요.")?)?;let info=row.metadata().await.map_err(path_error)?;
        if info.is_dir(){if destination.components().count()-directory.components().count()>=40{return Err("GitHub 폴더의 깊이가 너무 큽니다.".into());}let child=nested_directory(&destination,name).await?;pending.push((row.path(),child));continue;}if !info.is_file(){return Err("GitHub의 링크는 동기화할 수 없습니다.".into());}
        let relative=row.path().strip_prefix(&root).map_err(|_|"GitHub 경로를 확인하세요.")?.components().map(|part|part.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/");
        let target=destination.join(name);let result:Result<bool>=async{
            let original=LocalSnapshot::read(&target).await?;let temp=tempfile::NamedTempFile::new_in(&destination).map_err(path_error)?;let mut output=fs::File::from_std(temp.reopen().map_err(path_error)?);let mut input=fs::File::open(row.path()).await.map_err(path_error)?;let mut digest=Sha256::new();let mut buffer=vec![0u8;128*1024];let mut bytes=0;let mut last=Instant::now();
            loop{let count=input.read(&mut buffer).await.map_err(path_error)?;if count==0{break;}bytes+=count as u64;if bytes>MAX_FILE{return Err("GitHub 파일 크기를 확인하세요.".into());}digest.update(&buffer[..count]);output.write_all(&buffer[..count]).await.map_err(path_error)?;if last.elapsed()>=Duration::from_millis(150){report(visited,&relative,bytes,Some(info.len()),false);last=Instant::now();}}
            output.sync_all().await.map_err(path_error)?;drop(output);let metadata=json!({"path":relative,"modified":null,"name":name,"size":info.len()});publish_file(temp,original,&metadata,&target,false,Some(choice),digest.finalize().to_vec(),bytes,Some(info.len()),|received,total,done|report(visited,&relative,received,total,done)).await
        }.await;
        match result{Ok(downloaded)=>{if downloaded{counts.downloaded+=1;}else{counts.skipped+=1;}counts.file_count+=1;if counts.files.len()<300{counts.files.push(relative);}},Err(error)=>{counts.errors+=1;if counts.message.is_empty(){counts.message=format!("{relative} · {error}");}}}
    }}counts.files.sort();Ok(counts)
}

async fn signed_tree(
    session: &NasSession,
    record: &Value,
    remote: &str,
    directory: PathBuf,
    choice: &SyncChoice<'_>,
    mut report: impl FnMut(usize, &str, u64, Option<u64>, bool),
) -> Result<(Counts, Option<Value>)> {
    let mut counts = Counts::default();
    let mut layout = None;
    for (index, entry) in record["files"]
        .as_array()
        .ok_or("서명 파일 목록을 확인하세요.")?
        .iter()
        .enumerate()
    {
        let name = entry["name"]
            .as_str()
            .ok_or("서명 파일 이름을 확인하세요.")?;
        let mut row = entry.clone();
        row["path"] = json!(format!("{remote}/{name}"));
        if name == "sonac-launcher.config.json" {
            if entry["size"].as_u64().unwrap_or(u64::MAX) > 65536 {
                return Err("서명된 런처 구성이 너무 큽니다.".into());
            }
            let mut response = session.file_response(row["path"].as_str().unwrap()).await?;
            let mut bytes = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(network_error)? {
                if bytes.len() + chunk.len() > 65536 {
                    return Err("런처 구성이 너무 큽니다.".into());
                }
                bytes.extend_from_slice(&chunk);
            }
            if entry["size"] != bytes.len() as u64
                || entry["sha256"] != format!("{:x}", Sha256::digest(&bytes))
            {
                return Err("런처 구성이 서명 목록과 다릅니다.".into());
            }
            layout = Some(super::layout::clean(
                &serde_json::from_slice::<Value>(&bytes)
                    .map_err(|_| "런처 구성을 읽을 수 없습니다.")?,
            )?);
            continue;
        }
        let parts: Vec<_> = name.split('/').collect();
        let mut parent = directory.clone();
        for part in &parts[..parts.len() - 1] {
            parent = nested_directory(&parent, part).await?;
        }
        let filename = parts.last().ok_or("파일 이름을 확인하세요.")?;
        match download_file(
            session,
            &row,
            &parent.join(local_name(filename)?),
            false,
            Some(choice),
            |received, total, done| report(index, name, received, total, done),
        )
        .await
        {
            Ok(downloaded) => {
                if downloaded {
                    counts.downloaded += 1;
                } else {
                    counts.skipped += 1;
                }
                counts.file_count += 1;
                if counts.files.len() < 300 {
                    counts.files.push(name.to_owned());
                }
            }
            Err(error) => {
                counts.errors += 1;
                if counts.message.is_empty() {
                    counts.message = format!("{name} · {error}");
                }
            }
        }
    }
    counts.files.sort();
    Ok((counts, layout))
}

#[tauri::command]
pub async fn nas_download(
    app: AppHandle,
    state: State<'_, NasState>,
    folder: String,
    paths: Vec<String>,
    updates: Channel<Value>,
) -> Result<Option<Counts>> {
    let _guard = state
        .transfers
        .try_lock()
        .map_err(|_| "진행 중인 파일 작업을 끝내세요.")?;
    let session = connection(&state).await?;
    if paths.is_empty() || paths.len() > 1000 {
        return Err("다운로드할 파일을 선택하세요.".into());
    }
    let selected: std::collections::HashSet<_> = paths.iter().collect();
    let rows: Vec<_> = session
        .files(&folder)
        .await?
        .into_iter()
        .filter(|row| {
            selected
                .iter()
                .any(|path| row["path"].as_str() == Some(path.as_str()))
                && row["name"] != "sonac-launcher.config.json"
        })
        .collect();
    if rows.len() != selected.len() {
        return Err("선택한 파일이 바뀌었습니다. 목록을 새로고침하세요.".into());
    }

    if rows.len() == 1 && rows[0]["directory"] != true {
        let row = &rows[0];
        let name = local_name(row["name"].as_str().unwrap_or_default())?.to_owned();
        let initial = name.clone();
        let chosen = tauri::async_runtime::spawn_blocking(move || {
            app.dialog()
                .file()
                .set_title("다운로드 위치 선택")
                .set_file_name(initial)
                .blocking_save_file()
        })
        .await
        .map_err(|error| error.to_string())?;
        let Some(file) = chosen else {
            return Ok(None);
        };
        let file = file
            .into_path()
            .map_err(|_| "이 개발판에서는 로컬 파일 위치를 선택하세요.")?;
        let root = canonical_directory(file.parent().ok_or("저장 폴더를 선택하세요.")?).await?;
        let target = root.join(local_name(
            file.file_name()
                .and_then(|name| name.to_str())
                .unwrap_or_default(),
        )?);
        let received = download_file(&session, row, &target, true, None, |bytes, total, done| {
            progress(&updates, "download", &name, bytes, total, 0, done)
        })
        .await?;
        return Ok(Some(Counts {
            downloaded: usize::from(received),
            ..Counts::default()
        }));
    }
    let Some(folder) = pick_directory(app, "선택한 항목을 저장할 폴더").await? else {
        return Ok(None);
    };
    let directory = canonical_directory(&folder).await?;
    copy_tree(
        &session,
        rows,
        directory,
        false,
        None,
        |index, name, bytes, total, done| {
            progress(&updates, "download", name, bytes, total, index, done)
        },
    )
    .await
    .map(Some)
}

#[tauri::command]
pub async fn nas_upload(
    app: AppHandle,
    state: State<'_, NasState>,
    folder: String,
    pick_folder: bool,
    dropped_id: Option<String>,
    retry_id: Option<String>,
    updates: Channel<Value>,
) -> Result<Option<UploadCounts>> {
    let _guard = state
        .transfers
        .try_lock()
        .map_err(|_| "진행 중인 파일 작업을 끝내세요.")?;
    let session = connection(&state).await?;
    if (folder == "/" && session.provider=="synology") || !valid_folder(&folder) || !session.remote_writes.load(Ordering::Relaxed) {
        return Err("NAS 쓰기를 켜고 업로드할 공유 폴더를 선택하세요.".into());
    }
    let profile=session.id();
    let retry=if let Some(id)=retry_id {Some(state.upload_retries.lock().await.remove(&id).filter(|retry|retry.profile==profile&&retry.folder==folder&&retry.at.elapsed()<Duration::from_secs(1800)).ok_or("실패한 업로드 목록이 만료됐습니다. 파일을 다시 선택하세요.")?)}else{None};
    let paths = if retry.is_some(){Vec::new()}else if let Some(id)=dropped_id{super::drops::take(&state,&id)?}else if pick_folder {
        let Some(folder) = pick_directory(app.clone(), "업로드할 폴더 선택").await? else {
            return Ok(None);
        };
        vec![folder]
    } else {
        let picker = app.clone();
        let paths = tauri::async_runtime::spawn_blocking(move || {
            picker
                .dialog()
                .file()
                .set_title("업로드할 파일 선택")
                .blocking_pick_files()
        })
        .await
        .map_err(|error| error.to_string())?;
        let Some(paths) = paths else {
            return Ok(None);
        };
        paths
            .into_iter()
            .map(|file| {
                file.into_path()
                    .map_err(|_| "이 개발판에서는 로컬 파일을 선택하세요.".into())
            })
            .collect::<Result<Vec<_>>>()?
    };
    let count = retry.as_ref().map_or(paths.len(),|retry|retry.paths.len());
    if count > 1000 {
        return Err("한 번에 최대 1,000개까지 선택할 수 있습니다.".into());
    }
    if !super::files::confirm(&app, &state, &updates, json!({
        "title": "NAS 파일 업로드", "message": format!("{count}개 항목을 NAS에 업로드할까요?"), "action": "업로드"
    })).await? { return Ok(None); }
    let mut pending: Vec<_> = if let Some(retry)=retry{retry.paths.into_iter().rev().collect()}else{paths.into_iter().rev().map(|path|(path,folder.clone())).collect()};
    let retry_folder=folder.clone();let mut failed=Vec::new();
    let mut counts = UploadCounts::default();
    let mut conflict_action: Option<String> = None;
    let mut index = 0;
    while let Some((path, folder)) = pending.pop() {
        if index >= MAX_TREE {
            return Err("선택한 파일이 너무 많습니다.".into());
        }
        let name = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or_default();
        index += 1;
        let result: Result<()> = async {
            let name = local_name(name)?;
            if ["sonac-launcher.config.json", ".sonac-files.json"]
                .iter()
                .any(|key| name.eq_ignore_ascii_case(key))
            {
                return Err("런처에서 관리하는 설정 파일은 업로드할 수 없습니다.".into());
            }
            if !session.remote_writes.load(Ordering::Relaxed) {
                return Err("NAS 쓰기가 꺼져 있습니다.".into());
            }
            let info = fs::symlink_metadata(&path).await.map_err(path_error)?;
            if info.file_type().is_symlink() {
                return Err("링크는 업로드할 수 없습니다.".into());
            }
            let siblings = session.files(&folder).await?;
            let existing = siblings.iter().find(|entry| {
                entry["name"]
                    .as_str()
                    .is_some_and(|v| v.eq_ignore_ascii_case(name))
            });
            if info.is_dir() {
                let target = match existing {
                    Some(item) if item["directory"] == true => {
                        child(&folder, item["name"].as_str().unwrap_or_default())?
                    }
                    Some(_) => return Err("같은 이름의 파일이 있습니다.".into()),
                    None => {session.create_folder(&folder,name).await?;child(&folder,name)?}
                };
                let mut entries = fs::read_dir(&path).await.map_err(path_error)?;
                while let Some(item) = entries.next_entry().await.map_err(path_error)? {
                    if pending.len() + index >= MAX_TREE {
                        return Err("선택한 파일이 너무 많습니다.".into());
                    }
                    pending.push((item.path(), target.clone()));
                }
                counts.folders += 1;
            } else {
                let mut target_name = name.to_owned();
                let mut overwrite = false;
                if let Some(existing) = existing {
                    let answer = if let Some(action) = &conflict_action {
                        json!({"value": action})
                    } else {
                        super::prompts::ask(&state, &updates, json!({
                            "title": "같은 이름의 파일이 있습니다", "message": name,
                            "detail": format!("{folder}\n업로드 방법을 선택하세요."), "rememberChoice": true,
                            "choices": [
                                {"value":"keepBoth","label":"이름을 바꿔 둘 다 저장","style":"primary"},
                                {"value":"overwrite","label":"덮어쓰기","style":"danger"},
                                {"value":"skip","label":"건너뛰기"}
                            ]
                        })).await?
                    };
                    let action = answer["value"].as_str().unwrap_or("skip");
                    if answer["applyToRemaining"] == true { conflict_action = Some(action.to_owned()); }
                    match action {
                        "overwrite" => {
                            if existing["directory"] == true { return Err("같은 이름의 폴더는 덮어쓸 수 없습니다.".into()); }
                            target_name = existing["name"].as_str().ok_or("NAS 파일 이름을 확인하세요.")?.to_owned();
                            overwrite = true;
                        }
                        "keepBoth" => { target_name = available_name(name, &siblings)?; }
                        _ => { counts.skipped += 1; return Ok(()); }
                    }
                }
                session
                    .upload_file(&folder, &path, &target_name, overwrite, &updates, index - 1)
                    .await?;
                counts.uploaded += 1;
            }
            Ok(())
        }
        .await;
        if let Err(error) = result {
            counts.errors.push(format!("{name} · {error}"));
            if failed.len()<1000{failed.push((path.clone(),folder.clone()));}
        }
    }
    if !failed.is_empty(){let id=uuid::Uuid::new_v4().to_string();let mut retries=state.upload_retries.lock().await;retries.retain(|_,retry|retry.at.elapsed()<Duration::from_secs(1800));if retries.len()>=5{retries.clear();}retries.insert(id.clone(),UploadRetry{profile,folder:retry_folder,at:Instant::now(),paths:failed});counts.retry_id=Some(id);}
    Ok(Some(counts))
}

#[tauri::command]
pub async fn nas_sync(
    app: AppHandle,
    state: State<'_, NasState>,
    request_id: String,
    area_id: Option<String>,
    background: Option<bool>,
    updates: Channel<Value>,
) -> Result<Vec<Value>> {
    let _guard = state
        .transfers
        .try_lock()
        .map_err(|_| "진행 중인 파일 작업을 끝내세요.")?;
    let session = connection(&state).await?;
    let mut data = app_settings(&app, &state).await?;
    let id = session.id();
    let background=background.unwrap_or(false);
    let choice = SyncChoice {
        state: &state,
        updates: &updates,
        policy: Mutex::new(
            if background && data["syncConflictPolicy"].as_str().unwrap_or("ask")=="ask" {"keep".to_owned()} else {data["syncConflictPolicy"].as_str().unwrap_or("ask").to_owned()},
        ),
    };
    let schedule = data.get("syncSchedule").cloned().unwrap_or_else(|| json!({"mode":"daily","time":"09:00"}));
    let workspace = &mut data["workspaces"][&id];
    let original_layout = workspace["layout"].clone();
    let mut jobs = Vec::new();
    if area_id.is_none()
        && workspace["local"]
            .as_str()
            .is_some_and(|path| !path.is_empty())
    {
        jobs.push((None, "기본 동기화".into(), workspace.clone()));
    }
    if let Some(areas) = workspace["areas"].as_array() {
        for (index, area) in areas.iter().enumerate() {
            if area_id.as_deref().is_some_and(|id| area["id"] != id) {
                continue;
            }
            if matches!(area["source"].as_str(), Some("nas" | "github")) {
                jobs.push((
                    Some(index),
                    area["name"].as_str().unwrap_or("동기화").to_owned(),
                    area.clone(),
                ));
            }
        }
    }
    if background {
        let now=std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
        let interval=workspace["interval"].as_u64().unwrap_or(5).clamp(1,1440)*60000;
        let local = chrono::Local::now();
        let today = local.format("%Y-%m-%d").to_string();
        let minute = chrono::Timelike::hour(&local) * 60 + chrono::Timelike::minute(&local);
        let uptime = state.background_started.get_or_init(Instant::now).elapsed().as_millis() as u64;
        jobs.retain(|(_, _, job)| super::background::due(job, &schedule, now, &today, minute, uptime, interval));
    }
    if jobs.is_empty() {
        return Err("먼저 동기화 폴더를 선택하세요.".into());
    }
    state.sync_running.store(true,Ordering::Release);
    struct Running<'a>(&'a AtomicBool);impl Drop for Running<'_>{fn drop(&mut self){self.0.store(false,Ordering::Release);}}
    let running=Running(&state.sync_running);
    super::server::publish(&app).await;
    let total = jobs.len();
    let mut results = Vec::with_capacity(total);
    for (position, (area, name, job)) in jobs.into_iter().enumerate() {
        let mut last_report = Instant::now();
        let _ = updates.send(json!({ "id": request_id, "row": { "name": name, "index": position + 1, "total": total } }));
        let mut revision = None;
        let mut signed_layout = None;
        let result = async {
            if job["source"] == "github" {
                let local=Path::new(job["local"].as_str().ok_or("GitHub 파일을 저장할 폴더를 확인하세요.")?);
                let directory=canonical_directory(local).await?;if directory!=local{return Err("동기화 폴더가 변경됐습니다.".into());}
                return github_tree(&app,&state,&job,directory,&choice,|_,file,received,size,_|{let _=updates.send(json!({"id":request_id,"row":{"name":name,"index":position+1,"total":total,"file":file,"received":received,"size":size}}));}).await;
            }
            let remote = job["remote"].as_str().ok_or("NAS 폴더를 확인하세요.")?;
            if (remote == "/" && session.provider=="synology") || !valid_folder(remote) { return Err("NAS 공유 폴더를 확인하세요.".into()); }
            let local = Path::new(job["local"].as_str().ok_or("이 PC의 동기화 폴더를 확인하세요.")?);
            let directory = canonical_directory(local).await?;
            if directory != local { return Err("동기화 폴더가 변경됐습니다. 설정을 확인하세요.".into()); }
            if let Some(key) = job["integrityKey"].as_str().filter(|key| !key.is_empty()) {
                let record = super::integrity::read(&session, remote, key, &job["integrityRevision"]).await?;
                if background && job["automatic"] != true {
                    let mut scan = scan_signed(&record, &directory).await?;
                    scan.pending |= job["integrityRevision"]["signature"] != record["signature"];
                    return Ok(scan);
                }
                revision = Some(json!({"createdAt":record["createdAt"],"signature":record["signature"]}));
                let (counts,layout) = signed_tree(&session,&record,remote,directory,&choice,|_,file,received,size,_| {
                    let _ = updates.send(json!({"id":request_id,"row":{"name":name,"index":position+1,"total":total,"file":file,"received":received,"size":size}}));
                }).await?;
                signed_layout=layout; return Ok(counts);
            }
            if background && area.is_none() {
                let mut scan = scan_missing(&session, remote, &directory).await?;
                scan.pending |= *choice.policy.lock().await == "replace";
                if job["automatic"] != true || !scan.pending {
                    return Ok(scan);
                }
            }
            copy_tree(&session, session.files(remote).await?, directory, true, Some(&choice), |_, file, received, size, done| {
                if done || last_report.elapsed() >= Duration::from_millis(250) {
                    last_report = Instant::now();
                    let _ = updates.send(json!({ "id": request_id, "row": { "name": name, "index": position + 1, "total": total, "file": file, "received": received, "size": size } }));
                }
            }).await
        }.await.unwrap_or_else(|message| Counts { errors: 1, message, ..Counts::default() });
        let mut row =
            serde_json::to_value(result).map_err(|_| "동기화 결과를 읽을 수 없습니다.")?;
        row["name"] = json!(name);
        row["checkedAt"] = json!(std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis());
        if let Some(revision) = revision {
            match area {
                Some(index) => workspace["areas"][index]["integrityRevision"] = revision,
                None => workspace["integrityRevision"] = revision,
            }
        }
        if area.is_none() {
            if let Some(layout) = signed_layout {
                workspace["layout"] = layout;
            }
        }
        let target = match area {
            Some(index) => &mut workspace["areas"][index]["last"],
            None => &mut workspace["last"],
        };
        if row["errors"].as_u64() == Some(0) && row["pending"] != true {
            row["lastSuccessfulDate"] = json!(chrono::Local::now().format("%Y-%m-%d").to_string());
        } else if let Some(date) = target["lastSuccessfulDate"].as_str() {
            row["lastSuccessfulDate"] = json!(date);
        }
        if row["pending"] == true {
            row["files"] = target["files"].as_array().map(|files| json!(files)).unwrap_or(json!([]));
            row["fileCount"] = json!(target["fileCount"].as_u64().unwrap_or(0));
        }
        *target = row.clone();
        results.push(row);
    }
    let mut guard = state.settings.lock().await;
    let mut current = guard.as_ref().ok_or("설정을 불러오세요.")?.clone();
    let updated = &data["workspaces"][&id];
    let current_workspace = &mut current["workspaces"][&id];
    for field in ["last", "integrityRevision"] {
        current_workspace[field] = updated[field].clone();
    }
    if updated["layout"] != original_layout {
        current_workspace["layout"] = updated["layout"].clone();
    }
    if let (Some(areas), Some(updated_areas)) = (current_workspace["areas"].as_array_mut(), updated["areas"].as_array()) {
        for area in areas {
            if let Some(updated_area) = updated_areas.iter().find(|row| row["id"] == area["id"]) {
                area["last"] = updated_area["last"].clone();
                area["integrityRevision"] = updated_area["integrityRevision"].clone();
            }
        }
    }
    if !background {
        current["syncConflictPolicy"] = json!(choice.policy.lock().await.clone());
    }
    settings::write(&app, &current)?;
    *guard = Some(current);
    drop(guard);
    drop(running);super::server::publish(&app).await;
    Ok(results)
}

#[tauri::command]
pub async fn nas_list_local(
    app: AppHandle,
    state: State<'_, NasState>,
    folder: String,
) -> Result<Value> {
    if !valid_folder(&folder) {
        return Err("로컬 폴더 경로를 확인하세요.".into());
    }
    let session = connection(&state).await?;
    let id = session.id();
    let data = app_settings(&app, &state).await?;
    let downloads = app
        .path()
        .download_dir()
        .map_err(|_| "다운로드 폴더를 찾을 수 없습니다.")?;
    let root = data["workspaces"][&id]["local"]
        .as_str()
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .unwrap_or(downloads);
    let root = canonical_directory(&root).await?;
    let mut target = root.clone();
    for segment in folder.split('/').filter(|part| !part.is_empty()) {
        let parent = target.clone();
        target = canonical_directory(&target.join(local_name(segment)?)).await?;
        if target.parent() != Some(&parent) {
            return Err("동기화 폴더 밖의 항목은 열 수 없습니다.".into());
        }
    }
    let mut entries = Vec::new();
    let mut read = fs::read_dir(target).await.map_err(path_error)?;
    while let Some(entry) = read.next_entry().await.map_err(path_error)? {
        let kind = entry.file_type().await.map_err(path_error)?;
        if !kind.is_dir() && !kind.is_file() {
            continue;
        }
        let name = entry.file_name();
        let Some(name) = name.to_str().filter(|name| local_name(name).is_ok()) else {
            continue;
        };
        let info = entry.metadata().await.map_err(path_error)?;
        entries.push(json!({
            "name": name, "path": child(&folder, name)?, "directory": kind.is_dir(),
            "size": kind.is_file().then_some(info.len()),
            "modified": info.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|t| t.as_millis())
        }));
        if entries.len() > MAX_TREE {
            return Err("로컬 폴더의 항목이 너무 많습니다.".into());
        }
    }
    Ok(json!({ "root": root, "entries": entries }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renamed_upload_preserves_extension_and_avoids_existing_names() {
        let rows = vec![
            json!({"name":"REPORT (2).pdf"}),
            json!({"name":"report (3).pdf"}),
        ];
        assert_eq!(
            available_name("report.pdf", &rows).unwrap(),
            "report (4).pdf"
        );
        assert_eq!(available_name(".env", &[]).unwrap(), ".env (2)");
    }

    #[test]
    fn replacement_rejects_local_edits_even_when_size_and_time_match() {
        tauri::async_runtime::block_on(async {
            let root = tempfile::tempdir().unwrap();
            let path = root.path().join("code.rs");
            fs::write(&path, "original").await.unwrap();
            let before = LocalSnapshot::read(&path).await.unwrap().unwrap();
            fs::write(&path, "modified").await.unwrap();
            std::fs::File::options()
                .write(true)
                .open(&path)
                .unwrap()
                .set_modified(before.modified)
                .unwrap();
            assert!(before.unchanged(&path).await.is_err());
            assert_eq!(fs::read_to_string(path).await.unwrap(), "modified");
        });
    }

    #[test]
    fn local_names_cannot_escape_or_use_windows_devices() {
        for name in [
            "..",
            "../escape",
            "a\\b",
            "result:stream",
            "CON.txt",
            "CON .txt",
            "COM¹.log",
            "LPT1.log",
            ".git",
            ".SSH",
            "autorun.inf",
            "name\u{202e}txt",
            "end.",
        ] {
            assert!(local_name(name).is_err(), "{name}");
        }
        assert_eq!(child("/shared", "사진.jpg").unwrap(), "/shared/사진.jpg");
    }

    #[cfg(unix)]
    #[test]
    fn imported_download_tree_rejects_symlink_subfolders() {
        tauri::async_runtime::block_on(async {
            let root = tempfile::tempdir().unwrap();
            let other = tempfile::tempdir().unwrap();
            let root_path = canonical_directory(root.path()).await.unwrap();
            std::os::unix::fs::symlink(other.path(), root_path.join("link")).unwrap();
            assert!(nested_directory(&root_path, "link").await.is_err());
            assert!(nested_directory(&root_path, "folder").await.is_ok());
        });
    }
}
