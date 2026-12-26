'use strict';

(() => {
  if (window.launcher || !['http:', 'https:', 'file:'].includes(location.protocol)) return;

  const profiles = [
    { id: 'preview-nas-1', name: '소낙 클라우드', provider: 'synology',
      url: 'https://sonac.example.test', user: 'chw102531', saved: false },
    { id: 'preview-nas-2', name: 'VUZA 그룹', provider: 'synology',
      url: 'https://vuzagroup.synology.me', user: 'chw102531', saved: false }
  ];
  const account = { email: 'demo@example.test', files: [] };
  const aiUsage = { tokens: 256, rateLimit: { retryAt: 0, limits: [
    { window: 'second', remaining: 1, limit: 1 },
    { window: 'minute', remaining: 44, limit: 60 },
    { window: 'day', remaining: 71712, limit: 86400 }
  ] } };
  const settings = { remote: '', local: '', interval: 5, automatic: false, remoteWrites: false,
    layout: { version: 1, links: {}, shortcuts: [] }, areas: [], syncGroups: [] };
  const files = {
    '/': [{ name: '공유 폴더', path: '/Shared', directory: true }],
    '/Shared': [{ name: 'README.txt', path: '/Shared/README.txt', directory: false, size: 128 }]
  };
  let session = { versionLabel: '웹 미리보기 · 예제 데이터', device: '브라우저', usageMode: 'both',
    profile: profiles[0], nasProfiles: profiles, connected: false, runningAreas: [] };
  let onState;
  function setSession(changes) {
    session = { ...session, ...changes };
    return session;
  }
  async function disconnect() {
    onState?.(setSession({ connected: false, settings: null }));
  }
  const unavailable = async () => { throw new Error('설치된 런처에서 사용할 수 있는 기능입니다.'); };
  window.launcher = new Proxy({
    browserPreview: true,
    platform: /Mac/u.test(navigator.platform) ? 'darwin' : 'win32',
    state: async () => session,
    setUsageFeature: async (name, enabled) => {
      const current = session.usageFeatures || ({nas:['nas','mail'],both:['nas','server','mail'],server:['server'],mail:['mail']})[session.usageMode] || [];
      const selected = ['nas','server','mail'].filter(key => key === name ? enabled : current.includes(key));
      if (!selected.length) throw new Error('사용할 기능을 하나 이상 선택하세요.');
      const usageMode = selected.includes('nas') ? selected.includes('server') ? 'both' : 'nas' : selected.includes('server') ? 'server' : 'mail';
      return setSession({usageMode,usageFeatures:selected,serverUpdaterAccount:selected.includes('server') && session.aiEmail ? account : null});
    },
    setUsageMode: async (selection, preparing) => {
      if(preparing)return session;
      if(!Array.isArray(selection))return setSession({usageMode:selection});
      const usageMode=selection.includes('nas')?selection.includes('server')?'both':'nas':selection.includes('server')?'server':'mail';
      return setSession({usageMode,usageFeatures:selection});
    },
    setPreference: async (name, enabled) => name === 'automaticSync'
      ? setSession({ settings: { ...session.settings, automatic: enabled } }) : setSession({ [name]: enabled }),
    remoteWrites: async enabled => setSession({ settings: { ...session.settings, remoteWrites: enabled } }),
    onState(callback) { onState = callback; },
    onTransfer() {},
    onAiText() {},
    onAiPhase() {},
    serverUpdaterLogin: async () => setSession({ aiEmail: account.email, serverUpdaterAccount: session.usageMode === 'nas' ? null : account }),
    serverUpdaterLogout: async () => setSession({ aiEmail: undefined, serverUpdaterAccount: null }),
    login: async input => {
      const url = input?.url?.trim() || session.profile?.url || 'https://nas.example.test';
      const user = input?.user?.trim() || session.profile?.user || 'demo';
      const name = input?.name?.trim() || 'NAS';
      const list = [...session.nasProfiles];
      const editIndex = input?.editId ? list.findIndex(item => item.id === input.editId) : -1;
      const entry = {
        id: editIndex >= 0 ? list[editIndex].id : 'preview-' + Date.now(),
        name, provider: 'synology', url, user, saved: !!input?.remember
      };
      if (editIndex >= 0) list[editIndex] = entry;
      else if (!list.some(item => item.url === url && item.user === user)) list.push(entry);
      return setSession({ profile: entry, nasProfiles: list, connected: true, settings, aiUsage });
    },
    removeNas: async id => {
      const list = session.nasProfiles.filter(item => item.id !== id);
      const nextProfile = session.profile?.id === id ? list[0] : session.profile;
      return setSession({ profile: nextProfile, nasProfiles: list, connected: false, settings: null });
    },
    logout: disconnect,
    switchNas: disconnect,
    list: async folder => files[folder] ?? [],
    listLocal: async folder => ({ root: '미리보기', entries: files[folder] ?? [] }),
    onSyncProgress() {},
    aiHistory: async () => [],
    mailState: async () => ({accounts:[],messages:[],folders:[]})
  }, { get: (bridge, name) => bridge[name] ?? unavailable });
})();
