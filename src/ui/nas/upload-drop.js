'use strict';

// Native drag positions use window logical pixels; DOM hit testing uses the
// zoomed page's CSS pixels. DOM drag events already contain CSS coordinates.
window.nasNativeDropPoint = function(position, scale = 100) {
  if (!Number.isFinite(position?.x) || !Number.isFinite(position?.y)) return;
  const zoom = Number.isFinite(scale) && scale > 0 ? scale / 100 : 1;
  return { x: position.x / zoom, y: position.y / zoom };
};

// The final pointer position is authoritative. A folder that was crossed or
// selected earlier must never be reused as the upload destination.
window.createNasUploadDrop = function({ change }) {
  function reset() { change(undefined); }
  function resolve(target) {
    change(target);
    return target;
  }
  return { resolve, reset };
};
