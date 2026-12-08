'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const LIMIT=15_000_000;
function createMailAttachments({needConnection,operate,dialog,window,selectedEntries,requireRemoteWrites,openAsBlob}) {
 const files=new Map();
 const owner=c=>JSON.stringify([c.profile.provider,c.profile.url,c.profile.user]);
 function selected(c,account,tokens){if(!Array.isArray(tokens)||tokens.length>100||new Set(tokens).size!==tokens.length)throw new Error('첨부파일 목록을 확인하세요.');return tokens.map(id=>{const f=files.get(id);if(!f||f.owner!==owner(c)||f.account!==account)throw new Error('첨부파일을 다시 선택하세요.');return f;});}
 function publicFile(f){return {id:f.id,name:f.name,size:f.size,kind:f.url?'link':'file',url:f.url};}
 async function prepare(c,account,file,tokens){
  const existing=selected(c,account,tokens);if(existing.length>=100)throw new Error('한 메일에 첨부파일은 100개까지 추가할 수 있습니다.');
  const large=file.size>=LIMIT || existing.filter(f=>!f.url).reduce((n,f)=>n+f.size,0)+file.size>=LIMIT;
  const record={...file,id:randomUUID(),owner:owner(c),account};
  if(large){
   if(c.profile.provider==='mail')throw new Error('메일 단독 모드에서는 총 15MB 미만의 파일을 첨부할 수 있습니다. 대용량 링크 첨부는 NAS 연결이 필요합니다.');
   requireRemoteWrites(c);if(c.profile.provider!=='synology')throw new Error('대용량 첨부는 Synology File Station 공유 링크가 필요합니다.');
   if(file.remote)record.url=await operate(c,(store,signal)=>store.shareFile(file.remote,signal));
   else {
    // Synology's large-attachment flow stores local files in the user's home.
    // A random prefix avoids overwriting files already in the home directory.
    const directory='/home',name=randomUUID()+'-'+file.name;
    await operate(c,async(store,signal)=>store.upload(directory,name,await openAsBlob(file.local),{signal,overwrite:false}));
    record.remote=directory+'/'+name;
    record.url=await operate(c,(store,signal)=>store.shareFile(record.remote,signal));
   }
  }
  files.set(record.id,record);return publicFile(record);
 }
 return {
  async pick(account,tokens=[]){const c=needConnection();selected(c,account,tokens);const result=await dialog.showOpenDialog(window(),{title:'메일에 첨부할 파일 선택',properties:['openFile','multiSelections']});if(result.canceled)return [];
   const added=[],errors=[];for(const filename of result.filePaths){try{const local=await fs.realpath(filename),info=await fs.stat(local);if(!info.isFile())throw new Error('첨부할 파일을 선택하세요.');const item=await prepare(c,account,{local,name:path.basename(local),size:info.size,mtime:info.mtimeMs},[...tokens,...added.map(f=>f.id)]);added.push(item);}catch(error){errors.push(path.basename(filename)+': '+error.message);}}return {files:added,errors};
  },
  async nas(account,folder,filename,tokens=[]){const c=needConnection();if(c.profile.provider==='mail')throw new Error('NAS 파일 첨부는 NAS 연결이 필요합니다.');const {entries:[entry]}=await selectedEntries(c,'remote',folder,[filename]);if(entry.directory||!Number.isSafeInteger(entry.size)||entry.size<0)throw new Error('NAS 파일을 선택하세요.');return prepare(c,account,{remote:entry.path,name:entry.name,size:entry.size},tokens);},
  async resolve(account,tokens=[]){const c=needConnection(),items=selected(c,account,tokens),attachments=[],links=[];if(items.filter(f=>!f.url).reduce((n,f)=>n+f.size,0)>=LIMIT)throw new Error('일반 첨부가 15MB 이상입니다. 대용량 첨부로 다시 선택하세요.');
   for(const f of items){if(f.url){links.push({name:f.name,url:f.url,size:f.size});continue;}
    if(f.local){const info=await fs.stat(f.local);if(info.size!==f.size||info.mtimeMs!==f.mtime)throw new Error('첨부파일이 변경되었습니다. 다시 선택하세요.');attachments.push({filename:f.name,path:f.local});}
    else {const response=await operate(c,(store,signal)=>store.download(f.remote,signal));const reader=response.body.getReader(),chunks=[];let size=0;try{while(true){const next=await reader.read();if(next.done)break;size+=next.value.byteLength;if(size>=LIMIT)throw new Error('NAS 파일이 커졌습니다. 다시 선택해 대용량 첨부로 전환하세요.');chunks.push(next.value);}}finally{await reader.cancel().catch(()=>{});}attachments.push({filename:f.name,content:Buffer.concat(chunks)});}
   }return {attachments,links};
  },
  release(account,tokens=[]){const c=needConnection();for(const f of selected(c,account,tokens))files.delete(f.id);},
  discardAccount(account){for(const [id,f]of files)if(f.account===account)files.delete(id);}
 };
}
module.exports={createMailAttachments,LIMIT};
