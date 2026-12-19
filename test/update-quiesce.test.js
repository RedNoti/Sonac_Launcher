'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync(require.resolve('../src/main'),'utf8');
const tick=()=>new Promise(resolve=>setImmediate(resolve));

function installer(){
 const handlers={},current={abort:new AbortController(),backgroundSyncAbort:new AbortController()};
 let timeout,quit=0,rescheduled=0;
 const context=vm.createContext({bind:(name,fn)=>{handlers[name]=fn;},current,applyingUpdate:false,quitting:false,restoringLogin:false,connecting:false,
  update:{phase:'ready'},updater:{prepare:async()=>{}},publish(){},syncJob:null,layoutJob:null,pendingOperations:new Set(),areaJobs:new Map(),serverSession:null,
  timer:null,areaTimer:null,updateWaitingForTasks:false,restartForUpdate:false,AbortController,
  clearTimeout(){},setTimeout:fn=>{timeout=fn;return 1;},scheduleSync(){rescheduled++;},scheduleAreas(){rescheduled++;},app:{quit(){quit++;}}});
 vm.runInContext(source.slice(source.indexOf("  bind('installUpdate'"),source.indexOf("  bind('login'")),context);
 return {context,current,run:handlers.installUpdate,timeout:()=>timeout(),quit:()=>quit,rescheduled:()=>rescheduled};
}

test('restart pauses automatic sync without cancelling login or manual file operations',async()=>{
 const h=installer();let finish;
 const manual=new Promise(resolve=>{finish=()=>{h.context.pendingOperations.delete(manual);resolve();};});
 h.context.pendingOperations.add(manual);
 const running=h.run(true);await tick();
 assert.equal(h.current.backgroundSyncAbort.signal.aborted,true);
 assert.equal(h.current.abort.signal.aborted,false);
 assert.equal(h.context.updateWaitingForTasks,true);assert.equal(h.quit(),0);
 finish();await running;assert.equal(h.quit(),1);assert.equal(h.context.updateWaitingForTasks,false);
});

test('a manual transfer timeout restores future automatic sync and reports a reason',async()=>{
 const h=installer(),previous=h.current.backgroundSyncAbort;
 h.context.pendingOperations.add(new Promise(()=>{}));
 const running=h.run(true);await tick();h.timeout();
 await assert.rejects(running,/파일 작업이 진행/);
 assert.equal(h.quit(),0);assert.equal(h.context.applyingUpdate,false);assert.equal(h.context.updateWaitingForTasks,false);
 assert.notEqual(h.current.backgroundSyncAbort,previous);assert.equal(h.current.backgroundSyncAbort.signal.aborted,false);
 assert.equal(h.rescheduled(),2);
});

test('background sync cancellation reaches the active NAS operation and preserves login',async()=>{
 const current={abort:new AbortController()};let networkSignal,scheduled=0;
 const context=vm.createContext({current,applyingUpdate:false,quitting:false,syncJob:null,layoutJob:null,configuring:false,timer:null,AbortController,AbortSignal,db:{},
  workspace:()=>({local:'/tmp/sync',remote:'/share'}),scheduleSync(){scheduled++;},publish(){},clearTimeout(){},
  syncInFolder:(_path,fn)=>Promise.resolve().then(fn),operate:(_c,fn)=>fn({},current.abort.signal),
  scanMissing:(_store,_settings,signal)=>{networkSignal=signal;return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));},
  persist:async()=>{},displayError:e=>e.message});
 vm.runInContext(source.slice(source.indexOf('function runSync('),source.indexOf('function displayError(')),context);
 const running=context.runSync();await tick();assert(networkSignal);
 context.applyingUpdate=true;current.backgroundSyncAbort.abort(Error('update pause'));await running;
 assert.equal(networkSignal.aborted,true);assert.equal(current.abort.signal.aborted,false);assert.equal(current.sync.running,false);assert.equal(current.sync.errors,0);
 assert.equal(context.syncJob,null);assert.equal(scheduled,1);
});
