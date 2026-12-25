'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');

test('data cleanup is committed only for explicit removal, never a major upgrade', () => {
  const wix = readFileSync('src-tauri/windows/legacy-upgrade.wxs', 'utf8');
  for (const id of ['SonacUninstallSilent', 'SonacUninstallData']) {
    const action = wix.match(new RegExp(`<CustomAction Id="${id}"[\\s\\S]*?/>`))?.[0];
    assert.match(action ?? '', /Execute="commit"/);
    assert.match(action, /BinaryKey="SonacUninstallHelper"/);
    const condition = wix.match(new RegExp(`<Custom Action="${id}"[^>]*>([^<]*)</Custom>`))?.[1];
    assert.match(condition ?? '', /Installed AND REMOVE="ALL" AND NOT UPGRADINGPRODUCTCODE/);
  }
  assert.match(wix, /Action="SonacUninstallData"[^>]*>[^<]*UILevel &gt;= 3/);
  assert.match(wix, /Action="SonacUninstallSilent"[^>]*>[^<]*UILevel &lt; 3/);
  assert.match(wix, /Action="SonacStopForUninstall" After="InstallValidate">Installed AND REMOVE="ALL" AND NOT UPGRADINGPRODUCTCODE/);
});
