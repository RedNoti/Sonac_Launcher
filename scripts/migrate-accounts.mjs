// Electron is optional, isolated to legacy account export, and never a sidecar.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const legacyRequire = createRequire(path.join(root, 'legacy/electron/package.json'));
let electron;
try { electron = legacyRequire('electron'); }
catch { throw Error('기존 계정 이전 도구가 필요하면 먼저 npm ci --prefix legacy/electron 을 실행하세요. 일반 앱 실행에는 Electron이 필요하지 않습니다.'); }
const prepared = spawnSync(process.execPath, ['scripts/prepare-ui.mjs'], { cwd: root, stdio: 'inherit' });
if (prepared.error) throw prepared.error;
if (prepared.status !== 0) process.exit(prepared.status || 1);
const result = spawnSync(electron, ['legacy/electron/scripts/migrate-accounts.cjs'], { cwd: root, stdio: 'inherit', windowsHide: true });
if (result.error) throw result.error;
process.exitCode = result.status || 0;
