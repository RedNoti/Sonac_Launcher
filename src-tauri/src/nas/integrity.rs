//! Interoperable verification of the existing signed NAS manifest format.
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use ed25519_dalek::{pkcs8::DecodePublicKey, Signature, VerifyingKey};
use unicode_normalization::UnicodeNormalization;
fn verify(record: &Value, pem: &str, minimum: &Value, now: u64) -> Result<()> {
    let key =
        VerifyingKey::from_public_key_pem(pem).map_err(|_| "Ed25519 공개 키를 확인하세요.")?;
    let created = record["createdAt"]
        .as_u64()
        .filter(|value| {
            *value > 0 && *value <= 9_007_199_254_740_991 && *value <= now.saturating_add(300_000)
        })
        .ok_or("NAS 서명 목록의 생성 시간을 확인하세요.")?;
    if record["version"] != 1 {
        return Err("NAS 서명 목록 버전을 확인하세요.".into());
    }
    let signature = record["signature"]
        .as_str()
        .ok_or("NAS 서명 목록을 확인하세요.")?;
    let decoded = STANDARD
        .decode(signature)
        .map_err(|_| "NAS 서명 형식을 확인하세요.")?;
    if decoded.len() != 64 || STANDARD.encode(&decoded) != signature {
        return Err("NAS 서명 형식을 확인하세요.".into());
    }
    // preserve_order retains each file object's original JSON member order,
    // matching JSON.stringify({ version, createdAt, files }) in Electron.
    let payload = json!({"version":record["version"],"createdAt":record["createdAt"],"files":record["files"]});
    key.verify_strict(
        payload.to_string().as_bytes(),
        &Signature::from_slice(&decoded).map_err(|_| "NAS 서명을 확인하세요.")?,
    )
    .map_err(|_| "NAS 서명 파일 목록의 서명이 올바르지 않습니다.")?;
    if let Some(previous) = minimum["createdAt"].as_u64() {
        if created < previous || created == previous && record["signature"] != minimum["signature"]
        {
            return Err("이미 확인한 서명 목록보다 오래되었거나 충돌하는 목록입니다.".into());
        }
    }
    let files = record["files"]
        .as_array()
        .filter(|rows| rows.len() <= 50000)
        .ok_or("서명 목록의 파일 수를 확인하세요.")?;
    let mut seen = std::collections::HashMap::<String, (String, bool)>::new();
    for file in files {
        let path = file["name"]
            .as_str()
            .filter(|path| path.len() <= 4096 && path.chars().count() <= 1024)
            .ok_or("서명 파일 경로를 확인하세요.")?;
        if file["size"]
            .as_u64()
            .is_none_or(|size| size > 9_007_199_254_740_991)
            || !file["sha256"].as_str().is_some_and(|hash| {
                hash.len() == 64
                    && hash
                        .bytes()
                        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            })
        {
            return Err("서명 목록의 파일 항목을 확인하세요.".into());
        }
        let parts: Vec<_> = path.split('/').collect();
        if parts.len() > 40 {
            return Err("동기화 폴더의 깊이가 너무 큽니다.".into());
        }
        let mut parent = String::new();
        for (index, part) in parts.iter().enumerate() {
            super::transfers::local_name(part)?;
            if part.eq_ignore_ascii_case(".sonac-files.json") {
                return Err("예약된 동기화 파일 이름입니다.".into());
            }
            if !parent.is_empty() {
                parent.push('/');
            }
            parent.push_str(part);
            let normalized = parent.nfc().collect::<String>().to_lowercase();
            let directory = index + 1 < parts.len();
            if seen
                .get(&normalized)
                .is_some_and(|(old, kind)| !directory || !*kind || old != &parent)
            {
                return Err("서명 목록에 충돌하는 경로가 있습니다.".into());
            }
            seen.insert(normalized, (parent.clone(), directory));
        }
    }
    Ok(())
}
pub(super) async fn read(
    session: &NasSession,
    remote: &str,
    key: &str,
    minimum: &Value,
) -> Result<Value> {
    let mut response = session
        .file_response(&format!("{remote}/.sonac-files.json"))
        .await?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(network_error)? {
        if bytes.len() + chunk.len() > 12 * 1024 * 1024 {
            return Err("NAS 서명 파일 목록이 너무 큽니다.".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    let record: Value =
        serde_json::from_slice(&bytes).map_err(|_| "NAS 서명 파일 목록을 읽을 수 없습니다.")?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    verify(&record, key, minimum, now)?;
    Ok(record)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{pkcs8::EncodePublicKey, Signer, SigningKey};
    #[test]
    fn verifies_original_javascript_member_order_and_rejects_rollback_and_changed_files() {
        let signing = SigningKey::from_bytes(&[7; 32]);
        let pem = signing
            .verifying_key()
            .to_public_key_pem(Default::default())
            .unwrap();
        let mut record:Value=serde_json::from_str(r#"{"version":1,"createdAt":1000,"files":[{"name":"docs/readme.txt","size":1,"sha256":"2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881"}]}"#).unwrap();
        let signature = STANDARD.encode(signing.sign(record.to_string().as_bytes()).to_bytes());
        record["signature"] = json!(signature);
        assert!(verify(&record, &pem, &Value::Null, 1000).is_ok());
        assert!(verify(
            &record,
            &pem,
            &json!({"createdAt":1001,"signature":signature}),
            1001
        )
        .is_err());
        let mut changed = record.clone();
        changed["files"][0]["name"] = json!("docs/modified.txt");
        assert!(verify(&changed, &pem, &Value::Null, 1000).is_err());
        // Re-sign a path collision to exercise structural validation independently.
        changed["files"] = json!([{"name":"File","size":0,"sha256":"0".repeat(64)},{"name":"file/sub","size":0,"sha256":"0".repeat(64)}]);
        let payload = json!({"version":changed["version"],"createdAt":changed["createdAt"],"files":changed["files"]});
        changed["signature"] =
            json!(STANDARD.encode(signing.sign(payload.to_string().as_bytes()).to_bytes()));
        assert!(verify(&changed, &pem, &Value::Null, 1000).is_err());
    }
}
