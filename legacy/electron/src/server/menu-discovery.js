'use strict';

const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

function menuUrls(base, values, limit = 20) {
  const origin = new URL(base), result = [];
  for (const value of Array.isArray(values) ? values.slice(0, 500) : []) {
    if (typeof value !== 'string' || value.length > 2048) continue;
    const url = URL.parse(value, origin);
    if (!url || url.origin !== origin.origin || url.username || url.password || url.search || url.hash ||
        /\.(?:png|jpe?g|svg|gif|webp|pdf|zip|mp[34]|css|js|ico)$/iu.test(url.pathname) ||
        /\/(?:logout|signout|delete|remove|webapi|webman|admin)(?:[/.]|$)/iu.test(url.pathname)) continue;
    if (url.href !== origin.href && !result.includes(url.href)) result.push(url.href);
    if (result.length >= limit) break;
  }
  return result;
}

const collectMenu = `(() => {
  const buttons=document.querySelectorAll('header button[aria-expanded="false"],nav button[aria-expanded="false"],[role="navigation"] button[aria-expanded="false"]');
  for(const button of buttons)if(/menu|navigation|메뉴/i.test([button.id,button.getAttribute('aria-label'),button.getAttribute('aria-controls')].join(' ')))button.click();
  const menus=Array.from(document.querySelectorAll('nav a[href],header a[href],[role="navigation"] a[href],a[role="menuitem"][href]'));
  const anchors=menus.length?menus:Array.from(document.querySelectorAll('a[href]'));
  return {url:location.href,links:anchors.slice(0,500).map(a=>a.href)};
})()`;

function createMenuDiscovery({ BrowserWindow, session }, { ttlMs = 300000, timeoutMs = 20000, lowMemory = false } = {}) {
  const cache = new Map(), pending = new Map(), lanes = Array.from({ length: lowMemory ? 1 : 2 }, () => Promise.resolve());
  let lane = 0;
  async function render(url, signal) {
    signal.throwIfAborted();
    const partition = 'sonac-site-monitor-' + createHash('sha256').update(url).digest('hex').slice(0, 24);
    const isolated = session.fromPartition(partition), origin = new URL(url);
    await isolated.clearStorageData();
    signal.throwIfAborted();
    isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    isolated.setPermissionCheckHandler(() => false);
    const navigationAllowed = address => {
      const next = URL.parse(address);
      return !!next && !next.username && !next.password && next.protocol === origin.protocol &&
        next.port === origin.port && next.hostname.replace(/^www\./u, '') === origin.hostname.replace(/^www\./u, '');
    };
    isolated.webRequest.onBeforeRequest((details, callback) => {
      const next = URL.parse(details.url);
      const supported = next && (next.protocol === 'https:' || origin.protocol === 'http:' && next.origin === origin.origin || ['data:', 'blob:'].includes(next.protocol));
      const blockedLocal = next && next.origin !== origin.origin && /^(?:localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|\[::1\])/iu.test(next.hostname);
      callback({ cancel: !supported || !!blockedLocal || ['subFrame', 'media', 'font', 'image'].includes(details.resourceType) ||
        details.resourceType === 'mainFrame' && !navigationAllowed(details.url) });
    });
    const preventDownload = event => event.preventDefault();
    isolated.on('will-download', preventDownload);
    const window = new BrowserWindow({ show: false, width: 1440, height: 1000, skipTaskbar: true,
      webPreferences: { session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false,
        webSecurity: true, allowRunningInsecureContent: false, webviewTag: false, backgroundThrottling: false,
        devTools: false, disableDialogs: true, focusOnNavigation: false, autoplayPolicy: 'document-user-activation-required' } });
    const contents = window.webContents;
    contents.setAudioMuted(true);
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-attach-webview', event => event.preventDefault());
    contents.on('certificate-error', (event, _url, _error, _certificate, callback) => { event.preventDefault(); callback(false); });
    for (const event of ['will-navigate', 'will-redirect']) contents.on(event, (attempt, address) => { if (!navigationAllowed(address)) attempt.preventDefault(); });
    const active = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    let rejectAbort;
    const aborted = new Promise((_, reject) => { rejectAbort = reject; });
    const abort = () => { rejectAbort(active.reason); if (!window.isDestroyed()) window.destroy(); };
    active.addEventListener('abort', abort, { once: true });
    if (active.aborted) abort();
    try {
      const ready = new Promise((resolve, reject) => {
        contents.once('dom-ready', resolve);
        contents.once('render-process-gone', () => reject(Error('Site renderer exited.')));
        void window.loadURL(url, { extraHeaders: 'Cache-Control: no-cache\nPragma: no-cache' }).catch(reject);
      });
      await Promise.race([ready, aborted]);
      let previous = '', stable = 0, snapshot;
      const started = Date.now();
      do {
        await delay(350, undefined, { signal: active });
        snapshot = await Promise.race([contents.executeJavaScriptInIsolatedWorld(999, [{ code: collectMenu }]), aborted]);
        if (!navigationAllowed(snapshot?.url)) throw Error('Unexpected site navigation.');
        const signature = JSON.stringify(snapshot.links);
        stable = signature === previous ? stable + 1 : 0; previous = signature;
        if (snapshot.links.length && stable >= 2 && Date.now() - started >= 1800) break;
      } while (Date.now() - started < 6000);
      return { links: menuUrls(snapshot.url, snapshot.links), source: 'rendered', at: Date.now() };
    } finally {
      active.removeEventListener('abort', abort);
      if (!window.isDestroyed()) window.destroy();
      isolated.removeListener('will-download', preventDownload);
      isolated.webRequest.onBeforeRequest(null);
      await isolated.clearStorageData().catch(() => {});
    }
  }
  return async function discover(url, signal, { force = false } = {}) {
    signal.throwIfAborted();
    const stored = cache.get(url);
    if (!force && stored && Date.now() - stored.at < ttlMs) return stored;
    if (pending.has(url)) return pending.get(url);
    const index = lane++ % lanes.length;
    const work = lanes[index].then(() => render(url, signal)).then(result => {
      cache.delete(url); cache.set(url, result);
      if (cache.size > 20) cache.delete(cache.keys().next().value);
      return result;
    }).finally(() => pending.delete(url));
    pending.set(url, work); lanes[index] = work.catch(() => {});
    return work;
  };
}

module.exports = { createMenuDiscovery, menuUrls, collectMenu };
