'use strict';

function createNoticeDock(root, reducedMotion) {
  const entries = new Map();
  let order = [];
  let layingOut = false;
  let swapping = false;
  let gesture;
  let suppressClickUntil = 0;
  const visible = () => order.filter(element => !element.hidden && getComputedStyle(element).display !== 'none');
  function refresh() {
    if (layingOut) return;
    layingOut = true;
    const active = visible();
    const frontOpen = active[0]?.hasAttribute('data-details-open');
    root.toggleAttribute('data-front-open', !!frontOpen);
    for (const [element, controller] of entries) {
      const index = active.indexOf(element);
      if (index !== 0 && element.hasAttribute('data-details-open')) controller.collapse();
      element.dataset.stackPosition = index < 0 ? 'gone' : index === 0 ? 'front' : index === 1 ? 'back' : 'hidden';
      const inaccessible = index < 0 || index > 1 || (index > 0 && frontOpen);
      element.inert = inaccessible;
      element.setAttribute('aria-hidden', String(inaccessible));
      element.tabIndex = index === 1 && !frontOpen ? 0 : -1;
      const row = element.querySelector('.now-row');
      if (row) row.inert = index !== 0 || element.classList.contains('music-nowbar') && element.hasAttribute('data-details-open');
    }
    layingOut = false;
  }
  function rotate(target) {
    const active = visible();
    if (swapping || active.length < 2) return;
    const first = active[0];
    const next = target || active[1];
    const change = () => {
      first.style.removeProperty('--notice-y');
      order = [next, ...order.filter(item => item !== next && item !== first), first];
      swapping = false;
      refresh();
    };
    entries.get(first).collapse();
    if (reducedMotion.matches) return change();
    swapping = true;
    first.style.setProperty('--notice-y', '-74px');
    setTimeout(change, 230);
  }
  root.addEventListener('pointerdown', event => {
    const element = event.target.closest('.now-notice');
    if (!element || element !== visible()[0] || event.target.closest('input,select,textarea,button:not(.now-toggle),.now-detail:not(.music-now-detail)')) return;
    gesture = { element, pointer: event.pointerId, y: event.clientY, dy: 0, moved: false };
  });
  window.addEventListener('pointermove', event => {
    if (!gesture || gesture.pointer !== event.pointerId) return;
    gesture.dy = event.clientY - gesture.y;
    if (Math.abs(gesture.dy) > 8) gesture.moved = true;
    if (gesture.moved && !gesture.element.hasAttribute('data-details-open') && gesture.dy < 0 && visible().length > 1) {
      gesture.element.dataset.dragging = '';
      gesture.element.style.setProperty('--notice-y', gesture.dy * .7 + 'px');
    }
  });
  const endGesture = event => {
    if (!gesture || gesture.pointer !== event.pointerId) return;
    const { element, dy, moved } = gesture;
    gesture = undefined;
    delete element.dataset.dragging;
    element.style.removeProperty('--notice-y');
    if (event.type === 'pointercancel' || !moved) return;
    suppressClickUntil = performance.now() + 150;
    if (!element.hasAttribute('data-details-open') && dy < -40) rotate();
    else if (element.hasAttribute('data-details-open') && (document.documentElement.dataset.device ? dy < -50 : dy > 50)) entries.get(element).collapse();
  };
  window.addEventListener('pointerup', endGesture);
  window.addEventListener('pointercancel', endGesture);
  root.addEventListener('click', event => {
    if (performance.now() < suppressClickUntil) { event.preventDefault(); event.stopImmediatePropagation(); return; }
    const element = event.target.closest('.now-notice');
    if (element?.dataset.stackPosition === 'back') {
      event.preventDefault(); event.stopImmediatePropagation(); rotate(element);
    }
  }, true);
  root.addEventListener('keydown', event => {
    if (event.target.matches('.now-notice[data-stack-position="back"]') && ['Enter', ' '].includes(event.key)) {
      event.preventDefault(); rotate(event.target);
    }
  });
  new MutationObserver(refresh).observe(root, { subtree: true, attributes: true, attributeFilter: ['hidden', 'data-details-open'] });
  return {
    register(element, controller) { entries.set(element, controller); },
    enter(element, priority = true) {
      if (!order.includes(element)) priority ? order.unshift(element) : order.push(element);
      refresh();
    },
    leave(element) { order = order.filter(item => item !== element); refresh(); },
    refresh, rotate
  };
}
