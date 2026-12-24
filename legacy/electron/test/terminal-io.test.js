'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function handlers() {
  const source = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
  const start = source.indexOf("  bind('terminalStart'");
  const end = source.indexOf('\n}', start);
  const bound = {}, sessions = new Map(), writes = [];
  let spawned;
  const pty = { onData() {}, onExit() {}, write: data => writes.push(data), resize() {} };
  vm.runInNewContext(source.slice(start, end), {
    bind: (name, fn) => { bound[name] = fn; }, needTerminalSession() {},
    terminalSessions: sessions, terminalTabLimit: 8, terminalSize() {}, closeTerminalTab() {},
    require: () => ({ spawn: (...args) => { spawned = args; return pty; } }),
    app: { isPackaged: false }, process: { platform: 'darwin', env: {
      PATH: '/usr/bin', HOME: '/home/test', SSH_AUTH_SOCK: '/tmp/agent.sock',
      EXAONE_API_KEY: 'must-not-inherit', ELECTRON_RUN_AS_NODE: '1'
    } }, path, os: { homedir: () => '/home/test' }, terminalView: null
  });
  return { bound, sessions, writes, spawned: () => spawned };
}

test('terminal preserves SSH agent socket without inheriting application secrets', () => {
  const h = handlers();
  h.bound.terminalStart(1, 80, 24);
  const env = h.spawned()[2].env;
  assert.equal(env.SSH_AUTH_SOCK, '/tmp/agent.sock');
  assert.equal(env.TERM, 'xterm-256color');
  assert.equal(env.EXAONE_API_KEY, undefined);
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
});

test('terminal reports missing sessions and propagates PTY input failures', () => {
  const h = handlers();
  assert.throws(() => h.bound.terminalWrite(1, 'ssh test\r'), /연결이 종료/);
  assert.throws(() => h.bound.terminalResize(1, 80, 24), /연결이 종료/);
  h.bound.terminalStart(1, 80, 24);
  h.bound.terminalWrite(1, 'ssh test\r');
  assert.deepEqual(h.writes, ['ssh test\r']);
  assert.throws(() => h.bound.terminalWrite(1, 'x'.repeat(65537)), /입력이 너무/);
  h.sessions.get(1).write = () => { throw Error('PTY closed'); };
  assert.throws(() => h.bound.terminalWrite(1, 'x'), /PTY closed/);
});

