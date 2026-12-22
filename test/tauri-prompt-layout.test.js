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

const http = require('node:http');

test('Rust conflict prompt remains operable above an existing modal and restores it after answering', { skip: !chrome, timeout: 40000 }, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'sonac-rust-prompt-'));
  const files = new Map([
    ['/nas-bridge.js', 'tauri-preview/nas-bridge.js'],
    ['/prompt-host.css', 'tauri-preview/prompt-host.css'],
    ['/dialogs/prompt.js', 'src/ui/dialogs/prompt.js'],
    ['/dialogs/prompt-bridge.js', 'tauri-preview/prompt-bridge.js'],
    ['/shared/theme.js', 'src/ui/shared/theme.js'],
    ['/shared/ui-feedback.js', 'src/ui/shared/ui-feedback.js'],
    ['/styles/style.css', 'src/ui/styles/style.css']
  ]);
  const markup = `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/styles/style.css"><link rel="stylesheet" href="/prompt-host.css"></head><body>
    <dialog id="settings"><h2>동기화 설정</h2><button>설정 버튼</button></dialog>
    <script>
    let finish;
    window.__TAURI__ = {core:{Channel:class {constructor(callback){this.receive=callback;}},invoke:async(command,args)=>{
      if(command==='nas_sync'){
        args.updates.receive({prompt:{id:'test',details:{title:'PC 파일을 유지할까요?',message:'서버 파일이 PC 파일보다 최신이 아닙니다.',rememberChoice:true,
          choices:[{value:'replace',label:'서버 파일로 교체',style:'danger'},{value:'keep',label:'PC 파일 유지'}]}}});
        return new Promise(resolve=>{finish=resolve;});
      }
      if(command==='nas_prompt_answer'){window.answer=args.answer;finish([{skipped:1}]);return;}
      if(command==='nas_state')return {connected:true};
      throw Error(command);
    }}};
    document.getElementById('settings').showModal();
    </script><script src="/nas-bridge.js"></script></body></html>`;
  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url,'http://localhost').pathname;
      if(url==='/index.html'){response.setHeader('Content-Type','text/html');response.end(markup);return;}
      if(url==='/dialogs/prompt.html'){
        const prompt=await fs.readFile('src/ui/dialogs/prompt.html','utf8');
        response.setHeader('Content-Type','text/html');
        response.end(prompt.replace('<script defer src="prompt.js">','<script defer src="prompt-bridge.js"></script><script defer src="prompt.js">'));return;
      }
      if(!files.has(url)){response.writeHead(404);response.end();return;}
      response.setHeader('Content-Type',url.endsWith('.css')?'text/css':'application/javascript');
      response.end(await fs.readFile(files.get(url)));
    }catch{response.writeHead(500);response.end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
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
  await command('Page.navigate',{url:`http://127.0.0.1:${server.address().port}/index.html`});
  for(let i=0;!await evaluate('!!window.launcher');i++){assert(i<80);await new Promise(resolve=>setTimeout(resolve,50));}
  for(const [width,height,light] of [[1280,900,false],[390,844,true]]){
    await command('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
    await evaluate(`document.documentElement.dataset.theme='${light?'light':'dark'}';window.answer=null;void launcher.syncAll('test');`);
    for(let i=0;!await evaluate(`!!document.querySelector('iframe')?.contentDocument?.querySelector('#prompt[open]')`);i++){assert(i<80);await new Promise(resolve=>setTimeout(resolve,50));}
    const result=await evaluate(`(()=>{
      const host=document.querySelector('.rust-prompt-host'),frame=host.querySelector('iframe'),child=frame.contentDocument;
      const button=child.querySelector('#prompt-actions button:last-child'),rect=button.getBoundingClientRect(),outer=frame.getBoundingClientRect();
      return {modal:host.matches(':modal'),existing:document.getElementById('settings').open,theme:child.documentElement.dataset.theme,
        top:document.elementFromPoint(innerWidth/2,innerHeight/2)===frame,x:outer.left+rect.left+rect.width/2,y:outer.top+rect.top+rect.height/2};
    })()`);
    assert(result.modal && result.existing && result.top,'Prompt must be above the existing settings modal');
    assert.equal(result.theme,light?'light':'dark');
    await command('Input.dispatchMouseEvent',{type:'mousePressed',x:result.x,y:result.y,button:'left',clickCount:1});
    await command('Input.dispatchMouseEvent',{type:'mouseReleased',x:result.x,y:result.y,button:'left',clickCount:1});
    for(let i=0;!await evaluate(`!!window.answer`);i++){assert(i<60);await new Promise(resolve=>setTimeout(resolve,50));}
    assert.equal(await evaluate('answer.value'),'keep');
    assert(await evaluate(`document.getElementById('settings').matches(':modal')&&!document.querySelector('.rust-prompt-host')`));
  }
  socket.send(JSON.stringify({id:++next,method:'Browser.close'}));
});
