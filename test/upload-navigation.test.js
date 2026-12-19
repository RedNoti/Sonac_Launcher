'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync(require.resolve('../src/ui/app.js'),'utf8');
test('uploads allow folder navigation and reopening File Station while other mutations remain blocked',()=>{
 const entered=[],listed=[],notices=[];
 const context=vm.createContext({transferring:true,transferDirection:'upload',browserPath:'/share',browserMode:'remote',state:{settings:{remote:'/share'}},browserFolders:{},
  navigate:fn=>fn(),loadFolder:path=>listed.push(path),enterBrowser:(mode,path)=>entered.push([mode,path]),toast:message=>notices.push(message)});
 vm.runInContext(source.slice(source.indexOf('function navigateFolder('),source.indexOf('function drawFavorites(')),context);
 vm.runInContext(source.slice(source.indexOf('function openBrowser('),source.indexOf('function enterBrowser(')),context);
 context.navigateFolder('/share/other');context.openBrowser('remote','/share');
 assert.deepEqual(listed,['/share/other']);assert.deepEqual(entered,[['remote','/share']]);
 context.openBrowser('picker','/share');assert.equal(entered.length,1);assert.equal(notices.length,1);
 context.transferDirection='delete';context.navigateFolder('/other');context.openBrowser('remote','/other');
 assert.equal(listed.length,1);assert.equal(entered.length,1);
});
