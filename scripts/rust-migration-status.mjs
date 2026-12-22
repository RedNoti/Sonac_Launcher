import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const read = name => readFile(fileURLToPath(new URL('../' + name, import.meta.url)), 'utf8');
const [bridge, checklistText] = await Promise.all([
  read('tauri-preview/nas-bridge.js'), read('tauri-preview/migration.json')
]);
const checklist = JSON.parse(checklistText);
const methods = checklist.requiredApis;
if (!Array.isArray(methods) || !methods.length || methods.some(name => typeof name !== 'string')) throw new Error('기존 앱의 기능 목록을 읽을 수 없습니다.');
const context = { window: { __TAURI__: { core: { invoke() {}, Channel: class {} } } },
  navigator: { userAgent: '', platform: '' } };
vm.runInNewContext(bridge, context);
const connected = methods.filter(name => Object.hasOwn(context.window.launcher, name));
const pending = methods.filter(name => !connected.includes(name));
const unchecked = checklist.acceptance.filter(item => item.passed !== true || !item.evidence);
const result = { target: checklist.target, connected: connected.length, total: methods.length, pending, unchecked: unchecked.map(item => item.id) };
if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2));
else {
  console.log(`${result.target} · UI 호출 연결 ${connected.length}/${methods.length}`);
  console.log('미연결: ' + (pending.join(', ') || '없음'));
  console.log('검증 대기: ' + (result.unchecked.join(', ') || '없음'));
}
// Connection coverage alone is not functional equivalence. Platform and real
// account/transfer/update acceptance must also carry verification evidence.
if (process.argv.includes('--release') && (pending.length || unchecked.length)) process.exitCode = 1;
