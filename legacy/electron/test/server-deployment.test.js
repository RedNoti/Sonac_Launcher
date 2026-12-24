'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { strToU8, zipSync } = require('fflate');
const undici = require('undici');
const { confirmRepositorySource, releaseAssets, downloadAsset, extractZip, pythonLaunchSpec, launchSpec,
  deploymentEnvironment, startProcess, stopProcess } = require('../src/server/server-deployment');

test('Python entry points select Python 3 and fall back to the Windows launcher without a shell', async () => {
  const attempts = [];
  const run = async (command, args, options) => {
    attempts.push([command, args]);
    assert.equal(options.windowsHide, true);
    assert.equal(options.cwd, '/release');
    if (command === 'python') return { stdout: 'Python 2.7.18\n', stderr: '' };
    if (command === 'py') return { stdout: '', stderr: 'Python 3.13.0\n' };
    return { stdout: 'Python 3.12.0\n', stderr: '' };
  };
  assert.deepEqual(await pythonLaunchSpec('/release', 'win32', run), {
    cwd: '/release', command: 'py', args: ['-3', '-u', 'main.py']
  });
  assert.deepEqual(attempts, [['python', ['--version']], ['py', ['-3', '--version']]]);
  assert.deepEqual(await pythonLaunchSpec('/release', 'darwin', run), {
    cwd: '/release', command: 'python3', args: ['-u', 'main.py']
  });
  await assert.rejects(pythonLaunchSpec('/release', 'win32', async () => {
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  }), /main\.py.*Python 3.*PATH/u);
});

test('a Python ZIP with a containing folder starts main.py, reads local configuration and stops', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sonac-python-deploy-'));
  const stage = path.join(root, 'release');
  const data = path.join(root, 'data');
  const runtime = { log: '' };
  t.after(async () => {
    await stopProcess(runtime);
    await fs.rm(root, { recursive: true, force: true });
  });
  await fs.mkdir(data);
  await fs.writeFile(path.join(data, '.env'), 'PORT=9876\n');
  await extractZip(zipSync({
    'my-project/.env': strToU8('DB_PORT=13306\nSSL_CERTFILE=ssl/cert.pem\n'),
    'my-project/ssl/cert.pem': strToU8('fixture certificate'),
    'my-project/main.py': strToU8(
      'import os, time\nfrom pathlib import Path\nassert os.environ["DB_PORT"] == "13306"\nassert Path(os.environ["SSL_CERTFILE"]).read_text() == "fixture certificate"\nprint("python-main PORT=" + os.environ["PORT"])\nwhile True:\n    time.sleep(1)\n'
    )
  }), stage, new AbortController().signal);
  let spec;
  try { spec = await launchSpec(stage); }
  catch (error) {
    if (error.message.includes('main.py를 찾았지만 Python 3')) return t.skip('Python 3 is not installed on this test host');
    throw error;
  }
  assert.equal(spec.cwd, path.join(stage, 'my-project'));
  assert.deepEqual(spec.args.slice(-2), ['-u', 'main.py']);
  await startProcess(spec, data, runtime, () => {});
  assert.match(runtime.log, /python-main PORT=9876/u);
  await stopProcess(runtime);
  assert.equal(runtime.child, null);
});

test('an explicit start script keeps precedence over an accompanying main.py', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sonac-deploy-script-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const script = process.platform === 'win32' ? 'start.cmd' : 'start.sh';
  await fs.writeFile(path.join(root, script), 'custom launch');
  await fs.writeFile(path.join(root, 'main.py'), 'custom entry');
  const spec = await launchSpec(root);
  assert.equal(spec.args.at(-1), script);
});

test('normal server environment settings survive launch without a separate data-folder env file', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sonac-server-env-'));
  const runtime = { log: '' };
  t.after(async () => {
    await stopProcess(runtime);
    await fs.rm(root, { recursive: true, force: true });
  });
  const settings = {
    DB_PORT: '13306', DB_HOST: 'example.test', JWT_SECRET_KEY: 'test-only-secret',
    CUSTOM_SERVER_SETTING: 'kept', SONAC_RELEASE_GITHUB_TOKEN: 'launcher-only',
    ELECTRON_RUN_AS_NODE: '1', CODEX_INTERNAL_TEST: 'tool-only'
  };
  const previous = Object.fromEntries(Object.keys(settings).map(name => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  Object.assign(process.env, settings);
  const entry = path.join(root, 'server.cjs');
  await fs.writeFile(entry, `
    const assert = require('node:assert/strict');
    assert.equal(process.env.DB_PORT, '13306');
    assert.equal(process.env.DB_HOST, 'example.test');
    assert.equal(process.env.JWT_SECRET_KEY, 'test-only-secret');
    assert.equal(process.env.CUSTOM_SERVER_SETTING, 'kept');
    assert.equal(process.env.SONAC_RELEASE_GITHUB_TOKEN, undefined);
    assert.equal(process.env.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(process.env.CODEX_INTERNAL_TEST, undefined);
    assert.equal(process.env.SONAC_DATA_DIR, ${JSON.stringify(root)});
    console.log('inherited configuration OK');
    setInterval(() => {}, 1000);
  `);
  await startProcess({ cwd: root, command: process.execPath, args: [entry] }, root, runtime, () => {});
  assert.match(runtime.log, /inherited configuration OK/u);
});

test('a tagged GitHub ZIP can be downloaded, extracted, launched with local configuration and stopped', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sonac-deploy-test-'));
  const stage = path.join(root, 'release');
  const data = path.join(root, 'data');
  const runtime = { log: '' };
  t.after(async () => {
    await stopProcess(runtime);
    await fs.rm(root, { recursive: true, force: true });
  });
  await fs.mkdir(data);
  await fs.writeFile(path.join(data, '.env'), 'PORT=9876\n');
  await fs.writeFile(path.join(data, 'firebase-token.cjs'), 'module.exports = "local";');
  const archive = zipSync({
    'app/server.cjs': strToU8("console.log('bundled=' + require('./firebase-token.cjs')); console.log('PORT=' + process.env.PORT); console.error('stderr'); setInterval(() => {}, 1000);"),
    'app/.env': strToU8('PORT=1234\n'),
    'app/firebase-token.cjs': strToU8('module.exports = "bundled";')
  });
  const digest = 'sha256:' + createHash('sha256').update(archive).digest('hex');
  const token = 'example-private-release-token';
  t.mock.method(undici, 'fetch', async (url, { headers, redirect }) => {
    if (url.pathname === '/repos/demo/project/releases/tags/a1.0.0') {
      assert.equal(headers.Authorization, 'Bearer ' + token);
      return Response.json({ tag_name: 'a1.0.0', assets: [
        { id: 1, name: 'server.zip', state: 'uploaded', size: archive.length, digest },
        { id: 2, name: 'server.tar.gz', state: 'uploaded' }
      ] });
    }
    if (url.pathname === '/repos/demo/project/releases/assets/1') {
      assert.equal(headers.Authorization, 'Bearer ' + token);
      assert.equal(headers.Accept, 'application/octet-stream');
      assert.equal(redirect, 'manual');
      return Response.redirect('https://release-assets.githubusercontent.com/test', 302);
    }
    assert.equal(url.origin, 'https://release-assets.githubusercontent.com');
    assert.equal(headers.Authorization, undefined);
    return new Response(archive);
  });
  const signal = new AbortController().signal;
  const assets = await releaseAssets('https://github.com/demo/project/releases/tag/a1.0.0', signal, token);
  assert.deepEqual(assets.map(item => item.name), ['server.zip']);
  await assert.rejects(downloadAsset({ ...assets[0], digest: 'sha256:bad' }, signal, token), /검증/u);
  const bytes = await downloadAsset(assets[0], signal, token);
  await extractZip(bytes, stage, signal);
  assert.equal(await fs.readFile(path.join(stage, 'app', 'firebase-token.cjs'), 'utf8'), 'module.exports = "bundled";');
  const spec = await launchSpec(stage);
  assert.equal(spec.cwd, path.join(stage, 'app'));
  await startProcess(spec, data, runtime, () => {});
  assert.match(runtime.log, /bundled=bundled/u);
  assert.match(runtime.log, /PORT=9876/u);
  assert.match(runtime.log, /stderr/u);
  assert.equal(await fs.readFile(path.join(spec.cwd, '.env'), 'utf8'), 'PORT=1234\n');
  assert.equal(await fs.readFile(path.join(data, '.env'), 'utf8'), 'PORT=9876\n');
  assert.equal(await fs.readFile(path.join(data, 'firebase-token.cjs'), 'utf8'), 'module.exports = "local";');
  await stopProcess(runtime);
  assert.equal(runtime.child, null);
});

test('a release list includes newer prerelease ZIPs and a latest URL retains the stable lookup', async t => {
  const published = (tag, day, assetId) => ({
    tag_name: tag, published_at: day, assets: [{ id: assetId, state: 'uploaded', name: 'relay.zip' }]
  });
  const stable = published('a1.1.0', '2026-11-15', 1);
  const preview = { ...published('a1.2.0', '2026-11-16', 2), prerelease: true };
  const draft = { ...published('a1.3.0', '2026-11-17', 3), draft: true };
  const requests = [];
  t.mock.method(undici, 'fetch', async (url, options) => {
    assert.equal(options.cache, 'no-store');
    requests.push(url.pathname + url.search);
    return Response.json(url.pathname.endsWith('/latest') ? stable : [stable, draft, preview]);
  });
  const source = 'https://github.com/demo/project/releases';
  const signal = new AbortController().signal;
  assert.deepEqual((await releaseAssets(source, signal, '')).map(asset => asset.tag), ['a1.2.0', 'a1.1.0']);
  assert.deepEqual((await releaseAssets(source + '/latest', signal, '')).map(asset => asset.tag), ['a1.1.0']);
  assert.deepEqual(requests, ['/repos/demo/project/releases?per_page=30', '/repos/demo/project/releases/latest']);
});

test('ZIP extraction rejects traversal and portable filename collisions before writing files', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sonac-deploy-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const contents = strToU8('not written');
  await assert.rejects(extractZip(zipSync({ '../outside.txt': contents }), root, signal), /파일 경로/u);
  await assert.rejects(extractZip(zipSync({ 'Server.js': contents, 'server.js': contents }), root, signal), /중복/u);
  await assert.rejects(extractZip(zipSync({ 'nul.txt': contents }), root, signal), /파일 경로/u);
  assert.deepEqual(await fs.readdir(root), []);
});

test('redeploying extracts new bytes for same-named files in the new release directory', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sonac-redeploy-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const previous = path.join(root, 'previous');
  const next = path.join(root, 'next');
  const signal = new AbortController().signal;
  await extractZip(zipSync({ 'server.cjs': strToU8('old'), 'obsolete.txt': strToU8('old only') }), previous, signal);
  await extractZip(zipSync({ 'server.cjs': strToU8('new'), 'firebase-token.cjs': strToU8('new module') }), next, signal);
  assert.equal(await fs.readFile(path.join(next, 'server.cjs'), 'utf8'), 'new');
  assert.equal(await fs.readFile(path.join(next, 'firebase-token.cjs'), 'utf8'), 'new module');
  assert.equal(await fs.readFile(path.join(previous, 'server.cjs'), 'utf8'), 'old');
  await assert.rejects(fs.access(path.join(next, 'obsolete.txt')), { code: 'ENOENT' });
});

test('NAS ZIP extraction preserves empty folders and refuses conflicting parent paths', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sonac-extract-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const options = { preserveDirectories: true };
  const conflicting = zipSync({ 'Album/a.txt': strToU8('a'), 'album/b.txt': strToU8('b') });
  await assert.rejects(extractZip(conflicting, root, signal, options), /충돌/u);
  assert.deepEqual(await fs.readdir(root), []);

  const valid = zipSync({ 'Album/Empty/': new Uint8Array(), 'Album/a.txt': strToU8('a') });
  await extractZip(valid, root, signal, options);
  assert.deepEqual(await fs.readdir(path.join(root, 'Album', 'Empty')), []);
  assert.equal(await fs.readFile(path.join(root, 'Album', 'a.txt'), 'utf8'), 'a');
});

test('bundled env files load before explicit local overrides and resolve SSL files relative to their configuration', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sonac-bundled-env-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'release', 'app');
  const data = path.join(root, 'data');
  await fs.mkdir(path.join(cwd, 'ssl'), { recursive: true });
  await fs.mkdir(path.join(data, 'tls'), { recursive: true });
  await fs.writeFile(path.join(cwd, '.env.local'), 'DB_PORT=1001\nLOCAL_ONLY=retained\n');
  await fs.writeFile(path.join(cwd, '.env'), 'DB_PORT=1002\nSSL_CERTFILE=ssl/cert.pem\nSSL_KEYFILE=ssl/key.pem\n');
  await fs.writeFile(path.join(data, '.env'), 'DB_PORT=1003\nSSL_CA_CERTFILE=tls/ca.pem\n');
  for (const name of ['cert.pem', 'key.pem']) await fs.writeFile(path.join(cwd, 'ssl', name), 'fixture');
  await fs.writeFile(path.join(data, 'tls', 'ca.pem'), 'fixture');
  const env = await deploymentEnvironment(cwd, path.join(root, 'release'), data, { DB_PORT: '1000' });
  assert.equal(env.DB_PORT, '1003');
  assert.equal(env.LOCAL_ONLY, 'retained');
  assert.equal(env.SSL_CERTFILE, path.join(cwd, 'ssl', 'cert.pem'));
  assert.equal(env.SSL_KEYFILE, path.join(cwd, 'ssl', 'key.pem'));
  assert.equal(env.SSL_CA_CERTFILE, path.join(data, 'tls', 'ca.pem'));
  assert.equal(await fs.readFile(path.join(cwd, '.env.local'), 'utf8'), 'DB_PORT=1001\nLOCAL_ONLY=retained\n');
});

test('SSL lookup relocates a unique bundled certificate but rejects missing or ambiguous files', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sonac-ssl-path-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const data = path.join(root, 'data');
  const cwd = path.join(root, 'release');
  await fs.mkdir(data);
  await fs.mkdir(path.join(cwd, 'certificates'), { recursive: true });
  await fs.writeFile(path.join(cwd, '.env'), 'SSL_CERTFILE=ssl/cert.pem\nPRIVATE_SETTING=not-for-logs\n');
  await assert.rejects(deploymentEnvironment(cwd, cwd, data, {}), error => {
    assert.match(error.message, /SSL_CERTFILE.*ssl\/cert.pem/u);
    assert(!error.message.includes('not-for-logs'));
    return true;
  });
  await fs.writeFile(path.join(cwd, 'certificates', 'cert.pem'), 'fixture');
  assert.equal((await deploymentEnvironment(cwd, cwd, data, {})).SSL_CERTFILE, path.join(cwd, 'certificates', 'cert.pem'));
  await fs.writeFile(path.join(cwd, '.env'), 'SSL_CERTFILE=C:\\old-server\\ssl\\cert.pem\n');
  assert.equal((await deploymentEnvironment(cwd, cwd, data, {})).SSL_CERTFILE, path.join(cwd, 'certificates', 'cert.pem'));
  await fs.mkdir(path.join(cwd, 'other'));
  await fs.writeFile(path.join(cwd, 'other', 'cert.pem'), 'different fixture');
  await assert.rejects(deploymentEnvironment(cwd, cwd, data, {}), /SSL_CERTFILE.*여러 개/u);
});

test('repository visibility is checked with authentication and public deployments always require explicit confirmation', async t => {
  const { confirmOperation } = require('../src/nas/file-confirmations');
  let info = { private: true };
  let prompts = 0;
  t.mock.method(undici, 'fetch', async (url, options) => {
    assert.equal(url.href, 'https://api.github.com/repos/demo/project');
    assert.equal(options.headers.Authorization, 'Bearer fixture-token');
    return Response.json(info);
  });
  const source = 'https://github.com/demo/project/releases';
  const signal = new AbortController().signal;
  const ask = details => confirmOperation(details, {
    skipFileConfirmations: true,
    ask: async prompt => {
      prompts++;
      assert.equal(prompt.requiredConfirmation, true);
      assert.equal(prompt.allowSkipFileConfirmation, false);
      assert.match(prompt.message, /\.env.*SSL/u);
      return false;
    },
    remember: async () => assert.fail('Security warning must not save an opt-out')
  });
  assert.equal(await confirmRepositorySource(source, signal, 'fixture-token', ask), true);
  assert.equal(prompts, 0);
  info = { private: false };
  assert.equal(await confirmRepositorySource(source, signal, 'fixture-token', ask), false);
  assert.equal(await confirmRepositorySource(source, signal, 'fixture-token', ask), false);
  assert.equal(prompts, 2);
  assert.equal(await confirmRepositorySource(source, signal, 'fixture-token', async () => true), true);
  info = {};
  await assert.rejects(confirmRepositorySource(source, signal, 'fixture-token', ask), /공개 여부/u);
});

test('cancelling the public-project prompt keeps the current deployment running and never downloads or extracts', async () => {
  const vm = require('node:vm');
  const source = await fs.readFile(require.resolve('../src/main'), 'utf8');
  const activeChild = { pid: 123 };
  const previous = { version: 'previous', tag: 'v1' };
  const project = {
    session: { abort: new AbortController() }, file: { url: 'https://github.com/demo/project/releases', deployment: previous },
    runtime: { child: activeChild, phase: 'downloading', log: '' }, root: '/unused', data: '/unused-data'
  };
  let prompted = false;
  const context = vm.createContext({
    path, randomUUID: () => 'new-version', serverGitHubToken: async () => 'fixture',
    releaseFileUrl: url => url, showWindow() {},
    showPrompt: async details => { prompted = true; assert.equal(details.requiredConfirmation, true); return false; },
    deployment: {
      confirmRepositorySource: async (_, __, ___, ask) => ask({ requiredConfirmation: true }),
      appendLog: (runtime, message) => { runtime.log += message; },
      releaseAssets: () => assert.fail('Cancelled deployment must not fetch assets'),
      stopProcess: () => assert.fail('Cancelled deployment must not stop the existing process')
    }
  });
  vm.runInContext(source.slice(source.indexOf('async function deployRelease('), source.indexOf('function monitoringSettings(')), context);
  await context.deployRelease(project, 1);
  assert.equal(prompted, true);
  assert.equal(project.runtime.child, activeChild);
  assert.equal(project.runtime.phase, 'running');
  assert.equal(project.file.deployment, previous);
});
