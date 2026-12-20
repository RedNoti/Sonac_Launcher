'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createNasAdmin } = require('../src/nas/nas-admin');

const names = ['SYNO.Core.Desktop.Initdata', 'SYNO.Core.User', 'SYNO.Core.System.Utilization', 'SYNO.Storage.CGI.Storage', 'SYNO.Core.SyslogClient.Log'];
const info = Object.fromEntries(names.map(name => [name, { path: 'entry.cgi', minVersion: 1, maxVersion: 3 }]));

test('administrator status comes from the NAS and is rechecked before every read', async () => {
  let admin = false;
  const calls = [];
  const api = createNasAdmin({ user: 'admin', discover: async () => info, call: async (entry, method) => {
    calls.push([entry.api, method]);
    if (entry.api === names[0]) return { Session: { is_admin: admin } };
    return { cpu: { user_load: 12, system_load: 8 }, memory: { real_usage: 65 }, network: [{ device: 'eth0', rx: 1024, tx: 2048 }] };
  } });
  assert.equal((await api.capabilities()).admin, false, 'the username admin does not grant access');
  await assert.rejects(api.read('resources'), /관리자 권한/);
  assert.equal(calls.some(([name]) => name === names[2]), false);
  admin = true;
  assert.equal((await api.capabilities()).resources, true);
  const result = await api.read('resources');
  assert.equal(result.cpu, 20);
  assert.equal(result.memory, 65);
  assert.equal(result.network[0].rx, 1024);
  admin = false;
  await assert.rejects(api.read('resources'), /관리자 권한/);
});

test('unsupported or unverified administrator responses fail closed and API paths cannot escape webapi', async () => {
  const api = createNasAdmin({ user: 'operator', discover: async () => ({ ...info, [names[2]]: { ...info[names[2]], path: '../webman/entry.cgi' } }),
    call: async entry => entry.api === names[0] ? { Session: { is_admin: true } } : {} });
  assert.equal((await api.capabilities()).resources, false);
  await assert.rejects(api.read('resources'), /지원하지 않습니다/);
  const unknown = createNasAdmin({ user: 'admin', discover: async () => info, call: async () => ({ is_admin: 'true' }) });
  assert.equal((await unknown.capabilities()).admin, false);
  await assert.rejects(unknown.read('logs'), /관리자 권한/);
});

test('only allowlisted read methods are sent and logs are bounded and sanitized', async () => {
  const calls = [];
  const api = createNasAdmin({ user: 'operator', discover: async () => info, call: async (entry, method, values) => {
    calls.push({ api: entry.api, method, values });
    if (entry.api === names[0]) return { Session: { is_admin: 1 } };
    if (entry.api === names[4]) return { total: 350, items: [{ time: '2026-12-12 15:30', level: 'info', user: 'operator', msg: '<script>test</script>', sid: 'private-session' }] };
    return { volumes: [{ id: 'volume_1', size: { total: '1000', used: '450' }, status: 'normal', secret: 'hidden' }], disks: [{ id: 'disk1', size_total: '2000', temp: '38', smart_status: 'normal' }], storagePools: [] };
  } });
  const logs = await api.read('logs', 100);
  assert.equal(logs.logs[0].message, '<script>test</script>');
  assert.equal(JSON.stringify(logs).includes('private-session'), false);
  assert.deepEqual(calls.at(-1).values, { offset: '100', limit: '100' });
  const storage = await api.read('storage');
  assert.equal(storage.volumes[0].used, 450);
  assert.equal(storage.disks[0].temperature, 38);
  assert.equal(JSON.stringify(storage).includes('hidden'), false);
  assert.equal(calls.at(-1).method, 'load_info');
  await assert.rejects(api.read('delete'), /메뉴/);
  await assert.rejects(api.read('logs', -1), /페이지/);
  assert.equal(calls.some(({ method }) => ['set', 'delete', 'create'].includes(method)), false);
});

test('missing metrics remain unknown and malformed data is not reported as an empty healthy NAS', async () => {
  let data = { memory: { real_usage: 'invalid' } };
  const api = createNasAdmin({ user: 'operator', discover: async () => info,
    call: async entry => entry.api === names[0] ? { Session: { is_admin: true } } : data });
  const result = await api.read('resources');
  assert.equal(result.cpu, null);
  assert.equal(result.memory, null);
  data = {};
  for (const kind of ['resources', 'logs', 'storage']) await assert.rejects(api.read(kind), /응답 형식/);
});

test('temporary identity failures remain retryable instead of becoming a non-admin verdict', async () => {
  let online = false;
  const api = createNasAdmin({ user: 'operator', discover: async () => info, call: async () => {
    if (!online) throw new Error('temporary NAS timeout');
    return { Session: { is_admin: true } };
  } });
  await assert.rejects(api.capabilities(), /temporary NAS timeout/);
  online = true;
  assert.equal((await api.capabilities()).admin, true);
});

test('storage keeps explicit pool, RAID member and volume IDs without exposing raw metadata',async()=>{
 const api=createNasAdmin({user:'operator',discover:async()=>info,call:async entry=>entry.api===names[0]?{Session:{is_admin:true}}:{
  storagePools:[{id:'reuse_1',space_path:'/dev/vg1',pool_child:[{id:'volume_1',secret:'private'}],raids:[{devices:[{id:'sata1'},{id:'sata1'}]}],status:{summary_status:'normal'},size:{total:'4000000000000'}}],
  volumes:[{id:'volume_1',vol_path:'/volume1',pool_path:'/dev/vg1',size:{total:'3900000000000',used:'1000000000000'}}],disks:[{id:'sata1',name:'Drive 1'}]}});
 const data=await api.read('storage');assert.deepEqual(data.pools[0].diskIds,['sata1']);assert.deepEqual(data.pools[0].volumeIds,['volume_1']);assert.equal(data.volumes[0].poolPath,'/dev/vg1');assert.equal(data.disks[0].id,'sata1');assert.equal(data.pools[0].status,'normal');assert(!JSON.stringify(data).includes('private'));
});
