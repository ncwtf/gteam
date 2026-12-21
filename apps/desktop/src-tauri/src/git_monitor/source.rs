//! 仓库地址识别：把用户输入归类为本地路径、HTTPS 或 SSH 远程地址，并去掉内嵌的访问令牌。
//! 同时生成用于去重的规范化 key。

use super::{is_wsl_path, ClassifiedSource, SourceKind};

pub fn classify_source(input: &str) -> Result<ClassifiedSource, String> {
    let trimmed = trim_wrapping(input);
    if trimmed.is_empty() {
        return Err("请填写仓库路径或远程仓库地址".into());
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("仓库路径或地址包含无法识别的字符".into());
    }

    let lower = trimmed.to_lowercase();
    if lower.starts_with("https://") || lower.starts_with("http://") {
        return classify_http(&trimmed);
    }
    if lower.starts_with("ssh://") || lower.starts_with("git://") {
        return classify_ssh_url(&trimmed);
    }
    if lower.starts_with("file://") {
        let path = file_url_to_path(&trimmed)?;
        return Ok(ClassifiedSource {
            kind: SourceKind::Local,
            normalized: path,
            embedded_token: None,
        });
    }
    if looks_like_scp(&trimmed) {
        return classify_scp(&trimmed);
    }
    Ok(ClassifiedSource {
        kind: SourceKind::Local,
        normalized: trimmed,
        embedded_token: None,
    })
}


pub fn canonical_key(source: &ClassifiedSource) -> String {
    match source.kind {
        SourceKind::Local => canonical_local(&source.normalized),
        SourceKind::RemoteHttps | SourceKind::RemoteSsh => strip_dot_git(&source.normalized),
    }
}

pub fn duplicate_key(connection_id: &str, source: &ClassifiedSource) -> String {
    format!("{}\n{}", connection_id.trim(), canonical_key(source))
}

fn classify_http(raw: &str) -> Result<ClassifiedSource, String> {
    if raw.contains(char::is_whitespace) {
        return Err("远程仓库地址不能包含空格".into());
    }
    let scheme_end = raw
        .find("://")
        .ok_or_else(|| "远程仓库地址无效".to_string())?;
    let scheme = raw[..scheme_end].to_lowercase();
    if scheme != "https" && scheme != "http" {
        return Err("不支持该协议。请使用 https://、http://、ssh:// 或 git@ 开头的地址".into());
    }
    let rest = &raw[scheme_end + 3..];
    if rest.is_empty() {
        return Err("远程仓库地址不完整。请填写类似 https://github.com/owner/repo 的地址".into());
    }
    let (userinfo, hostpath) = split_userinfo(rest)?;
    let (host, path) = split_host_and_path(hostpath)?;
    let token = token_from_userinfo(userinfo);
    let normalized = format!(
        "{scheme}://{}{}",
        host.to_lowercase(),
        normalize_repo_path(path)
    );
    if authority_has_userinfo(&normalized) {
        return Err("远程仓库地址无效".into());
    }
    Ok(ClassifiedSource {
        kind: SourceKind::RemoteHttps,
        normalized,
        embedded_token: token,
    })
}

fn classify_ssh_url(raw: &str) -> Result<ClassifiedSource, String> {
    if raw.contains(char::is_whitespace) {
        return Err("远程仓库地址不能包含空格".into());
    }
    let scheme_end = raw
        .find("://")
        .ok_or_else(|| "远程仓库地址无效".to_string())?;
    let scheme = raw[..scheme_end].to_lowercase();
    if scheme != "ssh" && scheme != "git" {
        return Err("不支持该协议。请使用 https://、http://、ssh:// 或 git@ 开头的地址".into());
    }
    let rest = &raw[scheme_end + 3..];
    let (userinfo, hostpath) = split_userinfo(rest)?;
    let (host, path) = split_host_and_path(hostpath)?;
    let user = userinfo
        .split_once(':')
        .map(|(user, _)| user)
        .unwrap_or(userinfo);
    let auth = if user.is_empty() {
        String::new()
    } else {
        format!("{user}@")
    };
    let normalized = format!(
        "{scheme}://{auth}{}{}",
        host.to_lowercase(),
        normalize_repo_path(path)
    );
    Ok(ClassifiedSource {
        kind: SourceKind::RemoteSsh,
        normalized,
        embedded_token: None,
    })
}

fn classify_scp(raw: &str) -> Result<ClassifiedSource, String> {
    if raw.contains(char::is_whitespace) {
        return Err("远程仓库地址不能包含空格".into());
    }
    let Some((user_host, path)) = raw.split_once(':') else {
        return Err("远程仓库地址无效。SSH 地址请使用 git@host:owner/repo.git".into());
    };
    let Some((user, host)) = user_host.rsplit_once('@') else {
        return Err(
            "远程仓库地址无效。SSH 地址请使用 git@host:owner/repo.git 或 ssh:// 形式".into(),
        );
    };
    if user.is_empty() || host.is_empty() || path.trim_matches('/').is_empty() {
        return Err("远程仓库地址不完整。SSH 地址请使用 git@host:owner/repo.git".into());
    }
    Ok(ClassifiedSource {
        kind: SourceKind::RemoteSsh,
        normalized: format!("{user}@{}:{}", host.to_lowercase(), path.trim_matches('/')),
        embedded_token: None,
    })
}

pub(super) fn looks_like_scp(value: &str) -> bool {
    if value.contains("://") || value.contains('\\') {
        return false;
    }
    let bytes = value.as_bytes();
    if bytes.len() >= 2 && bytes[1] == b':' && bytes[0].is_ascii_alphabetic() {
        return false;
    }
    let Some((user_host, path)) = value.split_once(':') else {
        return false;
    };
    !user_host.is_empty() && !path.is_empty() && user_host.contains('@')
}

fn file_url_to_path(url: &str) -> Result<String, String> {
    let Some((_, rest)) = url.split_once("://") else {
        return Err("file:// 地址无效".into());
    };
    let rest = rest.strip_prefix("localhost").unwrap_or(rest);
    if rest.is_empty() || rest == "/" {
        return Err("file:// 地址无效".into());
    }
    if rest.len() >= 3 && rest.as_bytes()[0] == b'/' && rest.as_bytes()[2] == b':' {
        return Ok(rest[1..].to_string());
    }
    Ok(rest.to_string())
}

fn split_userinfo(rest: &str) -> Result<(&str, &str), String> {
    let path_start = rest.find('/').unwrap_or(rest.len());
    let authority = &rest[..path_start];
    if let Some(at) = authority.rfind('@') {
        let host = &authority[at + 1..];
        if host.is_empty() {
            return Err("远程仓库地址无效".into());
        }
        Ok((&authority[..at], &rest[at + 1..]))
    } else {
        Ok(("", rest))
    }
}

fn split_host_and_path(hostpath: &str) -> Result<(&str, &str), String> {
    let Some(slash) = hostpath.find('/') else {
        return Err(
            "远程仓库地址不完整。需要包含主机名和仓库路径，例如 https://github.com/owner/repo"
                .into(),
        );
    };
    let host = &hostpath[..slash];
    let path = &hostpath[slash..];
    if host.is_empty() || path.trim_matches('/').is_empty() {
        return Err(
            "远程仓库地址不完整。需要包含主机名和仓库路径，例如 https://github.com/owner/repo"
                .into(),
        );
    }
    Ok((host, path))
}

fn normalize_repo_path(path: &str) -> String {
    let path = path.split(['?', '#']).next().unwrap_or(path);
    let mut cleaned = path.trim_end_matches('/').to_string();
    if !cleaned.starts_with('/') {
        cleaned.insert(0, '/');
    }
    cleaned
}

fn token_from_userinfo(userinfo: &str) -> Option<String> {
    if userinfo.is_empty() {
        return None;
    }
    let decoded = percent_decode(userinfo);
    let token = decoded
        .split_once(':')
        .map(|(_, password)| password.to_string())
        .unwrap_or(decoded);
    let token = token.trim().to_string();
    if token.is_empty() {
        None
    } else {
        Some(token)
    }
}

fn authority_has_userinfo(url: &str) -> bool {
    let Some((_, rest)) = url.split_once("://") else {
        return false;
    };
    rest.split('/').next().unwrap_or(rest).contains('@')
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            if let Ok(value) = u8::from_str_radix(
                std::str::from_utf8(&bytes[index + 1..index + 3]).unwrap_or(""),
                16,
            ) {
                out.push(value);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn canonical_local(path: &str) -> String {
    let trimmed = path.trim().trim_end_matches(['/', '\\']);
    if is_wsl_path(trimmed) {
        return trimmed.replace('/', "\\").to_lowercase();
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2 && bytes[1] == b':' && bytes[0].is_ascii_alphabetic() {
        return trimmed.replace('/', "\\").to_lowercase();
    }
    trimmed.to_string()
}

fn strip_dot_git(value: &str) -> String {
    let trimmed = value.trim().trim_end_matches('/');
    if trimmed.to_lowercase().ends_with(".git") {
        trimmed[..trimmed.len() - 4].to_string()
    } else {
        trimmed.to_string()
    }
}

fn trim_wrapping(input: &str) -> String {
    let trimmed = input.trim();
    let mut chars = trimmed.chars();
    let first = chars.next();
    let last = trimmed.chars().next_back();
    if matches!(
        (first, last),
        (Some('"'), Some('"')) | (Some('\''), Some('\''))
    ) && trimmed.len() >= 2
    {
        trimmed[1..trimmed.len() - 1].trim().to_string()
    } else {
        trimmed.to_string()
    }
}
