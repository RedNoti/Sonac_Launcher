'use strict';

const uuid = value => typeof value === 'string' && /^[a-f0-9-]{36}$/u.test(value);

function runningServers(account, files, runtimes, now = Date.now()) {
  const entries = files.filter(file => uuid(file.id) && uuid(file.deployment?.version)).flatMap(file => {
    const runtime = runtimes.get(file.id), child = runtime?.child;
    return runtime?.phase === 'running' && child?.pid && child.exitCode === null && !child.killed
      ? [{ id: file.id, version: file.deployment.version }] : [];
  }).slice(0, 10);
  return entries.length ? { schema: 1, reason: 'launcher-update', account, at: now, entries } : null;
}

function resumeSelection(plan, account, files, now = Date.now()) {
  if (!plan || plan.schema !== 1 || plan.reason !== 'launcher-update' || !Number.isFinite(plan.at) ||
      plan.at > now || now - plan.at > 48 * 60 * 60 * 1000 || !Array.isArray(plan.entries) || plan.entries.length > 10) {
    return { consume: true, entries: [] };
  }
  if (plan.account !== account) return { consume: false, entries: [] };
  const entries = plan.entries.filter(entry => uuid(entry?.id) && uuid(entry?.version) &&
    files.some(file => file.id === entry.id && file.deployment?.version === entry.version));
  return { consume: true, entries: [...new Map(entries.map(entry => [entry.id, entry])).values()] };
}

module.exports = { runningServers, resumeSelection };
