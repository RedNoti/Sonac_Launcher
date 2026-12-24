use super::*;
use chrono::Local;
use tauri::{ipc::{Channel, InvokeResponseBody}, Emitter, Manager};

pub(super) fn validate_schedule(value: &Value) -> Result<Value> {
    let mode = value["mode"].as_str()
        .filter(|mode| ["daily", "interval", "time"].contains(mode))
        .ok_or("자동 동기화 시점을 선택하세요.")?;
    let time = value["time"].as_str().unwrap_or("09:00");
    parse_time(time).ok_or("동기화 시간을 확인하세요.")?;
    Ok(json!({"mode": mode, "time": time}))
}

fn parse_time(time: &str) -> Option<u32> {
    if time.len() != 5 || time.as_bytes()[2] != b':'
        || !time.bytes().enumerate().all(|(index, byte)| index == 2 || byte.is_ascii_digit()) { return None; }
    let hour = time[..2].parse::<u32>().ok().filter(|hour| *hour < 24)?;
    let minute = time[3..].parse::<u32>().ok().filter(|minute| *minute < 60)?;
    Some(hour * 60 + minute)
}

pub(super) fn due(
    job: &Value,
    schedule: &Value,
    now: u64,
    today: &str,
    minute: u32,
    uptime_ms: u64,
    interval_ms: u64,
) -> bool {
    if job["automatic"] != true { return false; }
    let checked = job["last"]["checkedAt"].as_u64();
    // Failed operations back off instead of retrying a long transfer every tick.
    if job["last"]["errors"].as_u64().unwrap_or(0) > 0
        && checked.is_some_and(|at| now.saturating_sub(at) < 300_000) {
        return false;
    }
    if schedule["mode"] == "interval" {
        return uptime_ms >= interval_ms
            && checked.is_none_or(|at| now.saturating_sub(at) >= interval_ms);
    }
    let last_date = job["last"]["lastSuccessfulDate"].as_str();
    if last_date == Some(today) { return false; }
    if last_date.is_none() && job["last"]["errors"].as_u64() == Some(0) {
        if let Some(at) = checked.and_then(|at| chrono::DateTime::from_timestamp_millis(at as i64)) {
            if at.with_timezone(&Local).format("%Y-%m-%d").to_string() == today {
                return false;
            }
        }
    }
    schedule["mode"] != "time" || minute >= parse_time(schedule["time"].as_str().unwrap_or("09:00")).unwrap_or(540)
}

pub(super) fn auto_login_profile(data: &Value) -> Option<Value> {
    if data["autoLoginPaused"] == true { return None; }
    data["profiles"].as_array()?.iter()
        .find(|row| row["id"] == data["activeProfile"] && row["saved"] == true).cloned()
}

async fn restore_nas(app: &AppHandle, state: &State<'_, NasState>) {
    let result: Result<()> = async {
        let data = app_settings(app, state).await?;
        if state.current.lock().await.is_some() { return Ok(()); }
        if let Some(profile) = auto_login_profile(&data) {
            let input = LoginInput {
                provider: profile["provider"].as_str().unwrap_or("synology").into(),
                url: profile["url"].as_str().unwrap_or_default().into(),
                name: profile["name"].as_str().unwrap_or("NAS").into(),
                user: profile["user"].as_str().unwrap_or_default().into(),
                password: String::new(), otp: String::new(),
                pin: profile["pin"].as_str().unwrap_or_default().into(),
                edit_id: None, remember: true,
            };
            super::nas_login_auto(app.clone(), (*state).clone(), input).await?;
        }
        Ok(())
    }.await;
    if !state.auto_login_cancelled.load(Ordering::Acquire) {
        state.startup_errors.lock().await.0 = result.err();
    }
    state.nas_restore_finished.store(true, Ordering::Release);
    server::publish(app).await;
}

async fn restore_auth(app: &AppHandle, state: &State<'_, NasState>) {
    let result = auth::firebase_restore(app.clone(), (*state).clone()).await;
    state.startup_errors.lock().await.1 = result.err();
    state.auth_restore_finished.store(true, Ordering::Release);
    server::publish(app).await;
}

pub(crate) fn schedule(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let state = app.state::<NasState>();
        state.background_started.get_or_init(std::time::Instant::now);
        // NAS startup must not wait for Firebase networking or server processes.
        tokio::join!(restore_nas(&app, &state), restore_auth(&app, &state));
        loop {
            tokio::time::sleep(Duration::from_secs(30)).await;
            let state = app.state::<NasState>();
            if state.current.lock().await.is_none() { continue; }
            if list_with_recovery(&state, "/").await.is_err() { continue; }
            let handle = app.clone();
            let updates = Channel::new(move |message| {
                if let InvokeResponseBody::Json(value) = message {
                    if let Ok(value) = serde_json::from_str::<Value>(&value) {
                        let _ = handle.emit("launcher-sync", value);
                    }
                }
                Ok(())
            });
            let _ = super::transfers::nas_sync(
                app.clone(), state.clone(), uuid::Uuid::new_v4().to_string(), None, Some(true), updates,
            ).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn startup_uses_only_the_active_remembered_nas_unless_paused() {
        let mut data = json!({"profiles":[
            {"id":"first","saved":true}, {"id":"last-used","saved":true}
        ],"activeProfile":"last-used"});
        assert_eq!(auto_login_profile(&data).unwrap()["id"], "last-used");
        data["autoLoginPaused"] = json!(true);
        assert!(auto_login_profile(&data).is_none());
        data["autoLoginPaused"] = json!(false);
        data["profiles"][1]["saved"] = json!(false);
        assert!(auto_login_profile(&data).is_none());
        data["activeProfile"] = json!("removed");
        assert!(auto_login_profile(&data).is_none());
    }

    #[test]
    fn daily_sync_survives_relaunch_and_interval_waits_after_startup() {
        let job = json!({"automatic":true,"last":{"checkedAt":1000,"lastSuccessfulDate":"2026-12-23","errors":0}});
        assert!(!due(&job,&json!({"mode":"daily"}),900000,"2026-12-23",800,500000,60000));
        assert!(due(&job,&json!({"mode":"daily"}),900000,"2026-12-24",800,500000,60000));
        assert!(!due(&job,&json!({"mode":"interval"}),900000,"2026-12-24",800,1000,60000));
        assert!(due(&job,&json!({"mode":"interval"}),900000,"2026-12-24",800,60000,60000));
        assert!(!due(&job,&json!({"mode":"time","time":"15:00"}),900000,"2026-12-24",800,500000,60000));
        assert!(due(&job,&json!({"mode":"time","time":"15:00"}),900000,"2026-12-24",901,500000,60000));
        assert!(validate_schedule(&json!({"mode":"time","time":"25:00"})).is_err());
    }
}
