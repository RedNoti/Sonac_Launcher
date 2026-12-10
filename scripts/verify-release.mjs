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
for(const target of ['mac-arm64','win-x64']){
  const record=readManifest(JSON.parse(await fs.readFile('dist/latest-'+target+'.json','utf8')),target,key);
  const file=path.join('dist',record.filename);
  if(record.version!==pkg.releaseVersion || record.channel!=='a' || record.sha256!==await sha256(file) || record.size!==(await fs.stat(file)).size)throw Error('Release manifest mismatch: '+target);
  if(target==='win-x64'){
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
