'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const {createHash}=require('node:crypto');
const {downloadSelection}=require('../src/sync/sync');
async function fixture(t){const folder=await fs.mkdtemp(path.join(os.tmpdir(),'sonac-multi-download-'));t.after(()=>fs.rm(folder,{recursive:true,force:true}));return fs.realpath(folder);}
const signal=()=>new AbortController().signal;
test('eight selected videos download on a volume that rejects hard links with EISDIR',async t=>{
 const root=await fixture(t),entries=Array.from({length:8},(_,i)=>({name:`PXL_${i}.mp4`,path:`/Videos/PXL_${i}.mp4`,size:5,directory:false}));
 t.mock.method(fs,'link',async()=>{throw Object.assign(Error('hard links unavailable'),{code:'EISDIR'});});
 const result=await downloadSelection({download:async()=>new Response('video')},entries,root,signal());
 assert.equal(result.downloaded,8);assert.equal(result.errors,0);
 for(const entry of entries)assert.equal(await fs.readFile(path.join(root,entry.name),'utf8'),'video');
 assert.equal((await fs.readdir(root)).filter(n=>n.endsWith('.part')).length,0);
});
test('hard-link fallback preserves existing files and reports same-name directories',async t=>{
 const root=await fixture(t);await fs.writeFile(path.join(root,'keep.mp4'),'local');await fs.mkdir(path.join(root,'folder.mp4'));
 t.mock.method(fs,'link',async()=>{throw Object.assign(Error('unavailable'),{code:'EISDIR'});});
 let requests=0;const entries=['keep.mp4','folder.mp4','new.mp4'].map(name=>({name,path:'/Videos/'+name,size:5}));
 const result=await downloadSelection({download:async()=>{requests++;return new Response('video');}},entries,root,signal());
 assert.equal(result.downloaded,1);assert.equal(result.skipped,1);assert.equal(result.errors,1);assert.equal(requests,1);
 assert.equal(await fs.readFile(path.join(root,'keep.mp4'),'utf8'),'local');assert((await fs.stat(path.join(root,'folder.mp4'))).isDirectory());
});
test('signed files retain hash verification before falling back to exclusive copies',async t=>{
 const root=await fixture(t),sha256=createHash('sha256').update('video').digest('hex');
 t.mock.method(fs,'link',async()=>{throw Object.assign(Error('unavailable'),{code:'EISDIR'});});
 const result=await downloadSelection({download:async()=>new Response('video')},[{name:'signed.mp4',path:'/signed.mp4',size:5,sha256}],root,signal());
 assert.equal(result.downloaded,1);assert.equal(await fs.readFile(path.join(root,'signed.mp4'),'utf8'),'video');
 const bad=await downloadSelection({download:async()=>new Response('wrong')},[{name:'bad.mp4',path:'/bad.mp4',size:5,sha256}],root,signal());
 assert.equal(bad.errors,1);await assert.rejects(fs.stat(path.join(root,'bad.mp4')),{code:'ENOENT'});
});

test('interrupted downloads retry before committing and clean up partial files', async t => {
  const root = await fixture(t);
  const { downloadFile } = require('../src/sync/sync');
  const destination = path.join(root, 'keep.txt');
  await fs.writeFile(destination, 'previous');
  let attempts = 0;
  const store = {
    async download() {
      attempts++;
      assert.equal(await fs.readFile(destination, 'utf8'), 'previous');
      assert.deepEqual(await fs.readdir(root), ['keep.txt']);
      if (attempts === 2) return new Response('complete');
      let sent = false;
      return new Response(new ReadableStream({
        pull(controller) {
          if (sent) controller.error(new TypeError('terminated', { cause: { code: 'UND_ERR_SOCKET' } }));
          else {
            sent = true;
            controller.enqueue(Buffer.from('partial'));
          }
        }
      }));
    }
  };
  const row = { name: 'keep.txt', path: '/Shared/keep.txt', size: 8, sha256: createHash('sha256').update('complete').digest('hex') };
  assert.equal(await downloadFile(store, row, destination, { root, replace: true, signal: signal() }), true);
  assert.equal(await fs.readFile(destination, 'utf8'), 'complete');
  assert.deepEqual(await fs.readdir(root), ['keep.txt']);
  assert.equal(attempts, 2);
});
