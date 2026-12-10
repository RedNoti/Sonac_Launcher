'use strict';

const { spawn, execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { parseEnv, promisify, stripVTControlCharacters } = require('node:util');
const { unzipSync } = require('fflate');
const { httpsFetch } = require('../network/transport');

const zipLimit = 128 * 1024 ** 2;
const extractedLimit = 384 * 1024 ** 2;
const gitApi = 'https://api.github.com';
const cdns = new Set(['https://release-assets.githubusercontent.com', 'https://objects.githubusercontent.com']);

async function confirmRepositorySource(source, signal, token, ask) {
  const url = new URL(source);
  const parts = url.pathname.split('/').filter(Boolean);
  if (url.origin !== 'https://github.com' || parts.length < 2 ||
      !parts.slice(0, 2).every(part => /^[\w.-]+$/u.test(part))) {
    throw new Error('GitHub 저장소 주소를 확인하세요.');
  }
  const repository = parts.slice(0, 2).join('/');
  const endpoint = gitApi + '/repos/' + repository;
  const response = await httpsFetch(endpoint, {
    headers: githubHeaders(endpoint, 'application/vnd.github+json', token), redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)])
  });
  const info = JSON.parse(await readBody(response, 1024 * 1024));
  if (typeof info.private !== 'boolean') throw new Error('저장소의 공개 여부를 확인할 수 없습니다.');
  if (info.private) return true;
  return await ask({
    title: '공개 프로젝트 배포 주의',
    message: '이 저장소는 공개되어 있습니다. 릴리스 ZIP에 .env, SSL 개인키 또는 비밀번호를 넣으면 다른 사람도 내려받을 수 있습니다.',
    detail: repository + '\n민감한 설정이 공개되지 않았는지 확인한 뒤 배포하세요.',
    action: '확인하고 배포', confirm: true, danger: true, requiredConfirmation: true
  }) === true;
}

function githubHeaders(url, accept, token) {
  const headers = { Accept: accept, 'User-Agent': 'sonac-launcher' };
  if (new URL(url).origin === gitApi && token) {
    headers.Authorization = 'Bearer ' + token;
  }
  return headers;
}

async function readBody(response, limit) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    if (response.status === 401) throw new Error('GitHub 토큰이 만료되었거나 올바르지 않습니다. 다시 연결하세요.');
    if (response.status === 403 || response.status === 404) {
      throw new Error('GitHub 릴리스를 읽을 수 없습니다. 토큰의 저장소 읽기 권한과 릴리스 주소를 확인하세요. (HTTP ' + response.status + ')');
    }
    throw new Error('GitHub에서 릴리스 파일을 읽을 수 없습니다. (HTTP ' + response.status + ')');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error('GitHub 응답이 최대 크기를 초과했습니다.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function releaseAssets(source, signal, token = process.env.SONAC_RELEASE_GITHUB_TOKEN) {
  const [owner, repository, , kind, value, directName] = new URL(source).pathname.slice(1).replace(/\/$/u, '').split('/');
  const repo = gitApi + '/repos/' + owner + '/' + repository;
  const tag = ['tag', 'download'].includes(kind) ? decodeURIComponent(value) : null;
  const endpoint = tag ? '/releases/tags/' + encodeURIComponent(tag)
    : kind === 'latest' ? '/releases/latest' : '/releases?per_page=30';
  const options = { redirect: 'error', cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) };
  const url = repo + endpoint;
  const response = await httpsFetch(url, { ...options, headers: githubHeaders(url, 'application/vnd.github+json', token) });
  const result = JSON.parse(await readBody(response, 4 * 1024 ** 2));
  const releases = Array.isArray(result)
    ? result.filter(release => !release.draft).sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at))
    : [result];
  const name = kind === 'download' ? directName : value === 'download' ? directName : null;
  const assets = releases.flatMap(release => release.assets
    .filter(asset => asset.state === 'uploaded' && /\.zip$/iu.test(asset.name) &&
      (!name || asset.name === decodeURIComponent(name)))
    .map(asset => ({
      id: asset.id, name: asset.name, size: asset.size, tag: release.tag_name, digest: asset.digest,
      url: repo + '/releases/assets/' + asset.id
    })));
  if (!assets.length) throw new Error('GitHub 릴리스의 Assets에 배포용 ZIP 파일을 올려주세요.');
  return assets;
}

async function downloadAsset(asset, signal, token = process.env.SONAC_RELEASE_GITHUB_TOKEN) {
  if (!Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > zipLimit) {
    throw new Error('배포 ZIP은 128 MiB 이하로 올려주세요.');
  }
  const options = { redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(300000)]) };
  let url = new URL(asset.url);
  for (let redirects = 0; redirects < 4; redirects++) {
    const response = await httpsFetch(url, { ...options, headers: githubHeaders(url, 'application/octet-stream', token) });
    if (![301, 302, 303, 307, 308].includes(response.status)) {
      const data = await readBody(response, asset.size);
      if (data.length !== asset.size || (asset.digest &&
          'sha256:' + createHash('sha256').update(data).digest('hex') !== asset.digest)) {
        throw new Error('배포 ZIP 검증에 실패했습니다.');
      }
      return data;
    }
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (!location) break;
    url = new URL(location, url);
    if (!cdns.has(url.origin) || url.username || url.password) break;
  }
  throw new Error('GitHub 릴리스 다운로드 주소를 확인할 수 없습니다.');
}

async function extractZip(bytes, directory, signal, {
  limit = extractedLimit, entryLimit = 20000, validatePart, preserveDirectories = false
} = {}) {
  const paths = new Set();
  const directories = [];
  const tree = new Map();
  let bytesExpected = 0;
  const files = unzipSync(bytes, { filter({ name, size, originalSize, compression }) {
    const parts = name.replace(/\/$/u, '').split('/');
    if (name.length > 4096 || parts.some(part => !part || part === '.' || part === '..' ||
        /^[. ]*$/u.test(part) || /[. ]$/u.test(part) || /[<>:"\\|?*\x00-\x1f]/u.test(part) ||
        /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part) || part === '__proto__')) {
      throw new Error('ZIP에 사용할 수 없는 파일 경로가 있습니다.');
    }
    if (validatePart) parts.forEach(validatePart);
    const key = parts.join('/').normalize('NFC').toLowerCase();
    if (paths.has(key)) throw new Error('ZIP에 중복된 파일 경로가 있습니다.');
    paths.add(key);
    const directoryEntry = name.endsWith('/');
    if (preserveDirectories) {
      if (parts.length > 50) throw new Error('ZIP의 폴더 구조가 너무 깊습니다.');
      for (let depth = 1; depth <= parts.length; depth++) {
        const fullPath = parts.slice(0, depth).join('/');
        const folded = fullPath.normalize('NFC').toLowerCase();
        const isDirectory = depth < parts.length || directoryEntry;
        const previous = tree.get(folded);
        if (previous && (previous.fullPath !== fullPath || previous.isDirectory !== isDirectory)) {
          throw new Error('ZIP에 서로 충돌하는 파일 또는 폴더 경로가 있습니다.');
        }
        tree.set(folded, { fullPath, isDirectory });
        if (tree.size > entryLimit) throw new Error('ZIP에 압축을 풀 항목이 너무 많습니다.');
      }
    }
    bytesExpected += compression === 0 ? size : originalSize;
    if (paths.size > entryLimit || bytesExpected > limit) throw new Error('ZIP 압축 해제 크기 한도를 초과했습니다.');
    if (!directoryEntry) return true;
    if (preserveDirectories) directories.push(parts);
    return false;
  } });
  if (!Object.keys(files).length && !directories.length) throw new Error('ZIP에 압축을 풀 항목이 없습니다.');
  for (const parts of directories) {
    signal.throwIfAborted();
    await fs.mkdir(path.join(directory, ...parts), { recursive: true });
  }
  for (const [name, data] of Object.entries(files)) {
    signal.throwIfAborted();
    const target = path.join(directory, ...name.split('/'));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, data, { flag: 'wx', mode: 0o600 });
  }
}

async function deploymentFolder(directory) {
  const items = await fs.readdir(directory, { withFileTypes: true });
  const roots = items.filter(item => !['__MACOSX', '.DS_Store'].includes(item.name));
  return roots.length === 1 && roots[0].isDirectory() ? path.join(directory, roots[0].name) : directory;
}

async function pythonLaunchSpec(cwd, platform = process.platform, run = promisify(execFile)) {
  const candidates = platform === 'win32'
    ? [['python', []], ['py', ['-3']], ['python3', []]]
    : [['python3', []], ['python', []]];
  for (const [command, prefix] of candidates) {
    try {
      const { stdout, stderr } = await run(command, [...prefix, '--version'], {
        cwd, windowsHide: true, timeout: 3000, maxBuffer: 8192
      });
      if (!/^Python 3\./u.test((stdout || stderr || '').trim())) continue;
      return { cwd, command, args: [...prefix, '-u', 'main.py'] };
    } catch {
      // Try the next Python 3 launcher when this executable is missing or unusable.
    }
  }
  throw new Error('main.py를 찾았지만 Python 3을 실행할 수 없습니다. 이 PC에 Python 3을 설치하고 PATH에 추가한 뒤 런처를 다시 실행하세요.');
}

async function launchSpec(directory) {
  const windows = process.platform === 'win32';
  const cwd = await deploymentFolder(directory);
  const items = await fs.readdir(cwd, { withFileTypes: true });
  const names = new Set(items.filter(item => item.isFile()).map(item => item.name));
  const shell = windows ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe') : '/bin/sh';
  const script = windows ? 'start.cmd' : 'start.sh';
  if (names.has(script)) {
    return { cwd, releaseRoot: directory, command: shell, args: windows ? ['/d', '/c', script] : [script] };
  }
  if (names.has('package.json')) {
    const { scripts } = JSON.parse(await fs.readFile(path.join(cwd, 'package.json'), 'utf8'));
    if (typeof scripts?.start === 'string' && scripts.start.trim()) {
      return { cwd, releaseRoot: directory, command: windows ? shell : 'npm', args: windows ? ['/d', '/c', 'npm.cmd', 'start'] : ['start'] };
    }
  }
  const entry = ['server.cjs', 'server.js', 'server.mjs'].find(name => names.has(name));
  if (entry) return { cwd, releaseRoot: directory, command: 'node', args: [entry] };
  if (names.has('main.py')) return { ...await pythonLaunchSpec(cwd), releaseRoot: directory };
  throw new Error('ZIP에 ' + script + ', package.json의 start 스크립트, server.cjs/server.js/server.mjs 또는 main.py를 넣어주세요.');
}

async function deploymentEnvironment(cwd, releaseRoot, dataDirectory, inherited = process.env) {
  // Preserve the user's server settings (DB_*, JWT_*, etc.) just as a normal
  // terminal launch would, while withholding launcher/tool internals.
  const env = Object.fromEntries(Object.entries(inherited).filter(([name]) =>
    !/^(?:SONAC_|ELECTRON_|CODEX_|NODE_OPTIONS$|NODE_PATH$)/iu.test(name)));
  const origins = new Map();
  // Explicit local settings override bundled .env, then .env.local, then inherited values.
  for (const folder of [...new Set([releaseRoot, cwd, dataDirectory].map(value => path.resolve(value)))]) {
    for (const name of ['.env.local', '.env']) {
      const content = await fs.readFile(path.join(folder, name), 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return '';
      });
      for (const [key, value] of Object.entries(parseEnv(content))) {
        env[key] = value;
        origins.set(key, folder);
      }
    }
  }
  let bundledFiles;
  async function findBundledFiles() {
    if (bundledFiles) return bundledFiles;
    bundledFiles = [];
    const pending = [path.resolve(releaseRoot)];
    let scanned = 0;
    while (pending.length) {
      const folder = pending.pop();
      for (const item of await fs.readdir(folder, { withFileTypes: true })) {
        if (++scanned > 20000) throw new Error('SSL 파일 검색 항목이 너무 많습니다. .env의 파일 경로를 확인하세요.');
        const file = path.join(folder, item.name);
        if (item.isDirectory() && !['node_modules', '.git', '.venv', 'venv'].includes(item.name)) pending.push(file);
        else if (item.isFile()) bundledFiles.push(file);
      }
    }
    return bundledFiles;
  }
  for (const key of ['SSL_KEYFILE', 'SSL_CERTFILE', 'SSL_CA_CERTFILE']) {
    const value = env[key];
    if (!value) continue;
    const portable = value.replace(/[\\/]/gu, path.sep);
    const absolute = path.isAbsolute(portable) || path.win32.isAbsolute(value);
    const candidates = absolute ? [portable] : [...new Set([
      origins.get(key) || cwd, cwd, releaseRoot
    ])].map(folder => path.resolve(folder, portable));
    let selected;
    for (const file of candidates) {
      try { if ((await fs.stat(file)).isFile()) { selected = file; break; } }
      catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error; }
    }
    if (!selected) {
      const files = await findBundledFiles();
      const relative = value.replace(/\\/gu, '/').replace(/^\.\//u, '');
      const suffixMatches = files.filter(file => file.split(path.sep).join('/').endsWith('/' + relative));
      const matches = suffixMatches.length ? suffixMatches : files.filter(file => path.basename(file) === path.basename(portable));
      if (matches.length > 1) throw new Error(key + '에 해당하는 파일이 ZIP에 여러 개 있습니다. .env에 정확한 상대 경로를 지정하세요.');
      selected = matches[0];
    }
    if (!selected) throw new Error(key + ' 파일을 찾을 수 없습니다: ' + value + '\nZIP에 해당 SSL 파일을 포함하거나 .env의 경로를 수정하세요.');
    env[key] = path.resolve(selected);
  }
  return { ...env, SONAC_DATA_DIR: dataDirectory };
}

async function startProcess({ cwd, command, args, releaseRoot = cwd }, dataDirectory, runtime, onExit) {
  const env = await deploymentEnvironment(cwd, releaseRoot, dataDirectory);
  const child = spawn(command, args, { cwd, env,
    detached: process.platform !== 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  runtime.child = child;
  const append = text => appendLog(runtime, text);
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', append);
  }
  return new Promise((resolve, reject) => {
    let startup;
    child.once('spawn', () => {
      append('\n[런처] 프로세스 시작\n');
      startup = setTimeout(resolve, 850);
    });
    child.once('error', error => {
      append('\n[런처] ' + error.message + '\n');
      if (!child.pid) reject(new Error('서버 실행에 실패했습니다. 실행 프로그램(' + command + ')의 설치 상태와 시작 스크립트를 확인하세요.'));
    });
    child.once('close', (code, signal) => {
      clearTimeout(startup);
      append('\n[런처] 프로세스 종료 (' + (signal ?? code ?? '알 수 없음') + ')\n');
      if (runtime.child === child) runtime.child = null;
      reject(new Error('서버가 시작 직후 종료되었습니다. 로그를 확인하세요.'));
      onExit(code, signal);
    });
  });
}

function appendLog(runtime, text) {
  runtime.log = (runtime.log + stripVTControlCharacters(text)).slice(-96000);
}

async function stopProcess(runtime) {
  const child = runtime.child;
  if (!child?.pid) return;
  appendLog(runtime, '\n[런처] 서버 중지 요청 · 실행 중인 프로세스를 종료합니다.\n');
  const closed = new Promise(resolve => child.once('close', resolve));
  if (process.platform === 'win32') {
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    await promisify(execFile)(taskkill, ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, timeout: 8000 })
      .catch(error => { if (runtime.child === child && child.exitCode === null) throw error; });
  } else {
    const kill = signal => {
      try { process.kill(-child.pid, signal); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    };
    kill('SIGTERM');
    await Promise.race([closed, delay(2500, undefined, { ref: false })]);
    kill('SIGKILL');
  }
  await Promise.race([closed, delay(4000, undefined, { ref: false })]);
  if (runtime.child === child) throw new Error('서버 프로세스 종료를 확인할 수 없습니다.');
}

module.exports = { confirmRepositorySource, releaseAssets, downloadAsset, extractZip, deploymentFolder, pythonLaunchSpec,
  launchSpec, deploymentEnvironment, startProcess, stopProcess, appendLog };
