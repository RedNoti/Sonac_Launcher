'use strict';

(() => {
  let opened;
  function close(restoreFocus = false) {
    if (!opened) return;
    const { trigger, menu, container } = opened;
    opened = undefined;
    if (menu.hidePopover && menu.matches(':popover-open')) menu.hidePopover();
    menu.hidden = true;
    container.append(menu);
    trigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus && trigger.isConnected) trigger.focus();
  }
  window.closeServerProjectMenu = close;
  window.bindServerProjectMenu = (trigger, menu) => {
    menu.hidden = true;
    if (menu.showPopover) menu.setAttribute('popover', 'auto');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.addEventListener('click', () => {
      const wasOpen = opened?.trigger === trigger;
      close();
      if (wasOpen) return;
      const container = menu.parentElement;
      opened = { trigger, menu, container };
      // The top layer escapes the project's scrolling/clipping ancestors.
      // Older webviews use the body as a fixed-position portal instead.
      if (!menu.showPopover) document.body.append(menu);
      menu.hidden = false;
      if (menu.showPopover) menu.showPopover();
      trigger.setAttribute('aria-expanded', 'true');
      const margin = 10, gap = 6;
      const anchor = trigger.getBoundingClientRect();
      menu.style.maxWidth = Math.max(0, innerWidth - margin * 2) + 'px';
      const above = Math.max(0, anchor.top - margin - gap);
      const below = Math.max(0, innerHeight - anchor.bottom - margin - gap);
      menu.style.maxHeight = Math.max(above, below) + 'px';
      const rect = menu.getBoundingClientRect();
      const top = above >= rect.height || above > below ? anchor.top - rect.height - gap : anchor.bottom + gap;
      menu.style.left = Math.max(margin, Math.min(anchor.right - rect.width, innerWidth - rect.width - margin)) + 'px';
      menu.style.top = Math.max(margin, Math.min(top, innerHeight - rect.height - margin)) + 'px';
      menu.querySelector('button:not(:disabled)')?.focus({ preventScroll: true });
    });
    menu.addEventListener('click', event => {
      if (event.target.closest('button:not(:disabled)')) close(true);
    });
    menu.addEventListener('toggle', event => {
      if (event.newState === 'closed' && opened?.menu === menu && !menu.matches(':popover-open')) close();
    });
  };
  document.addEventListener('pointerdown', event => {
    if (opened && !opened.menu.contains(event.target) && !opened.trigger.contains(event.target)) close();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && opened) { event.preventDefault(); close(true); }
  });
  document.addEventListener('scroll', event => {
    if (opened && !opened.menu.contains(event.target)) close();
  }, true);
  window.addEventListener('resize', () => close());
})();
