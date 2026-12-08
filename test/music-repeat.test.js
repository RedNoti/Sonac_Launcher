'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../src/ui/app.js'), 'utf8');

function player() {
  const tracks = [{ folder: '/album', name: 'first' }, { folder: '/album', name: 'last' }];
  const button = { dataset: {}, attributes: {}, setAttribute(key, value) { this.attributes[key] = value; }, addEventListener(event, fn) { this.click = fn; } };
  const media = { currentTime: 80, plays: 0, play() { this.plays++; return Promise.resolve(); } };
  const context = vm.createContext({
    musicRepeat: 'off', musicShuffle: false, players: { audio: { entries: tracks, selected: tracks[1], current: { slot: 0 } } },
    audioElements: [media], $: () => button, resetMusicPreload() {}, drawMusicTransport() {},
    moveMusic(offset) { context.moves.push(offset); }, moves: [], notice() {}
  });
  vm.runInContext(source.slice(source.indexOf('function nextMusicEntry() {'), source.indexOf('function moveMusic(offset) {')), context);
  const start = source.indexOf("$('music-repeat').addEventListener('click'");
  vm.runInContext(source.slice(start, source.indexOf('\nfunction musicLikeKey()', start)), context);
  return { context, button, media, tracks };
}

test('repeat cycles off, album, single track and back off with accessible labels', () => {
  const { context, button } = player();
  for (const [mode, label] of [['all', '전체 반복'], ['one', '한 곡 반복'], ['off', '반복 끔']]) {
    button.click();
    assert.equal(context.musicRepeat, mode);
    assert.equal(button.dataset.repeat, mode);
    assert.equal(button.attributes['aria-label'], label);
    assert.equal(button.attributes['aria-pressed'], String(mode !== 'off'));
  }
});

test('single repeat restarts the same media from zero even with shuffle enabled', () => {
  const { context, button, media } = player();
  button.click(); button.click();
  context.musicShuffle = true;
  const current = context.players.audio.current;
  context.finishMusicTrack();
  assert.equal(media.currentTime, 0);
  assert.equal(media.plays, 1);
  assert.equal(context.players.audio.current, current);
  assert.deepEqual(context.moves, []);
});

test('only album repeat wraps the queue; other modes preserve manual next behavior', () => {
  const { context, button, tracks } = player();
  assert.equal(context.nextMusicEntry(), undefined);
  button.click();
  assert.equal(context.nextMusicEntry(), tracks[0]);
  context.finishMusicTrack();
  assert.deepEqual(context.moves, [1]);
  button.click();
  assert.equal(context.nextMusicEntry(), undefined);
  context.players.audio.selected = tracks[0];
  assert.equal(context.nextMusicEntry(), tracks[1]);
});
