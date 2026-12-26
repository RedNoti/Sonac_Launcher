//! Authenticated HLS proxy. Firebase/NAS credentials never enter playlist URLs.
use super::*;
use tokio_util::sync::CancellationToken;

pub(super) struct HlsJob {
    app: AppHandle,
    base: Url,
    client: Client,
    remote_id: String,
    token: String,
    owner: String,
    cancel: CancellationToken,
}
impl HlsJob {
    pub(super) fn cancel(&self) {
        self.cancel.cancel();
        let (app, base, client, id, token, owner) = (
            self.app.clone(),
            self.base.clone(),
            self.client.clone(),
            self.remote_id.clone(),
            self.token.clone(),
            self.owner.clone(),
        );
        tauri::async_runtime::spawn(async move {
            let state = app.state::<NasState>();
            if let Ok(session) = auth::token(&app, &state).await {
                if session.uid == owner {
                    if let Ok(url) = base.join(&format!("/media/v1/sessions/{id}")) {
                        let _ = client
                            .delete(url)
                            .bearer_auth(&session.id_token)
                            .header("X-Sonac-Media-Session", token)
                            .timeout(Duration::from_secs(8))
                            .send()
                            .await;
                    }
                }
            }
        });
    }
    async fn request(&self, asset: &str) -> Result<Response> {
        if self.cancel.is_cancelled() {
            return Err("분할 재생이 종료됐습니다.".into());
        }
        let state = self.app.state::<NasState>();
        let session = auth::token(&self.app, &state).await?;
        if session.uid != self.owner {
            return Err("영상 서버 계정이 변경됐습니다. 다시 재생하세요.".into());
        }
        let url = self
            .base
            .join(&format!("/media/v1/sessions/{}/{asset}", self.remote_id))
            .map_err(|_| "영상 서버 주소를 확인하세요.")?;
        self.client
            .get(url)
            .bearer_auth(&session.id_token)
            .header("X-Sonac-Media-Session", &self.token)
            .timeout(Duration::from_secs(140))
            .send()
            .await
            .map_err(|_| "영상 분할 서버에 연결할 수 없습니다.".into())
    }
}
fn valid_asset(asset: &str) -> bool {
    if asset == "master.m3u8" {
        return true;
    }
    let Some((level, file)) = asset.split_once('/') else {
        return false;
    };
    if !matches!(level, "480" | "720" | "1080") {
        return false;
    }
    file == "index.m3u8"
        || file.strip_suffix(".ts").is_some_and(|index| {
            !index.is_empty() && index.len() <= 5 && index.bytes().all(|b| b.is_ascii_digit())
        })
}
async fn read(mut response: Response, limit: usize) -> Result<Vec<u8>> {
    if !response.status().is_success() {
        let status = response.status().as_u16();
        return Err(format!("{} (HTTP {status})", match status {
            401 => "영상 서버 계정에 다시 로그인하세요.",
            403 => "영상 라이브러리 권한을 확인하세요. libraries.json의 NAS 주소·경로·allowedUids가 현재 계정과 일치해야 합니다.",
            404 => "영상 서버의 NAS 공유 경로에서 파일을 찾지 못했습니다. 서버 PC의 폴더 접근 권한과 미디어 서버 연결 주소를 확인하세요.",
            422 => "FFprobe가 영상 정보를 읽지 못했습니다. 서버의 FFprobe 경로·NAS 권한·영상 형식을 확인하세요.",
            429 => "영상 서버가 사용 중입니다. 잠시 후 다시 재생하세요.",
            502 | 503 | 504 => "영상 서비스에 연결하지 못했습니다. 통합 백엔드 실행 상태와 영상 설정을 확인하세요.",
            _ => "영상 분할 서버가 재생을 준비하지 못했습니다.",
        }));
    }
    if response
        .content_length()
        .is_some_and(|size| size > limit as u64)
    {
        return Err("영상 구간이 너무 큽니다.".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "영상 구간 수신이 끊겼습니다.")?
    {
        if bytes.len() + chunk.len() > limit {
            return Err("영상 구간이 너무 큽니다.".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}
async fn base(app: &AppHandle, state: &NasState) -> Result<Url> {
    let data = app_settings(app, state).await?;
    endpoint(
        data["mediaServerUrl"]
            .as_str()
            .filter(|url| !url.is_empty())
            .unwrap_or("https://sonacai.o-r.kr"),
    )
}
async fn open(
    app: AppHandle,
    state: State<'_, NasState>,
    id: &str,
    source: &str,
    folder: &str,
    item: &str,
) -> Result<Value> {
    uuid::Uuid::parse_str(id).map_err(|_| "영상 요청을 확인하세요.")?;
    if source != "remote" {
        return Err("서버 분할 재생은 NAS 영상에서 사용하세요.".into());
    }
    let (row, _) = entry(&app, state.clone(), source, folder, item).await?;
    if format(row["name"].as_str().unwrap_or_default()).is_none_or(|(kind, _, _)| kind != "video") {
        return Err("영상을 선택하세요.".into());
    }
    let nas = connection(&state).await?;
    let account = auth::token(&app, &state)
        .await
        .map_err(|_| "서버 분할 재생은 서버 계정 로그인이 필요합니다.")?;
    let base = base(&app, &state).await?;
    let client = Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(8))
        .build()
        .map_err(network_error)?;
    let url = base
        .join("/media/v1/sessions")
        .map_err(|_| "영상 서버 주소를 확인하세요.")?;
    let response = client
        .post(url)
        .bearer_auth(&account.id_token)
        .json(&json!({"nasOrigin":nas.origin.origin().ascii_serialization(),"item":item}))
        .timeout(Duration::from_secs(60))
        .send()
        .await
        .map_err(|_| "영상 분할 서버에 연결할 수 없습니다.")?;
    let value: Value = serde_json::from_slice(&read(response, 65536).await?)
        .map_err(|_| "영상 서버 응답을 확인하세요.")?;
    let remote_id = value["id"]
        .as_str()
        .filter(|id| uuid::Uuid::parse_str(id).is_ok())
        .ok_or("영상 세션을 확인하세요.")?
        .to_owned();
    let token = value["sessionToken"]
        .as_str()
        .filter(|token| {
            (32..=128).contains(&token.len()) && token.bytes().all(|b| b.is_ascii_alphanumeric())
        })
        .ok_or("영상 세션을 확인하세요.")?
        .to_owned();
    let local = state.media.base().await?;
    let job = Arc::new(HlsJob {
        app: app.clone(),
        base,
        client,
        remote_id,
        token,
        owner: account.uid,
        cancel: CancellationToken::new(),
    });
    // Switching the playback source cancels the old download/transcode session.
    state.media.close(id);
    if let Ok(mut jobs) = state.media.0.jobs.lock() {
        jobs.retain(|_, job| {
            if job.slot == "video" {
                job.cancel();
                false
            } else {
                true
            }
        });
    }
    {
        let mut jobs = state
            .media
            .0
            .hls_jobs
            .lock()
            .map_err(|_| "영상 상태를 확인하세요.")?;
        for old in jobs.values() {
            old.cancel();
        }
        jobs.clear();
        jobs.insert(id.to_owned(), job.clone());
    }
    let weak = Arc::downgrade(&job);
    let cancel = job.cancel.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::select! {_=cancel.cancelled()=>break,_=tokio::time::sleep(Duration::from_secs(120))=>{}}
            let Some(job) = weak.upgrade() else {
                break;
            };
            if let Ok(response) = job.request("master.m3u8").await {
                let _ = read(response, 1024 * 1024).await;
            }
        }
    });
    Ok(
        json!({"kind":"video","protocol":"hls","url":format!("{local}/{id}/hls/master.m3u8"),"encoder":value["encoder"],"duration":value["duration"]}),
    )
}
#[tauri::command]
pub async fn media_video_open(
    app: AppHandle,
    state: State<'_, NasState>,
    id: String,
    source: String,
    folder: String,
    item: String,
) -> Result<Value> {
    let settings = app_settings(&app, &state).await?;
    let enabled = settings["videoStreaming"] == true && source == "remote";
    let mut note = None;
    if enabled {
        match open(app.clone(), state.clone(), &id, &source, &folder, &item).await {
            Ok(value) => return Ok(value),
            Err(error) => note = Some(error),
        }
    }
    let mut value = media_open(
        app,
        state,
        id,
        source,
        folder,
        item,
        Some("video".into()),
        None,
        None,
    )
    .await?;
    if let Some(error) = note {
        value["playbackNote"] = json!(format!("{error} 기존 방식으로 재생합니다."));
    }
    Ok(value)
}
pub(super) async fn serve_hls(
    HttpState(state): HttpState<MediaState>,
    RoutePath((token, id, asset)): RoutePath<(String, String, String)>,
    headers: HeaderMap,
) -> HttpResponse<Body> {
    let empty = |status| {
        HttpResponse::builder()
            .status(status)
            .body(Body::empty())
            .unwrap()
    };
    let port = *state.0.port.lock().await;
    if state.0.token.get() != Some(&token)
        || headers.get("host").and_then(|v| v.to_str().ok())
            != port.map(|port| format!("127.0.0.1:{port}")).as_deref()
        || !valid_asset(&asset)
    {
        return empty(StatusCode::NOT_FOUND);
    }
    let job = state
        .0
        .hls_jobs
        .lock()
        .ok()
        .and_then(|jobs| jobs.get(&id).cloned());
    let Some(job) = job else {
        return empty(StatusCode::NOT_FOUND);
    };
    let response = tokio::select! {_=job.cancel.cancelled()=>return empty(StatusCode::GONE),response=job.request(&asset)=>response};
    let limit = if asset.ends_with(".ts") {
        16 * 1024 * 1024
    } else {
        1024 * 1024
    };
    let bytes = match response {
        Ok(response) => match read(response, limit).await {
            Ok(bytes) => bytes,
            Err(_) => return empty(StatusCode::BAD_GATEWAY),
        },
        Err(_) => return empty(StatusCode::BAD_GATEWAY),
    };
    HttpResponse::builder()
        .status(200)
        .header(
            "Content-Type",
            if asset.ends_with(".ts") {
                "video/mp2t"
            } else {
                "application/vnd.apple.mpegurl"
            },
        )
        .header("Content-Length", bytes.len())
        .header("Access-Control-Allow-Origin", "*")
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .body(Body::from(bytes))
        .unwrap()
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn proxy_only_accepts_fixed_hls_resources() {
        for asset in ["master.m3u8", "480/index.m3u8", "720/0.ts", "1080/7199.ts"] {
            assert!(valid_asset(asset));
        }
        for asset in [
            "../secret",
            "720/../../secret",
            "https://other.test/x",
            "1080/file.key",
            "720/-1.ts",
            "720/0.ts?token=x",
            "720/999999.ts",
        ] {
            assert!(!valid_asset(asset));
        }
    }
}
