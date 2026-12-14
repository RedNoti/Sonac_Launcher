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
  const kinds = Object.keys(labels);
  const page = kind => $('nas-admin-panel-' + kind);
  const loaded = new Set();
  function section(title) {
    const node = make('section', '', 'nas-admin-section');
    node.append(make('h3', title)); return node;
  }
  function table(title, headings, data) {
    const node = section(title);
    const scroll = make('div', '', 'nas-admin-table-scroll'), table = make('table'), head = make('thead'), row = make('tr');
    headings.forEach(label => { const cell = make('th', label); cell.scope = 'col'; row.append(cell); });
    head.append(row);
    const body = make('tbody');
    data.forEach(values => {
      const row = make('tr');
      values.forEach(value => { const cell = make('td'); cell.append(value ?? '—'); row.append(cell); });
      body.append(row);
    });
    if (!data.length) { const cell = make('td', '표시할 항목이 없습니다.', 'work-meta'); cell.colSpan = headings.length; const row = make('tr'); row.append(cell); body.append(row); }
    table.append(head, body); scroll.append(table); node.append(scroll); return node;
  }
  function stat(label, number, tone = '') {
    const card = make('div', '', 'nas-admin-stat ' + tone);
    card.append(make('span', label, 'work-meta'), make('strong', number)); return card;
  }
  function metric(label, number, tone) {
    const card = make('div', '', 'nas-admin-metric ' + tone);
    const known = Number.isFinite(number), used = known ? Math.min(100, Math.max(0, number)) : 0;
    const ring = make('div', '', 'nas-admin-ring');
    ring.style.setProperty('--usage', used + '%');
    ring.append(make('strong', value(known ? used : null, '%')));
    const text = make('div'); text.append(make('h4', label), make('p', known ? '여유 ' + value(100 - used, '%') : '사용률 정보 없음', 'work-meta'));
    card.append(ring, text); return card;
  }
  function status(label) {
    return make('span', label === 'normal' ? '정상' : label || '확인 불가', 'nas-admin-status ' + (label === 'normal' ? 'is-good' : 'is-warning'));
  }
  function storageType(type) {
    return type === 'shr_without_disk_protect' ? make('span', 'SHR · 디스크 보호 없음', 'is-warning') : type || '—';
  }
  function draw(data) {
    const content = page(data.kind), scroll = content.scrollTop;
    const nodes = [];
    if (data.kind === 'resources') {
      const system = section('시스템'), cards = make('div', '', 'nas-admin-metrics');
      cards.append(metric('CPU 사용률', data.cpu, 'cpu'), metric('메모리 사용률', data.memory, 'memory')); system.append(cards); nodes.push(system);
      const total = data.network.find(item => item.name.toLowerCase() === 'total');
      if (total) { const network = section('전체 네트워크'), stats = make('div', '', 'nas-admin-metrics'); stats.append(stat('수신 / 초', bytes(total.rx)), stat('송신 / 초', bytes(total.tx))); network.append(stats); nodes.push(network); }
      nodes.push(table('네트워크 인터페이스', ['인터페이스', '수신 / 초', '송신 / 초'], data.network.filter(item => item !== total).map(item => [item.name || '—', bytes(item.rx), bytes(item.tx)])));
    } else if (data.kind === 'storage') {
      const volumes = section('볼륨'), cards = make('div', '', 'nas-admin-metrics');
      for (const item of data.volumes) {
        const card = make('div', '', 'nas-admin-volume'), title = make('div', '', 'nas-admin-row');
        title.append(make('h4', item.name || '볼륨'), status(item.status));
        const known = Number.isFinite(item.used) && Number.isFinite(item.total) && item.total > 0 && item.used <= item.total;
        card.append(title, make('p', item.type || '—', 'work-meta'), make('strong', bytes(item.used) + ' / ' + bytes(item.total), 'nas-admin-capacity'));
        const meter = make('progress'); meter.max = 100; meter.setAttribute('aria-label', (item.name || '볼륨') + ' 사용률');
        if (known) { meter.value = item.used / item.total * 100; card.append(meter); }
        card.append(make('p', known ? value(item.used / item.total * 100, '%') + ' 사용 · ' + bytes(item.total - item.used) + ' 남음' : '남은 용량 확인 불가', 'work-meta'));
        cards.append(card);
      }
      if (!data.volumes.length) cards.append(make('p', '표시할 항목이 없습니다.', 'work-meta'));
      volumes.append(cards); nodes.push(volumes);
      nodes.push(table('저장소 풀', ['이름', '상태', '형식', '사용 / 전체'], data.pools.map(item => [item.name || '—', status(item.status), storageType(item.type), bytes(item.used) + ' / ' + bytes(item.total)])),
        table('디스크', ['이름', '모델', '상태 / SMART', '온도', '용량'], data.disks.map(item => [item.name || '—', item.model || '—', [item.status === 'normal' ? '정상' : item.status, item.health].filter(Boolean).join(' / ') || '—', value(item.temperature, '°C'), bytes(item.total)])));
    } else {
      const summary = make('div', '', 'nas-admin-log-stats');
      const down = data.logs.filter(item => /\blink down\b/iu.test(item.message)).length, up = data.logs.filter(item => /\blink up\b/iu.test(item.message)).length;
      summary.append(stat('표시된 로그', data.logs.length + '건'));
      if (down + up) summary.append(stat('link down', down + '회', 'is-warning'), stat('link up', up + '회', 'is-good'));
      nodes.push(summary);
      const dates = new Map();
      for (const item of data.logs) {
        const match = item.time.match(/^(\d{4}[-/]\d{2}[-/]\d{2})[ T](.*)$/u), date = match?.[1] || '';
        if (!dates.has(date)) dates.set(date, []);
        const message = make('span', item.message || '—');
        const link = /\blink (up|down)\b/iu.exec(item.message);
        if (link) message.className = 'nas-admin-link ' + (link[1].toLowerCase() === 'up' ? 'is-good' : 'is-warning');
        dates.get(date).push([match?.[2] || item.time || '—', item.level || '—', message, item.user || '—']);
      }
      if (!dates.size) dates.set('', []);
      for (const [date, rows] of dates) nodes.push(table('최근 로그' + (date ? ' · ' + date : ''), ['시간', '수준', '내용', '사용자'], rows));
      $('nas-admin-previous').disabled = offset === 0;
      $('nas-admin-next').disabled = data.logs.length < 100 || data.total !== null && offset + data.logs.length >= data.total || offset >= 100000;
      $('nas-admin-page').textContent = data.logs.length ? (offset + 1) + '–' + (offset + data.logs.length) + (data.total === null ? '' : ' / ' + data.total) : '0개';
    }
    content.replaceChildren(...nodes); content.scrollTop = scroll; loaded.add(data.kind);
    $('nas-admin-checked').textContent = labels[data.kind] + ' 갱신 완료';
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
    page(view).setAttribute('aria-busy', 'true');
    $('nas-admin-checked').textContent = '불러오는 중…';
    try {
      const data = await api.nasAdminRead(view, offset);
      if (ticket !== request || account !== identity || !dialog.open) return;
      draw(data);
    } catch (error) {
      if (ticket !== request || account !== identity || !dialog.open) return;
      $('nas-admin-error').textContent = '조회 실패 · ' + error.message + (loaded.has(view) ? ' · 이전 표시값은 갱신되지 않았습니다.' : '');
      $('nas-admin-error').hidden = false;
      $('nas-admin-checked').textContent = '조회 실패 · 이전 값은 갱신되지 않았습니다.';
      // Avoid repeating permission/session failures every five seconds.
      return;
    } finally {
      if (ticket === request) { page(view).setAttribute('aria-busy', 'false'); busy = false; $('nas-admin-refresh').disabled = false; }
    }
    schedule();
  }
  function select(kind) {
    if (!capabilities.admin || !capabilities[kind]) return;
    ++request; busy = false; clearTimeout(timer); view = kind;
    $('nas-admin-title').textContent = 'NAS 관리 · ' + labels[kind];
    $('nas-admin-checked').textContent = '';
    $('nas-admin-pagination').hidden = kind !== 'logs';
    document.querySelector('.nas-admin-track').style.transform = 'translateX(-' + kinds.indexOf(kind) * 100 + '%)';
    for (const name of kinds) {
      page(name).inert = name !== kind;
      page(name).setAttribute('aria-hidden', String(name !== kind));
      page(name).setAttribute('aria-busy', 'false');
      if (!loaded.has(name)) {
        const placeholder = make('div', '', 'nas-admin-loading');
        placeholder.append(make('p', '불러오는 중…', 'work-meta'));
        if (name === 'resources') placeholder.append(metric('CPU 사용률', null, 'cpu'), metric('메모리 사용률', null, 'memory'));
        else placeholder.append(make('div', '—', 'nas-admin-stat'));
        page(name).replaceChildren(placeholder);
      }
      const button = $('nas-admin-tab-' + name);
      button.setAttribute('aria-selected', String(name === kind)); button.tabIndex = name === kind ? 0 : -1;
    }
    void refresh();
  }
  dialog.querySelectorAll('[data-nas-admin]').forEach(button => {
    const kind = button.dataset.nasAdmin;
    button.prepend(icon({ resources: 'activity', logs: 'copy', storage: 'dsm' }[kind]));
    button.addEventListener('click', () => select(kind));
    button.addEventListener('keydown', event => {
      const tabs = [...dialog.querySelectorAll('[data-nas-admin]')].filter(tab => !tab.disabled);
      const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
      if (!step && !['Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs.at(-1) : tabs[(tabs.indexOf(button) + step + tabs.length) % tabs.length];
      if (next) { select(next.dataset.nasAdmin); next.focus(); }
    });
  });
  $('nas-admin-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => { ++request; busy = false; clearTimeout(timer); loaded.clear(); offset = 0; for (const kind of kinds) { page(kind).replaceChildren(); page(kind).scrollTop = 0; } });
  $('nas-admin-refresh').replaceChildren(icon('sync'));
  $('nas-admin-refresh').addEventListener('click', () => void refresh());
  $('nas-admin-previous').addEventListener('click', () => { if (!busy) { offset = Math.max(0, offset - 100); void refresh(); } });
  $('nas-admin-next').addEventListener('click', () => { if (!busy) { offset += 100; void refresh(); } });
  return {
    get capabilities() { return capabilities; },
    open(kind) { if (capabilities.admin && capabilities[kind]) { if (!dialog.open) dialog.showModal(); select(kind); } },
    sync(state) {
      const key = state.connected && state.profile?.provider === 'synology' ? JSON.stringify([state.profile.url, state.profile.user]) : undefined;
      if (state.nasAdmin) {
        const value = key ? state.nasAdmin : {};
        const different = identity !== key || ['admin', 'resources', 'logs', 'storage'].some(name => !!capabilities[name] !== !!value[name]);
        if (!different) return;
        ++generation;
        if (dialog.open && (identity !== key || !value.admin)) dialog.close();
        identity = key;
        capabilities = value;
        dialog.querySelectorAll('[data-nas-admin]').forEach(button => { button.disabled = !value[button.dataset.nasAdmin]; });
        changed();
        return;
      }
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
