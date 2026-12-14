'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../src/main'), 'utf8');
function setup(approve) {
  const connection = { abort: new AbortController() };
  const events = [];
  const context = {
    bind: (_, handler) => { context.sync = handler; },
    needConnection: () => connection, current: connection,
    workspace: () => ({ remote: '/NAS', local: '/downloads', areas: [{ source: 'github', name: 'project' }] }),
    confirmChange: async () => approve, publish() {}, layoutJob: null, configuring: false, syncJob: null,
    window: { isDestroyed: () => false, webContents: { send: (_, id, data) => events.push({ id, ...data }) } },
    runSync: async (_, notify) => {
      for (let i = 0; i < 500; i++) notify.progress({ downloaded: i });
      return { errors: 1, message: 'a.txt · 접근 거부', downloaded: 499, files: ['private.txt'] };
    },
    runArea: async (_, area) => { area.last = { errors: 0, downloaded: 2, skipped: 4 }; }
  };
  vm.runInNewContext(source.slice(source.indexOf("bind('syncAll'"), source.indexOf("bind('layout'")), context);
  return { context, events, connection };
}

test('home sync reports partial failures, sends bounded updates and omits file lists', async () => {
  const { context, events, connection } = setup(true);
  const rows = await context.sync('run');
  assert.equal(connection.syncingAll, false);
  assert.equal(rows[0].message, 'a.txt · 접근 거부');
  assert.equal(rows[0].files, undefined);
  assert.equal(rows[1].downloaded, 2);
  assert.deepEqual(events.map(row => [row.id, row.index, row.total]), [['run', 1, 2], ['run', 2, 2]]);
});

test('declining GitHub overwrite does not report success or start a transfer', async () => {
  const { context, events, connection } = setup(false);
  assert.equal(await context.sync('run'), undefined);
  assert.equal(connection.syncingAll, false);
  assert.equal(events.length, 0);
});
