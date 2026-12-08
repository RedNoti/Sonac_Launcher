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
    const context = vm.createContext({usageStep:0,usageConnection:undefined,
      selectedUsageFeatures:()=>selection, $:id=>slots[id], placeUsageAccount(){},
      async moveUsageStep(step) { context.usageStep=step; }
    });
    vm.runInContext(source.slice(source.indexOf('function usageStage()'), source.indexOf('function drawUsage()')), context);
    assert.deepEqual(Array.from(context.usageFlow()), expected);
    for (const stage of expected) { await context.goUsageStage(stage); assert.equal(context.usageStage(), stage); }
    if (selection.includes('nas')) assert.deepEqual(slots['usage-address-slot'].fields,inputs);
  });
}
