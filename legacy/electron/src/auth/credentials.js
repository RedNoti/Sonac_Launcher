'use strict';

function temporarilyUnavailable(error) {
  return /temporarily unavailable|encryption.*not available/iu.test(error?.message || '');
}

async function protectedOperation(safeStorage, operation, value, { recover, onFailure } = {}) {
  const perform = async () => {
    if (!await safeStorage.isAsyncEncryptionAvailable()) throw new Error('Encryption temporarily unavailable');
    return safeStorage[operation + 'StringAsync'](value);
  };
  try { return await perform(); } catch (error) {
    if (!temporarilyUnavailable(error)) throw error;
    // Retry only after the user explicitly requests system Keychain authentication.
    const recovered = !!(recover && await recover());
    if (recovered) {
      try { return await perform(); } catch (retryError) {
        if (!temporarilyUnavailable(retryError)) throw retryError;
      }
    }
    const failure = new Error('로그인 정보를 읽거나 저장할 수 없습니다. 키체인 접근을 허용한 뒤 다시 시도하세요.', { cause: error });
    failure.code = 'CREDENTIAL_STORAGE_UNAVAILABLE';
    if (onFailure && recovered) await onFailure(failure);
    throw failure;
  }
}

function profileBinding(profile) {
  return JSON.stringify([profile.provider, profile.url, profile.user, profile.pin || '']);
}

function wrapped(record) {
  return record?.version === 2 && typeof record.ciphertext === 'string' && record.ciphertext.length <= 32768;
}

async function seal(safeStorage, binding, value, options) {
  const ciphertext = await protectedOperation(safeStorage, 'encrypt', JSON.stringify({ binding, value }), options);
  return { version: 2, ciphertext: ciphertext.toString('base64') };
}

async function unseal(safeStorage, record, binding, options) {
  if (!wrapped(record)) throw new Error('보안 설정이 변경되었습니다. 다시 로그인하세요.');
  const { result } = await protectedOperation(safeStorage, 'decrypt', Buffer.from(record.ciphertext, 'base64'), options);
  const saved = JSON.parse(result);
  if (saved.binding !== binding) throw new Error('저장된 로그인 정보가 이 계정 또는 서버와 일치하지 않습니다.');
  return saved.value;
}

module.exports = { profileBinding, wrapped, seal, unseal, protectedOperation };
