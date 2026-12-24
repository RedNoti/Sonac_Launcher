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

test('project menu escapes list clipping and supports commands, Escape and scrolling', {skip:!chrome,timeout:30000}, async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'sonac-project-menu-'));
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
  const css = await fs.readFile(require.resolve('../src/ui/styles/style.css'), 'utf8');
  const script = await fs.readFile(require.resolve('../src/ui/shared/server-project-menu.js'), 'utf8');
  const html = `<style>${css}</style><section class="server-dashboard"><div id="clip" style="position:absolute;left:12px;top:200px;width:calc(100% - 24px);height:160px;overflow:auto"><article class="server-project-card"><div class="work-actions"><div class="server-project-more"><button id="more" class="server-icon-button" aria-label="더보기">…</button><div class="server-project-menu"><button>배포 폴더</button><button>설정 폴더</button><button disabled>연결 해제</button></div></div></div></article><div style="height:300px"></div></div></section>`;
  const { frameTree } = await command('Page.getFrameTree');
  await command('Page.setDocumentContent', { frameId: frameTree.frame.id, html });
  await evaluate(script);
  await evaluate(`window.actions=0;const trigger=document.getElementById('more'),menu=document.querySelector('.server-project-menu');bindServerProjectMenu(trigger,menu);menu.firstElementChild.addEventListener('click',()=>actions++);`);
  for (const [width,height] of [[1120,820],[390,600],[640,380]]) {
    await command('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
    await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    await evaluate("document.getElementById('more').click()");
    const result = await evaluate(`(()=>{const menu=document.querySelector('.server-project-menu'),rect=menu.getBoundingClientRect();return {inside:rect.top>=0&&rect.left>=0&&rect.right<=innerWidth&&rect.bottom<=innerHeight,visible:[...menu.children].every(button=>{const r=button.getBoundingClientRect();return menu.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));}),outsideClip:rect.top<document.getElementById('clip').getBoundingClientRect().top,expanded:document.getElementById('more').getAttribute('aria-expanded')}})()`);
    assert.equal(result.inside,true,JSON.stringify({width,result}));
    assert.equal(result.visible,true,'Every menu command must be hit-testable outside the clipping ancestor '+JSON.stringify({width,result}));
    assert.equal(result.outsideClip,true,'Fixture must reproduce a menu extending above the scrolling list');
    assert.equal(result.expanded,'true');
    await command('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await command('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    assert.equal(await evaluate("document.getElementById('more').getAttribute('aria-expanded')"),'false');
  }
  await evaluate("document.getElementById('more').click();document.querySelector('.server-project-menu button').click()");
  assert.equal(await evaluate('actions'),1);
  assert.equal(await evaluate("document.getElementById('more').getAttribute('aria-expanded')"),'false');
  await evaluate("document.getElementById('more').click();document.getElementById('clip').scrollTop=20");
  for(let i=0;await evaluate("document.getElementById('more').getAttribute('aria-expanded')==='true'");i++){assert(i<20);await new Promise(r=>setTimeout(r,20));}
  socket.send(JSON.stringify({ id: ++next, method: 'Browser.close' }));
});
