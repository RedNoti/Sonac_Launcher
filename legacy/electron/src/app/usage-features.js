'use strict';

const features = ['nas', 'server', 'mail'];
const legacy = { nas: ['nas', 'mail'], server: ['server'], both: features, mail: ['mail'] };

function normalizeSelection(value) {
  const selected = Array.isArray(value) ? value : legacy[value];
  if (!selected?.length || selected.length > features.length ||
      new Set(selected).size !== selected.length || selected.some(item => !features.includes(item))) {
    throw new Error('사용할 기능을 하나 이상 선택하세요.');
  }
  return features.filter(item => selected.includes(item));
}

function savedFeatures(settings) {
  if (!settings?.usageMode) return [];
  return normalizeSelection(settings.usageFeatures ?? settings.usageMode);
}

function modeForFeatures(selected) {
  const value = normalizeSelection(selected);
  return value.includes('nas') ? value.includes('server') ? 'both' : 'nas'
    : value.includes('server') ? 'server' : 'mail';
}

module.exports = { normalizeSelection, savedFeatures, modeForFeatures };
