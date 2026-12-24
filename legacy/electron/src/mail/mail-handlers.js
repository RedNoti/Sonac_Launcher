'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const {randomUUID,createHash}=require('node:crypto');
const mail=require('./mail-service');
function mailContext(mode,connection) {
 if(mode==='mail')return {profile:{provider:'mail',url:'local://mail',user:'local'}};
 if(!connection)throw new Error('저장소에 다시 로그인하세요.');
 return connection;
}
function registerMailHandlers({bind,needConnection,dataDirectory,safeStorage,seal,unseal,attachments}) {
 const queues=new Map(),tickets=new Map();
 function context(){const connection=needConnection(),profile=connection.profile;const binding=JSON.stringify([profile.provider,profile.url,profile.user]);const key=createHash('sha256').update(binding).digest('hex');return {binding,key,file:path.join(dataDirectory(),'mail',key+'.json')};}
 async function load(c){try{return JSON.parse(await fs.readFile(c.file,'utf8'));}catch(e){if(e.code==='ENOENT')return {accounts:[]};throw e;}}
 async function save(c,db){await fs.mkdir(path.dirname(c.file),{recursive:true,mode:0o700});const tmp=c.file+'.tmp';await fs.writeFile(tmp,JSON.stringify(db),{mode:0o600});await fs.rename(tmp,c.file);}
 function account(db,id){const a=db.accounts.find(a=>a.id===id);if(!a)throw new Error('메일 계정을 다시 선택하세요.');return a;}
 function publicAccount(a){const {secret,messages,...rest}=a;return {...rest,loggedOut:!secret,count:messages.filter(m=>!m.read&&!m.bucket&&m.folder==='INBOX').length};}
 function view(db,id){const a=db.accounts.find(a=>a.id===id)||db.accounts[0];return {accounts:db.accounts.map(publicAccount),selected:a?.id,folders:a?.folders||[],messages:(a?.messages||[]).map(({text,...m})=>({...m,cachedBody:typeof text==='string',snippet:(text||'').replace(/\s+/gu,' ').slice(0,120)}))};}
 function register(name,run){bind(name,(...args)=>{const c=context();const prior=queues.get(c.key)||Promise.resolve();const task=prior.catch(()=>{}).then(()=>run(c,...args)).catch(error=>{throw mail.connectionError(error);});queues.set(c.key,task);void task.finally(()=>{if(queues.get(c.key)===task)queues.delete(c.key);}).catch(()=>{});return task;});}
 register('mailState',async(c,id)=>view(await load(c),id));
 register('mailTest',async(c,input)=>{const config=mail.config(input);const checks=await mail.testAccount(config);for(const [key,t]of tickets)if(t.expires<Date.now())tickets.delete(key);const ticket=randomUUID();tickets.set(ticket,{key:c.key,config,expires:Date.now()+300000});return {ticket,checks};});
 register('mailAdd',async(c,ticket,editingId)=>{const t=tickets.get(ticket);tickets.delete(ticket);if(!t||t.key!==c.key||t.expires<Date.now())throw new Error('연결 테스트를 다시 실행하세요.');const db=await load(c);if(!editingId&&db.accounts.length>=10)throw new Error('메일 계정은 최대 10개까지 추가할 수 있습니다.');const {password,...config}=t.config;
  if(db.accounts.some(a=>a.id!==editingId&&a.email===config.email&&a.host===config.host&&a.protocol===config.protocol))throw new Error('이미 등록한 계정입니다.');
  const old=editingId?account(db,editingId):undefined;const same=old&&old.email===config.email&&old.host===config.host&&old.protocol===config.protocol;const a={...config,id:old?.id||randomUUID(),messages:same?old.messages:[],folders:same?old.folders:[],downloadedFolders:same?old.downloadedFolders||[]:[],secret:await seal(safeStorage,c.binding,{password})};if(old)db.accounts[db.accounts.indexOf(old)]=a;else db.accounts.push(a);await save(c,db);return view(db,a.id);
 });
 register('mailSync',async(c,id,folder='INBOX')=>{if(typeof folder!=='string'||folder.length>1024)throw new Error('메일함을 확인하세요.');const db=await load(c),a=account(db,id);if(!a.secret)throw new Error('메일 계정에 다시 로그인하세요.');const secret=await unseal(safeStorage,a.secret,c.binding);const result=await mail.syncAccount({...a,...secret},a,folder);const previous=new Map(a.messages.map(m=>[m.id,m]));a.folders=result.folders;
 const merged=result.messages.map(m=>({...previous.get(m.id),...m}));for(const m of merged){const fetched=result.messages.find(x=>x.id===m.id);if(!Object.hasOwn(fetched,'pendingRead'))delete m.pendingRead;if(!Object.hasOwn(fetched,'pendingStar'))delete m.pendingStar;}
 a.downloadedFolders=[...new Set([...(a.downloadedFolders||[]),...(result.downloadedFolders||['INBOX'])])];a.messages=result.retain?[...new Map([...a.messages,...merged].map(m=>[m.id,m])).values()].slice(-1000):[...a.messages.filter(m=>!(result.downloadedFolders||[folder]).includes(m.folder)),...merged].slice(-1000);a.syncedAt=Date.now();await save(c,db);return view(db,a.id);
 });
 register('mailRead',async(c,id,messageId)=>{
  const db=await load(c),a=account(db,id),m=a.messages.find(m=>m.id===messageId);if(!m)throw new Error('메일을 다시 선택하세요.');
  if(!Object.hasOwn(m,'text')){
   if(!a.secret)throw new Error('이 메일은 아직 저장되지 않았습니다. 다시 로그인한 뒤 새로고침하세요.');
   const secret=await unseal(safeStorage,a.secret,c.binding);Object.assign(m,await mail.readMessage({...a,...secret},m));
  }
  if(!m.read&&a.protocol==='imap')m.pendingRead=true;
  m.read=true;await save(c,db);return m;
 });
 register('mailAction',async(c,id,ids,action)=>{if(!Array.isArray(ids)||ids.length>(action==='read'?1000:100)||!['read','star','unstar','archive','spam','trash','inbox'].includes(action))throw new Error('메일 작업을 확인하세요.');const db=await load(c),a=account(db,id);const chosen=a.messages.filter(m=>ids.includes(m.id));
 if(action==='read'){
  for(const m of chosen){m.read=true;if(a.protocol==='imap')m.pendingRead=true;}
  await save(c,db);
  let readSyncError;
  if(a.protocol==='imap'&&a.secret){try{const secret=await unseal(safeStorage,a.secret,c.binding);await mail.markMessagesRead({...a,...secret},chosen);for(const m of chosen)delete m.pendingRead;await save(c,db);}catch(error){readSyncError=mail.connectionError(error).message;}}
  else if(a.protocol==='imap')readSyncError='메일 계정에 다시 로그인하세요.';
  return {...view(db,id),readSyncError};
 }
 if(['star','unstar'].includes(action)){for(const m of chosen){m.star=action==='star';if(a.protocol==='imap')m.pendingStar=m.star;}}
 else for(const m of chosen)m.bucket=action==='inbox'?undefined:action;
 await save(c,db);return view(db,id);});
 register('mailLogout',async(c,id,erase=false)=>{const db=await load(c);const ids=id==='*'?db.accounts.map(a=>a.id):[account(db,id).id];if(erase===true)db.accounts=db.accounts.filter(a=>!ids.includes(a.id));else for(const a of db.accounts)if(ids.includes(a.id))delete a.secret;for(const id of ids)attachments?.discardAccount(id);for(const [key,t]of tickets)if(t.key===c.key)tickets.delete(key);await save(c,db);return view(db);});
 register('mailRemove',async(c,id)=>{const db=await load(c);db.accounts=db.accounts.filter(a=>a.id!==id);await save(c,db);return view(db);});
 register('mailAttachPick',async(c,id,tokens)=>{account(await load(c),id);return attachments.pick(id,tokens);});
 register('mailAttachNas',async(c,id,folder,filename,tokens)=>{account(await load(c),id);return attachments.nas(id,folder,filename,tokens);});
 register('mailAttachRelease',async(c,id,tokens)=>{account(await load(c),id);attachments.release(id,tokens);});
 register('mailSend',async(c,id,input)=>{if(typeof input?.text!=='string'||input.text.length>300000||typeof input.to!=='string'||typeof input.subject!=='string')throw new Error('메일 내용을 확인하세요.');const db=await load(c),a=account(db,id);if(!a.secret)throw new Error('메일 계정에 다시 로그인하세요.');const secret=await unseal(safeStorage,a.secret,c.binding);const attached=await attachments?.resolve(id,input.attachmentIds||[])||{attachments:[],links:[]};const text=input.text+(attached.links.length?'\n\n대용량 첨부파일\n'+attached.links.map(f=>f.name+'\n'+f.url).join('\n\n'):'');await mail.sendMessage({...a,...secret},{...input,text,attachments:attached.attachments});if(attachments)attachments.release(id,input.attachmentIds||[]);a.messages.push({id:randomUUID(),folder:'$sent',bucket:'sent',subject:input.subject,from:a.email,to:input.to,text,attachments:[...attached.attachments.map(f=>({name:f.filename,size:f.content?.length})),...attached.links.map(f=>({name:f.name,size:f.size,url:f.url}))],date:new Date().toISOString(),read:true,star:false});await save(c,db);return view(db,id);});
}
module.exports={registerMailHandlers,mailContext};
