use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Deserialize, Serialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
struct Preferences {
    font_size: u8,
    background_opacity: u8,
    offset_seconds: f64,
    position: String,
    lines: [bool; 3],
}
impl Default for Preferences {
    fn default() -> Self {
        Self {
            font_size: 24,
            background_opacity: 60,
            offset_seconds: 0.0,
            position: "bottom".into(),
            lines: [true; 3],
        }
    }
}
pub(super) fn validate(value: &Value) -> Result<Value, String> {
    let value: Preferences =
        serde_json::from_value(value.clone()).map_err(|_| "자막 설정 값을 확인하세요.")?;
    if !(14..=48).contains(&value.font_size)
        || value.background_opacity > 100
        || !value.offset_seconds.is_finite()
        || value.offset_seconds.abs() > 600.0
        || (value.offset_seconds * 2.0).fract() != 0.0
        || !matches!(value.position.as_str(), "top" | "bottom")
    {
        return Err("자막 크기·배경·싱크·위치 설정을 확인하세요.".into());
    }
    serde_json::to_value(value).map_err(|_| "자막 설정을 저장할 수 없습니다.".into())
}
pub(super) fn saved(value: &Value) -> Value {
    validate(value).unwrap_or_else(|_| serde_json::to_value(Preferences::default()).unwrap())
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn stored_preferences_preserve_values_and_reject_invalid_controls() {
        let value = json!({"fontSize":36,"backgroundOpacity":0,"offsetSeconds":-1.5,"position":"top","lines":[true,false,true]});
        assert_eq!(validate(&value).unwrap(), value);
        for (key, bad) in [
            ("fontSize", json!(1000)),
            ("backgroundOpacity", json!(-1)),
            ("offsetSeconds", json!(0.1)),
            ("offsetSeconds", json!(601)),
            ("position", json!("anywhere")),
            ("lines", json!([true])),
        ] {
            let mut invalid = value.clone();
            invalid[key] = bad;
            assert!(validate(&invalid).is_err());
        }
        assert_eq!(saved(&Value::Null)["fontSize"], 24);
    }
}
