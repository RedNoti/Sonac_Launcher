'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const undici = require('undici');
const { setTimeout: delay } = require('node:timers/promises');
const reports = require('../src/server/server-reports');
const settings = { retryDelayMs: 0 };
const signal = () => new AbortController().signal;
const html = (body, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/html' } });
const target = (paths = [], autoLinks = false) => reports.monitoringTarget({ name: '호주 서비스', url: 'https://example.test/', paths, autoLinks });

test('transient failures are retried before recording health and recovered attempts are visible', async t => {
  let calls = 0;
  t.mock.method(undici, 'fetch', async () => {
    if (++calls === 1) throw Object.assign(Error('connect'), { cause: { code: 'ECONNRESET' } });
    return html('<title>Service</title>');
  });
  const result = await reports.probeTarget(target(), signal(), settings);
  assert.equal(calls, 2); assert.equal(result.status, 'healthy'); assert.equal(result.recovered, true);
  assert.equal(result.attempts, 2);
});

test('the configured deep route is checked directly even when the home page is healthy', async t => {
  const paths = [];
  t.mock.method(undici, 'fetch', async url => { paths.push(url.pathname); return html('<title>Service</title>', url.pathname === '/' ? 200 : 404); });
  const result = await reports.probeTarget(target(['/about']), signal(), settings);
  assert.deepEqual(paths, ['/', '/about', '/about']);
  assert.equal(result.status, 'down'); assert.equal(result.httpStatus, 404);
  assert.equal(result.url, 'https://example.test/about'); assert.equal(result.checks.length, 2);
  const report = reports.formatIncidentReport([{ service: '호주 서비스', observation: result }]);
  assert.match(report.text, /HTTP 404/); assert.match(report.text, /https:\/\/example.test\/about/);
});

test('soft 404 and Synology default pages cannot be reported healthy merely because they return 200', async t => {
  for (const body of ['<title>404 Not Found</title>', '<title>Synology DiskStation</title>Sorry, the page you are looking for is not found.', '<title>Synology Web Station</title>Web Station has been enabled.']) {
    t.mock.method(undici, 'fetch', async () => html(body));
    const result = await reports.probeTarget(target(), signal(), settings);
    assert.equal(result.status, 'down'); assert.match(result.issue, /errorPage|nasDefault/); assert.equal(result.attempts, 2);
  }
  t.mock.method(undici, 'fetch', async () => html('<title>How to diagnose 404 errors</title><p>Documentation</p>'));
  assert.equal((await reports.probeTarget(target(), signal(), settings)).status, 'healthy');
});

test('TLS hostname mismatch and trust failures remain failures after retries', async t => {
  for (const code of ['ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY']) {
    let calls = 0;
    t.mock.method(undici, 'fetch', async (_url, options) => {
      ++calls; assert.ok(options.dispatcher); assert.equal(options.redirect, 'manual');
      throw Object.assign(Error('TLS'), { cause: { code } });
    });
    const result = await reports.probeTarget(target(), signal(), settings);
    assert.equal(calls, 2); assert.equal(result.status, 'down');
    assert.equal(result.issue, code === 'ERR_TLS_CERT_ALTNAME_INVALID' ? 'tlsHostname' : 'tls');
  }
});

test('redirects check the destination response and never downgrade HTTPS or mask a missing route with the home page', async t => {
  let mode = 'canonical';
  t.mock.method(undici, 'fetch', async url => {
    if (url.pathname === '/canonical') return html('<title>Good</title>');
    return new Response(null, { status: 302, headers: { location: mode === 'canonical' ? '/canonical?lang=en' : mode === 'downgrade' ? 'http://example.test/' : '/' } });
  });
  assert.equal((await reports.probeTarget(target(), signal(), settings)).status, 'healthy');
  mode = 'downgrade';
  assert.equal((await reports.probeTarget(target(), signal(), settings)).issue, 'redirect');
  mode = 'home';
  const deep = { ...target(), url: 'https://example.test/about' };
  assert.equal((await reports.probeTarget(deep, signal(), settings)).issue, 'routeRedirect');
});

test('HTML link sampling is same-origin, bounded, and does not follow scripts, signout links or query strings', async t => {
  const requests = [];
  t.mock.method(undici, 'fetch', async url => {
    requests.push(url.href);
    return html(url.pathname === '/' ? '<title>Service</title><a href="/about">About</a><a href="https://external.test/">External</a><a href="/logout">Logout</a><a href="/private?token=x">Token</a><script>"<a href=\'/hidden\'>"</script>' : '<title>404 Not Found</title>');
  });
  const result = await reports.probeTarget(target([], true), signal(), settings);
  assert.deepEqual(requests, ['https://example.test/', 'https://example.test/about', 'https://example.test/about']);
  assert.equal(result.status, 'down');
});

test('slow body responses are covered by the timeout and cancellation never turns into a service outage', async t => {
  let calls = 0;
  t.mock.method(undici, 'fetch', async (_url, { signal }) => { ++calls; await delay(100, undefined, { signal }); return html('ok'); });
  const result = await reports.probeTarget(target(), signal(), { ...settings, timeoutMs: 10 });
  assert.equal(result.issue, 'timeout'); assert.equal(calls, 2);
  const controller = new AbortController(); controller.abort(new Error('logout'));
  await assert.rejects(reports.probeTarget(target(), controller.signal, settings), /logout/);
});

test('additional paths cannot change origin and daily history is distinguished from the last check', () => {
  assert.throws(() => target(['https://other.test/about']), /같은 도메인/);
  assert.throws(() => target(['/about?token=secret']), /같은 도메인/);
  const report = reports.formatDailyReport([{ service: '호주 서비스',
    day: { checks: 10, down: 1, degraded: 0, lastFailure: { httpStatus: 404, url: 'https://example.test/about' } },
    latest: { status: 'healthy', scope: 'http', at: Date.now() } }]);
  assert.match(report.text, /전일 마지막 이상: HTTP 404/);
  assert.match(report.text, /마지막 확인: 점검한 HTTP 경로 정상/);
});

test('HTTP 200 does not mask explicit JSON errors or a truncated JSON response', async t => {
  for (const body of ['{"success":false}', '{"status":"down"}', '{"status":']) {
    t.mock.method(undici, 'fetch', async () => new Response(body, { headers: { 'content-type': 'application/json' } }));
    const result = await reports.probeTarget(target(), signal(), settings);
    assert.equal(result.status, 'down');
    assert.equal(result.attempts, 2);
    assert.match(result.issue, /serviceError|invalidResponse/);
  }
});

test('rendered SPA menu routes are checked directly and discovery failure is not called fully healthy', async t => {
  const calls = [];
  t.mock.method(undici, 'fetch', async url => { calls.push(url.pathname); return html('<title>Site</title>', url.pathname === '/' ? 200 : 404); });
  const observed = await reports.probeTarget(target([], true), signal(), { ...settings,
    discoverLinks: async () => ({ links: ['https://example.test/about'], at: Date.now() }) });
  assert.deepEqual(calls, ['/', '/about', '/about']);
  assert.equal(observed.status, 'down'); assert.equal(observed.discovery.status, 'ready');
  const failed = await reports.probeTarget(target([], true), signal(), { ...settings,
    discoverLinks: async () => { throw Error('Browser unavailable'); } });
  assert.equal(failed.status, 'degraded'); assert.equal(failed.issue, 'menuDiscovery');
});
