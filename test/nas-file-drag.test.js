'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const controller = fs.readFileSync(require.resolve('../src/ui/nas/file-drag.js'), 'utf8');
const source = fs.readFileSync(require.resolve('../src/ui/app.js'), 'utf8');
function fixture() {
  function node() {
    const listeners = {};
    return { listeners, addEventListener: (type, callback) => { listeners[type] = callback; },
      classList: { add() {}, remove() {}, toggle() {} }, style: {}, setAttribute() {}, append() {}, remove() {} };
  }
  const root = node(), document = node(), window = node(), item = node();
  root.contains = () => true; item.closest = () => item;
  document.body = node(); document.createElement = node;
  document.elementFromPoint = () => item; document.getSelection = () => null;
  const moves = [], highlighted = [];
  const page = vm.createContext({ window, document }); vm.runInContext(controller, page);
  const drag = { folder: '/share', paths: ['/share/a', '/share/b'] };
  let destination = { path: '/share/folder' };
  window.createNasFileDrag({ root, begin: () => drag, destination: () => destination,
    drop: (...args) => moves.push(args), clear() {}, highlight: target => highlighted.push(target), report: assert.fail });
  const event = (x = 0) => ({ target: item, button: 0, pointerId: 1, clientX: x, clientY: 0, preventDefault() {}, stopImmediatePropagation() {} });
  return { root, document, window, moves, highlighted, drag, event, invalid: () => { destination = undefined; } };
}
test('normal clicks do not move files; pointer drag moves the selected group and suppresses the following click', async () => {
  const f = fixture();
  f.root.listeners.pointerdown(f.event()); f.document.listeners.pointermove(f.event(3)); f.document.listeners.pointerup(f.event(3));
  assert.equal(f.moves.length, 0);
  f.root.listeners.pointerdown(f.event()); f.document.listeners.pointermove(f.event(30)); f.document.listeners.pointerup(f.event(30));
  await Promise.resolve();
  assert.equal(f.moves.length, 1); assert.equal(f.moves[0][0], f.drag);
  assert.equal(f.moves[0][1].path, '/share/folder');
  let prevented = false;
  f.root.listeners.click({ preventDefault() { prevented = true; }, stopImmediatePropagation() {} });
  assert.equal(prevented, true);
});
test('invalid destinations and cancelling a drag leave source files alone', async () => {
  for (const cancel of ['invalid', 'Escape', 'pointercancel', 'blur']) {
    const f = fixture(); f.root.listeners.pointerdown(f.event()); f.document.listeners.pointermove(f.event(30));
    if (cancel === 'invalid') f.invalid();
    if (cancel === 'Escape') f.document.listeners.keydown({ key: 'Escape', preventDefault() {} });
    if (cancel === 'pointercancel') f.document.listeners.pointercancel();
    if (cancel === 'blur') f.window.listeners.blur();
    f.document.listeners.pointerup(f.event(30)); await Promise.resolve();
    assert.equal(f.moves.length, 0, cancel);
  }
});
test('drop resolution accepts folder paths and rejects same-folder, self and descendant moves', () => {
  const page = vm.createContext({ canDropOnNas: () => true, browserPath: '/share', $: () => ({}) });
  vm.runInContext(source.slice(source.indexOf('function nasDropDestination('), source.indexOf('function highlightNasDrop(')), page);
  const drag = { folder: '/share', paths: ['/share/source'] };
  const resolve = path => page.nasDropDestination({ target: { closest: () => ({ dataset: { dropFolder: path } }) } }, false, drag);
  for (const path of ['/', '/share', '/share/source', '/share/source/subfolder']) assert.equal(resolve(path), undefined, path);
  assert.equal(resolve('/other/folder').path, '/other/folder');
  page.canDropOnNas = () => false; assert.equal(resolve('/other/folder'), undefined);
});
