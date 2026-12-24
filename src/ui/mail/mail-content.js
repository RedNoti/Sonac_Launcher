'use strict';

// Build passive mail DOM nodes only. Sender HTML and attributes never enter the
// launcher document, and remote images open only when explicitly clicked.
window.createMailBody = function(message, { openLink, reviewLink, icon, report }) {
  const body = document.createElement('div');
  body.className = 'mail-read-text';
  const allowed = new Set(['p','div','span','strong','b','em','i','u','s','ul','ol','li','br','hr','h1','h2','h3','h4','blockquote','pre','code','table','thead','tbody','tfoot','tr','th','td']);
  const webUrl = value => {
    if (typeof value !== 'string' || value.length > 16384 || /[\u0000-\u0020\u007f]/u.test(value)) return;
    try { const url = new URL(value); if (['http:','https:'].includes(url.protocol) && !url.username && !url.password) return url.href; } catch {}
  };
  const link = (url, label) => {
    const node = document.createElement('a');
    node.href = url; node.textContent = label; node.title = url; node.rel = 'noopener noreferrer';
    return node;
  };
  function text(parent, value) {
    const pattern = /https?:\/\/[^\s<>"']+/gu;
    let offset = 0;
    for (const match of value.matchAll(pattern)) {
      let url = match[0].replace(/[.,;!]+$/u, '');
      while (url.endsWith(')') && (url.match(/\)/gu)?.length || 0) > (url.match(/\(/gu)?.length || 0)) url = url.slice(0, -1);
      parent.append(document.createTextNode(value.slice(offset, match.index)));
      const valid = webUrl(url);
      parent.append(valid ? link(valid, url) : document.createTextNode(url));
      offset = match.index + url.length;
    }
    parent.append(document.createTextNode(value.slice(offset)));
  }
  function enlarge(src, alt) {
    const dialog = document.createElement('dialog'); dialog.className = 'mail-image-dialog';
    const close = document.createElement('button'); close.type = 'button'; close.textContent = '닫기';
    const image = document.createElement('img'); image.src = src; image.alt = alt;
    close.onclick = () => dialog.close();
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
    dialog.append(close, image); document.body.append(dialog); dialog.showModal(); close.focus();
  }
  function confirmAddress(review) {
    return new Promise(resolve => {
      const dialog = document.createElement('dialog'); dialog.className = 'mail-link-warning';
      const mark = document.createElement('div'); mark.className = 'mail-link-warning-mark';
      if (icon) mark.append(icon('shieldAlert', 'currentColor'));
      const title = document.createElement('h2'); title.id = 'mail-link-warning-title'; title.textContent = '접속 주소를 확인해 주세요';
      dialog.setAttribute('aria-labelledby', title.id);
      const description = document.createElement('p'); description.id = 'mail-link-warning-description';
      description.textContent = '잘 알려진 서비스 주소로 확인되지 않았습니다. 사칭 사이트일 수 있으니 개인정보나 비밀번호를 입력하기 전에 주소를 확인해 주세요.';
      dialog.setAttribute('aria-describedby', description.id);
      const address = document.createElement('div'); address.className = 'mail-link-warning-address';
      const host = document.createElement('strong'); host.textContent = review.host;
      const url = document.createElement('p'); url.textContent = review.url;
      address.append(host, url);
      const actions = document.createElement('div'); actions.className = 'dialog-actions';
      const cancel = document.createElement('button'); cancel.type = 'button'; cancel.textContent = '안 하기';
      const proceed = document.createElement('button'); proceed.type = 'button'; proceed.className = 'primary'; proceed.textContent = '접속하기';
      let accepted = false;
      cancel.onclick = () => dialog.close();
      proceed.onclick = () => { accepted = true; dialog.close(); };
      dialog.addEventListener('close', () => { dialog.remove(); resolve(accepted); }, { once: true });
      actions.append(cancel, proceed); dialog.append(mark, title, description, address, actions);
      document.body.append(dialog); dialog.showModal(); cancel.focus();
    });
  }
  let navigating = false;
  async function visit(url) {
    if (navigating) return;
    navigating = true;
    try {
      const review = await reviewLink(url);
      if (review.known || await confirmAddress(review)) await openLink(review.url, !review.known);
    } finally { navigating = false; }
  }
  let remaining = 4000;
  function append(parent, nodes, depth = 0, inLink = false) {
    if (depth > 32 || !Array.isArray(nodes)) return;
    for (const item of nodes) {
      if (--remaining < 0) break;
      if (typeof item?.text === 'string') {
        if (inLink) parent.append(document.createTextNode(item.text)); else text(parent, item.text);
        continue;
      }
      if (item?.tag === 'img') {
        const alt = typeof item.alt === 'string' ? item.alt : '메일 이미지';
        const remote = webUrl(item.src);
        if (remote) {
          const placeholder = inLink ? document.createElement('span') : link(remote, '');
          placeholder.className = 'mail-image-link';
          placeholder.textContent = alt + ' · 이미지 보기 ↗';
          placeholder.title = remote;
          parent.append(placeholder);
        } else if (typeof item.src === 'string' && item.src.length <= 3*1024*1024 && /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+=*$/u.test(item.src)) {
          const image = document.createElement('img'); image.src = item.src; image.alt = alt; image.loading = 'lazy';
          if (inLink) parent.append(image);
          else {
            const button = document.createElement('button'); button.type = 'button'; button.className = 'mail-inline-image';
            button.setAttribute('aria-label', alt + ' 크게 보기'); button.append(image);
            button.onclick = () => enlarge(item.src, alt); parent.append(button);
          }
        }
      } else if (item?.tag === 'a') {
        const href = webUrl(item.href);
        if (!href || inLink) { append(parent, item.children, depth + 1, inLink); continue; }
        const node = link(href, ''); append(node, item.children, depth + 1, true);
        if (!node.childNodes.length) node.textContent = href;
        parent.append(node);
      } else if (allowed.has(item?.tag)) {
        const node = document.createElement(item.tag); append(node, item.children, depth + 1, inLink); parent.append(node);
      }
    }
  }
  if (Array.isArray(message.content) && message.content.length) { body.classList.add('mail-read-rich'); append(body, message.content); }
  else text(body, message.text || '');
  body.addEventListener('click', event => {
    const anchor = event.target.closest('a[href]');
    if (!anchor || !body.contains(anchor)) return;
    event.preventDefault();
    const url = webUrl(anchor.href);
    if (url) void Promise.resolve().then(() => visit(url)).catch(error => report(error.message));
  });
  return body;
};
