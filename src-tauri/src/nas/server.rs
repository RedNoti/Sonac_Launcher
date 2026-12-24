//! Release deployment/process supervision in Rust. Deployed applications keep
//! their own runtimes (Node/Python); the launcher itself does not use a sidecar.
use super::*;
use std::{collections::HashMap,path::{Path,PathBuf},sync::atomic::AtomicU32};
use tauri::{Emitter,Manager,ipc::Channel};
use tauri_plugin_opener::OpenerExt;
use tokio::io::{AsyncReadExt,AsyncWriteExt};
use sha2::{Digest,Sha256};
#[derive(Default)]
pub struct ServerState{runtimes:std::sync::Mutex<HashMap<String,Arc<Runtime>>>,pub(super) operation:Mutex<()>}
#[derive(Default)]
struct Runtime{child:Mutex<Option<tokio::process::Child>>,pid:AtomicU32,log:std::sync::Mutex<String>,phase:std::sync::Mutex<String>,busy:AtomicBool}
impl Runtime{
    fn phase(&self,value:&str){if let Ok(mut phase)=self.phase.lock(){*phase=value.into();}}
    fn log(&self,value:&str){if let Ok(mut log)=self.log.lock(){log.push_str(value);if log.len()>256*1024{let mut start=log.len()-256*1024;while !log.is_char_boundary(start){start+=1;}log.drain(..start);}}}
}
struct Project{uid:String,id:String,file:Value,root:PathBuf,data:PathBuf,runtime:Arc<Runtime>}
fn root(app:&AppHandle,session:&auth::Session)->Result<PathBuf>{
    let binding=json!(["server-monitoring",json!(["launcher-firebase",session.project_id]).to_string(),session.uid]).to_string();
    let id=format!("{:x}",Sha256::digest(binding));
    let destination=app.path().app_config_dir().map_err(|e|e.to_string())?.join("server-deployments").join(&id);
    let legacy=app.path().config_dir().map_err(|e|e.to_string())?.join("sonac launcher/server-deployments").join(id);
    Ok(if !destination.exists()&&legacy.is_dir(){legacy}else{destination})
}
fn version(file:&Value)->Result<&str>{let version=file["deployment"]["version"].as_str().ok_or("ZIP을 먼저 배포하세요.")?;uuid::Uuid::parse_str(version).map_err(|_|"배포 버전 경로를 확인하세요.")?;Ok(version)}
async fn project(app:&AppHandle,state:&NasState,id:&str)->Result<Project>{
    uuid::Uuid::parse_str(id).map_err(|_|"배포 프로젝트를 선택하세요.")?;let session=auth::token(app,state).await?;let data=app_settings(app,state).await?;let file=data["serverFiles"][&session.uid].as_array().and_then(|rows|rows.iter().find(|row|row["id"]==id)).cloned().ok_or("연결한 배포 파일을 찾을 수 없습니다.")?;
    let root=root(app,&session)?.join(id);let key=format!("{}:{id}",session.uid);let runtime=state.server.runtimes.lock().map_err(|_|"서버 상태를 읽을 수 없습니다.")?.entry(key).or_default().clone();Ok(Project{uid:session.uid,id:id.into(),data:root.join("data"),root,file,runtime})
}
fn source(value:&str)->Result<(Url,String)>{
    let url=Url::parse(value).map_err(|_|"GitHub 릴리스 주소를 입력하세요.")?;let parts=url.path_segments().map(|parts|parts.filter(|s|!s.is_empty()).collect::<Vec<_>>()).unwrap_or_default();
    if url.origin().ascii_serialization()!="https://github.com"||!url.username().is_empty()||url.password().is_some()||url.query().is_some()||url.fragment().is_some()||parts.len()<3||parts[2]!="releases"||parts.iter().any(|part|*part==".."||*part==".")||!parts[..2].iter().all(|part|!part.is_empty()&&part.bytes().all(|b|b.is_ascii_alphanumeric()||b"_.-".contains(&b))){return Err("GitHub 릴리스 목록·태그·다운로드 주소를 입력하세요.".into());}
    let repo=format!("{}/{}",parts[0],parts[1]);Ok((url,repo))
}
async fn github_token(app:&AppHandle,state:&NasState,uid:&str)->Result<Option<String>>{let data=app_settings(app,state).await?;let Some(id)=data["serverGitHub"][uid]["credentialId"].as_str()else{return Ok(None);};credentials::account_read(id)}
fn client()->Result<Client>{Client::builder().redirect(reqwest::redirect::Policy::none()).https_only(true).connect_timeout(Duration::from_secs(8)).timeout(Duration::from_secs(300)).build().map_err(network_error)}
async fn response_bytes(mut response:Response,limit:usize)->Result<Vec<u8>>{if !response.status().is_success(){return Err(format!("GitHub 요청에 실패했습니다. (HTTP {})",response.status().as_u16()));}let mut bytes=Vec::new();while let Some(chunk)=response.chunk().await.map_err(|_|"GitHub 응답 연결이 끊겼습니다.")?{if bytes.len()+chunk.len()>limit{return Err("GitHub 응답 크기가 한도를 초과했습니다.".into());}bytes.extend_from_slice(&chunk);}Ok(bytes)}
async fn api(path:&str,token:Option<&str>)->Result<Value>{let mut request=client()?.get(format!("https://api.github.com{path}")).header("Accept","application/vnd.github+json").header("User-Agent","sonac-launcher").header("X-GitHub-Api-Version","2022-11-28");if let Some(token)=token{request=request.bearer_auth(token);}let bytes=response_bytes(request.send().await.map_err(|_|"GitHub에 연결할 수 없습니다.")?,4*1024*1024).await?;serde_json::from_slice(&bytes).map_err(|_|"GitHub 응답 형식을 확인하세요.".into())}
async fn assets(file:&Value,token:Option<&str>)->Result<Vec<Value>>{
    let(url,repo)=source(file["url"].as_str().ok_or("릴리스 주소를 확인하세요.")?)?;let parts=url.path_segments().unwrap().filter(|part|!part.is_empty()).collect::<Vec<_>>();
    let endpoint=if parts.get(3)==Some(&"latest"){format!("/repos/{repo}/releases/latest")}else if [Some(&"tag"),Some(&"download")].contains(&parts.get(3)){let tag=parts.get(4).ok_or("릴리스 태그를 확인하세요.")?;format!("/repos/{repo}/releases/tags/{tag}")}else{format!("/repos/{repo}/releases?per_page=30")};
    let value=api(&endpoint,token).await?;let releases=value.as_array().cloned().unwrap_or_else(||vec![value]);let mut result=Vec::new();let direct=if parts.get(3)==Some(&"download"){parts.get(5).copied()}else if parts.get(4)==Some(&"download"){parts.get(5).copied()}else{None};
    for release in releases{if release["draft"]==true{continue;}if let Some(rows)=release["assets"].as_array(){for row in rows{let Some(name)=row["name"].as_str().filter(|name|name.to_lowercase().ends_with(".zip")&&direct.is_none_or(|direct|*name==direct))else{continue;};let Some(id)=row["id"].as_u64()else{continue;};if row["state"]!="uploaded"{continue;}result.push(json!({"id":id,"name":name,"size":row["size"],"tag":release["tag_name"],"digest":row["digest"],"url":format!("https://api.github.com/repos/{repo}/releases/assets/{id}")}));}}}
    if result.is_empty(){return Err("GitHub 릴리스 Assets에 배포용 ZIP을 올려주세요.".into());}Ok(result)
}
async fn download(asset:&Value,token:Option<&str>)->Result<Vec<u8>>{
    let size=asset["size"].as_u64().filter(|size|*size>0&&*size<=128*1024*1024).ok_or("배포 ZIP은 128 MiB 이하로 올려주세요.")?;let mut url=Url::parse(asset["url"].as_str().ok_or("배포 ZIP 주소를 확인하세요.")?).map_err(|_|"배포 ZIP 주소를 확인하세요.")?;
    for _ in 0..4{let mut request=client()?.get(url.clone()).header("User-Agent","sonac-launcher").header("Accept","application/octet-stream");if url.origin().ascii_serialization()=="https://api.github.com"{if let Some(token)=token{request=request.bearer_auth(token);}}
        let response=request.send().await.map_err(|_|"배포 ZIP에 연결할 수 없습니다.")?;if response.status().is_redirection(){let next=response.headers().get(header::LOCATION).and_then(|s|s.to_str().ok()).and_then(|s|url.join(s).ok()).ok_or("배포 다운로드 주소를 확인하세요.")?;if !["https://release-assets.githubusercontent.com","https://objects.githubusercontent.com"].contains(&next.origin().ascii_serialization().as_str())||!next.username().is_empty()||next.password().is_some(){return Err("GitHub 다운로드 주소를 확인할 수 없습니다.".into());}url=next;continue;}
        let bytes=response_bytes(response,size as usize).await?;if bytes.len()as u64!=size||asset["digest"].as_str().is_some_and(|digest|digest!=format!("sha256:{:x}",Sha256::digest(&bytes))){return Err("배포 ZIP의 크기 또는 해시가 다릅니다.".into());}return Ok(bytes);
    }Err("GitHub 다운로드 리디렉션이 너무 많습니다.".into())
}
pub(super) fn extract(bytes:&[u8],directory:&Path)->Result<()>{
    use std::io::{Cursor,Read,Write};let mut zip=zip::ZipArchive::new(Cursor::new(bytes)).map_err(|_|"배포 ZIP 형식을 확인하세요.")?;if zip.len()>20000{return Err("배포 ZIP 항목이 너무 많습니다.".into());}let mut total=0u64;let mut seen=std::collections::HashSet::new();
    for index in 0..zip.len(){let mut file=zip.by_index(index).map_err(|_|"배포 ZIP 항목을 읽을 수 없습니다.")?;let path=file.enclosed_name().ok_or("배포 ZIP 경로가 잘못됐습니다.")?;if file.name().contains('\\')||file.unix_mode().is_some_and(|mode|mode&0o170000==0o120000){return Err("ZIP의 링크나 잘못된 경로는 풀 수 없습니다.".into());}
        for part in path.components(){if let std::path::Component::Normal(part)=part{super::transfers::local_name(part.to_str().ok_or("배포 파일 이름을 확인하세요.")?)?;}}
        let normalized=path.to_string_lossy().to_lowercase();if !seen.insert(normalized){return Err("ZIP에 중복 경로가 있습니다.".into());}total=total.checked_add(file.size()).ok_or("배포 ZIP 크기를 확인하세요.")?;if total>384*1024*1024{return Err("압축 해제 크기가 384 MiB를 초과했습니다.".into());}
        let target=directory.join(path);if file.is_dir(){std::fs::create_dir_all(target).map_err(|_|"배포 폴더를 만들 수 없습니다.")?;continue;}std::fs::create_dir_all(target.parent().unwrap()).map_err(|_|"배포 폴더를 만들 수 없습니다.")?;
        let mut output=std::fs::OpenOptions::new().create_new(true).write(true).open(&target).map_err(|_|"배포 파일을 만들 수 없습니다.")?;let copied=std::io::copy(&mut file.by_ref().take(384*1024*1024+1),&mut output).map_err(|_|"배포 파일을 저장할 수 없습니다.")?;if copied!=file.size(){return Err("배포 파일 크기가 다릅니다.".into());}output.flush().map_err(|_|"배포 파일을 저장할 수 없습니다.")?;
        #[cfg(unix)]{use std::os::unix::fs::PermissionsExt;std::fs::set_permissions(&target,std::fs::Permissions::from_mode(file.unix_mode().unwrap_or(0o600)&0o777)).map_err(|_|"배포 파일 권한을 설정할 수 없습니다.")?;}
    }Ok(())
}
async fn deployment_folder(directory:&Path)->Result<PathBuf>{
    let mut current=directory.to_path_buf();for _ in 0..6{let mut entries=tokio::fs::read_dir(&current).await.map_err(|_|"배포 폴더가 없습니다.")?;let mut files=false;let mut folders=Vec::new();while let Some(entry)=entries.next_entry().await.map_err(|_|"배포 폴더를 읽을 수 없습니다.")?{let name=entry.file_name();if name=="__MACOSX"||name==".DS_Store"{continue;}let kind=entry.file_type().await.map_err(|_|"배포 파일을 확인하세요.")?;if kind.is_file(){files=true;}else if kind.is_dir(){folders.push(entry.path());}else{return Err("배포 폴더의 링크는 실행할 수 없습니다.".into());}}if files||folders.len()!=1{return Ok(current);}current=folders.remove(0);}Err("배포 폴더가 너무 깊습니다.".into())
}
async fn environment(cwd:&Path,release:&Path,data:&Path)->Result<HashMap<String,String>>{
    let mut env=std::env::vars().filter(|(key,_)|{let key=key.to_ascii_uppercase();!["SONAC_","ELECTRON_","CODEX_"].iter().any(|prefix|key.starts_with(prefix))&&!matches!(key.as_str(),"NODE_OPTIONS"|"NODE_PATH")}).collect::<HashMap<_,_>>();let mut origins=HashMap::<String,PathBuf>::new();let mut visited=std::collections::HashSet::new();
    for folder in [release,cwd,data]{if !visited.insert(folder){continue;}for name in [".env.local",".env"]{let path=folder.join(name);let bytes=match tokio::fs::read(path).await{Ok(bytes)if bytes.len()<=1024*1024=>bytes,Ok(_)=>return Err("서버 환경 설정이 너무 큽니다.".into()),Err(error)if error.kind()==std::io::ErrorKind::NotFound=>continue,Err(_)=>return Err("서버 환경 설정을 읽을 수 없습니다.".into())};for pair in dotenvy::from_read_iter(bytes.as_slice()){let(key,value)=pair.map_err(|_|"서버 환경 설정 형식을 확인하세요.")?;origins.insert(key.clone(),folder.to_path_buf());env.insert(key,value);}}}
    for key in ["SSL_KEYFILE","SSL_CERTFILE","SSL_CA_CERTFILE"]{let Some(value)=env.get(key).cloned().filter(|s|!s.is_empty())else{continue;};let portable=value.replace(['\\','/'],std::path::MAIN_SEPARATOR_STR);let file=PathBuf::from(&portable);let mut selected=None;
        for folder in [origins.get(key).map(PathBuf::as_path).unwrap_or(cwd),cwd,release]{let candidate=if file.is_absolute(){file.clone()}else{folder.join(&file)};if tokio::fs::metadata(&candidate).await.is_ok_and(|info|info.is_file()){selected=Some(candidate);break;}}
        if selected.is_none(){let mut pending=vec![release.to_path_buf()];let mut scanned=0;let mut matches=Vec::new();while let Some(folder)=pending.pop(){let mut rows=tokio::fs::read_dir(folder).await.map_err(|_|"SSL 파일 경로를 확인하세요.")?;while let Some(row)=rows.next_entry().await.map_err(|_|"SSL 파일 경로를 확인하세요.")?{scanned+=1;if scanned>20000{return Err("SSL 파일 검색 항목이 너무 많습니다.".into());}let kind=row.file_type().await.map_err(|_|"SSL 파일을 확인하세요.")?;if kind.is_dir()&&!["node_modules",".git",".venv","venv"].contains(&row.file_name().to_string_lossy().as_ref()){pending.push(row.path());}else if kind.is_file()&&row.file_name()==file.file_name().unwrap_or_default(){matches.push(row.path());}}}if matches.len()>1{return Err(format!("{key} 파일이 여러 개입니다. 정확한 상대 경로를 지정하세요."));}selected=matches.pop();}
        env.insert(key.into(),dunce::canonicalize(selected.ok_or_else(||format!("{key} 파일이 없습니다. 서버 환경 설정 경로를 확인하세요."))?).map_err(|_|"SSL 파일 경로를 확인하세요.")?.to_string_lossy().into());
    }env.insert("SONAC_DATA_DIR".into(),data.to_string_lossy().into());Ok(env)
}
async fn run_process(app:&AppHandle,project:&Project,release:&Path)->Result<()>{
    let cwd=deployment_folder(release).await?;tokio::fs::create_dir_all(&project.data).await.map_err(|_|"서버 데이터 폴더를 만들 수 없습니다.")?;
    let exists=|name:&str|cwd.join(name).is_file();let windows=cfg!(target_os="windows");let shell=if windows{std::env::var("COMSPEC").unwrap_or_else(|_|"C:\\Windows\\System32\\cmd.exe".into())}else{"/bin/sh".into()};let mut command;
    if exists(if windows{"start.cmd"}else{"start.sh"}){command=tokio::process::Command::new(&shell);if windows{command.args(["/d","/c","start.cmd"]);}else{command.arg("start.sh");}}
    else if exists("package.json")&&tokio::fs::read(cwd.join("package.json")).await.ok().and_then(|bytes|serde_json::from_slice::<Value>(&bytes).ok()).is_some_and(|value|value["scripts"]["start"].as_str().is_some_and(|s|!s.trim().is_empty())){command=tokio::process::Command::new(if windows{&shell}else{"npm"});if windows{command.args(["/d","/c","npm.cmd","start"]);}else{command.arg("start");}}
    else if let Some(entry)=["server.cjs","server.js","server.mjs"].iter().find(|name|exists(name)){command=tokio::process::Command::new("node");command.arg(entry);}
    else if exists("main.py"){
        let local=if windows{cwd.join(".venv/Scripts/python.exe")}else{cwd.join(".venv/bin/python")};let alt=if windows{cwd.join("venv/Scripts/python.exe")}else{cwd.join("venv/bin/python")};let executable=if local.is_file(){local}else if alt.is_file(){alt}else{PathBuf::from(if windows{"python"}else{"python3"})};command=tokio::process::Command::new(executable);command.arg("main.py");
    }else{return Err("ZIP에 시작 스크립트, package.json의 start, server.js/server.cjs/server.mjs 또는 main.py를 넣어주세요.".into());}
    command.current_dir(&cwd).env_clear().envs(environment(&cwd,release,&project.data).await?).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).kill_on_drop(true);
    #[cfg(unix)]{use std::os::unix::process::CommandExt;command.as_std_mut().process_group(0);}
    #[cfg(target_os="windows")]command.creation_flags(0x08000200);
    let mut child=command.spawn().map_err(|_|"서버 실행 파일을 찾을 수 없습니다. Node/Python 또는 시작 스크립트 설정을 확인하세요.")?;let pid=child.id().ok_or("서버 프로세스 ID를 확인할 수 없습니다.")?;project.runtime.pid.store(pid,Ordering::Release);project.runtime.log("\n[런처] 프로세스 시작\n");project.runtime.phase("running");
    if let Some(stdout)=child.stdout.take(){read_log(stdout,project.runtime.clone());}if let Some(stderr)=child.stderr.take(){read_log(stderr,project.runtime.clone());}*project.runtime.child.lock().await=Some(child);
    let runtime=project.runtime.clone();let app=app.clone();tauri::async_runtime::spawn(async move{loop{tokio::time::sleep(Duration::from_millis(500)).await;let mut guard=runtime.child.lock().await;let Some(child)=guard.as_mut()else{break;};match child.try_wait(){Ok(Some(status))=>{runtime.log(&format!("\n[런처] 프로세스 종료 ({})\n",status.code().unwrap_or(1)));runtime.phase(if status.success(){"stopped"}else{"failed"});runtime.pid.store(0,Ordering::Release);*guard=None;drop(guard);publish(&app).await;break;},Ok(None)=>{},Err(_)=>{runtime.phase("failed");break;}}}});Ok(())
}
fn read_log(mut reader:impl tokio::io::AsyncRead+Unpin+Send+'static,runtime:Arc<Runtime>){tauri::async_runtime::spawn(async move{let mut buffer=[0u8;4096];let mut pending=Vec::new();loop{let count=match reader.read(&mut buffer).await{Ok(0)|Err(_)=>break,Ok(count)=>count};pending.extend_from_slice(&buffer[..count]);let length=match std::str::from_utf8(&pending){Ok(_)=>pending.len(),Err(error)if error.error_len().is_none()=>error.valid_up_to(),Err(_)=>pending.len()};let text=String::from_utf8_lossy(&pending[..length]);let text=text.chars().filter(|c|!c.is_control()||['\n','\r','\t'].contains(c)).collect::<String>();runtime.log(&text);pending.drain(..length);}});}
async fn stop(runtime:&Runtime)->Result<()>{
    let mut guard=runtime.child.lock().await;let Some(child)=guard.as_mut()else{runtime.phase("stopped");return Ok(());};let pid=runtime.pid.load(Ordering::Acquire);
    #[cfg(unix)]unsafe{if pid>0{libc::kill(-(pid as i32),libc::SIGTERM);}}
    #[cfg(target_os="windows")]{let mut command=tokio::process::Command::new("taskkill.exe");command.args(["/PID",&pid.to_string(),"/T","/F"]).creation_flags(0x08000000).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());let _=command.status().await;}
    if tokio::time::timeout(Duration::from_secs(10),child.wait()).await.is_err(){
        #[cfg(unix)]unsafe{if pid>0{libc::kill(-(pid as i32),libc::SIGKILL);}}
        let _=child.kill().await;
    }*guard=None;runtime.pid.store(0,Ordering::Release);runtime.phase("stopped");Ok(())
}
pub(super) async fn publish(app:&AppHandle){if let Ok(value)=super::nas_state(app.clone(),app.state::<NasState>()).await{let _=app.emit("launcher-state",value);}}
pub(super) async fn enrich(app:&AppHandle,state:&NasState,value:&mut Value)->Result<()>{
    let session=state.auth.current.lock().await.clone();let Some(session)=session else{return Ok(());};if !value["serverUpdaterAccount"].is_object(){return Ok(());}
    let data=app_settings(app,state).await?;let runtimes=state.server.runtimes.lock().map_err(|_|"서버 상태를 읽을 수 없습니다.")?;
    let files=data["serverFiles"][&session.uid].as_array().cloned().unwrap_or_default().into_iter().map(|file|{let runtime=file["id"].as_str().and_then(|id|runtimes.get(&format!("{}:{id}",session.uid)));json!({"id":file["id"],"name":file["name"],"url":file["url"],"installed":file["deployment"]["tag"],"updatedAt":file["deployment"]["updatedAt"],"updating":runtime.is_some_and(|runtime|runtime.busy.load(Ordering::Acquire)),"phase":runtime.and_then(|runtime|runtime.phase.lock().ok().map(|value|value.clone())).filter(|value|!value.is_empty()).unwrap_or_else(||if file["deployment"].is_object(){"stopped"}else{"new"}.into())})}).collect::<Vec<_>>();value["serverUpdaterAccount"]["files"]=json!(files);value["serverUpdaterAccount"]["githubLogin"]=data["serverGitHub"][&session.uid]["login"].clone();drop(runtimes);
    value["serverUpdaterAccount"]["monitoring"]=super::monitor::public(&data,&session.uid,state);Ok(())
}
#[tauri::command]
pub async fn server_action(app:AppHandle,state:State<'_,NasState>,action:String,input:Value,updates:Channel<Value>)->Result<Value>{
    let session=auth::token(&app,&state).await?;let uid=session.uid.clone();
    if ["add","githubConnect","githubDisconnect","githubRepos"].contains(&action.as_str()){
        let _guard=state.server.operation.lock().await;let mut data=app_settings(&app,&state).await?;if !data["serverFiles"].is_object(){data["serverFiles"]=json!({});}if !data["serverFiles"][&uid].is_array(){data["serverFiles"][&uid]=json!([]);}
        match action.as_str(){
            "add"=>{let name=input["name"].as_str().map(str::trim).filter(|name|!name.is_empty()&&name.chars().count()<=80).ok_or("파일 이름은 80자 이내로 입력하세요.")?;let url=input["url"].as_str().ok_or("GitHub 릴리스 주소를 입력하세요.")?;source(url)?;let rows=data["serverFiles"][&uid].as_array_mut().unwrap();if rows.len()>=100||rows.iter().any(|row|row["url"]==url){return Err("이미 연결했거나 프로젝트 수가 한도를 초과했습니다.".into());}rows.push(json!({"id":uuid::Uuid::new_v4().to_string(),"name":name,"url":url}));},
            "githubConnect"=>{let token=input.as_str().map(str::trim).filter(|token|(16..=512).contains(&token.len())&&token.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'_'||b==b'-')).ok_or("GitHub 개인 액세스 토큰을 입력하세요.")?;let user=api("/user",Some(token)).await?;let login=user["login"].as_str().ok_or("GitHub 계정을 확인할 수 없습니다.")?;let key=format!("server-github:{uid}:{}",uuid::Uuid::new_v4());credentials::account_store(&key,token)?;if !data["serverGitHub"].is_object(){data["serverGitHub"]=json!({});}let old=data["serverGitHub"][&uid]["credentialId"].as_str().map(str::to_owned);data["serverGitHub"][&uid]=json!({"login":login,"credentialId":key});if let Err(error)=settings::write(&app,&data){let _=credentials::account_remove(&key);return Err(error);}if let Some(old)=old{let _=credentials::account_remove(&old);}},
            "githubDisconnect"=>{if let Some(key)=data["serverGitHub"][&uid]["credentialId"].as_str(){credentials::account_remove(key)?;}if let Some(accounts)=data["serverGitHub"].as_object_mut(){accounts.remove(&uid);}},
            "githubRepos"=>{let token=github_token(&app,&state,&uid).await?.ok_or("GitHub 계정을 먼저 연결하세요.")?;let mut result=Vec::new();for page in 1..=100{let rows=api(&format!("/user/repos?affiliation=owner,collaborator,organization_member&sort=full_name&per_page=100&page={page}"),Some(&token)).await?;let rows=rows.as_array().ok_or("저장소 목록을 확인하세요.")?;for row in rows{result.push(json!({"name":row["full_name"],"branch":row["default_branch"],"private":row["private"]}));}if rows.len()<100{break;}}return Ok(json!(result));},_=>{}
        }settings::write(&app,&data)?;*state.settings.lock().await=Some(data);drop(_guard);publish(&app).await;return Ok(Value::Null);
    }
    let id=input["id"].as_str().ok_or("배포 프로젝트를 선택하세요.")?;let project=project(&app,&state,id).await?;
    if action=="logs"{return Ok(json!(project.runtime.log.lock().map_err(|_|"서버 로그를 읽을 수 없습니다.")?.clone()));}
    if action=="assets"{let token=github_token(&app,&state,&uid).await?;return Ok(json!(assets(&project.file,token.as_deref()).await?.into_iter().map(|mut row|{row.as_object_mut().unwrap().remove("url");row.as_object_mut().unwrap().remove("digest");row}).collect::<Vec<_>>()));}
    if action=="open"{let(url,_)=source(project.file["url"].as_str().unwrap_or_default())?;return app.opener().open_url(url.as_str(),None::<&str>).map(|_|Value::Null).map_err(|_|"브라우저를 열 수 없습니다.".into());}
    if project.runtime.busy.swap(true,Ordering::AcqRel){return Err("진행 중인 서버 작업이 끝난 뒤 다시 시도하세요.".into());}
    struct Busy(Arc<Runtime>);impl Drop for Busy{fn drop(&mut self){self.0.busy.store(false,Ordering::Release);}}let busy=Busy(project.runtime.clone());
    let result:Result<Value>=async{match action.as_str(){
        "run"=>{if project.runtime.pid.load(Ordering::Acquire)>0{return Err("서버가 이미 실행 중입니다.".into());}project.runtime.phase("starting");publish(&app).await;run_process(&app,&project,&project.root.join(version(&project.file)?)).await?;Ok(Value::Null)},
        "stop"=>{project.runtime.phase("stopping");stop(&project.runtime).await?;Ok(Value::Null)},
        "remove"=>{if project.runtime.pid.load(Ordering::Acquire)>0{return Err("서버를 정지한 뒤 연결을 해제하세요.".into());}let _guard=state.server.operation.lock().await;let mut data=app_settings(&app,&state).await?;data["serverFiles"][&uid].as_array_mut().ok_or("프로젝트 목록을 확인하세요.")?.retain(|row|row["id"]!=id);settings::write(&app,&data)?;*state.settings.lock().await=Some(data);if let Ok(version)=version(&project.file){let _=tokio::fs::remove_dir_all(project.root.join(version)).await;}Ok(Value::Null)},
        "deploymentFolder"|"dataFolder"=>{let folder=if action=="dataFolder"{tokio::fs::create_dir_all(&project.data).await.map_err(|_|"데이터 폴더를 만들 수 없습니다.")?;project.data.clone()}else{deployment_folder(&project.root.join(version(&project.file)?)).await?};app.opener().open_path(folder.to_string_lossy(),None::<&str>).map_err(|_|"서버 폴더를 열 수 없습니다.")?;Ok(Value::Null)},
        "deploy"=>{
            project.runtime.phase("downloading");publish(&app).await;let token=github_token(&app,&state,&uid).await?;let(_,repo)=source(project.file["url"].as_str().unwrap_or_default())?;let info=api(&format!("/repos/{repo}"),token.as_deref()).await?;
            if info["private"]!=true{let answer=prompts::ask(&state,&updates,json!({"title":"공개 프로젝트 배포 주의","message":"공개 릴리스 ZIP에 .env, SSL 개인키 또는 비밀번호가 포함되지 않았는지 확인하세요.","detail":repo,"action":"확인하고 배포","confirm":true,"danger":true,"requiredConfirmation":true})).await?;if answer!=true&&answer["accepted"]!=true{return Ok(Value::Null);}}
            let asset_id=input["assetId"].as_u64().or_else(||input["assetId"].as_str()?.parse().ok()).ok_or("배포할 ZIP을 선택하세요.")?;let selected=assets(&project.file,token.as_deref()).await?.into_iter().find(|asset|asset["id"]==asset_id).ok_or("릴리스 ZIP 목록이 변경됐습니다. 다시 선택하세요.")?;
            let bytes=download(&selected,token.as_deref()).await?;tokio::fs::create_dir_all(&project.root).await.map_err(|_|"배포 폴더를 만들 수 없습니다.")?;let version=uuid::Uuid::new_v4().to_string();let destination=project.root.join(&version);tokio::fs::create_dir(&destination).await.map_err(|_|"배포 폴더를 만들 수 없습니다.")?;
            let folder=destination.clone();if let Err(error)=tauri::async_runtime::spawn_blocking(move||extract(&bytes,&folder)).await.map_err(|_|"ZIP 압축을 풀 수 없습니다.")?{let _=tokio::fs::remove_dir_all(&destination).await;return Err(error);}deployment_folder(&destination).await?;
            let was_running = project.runtime.pid.load(Ordering::Acquire) > 0;
            let previous = super::server::version(&project.file).ok().map(str::to_owned);
            if was_running { stop(&project.runtime).await?; }

            let applied: Result<()> = async {
                if was_running {
                    run_process(&app, &project, &destination).await?;
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    if project.runtime.pid.load(Ordering::Acquire) == 0 {
                        return Err("새 버전의 서버가 시작 직후 종료됐습니다. 서버 로그를 확인하세요.".into());
                    }
                }
                let _settings = state.server.operation.lock().await;
                let mut data = app_settings(&app, &state).await?;
                let file = data["serverFiles"][&uid].as_array_mut()
                    .and_then(|rows| rows.iter_mut().find(|file| file["id"] == id))
                    .ok_or("프로젝트가 변경됐습니다.")?;
                file["deployment"] = json!({
                    "version": version, "tag": selected["tag"],
                    "updatedAt": chrono::Utc::now().timestamp_millis()
                });
                settings::write(&app, &data)?;
                *state.settings.lock().await = Some(data);
                Ok(())
            }.await;
            if let Err(error) = applied {
                stop(&project.runtime).await.map_err(|stop_error| format!("{error} · {stop_error}"))?;
                let _ = tokio::fs::remove_dir_all(&destination).await;
                if was_running {
                    if let Some(previous) = previous.as_deref() {
                        run_process(&app, &project, &project.root.join(previous)).await
                            .map_err(|restore_error| format!("{error} · 이전 버전 재시작 실패 · {restore_error}"))?;
                    }
                }
                return Err(error);
            }
            if !was_running { project.runtime.phase("stopped"); }
            if let Some(previous) = previous {
                let _ = tokio::fs::remove_dir_all(project.root.join(previous)).await;
            }
            Ok(Value::Null)
        },_=>Err("지원하지 않는 서버 작업입니다.".into())}}.await;
    if result.is_err()&&project.runtime.pid.load(Ordering::Acquire)==0{project.runtime.phase("failed");}drop(busy);publish(&app).await;result
}
pub(super) async fn stop_all(state:&NasState){let runtimes=state.server.runtimes.lock().ok().map(|rows|rows.values().cloned().collect::<Vec<_>>()).unwrap_or_default();for runtime in runtimes{let _=stop(&runtime).await;}}
pub(super) async fn prepare_update(app:&AppHandle,state:&NasState)->Result<()>{
    let session=state.auth.current.lock().await.clone();if let Some(session)=session{let data=app_settings(app,state).await?;let ids=data["serverFiles"][&session.uid].as_array().cloned().unwrap_or_default().iter().filter_map(|file|file["id"].as_str().map(str::to_owned)).filter(|id|state.server.runtimes.lock().ok().and_then(|rows|rows.get(&format!("{}:{id}",session.uid)).cloned()).is_some_and(|runtime|runtime.pid.load(Ordering::Acquire)>0)).collect::<Vec<_>>();let mut data=app_settings(app,state).await?;data["rustUpdateServerResume"]=json!({"uid":session.uid,"ids":ids});settings::write(app,&data)?;*state.settings.lock().await=Some(data);}stop_all(state).await;Ok(())
}
pub(super) async fn resume(app:&AppHandle,state:&NasState)->Result<()>{
    let Some(session)=state.auth.current.lock().await.clone()else{return Ok(());};let mut data=app_settings(app,state).await?;if data["rustUpdateServerResume"]["uid"]!=session.uid{return Ok(());}let ids=data["rustUpdateServerResume"]["ids"].as_array().cloned().unwrap_or_default();data.as_object_mut().unwrap().remove("rustUpdateServerResume");settings::write(app,&data)?;*state.settings.lock().await=Some(data);
    for id in ids{if let Some(id)=id.as_str(){if let Ok(project)=project(app,state,id).await{if let Ok(version)=version(&project.file){let _=run_process(app,&project,&project.root.join(version)).await;}}}}Ok(())
}

pub(crate) fn shutdown(state:&NasState){
    if let Ok(rows)=state.server.runtimes.lock(){for runtime in rows.values(){let pid=runtime.pid.swap(0,Ordering::AcqRel);if pid==0{continue;}
        #[cfg(unix)]unsafe{libc::kill(-(pid as i32),libc::SIGTERM);}
        #[cfg(target_os="windows")]{use std::os::windows::process::CommandExt;let _=std::process::Command::new("taskkill.exe").args(["/PID",&pid.to_string(),"/T","/F"]).creation_flags(0x08000000).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).status();}
    }}
}
