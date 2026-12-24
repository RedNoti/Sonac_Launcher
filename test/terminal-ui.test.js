'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

async function ui() {
  const source = fs.readFileSync(path.join(__dirname, '../src/ui/terminal/terminal-ui.mjs'), 'utf8');
  let acceptStart, input, resize, terminal;
  const calls = [], messages = [];
  const node = () => ({ setAttribute() {}, append() {}, addEventListener() {}, focus() {} });
  const context = {
    tabs: new Map(), tabLimit: 8, nextTabId: 1, document: { createElement: node },
    addTab: {}, body: node(), tabList: node(), status: {}, FitAddon: class {},
    Terminal: class {
      constructor() { terminal = this; this.cols = 80; this.rows = 24; }
      loadAddon() {} open() {} onData(fn) { input = fn; } onResize(fn) { resize = fn; }
    }, terminalTheme: () => ({}),
    activateTab: tab => { context.activeTab = tab; },
    drawCommands() {}, showError: (_node, message) => messages.push(message),
    api: {
      start: () => new Promise(resolve => { acceptStart = resolve; }),
      write: async (_id, data) => { calls.push(data); if (data === 'fail') throw Error('input failed'); },
      resize: async () => { throw Error('resize failed'); }
    }
  };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('async function openTab()'), source.indexOf("\naddTab.addEventListener('click'")), context);
  const opening = context.openTab();
  return { opening, acceptStart, input, resize, terminal, calls, messages };
}

test('terminal queues early keyboard input and terminal replies until the PTY is ready', async () => {
  const h = await ui();
  h.input('ssh test'); h.input('\r');
  assert.deepEqual(h.calls, []);
  h.acceptStart(); await h.opening;
  assert.deepEqual(h.calls, ['ssh test\r']);
  h.input('next');
  assert.deepEqual(h.calls, ['ssh test\r', 'next']);
});

test('terminal displays input and resize failures instead of swallowing them', async () => {
  const h = await ui();
  h.acceptStart(); await h.opening;
  h.input('fail'); h.resize({ cols: 100, rows: 30 });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.messages, ['input failed', 'resize failed']);
});
