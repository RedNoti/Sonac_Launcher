import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';

const url = value => fileURLToPath(new URL(value, import.meta.url));
const stage = '../.tauri-ui/';
const benchmark = process.argv.includes('--benchmark');
const bridge = benchmark ? '../legacy/electron/scripts/benchmark/bridge.js' :
  process.argv.includes('--mock') ? '../src-tauri/bridge.js' : '../src-tauri/nas-bridge.js';
await mkdir(url(stage), { recursive: true });
await cp(url('../src/ui/'), url(stage), { recursive: true });
await cp(url(bridge), url(stage + 'bridge.js'));
// Electron served these dependencies through its protocol handler. Tauri embeds
// the same browser assets; no Node runtime is needed to load them.
await mkdir(url(stage + 'vendor'), { recursive: true });
for (const [source, target] of [
  ['fflate/esm/browser.js', 'fflate.mjs'],
  ['hls.js/dist/hls.mjs', 'hls.mjs'],
  ['hls.js/LICENSE', 'hls.LICENSE.txt'],
  ['@xterm/xterm/lib/xterm.mjs', 'xterm.mjs'],
  ['@xterm/addon-fit/lib/addon-fit.mjs', 'fit.mjs'],
  ['@xterm/xterm/css/xterm.css', 'xterm.css']
]) await cp(url('../node_modules/' + source), url(stage + 'vendor/' + target));
for (const directory of ['build', 'cmaps', 'standard_fonts', 'wasm', 'iccs']) {
  await cp(url('../node_modules/pdfjs-dist/' + directory), url(stage + 'vendor/pdfjs/' + directory), { recursive: true });
}
if (!benchmark && !process.argv.includes('--mock')) {
  await cp(url('../src-tauri/terminal-bridge.js'), url(stage + 'terminal/terminal-bridge.js'));
  const terminal = (await readFile(url(stage + 'terminal/terminal.html'), 'utf8'))
    .replace(/  <meta http-equiv="Content-Security-Policy"[^\n]+\n/u, '')
    .replace('  <script type="module" src="terminal-ui.mjs">', '  <script defer src="terminal-bridge.js"></script>\n  <script type="module" src="terminal-ui.mjs">');
  await writeFile(url(stage + 'terminal/terminal.html'), terminal);
  await cp(url('../src-tauri/prompt-host.css'), url(stage + 'prompt-host.css'));
  await cp(url('../src-tauri/prompt-bridge.js'), url(stage + 'dialogs/prompt-bridge.js'));
  const prompt = (await readFile(url(stage + 'dialogs/prompt.html'), 'utf8'))
    .replace('  <script defer src="prompt.js">', '  <script defer src="prompt-bridge.js"></script>\n  <script defer src="prompt.js">');
  await writeFile(url(stage + 'dialogs/prompt.html'), prompt);
}
if (benchmark) await cp(url('../legacy/electron/scripts/benchmark/measure.js'), url(stage + 'benchmark.js'));
const page = (await readFile(url('../src/ui/index.html'), 'utf8'))
  .replace(/  <meta http-equiv="Content-Security-Policy"[^\n]+\n/u, '')
  .replace('  <script defer src="preview/browser-preview.js">', '  <script defer src="bridge.js"></script>\n  <script defer src="preview/browser-preview.js">')
  .replace('</head>', benchmark ? '  <script defer src="benchmark.js"></script>\n</head>' :
    process.argv.includes('--mock') ? '</head>' : '  <link rel="stylesheet" href="prompt-host.css">\n</head>');
await writeFile(url(stage + 'index.html'), page);

// Firebase's public web-client configuration is embedded during Rust compilation.
// Authentication passwords/refresh tokens are never part of this file.
let firebase = {};
if (process.env.FIREBASE_CONFIG || process.env.SONAC_FIREBASE_CONFIG) {
  const input = process.env.FIREBASE_CONFIG || process.env.SONAC_FIREBASE_CONFIG;
  let raw;
  try {
    try {
      raw = JSON.parse(input);
    } catch {
      // Existing release automation stores the trusted Firebase configuration
      // as CommonJS source. Keep the same secret format for native releases.
      const module = { exports: {} };
      runInNewContext(input, { module, exports: module.exports }, { timeout: 1000 });
      raw = module.exports;
    }
    firebase = raw.firebaseConfig || raw;
    if (typeof firebase.apiKey !== 'string' || typeof firebase.projectId !== 'string') {
      throw new Error();
    }
  } catch {
    throw new Error('Firebase 웹 앱 설정을 읽을 수 없습니다.');
  }
} else {
  try { firebase = createRequire(import.meta.url)('../firebase-config.cjs').firebaseConfig || {}; }
  catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw new Error('Firebase 웹 앱 설정을 읽을 수 없습니다.'); }
}
const publicConfig = {};
for (const key of ['apiKey', 'authDomain', 'projectId', 'storageBucket', 'messagingSenderId', 'appId']) {
  if (typeof firebase[key] === 'string') publicConfig[key] = firebase[key];
}
await mkdir(url('../src-tauri/resources'), { recursive: true });
await writeFile(url('../src-tauri/resources/firebase-public.json'), JSON.stringify(publicConfig));
