'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { menuUrls, createMenuDiscovery } = require('../src/server/menu-discovery');

test('menu URLs are bounded and exclude other domains, actions, fragments and private query values', () => {
  assert.deepEqual(menuUrls('https://site.test/', ['/about', '/about', 'https://other.test/a', '/logout', '/about?token=x', '/#section', '/image.png']), ['https://site.test/about']);
  assert.equal(menuUrls('https://site.test/', Array.from({ length: 40 }, (_, i) => '/page-' + i)).length, 20);
});

function environment(hang = false) {
  const isolated = new EventEmitter();
  let clears = 0, policy;
  isolated.clearStorageData = async () => { clears++; };
  isolated.setPermissionRequestHandler = callback => { isolated.permission = callback; };
  isolated.setPermissionCheckHandler = callback => { isolated.check = callback; };
  isolated.webRequest = { onBeforeRequest: callback => { if (callback) policy = callback; } };
  const windows = [];
  class BrowserWindow {
    constructor(options) {
      this.options = options; this.webContents = new EventEmitter(); windows.push(this);
      this.webContents.setAudioMuted = () => {};
      this.webContents.setWindowOpenHandler = callback => { this.open = callback; };
      this.webContents.executeJavaScriptInIsolatedWorld = async () => ({ url: 'https://site.test/', links: ['https://site.test/about', 'https://other.test/'] });
    }
    isDestroyed() { return !!this.destroyed; }
    destroy() { this.destroyed = true; }
    async loadURL() { if (!hang) queueMicrotask(() => this.webContents.emit('dom-ready')); }
  }
  return { deps: { BrowserWindow, session: { fromPartition: partition => { assert.ok(!partition.startsWith('persist:')); return isolated; } } }, windows, isolated,
    get clears() { return clears; }, blocked: (url, resourceType = 'xhr') => { let result; policy({ url, resourceType }, value => { result = value.cancel; }); return result; } };
}

test('rendering uses an isolated sandbox, caches menu results and refreshes them on manual checks', async t => {
  let now = 0; t.mock.method(Date, 'now', () => now += 1000);
  const env = environment(), discover = createMenuDiscovery(env.deps), signal = new AbortController().signal;
  const first = await discover('https://site.test/', signal);
  assert.deepEqual(first.links, ['https://site.test/about']);
  assert.equal(await discover('https://site.test/', signal), first);
  assert.equal(env.windows.length, 1);
  await discover('https://site.test/', signal, { force: true });
  assert.equal(env.windows.length, 2);
  assert.equal(env.clears, 4);
  for (const window of env.windows) {
    assert.equal(window.options.show, false);
    assert.equal(window.options.webPreferences.sandbox, true);
    assert.equal(window.options.webPreferences.nodeIntegration, false);
    assert.equal(window.options.webPreferences.webSecurity, true);
    assert.equal(window.options.webPreferences.preload, undefined);
    assert.equal(window.destroyed, true);
    assert.deepEqual(window.open(), { action: 'deny' });
  }
  assert.equal(env.isolated.check(), false);
  assert.equal(env.blocked('file:///private/file'), true);
  assert.equal(env.blocked('https://127.0.0.1/'), true);
  assert.equal(env.blocked('https://other.test/', 'mainFrame'), true);
  assert.equal(env.blocked('https://cdn.test/app.js'), false);
});

test('cancelling discovery destroys its hidden window and does not cache an unfinished result', async () => {
  const env = environment(true), discover = createMenuDiscovery(env.deps), controller = new AbortController();
  const result = discover('https://site.test/', controller.signal);
  await nextTurn(); controller.abort(new Error('logout'));
  await assert.rejects(result, /logout/);
  assert.equal(env.windows[0].destroyed, true);
  assert.equal(env.clears, 2);
});

test('8 GB mode runs only one menu renderer and releases it before the next site', async () => {
  const env = environment(true);
  const discover = createMenuDiscovery(env.deps, { lowMemory: true });
  const first = new AbortController(), second = new AbortController();
  const a = discover('https://site.test/', first.signal);
  const b = discover('https://second.test/', second.signal);
  await nextTurn();
  assert.equal(env.windows.length, 1);
  assert.equal(env.blocked('https://site.test/banner.jpg', 'image'), true);
  assert.equal(env.blocked('https://site.test/menu.js', 'script'), false);
  first.abort();
  await assert.rejects(a, { name: 'AbortError' });
  await nextTurn();
  assert.equal(env.windows[0].destroyed, true);
  assert.equal(env.windows.length, 2);
  second.abort();
  await assert.rejects(b, { name: 'AbortError' });
});
