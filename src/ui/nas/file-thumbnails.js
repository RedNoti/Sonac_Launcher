'use strict';

window.createFileThumbnails = function({load, render = (item,signal) => import('../media/thumbnail-ui.mjs').then(module=>module.renderThumbnail(item,signal))}) {
  const formats = /\.(?:png|jpe?g|gif|webp|bmp|avif|ico|hei[cf]|tiff?|psd|arw|cr[23]|nef|dng|raw|orf|rw2|raf|mp4|m4v|webm|mov|mkv|pdf|docx|txt|md|csv|tsv|log|json|xml|ya?ml)$/iu;
  let generation = 0, identity, active = 0, queue = [], cacheBytes = 0;
  const cache = new Map(), controllers = new Set(), waiting = new Map();
  const observer = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
    for (const entry of entries) if (entry.isIntersecting) {
      observer.unobserve(entry.target);
      const job = waiting.get(entry.target);waiting.delete(entry.target);
      if (job) queue.push(job);
    }
    pump();
  },{rootMargin:'100px'}) : undefined;
  function clearCache() {
    for (const value of cache.values()) if (value.url) URL.revokeObjectURL(value.url);
    cache.clear();cacheBytes=0;
  }
  function reset(nextIdentity = identity) {
    generation++;queue=[];waiting.clear();observer?.disconnect();
    for(const controller of controllers)controller.abort();
    if(nextIdentity!==identity){clearCache();identity=nextIdentity;}
  }
  function store(key,blob) {
    const value={url:blob ? URL.createObjectURL(blob):undefined,size:blob?.size||0,at:Date.now()};
    cache.set(key,value);cacheBytes+=value.size;
    while(cache.size>96 || cacheBytes>8*1024*1024){
      const key=cache.keys().next().value,old=cache.get(key);cache.delete(key);cacheBytes-=old.size;
      if(old.url)URL.revokeObjectURL(old.url);
    }
    return value;
  }
  function show(job,value) {
    if(!value?.url || job.generation!==generation || !job.element.isConnected)return;
    const image=document.createElement('img');image.alt='';image.className='file-thumbnail';image.draggable=false;
    image.addEventListener('load',()=>{
      if(job.generation===generation && job.element.isConnected){job.element.replaceChildren(image);job.element.classList.add('has-thumbnail');}
    },{once:true});
    image.src=value.url;
  }
  async function run(job) {
    const controller=new AbortController();controllers.add(controller);
    const timer=setTimeout(()=>controller.abort(),20000);
    try {
      const item=await load(job.source,job.folder,job.file.path);
      controller.signal.throwIfAborted();
      const blob=item ? await render(item,controller.signal):undefined;
      controller.signal.throwIfAborted();
      if(job.generation===generation)show(job,store(job.key,blob));
    } catch {
      // The existing type icon remains visible for unsupported files/failures.
      if(job.generation===generation)store(job.key,undefined);
    } finally {clearTimeout(timer);controllers.delete(controller);active--;pump();}
  }
  function pump() {
    while(active<2 && queue.length){const job=queue.shift();if(job.generation!==generation || !job.element.isConnected)continue;active++;void run(job);}
  }
  function observe(element,file,source,folder) {
    if(file.directory || !formats.test(file.name) || !['remote','local'].includes(source))return;
    const key=JSON.stringify([identity,source,folder,file.path,file.size,file.modified||generation]);
    const job={element,file,source,folder,key,generation};
    const value=cache.get(key);
    if(value && Date.now()-value.at<60000){cache.delete(key);cache.set(key,value);show(job,value);return;}
    if(value){cache.delete(key);cacheBytes-=value.size;if(value.url)URL.revokeObjectURL(value.url);}
    if(observer){waiting.set(element,job);observer.observe(element);}
    else {queue.push(job);queueMicrotask(pump);}
  }
  return {observe,reset,clear(){reset();clearCache();}};
};
