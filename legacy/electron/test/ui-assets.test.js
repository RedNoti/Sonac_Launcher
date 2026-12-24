'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { serve } = require('../src/media/preview');

test('launcher, terminal and dialog pages resolve their nested UI assets and module imports', async () => {
  const visited = new Set();
  async function visit(url, host) {
    if (visited.has(url)) return;
    visited.add(url);
    const response = await serve(new Request(url), host);
    assert.equal(response.status, 200, url);
    const type = response.headers.get('Content-Type');
    if (!/text\/(?:html|javascript)/u.test(type)) return;
    const text = await response.text();
    const references = type.includes('html')
      ? [...text.matchAll(/(?:src|href|srcset)="([^"\s]+)"/gu)].map(match => match[1])
      : [...text.matchAll(/import(?:\s*\(\s*|[^'"\n]*\sfrom\s*)['"]([^'"]+)['"]/gu)].map(match => match[1]);
    for (const reference of references) {
      if (!/^(?:\.\.?\/|[\w-]+\/|[\w-]+\.(?:js|mjs|css|png))/u.test(reference)) continue;
      const target = new URL(reference, url).href;
      // The browser-only fixture is intentionally not exposed by the Electron protocol.
      if (target.endsWith('/preview/browser-preview.js')) {
        assert.equal((await serve(new Request(target), host)).status, 404);
      } else await visit(target, host);
    }
  }
  await visit('sonac://app/index.html', 'app');
  await visit('sonac://app/media/preview-ui.mjs', 'app');
  await visit('sonac://app/media/media-subtitles.mjs', 'app');
  await visit('sonac://terminal/terminal/terminal.html', 'terminal');
  await visit('sonac://prompt/dialogs/prompt.html', 'prompt');
});

test('nested UI paths preserve separation between launcher, terminal and dialog contexts', async () => {
  for (const [host, blocked] of [
    ['app', '/terminal/terminal.html'], ['app', '/dialogs/prompt.html'],
    ['terminal', '/app.js'], ['terminal', '/dialogs/prompt.js'],
    ['prompt', '/app.js'], ['prompt', '/terminal/terminal-ui.mjs']
  ]) assert.equal((await serve(new Request('sonac://' + host + blocked), host)).status, 404);
});
