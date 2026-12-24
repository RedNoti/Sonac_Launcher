'use strict';

// Keep NAS-internal moves inside the webview. Tauri's native drag/drop handler
// owns OS file paths and can consume HTML5 drag events, so use pointer events.
window.createNasFileDrag = function({ root, begin, destination, drop, highlight, clear, report }) {
  let pending;
  let active;
  let ghost;
  let suppressClickUntil = 0;
  function point(event) {
    const element = document.elementFromPoint(event.clientX, event.clientY);
    return element && root.contains(element) ? destination(element, active.drag) : undefined;
  }
  function cleanup() {
    const drag = active || pending;
    active = pending = undefined;
    ghost?.remove(); ghost = undefined;
    document.body.classList.remove('nas-pointer-dragging');
    clear();
    try { if (drag?.item.hasPointerCapture?.(drag.pointerId)) drag.item.releasePointerCapture(drag.pointerId); } catch {}
  }
  root.addEventListener('pointerdown', event => {
    if (event.button !== 0 || event.isPrimary === false || event.pointerType === 'touch') return;
    const item = event.target.closest('[data-file-path]');
    if (!item) return;
    const drag = begin(item);
    if (drag) pending = { item, drag, pointerId: event.pointerId, x: event.clientX, y: event.clientY };
  });
  document.addEventListener('pointermove', event => {
    const candidate = active || pending;
    if (!candidate || event.pointerId !== candidate.pointerId) return;
    if (!active) {
      if (Math.hypot(event.clientX - candidate.x, event.clientY - candidate.y) < 6) return;
      active = pending; pending = undefined;
      active.item.setPointerCapture?.(event.pointerId);
      document.getSelection()?.removeAllRanges();
      document.body.classList.add('nas-pointer-dragging');
      ghost = document.createElement('div'); ghost.className = 'nas-drag-ghost';
      ghost.textContent = active.drag.paths.length + '개 항목 이동';
      ghost.setAttribute('aria-hidden', 'true'); document.body.append(ghost);
    }
    event.preventDefault();
    ghost.style.left = (event.clientX + 16) + 'px'; ghost.style.top = (event.clientY + 16) + 'px';
    const target = point(event);
    clear(); if (target) highlight(target);
    ghost.classList.toggle('invalid', !target);
  }, { passive: false });
  document.addEventListener('pointerup', event => {
    if ((active || pending)?.pointerId !== event.pointerId) return;
    if (!active) { cleanup(); return; }
    const drag = active.drag, target = point(event);
    event.preventDefault(); suppressClickUntil = Date.now() + 350;
    cleanup();
    if (target) void Promise.resolve().then(() => drop(drag, target)).catch(error => report(error.message));
  });
  document.addEventListener('pointercancel', cleanup);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && (active || pending)) { event.preventDefault(); cleanup(); }
  });
  window.addEventListener('blur', cleanup);
  root.addEventListener('click', event => {
    if (Date.now() < suppressClickUntil) {
      suppressClickUntil = 0; event.preventDefault(); event.stopImmediatePropagation();
    }
  }, true);
  return { cancel: cleanup };
};
