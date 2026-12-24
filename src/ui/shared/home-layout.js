'use strict';

// Run only when the viewport or the menu/folder structure changes.
// Text and controls keep their native sizes while tiles use spare space.
window.fitHomeLayout = (home, groups, folders) => {
  let frame;
  function fit() {
    frame = undefined;
    if (home.hidden || !home.clientHeight) return;
    if (home.clientWidth <= 900) {
      home.style.removeProperty('--home-fit-size');
      return;
    }
    const windows = document.body.dataset.platform === 'win32';
    const minimum = windows ? 112 : 104;
    const preferred = Math.round(Math.min(windows ? 188 : 180,
      Math.max(minimum, (home.querySelector('.home-content')?.clientWidth || home.clientWidth) * .11)));
    const fits = size => {
      home.style.setProperty('--home-fit-size', size + 'px');
      return home.scrollHeight <= home.clientHeight + 1 && home.scrollWidth <= home.clientWidth + 1;
    };
    // Preserve readable tiles if there are too many folders to fit at all.
    if (!fits(minimum)) return;
    let low = minimum, high = preferred;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (fits(middle)) low = middle;
      else high = middle - 1;
    }
    fits(low);
  }
  const schedule = () => { if (!frame) frame = requestAnimationFrame(fit); };
  new ResizeObserver(schedule).observe(home);
  const changed = new MutationObserver(schedule);
  changed.observe(groups, { childList: true, subtree: true });
  changed.observe(folders, { childList: true, subtree: true });
  document.fonts.ready.then(schedule);
  schedule();
};
