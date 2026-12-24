'use strict';
// One-off export using the original OS safeStorage implementation. The Rust app
// never needs Electron after import; decrypted data only crosses a private pipe.
const { app, safeStorage } = require('electron');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { profileBinding, unseal, wrapped, protectedOperation } = require('../src/auth/credentials');
app.setName('sonac launcher');
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
async function decrypted(record) {
  if (!wrapped(record)) throw Error('기존 암호화 계정 정보를 확인하세요.');
  const { result } = await protectedOperation(safeStorage, 'decrypt', Buffer.from(record.ciphertext, 'base64'));
  return JSON.parse(result);
}
async function migrate() {
  if (!['darwin', 'win32', 'linux'].includes(process.platform)) throw Error('데스크톱에서 기존 저장 계정을 이전하세요.');
  const directory = path.join(app.getPath('appData'), 'sonac launcher');
  const filename = path.join(directory, 'settings.json');
  if ((await fs.stat(filename)).size > 16 * 1024 * 1024) throw Error('기존 설정 파일이 너무 큽니다.');
  const data = JSON.parse(await fs.readFile(filename, 'utf8'));
  if (data.version !== 1) throw Error('기존 설정 파일 버전을 확인하세요.');
  const scopes = [data, ...Object.values(data.launcherNas || {})];
  const nas = [], accounts = [], profiles = new Map();
  let skipped = 0;
  for (const scope of scopes) {
    const connections = scope.connections || (scope.profile ? [{ profile: scope.profile, remembered: scope.remembered }] : []);
    for (const { profile, remembered } of connections) {
      if (!['synology', 'webdav'].includes(profile?.provider)) continue;
      const profileId = digest({ provider: profile.provider, url: profile.url, user: profile.user });
      if (!profiles.has(profileId)) profiles.set(profileId, profile);
      if (nas.length < 30 && wrapped(remembered)) {
        try {
          const secret = await unseal(safeStorage, remembered, profileBinding(profile));
          if (typeof secret?.password !== 'string' || !secret.password || secret.password.length > 4096) throw Error('비밀번호를 확인하세요.');
          nas.push({ provider: profile.provider, name: profile.name || 'NAS', url: profile.url, user: profile.user, pin: profile.pin || '',
            secret: { password: secret.password, deviceId: secret.deviceId || '' } });
        } catch { skipped++; }
      }
      const github = scope.workspaces?.[profileId]?.github;
      if (wrapped(github?.token)) {
        try { accounts.push({ kind: 'github', metadata: { profileId, login: github.login, tracked: github.tracked || [] },
          value: await unseal(safeStorage, github.token, JSON.stringify(['github', profileBinding(profile), github.login])) }); }
        catch { skipped++; }
      }
    }
  }
  if (wrapped(data.launcherRemembered)) {
    try {
      const saved = await decrypted(data.launcherRemembered), binding = JSON.parse(saved.binding);
      if (!Array.isArray(binding) || binding.length !== 2 || binding[0] !== 'launcher-firebase' || typeof binding[1] !== 'string') throw Error('AI 계정 범위를 확인하세요.');
      accounts.push({ kind: 'firebase', metadata: { projectId: binding[1] }, value: saved.value });
    } catch { skipped++; }
  }
  for (const [binding, github] of Object.entries(data.serverGitHub || {})) {
    try {
      const parts = JSON.parse(binding);
      if (parts[0] !== 'server-github' || typeof parts[2] !== 'string' || !wrapped(github.token)) continue;
      accounts.push({ kind: 'serverGithub', metadata: { uid: parts[2], login: github.login }, value: await unseal(safeStorage, github.token, binding) });
    } catch { skipped++; }
  }
  for (const [uid, settings] of Object.entries(data.monitoring || {})) {
    if (!wrapped(settings.webhook)) continue;
    try {
      const saved = await decrypted(settings.webhook), binding = JSON.parse(saved.binding);
      if (binding[0] !== 'server-monitoring' || binding[2] !== uid) throw Error('서버 계정 범위를 확인하세요.');
      accounts.push({ kind: 'webhook', metadata: { uid }, value: saved.value });
    } catch { skipped++; }
  }
  const contexts = [JSON.stringify(['mail', 'local://mail', 'local']), ...Array.from(profiles.values(), p => JSON.stringify([p.provider, p.url, p.user]))];
  for (const binding of new Set(contexts)) {
    const owner = createHash('sha256').update(binding).digest('hex');
    try {
      const filename = path.join(directory, 'mail', owner + '.json');
      if ((await fs.stat(filename)).size > 64 * 1024 * 1024) { skipped++; continue; }
      const mail = JSON.parse(await fs.readFile(filename, 'utf8'));
      for (const account of (mail.accounts || []).slice(0, 10)) if (wrapped(account.secret)) {
        try { const secret = await unseal(safeStorage, account.secret, binding); accounts.push({ kind: 'mail', metadata: { owner, id: account.id }, value: secret.password }); }
        catch { skipped++; }
      }
    } catch (error) { if (error.code !== 'ENOENT') skipped++; }
  }
  const input = Buffer.from(JSON.stringify({ nas, accounts }));
  if (input.length > 2 * 1024 * 1024) { input.fill(0); throw Error('계정 이전 정보가 너무 큽니다.'); }
  try {
    await new Promise((resolve, reject) => {
      const executable = process.env.SONAC_RUST_EXECUTABLE;
      const child = executable
        ? spawn(executable, ['--import-nas-accounts'], { stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true })
        : spawn('cargo', ['run', '--locked', '--manifest-path', 'src-tauri/Cargo.toml', '--', '--import-nas-accounts'],
          { cwd: path.resolve(__dirname, '../../..'), stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true });
      child.once('error', () => reject(Error('Rust 계정 이전 도구를 실행할 수 없습니다.')));
      child.stdin.once('error', () => reject(Error('Rust 계정 이전 도구가 입력을 받지 못했습니다.')));
      child.once('exit', code => code === 0 ? resolve() : reject(Error('Rust 계정 이전이 완료되지 않았습니다.')));
      child.stdin.end(input);
    });
  } finally { input.fill(0); }
  if (skipped) console.log('기존 OS 보호를 열 수 없어 재로그인이 필요한 계정 ' + skipped + '개');
}
app.whenReady().then(migrate).then(() => app.exit(0), () => { console.error('기존 계정 이전을 마칠 수 없습니다. OS 보안 저장소 권한과 기존 설정을 확인하세요.'); app.exit(1); });
