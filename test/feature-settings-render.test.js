'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { spawn } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const chrome = [process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].find(file => file && existsSync(file));

test('optional apps can be enabled while NAS remains connected', {skip:!chrome,timeout:45000},async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'sonac-video-settings-'));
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
    const reply = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (reply.exceptionDetails) throw Error(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text);
    return reply.result.value;
  };
  const http=require('node:http');
  const server=http.createServer(async(request,response)=>{
    const name=new URL(request.url,'http://localhost').pathname;
    const filename=name==='/'?'index.html':name.slice(1);
    if(filename.split('/').includes('..')){response.writeHead(400);response.end();return;}
    try{
      let bytes=await fs.readFile(path.join(process.cwd(),'src/ui',filename));
      if(filename==='index.html')bytes=Buffer.from(bytes.toString().replace(/\s*<meta http-equiv="Content-Security-Policy"[^>]+>/u,''));
      response.setHeader('Content-Type',filename.endsWith('.html')?'text/html':/\.m?js$/u.test(filename)?'text/javascript':filename.endsWith('.css')?'text/css':'application/octet-stream');response.end(bytes);
    }catch{response.writeHead(404);response.end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
  await command('Page.enable');await command('Runtime.enable');
  await command('Emulation.setDeviceMetricsOverride',{width:1280,height:1000,deviceScaleFactor:1,mobile:false});
  await command('Page.navigate',{url:'http://127.0.0.1:'+server.address().port+'/'});
  async function until(expression){for(let i=0;i<150;i++){if(await evaluate(expression))return;await new Promise(r=>setTimeout(r,30));}throw Error('Page did not reach '+expression);}

  await until('typeof apply==="function" && typeof launcher.setUsageFeature==="function"');
  await evaluate(`(async()=>{await launcher.login({url:'https://nas.test',user:'test',name:'Test NAS'});const value=await launcher.setUsageMode(['nas']);apply(value,false);openSettings('account');})()`);
  await until('!pageTransition && !document.getElementById("settings-account").hidden');
  const gaps=await evaluate(`(()=>{const title=document.getElementById('settings-features-title').getBoundingClientRect(),actions=document.querySelector('#settings-account > .settings-actions').getBoundingClientRect(),group=document.getElementById('settings-feature-mail').closest('.settings-group').getBoundingClientRect();return {above:title.top-actions.bottom,below:group.top-title.bottom};})()`);
  assert(gaps.above>=24 && gaps.below>=12,JSON.stringify(gaps));
  assert.equal(await evaluate(`document.getElementById('settings-feature-mail').checked`),false);
  await evaluate(`document.getElementById('settings-feature-mail').click()`);
  await until(`!featureSaving && state.usageFeatures.includes('mail')`);
  assert.equal(await evaluate(`!!document.querySelector('#groups .tile:has(.mail)')`),true);
  await evaluate(`document.getElementById('settings-feature-server').click()`);
  await until(`!featureSaving && state.usageMode==='both'`);
  assert.equal(await evaluate(`!!document.querySelector('#groups .tile:has(.server-update)')`),true);
  assert.equal(await evaluate(`state.connected && document.getElementById('usage-setup').hidden`),true);
  await evaluate(`closeSettings();activate('server-update')`);
  await until(`!document.getElementById('signin').hidden && !document.getElementById('server-login').hidden`);
  assert.equal(await evaluate(`state.connected && document.getElementById('home').hidden`),true);
  await evaluate(`returnHome();openSettings('account')`);
  await until('!pageTransition && !document.getElementById("settings-account").hidden');
  await evaluate(`document.getElementById('settings-feature-server').click()`);
  await until(`!featureSaving && !state.usageFeatures.includes('server')`);
  await evaluate(`document.getElementById('settings-feature-mail').click()`);
  await until(`!featureSaving && !state.usageFeatures.includes('mail')`);
  assert.deepEqual(await evaluate('state.usageFeatures'),['nas']);
  assert.equal(await evaluate(`!!document.querySelector('#groups .tile:has(.mail)') || !!document.querySelector('#groups .tile:has(.server-update)')`),false);
  await evaluate(`(async()=>apply(await launcher.state(),false))()`);
  assert.equal(await evaluate(`state.connected && !document.getElementById('settings-feature-mail').checked && !document.getElementById('settings-feature-server').checked`),true);
  await evaluate(`launcher.setUsageFeature=async()=>{throw Error('test save failure');};document.getElementById('settings-feature-mail').click()`);
  await until(`!featureSaving && document.getElementById('account-error').textContent==='test save failure'`);
  assert.equal(await evaluate(`document.getElementById('settings-feature-mail').checked`),false);
});
