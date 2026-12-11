'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { serverDashboardSummary } = require('../src/ui/server/dashboard');

test('dashboard status tabs reflect stopped servers, slow websites and the newest daily report', t => {
  t.mock.method(Date, 'now', () => 100);
  const account = { files: [{ phase: 'running' }, { phase: 'stopped' }], monitoring: { targets: [
    { latest: { status: 'healthy', latencyMs: 4000, at: 100 } },
    { latest: { status: 'healthy', latencyMs: 500, at: 90 } }
  ], dailyReports: [{ at: 20, down: 0 }], latestReport: { at: 30, down: 2 } } };
  const summary = serverDashboardSummary(account);
  assert.equal(summary.server.tone, 'bad');
  assert.equal(summary.server.text, '1 / 2 실행 중');
  assert.equal(summary.web.tone, 'warn');
  assert.equal(summary.web.text, '1 / 2 정상');
  assert.equal(summary.web.checked, 100);
  assert.equal(summary.report.tone, 'warn');
  assert.equal(summary.report.text, '최근 다운 2건');
  account.monitoring.targets.push({ latest: { status: 'down' } });
  assert.equal(serverDashboardSummary(account).web.tone, 'bad');
  account.files = [{ phase: 'extracting' }];
  assert.equal(serverDashboardSummary(account).server.tone, 'warn');
});

test('old successful observations are not displayed as a currently healthy service', () => {
  const summary = serverDashboardSummary({ monitoring: { targets: [{ latest: { status: 'healthy', at: Date.now() - 180001, latencyMs: 30 } }] } });
  assert.equal(summary.web.tone, 'idle');
  assert.equal(summary.web.text, '0 / 1 정상');
});

test('unobserved states are not presented as healthy and the newest report wins across both collections', () => {
  const empty = serverDashboardSummary();
  assert.equal(empty.server.tone, 'idle');
  assert.equal(empty.web.tone, 'idle');
  assert.equal(empty.report.text, '아직 보고 없음');
  const summary = serverDashboardSummary({ files: [], monitoring: { targets: [{}], dailyReports: [{ at: 40, down: 0, degraded: 0 }], latestReport: { at: 30, down: 2 } } });
  assert.equal(summary.web.tone, 'idle');
  assert.equal(summary.report.tone, 'good');
});
