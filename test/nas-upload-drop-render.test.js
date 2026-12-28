'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { spawn } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const chrome = [process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].find(file => file && existsSync(file));

test('external file drops target current directory except visible folder icons and names', {skip:!chrome,timeout:45000},async t=>{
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


  await until('typeof apply==="function" && typeof uploadNasFiles==="function"');
  await evaluate(`(async()=>{await launcher.login({url:'https://nas.test',user:'test',name:'Test NAS'});const value=await launcher.remoteWrites(true);value.uiScale=100;apply(value,false);launcher.list=async()=>[{name:'Folder A',path:'/Shared/a',directory:true},{name:'Folder B',path:'/Shared/b',directory:true}];enterBrowser('remote','/Shared');})()`);
  await until('!loadingFolder && !document.getElementById("browser").hidden && browserEntries.length===2');
  await evaluate(`window.uploads=[];uploadNasFiles=(path,files)=>uploads.push({path,files});window.deliver=(phase,id,point)=>window.dispatchEvent(new CustomEvent('sonac-native-drop',{detail:{phase,id,position:point}}));selected.add('/Shared/a');updateSelection();`);
  const points=await evaluate(`(()=>{const card=document.querySelector('[data-drop-folder="/Shared/a"].file-card');const icon=card.querySelector('.file-art .ui-icon').getBoundingClientRect(),name=card.querySelector('.file-entry-name').getBoundingClientRect(),box=card.getBoundingClientRect();return {icon:{x:icon.left+icon.width/2,y:icon.top+icon.height/2},name:{x:name.left+name.width/2,y:name.top+name.height/2},padding:{x:box.left+4,y:box.top+4}};})()`);
  await evaluate(`deliver('over',undefined,${JSON.stringify(points.icon)});deliver('drop','outside',${JSON.stringify(points.padding)})`);
  assert.equal(await evaluate('uploads.at(-1).path'),'/Shared');
  assert.deepEqual(await evaluate('[...selected]'),['/Shared/a']);
  await evaluate(`deliver('drop','folder-icon',${JSON.stringify(points.icon)})`);
  assert.equal(await evaluate('uploads.at(-1).path'),'/Shared/a');
  await evaluate(`deliver('drop','folder-name',${JSON.stringify(points.name)})`);
  assert.equal(await evaluate('uploads.at(-1).path'),'/Shared/a');
  await evaluate(`browserView='list';renderFiles();`);
  const listPoints=await evaluate(`(()=>{const row=document.querySelector('tr[data-drop-folder="/Shared/a"]'),box=row.getBoundingClientRect(),icon=row.querySelector('.file-art .ui-icon').getBoundingClientRect();return {blank:{x:box.right-12,y:box.top+box.height/2},icon:{x:icon.left+icon.width/2,y:icon.top+icon.height/2}};})()`);
  await evaluate(`deliver('over',undefined,${JSON.stringify(listPoints.icon)});deliver('drop','row-blank',${JSON.stringify(listPoints.blank)})`);
  assert.equal(await evaluate('uploads.at(-1).path'),'/Shared');
  await evaluate(`deliver('drop','row-icon',${JSON.stringify(listPoints.icon)})`);
  assert.equal(await evaluate('uploads.at(-1).path'),'/Shared/a');
  await evaluate(`(()=>{const p=${JSON.stringify(listPoints.blank)},data=new DataTransfer();data.items.add(new File(['sample'],'example.txt'));document.elementFromPoint(p.x,p.y).dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,clientX:p.x,clientY:p.y,dataTransfer:data}));})()`);
  assert.equal(await evaluate('uploads.at(-1).path'),'/Shared');
  const count=await evaluate('uploads.length');
  await evaluate(`launcher.nativeTitlebar=true;const p=${JSON.stringify(listPoints.blank)},data=new DataTransfer();data.items.add(new File(['sample'],'example.txt'));document.elementFromPoint(p.x,p.y).dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,clientX:p.x,clientY:p.y,dataTransfer:data}));`);
  assert.equal(await evaluate('uploads.length'),count,'Native drag uploads must wait for the path ID instead of opening an HTML file picker');
  assert.equal(await evaluate(`browserPath`),'/Shared');
  assert.equal(await evaluate(`document.querySelectorAll('dialog[open]').length`),0);
});
