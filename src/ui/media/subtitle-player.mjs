export const subtitleDefaults = Object.freeze({ fontSize:24, backgroundOpacity:60, offsetSeconds:0, position:'bottom', lines:[true,true,true] });
export function subtitleSettings(value = {}) {
  const number = (key, min, max, fallback) => Number.isFinite(value?.[key]) ? Math.min(max, Math.max(min, value[key])) : fallback;
  return { fontSize:Math.round(number('fontSize',14,48,24)), backgroundOpacity:Math.round(number('backgroundOpacity',0,100,60)),
    offsetSeconds:Math.round(number('offsetSeconds',-600,600,0)*2)/2, position:value?.position === 'top' ? 'top':'bottom',
    lines:[0,1,2].map(index => typeof value?.lines?.[index] === 'boolean' ? value.lines[index]:true) };
}
export function captionLines(text, enabled) {
  return text.replace(/\r\n?/gu,'\n').split('\n').filter((_, index) => enabled[Math.min(index,2)]);
}
export function cueIndex(cues, text = cue => cue.text) {
  const rows = Array.from(cues || [], cue => ({start:cue.startTime,end:cue.endTime,text:text(cue)}))
    .filter(cue => Number.isFinite(cue.start) && Number.isFinite(cue.end) && cue.end > cue.start).sort((a,b)=>a.start-b.start);
  let maximum = -Infinity;
  return {rows,ends:rows.map(cue => maximum=Math.max(maximum,cue.end))};
}
export function captionsAt(index, time, settings) {
  const at=time-settings.offsetSeconds;
  let low=0,high=index.ends.length;
  while(low<high){const mid=(low+high)>>>1;if(index.ends[mid]<=at)low=mid+1;else high=mid;}
  const lines=[];
  for(let i=low;i<index.rows.length&&index.rows[i].start<=at;i++){
    const cue=index.rows[i];if(cue.end>at)lines.push(...captionLines(cue.text,settings.lines));
  }
  return lines;
}
export function createSubtitleRenderer(video, layer) {
  let track, settings=subtitleSettings(), cached, frame, previous='';
  function changed(){cached=undefined;render();}
  function render(){
    let lines=[];
    if(track){
      if(track.mode!=='hidden')track.mode='hidden';
      const cues=track.cues;
      if(!cached || cached.count!==(cues?.length||0) || cached.first!==cues?.[0] || cached.last!==cues?.[cues.length-1]) cached={count:cues?.length||0,first:cues?.[0],last:cues?.[cues.length-1],index:cueIndex(cues,cue=>{
        try{return cue.getCueAsHTML().textContent||'';}catch{return cue.text||'';}
      })};
      lines=captionsAt(cached.index,video.currentTime,settings);
    }
    const signature=JSON.stringify(lines);
    if(signature!==previous){
      previous=signature;
      layer.replaceChildren(...lines.map(line=>{const span=layer.ownerDocument.createElement('span');span.className='video-caption-line';span.textContent=line;return span;}));
    }
    layer.hidden=!lines.some(line=>line.trim());
  }
  function tick(){frame=undefined;render();if(!video.paused&&!video.ended)frame=requestAnimationFrame(tick);}
  function wake(){if(frame!==undefined)cancelAnimationFrame(frame);frame=undefined;tick();}
  for(const event of ['play','pause','seeked','timeupdate','loadedmetadata','ended','emptied'])video.addEventListener(event,wake);
  return {
    select(next){track?.removeEventListener('cuechange',changed);track=next;track?.addEventListener('cuechange',changed);cached=undefined;render();},
    configure(value){settings=subtitleSettings(value);layer.dataset.position=settings.position;layer.style.setProperty('--subtitle-size',settings.fontSize+'px');layer.style.setProperty('--subtitle-opacity',String(settings.backgroundOpacity/100));render();},
    refresh(){cached=undefined;render();},
    destroy(){if(frame!==undefined)cancelAnimationFrame(frame);for(const event of ['play','pause','seeked','timeupdate','loadedmetadata','ended','emptied'])video.removeEventListener(event,wake);track?.removeEventListener('cuechange',changed);track=undefined;render();}
  };
}
