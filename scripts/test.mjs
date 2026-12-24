// Explicit suites prevent Node's recursive discovery from running archived tests.
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const legacy = process.argv.includes('--legacy');
if (legacy) {
  try { await fs.access(path.join(root, 'legacy/electron/node_modules/firebase/package.json')); }
  catch { throw Error('과거 실행부 테스트는 npm ci --prefix legacy/electron 으로 별도 의존성을 설치한 뒤 실행하세요.'); }
}
const directory = path.join(root, legacy ? 'legacy/electron/test' : 'test');
const files = (await fs.readdir(directory)).filter(name => /\.test\.(?:js|mjs)$/u.test(name)).sort().map(name => path.join(directory, name));
if (!files.length) throw Error('No test files were found.');
const result = spawnSync(process.execPath, ['--test', ...files], { cwd: root, stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status || 0;
