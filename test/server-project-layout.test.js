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

test('server project cards size independently and the panel fits small and large project counts', {skip:!chrome,timeout:40000}, async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'sonac-project-layout-'));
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

  for(const light of [false,true]){
    await evaluate("light="+light+";motion=true;show('nas-logs')");await new Promise(r=>setTimeout(r,900));
    const centered=await evaluate("(()=>{const d=frame.contentWindow.document,b=d.getElementById('nas-admin-close'),s=b.querySelector('svg');if(!s)return false;const r=b.getBoundingClientRect(),g=s.getBoundingClientRect();return Math.abs(g.x+g.width/2-r.x-r.width/2)<.1&&Math.abs(g.y+g.height/2-r.y-r.height/2)<.1})()");
    assert(centered,'NAS close icon must be centered');
    await evaluate("frame.contentWindow.document.getElementById('nas-admin-close').click()");
    assert(await evaluate("!frame.contentWindow.document.getElementById('nas-admin-dialog').open"),'Close button still closes dialog');
  }
  for(const [width,height] of [[1440,1000],[1000,750],[390,844]]){
    await command('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
    await evaluate("motion=true;show('server')");await new Promise(r=>setTimeout(r,900));
    const before=await evaluate("[...frame.contentWindow.document.querySelectorAll('.server-project-card')].map(e=>e.getBoundingClientRect().height)");
    await evaluate("frame.contentWindow.document.querySelectorAll('[aria-controls=server-log-panel]')[1].click()");await new Promise(r=>setTimeout(r,200));
    const after=await evaluate("[...frame.contentWindow.document.querySelectorAll('.server-project-card')].map(e=>e.getBoundingClientRect().height)");
    assert(Math.abs(before[0]-after[0])<=1,'Sibling height must not grow '+JSON.stringify({width,before,after}));
    assert(after[1]>before[1],'Log card must expand');
    for(const count of [0,1,2,20]){
      await evaluate(`(()=>{const w=frame.contentWindow,s=w.demoSession(),first={...s.serverUpdaterAccount.files[0],phase:'running',url:'https://github.com/example/service/releases'};w.demoEmit({serverUpdaterAccount:{...s.serverUpdaterAccount,files:Array.from({length:${count}},(_,i)=>({...first,id:'s-'+i,name:'서버 '+i}))}});})()`);
      await new Promise(r=>setTimeout(r,80));
      const sizes=await evaluate("(()=>{const d=frame.contentWindow.document,p=d.querySelector('.server-stage').getBoundingClientRect(),l=d.getElementById('server-file-list');return {height:p.height,bottom:p.bottom,viewport:frame.contentWindow.innerHeight,scroll:l.scrollHeight,client:l.clientHeight}})()");
      assert(sizes.bottom<=sizes.viewport+1,'Panel must fit viewport '+JSON.stringify({width,count,sizes}));
      if(count===20)assert(sizes.scroll>sizes.client,'Many projects must scroll');
      if(count===1&&width===1440)assert(sizes.height<500,'Small list must not fill viewport');
    }
  }
  socket.send(JSON.stringify({ id: ++next, method: 'Browser.close' }));
});
