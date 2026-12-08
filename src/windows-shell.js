'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const APP_ID='kr.sonac.launcher';
async function stableIcon(source,directory) {
 const target=path.join(directory,'launcher.ico');
 const bytes=await fs.readFile(source);await fs.mkdir(directory,{recursive:true});
 const old=await fs.readFile(target).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
 if(old?.equals(bytes))return target;
 const temp=target+'.'+process.pid+'.tmp';
 try{await fs.writeFile(temp,bytes);await fs.rename(temp,target);}finally{await fs.rm(temp,{force:true}).catch(()=>{});}
 return target;
}
function details(executable,icon,displayName){return {appId:APP_ID,appIconPath:icon,appIconIndex:0,relaunchCommand:'"'+executable+'"',relaunchDisplayName:displayName};}
function samePath(a,b){return typeof a==='string'&&typeof b==='string'&&path.win32.normalize(a).toLowerCase()===path.win32.normalize(b).toLowerCase();}
async function repairShortcuts({shell,directories,executable,icon,exists=async file=>fs.access(file).then(()=>true,()=>false)}) {
 let repaired=0;
 for(const directory of directories){
  const names=await fs.readdir(directory).catch(error=>{if(error.code==='ENOENT')return [];throw error;});
  for(const name of names){if(!name.toLowerCase().endsWith('.lnk'))continue;
   const filename=path.join(directory,name);let link;try{link=shell.readShortcutLink(filename);}catch{continue;}
   const same=samePath(link.target,executable);
   const stale=!same&&link.appUserModelId===APP_ID&&path.win32.basename(link.target||'').toLowerCase()===path.win32.basename(executable).toLowerCase()&&!await exists(link.target);
   if(!same&&!stale)continue;
   if(!stale&&samePath(link.icon,icon)&&link.iconIndex===0&&link.appUserModelId===APP_ID)continue;
   const patch={icon,iconIndex:0,appUserModelId:APP_ID};
   if(stale)Object.assign(patch,{target:executable,cwd:path.win32.dirname(executable)});
   if(shell.writeShortcutLink(filename,'update',patch))repaired++;
  }
 }
 return repaired;
}
module.exports={APP_ID,stableIcon,details,repairShortcuts};
