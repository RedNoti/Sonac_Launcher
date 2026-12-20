'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync(require.resolve('../src/ui/nas/admin-ui.js'),'utf8');
const context=vm.createContext({});vm.runInContext(source.slice(0,source.indexOf('window.createNasAdminUI')),context);
const {nasCapacity:bytes,nasStorageModel:model}=context;
test('storage uses decimal MB, GB, TB and PB and keeps unknown values unknown',()=>{
 for(const [n,want]of [[1e6,'1 MB'],[1e9,'1 GB'],[4e12,'4 TB'],[2.5e15,'2.5 PB'],[999999999,'1 GB'],[0,'0 B'],[null,'—'],[-1,'—'],[Infinity,'—']])assert.equal(bytes(n),want);
});
test('disk cards follow explicit NAS relationships, even with reversed input order',()=>{
 const data={volumes:[{id:'v2',name:'/volume2',used:8e11,total:4e12},{id:'v1',name:'/volume1',used:1e12,total:4e12}],
  pools:[{id:'p1',name:'reuse_1',volumeIds:['v1'],diskIds:['sata1']},{id:'p2',name:'reuse_2',volumeIds:['v2'],diskIds:['sata2']}],disks:[{id:'sata1',name:'Drive 1'},{id:'sata2',name:'Drive 2'}]};
 const result=model(data);assert.equal(result.cards.length,2);assert.equal(result.cards[0].title,'디스크 2');assert.equal(result.cards[0].pool.id,'p2');
 assert.equal(result.cards[1].title,'디스크 1');assert.equal(result.summary.total,8e12);assert.equal(result.summary.used,1.8e12);assert.equal(result.summary.free,6.2e12);
});
test('RAID members never receive a duplicated volume usage and unknown links are never guessed',()=>{
 const data={volumes:[{id:'v',name:'/volume1',poolPath:'/dev/vg1',used:2e12,total:4e12}],pools:[{id:'p',spacePath:'/dev/vg1',diskIds:['d1','d2']}],disks:[{id:'d1',name:'Drive 1',total:4e12},{id:'d2',name:'Drive 2',total:4e12}]};
 const result=model(data);assert.equal(result.cards.length,1);assert.equal(result.cards[0].title,'/volume1');assert.equal(result.cards[0].disks.length,2);assert.equal(result.summary.total,4e12);
 delete data.volumes[0].poolPath;const unknown=model(data);assert.equal(unknown.cards.length,4);assert(unknown.cards.slice(1).every(c=>c.used===null));assert.equal(unknown.summary.total,4e12);
});
test('partial or invalid capacities are not summed as a complete healthy storage',()=>{
 const result=model({volumes:[{name:'ok',used:2,total:4},{name:'bad',used:8,total:4}]});
 assert.equal(result.summary.total,8);assert.equal(result.summary.used,null);assert.equal(result.summary.free,null);assert.equal(result.cards[1].percent,null);
 assert.equal(model({disks:[{id:'d',total:100}]}).summary.total,null);assert.equal(model({}).cards.length,0);
});
