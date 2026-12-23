'use strict';

// Resize individual controls and spacing so content reflows at native resolution.
(() => {
  let frame;
  function fit() {
    frame = undefined;
    const root = document.documentElement;
    const mobile = root.hasAttribute('data-device') || innerWidth < 900;
    const density = mobile ? 1 : Math.max(.9, Math.min(1.2, innerWidth / 1440, innerHeight / 850));
    const values = { '--control-small': 39, '--control-medium': 47, '--control-large': 56,
      '--ui-font-size': 16, '--ui-detail-size': 14, '--ui-caption-size': 12, '--ui-heading-size': 25,
      '--ui-space': 16 };
    for (const [name, size] of Object.entries(values)) {
      root.style.setProperty(name, (size * density).toFixed(2) + 'px');
    }
  }
  const schedule = () => { if (!frame) frame = requestAnimationFrame(fit); };
  window.addEventListener('resize', schedule);
  new MutationObserver(schedule).observe(document.documentElement, { attributes: true, attributeFilter: ['data-device'] });
  fit();
})();
