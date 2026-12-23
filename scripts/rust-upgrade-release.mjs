import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { execFileSync as exec } from 'node:child_process';

const require = createRequire(import.meta.url);
const { manifestBytes, readManifest, sha256, installerName, parseTag } = require(path.resolve('src/updates/update-manifest'));

const pkg = JSON.parse(await fs.readFile('package.json', 'utf8'));
const publicKey = createPublicKey(await fs.readFile('.github/update-public-key.pem'));
const TARGETS = ['win-x64', 'mac-arm64', 'linux-x64'];
const EXTENSIONS = { 'mac-arm64': '.dmg', 'win-x64': '.msi', 'linux-x64': '.deb' };

function key() {
  if (!process.env.SONAC_UPDATE_KEY) throw Error('Existing update key is missing.');
  const value = createPrivateKey(process.env.SONAC_UPDATE_KEY);
  if (!createPublicKey(value).export({ format: 'der', type: 'spki' })
    .equals(publicKey.export({ format: 'der', type: 'spki' }))) {
    throw Error('Existing update key mismatch.');
  }
  return value;
}

function sha256Text(text) {
  return createHash('sha256').update(text).digest('hex');
}

async function files(directory) {
  const result = [];
  for (const item of await fs.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, item.name);
    if (item.isDirectory()) result.push(...await files(file));
    else result.push(file);
  }
  return result;
}

function gitHead() {
  return exec('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
}

function verifyTagMatchesHead(tag) {
  try {
    exec('git', ['rev-parse', '--verify', `refs/tags/${tag}^{commit}`], { stdio: 'pipe' });
  } catch {
    exec('git', ['fetch', '--no-tags', 'origin', `refs/tags/${tag}:refs/tags/${tag}`], { stdio: 'pipe' });
  }
  const tagSha = exec('git', ['rev-parse', `refs/tags/${tag}^{commit}`], { encoding: 'utf8' }).trim();
  const headSha = gitHead();
  if (headSha !== tagSha) throw Error(`Checked-out HEAD (${headSha}) does not match tag ${tag} (${tagSha}).`);
  return headSha;
}

function assertWorkflowOnlyDiff(baseSha, otherSha, label) {
  if (baseSha === otherSha) return;
  try {
    exec('git', ['cat-file', '-e', `${otherSha}^{commit}`], { stdio: 'pipe' });
  } catch {
    exec('git', ['fetch', '--no-tags', 'origin', otherSha], { stdio: 'pipe' });
  }
  exec('git', ['diff', '--exit-code', baseSha, otherSha, '--', '.', ':(exclude).github/workflows'], { stdio: 'inherit' });
  console.log(`Verified ${label} (${otherSha.slice(0, 7)}) has zero non-workflow changes vs ${baseSha.slice(0, 7)}.`);
}

async function verifyMetadata() {
  const tag = 'a' + pkg.releaseVersion;
  if (!parseTag(tag) || pkg.version !== pkg.releaseVersion) {
    throw Error(`package.json version (${pkg.version}) and releaseVersion (${pkg.releaseVersion}) must match.`);
  }
  const lock = JSON.parse(await fs.readFile('package-lock.json', 'utf8'));
  if (lock.version !== pkg.version || lock.packages?.['']?.version !== pkg.version) {
    throw Error('package-lock.json root versions do not match package.json.');
  }
  const cargoToml = await fs.readFile('tauri-preview/Cargo.toml', 'utf8');
  const cargoMatch = cargoToml.match(/^\[package\][\s\S]*?^version\s*=\s*"([^"]+)"/mu);
  if (!cargoMatch || cargoMatch[1] !== pkg.version) {
    throw Error(`tauri-preview/Cargo.toml version (${cargoMatch?.[1]}) does not match ${pkg.version}.`);
  }
  const tauriConf = JSON.parse(await fs.readFile('tauri-preview/tauri.conf.json', 'utf8'));
  const expectedTitle = 'sonac launcher · a' + pkg.releaseVersion;
  if (tauriConf.version !== pkg.version || tauriConf.app?.windows?.[0]?.title !== expectedTitle) {
    throw Error(`tauri.conf.json version/title must be ${pkg.version} / "${expectedTitle}".`);
  }
  const notesPath = path.join('docs', 'releases', `${tag}.md`);
  const notes = (await fs.readFile(notesPath, 'utf8').catch(() => '')).trim();
  if (!notes) throw Error(`Release notes file ${notesPath} is missing or empty.`);
  return { tag, expectedTitle, notesPath };
}

async function stagedConfigHash(target) {
  // Windows WiX staging embeds absolute paths on the runner, so hash the normalized
  // cross-platform identity fields rather than runner-local temp paths.
  const baseConfig = JSON.parse(await fs.readFile('tauri-preview/tauri.conf.json', 'utf8'));
  const upgradeConfig = JSON.parse(await fs.readFile('tauri-preview/tauri.upgrade.conf.json', 'utf8'));
  const normalized = {
    target,
    version: pkg.version,
    releaseVersion: pkg.releaseVersion,
    identifier: upgradeConfig.identifier,
    productName: upgradeConfig.productName,
    mainBinaryName: target === 'linux-x64' ? 'sonac-launcher' : upgradeConfig.mainBinaryName,
    windowTitle: 'sonac launcher · a' + pkg.releaseVersion,
    upgradeCode: upgradeConfig.bundle?.windows?.wix?.upgradeCode || null,
    csp: baseConfig.app?.security?.csp || null
  };
  return sha256Text(JSON.stringify(normalized));
}

function releaseAssetPaths() {
  const result = [];
  for (const target of TARGETS) {
    result.push(path.join('dist', installerName(pkg.releaseVersion, target)));
    result.push(path.join('dist', `latest-${target}.json`));
  }
  return result;
}

async function prepareBundle(target, { signManifest }) {
  const privateKey = signManifest ? key() : null;
  const { expectedTitle } = await verifyMetadata();
  const buildCfgRaw = await fs.readFile('tauri-preview/tauri.upgrade.build.json', 'utf8');
  const config = {
    ...JSON.parse(await fs.readFile('tauri-preview/tauri.conf.json', 'utf8')),
    ...JSON.parse(buildCfgRaw)
  };
  if (config.identifier !== 'kr.sonac.launcher' || config.version !== pkg.version || pkg.releaseVersion !== pkg.version) {
    throw Error('Upgrade identity/version mismatch.');
  }
  if (config.app?.windows?.[0]?.title !== expectedTitle) throw Error('Window title version mismatch.');
  const extension = EXTENSIONS[target];
  if (!extension) throw Error('Unsupported target.');
  const bundles = (await files('tauri-preview/target')).filter(file =>
    file.endsWith(extension) &&
    file.includes(`${path.sep}bundle${path.sep}`) &&
    path.basename(file).includes('_' + pkg.version + '_') &&
    !path.basename(file).toLowerCase().includes('preview'));
  if (bundles.length !== 1) throw Error('Expected exactly one ' + extension + ' bundle, found ' + bundles.length);
  const source = path.resolve(bundles[0]);

  if (target === 'mac-arm64') {
    const mount = await fs.mkdtemp(path.join(os.tmpdir(), 'sonac-rust-dmg-'));
    let attached = false;
    try {
      exec('hdiutil', ['attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mount, source], { stdio: 'pipe' });
      attached = true;
      const app = path.join(mount, config.productName + '.app');
      for (const field of ['CFBundleVersion', 'CFBundleShortVersionString']) {
        if (exec('plutil', ['-extract', field, 'raw', '-o', '-', path.join(app, 'Contents/Info.plist')], { encoding: 'utf8' }).trim() !== pkg.version) {
          throw Error('Mac ' + field + ' mismatch.');
        }
      }
      const id = exec('plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', path.join(app, 'Contents/Info.plist')], { encoding: 'utf8' }).trim();
      if (id !== config.identifier) throw Error('Mac upgrade identity mismatch.');
      const binary = exec('plutil', ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', path.join(app, 'Contents/Info.plist')], { encoding: 'utf8' }).trim();
      if (exec('lipo', ['-archs', path.join(app, 'Contents/MacOS', binary)], { encoding: 'utf8' }).trim() !== 'arm64') {
        throw Error('Mac must be Apple Silicon only.');
      }
      exec('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'pipe' });
    } finally {
      if (attached) exec('hdiutil', ['detach', mount], { stdio: 'pipe' });
      await fs.rm(mount, { recursive: true, force: true });
    }
  } else if (target === 'win-x64') {
    const properties = JSON.parse(exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', 'scripts/verify-rust-msi.ps1'],
      { encoding: 'utf8', env: { ...process.env, SONAC_INSTALLER_FILE: source } }));
    if (properties.ProductVersion !== pkg.version || properties.ProductName !== config.productName) {
      throw Error('MSI version/name mismatch.');
    }
    if (properties.UpgradeCode?.replace(/[{}]/gu, '').toUpperCase() !== '7C25AAD1-DC1E-585F-A96E-895F79498345') {
      throw Error('MSI must match the existing Electron upgrade family.');
    }
    const binary = await fs.readFile('tauri-preview/target/x86_64-pc-windows-msvc/release/sonac launcher.exe');
    if (binary.readUInt16LE(binary.readUInt32LE(0x3c) + 4) !== 0x8664) throw Error('Windows binary must be x64.');
  } else {
    if (exec('dpkg-deb', ['-f', source, 'Version'], { encoding: 'utf8' }).trim() !== pkg.version ||
        exec('dpkg-deb', ['-f', source, 'Architecture'], { encoding: 'utf8' }).trim() !== 'amd64') {
      throw Error('DEB version/architecture mismatch.');
    }
    if (exec('dpkg-deb', ['-f', source, 'Package'], { encoding: 'utf8' }).trim() !== 'sonac-launcher') {
      throw Error('DEB must preserve the existing package name.');
    }
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'sonac-rust-deb-'));
    try {
      exec('dpkg-deb', ['-x', source, directory]);
      const binaryPath = (await files(directory)).find(file => path.basename(file) === 'sonac-launcher');
      if (!binaryPath) throw Error('DEB executable is missing.');
      const binary = await fs.readFile(binaryPath);
      if (binary.subarray(0, 4).toString('hex') !== '7f454c46' || binary.readUInt16LE(18) !== 62) {
        throw Error('DEB executable must be x64.');
      }
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  }

  await fs.mkdir('dist', { recursive: true });
  const filename = installerName(pkg.releaseVersion, target);
  const destination = path.join('dist', filename);
  await fs.copyFile(source, destination);
  const size = (await fs.stat(destination)).size;
  const installerHash = await sha256(destination);
  let manifestSha = null;
  if (privateKey) {
    const record = { version: pkg.releaseVersion, target, filename, size, sha256: installerHash, channel: 'a' };
    record.signature = sign(null, manifestBytes(record), privateKey).toString('base64');
    readManifest(record, target, publicKey);
    const manifestPath = path.join('dist', `latest-${target}.json`);
    await fs.writeFile(manifestPath, JSON.stringify(record, null, 2) + '\n');
    manifestSha = await sha256(manifestPath);
  }
  const provenance = {
    sourceSha: gitHead(),
    target,
    buildHost: signManifest ? 'github-actions' : `local-${target}`,
    version: pkg.version,
    releaseVersion: pkg.releaseVersion,
    channel: 'a',
    identifier: config.identifier,
    windowTitle: expectedTitle,
    configSha256: await stagedConfigHash(target),
    installerFilename: filename,
    installerSize: size,
    installerSha256: installerHash,
    manifestSha256: manifestSha,
    smokeVerified: false
  };
  await fs.writeFile(path.join('dist', `provenance-${target}.json`), JSON.stringify(provenance, null, 2) + '\n');
  console.log(`Verified ${target}: ${pkg.version}, installer identity, architecture, ${privateKey ? 'existing-key signature, ' : 'unsigned (local), '}SHA-256=${installerHash}`);
}

const [mode, target, extra] = process.argv.slice(2);

if (mode === 'verify-key') {
  key();
  console.log('Existing signing key matches the published public key.');
} else if (mode === 'verify-common') {
  const { tag, expectedTitle } = await verifyMetadata();
  if (process.env.SONAC_UPDATE_KEY) key();
  console.log(`Verified common metadata for ${tag} ("${expectedTitle}")${process.env.SONAC_UPDATE_KEY ? ' and signing key' : ''}.`);
} else if (mode === 'prepare') {
  await prepareBundle(target, { signManifest: true });
} else if (mode === 'prepare-unsigned') {
  await prepareBundle(target, { signManifest: false });
} else if (mode === 'mark-verified') {
  if (!EXTENSIONS[target]) throw Error('Unsupported target.');
  const provPath = path.join('dist', `provenance-${target}.json`);
  const provenance = JSON.parse(await fs.readFile(provPath, 'utf8'));
  const installerPath = path.join('dist', provenance.installerFilename);
  if (await sha256(installerPath) !== provenance.installerSha256) {
    throw Error(`Installer bytes changed during smoke verification for ${target}.`);
  }
  if (provenance.manifestSha256 !== null) {
    const manifestPath = path.join('dist', `latest-${target}.json`);
    if (await sha256(manifestPath) !== provenance.manifestSha256) {
      throw Error(`Manifest bytes changed during smoke verification for ${target}.`);
    }
  }
  provenance.smokeVerified = true;
  await fs.writeFile(provPath, JSON.stringify(provenance, null, 2) + '\n');
  console.log(`Recorded OS install/upgrade verification for ${target}.`);
} else if (mode === 'verify-local-mac') {
  if (process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch') {
    throw Error('Local Mac artifact signing is restricted to manual workflow_dispatch.');
  }
  const expectedSha = String(target || '').trim().toLowerCase();
  if (!/^[\da-f]{64}$/u.test(expectedSha)) {
    throw Error(`Invalid local_mac_sha256 checksum: ${expectedSha}`);
  }
  const privateKey = key();
  const { tag, expectedTitle } = await verifyMetadata();
  const headSha = verifyTagMatchesHead(tag);
  const releaseMeta = JSON.parse(exec('gh', ['release', 'view', tag, '--json', 'isDraft,assets'], { encoding: 'utf8' }));
  if (releaseMeta.isDraft !== true) {
    throw Error(`Refusing to sign local Mac artifact unless ${tag} is an authenticated Draft Release.`);
  }
  const expectedFilename = installerName(pkg.releaseVersion, 'mac-arm64');
  const assetNames = new Set((releaseMeta.assets || []).map(asset => asset.name));
  if (!assetNames.has(expectedFilename) || !assetNames.has('provenance-mac-arm64.json')) {
    throw Error(`Draft Release ${tag} must contain both ${expectedFilename} and provenance-mac-arm64.json.`);
  }
  await fs.mkdir('dist', { recursive: true });
  exec('gh', ['release', 'download', tag, '--pattern', expectedFilename, '--pattern', 'provenance-mac-arm64.json', '--dir', 'dist', '--clobber'], { stdio: 'inherit', timeout: 180000 });
  const dmgPath = path.join('dist', expectedFilename);
  const provPath = path.join('dist', 'provenance-mac-arm64.json');
  const actualSha = await sha256(dmgPath);
  const actualSize = (await fs.stat(dmgPath)).size;
  if (actualSha !== expectedSha) {
    throw Error(`Downloaded Draft DMG SHA-256 (${actualSha}) does not match expected local_mac_sha256 (${expectedSha}).`);
  }
  const provenance = JSON.parse(await fs.readFile(provPath, 'utf8'));
  const expectedCfgHash = await stagedConfigHash('mac-arm64');
  if (provenance.sourceSha !== headSha ||
      provenance.target !== 'mac-arm64' ||
      provenance.buildHost !== 'local-mac-arm64' ||
      provenance.version !== pkg.version ||
      provenance.releaseVersion !== pkg.releaseVersion ||
      provenance.channel !== 'a' ||
      provenance.identifier !== 'kr.sonac.launcher' ||
      provenance.windowTitle !== expectedTitle ||
      provenance.configSha256 !== expectedCfgHash ||
      provenance.installerFilename !== expectedFilename ||
      provenance.installerSize !== actualSize ||
      provenance.installerSha256 !== expectedSha ||
      provenance.smokeVerified !== true) {
    throw Error(`Local Mac provenance verification failed: ${JSON.stringify(provenance)}`);
  }
  const record = { version: pkg.releaseVersion, target: 'mac-arm64', filename: expectedFilename, size: actualSize, sha256: actualSha, channel: 'a' };
  record.signature = sign(null, manifestBytes(record), privateKey).toString('base64');
  readManifest(record, 'mac-arm64', publicKey);
  const manifestPath = path.join('dist', 'latest-mac-arm64.json');
  await fs.writeFile(manifestPath, JSON.stringify(record, null, 2) + '\n');
  provenance.manifestSha256 = await sha256(manifestPath);
  await fs.writeFile(provPath, JSON.stringify(provenance, null, 2) + '\n');
  console.log(`Verified local Mac DMG against expected SHA-256 and signed latest-mac-arm64.json on Actions.`);
} else if (mode === 'verify-reuse') {
  if (!EXTENSIONS[target]) throw Error('Unsupported target.');
  const runId = String(extra || '').trim();
  if (!/^\d+$/u.test(runId)) throw Error(`Invalid reuse run ID for ${target}: ${runId}`);
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) throw Error('GITHUB_REPOSITORY is required for verify-reuse.');
  const headSha = gitHead();
  const runInfo = JSON.parse(exec('gh', ['api', `repos/${repo}/actions/runs/${runId}`], { encoding: 'utf8' }));
  assertWorkflowOnlyDiff(headSha, runInfo.head_sha, `reused run ${runId} head_sha`);

  const jobsInfo = JSON.parse(exec('gh', ['api', `repos/${repo}/actions/runs/${runId}/jobs?filter=latest&per_page=100`], { encoding: 'utf8' }));
  const jobLabel = { 'win-x64': 'build-win', 'mac-arm64': 'build-mac', 'linux-x64': 'build-linux' }[target];
  const job = (jobsInfo.jobs || []).find(item => item.name.endsWith(jobLabel) || item.name.includes(target));
  if (!job || job.conclusion !== 'success') {
    throw Error(`Reused run ${runId} does not have a successful ${target} job.`);
  }
  const requiredStep = target === 'linux-x64' ? 'Verify Linux package install and launch' : 'Verify upgrade from the previous release';
  for (const stepName of ['Verify package and sign automatic update manifest', requiredStep, 'Record platform verification provenance']) {
    const step = (job.steps || []).find(item => item.name === stepName);
    if (!step || step.conclusion !== 'success') {
      throw Error(`Reused run ${runId} job ${job.name} did not complete required step "${stepName}".`);
    }
  }

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), `sonac-reuse-${target}-`));
  try {
    exec('gh', ['run', 'download', runId, '--repo', repo, '--name', `rust-upgrade-${target}`, '--dir', tempDir], { stdio: 'inherit' });
    await fs.mkdir('dist', { recursive: true });
    for (const name of await fs.readdir(tempDir)) {
      await fs.copyFile(path.join(tempDir, name), path.join('dist', name));
    }
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
  const provenance = JSON.parse(await fs.readFile(path.join('dist', `provenance-${target}.json`), 'utf8'));
  assertWorkflowOnlyDiff(headSha, provenance.sourceSha, `reused ${target} sourceSha`);
  console.log(`Verified and imported reused ${target} artifact from run ${runId} (source ${provenance.sourceSha.slice(0, 7)}).`);
} else if (mode === 'verify-all') {
  const { tag, expectedTitle } = await verifyMetadata();
  const headSha = verifyTagMatchesHead(tag);
  for (const item of TARGETS) {
    const manifestPath = path.join('dist', `latest-${item}.json`);
    const record = readManifest(JSON.parse(await fs.readFile(manifestPath, 'utf8')), item, publicKey);
    const installerPath = path.join('dist', record.filename);
    const actualSize = (await fs.stat(installerPath)).size;
    const actualSha = await sha256(installerPath);
    if (record.version !== pkg.releaseVersion || record.channel !== 'a' || record.size !== actualSize || record.sha256 !== actualSha) {
      throw Error('Release artifact mismatch: ' + item);
    }
    const provenance = JSON.parse(await fs.readFile(path.join('dist', `provenance-${item}.json`), 'utf8'));
    assertWorkflowOnlyDiff(headSha, provenance.sourceSha, `${item} provenance`);
    const expectedCfgHash = await stagedConfigHash(item);
    if (provenance.target !== item ||
        provenance.version !== pkg.version ||
        provenance.releaseVersion !== pkg.releaseVersion ||
        provenance.channel !== 'a' ||
        provenance.identifier !== 'kr.sonac.launcher' ||
        provenance.windowTitle !== expectedTitle ||
        provenance.configSha256 !== expectedCfgHash ||
        provenance.installerFilename !== record.filename ||
        provenance.installerSize !== actualSize ||
        provenance.installerSha256 !== actualSha ||
        provenance.manifestSha256 !== await sha256(manifestPath) ||
        provenance.smokeVerified !== true) {
      throw Error(`Provenance or required verification check failed for ${item}.`);
    }
    console.log(`Pre-publish verified ${item}: ${record.filename} (${actualSize} bytes, sha256=${actualSha}, smokeVerified=true)`);
  }
} else if (mode === 'publish-release') {
  const { tag, notesPath } = await verifyMetadata();
  verifyTagMatchesHead(tag);
  const assets = releaseAssetPaths();
  let existsAsDraft = false;
  try {
    const state = exec('gh', ['release', 'view', tag, '--json', 'isDraft', '--jq', '.isDraft'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    if (state !== 'true') throw Error(`Release ${tag} already exists and is not a draft.`);
    existsAsDraft = true;
  } catch (error) {
    if (String(error.message || '').includes('already exists')) throw error;
  }
  if (existsAsDraft) {
    try {
      exec('gh', ['release', 'delete-asset', tag, 'provenance-mac-arm64.json', '--yes'], { stdio: 'pipe' });
    } catch {
      // Ignore when Draft Release had no temporary provenance asset.
    }
    exec('gh', ['release', 'upload', tag, ...assets, '--clobber'], { stdio: 'inherit' });
    exec('gh', ['release', 'edit', tag, '--draft=false', '--prerelease=false', '--latest', '--title', tag, '--notes-file', notesPath], { stdio: 'inherit' });
  } else {
    exec('gh', ['release', 'create', tag, '--verify-tag', '--latest', '--title', tag, '--notes-file', notesPath, ...assets], { stdio: 'inherit' });
  }
  console.log(`Published release ${tag} with ${assets.length} verified assets.`);
} else if (mode === 'verify-published') {
  const { tag } = await verifyMetadata();
  const expectedNames = new Set(releaseAssetPaths().map(file => path.basename(file)));
  const release = JSON.parse(exec('gh', ['release', 'view', tag, '--json', 'tagName,name,isDraft,isPrerelease,url,assets'], { encoding: 'utf8' }));
  const latestTag = exec('gh', ['release', 'view', '--json', 'tagName', '--jq', '.tagName'], { encoding: 'utf8' }).trim();
  const isLatest = latestTag === tag;
  if (release.tagName !== tag || release.isDraft || release.isPrerelease || !isLatest) {
    throw Error(`Published release ${tag} state mismatch: ${JSON.stringify({ isDraft: release.isDraft, isPrerelease: release.isPrerelease, isLatest })}`);
  }
  const uploadedNames = new Set((release.assets || []).map(asset => asset.name));
  if (uploadedNames.size !== expectedNames.size || [...expectedNames].some(name => !uploadedNames.has(name))) {
    throw Error(`Published asset set mismatch: ${[...uploadedNames].join(', ')}`);
  }

  const downloadDir = await fs.mkdtemp(path.join(os.tmpdir(), `sonac-published-${tag}-`));
  const rows = [];
  try {
    exec('gh', ['release', 'download', tag, '--dir', downloadDir], { stdio: 'inherit', timeout: 180000 });
    for (const item of TARGETS) {
      const pubManifest = readManifest(JSON.parse(await fs.readFile(path.join(downloadDir, `latest-${item}.json`), 'utf8')), item, publicKey);
      const pubInstaller = path.join(downloadDir, pubManifest.filename);
      const pubSize = (await fs.stat(pubInstaller)).size;
      const pubSha = await sha256(pubInstaller);
      const localSha = await sha256(path.join('dist', pubManifest.filename));
      if (pubManifest.version !== pkg.releaseVersion || pubManifest.channel !== 'a' || pubSize !== pubManifest.size || pubSha !== pubManifest.sha256 || pubSha !== localSha) {
        throw Error(`Post-publish verification failed for ${item}.`);
      }
      rows.push(`| \`${item}\` | \`${pubManifest.filename}\` | ${pubSize} | \`${pubSha}\` | verified |`);
    }
  } finally {
    await fs.rm(downloadDir, { recursive: true, force: true });
  }

  const summary = [
    `## Release ${tag} Verified`,
    `- URL: ${release.url}`,
    `- Latest: ${isLatest}, Draft: ${release.isDraft}, Prerelease: ${release.isPrerelease}`,
    '',
    '| Target | Installer | Size (bytes) | SHA-256 | Existing Key Signature |',
    '| --- | --- | --- | --- | --- |',
    ...rows,
    ''
  ].join('\n');
  if (process.env.GITHUB_STEP_SUMMARY) {
    await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, summary + '\n');
  }
  console.log(summary);
} else {
  throw Error('Expected verify-key, verify-common, prepare TARGET, prepare-unsigned TARGET, mark-verified TARGET, verify-local-mac SHA256, verify-reuse TARGET RUN_ID, verify-all, publish-release, or verify-published.');
}
