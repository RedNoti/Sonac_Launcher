'use strict';
// Phone hardware and terminal examples belong to the offline guide only.
window.setSonacDevicePreview = device => {
  window.setSonacDevice(device);
  document.documentElement.toggleAttribute('data-device-preview', ['iphone', 'galaxy'].includes(device));
};
const guideStatus = document.createElement('div');
guideStatus.id = 'm-statusbar';
guideStatus.setAttribute('aria-hidden', 'true');
guideStatus.innerHTML = '<span>9:41</span><i class="m-cam"></i><span class="m-batt"><i></i></span>';
document.body.append(guideStatus);
document.addEventListener('click', event => {
  if (event.target.closest('#m-tabbar [data-m-tab]')) {
    document.getElementById('guide-terminal')?.remove();
    document.getElementById('guide-components')?.remove();
  }
}, true);
