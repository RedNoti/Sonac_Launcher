'use strict';

// Refresh DSM activity while a long upload is in flight. Never overlap pings,
// and cancel an outstanding read when the upload finishes or login changes.
async function withTransferSession(run, ping, signal, interval = 60000) {
  const controller = new AbortController();
  const active = AbortSignal.any([signal, controller.signal]);
  let pending;
  const timer = setInterval(() => {
    if (active.aborted || pending) return;
    pending = Promise.resolve().then(() => ping(active)).catch(() => {}).finally(() => { pending = undefined; });
  }, interval);
  timer.unref();
  try { return await run(); }
  finally { clearInterval(timer); controller.abort(); }
}

module.exports = { withTransferSession };
