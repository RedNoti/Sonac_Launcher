'use strict';

window.createNasAdminUI = ({ api, make, icon, changed }) => {
  const $ = id => document.getElementById(id);
  const labels = { resources: '리소스 모니터', logs: '로그 센터', storage: '저장소 관리자' };
  const dialog = $('nas-admin-dialog');
  let identity, generation = 0, request = 0, timer, view = 'resources', offset = 0, busy = false, capabilities = {};
  const value = (number, suffix = '') => number === null || number === undefined ? '—' : Number(number).toLocaleString('ko-KR', { maximumFractionDigits: 1 }) + suffix;
  const bytes = number => {
    if (number === null || number === undefined) return '—';
    const index = number > 0 ? Math.min(4, Math.floor(Math.log(number) / Math.log(1024))) : 0;
    return value(number / 1024 ** index, ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][index]);
  };
  function table(title, headings, data) {
    const section = make('section', '', 'nas-admin-section');
    section.append(make('h3', title));
    if (!data.length) { section.append(make('p', '표시할 항목이 없습니다.', 'work-meta')); return section; }
    const scroll = make('div', '', 'nas-admin-table-scroll'), table = make('table'), head = make('thead'), row = make('tr');
    headings.forEach(label => { const cell = make('th', label); cell.scope = 'col'; row.append(cell); });
    head.append(row);
    const body = make('tbody');
    data.forEach(values => { const row = make('tr'); values.forEach(value => row.append(make('td', value || '—'))); body.append(row); });
    table.append(head, body); scroll.append(table); section.append(scroll); return section;
  }
  function metric(label, number) {
    const card = make('section', '', 'nas-admin-metric');
    card.append(make('h3', label), make('strong', value(number, '%')));
    const meter = make('progress'); meter.max = 100; meter.value = Math.min(100, number || 0); meter.setAttribute('aria-label', label);
    card.append(meter); return card;
  }
  function draw(data) {
    const content = $('nas-admin-content');
    content.replaceChildren();
    if (data.kind === 'resources') {
      const cards = make('div', '', 'nas-admin-metrics'); cards.append(metric('CPU 사용률', data.cpu), metric('메모리 사용률', data.memory));
      content.append(cards, table('네트워크', ['인터페이스', '수신 / 초', '송신 / 초'], data.network.map(item => [item.name, bytes(item.rx), bytes(item.tx)])));
    } else if (data.kind === 'storage') {
      const spaces = (label, items) => table(label, ['이름', '상태', '형식', '사용 / 전체'], items.map(item => [item.name, item.status, item.type, bytes(item.used) + ' / ' + bytes(item.total)]));
      content.append(spaces('저장소 풀', data.pools), spaces('볼륨', data.volumes), table('디스크', ['이름', '모델', '상태 / SMART', '온도', '용량'], data.disks.map(item => [item.name, item.model, [item.status, item.health].filter(Boolean).join(' / '), value(item.temperature, '°C'), bytes(item.total)])));
    } else {
      content.append(table('최근 로그', ['시간', '수준', '사용자', '내용'], data.logs.map(item => [item.time, item.level, item.user, item.message])));
      $('nas-admin-previous').disabled = offset === 0;
      $('nas-admin-next').disabled = data.logs.length < 100 || data.total !== null && offset + data.logs.length >= data.total || offset >= 100000;
      $('nas-admin-page').textContent = data.logs.length ? (offset + 1) + '–' + (offset + data.logs.length) + (data.total === null ? '' : ' / ' + data.total) : '0개';
    }
    $('nas-admin-checked').textContent = new Date(data.checkedAt).toLocaleTimeString('ko-KR') + ' 확인' + (data.kind === 'resources' ? ' · 5초마다 갱신' : '');
  }
  function schedule() {
    clearTimeout(timer);
    if (dialog.open && view === 'resources') timer = setTimeout(() => { if (!document.hidden) void refresh(); else schedule(); }, 5000);
  }
  async function refresh() {
    if (busy || !dialog.open) return;
    const ticket = ++request, account = identity;
    busy = true; clearTimeout(timer); $('nas-admin-refresh').disabled = true;
    $('nas-admin-error').hidden = true;
    if (!$('nas-admin-content').children.length) $('nas-admin-checked').textContent = '불러오는 중…';
    try {
      const data = await api.nasAdminRead(view, offset);
      if (ticket !== request || account !== identity || !dialog.open) return;
      draw(data);
    } catch (error) {
      if (ticket !== request || account !== identity || !dialog.open) return;
      $('nas-admin-error').textContent = error.message;
      $('nas-admin-error').hidden = false;
      $('nas-admin-checked').textContent = '조회 실패 · 이전 값은 갱신되지 않았습니다.';
      // Avoid repeating permission/session failures every five seconds.
      return;
    } finally {
      if (ticket === request) { busy = false; $('nas-admin-refresh').disabled = false; }
    }
    schedule();
  }
  function select(kind) {
    if (!capabilities.admin || !capabilities[kind]) return;
    ++request; busy = false; clearTimeout(timer); view = kind; offset = 0;
    $('nas-admin-title').textContent = labels[kind];
    $('nas-admin-content').replaceChildren(); $('nas-admin-checked').textContent = '';
    $('nas-admin-pagination').hidden = kind !== 'logs';
    dialog.querySelectorAll('[data-nas-admin]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.nasAdmin === kind)));
    void refresh();
  }
  dialog.querySelectorAll('[data-nas-admin]').forEach(button => button.addEventListener('click', () => select(button.dataset.nasAdmin)));
  $('nas-admin-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => { ++request; busy = false; clearTimeout(timer); $('nas-admin-content').replaceChildren(); });
  $('nas-admin-refresh').replaceChildren(icon('sync'), '새로고침');
  $('nas-admin-refresh').addEventListener('click', () => void refresh());
  $('nas-admin-previous').addEventListener('click', () => { if (!busy) { offset = Math.max(0, offset - 100); void refresh(); } });
  $('nas-admin-next').addEventListener('click', () => { if (!busy) { offset += 100; void refresh(); } });
  return {
    get capabilities() { return capabilities; },
    open(kind) { if (capabilities.admin && capabilities[kind]) { if (!dialog.open) dialog.showModal(); select(kind); } },
    sync(state) {
      const key = state.connected && state.profile?.provider === 'synology' ? JSON.stringify([state.profile.url, state.profile.user]) : undefined;
      if (identity === key) return;
      identity = key; const ticket = ++generation; capabilities = {};
      if (dialog.open) dialog.close(); changed();
      if (!key || !api.nasAdminStatus) return;
      void api.nasAdminStatus().then(value => {
        if (generation !== ticket) return;
        capabilities = value;
        dialog.querySelectorAll('[data-nas-admin]').forEach(button => { button.disabled = !value[button.dataset.nasAdmin]; });
        changed();
      }).catch(() => {});
    }
  };
};
