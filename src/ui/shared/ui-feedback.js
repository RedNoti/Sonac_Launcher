'use strict';

document.addEventListener('DOMContentLoaded', () => {
  const backIds = ['server-login-back','ai-login-back','ai-back','server-home-back','settings-back','github-home','browser-home','video-back','music-back','terminal-home'];
  const homeIds = new Set(['ai-back','server-home-back','github-home','browser-home','video-back','music-back','terminal-home']);
  for (const id of backIds) {
    const button = document.getElementById(id);
    if (!button) continue;
    const label = homeIds.has(id) ? '홈으로' : button.getAttribute('aria-label') || button.textContent.trim() || '뒤로가기';
    button.setAttribute('aria-label', label); button.title = label;
    const dynamicLabel = id === 'browser-home' && document.getElementById('browser-home-label');
    button.replaceChildren(icon(homeIds.has(id) ? 'home' : 'chevron'));
    if (dynamicLabel) { dynamicLabel.hidden = true; button.append(dynamicLabel); }
    button.classList.add('sonac-back');
  }
  for (const button of document.querySelectorAll('button.close, #nas-admin-close')) {
    if (button.textContent.trim() === '×') button.replaceChildren(icon('close'));
  }
  const selector = '.notice,.work-meta,.work-empty,[role="status"],#ai-status,#mail-status,#mail-nas-status,#mail-send-status,#video-loading,.media-loading,.nas-admin-loading p';
  const loading = /(?:불러오[는고]|읽는|준비하는|준비|연결|확인|분석|로딩|처리|저장|수신|동기화|읽는).*중(?:…|\.{3})?$/u;
  function update(element) {
    if (!(element instanceof Element)) return;
    const items = element.matches(selector) ? [element] : [];
    items.push(...element.querySelectorAll(selector));
    for (const item of items) {
      const text = item.textContent.trim();
      const busy = loading.test(text) && !item.closest('.ai-message,.mail-read-text,.nas-admin-content table');
      item.toggleAttribute('data-loading-ui', busy);
      if (busy) {
        item.setAttribute('aria-label', text); item.setAttribute('aria-busy', 'true');
      } else if (item.hasAttribute('aria-busy')) {
        item.removeAttribute('aria-busy'); item.removeAttribute('aria-label');
      }
    }
  }
  update(document.body);
  new MutationObserver(records => {
    const changed = new Set(records.map(record => record.target.nodeType === Node.TEXT_NODE ? record.target.parentElement : record.target));
    for (const node of changed) update(node);
  }).observe(document.body, { childList: true, characterData: true, subtree: true });
});
