'use strict';

// The mobile layer uses the same page and job controllers as the desktop UI.
(() => {
  const root = document.documentElement;
  const tabs = {};
  let bar, queued = false, press;
  const observer = new MutationObserver(schedule);

  window.setSonacDevice = device => {
    const enabled = ['iphone', 'galaxy'].includes(device);
    observer.disconnect();
    cancelPress();
    root.removeAttribute('data-m-keyboard');
    if (enabled) {
      root.dataset.device = device;
      createBar();
      setAiSidebar(false);
      // Watch page visibility and job controls, not streamed chat content.
      for (const id of ['usage-setup', 'signin', 'ai-login', 'home', 'browser', 'settings-page',
        'mail-page', 'ai-home', 'video-page', 'music-panel', 'server-home', 'github-page', 'sync-now']) {
        observer.observe($(id), { attributes: true, attributeFilter: ['hidden', 'disabled'] });
      }
      observer.observe($('sync-status'), { childList: true, characterData: true, subtree: true });
      observer.observe($('sync-task'), { attributes: true, attributeFilter: ['hidden', 'data-result'] });
    } else {
      delete root.dataset.device;
      root.removeAttribute('data-m-tabs');
    }
    schedule();
    window.dispatchEvent(new Event('resize'));
  };

  function createBar() {
    if (bar) return;
    bar = document.createElement('nav');
    bar.id = 'm-tabbar';
    bar.setAttribute('aria-label', '하단 메뉴');
    for (const [id, label, glyph] of [
      ['home', '홈', 'home'], ['files', '파일', 'files'], ['sync', '동기화', 'sync'],
      ['edit', '편집', 'pencil'], ['settings', '설정', 'account']
    ]) {
      const control = document.createElement('button');
      control.type = 'button';
      control.dataset.mTab = id;
      const mark = icon(glyph, 'currentColor');
      if (id === 'sync') {
        const orb = make('span', '', 'm-sync-orb');
        const dot = make('i', '', 'm-dot');
        dot.setAttribute('aria-hidden', 'true');
        orb.append(mark, dot);
        control.append(orb);
      } else control.append(mark);
      control.append(document.createTextNode(label));
      bar.append(control);
      tabs[id] = control;
    }
    document.body.append(bar);
    tabs.home.onclick = () => goHome();
    tabs.files.onclick = () => {
      if (browserMode === 'remote') return;
      if (transferring) return toast('파일 전송이 끝난 뒤 다시 열어 주세요.');
      navigate(() => {
        leavePages();
        servicePage = undefined;
        enterBrowser('remote', state.settings.remote || '/');
      }, 'enter');
    };
    tabs.sync.onclick = () => $('sync-now').click();
    tabs.edit.onclick = () => goHome(openEditor);
    tabs.settings.onclick = () => {
      if (settingsOpen || pageTransition) return;
      if (transferring) return toast('파일 전송이 끝난 뒤 설정을 열어 주세요.');
      if (browserMode) resetBrowser();
      openSettings();
    };
  }

  function leavePages() {
    document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close());
    if (videoOpen) {
      videoOpen = false;
      stopMedia('video');
      if (fileVideoReturn) {
        players.video = fileVideoReturn.player;
        fileVideoReturn = undefined;
        drawVideoLibrary(players.video);
      }
    }
    if (browserMode) resetBrowser();
    settingsOpen = githubOpen = mailOpen = musicOpen = false;
  }

  function goHome(after) {
    if (transferring) return toast('파일 전송이 끝난 뒤 홈으로 이동해 주세요.');
    navigate(() => {
      leavePages();
      servicePage = !state.connected && state.serverUpdaterAccount ? 'server' : undefined;
      showPage();
      $('home').scrollTo({ top: 0 });
      if (after) after();
      else (state.usageMode === 'mail' ? $('mail-page').querySelector('h1') : $('home').querySelector('h1'))?.focus();
    });
  }

  function schedule() {
    if (queued || !root.dataset.device) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; sync(); });
  }

  function sync() {
    const on = !!root.dataset.device && !!state &&
      !!(state.connected || state.serverUpdaterAccount || state.usageMode === 'mail') &&
      $('usage-setup').hidden && $('signin').hidden && $('ai-login').hidden && browserMode !== 'picker';
    root.toggleAttribute('data-m-tabs', on);
    document.body.toggleAttribute('data-m-mail-solo', state?.usageMode === 'mail');
    if (!on || !bar) return;
    for (const id of ['files', 'sync', 'edit']) tabs[id].hidden = !state.connected;
    bar.style.gridTemplateColumns = 'repeat(' + (state.connected ? 5 : 2) + ',1fr)';
    const current = !$('settings-page').hidden ? 'settings' : !$('browser').hidden ? 'files'
      : !$('home').hidden || state.usageMode === 'mail' && !$('mail-page').hidden ? 'home' : '';
    for (const [id, control] of Object.entries(tabs)) {
      if (id === current) control.setAttribute('aria-current', 'page');
      else control.removeAttribute('aria-current');
    }
    const running = $('sync-now').disabled || !!syncRun;
    tabs.sync.disabled = running;
    tabs.sync.toggleAttribute('data-running', running);
    tabs.sync.dataset.tone = state.sync?.errors || $('sync-task').dataset.result === 'error' ? 'error' : 'ok';
    tabs.sync.setAttribute('aria-label', '동기화 · ' + ($('sync-status').textContent || '대기'));
  }

  // Focus alone does not imply a software keyboard (for example, a hardware keyboard).
  const viewport = window.visualViewport;
  const typing = element => element?.matches?.('textarea,input:not([type=checkbox]):not([type=range]):not([type=radio]),[contenteditable="true"]');
  const updateKeyboard = () => root.toggleAttribute('data-m-keyboard', !!root.dataset.device &&
    typing(document.activeElement) && !!viewport && window.innerHeight - viewport.height > 120);
  viewport?.addEventListener('resize', updateKeyboard);
  document.addEventListener('focusin', updateKeyboard);
  document.addEventListener('focusout', () => root.removeAttribute('data-m-keyboard'));

  function cancelPress() { clearTimeout(press?.timer); press = undefined; }
  document.addEventListener('pointerdown', event => {
    if (!root.dataset.device || event.pointerType !== 'touch' || !event.isPrimary) return;
    const target = event.target.closest('#browser-results [data-file-path]');
    if (!target) return;
    cancelPress();
    const { clientX: x, clientY: y } = event;
    press = { x, y, timer: setTimeout(() => {
      target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      press = undefined;
    }, 500) };
  });
  document.addEventListener('pointermove', event => {
    if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) cancelPress();
  });
  document.addEventListener('pointerup', cancelPress);
  document.addEventListener('pointercancel', cancelPress);
  document.addEventListener('scroll', cancelPress, true);
  document.addEventListener('contextmenu', cancelPress);
  document.addEventListener('click', event => {
    if (root.dataset.device && event.target.closest('#ai-chat-list button:first-child, #ai-new-chat')) setAiSidebar(false);
  });

  const phone = matchMedia('(max-width: 600px) and (pointer: coarse)');
  const detect = () => {
    if (window.self === window.top) window.setSonacDevice(phone.matches ? /iPhone|iPod/.test(navigator.userAgent) ? 'iphone' : 'galaxy' : undefined);
  };
  phone.addEventListener('change', detect);
  detect();
})();
