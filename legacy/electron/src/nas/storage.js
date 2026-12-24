'use strict';

const { httpsFetch, pinnedDispatcher } = require('../network/transport');
const { StorageQueue } = require('./storage-queue');
const { createNasAdmin } = require('./nas-admin');
const requestQueue = new StorageQueue();
// A streamed transfer must not block session checks and directory/admin reads.
const transferQueue = new StorageQueue();

const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { openAsBlob } = require('node:fs');
const { SaxesParser } = require('saxes');

const networkCodes = new Set(['SONAC_NETWORK', 'EAI_AGAIN', 'ENOTFOUND', 'ENETUNREACH', 'ENETDOWN',
  'EHOSTUNREACH', 'EHOSTDOWN', 'ENETRESET', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET']);

function networkFailure(error) {
  return error?.name === 'TimeoutError' || networkCodes.has(error?.code) || networkCodes.has(error?.cause?.code);
}

async function retryStorageRead(read, signal) {
  signal?.throwIfAborted();
  try {
    return await read();
  } catch (error) {
    signal?.throwIfAborted();
    if (!networkFailure(error)) throw error;
    await delay(750, undefined, { signal });
    signal?.throwIfAborted();
    return read();
  }
}

const APIS = {
  auth: 'SYNO.API.Auth',
  list: 'SYNO.FileStation.List',
  download: 'SYNO.FileStation.Download',
  upload: 'SYNO.FileStation.Upload',
  mkdir: 'SYNO.FileStation.CreateFolder',
  delete: 'SYNO.FileStation.Delete',
  rename: 'SYNO.FileStation.Rename',
  extract: 'SYNO.FileStation.Extract',
  sharing: 'SYNO.FileStation.Sharing',
  move: 'SYNO.FileStation.CopyMove'
};
const DSM_ERRORS = {
  105: '이 계정에는 File Station 사용 권한이 없습니다.',
  106: '로그인 세션이 만료됐습니다.',
  107: '로그인 세션이 종료됐습니다.',
  119: 'DSM이 로그인 세션을 확인하지 못했습니다.',
  400: 'DSM 사용자 이름 또는 비밀번호를 확인하세요.',
  401: 'DSM 계정이 비활성화됐거나 이 작업에 필요한 권한이 없습니다.',
  402: 'DSM 계정 또는 파일에 대한 접근이 거부됐습니다.',
  403: '인증 앱에서 생성한 6자리 OTP를 입력하세요.',
  404: 'DSM이 OTP를 확인하지 못했습니다.',
  407: 'DSM에서 이 IP의 로그인을 차단했습니다.',
  408: 'DSM 비밀번호를 변경한 후 다시 로그인하세요.',
  409: 'DSM 계정의 비밀번호가 만료됐습니다.',
  414: 'DSM 계정 보안 설정에서 이 로그인을 허용하는지 확인하세요.',
  416: 'DSM에서 이 계정의 2단계 인증을 설정해야 합니다.',
  417: 'DSM에서 이 계정의 로그인을 일시적으로 차단했습니다.',
  418: 'DSM 계정이 비활성화됐습니다.',
  900: 'NAS에서 항목을 삭제할 수 없습니다. 공유 폴더 권한을 확인하세요.',
  1805: 'NAS에 같은 이름의 파일이 이미 있습니다.'
};

function remotePath(value) {
  if (typeof value !== 'string' || value.length > 4096 || !value.startsWith('/') || /[\\\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error('저장소 경로가 올바르지 않습니다.');
  }
  const segments = value.replace(/\/$/u, '').split('/').slice(1);
  if (segments.some(segment => !segment || segment === '.' || segment === '..')) {
    throw new Error('저장소 경로가 올바르지 않습니다.');
  }
  return segments.length ? '/' + segments.join('/') : '/';
}

function childPath(parent, name) {
  if (typeof name !== 'string' || !name || name.includes('/')) {
    throw new Error('저장소 파일 이름이 올바르지 않습니다.');
  }
  return remotePath(parent === '/' ? '/' + name : parent + '/' + name);
}

function endpoint(value, provider) {
  let url;
  const address = value.trim();
  const hostOnly = provider === 'synology' && /^(?:\[[\da-f:.]+\]|[^\s/:@?#\\]+)(?::\d+)?\/?$/iu.test(address);
  try {
    url = new URL(hostOnly ? 'https://' + address : address);
  } catch {
    throw new Error('저장소의 호스트 이름 또는 HTTPS 주소를 입력하세요.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('계정 정보, 쿼리, 해시를 제외한 HTTPS 주소를 입력하세요.');
  }
  if (provider === 'synology' && url.hostname === 'quickconnect.to' && !url.port) {
    const alias = /^\/([a-z][a-z0-9-]{0,62})\/?$/iu.exec(url.pathname)?.[1];
    if (alias) return 'https://' + alias.toLowerCase() + '.quickconnect.to';
  }
  if (provider === 'synology' && url.pathname !== '/') {
    throw new Error('DSM 주소에서 경로를 빼고 호스트와 포트만 입력하세요.');
  }
  return provider === 'synology' ? url.origin : url.href.replace(/\/$/u, '') + '/';
}

function request(url, options = {}, signal, timeout = 30000) {
  const queue = timeout > 30000 ? transferQueue : requestQueue;
  return queue.request(async () => {
    const limit = AbortSignal.timeout(timeout);
    const activeSignal = signal ? AbortSignal.any([signal, limit]) : limit;
    return { response: await sendRequest(url, options, activeSignal, limit), signal: activeSignal };
  }, signal);
}

async function sendRequest(url, options, signal, limit) {
  try {
    const response = await httpsFetch(url, {
      ...options, redirect: 'manual', cache: 'no-store',
      signal: signal ? AbortSignal.any([signal, limit]) : limit
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new Error('서버가 다른 주소로 이동시켰습니다. 최종 HTTPS 주소를 입력하세요.');
    }
    return response;
  } catch (error) {
    if (limit.aborted) throw Object.assign(new Error('저장소 응답 시간이 초과됐습니다.'), { code: 'SONAC_NETWORK' });
    if (signal?.aborted) throw signal.reason;
    const code = error.cause?.code;
    if (code === 'SONAC_CERT_PIN') throw new Error('NAS 인증서 공개 키가 등록한 값과 다릅니다.');
    if (code?.includes('CERT') || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') {
      throw new Error('서버의 TLS 인증서를 확인할 수 없습니다. 인증서에 등록된 도메인과 신뢰 체인을 확인하세요.');
    }
    if (error instanceof TypeError) {
      const failure = new Error('저장소에 연결할 수 없습니다. 주소, 포트, 네트워크를 확인하세요.', { cause: error.cause });
      if (networkFailure(error)) failure.code = 'SONAC_NETWORK';
      throw failure;
    }
    throw error;
  }
}

async function checked(response) {
  if (response.ok) return response;
  await response.body?.cancel();
  const errors = {
    401: '사용자 이름과 비밀번호를 확인하세요.',
    403: '이 작업에 필요한 저장소 권한을 확인하세요.',
    404: '저장소 주소 또는 파일 경로를 찾을 수 없습니다.',
    405: '이 주소에서 요청한 저장소 기능을 사용할 수 없습니다.',
    412: '서버에 같은 이름의 파일이 이미 있습니다.',
    413: '서버의 업로드 크기 제한을 초과했습니다.',
    507: '저장소 공간이 부족합니다.'
  };
  const error = new Error(`${errors[response.status] || '저장소 요청에 실패했습니다.'} (HTTP ${response.status})`);
  if ([502, 503, 504].includes(response.status)) error.code = 'SONAC_NETWORK';
  throw error;
}

async function responseText(response, limit = 8 * 1024 * 1024) {
  if (!response.body) throw new Error('서버 응답이 비어 있습니다.');
  let length = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > limit) throw new Error('서버 응답이 너무 큽니다.');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, length).toString('utf8');
}

async function dsmJSON(response, phase = '') {
  await checked(response);
  const content = await responseText(response);
  let payload;
  try {
    payload = JSON.parse(content);
  } catch {
    throw new Error('DSM API 응답을 읽을 수 없습니다. DSM 직접 접속 주소를 확인하세요.');
  }
  if (payload?.success === true) return payload.data;
  const code = Number(payload?.error?.code);
  const message = Number.isInteger(code)
    ? `${DSM_ERRORS[code] || 'DSM 요청이 실패했습니다.'} (DSM ${code})`
    : 'DSM API 응답 형식이 올바르지 않습니다.';
  const error = new Error(phase ? phase + ' · ' + message : message);
  error.dsmCode = code;
  throw error;
}

async function quickConnectOrigin(origin, signal) {
  const { hostname, port } = new URL(origin);
  const alias = !port && /^([a-z][a-z0-9-]{0,62})\.quickconnect\.to$/u.exec(hostname)?.[1];
  if (!alias) return origin;
  const discover = async (host, command) => {
    const response = await request('https://' + host + '/Serv.php', {
      method: 'POST',
      body: JSON.stringify([{ version: 1, command, id: 'mainapp_https', serverID: alias,
        stop_when_error: false, stop_when_success: command === 'request_tunnel', is_gofile: false, path: '' }])
    }, signal, command === 'request_tunnel' ? 30000 : 10000);
    await checked(response);
    try {
      return JSON.parse(await responseText(response, 65536))?.[0];
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw new Error('Synology QuickConnect 연결 정보를 읽을 수 없습니다.', { cause: error });
    }
  };
  const info = await discover('global.quickconnect.to', 'get_server_info');
  if (info?.errno !== 0) throw new Error('QuickConnect ID와 NAS의 QuickConnect 설정을 확인하세요.');
  let region = info.env?.relay_region;
  if (!info.service?.relay_dn) {
    const control = info.env?.control_host;
    if (!/^[a-z0-9-]+\.quickconnect\.to$/u.test(control || '')) {
      throw new Error('Synology QuickConnect 중계 서버 주소를 확인할 수 없습니다.');
    }
    const tunnel = await discover(control, 'request_tunnel');
    if (tunnel?.errno !== 0) throw new Error('NAS의 QuickConnect 중계 서비스를 확인하세요.');
    region = tunnel.env?.relay_region;
  }
  if (!/^[a-z]{2}\d{1,3}$/u.test(region || '')) {
    throw new Error('QuickConnect HTTPS 중계 주소를 확인할 수 없습니다.');
  }
  return 'https://' + alias + '.' + region + '.quickconnect.to';
}

function dsmSession(response, data) {
  const validId = value => typeof value === 'string' && /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]{1,1024}$/u.test(value);
  const cookieId = response.headers.getSetCookie()
    .map(cookie => /^id=([^;]*)/u.exec(cookie)?.[1].trim().replace(/^"([^"]*)"$/u, '$1'))
    .find(validId);
  const id = cookieId || data?.sid;
  if (!validId(id)) throw new Error('DSM 로그인 응답에서 세션 ID를 받을 수 없습니다.');
  const headers = { Cookie: 'id=' + id };
  const parameters = {};
  if (data?.synotoken) {
    if (typeof data.synotoken !== 'string' || !/^[\x21-\x7e]{1,1024}$/u.test(data.synotoken)) {
      throw new Error('DSM 로그인 응답에서 올바른 요청 토큰을 받을 수 없습니다.');
    }
    headers['X-SYNO-TOKEN'] = data.synotoken;
    parameters.SynoToken = data.synotoken;
  }
  return { headers, parameters };
}

class Synology {
  constructor(profile) {
    this.profile = profile;
    this.dispatcher = pinnedDispatcher(profile.pin);
    this.methods = {};
    this.session = null;
  }

  async connect(secret, otp, remember, signal) {
    const origin = await quickConnectOrigin(this.profile.url, signal);
    const infoURL = new URL('/webapi/query.cgi', origin);
    infoURL.search = new URLSearchParams({
      api: 'SYNO.API.Info', version: '1', method: 'query', query: Object.values(APIS).join(',')
    });
    const info = await dsmJSON(await request(infoURL, { dispatcher: this.dispatcher }, signal), 'DSM API 조회');
    const supported = { auth: 6, list: 2, download: 2, upload: 2, delete: 2, mkdir: 2, rename: 2, extract: 2, move: 3, sharing: 3 };
    delete this.methods.delete;
    delete this.methods.mkdir;
    delete this.methods.rename;
    delete this.methods.extract;
    delete this.methods.move;
    delete this.methods.sharing;
    for (const [type, api] of Object.entries(APIS)) {
      const entry = info?.[api];
      const version = Math.max(Number(entry?.minVersion), Math.min(supported[type], Number(entry?.maxVersion)));
      if (!/^(?:[\w-]+\/)*[\w.-]+\.cgi$/u.test(entry?.path || '') || !Number.isInteger(version) ||
          version > Number(entry.maxVersion) || (['move','sharing'].includes(type) && version < 3) || (!['auth', 'rename'].includes(type) && version < 2)) {
        if (['delete', 'mkdir', 'rename', 'extract', 'move', 'sharing'].includes(type)) continue;
        throw new Error('DSM File Station API를 찾을 수 없습니다. NAS에서 File Station 패키지 상태를 확인하세요.');
      }
      this.methods[type] = { api, version: String(version), url: new URL('/webapi/' + entry.path, origin) };
    }
    const auth = {
      account: this.profile.user, passwd: secret.password, session: 'FileStation',
      format: 'cookie', enable_syno_token: 'yes'
    };
    if (otp) auth.otp_code = otp;
    if (secret.deviceId) auth.device_id = secret.deviceId;
    if (remember && (otp || secret.deviceId)) {
      auth.enable_device_token = 'yes';
      auth.device_name = 'sonac launcher';
    }
    const response = await this.post('auth', 'login', auth, signal);
    const data = await dsmJSON(response, 'DSM 계정 인증');
    this.session = dsmSession(response, data);
    this.admin = createNasAdmin({ user: this.profile.user,
      discover: async (query, signal) => {
        const url = new URL('/webapi/query.cgi', origin);
        url.search = new URLSearchParams({ api: 'SYNO.API.Info', version: '1', method: 'query', query });
        return dsmJSON(await request(url, { dispatcher: this.dispatcher }, signal, 10000), 'NAS 관리 API 조회');
      },
      call: async (entry, method, values, signal) => {
        const response = await request(new URL('/webapi/' + entry.path, origin), {
          method: 'POST', dispatcher: this.dispatcher, headers: this.session?.headers,
          body: new URLSearchParams({ api: entry.api, version: entry.version, method, ...this.session?.parameters, ...values })
        }, signal, 10000);
        try { return await dsmJSON(response, 'NAS 관리 조회'); }
        catch (error) {
          if (error.dsmCode === 105) error.message = 'NAS에서 이 관리 항목의 조회 권한을 허용하지 않았습니다.';
          throw error;
        }
      }
    });
    try {
      await this.list('/', signal);
    } catch (error) {
      await this.logout();
      error.message = 'File Station 연결 확인 · ' + error.message;
      throw error;
    }
    return { password: secret.password, deviceId: data?.did || secret.deviceId };
  }

  parameters(type, method, values, session = this.session) {
    const { api, version } = this.methods[type];
    return { api, version, method, ...session?.parameters, ...values };
  }

  post(type, method, values, signal, timeout) {
    const session = type === 'auth' && method === 'login' ? null : this.session;
    return request(this.methods[type].url, {
      method: 'POST', headers: session?.headers, dispatcher: this.dispatcher,
      body: new URLSearchParams(this.parameters(type, method, values, session))
    }, signal, timeout);
  }

  async list(folder, signal) {
    folder = remotePath(folder);
    const root = folder === '/';
    const entries = [];
    const fields = root ? {} : { additional: '["size","time"]', folder_path: JSON.stringify(folder) };
    let offset = 0;
    do {
      const data = await retryStorageRead(async () => dsmJSON(await this.post('list', root ? 'list_share' : 'list', {
        ...fields, offset: String(offset), limit: '250'
      }, signal)), signal);
      const rows = root ? data?.shares : data?.files;
      if (!Array.isArray(rows)) throw new Error('DSM 파일 목록 응답이 올바르지 않습니다.');
      for (const row of rows) {
        const path = childPath(folder, row.name);
        if (row.path !== path) throw new Error('DSM에서 예상과 다른 파일 경로를 반환했습니다.');
        entries.push({
          name: row.name, path, directory: root || row.isdir === true,
          size: typeof row.additional?.size === 'number' ? row.additional.size : null,
          modified: typeof row.additional?.time?.mtime === 'number' ? row.additional.time.mtime * 1000 : null
        });
      }
      offset += rows.length;
      if (offset > 50000) throw new Error('DSM 파일 목록이 너무 큽니다.');
      if (!rows.length || offset >= Number(data.total ?? offset)) break;
    } while (true);
    return entries;
  }

  async download(path, signal) {
    const response = await checked(await this.post('download', 'download', {
      path: JSON.stringify([remotePath(path)]), mode: 'download'
    }, signal, 3600000));
    if (!response.headers.has('content-disposition') &&
        /^(?:application\/json|text\/html)/iu.test(response.headers.get('content-type') || '')) {
      await dsmJSON(response);
      throw new Error('DSM이 파일 대신 상태 응답을 반환했습니다.');
    }
    return response;
  }

  async upload(folder, name, content, { overwrite = false, signal, progress } = {}) {
    childPath(folder, name);
    if (/["\\\r\n]/u.test(name)) throw new Error('DSM에 업로드할 수 없는 파일 이름입니다.');
    const fields = this.parameters('upload', 'upload', {
      path: remotePath(folder), create_parents: 'false'
    });
    if (overwrite) fields.overwrite = fields.version === '2' ? 'true' : 'overwrite';
    // Omitting overwrite makes DSM return a conflict instead of silently skipping the upload.
    const boundary = randomUUID();
    const preamble = Buffer.from(Object.entries(fields).map(([key, value]) =>
      `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`
    ).join('') + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
    const ending = Buffer.from(`\r\n--${boundary}--\r\n`);
    async function* parts() {
      yield preamble;
      let sent = 0;
      progress?.(name, sent, content.size);
      for await (const chunk of content.stream()) {
        yield chunk;
        sent += chunk.length;
        progress?.(name, sent, content.size);
      }
      yield ending;
    }
    await dsmJSON(await request(this.methods.upload.url, {
      method: 'POST', duplex: 'half', body: parts(), dispatcher: this.dispatcher,
      headers: {
        ...this.session?.headers,
        'Content-Type': 'multipart/form-data; boundary=' + boundary,
        'Content-Length': String(preamble.length + content.size + ending.length)
      }
    }, signal, 3600000));
  }

  async mkdir(folder, name, signal) {
    if (!this.methods.mkdir) throw new Error('이 NAS에서 폴더 만들기를 사용할 수 없습니다.');
    childPath(folder, name);
    await dsmJSON(await this.post('mkdir', 'create', {
      folder_path: JSON.stringify([remotePath(folder)]), name: JSON.stringify([name])
    }, signal));
  }

  async shareFile(filename, signal) {
    if (!this.methods.sharing) throw new Error('NAS에서 File Station 공유 링크 기능을 사용할 수 없습니다.');
    const data = await dsmJSON(await this.post('sharing','create',{path:JSON.stringify(remotePath(filename))},signal));
    const link = data?.links?.[0]?.url || data?.url;
    let url;try { url = new URL(link); } catch { throw new Error('NAS에서 공유 링크를 만들지 못했습니다.'); }
    if (!['https:','http:'].includes(url.protocol) || url.username || url.password) throw new Error('NAS 공유 링크 주소가 올바르지 않습니다.');
    return url.href;
  }

  async rename(folder, entry, name, signal) {
    if (!this.methods.rename) throw new Error('이 NAS에서 이름 바꾸기를 사용할 수 없습니다.');
    childPath(folder, name);
    const field = value => this.methods.rename.version === '2' ? JSON.stringify([value]) : value;
    await dsmJSON(await this.post('rename', 'rename', {
      path: field(remotePath(entry.path)), name: field(name)
    }, signal));
  }

  async startExtract(archive, folder, signal) {
    if (!this.methods.extract) throw new Error('이 NAS에서 File Station 압축 풀기 API를 사용할 수 없습니다.');
    const data = await dsmJSON(await this.post('extract', 'start', {
      file_path: JSON.stringify(remotePath(archive)),
      dest_folder_path: JSON.stringify(remotePath(folder)),
      keep_dir: 'true', create_subfolder: 'false', overwrite: 'false'
    }, signal));
    const task = data?.taskid ?? data?.task_id;
    if (typeof task !== 'string' || !task || task.length > 256) {
      throw new Error('DSM 압축 풀기 작업 ID를 확인할 수 없습니다.');
    }
    return task;
  }

  async extractStatus(task, signal) {
    const data = await dsmJSON(await this.post('extract', 'status', { taskid: JSON.stringify(task) }, signal));
    if (typeof data?.finished !== 'boolean') throw new Error('DSM 압축 풀기 상태를 확인할 수 없습니다.');
    return data;
  }

  async stopExtract(task, signal) {
    await dsmJSON(await this.post('extract', 'stop', { taskid: JSON.stringify(task) }, signal));
  }

  async startMove(entries, destination, signal, copy = false) {
    if (!this.methods.move) throw new Error('이 NAS에서 File Station 이동 API를 사용할 수 없습니다.');
    const data = await dsmJSON(await this.post('move', 'start', {
      path: JSON.stringify(entries.map(entry => remotePath(entry.path))),
      dest_folder_path: JSON.stringify(remotePath(destination)),
      remove_src: String(!copy), overwrite: 'false', accurate_progress: 'true'
    }, signal));
    if (typeof data?.taskid !== 'string' || !data.taskid || data.taskid.length > 256) {
      throw new Error('NAS 이동 작업 ID를 확인할 수 없습니다.');
    }
    return data.taskid;
  }

  async moveStatus(task, signal) {
    const data = await dsmJSON(await this.post('move', 'status', { taskid: JSON.stringify(task) }, signal));
    if (typeof data?.finished !== 'boolean') throw new Error('NAS 이동 작업 상태를 확인할 수 없습니다.');
    return data;
  }

  async delete(entry, signal) {
    if (!this.methods.delete) throw new Error('이 NAS에서 File Station 삭제 기능을 사용할 수 없습니다.');
    await dsmJSON(await this.post('delete', 'delete', {
      path: JSON.stringify([remotePath(entry.path)]), recursive: String(entry.directory)
    }, signal, 3600000));
  }

  async logout() {
    if (!this.session) return;
    try {
      const response = await this.post('auth', 'logout', { session: 'FileStation' }, undefined, 5000);
      await response.body?.cancel();
    } catch {
      // Local logout still completes when the NAS is offline.
    } finally {
      this.session = null;
    }
  }
}

const PROPFIND = '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>';

function davResponses(xml) {
  const parser = new SaxesParser({ xmlns: true });
  const stack = [];
  const rows = [];
  let row;
  let prop;
  let text = '';
  let multistatus = false;
  parser.on('doctype', () => { throw new Error('지원하지 않는 WebDAV 응답입니다.'); });
  parser.on('opentag', tag => {
    const name = tag.uri === 'DAV:' ? tag.local : '';
    stack.push(name);
    text = '';
    if (stack.length === 1) multistatus = name === 'multistatus';
    if (name === 'response' && stack.length === 2) row = { properties: {} };
    if (row && name === 'propstat') prop = {};
    if (prop && name === 'collection' && stack.at(-2) === 'resourcetype') prop.directory = true;
    if (prop && name === 'resourcetype') prop.hasType = true;
  });
  parser.on('text', value => { text += value; });
  parser.on('closetag', () => {
    const name = stack.pop();
    if (row && name === 'href' && stack.at(-1) === 'response') row.href = text.trim();
    if (prop && ['status', 'getcontentlength', 'getlastmodified'].includes(name)) prop[name] = text.trim();
    if (row && prop && name === 'propstat') {
      if (/^HTTP\/\S+ 200(?: |$)/u.test(prop.status || '')) Object.assign(row.properties, prop);
      prop = undefined;
    }
    if (row && name === 'response' && stack.length === 1) {
      rows.push(row);
      row = undefined;
    }
    text = '';
  });
  try {
    parser.write(xml).close();
    if (!multistatus) throw new Error();
    return rows;
  } catch {
    throw new Error('WebDAV 파일 목록을 읽을 수 없습니다.');
  }
}

class WebDAV {
  constructor(profile) {
    this.profile = profile;
    this.base = new URL(profile.url);
    this.dispatcher = pinnedDispatcher(profile.pin);
  }

  async connect(secret, _otp, _remember, signal) {
    if (this.profile.user.includes(':')) throw new Error('WebDAV 사용자 이름에 콜론을 사용할 수 없습니다.');
    this.authorization = 'Basic ' + Buffer.from(this.profile.user + ':' + secret.password).toString('base64');
    await this.list('/', signal);
    return { password: secret.password };
  }

  url(path, directory = false) {
    const suffix = remotePath(path).split('/').slice(1).map(encodeURIComponent).join('/');
    return new URL(this.base.href + suffix + (suffix && directory ? '/' : ''));
  }

  send(url, options, signal, timeout) {
    return request(url, {
      ...options, headers: { Authorization: this.authorization, ...options.headers }, dispatcher: this.dispatcher
    }, signal, timeout).then(checked);
  }

  async list(folder, signal) {
    folder = remotePath(folder);
    const url = this.url(folder, true);
    const response = await this.send(url, {
      method: 'PROPFIND', body: PROPFIND,
      headers: { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' }
    }, signal);
    if (response.status !== 207) {
      await response.body?.cancel();
      throw new Error('서버가 WebDAV 파일 목록을 반환하지 않았습니다.');
    }
    const files = [];
    let collection = false;
    const parent = decodeURIComponent(url.pathname);
    for (const row of davResponses(await responseText(response))) {
      if (!row.href || !row.properties.hasType) continue;
      const href = new URL(row.href, url);
      if (href.origin !== url.origin || href.search || href.hash) continue;
      const path = decodeURIComponent(href.pathname).replace(/\/$/u, '');
      if (path === parent.slice(0, -1)) {
        collection = row.properties.directory === true;
        continue;
      }
      if (!path.startsWith(parent)) continue;
      const name = path.slice(parent.length);
      if (!name || name.includes('/')) continue;
      const { directory, getcontentlength, getlastmodified } = row.properties;
      files.push({
        name, path: childPath(folder, name), directory: directory === true,
        size: /^\d+$/u.test(getcontentlength) ? Number(getcontentlength) : null,
        modified: Date.parse(getlastmodified) || null
      });
    }
    if (!collection) throw new Error('WebDAV에서 공유 폴더를 확인할 수 없습니다.');
    return files;
  }

  download(path, signal) {
    return this.send(this.url(path), { method: 'GET' }, signal, 3600000);
  }

  async upload(folder, name, content, { overwrite = false, signal, progress } = {}) {
    const headers = { 'Content-Type': 'application/octet-stream', 'Content-Length': String(content.size) };
    if (!overwrite) headers['If-None-Match'] = '*';
    async function* trackUpload() {
      let sent = 0;
      progress(name, sent, content.size);
      for await (const chunk of content.stream()) {
        yield chunk;
        sent += chunk.length;
        progress(name, sent, content.size);
      }
    }
    const response = await this.send(this.url(childPath(folder, name)), {
      method: 'PUT', body: progress ? trackUpload() : content, duplex: 'half', headers
    }, signal, 3600000);
    await response.body?.cancel();
  }

  async mkdir(folder, name, signal) {
    const response = await this.send(this.url(childPath(folder, name), true), { method: 'MKCOL' }, signal);
    await response.body?.cancel();
  }

  async rename(folder, entry, name, signal) {
    const response = await this.send(this.url(entry.path, entry.directory), {
      method: 'MOVE',
      headers: { Destination: this.url(childPath(folder, name), entry.directory).href, Overwrite: 'F' }
    }, signal);
    await response.body?.cancel();
    if (response.status === 207) throw new Error('저장소에서 일부 항목의 이름을 바꾸지 못했습니다.');
  }

  async delete(entry, signal) {
    const response = await this.send(this.url(entry.path, entry.directory), { method: 'DELETE' }, signal, 3600000);
    await response.body?.cancel();
    if (response.status === 207) throw new Error('저장소에서 일부 항목을 삭제하지 못했습니다.');
  }

  async logout() {
    this.authorization = undefined;
  }
}

function storage(profile) {
  return profile.provider === 'synology' ? new Synology(profile) : new WebDAV(profile);
}

module.exports = { storage, endpoint, remotePath, childPath, openAsBlob, networkFailure, retryStorageRead };
