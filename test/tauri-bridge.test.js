'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function bridge(invoke) {
  const frames = [];
  let restored = false;
  const document = {
    documentElement: { dataset: { theme: 'light' } },
    activeElement: { focus() { restored = true; } },
    createElement(name) {
      if (name === 'dialog') return {
        append(frame) { frames.push(frame); }, showModal() { this.open = true; },
        close() { this.open = false; }, remove() {}, addEventListener() {}
      };
      assert.equal(name, 'iframe');
      return { style: {}, focus() {}, remove() { this.removed = true; } };
    },
    body: { append(host) { assert.equal(host.className, 'rust-prompt-host'); } }
  };
  const window = { __TAURI__: { core: { invoke, Channel: class { constructor(callback) { this.receive = callback; } } } } };
  const context = vm.createContext({ window, document, navigator: { platform: 'MacIntel', userAgent: 'Mac' }, crypto: require('node:crypto') });
  vm.runInContext(fs.readFileSync('tauri-preview/nas-bridge.js', 'utf8'), context);
  return { api: window.launcher, window, frames, restored: () => restored };
}

test('Rust bridge keeps the existing sync callbacks and prompt UI contract', async () => {
  let finish;
  let progress;
  let state;
  const page = bridge(async (command, args) => {
    if (command === 'nas_sync') {
      assert.equal(args.requestId, 'request-1');
      args.updates.receive({ id: 'request-1', row: { received: 42 } });
      args.updates.receive({ prompt: { id: 'choice-1', details: { title: 'PC 파일을 유지할까요?' } } });
      return new Promise(resolve => { finish = resolve; });
    }
    if (command === 'nas_prompt_answer') {
      assert.equal(args.id, 'choice-1');
      assert.equal(args.answer.value, 'keep');
      finish([{ downloaded: 0, skipped: 1 }]);
      return;
    }
    if (command === 'nas_state') return { connected: true };
    throw Error(command);
  });
  page.api.onSyncProgress((id, row) => { progress = [id, row.received]; });
  page.api.onState(value => { state = value; });
  const running = page.api.syncAll('request-1');
  assert.deepEqual(progress, ['request-1', 42]);
  assert.equal(page.frames[0].src, 'dialogs/prompt.html');
  const details = await page.window.sonacRustPrompt.details();
  assert.equal(details.lightMode, true);
  await page.window.sonacRustPrompt.answer({ value: 'keep', applyToRemaining: true });
  const result = await running;
  assert.equal(result[0].skipped, 1);
  assert.equal(state.connected, true);
  assert.equal(page.frames[0].removed, true);
  assert.equal(page.restored(), true);
  assert.equal(page.window.sonacRustPrompt, undefined);
});

test('registration removal refreshes UI state after the Rust operation', async () => {
  const calls = [];
  const page = bridge(async (command, args) => {
    calls.push([command, args]);
    return command === 'nas_workspace' ? true : { connected: true };
  });
  let refreshed = false;
  page.api.onState(() => { refreshed = true; });
  assert.equal(await page.api.areaRemove('base'), true);
  assert.equal(calls[0][1].action, 'areaRemove');
  assert.equal(calls[0][1].input.id, 'base');
  assert.equal(calls[1][0], 'nas_state');
  assert.equal(refreshed, true);
});

test('unsupported features and Rust failures produce errors rather than fake success', async () => {
  const page = bridge(async () => { throw 'NAS 로그인 세션이 만료됐습니다.'; });
  await assert.rejects(page.api.list('/Shared'), /세션이 만료/);
  await assert.rejects(page.api.mailAccounts(), /현재 사용할 수 없습니다/);
});
