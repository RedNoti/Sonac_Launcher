'use strict';
(() => {
  const { invoke, Channel } = window.__TAURI__.core;
  const call = async (name, args) => { try { return await invoke(name, args); } catch (e) { throw new Error(String(e)); } };
  let listener;
  const commands = (action, input) => call('terminal_commands', { action, input });
  window.terminal = {
    appearance: () => commands('appearance'),
    home: () => call('terminal_close'),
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
