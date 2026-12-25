'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { spawn } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');

const chrome = [process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(file => file && existsSync(file));

test('image, PDF, text and Word thumbnails render while unsupported or broken files keep icons', {skip:!chrome,timeout:30000}, async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'sonac-thumbnail-render-'));
  const browser = spawn(chrome, ['--headless', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--remote-debugging-port=0', '--user-data-dir=' + path.join(directory, 'profile'), 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let socket;
  t.after(async () => { socket?.close(); browser.kill(); await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const endpoint = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Chrome startup timeout')), 15000);
    let log = '';
    browser.stderr.on('data', bytes => { log += bytes; const match = /DevTools listening on (ws:\/\/\S+)/u.exec(log); if (match) { clearTimeout(timer); resolve(match[1]); } });
    browser.once('error', error => { clearTimeout(timer); reject(error); });
  });
  socket = new WebSocket(endpoint);
  await new Promise(resolve => socket.addEventListener('open', resolve, { once: true }));
  let next = 0;
  const pending = new Map();
  socket.addEventListener('message', event => { const reply = JSON.parse(event.data); const item = pending.get(reply.id); if (item) { pending.delete(reply.id); reply.error ? item.reject(Error(reply.error.message)) : item.resolve(reply.result); } });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => { const id = ++next; const timer = setTimeout(() => { pending.delete(id); reject(Error('Chrome command timed out: '+method)); }, 10000); pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } }); socket.send(JSON.stringify({ id, method, params, sessionId })); });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const command = (method, params) => send(method, params, sessionId);
  const evaluate = async expression => {
    const reply = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (reply.exceptionDetails) throw Error(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text);
    return reply.result.value;
  };


  const http=require('node:http');
  const css=await fs.readFile(require.resolve('../src/ui/styles/style.css'),'utf8');
  const html='<style>'+css+'</style><ul class="file-grid" id="grid"></ul><script src="/nas/file-thumbnails.js"></script>';
  const server=http.createServer(async(request,response)=>{
    try{
      const pathname=new URL(request.url,'http://localhost').pathname;
      if(pathname==='/'){response.setHeader('Content-Type','text/html');response.end(html);return;}
      const file=pathname.startsWith('/vendor/pdfjs/') ? path.join(process.cwd(),'node_modules/pdfjs-dist',pathname.slice('/vendor/pdfjs/'.length)) :
        pathname==='/vendor/fflate.mjs' ? path.join(process.cwd(),'node_modules/fflate/esm/browser.js') :
        ['/nas/file-thumbnails.js','/media/thumbnail-ui.mjs'].includes(pathname) ? path.join(process.cwd(),'src/ui',pathname):null;
      if(!file){response.statusCode=404;response.end();return;}
      response.setHeader('Content-Type',/\.m?js$/u.test(file)?'text/javascript':'application/octet-stream');response.end(await fs.readFile(file));
    }catch{response.statusCode=404;response.end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
  await command('Page.enable');await command('Page.navigate',{url:'http://127.0.0.1:'+server.address().port+'/'});
  for(let i=0;!await evaluate('typeof createFileThumbnails==="function"');i++){assert(i<80);await new Promise(r=>setTimeout(r,25));}
  const stream='BT /F1 18 Tf 24 110 Td (Preview) Tj ET';
  const pdf=Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 140 176] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj\n4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n5 0 obj << /Length '+stream.length+' >> stream\n'+stream+'\nendstream endobj\ntrailer << /Root 1 0 R >>\n%%EOF').toString('base64');
  await evaluate(`(async()=>{
    const c=document.createElement('canvas');c.width=160;c.height=100;const ctx=c.getContext('2d');ctx.fillStyle='#2f66d8';ctx.fillRect(0,0,160,100);ctx.fillStyle='#fff';ctx.font='22px sans-serif';ctx.fillText('IMAGE',38,58);
    const {zipSync,strToU8}=await import('/vendor/fflate.mjs');const word=zipSync({'word/document.xml':strToU8('<w:document xmlns:w="urn:word"><w:p><w:t>Document preview</w:t></w:p></w:document>')});
    const base64=bytes=>btoa(String.fromCharCode(...bytes));
    const items={png:{kind:'image',mime:'image/png',data:c.toDataURL().split(',')[1]},pdf:{kind:'pdf',mime:'application/pdf',data:${JSON.stringify(pdf)}},txt:{kind:'text',data:btoa('Plain text preview\\n<script>unsafe markup</script>')},docx:{kind:'word',data:base64(word)},jpg:{kind:'image',mime:'image/jpeg',data:btoa('not an image')}};
    window.thumbnails=createFileThumbnails({load:async(_source,_folder,item)=>items[item.split('.').at(-1)]});thumbnails.reset('test-account');
    for(const name of ['photo.png','report.pdf','notes.txt','document.docx','broken.jpg','archive.zip']){
      const card=document.createElement('li');card.className='file-card';card.id=name;
      const button=document.createElement('button');button.className='file-card-item';
      const art=document.createElement('span');art.className='file-art';art.innerHTML='<svg class="ui-icon" viewBox="0 0 32 32"><rect width="20" height="28" x="6" y="2" fill="none" stroke="#a9c6f8"/></svg>';
      const label=document.createElement('span');label.textContent=name;button.append(art,label);card.append(button);document.getElementById('grid').append(card);
      thumbnails.observe(art,{name,path:'/share/'+name,size:500,modified:1},'remote','/share');
    }
    return true;
  })()`);
  for(let i=0;await evaluate('document.querySelectorAll(".has-thumbnail").length')!==4;i++){assert(i<160,'PNG, PDF, text and Word thumbnails must render');await new Promise(r=>setTimeout(r,25));}
  assert.deepEqual(await evaluate('[...document.querySelectorAll(".has-thumbnail")].map(e=>e.closest("li").id).sort()'),['document.docx','notes.txt','photo.png','report.pdf']);
  for(const name of ['broken.jpg','archive.zip'])assert(await evaluate(`!!document.getElementById(${JSON.stringify(name)}).querySelector('.ui-icon')`),'Unsupported/broken files keep their icon');
  const sizes=await evaluate('[...document.querySelectorAll(".file-thumbnail")].map(img=>({name:img.closest("li").id,r:img.getBoundingClientRect().toJSON(),a:img.parentElement.getBoundingClientRect().toJSON(),draggable:img.draggable}))');
  assert(sizes.every(({r,a,draggable})=>r.width>0&&r.height>0&&r.width<=a.width+1&&r.height<=a.height+1&&!draggable),JSON.stringify(sizes));
  await evaluate('thumbnails.clear()');
  socket.send(JSON.stringify({id:++next,method:'Browser.close'}));
});
