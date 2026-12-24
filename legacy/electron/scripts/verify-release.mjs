import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createPublicKey } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require=createRequire(import.meta.url);
const { readManifest, sha256 }=require('../src/updates/update-manifest');
const pkg=require('../package.json');
const key=createPublicKey(await fs.readFile('.github/update-public-key.pem'));
for(const target of (process.argv.slice(2).length ? process.argv.slice(2) : ['mac-arm64','win-x64'])){
  const record=readManifest(JSON.parse(await fs.readFile('dist/latest-'+target+'.json','utf8')),target,key);
  const file=path.join('dist',record.filename);
  if(record.version!==pkg.releaseVersion || record.channel!=='a' || record.sha256!==await sha256(file) || record.size!==(await fs.stat(file)).size)throw Error('Release manifest mismatch: '+target);
  if(target==='linux-x64'){
    const version=execFileSync('dpkg-deb',['-f',file,'Version'],{encoding:'utf8'}).trim();
    const arch=execFileSync('dpkg-deb',['-f',file,'Architecture'],{encoding:'utf8'}).trim();
    if(version!==pkg.version||arch!=='amd64')throw Error('Linux package version/architecture mismatch.');
    const directory=await fs.mkdtemp(path.join(os.tmpdir(),'sonac-linux-verify-'));
    try {
      execFileSync('dpkg-deb',['-x',file,directory]);
      const app=path.join(directory,'opt/sonac-launcher');
      const asar=require('@electron/asar');
      const config=JSON.parse(asar.extractFile(path.join(app,'resources/app.asar'),'package.json').toString());
      if(config.version!==pkg.version||config.releaseVersion!==pkg.releaseVersion)throw Error('Linux application version mismatch.');
      await fs.access(path.join(app,'resources/node_modules/node-pty/prebuilds/linux-x64/pty.node'));
      await fs.access(path.join(directory,'usr/share/applications/sonac-launcher.desktop'));
    } finally {await fs.rm(directory,{recursive:true,force:true});}
  }else if(target==='win-x64'){
    const rows=execFileSync('msiinfo',['export',file,'Property'],{encoding:'utf8'}).split(/\r?\n/u);
    if(!rows.includes('ProductVersion\t'+pkg.version))throw Error('MSI ProductVersion mismatch.');
  }else{
    const mount=await fs.mkdtemp(path.join(os.tmpdir(),'sonac-verify-'));
    try{
      execFileSync('hdiutil',['attach','-readonly','-nobrowse','-noautoopen','-mountpoint',mount,file],{stdio:'pipe'});
      const bundle=path.join(mount,pkg.productName+'.app');
      for(const name of ['CFBundleVersion','CFBundleShortVersionString']){
        const version=execFileSync('plutil',['-extract',name,'raw','-o','-',path.join(bundle,'Contents/Info.plist')],{encoding:'utf8'}).trim();
        if(version!==pkg.version)throw Error('Mac '+name+' mismatch.');
      }
      execFileSync('codesign',['--verify','--deep','--strict',bundle],{stdio:'pipe'});
    }finally{execFileSync('hdiutil',['detach',mount],{stdio:'pipe'});await fs.rm(mount,{recursive:true,force:true});}
  }
  console.log('Verified '+target+': a'+record.version+' / '+pkg.version+' / signature, size, SHA-256');
}
