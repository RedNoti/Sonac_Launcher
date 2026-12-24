'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');

test('timed-out login capability checks retry and publish a verified administrator result',async()=>{
 const source=fs.readFileSync(require.resolve('../src/main'),'utf8');
 let scheduled,published=0,attempts=0;
 const connection={abort:new AbortController(),nasAdmin:{admin:false,pending:true},store:{admin:{capabilities:async()=>{if(++attempts===1)throw Error('timeout');return {admin:true,resources:true};}}}};
 const context=vm.createContext({current:connection,AbortSignal,setTimeout:fn=>{scheduled=fn;return {unref(){}};},clearTimeout(){},publish(){published++;}});
 vm.runInContext(source.slice(source.indexOf('function retryNasAdmin('),source.indexOf('function uploadToNas(')),context);
 context.retryNasAdmin(connection);await scheduled();assert.equal(published,0);
 await scheduled();assert.equal(published,1);assert.equal(connection.nasAdmin.admin,true);
 context.current=null;await scheduled();assert.equal(published,1);
});
