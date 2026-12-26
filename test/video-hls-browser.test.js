'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const chrome = [process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].find(file => file && existsSync(file));
const ffmpeg = process.env.SONAC_TEST_FFMPEG || 'ffmpeg';
const hasFfmpeg = spawnSync(ffmpeg, ['-version'], { stdio: 'ignore' }).status === 0;

test('real HLS starts, seeks and cancels without a MediaSource abort', {skip:!chrome||!hasFfmpeg,timeout:45000},async t=>{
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

  const fixture=path.join(directory,'fixture');await fs.mkdir(fixture);
  const generated=spawnSync(ffmpeg,['-nostdin','-v','error','-f','lavfi','-i','color=c=black:s=320x180:r=60','-t','8','-an','-c:v','libx264','-pix_fmt','yuv420p','-g','120','-sc_threshold','0','-f','hls','-hls_time','2','-hls_playlist_type','vod',path.join(fixture,'index.m3u8')],{encoding:'utf8'});
  assert.equal(generated.status,0,generated.stderr);
  const http=require('node:http');
  const server=http.createServer(async(request,response)=>{
    const name=new URL(request.url,'http://localhost').pathname.slice(1);
    if(name.split('/').includes('..')){response.writeHead(400);response.end();return;}
    if(!name){response.setHeader('Content-Type','text/html');response.end('<!doctype html><video id="video" playsinline muted preload="none"></video>');return;}
    try{
      const filename=name==='vendor/hls.mjs'?path.join(process.cwd(),'node_modules/hls.js/dist/hls.mjs'):name.startsWith('fixture/')?path.join(fixture,name.slice(8)):path.join(process.cwd(),'src/ui',name);
      const bytes=await fs.readFile(filename);
      response.setHeader('Content-Type',name.endsWith('.mjs')?'text/javascript':name.endsWith('.m3u8')?'application/vnd.apple.mpegurl':'video/mp2t');response.end(bytes);
    }catch{response.writeHead(404);response.end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
  await command('Page.enable');await command('Runtime.enable');
  await command('Page.navigate',{url:'http://127.0.0.1:'+server.address().port+'/'});
  async function until(expression){for(let i=0;i<200;i++){if(await evaluate(expression))return;await new Promise(resolve=>setTimeout(resolve,30));}throw Error('Page did not reach '+expression);}
  await until('!!document.getElementById("video")');
  await evaluate(`(async()=>{window.video=document.getElementById('video');Object.defineProperty(video,'canPlayType',{value:()=>''});window.errors=[];const {attachVideoSource}=await import('/media/video-stream.mjs');window.controller=attachVideoSource(video,{protocol:'hls',url:location.origin+'/fixture/index.m3u8'},error=>errors.push(error.message));await controller.ready;await video.play();})()`);
  await until('video.currentTime>0.3');
  assert.equal(await evaluate('errors.length'),0);
  await evaluate('video.currentTime=6');await until('video.currentTime>6.25');
  assert.equal(await evaluate('errors.length'),0);
  await evaluate('video.pause();controller.destroy()');
  assert.equal(await evaluate('errors.length'),0);
});
