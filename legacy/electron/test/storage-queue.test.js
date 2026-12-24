'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { StorageQueue } = require('../src/nas/storage-queue');
const tick = () => new Promise(resolve => setImmediate(resolve));

test('requests wait for full response consumption, including streamed downloads', async () => {
  const queue = new StorageQueue(0);
  let started = 0;
  let stream;
  const first = await queue.request(async () => {
    started++;
    return { response: new Response(new ReadableStream({ start(c) { stream = c; } })) };
  });
  const next = queue.request(async () => {
    started++;
    return { response: new Response('next') };
  });
  await tick();
  assert.equal(started, 1);
  stream.enqueue(new TextEncoder().encode('file'));
  stream.close();
  assert.equal(await first.text(), 'file');
  assert.equal(await (await next).text(), 'next');
  assert.equal(started, 2);
});

test('failure and response cancellation release the queue', async () => {
  const queue = new StorageQueue(0);
  await assert.rejects(queue.request(async () => { throw new Error('offline'); }), /offline/);
  const response = await queue.request(async () => ({ response: new Response('cancel') }));
  await response.body.cancel();
  assert.equal(await (await queue.request(async () => ({ response: new Response('ok') }))).text(), 'ok');
});

test('aborted waiting request never reaches the NAS', async () => {
  const queue = new StorageQueue(0);
  const first = await queue.request(async () => ({ response: new Response('first') }));
  const controller = new AbortController();
  let sent = false;
  const waiting = queue.request(async () => { sent = true; }, controller.signal);
  controller.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.equal(sent, false);
  await first.text();
  assert.equal(await (await queue.request(async () => ({ response: new Response('ok') }))).text(), 'ok');
});

test('aborting an unread download releases the queue', async () => {
  const queue = new StorageQueue(0);
  const controller = new AbortController();
  await queue.request(async () => ({ response: new Response(new ReadableStream()), signal: controller.signal }));
  controller.abort();
  assert.equal(await (await queue.request(async () => ({ response: new Response('ok') }))).text(), 'ok');
});

test('completed requests leave a minimum gap before the next request', async () => {
  const queue = new StorageQueue(30);
  await (await queue.request(async () => ({ response: new Response('one') }))).text();
  const start = Date.now();
  await (await queue.request(async () => ({ response: new Response('two') }))).text();
  assert.ok(Date.now() - start >= 25);
});

test('cancelling a queued request cannot let later requests overtake an active transfer', async () => {
  const queue = new StorageQueue(0);
  const first = await queue.request(async () => ({ response: new Response('file') }));
  const controller = new AbortController();
  const cancelled = queue.request(async () => { throw new Error('must not send'); }, controller.signal);
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  let started = false;
  const third = queue.request(async () => {
    started = true;
    return { response: new Response('third') };
  });
  await tick();
  assert.equal(started, false);
  await first.text();
  assert.equal(await (await third).text(), 'third');
});

test('a broken response stream does not stall subsequent requests', async () => {
  const queue = new StorageQueue(0);
  const first = await queue.request(async () => ({ response: new Response(new ReadableStream({
    pull(controller) { controller.error(new Error('connection lost')); }
  })) }));
  await assert.rejects(first.text(), /connection lost/);
  assert.equal(await (await queue.request(async () => ({ response: new Response('ok') }))).text(), 'ok');
});
