'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const source = fs.readFileSync(require.resolve('../src/main'), 'utf8');

test('manual NAS login restores remembered AI only after NAS connection is complete', async () => {
  const calls = [];
  const store = { connect: async () => ({ password: 'test' }), logout: async () => {} };
  const context = vm.createContext({
    db: { usageMode: 'nas', connections: [] }, applyingUpdate: false, connecting: false, current: null, serverSession: undefined,
    serverAuthAttempt: undefined, quitting: false, restoringLogin: false, AbortController,
    storage: () => store, savedConnection: () => undefined, persist: async () => {}, workspace() {}, publish() {},
    installTray() {}, scheduleSync() {}, scheduleAreas() {},
    restoreServerSession: async forAi => calls.push({ forAi, connecting: context.connecting, current: !!context.current })
  });
  vm.runInContext(source.slice(source.indexOf('async function connect('), source.indexOf('async function rememberedSecret(')), context);
  await context.connect({ user: 'demo' }, {}, '', false);
  assert.deepEqual(calls, [{ forAi: true, connecting: false, current: true }]);
});

test('automatic NAS login waits for the NAS restoring flag before restoring AI and skips failed NAS logins', async () => {
  const calls = [];
  const nas = { usageMode: 'nas', profile: {} };
  const context = vm.createContext({ db: nas, pendingUsageMode: undefined, savedConnection: () => ({ remembered: { fixture: true } }),
    wrapped: () => true, publish() {}, rememberedSecret: async () => ({}),
    connect: async () => { context.current = { nas }; },
    restoreServerSession: async forAi => calls.push({ forAi, restoring: context.restoringLogin }), networkFailure: () => false
  });
  vm.runInContext(source.slice(source.indexOf('async function restore()'), source.indexOf('function needConnection()')), context);
  await context.restore();
  assert.deepEqual(calls, [{ forAi: true, restoring: false }]);
  context.current = null;
  context.connect = async () => { throw Error('NAS unavailable'); };
  context.loginError = '';
  await context.restore();
  assert.equal(calls.length, 1);
});
