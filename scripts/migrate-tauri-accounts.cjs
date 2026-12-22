'use strict';

const { app, safeStorage } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { profileBinding, unseal, wrapped } = require('../src/auth/credentials');

app.setName('sonac launcher');

async function migrate() {
  if (!['darwin', 'win32'].includes(process.platform)) throw new Error('Mac 또는 Windows에서 기존 저장 계정을 이전할 수 있습니다.');
  const filename = path.join(app.getPath('appData'), 'sonac launcher', 'settings.json');
  if ((await fs.stat(filename)).size > 16 * 1024 * 1024) throw new Error('기존 설정 파일이 너무 큽니다.');
  const data = JSON.parse(await fs.readFile(filename, 'utf8'));
  if (data.version !== 1) throw new Error('기존 설정 파일 버전을 확인하세요.');
  const scopes = Object.values(data.launcherNas || {});
  const scope = Array.isArray(data.connections) || data.workspaces ? data :
    scopes.length === 1 ? scopes[0] : data;
  if (scope === data && !Array.isArray(data.connections) && !data.profile && scopes.length > 1) {
    throw new Error('여러 기존 계정 범위가 있습니다. 현재 Rust 도구는 단일 범위만 이전할 수 있습니다.');
  }
  const connections = scope.connections || [{ profile: scope.profile, remembered: scope.remembered }];
  const accounts = [];
  let skipped = 0;
  for (const { profile, remembered } of connections.slice(0, 30)) {
    if (profile?.provider !== 'synology' || !wrapped(remembered)) continue;
    try {
      const secret = await unseal(safeStorage, remembered, profileBinding(profile));
      if (typeof secret?.password !== 'string' || !secret.password || secret.password.length > 4096 ||
          (secret.deviceId !== undefined && (typeof secret.deviceId !== 'string' || secret.deviceId.length > 1024))) {
        skipped++;
        continue;
      }
      accounts.push({ url: profile.url, user: profile.user, pin: profile.pin || '',
        secret: { password: secret.password, deviceId: secret.deviceId || '' } });
    } catch {
      // A platform keychain may require the original installed app or user permission.
      skipped++;
    }
  }

  const input = Buffer.from(JSON.stringify(accounts));
  const folder = path.resolve(__dirname, '..');
  try {
    await new Promise((resolve, reject) => {
      const child = spawn('cargo', ['run', '--locked', '--manifest-path', 'tauri-preview/Cargo.toml', '--', '--import-nas-accounts'], {
        cwd: folder, stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true
      });
      child.on('error', () => reject(new Error('Rust 계정 이전 도구를 실행할 수 없습니다.')));
      child.stdin.on('error', () => reject(new Error('Rust 계정 이전 도구가 입력을 받지 못했습니다.')));
      child.on('exit', code => code === 0 ? resolve() : reject(new Error('Rust 계정 이전이 완료되지 않았습니다.')));
      child.stdin.end(input);
    });
  } finally {
    input.fill(0);
  }
  if (skipped) console.log('기존 OS 암호화를 열 수 없어 재로그인이 필요한 계정 ' + skipped + '개');
}

app.whenReady().then(migrate).then(() => app.exit(0), error => {
  console.error(error.message);
  app.exit(1);
});
