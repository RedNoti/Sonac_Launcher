//! User-owned launcher data only. Never follow configured sync/download paths.
use serde_json::Value;
use std::{
    collections::BTreeSet,
    fs,
    io::Read,
    path::{Path, PathBuf},
};

pub(crate) fn paths() -> Result<Vec<PathBuf>, String> {
    let mut paths = Vec::new();
    for base in [
        dirs::config_dir(),
        dirs::data_dir(),
        dirs::data_local_dir(),
        dirs::cache_dir(),
    ]
    .into_iter()
    .flatten()
    {
        for name in [
            "kr.sonac.launcher",
            "kr.sonac.launcher.preview",
            "sonac launcher",
        ] {
            paths.push(base.join(name));
        }
    }
    #[cfg(target_os = "macos")]
    {
        let home = dirs::home_dir().ok_or("사용자 폴더를 확인할 수 없습니다.")?;
        for name in [
            "kr.sonac.launcher",
            "kr.sonac.launcher.preview",
            "sonac launcher",
        ] {
            for folder in [
                "Library/Logs",
                "Library/WebKit",
                "Library/Saved Application State",
            ] {
                paths.push(home.join(folder).join(if folder.ends_with("State") {
                    format!("{name}.savedState")
                } else {
                    name.into()
                }));
            }
        }
        paths.push(home.join("Library/Preferences/kr.sonac.launcher.plist"));
    }
    paths.sort();
    paths.dedup();
    if paths.is_empty() {
        return Err("런처 데이터 위치를 확인할 수 없습니다.".into());
    }
    Ok(paths)
}

fn collect(value: &Value, nas: &mut BTreeSet<String>, accounts: &mut BTreeSet<String>) {
    match value {
        Value::Object(rows) => {
            for (key, value) in rows {
                if key == "profiles" {
                    if let Some(rows) = value.as_array() {
                        for row in rows {
                            if let Some(id) = row["id"].as_str() {
                                nas.insert(id.into());
                            }
                        }
                    }
                }
                if matches!(key.as_str(), "credentialId" | "webhookCredential") {
                    if let Some(id) = value.as_str() {
                        accounts.insert(id.into());
                    }
                }
                collect(value, nas, accounts);
            }
        }
        Value::Array(rows) => {
            for row in rows {
                collect(row, nas, accounts)
            }
        }
        _ => {}
    }
}

fn scan(
    path: &Path,
    nas: &mut BTreeSet<String>,
    accounts: &mut BTreeSet<String>,
    budget: &mut usize,
) -> Result<(), String> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err("런처 데이터 접근 권한을 확인하세요.".into()),
    };
    if redirected(&metadata) {
        return Ok(());
    }
    if *budget == 0 {
        return Err("데이터 항목이 너무 많아 안전하게 정리할 수 없습니다.".into());
    }
    *budget -= 1;
    if metadata.is_dir() {
        for entry in fs::read_dir(path).map_err(|_| "런처 데이터 목록을 읽을 수 없습니다.")?
        {
            scan(
                &entry
                    .map_err(|_| "런처 데이터를 확인할 수 없습니다.")?
                    .path(),
                nas,
                accounts,
                budget,
            )?;
        }
    } else if path.extension().is_some_and(|ext| ext == "json")
        && metadata.len() <= 16 * 1024 * 1024
    {
        let mut bytes = Vec::new();
        fs::File::open(path)
            .map_err(|_| "설정 파일을 읽을 수 없습니다.")?
            .take(16 * 1024 * 1024 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "설정 파일을 읽을 수 없습니다.")?;
        if let Ok(value) = serde_json::from_slice(&bytes) {
            collect(&value, nas, accounts);
        }
    }
    Ok(())
}

fn clean(
    roots: &[PathBuf],
    mut remove_nas: impl FnMut(&str) -> Result<(), String>,
    mut remove_account: impl FnMut(&str) -> Result<(), String>,
) -> Result<(), String> {
    // Reject redirected ancestors, including Windows junction/reparse points.
    for root in roots {
        for parent in root.ancestors().skip(1) {
            if let Ok(meta) = fs::symlink_metadata(parent) {
                if redirected(&meta) {
                    return Err(
                        "데이터 폴더가 다른 위치로 연결되어 있어 자동 삭제를 중단했습니다.".into(),
                    );
                }
            }
        }
    }
    let (mut nas, mut accounts) = (BTreeSet::new(), BTreeSet::new());
    let mut budget = 200_000;
    for root in roots {
        scan(root, &mut nas, &mut accounts, &mut budget)?;
    }
    // Keep the references if deleting a secure-store record fails, so retry works.
    for id in nas {
        remove_nas(&id)?;
    }
    for id in accounts {
        remove_account(&id)?;
    }
    for root in roots {
        match fs::symlink_metadata(root) {
            Ok(meta) => {
                let result = if meta.is_dir() {
                    if redirected(&meta) {
                        fs::remove_dir(root)
                    } else {
                        fs::remove_dir_all(root)
                    }
                } else {
                    fs::remove_file(root)
                };
                result.map_err(|_|"일부 데이터가 사용 중이거나 삭제 권한이 없습니다. 런처를 종료한 뒤 다시 시도하세요.")?;
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err("데이터 삭제 권한을 확인하세요.".into()),
        }
    }
    Ok(())
}
fn redirected(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}
pub(crate) fn clean_data() -> Result<(), String> {
    clean(
        &paths()?,
        crate::credentials::remove,
        crate::credentials::account_remove,
    )
}

#[cfg(target_os = "macos")]
pub(crate) fn mac_cleanup(parent: &str) -> i32 {
    let Some(parent) = parent
        .parse::<i32>()
        .ok()
        .filter(|pid| *pid > 1 && *pid != std::process::id() as i32)
    else {
        return 1;
    };
    let until = std::time::Instant::now() + std::time::Duration::from_secs(120);
    loop {
        let exists = unsafe { libc::kill(parent, 0) } == 0;
        if !exists {
            if std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH) {
                return 1;
            }
            break;
        }
        if std::time::Instant::now() >= until {
            return 1;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    loop {
        if clean_data().is_ok() {
            return 0;
        }
        // No paths, account values, or shell interpolation enter the dialog.
        let retry=std::process::Command::new("/usr/bin/osascript").args(["-e",
            "display alert \"소낙 런처 데이터 삭제 미완료\" message \"일부 데이터가 사용 중이거나 권한이 없어 내부 정보를 모두 지우지 못했습니다. 관련 프로그램을 종료한 뒤 다시 시도하세요.\" buttons {\"닫기\", \"다시 시도\"} default button \"다시 시도\" as warning"])
            .output().ok().is_some_and(|result|result.status.success()&&String::from_utf8_lossy(&result.stdout).contains("다시 시도"));
        if !retry {
            return 1;
        }
    }
}

/// MSI extracts its embedded executable; this branch runs before Tauri/single-instance.
#[cfg(windows)]
pub(crate) fn windows_cleanup(silent: bool) -> i32 {
    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(
            window: *mut std::ffi::c_void,
            text: *const u16,
            title: *const u16,
            kind: u32,
        ) -> i32;
    }
    fn message(text: &str, kind: u32) -> i32 {
        let text: Vec<_> = text.encode_utf16().chain(Some(0)).collect();
        let title: Vec<_> = "소낙 런처 제거".encode_utf16().chain(Some(0)).collect();
        unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                text.as_ptr(),
                title.as_ptr(),
                kind | 0x10000,
            )
        }
    }
    remove_windows_autostart();
    if silent {
        return 0;
    }
    if message("앱 제거가 완료되었습니다.\n\n저장된 로그인 정보·설정·메일·AI 대화·캐시·내장 서버 배포 데이터도 완전히 삭제할까요?\n\nNAS 원본과 별도로 지정한 PC 동기화·다운로드 폴더는 유지됩니다.\n\n[예] 앱 데이터까지 삭제\n[아니요] 설정을 보관",0x4|0x100|0x30)!=6{return 0;}
    loop {
        match clean_data(){Ok(())=>return 0,Err(error)=>{if message(&format!("{error}\n\n앱은 제거됐지만 일부 내부 정보가 남아 있습니다. 실행 중인 런처를 닫고 다시 시도하세요."),0x5|0x10)!=4{return 1;}}}
    }
}

#[cfg(windows)]
fn remove_windows_autostart() {
    // Delete only this app's HKCU startup entries; never touch other programs.
    use std::ffi::c_void;
    #[link(name = "advapi32")]
    extern "system" {
        fn RegOpenKeyExW(
            key: *mut c_void,
            subkey: *const u16,
            options: u32,
            access: u32,
            result: *mut *mut c_void,
        ) -> i32;
        fn RegDeleteValueW(key: *mut c_void, name: *const u16) -> i32;
        fn RegCloseKey(key: *mut c_void) -> i32;
    }
    let name: Vec<_> = "sonac launcher".encode_utf16().chain(Some(0)).collect();
    for path in [
        r"Software\Microsoft\Windows\CurrentVersion\Run",
        r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run",
    ] {
        let path: Vec<_> = path.encode_utf16().chain(Some(0)).collect();
        let mut key = std::ptr::null_mut();
        unsafe {
            if RegOpenKeyExW(
                (-2147483647isize) as *mut c_void,
                path.as_ptr(),
                0,
                2,
                &mut key,
            ) == 0
            {
                RegDeleteValueW(key, name.as_ptr());
                RegCloseKey(key);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_owned_roots_and_referenced_credentials() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap().join("launcher");
        fs::create_dir_all(root.join("mail")).unwrap();
        let external = temp.path().canonicalize().unwrap().join("downloads");
        fs::create_dir(&external).unwrap();
        fs::write(external.join("keep"), "original").unwrap();
        fs::write(root.join("settings.json"),serde_json::json!({"profiles":[{"id":"nas-1"}],"local":external,"firebaseAccount":{"credentialId":"firebase-1"}}).to_string()).unwrap();
        fs::write(
            root.join("mail/account.json"),
            r#"{"accounts":[{"credentialId":"mail-1"}]}"#,
        )
        .unwrap();
        let (mut nas, mut accounts) = (Vec::new(), Vec::new());
        clean(
            &[root.clone()],
            |id| {
                nas.push(id.to_owned());
                Ok(())
            },
            |id| {
                accounts.push(id.to_owned());
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(nas, ["nas-1"]);
        assert_eq!(accounts, ["firebase-1", "mail-1"]);
        assert!(!root.exists());
        assert!(external.join("keep").exists());
    }
    #[test]
    fn failed_credential_deletion_keeps_settings() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(
            temp.path().join("settings.json"),
            r#"{"credentialId":"test"}"#,
        )
        .unwrap();
        assert!(clean(
            &[temp.path().canonicalize().unwrap()],
            |_| Ok(()),
            |_| Err("locked".into())
        )
        .is_err());
        assert!(temp.path().join("settings.json").exists());
    }
    #[cfg(unix)]
    #[test]
    fn does_not_follow_links() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap().join("launcher");
        fs::create_dir(&root).unwrap();
        let outside = temp.path().canonicalize().unwrap().join("outside");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("keep.json"), r#"{"credentialId":"external"}"#).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
        clean(&[root], |_| panic!(), |_| panic!()).unwrap();
        assert!(outside.join("keep.json").exists());
    }
}
