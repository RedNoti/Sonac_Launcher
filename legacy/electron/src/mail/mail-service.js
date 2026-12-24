'use strict';
const net = require('node:net');
const tls = require('node:tls');
const { once } = require('node:events');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const MAX_MESSAGE = 12 * 1024 ** 2;
function connectionError(error) {
  const causes = [];
  for (let current = error; current && causes.length < 8 && !causes.includes(current); current = current.cause) causes.push(current);
  const mismatch = causes.find(e => e.code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    (e.host && e.cert && tls.checkServerIdentity(e.host, e.cert)));
  const clean = value => String(value || '').replace(/[\r\n\0]/gu, ' ').slice(0,500);
  if (mismatch) {
    const host = clean(mismatch.host);
    const names = clean(mismatch.cert?.subjectaltname || mismatch.cert?.subject?.CN);
    return new Error('메일 서버 주소' + (host ? ' (' + host + ')' : '') + '와 인증서 이름이 일치하지 않습니다.' +
      (names ? ' 인증서에 등록된 이름: ' + names + '.' : '') + ' 수신·발신 서버 주소 또는 서버 인증서를 확인하세요.', { cause: error });
  }
  const code = causes.map(e => e.code).find(c => ['CERT_HAS_EXPIRED','DEPTH_ZERO_SELF_SIGNED_CERT','SELF_SIGNED_CERT_IN_CHAIN','UNABLE_TO_VERIFY_LEAF_SIGNATURE','ENOTFOUND','EAI_AGAIN','ECONNREFUSED','ETIMEDOUT','ECONNRESET'].includes(c));
  const messages = {
    CERT_HAS_EXPIRED: '메일 서버 인증서가 만료되었습니다. 서버 인증서를 갱신하세요.',
    DEPTH_ZERO_SELF_SIGNED_CERT: '메일 서버가 자체 서명 인증서를 사용합니다. 신뢰할 수 있는 인증서로 서버를 설정하세요.',
    SELF_SIGNED_CERT_IN_CHAIN: '메일 서버 인증서의 발급 기관을 신뢰할 수 없습니다. 서버 인증서 설정을 확인하세요.',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: '메일 서버 인증서 체인을 검증할 수 없습니다. 서버의 중간 인증서를 확인하세요.',
    ENOTFOUND: '메일 서버 주소를 찾을 수 없습니다. 수신·발신 서버 이름을 확인하세요.',
    EAI_AGAIN: '메일 서버 주소 조회가 지연되었습니다. 잠시 후 다시 연결하세요.',
    ECONNREFUSED: '메일 서버가 연결을 거부했습니다. 서버 주소·포트와 메일 서비스 실행 상태를 확인하세요.',
    ETIMEDOUT: '메일 서버 연결 시간이 초과되었습니다. 서버 주소·포트와 네트워크를 확인하세요.',
    ECONNRESET: '메일 서버가 연결을 종료했습니다. 암호화 방식과 포트를 확인한 뒤 다시 연결하세요.'
  };
  return code ? new Error(messages[code], { cause: error }) : error;
}
function config(input) {
  if (!input || !['imap','pop3'].includes(input.protocol)) throw new Error('IMAP 또는 POP3를 선택하세요.');
  const clean = (s,max=254) => { if(typeof s!=='string'||!s.trim()||s.length>max||/[\r\n\0]/u.test(s))throw new Error('메일 연결 정보를 확인하세요.');return s.trim(); };
  const host=clean(input.host);if(/[\s/@:#?\\]/u.test(host))throw new Error('수신 서버에는 호스트 이름만 입력하세요.');
  const port=Number(input.port);if(!Number.isInteger(port)||port<1||port>65535)throw new Error('포트 번호를 확인하세요.');
  const email=clean(input.email);if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email))throw new Error('이메일 주소를 확인하세요.');
  const password=input.password;if(typeof password!=='string'||!password||password.length>4096||/[\r\n\0]/u.test(password))throw new Error('비밀번호를 확인하세요.');
  const result={protocol:input.protocol,email,host,port,secure:input.secure!==false,password};
  if(input.smtpHost){const smtpHost=clean(input.smtpHost),smtpPort=Number(input.smtpPort);if(/[\s/@:#?\\]/u.test(smtpHost)||!Number.isInteger(smtpPort)||smtpPort<1||smtpPort>65535)throw new Error('SMTP 서버와 포트를 확인하세요.');Object.assign(result,{smtpHost,smtpPort,smtpSecure:input.smtpSecure===true});}
  return result;
}
class PopSession {
  constructor(socket) {
    this.socket=socket;this.buffer=Buffer.alloc(0);this.waiters=[];this.error=null;
    this.onData=chunk=>{this.buffer=Buffer.concat([this.buffer,chunk]);if(this.buffer.length>MAX_MESSAGE) return this.fail(new Error('메일 크기가 수신 한도를 초과했습니다.'));this.flush();};
    this.onError=err=>this.fail(err);this.onClose=()=>this.fail(new Error('메일 서버 연결이 종료되었습니다.'));
    socket.on('data',this.onData);socket.on('error',this.onError);socket.on('close',this.onClose);socket.setTimeout(20000,()=>socket.destroy(new Error('메일 서버 응답 시간이 초과되었습니다.')));
  }
  fail(err){this.error=err;for(const w of this.waiters.splice(0))w.reject(err);this.socket.destroy();}
  flush(){while(this.waiters.length){const n=this.buffer.indexOf('\r\n');if(n<0)break;const line=this.buffer.subarray(0,n);this.buffer=this.buffer.subarray(n+2);this.waiters.shift().resolve(line);}}
  line(){if(this.error)return Promise.reject(this.error);return new Promise((resolve,reject)=>{this.waiters.push({resolve,reject});this.flush();});}
  detach(){this.socket.off('data',this.onData);this.socket.off('error',this.onError);this.socket.off('close',this.onClose);}
  async reply(multi=false){const first=(await this.line()).toString();if(!first.startsWith('+OK'))throw new Error('메일 서버가 요청을 거절했습니다. 계정·앱 비밀번호와 POP3 사용 설정을 확인하세요.');if(!multi)return first;const lines=[];let size=0;while(true){let line=await this.line();if(line.length===1&&line[0]===46)break;if(line[0]===46)line=line.subarray(1);size+=line.length+2;if(size>MAX_MESSAGE)throw new Error('메일 크기가 수신 한도를 초과했습니다.');lines.push(line);}return Buffer.concat(lines.flatMap(line=>[line,Buffer.from('\r\n')]));}
  command(text,multi=false){if(/[\r\n\0]/u.test(text))throw new Error('잘못된 메일 명령입니다.');this.socket.write(text+'\r\n');return this.reply(multi);}
}
async function pop(c, action) {
  let socket=c.secure ? tls.connect({host:c.host,port:c.port,servername:net.isIP(c.host)?undefined:c.host,minVersion:'TLSv1.2'}) : net.connect({host:c.host,port:c.port});
  let client=new PopSession(socket);
  try {
    await client.reply();
    if(!c.secure){await client.command('STLS');client.detach();socket=tls.connect({socket,servername:net.isIP(c.host)?undefined:c.host,minVersion:'TLSv1.2'});await once(socket,'secureConnect');client=new PopSession(socket);}
    await client.command('USER '+c.email);await client.command('PASS '+c.password);
    const result=await action(client);await client.command('QUIT');return result;
  } finally {socket.destroy();}
}
async function imap(c,action){const client=new ImapFlow({host:c.host,port:c.port,secure:c.secure,doSTARTTLS:c.secure?undefined:true,auth:{user:c.email,pass:c.password},logger:false,connectionTimeout:15000,greetingTimeout:15000,socketTimeout:20000,tls:{minVersion:'TLSv1.2'}});client.on('error',()=>{});try{await client.connect();return await action(client);}finally{await client.logout().catch(()=>client.close());}}
async function parse(source){const m=await simpleParser(source,{skipHtmlToText:false,skipTextToHtml:true,maxHtmlLengthToParse:MAX_MESSAGE,maxInlinedImagesSize:0});return {subject:(m.subject||'(제목 없음)').slice(0,1000),from:m.from?.text||'보낸 사람 없음',to:m.to?.text||'',date:m.date?.toISOString()||'',text:(m.text||'텍스트 본문이 없는 메일입니다.').slice(0,300000),attachments:m.attachments.map(a=>({name:a.filename||'첨부파일',size:a.size}))};}
async function testAccount(c){if(c.protocol==='pop3')return pop(c,async p=>{await p.command('STAT');return ['서버 연결','로그인 확인','받은 편지함 확인'];});return imap(c,async p=>{await p.list();return ['서버 연결','로그인 확인','메일함 목록 가져오기'];});}
async function syncAccount(c,account,folder='INBOX'){
 if(c.protocol==='pop3')return pop(c,async p=>{
   const ids=(await p.command('UIDL',true)).toString().trim().split('\r\n').filter(Boolean).map(s=>s.split(/\s+/u));
   const sizes=new Map((await p.command('LIST',true)).toString().trim().split('\r\n').map(s=>s.split(/\s+/u)));
   const messages=[];for(const [number,uid]of ids.slice(-100).reverse()){
     const id='pop:'+uid,old=account.messages?.find(m=>m.id===id);if(old){messages.push(old);continue;}
     if(Number(sizes.get(number))>MAX_MESSAGE){messages.push({id,uid,folder:'INBOX',subject:'용량이 큰 메일',from:c.email,date:'',read:false,star:false,text:'12 MiB를 초과하는 메일은 이 버전에서 본문을 가져오지 않습니다.'});continue;}
     messages.push({id,uid,folder:'INBOX',read:false,star:false,...await parse(await p.command('RETR '+number,true))});
   }return {folders:[{path:'INBOX',name:'받은 편지함'}],messages,retain:true};
 });
 return imap(c,async p=>{
  const folders=(await p.list()).filter(f=>!f.flags.has('\\Noselect')).map(f=>({path:f.path,name:f.name,specialUse:f.specialUse}));
  const targets=folder==='*'?folders.map(f=>f.path):[folder];
  const messages=[],previous=new Map((account.messages||[]).map(m=>[m.id,m]));
  for(const target of targets){
   const box=await p.mailboxOpen(target),batch=[];
   // Include cached mail outside the latest fetch window when retrying bulk reads.
   const pending=[...previous.values()].filter(m=>m.folder===target&&m.pendingRead&&m.validity===String(box.uidValidity));
   if(pending.length){await p.messageFlagsAdd(pending.map(m=>m.uid),['\\Seen'],{uid:true});for(const m of pending)delete m.pendingRead;}
   if(box.exists)for await(const m of p.fetch(Math.max(1,box.exists-99)+':*',{uid:true,envelope:true,flags:true,size:true})){
    const e=m.envelope,id=Buffer.from(target).toString('base64url')+':'+String(box.uidValidity)+':'+m.uid;
    const old=previous.get(id);
    batch.push({...old,id,uid:m.uid,validity:String(box.uidValidity),folder:target,subject:e?.subject||'(제목 없음)',from:(e?.from||[]).map(a=>a.name?`${a.name} <${a.address}>`:a.address).join(', '),date:e?.date?.toISOString()||'',read:old?.pendingRead?true:m.flags.has('\\Seen'),star:old?.pendingStar!==undefined?old.pendingStar:m.flags.has('\\Flagged'),size:m.size});
   }
   // Never issue another IMAP command while the fetch iterator owns the connection.
   for(const message of batch){
    if(message.pendingRead){await p.messageFlagsAdd(message.uid,['\\Seen'],{uid:true});delete message.pendingRead;}
    if(message.pendingStar!==undefined){await p[message.pendingStar?'messageFlagsAdd':'messageFlagsRemove'](message.uid,['\\Flagged'],{uid:true});delete message.pendingStar;}
    if(!Object.hasOwn(message,'text')){
     if(message.size>MAX_MESSAGE)message.text='이 메일은 용량이 커 본문을 저장하지 못했습니다. 서버 메일함에서 확인하세요.';
     else {const source=await p.fetchOne(message.uid,{source:true},{uid:true});if(!source)continue;Object.assign(message,await parse(source.source));}
    }
    messages.push(message);
   }
  }
  return {folders,messages,downloadedFolders:targets};
 });
}
async function readMessage(c,message){if(c.protocol==='pop3')return message;return imap(c,async p=>{const box=await p.mailboxOpen(message.folder);if(String(box.uidValidity)!==message.validity)throw new Error('메일함이 변경되었습니다. 새로고침하세요.');if(message.size>MAX_MESSAGE)throw new Error('12 MiB를 초과하는 메일은 본문을 가져올 수 없습니다.');const m=await p.fetchOne(message.uid,{source:true},{uid:true});if(!m)throw new Error('메일이 서버에서 이동되었거나 삭제되었습니다.');const body=await parse(m.source);await p.messageFlagsAdd(message.uid,['\\Seen'],{uid:true});return {...message,...body,read:true};});}
async function flagMessage(c,message,star){if(c.protocol==='imap')return imap(c,async p=>{const b=await p.mailboxOpen(message.folder);if(String(b.uidValidity)!==message.validity)throw new Error('메일함이 변경되었습니다. 새로고침하세요.');await p[star?'messageFlagsAdd':'messageFlagsRemove'](message.uid,['\\Flagged'],{uid:true});});}
async function sendMessage(c,input){if(!c.smtpHost)throw new Error('이 계정에 SMTP 발송 서버를 먼저 설정하세요.');if(typeof input?.to!=='string'||/[\r\n]/u.test(input.to)||!input.to.trim()||typeof input.text!=='string'||input.text.length>300000||typeof input.subject!=='string'||input.subject.length>1000||/[\r\n]/u.test(input.subject))throw new Error('받는 사람·제목·본문을 확인하세요.');const transport=require('nodemailer').createTransport({host:c.smtpHost,port:c.smtpPort,secure:c.smtpSecure,requireTLS:!c.smtpSecure,auth:{user:c.email,pass:c.password},connectionTimeout:15000,socketTimeout:20000,logger:false});try{return await transport.sendMail({from:c.email,to:input.to,subject:input.subject,text:input.text,attachments:input.attachments||[]});}finally{transport.close();}}
async function markMessagesRead(c,messages){
 if(c.protocol==='pop3'||!messages.length)return;
 return imap(c,async p=>{
  const folders=new Map();for(const m of messages){if(!folders.has(m.folder))folders.set(m.folder,[]);folders.get(m.folder).push(m);}
  for(const [folder,items]of folders){const box=await p.mailboxOpen(folder);if(items.some(m=>String(box.uidValidity)!==m.validity))throw new Error('메일함이 변경되었습니다. 새로고침하세요.');await p.messageFlagsAdd(items.map(m=>m.uid),['\\Seen'],{uid:true});}
 });
}
module.exports={markMessagesRead,connectionError,config,PopSession,testAccount,syncAccount,readMessage,flagMessage,sendMessage,parse};
