use crate::{credentials, settings};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use tauri::{AppHandle, Manager};
pub mod admin;
pub mod auth;
pub mod ai;
pub mod ai_files;
pub mod mail;
pub mod mail_transport;
pub mod mail_content;
pub mod server;
pub mod monitor;
pub mod updater;
pub mod desktop;
pub mod background;
pub mod backup;
pub mod drops;
pub mod tls;
pub mod dav;
pub mod files;
pub mod github;
pub mod integrity;
pub mod layout;
pub mod media;
mod subtitles;
pub mod thumbnails;
pub mod prompts;
pub mod preferences;
pub mod transfers;
pub mod workspace;
use reqwest::{header, Client, Response, Url};
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;
use tauri::State;
use tokio::sync::Mutex;

const FILE_STATION: &str = "FileStation";
const AUTH: &str = "SYNO.API.Auth";
const LIST: &str = "SYNO.FileStation.List";
const MAX_JSON: usize = 8 * 1024 * 1024;

type Result<T> = std::result::Result<T, String>;

#[derive(Default)]
pub struct NasState {
    dropped: std::sync::Mutex<Option<drops::DropFiles>>,
    upload_retries: Mutex<std::collections::HashMap<String,transfers::UploadRetry>>,
    sync_running: AtomicBool,
    auto_login_cancelled: AtomicBool,
    nas_restore_finished: AtomicBool,
    auth_restore_finished: AtomicBool,
    startup_errors: Mutex<(Option<String>, Option<String>)>,
    login_operation: Mutex<()>,
    background_started: std::sync::OnceLock<std::time::Instant>,
    desktop: desktop::DesktopState,
    updater: updater::UpdateState,
    server: server::ServerState,
    monitor: monitor::MonitorState,
    mail: mail::MailState,
    ai: ai::AiState,
    auth: auth::AuthState,
    pending_usage: Mutex<Option<Value>>,
    media: media::MediaState,
    thumbnails: thumbnails::ThumbnailState,
    current: Mutex<Option<Arc<NasSession>>>,
    transfers: Mutex<()>,
    pub(crate) settings: Mutex<Option<Value>>,
    picked: Mutex<Option<std::path::PathBuf>>,
    prompt: Mutex<Option<(String, tokio::sync::oneshot::Sender<Value>)>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginInput {
    #[serde(default="default_provider")]
    provider: String,
    url: String,
    name: String,
    user: String,
    password: String,
    otp: String,
    #[serde(default)]
    pin: String,
    #[serde(default)]
    edit_id: Option<String>,
    #[serde(default)]
    remember: bool,
}

fn default_provider()->String {"synology".into()}

struct Api {
    name: &'static str,
    url: Url,
    version: String,
}

struct NasSession {
    provider: String,
    dav: Option<dav::Dav>,
    profile_url: String,
    profile_pin: String,
    recovery: Mutex<Option<Arc<NasSession>>>,
    renewable: AtomicBool,
    client: Client,
    origin: Url,
    name: String,
    user: String,
    auth: Api,
    list: Api,
    download: Option<Api>,
    upload: Option<Api>,
    mkdir: Option<Api>,
    remote_writes: AtomicBool,
    cookie: header::HeaderValue,
    token: Option<String>,
    device_id: String,
    secret: credentials::NasSecret,
    remember: bool,
    admin: std::sync::RwLock<Value>,
}

pub(crate) fn endpoint(input: &str) -> Result<Url> {
    let input = input.trim();
    if input.is_empty() || input.len() > 2048 || input.chars().any(char::is_control) {
        return Err("NAS의 HTTPS 주소를 확인하세요.".into());
    }
    let address = if input.contains("://") {
        input.to_owned()
    } else {
        format!("https://{input}")
    };
    let mut url = Url::parse(&address).map_err(|_| "NAS의 HTTPS 주소를 확인하세요.")?;
    if !url.username().is_empty()||url.password().is_some()||url.query().is_some()||url.fragment().is_some(){return Err("계정 정보와 쿼리를 제외한 HTTPS 주소를 입력하세요.".into());}
    if url.scheme()=="https" && url.host_str()==Some("quickconnect.to") && url.port().is_none() {
        let alias=url.path().trim_matches('/').to_lowercase();
        if !alias.is_empty()&&alias.len()<=63&&alias.as_bytes()[0].is_ascii_lowercase()&&alias.bytes().all(|b|b.is_ascii_lowercase()||b.is_ascii_digit()||b==b'-') {
            url=Url::parse(&format!("https://{alias}.quickconnect.to")).map_err(|_|"QuickConnect 주소를 확인하세요.")?;
        }
    }
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("NAS의 HTTPS 호스트와 포트만 입력하세요.".into());
    }
    Ok(url)
}

// Shorthand DSM DDNS uses its HTTPS management port. Explicit URLs are preserved.
// Other domains retain standard HTTPS, including reverse-proxied NAS hosts.
fn nas_endpoint(input: &str) -> Result<Url> {
    let mut url = endpoint(input)?;
    let address = if input.trim().contains("://") { input.trim().to_owned() } else { format!("https://{}",input.trim()) };
    let authority = address.split("://").nth(1).unwrap_or("").split('/').next().unwrap_or("");
    let explicit_port = authority.rsplit_once(':').is_some_and(|(_,port)| !port.is_empty() && port.bytes().all(|c| c.is_ascii_digit()));
    if !input.trim().contains("://") && url.host_str().is_some_and(|host| host.ends_with(".synology.me")) && !explicit_port {
        url.set_port(Some(5001)).map_err(|_| "NAS port is invalid")?;
    }
    Ok(url)
}

fn valid_component(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains(['/', '\\'])
        && !name.chars().any(char::is_control)
}

fn valid_folder(path: &str) -> bool {
    path == "/"
        || path.len() <= 4096
            && path
                .strip_prefix('/')
                .is_some_and(|suffix| suffix.split('/').all(valid_component))
}

fn api(info: &Value, origin: &Url, name: &'static str, preferred: u64) -> Result<Api> {
    let entry = &info[name];
    let file = entry["path"].as_str().unwrap_or_default();
    let path_ok = file.ends_with(".cgi")
        && file.split('/').all(|part| {
            valid_component(part)
                && part
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-' | b'.'))
        });
    let min = entry["minVersion"].as_u64().unwrap_or(u64::MAX);
    let max = entry["maxVersion"].as_u64().unwrap_or_default();
    let version = min.max(preferred.min(max));
    if !path_ok || min == 0 || version > max || (name == LIST && version < 2) {
        return Err("DSM File Station API를 찾을 수 없습니다.".into());
    }
    let url = origin
        .join(&format!("/webapi/{file}"))
        .map_err(|_| "DSM API 주소를 확인할 수 없습니다.")?;
    Ok(Api {
        name,
        url,
        version: version.to_string(),
    })
}

fn network_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "저장소 응답 시간이 초과됐습니다.".into()
    } else {
        "저장소에 연결할 수 없습니다. 주소, 인증서, 네트워크를 확인하세요.".into()
    }
}

async fn dsm_data(mut response: Response) -> Result<Value> {
    if !response.status().is_success() {
        return Err(format!(
            "저장소 요청에 실패했습니다. (HTTP {})",
            response.status().as_u16()
        ));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(network_error)? {
        if bytes.len() + chunk.len() > MAX_JSON {
            return Err("저장소 응답이 너무 큽니다.".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    let value: Value = serde_json::from_slice(&bytes)
        .map_err(|_| "DSM API 응답을 읽을 수 없습니다. 직접 접속 주소를 확인하세요.")?;
    if value["success"].as_bool() == Some(true) {
        return Ok(value["data"].clone());
    }
    let code = value["error"]["code"].as_u64().unwrap_or_default();
    let detail = match code {
        106 | 107 | 119 => "NAS 로그인 세션이 만료됐습니다. 다시 연결하세요.",
        400 => "DSM 사용자 이름 또는 비밀번호를 확인하세요.",
        403 | 404 => "인증 앱에서 생성한 6자리 OTP를 확인하세요.",
        105 => "File Station 사용 권한을 확인하세요.",
        _ => "DSM 요청이 실패했습니다.",
    };
    Err(format!("{detail} (DSM {code})"))
}

fn valid_session_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 1024
        && id
            .bytes()
            .all(|c| matches!(c, 0x21 | 0x23..=0x2b | 0x2d..=0x3a | 0x3c..=0x5b | 0x5d..=0x7e))
}

impl NasSession {
    fn authenticated_request(&self, request: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        let request = request.header(header::COOKIE, &self.cookie);
        match &self.token {
            Some(token) => request.header("X-SYNO-TOKEN", token),
            None => request,
        }
    }

    fn id(&self)->String {settings::storage_profile_id(&self.provider,&self.profile_url,&self.user)}
    async fn create_folder(&self,folder:&str,name:&str)->Result<()> {if let Some(dav)=&self.dav{return dav.mkdir(folder,name).await;}let api=self.mkdir.as_ref().ok_or("폴더 만들기 API를 사용할 수 없습니다.")?;self.request(api,"create",&[("folder_path",&json!([folder]).to_string()),("name",&json!([name]).to_string())]).await?;Ok(())}
    async fn login(input: &LoginInput, secret: &credentials::NasSecret) -> Result<Self> {
        if input.provider=="webdav" {return dav::login(input,secret).await;}
        if input.provider!="synology" {return Err("저장소 종류를 확인하세요.".into());}
        let profile = nas_endpoint(&input.url)?;
        let origin = tls::quick_connect(&profile).await?;
        let name = input.name.trim();
        let user = input.user.trim();
        if name.is_empty()
            || name.chars().count() > 48
            || user.is_empty()
            || user.len() > 256
            || secret.password.is_empty()
            || secret.password.len() > 4096
            || (!input.otp.is_empty()
                && (input.otp.len() != 6 || !input.otp.bytes().all(|c| c.is_ascii_digit())))
        {
            return Err("NAS 이름, 사용자의 계정과 비밀번호, OTP를 확인하세요.".into());
        }
        let client=tls::client(input.pin.trim())?;
        let mut session=Self::authenticate(

            client,
            origin,
            name,
            user,
            secret,
            &input.otp,
            input.remember,
        ).await?;
        session.profile_url=profile.origin().ascii_serialization();session.profile_pin=input.pin.trim().to_owned();Ok(session)
    }

    async fn authenticate(
        client: Client,
        origin: Url,
        name: &str,
        user: &str,
        secret: &credentials::NasSecret,
        otp: &str,
        remember: bool,
    ) -> Result<Self> {
        let query = origin
            .join("/webapi/query.cgi")
            .map_err(|_| "DSM 주소를 확인하세요.")?;
        let names = format!("{AUTH},{LIST},SYNO.FileStation.Download,SYNO.FileStation.Upload,SYNO.FileStation.CreateFolder");
        let response = client
            .get(query)
            .query(&[
                ("api", "SYNO.API.Info"),
                ("version", "1"),
                ("method", "query"),
                ("query", &names),
            ])
            .send()
            .await
            .map_err(network_error)?;
        let info = dsm_data(response).await?;
        let auth = api(&info, &origin, AUTH, 6)?;
        let list = api(&info, &origin, LIST, 2)?;

        let mut form = vec![
            ("api", AUTH),
            ("version", &auth.version),
            ("method", "login"),
            ("account", user),
            ("passwd", &secret.password),
            ("session", FILE_STATION),
            ("format", "cookie"),
            ("enable_syno_token", "yes"),
        ];
        if !otp.is_empty() {
            form.push(("otp_code", otp));
        }
        if !secret.device_id.is_empty() {
            form.push(("device_id", &secret.device_id));
        }
        if remember && (!otp.is_empty() || !secret.device_id.is_empty()) {
            form.extend([
                ("enable_device_token", "yes"),
                ("device_name", "sonac launcher Rust"),
            ]);
        }
        let response = client
            .post(auth.url.clone())
            .form(&form)
            .send()
            .await
            .map_err(network_error)?;
        let cookie_id = response
            .headers()
            .get_all(header::SET_COOKIE)
            .iter()
            .filter_map(|value| value.to_str().ok()?.strip_prefix("id="))
            .filter_map(|value| value.split(';').next())
            .map(|value| value.trim().trim_matches('"'))
            .find(|id| valid_session_id(id))
            .map(str::to_owned);
        let data = dsm_data(response).await?;
        let id = cookie_id
            .as_deref()
            .or_else(|| data["sid"].as_str())
            .filter(|id| valid_session_id(id))
            .ok_or("DSM 세션 ID를 받을 수 없습니다.")?;
        let cookie = header::HeaderValue::from_str(&format!("id={id}"))
            .map_err(|_| "DSM 세션 ID가 올바르지 않습니다.")?;
        let token = match data.get("synotoken") {
            Some(value) if !value.is_null() && value.as_str() != Some("") => Some(
                value
                    .as_str()
                    .filter(|token| {
                        token.len() <= 1024 && token.bytes().all(|c| (0x21..=0x7e).contains(&c))
                    })
                    .ok_or("DSM 요청 토큰이 올바르지 않습니다.")?
                    .to_owned(),
            ),
            _ => None,
        };
        let session = Self {
            provider: "synology".into(),
            dav: None,
            profile_url: origin.origin().ascii_serialization(),
            profile_pin: String::new(),
            recovery: Mutex::new(None),
            renewable: AtomicBool::new(false),
            client,
            origin: origin.clone(),
            name: name.into(),
            user: user.into(),
            auth,
            list,
            download: api(&info, &origin, "SYNO.FileStation.Download", 2).ok(),
            upload: api(&info, &origin, "SYNO.FileStation.Upload", 2).ok(),
            mkdir: api(&info, &origin, "SYNO.FileStation.CreateFolder", 2).ok(),
            remote_writes: AtomicBool::new(true),
            cookie,
            token,
            device_id: data["did"]
                .as_str()
                .filter(|id| id.len() <= 1024)
                .unwrap_or(&secret.device_id)
                .to_owned(),
            secret: secret.clone(),
            remember,
            admin: std::sync::RwLock::new(json!({"admin":false})),
        };
        if let Err(error) = session.files("/").await {
            let _ = session.logout().await;
            return Err(error);
        }
        session.renewable.store(true,Ordering::Release);
        Ok(session)
    }

    async fn request_once(&self, api: &Api, method: &str, fields: &[(&str, &str)]) -> Result<Value> {
        let mut form = vec![
            ("api", api.name),
            ("version", api.version.as_str()),
            ("method", method),
        ];
        if let Some(token) = &self.token {
            form.push(("SynoToken", token));
        }
        form.extend_from_slice(fields);
        let request = self.client
            .post(self.origin.join(api.url.path()).map_err(|_| "NAS API 주소를 확인하세요.")?)
            .form(&form);
        let response = self.authenticated_request(request)
            .send()
            .await
            .map_err(network_error)?;
        dsm_data(response).await
    }

    async fn renew(&self, previous: Option<Arc<NasSession>>) -> Result<Arc<NasSession>> {
        let mut guard=self.recovery.lock().await;
        if let Some(active)=guard.as_ref(){if previous.as_ref().is_none_or(|previous|!Arc::ptr_eq(active,previous)){return Ok(active.clone());}}
        let old=guard.as_deref().unwrap_or(self);let mut secret=old.secret.clone();secret.device_id=old.device_id.clone();
        let origin=if old.profile_url.contains(".quickconnect.to"){tls::quick_connect(&endpoint(&old.profile_url)?).await?}else{old.origin.clone()};let mut renewed=Box::pin(Self::authenticate(old.client.clone(),origin,&old.name,&old.user,&secret,"",old.remember)).await?;renewed.profile_url=old.profile_url.clone();renewed.profile_pin=old.profile_pin.clone();
        renewed.remote_writes.store(self.remote_writes.load(Ordering::Relaxed),Ordering::Relaxed);
        if let (Ok(previous),Ok(mut current))=(self.admin.read(),renewed.admin.write()){*current=previous.clone();}
        if renewed.remember{let id=settings::profile_id(&renewed.profile_url,&renewed.user);let mut saved=renewed.secret.clone();saved.device_id=renewed.device_id.clone();let _=credentials::store(&id,&saved);}
        let renewed=Arc::new(renewed);*guard=Some(renewed.clone());Ok(renewed)
    }
    async fn request(&self,api:&Api,method:&str,fields:&[(&str,&str)])->Result<Value>{
        let active=self.recovery.lock().await.clone();let current=active.as_deref().unwrap_or(self);
        match current.request_once(api,method,fields).await {
            Err(error) if expired_session(&error)&&self.renewable.load(Ordering::Acquire)=>self.renew(active).await?.request_once(api,method,fields).await,
            result=>result,
        }
    }

    async fn files(&self, folder: &str) -> Result<Vec<Value>> {
        if let Some(dav)=&self.dav {return dav.list(folder).await;}
        if !valid_folder(folder) {
            return Err("NAS 폴더 경로를 확인하세요.".into());
        }
        let root = folder == "/";
        let folder_json =
            serde_json::to_string(folder).map_err(|_| "폴더 경로를 읽을 수 없습니다.")?;
        let mut result = Vec::new();
        loop {
            let offset = result.len().to_string();
            let mut fields = vec![("offset", offset.as_str()), ("limit", "250")];
            if !root {
                fields.extend([
                    ("folder_path", folder_json.as_str()),
                    ("additional", r#"["size","time"]"#),
                ]);
            }
            let data = self
                .request(
                    &self.list,
                    if root { "list_share" } else { "list" },
                    &fields,
                )
                .await?;
            let rows = data[if root { "shares" } else { "files" }]
                .as_array()
                .ok_or("DSM 파일 목록 응답이 올바르지 않습니다.")?;
            for row in rows {
                let name = row["name"]
                    .as_str()
                    .filter(|name| valid_component(name))
                    .ok_or("DSM 파일 이름이 올바르지 않습니다.")?;
                let path = format!("{}/{name}", folder.trim_end_matches('/'));
                if row["path"].as_str() != Some(&path) {
                    return Err("DSM에서 예상과 다른 파일 경로를 반환했습니다.".into());
                }
                result.push(json!({
                    "name": name, "path": path, "directory": root || row["isdir"] == true,
                    "size": row["additional"]["size"].as_u64(),
                    "modified": row["additional"]["time"]["mtime"].as_u64().and_then(|ms| ms.checked_mul(1000))
                }));
            }
            if result.len() > 50000 {
                return Err("DSM 파일 목록이 너무 큽니다.".into());
            }
            if rows.is_empty()
                || data["total"]
                    .as_u64()
                    .is_none_or(|total| result.len() as u64 >= total)
            {
                return Ok(result);
            }
        }
    }

    async fn logout(&self) -> Result<()> {
        if self.dav.is_some(){return Ok(());}
        let active=self.recovery.lock().await.clone();let current=active.as_deref().unwrap_or(self);
        current.request_once(&current.auth,"logout",&[("session",FILE_STATION)]).await.map(|_|())
    }
}

fn snapshot(session: Option<&NasSession>, data: &Value) -> Value {
    let features = data["usageFeatures"].as_array().cloned().unwrap_or_else(|| match data["usageMode"].as_str() {
        Some("nas") => vec![json!("nas"), json!("mail")], Some("both") => vec![json!("nas"),json!("server"),json!("mail")], Some("server") => vec![json!("server")], Some("mail") => vec![json!("mail")], _ => Vec::new()
    });
    let mut state = json!({
        "versionLabel":format!("a{}",option_env!("SONAC_RELEASE_VERSION").unwrap_or(env!("CARGO_PKG_VERSION"))),"packaged":!cfg!(debug_assertions), "usageMode": data["usageMode"], "usageFeatures": features,
        "connected": session.is_some(), "nasProfiles": data["profiles"], "activeProfile": data["activeProfile"], "runningAreas": [],
        "subtitleSettings":subtitles::saved(&data["subtitleSettings"]),
        "videoStreaming": data["videoStreaming"] == true, "mediaServerUrl": data["mediaServerUrl"].as_str().unwrap_or("https://sonacai.o-r.kr"),
        "uiScale": settings::ui_scale(&data["uiScale"]), "autoLoginPaused": data["autoLoginPaused"] == true,
        "lightMode": data["lightMode"] == true, "skipFileConfirmations": data["skipFileConfirmations"] == true,
        "syncConflictPolicy": data["syncConflictPolicy"],
        "extractInPlace": data["extractInPlace"] == true,
        "skipExtractConfirmation": data["extractPromptPreference"]["skip"] == true,
        "loginError": data["migrationNotice"],
        "nasAdmin": { "admin": false }
    });
    if let Some(session) = session {
        state["nasAdmin"] = session
            .admin
            .read()
            .map(|value| value.clone())
            .unwrap_or_else(|_| json!({"admin":false}));
        let url = session.profile_url.clone();
        let id = session.id();
        state["profile"] = json!({ "provider": session.provider, "url": url, "user": session.user, "name": session.name,"pin":session.profile_pin });
        state["settings"] = data["workspaces"][&id]
            .as_object()
            .map(|_| data["workspaces"][&id].clone())
            .unwrap_or_else(settings::workspace_defaults);
        state["settings"]["remoteWrites"] = json!(session.remote_writes.load(Ordering::Relaxed));
        if let Some(account) = data["workspaces"][&id]["github"].as_object() {
            state["github"] =
                json!({"login":account.get("login"),"tracked":account.get("tracked")});
            state["settings"].as_object_mut().unwrap().remove("github");
        }
    }
    state
}

async fn app_settings(app: &AppHandle, state: &NasState) -> Result<Value> {
    let mut data = state.settings.lock().await;
    if let Some(data) = &*data {
        return Ok(data.clone());
    }
    let loaded = settings::load(app)?;
    *data = Some(loaded.clone());
    Ok(loaded)
}

#[tauri::command]
pub async fn nas_preference(
    app: AppHandle,
    state: State<'_, NasState>,
    name: String,
    mut value: Value,
) -> Result<Value> {
    let _guard = state
        .transfers
        .try_lock()
        .map_err(|_| "진행 중인 파일 작업이 끝난 뒤 설정을 변경하세요.")?;
    if name == "syncSchedule" {
        let schedule = background::validate_schedule(&value)?;
        let mut data = app_settings(&app, &state).await?;
        data["syncSchedule"] = schedule;
        settings::write(&app, &data)?;
        *state.settings.lock().await = Some(data);
        drop(_guard);
        return nas_state(app, state).await;
    }
    if name=="automaticSync" {
        let enabled=value.as_bool().ok_or("동기화 설정 값을 확인하세요.")?;let session=connection(&state).await?;let id=session.id();let mut data=app_settings(&app,&state).await?;if data["workspaces"][&id].is_null(){data["workspaces"][&id]=settings::workspace_defaults();}data["workspaces"][&id]["automatic"]=json!(enabled);settings::write(&app,&data)?;*state.settings.lock().await=Some(data);return nas_state(app,state.clone()).await;
    }
    if matches!(name.as_str(), "trayVisible" | "launchAtLogin" | "backgroundExecution") {
        desktop::preference(&app, &state, &name, value.as_bool().ok_or("설정 값을 확인하세요.")?).await?;
        return nas_state(app, state.clone()).await;
    }
    if name=="subtitleSettings"{value=subtitles::validate(&value)?;}
    match name.as_str() {
        "subtitleSettings" => {},
        "mediaServerUrl" if value.as_str().is_some_and(|url|endpoint(url).is_ok()) => {}
        "videoStreaming" if value.is_boolean() => {}
        "uiScale" if value.as_u64().is_some_and(|scale| settings::ui_scale(&value) == scale) => {}
        "syncConflictPolicy" if matches!(value.as_str(), Some("ask" | "keep" | "replace")) => {}
        "lightMode" | "skipFileConfirmations" | "extractInPlace" | "skipExtractConfirmation" if value.is_boolean() => {}
        _ => return Err("지원하지 않는 설정입니다.".into()),
    }
    if name == "uiScale" {
        if let Some(window) = app.get_webview_window("main") {
            window.set_zoom(settings::ui_scale(&value) as f64 / 100.0).map_err(|_| "화면 배율을 적용할 수 없습니다.")?;
        }
    }
    let mut data = app_settings(&app, &state).await?;
    if name == "skipExtractConfirmation" { data["extractPromptPreference"] = json!({"version":1,"skip":value}); } else { data[&name] = value; }
    settings::write(&app, &data)?;
    *state.settings.lock().await = Some(data.clone());
    drop(_guard);
    nas_state(app, state.clone()).await
}

#[tauri::command]
pub async fn nas_state(app: AppHandle, state: State<'_, NasState>) -> Result<Value> {
    let settings = app_settings(&app, &state).await?;
    let mut value = snapshot(state.current.lock().await.as_deref(), &settings);
    value["terminalOpen"] = json!(app.state::<crate::terminal::TerminalState>().is_open());
    value["syncSchedule"] = settings.get("syncSchedule").cloned().unwrap_or_else(|| json!({"mode":"daily","time":"09:00"}));
    let nas_restoring = !state.nas_restore_finished.load(Ordering::Acquire)
        && background::auto_login_profile(&settings).is_some()
        && !state.auto_login_cancelled.load(Ordering::Acquire);
    let auth_restoring = !state.auth_restore_finished.load(Ordering::Acquire)
        && settings["firebaseAccount"]["credentialId"].is_string();
    value["nasRestoring"] = json!(nas_restoring && value["connected"] != true);
    value["serverRestoring"] = json!(auth_restoring);
    value["serverRemembered"] = json!(settings["firebaseAccount"]["credentialId"].is_string());
    // Refresh holds the auth mutex during HTTPS. State must stay readable while
    // startup authentication is pending, without exposing an unverified session.
    if !auth_restoring {
        auth::enrich(&state, &mut value).await;
        server::enrich(&app, &state, &mut value).await?;
    }
    let errors = state.startup_errors.lock().await;
    if let Some(error) = &errors.0 { value["loginError"] = json!(error); }
    value["serverAuthError"] = json!(errors.1);
    drop(errors);
    value["aiUsage"] = state.ai.usage.lock().await.clone();
    value["update"] = state.updater.view.lock().await.clone();
    value["launchAtLogin"] = settings["launchAtLogin"].clone();
    desktop::enrich(&state, &mut value);
    value["syncingAll"]=json!(state.sync_running.load(Ordering::Acquire));
    if let Some(session)=state.current.lock().await.as_ref(){let id=session.id();let mut sync=settings["workspaces"][&id]["last"].clone();if !sync.is_object(){sync=json!({});}sync["running"]=json!(state.sync_running.load(Ordering::Acquire));value["sync"]=sync;}

    Ok(value)
}

fn apply_profile_login(
    updated: &mut Value,
    edit_id: Option<&str>,
    id: &str,
    url: &str,
    provider: &str,
    name: &str,
    user: &str,
    pin: &str,
    saved: bool,
) -> Result<()> {
    let profiles = updated["profiles"]
        .as_array_mut()
        .ok_or("NAS 설정 목록이 올바르지 않습니다.")?;
    let entry = json!({
        "id": id,
        "name": name,
        "url": url,
        "user": user,
        "provider": provider,
        "pin": pin,
        "saved": saved
    });
    if let Some(old_id) = edit_id {
        let Some(index) = profiles.iter().position(|row| row["id"] == old_id) else {
            return Err("수정할 NAS 연결을 찾을 수 없습니다.".into());
        };
        if old_id != id && profiles.iter().any(|row| row["id"] == id) {
            return Err("같은 주소와 계정이 이미 등록되어 있습니다.".into());
        }
        profiles[index] = entry;
        if old_id != id {
            if !updated["workspaces"].is_object() {
                updated["workspaces"] = json!({});
            }
            if let Some(workspaces) = updated["workspaces"].as_object_mut() {
                if let Some(previous) = workspaces.remove(old_id) {
                    let target_empty = workspaces.get(id).is_none_or(|value| value.is_null());
                    if target_empty {
                        workspaces.insert(id.to_owned(), previous);
                    }
                }
            }
        }
    } else if let Some(profile) = profiles.iter_mut().find(|row| row["id"] == id) {
        profile["name"] = json!(name);
        profile["pin"] = json!(pin);
        profile["saved"] = json!(saved);
    } else if profiles.len() < 30 {
        profiles.push(entry);
    } else {
        return Err("NAS 계정은 최대 30개까지 등록할 수 있습니다.".into());
    }
    updated["activeProfile"] = json!(id);
    updated["autoLoginPaused"] = json!(false);
    Ok(())
}

fn apply_profile_remove(updated: &mut Value, id: &str) -> Result<()> {
    let profiles = updated["profiles"]
        .as_array_mut()
        .ok_or("NAS 설정 목록이 올바르지 않습니다.")?;
    let before = profiles.len();
    profiles.retain(|row| row["id"] != id);
    if profiles.len() == before {
        return Err("삭제할 NAS 연결을 찾을 수 없습니다.".into());
    }
    let next_active = profiles.first().and_then(|row| row["id"].as_str()).map(str::to_owned);
    if let Some(workspaces) = updated["workspaces"].as_object_mut() {
        workspaces.remove(id);
    }
    if updated["activeProfile"].as_str() == Some(id) {
        updated["activeProfile"] = next_active.map(Value::from).unwrap_or(Value::Null);
    }
    Ok(())
}

async fn nas_login_inner(
    app: &AppHandle,
    state: &State<'_, NasState>,
    input: LoginInput,
    is_auto: bool,
) -> Result<Value> {
    if is_auto && state.auto_login_cancelled.load(Ordering::Acquire) {
        return Err("자동 로그인이 취소됐습니다.".into());
    }
    let _operation = state.login_operation.lock().await;
    let existing_settings = app_settings(app, state).await?;
    let current = state.current.lock().await;
    if is_auto && state.auto_login_cancelled.load(Ordering::Acquire) {
        return Err("자동 로그인이 취소됐습니다.".into());
    }
    if current.is_some() {
        return Err("다른 NAS에 연결하기 전에 로그아웃하세요.".into());
    }
    drop(current);
    state.startup_errors.lock().await.0 = None;
    let url = if input.provider == "webdav" {
        dav::endpoint(&input.url)?.to_string()
    } else {
        nas_endpoint(&input.url)?.origin().ascii_serialization()
    };
    let id = settings::storage_profile_id(&input.provider, &url, input.user.trim());
    let edit_id = input
        .edit_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    let profiles = existing_settings["profiles"].as_array();
    if let Some(old_id) = edit_id.as_deref() {
        if !profiles.is_some_and(|rows| rows.iter().any(|profile| profile["id"] == old_id)) {
            return Err("수정할 NAS 연결을 찾을 수 없습니다.".into());
        }
        if old_id != id && profiles.is_some_and(|rows| rows.iter().any(|profile| profile["id"] == id)) {
            return Err("같은 주소와 계정이 이미 등록되어 있습니다.".into());
        }
    } else if profiles.is_some_and(|rows| rows.len() >= 30 && !rows.iter().any(|profile| profile["id"] == id)) {
        return Err("NAS 계정은 최대 30개까지 등록할 수 있습니다.".into());
    }
    let can_reuse_saved = edit_id.as_deref().is_none_or(|old_id| old_id == id);
    let mut secret = if input.remember && input.password.is_empty() && can_reuse_saved {
        let key = id.clone();
        tauri::async_runtime::spawn_blocking(move || credentials::read(&key))
            .await
            .map_err(|e| e.to_string())??
            .ok_or("저장된 비밀번호가 없습니다. 비밀번호를 다시 입력하세요.")?
    } else {
        if input.password.is_empty() {
            return Err("비밀번호를 입력하세요.".into());
        }
        credentials::NasSecret {
            password: input.password.clone(),
            device_id: String::new(),
        }
    };
    let session = NasSession::login(&input, &secret).await?;
    if is_auto && state.auto_login_cancelled.load(Ordering::Acquire) {
        let _ = session.logout().await;
        return Err("자동 로그인이 취소됐습니다.".into());
    }
    if let Ok(capabilities) = admin::status(&session).await {
        if let Ok(mut cached) = session.admin.write() {
            *cached = capabilities;
        }
    }
    if is_auto && state.auto_login_cancelled.load(Ordering::Acquire) {
        let _ = session.logout().await;
        return Err("자동 로그인이 취소됐습니다.".into());
    }
    let saved = if input.remember {
        secret.device_id = session.device_id.clone();
        let key = id.clone();
        let stored =
            tauri::async_runtime::spawn_blocking(move || credentials::store(&key, &secret))
                .await
                .map_err(|e| e.to_string())
                .and_then(|result| result);
        if let Err(error) = stored {
            let _ = session.logout().await;
            return Err(error);
        }
        true
    } else {
        false
    };
    // Match logout's current -> settings lock order, but keep networking outside
    // the current-session lock so startup state requests remain responsive.
    let mut current = state.current.lock().await;
    if is_auto && state.auto_login_cancelled.load(Ordering::Acquire) {
        drop(current);
        let _ = session.logout().await;
        return Err("자동 로그인이 취소됐습니다.".into());
    }
    let mut data = state.settings.lock().await;
    let mut updated = data.as_ref().ok_or("설정을 불러오세요.")?.clone();
    if let Err(error) = apply_profile_login(
        &mut updated,
        edit_id.as_deref(),
        &id,
        &url,
        &session.provider,
        &session.name,
        &session.user,
        &session.profile_pin,
        saved,
    ) {
        let _ = session.logout().await;
        return Err(error);
    }
    if let Err(error) = settings::write(app, &updated) {
        let _ = session.logout().await;
        return Err(error);
    }
    if let Some(old_id) = edit_id.filter(|old_id| old_id != &id) {
        let _ = tauri::async_runtime::spawn_blocking(move || credentials::remove(&old_id)).await;
    }
    if !saved {
        let key = id.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || credentials::remove(&key)).await;
    }
    *data = Some(updated);
    *current = Some(Arc::new(session));
    drop(data);
    drop(current);
    nas_state(app.clone(), state.clone()).await
}

pub(super) async fn nas_login_auto(
    app: AppHandle,
    state: State<'_, NasState>,
    input: LoginInput,
) -> Result<Value> {
    if state.auto_login_cancelled.load(Ordering::Acquire) {
        return Err("자동 로그인이 취소됐습니다.".into());
    }
    nas_login_inner(&app, &state, input, true).await
}

#[tauri::command]
pub async fn nas_login(
    app: AppHandle,
    state: State<'_, NasState>,
    input: LoginInput,
) -> Result<Value> {
    state.auto_login_cancelled.store(true, Ordering::Release);
    nas_login_inner(&app, &state, input, false).await
}

#[tauri::command]
pub async fn nas_remove_profile(
    app: AppHandle,
    state: State<'_, NasState>,
    id: String,
) -> Result<Value> {
    state.auto_login_cancelled.store(true, Ordering::Release);
    let _transfer = state
        .transfers
        .try_lock()
        .map_err(|_| "진행 중인 파일 작업이 끝난 뒤 NAS를 삭제하세요.")?;
    let current = state.current.lock().await;
    if current.is_some() {
        return Err("연결을 종료한 뒤 NAS를 삭제하세요.".into());
    }
    let mut data = state.settings.lock().await;
    let mut updated = match &*data {
        Some(existing) => existing.clone(),
        None => settings::load(&app)?,
    };
    apply_profile_remove(&mut updated, id.trim())?;
    settings::write(&app, &updated)?;
    let key = id.trim().to_owned();
    let _ = tauri::async_runtime::spawn_blocking(move || credentials::remove(&key)).await;
    *data = Some(updated);
    drop(data);
    drop(current);
    drop(_transfer);
    nas_state(app, state.clone()).await
}

async fn connection(state: &NasState) -> Result<Arc<NasSession>> {
    state
        .current
        .lock()
        .await
        .clone()
        .ok_or_else(|| "저장소에 로그인하세요.".into())
}

fn expired_session(message: &str) -> bool {
    ["(DSM 106)", "(DSM 107)", "(DSM 119)"]
        .iter()
        .any(|code| message.ends_with(code))
}

fn transient_read_failure(message: &str) -> bool {
    message.starts_with("저장소에 연결할 수 없습니다.")
        || message == "저장소 응답 시간이 초과됐습니다."
        || ["(HTTP 502)", "(HTTP 503)", "(HTTP 504)"]
            .iter()
            .any(|code| message.ends_with(code))
}

async fn list_with_recovery(state: &NasState, folder: &str) -> Result<Vec<Value>> {
    let session = connection(state).await?;
    match session.files(folder).await {
        Err(error) if transient_read_failure(&error) => {
            tokio::time::sleep(Duration::from_millis(750)).await;
            session.files(folder).await
        }
        result => result,
    }
}

#[tauri::command]
pub async fn nas_list(state: State<'_, NasState>, folder: String) -> Result<Vec<Value>> {
    list_with_recovery(&state, &folder).await
}

#[tauri::command]
pub async fn nas_logout(app: AppHandle, state: State<'_, NasState>,pause_auto:Option<bool>) -> Result<Value> {
    state.auto_login_cancelled.store(true, Ordering::Release);
    let _transfer = state
        .transfers
        .try_lock()
        .map_err(|_| "전송 또는 동기화가 끝난 뒤 로그아웃하세요.")?;
    let mut current = state.current.lock().await;
    state.media.clear();
    state.ai.cancel().await;
    if let Some(session) = current.take() {
        let _ = session.logout().await;
    }
    let mut data=app_settings(&app,&state).await?;data["autoLoginPaused"]=json!(pause_auto.unwrap_or(true));settings::write(&app,&data)?;*state.settings.lock().await=Some(data);drop(current);drop(_transfer);nas_state(app,state.clone()).await
}

#[tauri::command]
pub async fn nas_remote_writes(
    app: AppHandle,
    state: State<'_, NasState>,
    enabled: bool,
) -> Result<Value> {
    let session = connection(&state).await?;
    session.remote_writes.store(enabled, Ordering::Relaxed);
    nas_state(app, state.clone()).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_accepts_direct_https_origins() {
        assert_eq!(
            endpoint("nas.example.test:5001").unwrap().port(),
            Some(5001)
        );
        for value in [
            "http://nas.example.test",
            "https://someone@nas.example.test",
            "https://nas.example.test/webapi",
            "https://nas.example.test/?q=1",
        ] {
            assert!(endpoint(value).is_err(), "{value}");
        }
        assert_eq!(endpoint("https://sample.quickconnect.to").unwrap().host_str(), Some("sample.quickconnect.to"));
    }

    #[test]
    fn nas_addresses_accept_bare_hosts_and_infer_only_dsm_ddns_ports() {
        for (input, expected) in [
            ("sonaccloud.com", "https://sonaccloud.com/"),
            (" https://sonaccloud.com/ ", "https://sonaccloud.com/"),
            ("vuzagroup.synology.me", "https://vuzagroup.synology.me:5001/"),
            ("https://vuzagroup.synology.me/", "https://vuzagroup.synology.me/"),
            ("vuzagroup.synology.me:5001", "https://vuzagroup.synology.me:5001/"),
            ("https://vuzagroup.synology.me:443/", "https://vuzagroup.synology.me/"),
            ("https://vuzagroup.synology.me:8443/", "https://vuzagroup.synology.me:8443/"),
            ("quickconnect.to/Sample", "https://sample.quickconnect.to/"),
            ("sample.quickconnect.to", "https://sample.quickconnect.to/"),
            ("192.168.0.10:5001", "https://192.168.0.10:5001/"),
            ("vuzagroup.synology.me.example.test", "https://vuzagroup.synology.me.example.test/"),
        ] { assert_eq!(nas_endpoint(input).unwrap().as_str(),expected,"{input}"); }
        for input in ["http://sonaccloud.com", "https://user:password@sonaccloud.com", "https://sonaccloud.com/webapi", "https://sonaccloud.com/?token=secret"] { assert!(nas_endpoint(input).is_err()); }
        assert_eq!(endpoint("vuzagroup.synology.me").unwrap().port(),None);
    }
    #[test]
    fn discovery_cannot_send_login_credentials_outside_webapi() {
        let origin = endpoint("nas.example.test").unwrap();
        for path in [
            "//elsewhere.test/auth.cgi",
            "../auth.cgi",
            "https://elsewhere.test/auth.cgi",
            "auth.cgi?next=1",
        ] {
            let info = json!({ (AUTH): { "path": path, "minVersion": 3, "maxVersion": 7 } });
            assert!(api(&info, &origin, AUTH, 6).is_err(), "{path}");
        }
        let info = json!({ (AUTH): { "path": "entry.cgi", "minVersion": 3, "maxVersion": 7 } });
        let auth = api(&info, &origin, AUTH, 6).unwrap();
        assert_eq!(
            auth.url.as_str(),
            "https://nas.example.test/webapi/entry.cgi"
        );
        assert_eq!(auth.version, "6");
    }

    #[test]
    fn expired_read_renews_session_without_reusing_otp_or_enabling_writes() {
        use std::{
            io::{BufRead, BufReader, Read, Write},
            net::TcpListener,
        };
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let fixture = std::thread::spawn(move || {
            let mut logins = 0;
            for _ in 0..9 {
                let (stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut input = BufReader::new(stream);
                let mut request = String::new();
                input.read_line(&mut request).unwrap();
                let mut length = 0;
                let mut headers = String::new();
                loop {
                    let mut line = String::new();
                    input.read_line(&mut line).unwrap();
                    if line == "\r\n" {
                        break;
                    }
                    if let Some(value) = line.to_lowercase().strip_prefix("content-length: ") {
                        length = value.trim().parse().unwrap();
                    }
                    headers.push_str(&line.to_lowercase());
                }
                let mut body = vec![0; length];
                input.read_exact(&mut body).unwrap();
                let form: std::collections::HashMap<_, _> = Url::parse(&format!(
                    "http://fixture.test/?{}",
                    String::from_utf8(body).unwrap()
                ))
                .unwrap()
                .query_pairs()
                .into_owned()
                .collect();
                let response = if request.starts_with("GET ") {
                    json!({"success":true,"data": {
                        (AUTH): {"path":"auth.cgi","minVersion":3,"maxVersion":7},
                        (LIST): {"path":"entry.cgi","minVersion":2,"maxVersion":2}
                    }})
                } else {
                    match form["method"].as_str() {
                        "login" => {
                            logins += 1;
                            assert_eq!(form["passwd"], "sample password");
                            assert!(!form.contains_key("otp_code"));
                            json!({"success":true,"data":{"sid":format!("session-{logins}")}})
                        }
                        "list_share" => json!({"success":true,"data":{"shares":[],"total":0}}),
                        "list" if headers.contains("cookie: id=session-1") => {
                            json!({"success":false,"error":{"code":119}})
                        }
                        "list" => json!({"success":true,"data":{"files":[],"total":0}}),
                        "logout" => json!({"success":true,"data":{}}),
                        _ => panic!("unexpected method"),
                    }
                };
                let body = response.to_string();
                write!(
                    input.into_inner(),
                    "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            }
            assert_eq!(logins, 2);
        });
        tauri::async_runtime::block_on(async {
            let secret = credentials::NasSecret {
                password: "sample password".into(),
                device_id: String::new(),
            };
            let client = Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap();
            let session = NasSession::authenticate(
                client,
                Url::parse(&format!("http://{address}")).unwrap(),
                "NAS",
                "user",
                &secret,
                "",
                false,
            )
            .await
            .unwrap();
            session.remote_writes.store(false, Ordering::Relaxed);
            let state = NasState::default();
            *state.current.lock().await = Some(Arc::new(session));
            assert!(list_with_recovery(&state, "/Shared")
                .await
                .unwrap()
                .is_empty());
            let current = connection(&state).await.unwrap();
            assert!(!current.remote_writes.load(Ordering::Relaxed));
            current.logout().await.unwrap();
        });
        fixture.join().unwrap();
    }

    #[test]
    fn checks_remote_paths_and_cookie_values_before_use() {
        assert!(valid_folder("/공유 폴더/사진"));
        for folder in [
            "",
            "/share/../other",
            "/share//file",
            "/share/.",
            "/share/a\\b",
            "/share/a\n",
        ] {
            assert!(!valid_folder(folder), "{folder:?}");
        }
        assert!(valid_session_id("6E5h-test-session"));
        assert!(!valid_session_id("session; Path=/"));
        assert!(!valid_session_id("session\r\nother"));
    }

    #[test]
    fn dsm_login_lists_shared_folders_then_logs_out_with_same_cookie() {
        use std::io::{BufRead, BufReader, Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let server = std::thread::spawn(move || {
            for step in 0..7 {
                let (socket, _) = listener.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut input = BufReader::new(socket);
                let mut request = String::new();
                input.read_line(&mut request).unwrap();
                let mut headers = String::new();
                loop {
                    let mut line = String::new();
                    input.read_line(&mut line).unwrap();
                    if line == "\r\n" {
                        break;
                    }
                    assert!(!line.is_empty());
                    headers.push_str(&line.to_ascii_lowercase());
                }
                let length = headers
                    .lines()
                    .find_map(|line| {
                        line.strip_prefix("content-length:")?
                            .trim()
                            .parse::<usize>()
                            .ok()
                    })
                    .unwrap_or_default();
                let mut body = vec![0; length];
                input.read_exact(&mut body).unwrap();
                // DSM with CSRF protection checks the token header before it
                // parses the form body; a body-only token is rejected as 119.
                if step >= 2 && !headers.contains("x-syno-token: fixture-token\r\n") {
                    let body = json!({"success":false,"error":{"code":119}}).to_string();
                    write!(input.into_inner(), "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
                    continue;
                }
                if step == 5 {
                    assert!(headers.contains("cookie: id=fixture\r\n"));
                    let text = std::str::from_utf8(&body).unwrap();
                    assert!(text.contains("name=\"file\"; filename=\"uploaded.txt\""));
                    assert!(text.contains("uploaded contents"));
                    let body = json!({"success":true,"data":{}}).to_string();
                    write!(
                        input.into_inner(),
                        "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                        body.len()
                    )
                    .unwrap();
                    continue;
                }
                let form: std::collections::HashMap<_, _> = reqwest::Url::parse(&format!(
                    "http://fixture.test/?{}",
                    String::from_utf8(body).unwrap()
                ))
                .unwrap()
                .query_pairs()
                .into_owned()
                .collect();
                if step == 4 {
                    assert_eq!(form["method"], "download");
                    assert_eq!(form["path"], r#"["/Shared/a.txt"]"#);
                    assert!(headers.contains("cookie: id=fixture\r\n"));
                    let contents = "x".repeat(42);
                    write!(input.into_inner(), "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Disposition: attachment\r\nContent-Length: 42\r\n\r\n{contents}").unwrap();
                    continue;
                }
                let cookie = if step == 1 {
                    "Set-Cookie: id=fixture; Path=/\r\n"
                } else {
                    ""
                };
                let data = match step {
                    0 => {
                        assert!(request.starts_with("GET /webapi/query.cgi?"));
                        json!({
                            (AUTH): { "path": "auth.cgi", "minVersion": 3, "maxVersion": 7 },
                            (LIST): { "path": "entry.cgi", "minVersion": 2, "maxVersion": 2 },
                            "SYNO.FileStation.Download": { "path": "download.cgi", "minVersion": 2, "maxVersion": 2 },
                            "SYNO.FileStation.Upload": { "path": "upload.cgi", "minVersion": 2, "maxVersion": 2 }
                        })
                    }
                    1 => {
                        assert_eq!(form["method"], "login");
                        assert_eq!(form["passwd"], "sample password");
                        assert_eq!(form["otp_code"], "123456");
                        json!({ "sid": "fallback", "synotoken": "fixture-token" })
                    }
                    2 | 3 | 6 => {
                        assert!(headers.contains("cookie: id=fixture\r\n"));
                        assert_eq!(form["SynoToken"], "fixture-token");
                        match step {
                            2 => {
                                assert_eq!(form["method"], "list_share");
                                json!({ "shares": [{ "name": "Shared", "path": "/Shared" }], "total": 1 })
                            }
                            3 => {
                                assert_eq!(form["method"], "list");
                                assert_eq!(form["folder_path"], r#""/Shared""#);
                                json!({ "files": [{ "name": "a.txt", "path": "/Shared/a.txt", "additional": { "size": 42 } }], "total": 1 })
                            }
                            _ => {
                                assert_eq!(form["method"], "logout");
                                Value::Null
                            }
                        }
                    }
                    _ => unreachable!(),
                };
                let body = json!({"success": true, "data": data}).to_string();
                write!(input.into_inner(), "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n{cookie}\r\n{body}", body.len()).unwrap();
            }
        });

        tauri::async_runtime::block_on(async {
            // The fixture is loopback HTTP. The user-facing command validates
            // the HTTPS origin and constructs its own HTTPS-only client.
            let client = Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap();
            let session = NasSession::authenticate(
                client,
                origin,
                "NAS",
                "tester",
                &credentials::NasSecret {
                    password: "sample password".into(),
                    device_id: String::new(),
                },
                "123456",
                false,
            )
            .await
            .unwrap();
            let files = session.files("/Shared").await.unwrap();
            assert_eq!(files[0]["path"], "/Shared/a.txt");
            assert_eq!(files[0]["size"], 42);
            let state = snapshot(Some(&session), &Value::Null).to_string();
            for secret in ["sample password", "fixture-token", "fixture"] {
                assert!(!state.contains(secret));
            }
            let folder = tempfile::tempdir().unwrap();
            let root = folder.path().canonicalize().unwrap();
            let target = dunce::simplified(&root).join("a.txt");
            assert!(transfers::download_file(
                &session,
                &files[0],
                &target,
                false,
                None,
                |_, _, _| {}
            )
            .await
            .unwrap());
            assert_eq!(std::fs::read(&target).unwrap(), vec![b'x'; 42]);
            // No second HTTP request is made when a local destination already exists.
            assert!(!transfers::download_file(
                &session,
                &files[0],
                &target,
                false,
                None,
                |_, _, _| {}
            )
            .await
            .unwrap());
            let source = root.join("uploaded.txt");
            std::fs::write(&source, "uploaded contents").unwrap();
            session
                .upload_file(
                    "/Shared",
                    &source,
                    "uploaded.txt",
                    false,
                    &tauri::ipc::Channel::new(|_| Ok(())),
                    0,
                )
                .await
                .unwrap();
            session.logout().await.unwrap();
        });
        server.join().unwrap();
    }

    #[test]
    fn profile_login_replaces_edited_profile_and_migrates_workspace() {
        let mut data = json!({
            "profiles": [
                {"id": "first", "name": "소낙 클라우드", "url": "https://first.example.test", "user": "user", "provider": "synology", "pin": "", "saved": true},
                {"id": "second", "name": "VUZA 그룹", "url": "https://old.example.test", "user": "user", "provider": "synology", "pin": "", "saved": true}
            ],
            "workspaces": {
                "second": {"remote": "/Shared", "local": "/tmp/vuza"}
            },
            "activeProfile": "first"
        });
        apply_profile_login(&mut data, Some("second"), "second-new", "https://new.example.test", "synology", "VUZA 새 주소", "user", "", true).unwrap();
        assert_eq!(data["profiles"].as_array().unwrap().len(), 2);
        assert_eq!(data["profiles"][1]["id"], "second-new");
        assert_eq!(data["profiles"][1]["url"], "https://new.example.test");
        assert_eq!(data["profiles"][1]["name"], "VUZA 새 주소");
        assert_eq!(data["activeProfile"], "second-new");
        assert!(data["workspaces"].get("second").is_none());
        assert_eq!(data["workspaces"]["second-new"]["remote"], "/Shared");
        assert!(apply_profile_login(&mut data, Some("second-new"), "first", "https://first.example.test", "synology", "중복", "user", "", false).is_err());
        assert!(apply_profile_login(&mut data, Some("missing"), "third", "https://third.example.test", "synology", "없음", "user", "", false).is_err());
    }

    #[test]
    fn profile_remove_deletes_entry_workspace_and_updates_active_profile() {
        let mut data = json!({
            "profiles": [
                {"id": "first", "name": "소낙 클라우드"},
                {"id": "second", "name": "VUZA 그룹"}
            ],
            "workspaces": {"first": {"remote": "/A"}, "second": {"remote": "/B"}},
            "activeProfile": "first"
        });
        apply_profile_remove(&mut data, "first").unwrap();
        assert_eq!(data["profiles"].as_array().unwrap().len(), 1);
        assert_eq!(data["profiles"][0]["id"], "second");
        assert!(data["workspaces"].get("first").is_none());
        assert_eq!(data["activeProfile"], "second");
        assert!(apply_profile_remove(&mut data, "missing").is_err());
        apply_profile_remove(&mut data, "second").unwrap();
        assert!(data["profiles"].as_array().unwrap().is_empty());
        assert!(data["activeProfile"].is_null());
    }
}
