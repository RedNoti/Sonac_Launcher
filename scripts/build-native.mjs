// Native packaging entry point. Run separately on each supported build host.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const requested = process.argv[2];
const hosts = { darwin: 'mac', win32: 'win', linux: 'linux' };
const host = hosts[process.platform];
if (!host || (requested && requested !== host)) {
  throw new Error('MSI는 Windows, Apple Silicon DMG는 macOS, x64 DEB는 Linux Actions에서 각각 빌드하세요.');
}
const targets = {
  mac: ['mac-arm64', 'aarch64-apple-darwin', 'dmg'],
  win: ['win-x64', 'x86_64-pc-windows-msvc', 'msi'],
  linux: ['linux-x64', 'x86_64-unknown-linux-gnu', 'deb'],
};
const [artifact, target, bundle] = targets[host];
function run(command, args, cwd = root) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', shell: false });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}
run(process.execPath, ['scripts/tauri-preview.mjs']);
run(process.execPath, ['scripts/stage-rust-upgrade.mjs', artifact]);
run(process.execPath, [path.join(root, 'node_modules/@tauri-apps/cli/tauri.js'), 'build', '--target', target,
  '--bundles', bundle, '--config', 'tauri.upgrade.build.json'], path.join(root, 'tauri-preview'));
