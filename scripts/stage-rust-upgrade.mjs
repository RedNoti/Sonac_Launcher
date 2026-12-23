import fs from 'node:fs/promises';
import path from 'node:path';

const packageInfo = JSON.parse(await fs.readFile('package.json'));
const config = JSON.parse(await fs.readFile('tauri-preview/tauri.upgrade.conf.json'));
const target = process.argv[2];
config.version = packageInfo.version;
const baseConfig = JSON.parse(await fs.readFile('tauri-preview/tauri.conf.json'));
config.app = {
  ...baseConfig.app,
  windows: baseConfig.app.windows.map(window => ({
    ...window, title: 'sonac launcher · a' + packageInfo.releaseVersion
  }))
};
if (target === 'linux-x64') config.mainBinaryName = 'sonac-launcher';

const marker = 'tauri-preview/resources/sonac-release.txt';
await fs.mkdir(path.dirname(marker), { recursive: true });
await fs.writeFile(marker, 'a' + packageInfo.releaseVersion + '\n');

if (target === 'win-x64') {
  // Tauri emits file key paths in resource components by default. The legacy
  // per-user installation instead needs HKCU keys and directory cleanup.
  const escapeXml = file => path.resolve(file).replace(/[&"<>]/gu,
    char => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' })[char]);
  const template = await fs.readFile('tauri-preview/windows/legacy-upgrade.wxs', 'utf8');
  await fs.writeFile('tauri-preview/windows/legacy-upgrade.build.wxs', template
    .replace('__SONAC_RELEASE_MARKER__', escapeXml(marker))
    .replace('__SONAC_INSTALLER_LICENSE__', escapeXml('tauri-preview/windows/TAURI-MIT.txt')));
  config.bundle.windows.wix.template = 'windows/legacy-upgrade.build.wxs';
  delete config.bundle.resources;
}
await fs.writeFile('tauri-preview/tauri.upgrade.build.json', JSON.stringify(config, null, 2) + '\n');
