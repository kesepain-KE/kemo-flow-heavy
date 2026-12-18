use super::*;
#[test]
fn mask_diagnostics() {
    let mut data =
        json!({"token":"not for logs","nested":["token=sample123",{"api_key":"hidden"}]});
    mask(&mut data, &["sample123".to_owned()]);
    let value = data.to_string();
    for word in ["sample123", "hidden", "not for logs"] {
        assert!(!value.contains(word))
    }
}
pub(super) fn text(value: &mut String, secrets: &[String]) {
    for secret in secrets.iter().filter(|v| !v.is_empty()) {
        if value.contains(secret) {
            *value = value.replace(secret, "[redacted]")
        }
    }
}

pub(super) fn mask(data: &mut Value, secrets: &[String]) {
    match data {
        Value::String(text_value) => text(text_value, secrets),
        Value::Array(items) => items.iter_mut().for_each(|item| mask(item, secrets)),
        Value::Object(items) => {
            for (key, item) in items {
                match key.to_ascii_lowercase().as_str() {
                    "api_key" | "apikey" | "authorization" | "password" | "token"
                    | "access_token" | "secret" | "secrets" | "refresh_token" => {
                        *item = json!("[redacted]")
                    }
                    _ => mask(item, secrets),
                }
            }
        }
        _ => {}
    }
}
