'use strict';

const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const stage = process.env.SONAC_BENCHMARK_STAGE;
const work = process.env.SONAC_BENCHMARK_WORK;
app.setPath('userData', path.join(work, 'electron-profile'));
app.whenReady().then(async () => {
  const window = new BrowserWindow({
    width: 1120, height: 820, useContentSize: true, show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true }
  });
  window.once('ready-to-show', () => {
    window.show();
    app.focus({ steal: true });
    window.focus();
  });
  ipcMain.handle('benchmark', async (event, command, input) => {
    if (event.sender !== window.webContents) throw new Error('Unexpected benchmark sender');
    if (command === 'benchmark_list') {
      if (input.folder !== '/Benchmark') return [];
      return Array.from({ length: 1500 }, (_, index) => {
        const name = '자료 ' + String(index + 1).padStart(4, '0') + '.pdf';
        return { name, path: '/Benchmark/' + name, directory: false, size: 1048576 + index };
      });
    }
    if (command === 'benchmark_report') {
      console.log('SONAC_BENCHMARK ' + JSON.stringify(input.report));
      return;
    }
    if (command !== 'benchmark_copy') throw new Error('Unexpected benchmark command');

    const start = performance.now();
    const target = path.join(work, 'electron-copy.part');
    const file = await fs.open(target, 'wx', 0o600);
    const chunk = Buffer.alloc(256 * 1024, 42);
    try {
      for (let i = 0; i < 256; i++) {
        await file.writeFile(chunk);
        await delay(10);
      }
    } finally {
      await file.close();
      await fs.rm(target, { force: true });
    }
    return { bytes: chunk.length * 256, elapsedMs: Math.round(performance.now() - start) };
  });
  await window.loadFile(path.join(stage, 'index.html'));
}).catch(error => {
  console.error(error);
  app.exit(1);
});
app.on('window-all-closed', () => app.quit());
