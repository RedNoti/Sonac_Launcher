import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createRequire} from 'node:module';
import {createPrivateKey,createPublicKey,sign} from 'node:crypto';
import {execFileSync as exec} from 'node:child_process';
const require=createRequire(import.meta.url);
const {manifestBytes,readManifest,sha256,installerName}=require('../src/updates/update-manifest');
const pkg=JSON.parse(await fs.readFile('package.json'));
const publicKey=createPublicKey(await fs.readFile('.github/update-public-key.pem'));
function key(){
  if(!process.env.SONAC_UPDATE_KEY)throw Error('Existing update key is missing.');
  const value=createPrivateKey(process.env.SONAC_UPDATE_KEY);
  if(!createPublicKey(value).export({format:'der',type:'spki'}).equals(publicKey.export({format:'der',type:'spki'})))throw Error('Existing update key mismatch.');
  return value;
}
async function files(directory){const result=[];for(const item of await fs.readdir(directory,{withFileTypes:true})){const file=path.join(directory,item.name);if(item.isDirectory())result.push(...await files(file));else result.push(file);}return result;}
const [mode,target]=process.argv.slice(2);
if(mode==='verify-key'){key();console.log('Existing signing key matches the published public key.');}
else if(mode==='prepare'){
  const privateKey=key();
  const config={...JSON.parse(await fs.readFile('tauri-preview/tauri.conf.json')), ...JSON.parse(await fs.readFile('tauri-preview/tauri.upgrade.build.json'))};
  if(config.identifier!=='kr.sonac.launcher'||config.version!==pkg.version||pkg.releaseVersion!==pkg.version)throw Error('Upgrade identity/version mismatch.');
  if(config.app?.windows?.[0]?.title!=='sonac launcher · a'+pkg.releaseVersion)throw Error('Window title version mismatch.');
  const extension={'mac-arm64':'.dmg','win-x64':'.msi','linux-x64':'.deb'}[target];
  if(!extension)throw Error('Unsupported target.');
  const bundles=(await files('tauri-preview/target')).filter(file=>file.endsWith(extension)&&file.includes(`${path.sep}bundle${path.sep}`)&&path.basename(file).includes('_'+pkg.version+'_')&&!path.basename(file).toLowerCase().includes('preview'));
  if(bundles.length!==1)throw Error('Expected exactly one '+extension+' bundle, found '+bundles.length);
  const source=path.resolve(bundles[0]);
  if(target==='mac-arm64'){
    const mount=await fs.mkdtemp(path.join(os.tmpdir(),'sonac-rust-dmg-'));
    let attached=false;
    try{
      exec('hdiutil',['attach','-readonly','-nobrowse','-noautoopen','-mountpoint',mount,source],{stdio:'pipe'});attached=true;
      const app=path.join(mount,config.productName+'.app');
      for(const field of ['CFBundleVersion','CFBundleShortVersionString'])if(exec('plutil',['-extract',field,'raw','-o','-',path.join(app,'Contents/Info.plist')],{encoding:'utf8'}).trim()!==pkg.version)throw Error('Mac '+field+' mismatch.');
      const id=exec('plutil',['-extract','CFBundleIdentifier','raw','-o','-',path.join(app,'Contents/Info.plist')],{encoding:'utf8'}).trim();
      if(id!==config.identifier)throw Error('Mac upgrade identity mismatch.');
      const binary=exec('plutil',['-extract','CFBundleExecutable','raw','-o','-',path.join(app,'Contents/Info.plist')],{encoding:'utf8'}).trim();
      if(exec('lipo',['-archs',path.join(app,'Contents/MacOS',binary)],{encoding:'utf8'}).trim()!=='arm64')throw Error('Mac must be Apple Silicon only.');
      exec('codesign',['--verify','--deep','--strict',app],{stdio:'pipe'});
    }finally{if(attached)exec('hdiutil',['detach',mount],{stdio:'pipe'});await fs.rm(mount,{recursive:true,force:true});}
  }else if(target==='win-x64'){
    const properties=JSON.parse(exec('powershell.exe',['-NoProfile','-NonInteractive','-File','scripts/verify-rust-msi.ps1'],{encoding:'utf8',env:{...process.env,SONAC_INSTALLER_FILE:source}}));
    if(properties.ProductVersion!==pkg.version||properties.ProductName!==config.productName)throw Error('MSI version/name mismatch.');
    if(properties.UpgradeCode?.replace(/[{}]/gu,'').toUpperCase()!=='7C25AAD1-DC1E-585F-A96E-895F79498345')throw Error('MSI must match the existing Electron upgrade family.');
    const binary=await fs.readFile('tauri-preview/target/x86_64-pc-windows-msvc/release/sonac launcher.exe');
    if(binary.readUInt16LE(binary.readUInt32LE(0x3c)+4)!==0x8664)throw Error('Windows binary must be x64.');
  }else{
    if(exec('dpkg-deb',['-f',source,'Version'],{encoding:'utf8'}).trim()!==pkg.version||exec('dpkg-deb',['-f',source,'Architecture'],{encoding:'utf8'}).trim()!=='amd64')throw Error('DEB version/architecture mismatch.');
    if(exec('dpkg-deb',['-f',source,'Package'],{encoding:'utf8'}).trim()!=='sonac-launcher')throw Error('DEB must preserve the existing package name.');
    const directory=await fs.mkdtemp(path.join(os.tmpdir(),'sonac-rust-deb-'));
    try{exec('dpkg-deb',['-x',source,directory]);const binaryPath=(await files(directory)).find(file=>path.basename(file)==='sonac-launcher');if(!binaryPath)throw Error('DEB executable is missing.');const binary=await fs.readFile(binaryPath);if(binary.subarray(0,4).toString('hex')!=='7f454c46'||binary.readUInt16LE(18)!==62)throw Error('DEB executable must be x64.');}finally{await fs.rm(directory,{recursive:true,force:true});}
  }
  await fs.mkdir('dist',{recursive:true});
  const filename=installerName(pkg.releaseVersion,target),destination=path.join('dist',filename);
  await fs.copyFile(source,destination);
  const record={version:pkg.releaseVersion,target,filename,size:(await fs.stat(destination)).size,sha256:await sha256(destination),channel:'a'};
  record.signature=sign(null,manifestBytes(record),privateKey).toString('base64');
  readManifest(record,target,publicKey);
  await fs.writeFile(path.join('dist','latest-'+target+'.json'),JSON.stringify(record,null,2)+'\n');
  console.log(`Verified ${target}: ${pkg.version}, installer identity, architecture, existing-key signature, SHA-256`);
}else if(mode==='verify-all'){
  for(const target of ['win-x64','mac-arm64','linux-x64']){
    const record=readManifest(JSON.parse(await fs.readFile('dist/latest-'+target+'.json')),target,publicKey);
    if(record.version!==pkg.releaseVersion||record.channel!=='a'||record.size!==(await fs.stat('dist/'+record.filename)).size||record.sha256!==await sha256('dist/'+record.filename))throw Error('Preview artifact mismatch: '+target);
    console.log('Verified signed upgrade artifact: '+target);
  }
  
}else throw Error('Expected verify-key, prepare TARGET, or verify-all.');
