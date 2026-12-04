use keyring::Entry;
use serde::{Deserialize, Serialize};

const SERVICE_NAME: &str = "com.gteam.desktop";

fn canonical_server_url(url: &str) -> String {
    url.trim().trim_end_matches('/').to_string()
}

fn entry_urls(server_url: &str) -> Vec<String> {
    let canonical = canonical_server_url(server_url);
    let raw = server_url.trim().to_string();
    if raw.is_empty() || raw == canonical {
        vec![canonical]
    } else {
        vec![canonical, raw]
    }
}


/// keyring 2.3.3 的 Windows 实现用 `CredReadW` / `CredDeleteW`。
/// 凭据不存在时 API 返回失败，`GetLastError()` 为 `ERROR_NOT_FOUND` (1168)，
/// `windows.rs` 的 `decode_error` 把它映射成 `Error::NoEntry`
/// （Display：`No matching entry found in secure storage`）。
/// 删除一个本来就不存在的条目应当成功：登录状态已经不在密钥链里。
fn is_missing_keyring_entry(err: &keyring::Error) -> bool {
    match err {
        keyring::Error::NoEntry => true,
        other => {
            let text = other.to_string().to_ascii_lowercase();
            text.contains("no matching entry")
                || text.contains("error_not_found")
                || text.contains("element not found")
                || text.contains("noentry")
                || text.contains("error code 1168")
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TeamToken {
    pub server_url: String,
    pub token: String,
}

/// 将团队令牌存储到系统 keyring
#[tauri::command]
pub fn store_team_token(server_url: String, token: String) -> Result<(), String> {
    let entry = Entry::new(SERVICE_NAME, &canonical_server_url(&server_url))
        .map_err(|e| format!("Failed to create keyring entry: {}", e))?;

    entry
        .set_password(&token)
        .map_err(|e| format!("Failed to store token: {}", e))?;

    Ok(())
}

/// 从系统 keyring 获取团队令牌
#[tauri::command]
pub fn get_team_token(server_url: String) -> Result<String, String> {
    let mut last_missing = true;
    let mut last_err = String::new();
    for url in entry_urls(&server_url) {
        let entry = Entry::new(SERVICE_NAME, &url)
            .map_err(|e| format!("Failed to create keyring entry: {}", e))?;
        match entry.get_password() {
            Ok(token) if !token.is_empty() => return Ok(token),
            Ok(_) => last_missing = true,
            Err(err) if is_missing_keyring_entry(&err) => last_missing = true,
            Err(err) => {
                last_missing = false;
                last_err = format!("Failed to retrieve token: {}", err);
            }
        }
    }
    if last_missing {
        Err("No matching entry found in secure storage".to_string())
    } else {
        Err(last_err)
    }
}

/// 删除团队令牌
#[tauri::command]
pub fn delete_team_token(server_url: String) -> Result<(), String> {
    for url in entry_urls(&server_url) {
        let entry = Entry::new(SERVICE_NAME, &url)
            .map_err(|e| format!("Failed to create keyring entry: {}", e))?;
        match entry.delete_password() {
            Ok(()) => {}
            Err(err) if is_missing_keyring_entry(&err) => {}
            Err(err) => return Err(format!("Failed to delete token: {}", err)),
        }
    }
    Ok(())
}

/// 获取所有存储的团队 URL（通过遍历）
/// 注意：keyring 不支持列出所有条目，需要通过其他方式维护列表
#[tauri::command]
pub fn list_stored_teams() -> Result<Vec<String>, String> {
    // keyring 库不支持枚举所有条目
    // 应用应该在其他地方（如 Store）维护团队列表
    // 这里返回空列表，实际使用时需要配合 Store 使用
    Ok(vec![])
}

#[cfg(test)]
mod tests {
    use super::is_missing_keyring_entry;

    #[test]
    fn missing_credential_is_not_a_delete_failure() {
        let missing = keyring::Error::NoEntry;
        assert!(is_missing_keyring_entry(&missing));
        assert_eq!(
            missing.to_string(),
            "No matching entry found in secure storage"
        );
    }

    #[test]
    fn canonical_url_strips_trailing_slash() {
        assert_eq!(
            super::canonical_server_url("http://192.168.1.200:3000/"),
            "http://192.168.1.200:3000"
        );
        assert_eq!(
            super::entry_urls("http://192.168.1.200:3000/"),
            vec![
                "http://192.168.1.200:3000".to_string(),
                "http://192.168.1.200:3000/".to_string()
            ]
        );
    }
}
