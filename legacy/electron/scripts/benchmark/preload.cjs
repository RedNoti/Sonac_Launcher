'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('benchmarkHost', {
  invoke: (command, input) => ipcRenderer.invoke('benchmark', command, input)
});
