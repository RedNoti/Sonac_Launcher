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

test('long daily report histories keep full row heights and reveal both new and legacy report bodies', { skip: !chrome, timeout: 40000 }, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'sonac-report-layout-'));
  const source = await fs.readFile(require.resolve('../src/ui/app.js'), 'utf8');
  const render = source.slice(source.indexOf('function drawServerReports('), source.indexOf('const usagePercent'));
  const asset = name => pathToFileURL(path.join(__dirname, '../src/ui', name)).href;
  await fs.writeFile(path.join(directory, 'index.html'), `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="${asset('styles/style.css')}"><script src="${asset('shared/theme.js')}"></script></head><body>
    <main class="home server-dashboard"><header><h1>서버 업데이터</h1></header><nav>서버 / 운영 웹페이지 / 일일 보고</nav><div class="server-stage"><section class="work-section server-tab-panel server-report-section"><h2>서버 일일 보고</h2><p id="server-report-schedule"></p><div id="server-report-list"></div></section></div></main>
    <script>
    const $=id=>document.getElementById(id);
    const make=(tag,text,cls)=>{const node=document.createElement(tag);if(text!==undefined)node.textContent=text;if(cls)node.className=cls;return node};
    const button=(text,callback,cls)=>make('button',text,cls);
    const icon=()=>{const node=document.createElementNS('http://www.w3.org/2000/svg','svg');node.setAttribute('class','ui-icon');node.setAttribute('width','24');node.setAttribute('height','24');return node};
    const shortDate=new Intl.DateTimeFormat('ko-KR',{month:'numeric',day:'numeric'});
    ${render}
    window.renderHistory=count=>{const reports=Array.from({length:count},(_,i)=>({at:Date.UTC(2026,11,10-i),day:new Date(Date.UTC(2026,11,9-i)).toISOString().slice(0,10),title:'서버 일일 보고 · 긴 제목도 모두 보여야 합니다 · '+i,delivery:'sent',services:7,down:0,degraded:0,...(i===1?{text:('기존 형식 보고서 상세 내용입니다.\\n').repeat(30)}:{sections:Array.from({length:7},(_,j)=>({name:'서비스 '+j,tone:'good',text:'정상 응답을 확인했습니다. '.repeat(20)}))})}));drawServerReports({time:'09:00',dailyReports:reports})};
    </script></body></html>`);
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
  for (let i = 0; !await evaluate('typeof renderHistory === "function"'); i++) { assert(i < 50, 'Report fixture did not load'); await new Promise(resolve => setTimeout(resolve, 50)); }
  for (const [width, height, count, light] of [[1280, 900, 14, false], [390, 844, 90, true]]) {
    await command('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await evaluate(`$('server-report-list').replaceChildren();delete $('server-report-list').dataset.signature;setSonacTheme(${light});renderHistory(${count})`);
    const closed = await evaluate(`(()=>{const list=$('server-report-list'),card=list.firstElementChild;return {card:card.getBoundingClientRect().height,header:card.firstElementChild.getBoundingClientRect().height,scroll:list.scrollHeight,viewport:list.clientHeight,page:document.documentElement.scrollWidth,width:innerWidth}})()`);
    assert(closed.card >= closed.header - 1, 'Collapsed report header is clipped');
    assert(closed.scroll > closed.viewport, 'Long history must scroll rather than shrink rows');
    assert.equal(closed.page, closed.width, 'Long titles must wrap without horizontal overflow');
    for (const index of [0, 1]) {
      await evaluate(`$('server-report-list').children[${index}].querySelector('button').click()`);
      await new Promise(resolve => setTimeout(resolve, 600));
      const open = await evaluate(`(()=>{const card=$('server-report-list').children[${index}],body=card.querySelector('.server-report-body');return {card:card.getBoundingClientRect().height,header:card.firstElementChild.getBoundingClientRect().height,body:body.getBoundingClientRect().height}})()`);
      assert(open.body > 100, 'Expanded report must reveal its detail text: '+JSON.stringify({width,index,...open}));
      assert(open.card >= open.header + open.body - 1, 'Expanded body is clipped by its card');
    }
    await evaluate(`renderHistory(${count}+1)`);
    assert(await evaluate(`$('server-report-list').firstElementChild.classList.contains('is-open')`), 'Refresh must retain the expanded report');
    const visible = await evaluate(`(()=>{const card=$('server-report-list').firstElementChild,detail=card.querySelector('.server-report-service p');detail.scrollIntoView({block:'center'});const r=detail.getBoundingClientRect();return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest('.server-report-card')===card})()`);
    assert(visible, 'Expanded text must actually be visible inside the scrolling list');
    await evaluate(`$('server-report-list').lastElementChild.scrollIntoView({block:'end'})`);
    assert(await evaluate(`$('server-report-list').scrollTop>0`), 'Last report must be reachable by scrolling');
  }
  socket.send(JSON.stringify({ id: ++next, method: 'Browser.close' }));
});
