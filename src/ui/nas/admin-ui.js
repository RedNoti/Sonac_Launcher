'use strict';

function nasCapacity(number) {
  if (!Number.isFinite(number) || number < 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let index = Math.min(units.length - 1, Math.max(0, Math.floor(Math.log10(number || 1) / 3)));
  let amount = number / 1000 ** index;
  if (Number(amount.toFixed(1)) >= 1000 && index < units.length - 1) { index++; amount = number / 1000 ** index; }
  return amount.toLocaleString('ko-KR', { maximumFractionDigits: 1 }) + ' ' + units[index];
}

function nasStorageModel(data) {
  const volumes = data.volumes || [], pools = data.pools || [], disks = data.disks || [];
  const linkedDisks = new Set(), linkedPools = new Set();
  const capacity = item => {
    const total = Number.isFinite(item.total) && item.total >= 0 ? item.total : null;
    const known = total > 0 && Number.isFinite(item.used) && item.used >= 0 && item.used <= total;
    return { total, used: known ? item.used : null, free: known ? total - item.used : null,
      percent: known ? item.used / total * 100 : null };
  };
  const diskName = disk => {
    const match = /^(?:drive|disk|드라이브|디스크)\s*(\d+)$/iu.exec(disk.name || '') || /^(?:sata|disk)(\d+)$/iu.exec(disk.id || '');
    return match ? '디스크 ' + match[1] : disk.name || disk.id || '디스크';
  };
  const cards = volumes.map(volume => {
    const matches = pools.filter(pool => (volume.id && pool.volumeIds?.includes(volume.id)) ||
      (volume.poolPath && [pool.id, pool.spacePath].filter(Boolean).includes(volume.poolPath)));
    const pool = matches.length === 1 ? matches[0] : undefined;
    const members = pool ? disks.filter(disk => disk.id && pool.diskIds?.includes(disk.id)) : [];
    if (pool) linkedPools.add(pool);
    members.forEach(disk => linkedDisks.add(disk));
    const siblings = pool ? volumes.filter(item => (item.id && pool.volumeIds?.includes(item.id)) ||
      (item.poolPath && [pool.id, pool.spacePath].filter(Boolean).includes(item.poolPath))) : [];
    return { title: members.length === 1 && siblings.length === 1 ? diskName(members[0]) : volume.name || '볼륨',
      path: volume.name, status: volume.status, type: volume.type, pool, disks: members, ...capacity(volume) };
  });
  for (const pool of pools) if (!linkedPools.has(pool)) cards.push({ title: pool.name || '저장소 풀', status: pool.status,
    pool, disks: [], type: pool.type, total: pool.total, used: null, free: null, percent: null, note: '볼륨 사용량 연결 정보 없음' });
  for (const disk of disks) if (!linkedDisks.has(disk)) cards.push({ title: diskName(disk), status: disk.status,
    disks: [disk], total: disk.total, used: null, free: null, percent: null, note: '볼륨 사용량 연결 정보 없음' });
  const capacities = volumes.map(capacity);
  const sum = field => capacities.length && capacities.every(item => item[field] !== null) ? capacities.reduce((n, item) => n + item[field], 0) : null;
  return { cards, summary: { total: sum('total'), used: sum('used'), free: sum('free') } };
}

window.createNasAdminUI = ({ api, make, icon, changed }) => {
  const $ = id => document.getElementById(id);
  const labels = { resources: '리소스 모니터', logs: '로그 센터', storage: '저장소 관리자' };
  const dialog = $('nas-admin-dialog');
  let identity, generation = 0, request = 0, timer, view = 'resources', offset = 0, busy = false, capabilities = {};
  const value = (number, suffix = '') => number === null || number === undefined ? '—' : Number(number).toLocaleString('ko-KR', { maximumFractionDigits: 1 }) + suffix;
  const bytes = nasCapacity;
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
  function storageView(data) {
    const model = nasStorageModel(data), summary = make('div', '', 'nas-storage-summary');
    summary.setAttribute('aria-label', '전체 볼륨 용량 요약');
    for (const [label, key] of [['전체 용량', 'total'], ['사용 중', 'used'], ['남은 용량', 'free']]) {
      const item = stat(label, bytes(model.summary[key]), 'nas-storage-summary-' + key);
      summary.append(item);
    }
    const cards = make('div', '', 'nas-storage-grid');
    const chip = (label, content, tone = '') => {
      const item = make('span', '', 'nas-storage-chip ' + tone);
      const value = make('b'); value.append(content || '확인 불가');
      item.append(make('span', label), value); return item;
    };
    for (const item of model.cards) {
      const card = make('article', '', 'nas-storage-card');
      const healthy = ['normal', 'pool_normal', 'volume_normal'].includes(item.status);
      const header = make('header', '', 'nas-storage-heading');
      header.append(make('h3', item.title), status(healthy ? 'normal' : item.status));
      if (item.path && item.path !== item.title) header.append(make('span', item.path, 'nas-storage-path'));
      const main = make('div', '', 'nas-storage-main');
      const percent = item.percent, known = percent !== null;
      const tone = !known ? 'unknown' : percent >= 90 ? 'danger' : percent >= 75 ? 'warning' : 'used';
      card.dataset.tone = tone;
      const ring = make('div', '', 'nas-storage-donut');
      ring.setAttribute('role', 'img');
      ring.setAttribute('aria-label', item.title + (known ? ' 사용률 ' + value(percent, '%') + ', 사용 ' + bytes(item.used) + ', 남음 ' + bytes(item.free) : ' 사용량 확인 불가'));
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 170 170'); svg.setAttribute('aria-hidden', 'true');
      for (const name of ['track', 'arc']) {
        const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        for (const [key, v] of Object.entries({ cx:85, cy:85, r:70, pathLength:100 })) circle.setAttribute(key, v);
        circle.setAttribute('class', 'nas-storage-' + name);
        if (name === 'arc') {
          circle.setAttribute('stroke-dasharray', '100 100');
          circle.style.setProperty('--storage-offset', String(100 - (percent ?? 0)));
          if (!known || percent === 0) circle.setAttribute('visibility', 'hidden');
        }
        svg.append(circle);
      }
      const center = make('div', '', 'nas-storage-center');
      center.append(make('strong', known ? value(percent, '%') : '—'), make('span', known ? '사용 중' : '확인 불가'));
      ring.append(svg, center);
      const legend = make('div', '', 'nas-storage-legend');
      for (const [label, key] of [['사용 중', 'used'], ['남음', 'free'], ['전체', 'total']]) {
        const row = make('div', '', 'nas-storage-amount nas-storage-amount-' + key);
        row.append(make('span', label), make('strong', bytes(item[key]))); legend.append(row);
      }
      main.append(ring, legend); card.append(header, main);
      if (item.note) card.append(make('p', item.note, 'work-meta'));
      const metadata = make('div', '', 'nas-storage-meta');
      if (item.pool) metadata.append(chip('풀', item.pool.name), chip('구성', storageType(item.pool.type)));
      if (item.type && item.type !== item.pool?.type) metadata.append(chip('형식', item.type));
      for (const disk of item.disks) {
        if (item.disks.length > 1) metadata.append(chip('디스크', (disk.name || disk.id || '').replace(/^(?:Drive|Disk|드라이브)\s*/iu, '디스크 ')));
        metadata.append(chip('모델', disk.model), chip('SMART', disk.health === 'normal' ? '정상' : disk.health, disk.health === 'normal' ? 'is-good' : 'is-warning'),
          chip('온도', value(disk.temperature, '°C')));
      }
      if (metadata.childElementCount) card.append(metadata);
      cards.append(card);
    }
    if (!model.cards.length) cards.append(make('p', '표시할 저장소 정보가 없습니다.', 'work-meta'));
    const note = make('p', '볼륨 기준 · 1 TB = 1,000 GB', 'nas-storage-note work-meta');
    return [summary, note, cards];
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
      nodes.push(...storageView(data));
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
