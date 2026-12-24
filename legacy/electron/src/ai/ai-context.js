'use strict';

const { withAttachments } = require('./ai-attachments');

const responsePrompt = '사용자의 질문에 바로 필요한 답을 간결하게 제시하세요. 단순한 인사나 사실 질문은 짧게 답하고 불필요한 서론·반복·추측을 피하세요. 사용자가 상세한 설명이나 완전한 코드·파일 수정을 요청하면 필요한 내용을 생략하지 마세요.';

function chatContext(turns, editingPrompt = '') {
  const system = [responsePrompt, editingPrompt].filter(Boolean).join('\n\n');
  const selected = turns.slice();
  while (selected.length) {
    const seen = new Set();
    const messages = selected.map(turn => ({ role: turn.role, content: withAttachments(turn, seen) }));
    if (system.length + messages.reduce((length, turn) => length + turn.content.length, 0) <= 180000) {
      return [{ role: 'system', content: system }, ...messages];
    }
    if (selected.length <= 2) break;
    selected.splice(0, 2);
  }
  throw new Error('첨부 내용을 한 번에 보낼 수 없습니다. 파일 수나 내용을 줄여 다시 보내세요.');
}

module.exports = { chatContext };
