// Capture current UI animations with public fixtures; never connects to a NAS.
import {spawn} from 'node:child_process';
import {readFile,mkdtemp,writeFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {pathToFileURL} from 'node:url';
const root=path.resolve(import.meta.dirname,'..');
const output=process.argv[2]||await mkdtemp(path.join(os.tmpdir(),'sonac-preview-'));
const html=await readFile(path.join(root,'docs/sonac-launcher-design.html'),'utf8');
const data=JSON.parse(html.match(/<script id="guide-data"[^>]*>([\s\S]*?)<\/script>/u)[1]);
const boot='<script>document.addEventListener("DOMContentLoaded",()=>setTimeout(()=>{demoShow("home");setSonacTheme(false);document.body.dataset.platform="win32";},120));</script>';
await writeFile(path.join(output,'index.html'),data.app.replace('</body>',boot+'</body>'));
const browser=spawn(process.env.CHROME_PATH||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',[
 '--headless','--no-first-run','--no-default-browser-check','--disable-background-networking','--remote-debugging-port=0','--user-data-dir='+path.join(output,'profile'),'about:blank'
],{stdio:['ignore','ignore','pipe']});
let socket;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
try{
 const endpoint=await new Promise((resolve,reject)=>{let log='';const timer=setTimeout(()=>reject(Error('Chrome startup timeout')),20000);browser.stderr.on('data',b=>{log+=b;const m=log.match(/DevTools listening on (ws:\/\/\S+)/u);if(m){clearTimeout(timer);resolve(m[1]);}});browser.once('error',reject);});
 socket=new WebSocket(endpoint);await new Promise(r=>socket.addEventListener('open',r,{once:true}));
 let id=0;const pending=new Map();
 socket.addEventListener('message',e=>{const m=JSON.parse(e.data),p=pending.get(m.id);if(p){pending.delete(m.id);m.error?p.reject(Error(m.error.message)):p.resolve(m.result);}});
 const send=(method,params={},sessionId)=>new Promise((resolve,reject)=>{const request=++id;pending.set(request,{resolve,reject});socket.send(JSON.stringify({id:request,method,params,sessionId}));});
 const {targetId}=await send('Target.createTarget',{url:'about:blank'});
 const {sessionId}=await send('Target.attachToTarget',{targetId,flatten:true});
 const command=(method,params={})=>send(method,params,sessionId);
 const evaluate=async expression=>{const r=await command('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result.value;};
 await command('Emulation.setDeviceMetricsOverride',{width:1120,height:760,deviceScaleFactor:1,mobile:false});
 await command('Page.enable');await command('Page.navigate',{url:pathToFileURL(path.join(output,'index.html')).href});await sleep(1000);
 const actions=new Map([
 [0,"demoShow('home')"],
 [24,"demoShow('files')"],
 [34,"document.querySelector('#file-grid .file-card-item').click()"],
 [40,"demoShow('nas-resources')"],
 [54,"document.querySelector('[data-nas-admin=logs]').click()"],
 [68,"demoShow('server')"],
 [80,"document.querySelectorAll('[aria-controls=server-log-panel]')[1].click()"],
 [96,"setSonacTheme(true);demoEmit({lightMode:true});demoShow('home')"],
 [120,"demoShow('mail')"]
 ]);
 for(let frame=0;frame<144;frame++){
  const start=Date.now();if(actions.has(frame)){await evaluate(actions.get(frame));console.log('Scene frame',frame);}
  const shot=await command('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});
  await writeFile(path.join(output,String(frame).padStart(4,'0')+'.png'),Buffer.from(shot.data,'base64'));
  await sleep(Math.max(0,125-(Date.now()-start)));
 }
 console.log('Captured 144 frames at 1120×760:',output);
 socket.send(JSON.stringify({id:++id,method:'Browser.close'}));
}finally{socket?.close();browser.kill();}
