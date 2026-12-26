'use strict';

(() => {
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke) return;
  const platform = /Android/u.test(navigator.userAgent) ? 'android' :
    /iPhone|iPad|iPod/u.test(navigator.userAgent) ? 'ios' :
    /Mac/u.test(navigator.platform) ? 'darwin' : /Win/u.test(navigator.platform) ? 'win32' : 'linux';
  const unavailable = async () => { throw new Error('이 기능은 현재 사용할 수 없습니다.'); };
  const call = async (command, input) => {
    try { return await invoke(command, input); }
    catch (error) { throw error instanceof Error ? error : new Error(String(error)); }
  };
  let stateListener, transferListener, syncListener, aiTextListener, aiPhaseListener;
  let stateEventsReady = Promise.resolve();
  let stateRevision = 0;
  let latestState;
  function mediaValue(value) {
    const cover = value?.metadata?.cover || value?.cover;
    if (cover?.bytes) cover.bytes = Uint8Array.from(cover.bytes);
    return value;
  }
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
  async function logout(pauseAuto = true) {
    const state = await call('nas_logout', { pauseAuto });
    stateListener?.(state);
    return state;
  }
  window.sonacTerminalHome = async () => {
    await call('terminal_hide');
    stateListener?.(await call('nas_state'));
  };
  const mail = (action, input) => call('mail_action', { action, input, updates: channel(info => transferListener?.(info)) });
  async function server(action, input) {
    try { return await prompted('server_action', { action, input }); }
    finally { stateListener?.(await call('nas_state')); }
  }
  async function github(action, input) {
    const result = await call('github_action', { action, input });
    if (['connect', 'disconnect', 'track'].includes(action)) stateListener?.(await call('nas_state'));
    return result;
  }
  if (window.__TAURI__.event?.listen) void window.__TAURI__.event.listen('launcher-drop', event => window.dispatchEvent(new CustomEvent('sonac-native-drop', { detail: event.payload })));
  window.launcher = new Proxy({
    platform,
    nativeTitlebar: true,
    state: async () => {
      await stateEventsReady;
      const revision = stateRevision;
      const value = await call('nas_state');
      return stateRevision === revision ? value : latestState;
    },
    mailState: id => mail('state', { id }),
    mailTest: input => mail('test', input),
    mailAdd: (ticket, editingId) => mail('add', { ticket, editingId }),
    mailSync: (id, folder = 'INBOX') => mail('sync', { id, folder }),
    mailRead: (id, messageId) => mail('read', { id, messageId }),
    mailReviewLink: url => mail('reviewLink', { url }),
    mailOpenLink: (url, confirmed = false) => mail('openLink', { url, confirmed }),
    mailAction: (id, ids, action) => mail('messageAction', { id, ids, action }),
    mailSend: (id, message) => mail('send', { id, message }),
    mailRemove: id => mail('remove', { id }),
    mailLogout: (id, erase = false) => mail('logout', { id, erase }),
    mailAttachPick: (id, tokens = []) => mail('attachPick', { id, tokens }),
    mailAttachNas: (id, folder, filename, tokens = []) => mail('attachNas', { id, folder, filename, tokens }),
    mailAttachRelease: (id, tokens = []) => mail('attachRelease', { id, tokens }),
    setUsageFeature: (name, enabled) => call('usage_feature', { name, enabled }),
    setUsageMode: (selection, preparing = false) => call('usage_mode', { selection, preparing }),
    checkUpdate: () => call('update_check'),
    uninstallMac: () => prompted('uninstall_mac', {}),
    uninstallLauncher: () => prompted('uninstall_launcher', {}),
    sendBackground: () => call('desktop_background'),
    installUpdate: (confirmed = false) => call('update_install', { confirmed, updates: channel(() => { void call('nas_state').then(state => stateListener?.(state)); }) }),
    login: input => call('nas_login', { input }),
    removeNas: id => call('nas_remove_profile', { id }),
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
    backupSettings: action => prompted('nas_settings_backup', { action }),
    settings: input => call('nas_settings', { input }),
    setPreference: (name, value) => call('nas_preference', { name, value }),
    remoteWrites: enabled => call('nas_remote_writes', { enabled }),
    download: (folder, paths) => call('nas_download', { folder, paths, updates: channel(info => transferListener?.(info)) }),
    mkdir: (folder, input) => prompted('nas_mkdir', { folder, input }),
    shareFile: (folder, selected, password, expires) => call('nas_share', { folder, selected, password, expires }),
    renameFile: (folder, selected, input) => call('nas_rename', { folder, selected, input }),
    delete: (source, folder, paths) => prompted('nas_delete', { source, folder, paths }),
    moveNas: (folder, paths, destination, copy = false) => prompted('nas_move', { folder, paths, destination, copy }, info => transferListener?.(info)),
    extractArchive: (folder, selected, destination = 'folder') => prompted('nas_extract', { folder, selected, destination }, info => transferListener?.(info)),
    upload: (folder, dropped, retryId, pickFolder = false) => prompted('nas_upload', { folder, pickFolder, droppedId: typeof dropped === 'string' ? dropped : null, retryId }, info => transferListener?.(info)),
    uploadDropped: (folder, droppedId) => prompted('nas_upload', { folder, pickFolder: false, droppedId }, info => transferListener?.(info)),
    aiAttachDropped: dropId => call('ai_action', { action: 'pick', input: { dropId } }),
    sync: async () => (await sync(crypto.randomUUID()))[0],
    syncAll: requestId => sync(requestId),
    areaRun: id => sync(crypto.randomUUID(), id),
    logout,
    switchNas: () => logout(true),
    terminal: async () => { await call('terminal_open'); stateListener?.(await call('nas_state')); },
    serverUpdaterLogin: input => call('firebase_login', { input }),
    serverUpdaterLogout: (forget = false) => call('firebase_logout', { forget }),
    serverUpdaterRestore: () => call('firebase_restore'),
    serverFileAdd: input => server('add', input),
    serverFileRemove: id => server('remove', { id }),
    serverFileOpen: id => server('open', { id }),
    serverAssets: id => server('assets', { id }),
    serverDeploy: (id, assetId) => server('deploy', { id, assetId }),
    serverRun: id => server('run', { id }),
    serverStop: id => server('stop', { id }),
    serverLogs: id => call('server_action', { action: 'logs', input: { id }, updates: channel(() => {}) }),
    serverDeploymentFolder: id => server('deploymentFolder', { id }),
    serverDataFolder: id => server('dataFolder', { id }),
    serverGitHubConnect: input => server('githubConnect', input),
    serverGitHubDisconnect: () => server('githubDisconnect', null),
    serverGitHubRepos: () => server('githubRepos', null),
    serverMonitorSettings: input => call('monitor_action', { action: 'settings', input, remove: false }),
    serverMonitorTarget: (input, remove = false) => call('monitor_action', { action: 'target', input, remove }),
    serverMonitorCheck: input => call('monitor_action', { action: 'check', input: input ?? null, remove: false }),
    layout: input => prompted('nas_layout', { input }),
    openLink: action => call('nas_open_link', { action }),
    thumbnail: (source, folder, item) => call('nas_thumbnail', { source, folder, item }),
    preview: (id, source, folder, item) => call('media_open', { id, source, folder, item }).then(mediaValue),
    mediaPlay: (id, kind, folder, item, audioSlot, coverPath, source = 'remote') => (kind === 'video' ? call('media_video_open', { id, source, folder, item }) : call('media_open', { id, kind, source, folder, item, audioSlot, coverPath })).then(mediaValue),
    closePreview: id => call('media_close', { id }),
    mediaCompatible: id => call('media_compatible', { id }),
    mediaFolder: (kind, folder) => call('media_folder', { kind, folder }),
    musicMetadata: (folder, item, coverPath) => call('media_metadata', { folder, item, coverPath }).then(mediaValue),
    mediaSubtitle: async (folder, item) => Uint8Array.from(await call('media_subtitle', { folder, item })),
    githubConnect: input => github('connect', input),
    githubDisconnect: () => github('disconnect', null),
    githubRepos: () => github('repos', null),
    githubCommit: repository => github('commit', repository),
    githubTrack: (repository, track) => github('track', { repository, track }),
    onState(listener) {
      stateListener = listener;
      if (window.__TAURI__.event?.listen) {
        stateEventsReady = window.__TAURI__.event.listen('launcher-state', event => {
          latestState = event.payload;
          stateRevision += 1;
          stateListener?.(event.payload);
        });
      }
    },
    onSyncProgress(listener) {
      syncListener = listener;
      if (window.__TAURI__.event?.listen) void window.__TAURI__.event.listen('launcher-sync', event => syncListener?.(event.payload.id, event.payload.row));
    },
    onTransfer(listener) { transferListener = listener; },
    aiHistory: () => call('ai_action', { action: 'history', input: null }),
    aiManageChat: (id, action, title) => call('ai_action', { action, input: { id, title } }),
    aiPickFiles: () => call('ai_action', { action: 'pick', input: null }),
    aiSaveFile: (chatId, fileId) => call('ai_action', { action: 'saveFile', input: { chatId, fileId } }),
    aiTitle: id => call('ai_action', { action: 'title', input: { id } }),
    aiChat: async (requestId, chatId, content, effort, attachments = []) => {
      const result = await call('ai_chat', { requestId, chatId, content, effort, attachments,
        updates: channel(value => {
          if (value.text) aiTextListener?.(requestId, value.text);
          if (value.phase) aiPhaseListener?.(requestId, value.phase);
        }) });
      stateListener?.(await call('nas_state'));
      return result;
    },
    aiCancel: () => call('ai_cancel'),
    onAiText(listener) { aiTextListener = listener; },
    onAiPhase(listener) { aiPhaseListener = listener; }
  }, { get: (bridge, name) => Object.hasOwn(bridge, name) ? bridge[name] : unavailable });
})();
