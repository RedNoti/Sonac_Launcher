'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../src/ui/app.js'),'utf8');
const handlers = source.slice(source.indexOf("for (const [id, action] of [['settings-backup-export'"),source.indexOf("$('signin-cancel-nas').addEventListener"));
function fixture(result) {
  const nodes = new Map(), calls = [], notices = [], restored = [];
  const $ = id => {if(!nodes.has(id))nodes.set(id,{addEventListener(type,handler){this[type]=handler;}});return nodes.get(id);};
  const page = vm.createContext({ $, api:{async backupSettings(action){calls.push(action);return result;}},
    busy:(_control,handler)=>handler, apply:(...args)=>restored.push(args),
    initialNasProfile:state=>state.nasProfiles?.[0],selectNas:profile=>restored.push(profile),toast:message=>notices.push(message),
    editingUsage:true,settingsOpen:true,browserMode:'remote',mailOpen:true,servicePage:'server' });
  vm.runInContext(handlers,page);return { $,page,calls,notices,restored };
}
test('settings and first-run import use the same restore path and return to the saved NAS selection',async()=>{
  for(const id of ['settings-backup-import','usage-backup-import']){
    const state={usageMode:'nas',connected:false,nasProfiles:[{id:'saved'}]};
    const f=fixture({state});await f.$(id).click();assert.deepEqual(f.calls,['import']);
    assert.equal(f.page.editingUsage,false);assert.equal(f.page.settingsOpen,false);assert.equal(f.page.browserMode,null);
    assert.deepEqual(f.restored,[[state,false],state.nasProfiles[0]]);
  }
});
test('file-picker cancellation changes no state and does not report success; export reports completion',async()=>{
  const f=fixture(null);await f.$('usage-backup-import').click();assert.equal(f.restored.length,0);assert.equal(f.notices.length,0);assert.equal(f.page.editingUsage,true);
  const saved=fixture({exported:true});await saved.$('settings-backup-export').click();assert.deepEqual(saved.calls,['export']);assert.equal(saved.restored.length,0);assert.equal(saved.notices.length,1);
});
