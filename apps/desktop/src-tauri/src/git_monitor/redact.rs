//! 访问令牌处理：给 git 子进程拼认证环境变量，并生成需要从输出里抹掉的片段。

use super::source::looks_like_scp;
use super::GitCommandSpec;

pub fn redact(text: &str, secrets: &[String]) -> String {
    let mut out = text.to_string();
    let mut secrets: Vec<&str> = secrets
        .iter()
        .map(String::as_str)
        .filter(|s| s.len() >= 6)
        .collect();
    secrets.sort_by_key(|s| std::cmp::Reverse(s.len()));
    for secret in secrets {
        out = out.replace(secret, "******");
    }
    redact_url_userinfo(&out)
}

pub(super) fn with_auth(args: Vec<String>, token: Option<&str>, ssh: bool) -> GitCommandSpec {
    let mut env = Vec::new();
    let mut redactions = Vec::new();
    if ssh {
        env.push(("GIT_SSH_COMMAND".into(), "ssh -o BatchMode=yes".into()));
    }
    if let Some(token) = token
        .map(str::trim)
        .filter(|token| !token.is_empty() && !ssh)
    {
        let header = basic_header(token);
        env.push(("GIT_CONFIG_COUNT".into(), "2".into()));
        env.push(("GIT_CONFIG_KEY_0".into(), "http.extraheader".into()));
        env.push(("GIT_CONFIG_VALUE_0".into(), header.clone()));
        env.push(("GIT_CONFIG_KEY_1".into(), "credential.helper".into()));
        env.push(("GIT_CONFIG_VALUE_1".into(), String::new()));
        redactions.push(token.to_string());
        redactions.push(base64_encode(token.as_bytes()));
        redactions.push(base64_encode(format!("oauth2:{token}").as_bytes()));
        redactions.push(header);
    }
    GitCommandSpec {
        args,
        env,
        redactions,
    }
}

pub(super) fn url_uses_ssh(url: &str) -> bool {
    let lower = url.to_lowercase();
    lower.starts_with("ssh://") || lower.starts_with("git@") || looks_like_scp(url)
}

fn basic_header(token: &str) -> String {
    format!(
        "Authorization: Basic {}",
        base64_encode(format!("oauth2:{token}").as_bytes())
    )
}

pub(super) fn base64_encode(data: &[u8]) -> String {
    const TABLE: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    let mut index = 0;
    while index + 3 <= data.len() {
        let chunk =
            ((data[index] as u32) << 16) | ((data[index + 1] as u32) << 8) | data[index + 2] as u32;
        out.push(TABLE[((chunk >> 18) & 63) as usize] as char);
        out.push(TABLE[((chunk >> 12) & 63) as usize] as char);
        out.push(TABLE[((chunk >> 6) & 63) as usize] as char);
        out.push(TABLE[(chunk & 63) as usize] as char);
        index += 3;
    }
    let rest = data.len() - index;
    if rest == 1 {
        let chunk = (data[index] as u32) << 16;
        out.push(TABLE[((chunk >> 18) & 63) as usize] as char);
        out.push(TABLE[((chunk >> 12) & 63) as usize] as char);
        out.push('=');
        out.push('=');
    } else if rest == 2 {
        let chunk = ((data[index] as u32) << 16) | ((data[index + 1] as u32) << 8);
        out.push(TABLE[((chunk >> 18) & 63) as usize] as char);
        out.push(TABLE[((chunk >> 12) & 63) as usize] as char);
        out.push(TABLE[((chunk >> 6) & 63) as usize] as char);
        out.push('=');
    }
    out
}

pub(super) fn is_auth_failure(lower: &str) -> bool {
    lower.contains("authentication failed")
        || lower.contains("could not read username")
        || lower.contains("permission denied")
        || lower.contains("invalid username or token")
        || lower.contains("terminal prompts disabled")
        || lower.contains("authentication required")
        || lower.contains("support for password authentication was removed")
}

fn redact_url_userinfo(text: &str) -> String {
    let mut result = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(index) = rest.find("://") {
        let after = index + 3;
        result.push_str(&rest[..after]);
        let tail = &rest[after..];
        let end = tail.find(char::is_whitespace).unwrap_or(tail.len());
        let segment = &tail[..end];
        if let Some(at) = segment.find('@') {
            let before = &segment[..at];
            if !before.is_empty() && !before.contains('/') {
                result.push_str("******");
                result.push_str(&segment[at..]);
            } else {
                result.push_str(segment);
            }
        } else {
            result.push_str(segment);
        }
        rest = &tail[end..];
    }
    result.push_str(rest);
    result
}
