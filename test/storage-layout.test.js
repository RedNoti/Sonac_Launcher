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

test('storage cards keep capacities visible across themes and viewport sizes', {skip:!chrome,timeout:40000}, async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'sonac-storage-layout-'));
  let html=await fs.readFile(require.resolve('../docs/sonac-launcher-design.html'),'utf8');
  const css=await fs.readFile(require.resolve('../src/ui/styles/style.css'),'utf8');
  html=html.replace(/(<script id="guide-data"[^>]*>)([\s\S]*?)(<\/script>)/u,(_,start,payload,end)=>{
    const data=JSON.parse(payload);data.app=data.app.replace(/<style>[\s\S]*?<\/style>/u,()=>'<style>'+css+'</style>');
    return start+JSON.stringify(data).replace(/</gu,'\\u003c')+end;
  });
  await fs.writeFile(path.join(directory,'index.html'),html);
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
  await command('Page.enable');
  await command('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await command('Page.navigate', { url: pathToFileURL(path.join(directory, 'index.html')).href });
  for(let i=0;!await evaluate('typeof show === "function"');i++){assert(i<80);await new Promise(r=>setTimeout(r,50));}

  for(const light of [false,true])for(const [width,height]of [[1440,1000],[800,800],[390,844],[320,700]]){
    await command('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
    await evaluate("light="+light+";motion=true;show('nas-storage')");
    for(let i=0;!await evaluate("!!frame.contentWindow.document.querySelector('.nas-storage-card')");i++){assert(i<60);await new Promise(r=>setTimeout(r,50));}
    const layout=await evaluate("(()=>{const d=frame.contentWindow.document,p=d.getElementById('nas-admin-panel-storage');return {heads:[...d.querySelectorAll('.nas-storage-heading h3')].map(e=>e.textContent),summary:[...d.querySelectorAll('.nas-storage-summary strong')].map(e=>e.textContent),overflow:p.scrollWidth>p.clientWidth+1,cards:[...d.querySelectorAll('.nas-storage-card')].map(c=>({overflow:c.scrollWidth>c.clientWidth+1,arc:getComputedStyle(c.querySelector('.nas-storage-arc')).animationName,meta:c.querySelector('.nas-storage-meta').textContent})),text:p.textContent}})()");
    assert.deepEqual(layout.heads,['디스크 1','디스크 2']);assert.equal(layout.summary[0],'8 TB');assert(!layout.text.includes('[object'));
    assert(!layout.overflow,'Panel overflow '+JSON.stringify({light,width,layout}));
    assert(layout.cards.every(c=>!c.overflow),'Card overflow '+JSON.stringify({light,width,layout}));
    assert(layout.cards.every(c=>c.arc==='none'),'Reduced motion disables the fill animation');
    assert(layout.cards.every(c=>c.meta.includes('SMART정상')));
    if(!light&&width===1440){const shot=await command('Page.captureScreenshot',{format:'png'});await fs.writeFile('/tmp/sonac-storage-preview.png',Buffer.from(shot.data,'base64'));}
  }
  await command('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'no-preference'}]});
  await evaluate("light=false;motion=true;show('nas-storage')");
  for(let i=0;!await evaluate("!!frame.contentWindow.document.querySelector('.nas-storage-arc')");i++){assert(i<60);await new Promise(r=>setTimeout(r,50));}
  assert.equal(await evaluate("getComputedStyle(frame.contentWindow.document.querySelector('.nas-storage-arc')).animationName"),'nas-storage-fill');
  socket.send(JSON.stringify({id:++next,method:'Browser.close'}));
});
