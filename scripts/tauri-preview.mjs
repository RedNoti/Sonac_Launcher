import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const url = value => fileURLToPath(new URL(value, import.meta.url));
const stage = '../.tauri-preview-ui/';
const benchmark = process.argv.includes('--benchmark');
const bridge = benchmark ? './tauri-benchmark/bridge.js' :
  process.argv.includes('--mock') ? '../tauri-preview/bridge.js' : '../tauri-preview/nas-bridge.js';
await mkdir(url(stage), { recursive: true });
await cp(url('../src/ui/'), url(stage), { recursive: true });
await cp(url(bridge), url(stage + 'bridge.js'));
if (!benchmark && !process.argv.includes('--mock')) {
  await cp(url('../tauri-preview/prompt-host.css'), url(stage + 'prompt-host.css'));
  await cp(url('../tauri-preview/prompt-bridge.js'), url(stage + 'dialogs/prompt-bridge.js'));
  const prompt = (await readFile(url(stage + 'dialogs/prompt.html'), 'utf8'))
    .replace('  <script defer src="prompt.js">', '  <script defer src="prompt-bridge.js"></script>\n  <script defer src="prompt.js">');
  await writeFile(url(stage + 'dialogs/prompt.html'), prompt);
}
if (benchmark) await cp(url('./tauri-benchmark/measure.js'), url(stage + 'benchmark.js'));
const page = (await readFile(url('../src/ui/index.html'), 'utf8'))
  .replace(/  <meta http-equiv="Content-Security-Policy"[^\n]+\n/u, '')
  .replace('  <script defer src="preview/browser-preview.js">', '  <script defer src="bridge.js"></script>\n  <script defer src="preview/browser-preview.js">')
  .replace('</head>', benchmark ? '  <script defer src="benchmark.js"></script>\n</head>' :
    process.argv.includes('--mock') ? '</head>' : '  <link rel="stylesheet" href="prompt-host.css">\n</head>');
await writeFile(url(stage + 'index.html'), page);
