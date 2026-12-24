'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { runningServers, resumeSelection } = require('../src/server/update-resume');
const id = number => '00000000-0000-4000-8000-' + String(number).padStart(12, '0');
const files = [1, 2, 3].map(number => ({ id: id(number), deployment: { version: id(number + 10) } }));
const live = () => ({ phase: 'running', child: { pid: 123, exitCode: null, killed: false } });
const source = fs.readFileSync(require.resolve('../src/main'), 'utf8');

test('only running server processes are saved for an update; stopped, failed and exited processes stay stopped', () => {
  const map = new Map([[id(1), live()], [id(2), { phase: 'stopped' }], [id(3), { ...live(), child: { pid: 456, exitCode: 1 } }]]);
  const plan = runningServers('account-a', files, map, 1000);
  assert.deepEqual(plan.entries, [{ id: id(1), version: id(11) }]);
  assert.equal(runningServers('account-a', files, new Map(), 1000), null);
});

test('resume plans are account-bound, expire and never run a deleted or changed deployment', () => {
  const plan = runningServers('account-a', files, new Map([[id(1), live()], [id(2), live()]]), 1000);
  assert.equal(resumeSelection(plan, 'account-b', files, 2000).consume, false);
  assert.deepEqual(resumeSelection(plan, 'account-a', [{ ...files[0], deployment: { version: id(99) } }], 2000).entries, []);
  assert.deepEqual(resumeSelection(plan, 'account-a', files, 1000 + 49 * 3600000).entries, []);
  assert.equal(resumeSelection(plan, 'account-a', files, 2000).entries.length, 2);
});

test('the actual restoration consumes the marker before launch, isolates failures, and runs at most once', async () => {
  const plan = runningServers('account-a', files, new Map([[id(1), live()], [id(2), live()]]));
  const account = { abort: new AbortController() }, db = { updateServerResume: plan }, launched = [], order = [];
  const runtimes = new Map(files.map(file => [file.id, {}]));
  const context = vm.createContext({
    db, serverSession: account, serverModeEnabled: () => true, quitting: false, updateResume: { resumeSelection }, path,
    monitoringBinding: () => 'account-a', serverFiles: () => files,
    serverProject: key => ({ file: files.find(file => file.id === key), root: '/deploy', runtime: runtimes.get(key) }),
    persist: async () => { assert.equal(db.updateServerResume, undefined); order.push('persist'); },
    runServerOperation: async (_runtime, _phase, task) => task(),
    deployment: { launchSpec: async root => { if (root.endsWith(id(11))) throw Error('missing executable'); return { cwd: root }; }, appendLog() {} },
    startDeployment: async project => { order.push('start'); launched.push(project.file.id); }, displayError: error => error.message, publish() {}
  });
  vm.runInContext(source.slice(source.indexOf('async function resumeUpdatedServers('), source.indexOf('async function deployRelease(')), context);
  await context.resumeUpdatedServers(account);
  assert.deepEqual(launched, [id(2)]);
  assert.deepEqual(order, ['persist', 'start']);
  assert.equal(runtimes.get(id(1)).phase, 'failed');
  assert.match(account.restartError, /자동 재시작/);
  await context.resumeUpdatedServers(account);
  assert.equal(launched.length, 1);
});

test('the update handoff saves running state before the helper and clears it if the helper fails', async () => {
  const account = { uid: 'a', deployments: new Map([[id(1), live()]]) };
  const db = { serverFiles: { a: files } }, order = [];
  const context = vm.createContext({
    db, serverSession: account, updateResume: { runningServers }, monitoringBinding: () => 'account-a',
    restartForUpdate: true, quitting: true, applyingUpdate: true, aiChatJob: undefined, aiHistoryWrite: undefined,
    persist: async () => { order.push(db.updateServerResume ? 'save' : 'clear'); },
    updater: { install: async () => { assert.equal(db.updateServerResume.entries.length, 1); order.push('handoff'); throw Error('helper failed'); } },
    publish() {}, showError: async () => {}, displayError: error => error.message
  });
  const start = source.indexOf('async function finishQuit()');
  vm.runInContext(source.slice(start, source.indexOf('  serverAuthAttempt?.abort();', start)) + '\n}', context);
  await context.finishQuit();
  assert.deepEqual(order, ['save', 'handoff', 'clear']);
  assert.equal(db.updateServerResume, undefined); assert.equal(context.quitting, false);
});

test('restoration starts a real backend process using its existing deployment and environment folder', async t => {
  const fsp = require('node:fs/promises'), os = require('node:os');
  const deployment = require('../src/server/server-deployment');
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'sonac-resume-test-'));
  const stage = path.join(directory, id(11)), data = path.join(directory, 'data'), runtime = { log: '' };
  await fsp.mkdir(stage); await fsp.mkdir(data);
  await fsp.writeFile(path.join(stage, 'server.cjs'), 'console.log("RESTORED="+process.env.RESUME_FIXTURE);setInterval(()=>{},1000);');
  await fsp.writeFile(path.join(data, '.env'), 'RESUME_FIXTURE=existing-local-settings\n');
  t.after(async () => { await deployment.stopProcess(runtime); await fsp.rm(directory, { recursive: true, force: true }); });
  const account = { abort: new AbortController() }, db = { updateServerResume: runningServers('account-a', files, new Map([[id(1), live()]])) };
  const project = { file: files[0], root: directory, data, runtime };
  const context = vm.createContext({ db, serverSession: account, serverModeEnabled: () => true, quitting: false,
    updateResume: { resumeSelection }, path, monitoringBinding: () => 'account-a', serverFiles: () => files,
    serverProject: () => project, persist: async () => {}, runServerOperation: async (_runtime, _phase, task) => task(),
    deployment, publish() {}, displayError: error => error.message });
  vm.runInContext(source.slice(source.indexOf('async function startDeployment('), source.indexOf('async function stopDeployments(')) +
    source.slice(source.indexOf('async function resumeUpdatedServers('), source.indexOf('async function deployRelease(')), context);
  await context.resumeUpdatedServers(account);
  assert.equal(runtime.phase, 'running');
  assert.ok(runtime.child?.pid);
  assert.match(runtime.log, /RESTORED=existing-local-settings/);
  assert.equal(db.updateServerResume, undefined);
});
