'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { chatContext } = require('../src/ai/ai-context');

test('repeated immutable attachments are sent once while questions and edit IDs remain available', () => {
  const file = { id: 'fixture-id', name: 'source.js', text: 'original'.repeat(6000), editable: true };
  const turns = [
    { role: 'user', content: '설명해줘', attachments: [file] },
    { role: 'assistant', content: '설명입니다.' },
    { role: 'user', content: '이제 수정해줘', attachments: [file] }
  ];
  const before = JSON.stringify(turns);
  const context = chatContext(turns, '편집 규칙');
  const wire = JSON.stringify(context);
  assert.equal(wire.split(file.text).length - 1, 1);
  assert.equal(context.at(-1).content.includes('fixture-id'), true);
  assert.match(context.at(-1).content, /이제 수정해줘/);
  assert.match(context[0].content, /편집 규칙/);
  assert.equal(JSON.stringify(turns), before);
});

test('pruning older turns keeps complete retained attachment content and distinguishes changed content', () => {
  const file = { id: 'same', name: 'file', text: '첨부 본문' };
  const context = chatContext([
    { role: 'user', content: 'A'.repeat(100000), attachments: [file] },
    { role: 'assistant', content: 'B'.repeat(100000) },
    { role: 'user', content: '재첨부', attachments: [file] }
  ]);
  assert.equal(context.length, 2);
  assert.match(context[1].content, /첨부 본문/);
  const changed = chatContext([
    { role: 'user', content: '이전', attachments: [file] },
    { role: 'assistant', content: '확인' },
    { role: 'user', content: '새 버전', attachments: [{ ...file, text: '변경 본문' }] }
  ]);
  assert.match(changed[1].content, /첨부 본문/);
  assert.match(changed[3].content, /변경 본문/);
  assert.throws(() => chatContext([{ role: 'user', content: 'X'.repeat(180000) }]), /파일 수나 내용/);
});

test('automatic chat titles save locally without model or authentication requests', async () => {
  const source = fs.readFileSync(require.resolve('../src/main'), 'utf8');
  const history = { chats: [{ id: 'chat', messages: [{ role: 'user', content: '문서 수정 도와줘' }, { role: 'assistant', content: '네' }] }] };
  const account = { chatHistory: history };
  let handler;
  const context = vm.createContext({
    bind: (_name, callback) => { handler = callback; }, needAiAccount: () => account,
    current: account, serverSession: account, aiChatJob: undefined, aiManageChatBusy: false,
    aiConnection: () => { throw Error('Unexpected authentication'); },
    exaone: new Proxy({}, { get() { throw Error('Unexpected model request'); } }),
    saveAiHistory: async (state, chats) => { state.chats = chats; }
  });
  vm.runInContext(source.slice(source.indexOf("  bind('aiTitle'"), source.indexOf("  bind('aiCancel'")), context);
  assert.equal(await handler('chat'), '문서 수정 도와줘');
  assert.equal(history.chats[0].summarized, true);
  assert.equal(await handler('chat'), '문서 수정 도와줘');
});
