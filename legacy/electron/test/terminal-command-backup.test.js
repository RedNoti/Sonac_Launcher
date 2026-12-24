'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),vm=require('node:vm');
const backup=require('../src/terminal/terminal-command-backup');
const item={id:'existing-id',name:'서버 상태',category:'운영',command:'ssh user@server.example "systemctl status app"'};

test('command backup round-trips names, categories and command text without machine-specific IDs',()=>{
 const encoded=backup.serialize([item]);
 assert(!encoded.includes(item.id));
 assert.deepEqual(backup.parse(Buffer.from(encoded)),[{name:item.name,category:item.category,command:item.command}]);
 assert.deepEqual(backup.parse('\uFEFF'+encoded),backup.parse(encoded));
});

test('command import merges without overwriting and rejects invalid or oversized backups atomically',()=>{
 const other={...item,command:'git status'};
 const result=backup.merge([item],[item,other,other]);
 assert.equal(result.added,1);assert.equal(result.skipped,2);assert.deepEqual(result.commands[0],item);
 assert.notEqual(result.commands[1].id,item.id);
 assert.equal(result.commands[1].command,'git status');
 const full=Array.from({length:100},(_,i)=>({...item,id:String(i),name:'command '+i}));
 assert.throws(()=>backup.merge(full,[other]),/100개/);assert.equal(full.length,100);
 for(const input of ['not json',JSON.stringify({format:'other',version:1,commands:[]}),JSON.stringify({format:'sonac-terminal-commands',version:2,commands:[]})])assert.throws(()=>backup.parse(input));
 assert.throws(()=>backup.parse(Buffer.alloc(backup.MAX_BYTES+1)),/4MB/);
 assert.throws(()=>backup.parse(Buffer.from([255])),/UTF-8/);
 assert.throws(()=>backup.parse(JSON.stringify({format:'sonac-terminal-commands',version:1,commands:[{...item,command:'echo hello\nexit'}]})),/한 줄/);
});

test('terminal backup handlers save only commands, merge from a selected file and keep settings on cancel or invalid input',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'terminal-backup-'));
 const filename=path.join(dir,'commands.json'),handlers={},db={terminalCommands:[item],otherPrivateSetting:'not-exported'};
 let canceled=false,saves=0;
 try{
  const source=await fs.readFile(require.resolve('../src/main.js'),'utf8');
  const start=source.indexOf("  bind('terminalCommandExport'");
  const end=source.indexOf("  bind('terminalStart'",start);
  vm.runInNewContext(source.slice(start,end),{bind:(name,fn)=>handlers[name]=fn,needTerminalSession(){},applyingUpdate:false,
   dialog:{showSaveDialog:async()=>({canceled,filePath:filename}),showOpenDialog:async()=>({canceled,filePaths:[filename]})},window:null,
   app:{getPath:()=>dir},path,fs,db,terminalBackup:backup,Buffer,writeJson:async(file,data)=>fs.writeFile(file,data),
   saveTerminalCommands:async commands=>{saves++;db.terminalCommands=commands;return commands;}});
  const exported=await handlers.terminalCommandExport();assert.equal(exported.count,1);
  assert(!(await fs.readFile(filename,'utf8')).includes('not-exported'));
  await fs.writeFile(filename,backup.serialize([item,{...item,name:'Git',command:'git status'}]));
  const imported=await handlers.terminalCommandImport();assert.equal(imported.added,1);assert.equal(imported.skipped,1);assert.equal(db.terminalCommands.length,2);assert.equal(saves,1);
  const preserved=db.terminalCommands;
  await fs.writeFile(filename,'invalid');await assert.rejects(handlers.terminalCommandImport(),/JSON/);assert.equal(db.terminalCommands,preserved);assert.equal(saves,1);
  canceled=true;assert.equal(await handlers.terminalCommandImport(),null);assert.equal(await handlers.terminalCommandExport(),null);assert.equal(db.terminalCommands,preserved);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});
