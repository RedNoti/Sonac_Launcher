'use strict';

const fs = require('node:fs/promises');
const { sha256 } = require('../updates/update-manifest');

const policy = value => ['ask', 'replace', 'keep'].includes(value) ? value : 'ask';
async function decideConflict(row, { preference, interactive, ask, remember, signal }) {
  signal?.throwIfAborted();
  const remote = row.remoteModified;
  // A file timestamp is an ordering hint, not a content/version guarantee.
  if (Number.isFinite(remote) && remote > row.localModified + 1000) return true;
  const selected = policy(preference());
  if (selected !== 'ask') return selected === 'replace';
  if (!interactive) return false;
  const answer = await ask(row);
  signal?.throwIfAborted();
  if (!answer || !['keep', 'replace'].includes(answer.value)) return false;
  if (answer.applyToRemaining) await remember(answer.value);
  signal?.throwIfAborted();
  return answer.value === 'replace';
}

// Called again after the choice, before publishing the staged download.
async function unchanged(file, snapshot) {
  const info = await fs.lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size !== snapshot.size ||
      info.mtimeMs !== snapshot.mtimeMs || await sha256(file) !== snapshot.hash) {
    throw new Error('확인하는 동안 PC 파일이 변경되어 보존했습니다. · ' + file);
  }
}

module.exports = { policy, decideConflict, unchanged };
