use super::*;

const IDENTITY: &str = "SYNO.Core.Desktop.Initdata";
const USER: &str = "SYNO.Core.User";
const RESOURCES: &str = "SYNO.Core.System.Utilization";
const STORAGE: &str = "SYNO.Storage.CGI.Storage";
const LOGS: &str = "SYNO.Core.SyslogClient.Log";

async fn discover(session: &NasSession) -> Result<Value> {
    let names = [IDENTITY, USER, RESOURCES, STORAGE, LOGS].join(",");
    let request = session
        .client
        .get(
            session
                .origin
                .join("/webapi/query.cgi")
                .map_err(|_| "DSM 주소를 확인하세요.")?,
        )
        .query(&[
            ("api", "SYNO.API.Info"),
            ("version", "1"),
            ("method", "query"),
            ("query", &names),
        ]);
    let response = session.authenticated_request(request)
        .send()
        .await
        .map_err(network_error)?;
    dsm_data(response).await
}

fn flag(value: &Value) -> Option<bool> {
    match value {
        Value::Bool(value) => Some(*value),
        Value::Number(value) if value.as_u64() == Some(1) => Some(true),
        Value::Number(value) if value.as_u64() == Some(0) => Some(false),
        _ => None,
    }
}

async fn administrator(session: &NasSession, info: &Value) -> Result<bool> {
    let mut failure = None;
    if let Ok(api) = api(info, &session.origin, IDENTITY, 1) {
        match session.request(&api, "get", &[]).await {
            Ok(data) => {
                if let Some(value) = flag(&data["Session"]["is_admin"]) {
                    return Ok(value);
                }
            }
            Err(error) => failure = Some(error),
        }
    }
    if let Ok(api) = api(info, &session.origin, USER, 1) {
        match session
            .request(&api, "admin_check", &[("name", &session.user)])
            .await
        {
            Ok(data) => {
                if let Some(value) = flag(&data["is_admin"]) {
                    return Ok(value);
                }
            }
            Err(error) => failure = Some(error),
        }
    }
    failure.map_or(Ok(false), Err)
}

pub(super) async fn status(session: &NasSession) -> Result<Value> {
    if session.provider != "synology" {
        return Ok(json!({"admin": false, "resources": false, "storage": false, "logs": false}));
    }
    let info = discover(session).await?;
    let admin = administrator(session, &info).await?;
    Ok(
        json!({"admin":admin, "resources":admin && api(&info, &session.origin, RESOURCES, 1).is_ok(),
        "storage":admin && api(&info, &session.origin, STORAGE, 1).is_ok(), "logs":admin && api(&info, &session.origin, LOGS, 1).is_ok()}),
    )
}

fn text(value: &Value) -> String {
    match value {
        Value::String(value) => value.chars().take(4000).collect(),
        Value::Number(value) => value.to_string(),
        _ => String::new(),
    }
}
fn num(value: &Value) -> Value {
    let number = value
        .as_f64()
        .or_else(|| value.as_str()?.parse::<f64>().ok());
    number
        .filter(|value| value.is_finite() && *value >= 0.0)
        .map(|value| json!(value))
        .unwrap_or(Value::Null)
}
fn first<'a>(row: &'a Value, fields: &[&str]) -> &'a Value {
    fields
        .iter()
        .map(|field| &row[*field])
        .find(|value| !value.is_null() && **value != "")
        .unwrap_or(&Value::Null)
}
fn rows(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten().take(200)
}
fn space(item: &Value) -> Value {
    let status = if !item["summary_status"].is_null() {
        &item["summary_status"]
    } else if !item["status"]["summary_status"].is_null() {
        &item["status"]["summary_status"]
    } else if !item["status"]["status"].is_null() {
        &item["status"]["status"]
    } else {
        &item["status"]
    };
    json!({"id":text(&item["id"]),"name":text(first(item,&["name","vol_path","id"])),"status":text(status),
        "poolPath":text(&item["pool_path"]),"spacePath":text(&item["space_path"]),"total":num(&item["size"]["total"]),
        "used":num(&item["size"]["used"]),"type":text(first(item,&["fs_type","device_type"]))})
}
fn ids<'a>(entries: impl Iterator<Item = &'a Value>) -> Vec<String> {
    let mut result = Vec::new();
    for item in entries {
        let value = text(if item.is_object() { &item["id"] } else { item });
        if !value.is_empty() && !result.contains(&value) {
            result.push(value);
        }
    }
    result
}

fn normalize(kind: &str, data: &Value) -> Result<Value> {
    match kind {
        "resources" => {
            if data["cpu"].is_null() && data["memory"].is_null() && !data["network"].is_array() {
                return Err("리소스 응답 형식을 지원하지 않습니다.".into());
            }
            let cpu = &data["cpu"];
            let parts: Vec<f64> = ["user_load", "system_load", "other_load"]
                .iter()
                .filter_map(|key| num(&cpu[*key]).as_f64())
                .collect();
            let total = num(&cpu["total_load"]);
            let total = if !total.is_null() || parts.is_empty() {
                total
            } else {
                json!(parts.iter().sum::<f64>().min(100.0))
            };
            Ok(
                json!({"cpu":total,"memory":num(&data["memory"]["real_usage"]), "network":rows(&data["network"]).map(|item| json!({
                "name":text(first(item,&["device","name"])),"rx":num(&item["rx"]),"tx":num(&item["tx"])})).collect::<Vec<_>>()}),
            )
        }
        "storage" => {
            if !["volumes", "storagePools", "disks"]
                .iter()
                .any(|key| data[*key].is_array())
            {
                return Err("저장소 응답 형식을 지원하지 않습니다.".into());
            }
            let pools: Vec<_> = rows(&data["storagePools"])
                .map(|item| {
                    let mut result = space(item);
                    result["volumeIds"] = json!(ids(rows(&item["pool_child"])));
                    result["diskIds"] = json!(ids(
                        rows(&item["raids"]).flat_map(|raid| rows(&raid["devices"]))
                    ));
                    result
                })
                .collect();
            Ok(
                json!({"volumes":rows(&data["volumes"]).map(space).collect::<Vec<_>>(),"pools":pools,
                "disks":rows(&data["disks"]).map(|item| json!({"id":text(&item["id"]),"name":text(first(item,&["name","id"])),
                "model":text(&item["model"]),"status":text(&item["status"]),"health":text(&item["smart_status"]),"temperature":num(&item["temp"]),"total":num(&item["size_total"])})).collect::<Vec<_>>()}),
            )
        }
        "logs" => {
            if !data["items"].is_array() && !data["logs"].is_array() {
                return Err("로그 응답 형식을 지원하지 않습니다.".into());
            }
            let entries = if data["items"].is_array() {
                &data["items"]
            } else {
                &data["logs"]
            };
            Ok(
                json!({"total":num(&data["total"]),"logs":rows(entries).take(100).map(|item| json!({
                "time":text(first(item,&["time","timestamp","date"])),"level":text(first(item,&["level","severity","prio"])),
                "user":text(first(item,&["user","username"])),"message":text(first(item,&["msg","message","descr","event"]))})).collect::<Vec<_>>()}),
            )
        }
        _ => Err("NAS 관리 메뉴를 확인하세요.".into()),
    }
}

#[tauri::command]
pub async fn nas_admin_status(state: State<'_, NasState>) -> Result<Value> {
    let session = connection(&state).await?;
    let value = status(&session).await?;
    if let Ok(mut cached) = session.admin.write() {
        *cached = value.clone();
    }
    Ok(value)
}

#[tauri::command]
pub async fn nas_admin_read(
    state: State<'_, NasState>,
    kind: String,
    offset: u32,
) -> Result<Value> {
    if offset > 100_000 {
        return Err("로그 페이지를 확인하세요.".into());
    }
    let (name, method) = match kind.as_str() {
        "resources" => (RESOURCES, "get"),
        "storage" => (STORAGE, "load_info"),
        "logs" => (LOGS, "list"),
        _ => return Err("NAS 관리 메뉴를 확인하세요.".into()),
    };
    let session = connection(&state).await?;
    let info = discover(&session).await?;
    if !administrator(&session, &info).await? {
        return Err("NAS 관리자 권한을 확인할 수 없습니다. 다시 로그인하세요.".into());
    }
    let endpoint = api(&info, &session.origin, name, 1)
        .map_err(|_| "이 DSM 버전에서 해당 관리 API를 지원하지 않습니다.".to_owned())?;
    let offset_text = offset.to_string();
    let params = if kind == "logs" {
        vec![("offset", offset_text.as_str()), ("limit", "100")]
    } else {
        vec![]
    };
    let data = session.request(&endpoint, method, &params).await?;
    let mut result = normalize(&kind, &data)?;
    result["kind"] = json!(kind);
    result["offset"] = json!(offset);
    result["checkedAt"] = json!(std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis());
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn storage_preserves_explicit_links_but_never_returns_unlisted_metadata() {
        let data = json!({"storagePools":[{"id":"pool1","pool_child":[{"id":"volume1","secret":"private"}],"raids":[{"devices":[{"id":"sata1"},{"id":"sata1"}]}],"status":{"summary_status":"normal"}}],
            "volumes":[{"id":"volume1","pool_path":"/dev/vg1","size":{"total":"1000","used":"450"}}],"disks":[{"id":"sata1","temp":"38"}]});
        let normalized = normalize("storage", &data).unwrap();
        assert_eq!(normalized["volumes"][0]["used"], 450.0);
        assert_eq!(normalized["pools"][0]["diskIds"], json!(["sata1"]));
        assert_eq!(normalized["pools"][0]["status"], "normal");
        assert!(!normalized.to_string().contains("private"));
    }
    #[test]
    fn unknown_shapes_and_string_admin_flags_do_not_grant_access() {
        assert_eq!(flag(&json!("true")), None);
        assert_eq!(flag(&json!(1)), Some(true));
        assert!(normalize("storage", &json!({})).is_err());
        assert!(normalize("delete", &json!({})).is_err());
        let result = normalize(
            "resources",
            &json!({"cpu":{"user_load":12,"system_load":8},"memory":{"real_usage":65}}),
        )
        .unwrap();
        assert_eq!(result["cpu"], 20.0);
    }
}
