'use strict';

// Native drag positions use window logical pixels; DOM hit testing uses the
// zoomed page's CSS pixels. DOM drag events already contain CSS coordinates.
window.nasNativeDropPoint = function(position, scale = 100) {
  if (!Number.isFinite(position?.x) || !Number.isFinite(position?.y)) return;
  const zoom = Number.isFinite(scale) && scale > 0 ? scale / 100 : 1;
  return { x: position.x / zoom, y: position.y / zoom };
};

// Passing over a folder must not redirect an upload. Require a stationary hover
// and recheck the exact destination at release, independently of file selection.
window.createNasUploadDrop = function({ change, delay = 500, now = () => performance.now() }) {
  let hover, timer;
  function reset() {
    clearTimeout(timer); timer = undefined; hover = undefined;
    change(undefined);
  }
  function resolve(target, point, dropping = false) {
    if (!target) { reset(); return; }
    if (!target.folder) { reset(); change(target); return target; }
    const same = hover && hover.target.element === target.element && hover.target.path === target.path &&
      Number.isFinite(point?.x) && Number.isFinite(point?.y) &&
      Math.hypot(point.x - hover.x, point.y - hover.y) <= 8;
    if (!same) {
      reset();
      if (dropping || !Number.isFinite(point?.x) || !Number.isFinite(point?.y)) return;
      hover = { target, x: point.x, y: point.y, since: now() };
      const pending = hover;
      timer = setTimeout(() => {
        if (hover === pending) change(hover.target);
      }, delay);
    }
    const armed = now() - hover.since >= delay;
    change(armed ? target : undefined, armed ? undefined : target);
    return armed ? target : undefined;
  }
  return { resolve, reset };
};
