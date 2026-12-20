'use strict';
(() => {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const now = Date.now(), listeners = {};
  const profile = { id:'demo', provider:'synology', url:'https://nas.example.test', user:'demo', name:'디자인 데모 NAS' };
  const reports = [{ at:now, day:'2026-12-16', title:'서버 일일 보고 · 2026-12-16', delivery:'sent', services:3, down:1, degraded:0,
    summary:'3개 서비스 중 1개 경로에서 오류를 확인했습니다.', sections:[{name:'데모 사이트',tone:'good',text:'응답 정상 · 인증서 확인 완료'},{name:'문서 서비스',tone:'bad',text:'/about 경로 404 · 재시도 후에도 동일'}]}];
  const monitoring = { enabled:true, checking:false,time:'09:00',hasWebhook:true,deliveryEnabled:true,
    targets:['홈페이지','문서 서비스','상태 페이지'].map((name,i)=>({id:'site-'+i,name,url:'https://site'+i+'.example.test',
      latest:{status:i===1?'down':'healthy',at:now,latencyMs:420+i*180,httpStatus:i===1?404:200,issue:i===1?'http':undefined,attempts:i===1?2:1,scope:'HTTP',checks:[],expectedChecks:3}})),
    dailyReports:reports };
  const server = { email:'demo@example.test', githubLogin:'demo-team', files:[
    {id:'server-a',name:'웹 서비스',url:'https://github.com/example/service/releases',installed:'a1.1.2',updatedAt:now,phase:'running'},
    {id:'server-b',name:'문서 API',url:'https://github.com/example/docs/releases',installed:'v1.0.0',phase:'stopped'}], monitoring };
  const entries = [
    {name:'프로젝트',path:'/Shared/프로젝트',directory:true},
    {name:'README.md',path:'/Shared/README.md',size:1520,modified:now,directory:false},
    {name:'main.py',path:'/Shared/main.py',size:4880,modified:now-3600000,directory:false},
    {name:'발표 영상.mp4',path:'/Shared/발표 영상.mp4',size:2*1024**3,modified:now,directory:false},
    {name:'프로젝트.zip',path:'/Shared/프로젝트.zip',size:24*1024**2,modified:now,directory:false}
  ];
  const areas = ['문서','코드','미디어','작업 폴더'].map((name,i)=>({id:'area-'+i,groupId:'group-'+i,name,source:'nas',remote:'/Shared/'+name,local:'/demo/'+name,
    last:{downloaded:4,skipped:2,fileCount:6,files:['README.md','main.py'],checkedAt:now,errors:0}}));
  let session = { versionLabel:'a0.5.9.6 · 디자인 데모', usageMode:'both', usageFeatures:['nas','mail','server'], device:'데모 기기',
    profile,nasProfiles:[profile],connected:true,connecting:false,nasAdmin:{admin:true,resources:true,logs:true,storage:true},
    runningAreas:[],lightMode:false,aiEmail:'demo@example.test',syncConflictPolicy:'ask',serverRemembered:true,serverUpdaterAccount:server,
    settings:{remote:'/Shared',local:'/demo',automatic:false,interval:5,areas,syncGroups:areas.map((a,i)=>({id:'group-'+i,name:a.name})),
      mediaFolders:{audio:'/Music',video:'/Video'},layout:{version:1,links:{},shortcuts:[]}},
    github:{login:'demo-team',tracked:['example/launcher']},sync:{downloaded:4,skipped:2,errors:0,checkedAt:now} };
  const mail = { selected:'mail-demo',accounts:[{id:'mail-demo',email:'demo@example.test',name:'데모 메일',smtpHost:'smtp.example.test',protocol:'imap',count:2,downloadedFolders:['INBOX']}],
    folders:[{path:'INBOX',name:'받은 편지함',count:3},{path:'Sent',name:'보낸 편지함',count:1}],
    messages:[{id:'m1',folder:'INBOX',from:'디자인 팀',to:'demo@example.test',subject:'런처 화면 검토',snippet:'색상과 모션을 함께 확인해 주세요.',date:now,read:false},
      {id:'m2',folder:'INBOX',from:'개발 팀',subject:'동기화 작업 결과',snippet:'PC 파일 보존 옵션이 적용되었습니다.',date:now-3600000,read:false},
      {id:'m3',folder:'INBOX',from:'운영 팀',subject:'서버 일일 보고',snippet:'서비스 상태와 경로 점검 결과입니다.',date:now-7200000,read:true}] };
  const emit = changes => { session={...session,...changes}; listeners.state?.(session); return session; };
  const api = {
    browserPreview:true,platform:'darwin',state:async()=>session,onState:fn=>listeners.state=fn,onAiText:fn=>listeners.text=fn,onAiPhase:fn=>listeners.phase=fn,
    onSyncProgress:fn=>listeners.sync=fn,onTransfer:fn=>listeners.transfer=fn,
    setPreference:async(name,value)=>name==='automaticSync'?emit({settings:{...session.settings,automatic:value}}):emit({[name]:value}),
    areaRemove:async id=>{
      const settings=id==='base'?{...session.settings,remote:'',local:'',automatic:false,last:null}
        :{...session.settings,areas:session.settings.areas.filter(area=>area.id!==id)};
      emit({settings,...id==='base'?{sync:null}:{}});return true;
    },
    areaGroupRemove:async id=>{
      emit({settings:{...session.settings,areas:session.settings.areas.filter(area=>area.groupId!==id),syncGroups:session.settings.syncGroups.filter(group=>group.id!==id)}});return true;
    },
    remoteWrites:async value=>emit({settings:{...session.settings,remoteWrites:value}}),
    setUsageMode:async(value,preparing)=>preparing?session:emit({usageMode:Array.isArray(value)?value.includes('nas')?'both':'server':value,usageFeatures:Array.isArray(value)?value:session.usageFeatures}),
    login:async()=>{emit({connecting:true});await wait(700);return emit({connected:true,connecting:false});},
    logout:async()=>emit({connected:false}),switchNas:async()=>emit({connected:false}),
    serverUpdaterLogin:async()=>emit({serverUpdaterAccount:server,aiEmail:'demo@example.test'}),serverUpdaterRestore:async()=>session,
    serverUpdaterLogout:async()=>emit({serverUpdaterAccount:null}),serverLogs:async()=>'> デザインデモ\n[server] 起動完了\nGET /health 200 OK'.replace('デザインデモ','디자인 데모').replace('起動完了','시작 완료'),
    list:async folder=>{await wait(450);return folder==='/'?[{name:'공유 폴더',path:'/Shared',directory:true}]:entries;},
    listLocal:async()=>({root:'/demo',entries}),areaFolder:async()=>({entries,files:entries}),githubRepos:async()=>[{name:'example/launcher',private:false}],githubCommits:async()=>[{sha:'a1b2c3d',message:'디자인과 모션 정리',date:now}],
    nasAdminRead:async(kind,offset)=>{await wait(400);return {kind,offset,checkedAt:new Date().toISOString(),cpu:24.5,memory:62.8,
      network:[{name:'total',rx:1250000,tx:64000},{name:'LAN 1',rx:1250000,tx:64000}],total:120,
      logs:Array.from({length:offset?20:100},(_,i)=>({time:(i%3?'2026-12-16':'2026-12-15')+' 09:00:'+String(i%60).padStart(2,'0'),level:i%4?'info':'warning',user:'demo',message:i%2?'[LAN 1] link up.':'[LAN 1] link down.'})),
      pools:[1,2].map(i=>({id:'reuse_'+i,name:'reuse_'+i,type:'shr_without_disk_protect',status:'normal',used:i===1?1.3e12:808.5e9,total:4e12,volumeIds:['volume_'+i],diskIds:['sata'+i]})),
      volumes:[1,2].map(i=>({id:'volume_'+i,name:'/volume'+i,poolPath:'reuse_'+i,type:'ext4',status:'normal',used:i===1?1.3e12:808.5e9,total:4e12})),
      disks:[1,2].map(i=>({id:'sata'+i,name:'Drive '+i,model:'NAS HDD',status:'normal',health:'normal',temperature:30+i,total:4e12}))}},
    mailState:async()=>mail,mailSync:async()=>{await wait(650);return mail;},
    mailRead:async(_,id)=>({...mail.messages.find(m=>m.id===id),text:'이 메일은 디자인 가이드의 예제입니다.\n\n본문 읽기와 뒤로가기, 답장·새 메일 작성 흐름을 확인할 수 있습니다.',attachments:[]}),
    mailAction:async(action,ids)=>{for(const m of mail.messages.filter(m=>ids.includes(m.id))){if(action==='star')m.star=true;if(action==='unstar')m.star=false;if(action==='trash')m.bucket='trash';}return mail;},
    mailSend:async()=>{await wait(600);return mail;},mailTest:async()=>({ticket:'demo',checks:['디자인 데모 연결']}),mailAttachPick:async()=>[{id:'demo',name:'가이드.md',size:2048}],
    aiHistory:async()=>[{id:'demo-chat',title:'디자인과 모션 검토',messages:[{role:'user',content:'화면 구성과 모션을 간단히 정리해 줘.'},{role:'assistant',content:'화면은 홈, 파일, 미디어, 메일, AI, 서버와 설정으로 구성됩니다. 공통 뒤로가기와 하단 작업 알림을 사용합니다.'}]}],
    aiTitle:async()=>null,
    aiChat:async(id)=>{listeners.phase?.(id,'reasoning');await wait(900);listeners.phase?.(id,'writing');const text='이 답변은 디자인 데모입니다. 글자가 순서대로 나타나며, 홈으로 이동해도 하단 알림에서 진행 상태를 볼 수 있습니다.';for(const part of text.match(/.{1,5}/gu)){listeners.text?.(id,part);await wait(80);}return {content:text};},
    aiCancel:async()=>{},aiUsage:async()=>({tokens:1250}),aiPickFiles:async()=>[{id:'demo',name:'디자인.md',size:2048}],
    syncAll:async(id)=>{for(let i=1;i<=4;i++){listeners.sync?.(id,{name:areas[i-1].name,index:i,total:4,file:'README.md',received:i*256000,size:1024000});await wait(600);}
      return areas.map((a,i)=>({name:a.name,downloaded:4,skipped:2,errors:i===1?1:0,message:i===1?'main.py · PC 수정 내용이 있어 보존했습니다.':''}));},
    preview:async(id,source,folder,item)=>{
      if(!/\.(?:md|py|txt)$/iu.test(item))throw Error('이 예제에는 해당 파일 내용이 포함되어 있지 않습니다.');
      return {kind:'text',url:'data:text/plain;charset=utf-8,'+encodeURIComponent('# SONAC LAUNCHER\n\n디자인 가이드의 파일 미리보기 예제입니다.\n실제 NAS 파일은 읽지 않습니다.')};
    },
    mediaPlay:async(id,kind)=> {
      if(kind!=='audio')throw Error('이 가이드에는 실제 영상 파일이 포함되어 있지 않습니다.');
      const length=8000*30, bytes=new Uint8Array(44+length*2),view=new DataView(bytes.buffer);
      const text=(at,value)=>{for(let i=0;i<value.length;i++)bytes[at+i]=value.charCodeAt(i);};
      text(0,'RIFF');view.setUint32(4,bytes.length-8,true);text(8,'WAVE');text(12,'fmt ');view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,1,true);view.setUint32(24,8000,true);view.setUint32(28,16000,true);view.setUint16(32,2,true);view.setUint16(34,16,true);text(36,'data');view.setUint32(40,length*2,true);
      return {url:URL.createObjectURL(new Blob([bytes],{type:'audio/wav'})),metadata:{title:'무음 재생 예제',artist:'SONAC Demo',duration:30}};
    },
    musicMetadata:async()=>({title:'무음 재생 예제',artist:'SONAC Demo',duration:30}),
    mediaScan:async(kind)=>({entries:kind==='video'?[]:[],folders:[]}),closePreview:async()=>{},
    terminal:async()=>window.demoShow('terminal')
  };
  window.launcher=new Proxy(api,{get:(target,key)=>target[key]??(async()=>{window.toast?.('디자인 데모에서는 이 작업의 화면만 확인할 수 있습니다.');return null;})});
  window.demoSession=()=>session;
  window.demoEmit=emit;
  window.addEventListener('message',event=>{
    if(event.source!==parent||event.data?.scope!=='sonac-design-guide')return;
    if(event.data.command==='theme'){window.setSonacTheme?.(event.data.value);emit({lightMode:!!event.data.value});}
    if(event.data.command==='device')window.setSonacDevicePreview?.(event.data.value);
    if(event.data.command==='platform'){document.body.dataset.platform=['win32','linux'].includes(event.data.value)?event.data.value:'darwin';window.dispatchEvent(new Event('resize'));}
    if(event.data.command==='motion')document.documentElement.classList.toggle('guide-no-motion',!!event.data.value);
  });
})();
