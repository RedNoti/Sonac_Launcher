'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function bridge(invoke, listen) {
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
  if (listen) window.__TAURI__.event = { listen };
  const context = vm.createContext({ window, document, navigator: { platform: 'MacIntel', userAgent: 'Mac' }, crypto: require('node:crypto') });
  vm.runInContext(fs.readFileSync('src-tauri/nas-bridge.js', 'utf8'), context);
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

test('the terminal opens in the main app and returns home without closing its sessions', async () => {
  const calls = [];
  const page = bridge(async command => {
    calls.push(command);
    return command === 'nas_state' ? { terminalOpen: calls.at(-2) === 'terminal_open' } : undefined;
  });
  let state;
  page.api.onState(value => { state = value; });
  await page.api.terminal();
  assert.equal(state.terminalOpen, true);
  await page.window.sonacTerminalHome();
  assert.equal(state.terminalOpen, false);
  assert.deepEqual(calls, ['terminal_open', 'nas_state', 'terminal_hide', 'nas_state']);
});

test('the embedded terminal uses the parent native IPC channel', async () => {
  const calls = [];
  let home = false;
  let receive;
  const parent = {
    launcher: { platform: 'darwin' },
    __TAURI__: { core: {
      invoke: async (name, input) => { calls.push(name); if (input?.updates) input.updates.receive({ data: 'ready' }); },
      Channel: class { constructor(callback) { this.receive = callback; } }
    }},
    sonacTerminalHome: async () => { home = true; }
  };
  const window = { parent };
  const document = { body: { dataset: {} } };
  vm.runInNewContext(fs.readFileSync('src-tauri/terminal-bridge.js', 'utf8'), { window, document });
  window.terminal.onData(value => { receive = value.data; });
  await window.terminal.start(1, 80, 24);
  await window.terminal.home();
  assert.deepEqual(calls, ['terminal_start']);
  assert.equal(receive, 'ready');
  assert.equal(home, true);
  assert.equal(document.body.dataset.windowChrome, 'native');
});

test('switchNas pauses auto login and removeNas invokes nas_remove_profile', async () => {
  const calls = [];
  const page = bridge(async (command, args) => {
    calls.push([command, args]);
    return { connected: false, nasProfiles: [] };
  });
  let latest;
  page.api.onState(value => { latest = value; });
  await page.api.switchNas();
  assert.equal(calls[0][0], 'nas_logout');
  assert.equal(calls[0][1].pauseAuto, true);
  assert.equal(latest.connected, false);
  await page.api.removeNas('nas-id-2');
  assert.equal(calls[1][0], 'nas_remove_profile');
  assert.equal(calls[1][1].id, 'nas-id-2');
});


test('initial Rust state waits for event registration so startup completion cannot be missed', async () => {
  let subscribe;
  let receive;
  const requests = [];
  const page = bridge(async command => {
    requests.push(command);
    return { connected: false, nasRestoring: true };
  }, (name, listener) => {
    if (name !== 'launcher-state') return Promise.resolve(() => {});
    assert.equal(name, 'launcher-state');
    receive = listener;
    return new Promise(resolve => { subscribe = resolve; });
  });
  const observed = [];
  page.api.onState(value => observed.push(value));
  const initial = page.api.state();
  await Promise.resolve();
  assert.deepEqual(requests, []);
  subscribe(() => {});
  assert.equal((await initial).nasRestoring, true);
  receive({ payload: { connected: true, nasRestoring: false } });
  assert.equal(observed.at(-1).connected, true);
});


test('a delayed initial snapshot cannot overwrite a completed automatic login event', async () => {
  let started;
  const requested = new Promise(resolve => { started = resolve; });
  let finish;
  let receive;
  const page = bridge(command => {
    assert.equal(command, 'nas_state');
    return new Promise(resolve => { finish = resolve; started(); });
  }, (name, listener) => {
    if (name === 'launcher-state') receive = listener;
    return Promise.resolve(() => {});
  });
  page.api.onState(() => {});
  const initial = page.api.state();
  await requested;
  receive({ payload: { connected: true, nasRestoring: false } });
  finish({ connected: false, nasRestoring: true });
  assert.equal((await initial).connected, true);
});


test('mail links ask native code for address recognition and pass the explicit proceed choice separately', async () => {
  const calls = [];
  const page = bridge(async (command, args) => { calls.push([command, args]); return { known: false }; });
  const url = 'https://example.test/activate?code=fixture';
  await page.api.mailReviewLink(url);
  await page.api.mailOpenLink(url, true);
  assert.equal(calls[0][0], 'mail_action');
  assert.equal(calls[0][1].action, 'reviewLink');
  assert.equal(calls[0][1].input.url, url);
  assert.equal(calls[1][1].action, 'openLink');
  assert.equal(calls[1][1].input.confirmed, true);
  await page.api.mailOpenLink(url);
  assert.equal(calls[2][1].input.confirmed, false);
});

test('NAS sharing forwards the selected item and optional restrictions to Rust', async () => {
  const page = bridge(async (command, args) => {
    assert.equal(command, 'nas_share');
    assert.deepEqual(JSON.parse(JSON.stringify(args)), { folder: '/Shared', selected: '/Shared/영상', password: 'test-password', expires: '2027-01-31' });
    return { url: 'https://nas.test/sharing/example', path: args.selected };
  });
  const result = await page.api.shareFile('/Shared', '/Shared/영상', 'test-password', '2027-01-31');
  assert.equal(result.url, 'https://nas.test/sharing/example');
});


test('optional app toggles use a native preference without logging out or restarting setup', async () => {
  const page=bridge(async(command,args)=>{
    assert.equal(command,'usage_feature');
    assert.deepEqual(JSON.parse(JSON.stringify(args)),{name:'server',enabled:true});
    return {connected:true,usageFeatures:['nas','server']};
  });
  const result=await page.api.setUsageFeature('server',true);
  assert.equal(result.connected,true);
});
