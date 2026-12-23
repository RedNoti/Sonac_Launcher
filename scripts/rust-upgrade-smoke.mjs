import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {spawn,execFileSync as exec} from 'node:child_process';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
const require=createRequire(import.meta.url);
const {version,releaseVersion}=require(path.resolve('package.json'));
const {parseTag,compareVersions}=require(path.resolve('src/updates/update-manifest'));
const tag='a'+releaseVersion;
const repository=process.env.GITHUB_REPOSITORY||'RedNoti/Sonac_Launcher';
const isolatedHome=process.env.SONAC_ISOLATED_HOME==='1';
async function fetchJson(url){
  const res=await fetch(url,{headers:{Accept:'application/vnd.github+json','User-Agent':'sonac-upgrade-smoke'}});
  if(!res.ok)throw Error(`HTTP ${res.status} fetching ${url}`);
  return res.json();
}
const baseline=(process.env.SONAC_UPGRADE_BASELINE||
  (process.env.GH_TOKEN||process.env.CI
    ? exec('gh',['api',`repos/${repository}/releases/latest`,'--jq','.tag_name'],{encoding:'utf8',timeout:30000}).trim()
    : (await fetchJson(`https://api.github.com/repos/${repository}/releases/latest`)).tag_name));
const parsedBaseline=parseTag(baseline);
if(!parsedBaseline||compareVersions(parsedBaseline.version,releaseVersion)>=0){
  throw Error(`Unsupported upgrade test baseline ${baseline} for ${tag}.`);
}
const legacy=compareVersions(parsedBaseline.version,'0.6.0')<0;
const nativeHelpers=await fs.readFile('tauri-preview/src/update_scripts.rs','utf8');
const installerScript=name=>{
  const match=nativeHelpers.match(new RegExp('pub const '+name+': &str = r###"([\\s\\S]*?)"###;','u'));
  if(!match)throw Error('Missing native installer helper: '+name);
  return match[1];
};
const root=await fs.mkdtemp(path.join(os.tmpdir(),'sonac-upgrade-test-'));
const old=path.join(root,'old');await fs.mkdir(old);
const suffix=process.platform==='win32'?'win-x64.msi':'mac-arm64.dmg';
console.log('Downloading the published '+baseline+' installer.');
if(process.env.GH_TOKEN||process.env.CI){
  exec('gh',['release','download',baseline,'--repo',repository,'--pattern','*'+suffix,'--dir',old],{stdio:'inherit',timeout:120000});
}else{
  const rel=await fetchJson(`https://api.github.com/repos/${repository}/releases/tags/${baseline}`);
  const asset=(rel.assets||[]).find(a=>a.name.endsWith(suffix));
  if(!asset)throw Error(`Baseline asset *${suffix} not found in ${baseline}`);
  const res=await fetch(asset.browser_download_url,{headers:{'User-Agent':'sonac-upgrade-smoke'}});
  if(!res.ok)throw Error(`HTTP ${res.status} downloading ${asset.name}`);
  await fs.writeFile(path.join(old,asset.name),Buffer.from(await res.arrayBuffer()));
}
const previous=path.join(old,(await fs.readdir(old)).find(name=>name.endsWith(suffix)));
const incoming=path.resolve('dist','sonac_launcher-'+releaseVersion+'-'+suffix);
const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|PRIVATE_KEY/iu.test(key)));
let testHome=os.homedir();
if(isolatedHome){
  testHome=path.join(root,'home');
  await fs.mkdir(testHome,{recursive:true});
  env.HOME=testHome;
}
const smoke=path.join(root,'restarted.json');env.SONAC_UPGRADE_SMOKE_OUTPUT=smoke;
const legacyDirectory=process.platform==='win32'?path.join(process.env.APPDATA,'sonac launcher'):path.join(testHome,'Library/Application Support/sonac launcher');
const legacyFile=path.join(legacyDirectory,'settings.json');
const profile={provider:'synology',url:'https://nas.example.test',user:'fixture'};
const account=createHash('sha256').update(JSON.stringify(profile)).digest('hex');
const original=JSON.stringify({version:1,lightMode:true,connections:[{profile}],workspaces:{[account]:{remote:'/Shared',local:path.join(root,'local files'),areas:[],syncGroups:[]}}});
await fs.mkdir(legacyDirectory,{recursive:true});await fs.writeFile(legacyFile,original);
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function waitFor(check,ms=120000){const start=Date.now();while(!await check()){if(Date.now()-start>ms)throw Error('Upgrade verification timed out.');await sleep(250);}}
async function exists(file){try{await fs.access(file);return true;}catch{return false;}}
async function run(program,args,options={}) {
  await new Promise((resolve,reject)=>{
    const child=spawn(program,args,{env,stdio:'inherit',...options});
    const timer=setTimeout(()=>{child.kill();reject(Error(program+' timed out.'));},120000);
    child.on('error',error=>{clearTimeout(timer);reject(error);});
    child.on('exit',code=>{clearTimeout(timer);code===0?resolve():reject(Error(program+' exited '+code));});
  });
}
let parent;
try{
  if(process.platform==='win32'){
    const destination=path.join(root,'custom install folder');
    const log=path.join(root,'old-msi.log');
    console.log('Installing '+baseline+' into a custom Windows directory.');
    await run(path.join(env.SystemRoot,'System32','msiexec.exe'),
      ['/i',`"${previous}"`,'/qn','/norestart','SONAC_UPDATE=1',`INSTALLFOLDER="${destination}"`,'/L*v',`"${log}"`],
      {windowsVerbatimArguments:true});
    const installed=path.join(destination,'sonac launcher.exe');
    if(!await exists(installed))throw Error('Previous app was not installed into the requested folder.');
    if(legacy && !await exists(path.join(destination,'resources','app.asar')))throw Error('Legacy Electron fixture is missing.');
    if(!legacy && (await fs.readFile(path.join(destination,'resources','sonac-release.txt'),'utf8')).trim()!==baseline)throw Error('Previous native release marker mismatch.');
    const work=path.join(root,'helper');const logs=path.join(root,'logs');await fs.mkdir(work);await fs.mkdir(logs);
    const script=path.join(work,'install.ps1');await fs.writeFile(script,installerScript('WINDOWS'));
    console.log('Running the native updater hidden PowerShell helper.');
    parent=spawn(process.execPath,['-e','setTimeout(()=>{},120000)'],{env,stdio:'ignore'});
    const helper=spawn('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-WindowStyle','Hidden','-File',script,String(parent.pid),incoming,'1',work,logs,tag,installed],{env,stdio:'inherit',windowsHide:true});
    const helperLog=path.join(logs,'install-result.txt');
    await waitFor(()=>exists(path.join(work,'helper-ready')));parent.kill();
    await waitFor(()=>exists(helperLog));
    const result=(await fs.readFile(helperLog,'utf8')).trim();
    if(result!=='0')throw Error('Legacy updater helper reported '+result);
    if((await fs.readFile(path.join(destination,'resources','sonac-release.txt'),'utf8')).trim()!==tag)throw Error('Installed release marker mismatch.');
    if(await exists(path.join(destination,'resources','app.asar')))throw Error('Old Electron runtime was not removed by the MSI upgrade.');
    await waitFor(()=>exists(smoke));
    const app=JSON.parse(await fs.readFile(smoke));
    // The Windows runner's temp path can be an 8.3 alias, whereas Rust
    // reports the expanded executable path. Compare their real paths.
    const [actualPath, expectedPath] = await Promise.all([fs.realpath(app.executable), fs.realpath(installed)]);
    if (actualPath.toLowerCase() !== expectedPath.toLowerCase()) {
      throw Error('Launcher restarted outside the original install directory: ' + actualPath);
    }
    verifyRestart(app);
    console.log('Verified '+baseline+' -> '+tag+': custom install folder, helper-ready handshake, same MSI family, release marker, automatic app relaunch.');
  }else if(process.platform==='darwin'){
    const mount=path.join(root,'old-mount');await fs.mkdir(mount);
    exec('hdiutil',['attach','-readonly','-nobrowse','-noautoopen','-mountpoint',mount,previous],{stdio:'pipe'});
    const bundle=path.join(root,'sonac launcher.app');
    try{exec('ditto',[path.join(mount,'sonac launcher.app'),bundle]);}finally{exec('hdiutil',['detach',mount],{stdio:'pipe'});}
    const work=path.join(root,'helper');await fs.mkdir(work);const logs=path.join(root,'logs');await fs.mkdir(logs);const script=path.join(work,'install.sh');await fs.writeFile(script,installerScript('MAC'));
    parent=spawn('/bin/sleep',['120'],{env,stdio:'ignore'});
    const updating=run('/bin/sh',[script,String(parent.pid),incoming,bundle,'1',work,logs]);
    await waitFor(()=>exists(path.join(work,'helper-ready')));parent.kill();await updating;
    if((await fs.readFile(path.join(logs,'install-result.txt'),'utf8')).trim()!=='0')throw Error('Native Mac updater helper failed.');
    const info=path.join(bundle,'Contents/Info.plist');
    for(const key of ['CFBundleVersion','CFBundleShortVersionString'])if(exec('plutil',['-extract',key,'raw','-o','-',info],{encoding:'utf8'}).trim()!==version)throw Error('Upgraded Mac bundle version mismatch.');
    if(exec('plutil',['-extract','CFBundleIdentifier','raw','-o','-',info],{encoding:'utf8'}).trim()!=='kr.sonac.launcher')throw Error('Mac bundle identity mismatch.');
    exec('codesign',['--verify','--deep','--strict',bundle],{stdio:'pipe'});
    if(await exists(path.join(bundle,'Contents/Frameworks/Electron Framework.framework')))throw Error('Electron framework remained in the new app bundle.');
    const executable=path.join(bundle,'Contents/MacOS/sonac launcher');
    let launched;
    await waitFor(async()=>{
      if(await exists(smoke))return true;
      const processes=exec('/bin/ps',['-axo','pid=,command='],{encoding:'utf8'});
      launched=processes.split('\n').map(line=>/^\s*(\d+)\s+(.*)$/u.exec(line)).find(row=>row&&row[2].includes(executable));
      return !!launched;
    });
    if(!await exists(smoke)){
      // LaunchServices can omit the caller's environment. Prove its GUI launch
      // first, then run the isolated migration probe with an explicit environment.
      process.kill(Number(launched[1]));
      await run(executable,[]);
    }
    const app=JSON.parse(await fs.readFile(smoke));
    verifyRestart(app);
    console.log('Verified '+baseline+' -> '+tag+': existing app path, bundle identity, code signature, bundle replacement and automatic Rust relaunch.');
  }else throw Error('Upgrade smoke is supported on Windows and Mac.');
  if(await fs.readFile(legacyFile,'utf8')!==original)throw Error('Legacy settings were modified during the upgrade.');
  console.log('Verified original settings preserved and NAS profiles/workspaces/theme migrated by the restarted Rust app.');
}finally{parent?.kill();console.log('Upgrade smoke diagnostics: '+root);}

function verifyRestart(app) {
  const expected = { version, identifier: 'kr.sonac.launcher', profiles: 1, workspaces: 1, lightMode: true };
  for (const [field, value] of Object.entries(expected)) {
    if (app[field] !== value) throw Error(`Restarted app ${field} expected ${value}, got ${app[field]}.`);
  }
}
