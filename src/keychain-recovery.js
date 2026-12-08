'use strict';
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execute = promisify(execFile);

function createKeychainRecovery({ platform = process.platform, ask, run = execute }) {
  let pending;
  return function recover() {
    if (platform !== 'darwin') return Promise.resolve(false);
    if (pending) return pending;
    pending = (async () => {
      const accepted = await ask({
        title: '키체인 인증이 필요합니다',
        message: '저장된 로그인 정보에 접근하지 못했습니다.',
        detail: '계속하면 macOS 시스템 키체인 인증을 요청합니다. 표시되는 시스템 창에서 Mac 로그인 암호를 입력해 주세요. 이미 잠금이 해제되어 있으면 암호창이 생략될 수 있습니다. 앱은 이 암호를 받거나 저장하지 않습니다.',
        confirm: true, requiredConfirmation: true, action: '키체인 인증'
      });
      if (accepted !== true) return false;
      try {
        // -u delegates password entry to macOS. Never pass -p, read stdin,
        // lock the user's Keychain, or modify access-control settings.
        await run('/usr/bin/security', ['unlock-keychain', '-u'], { timeout: 120000, maxBuffer: 16384 });
        return true;
      } catch { return false; }
    })().finally(() => { pending = undefined; });
    return pending;
  };
}
module.exports = { createKeychainRecovery };
