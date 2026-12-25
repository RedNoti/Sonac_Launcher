//! Bounded thumbnail reads, separate from the full-size media/player slots.
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use std::collections::HashMap;
use tokio::io::AsyncReadExt;

pub struct ThumbnailState {
    slots: tokio::sync::Semaphore,
    apis: Mutex<HashMap<String, (std::time::Instant, Option<Arc<Api>>)>>,
}
impl Default for ThumbnailState {
    fn default() -> Self { Self { slots: tokio::sync::Semaphore::new(3), apis: Mutex::new(HashMap::new()) } }
}
fn supported(name: &str) -> bool {
    matches!(name.rsplit('.').next().unwrap_or("").to_ascii_lowercase().as_str(),
        "png"|"jpg"|"jpeg"|"gif"|"webp"|"bmp"|"avif"|"ico"|"heic"|"heif"|"tif"|"tiff"|"psd"|
        "arw"|"cr2"|"cr3"|"nef"|"dng"|"raw"|"orf"|"rw2"|"raf"|
        "mp4"|"m4v"|"webm"|"mov"|"mkv"|"pdf"|"docx"|
        "txt"|"md"|"csv"|"tsv"|"log"|"json"|"xml"|"yaml"|"yml")
}
fn fallback(name: &str) -> Option<(&'static str, &'static str, usize)> {
    let extension=name.rsplit('.').next()?.to_ascii_lowercase();
    Some(match extension.as_str() {
        "png" => ("image","image/png",8*1024*1024),
        "jpg"|"jpeg" => ("image","image/jpeg",8*1024*1024),
        "gif" => ("image","image/gif",8*1024*1024),
        "webp" => ("image","image/webp",8*1024*1024),
        "bmp" => ("image","image/bmp",8*1024*1024),
        "avif" => ("image","image/avif",8*1024*1024),
        "ico" => ("image","image/x-icon",8*1024*1024),
        "pdf" => ("pdf","application/pdf",4*1024*1024),
        "docx" => ("word","application/octet-stream",2*1024*1024),
        "txt"|"md"|"csv"|"tsv"|"log"|"json"|"xml"|"yaml"|"yml" => ("text","text/plain",64*1024),
        _ => return None,
    })
}
fn raster(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") { Some("image/png") }
    else if bytes.starts_with(b"\xff\xd8\xff") { Some("image/jpeg") }
    else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") { Some("image/gif") }
    else if bytes.starts_with(b"RIFF") && bytes.get(8..12)==Some(b"WEBP") { Some("image/webp") }
    else { None }
}
fn payload(kind: &str, mime: &str, bytes: &[u8]) -> Value {
    json!({"kind":kind,"mime":mime,"data":STANDARD.encode(bytes)})
}
async fn read_response(mut response: reqwest::Response, limit: usize, prefix: bool) -> Result<Vec<u8>> {
    if !response.status().is_success() || (!prefix && response.content_length().is_some_and(|size| size>limit as u64)) {
        return Err("썸네일을 읽을 수 없습니다.".into());
    }
    let mut bytes=Vec::new();
    while let Some(chunk)=response.chunk().await.map_err(network_error)? {
        let remaining=limit.saturating_sub(bytes.len());
        if chunk.len()>remaining {
            if !prefix { return Err("썸네일 용량 제한을 초과했습니다.".into()); }
            bytes.extend_from_slice(&chunk[..remaining]);break;
        }
        bytes.extend_from_slice(&chunk);
        if prefix && bytes.len()==limit { break; }
    }
    Ok(bytes)
}
async fn thumb_api(state: &ThumbnailState, session: &NasSession) -> Option<Arc<Api>> {
    let mut cache=state.apis.lock().await;
    let id=session.id();
    if let Some((at,api))=cache.get(&id) { if at.elapsed()<Duration::from_secs(60) { return api.clone(); } }
    let api=files::discover(session,"SYNO.FileStation.Thumb").await.ok().map(Arc::new);
    if cache.len()>=8 { cache.clear(); }
    cache.insert(id,(std::time::Instant::now(),api.clone()));api
}
async fn load(app: &AppHandle, state: &State<'_, NasState>, source: &str, folder: &str, item: &str) -> Result<Value> {
    if !matches!(source,"remote"|"local") || !valid_folder(folder) || !valid_folder(item) || item=="/"
        || item.rsplit_once('/').map(|(parent,_)| if parent.is_empty(){"/"}else{parent})!=Some(folder) {
        return Err("썸네일 파일 위치를 확인하세요.".into());
    }
    let name=item.rsplit('/').next().unwrap_or("");
    if ["sonac-launcher.config.json",".sonac-files.json"].iter().any(|protected|name.eq_ignore_ascii_case(protected)) || !supported(name) { return Ok(Value::Null); }
    let mut local=None;
    if source=="remote" {
        let session=connection(state).await?;
        if session.provider=="synology" {
            if let Some(api)=thumb_api(&state.thumbnails,&session).await {
                let path=json!(item).to_string();
                let mut fields=vec![("api",api.name),("version",api.version.as_str()),("method","get"),("path",path.as_str()),("size","medium"),("rotate","0")];
                if let Some(token)=session.token.as_deref(){fields.push(("SynoToken",token));}
                let request=session.authenticated_request(session.client.get(api.url.clone()).query(&fields)).timeout(Duration::from_secs(6));
                if let Ok(response)=request.send().await {
                    if let Ok(bytes)=read_response(response,2*1024*1024,false).await {
                        if let Some(mime)=raster(&bytes) { return Ok(payload("image",mime,&bytes)); }
                    }
                }
            }
        }
    } else {
        let (_,path)=media::entry(app,(*state).clone(),source,folder,item).await?;
        local=path;
    }
    let Some((kind,mime,limit))=fallback(name) else { return Ok(Value::Null); };
    let bytes=if let Some(path)=local {
        let file=tokio::fs::File::open(path).await.map_err(|_|"파일을 읽을 수 없습니다.")?;
        let mut bytes=Vec::new();file.take(if kind=="text"{limit}else{limit+1} as u64).read_to_end(&mut bytes).await.map_err(|_|"파일을 읽을 수 없습니다.")?;
        if bytes.len()>limit{return Ok(Value::Null);}bytes
    } else {
        read_response(connection(state).await?.file_response(item).await?,limit,kind=="text").await?
    };
    if bytes.is_empty(){return Ok(Value::Null);}
    // Never interpret an HTML login/error page as an image or document thumbnail.
    if kind=="pdf" && !bytes.starts_with(b"%PDF-") {return Ok(Value::Null);}
    if kind=="word" && !bytes.starts_with(b"PK\x03\x04") {return Ok(Value::Null);}
    Ok(payload(kind,mime,&bytes))
}
#[tauri::command]
pub async fn nas_thumbnail(app: AppHandle,state: State<'_,NasState>,source:String,folder:String,item:String)->Result<Value>{
    let _slot=state.thumbnails.slots.acquire().await.map_err(|_|"썸네일 처리가 취소됐습니다.")?;
    tokio::time::timeout(Duration::from_secs(15),load(&app,&state,&source,&folder,&item)).await.map_err(|_|"썸네일 준비 시간이 초과됐습니다.".to_owned())?
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_passive_visual_formats_are_requested_and_original_reads_are_bounded() {
        assert!(supported("PHOTO.JPG"));assert!(supported("report.PDF"));assert!(supported("design.psd"));
        assert!(!supported("page.html"));assert!(!supported("active.svg"));assert!(!supported("app.exe"));assert!(!supported("archive.zip"));
        assert!(fallback("movie.mp4").is_none());assert_eq!(fallback("photo.png").unwrap().2,8*1024*1024);
        assert_eq!(fallback("notes.txt").unwrap().2,64*1024);
    }
    #[test]
    fn server_errors_and_active_content_never_become_image_previews() {
        assert_eq!(raster(b"{\"success\":false}"),None);assert_eq!(raster(b"<svg onload='alert(1)'/>"),None);
        assert_eq!(raster(b"\x89PNG\r\n\x1a\n..."),Some("image/png"));
        assert_eq!(raster(b"\xff\xd8\xff..."),Some("image/jpeg"));
    }
}
