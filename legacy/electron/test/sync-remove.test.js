'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises');
const vm=require('node:vm'),os=require('node:os'),path=require('node:path');
const source=require('node:fs').readFileSync(require.resolve('../src/main'),'utf8');
const implementation=source.slice(source.indexOf('async function removeSyncRegistration('),source.indexOf('function folderKey('));
function setup(){
 const area={id:'nas',groupId:'one',name:'문서',source:'nas',local:'/pc/docs',remote:'/nas/docs',automatic:true};
 const other={id:'github',groupId:'two',name:'코드',source:'github',repository:'example/code',local:'/pc/code'};
 const settings={remote:'/nas/base',local:'/pc/base',automatic:true,last:{downloaded:2},integrityKey:'public-key',integrityRevision:'r1',layout:{links:{github:'https://github.com/example'}},mediaFolders:{audio:'/Music'},areas:[area,other],syncGroups:[{id:'one',name:'문서'},{id:'two',name:'코드'}]};
 const connection={abort:new AbortController(),sync:{downloaded:2}},events=[],saved=[];
 const context={workspace:()=>settings,areaById:(_,id)=>{const a=settings.areas.find(a=>a.id===id);if(!a)throw Error('없음');return a;},groupById:(_,id)=>{const g=settings.syncGroups.find(g=>g.id===id);if(!g)throw Error('없음');return g;},
  areaJobs:new Map(),syncJob:null,layoutJob:null,configuring:false,
  confirmChange:async(_,details)=>{events.push(['confirm',details]);return true;},persist:async()=>saved.push(JSON.parse(JSON.stringify(settings))),
  scheduleSync:()=>events.push(['schedule-base']),scheduleAreas:()=>events.push(['schedule-areas']),installTray:()=>events.push(['tray']),publish:()=>events.push(['publish'])};
 vm.createContext(context);vm.runInContext(implementation,context);
 return {settings,connection,context,events,saved,area,other,remove:(kind,id)=>context.removeSyncRegistration(connection,kind,id)};
}
test('removing an individual registration persists it and publishes the removal immediately',async()=>{
 const s=setup();assert.equal(await s.remove('area','nas'),true);
 assert.deepEqual(s.settings.areas,[s.other]);assert.equal(s.saved[0].areas.length,1);
 assert.equal(s.events.at(-1)[0],'publish');assert(s.events[0][1].detail.includes('파일은 유지'));
 assert.equal(s.settings.remote,'/nas/base');assert.equal(s.settings.syncGroups.length,2);
});
test('base unregistration clears the binding and automatic sync while preserving PC and NAS files and unrelated settings',async t=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'sonac-unregister-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));
 const s=setup();const local=path.join(directory,'pc'),remote=path.join(directory,'nas');
 for(const folder of [local,remote]){await fs.mkdir(folder);await fs.writeFile(path.join(folder,'keep.txt'),'keep this content');}
 Object.assign(s.settings,{local,remote});const layout=s.settings.layout,media=s.settings.mediaFolders;
 assert.equal(await s.remove('area','base'),true);
 assert.equal(s.settings.remote,'');assert.equal(s.settings.local,'');assert.equal(s.settings.automatic,false);
 assert.equal(s.settings.last,null);assert.equal(s.connection.sync,null);assert.equal(s.settings.integrityKey,undefined);assert.equal(s.settings.integrityRevision,undefined);
 assert.equal(s.settings.layout,layout);assert.equal(s.settings.mediaFolders,media);assert.equal(s.settings.areas.length,2);
 assert.equal(s.saved[0].automatic,false);assert.equal(s.context.configuring,false);
 for(const folder of [local,remote])assert.equal(await fs.readFile(path.join(folder,'keep.txt'),'utf8'),'keep this content');
});
test('a nonempty group can be removed with its registrations while preserving other groups',async()=>{
 const s=setup();s.settings.areas.push({...s.area,id:'nas-two'});
 assert.equal(await s.remove('group','one'),true);
 assert.deepEqual(s.settings.areas,[s.other]);assert.equal(s.settings.syncGroups.length,1);assert.equal(s.settings.syncGroups[0].id,'two');
 assert(s.events[0][1].message.includes('2개'));assert.equal(s.settings.remote,'/nas/base');
});
test('cancelling base, area or group removal leaves all registrations intact',async()=>{
 for(const [kind,id] of [['area','base'],['area','nas'],['group','one']]){
  const s=setup(),before=JSON.stringify(s.settings);s.context.confirmChange=async()=>false;
  assert.equal(await s.remove(kind,id),false);assert.equal(JSON.stringify(s.settings),before);assert.equal(s.saved.length,0);assert.equal(s.events.length,0);
 }
});
test('running sync blocks deletion both before and after the confirmation',async()=>{
 for(const [kind,id] of [['area','base'],['area','nas'],['group','one']])for(const duringPrompt of [false,true]){
  const s=setup(),before=JSON.stringify(s.settings);const start=()=>{if(id==='base')s.context.syncJob={};else s.context.areaJobs.set('nas',{});};
  if(duringPrompt)s.context.confirmChange=async()=>{start();return true;};else start();
  await assert.rejects(s.remove(kind,id),/끝난 뒤/);assert.equal(JSON.stringify(s.settings),before);assert.equal(s.saved.length,0);
 }
 const s=setup();s.connection.syncingAll=true;await assert.rejects(s.remove('group','one'),/끝난 뒤/);
});
test('a changed base or group cannot silently lose a new registration while confirmation is open',async()=>{
 const base=setup();base.context.confirmChange=async()=>{base.settings.remote='/nas/new';return true;};
 await assert.rejects(base.remove('area','base'),/변경/);assert.equal(base.settings.remote,'/nas/new');
 const group=setup();group.context.confirmChange=async()=>{group.settings.areas.push({...group.area,id:'new'});return true;};
 await assert.rejects(group.remove('group','one'),/변경/);assert.equal(group.settings.areas.length,3);
});
test('failed settings persistence restores the registration and releases base configuration state',async()=>{
 for(const [kind,id] of [['area','base'],['area','nas'],['group','one']]){
  const s=setup(),before=JSON.stringify(s.settings);s.context.persist=async()=>{throw Error('Disk full');};
  await assert.rejects(s.remove(kind,id),/Disk full/);assert.deepEqual(JSON.parse(JSON.stringify(s.settings)),JSON.parse(before));
  assert.equal(s.context.configuring,false);assert(!s.events.some(e=>e[0]==='publish'));
 }
});
