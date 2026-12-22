use crate::{nas, settings};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::io::{self, Read};
use tauri::AppHandle;

type Result<T> = std::result::Result<T, String>;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NasSecret {
    pub password: String,
    #[serde(default)]
    pub device_id: String,
}

impl NasSecret {
    fn validate(&self) -> Result<()> {
        if self.password.is_empty() || self.password.len() > 4096 || self.device_id.len() > 1024 {
            return Err("저장된 NAS 로그인 정보가 올바르지 않습니다.".into());
        }
        Ok(())
    }
}

#[cfg(any(target_os = "macos", target_os = "windows", target_os = "ios"))]
fn entry(id: &str) -> Result<keyring::Entry> {
    keyring::Entry::new("kr.sonac.launcher.preview.nas", id)
        .map_err(|_| "운영체제 보안 저장소를 열 수 없습니다.".into())
}

pub fn read(id: &str) -> Result<Option<NasSecret>> {
    #[cfg(any(target_os = "macos", target_os = "windows", target_os = "ios"))]
    {
        match entry(id)?.get_password() {
            Ok(record) => {
                let secret: NasSecret = serde_json::from_str(&record)
                    .map_err(|_| "저장된 NAS 로그인 정보를 확인할 수 없습니다.")?;
                secret.validate()?;
                Ok(Some(secret))
            }
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err("운영체제 보안 저장소에서 로그인 정보를 읽을 수 없습니다.".into()),
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "ios")))]
    {
        let _ = id;
        Err("이 플랫폼의 보안 저장소는 아직 연결되지 않았습니다.".into())
    }
}

pub fn store(id: &str, secret: &NasSecret) -> Result<()> {
    secret.validate()?;
    #[cfg(any(target_os = "macos", target_os = "windows", target_os = "ios"))]
    {
        let record =
            serde_json::to_string(secret).map_err(|_| "NAS 로그인 정보를 저장할 수 없습니다.")?;
        entry(id)?
            .set_password(&record)
            .map_err(|_| "운영체제 보안 저장소에 로그인 정보를 저장할 수 없습니다.".into())
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "ios")))]
    {
        let _ = id;
        Err("이 플랫폼의 보안 저장소는 아직 연결되지 않았습니다.".into())
    }
}

#[derive(Deserialize)]
struct LegacyAccount {
    url: String,
    user: String,
    pin: String,
    secret: NasSecret,
}

// A local migration process feeds a private stdin pipe. This is not an IPC
// command and has no route from the webview to read credentials.
pub fn import_stdin(app: &AppHandle) -> Result<(usize, usize)> {
    let mut input = Vec::new();
    io::stdin()
        .lock()
        .take(256 * 1024 + 1)
        .read_to_end(&mut input)
        .map_err(|_| "이전할 계정 정보를 받을 수 없습니다.")?;
    if input.len() > 256 * 1024 {
        input.fill(0);
        return Err("계정 이전 정보가 너무 큽니다.".into());
    }
    let accounts = serde_json::from_slice::<Vec<LegacyAccount>>(&input);
    input.fill(0);
    let accounts = accounts.map_err(|_| "계정 이전 형식을 읽을 수 없습니다.")?;
    if accounts.len() > 30 {
        return Err("이전할 NAS 계정이 너무 많습니다.".into());
    }
    let mut data = settings::load(app)?;
    let mut transferred = 0;
    let mut skipped = 0;
    let profiles = data["profiles"]
        .as_array_mut()
        .ok_or("이전할 NAS 목록을 읽을 수 없습니다.")?;
    for account in accounts {
        // Unsupported pin and QuickConnect profiles stay visible but cannot
        // use their saved credentials until their connection path is ported.
        if !account.pin.is_empty() || nas::endpoint(&account.url).is_err() {
            skipped += 1;
            continue;
        }
        let id = settings::profile_id(&account.url, &account.user);
        let Some(profile) = profiles.iter_mut().find(|row| row["id"] == id) else {
            skipped += 1;
            continue;
        };
        let stored = match read(&id) {
            Ok(Some(_)) => true,
            Ok(None) => store(&id, &account.secret).is_ok(),
            Err(_) => false,
        };
        if stored {
            profile["saved"] = json!(true);
            transferred += 1;
        } else {
            skipped += 1;
        }
    }
    settings::write(app, &data)?;
    Ok((transferred, skipped))
}
