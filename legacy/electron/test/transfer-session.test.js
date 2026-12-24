'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { StorageQueue } = require('../src/nas/storage-queue');
const { withTransferSession } = require('../src/nas/transfer-session');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test('storage directory reads proceed while a streamed transfer owns the transfer lane', async () => {
  const source = fs.readFileSync(require.resolve('../src/nas/storage'), 'utf8');
  const context = { StorageQueue, requestQueue: new StorageQueue(0), transferQueue: new StorageQueue(0), AbortSignal,
    sendRequest: async (_url, options) => new Response(options.body || 'directory') };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('function request('), source.indexOf('async function sendRequest(')), context);
  const upload = await context.request('https://nas.test/upload', { body: new ReadableStream() }, undefined, 3600000);
  const listed = await Promise.race([context.request('https://nas.test/list'), delay(500).then(() => { throw Error('directory blocked by upload'); })]);
  assert.equal(await listed.text(), 'directory');
  await upload.body.cancel();
});

test('long transfers refresh activity without overlapping pings and cancel the final ping', async () => {
  const controller = new AbortController();
  let finish, pinged, activeSignal, count = 0;
  const started = new Promise(resolve => { pinged = resolve; });
  const result = withTransferSession(() => new Promise(resolve => { finish = resolve; }), async signal => {
    count++; activeSignal = signal; pinged();
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  }, controller.signal, 5);
  await started;
  await delay(25);
  assert.equal(count, 1);
  finish('uploaded');
  assert.equal(await result, 'uploaded');
  assert.equal(activeSignal.aborted, true);
  await delay(20); assert.equal(count, 1);
});

test('failed uploads stop their activity timer', async () => {
  let count = 0;
  await assert.rejects(withTransferSession(async () => { throw Error('upload failed'); }, async () => { count++; }, new AbortController().signal, 5), /upload failed/);
  await delay(20); assert.equal(count, 0);
});
