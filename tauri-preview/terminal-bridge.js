'use strict';
(() => {
  const { invoke, Channel } = (window.parent === window ? window.__TAURI__ : window.parent.__TAURI__).core;
  const call = async (name, args) => { try { return await invoke(name, args); } catch (e) { throw new Error(String(e)); } };
  document.body.dataset.windowChrome = 'native';
  document.body.dataset.platform = window.parent.launcher?.platform || '';
  let listener;
  const commands = (action, input) => call('terminal_commands', { action, input });
  window.terminal = {
    appearance: () => commands('appearance'),
    home: () => window.parent === window ? call('terminal_close') : window.parent.sonacTerminalHome(),
    start: (id, cols, rows) => call('terminal_start', { id, cols, rows, updates: new Channel(value => listener?.(value)) }),
    closeTab: id => call('terminal_close', { id }),
    write: (id, data) => call('terminal_write', { id, data }),
    resize: (id, cols, rows) => call('terminal_resize', { id, cols, rows }),
    commands: () => commands('list'),
    saveCommand: value => commands('save', value),
    removeCommand: id => commands('remove', id),
    exportCommands: () => commands('export'),
    importCommands: () => commands('import'),
    onData(callback) { listener = callback; }
  };
})();
