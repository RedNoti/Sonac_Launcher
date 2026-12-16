'use strict';
window.demoShow = async name => {
  document.querySelectorAll('dialog[open]').forEach(dialog=>dialog.close());
  document.getElementById('guide-terminal')?.remove();
  document.getElementById('guide-components')?.remove();
  servicePage=undefined;settingsOpen=false;browserMode=null;githubOpen=false;mailOpen=false;musicOpen=false;videoOpen=false;
  const s=demoSession();
  if(!s.connected)demoEmit({connected:true,connecting:false,usageMode:'both'});
  showPage();
  if(name==='home')return;
  if(name==='login'){demoEmit({connected:false,serverUpdaterAccount:null});return;}
  if(name==='setup'){editingUsage=true;usageStep=0;showPage();return;}
  editingUsage=false;
  if(name==='files')return enterBrowser('remote','/Shared');
  if(name==='github')return activate('github');
  if(name==='mail')return activate('mail');
  if(name==='ai')return activate('ai-assistant');
  if(name==='settings')return openSettings('launcher');
  if(name==='sync-settings')return openSettings('sync');
  if(name==='sync'){document.getElementById('sync-now').click();return;}
  if(name.startsWith('nas-'))return activate('nas-admin-'+name.slice(4));
  if(['server','monitoring','reports'].includes(name)){
    servicePage='server';showPage();selectServerTab({server:'server',monitoring:'web',reports:'report'}[name]);return;
  }
  if(name==='music'){
    const tracks=[{name:'Morning.mp3',path:'/Music/Morning.mp3',folder:'/Music',album:'데모 앨범',metadata:{title:'Morning',artist:'SONAC Demo',duration:180}},
      {name:'Evening.mp3',path:'/Music/Evening.mp3',folder:'/Music',album:'데모 앨범',metadata:{title:'Evening',artist:'SONAC Demo',duration:205}}];
    players.audio.folder='/Music';players.audio.entries=tracks;players.audio.selected=tracks[0];
    showMediaPlayer('audio');drawMusicLibrary(tracks);const job=players.audio.current=prepareMusic(tracks[0],0);await job.ready;renderMusicTrack(job);drawMusicTransport();return;
  }
  if(name==='video'){
    players.video.folder='/Video';players.video.entries=[{name:'발표 영상.mp4',path:'/Video/발표 영상.mp4',folder:'/Video',directory:false}];players.video.subtitles=[];
    showMediaPlayer('video');drawVideoLibrary(players.video);
    const svg='<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720"><rect width="1280" height="720" fill="#192741"/><circle cx="640" cy="330" r="60" fill="#2f66d8"/><path d="m625 300 45 30-45 30z" fill="white"/><text x="640" y="450" text-anchor="middle" fill="#cbd8ef" font-family="sans-serif" font-size="24">SONAC · 영상 영역 예제</text></svg>';
    document.getElementById('video-playback').poster='data:image/svg+xml;base64,'+btoa(unescape(encodeURIComponent(svg)));return;
  }
  if(name==='components'){
    const panel=make('main','','home');panel.id='guide-components';
    panel.style.cssText='position:fixed;inset:0;overflow:auto;background:var(--bg);z-index:45;padding:40px';
    panel.append(make('h1','공통 컴포넌트 · 아이콘'));
    const controls=make('section','','work-section');controls.append(make('h2','버튼과 입력'));
    const row=make('div','','work-row');
    for(const [label,type] of [['기본',''],['주요 동작','primary'],['삭제·위험','danger'],['비활성','']]){
      const b=make('button',label,type);b.type='button';b.disabled=label==='비활성';row.append(b);
    }
    const input=make('input');input.placeholder='입력·포커스 예제';input.setAttribute('aria-label','입력 예제');row.append(input);
    controls.append(row);panel.append(controls);
    const colors=make('section','','work-section');colors.append(make('h2','색상 역할'));
    const grid=make('div');grid.style.cssText='display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:12px';
    for(const token of ['bg','panel','card','tonal','overlay','line','blue','focus','good','warning','error']){
      const card=make('div');card.style.cssText='padding:16px;border:1px solid var(--line);border-radius:14px';
      const swatch=make('div');swatch.style.cssText='height:44px;border-radius:8px;margin-bottom:8px;background:var(--'+token+')';
      card.append(swatch,make('code','--'+token));grid.append(card);
    }
    colors.append(grid);panel.append(colors);
    const states=make('section','','work-section');states.append(make('h2','상태와 하단 알림'));
    states.append(make('p','불러오는 중…','work-meta'),make('p','권한을 확인할 수 없습니다.','notice bad'));
    const busy=button('진행 알림',()=>showSyncNotice('동기화 중','1 / 4','README.md · 전송 중'));
    const fail=button('실패 알림',()=>showSyncNotice('동기화 실패 · 원인 보기','1곳','코드 · PC 파일이 변경되어 보존했습니다.','error'));
    states.append(busy,fail);panel.append(states);
    const icons=make('section','','work-section');icons.append(make('h2','실제 SVG 아이콘'));
    const iconGrid=make('div');iconGrid.style.cssText='display:grid;grid-template-columns:repeat(auto-fit,minmax(100px,1fr));gap:12px';
    for(const name of new Set([...Object.keys(outlines),...Object.keys(referenceOutlines)])){
      const item=make('div');item.style.cssText='display:grid;justify-items:center;gap:8px;padding:18px;border:1px solid var(--line);border-radius:14px';
      const glyph=icon(name);glyph.style.cssText='width:30px;height:30px';item.append(glyph,make('small',name));iconGrid.append(item);
    }
    icons.append(iconGrid);panel.append(icons);document.body.append(panel);return;
  }
  if(name==='terminal'){
    const terminal=document.createElement('main');terminal.id='guide-terminal';terminal.className='terminal-page';
    terminal.style.cssText='position:fixed;inset:0;background:var(--bg);z-index:45;overflow:auto;padding:48px';
    terminal.innerHTML='<header class="terminal-header"><div class="terminal-heading"><button class="sonac-back" aria-label="홈으로"></button><h1>터미널</h1></div><button id="guide-terminal-add">+ 세션</button></header><div class="terminal-tabs"><button class="terminal-tab" aria-selected="true">창 1</button></div><section class="terminal-card" style="padding:24px;min-height:55vh;background:var(--recessed)"><p class="work-meta">디자인 예제 · 시스템 명령을 실행하지 않습니다.</p><pre id="guide-terminal-output" style="color:var(--text);font:15px/1.8 monospace">SONAC LAUNCHER\nhelp · pwd · ls 를 입력해 보세요.\n</pre><label style="display:flex;align-items:center">demo@sonac ~ % <input id="guide-terminal-input" aria-label="예제 명령어" autocomplete="off" style="max-width:600px;margin-left:12px"></label></section>';
    terminal.querySelector('.sonac-back').append(icon('chevron'));terminal.querySelector('.sonac-back').onclick=()=>terminal.remove();
    terminal.querySelector('#guide-terminal-add').onclick=()=>{const tab=document.createElement('button');tab.className='terminal-tab';tab.textContent='창 '+(terminal.querySelectorAll('.terminal-tab').length+1);terminal.querySelector('.terminal-tabs').append(tab);};
    terminal.querySelector('input').onkeydown=e=>{if(e.key!=='Enter')return;const input=e.target.value.trim();const answer={help:'예제 명령 · pwd, ls, help',pwd:'/home/demo',ls:'Documents  Projects  Music'}[input]||'디자인 예제에서는 이 명령을 실행하지 않습니다.';terminal.querySelector('pre').textContent+='demo@sonac ~ % '+input+'\n'+answer+'\n';e.target.value='';};document.body.append(terminal);return;
  }
};
window.addEventListener('error',event=>parent.postMessage({scope:'sonac-guide-error',message:event.message},'*'));
window.addEventListener('unhandledrejection',event=>parent.postMessage({scope:'sonac-guide-error',message:String(event.reason)},'*'));
