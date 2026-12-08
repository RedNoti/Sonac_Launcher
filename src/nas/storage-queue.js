'use strict';

const { setTimeout: delay } = require('node:timers/promises');

// One lane for all NAS work in this launcher, including streamed transfers.
class StorageQueue {
  constructor(interval = 150) {
    this.interval = interval;
    this.tail = Promise.resolve();
    this.readyAt = 0;
  }

  async request(send, signal) {
    let unlock;
    const previous = this.tail;
    const ticket = new Promise(resolve => { unlock = resolve; });
    this.tail = previous.then(() => ticket);
    let released = false;
    let reader;
    let activeSignal;
    const release = () => {
      if (released) return;
      released = true;
      activeSignal?.removeEventListener('abort', abort);
      this.readyAt = Date.now() + this.interval;
      unlock();
    };
    const abort = () => {
      void reader?.cancel(activeSignal.reason).catch(() => {});
      release();
    };
    try {
      await waitForTurn(previous, signal);
      signal?.throwIfAborted();
      const wait = this.readyAt - Date.now();
      if (wait > 0) await delay(wait, undefined, { signal });
      signal?.throwIfAborted();
      // The network timeout starts after admission, not while waiting in line.
      const result = await send();
      const response = result.response;
      activeSignal = result.signal;
      if (activeSignal?.aborted) {
        await response.body?.cancel(activeSignal.reason).catch(() => {});
        activeSignal.throwIfAborted();
      }
      if (!response.body) {
        release();
        return response;
      }
      reader = response.body.getReader();
      activeSignal?.addEventListener('abort', abort, { once: true });
      return new Response(new ReadableStream({
        async pull(controller) {
          try {
            activeSignal?.throwIfAborted();
            const { done, value } = await reader.read();
            if (done) {
              controller.close();
              release();
            } else controller.enqueue(value);
          } catch (error) {
            controller.error(error);
            release();
          }
        },
        async cancel(reason) {
          try { await reader.cancel(reason); } finally { release(); }
        }
      }, { highWaterMark: 0 }), {
        status: response.status, statusText: response.statusText, headers: response.headers
      });
    } catch (error) {
      release();
      throw error;
    }
  }
}

function waitForTurn(previous, signal) {
  if (!signal) return previous;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    previous.then(resolve).finally(() => signal.removeEventListener('abort', abort));
  });
}

module.exports = { StorageQueue };
