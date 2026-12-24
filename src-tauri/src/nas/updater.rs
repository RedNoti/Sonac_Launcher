//! Existing signed-update protocol implemented in Rust; install helpers use only
//! operating-system tools and retain the published MSI/application identity.
use super::*;
use base64::{engine::general_purpose::STANDARD,Engine};
use ed25519_dalek::{pkcs8::DecodePublicKey,Signature,VerifyingKey};
use sha2::{Digest,Sha256};
use tauri::{Manager,ipc::Channel};
use tauri_plugin_opener::OpenerExt;
use std::path::PathBuf;
use tokio::io::AsyncWriteExt;
const REPO:&str="RedNoti/Sonac_Launcher";
const KEY:&str=include_str!("../../../.github/update-public-key.pem");
#[derive(Default)]pub struct UpdateState{operation:Mutex<()>,pub(super) view:Mutex<Value>,available:Mutex<Option<(Value,String)>>,ready:Mutex<Option<Ready>>}
struct Ready{directory:tempfile::TempDir,file:PathBuf,record:Value,tag:String}
fn target()->Option<&'static str>{if cfg!(all(target_os="macos",target_arch="aarch64")){Some("mac-arm64")}else if cfg!(all(target_os="windows",target_arch="x86_64")){Some("win-x64")}else if cfg!(all(target_os="linux",target_arch="x86_64")){Some("linux-x64")}else{None}}
fn version(value:&str)->Option<Vec<u32>>{let parts=value.split('.').collect::<Vec<_>>();if !(3..=5).contains(&parts.len()){return None;}parts.into_iter().map(|part|{if part.is_empty()||part.len()>9||part.len()>1&&part.starts_with('0'){return None;}part.parse::<u32>().ok()}).collect()}
fn newer(left:&str,right:&str)->bool{let(Some(mut left),Some(mut right))=(version(left),version(right))else{return false;};let length=left.len().max(right.len());left.resize(length,0);right.resize(length,0);left>right}
fn verify(record:&Value,target:&str)->Result<()> {
    let value=record["version"].as_str().filter(|value|version(value).is_some()).ok_or("업데이트 버전을 확인하세요.")?;let suffix=match target{"mac-arm64"=>"-mac-arm64.dmg","win-x64"=>"-win-x64.msi","linux-x64"=>"-linux-x64.deb",_=>return Err("지원하지 않는 업데이트 대상입니다.".into())};
    if record["target"]!=target||record["filename"]!=format!("sonac_launcher-{value}{suffix}")||record["channel"]!="a"||record["size"].as_u64().is_none_or(|value|value==0||value>1024*1024*1024)||!record["sha256"].as_str().is_some_and(|hash|hash.len()==64&&hash.bytes().all(|b|b.is_ascii_digit()||(b'a'..=b'f').contains(&b))){return Err("업데이트 목록 정보를 확인할 수 없습니다.".into());}
    let bytes=json!({"version":record["version"],"target":record["target"],"filename":record["filename"],"size":record["size"],"sha256":record["sha256"],"channel":record["channel"]}).to_string();
    let signature=STANDARD.decode(record["signature"].as_str().ok_or("업데이트 서명이 없습니다.")?).map_err(|_|"업데이트 서명을 확인할 수 없습니다.")?;
    VerifyingKey::from_public_key_pem(KEY).map_err(|_|"업데이트 공개키를 읽을 수 없습니다.")?.verify_strict(bytes.as_bytes(),&Signature::from_slice(&signature).map_err(|_|"업데이트 서명을 확인할 수 없습니다.")?).map_err(|_|"업데이트 목록의 서명을 확인할 수 없습니다.".into())
}
async fn client()->Result<Client>{Client::builder().https_only(true).redirect(reqwest::redirect::Policy::none()).connect_timeout(Duration::from_secs(8)).timeout(Duration::from_secs(300)).build().map_err(network_error)}
async fn get(url:Url,accept:&str)->Result<Response>{
    let client=client().await?;let mut url=url;
    for _ in 0..5{
        let mut req=client.get(url.clone()).header("User-Agent","sonac-launcher").header("Accept",accept);
        #[cfg(test)]
        if url.host_str()==Some("api.github.com"){if let Ok(token)=std::env::var("GH_TOKEN"){if !token.is_empty(){req=req.bearer_auth(token);}}}
        let response=req.send().await.map_err(|_|"업데이트 서버에 연결할 수 없습니다.")?;
        if response.status().is_redirection(){let next=response.headers().get(header::LOCATION).and_then(|value|value.to_str().ok()).and_then(|value|url.join(value).ok()).ok_or("업데이트 다운로드 주소를 확인하세요.")?;if !["https://github.com","https://api.github.com","https://release-assets.githubusercontent.com","https://objects.githubusercontent.com"].contains(&next.origin().ascii_serialization().as_str())||!next.username().is_empty()||next.password().is_some(){return Err("업데이트 다운로드 경로를 확인할 수 없습니다.".into());}url=next;continue;}
        if !response.status().is_success(){return Err(format!("업데이트 요청에 실패했습니다. (HTTP {})",response.status().as_u16()));}
        return Ok(response);
    }
    Err("업데이트 다운로드 경로가 너무 많습니다.".into())
}
async fn json_response(mut response:Response,limit:usize)->Result<Value>{let mut bytes=Vec::new();while let Some(chunk)=response.chunk().await.map_err(|_|"업데이트 응답이 끊겼습니다.")?{if bytes.len()+chunk.len()>limit{return Err("업데이트 응답이 너무 큽니다.".into());}bytes.extend_from_slice(&chunk);}serde_json::from_slice(&bytes).map_err(|_|"업데이트 목록을 읽을 수 없습니다.".into())}
fn record_helper_launch(logs: &std::path::Path, message: &str) -> Result<()> {
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new().create(true).append(true)
        .open(logs.join("helper-launch.log")).map_err(|_| "업데이트 실행 로그를 만들 수 없습니다.")?;
    let time = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs();
    writeln!(file, "{time} {message}").and_then(|_| file.sync_all())
        .map_err(|_| "업데이트 실행 로그를 저장할 수 없습니다.".into())
}
async fn phase(app:&AppHandle,state:&NasState,value:Value){*state.updater.view.lock().await=value;server::publish(app).await;}
async fn find_offer(current: &str, target: &str) -> Result<Option<(Value, String)>> {
    let records=json_response(get(Url::parse(&format!("https://api.github.com/repos/{REPO}/releases?per_page=100")).map_err(|_|"업데이트 주소를 확인하세요.")?,"application/vnd.github+json").await?,4*1024*1024).await?;
    let mut releases=records.as_array().cloned().ok_or("릴리스 목록을 확인하세요.")?.into_iter().filter(|release|release["draft"]!=true&&release["prerelease"]!=true&&release["tag_name"].as_str().is_some_and(|tag|tag.starts_with('a')&&version(&tag[1..]).is_some())).collect::<Vec<_>>();releases.sort_by(|left,right|{let left=left["tag_name"].as_str().unwrap();let right=right["tag_name"].as_str().unwrap();if newer(&left[1..],&right[1..]){std::cmp::Ordering::Less}else if newer(&right[1..],&left[1..]){std::cmp::Ordering::Greater}else{std::cmp::Ordering::Equal}});
    let Some(release)=releases.first()else{return Err("공개된 업데이트를 찾을 수 없습니다.".into());};let tag=release["tag_name"].as_str().unwrap();if !newer(&tag[1..], current) { return Ok(None); }
    let manifest=format!("latest-{target}.json");let asset=release["assets"].as_array().and_then(|rows|rows.iter().find(|asset|asset["name"]==manifest)).ok_or("최신 릴리스의 업데이트 목록이 아직 준비되지 않았습니다.")?;
    if asset["state"] != "uploaded" { return Err("최신 릴리스의 업데이트 목록이 아직 준비되지 않았습니다.".into()); }
    let url = Url::parse(&format!("https://github.com/{REPO}/releases/download/{tag}/{manifest}"))
        .map_err(|_| "업데이트 주소를 확인하세요.")?;
    let record = json_response(get(url, "application/octet-stream").await?, 32768).await?;
    verify(&record, target)?;
    if record["version"]!=&tag[1..]{return Err("업데이트 태그와 목록 버전이 다릅니다.".into());}
    Ok(Some((record, tag.to_owned())))
}

async fn refresh(app: &AppHandle, state: &NasState) -> Result<()> {
    let Some(target) = target().filter(|_| !app.config().identifier.ends_with(".preview")) else {
        phase(app, state, json!({"phase":"unsupported"})).await;
        return Ok(());
    };
    phase(app, state, json!({"phase":"checking"})).await;
    let current = option_env!("SONAC_RELEASE_VERSION").unwrap_or(env!("CARGO_PKG_VERSION"));
    let Some((record, tag)) = find_offer(current, target).await? else {
        *state.updater.available.lock().await = None;
        *state.updater.ready.lock().await = None;
        phase(app, state, json!({"phase":"current"})).await;
        return Ok(());
    };
    let ready=state.updater.ready.lock().await.as_ref().is_some_and(|ready|ready.tag==tag&&ready.record["sha256"]==record["sha256"]);*state.updater.available.lock().await=Some((record.clone(), tag.clone()));phase(app,state,json!({"phase":if ready{"ready"}else{"available"},"version":record["version"],"tag":tag,"manual":target=="linux-x64"})).await;Ok(())
}
#[tauri::command]
pub async fn update_check(app:AppHandle,state:State<'_,NasState>)->Result<Value>{let _guard=state.updater.operation.lock().await;if let Err(error)=refresh(&app,&state).await{phase(&app,&state,json!({"phase":"error","message":error})).await;}super::nas_state(app,state.clone()).await}
#[tauri::command]
pub async fn update_install(app:AppHandle,state:State<'_,NasState>,confirmed:bool,updates:Channel<Value>)->Result<Value>{
    let _guard=state.updater.operation.try_lock().map_err(|_|"업데이트 작업이 진행 중입니다.")?;refresh(&app,&state).await?;let(record,tag)=state.updater.available.lock().await.clone().ok_or("설치할 업데이트가 없습니다.")?;let target=target().ok_or("지원하지 않는 업데이트 대상입니다.")?;
    if target=="linux-x64"{app.opener().open_url(format!("https://github.com/{REPO}/releases/tag/{tag}"),None::<&str>).map_err(|_|"릴리스 페이지를 열 수 없습니다.")?;return super::nas_state(app,state.clone()).await;}
    let prepared=state.updater.ready.lock().await.as_ref().is_some_and(|ready|ready.tag==tag&&ready.record["sha256"]==record["sha256"]);
    if !prepared{*state.updater.ready.lock().await=None;let directory=tempfile::Builder::new().prefix("sonac-update-").tempdir().map_err(|_|"업데이트 저장 폴더를 만들 수 없습니다.")?;let file=directory.path().join(record["filename"].as_str().unwrap());let url=Url::parse(&format!("https://github.com/{REPO}/releases/download/{tag}/{}",record["filename"].as_str().unwrap())).map_err(|_|"업데이트 주소를 확인하세요.")?;let mut response=get(url,"application/octet-stream").await?;let mut output=tokio::fs::OpenOptions::new().create_new(true).write(true).open(&file).await.map_err(|_|"업데이트 파일을 저장할 수 없습니다.")?;let mut received=0u64;let mut digest=Sha256::new();let total=record["size"].as_u64().unwrap();let mut last=std::time::Instant::now();
        while let Some(chunk)=response.chunk().await.map_err(|_|"업데이트 다운로드가 끊겼습니다.")?{received+=chunk.len()as u64;if received>total{return Err("업데이트 설치 파일 크기가 다릅니다.".into());}digest.update(&chunk);output.write_all(&chunk).await.map_err(|_|"업데이트 파일을 저장할 수 없습니다.")?;if last.elapsed()>=Duration::from_millis(200){let value=json!({"phase":"downloading","version":record["version"],"tag":tag,"percent":received*100/total});*state.updater.view.lock().await=value.clone();let _=updates.send(value);last=std::time::Instant::now();}}
        output.sync_all().await.map_err(|_|"업데이트 파일을 저장할 수 없습니다.")?;if received!=total||format!("{:x}",digest.finalize())!=record["sha256"].as_str().unwrap(){return Err("업데이트 설치 파일 검증에 실패했습니다.".into());}*state.updater.ready.lock().await=Some(Ready{directory,file,record:record.clone(),tag:tag.clone()});phase(&app,&state,json!({"phase":"ready","version":record["version"],"tag":tag})).await;
    }
    if !confirmed{return super::nas_state(app,state.clone()).await;}
    let _transfers=tokio::time::timeout(Duration::from_secs(20),state.transfers.lock()).await.map_err(|_|"파일 작업이 끝난 뒤 업데이트하세요.")?;
    let ready=state.updater.ready.lock().await.take().ok_or("업데이트를 먼저 내려받으세요.")?;
    use tokio::io::AsyncReadExt;
    let mut input=tokio::fs::File::open(&ready.file).await.map_err(|_|"업데이트 설치 파일을 읽을 수 없습니다.")?;let mut digest=Sha256::new();let mut buffer=vec![0u8;128*1024];loop{let count=input.read(&mut buffer).await.map_err(|_|"업데이트 설치 파일을 읽을 수 없습니다.")?;if count==0{break;}digest.update(&buffer[..count]);}if format!("{:x}",digest.finalize())!=record["sha256"].as_str().unwrap(){return Err("업데이트 설치 파일이 변경됐습니다.".into());}drop(input);
    let work=ready.directory.keep();let logs=app.path().app_config_dir().map_err(|e|e.to_string())?.join("update-logs");tokio::fs::create_dir_all(&logs).await.map_err(|_|"업데이트 로그 폴더를 만들 수 없습니다.")?;let executable=std::env::current_exe().map_err(|_|"앱 실행 위치를 확인할 수 없습니다.")?;
    #[cfg(target_os="macos")]
    let mut helper={use std::os::unix::process::CommandExt;let bundle=executable.ancestors().find(|path|path.extension().is_some_and(|ext|ext=="app")).ok_or("응용 프로그램 폴더에 설치한 앱에서 업데이트하세요.")?;let script=work.join("install.sh");tokio::fs::write(&script,crate::update_scripts::MAC).await.map_err(|_|"업데이트 도우미를 저장할 수 없습니다.")?;let mut command=std::process::Command::new("/bin/sh");command.arg(script).arg(std::process::id().to_string()).arg(&ready.file).arg(bundle).arg("1").arg(&work).arg(&logs).process_group(0);command};
    #[cfg(target_os="windows")]
    let mut helper={let script=work.join("install.ps1");tokio::fs::write(&script,crate::update_scripts::WINDOWS).await.map_err(|_|"업데이트 도우미를 저장할 수 없습니다.")?;use std::os::windows::process::CommandExt;let root=std::env::var_os("SystemRoot").unwrap_or("C:\\Windows".into());let mut command=std::process::Command::new(PathBuf::from(root).join("System32/WindowsPowerShell/v1.0/powershell.exe"));command.args(["-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass","-WindowStyle","Hidden","-File"]).arg(script).arg(std::process::id().to_string()).arg(&ready.file).arg("1").arg(&work).arg(&logs).arg(&tag).arg(&executable).creation_flags(crate::update_scripts::WINDOWS_CREATION_FLAGS);command};
    #[cfg(not(any(target_os="macos",target_os="windows")))]
    return Err("이 플랫폼은 설치 파일을 내려받아 설치하세요.".into());
    #[cfg(any(target_os="macos",target_os="windows"))]
    {
        helper.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::from(std::fs::File::create(logs.join("helper.log")).map_err(|_|"업데이트 로그를 만들 수 없습니다.")?)).stderr(std::process::Stdio::from(std::fs::File::create(logs.join("helper-error.log")).map_err(|_|"업데이트 로그를 만들 수 없습니다.")?));record_helper_launch(&logs, &format!("starting helper; parent={}; work={}", std::process::id(), work.display()))?;
        let mut child = helper.spawn().map_err(|error| {
            let _ = record_helper_launch(&logs, &format!("spawn failed: {error}"));
            format!("업데이트 도우미를 시작할 수 없습니다. ({error}) 로그 위치: {}", logs.display())
        })?;
        // If logging fails after launch, never leave a helper waiting to install.
        if let Err(error) = record_helper_launch(&logs, &format!("spawned helper pid={}", child.id())) {
            let _ = child.kill(); let _ = child.wait(); return Err(error);
        }
        let deadline=std::time::Instant::now()+Duration::from_secs(60);
        while !work.join("helper-ready").is_file() {
            let stopped = child.try_wait().map_err(|_| "업데이트 도우미를 확인할 수 없습니다.")?;
            if stopped.is_some() || std::time::Instant::now() >= deadline {
                // A slow helper must not install later after the UI has reported failure.
                let reason = if let Some(status) = stopped {
                    format!("업데이트 도우미가 준비 전에 종료됐습니다. (종료 코드: {})", status.code().map(|code| code.to_string()).unwrap_or_else(|| "알 수 없음".into()))
                } else {
                    let _ = child.kill();
                    let _ = child.wait();
                    "업데이트 도우미가 60초 안에 준비되지 않았습니다.".into()
                };
                let _ = record_helper_launch(&logs, &reason);
                return Err(format!("{reason} 로그 위치: {}", logs.display()));
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        if let Err(error) = record_helper_launch(&logs, "helper-ready received") {
            let _ = child.kill(); let _ = child.wait(); return Err(error);
        }
        if let Err(error)=server::prepare_update(&app,&state).await{let _=child.kill();let _=child.wait();let _=record_helper_launch(&logs, "server preparation failed; helper stopped");return Err(error);}state.ai.cancel().await;state.media.clear();app.exit(0);Ok(Value::Null)
    }
}
pub(crate) fn schedule(app:AppHandle){tauri::async_runtime::spawn(async move{tokio::time::sleep(Duration::from_secs(5)).await;loop{let state=app.state::<NasState>();if let Ok(_guard)=state.updater.operation.try_lock(){if let Err(error)=refresh(&app,&state).await {phase(&app,&state,json!({"phase":"error","message":error})).await;}}tokio::time::sleep(Duration::from_secs(3600)).await;}});}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires access to the public GitHub release"]
    fn public_release_manifests_match_the_existing_signing_key() {
        tauri::async_runtime::block_on(async {
            for platform in ["win-x64", "mac-arm64", "linux-x64"] {
                let (record, tag) = find_offer("0.5.0", platform).await.unwrap().unwrap();
                assert_eq!(record["target"], platform);
                assert_eq!(record["version"].as_str(), tag.strip_prefix('a'));
                assert!(find_offer(&tag[1..], platform).await.unwrap().is_none());
            }
        });
    }
}
