'use strict';
(() => {
  window.setSonacTheme = light => {
    document.documentElement.dataset.theme = light ? 'light' : 'dark';
    try { localStorage.setItem('sonac-light-mode', String(!!light)); } catch {}
    const source=document.querySelector('.signin-brand picture source');
    if(source)source.media=light?'not all':'all';
    for(const logo of document.querySelectorAll('.signin-brand picture img, .home-brand img'))logo.src=light?'assets/brand-light.png':'assets/brand-dark.png';
  };
  let initial=window.launcher?.initialLightMode ?? window.terminal?.initialLightMode ?? window.promptView?.initialLightMode;
  if(initial===undefined)try{initial=localStorage.getItem('sonac-light-mode')==='true';}catch{}
  window.setSonacTheme(initial===true);
  document.addEventListener('DOMContentLoaded',()=>window.setSonacTheme(document.documentElement.dataset.theme==='light'));
})();
