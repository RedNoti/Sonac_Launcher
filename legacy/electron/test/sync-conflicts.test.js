'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { downloadFile } = require('../src/sync/sync');
const { decideConflict } = require('../src/sync/sync-conflicts');

test('newer, older, equal and unknown dates respect explicit remembered choices and background preservation', async () => {
  let policy = 'ask', asked = 0;
  const options = { interactive: true, preference: () => policy,
    ask: async () => { asked++; return { value: 'keep', applyToRemaining: true }; },
    remember: async value => { policy = value; } };
  assert.equal(await decideConflict({ localModified: 2000, remoteModified: 4001 }, options), true);
  assert.equal(asked, 0);
  assert.equal(await decideConflict({ localModified: 2000, remoteModified: 1000 }, options), false);
  assert.equal(policy, 'keep');
  assert.equal(await decideConflict({ localModified: 2000, remoteModified: null }, options), false);
  assert.equal(asked, 1);
  policy = 'replace';
  assert.equal(await decideConflict({ localModified: 2000, remoteModified: 2000 }, options), true);
  policy = 'ask';
  assert.equal(await decideConflict({ localModified: 2000, remoteModified: null }, { ...options, interactive: false }), false);
  assert.equal(asked, 1);
});

test('NAS conflicts compare content, preserve local edits and only replace after permission', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sonac-conflict-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'main.py');
  const remote = { name: 'main.py', path: '/main.py', size: 3, modified: 1000000000000 };
  const store = { download: async () => new Response('new') };
  await fs.writeFile(file, 'old');
  let asked = 0;
  const decide = async row => { asked++; assert.ok(row.localModified > row.remoteModified); return false; };
  assert.equal(await downloadFile(store, remote, file, { root, decide }), false);
  assert.equal(await fs.readFile(file, 'utf8'), 'old');
  assert.equal(asked, 1);
  assert.equal(await downloadFile(store, remote, file, { root, decide: async () => true }), true);
  assert.equal(await fs.readFile(file, 'utf8'), 'new');
  assert.equal((await fs.stat(file)).mtimeMs, remote.modified);
  await downloadFile(store, remote, file, { root, decide: () => { throw Error('identical files must not prompt'); } });
  await fs.writeFile(file, 'old');
  await assert.rejects(downloadFile(store, remote, file, { root, decide: async () => { await fs.writeFile(file, 'local edits'); return true; } }), /PC 파일이 변경/);
  assert.equal(await fs.readFile(file, 'utf8'), 'local edits');
  assert.deepEqual(await fs.readdir(root), ['main.py']);
});

test('NAS conflict never publishes invalid downloaded bytes even if replacement is accepted', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sonac-conflict-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'main.py');
  await fs.writeFile(file, 'local');
  await assert.rejects(downloadFile({ download: async () => new Response('bad') },
    { name: 'main.py', size: 3, sha256: '0'.repeat(64) }, file, { root, decide: async () => true }), /SHA-256/);
  assert.equal(await fs.readFile(file, 'utf8'), 'local');
});

test('GitHub archive sync asks about different local files and supports keeping them', async t => {
  const github = require('../src/github/github');
  const { zipSync, strToU8 } = require('fflate');
  const { syncExternal } = require('../src/sync/areas');
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sonac-conflict-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'main.py');
  await fs.writeFile(file, 'local');
  t.mock.method(github, 'latestCommit', async () => ({ sha: 'test' }));
  t.mock.method(github, 'archive', async () => new Response(zipSync({ 'repo/main.py': strToU8('server') })));
  let asked = 0;
  const area = { source: 'github', repository: 'example/project' };
  const options = { signal: new AbortController().signal, decide: async row => {
    asked++; assert.equal(row.remoteModified, null); return false;
  } };
  assert.equal((await syncExternal(area, root, options)).skipped, 1);
  assert.equal(await fs.readFile(file, 'utf8'), 'local');
  assert.equal(asked, 1);
  options.decide = async () => true;
  assert.equal((await syncExternal(area, root, options)).downloaded, 1);
  assert.equal(await fs.readFile(file, 'utf8'), 'server');
  options.decide = () => { throw Error('identical'); };
  assert.equal((await syncExternal(area, root, options)).skipped, 1);
  assert.deepEqual(await fs.readdir(root), ['main.py']);
});
