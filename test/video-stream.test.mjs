import test from 'node:test';
import assert from 'node:assert/strict';
import {attachVideoSource} from '../src/ui/media/video-stream.mjs';
function fakeHls(auto=true){
  const instances=[];
  class Hls{
    static Events={MANIFEST_PARSED:'ready',ERROR:'error'};
    static ErrorTypes={NETWORK_ERROR:'network'};
    static isSupported(){return true;}
    constructor(config){this.config=config;this.events={};instances.push(this);}
    on(type,callback){this.events[type]=callback;}
    loadSource(url){this.url=url;}
    attachMedia(video){this.video=video;if(auto)queueMicrotask(()=>this.events.ready());}
    destroy(){this.destroyed=true;}
  }
  return {Hls,instances};
}
test('HLS uses small buffers and preserves the standard video transport',async()=>{
  const {Hls,instances}=fakeHls();const video={};
  const controller=attachVideoSource(video,{protocol:'hls',url:'http://127.0.0.1/token/id/hls/master.m3u8'},()=>{},Hls);
  await controller.ready;const instance=instances[0];assert.equal(instance.video,video);assert.equal(instance.config.startLevel,0);
  assert.equal(instance.config.maxBufferLength,18);assert.equal(instance.config.backBufferLength,12);assert.equal(instance.config.maxMaxBufferLength,30);
  controller.destroy();assert.equal(instance.destroyed,true);
});
test('rapid video changes cancel HLS setup and destroy the old player',async()=>{
  const {Hls,instances}=fakeHls(false);const controller=attachVideoSource({}, {protocol:'hls',url:'http://127.0.0.1/x'},()=>{},Hls);
  controller.destroy();await assert.rejects(controller.ready,error=>error.name==='AbortError');assert.equal(instances[0].destroyed,true);
});
test('fatal segment errors surface as playback errors; normal files keep direct playback',async()=>{
  const {Hls,instances}=fakeHls();const errors=[];
  const controller=attachVideoSource({}, {protocol:'hls',url:'http://127.0.0.1/x'},error=>errors.push(error),Hls);await controller.ready;
  instances[0].events.error('error',{fatal:true,type:'network'});assert.equal(errors.length,1);controller.destroy();
  const video={};const direct=attachVideoSource(video,{url:'http://127.0.0.1/file'},()=>{},Hls);await direct.ready;assert.equal(video.src,'http://127.0.0.1/file');assert.equal(instances.length,1);direct.destroy();
});
test('native HLS is available as a fallback when MediaSource is absent',async()=>{
  const video={canPlayType:()=> 'maybe'};
  const controller=attachVideoSource(video,{protocol:'hls',url:'http://127.0.0.1/native'},()=>{}, {isSupported:()=>false});await controller.ready;assert.equal(video.src,'http://127.0.0.1/native');controller.destroy();
});
