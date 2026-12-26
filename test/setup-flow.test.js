'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const source = fs.readFileSync(require.resolve('../src/ui/app.js'), 'utf8');
for (const [selection, expected] of [
  [['nas'],['welcome','purpose','nas-address','nas-account','apps','notice','done']],
  [['server'],['welcome','purpose','server','apps','notice','done']],
  [['nas','server'],['welcome','purpose','server','nas-address','nas-account','apps','notice','done']],
  [['mail'],['welcome','purpose','done']],
  [['nas','mail'],['welcome','purpose','nas-address','nas-account','apps','notice','done']],
  [['server','mail'],['welcome','purpose','server','apps','notice','done']],
  [['nas','server','mail'],['welcome','purpose','server','nas-address','nas-account','apps','notice','done']]
]) {
  test('first-run '+selection.join('+')+' includes the correct account steps and tutorials', async () => {
    const inputs = [{id:'name'}, {id:'url'}];
    const slots = { 'nas-name-label':inputs[0], 'address-label':inputs[1], 'usage-address-slot':{ append(...values) { this.fields=values; } } };
    const context = vm.createContext({usageStep:0,usageConnection:undefined,loginMode:'register',
      selectedUsageFeatures:()=>selection, $:id=>slots[id], placeUsageAccount(){},
      async moveUsageStep(step) { context.usageStep=step; }
    });
    vm.runInContext(source.slice(source.indexOf('function usageStage()'), source.indexOf('function drawUsage()')), context);
    assert.deepEqual(Array.from(context.usageFlow()), expected);
    for (const stage of expected) { await context.goUsageStage(stage); assert.equal(context.usageStage(), stage); }
    if (selection.includes('nas')) assert.deepEqual(slots['usage-address-slot'].fields,inputs);
  });
}

test('setup holds the next step hidden during the animation delay instead of showing it twice', async () => {
  let entering;
  const heading={focus(){}};
  const steps=[0,1].map(()=>({hidden:false,inert:false,classList:{contains:()=>false},querySelector:()=>heading,animate(_frames,options){if(options.delay)entering=options;return {finished:Promise.resolve(),cancel(){}};}}));
  const context=vm.createContext({usageMoving:false,usageSaving:false,usageStep:0,drawUsage(){},drawConnectionForm(){},placeUsageAccount(){},matchMedia:()=>({matches:false}),$:()=>({querySelectorAll:()=>steps})});
  vm.runInContext(source.slice(source.indexOf('async function moveUsageStep('),source.indexOf('async function advanceUsageAccount(')),context);
  await context.moveUsageStep(1);
  assert.equal(entering.fill,'backwards');assert(entering.delay>0);
  assert.equal(steps[0].hidden,true);assert.equal(steps[1].inert,false);
});


test('NAS form normalizes bare addresses while preserving explicit HTTPS ports',()=>{
  const input={value:''};const context=vm.createContext({login:{url:input},URL});
  vm.runInContext(source.slice(source.indexOf('function normalizeNasAddressInput()'),source.indexOf("login.url.addEventListener('blur', normalizeNasAddressInput)")),context);
  for(const [value,expected] of [
    ['sonaccloud.com','https://sonaccloud.com'],
    ['  vuzagroup.synology.me  ','https://vuzagroup.synology.me:5001'],
    ['vuzagroup.synology.me:5001','https://vuzagroup.synology.me:5001'],
    ['https://vuzagroup.synology.me:443/','https://vuzagroup.synology.me'],
    ['https://vuzagroup.synology.me','https://vuzagroup.synology.me'],
    ['https://vuzagroup.synology.me:8443','https://vuzagroup.synology.me:8443'],
    ['sample.quickconnect.to','https://sample.quickconnect.to'],
    ['quickconnect.to/sample','https://quickconnect.to/sample'],
  ]){input.value=value;context.normalizeNasAddressInput();assert.equal(input.value,expected);}
});
