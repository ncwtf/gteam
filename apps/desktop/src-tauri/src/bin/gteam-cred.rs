//! 读取与桌面端相同的系统凭据库条目（Windows Credential Manager / Secret Service / Keychain）。
//! 服务名与 apps/desktop 的 keyring_store 保持一致：com.gteam.desktop，账户为规范后的服务地址。
use keyring::Entry;
use std::env;
use std::io::{self, Read, Write};

const SERVICE_NAME: &str = "com.gteam.desktop";

fn canonical_server_url(url: &str) -> String {
    url.trim().trim_end_matches('/').to_string()
}

fn is_missing(err: &keyring::Error) -> bool {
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

fn entry_for(url: &str) -> Result<Entry, String> {
    Entry::new(SERVICE_NAME, &canonical_server_url(url))
        .map_err(|err| err.to_string())
}

fn get_token(url: &str) -> Result<Option<String>, String> {
    let candidates = {
        let canonical = canonical_server_url(url);
        let mut urls = vec![canonical.clone()];
        if url.trim() != canonical {
            urls.push(url.trim().to_string());
        }
        urls
    };
    for candidate in candidates {
        let entry = Entry::new(SERVICE_NAME, &candidate).map_err(|err| err.to_string())?;
        match entry.get_password() {
            Ok(token) if !token.is_empty() => return Ok(Some(token)),
            Ok(_) => continue,
            Err(err) if is_missing(&err) => continue,
            Err(err) => return Err(err.to_string()),
        }
    }
    Ok(None)
}

fn set_token(url: &str, token: &str) -> Result<(), String> {
    entry_for(url)?
        .set_password(token)
        .map_err(|err| err.to_string())
}

fn delete_token(url: &str) -> Result<(), String> {
    let canonical = canonical_server_url(url);
    let mut urls = vec![canonical.clone()];
    if url.trim() != canonical {
        urls.push(url.trim().to_string());
    }
    for candidate in urls {
        let entry = Entry::new(SERVICE_NAME, &candidate).map_err(|err| err.to_string())?;
        match entry.delete_password() {
            Ok(()) => {}
            Err(err) if is_missing(&err) => {}
            Err(err) => return Err(err.to_string()),
        }
    }
    Ok(())
}

fn usage() -> i32 {
    eprintln!("usage: gteam-cred get <serverUrl>");
    eprintln!("       gteam-cred set <serverUrl>   (token on stdin)");
    eprintln!("       gteam-cred delete <serverUrl>");
    1
}

fn main() {
    let mut args = env::args().skip(1);
    let action = match args.next() {
        Some(value) => value,
        None => std::process::exit(usage()),
    };
    let url = match args.next() {
        Some(value) if !value.is_empty() => value,
        _ => std::process::exit(usage()),
    };
    let code = match action.as_str() {
        "get" => match get_token(&url) {
            Ok(Some(token)) => {
                let mut out = io::stdout().lock();
                let _ = writeln!(out, "{token}");
                0
            }
            Ok(None) => 2,
            Err(err) => {
                eprintln!("{err}");
                1
            }
        },
        "set" => {
            let mut token = String::new();
            if io::stdin().read_to_string(&mut token).is_err() {
                eprintln!("failed to read token from stdin");
                std::process::exit(1);
            }
            let token = token.trim_end_matches(['\r', '\n']);
            if token.is_empty() {
                eprintln!("empty token");
                std::process::exit(1);
            }
            match set_token(&url, token) {
                Ok(()) => 0,
                Err(err) => {
                    eprintln!("{err}");
                    1
                }
            }
        }
        "delete" => match delete_token(&url) {
            Ok(()) => 0,
            Err(err) => {
                eprintln!("{err}");
                1
            }
        },
        _ => usage(),
    };
    std::process::exit(code);
}
