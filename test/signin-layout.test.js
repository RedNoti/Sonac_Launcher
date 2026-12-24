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

test('PC login columns stay centered and cancellation occupies the login action position', {skip:!chrome,timeout:30000}, async t=>{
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
  await command('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  const css = await fs.readFile(require.resolve('../src/ui/styles/style.css'), 'utf8');
  const source = await fs.readFile(require.resolve('../src/ui/index.html'), 'utf8');
  const start = source.indexOf('<main id="signin"');
  const signin = source.slice(start,source.indexOf('</main>',start)+7);
  const scale = source.match(/<label class="setting-option ui-scale-option"[\s\S]*?<\/label>/u)[0];
  const {frameTree} = await command('Page.getFrameTree');
  await command('Page.setDocumentContent',{frameId:frameTree.frame.id,html:'<style>'+css+' *{animation:none!important;transition:none!important}</style>'+signin+'<section id="scale-fixture" hidden>'+scale+'</section>'});
  await evaluate(`document.getElementById('login-title').textContent='소낙 클라우드';document.getElementById('nas-profiles').innerHTML='<button class="tile">등록된 NAS</button><button class="tile">다른 Synology 추가</button>';document.getElementById('nas-name-label').hidden=true;document.getElementById('address-label').hidden=true;document.getElementById('pin-details').hidden=true;document.getElementById('signin-loading').hidden=true;document.getElementById('login-form').inert=false;`);
  for(const [width,height] of [[1440,900],[1120,820],[800,700]]) {
    await command('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
    const layout = await evaluate(`(()=>{const s=document.getElementById('signin-sources').getBoundingClientRect(),c=document.getElementById('connection-card').getBoundingClientRect();return {left:s.left,right:c.right,sw:s.width,cw:c.width,sy:s.top+s.height/2,cy:c.top+c.height/2,viewport:innerWidth,overflow:document.documentElement.scrollWidth>innerWidth};})()`);
    assert(Math.abs(layout.left-(layout.viewport-layout.right))<2,JSON.stringify(layout));
    assert(Math.abs(layout.sw-layout.cw)<2,JSON.stringify(layout));
    assert(Math.abs(layout.sy-layout.cy)<2,JSON.stringify(layout));
    assert.equal(layout.overflow,false);
    const position = await evaluate(`(()=>{const form=document.getElementById('login-form'),loading=document.getElementById('signin-loading'),cancel=document.getElementById('signin-cancel-nas');const before=document.getElementById('login-button').getBoundingClientRect().toJSON();form.inert=true;loading.hidden=false;cancel.hidden=false;const after=cancel.getBoundingClientRect().toJSON();form.inert=false;loading.hidden=true;return {before,after};})()`);
    assert(Math.abs(position.before.bottom-position.after.bottom)<2,JSON.stringify(position));
    assert(Math.abs(position.before.width-position.after.width)<2,JSON.stringify(position));
  }
  await evaluate("document.getElementById('signin').hidden=true;document.getElementById('scale-fixture').hidden=false");
  const slider = await evaluate(`(()=>{const slider=document.getElementById('settings-ui-scale');slider.value=125;return {type:slider.type,value:slider.value,min:slider.min,max:slider.max,step:slider.step,width:slider.getBoundingClientRect().width};})()`);
  assert.deepEqual({...slider,width:0},{type:'range',value:'125',min:'80',max:'140',step:'5',width:0});
  assert(slider.width>60);
  socket.send(JSON.stringify({id:++next,method:'Browser.close'}));
});
