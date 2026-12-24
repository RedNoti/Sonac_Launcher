'use strict';

const apis = {
  identity: 'SYNO.Core.Desktop.Initdata', user: 'SYNO.Core.User',
  resources: 'SYNO.Core.System.Utilization', storage: 'SYNO.Storage.CGI.Storage',
  logs: 'SYNO.Core.SyslogClient.Log'
};
const text = value => ['string', 'number'].includes(typeof value) ? String(value).slice(0, 4000) : '';
const number = value => value !== null && value !== '' && ['number', 'string'].includes(typeof value) && Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null;
const rows = value => Array.isArray(value) ? value.slice(0, 200) : [];

function normalize(kind, data) {
  if (!data || typeof data !== 'object') throw new Error('NAS 관리 응답 형식을 확인할 수 없습니다.');
  if (kind === 'resources') {
    if (!data.cpu && !data.memory && !Array.isArray(data.network)) throw new Error('리소스 응답 형식을 지원하지 않습니다.');
    const cpu = data.cpu || {}, memory = data.memory || {};
    const parts = [cpu.user_load, cpu.system_load, cpu.other_load].map(number).filter(value => value !== null);
    return { cpu: number(cpu.total_load) ?? (parts.length ? Math.min(100, parts.reduce((a, b) => a + b, 0)) : null),
      memory: number(memory.real_usage),
      network: rows(data.network).map(item => ({ name: text(item.device || item.name), rx: number(item.rx), tx: number(item.tx) })) };
  }
  if (kind === 'storage') {
    if (!['volumes', 'storagePools', 'disks'].some(key => Array.isArray(data[key]))) throw new Error('저장소 응답 형식을 지원하지 않습니다.');
    const ids = entries => [...new Set(rows(entries).map(item => text(typeof item === 'object' ? item?.id : item)).filter(Boolean))];
    const space = item => ({ id: text(item.id), name: text(item.name || item.vol_path || item.id),
      status: text(item.summary_status || item.status?.summary_status || item.status?.status || item.status),
      poolPath: text(item.pool_path), spacePath: text(item.space_path),
      total: number(item.size?.total), used: number(item.size?.used), type: text(item.fs_type || item.device_type) });
    return { volumes: rows(data.volumes).map(space), pools: rows(data.storagePools).map(item => ({ ...space(item),
      volumeIds: ids(item.pool_child), diskIds: ids(rows(item.raids).flatMap(raid => rows(raid.devices))) })),
      disks: rows(data.disks).map(item => ({ id: text(item.id), name: text(item.name || item.id), model: text(item.model),
        status: text(item.status), health: text(item.smart_status), temperature: number(item.temp), total: number(item.size_total) })) };
  }
  if (!Array.isArray(data.items) && !Array.isArray(data.logs)) throw new Error('로그 응답 형식을 지원하지 않습니다.');
  return { logs: rows(data.items || data.logs).slice(0, 100).map(item => ({ time: text(item.time || item.timestamp || item.date),
    level: text(item.level || item.severity || item.prio), user: text(item.user || item.username),
    message: text(item.msg || item.message || item.descr || item.event) })), total: number(data.total) };
}

function createNasAdmin({ discover, call, user }) {
  let methods, pending;
  async function initialize(signal) {
    if (methods) return;
    pending ??= discover(Object.values(apis).join(','), signal).then(info => {
      const found = {};
      for (const [kind, api] of Object.entries(apis)) {
        const entry = info?.[api], version = Math.max(1, Number(entry?.minVersion));
        if (/^(?:[\w-]+\/)*[\w.-]+\.cgi$/u.test(entry?.path || '') && Number.isInteger(version) && version <= Number(entry.maxVersion)) {
          found[kind] = { api, path: entry.path, version: String(version) };
        }
      }
      methods = found;
    }).finally(() => { pending = undefined; });
    await pending;
  }
  async function administrator(signal) {
    await initialize(signal);
    let failure;
    const flagValue = value => [true, 1].includes(value) ? true :
      [false, 0].includes(value) ? false : undefined;
    if (methods.identity) {
      try {
        const data = await call(methods.identity, 'get', {}, signal);
        const flag = flagValue(data?.Session?.is_admin);
        if (flag !== undefined) return flag;
      } catch (error) { if (signal?.aborted) throw error; failure = error; }
    }
    if (methods.user) {
      try {
        const data = await call(methods.user, 'admin_check', { name: user }, signal);
        const flag = flagValue(data?.is_admin);
        if (flag !== undefined) return flag;
      } catch (error) { if (signal?.aborted) throw error; failure = error; }
    }
    if (failure) throw failure;
    return false;
  }
  return {
    async capabilities(signal) {
      const admin = await administrator(signal);
      return { admin, resources: admin && !!methods.resources, logs: admin && !!methods.logs, storage: admin && !!methods.storage };
    },
    async read(kind, offset = 0, signal) {
      if (!['resources', 'logs', 'storage'].includes(kind)) throw new Error('NAS 관리 메뉴를 확인하세요.');
      if (!Number.isInteger(offset) || offset < 0 || offset > 100000) throw new Error('로그 페이지를 확인하세요.');
      // Recheck on every read; hiding a tile in the renderer is not authorization.
      if (!await administrator(signal)) throw new Error('NAS 관리자 권한을 확인할 수 없습니다. 다시 로그인하세요.');
      if (!methods[kind]) throw new Error('이 DSM 버전에서 해당 관리 API를 지원하지 않습니다.');
      const method = { resources: 'get', logs: 'list', storage: 'load_info' }[kind];
      const data = await call(methods[kind], method, kind === 'logs' ? { offset: String(offset), limit: '100' } : {}, signal);
      return { kind, offset, ...normalize(kind, data), checkedAt: new Date().toISOString() };
    }
  };
}

module.exports = { createNasAdmin };
