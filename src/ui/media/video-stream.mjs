// HLS stays in the standard video element so subtitles and transport controls
// keep working. Only a small forward/back buffer is retained on the client.
export function attachVideoSource(video,item,onError=()=>{},HlsClass) {
  let hls,stopped=false,rejectReady,failure;
  const ready=new Promise((resolve,reject)=>{
    rejectReady=reject;
    if(item.protocol!=='hls' || video.canPlayType?.('application/vnd.apple.mpegurl')){video.src=item.url;resolve();return;}
    const start=Hls=>{
      if(stopped)return;
      if(Hls.isSupported()){
        hls=new Hls({enableWorker:true,lowLatencyMode:false,startLevel:0,capLevelToPlayerSize:true,
          maxBufferLength:18,maxMaxBufferLength:30,backBufferLength:12,maxBufferSize:20*1024*1024,
          fragLoadPolicy:{default:{maxTimeToFirstByteMs:140000,maxLoadTimeMs:145000,timeoutRetry:{maxNumRetry:2,retryDelayMs:1000,maxRetryDelayMs:8000},errorRetry:{maxNumRetry:2,retryDelayMs:1000,maxRetryDelayMs:8000}}},
          manifestLoadPolicy:{default:{maxTimeToFirstByteMs:15000,maxLoadTimeMs:20000,timeoutRetry:{maxNumRetry:1,retryDelayMs:1000,maxRetryDelayMs:8000},errorRetry:{maxNumRetry:1,retryDelayMs:1000,maxRetryDelayMs:8000}}},
          playlistLoadPolicy:{default:{maxTimeToFirstByteMs:15000,maxLoadTimeMs:20000,timeoutRetry:{maxNumRetry:1,retryDelayMs:1000,maxRetryDelayMs:8000},errorRetry:{maxNumRetry:1,retryDelayMs:1000,maxRetryDelayMs:8000}}}});
        // Attach MediaSource before loading the manifest: a fast manifest can
        // otherwise resolve ready while WebKit is still replacing video.src.
        video.preload='auto';
        hls.on(Hls.Events.MEDIA_ATTACHED,()=>{if(!stopped)hls.loadSource(item.url);});
        hls.on(Hls.Events.MANIFEST_PARSED,()=>resolve());
        hls.on(Hls.Events.ERROR,(_event,data)=>{
          if(!data.fatal||stopped)return;
          const error=Error(data.type===Hls.ErrorTypes.NETWORK_ERROR ? '영상 구간을 불러오지 못했습니다. 서버 연결을 확인하세요.' : '분할 영상 재생을 계속할 수 없습니다. 다시 열어 주세요.');
          failure=error;reject(error);onError(error);
        });
        hls.attachMedia(video);
      }else if(video.canPlayType('application/vnd.apple.mpegurl')){video.src=item.url;resolve();}
      else reject(Error('이 환경에서는 서버 분할 재생을 지원하지 않습니다. 설정에서 분할 재생을 끄고 다시 여세요.'));
    };
    if(HlsClass)start(HlsClass);
    else import('../vendor/hls.mjs').then(module=>start(module.default)).catch(reject);
  });
  // Consumers await this promise; this catch also covers a rapid track change.
  void ready.catch(()=>{});
  return {ready,get error(){return failure;},destroy(){
    if(stopped)return;stopped=true;
    hls?.destroy();
    if(video.getAttribute?.('src')===item.url){video.removeAttribute('src');video.load();}
    rejectReady?.(new DOMException('재생이 취소됐습니다.','AbortError'));
  }};
}
