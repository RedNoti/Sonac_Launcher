'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');const {openAsBlob}=require('node:fs');
const {createMailAttachments,LIMIT}=require('../src/mail/mail-attachments');
test('regular attachments use local files while 15MB files upload to Synology home and use NAS links',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mail-attachments-'));const small=path.join(dir,'small.txt'),large=path.join(dir,'large.zip');await fs.writeFile(small,'Hello');const file=await fs.open(large,'w');await file.truncate(LIMIT);await file.close();
 let picked=[small],shared,uploaded,profile={provider:'synology',url:'https://nas.test',user:'me'};
 const connection={get profile(){return profile;}};
 const store={async upload(folder,name,blob){uploaded={folder,name,size:blob.size};},async shareFile(remote){shared=remote;return 'https://nas.test/sharing/fixture';}};
 const service=createMailAttachments({needConnection:()=>connection,operate:async(_,run)=>run(store),dialog:{showOpenDialog:async()=>({filePaths:picked})},window:()=>null,selectedEntries:async()=>({entries:[{path:'/home/existing.zip',name:'existing.zip',size:LIMIT,directory:false}]}),requireRemoteWrites(){},openAsBlob});
 try{
  const result=await service.pick('account');assert.equal(result.files[0].kind,'file');let resolved=await service.resolve('account',[result.files[0].id]);assert.equal(resolved.attachments[0].path,await fs.realpath(small));
  picked=[large];const big=await service.pick('account');assert.equal(big.files[0].kind,'link');assert.equal(uploaded.folder,'/home');assert.equal(uploaded.size,LIMIT);assert.match(shared,/^\/home\/[^/]+-large\.zip$/u);
  resolved=await service.resolve('account',[big.files[0].id]);assert.equal(resolved.attachments.length,0);assert.equal(resolved.links[0].url,'https://nas.test/sharing/fixture');
  const nas=await service.nas('account','/home','/home/existing.zip');assert.equal(nas.kind,'link');assert.equal(shared,'/home/existing.zip');
  await assert.rejects(service.resolve('another-account',[nas.id]),/다시 선택/);profile={...profile,user:'other'};await assert.rejects(service.resolve('account',[nas.id]),/다시 선택/);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});
test('a changed regular file cannot silently be sent after selecting it',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mail-change-'));const file=path.join(dir,'test.txt');await fs.writeFile(file,'first');
 const c={profile:{provider:'synology',url:'https://nas.test',user:'me'}};const service=createMailAttachments({needConnection:()=>c,dialog:{showOpenDialog:async()=>({filePaths:[file]})},window:()=>null});
 try{const r=await service.pick('a');await fs.writeFile(file,'changed');await assert.rejects(service.resolve('a',[r.files[0].id]),/변경/);}finally{await fs.rm(dir,{recursive:true,force:true});}
});

test('standalone mail supports local attachments and rejects NAS access or large links before any upload',async()=>{
 const {mailContext}=require('../src/mail/mail-handlers');
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mail-standalone-files-'));
 const small=path.join(dir,'note.txt'),large=path.join(dir,'large.zip');
 await fs.writeFile(small,'Local attachment');const handle=await fs.open(large,'w');await handle.truncate(LIMIT);await handle.close();
 let picked=[small],mode='mail';
 const service=createMailAttachments({needConnection:()=>mailContext(mode,mode==='mail'?null:{profile:{provider:'synology',url:'https://nas.test',user:'me'}}),dialog:{showOpenDialog:async()=>({filePaths:picked})},window:()=>null,
  operate(){throw Error('Unexpected NAS upload');},selectedEntries(){throw Error('Unexpected NAS listing');}});
 try{
  const result=await service.pick('account');assert.equal(result.files[0].kind,'file');
  assert.equal((await service.resolve('account',[result.files[0].id])).attachments[0].path,await fs.realpath(small));
  picked=[large];const rejected=await service.pick('account');assert.equal(rejected.files.length,0);assert.match(rejected.errors[0],/메일 단독 모드/);
  await assert.rejects(service.nas('account','/home','/home/test.txt'),/NAS 연결/);
  mode='nas';await assert.rejects(service.resolve('account',[result.files[0].id]),/다시 선택/);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});
