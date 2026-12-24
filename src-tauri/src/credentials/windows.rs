//! Windows Generic Credentials have a 2,560-byte blob limit. A small pointer
//! record commits a generation only after every UTF-8 chunk has been written.
use super::Result;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const PREFIX: &str = "sonac-keyring-v1:";
const CHUNK_BYTES: usize = 2048;
const MAX_BYTES: usize = 65536;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Header {
    generation: uuid::Uuid,
    parts: usize,
    bytes: usize,
    sha256: String,
}

trait Vault {
    fn password(&self, key: &str) -> Result<Option<String>>;
    fn secret(&self, key: &str) -> Result<Option<Vec<u8>>>;
    fn put_password(&self, key: &str, value: &str) -> Result<()>;
    fn put_secret(&self, key: &str, value: &[u8]) -> Result<()>;
    fn remove(&self, key: &str) -> Result<()>;
}

fn header(record: &str) -> Result<Option<Header>> {
    let Some(value) = record.strip_prefix(PREFIX) else { return Ok(None); };
    let value: Header = serde_json::from_str(value)
        .map_err(|_| "저장된 계정 정보의 형식을 확인할 수 없습니다.")?;
    if value.bytes == 0 || value.bytes > MAX_BYTES
        || value.parts != value.bytes.div_ceil(CHUNK_BYTES)
        || value.sha256.len() != 64
        || !value.sha256.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("저장된 계정 정보의 크기를 확인할 수 없습니다.".into());
    }
    Ok(Some(value))
}

fn part_key(id: &str, header: &Header, index: usize) -> String {
    format!("chunk:{:x}:{}:{index}", Sha256::digest(id.as_bytes()), header.generation)
}

fn remove_parts(vault: &impl Vault, id: &str, header: &Header) -> Result<()> {
    let mut failure = None;
    for index in 0..header.parts {
        if let Err(error) = vault.remove(&part_key(id, header, index)) {
            failure.get_or_insert(error);
        }
    }
    failure.map_or(Ok(()), Err)
}

fn load(vault: &impl Vault, id: &str) -> Result<Option<String>> {
    // A second process may commit another generation during this read.
    for _ in 0..3 {
        let Some(record) = vault.password(id)? else { return Ok(None); };
        let Some(header) = header(&record)? else { return Ok(Some(record)); };
        let result = (|| {
            let mut bytes = Vec::with_capacity(header.bytes);
            for index in 0..header.parts {
                let piece = vault.secret(&part_key(id, &header, index))?
                    .ok_or("저장된 계정 정보의 일부가 없습니다. 다시 로그인하세요.")?;
                let expected = (header.bytes - index * CHUNK_BYTES).min(CHUNK_BYTES);
                if piece.len() != expected {
                    return Err("저장된 계정 정보의 크기가 다릅니다. 다시 로그인하세요.".into());
                }
                bytes.extend_from_slice(&piece);
            }
            if format!("{:x}", Sha256::digest(&bytes)) != header.sha256 {
                return Err("저장된 계정 정보가 변경됐습니다. 다시 로그인하세요.".into());
            }
            String::from_utf8(bytes).map_err(|_| "저장된 계정 정보를 읽을 수 없습니다.".into())
        })();
        if vault.password(id)?.as_deref() == Some(&record) { return result.map(Some); }
    }
    Err("다른 앱 창에서 로그인 정보를 변경 중입니다. 다시 시도하세요.".into())
}

fn save(vault: &impl Vault, id: &str, value: &str) -> Result<()> {
    if value.is_empty() || value.len() > MAX_BYTES { return Err("계정 정보를 확인하세요.".into()); }
    let previous = vault.password(id)?;
    let old_header = previous.as_deref().map(header).transpose()?.flatten();
    let next = Header {
        generation: uuid::Uuid::new_v4(),
        parts: value.len().div_ceil(CHUNK_BYTES),
        bytes: value.len(),
        sha256: format!("{:x}", Sha256::digest(value.as_bytes())),
    };
    let result = (|| {
        for (index, piece) in value.as_bytes().chunks(CHUNK_BYTES).enumerate() {
            vault.put_secret(&part_key(id, &next, index), piece)?;
        }
        let record = format!("{PREFIX}{}", serde_json::to_string(&next)
            .map_err(|_| "계정 저장 형식을 만들 수 없습니다.")?);
        vault.put_password(id, &record)
    })();
    if let Err(error) = result {
        let _ = remove_parts(vault, id, &next);
        return Err(error);
    }
    if let Some(previous) = old_header {
        let _ = remove_parts(vault, id, &previous);
    }
    Ok(())
}

fn erase(vault: &impl Vault, id: &str) -> Result<()> {
    if let Some(record) = vault.password(id)? {
        if let Some(header) = header(&record)? {
            // Keep the header on failure so a later deletion can finish cleanup.
            remove_parts(vault, id, &header)?;
        }
    }
    vault.remove(id)
}

#[cfg(target_os = "windows")]
struct Native;

#[cfg(target_os = "windows")]
fn native_error(error: keyring::Error) -> String {
    match error {
        keyring::Error::TooLong(_, _) => "Windows 보안 저장소 항목의 크기 한도를 초과했습니다.".into(),
        keyring::Error::NoStorageAccess(_) => "Windows 로그인 세션에서 보안 저장소에 접근할 수 없습니다. Windows 계정과 자격 증명 관리자 상태를 확인하세요.".into(),
        _ => "Windows 보안 저장소에서 계정 정보를 처리할 수 없습니다.".into(),
    }
}

#[cfg(target_os = "windows")]
impl Vault for Native {
    fn password(&self, key: &str) -> Result<Option<String>> {
        match super::account_entry(key)?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(native_error(error)),
        }
    }
    fn secret(&self, key: &str) -> Result<Option<Vec<u8>>> {
        match super::account_entry(key)?.get_secret() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(native_error(error)),
        }
    }
    fn put_password(&self, key: &str, value: &str) -> Result<()> {
        super::account_entry(key)?.set_password(value).map_err(native_error)
    }
    fn put_secret(&self, key: &str, value: &[u8]) -> Result<()> {
        super::account_entry(key)?.set_secret(value).map_err(native_error)
    }
    fn remove(&self, key: &str) -> Result<()> {
        match super::account_entry(key)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(native_error(error)),
        }
    }
}

#[cfg(target_os = "windows")]
static OPERATION: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(target_os = "windows")]
pub(super) fn read(id: &str) -> Result<Option<String>> {
    let _guard = OPERATION.lock().map_err(|_| "Windows 계정 저장 작업을 다시 시도하세요.")?;
    load(&Native, id)
}

#[cfg(target_os = "windows")]
pub(super) fn store(id: &str, value: &str) -> Result<()> {
    let _guard = OPERATION.lock().map_err(|_| "Windows 계정 저장 작업을 다시 시도하세요.")?;
    save(&Native, id, value)
}

#[cfg(target_os = "windows")]
pub(super) fn remove(id: &str) -> Result<()> {
    let _guard = OPERATION.lock().map_err(|_| "Windows 계정 저장 작업을 다시 시도하세요.")?;
    erase(&Native, id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::RefCell, collections::HashMap};

    #[derive(Default)]
    struct Memory {
        passwords: RefCell<HashMap<String, String>>,
        secrets: RefCell<HashMap<String, Vec<u8>>>,
        fail_key: RefCell<Option<String>>,
    }
    impl Vault for Memory {
        fn password(&self, key: &str) -> Result<Option<String>> { Ok(self.passwords.borrow().get(key).cloned()) }
        fn secret(&self, key: &str) -> Result<Option<Vec<u8>>> { Ok(self.secrets.borrow().get(key).cloned()) }
        fn put_password(&self, key: &str, value: &str) -> Result<()> {
            if self.fail_key.borrow().as_deref() == Some(key) { return Err("fixture write failure".into()); }
            assert!(value.encode_utf16().count() * 2 <= 2560);
            self.passwords.borrow_mut().insert(key.into(), value.into());
            Ok(())
        }
        fn put_secret(&self, key: &str, value: &[u8]) -> Result<()> {
            assert!(value.len() <= 2560);
            self.secrets.borrow_mut().insert(key.into(), value.into());
            Ok(())
        }
        fn remove(&self, key: &str) -> Result<()> {
            self.passwords.borrow_mut().remove(key);
            self.secrets.borrow_mut().remove(key);
            Ok(())
        }
    }

    #[test]
    fn oversized_unicode_credentials_stay_in_bounded_secure_entries() {
        let vault = Memory::default();
        let value = "한글🔐".repeat(1200);
        save(&vault, "fixture", &value).unwrap();
        assert_eq!(load(&vault, "fixture").unwrap().as_deref(), Some(value.as_str()));
        save(&vault, "fixture", "new session").unwrap();
        assert_eq!(vault.secrets.borrow().len(), 1);
        erase(&vault, "fixture").unwrap();
        assert!(vault.secrets.borrow().is_empty());
        assert!(load(&vault, "fixture").unwrap().is_none());
    }

    #[test]
    fn failed_commit_preserves_previous_credentials_and_removes_new_parts() {
        let vault = Memory::default();
        save(&vault, "fixture", "old session").unwrap();
        *vault.fail_key.borrow_mut() = Some("fixture".into());
        assert!(save(&vault, "fixture", &"r".repeat(9000)).is_err());
        assert_eq!(load(&vault, "fixture").unwrap().as_deref(), Some("old session"));
        assert_eq!(vault.secrets.borrow().len(), 1);
    }

    #[test]
    fn legacy_passwords_remain_readable_and_incomplete_records_fail() {
        let vault = Memory::default();
        vault.passwords.borrow_mut().insert("fixture".into(), "legacy session".into());
        assert_eq!(load(&vault, "fixture").unwrap().as_deref(), Some("legacy session"));
        save(&vault, "fixture", "new session").unwrap();
        vault.secrets.borrow_mut().clear();
        assert!(load(&vault, "fixture").is_err());
        erase(&vault, "fixture").unwrap();
        assert!(load(&vault, "fixture").unwrap().is_none());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_native_credentials_roundtrip_large_session_and_cleanup() {
        let id = format!("sonac-credential-test:{}", uuid::Uuid::new_v4());
        struct Cleanup(String);
        impl Drop for Cleanup { fn drop(&mut self) { let _ = super::remove(&self.0); } }
        let _cleanup = Cleanup(id.clone());
        let value = "firebase-refresh-fixture-한글".repeat(400);
        // The old implementation rejects this value before calling CredWriteW.
        assert!(super::super::account_entry(&id).unwrap().set_password(&value).is_err());
        super::store(&id, &value).unwrap();
        assert_eq!(super::read(&id).unwrap().as_deref(), Some(value.as_str()));
        super::store(&id, "replacement").unwrap();
        assert_eq!(super::read(&id).unwrap().as_deref(), Some("replacement"));
        super::remove(&id).unwrap();
        assert!(super::read(&id).unwrap().is_none());
    }
}
