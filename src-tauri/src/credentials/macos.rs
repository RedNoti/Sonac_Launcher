//! Process-local NAS credentials. The OS Keychain remains the only persistent
//! store. Approved values are memoized until quit (or explicit removal), with
//! zeroized cache entries and a strict bound; nothing is exposed to the webview.
use super::Result;
use std::collections::HashMap;
use zeroize::Zeroizing;

const LIMIT: usize = 64;
trait Vault {
    fn read(&self, id: &str) -> Result<Option<String>>;
    fn write(&self, id: &str, record: &str) -> Result<()>;
    fn remove(&self, id: &str) -> Result<()>;
}
#[derive(Default)]
struct Cache { values: HashMap<String, Zeroizing<String>> }
impl Cache {
    fn clear(&mut self) { self.values.clear(); }
    fn remember(&mut self, id: &str, record: &str) {
        if self.values.len() >= LIMIT && !self.values.contains_key(id) { self.values.clear(); }
        self.values.insert(id.to_owned(), Zeroizing::new(record.to_owned()));
    }
    fn read(&mut self, vault: &impl Vault, id: &str) -> Result<Option<String>> {
        if let Some(record) = self.values.get(id) { return Ok(Some(record.to_string())); }
        let record = vault.read(id)?;
        if let Some(record) = record.as_deref() { self.remember(id, record); }
        Ok(record)
    }
    fn write(&mut self, vault: &impl Vault, id: &str, record: &str) -> Result<()> {
        if self.values.get(id).is_some_and(|known| known.as_str() == record) { return Ok(()); }
        // Do not retrieve an existing secret merely to compare it before writing.
        // A denied write must never become a cached successful credential.
        self.values.remove(id);
        vault.write(id, record)?;
        self.remember(id, record);
        Ok(())
    }
    fn remove(&mut self, vault: &impl Vault, id: &str) -> Result<()> {
        self.values.remove(id);
        vault.remove(id)
    }
}

#[cfg(target_os = "macos")]
struct Keychain;
#[cfg(target_os = "macos")]
impl Vault for Keychain {
    fn read(&self, id: &str) -> Result<Option<String>> {
        match super::entry(id)?.get_password() {
            Ok(record) => {
                let secret: super::NasSecret = serde_json::from_str(&record).map_err(|_| "저장된 NAS 로그인 정보를 확인할 수 없습니다.")?;
                secret.validate()?;
                Ok(Some(record))
            },
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err("키체인에서 NAS 로그인 정보를 읽을 수 없습니다.".into()),
        }
    }
    fn write(&self, id: &str, record: &str) -> Result<()> {
        super::entry(id)?.set_password(record).map_err(|_| "키체인에 NAS 로그인 정보를 저장할 수 없습니다.".into())
    }
    fn remove(&self, id: &str) -> Result<()> {
        match super::entry(id)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err("키체인에서 NAS 로그인 정보를 지울 수 없습니다.".into()),
        }
    }
}
#[cfg(target_os = "macos")]
fn cache() -> &'static std::sync::Mutex<Cache> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<Cache>> = std::sync::OnceLock::new();
    CACHE.get_or_init(Default::default)
}
#[cfg(target_os = "macos")]
pub(super) fn clear_session() {
    // Never wait for an outstanding OS authorization dialog during shutdown.
    if let Ok(mut cache) = cache().try_lock() { cache.clear(); }
}
#[cfg(target_os = "macos")]
pub(super) fn read(id: &str) -> Result<Option<String>> {
    cache().lock().map_err(|_| "NAS 로그인 캐시를 확인하세요.")?.read(&Keychain, id)
}
#[cfg(target_os = "macos")]
pub(super) fn store(id: &str, record: &str) -> Result<()> {
    cache().lock().map_err(|_| "NAS 로그인 캐시를 확인하세요.")?.write(&Keychain, id, record)
}
#[cfg(target_os = "macos")]
pub(super) fn remove(id: &str) -> Result<()> {
    cache().lock().map_err(|_| "NAS 로그인 캐시를 확인하세요.")?.remove(&Keychain, id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};
    #[derive(Default)]
    struct Fake { rows: RefCell<HashMap<String,String>>, reads: Cell<usize>, writes: Cell<usize>, denied: Cell<bool> }
    impl Vault for Fake {
        fn read(&self, id: &str) -> Result<Option<String>> {
            self.reads.set(self.reads.get()+1);
            if self.denied.get() { return Err("denied".into()); }
            Ok(self.rows.borrow().get(id).cloned())
        }
        fn write(&self, id: &str, record: &str) -> Result<()> {
            self.writes.set(self.writes.get()+1);
            if self.denied.get() { return Err("denied".into()); }
            self.rows.borrow_mut().insert(id.into(),record.into()); Ok(())
        }
        fn remove(&self, id: &str) -> Result<()> {
            if self.denied.get() { return Err("denied".into()); }
            self.rows.borrow_mut().remove(id); Ok(())
        }
    }
    #[test]
    fn switching_nas_reuses_approved_records_without_rewriting_keychain() {
        let vault=Fake::default();vault.rows.borrow_mut().insert("a".into(),"secret-a".into());vault.rows.borrow_mut().insert("b".into(),"secret-b".into());
        let mut cache=Cache::default();
        for id in ["a","b","a","b","a"] {
            let record=cache.read(&vault,id).unwrap().unwrap();
            cache.write(&vault,id,&record).unwrap();
        }
        assert_eq!(vault.reads.get(),2);assert_eq!(vault.writes.get(),0);
        cache.write(&vault,"a","new-device-token").unwrap();
        assert_eq!(vault.writes.get(),1);
        assert_eq!(cache.read(&vault,"a").unwrap().as_deref(),Some("new-device-token"));
    }
    #[test]
    fn failures_removal_and_restart_do_not_reuse_revoked_or_unstored_values() {
        let vault=Fake::default();let mut cache=Cache::default();
        vault.denied.set(true);assert!(cache.read(&vault,"a").is_err());assert!(cache.write(&vault,"a","secret").is_err());assert!(cache.values.is_empty());
        vault.denied.set(false);cache.write(&vault,"a","secret").unwrap();
        cache.remove(&vault,"a").unwrap();assert_eq!(cache.read(&vault,"a").unwrap(),None);
        cache.write(&vault,"a","secret").unwrap();
        let mut restarted=Cache::default();let reads=vault.reads.get();restarted.read(&vault,"a").unwrap();assert_eq!(vault.reads.get(),reads+1);
        vault.denied.set(true);assert!(cache.write(&vault,"a","changed").is_err());assert!(!cache.values.contains_key("a"));
        vault.denied.set(false);for i in 0..LIMIT+1 { cache.write(&vault,&format!("nas-{i}"),"secret").unwrap(); }assert!(cache.values.len()<=LIMIT);
        cache.clear();assert!(cache.values.is_empty());
    }
}
