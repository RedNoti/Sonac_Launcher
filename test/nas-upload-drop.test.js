'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const helper = fs.readFileSync(require.resolve('../src/ui/nas/upload-drop.js'),'utf8');
const source = fs.readFileSync(require.resolve('../src/ui/app.js'),'utf8');
function fixture() {
  let time=0, next=0;
  const timers=new Map(), changes=[];
  const page=vm.createContext({window:{},performance:{now:()=>time},
    setTimeout(callback,delay){const id=++next;timers.set(id,{callback,at:time+delay});return id;},clearTimeout:id=>timers.delete(id)});
  vm.runInContext(helper,page);
  const controller=page.window.createNasUploadDrop({change:(...args)=>changes.push(args)});
  return {page,controller,changes,advance(ms){time+=ms;for(const [id,timer] of timers){if(timer.at<=time){timers.delete(id);timer.callback();}}}};
}
const folder=()=>({path:'/share/folder',folder:true,element:{}});
const point={x:200,y:150};
test('native window coordinates are converted to CSS pixels for every supported zoom',()=>{
  const {page}=fixture();
  for(const scale of [80,100,125,140]){
    const p=page.window.nasNativeDropPoint({x:200*scale/100,y:150*scale/100},scale);
    assert.equal(p.x,200);assert.equal(p.y,150);
  }
  assert.equal(page.window.nasNativeDropPoint(undefined),undefined);
  assert.equal(page.window.nasNativeDropPoint({x:NaN,y:20}),undefined);
});
test('a direct folder release is accepted without a hover delay or picker',()=>{
  const f=fixture(),target=folder();
  assert.equal(f.controller.resolve(target,point,true),target);
  assert.equal(f.changes.at(-1)[0],target);
});
test('blank-space drops use the current folder even after crossing a folder',()=>{
  const f=fixture(),target=folder(),current={path:'/share',element:{}};
  f.controller.resolve(target,point);f.advance(500);
  assert.equal(f.controller.resolve(current,point,true),current);
  f.controller.reset();
  assert.equal(f.controller.resolve(current,point,true),current);
});
test('leaving or a missing release target cannot reuse an earlier folder',()=>{
  const f=fixture(),target=folder();
  f.controller.resolve(target,point);f.controller.reset();
  assert.equal(f.controller.resolve(undefined,point,true),undefined);
  assert.equal(f.changes.at(-1)[0],undefined);
});
test('native drop handler uses corrected pointer position rather than a nearby or selected folder',()=>{
  const f=fixture(),uploads=[],handlers={},current={path:'/share',element:{}},target=folder();
  let underPointer=current,actualPoint;
  Object.assign(f.page,{state:{uiScale:125},nasUploadDrop:f.controller,
    document:{querySelector:()=>null,elementFromPoint(x,y){actualPoint={x,y};return underPointer;}},
    nasDropZone:{contains:()=>true},$:(id)=>({hidden:id==='ai-home'}),canDropOnNas:()=>true,browserPath:'/share',
    nasDropDestination:event=>event.target,uploadNasFiles:(...args)=>uploads.push(args),toast:()=>{}});
  f.page.window.addEventListener=(type,handler)=>{handlers[type]=handler;};
  vm.runInContext(source.slice(source.indexOf('function finishNasUploadDrop('),source.indexOf("nasDropZone.addEventListener('dragstart'")),f.page);
  vm.runInContext(source.slice(source.indexOf("window.addEventListener('sonac-native-drop'")),f.page);
  const native=(phase,id)=>handlers['sonac-native-drop']({detail:{phase,id,position:{x:250,y:187.5}}});
  native('drop','blank');assert.deepEqual(actualPoint,point);assert.deepEqual(uploads,[['/share','blank']]);
  underPointer=target;native('over');underPointer=current;native('drop','outside');assert.deepEqual(uploads.at(-1),['/share','outside']);
  underPointer=target;native('drop','intentional');assert.deepEqual(uploads.at(-1),['/share/folder','intentional']);
  native('over');native('leave');underPointer=current;native('drop','after-leave');assert.deepEqual(uploads.at(-1),['/share','after-leave']);
});
