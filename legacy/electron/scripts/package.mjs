import { spawnSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { createReadStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import * as asar from '@electron/asar';
import { flipFuses, FuseVersion, FuseV1Options } from '@electron/fuses';
import { writeInstallerUI } from './windows-installer-ui.mjs';
import { writeExecutableIcon, writeMsiSource, writeShortcutProperties, writeUninstallAction } from './windows-msi.mjs';
import { macSigningConfiguration, signMacBundle, notarizeMacImage } from './mac-sign.mjs';
import { createMacImage } from '../../../scripts/mac-dmg.mjs';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('..', import.meta.url));
const manifest = require('../package.json');
const electronVersion = require('electron/package.json').version;
const checksums = require('electron/checksums.json');
const { compareVersions, manifestBytes, sha256, releaseChannels, releaseVersion } = require('../src/updates/update-manifest');
const [target, requestedArch] = process.argv.slice(2);
const arch = requestedArch || (target === 'win' ? 'x64' : process.arch);
const appName = manifest.productName;
const appId = 'kr.sonac.launcher';
const version = manifest.releaseVersion ?? manifest.version;

if (!['mac', 'win', 'linux'].includes(target) || !['arm64', 'x64'].includes(arch) ||
    (['win', 'linux'].includes(target) && arch !== 'x64') || (target === 'mac' && process.platform !== 'darwin')) {
  throw new Error('사용법: node scripts/package.mjs mac [arm64|x64] 또는 win [x64]');
}

const dist = path.join(root, 'dist');
const work = await fs.mkdtemp(path.join(os.tmpdir(), 'sonac-package-'));
const installerPrefix = manifest.name + '-';
const installerSuffix = target === 'mac' ? '-mac-' + arch + '.dmg' : target === 'linux' ? '-linux-x64.deb' : '-win-x64.msi';
const installerName = installerPrefix + version + installerSuffix;
const versionFromFilename = filename => filename.slice(installerPrefix.length, -installerSuffix.length);
const isRelease = releaseVersion.test(version);
const updateTarget = target === 'mac' && arch !== 'arm64' ? null : target + '-' + arch;
const updateChannel = process.env.SONAC_RELEASE_CHANNEL ?? 'R';
if (!releaseChannels.includes(updateChannel)) throw new Error('배포 채널은 a, b, R 중 하나여야 합니다.');
const fuses = {
  version: FuseVersion.V1,
  [FuseV1Options.RunAsNode]: false,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
  [FuseV1Options.EnableNodeCliInspectArguments]: false,
  [FuseV1Options.OnlyLoadAppFromAsar]: true
};

function command(executable, args, opts = {}) {
  const result = spawnSync(executable, args, { stdio: 'inherit', encoding: 'utf8', ...opts });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(executable + ' failed (' + result.status + ')');
  return result.stdout?.trim();
}

async function electronZip() {
  const platform = target === 'mac' ? 'darwin' : target === 'linux' ? 'linux' : 'win32';
  const name = ['electron', 'v' + electronVersion, platform, arch].join('-') + '.zip';
  let filename = process.env.SONAC_ELECTRON_ZIP;
  if (!filename) {
    filename = path.join(work, name);
    command('curl', ['-fL', '--retry', '2', '-o', filename,
      'https://github.com/electron/electron/releases/download/v' + electronVersion + '/' + name]);
  }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  if (hash.digest('hex') !== checksums[name]) throw new Error('Electron 런타임 SHA-256 검증에 실패했습니다.');
  return path.resolve(filename);
}

async function releaseKey() {
  const filename = path.join(root, '.sonac-update-key.pem');
  try {
    return createPrivateKey(await fs.readFile(filename));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const { privateKey } = generateKeyPairSync('ed25519');
  const directory = await fs.mkdtemp(path.join(root, '.sonac-key-'));
  try {
    const candidate = path.join(directory, 'key.pem');
    await fs.writeFile(candidate, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
    await fs.link(candidate, filename).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    return createPrivateKey(await fs.readFile(filename));
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

async function publicFirebaseConfig() {
  const filename = path.join(root, 'firebase-config.cjs');
  try {
    await fs.access(filename);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  const config = require(filename).firebaseConfig;
  if (!config?.apiKey) return undefined;
  return {
    apiKey: config.apiKey,
    authDomain: config.authDomain,
    projectId: config.projectId,
    appId: config.appId
  };
}

// Preserve npm's nested dependency layout for the mail clients and MIME parser.
async function stageMailDependencies(source) {
  const copied = new Set();
  async function copy(name, parent = root, optional = false) {
    let directory = parent;
    let packageDirectory;
    while (true) {
      const candidate = path.join(directory, 'node_modules', name);
      try { await fs.access(path.join(candidate, 'package.json')); packageDirectory = candidate; break; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      const next = path.dirname(directory);
      if (next === directory) break;
      directory = next;
    }
    if (!packageDirectory) {
      if (optional) return;
      throw new Error('메일 의존성을 찾을 수 없습니다: ' + name);
    }
    if (copied.has(packageDirectory)) return;
    copied.add(packageDirectory);
    const relative = path.relative(root, packageDirectory);
    if (!relative.startsWith('node_modules' + path.sep)) throw new Error('외부 메일 의존성 경로: ' + name);
    await fs.cp(packageDirectory, path.join(source, relative), { recursive: true });
    const config = JSON.parse(await fs.readFile(path.join(packageDirectory, 'package.json'), 'utf8'));
    for (const dependency of Object.keys(config.dependencies || {})) await copy(dependency, packageDirectory);
    for (const dependency of Object.keys(config.optionalDependencies || {})) await copy(dependency, packageDirectory, true);
  }
  for (const name of ['imapflow', 'mailparser', 'nodemailer']) await copy(name);
}

async function applicationArchive(key, updateRepository) {
  const source = path.join(work, 'source');
  await fs.mkdir(path.join(source, 'node_modules'), { recursive: true });
  await fs.cp(path.join(root, 'src'), path.join(source, 'src'), { recursive: true });
  await fs.cp(path.resolve(root, '../../src/ui'), path.join(source, 'src/ui'), { recursive: true });
  await fs.rm(path.join(source, 'src', 'ui', 'assets', 'app.ico'));
  for (const name of ['saxes', 'xmlchars', 'undici', '@firebase/app', '@firebase/auth',
    '@firebase/component', '@firebase/logger', '@firebase/util', 'idb', 'tslib',
    'music-metadata', '@borewit/text-codec', '@tokenizer/token', '@tokenizer/inflate', 'content-type',
    'cfb', 'adler-32', 'crc-32', 'debug', 'ms', 'file-type', 'strtok3', 'token-types', 'ieee754', 'uint8array-extras', 'media-typer', 'win-guid']) {
    await fs.cp(path.join(root, 'node_modules', name), path.join(source, 'node_modules', name), { recursive: true });
  }
  await stageMailDependencies(source);
  const vendor = path.join(source, 'node_modules');
  await fs.mkdir(path.join(vendor, 'firebase'), { recursive: true });
  for (const name of ['package.json', 'app', 'auth']) {
    await fs.cp(path.join(root, 'node_modules', 'firebase', name), path.join(vendor, 'firebase', name), { recursive: true });
  }
  const pdfTarget = path.join(vendor, 'pdfjs-dist');
  await fs.mkdir(path.join(pdfTarget, 'build'), { recursive: true });
  for (const filename of ['LICENSE', 'build/pdf.min.mjs', 'build/pdf.worker.min.mjs']) {
    await fs.copyFile(path.join(root, 'node_modules', 'pdfjs-dist', filename), path.join(pdfTarget, filename));
  }
  for (const directory of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
    await fs.cp(path.join(root, 'node_modules', 'pdfjs-dist', directory), path.join(pdfTarget, directory), { recursive: true });
  }
  for (const [name, files] of [
    ['fflate', ['LICENSE', 'package.json', 'lib/browser.cjs', 'lib/node.cjs', 'esm/browser.js']],
    ['@xterm/xterm', ['LICENSE', 'lib/xterm.mjs', 'css/xterm.css']],
    ['@xterm/addon-fit', ['LICENSE', 'lib/addon-fit.mjs']]
  ]) {
    for (const filename of files) {
      const destination = path.join(vendor, name, filename);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.copyFile(path.join(root, 'node_modules', name, filename), destination);
    }
  }
  await fs.writeFile(path.join(source, 'package.json'), JSON.stringify({
    name: manifest.name, productName: appName, version: manifest.version, releaseVersion: version,
    main: manifest.main, updateRepository, updateChannel,
    firebaseConfig: await publicFirebaseConfig(),
    updatePublicKey: key ? createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64') : undefined
  }));
  const filename = path.join(work, 'app.asar');
  await asar.createPackage(source, filename);
  return filename;
}

function plist(file, key, value) {
  command('/usr/bin/plutil', ['-replace', key, '-string', value, file]);
}

async function stageTerminal(resources) {
  const source = path.join(root, 'node_modules', 'node-pty');
  const destination = path.join(resources, 'node_modules', 'node-pty');
  const platform = (target === 'mac' ? 'darwin-' : target === 'linux' ? 'linux-' : 'win32-') + arch;
  const native = path.join(destination, 'prebuilds', platform);
  await fs.mkdir(native, { recursive: true });
  for (const file of ['package.json', 'LICENSE', 'lib']) {
    await fs.cp(path.join(source, file), path.join(destination, file), { recursive: true });
  }
  await fs.cp(target === 'linux' ? path.join(source, 'build/Release') : path.join(source, 'prebuilds', platform), native, {
    recursive: true, filter: entry => !entry.endsWith('.pdb')
  });
  if (target === 'mac') {
    const helper = path.join(native, 'spawn-helper');
    await fs.chmod(helper, 0o755);
    for (const binary of [helper, path.join(native, 'pty.node')]) {
      command('/usr/bin/codesign', ['--force', '--sign', '-', binary]);
    }
  }
}

async function packageMac(extracted, archive, output) {
  const signing = macSigningConfiguration();
  const stage = path.join(work, 'image');
  await fs.mkdir(stage);
  const bundle = path.join(stage, appName + '.app');
  await fs.rename(path.join(extracted, 'Electron.app'), bundle);
  const contents = path.join(bundle, 'Contents');
  const resources = path.join(contents, 'Resources');
  const info = path.join(contents, 'Info.plist');
  plist(info, 'CFBundleIdentifier', appId);
  plist(info, 'CFBundleName', appName);
  plist(info, 'CFBundleDisplayName', appName);
  plist(info, 'CFBundleExecutable', appName);
  plist(info, 'CFBundleIconFile', 'SonacLauncher.icns');
  plist(info, 'CFBundleShortVersionString', manifest.version);
  plist(info, 'CFBundleVersion', manifest.version);
  await fs.rename(path.join(contents, 'MacOS', 'Electron'), path.join(contents, 'MacOS', appName));
  const frameworks = path.join(contents, 'Frameworks');
  for (const name of await fs.readdir(frameworks)) {
    if (!/^Electron Helper.*\.app$/u.test(name)) continue;
    const executable = name.slice(0, -4);
    const renamed = appName + executable.slice('Electron'.length);
    const helper = path.join(frameworks, name, 'Contents');
    const helperInfo = path.join(helper, 'Info.plist');
    const role = /\(([^)]+)\)/u.exec(name)?.[1].toLowerCase();
    plist(helperInfo, 'CFBundleIdentifier', appId + '.helper' + (role ? '.' + role : ''));
    plist(helperInfo, 'CFBundleExecutable', renamed);
    plist(helperInfo, 'CFBundleDisplayName', renamed);
    plist(helperInfo, 'CFBundleName', renamed);
    await fs.rename(path.join(helper, 'MacOS', executable), path.join(helper, 'MacOS', renamed));
    await fs.rename(path.join(frameworks, name), path.join(frameworks, renamed + '.app'));
  }
  await fs.copyFile(archive, path.join(resources, 'app.asar'));
  await stageTerminal(resources);
  await fs.rm(path.join(resources, 'default_app.asar'), { force: true });
  await fs.rm(path.join(resources, 'electron.icns'), { force: true });
  await fs.copyFile(path.join(root, '../../src/ui/assets/app.icns'), path.join(resources, 'SonacLauncher.icns'));
  await flipFuses(bundle, fuses);
  await signMacBundle(bundle, work, arch, signing, command);
  command('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle]);
  await fs.symlink('/Applications', path.join(stage, 'Applications'));
  await createMacImage({ stage, work, output, appName,
    background: path.join(root, 'assets', 'dmg-background.png'),
    icon: path.join(resources, 'SonacLauncher.icns'), command });
  notarizeMacImage(output, signing, command);
  command('/usr/bin/hdiutil', ['verify', output]);
}

async function packageLinux(extracted, archive, output) {
  const stage = path.join(work, 'deb');
  const app = path.join(stage, 'opt', 'sonac-launcher');
  await fs.mkdir(path.dirname(app), { recursive: true });
  await fs.rename(extracted, app);
  const resources = path.join(app, 'resources');
  await fs.copyFile(archive, path.join(resources, 'app.asar'));
  await fs.rm(path.join(resources, 'default_app.asar'), { force: true });
  await fs.writeFile(path.join(resources, 'sonac-release.txt'), updateChannel + version + '\n');
  await stageTerminal(resources);
  const executable = path.join(app, 'sonac-launcher');
  await fs.rename(path.join(app, 'electron'), executable);
  await fs.chmod(executable, 0o755);
  await fs.chmod(path.join(app, 'chrome-sandbox'), 0o4755);
  await flipFuses(executable, fuses);
  const applications = path.join(stage, 'usr/share/applications');
  const icons = path.join(stage, 'usr/share/icons/hicolor/256x256/apps');
  await fs.mkdir(applications, { recursive: true }); await fs.mkdir(icons, { recursive: true });
  await fs.copyFile(path.join(root, '../../src/ui/assets/app.png'), path.join(icons, 'sonac-launcher.png'));
  await fs.writeFile(path.join(applications, 'sonac-launcher.desktop'),
    '[Desktop Entry]\nType=Application\nName=sonac launcher\nExec=/opt/sonac-launcher/sonac-launcher %U\nIcon=sonac-launcher\nTerminal=false\nCategories=Utility;Network;\n');
  await fs.mkdir(path.join(stage, 'DEBIAN'));
  await fs.writeFile(path.join(stage, 'DEBIAN/control'),
    'Package: sonac-launcher\nVersion: ' + manifest.version + '\nArchitecture: amd64\nMaintainer: SONAC\nSection: utils\nPriority: optional\nDepends: libgtk-3-0, libnss3, libxss1, libasound2 | libasound2t64, libgbm1, libx11-xcb1, libsecret-1-0\nDescription: Sonac Launcher desktop application\n');
  command('dpkg-deb', ['--root-owner-group', '--build', stage, output]);
}

async function packageWindows(extracted, archive, output) {
  const resources = path.join(extracted, 'resources');
  await fs.copyFile(archive, path.join(resources, 'app.asar'));
  await fs.copyFile(path.join(root,'scripts','windows-shortcut.ps1'),path.join(resources,'windows-shortcut.ps1'));
  await fs.writeFile(path.join(resources, 'sonac-release.txt'), updateChannel + version + '\n');
  await stageTerminal(resources);
  await fs.rm(path.join(resources, 'default_app.asar'), { force: true });
  const executable = path.join(extracted, appName + '.exe');
  await fs.rename(path.join(extracted, 'electron.exe'), executable);
  const icon = path.join(root, '../../src/ui', 'assets', 'app.ico');
  await writeExecutableIcon(executable, icon);
  await flipFuses(executable, fuses);
  await fs.copyFile(icon, path.join(extracted, 'SonacLauncher.ico'));
  const source = path.join(work, 'installer.wxs');
  await writeMsiSource(extracted, source, { name: appName, version: manifest.version });
  command(process.env.WIXL || 'wixl', ['-a', 'x64', '-o', output, source], { cwd: extracted });
  const shortcutProperties = path.join(work, 'MsiShortcutProperty.idt');
  await writeShortcutProperties(shortcutProperties, appId);
  // wixl schedules the action but cannot emit a directory-based executable action.
  const uninstallAction = path.join(work, 'CustomAction.idt');
  await writeUninstallAction(uninstallAction);
  const installerUI = await writeInstallerUI(work);
  command(process.env.MSIBUILD || 'msibuild', [output, ...installerUI.flatMap(file=>['-i',file]), '-i', shortcutProperties, '-i', uninstallAction]);
}

async function retainLatestInstaller() {
  if (!isRelease) return path.join(dist, installerName);
  const installers = (await fs.readdir(dist, { withFileTypes: true }))
    .filter(entry => entry.isFile() && entry.name.startsWith(installerPrefix) &&
      (entry.name.endsWith(installerSuffix) &&
      releaseVersion.test(versionFromFilename(entry.name))))
    .map(entry => entry.name)
    .sort((first, second) => compareVersions(versionFromFilename(second), versionFromFilename(first)));
  const [latest, ...previous] = installers;
  for (const filename of previous) {
    await fs.rm(path.join(dist, filename), { force: true });
    if (target === 'mac') await fs.rm(path.join(dist, filename.replace(/\.dmg$/u, '.zip')), { force: true });
  }
  if (target === 'win' && latest === installerName) {
    const legacy = /^sonac_launcher-\d+\.\d+\.\d+-win-x64-setup\.exe$/u;
    for (const entry of await fs.readdir(dist, { withFileTypes: true })) {
      if (entry.isFile() && legacy.test(entry.name)) await fs.rm(path.join(dist, entry.name));
    }
  }
  return path.join(dist, latest || installerName);
}

async function publishUpdate(installer, key, staging) {
  const record = {
    version, target: updateTarget, filename: installerName,
    size: (await fs.stat(installer)).size, sha256: await sha256(installer), channel: updateChannel
  };
  const signature = sign(null, manifestBytes(record), key).toString('base64');
  const name = 'latest-' + updateTarget + '.json';
  const filename = path.join(staging, name);
  await fs.writeFile(filename, JSON.stringify({ ...record, signature }, null, 2) + '\n');
  await fs.rename(filename, path.join(dist, name));
}

let staging;
try {
  await fs.mkdir(dist, { recursive: true });
  const zip = await electronZip();
  const extracted = path.join(work, 'runtime');
  await fs.mkdir(extracted);
  if (target === 'mac') command('/usr/bin/ditto', ['-x', '-k', zip, extracted]);
  else if (process.platform === 'win32') command('tar', ['-xf', zip, '-C', extracted]);
  else command('unzip', ['-q', zip, '-d', extracted]);
  const updateRepository = process.env.SONAC_RELEASE_REPOSITORY ?? 'RedNoti/sonac_launcher';
  if (!/^[a-z0-9-]+\/[a-z0-9_.-]+$/iu.test(updateRepository)) throw new Error('GitHub 저장소는 OWNER/REPO 형식이어야 합니다.');
  const key = updateTarget && isRelease ? await releaseKey() : null;
  const archive = await applicationArchive(key, updateRepository);
  staging = await fs.mkdtemp(path.join(dist, '.package-'));
  const output = path.join(staging, installerName);
  if (target === 'mac') await packageMac(extracted, archive, output);
  else if (target === 'linux') await packageLinux(extracted, archive, output);
  else await packageWindows(extracted, archive, output);
  const installer = path.join(dist, installerName);
  await fs.rename(output, installer);
  if (target === 'mac') {
    const zip = installer.replace(/\.dmg$/u, '.zip');
    command('/usr/bin/ditto', ['-c', '-k', '--rsrc', '--sequesterRsrc', installer, zip]);
  }
  const latest = await retainLatestInstaller();
  if (updateTarget && latest === installer) {
    if (key) await publishUpdate(installer, key, staging);
    else await fs.rm(path.join(dist, 'latest-' + updateTarget + '.json'), { force: true });
  }
  console.log(latest);
} finally {
  if (staging) await fs.rm(staging, { recursive: true, force: true });
  await fs.rm(work, { recursive: true, force: true });
}
