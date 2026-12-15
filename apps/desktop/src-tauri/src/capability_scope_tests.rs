//! 一键配置 MCP 靠 Tauri fs 插件（前端的 exists / mkdir / readTextFile / writeTextFile）写各 IDE 的用户级配置，
//! 能不能写完全取决于 capabilities/default.json 里的静态权限，和运行时授权（allow_user_fs_path / check_grantable
//! 的拒绝名单）无关。这里用与 Tauri 相同的 glob 选项（require_literal_separator + Unix 上 require_literal_leading_dot）
//! 检查：每个 IDE 的配置文件和它的父目录，在 macOS / Linux 的主目录下都被放行。
//! Windows 的盘符路径只能在 Windows 上实测（见交付说明），这里不模拟。

use glob::{MatchOptions, Pattern};
use serde_json::Value;
use std::path::{Path, PathBuf};

const CAPABILITY: &str = include_str!("../capabilities/default.json");

fn allow_patterns(permission: &str, home: &str) -> Vec<Pattern> {
    let doc: Value = serde_json::from_str(CAPABILITY).expect("capabilities/default.json 是合法 JSON");
    let mut out = Vec::new();
    for item in doc["permissions"].as_array().expect("permissions 是数组") {
        if item["identifier"] != permission {
            continue;
        }
        for rule in item["allow"].as_array().into_iter().flatten() {
            let raw = rule["path"].as_str().expect("path 是字符串");
            let expanded = raw
                .replace("$HOME", home)
                .replace("$APPDATA", &format!("{home}/.local/share/com.gteam.desktop"));
            out.push(Pattern::new(&expanded).expect("pattern"));
        }
    }
    assert!(!out.is_empty(), "{permission} 没有任何 allow 规则");
    out
}

fn is_allowed(permission: &str, home: &str, path: &str) -> bool {
    let options = MatchOptions {
        require_literal_separator: true,
        require_literal_leading_dot: true, // Tauri 在 Unix 上的默认值
        ..Default::default()
    };
    let path: PathBuf = Path::new(path).components().collect();
    allow_patterns(permission, home)
        .iter()
        .any(|pattern| pattern.matches_path_with(&path, options))
}

fn ide_files(home: &str) -> Vec<(String, String)> {
    // (配置文件, 它的父目录)
    [
        ".cursor/mcp.json",
        ".claude.json",
        ".codex/config.toml",
        ".codebuddy/.mcp.json",
        ".codebuddy/mcp.json",
        ".codebuddy.json",
    ]
    .iter()
    .map(|rel| {
        let file = format!("{home}/{rel}");
        let parent = Path::new(&file).parent().unwrap().to_string_lossy().to_string();
        (file, parent)
    })
    .collect()
}

#[test]
fn one_click_targets_are_writable_on_macos_and_linux_homes() {
    for home in ["/Users/hunter", "/home/hunter"] {
        for (file, parent) in ide_files(home) {
            for permission in ["fs:allow-exists", "fs:allow-read-text-file", "fs:allow-write-text-file"] {
                assert!(is_allowed(permission, home, &file), "{permission} 不放行 {file}");
            }
            // 目录不存在时一键配置会先 mkdir 父目录（~/.claude.json 的父目录就是主目录本身）
            assert!(is_allowed("fs:allow-mkdir", home, &parent), "fs:allow-mkdir 不放行 {parent}");
            assert!(is_allowed("fs:allow-exists", home, &parent), "fs:allow-exists 不放行 {parent}");
        }
        // 旧版明文凭据文件的清理
        assert!(is_allowed("fs:allow-remove", home, &format!("{home}/.gteam/mcp-credentials.json")));
    }
}

#[test]
fn capability_scope_is_not_wider_than_the_ide_files() {
    let home = "/Users/hunter";
    for permission in ["fs:allow-write-text-file", "fs:allow-remove"] {
        for path in [
            "/Users/hunter/.ssh/authorized_keys",
            "/Users/hunter/.aws/credentials",
            "/Users/hunter/.bashrc",
            "/Users/hunter/.zshrc",
            "/Users/hunter/Documents/notes.txt",
        ] {
            assert!(!is_allowed(permission, home, path), "{permission} 不该放行 {path}");
        }
    }
}

#[test]
fn deny_list_does_not_touch_the_ide_config_directories() {
    // 运行时授权的拒绝名单（allow_user_fs_path）只保护凭据/密钥目录；IDE 配置目录不在名单里，
    // 所以即使用户之后又通过选择目录授权了这些目录，也不会被误伤。
    let home = Path::new("/Users/hunter");
    for dir in [".cursor", ".codex", ".codebuddy", ".gteam", ".claude"] {
        let path = home.join(dir);
        assert!(
            crate::local_fs_scope::check_grantable(&path, Some(home), true).is_ok(),
            "{dir} 不应被拒绝名单拦住"
        );
    }
    for dir in [".ssh", ".aws", ".gnupg"] {
        assert!(crate::local_fs_scope::check_grantable(&home.join(dir), Some(home), true).is_err());
    }
}
