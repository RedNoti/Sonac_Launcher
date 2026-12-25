'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const code=fs.readFileSync(require.resolve('../src/ui/nas/file-thumbnails.js'),'utf8');
const flush=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(){
  let observer,urlId=0;
  const loads=[],revoked=[];
  const page=vm.createContext({window:{},AbortController,setTimeout,clearTimeout,queueMicrotask,
    URL:{createObjectURL:()=>`blob:thumb-${++urlId}`,revokeObjectURL:url=>revoked.push(url)},
    IntersectionObserver:class{constructor(callback){observer=this;this.callback=callback;this.targets=new Set();}observe(element){this.targets.add(element);}unobserve(element){this.targets.delete(element);}disconnect(){this.targets.clear();}},
    document:{createElement(){const events={};return {addEventListener:(name,callback)=>events[name]=callback,set src(url){this.url=url;queueMicrotask(()=>events.load?.());}};}}});
  vm.runInContext(code,page);
  const controller=page.window.createFileThumbnails({load:(...args)=>new Promise((resolve,reject)=>loads.push({args,resolve,reject})),render:async()=>({size:100})});
  controller.reset('nas-a');
  const art=()=>({isConnected:true,children:['original-icon'],classList:{add(){}},replaceChildren(...children){this.children=children;}});
  const file=(name='photo.png',modified=1)=>({name,path:'/share/'+name,size:1024,modified});
  return {controller,loads,revoked,art,file,visible(element){observer.callback([{target:element,isIntersecting:true}]);},get observed(){return observer.targets;}};
}
test('thumbnails are lazy and limited to two concurrent reads; unsupported entries keep their icons',async()=>{
  const f=fixture();
  const supported=Array.from({length:4},(_,i)=>({element:f.art(),file:f.file(i+'.png')}));
  for(const item of supported)f.controller.observe(item.element,item.file,'remote','/share');
  f.controller.observe(f.art(),f.file('program.exe'),'remote','/share');
  f.controller.observe(f.art(),{...f.file('folder'),directory:true},'remote','/share');
  assert.equal(f.loads.length,0);assert.equal(f.observed.size,4);
  for(const item of supported)f.visible(item.element);
  assert.equal(f.loads.length,2);
  f.loads[0].resolve({kind:'image'});await flush();assert.equal(f.loads.length,3);
  assert.notEqual(supported[0].element.children[0],'original-icon');
  f.controller.clear();for(const job of f.loads)job.resolve(null);await flush();
});
test('read errors and unavailable thumbnails keep the exact existing type icon',async()=>{
  const f=fixture(),first=f.art(),second=f.art();
  f.controller.observe(first,f.file('bad.jpg'),'remote','/share');f.visible(first);
  f.controller.observe(second,f.file('unsupported.psd'),'remote','/share');f.visible(second);
  f.loads[0].reject(Error('No thumbnail'));f.loads[1].resolve(null);await flush();
  assert.deepEqual(first.children,['original-icon']);assert.deepEqual(second.children,['original-icon']);
  f.controller.clear();
});
test('folder/account changes discard stale results and revoke cached URLs',async()=>{
  const f=fixture(),old=f.art();f.controller.observe(old,f.file(),'remote','/share');f.visible(old);
  f.controller.reset('nas-b');f.loads[0].resolve({kind:'image'});await flush();
  assert.deepEqual(old.children,['original-icon']);
  const next=f.art();f.controller.observe(next,f.file(),'remote','/share');f.visible(next);f.loads[1].resolve({kind:'image'});await flush();
  assert.notEqual(next.children[0],'original-icon');
  f.controller.reset('nas-c');assert.deepEqual(f.revoked,['blob:thumb-1']);f.controller.clear();
});
test('unchanged files reuse small thumbnails; modified files request a new preview',async()=>{
  const f=fixture(),first=f.art();f.controller.observe(first,f.file(),'local','/share');f.visible(first);f.loads[0].resolve({kind:'image'});await flush();
  f.controller.reset('nas-a');const cached=f.art();f.controller.observe(cached,f.file(),'local','/share');await flush();
  assert.equal(f.loads.length,1);assert.notEqual(cached.children[0],'original-icon');
  const modified=f.art();f.controller.observe(modified,f.file('photo.png',2),'local','/share');f.visible(modified);assert.equal(f.loads.length,2);
  f.controller.clear();f.loads[1].resolve(null);await flush();
});
