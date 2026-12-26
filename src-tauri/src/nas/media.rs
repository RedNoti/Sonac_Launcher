//! Disk-backed progressive media cache. The loopback listener exposes only random
//! per-session resource URLs, never filesystem paths, NAS cookies or credentials.
use super::*;
#[path = "media_hls.rs"]
pub mod hls;
use axum::{
    body::{Body, Bytes},
    extract::{Path as RoutePath, State as HttpState},
    http::{HeaderMap, Response as HttpResponse, StatusCode},
    routing::get,
    Router,
};
use std::{collections::HashMap, path::PathBuf, sync::atomic::AtomicU64};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
#[derive(Clone, Default)]
pub struct MediaState(Arc<Inner>);
#[derive(Default)]
struct Inner {
    port: Mutex<Option<u16>>,
    token: std::sync::OnceLock<String>,
    jobs: std::sync::Mutex<HashMap<String, Arc<Job>>>,
    hls_jobs: std::sync::Mutex<HashMap<String, Arc<hls::HlsJob>>>,
}
struct Job {
    file: tempfile::TempPath,
    abort: std::sync::Mutex<Option<tokio::task::AbortHandle>>,
    slot: String,
    converting: AtomicBool,
    mime: &'static str,
    size: u64,
    available: AtomicU64,
    complete: AtomicBool,
    cancelled: AtomicBool,
    error: std::sync::Mutex<Option<String>>,
    changed: tokio::sync::Notify,
}
impl Job {
    fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        if let Ok(abort) = self.abort.lock() {
            if let Some(abort) = abort.as_ref() {
                abort.abort();
            }
        }
        self.changed.notify_waiters();
    }
}
impl MediaState {
    pub fn clear(&self) {
        if let Ok(mut jobs)=self.0.hls_jobs.lock(){for job in jobs.values(){job.cancel();}jobs.clear();}
        if let Ok(mut jobs) = self.0.jobs.lock() {
            for job in jobs.values() {
                job.cancel();
            }
            jobs.clear();
        }
    }
    fn close(&self, id: &str) {
        if let Ok(mut jobs)=self.0.hls_jobs.lock(){if let Some(job)=jobs.remove(id){job.cancel();}}
        if let Ok(mut jobs) = self.0.jobs.lock() {
            if let Some(job) = jobs.remove(id) {
                job.cancel();
            }
        }
    }
    async fn base(&self) -> Result<String> {
        let mut port = self.0.port.lock().await;
        let token = self
            .0
            .token
            .get_or_init(|| uuid::Uuid::new_v4().to_string());
        if port.is_none() {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
                .await
                .map_err(|_| "미디어 재생 연결을 열 수 없습니다.")?;
            let bound = listener.local_addr().map_err(|e| e.to_string())?.port();
            let router = Router::new()
                .route("/{token}/{id}", get(serve))
                .route("/{token}/{id}/hls/{*asset}", get(hls::serve_hls))
                .with_state(self.clone());
            tauri::async_runtime::spawn(async move {
                let _ = axum::serve(listener, router).await;
            });
            *port = Some(bound);
        }
        Ok(format!("http://127.0.0.1:{}/{token}", port.unwrap()))
    }
}
fn range(value: Option<&str>, size: u64) -> Result<(u64, u64, bool)> {
    let Some(value) = value else {
        return Ok((0, size.saturating_sub(1), false));
    };
    let parts = value
        .strip_prefix("bytes=")
        .and_then(|s| s.split_once('-'))
        .ok_or("미디어 범위를 확인하세요.")?;
    if size == 0 {
        return Err("빈 파일입니다.".into());
    }
    let (start, end) = if parts.0.is_empty() {
        let tail = parts
            .1
            .parse::<u64>()
            .map_err(|_| "미디어 범위를 확인하세요.")?;
        if tail == 0 {
            return Err("빈 범위입니다.".into());
        }
        (size.saturating_sub(tail), size - 1)
    } else {
        (
            parts
                .0
                .parse::<u64>()
                .map_err(|_| "미디어 범위를 확인하세요.")?,
            if parts.1.is_empty() {
                size - 1
            } else {
                parts
                    .1
                    .parse::<u64>()
                    .map_err(|_| "미디어 범위를 확인하세요.")?
                    .min(size - 1)
            },
        )
    };
    if start >= size || end < start {
        return Err("미디어 범위가 파일을 벗어났습니다.".into());
    }
    Ok((start, end, true))
}
async fn serve(
    HttpState(state): HttpState<MediaState>,
    RoutePath((token, id)): RoutePath<(String, String)>,
    headers: HeaderMap,
    method: axum::http::Method,
) -> HttpResponse<Body> {
    let empty = |status| {
        HttpResponse::builder()
            .status(status)
            .body(Body::empty())
            .unwrap()
    };
    if state.0.token.get() != Some(&token) {
        return empty(StatusCode::NOT_FOUND);
    }
    let port = *state.0.port.lock().await;
    if headers.get("host").and_then(|s| s.to_str().ok())
        != port.map(|p| format!("127.0.0.1:{p}")).as_deref()
    {
        return empty(StatusCode::FORBIDDEN);
    }
    let job = state
        .0
        .jobs
        .lock()
        .ok()
        .and_then(|jobs| jobs.get(&id).cloned());
    let Some(job) = job.filter(|job| !job.cancelled.load(Ordering::Acquire)) else {
        return empty(StatusCode::NOT_FOUND);
    };
    let Ok((start, end, partial)) =
        range(headers.get("range").and_then(|v| v.to_str().ok()), job.size)
    else {
        return HttpResponse::builder()
            .status(416)
            .header("Content-Range", format!("bytes */{}", job.size))
            .body(Body::empty())
            .unwrap();
    };
    let length = if job.size == 0 { 0 } else { end - start + 1 };
    let mut response = HttpResponse::builder()
        .status(if partial { 206 } else { 200 })
        .header("Content-Type", job.mime)
        .header("Content-Length", length)
        .header("Accept-Ranges", "bytes")
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .header("Access-Control-Allow-Origin", "*");
    if partial {
        response = response.header("Content-Range", format!("bytes {start}-{end}/{}", job.size));
    }
    if method == axum::http::Method::HEAD {
        return response.body(Body::empty()).unwrap();
    }
    let stream = async_stream::try_stream! {
        let mut file=tokio::fs::File::open(&job.file).await?;
        file.seek(std::io::SeekFrom::Start(start)).await?;
        let mut position=start;
        let mut buffer=vec![0u8;256*1024];
        while position<start+length {
            if job.cancelled.load(Ordering::Acquire){Err(std::io::Error::other("재생을 닫았습니다."))?;}
            if let Some(error)=job.error.lock().ok().and_then(|error|error.clone()){Err(std::io::Error::other(error))?;}
            let available=job.available.load(Ordering::Acquire);
            if position>=available {
                if job.complete.load(Ordering::Acquire){Err(std::io::Error::other("미디어 내용이 짧습니다."))?;}
                // Poll timeout also avoids a missed notification between checking
                // the atomic counter and registering the waiter.
                let _=tokio::time::timeout(Duration::from_millis(250),job.changed.notified()).await;continue;
            }
            let count=(available-position).min(start+length-position).min(buffer.len() as u64)as usize;
            let count=file.read(&mut buffer[..count]).await?;
            if count==0{Err(std::io::Error::other("미디어 캐시를 읽을 수 없습니다."))?;}
            position+=count as u64;
            yield Bytes::copy_from_slice(&buffer[..count]);
        }
    };
    response.body(stream_body(stream)).unwrap()
}
fn stream_body(
    stream: impl futures_core::Stream<Item = std::io::Result<Bytes>> + Send + 'static,
) -> Body {
    Body::from_stream(stream)
}
fn format(filename: &str) -> Option<(&'static str, &'static str, u64)> {
    let ext = filename.rsplit('.').next()?.to_ascii_lowercase();
    let (kind, mime, limit) = match ext.as_str() {
        "png" => ("image", "image/png", 64),
        "jpg" | "jpeg" => ("image", "image/jpeg", 64),
        "gif" => ("image", "image/gif", 64),
        "webp" => ("image", "image/webp", 64),
        "bmp" => ("image", "image/bmp", 64),
        "avif" => ("image", "image/avif", 64),
        "ico" => ("image", "image/x-icon", 64),
        "mp3" => ("audio", "audio/mpeg", 512),
        "wav" => ("audio", "audio/wav", 512),
        "flac" => ("audio", "audio/flac", 512),
        "m4a" | "aac" => ("audio", "audio/mp4", 512),
        "ogg" | "oga" | "opus" => ("audio", "audio/ogg", 512),
        "mp4" | "m4v" => ("video", "video/mp4", 512),
        "webm" => ("video", "video/webm", 512),
        "mov" => ("video", "video/quicktime", 512),
        "mkv" => ("video", "video/x-matroska", 512),
        "pdf" => ("pdf", "application/pdf", 64),
        "docx" => ("word", "application/octet-stream", 24),
        "txt" | "md" | "csv" | "tsv" | "log" | "json" | "xml" | "yaml" | "yml" => {
            ("text", "text/plain; charset=utf-8", 4)
        }
        _ => return None,
    };
    Some((kind, mime, limit * 1024 * 1024))
}
pub(super) async fn entry(
    app: &AppHandle,
    state: State<'_, NasState>,
    source: &str,
    folder: &str,
    path: &str,
) -> Result<(Value, Option<PathBuf>)> {
    if !valid_folder(folder) || !valid_folder(path) {
        return Err("미디어 경로를 확인하세요.".into());
    }
    let (entries, root) = match source {
        "remote" => (list_with_recovery(&state, folder).await?, None),
        "local" => {
            let listing =
                super::transfers::nas_list_local(app.clone(), state, folder.to_owned()).await?;
            (
                listing["entries"].as_array().cloned().unwrap_or_default(),
                Some(PathBuf::from(
                    listing["root"].as_str().ok_or("로컬 폴더를 확인하세요.")?,
                )),
            )
        }
        _ => return Err("파일 위치를 확인하세요.".into()),
    };
    let row = entries
        .into_iter()
        .find(|row| row["path"] == path && row["directory"] != true)
        .ok_or("미디어 파일을 다시 선택하세요.")?;
    let local = root.map(|root| root.join(path.trim_start_matches('/')));
    if let Some(path) = &local {
        let metadata = tokio::fs::symlink_metadata(path)
            .await
            .map_err(|_| "로컬 파일을 확인하세요.")?;
        if !metadata.is_file() || metadata.file_type().is_symlink() {
            return Err("일반 미디어 파일을 선택하세요.".into());
        }
    }
    Ok((row, local))
}
#[tauri::command]
pub async fn media_open(
    app: AppHandle,
    state: State<'_, NasState>,
    id: String,
    source: String,
    folder: String,
    item: String,
    kind: Option<String>,
    audio_slot: Option<u8>,
    cover_path: Option<String>,
) -> Result<Value> {
    uuid::Uuid::parse_str(&id).map_err(|_| "미리보기 요청을 확인하세요.")?;
    let (row, local) = entry(&app, state.clone(), &source, &folder, &item).await?;
    let (actual, mime, limit) = format(row["name"].as_str().unwrap_or_default())
        .ok_or("이 형식은 미리보기를 지원하지 않습니다.")?;
    if let Some(kind) = &kind {
        if !["audio", "video"].contains(&kind.as_str()) || kind != actual {
            return Err("재생할 미디어 형식을 확인하세요.".into());
        }
    }
    let slot = match kind.as_deref() {
        Some("audio") => {
            let slot = audio_slot
                .filter(|slot| *slot < 2)
                .ok_or("음악 재생 위치를 확인하세요.")?;
            if source != "remote" {
                return Err("음악 폴더에서 파일을 선택하세요.".into());
            }
            format!("audio-{slot}")
        }
        Some("video") => "video".into(),
        _ => "preview".into(),
    };
    let size = row["size"].as_u64().ok_or("미디어 크기를 확인하세요.")?;
    let limit = if kind.as_deref() == Some("video") {
        64 * 1024 * 1024 * 1024
    } else {
        limit
    };
    if size > limit {
        return Err(
            "미리보기 크기 제한을 초과했습니다. 플레이어에서 재생하거나 내려받으세요.".into(),
        );
    }
    let base = state.media.base().await?;
    let session = connection(&state).await?;
    let file = tempfile::Builder::new()
        .prefix("sonac-media-")
        .tempfile()
        .map_err(|e| e.to_string())?;
    let job = Arc::new(Job {
        file: file.into_temp_path(),
        abort: std::sync::Mutex::new(None),
        slot: slot.clone(),
        converting: AtomicBool::new(false),
        mime,
        size,
        available: AtomicU64::new(0),
        complete: AtomicBool::new(false),
        cancelled: AtomicBool::new(false),
        error: std::sync::Mutex::new(None),
        changed: tokio::sync::Notify::new(),
    });
    {
        let mut jobs = state
            .media
            .0
            .jobs
            .lock()
            .map_err(|_| "미디어 상태를 확인하세요.")?;
        jobs.retain(|_, old| {
            if old.slot == slot {
                old.cancel();
                false
            } else {
                true
            }
        });
        if jobs.len() >= 4 {
            return Err("열려 있는 미디어를 먼저 닫으세요.".into());
        }
        jobs.insert(id.clone(), job.clone());
    }
    let cache = job.clone();
    let task = tauri::async_runtime::spawn(async move {
        let result: Result<()> = async {
            let mut output = tokio::fs::OpenOptions::new()
                .write(true)
                .open(&cache.file)
                .await
                .map_err(|_| "미디어 임시 파일을 열 수 없습니다.")?;
            if let Some(local) = local {
                let mut input = tokio::fs::File::open(local)
                    .await
                    .map_err(|_| "로컬 파일을 읽을 수 없습니다.")?;
                let mut buffer = vec![0; 256 * 1024];
                loop {
                    let count = input
                        .read(&mut buffer)
                        .await
                        .map_err(|_| "로컬 미디어를 읽을 수 없습니다.")?;
                    if count == 0 {
                        break;
                    }
                    cache_chunk(&cache, &mut output, &buffer[..count], limit).await?;
                }
            } else {
                let mut response = session.file_response(&item).await?;
                while let Some(chunk) = response.chunk().await.map_err(network_error)? {
                    cache_chunk(&cache, &mut output, &chunk, limit).await?;
                }
            }
            if cache.available.load(Ordering::Acquire) != size {
                return Err("미디어 내용이 변경되었거나 전송이 끊겼습니다.".into());
            }
            Ok(())
        }
        .await;
        if let Err(error) = result {
            if let Ok(mut target) = cache.error.lock() {
                *target = Some(error);
            }
        }
        cache.complete.store(true, Ordering::Release);
        cache.changed.notify_waiters();
    });
    *job.abort.lock().map_err(|_| "미디어 작업을 확인하세요.")? = Some(task.inner().abort_handle());
    if job.cancelled.load(Ordering::Acquire) {
        job.cancel();
    }
    if kind.as_deref() != Some("video") {
        while !job.complete.load(Ordering::Acquire) {
            if job.cancelled.load(Ordering::Acquire) {
                return Err("미디어 준비가 취소됐습니다.".into());
            }
            let _ = tokio::time::timeout(Duration::from_millis(250), job.changed.notified()).await;
        }
        if let Some(error) = job.error.lock().ok().and_then(|e| e.clone()) {
            state.media.close(&id);
            return Err(error);
        }
    }
    let metadata = if actual == "audio" {
        let mut metadata = tags(job.file.to_path_buf()).await;
        if source == "remote" && metadata["cover"].is_null() {
            if let Some(path) = cover_path.as_deref() {
                if let Ok(cover) = artwork(&app, state.clone(), &folder, path).await {
                    metadata["cover"] = cover;
                }
            }
        }
        metadata
    } else {
        json!({})
    };
    Ok(json!({"kind":actual,"url":format!("{base}/{id}"),"mime":mime,"metadata":metadata}))
}
async fn cache_chunk(
    job: &Job,
    output: &mut tokio::fs::File,
    chunk: &[u8],
    limit: u64,
) -> Result<()> {
    if job.cancelled.load(Ordering::Acquire) {
        return Err("미디어 준비가 취소됐습니다.".into());
    }
    let size = job.available.load(Ordering::Acquire) + chunk.len() as u64;
    if size > limit || size > job.size {
        return Err("미디어 크기가 변경됐습니다. 다시 선택하세요.".into());
    }
    output
        .write_all(chunk)
        .await
        .map_err(|_| "미디어 임시 파일을 저장할 수 없습니다. 디스크 여유 공간을 확인하세요.")?;
    output
        .flush()
        .await
        .map_err(|_| "미디어 캐시를 저장할 수 없습니다.")?;
    job.available.store(size, Ordering::Release);
    job.changed.notify_waiters();
    Ok(())
}
#[tauri::command]
pub fn media_close(state: State<'_, NasState>, id: String) {
    state.media.close(&id);
}
#[tauri::command]
pub async fn media_folder(
    app: AppHandle,
    state: State<'_, NasState>,
    kind: String,
    folder: String,
) -> Result<Value> {
    if !["audio", "video"].contains(&kind.as_str()) || !valid_folder(&folder) {
        return Err("미디어 폴더를 선택하세요.".into());
    }
    let mut folders = vec![(folder.clone(), 0)];
    let mut index = 0;
    let mut entries = Vec::new();
    let mut subtitles = Vec::new();
    let mut skipped = 0;
    let mut truncated = false;
    while index < folders.len() {
        let (path, depth) = folders[index].clone();
        index += 1;
        let rows = match list_with_recovery(&state, &path).await {
            Ok(rows) => rows,
            Err(error) => {
                if index == 1 {
                    return Err(error);
                }
                skipped += 1;
                continue;
            }
        };
        let cover = rows
            .iter()
            .find(|row| {
                row["directory"] != true
                    && row["size"].as_u64().unwrap_or(u64::MAX) <= 4 * 1024 * 1024
                    && row["name"].as_str().is_some_and(|name| {
                        ["cover", "folder", "front", "albumart"]
                            .iter()
                            .any(|prefix| {
                                ["jpg", "jpeg", "png", "webp"]
                                    .iter()
                                    .any(|ext| name.to_lowercase() == format!("{prefix}.{ext}"))
                            })
                    })
            })
            .map(|row| row["path"].clone());
        for mut row in rows {
            if row["directory"] == true {
                if depth < 6 && folders.len() < 160 {
                    folders.push((
                        row["path"].as_str().unwrap_or_default().to_owned(),
                        depth + 1,
                    ));
                } else {
                    truncated = true;
                }
                continue;
            }
            let name = row["name"].as_str().unwrap_or_default().to_owned();
            row["folder"] = json!(path);
            if kind == "video"
                && ["srt", "vtt", "ass", "ssa", "smi"].contains(
                    &name
                        .rsplit('.')
                        .next()
                        .unwrap_or_default()
                        .to_lowercase()
                        .as_str(),
                )
                && subtitles.len() < 5000
            {
                subtitles.push(row.clone());
            }
            if format(&name).is_some_and(|(actual, _, _)| actual == kind) {
                if entries.len() >= 5000 {
                    truncated = true;
                    continue;
                }
                if kind == "audio" {
                    row["album"] = json!(path.rsplit('/').next().unwrap_or_default());
                    row["cover"] = json!(cover);
                }
                entries.push(row);
            }
        }
    }
    let _guard = state
        .transfers
        .try_lock()
        .map_err(|_| "진행 중인 파일 작업이 끝난 뒤 폴더를 저장하세요.")?;
    let session = connection(&state).await?;
    let id = session.id();
    let mut data = app_settings(&app, &state).await?;
    if data["workspaces"][&id].is_null() {
        data["workspaces"][&id] = settings::workspace_defaults();
    }
    if data["workspaces"][&id]["mediaFolders"].is_null() {
        data["workspaces"][&id]["mediaFolders"] = json!({});
    }
    data["workspaces"][&id]["mediaFolders"][&kind] = json!(folder);
    settings::write(&app, &data)?;
    *state.settings.lock().await = Some(data);
    drop(_guard);
    let snapshot=super::nas_state(app,state.clone()).await?;
    Ok(json!({"entries":entries,"subtitles":subtitles,"truncated":truncated,"skipped":skipped,"state":snapshot}))
}
#[tauri::command]
pub async fn media_subtitle(
    app: AppHandle,
    state: State<'_, NasState>,
    folder: String,
    item: String,
) -> Result<Vec<u8>> {
    let (row, _) = entry(&app, state.clone(), "remote", &folder, &item).await?;
    let ext = row["name"]
        .as_str()
        .unwrap_or_default()
        .rsplit('.')
        .next()
        .unwrap_or_default()
        .to_lowercase();
    if !["srt", "vtt", "ass", "ssa", "smi"].contains(&ext.as_str())
        || row["size"].as_u64().unwrap_or(u64::MAX) > 2 * 1024 * 1024
    {
        return Err("2 MiB 이하의 자막 파일을 선택하세요.".into());
    }
    let mut response = connection(&state).await?.file_response(&item).await?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(network_error)? {
        if bytes.len() + chunk.len() > 2 * 1024 * 1024 {
            return Err("자막 파일이 2 MiB를 초과합니다.".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}
async fn tags(path: PathBuf) -> Value {
    tauri::async_runtime::spawn_blocking(move || {
        use lofty::{
            file::{AudioFile, TaggedFileExt},
            tag::Accessor,
        };
        let Some(file) = lofty::probe::Probe::open(path)
            .ok()
            .and_then(|probe| {
                probe
                    .options(lofty::config::ParseOptions::new().max_junk_bytes(8 * 1024 * 1024))
                    .guess_file_type()
                    .ok()
            })
            .and_then(|probe| probe.read().ok())
        else {
            return json!({});
        };
        let mut value = json!({"duration":file.properties().duration().as_secs_f64()});
        if let Some(tag) = file.primary_tag().or_else(|| file.first_tag()) {
            for (key, text) in [
                ("title", tag.title()),
                ("artist", tag.artist()),
                ("album", tag.album()),
            ] {
                if let Some(text) = text {
                    value[key] = json!(text.chars().take(300).collect::<String>());
                }
            }
            if let Some(picture) = tag
                .pictures()
                .first()
                .filter(|p| p.data().len() <= 4 * 1024 * 1024)
            {
                let mime = picture
                    .mime_type()
                    .map(|m| m.to_string())
                    .unwrap_or_default();
                if ["image/png", "image/jpeg", "image/webp"].contains(&mime.as_str()) {
                    value["cover"] = json!({"type":mime,"bytes":picture.data()});
                }
            }
        }
        value
    })
    .await
    .unwrap_or_else(|_| json!({}))
}
#[tauri::command]
pub async fn media_metadata(
    app: AppHandle,
    state: State<'_, NasState>,
    folder: String,
    item: String,
    cover_path: Option<String>,
) -> Result<Value> {
    let (row, _) = entry(&app, state.clone(), "remote", &folder, &item).await?;
    if !format(row["name"].as_str().unwrap_or_default()).is_some_and(|(kind, _, _)| kind == "audio")
    {
        return Err("음악 파일을 선택하세요.".into());
    }
    let mut response = connection(&state).await?.file_response(&item).await?;
    let file = tempfile::NamedTempFile::new().map_err(|e| e.to_string())?;
    let mut output = tokio::fs::File::create(file.path())
        .await
        .map_err(|e| e.to_string())?;
    let mut consumed = 0;
    while let Some(chunk) = response.chunk().await.map_err(network_error)? {
        if consumed + chunk.len() > 8 * 1024 * 1024 {
            break;
        }
        output.write_all(&chunk).await.map_err(|e| e.to_string())?;
        consumed += chunk.len();
    }
    output.flush().await.map_err(|e| e.to_string())?;
    let mut metadata = tags(file.path().to_path_buf()).await;
    if metadata["cover"].is_null() {
        if let Some(path) = cover_path.as_deref() {
            if let Ok(cover) = artwork(&app, state.clone(), &folder, path).await {
                metadata["cover"] = cover;
            }
        }
    }
    Ok(metadata)
}

async fn artwork(app: &AppHandle, state: State<'_, NasState>, folder: &str, path: &str) -> Result<Value> {
    const LIMIT: usize = 4 * 1024 * 1024;
    let (row, _) = entry(app, state.clone(), "remote", folder, path).await?;
    let (_, mime, _) = format(row["name"].as_str().unwrap_or_default())
        .filter(|(_, mime, _)| ["image/png", "image/jpeg", "image/webp"].contains(mime))
        .ok_or("지원하지 않는 앨범 표지 형식입니다.")?;
    if row["size"].as_u64().is_none_or(|size| size > LIMIT as u64) {
        return Err("앨범 표지가 너무 큽니다.".into());
    }
    tokio::time::timeout(Duration::from_secs(6), async {
        let mut response = connection(&state).await?.file_response(path).await?;
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(network_error)? {
            if bytes.len() + chunk.len() > LIMIT {
                return Err("앨범 표지가 너무 큽니다.".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(json!({"type": mime, "bytes": bytes}))
    }).await.map_err(|_| "앨범 표지 응답 시간이 초과됐습니다.")?
}
#[tauri::command]
pub async fn media_compatible(state: State<'_, NasState>, id: String) -> Result<Value> {
    let job = state.media.0.jobs.lock().map_err(|_| "미디어 상태를 읽을 수 없습니다.")?.get(&id).cloned().filter(|job| job.slot == "video" && job.mime == "video/x-matroska").ok_or("다시 열 수 있는 MKV 영상을 선택하세요.")?;
    if job.converting.swap(true, Ordering::AcqRel) { return Err("이미 영상을 변환 중입니다.".into()); }
    struct Converting(Arc<Job>);
    impl Drop for Converting { fn drop(&mut self) { self.0.converting.store(false,Ordering::Release); } }
    let _guard=Converting(job.clone());
    while !job.complete.load(Ordering::Acquire) {
        if job.cancelled.load(Ordering::Acquire) { return Err("호환 재생 준비가 취소됐습니다.".into()); }
        let _=tokio::time::timeout(Duration::from_millis(250),job.changed.notified()).await;
    }
    if let Some(error)=job.error.lock().ok().and_then(|value|value.clone()) { return Err(error); }
    let directory=tempfile::tempdir().map_err(|e|e.to_string())?;
    let output=directory.path().join("compatible.webm");
    let executables: &[&str]=if cfg!(target_os="macos") { &["/opt/homebrew/bin/ffmpeg","/usr/local/bin/ffmpeg","ffmpeg"] } else if cfg!(target_os="windows") { &["ffmpeg.exe","C:/ffmpeg/bin/ffmpeg.exe"] } else { &["ffmpeg"] };
    let mut launched=false;
    for executable in executables {
        let mut command=tokio::process::Command::new(executable);
        command.args(["-nostdin","-v","error","-n","-protocol_whitelist","file","-f","matroska","-i"]).arg(&job.file)
            .args(["-map","0:v:0","-map","0:a:0?","-sn","-vf","scale=min(1920\\,iw):-2","-c:v","libvpx-vp9","-deadline","realtime","-cpu-used","7","-b:v","0","-crf","32","-c:a","libopus","-f","webm"])
            .arg(&output).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).kill_on_drop(true);
        #[cfg(target_os="windows")] command.creation_flags(0x08000000);
        let mut child=match command.spawn() { Ok(child)=>child, Err(error) if error.kind()==std::io::ErrorKind::NotFound=>continue, Err(_)=>return Err("FFmpeg를 실행할 수 없습니다.".into()) };
        launched=true;
        let deadline=std::time::Instant::now()+Duration::from_secs(3600);
        loop {
            if job.cancelled.load(Ordering::Acquire) || std::time::Instant::now()>=deadline {let _=child.kill().await;return Err("호환 영상 변환이 취소됐거나 시간이 초과됐습니다.".into());}
            if let Some(status)=child.try_wait().map_err(|_|"영상 변환 상태를 읽을 수 없습니다.")? {if !status.success(){return Err("MKV를 호환 영상으로 변환하지 못했습니다.".into());}break;}
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        break;
    }
    if !launched {return Err("호환 재생을 사용하려면 이 PC에 FFmpeg를 설치하세요.".into());}
    let file=tempfile::NamedTempFile::new().map_err(|e|e.to_string())?;
    tokio::fs::copy(&output,file.path()).await.map_err(|_|"변환한 영상을 저장할 수 없습니다.")?;
    let size=file.as_file().metadata().map_err(|e|e.to_string())?.len();
    if size==0 {return Err("변환한 영상이 비어 있습니다.".into());}
    let converted=Arc::new(Job{file:file.into_temp_path(),abort:std::sync::Mutex::new(None),slot:"video".into(),converting:AtomicBool::new(false),mime:"video/webm",size,available:AtomicU64::new(size),complete:AtomicBool::new(true),cancelled:AtomicBool::new(false),error:std::sync::Mutex::new(None),changed:tokio::sync::Notify::new()});
    {let mut jobs=state.media.0.jobs.lock().map_err(|_|"미디어 상태를 읽을 수 없습니다.")?;
        if jobs.get(&id).is_none_or(|active|!Arc::ptr_eq(active,&job)) {return Err("재생 영상이 변경됐습니다.".into());}
        job.cancel();jobs.insert(id.clone(),converted);
    }
    Ok(json!({"url":format!("{}/{id}?compatible=1",state.media.base().await?)}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn media_ranges_bound_and_validate_requested_bytes() {
        assert_eq!(range(Some("bytes=5-"), 10).unwrap(), (5, 9, true));
        assert_eq!(range(Some("bytes=-3"), 10).unwrap(), (7, 9, true));
        for input in [
            "bytes=10-",
            "bytes=3-2",
            "bytes=0-1,4-8",
            "bytes=-0",
            "bytes=99999999999999999999999-",
        ] {
            assert!(range(Some(input), 10).is_err());
        }
        assert!(format("page.html").is_none());
    }
}
