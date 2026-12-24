'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const {APP_ID,stableIcon,details,repairShortcuts}=require('../src/platform/windows-shell');
test('Windows shell icon is outside versioned installs and identical icons are not replaced',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'sonac-shell-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const source=path.join(dir,'installer.ico');await fs.copyFile(require.resolve('../../../src/ui/assets/app.ico'),source);
 const asset=await stableIcon(source,path.join(dir,'LocalAppData','SonacLauncher','Assets'));const before=await fs.stat(asset);
 assert.equal(asset,await stableIcon(source,path.dirname(asset)));assert.equal((await fs.stat(asset)).mtimeMs,before.mtimeMs);
 const result=details('D:\\Apps\\sonac launcher.exe',asset,'sonac launcher');assert.equal(result.appId,APP_ID);assert.equal(result.appIconPath,asset);assert.equal(result.relaunchCommand,'"D:\\Apps\\sonac launcher.exe"');assert.equal(result.relaunchDisplayName,'sonac launcher');
});
test('repair updates only this launcher, preserves shortcut arguments, and repairs obsolete MSI icon references',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'sonac-pins-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const exe='D:\\Applications\\Sonac\\sonac launcher.exe',icon='C:\\Users\\me\\AppData\\Local\\SonacLauncher\\Assets\\launcher.ico';
 const links={ 'launcher.lnk':{target:exe,icon:'C:\\Windows\\Installer\\old-product\\icon.ico',args:'--user-flag',appUserModelId:''},
 'other.lnk':{target:'D:\\Other\\app.exe',icon:'other.ico'},
 'old.lnk':{target:'C:\\Old\\sonac launcher.exe',appUserModelId:APP_ID},
 'other-install.lnk':{target:'D:\\OtherSonac\\sonac launcher.exe',appUserModelId:APP_ID} };
 for(const name of Object.keys(links))await fs.writeFile(path.join(dir,name),'');
 const writes=[];const shell={readShortcutLink(file){return links[path.basename(file)];},writeShortcutLink(file,operation,patch){writes.push({name:path.basename(file),operation,patch});Object.assign(links[path.basename(file)],patch);return true;}};
 assert.equal(await repairShortcuts({shell,directories:[dir],executable:exe,icon,exists:async file=>!file.startsWith('C:\\Old')}),2);
 assert.deepEqual(writes.map(w=>w.name).sort(),['launcher.lnk','old.lnk']);assert.equal(links['launcher.lnk'].args,'--user-flag');assert(!Object.hasOwn(writes.find(w=>w.name==='launcher.lnk').patch,'args'));
 assert.equal(links['old.lnk'].target,exe);assert.equal(links['old.lnk'].icon,icon);
 assert.equal(await repairShortcuts({shell,directories:[dir],executable:exe,icon,exists:async()=>true}),0);
});
test('installer shortcut metadata defines the same stable app identity and relaunch icon',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'sonac-shortcut-properties-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));const file=path.join(dir,'props.idt');
 const {writeShortcutProperties}=await import('../scripts/windows-msi.mjs');await writeShortcutProperties(file,APP_ID);const text=await fs.readFile(file,'utf8');
 assert(text.includes(APP_ID));assert(text.includes('System.AppUserModel.RelaunchIconResource'));assert(text.includes('[LocalAppDataFolder]SonacLauncher\\Assets\\launcher.ico,0'));assert(text.includes('System.AppUserModel.RelaunchCommand'));
});
