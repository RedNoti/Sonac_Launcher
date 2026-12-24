'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { uploadPlan } = require('../src/nas/upload-plan');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sonac-folder-upload-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, 'Album');
  await fs.mkdir(path.join(folder, 'empty'), { recursive: true });
  await fs.mkdir(path.join(folder, 'nested'));
  await fs.writeFile(path.join(folder, 'nested', 'track.txt'), 'music');
  return { root, folder };
}

test('folder planning preserves nested and empty folders and deduplicates overlapping selections', async t => {
  const { folder } = await fixture(t);
  const entries = await uploadPlan([path.join(folder, 'nested'), folder, folder]);
  assert.deepEqual(entries.map(e => e.name), ['Album', 'Album/empty', 'Album/nested', 'Album/nested/track.txt']);
  assert.equal(entries.at(-1).size, 5);
  assert(entries.slice(0, -1).every(e => e.directory));
  const controller = new AbortController();controller.abort();
  await assert.rejects(uploadPlan([folder], { signal: controller.signal }), { name: 'AbortError' });
});

test('folder planning never follows links outside the selected tree', async t => {
  const { folder, root } = await fixture(t);
  await fs.writeFile(path.join(root, 'private.txt'), 'secret');
  await fs.symlink(path.join(root, 'private.txt'), path.join(folder, 'link'));
  const entries = await uploadPlan([folder]);
  assert(entries.find(e => e.name === 'Album/link').error);
  assert(!entries.some(e => e.name.includes('private.txt')));
});

test('upload handler creates folders, merges existing folders, retains conflict options and retries into the original nested destination', async t => {
  const { folder } = await fixture(t);
  const source = await fs.readFile(require.resolve('../src/main'), 'utf8');
  const handlers = {}, connection = { profile: { provider: 'synology', url: 'https://nas.test' }, abort: new AbortController() };
  const tree = new Map([['/share', [{ name: 'Album', directory: true }]], ['/share/Album', []]]);
  const uploaded = [];let fail = true, folderPicker;
  const store = {
    async list(location) { assert(tree.has(location), 'parent must exist: ' + location);return tree.get(location); },
    async mkdir(location, name) { tree.get(location).push({ name, directory: true });tree.set(location + '/' + name, []); },
    async upload(location, name, blob, options) { if (fail) throw Error('network');uploaded.push({ location, name, overwrite: options.overwrite });tree.get(location).push({ name, directory: false }); }
  };
  vm.runInNewContext(source.slice(source.indexOf("  bind('upload'"), source.indexOf("  bind('moveNas'")), {
    bind: (name, fn) => handlers[name] = fn, needConnection: () => connection, requireRemoteWrites() {},
    remotePath: v => v, childPath: (p, n) => p + '/' + n, droppedLocalPaths: v => v,
    window: null, dialog: { showOpenDialog: async (_w, options) => {folderPicker=options.properties.includes('openDirectory');return {filePaths:[folder]};} },
    confirmChange: async () => true, fs, path, uploadPlan, writableName: v => v,
    transferReporter: () => () => {}, operate: async (_c, fn) => fn(store),
    uploadToNas: (_c, location, name, blob, options) => store.upload(location, name, blob, options),
    showPrompt: async () => ({ value: 'keepBoth', applyToRemaining: true }),
    openAsBlob: async filename => ({ size: (await fs.stat(filename)).size }), displayError: e => e.message, randomUUID: () => 'retry'
  });
  const first = await handlers.upload('/share', undefined, undefined, true);
  assert(folderPicker);assert.equal(first.errors.length, 1);assert(tree.has('/share/Album/empty'));
  fail = false;
  const retry = await handlers.upload('/share', undefined, first.retryId);
  assert.equal(retry.uploaded, 1);assert.equal(uploaded[0].location, '/share/Album/nested');
  const again = await handlers.upload('/share', [folder]);
  assert.equal(again.errors.length, 0);assert.equal(uploaded.at(-1).name, 'track (1).txt');
});
