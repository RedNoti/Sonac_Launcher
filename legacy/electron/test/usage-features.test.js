'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {normalizeSelection,savedFeatures,modeForFeatures}=require('../src/app/usage-features');
test('all seven feature combinations retain the selected services and route to a compatible mode',()=>{
 for(const [features,mode]of [[['nas'],'nas'],[['server'],'server'],[['mail'],'mail'],[['nas','server'],'both'],[['nas','mail'],'nas'],[['server','mail'],'server'],[['nas','server','mail'],'both']]){
  assert.equal(modeForFeatures(features),mode);
  const saved=JSON.parse(JSON.stringify({usageMode:mode,usageFeatures:normalizeSelection(features)}));
  assert.deepEqual(savedFeatures(saved),features);
 }
 assert.deepEqual(normalizeSelection(['mail','nas','server']),['nas','server','mail']);
 for(const bad of [[],['invalid'],['mail','mail'],null,'all'])assert.throws(()=>normalizeSelection(bad),/하나 이상/);
});
test('existing installations retain NAS mail access while new selections can omit mail',()=>{
 assert.deepEqual(savedFeatures({usageMode:'nas'}),['nas','mail']);
 assert.deepEqual(savedFeatures({usageMode:'both'}),['nas','server','mail']);
 assert.deepEqual(savedFeatures({usageMode:'server'}),['server']);
 assert.deepEqual(savedFeatures({usageMode:'nas',usageFeatures:['nas']}),['nas']);
 assert.deepEqual(savedFeatures({}),[]);
});
