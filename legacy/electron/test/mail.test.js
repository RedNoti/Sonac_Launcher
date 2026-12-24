'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');const {Duplex,PassThrough}=require('node:stream');
const mail=require('../src/mail/mail-service');
function fixture(){const input=new PassThrough(),output=new PassThrough();const socket=Duplex.from({readable:input,writable:output});socket.setTimeout=()=>{};const client=new mail.PopSession(socket);return {input,output,socket,client};}
test('mail connection validation prevents command injection and preserves password spaces',()=>{
 const c={protocol:'pop3',email:'me@example.test',password:' leading and trailing ',host:'localhost',port:995};assert.equal(mail.config(c).password,c.password);
 for(const bad of [{host:'https://mail.test'},{email:'me@example.test\r\nUSER evil'},{password:'pw\r\nDELE 1'},{port:0},{protocol:'smtp'}])assert.throws(()=>mail.config({...c,...bad}));
});
test('POP3 reader handles fragmented greetings and dot-stuffed MIME lines',async()=>{
 const {input,socket,client}=fixture();const greeting=client.reply();input.write('+O');input.write('K ready\r\n');assert.equal(await greeting,'+OK ready');
 const response=client.command('RETR 1',true);input.write('+OK message\r\nSubject: Test\r\n\r\n..dot');input.write(' line\r\n.\r\n');assert.equal((await response).toString(),'Subject: Test\r\n\r\n.dot line\r\n');socket.destroy();
});
test('POP3 failure and mid-message disconnect reject instead of waiting indefinitely',async()=>{
 const a=fixture();const bad=a.client.command('PASS secret');a.input.write('-ERR auth failed\r\n');await assert.rejects(bad,/거절/);a.socket.destroy();
 const b=fixture();const pending=b.client.reply(true);b.input.write('+OK message\r\nunfinished');b.socket.destroy();await assert.rejects(pending,/종료|aborted/u);
});
test('MIME parsing decodes Korean headers and selects text without exposing active HTML',async()=>{
 const m=await mail.parse(Buffer.from('From: Test <me@example.test>\r\nSubject: =?UTF-8?B?7YWM7Iqk7Yq4?=\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Hello</p><script>alert(1)</script>'));
 assert.equal(m.subject,'테스트');assert(m.text.includes('Hello'));assert.equal(m.html,undefined);assert.deepEqual(m.attachments,[]);
});

test('mail account storage binds secrets to NAS, requires a fresh test and retains POP history',async()=>{
 const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');const dir=await fs.mkdtemp(path.join(os.tmpdir(),'sonac-mail-test-'));
 const original={testAccount:mail.testAccount,syncAccount:mail.syncAccount};const handlers={};let profile={provider:'synology',url:'https://one.test',user:'me'};
 const seals=new Map();
 try{
  mail.testAccount=async()=>['connected'];let turn=0;mail.syncAccount=async()=>({folders:[],retain:true,messages:turn++?[]:[{id:'pop:1',folder:'INBOX',text:'retained',read:false}]});
  require('../src/mail/mail-handlers').registerMailHandlers({bind:(n,f)=>handlers[n]=f,needConnection:()=>({profile}),dataDirectory:()=>dir,safeStorage:{},seal:async(_,binding,value)=>{const id='cipher-'+seals.size;seals.set(id,{binding,value});return id;},unseal:async(_,id,binding)=>{assert.equal(seals.get(id).binding,binding);return seals.get(id).value;}});
  const config={protocol:'pop3',email:'me@example.test',password:'top-secret',host:'localhost',port:995};
  await assert.rejects(handlers.mailAdd('fake'),/테스트/);
  const tested=await handlers.mailTest(config);const state=await handlers.mailAdd(tested.ticket);assert(!JSON.stringify(state).includes('top-secret'));assert(!JSON.stringify(state).includes('cipher-'));
  await assert.rejects(handlers.mailAdd(tested.ticket),/테스트/);
  const id=state.selected;await handlers.mailSync(id);const synced=await handlers.mailSync(id);assert.equal(synced.messages.length,1);
  await handlers.mailAction(id,['pop:1'],'trash');assert.equal((await handlers.mailState(id)).messages[0].bucket,'trash');
  const edited=await handlers.mailTest({...config,smtpHost:'smtp.test',smtpPort:587});await handlers.mailAdd(edited.ticket,id);assert.equal((await handlers.mailState(id)).messages.length,1);
  for(const f of await fs.readdir(path.join(dir,'mail')))assert(!(await fs.readFile(path.join(dir,'mail',f),'utf8')).includes('top-secret'));
  profile={...profile,url:'https://two.test'};assert.equal((await handlers.mailState()).accounts.length,0);
 }finally{Object.assign(mail,original);await fs.rm(dir,{recursive:true,force:true});}
});

test('mail TLS errors describe the host/certificate mismatch without a generic file error',()=>{
 const tls=require('node:tls');
 const error=tls.checkServerIdentity('mail.example.test',{subjectaltname:'DNS:server.example.test',subject:{CN:'server.example.test'}});
 const formatted=mail.connectionError(error);
 assert(formatted.message.includes('mail.example.test'));
 assert(formatted.message.includes('server.example.test'));
 assert(formatted.message.includes('인증서 이름이 일치하지'));
 assert(!formatted.code);
 assert.equal(formatted.cause,error);
 const wrapped=mail.connectionError(Object.assign(new Error('Connection failed'),{cause:error}));
 assert(wrapped.message.includes('인증서 이름이 일치하지'));
});
test('mail network errors retain useful guidance and unrelated errors remain unchanged',()=>{
 assert(mail.connectionError(Object.assign(new Error('refused'),{code:'ECONNREFUSED'})).message.includes('포트'));
 assert(mail.connectionError(Object.assign(new Error('expired'),{code:'CERT_HAS_EXPIRED'})).message.includes('만료'));
 const validation=new Error('이메일 주소를 확인하세요.');assert.equal(mail.connectionError(validation),validation);
});

test('downloaded IMAP mail reads without a network and logout keeps or deletes local mail explicitly',async()=>{
 const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');const dir=await fs.mkdtemp(path.join(os.tmpdir(),'sonac-mail-offline-'));
 const originals={testAccount:mail.testAccount,syncAccount:mail.syncAccount,readMessage:mail.readMessage,flagMessage:mail.flagMessage};const handlers={};let network=0;
 try{
  mail.testAccount=async()=>['connected'];mail.syncAccount=async()=>{network++;return {folders:[{path:'INBOX',name:'Inbox'}],downloadedFolders:['INBOX'],messages:[{id:'imap:1',folder:'INBOX',text:'Saved offline body',read:false,star:false}]};};
  mail.readMessage=async()=>{throw Error('Unexpected network read');};mail.flagMessage=async()=>{throw Error('Unexpected network flag');};
  require('../src/mail/mail-handlers').registerMailHandlers({bind:(n,f)=>handlers[n]=f,needConnection:()=>({profile:{provider:'synology',url:'https://one.test',user:'me'}}),dataDirectory:()=>dir,safeStorage:{},seal:async()=>({ciphertext:'encrypted'}),unseal:async()=>({password:'secret'})});
  const input={protocol:'imap',email:'me@example.test',host:'localhost',port:993,password:'secret'};
  const t=await handlers.mailTest(input),added=await handlers.mailAdd(t.ticket),id=added.selected;
  const synced=await handlers.mailSync(id,'*');assert.deepEqual(synced.accounts[0].downloadedFolders,['INBOX']);assert.equal(synced.messages[0].cachedBody,true);
  const read=await handlers.mailRead(id,'imap:1');assert.equal(read.text,'Saved offline body');assert.equal(network,1);
  await handlers.mailAction(id,['imap:1'],'star');assert.equal(network,1);
  const out=await handlers.mailLogout(id,false);assert.equal(out.accounts[0].loggedOut,true);assert.equal(out.messages.length,1);assert(!JSON.stringify(out).includes('ciphertext'));
  assert.equal((await handlers.mailRead(id,'imap:1')).text,'Saved offline body');await assert.rejects(handlers.mailSync(id),/다시 로그인/);
  const t2=await handlers.mailTest(input),back=await handlers.mailAdd(t2.ticket,id);assert.equal(back.accounts[0].loggedOut,false);assert.equal(back.messages.length,1);
  assert.equal((await handlers.mailLogout('*',true)).accounts.length,0);
 }finally{Object.assign(mail,originals);await fs.rm(dir,{recursive:true,force:true});}
});

test('standalone mail persists, receives and sends without a NAS session and keeps NAS accounts separate',async()=>{
 const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
 const {registerMailHandlers,mailContext}=require('../src/mail/mail-handlers');
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'sonac-mail-standalone-'));
 const originals={testAccount:mail.testAccount,syncAccount:mail.syncAccount,sendMessage:mail.sendMessage};
 const handlers={},secrets=new Map();let mode='mail',connection=null,sent;
 try{
  assert.throws(()=>mailContext('nas',null),/다시 로그인/);
  mail.testAccount=async()=>['connected'];
  mail.syncAccount=async config=>{assert.equal(config.password,'private-secret');return {folders:[{path:'INBOX',name:'Inbox'}],downloadedFolders:['INBOX'],messages:[{id:'imap:standalone',folder:'INBOX',text:'Offline mail',read:false}]};};
  mail.sendMessage=async(config,input)=>{sent={config,input};};
  registerMailHandlers({bind:(name,run)=>handlers[name]=run,needConnection:()=>mailContext(mode,connection),dataDirectory:()=>dir,safeStorage:{},seal:async(_,binding,value)=>{const id='encrypted-'+secrets.size;secrets.set(id,{binding,value});return id;},unseal:async(_,id,binding)=>{assert.equal(secrets.get(id).binding,binding);return secrets.get(id).value;}});
  const input={protocol:'imap',email:'me@example.test',host:'localhost',port:993,password:'private-secret',smtpHost:'localhost',smtpPort:465,smtpSecure:true};
  const ticket=await handlers.mailTest(input),added=await handlers.mailAdd(ticket.ticket),id=added.selected;
  assert.equal(added.accounts.length,1);assert(!JSON.stringify(added).includes('private-secret'));
  await handlers.mailSync(id,'*');assert.equal((await handlers.mailRead(id,'imap:standalone')).text,'Offline mail');
  await handlers.mailSend(id,{to:'recipient@example.test',subject:'Standalone',text:'Hello'});
  assert.equal(sent.config.password,'private-secret');assert.equal(sent.input.to,'recipient@example.test');
  mode='nas';connection={profile:{provider:'synology',url:'https://nas.test',user:'me'}};
  assert.equal((await handlers.mailState()).accounts.length,0);
  mode='mail';connection=null;
  assert.equal((await handlers.mailState(id)).messages.length,2);
  await handlers.mailLogout(id,false);assert.equal((await handlers.mailRead(id,'imap:standalone')).text,'Offline mail');
  await assert.rejects(handlers.mailSend(id,{to:'recipient@example.test',subject:'Blocked',text:'Hello'}),/다시 로그인/);
 }finally{Object.assign(mail,originals);await fs.rm(dir,{recursive:true,force:true});}
});

test('bulk read marks only chosen mail, retains IMAP retry flags on failure and leaves POP on the PC',async()=>{
 const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'sonac-mail-read-all-'));
 const original={testAccount:mail.testAccount,syncAccount:mail.syncAccount,markMessagesRead:mail.markMessagesRead};
 const handlers={};let fail=true,marked=[];
 try{
  mail.testAccount=async()=>[];
  mail.syncAccount=async()=>({folders:[],downloadedFolders:['INBOX'],retain:true,messages:[1,2,3].map(n=>({id:String(n),uid:n,validity:'1',folder:'INBOX',read:false,text:'body'}))});
  mail.markMessagesRead=async(_config,chosen)=>{marked=chosen.map(m=>m.id);if(fail)throw Error('offline');};
  require('../src/mail/mail-handlers').registerMailHandlers({bind:(n,f)=>handlers[n]=f,needConnection:()=>({profile:{provider:'mail',url:'local://mail',user:'local'}}),dataDirectory:()=>dir,safeStorage:{},seal:async()=> 'sealed',unseal:async()=>({password:'test'})});
  const ticket=await handlers.mailTest({protocol:'imap',email:'me@example.test',password:'test',host:'localhost',port:993});
  const {selected:id}=await handlers.mailAdd(ticket.ticket);await handlers.mailSync(id);
  const failed=await handlers.mailAction(id,['1','2'],'read');
  assert.deepEqual(marked,['1','2']);assert.equal(failed.readSyncError,'offline');
  assert.equal(failed.accounts[0].count,1);assert.equal(failed.messages.find(m=>m.id==='3').read,false);
  assert(failed.messages.filter(m=>m.id!=='3').every(m=>m.read&&m.pendingRead));
  fail=false;const done=await handlers.mailAction(id,['1','2'],'read');
  assert(done.messages.filter(m=>m.id!=='3').every(m=>m.read&&!m.pendingRead));
  const pop=await handlers.mailTest({protocol:'pop3',email:'pop@example.test',password:'test',host:'localhost',port:995});
  const p=await handlers.mailAdd(pop.ticket);await handlers.mailSync(p.selected);marked=[];
  const local=await handlers.mailAction(p.selected,['1','2','3'],'read');assert.equal(local.accounts.find(a=>a.id===p.selected).count,0);assert.deepEqual(marked,[]);
 }finally{Object.assign(mail,original);await fs.rm(dir,{recursive:true,force:true});}
});

test('IMAP bulk reads group UIDs by folder, check mailbox identity, and retry older cached mail',async()=>{
 const fs=require('node:fs'),vm=require('node:vm');
 const calls=[];let validity='7';
 class FakeImap {
  on(){} async connect(){} async logout(){}
  async mailboxOpen(folder){calls.push(['open',folder]);return {uidValidity:validity,exists:0};}
  async messageFlagsAdd(ids,flags,options){calls.push(['flags',Array.from(ids),Array.from(flags),options.uid]);}
  async list(){return [{path:'INBOX',name:'Inbox',flags:new Set()}];}
 }
 const context={module:{exports:{}},exports:{},Buffer,require:name=>name==='imapflow'?{ImapFlow:FakeImap}:require(name)};
 vm.runInNewContext(fs.readFileSync(require.resolve('../src/mail/mail-service'),'utf8'),context);
 const service=context.module.exports,c={protocol:'imap'},messages=[{folder:'INBOX',uid:1,validity:'7'},{folder:'INBOX',uid:2,validity:'7'},{folder:'Archive',uid:3,validity:'7'}];
 await service.markMessagesRead(c,messages);
 assert.deepEqual(calls,[['open','INBOX'],['flags',[1,2],['\\Seen'],true],['open','Archive'],['flags',[3],['\\Seen'],true]]);
 calls.length=0;validity='8';await assert.rejects(service.markMessagesRead(c,messages),/메일함이 변경/);assert.equal(calls.length,1);
 calls.length=0;validity='7';const old={...messages[0],id:'old',pendingRead:true};
 await service.syncAccount(c,{messages:[old]},'INBOX');
 assert(calls.some(call=>call[0]==='flags'&&call[1].includes(1)));assert.equal(old.pendingRead,undefined);
});
