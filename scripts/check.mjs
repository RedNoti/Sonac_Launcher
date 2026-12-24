// Check only the current UI, native bridges, and build tooling by default.
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const legacy = process.argv.includes('--legacy');
async function files(directory) {
  const rows = await fs.readdir(path.join(root, directory), { withFileTypes: true });
  const result = [];
  for (const row of rows) {
    if (['target', 'gen', 'node_modules', 'resources'].includes(row.name)) continue;
    const name = path.join(directory, row.name);
    if (row.isDirectory()) result.push(...await files(name));
    else if (/\.(?:js|mjs|cjs)$/u.test(name)) result.push(name);
  }
  return result;
}
const sources = legacy ? ['legacy/electron/src', 'legacy/electron/scripts'] : ['src/ui', 'src-tauri', 'scripts'];
const paths = (await Promise.all(sources.map(files))).flat();
for (const name of paths) {
  const result = spawnSync(process.execPath, ['--check', name], { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}
console.log(`${legacy ? 'Legacy' : 'UI/native tooling'} syntax: ${paths.length} files passed`);
