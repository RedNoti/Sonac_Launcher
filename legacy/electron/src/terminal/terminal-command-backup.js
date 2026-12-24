'use strict';

const { randomUUID } = require('node:crypto');
const FORMAT = 'sonac-terminal-commands';
const MAX_BYTES = 4 * 1024 * 1024;

function validateCommand(value) {
  const name = typeof value?.name === 'string' ? value.name.trim() : '';
  const category = typeof value?.category === 'string' ? value.category.trim().normalize('NFC') : '';
  const command = value?.command;
  if (!name || name.length > 60 || category.length > 40 || /\p{Cc}/u.test(name + category)) {
    throw new Error('이름은 60자, 분류는 40자 이내로 입력하세요.');
  }
  if (typeof command !== 'string' || !command.trim() || command.length > 4096 || /[\p{Cc}\u2028\u2029]/u.test(command)) {
    throw new Error('명령어를 4,096자 이내의 한 줄로 입력하세요.');
  }
  return { name, category, command };
}

function serialize(commands) {
  if (!Array.isArray(commands) || commands.length > 100) throw new Error('명령어는 최대 100개까지 백업할 수 있습니다.');
  return JSON.stringify({ format: FORMAT, version: 1, exportedAt: new Date().toISOString(),
    commands: commands.map(validateCommand) }, null, 2) + '\n';
}

function parse(bytes) {
  if (Buffer.byteLength(bytes) > MAX_BYTES) throw new Error('4MB 이하의 명령어 백업 파일을 선택하세요.');
  let value;
  try {
    const text = typeof bytes === 'string' ? bytes : new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    value = JSON.parse(text.replace(/^\uFEFF/u, ''));
  } catch { throw new Error('올바른 UTF-8 JSON 백업 파일을 선택하세요.'); }
  if (value?.format !== FORMAT || value.version !== 1 || !Array.isArray(value.commands) || value.commands.length > 100) {
    throw new Error('소낙 런처의 명령어 백업 파일을 선택하세요.');
  }
  return value.commands.map(validateCommand);
}

function merge(existing, imported) {
  const commands = [...existing];
  const fingerprint = item => JSON.stringify([item.name, item.category || '', item.command]);
  const known = new Set(commands.map(fingerprint));
  let added = 0, skipped = 0;
  for (const value of imported) {
    const item = validateCommand(value), key = fingerprint(item);
    if (known.has(key)) { skipped++; continue; }
    if (commands.length >= 100) throw new Error('합치면 100개를 초과합니다. 기존 명령어를 정리한 뒤 다시 불러오세요.');
    known.add(key);
    commands.push({ id: randomUUID(), ...item });
    added++;
  }
  return { commands, added, skipped };
}

module.exports = { MAX_BYTES, validateCommand, serialize, parse, merge };
