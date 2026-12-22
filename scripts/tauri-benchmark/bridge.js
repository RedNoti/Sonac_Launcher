'use strict';

(() => {
  const invoke = window.benchmarkHost?.invoke ?? window.__TAURI__?.core?.invoke;
  const unsupported = async () => { throw new Error('성능 테스트에서는 예제 파일만 사용합니다.'); };
  window.launcher = new Proxy({
    platform: /Mac/u.test(navigator.platform) ? 'darwin' : 'win32',
    state: async () => ({
      versionLabel: '성능 테스트 · 예제 데이터',
      connected: true, usageMode: 'nas', usageFeatures: ['nas'], runningAreas: [],
      profile: { provider: 'synology', user: 'bench', url: 'https://nas.example.test' },
      settings: {
        remote: '/Benchmark', local: '', areas: [], syncGroups: [], folderFavorites: [],
        layout: { version: 1, links: {}, shortcuts: [] }
      }
    }),
    list: folder => invoke('benchmark_list', { folder }),
    onState() {},
    onSyncProgress() {},
    onTransfer() {},
    onAiText() {},
    onAiPhase() {}
  }, { get: (bridge, key) => bridge[key] ?? unsupported });
})();
