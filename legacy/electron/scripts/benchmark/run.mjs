import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const binary = process.argv[2];
const rounds = Number(process.argv[3] ?? 3);
if (!binary || !Number.isInteger(rounds) || rounds < 1 || rounds > 10) {
  throw new Error('Usage: node scripts/tauri-benchmark/run.mjs <Tauri release binary> [rounds]');
}

async function run(runtime, round) {
  const work = await mkdtemp(path.join(tmpdir(), 'sonac-benchmark-'));
  const program = runtime === 'electron' ? require('electron') : path.resolve(binary);
  const args = runtime === 'electron' ? [path.join(repo, 'legacy/electron/scripts/benchmark/electron.cjs')] : [];
  const start = performance.now();
  const child = spawn(program, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, SONAC_BENCHMARK_WORK: work, SONAC_BENCHMARK_STAGE: path.join(repo, '.tauri-ui') }
  });
  const events = {};
  let stderr = '';
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  const lines = createInterface({ input: child.stdout });
  const stopped = new Promise(resolve => child.once('close', resolve));
  try {
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(runtime + ' did not finish after ' + Object.keys(events).join(', ') + ': ' + stderr)), 30000);
      const finish = (error, value) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(value);
      };
      child.once('error', finish);
      child.once('close', code => finish(new Error(runtime + ' exited (' + code + '): ' + stderr)));
      lines.on('line', line => {
        if (!line.startsWith('SONAC_BENCHMARK ')) return;
        try {
          const { phase, ...values } = JSON.parse(line.slice('SONAC_BENCHMARK '.length));
          if (phase === 'error') return finish(new Error(runtime + ': ' + values.message));
          events[phase] = values;
          if (phase === 'home') events.home.processStartupMs = Math.round(performance.now() - start);
          if (phase === 'finished') finish(null, events);
        } catch (error) { finish(error); }
      });
    });
    console.log(JSON.stringify({ runtime, round, ...result }));
  } finally {
    child.kill();
    await stopped;
    lines.close();
    await rm(work, { recursive: true, force: true });
  }
}

for (let round = 1; round <= rounds; round++) {
  const order = round % 2 ? ['electron', 'tauri'] : ['tauri', 'electron'];
  for (const runtime of order) await run(runtime, round);
}
