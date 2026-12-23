// Clean-worktree local Apple Silicon DMG builder & Draft Release uploader.
// Private update signing keys are NEVER copied or used on local Macs;
// GitHub Actions verifies SHA-256 and provenance before signing.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const tagIndex = args.indexOf('--tag');
const mainRepo = process.cwd();
const pkg = JSON.parse(await fs.readFile(path.join(mainRepo, 'package.json'), 'utf8'));
const tag = tagIndex >= 0 ? args[tagIndex + 1] : `a${pkg.releaseVersion}`;
if (!tag) throw new Error('Missing --tag value.');
if (process.platform !== 'darwin' || process.arch !== 'arm64') {
  throw new Error('local-mac-release.mjs must run on an Apple Silicon Mac (darwin/arm64).');
}

const repo = process.env.GITHUB_REPOSITORY || 'RedNoti/Sonac_Launcher';
const envBase = {
  ...process.env,
  PATH: `${path.join(os.homedir(), '.cargo', 'bin')}:${process.env.PATH || ''}`
};

// Read only the public Firebase web-client config fields into memory without
// copying firebase-config.cjs or any local .env/secret file into the clean worktree.
let firebasePublicJson = '';
try {
  const cfg = require(path.join(mainRepo, 'firebase-config.cjs'));
  const src = cfg.firebaseConfig || cfg;
  const publicOnly = {};
  for (const key of ['apiKey', 'authDomain', 'projectId', 'storageBucket', 'messagingSenderId', 'appId']) {
    if (typeof src[key] === 'string') publicOnly[key] = src[key];
  }
  if (!publicOnly.apiKey || !publicOnly.projectId) throw new Error('Invalid Firebase public config.');
  firebasePublicJson = JSON.stringify(publicOnly);
} catch (error) {
  throw new Error(`Unable to read local firebase-config.cjs public fields: ${error.message}`);
}

const credOut = execFileSync('git', ['credential', 'fill'], {
  input: 'protocol=https\nhost=github.com\n\n',
  encoding: 'utf8',
  env: { ...envBase, GIT_TERMINAL_PROMPT: '0' }
});
const token = /^password=(.+)$/m.exec(credOut)?.[1]?.trim();
if (!token) throw new Error('GitHub credential helper did not return a token.');

function run(command, commandArgs, cwd, extraEnv = {}) {
  console.log(`> ${command} ${commandArgs.join(' ')}`);
  const result = spawnSync(command, commandArgs, {
    cwd,
    stdio: 'inherit',
    env: { ...envBase, ...extraEnv }
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} exited with status ${result.status}`);
  }
}

async function ghApi(pathname, method = 'GET', body = undefined) {
  const res = await fetch(`https://api.github.com/repos/${repo}${pathname}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'sonac-local-mac-release',
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  if (!res.ok) {
    throw new Error(`GitHub API ${method} ${pathname} failed (HTTP ${res.status}): ${await res.text()}`);
  }
  return res.status === 204 ? null : res.json();
}

async function uploadAsset(uploadUrlTemplate, filePath, filename) {
  const baseUrl = uploadUrlTemplate.replace(/\{.*$/u, '');
  const bytes = await fs.readFile(filePath);
  const contentType = filename.endsWith('.json') ? 'application/json' : 'application/octet-stream';
  const res = await fetch(`${baseUrl}?name=${encodeURIComponent(filename)}`, {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'sonac-local-mac-release',
      'Content-Type': contentType
    },
    body: bytes
  });
  if (!res.ok) {
    throw new Error(`Asset upload ${filename} failed (HTTP ${res.status}): ${await res.text()}`);
  }
  return res.json();
}

const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), `sonac-clean-${tag}-`));
const worktreeDir = path.join(tempRoot, 'src');
try {
  // Clean detached checkout strictly from the release tag so zero local .env,
  // temporary configs, or untracked credentials can contaminate the bundle.
  run('git', ['worktree', 'add', '--detach', worktreeDir, `refs/tags/${tag}`], mainRepo);
  const worktreeSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktreeDir, encoding: 'utf8' }).trim();
  const tagSha = execFileSync('git', ['rev-parse', `refs/tags/${tag}^{commit}`], { cwd: mainRepo, encoding: 'utf8' }).trim();
  if (worktreeSha !== tagSha) throw new Error(`Clean worktree SHA (${worktreeSha}) != tag ${tag} (${tagSha})`);
  console.log(`Clean worktree ready at ${worktreeDir} (${worktreeSha.slice(0, 7)})`);

  // Reuse cargo target cache only via env CARGO_TARGET_DIR outside the source tree
  // if needed, keeping worktree spotless.
  run('npm', ['ci'], worktreeDir);
  run(process.execPath, ['scripts/tauri-preview.mjs'], worktreeDir, { SONAC_FIREBASE_CONFIG: firebasePublicJson });
  run(process.execPath, ['scripts/stage-rust-upgrade.mjs', 'mac-arm64'], worktreeDir);
  run('cargo', ['test', '--locked', '--manifest-path', 'tauri-preview/Cargo.toml'], worktreeDir);
  run(process.execPath, [
    path.join(worktreeDir, 'node_modules/@tauri-apps/cli/tauri.js'),
    'build', '--target', 'aarch64-apple-darwin', '--bundles', 'dmg', '--config', 'tauri.upgrade.build.json'
  ], path.join(worktreeDir, 'tauri-preview'));

  // Run the current release/smoke scripts from mainRepo against the clean worktree
  // so both historical tags and future tags use the isolated local-Mac contract.
  const releaseScript = path.join(mainRepo, 'scripts/rust-upgrade-release.mjs');
  const smokeScript = path.join(mainRepo, 'scripts/rust-upgrade-smoke.mjs');
  run(process.execPath, [releaseScript, 'prepare-unsigned', 'mac-arm64'], worktreeDir);
  run(process.execPath, [smokeScript], worktreeDir, { SONAC_ISOLATED_HOME: '1' });
  run(process.execPath, [releaseScript, 'mark-verified', 'mac-arm64'], worktreeDir);

  const provPath = path.join(worktreeDir, 'dist', 'provenance-mac-arm64.json');
  const provenance = JSON.parse(await fs.readFile(provPath, 'utf8'));
  const dmgPath = path.join(worktreeDir, 'dist', provenance.installerFilename);

  // Create or reuse an authenticated Draft Release ONLY (never public release here).
  const releases = await ghApi('/releases?per_page=100');
  let draft = releases.find(r => r.tag_name === tag);
  if (draft) {
    if (!draft.draft) throw new Error(`Release ${tag} already exists and is not a draft!`);
    for (const existing of draft.assets || []) {
      if (existing.name === provenance.installerFilename || existing.name === 'provenance-mac-arm64.json') {
        await ghApi(`/releases/assets/${existing.id}`, 'DELETE');
      }
    }
  } else {
    draft = await ghApi('/releases', 'POST', {
      tag_name: tag,
      target_commitish: tagSha,
      name: tag,
      body: `Draft staging for ${tag} (local Apple Silicon DMG awaiting Actions verification and signing).`,
      draft: true,
      prerelease: false
    });
  }

  await uploadAsset(draft.upload_url, dmgPath, provenance.installerFilename);
  await uploadAsset(draft.upload_url, provPath, 'provenance-mac-arm64.json');

  console.log('\nLOCAL MAC BUILD COMPLETE & UPLOADED TO DRAFT RELEASE');
  console.log(JSON.stringify({
    tag,
    sourceSha: provenance.sourceSha,
    draftReleaseId: draft.id,
    installerFilename: provenance.installerFilename,
    installerSize: provenance.installerSize,
    local_mac_sha256: provenance.installerSha256,
    smokeVerified: provenance.smokeVerified
  }, null, 2));
} finally {
  try {
    execFileSync('git', ['worktree', 'remove', '--force', worktreeDir], { cwd: mainRepo, stdio: 'pipe' });
  } catch {
    // Ignore cleanup errors if worktree wasn't created yet.
  }
  await fs.rm(tempRoot, { recursive: true, force: true });
}
