'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm'),fs=require('node:fs');
test('light appearance persists without a NAS connection and updates the window and terminal',async()=>{
 const source=fs.readFileSync(require.resolve('../src/main'),'utf8');
 const db={},nativeTheme={},messages=[],colors=[],terminalColors=[];let stored;
 const context=vm.createContext({db,nativeTheme,
  window:{isDestroyed:()=>false,setBackgroundColor:color=>colors.push(color)},
  terminalView:{setBackgroundColor:color=>terminalColors.push(color),webContents:{isDestroyed:()=>false,send:(...args)=>messages.push(args)}},
  workspace(){throw Error('Unexpected NAS workspace');},needConnection(){throw Error('Unexpected NAS login');},
  persist:async()=>{stored=JSON.parse(JSON.stringify(db));},installTray(){},publish(){},status:()=>({lightMode:db.lightMode===true}),scheduleSync(){},setLaunchAtLogin(){}});
 vm.runInContext(source.slice(source.indexOf('async function setPreference('),source.indexOf('function retryNetworkSoon(')),context);
 assert.equal((await context.setPreference('lightMode',true)).lightMode,true);
 assert.equal(stored.lightMode,true);assert.equal(nativeTheme.themeSource,'light');assert.equal(colors.at(-1),'#eef1f5');assert.equal(terminalColors.at(-1),'#eef1f5');assert.deepEqual(messages.at(-1),['launcher:appearance',true]);
 await context.setPreference('lightMode',false);assert.equal(stored.lightMode,false);assert.equal(nativeTheme.themeSource,'dark');
 context.persist=async()=>{throw Error('Disk full');};await assert.rejects(context.setPreference('lightMode',true),/Disk full/);assert.equal(db.lightMode,false);assert.equal(nativeTheme.themeSource,'dark');
 await assert.rejects(context.setPreference('lightMode','yes'),/설정 값/);
});

test('the shared appearance script is served to launcher, terminal and confirmation views',async()=>{
 const {serve}=require('../src/media/preview');
 for(const host of ['app','terminal','prompt']){
  const response=await serve(new Request('sonac://'+host+'/shared/theme.js'),host);
  assert.equal(response.status,200);assert((await response.text()).includes('setSonacTheme'));
 }
 assert.equal((await serve(new Request('sonac://terminal/app.js'),'terminal')).status,404);
});
