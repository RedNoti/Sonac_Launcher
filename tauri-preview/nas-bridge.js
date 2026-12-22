'use strict';

(() => {
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke) return;
  const platform = /Android/u.test(navigator.userAgent) ? 'android' :
    /iPhone|iPad|iPod/u.test(navigator.userAgent) ? 'ios' :
    /Mac/u.test(navigator.platform) ? 'darwin' : /Win/u.test(navigator.platform) ? 'win32' : 'linux';
  const unavailable = async () => { throw new Error('이 기능은 Rust 개발판으로 옮기는 중입니다.'); };
  const call = async (command, input) => {
    try { return await invoke(command, input); }
    catch (error) { throw error instanceof Error ? error : new Error(String(error)); }
  };
  let stateListener, transferListener, syncListener;
  const channel = listener => new window.__TAURI__.core.Channel(listener);
  let promptFrame;
  let promptId;
  let closePrompt;
  function receivePrompt({ id, details }) {
    if (promptFrame) return;
    const previousFocus = document.activeElement;
    const host = document.createElement('dialog');
    host.className = 'rust-prompt-host';
    const frame = document.createElement('iframe');
    promptFrame = frame;
    promptId = id;
    frame.title = details.title;
    frame.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0;z-index:2147483647';
    closePrompt = () => {
      host.close();
      frame.remove();
      host.remove();
      promptFrame = null;
      promptId = null;
      delete window.sonacRustPrompt;
      previousFocus?.focus();
      closePrompt = null;
    };
    window.sonacRustPrompt = {
      details: async () => ({ ...details, lightMode: document.documentElement.dataset.theme === 'light' }),
      answer: async answer => {
        await call('nas_prompt_answer', { id, answer });
        closePrompt?.();
      }
    };
    frame.src = 'dialogs/prompt.html';
    host.addEventListener('cancel', event => {
      event.preventDefault();
      void window.sonacRustPrompt?.answer(false).catch(() => {});
    });
    host.append(frame);
    document.body.append(host);
    host.showModal();
    frame.focus();
  }
  async function prompted(command, input, listener = () => {}) {
    let ownedPrompt;
    const updates = channel(message => {
      if (message.prompt) {
        ownedPrompt = message.prompt.id;
        receivePrompt(message.prompt);
      } else listener(message);
    });
    try { return await call(command, { ...input, updates }); }
    finally { if (ownedPrompt && ownedPrompt === promptId) closePrompt?.(); }
  }
  async function workspace(action, input) {
    const result = await prompted('nas_workspace', { action, input });
    stateListener?.(await call('nas_state'));
    return result;
  }
  async function sync(requestId, areaId) {
    const results = await prompted('nas_sync', { requestId, areaId }, ({ id, row }) => syncListener?.(id, row));
    stateListener?.(await call('nas_state'));
    return results;
  }
  async function logout() {
    const state = await call('nas_logout');
    stateListener?.(state);
    return state;
  }
  window.launcher = new Proxy({
    platform,
    state: () => call('nas_state'),
    login: input => call('nas_login', { input }),
    list: folder => call('nas_list', { folder }),
    nasAdminStatus: () => call('nas_admin_status'),
    nasAdminRead: (kind, offset = 0) => call('nas_admin_read', { kind, offset }),
    listLocal: folder => call('nas_list_local', { folder }),
    chooseLocal: () => call('nas_choose_local'),
    areaFolder: () => call('nas_choose_local'),
    areaSave: input => workspace('areaSave', input),
    areaRemove: id => workspace('areaRemove', { id }),
    areaGroupSave: input => workspace('groupSave', input),
    areaGroupMove: (id, targetId) => workspace('groupMove', { id, targetId }),
    areaGroupRemove: id => workspace('groupRemove', { id }),
    folderFavorite: (folder, enabled) => workspace('favorite', { folder, enabled }),
    settings: input => call('nas_settings', { input }),
    setPreference: (name, value) => call('nas_preference', { name, value }),
    remoteWrites: enabled => call('nas_remote_writes', { enabled }),
    download: (folder, paths) => call('nas_download', { folder, paths, updates: channel(info => transferListener?.(info)) }),
    mkdir: (folder, input) => prompted('nas_mkdir', { folder, input }),
    renameFile: (folder, selected, input) => call('nas_rename', { folder, selected, input }),
    upload: (folder, dropped, retryId, pickFolder = false) => dropped || retryId
      ? unavailable()
      : prompted('nas_upload', { folder, pickFolder }, info => transferListener?.(info)),
    sync: async () => (await sync(crypto.randomUUID()))[0],
    syncAll: requestId => sync(requestId),
    areaRun: id => sync(crypto.randomUUID(), id),
    logout,
    switchNas: logout,
    onState(listener) { stateListener = listener; },
    onSyncProgress(listener) { syncListener = listener; },
    onTransfer(listener) { transferListener = listener; },
    onAiText() {},
    onAiPhase() {}
  }, { get: (bridge, name) => Object.hasOwn(bridge, name) ? bridge[name] : unavailable });
})();
