'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { httpsFetch } = require('../network/transport');
const local = url => url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname);
const tlsCodes = new Set(['CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'ERR_TLS_CERT_ALTNAME_INVALID',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'CERT_SIGNATURE_FAILURE', 'CERT_REVOKED']);

function additionalPaths(base, input = []) {
  const values = typeof input === 'string' ? input.split(/\r?\n/u).map(value => value.trim()).filter(Boolean) : input;
  if (!Array.isArray(values) || values.length > 5) throw new Error('추가 점검 경로는 한 줄에 하나씩 최대 5개까지 입력하세요.');
  return [...new Set(values.map(value => {
    if (typeof value !== 'string' || !value.trim() || value.length > 2048) throw new Error('추가 점검 경로를 확인하세요.');
    const url = URL.parse(value.trim(), base);
    if (!url || url.origin !== new URL(base).origin || url.username || url.password || url.search || url.hash) throw new Error('추가 점검 경로에는 같은 도메인의 경로만 입력하세요.');
    return url.pathname;
  }))];
}

async function content(response, url, parseTelemetry, signal) {
  const type = response.headers.get('content-type')?.toLowerCase() || '';
  if (!response.body) return {};
  if (!/application\/json|text\/html|application\/xhtml\+xml/u.test(type)) {
    await response.body.cancel().catch(() => {}); return {};
  }
  const json = type.includes('application/json'), reader = response.body.getReader(), chunks = [];
  let size = 0, truncated = false;
  try {
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > (json ? 32768 : 131072)) { truncated = true; break; }
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const text = Buffer.concat(chunks).toString('utf8');
  if (json) {
    if (truncated) return { issue: 'invalidResponse' };
    try {
      const data = JSON.parse(text), details = parseTelemetry(data, Date.now());
      return { details, issue: !details && (data?.success === false || ['error', 'failed', 'down', 'unhealthy'].includes(data?.status)) ? 'serviceError' : undefined };
    } catch { return { issue: 'invalidResponse' }; }
  }
  const title = /<title\b[^>]*>([\s\S]*?)<\/title>/iu.exec(text)?.[1].replace(/\s+/gu, ' ').trim() || '';
  const errorPage = /^(?:error\s*[:-]?\s*)?404\b|^(?:page\s+)?not\s+found\b|^페이지.{0,12}(?:없|찾을 수 없)/iu.test(title) ||
    /sorry,?\s+the page you are looking for (?:is not found|cannot be found)/iu.test(text) ||
    /<h1\b[^>]*>\s*(?:404(?:\s|<)|page not found|not found)/iu.test(text);
  const nasDefault = /web station has been enabled|to finish setting up your website/iu.test(text) && /synology|web station/iu.test(title + text);
  const links = [];
  const markup = text.replace(/<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script>/giu, '');
  for (const match of markup.matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"']{1,2048})["']/giu)) {
    const next = URL.parse(match[1], url);
    if (!next || next.origin !== new URL(url).origin || next.username || next.password || next.search || next.hash ||
        /\.(?:png|jpg|jpeg|svg|gif|pdf|zip|mp4|mp3|css|js)$/iu.test(next.pathname) ||
        /\/(?:logout|signout|delete|remove|webapi|webman|admin)(?:[/.]|$)/iu.test(next.pathname)) continue;
    if (next.href !== url && !links.includes(next.href)) links.push(next.href);
    if (links.length === 20) break;
  }
  return { issue: errorPage ? 'errorPage' : nasDefault ? 'nasDefault' : undefined, links, scope: 'http', html: true };
}

async function probeHttp(url, signal, parseTelemetry, { timeoutMs = 20000, retryDelayMs = 1500 } = {}) {
  let last;
  for (let attempt = 1; attempt <= 2; attempt++) {
    signal.throwIfAborted();
    const started = Date.now(), timeout = AbortSignal.timeout(timeoutMs), active = AbortSignal.any([signal, timeout]);
    let address = new URL(url);
    try {
      for (let redirects = 0; redirects <= 4; redirects++) {
        const request = local(address) ? fetch : httpsFetch;
        const response = await request(address, { redirect: 'manual', signal: active,
          headers: { 'cache-control': 'no-cache', accept: 'text/html,application/json;q=0.9,*/*;q=0.5' } });
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          const location = response.headers.get('location'); await response.body?.cancel().catch(() => {});
          const next = location && URL.parse(location, address);
          const origin = new URL(url);
          const canonicalHost = next && next.hostname.replace(/^www\./u, '') === origin.hostname.replace(/^www\./u, '');
          if (!next || next.username || next.password ||
              !(next.protocol === 'https:' || local(next) && local(origin)) ||
              !(next.origin === origin.origin || canonicalHost && next.port === origin.port && next.protocol === origin.protocol) || redirects === 4) {
            last = { status: 'down', issue: 'redirect', httpStatus: response.status }; break;
          }
          if (origin.pathname !== '/' && next.pathname === '/') {
            last = { status: 'down', issue: 'routeRedirect', httpStatus: response.status }; break;
          }
          next.hash = ''; address = next; continue;
        }
        const payload = await content(response, address.href, parseTelemetry, active);
        active.throwIfAborted();
        last = { status: !response.ok || payload.issue ? 'down' : payload.details?.status || 'healthy',
          httpStatus: response.status, latencyMs: Date.now() - started, details: payload.details ?? null,
          issue: payload.issue, links: payload.links || [], html: payload.html === true, finalUrl: address.origin + address.pathname, scope: payload.details ? 'telemetry' : 'http' };
        break;
      }
    } catch (error) {
      signal.throwIfAborted();
      const code = error?.cause?.code ?? error?.code;
      last = { status: 'down', issue: timeout.aborted ? 'timeout' : tlsCodes.has(code) ? code === 'ERR_TLS_CERT_ALTNAME_INVALID' ? 'tlsHostname' : 'tls' :
        ['ENOTFOUND', 'EAI_AGAIN'].includes(code) ? 'dns' : code === 'ECONNREFUSED' ? 'refused' : 'network' };
    }
    last = { ...last, url, attempts: attempt, at: Date.now() };
    if (last.status !== 'down') return { ...last, recovered: attempt > 1 };
    if (attempt === 1) await delay(retryDelayMs, undefined, { signal });
  }
  return last;
}

module.exports = { probeHttp, additionalPaths };
