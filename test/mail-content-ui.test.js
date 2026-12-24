'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

class Element {
  constructor(tag) { this.tagName = tag; this.childNodes = []; this.attributes = {}; this.events = {}; this.className = ''; this.classList = { add: name => { this.className += ' ' + name; } }; }
  append(...nodes) { for (const node of nodes) { node.parentElement = this; this.childNodes.push(node); } }
  set textContent(value) { this.text = value; this.childNodes = []; }
  get textContent() { return (this.text || '') + this.childNodes.map(node => node.textContent).join(''); }
  setAttribute(name, value) { this.attributes[name] = value; }
  addEventListener(name, fn) { this.events[name] = fn; }
  contains(node) { return node === this || this.childNodes.some(child => child.contains(node)); }
  closest() { return this.tagName === 'a' && this.href ? this : this.parentElement?.closest(); }
  showModal() { this.open = true; }
  close() { this.open = false; this.events.close?.(); }
  focus() {}
  remove() { const parent = this.parentElement; if (parent) parent.childNodes = parent.childNodes.filter(node => node !== this); }
}
function fixture(known = true) {
  const document = { createElement: tag => new Element(tag), createTextNode: text => { const node = new Element('#text'); node.textContent = text; return node; }, body: new Element('body') };
  const window = {};
  vm.runInNewContext(fs.readFileSync('src/ui/mail/mail-content.js', 'utf8'), { window, document, URL, Promise });
  const opened = [], errors = [];
  const options = { reviewLink: async url => ({ url, host: new URL(url).hostname, known }), openLink: async (...args) => { opened.push(args); }, report: message => errors.push(message) };
  return { document, body: message => window.createMailBody(message, options), opened, errors };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
function find(root, tag) { if (root.tagName === tag) return root; for (const node of root.childNodes) { const result = find(node, tag); if (result) return result; } }
const clickLink = (body, anchor = find(body, 'a')) => body.events.click({ target: anchor, preventDefault() {} });

test('plain text activation URLs become clickable without truncating queries or treating text as HTML', async () => {
  const page = fixture();
  const url = 'https://example.test/activate?code=' + 'a'.repeat(500) + '&next=home';
  const body = page.body({ text: `Open (${url}). <script>neverExecute()</script>` });
  const anchor = find(body, 'a'); assert.equal(anchor.href, url);
  assert.equal(find(body, 'script'), undefined);
  clickLink(body); await tick();
  assert.deepEqual(page.opened, [[url, false]]);
});

test('unknown addresses require the styled warning; cancel never opens and proceed opens only after the choice', async () => {
  const page = fixture(false), body = page.body({ text: 'https://unfamiliar.example.test/activate' });
  clickLink(body); await tick();
  let dialog = find(page.document.body, 'dialog');
  assert.equal(dialog.open, true); assert.match(dialog.textContent, /unfamiliar.example.test/u);
  let actions = dialog.childNodes.at(-1).childNodes;
  assert.equal(actions[0].textContent, '안 하기'); assert.equal(actions[1].textContent, '접속하기');
  assert.deepEqual(page.opened, []); actions[0].onclick(); await tick();
  assert.deepEqual(page.opened, []);
  clickLink(body); await tick(); dialog = find(page.document.body, 'dialog');
  actions = dialog.childNodes.at(-1).childNodes; actions[1].onclick(); await tick();
  assert.deepEqual(page.opened, [['https://unfamiliar.example.test/activate', true]]);
});

test('mail images can be enlarged, external images are clickable, and unsafe sources/tags are discarded', async () => {
  const page = fixture();
  const body = page.body({ content: [
    { tag: 'a', href: 'https://example.test/linked', children: [{ text: 'https://example.test/linked' }] },
    { tag: 'img', src: 'https://example.test/picture.png', alt: 'Picture' },
    { tag: 'img', src: 'data:image/png;base64,iVBORw0KGgo=', alt: 'Logo' },
    { tag: 'img', src: 'data:image/svg+xml;base64,PHN2Zz4=' },
    { tag: 'script', children: [{ text: 'bad()' }] }, { tag: 'a', href: 'javascript:bad()', children: [{ text: 'invalid' }] }
  ] });
  const first = find(body, 'a'); assert.equal(find(first.childNodes[0], 'a'), undefined);
  assert.equal(body.childNodes.filter(node => node.tagName === 'a').length, 2);
  assert.equal(find(body, 'script'), undefined);
  const imageButton = find(body, 'button'); imageButton.onclick();
  const dialog = find(page.document.body, 'dialog'); assert.equal(dialog.open, true);
  assert.equal(find(dialog, 'img').src, 'data:image/png;base64,iVBORw0KGgo=');
  dialog.close(); assert.equal(find(page.document.body, 'dialog'), undefined);
  const external = body.childNodes.find(node => node.href?.endsWith('picture.png'));
  clickLink(body, external); await tick(); assert.equal(page.opened[0][0], external.href);
});
