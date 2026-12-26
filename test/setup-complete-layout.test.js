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

test('setup completion fits content without an oversized footer gap', {skip:!chrome,timeout:30000}, async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'sonac-signin-layout-'));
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
  const css=await fs.readFile('src/ui/styles/style.css','utf8');
  const source=await fs.readFile('src/ui/index.html','utf8');
  const start=source.indexOf('<main id="usage-setup"');
  const setup=source.slice(start,source.indexOf('</main>',start)+7).replace(' hidden>','>');
  const {frameTree}=await command('Page.getFrameTree');
  await command('Page.setDocumentContent',{frameId:frameTree.frame.id,html:'<style>'+css+' *{animation:none!important;transition:none!important}</style>'+setup});
  await evaluate(`document.getElementById('usage-form').dataset.stage='done';document.querySelectorAll('.usage-step').forEach(step=>step.hidden=!step.classList.contains('usage-complete'));document.getElementById('usage-summary').textContent='Setup complete';document.getElementById('usage-prev').hidden=true;document.getElementById('usage-close').hidden=true;`);
  for(const [width,height] of [[1440,1000],[800,700],[390,844],[390,600]]){
    await command('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
    await evaluate(`document.querySelector('.usage-steps').scrollTop=99999`);
    const layout=await evaluate(`(()=>{const card=document.getElementById('usage-form').getBoundingClientRect(),notice=document.querySelector('.usage-beta-notice').getBoundingClientRect(),footer=document.querySelector('.usage-controls').getBoundingClientRect();return {gap:footer.top-notice.bottom,cardHeight:card.height,bottom:card.bottom,footerBottom:footer.bottom,viewport:innerHeight,overflow:document.documentElement.scrollWidth>innerWidth};})()`);
    assert(layout.gap>=12 && layout.gap<=40,JSON.stringify(layout));
    assert(layout.footerBottom<=layout.bottom,JSON.stringify(layout));
    assert(layout.cardHeight<=height-38,JSON.stringify(layout));
    assert.equal(layout.overflow,false);
  }
});
