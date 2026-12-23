use std::collections::VecDeque;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Command;

use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::local_fs_scope::{check_grantable, resolve_real};
use crate::process_win::hide_console;

const DEFAULT_MAX_LIST_ENTRIES: usize = 200;
const HARD_MAX_LIST_ENTRIES: usize = 500;
const MAX_WALK_DEPTH: usize = 8;

const DEFAULT_READ_LINES: usize = 200;
const HARD_MAX_READ_LINES: usize = 400;
const HARD_MAX_READ_BYTES: usize = 64 * 1024;

const DEFAULT_MAX_GREP_MATCHES: usize = 50;
const HARD_MAX_GREP_MATCHES: usize = 100;
const MAX_GREP_FILE_BYTES: u64 = 512 * 1024;
const MAX_GREP_LINE_CHARS: usize = 240;

const HARD_MAX_GIT_OUTPUT_BYTES: usize = 32 * 1024;

const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    ".nuxt",
    ".turbo",
    ".cache",
    "__pycache__",
    ".venv",
    "venv",
    "vendor",
];

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerListFilesResult {
    pub entries: Vec<String>,
    pub truncated: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerReadFileResult {
    pub path: String,
    pub start_line: usize,
    pub end_line: usize,
    pub total_lines: usize,
    pub truncated: bool,
    pub content: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerGrepMatch {
    pub path: String,
    pub line: usize,
    pub text: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerGrepResult {
    pub matches: Vec<RunnerGrepMatch>,
    pub truncated: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerGitResult {
    pub mode: String,
    pub output: String,
    pub truncated: bool,
}

fn validate_repo_root(repo_root: &str, home: Option<&Path>) -> Result<PathBuf, String> {
    let trimmed = repo_root.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err("仓库路径无效".into());
    }
    let root = PathBuf::from(trimmed);
    if !root.is_absolute() {
        return Err("仓库路径必须是绝对路径".into());
    }
    check_grantable(&root, home, true)?;
    let canonical = fs::canonicalize(&root).map_err(|e| format!("无法访问仓库根目录：{e}"))?;
    if !canonical.is_dir() {
        return Err("仓库路径不是目录".into());
    }
    check_grantable(&canonical, home, true)?;
    Ok(canonical)
}

fn sanitize_relative_path(rel: &str) -> Result<PathBuf, String> {
    let trimmed = rel.trim();
    if trimmed.contains('\0') {
        return Err("路径包含非法空字节".into());
    }
    let normalized = trimmed.replace('\\', "/");
    let p = Path::new(&normalized);
    if p.is_absolute() {
        return Err("只允许仓库内相对路径".into());
    }
    let mut clean = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::CurDir => {}
            Component::Normal(seg) => clean.push(seg),
            Component::ParentDir => return Err("禁止使用 .. 越出仓库根目录".into()),
            Component::RootDir | Component::Prefix(_) => {
                return Err("只允许仓库内相对路径".into())
            }
        }
    }
    Ok(clean)
}

fn resolve_confined_path(canonical_root: &Path, rel: &str) -> Result<(PathBuf, PathBuf), String> {
    let clean_rel = sanitize_relative_path(rel)?;
    let candidate = if clean_rel.as_os_str().is_empty() {
        canonical_root.to_path_buf()
    } else {
        canonical_root.join(&clean_rel)
    };
    let resolved = resolve_real(&candidate);
    if !resolved.starts_with(canonical_root) {
        return Err("目标路径（或符号链接）越出了仓库根目录".into());
    }
    Ok((clean_rel, resolved))
}

fn to_slash_rel(path: &Path) -> String {
    path.components()
        .filter_map(|c| match c {
            Component::Normal(os) => Some(os.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// 敏感文件硬拦截名单：密钥、环境变量、Git 凭据、包管理器认证文件等一律禁止读取或检索。
pub(crate) fn is_sensitive_rel_path(rel: &Path) -> bool {
    let slash = to_slash_rel(rel).to_lowercase();
    if slash.is_empty() {
        return false;
    }

    // 拦截 .git 内部敏感配置与凭据
    if slash == ".git/config"
        || slash == ".git/credentials"
        || slash.starts_with(".git/hooks/")
        || slash.ends_with("/.git/config")
        || slash.ends_with("/.git/credentials")
    {
        return true;
    }

    let file_name = rel
        .file_name()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_default();

    // 允许示例模板文件
    if matches!(
        file_name.as_str(),
        ".env.example" | ".env.sample" | ".env.template" | ".env.dist"
    ) {
        return false;
    }

    if file_name == ".env" || file_name.starts_with(".env.") {
        return true;
    }

    if matches!(
        file_name.as_str(),
        ".npmrc"
            | ".pypirc"
            | ".netrc"
            | ".git-credentials"
            | ".dockercfg"
            | "credentials.json"
            | "secrets.json"
            | "secrets.yaml"
            | "secrets.yml"
            | "id_rsa"
            | "id_ed25519"
            | "id_ecdsa"
            | "id_dsa"
    ) {
        return true;
    }

    if file_name.starts_with("id_rsa.")
        || file_name.starts_with("id_ed25519.")
        || file_name.starts_with("id_ecdsa.")
        || file_name.starts_with("id_dsa.")
        || (file_name.starts_with("service-account") && file_name.ends_with(".json"))
    {
        return true;
    }

    let ext = rel
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if matches!(
        ext.as_str(),
        "pem" | "key" | "p12" | "pfx" | "jks" | "kdbx" | "keystore"
    ) {
        return true;
    }

    false
}

fn is_skipped_dir_name(name: &str) -> bool {
    SKIP_DIRS.iter().any(|d| d.eq_ignore_ascii_case(name))
}

fn looks_binary(bytes: &[u8]) -> bool {
    let probe_len = bytes.len().min(8192);
    bytes[..probe_len].contains(&0)
}

pub(crate) fn list_files_in_repo(
    repo_root: &str,
    subdir: Option<&str>,
    max_entries: Option<usize>,
    home: Option<&Path>,
) -> Result<RunnerListFilesResult, String> {
    let canonical_root = validate_repo_root(repo_root, home)?;
    let (base_rel, start_dir) = resolve_confined_path(&canonical_root, subdir.unwrap_or(""))?;
    if !start_dir.is_dir() {
        return Err("目标子目录不存在或不是目录".into());
    }

    let limit = max_entries
        .unwrap_or(DEFAULT_MAX_LIST_ENTRIES)
        .clamp(1, HARD_MAX_LIST_ENTRIES);

    let mut entries = Vec::new();
    let mut truncated = false;
    let mut queue: VecDeque<(PathBuf, PathBuf, usize)> = VecDeque::new();
    queue.push_back((start_dir, base_rel, 0));

    while let Some((dir, rel_prefix, depth)) = queue.pop_front() {
        if depth > MAX_WALK_DEPTH {
            continue;
        }
        let Ok(read_dir) = fs::read_dir(&dir) else {
            continue;
        };
        let mut children: Vec<_> = read_dir.filter_map(|e| e.ok()).collect();
        children.sort_by_key(|e| e.file_name());

        for entry in children {
            let file_name = entry.file_name();
            let name_str = file_name.to_string_lossy();
            let child_rel = rel_prefix.join(&file_name);
            let child_path = entry.path();

            let Ok(meta) = fs::symlink_metadata(&child_path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                let real = resolve_real(&child_path);
                if !real.starts_with(&canonical_root) {
                    continue;
                }
            }

            if meta.is_dir() {
                if is_skipped_dir_name(&name_str) {
                    continue;
                }
                if entries.len() >= limit {
                    truncated = true;
                    break;
                }
                entries.push(format!("{}/", to_slash_rel(&child_rel)));
                queue.push_back((child_path, child_rel, depth + 1));
            } else if meta.is_file() {
                if is_sensitive_rel_path(&child_rel) {
                    continue;
                }
                if entries.len() >= limit {
                    truncated = true;
                    break;
                }
                entries.push(to_slash_rel(&child_rel));
            }
        }
        if truncated {
            break;
        }
    }

    Ok(RunnerListFilesResult { entries, truncated })
}

pub(crate) fn read_file_in_repo(
    repo_root: &str,
    rel_path: &str,
    start_line: Option<usize>,
    end_line: Option<usize>,
    home: Option<&Path>,
) -> Result<RunnerReadFileResult, String> {
    if rel_path.trim().is_empty() {
        return Err("文件路径不能为空".into());
    }
    let canonical_root = validate_repo_root(repo_root, home)?;
    let (clean_rel, target) = resolve_confined_path(&canonical_root, rel_path)?;

    if is_sensitive_rel_path(&clean_rel) {
        return Err("该文件属于敏感凭据/配置，只读沙箱已拒绝读取".into());
    }

    // 符号链接目标若映射到仓库内敏感文件，同样拒绝
    if let Ok(real_rel) = target.strip_prefix(&canonical_root) {
        if is_sensitive_rel_path(real_rel) {
            return Err("目标文件属于敏感凭据/配置，只读沙箱已拒绝读取".into());
        }
    }

    let meta = fs::metadata(&target).map_err(|e| format!("无法读取文件：{e}"))?;
    if !meta.is_file() {
        return Err("目标不是普通文件".into());
    }

    let bytes = fs::read(&target).map_err(|e| format!("读取文件失败：{e}"))?;
    if looks_binary(&bytes) {
        return Err("不支持读取二进制文件".into());
    }
    let text = String::from_utf8_lossy(&bytes);
    let lines: Vec<&str> = text.lines().collect();
    let total_lines = lines.len();

    let start = start_line.unwrap_or(1).max(1);
    let requested_end = end_line.unwrap_or(start + DEFAULT_READ_LINES - 1);
    let clamped_end = requested_end
        .min(start.saturating_add(HARD_MAX_READ_LINES - 1))
        .min(total_lines.max(1));

    let mut out = String::new();
    let mut actual_end = start.saturating_sub(1);
    let mut truncated = clamped_end < total_lines;

    if total_lines > 0 && start <= total_lines {
        for (idx, line) in lines.iter().enumerate().skip(start - 1) {
            let line_no = idx + 1;
            if line_no > clamped_end {
                break;
            }
            let formatted = format!("{line_no}|{line}\n");
            if out.len() + formatted.len() > HARD_MAX_READ_BYTES {
                truncated = true;
                break;
            }
            out.push_str(&formatted);
            actual_end = line_no;
        }
    }

    Ok(RunnerReadFileResult {
        path: to_slash_rel(&clean_rel),
        start_line: start,
        end_line: actual_end,
        total_lines,
        truncated,
        content: out,
    })
}

pub(crate) fn grep_in_repo(
    repo_root: &str,
    query: &str,
    subdir: Option<&str>,
    max_matches: Option<usize>,
    home: Option<&Path>,
) -> Result<RunnerGrepResult, String> {
    let needle = query.trim();
    if needle.is_empty() {
        return Err("搜索关键词不能为空".into());
    }
    if needle.len() > 200 {
        return Err("搜索关键词过长（上限 200 字符）".into());
    }

    let canonical_root = validate_repo_root(repo_root, home)?;
    let (base_rel, start_dir) = resolve_confined_path(&canonical_root, subdir.unwrap_or(""))?;
    if !start_dir.is_dir() {
        return Err("目标子目录不存在或不是目录".into());
    }

    let limit = max_matches
        .unwrap_or(DEFAULT_MAX_GREP_MATCHES)
        .clamp(1, HARD_MAX_GREP_MATCHES);
    let needle_lower = needle.to_lowercase();

    let mut matches = Vec::new();
    let mut truncated = false;
    let mut queue: VecDeque<(PathBuf, PathBuf, usize)> = VecDeque::new();
    queue.push_back((start_dir, base_rel, 0));

    while let Some((dir, rel_prefix, depth)) = queue.pop_front() {
        if depth > MAX_WALK_DEPTH || truncated {
            continue;
        }
        let Ok(read_dir) = fs::read_dir(&dir) else {
            continue;
        };
        let mut children: Vec<_> = read_dir.filter_map(|e| e.ok()).collect();
        children.sort_by_key(|e| e.file_name());

        for entry in children {
            let file_name = entry.file_name();
            let name_str = file_name.to_string_lossy();
            let child_rel = rel_prefix.join(&file_name);
            let child_path = entry.path();

            let Ok(meta) = fs::symlink_metadata(&child_path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                let real = resolve_real(&child_path);
                if !real.starts_with(&canonical_root) {
                    continue;
                }
            }

            if meta.is_dir() {
                if !is_skipped_dir_name(&name_str) {
                    queue.push_back((child_path, child_rel, depth + 1));
                }
                continue;
            }
            if !meta.is_file() || meta.len() > MAX_GREP_FILE_BYTES {
                continue;
            }
            if is_sensitive_rel_path(&child_rel) {
                continue;
            }
            let Ok(bytes) = fs::read(&child_path) else {
                continue;
            };
            if looks_binary(&bytes) {
                continue;
            }
            let text = String::from_utf8_lossy(&bytes);
            let rel_str = to_slash_rel(&child_rel);
            for (idx, line) in text.lines().enumerate() {
                if line.to_lowercase().contains(&needle_lower) {
                    if matches.len() >= limit {
                        truncated = true;
                        break;
                    }
                    let clipped: String = line.chars().take(MAX_GREP_LINE_CHARS).collect();
                    matches.push(RunnerGrepMatch {
                        path: rel_str.clone(),
                        line: idx + 1,
                        text: clipped,
                    });
                }
            }
            if truncated {
                break;
            }
        }
    }

    Ok(RunnerGrepResult { matches, truncated })
}

fn is_valid_git_rev(rev: &str) -> bool {
    if rev.is_empty() || rev.len() > 64 || rev.starts_with('-') || rev.contains("..") {
        return false;
    }
    rev.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'^' | b'~' | b'/' | b'-'))
}

pub(crate) fn git_log_diff_in_repo(
    repo_root: &str,
    mode: &str,
    commit: Option<&str>,
    limit: Option<usize>,
    home: Option<&Path>,
) -> Result<RunnerGitResult, String> {
    let canonical_root = validate_repo_root(repo_root, home)?;
    let mode_norm = mode.trim().to_lowercase();
    let count = limit.unwrap_or(10).clamp(1, 30);

    let mut args: Vec<String> = vec!["--no-pager".into()];
    match mode_norm.as_str() {
        "log" => {
            args.extend([
                "log".into(),
                format!("-n{count}"),
                "--stat".into(),
                "--oneline".into(),
            ]);
        }
        "status" => {
            args.extend(["status".into(), "--short".into(), "--branch".into()]);
        }
        "diff" => {
            args.extend(["diff".into(), "--stat".into(), "--no-color".into()]);
        }
        "show" => {
            let rev = commit.unwrap_or("HEAD").trim();
            if !is_valid_git_rev(rev) {
                return Err("非法的 git commit 引用".into());
            }
            args.extend([
                "show".into(),
                "--stat".into(),
                "--no-color".into(),
                rev.into(),
            ]);
        }
        _ => {
            return Err("只读 git 模式仅支持 log / status / diff / show".into());
        }
    }

    let mut cmd = Command::new("git");
    hide_console(&mut cmd);
    cmd.current_dir(&canonical_root).args(&args);
    let output = cmd
        .output()
        .map_err(|e| format!("执行只读 git 命令失败：{e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "git 命令返回非零状态".into()
        } else {
            stderr
        });
    }

    let raw = String::from_utf8_lossy(&output.stdout);
    let truncated = raw.len() > HARD_MAX_GIT_OUTPUT_BYTES;
    let clipped = if truncated {
        let mut end = HARD_MAX_GIT_OUTPUT_BYTES;
        while !raw.is_char_boundary(end) && end > 0 {
            end -= 1;
        }
        raw[..end].to_string()
    } else {
        raw.into_owned()
    };

    Ok(RunnerGitResult {
        mode: mode_norm,
        output: clipped,
        truncated,
    })
}

#[tauri::command]
pub fn runner_list_files(
    app: AppHandle,
    repo_root: String,
    subdir: Option<String>,
    max_entries: Option<usize>,
) -> Result<RunnerListFilesResult, String> {
    let home = app.path().home_dir().ok();
    list_files_in_repo(&repo_root, subdir.as_deref(), max_entries, home.as_deref())
}

#[tauri::command]
pub fn runner_read_file(
    app: AppHandle,
    repo_root: String,
    rel_path: String,
    start_line: Option<usize>,
    end_line: Option<usize>,
) -> Result<RunnerReadFileResult, String> {
    let home = app.path().home_dir().ok();
    read_file_in_repo(
        &repo_root,
        &rel_path,
        start_line,
        end_line,
        home.as_deref(),
    )
}

#[tauri::command]
pub fn runner_grep(
    app: AppHandle,
    repo_root: String,
    query: String,
    subdir: Option<String>,
    max_matches: Option<usize>,
) -> Result<RunnerGrepResult, String> {
    let home = app.path().home_dir().ok();
    grep_in_repo(
        &repo_root,
        &query,
        subdir.as_deref(),
        max_matches,
        home.as_deref(),
    )
}

#[tauri::command]
pub fn runner_git_log_diff(
    app: AppHandle,
    repo_root: String,
    mode: String,
    commit: Option<String>,
    limit: Option<usize>,
) -> Result<RunnerGitResult, String> {
    let home = app.path().home_dir().ok();
    git_log_diff_in_repo(
        &repo_root,
        &mode,
        commit.as_deref(),
        limit,
        home.as_deref(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_repo(prefix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("gteam-runner-{prefix}-{nanos}"));
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(dir.join("src/app.ts"), "export const hello = 'world';\nconst port = 3000;\n")
            .unwrap();
        fs::write(dir.join(".env"), "SECRET_KEY=super-secret-value\n").unwrap();
        fs::write(dir.join(".env.example"), "PORT=3000\n").unwrap();
        fs::write(dir.join("server.pem"), "-----BEGIN PRIVATE KEY-----\n").unwrap();
        fs::write(dir.join("id_rsa"), "PRIVATE\n").unwrap();
        fs::write(dir.join("bin.dat"), [0u8, 1, 2, 3]).unwrap();
        dir
    }

    #[test]
    fn list_files_hides_sensitive_and_respects_root() {
        let dir = make_temp_repo("list");
        let res = list_files_in_repo(dir.to_str().unwrap(), None, None, None).unwrap();
        assert!(res.entries.contains(&"src/".to_string()));
        assert!(res.entries.contains(&"src/app.ts".to_string()));
        assert!(res.entries.contains(&".env.example".to_string()));
        assert!(!res.entries.contains(&".env".to_string()));
        assert!(!res.entries.contains(&"server.pem".to_string()));
        assert!(!res.entries.contains(&"id_rsa".to_string()));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_file_blocks_traversal_and_sensitive_files() {
        let dir = make_temp_repo("read");
        let root = dir.to_str().unwrap();

        // 正常读取 + 行号切片
        let ok = read_file_in_repo(root, "src/app.ts", Some(1), Some(1), None).unwrap();
        assert_eq!(ok.total_lines, 2);
        assert!(ok.content.contains("1|export const hello = 'world';"));
        assert!(ok.truncated);

        // .env.example 允许读取
        let env_ex = read_file_in_repo(root, ".env.example", None, None, None).unwrap();
        assert!(env_ex.content.contains("PORT=3000"));

        // 敏感文件硬拦截
        assert!(read_file_in_repo(root, ".env", None, None, None).is_err());
        assert!(read_file_in_repo(root, "server.pem", None, None, None).is_err());
        assert!(read_file_in_repo(root, "id_rsa", None, None, None).is_err());
        assert!(read_file_in_repo(root, ".git/config", None, None, None).is_err());

        // 目录穿越与绝对路径拦截
        assert!(read_file_in_repo(root, "../etc/passwd", None, None, None).is_err());
        assert!(read_file_in_repo(root, "/etc/passwd", None, None, None).is_err());

        // 二进制拦截
        assert!(read_file_in_repo(root, "bin.dat", None, None, None).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn symlink_escape_is_blocked() {
        use std::os::unix::fs::symlink;
        let dir = make_temp_repo("symlink");
        let outside = std::env::temp_dir().join("gteam-outside-secret.txt");
        fs::write(&outside, "TOP_SECRET").unwrap();
        symlink(&outside, dir.join("escape.txt")).unwrap();
        symlink(dir.join(".env"), dir.join("safe-alias.txt")).unwrap();

        let root = dir.to_str().unwrap();
        assert!(read_file_in_repo(root, "escape.txt", None, None, None).is_err());
        assert!(read_file_in_repo(root, "safe-alias.txt", None, None, None).is_err());

        let _ = fs::remove_file(&outside);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn grep_skips_sensitive_files_and_finds_code() {
        let dir = make_temp_repo("grep");
        let root = dir.to_str().unwrap();
        let found = grep_in_repo(root, "hello", None, None, None).unwrap();
        assert_eq!(found.matches.len(), 1);
        assert_eq!(found.matches[0].path, "src/app.ts");

        // .env 里的 SECRET_KEY 绝不能被 grep 命中
        let leaked = grep_in_repo(root, "super-secret-value", None, None, None).unwrap();
        assert!(leaked.matches.is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn git_log_diff_runs_readonly_and_blocks_flag_injection() {
        let dir = make_temp_repo("git");
        let root = dir.to_str().unwrap();
        Command::new("git").current_dir(&dir).args(["init", "-q"]).status().unwrap();
        Command::new("git").current_dir(&dir).args(["config", "user.email", "t@e.com"]).status().unwrap();
        Command::new("git").current_dir(&dir).args(["config", "user.name", "Tester"]).status().unwrap();
        Command::new("git").current_dir(&dir).args(["add", "src/app.ts"]).status().unwrap();
        Command::new("git").current_dir(&dir).args(["commit", "-q", "-m", "init commit"]).status().unwrap();

        let log = git_log_diff_in_repo(root, "log", None, Some(5), None).unwrap();
        assert!(log.output.contains("init commit"));

        let show = git_log_diff_in_repo(root, "show", Some("HEAD"), None, None).unwrap();
        assert!(show.output.contains("src/app.ts"));

        // 拒绝非法模式与参数注入
        assert!(git_log_diff_in_repo(root, "push", None, None, None).is_err());
        assert!(git_log_diff_in_repo(root, "show", Some("--exec=id"), None, None).is_err());
        assert!(git_log_diff_in_repo(root, "show", Some("HEAD;id"), None, None).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn system_or_home_dir_cannot_be_repo_root() {
        let home = Path::new("/home/tester");
        assert!(validate_repo_root("/etc", Some(home)).is_err());
        assert!(validate_repo_root("/home/tester", Some(home)).is_err());
    }
}
