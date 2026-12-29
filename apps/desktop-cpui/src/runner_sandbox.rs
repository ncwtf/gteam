//! Pure-Rust read-only sandbox for the built-in Runner.
//!
//! Adapted from the GTeam M1-0 runner sandbox and local FS scope checks with all Tauri
//! dependencies removed. Every operation is confined to a canonical repository root, rejects
//! path traversal and symlink escapes, hides sensitive credential files, skips binary files and
//! validates git rev arguments against flag injection.

use std::collections::VecDeque;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};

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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerListFilesResult {
    pub entries: Vec<String>,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerReadFileResult {
    pub path: String,
    pub start_line: usize,
    pub end_line: usize,
    pub total_lines: usize,
    pub truncated: bool,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerGrepMatch {
    pub path: String,
    pub line: usize,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerGrepResult {
    pub matches: Vec<RunnerGrepMatch>,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerGitResult {
    pub mode: String,
    pub output: String,
    pub truncated: bool,
}

// ---------------------------------------------------------------------------
// Path grant / confinement helpers (adapted from local_fs_scope.rs, no Tauri)
// ---------------------------------------------------------------------------

fn lexical_normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

#[allow(dead_code)]
pub fn is_fs_root(path: &Path) -> bool {
    let normalized = lexical_normalize(path);
    matches!(
        normalized.components().collect::<Vec<_>>().as_slice(),
        [Component::RootDir]
            | [Component::Prefix(_)]
            | [Component::Prefix(_), Component::RootDir]
    )
}

/// Validates a user-entered absolute path for local filesystem access.
#[allow(dead_code)]
pub fn parse_user_path(path: &str) -> Result<PathBuf, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("路径不能为空".into());
    }
    if trimmed.contains('\0') {
        return Err("路径无效".into());
    }
    let parsed = PathBuf::from(trimmed);
    if !parsed.is_absolute() {
        return Err("只能授权绝对路径".into());
    }
    if is_fs_root(&parsed) {
        return Err("不能授权盘符根或系统根目录".into());
    }
    Ok(lexical_normalize(&parsed))
}

/// Credential/key directories under home that must never be granted as a whole.
const HOME_PROTECTED: &[&str] = &[
    ".ssh",
    ".gnupg",
    ".aws",
    ".azure",
    ".kube",
    ".password-store",
    ".config/gcloud",
    ".local/share/keyrings",
    "Library/Keychains",
    "AppData/Roaming/Microsoft/Credentials",
    "AppData/Roaming/Microsoft/Protect",
];

/// System directories (Unix). Windows is handled via environment variables below.
const SYSTEM_DIRS_UNIX: &[&str] = &[
    "/etc", "/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/boot", "/sys", "/proc", "/dev",
    "/System", "/Library", "/private/etc",
];

fn fold_case(path: &Path) -> PathBuf {
    PathBuf::from(path.to_string_lossy().to_lowercase())
}

/// Whether `path` equals `base` or is below it (case-insensitive on all platforms).
fn is_within(path: &Path, base: &Path) -> bool {
    fold_case(path).starts_with(fold_case(base))
}

/// Resolves an existing path to its real location, following symlinks. Non-existent tails are
/// appended to the nearest existing ancestor's real location; dangling symlinks are followed.
pub fn resolve_real(path: &Path) -> PathBuf {
    resolve_real_depth(path, 0)
}

fn resolve_real_depth(path: &Path, depth: u32) -> PathBuf {
    if depth > 40 {
        return path.to_path_buf();
    }
    if let Ok(real) = fs::canonicalize(path) {
        return lexical_normalize(&real);
    }
    if let Ok(meta) = fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            if let Ok(target) = fs::read_link(path) {
                let base = path
                    .parent()
                    .map(|p| resolve_real_depth(p, depth + 1))
                    .unwrap_or_default();
                return resolve_real_depth(&lexical_normalize(&base.join(target)), depth + 1);
            }
        }
    }
    match (path.parent(), path.file_name()) {
        (Some(parent), Some(name)) if !parent.as_os_str().is_empty() => {
            resolve_real_depth(parent, depth + 1).join(name)
        }
        _ => path.to_path_buf(),
    }
}

/// Rejects granting the home directory (when `is_dir`), its ancestors, credential directories
/// and system directory roots.
pub fn check_grantable(path: &Path, home: Option<&Path>, is_dir: bool) -> Result<(), String> {
    let mut candidates = vec![path.to_path_buf()];
    let real = resolve_real(path);
    if real != lexical_normalize(path) {
        candidates.push(real);
    }
    let home_real = home.and_then(|h| fs::canonicalize(h).ok());
    for candidate in &candidates {
        for home in home.into_iter().chain(home_real.as_deref()) {
            if is_dir && is_within(home, candidate) {
                return Err("不能授权用户主目录或它的上级目录，请选具体的项目目录".into());
            }
            for rel in HOME_PROTECTED {
                let protected = home.join(rel);
                if is_within(candidate, &protected)
                    || (is_dir && is_within(&protected, candidate))
                {
                    return Err(format!("不能授权凭据/密钥目录「{rel}」及其上级目录"));
                }
            }
        }
        if cfg!(windows) {
            for var in [
                "SystemRoot",
                "windir",
                "ProgramFiles",
                "ProgramFiles(x86)",
                "ProgramW6432",
            ] {
                if let Some(dir) = std::env::var_os(var) {
                    if !dir.is_empty() && is_within(candidate, Path::new(&dir)) {
                        return Err("不能授权系统目录".into());
                    }
                }
            }
        } else {
            for dir in SYSTEM_DIRS_UNIX {
                if is_within(candidate, Path::new(dir)) {
                    return Err("不能授权系统目录".into());
                }
            }
        }
    }
    Ok(())
}

pub fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from)
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME").map(PathBuf::from)
    }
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

/// Resolves a relative path against `repo_root` for read-only access, rejecting absolute paths,
/// `..` traversal, symlink escapes and sensitive credential files (`.env`, keys, secrets, ...).
/// The target must already exist as a regular file inside the repository.
#[allow(dead_code)]
pub fn resolve_safe_path(repo_root: &Path, rel: &str) -> Result<PathBuf, String> {
    let trimmed = rel.trim();
    if trimmed.is_empty() {
        return Err("文件路径不能为空".into());
    }
    let canonical_root = fs::canonicalize(repo_root)
        .map_err(|error| format!("无法访问仓库根目录：{error}"))?;
    if !canonical_root.is_dir() {
        return Err("仓库路径不是目录".into());
    }
    let (clean_rel, resolved) = resolve_confined_path(&canonical_root, trimmed)?;
    if clean_rel.as_os_str().is_empty() {
        return Err("文件路径不能为空".into());
    }
    if is_sensitive_rel_path(&clean_rel) {
        return Err("该文件属于敏感凭据/配置，已拒绝访问".into());
    }
    if let Ok(real_rel) = resolved.strip_prefix(&canonical_root) {
        if is_sensitive_rel_path(real_rel) {
            return Err("目标文件属于敏感凭据/配置，已拒绝访问".into());
        }
    }
    let meta = fs::metadata(&resolved).map_err(|error| format!("无法访问文件：{error}"))?;
    if !meta.is_file() {
        return Err("目标不是普通文件".into());
    }
    Ok(resolved)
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

/// Sensitive file denylist: keys, environment files, git credentials and package manager auth
/// files are refused for both reads and greps. `.env.example`-style templates are allowed.
pub fn is_sensitive_rel_path(rel: &Path) -> bool {
    let slash = to_slash_rel(rel).to_lowercase();
    if slash.is_empty() {
        return false;
    }

    if slash == ".git/config"
        || slash == ".git/credentials"
        || slash.starts_with(".git/hooks/")
        || slash.ends_with("/.git/config")
        || slash.ends_with("/.git/credentials")
        || slash.contains("/.git/hooks/")
    {
        return true;
    }

    let file_name = rel
        .file_name()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_default();

    // Allow example/template env files.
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

    if file_name.starts_with("id_rsa")
        || file_name.starts_with("id_ed25519")
        || file_name.starts_with("id_ecdsa")
        || file_name.starts_with("id_dsa")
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

/// String-path convenience wrapper used by the runner pre-check and callers that only have a
/// relative path string.
pub fn is_sensitive_rel_str(rel: &str) -> bool {
    let trimmed = rel.trim().replace('\\', "/");
    let trimmed = trimmed.trim_start_matches('/');
    is_sensitive_rel_path(Path::new(trimmed))
}

fn is_skipped_dir_name(name: &str) -> bool {
    SKIP_DIRS.iter().any(|d| d.eq_ignore_ascii_case(name))
}

fn looks_binary(bytes: &[u8]) -> bool {
    let probe_len = bytes.len().min(8192);
    bytes[..probe_len].contains(&0)
}

// ---------------------------------------------------------------------------
// Tauri-free runner command implementations
// ---------------------------------------------------------------------------

pub fn runner_list_files(
    repo_root: &str,
    subdir: Option<&str>,
    max_entries: Option<usize>,
) -> Result<RunnerListFilesResult, String> {
    let home = home_dir();
    list_files_in_repo(repo_root, subdir, max_entries, home.as_deref())
}

pub fn runner_read_file(
    repo_root: &str,
    rel_path: &str,
    start_line: Option<usize>,
    end_line: Option<usize>,
) -> Result<RunnerReadFileResult, String> {
    let home = home_dir();
    read_file_in_repo(repo_root, rel_path, start_line, end_line, home.as_deref())
}

pub fn runner_grep(
    repo_root: &str,
    query: &str,
    subdir: Option<&str>,
    max_matches: Option<usize>,
) -> Result<RunnerGrepResult, String> {
    let home = home_dir();
    grep_in_repo(repo_root, query, subdir, max_matches, home.as_deref())
}

pub fn runner_git_log_diff(
    repo_root: &str,
    mode: &str,
    commit: Option<&str>,
    limit: Option<usize>,
) -> Result<RunnerGitResult, String> {
    let home = home_dir();
    git_log_diff_in_repo(repo_root, mode, commit, limit, home.as_deref())
}

pub fn list_files_in_repo(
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

pub fn read_file_in_repo(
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

    // If a symlink resolves to a sensitive file inside the repo, refuse as well.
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

pub fn grep_in_repo(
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
            // A symlink to a sensitive file inside the repo is also skipped.
            if let Ok(real) = fs::canonicalize(&child_path) {
                if let Ok(real_rel) = real.strip_prefix(&canonical_root) {
                    if is_sensitive_rel_path(real_rel) {
                        continue;
                    }
                }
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

pub fn git_log_diff_in_repo(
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

    let output = Command::new("git")
        .current_dir(&canonical_root)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args(&args)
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

/// Returns `true` when the file name is a supported git revision token (for tests and callers).
#[allow(dead_code)]
pub fn is_valid_git_rev_for_test(rev: &str) -> bool {
    is_valid_git_rev(rev)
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
        let dir = std::env::temp_dir().join(format!("gteam-cpui-runner-{prefix}-{nanos}"));
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(
            dir.join("src/app.ts"),
            "export const hello = 'world';\nconst port = 3000;\n",
        )
        .unwrap();
        fs::write(dir.join(".env"), "SECRET_KEY=super-secret-value\n").unwrap();
        fs::write(dir.join(".env.example"), "PORT=3000\n").unwrap();
        fs::write(dir.join("server.pem"), "-----BEGIN PRIVATE KEY-----\n").unwrap();
        fs::write(dir.join("id_rsa"), "PRIVATE\n").unwrap();
        fs::write(dir.join("id_rsa.pub"), "ssh-rsa AAAA\n").unwrap();
        fs::write(dir.join("bin.dat"), [0u8, 1, 2, 3]).unwrap();
        dir
    }

    #[test]
    fn list_files_hides_sensitive_and_respects_root() {
        let dir = make_temp_repo("list");
        let res = runner_list_files(dir.to_str().unwrap(), None, None).unwrap();
        assert!(res.entries.contains(&"src/".to_string()));
        assert!(res.entries.contains(&"src/app.ts".to_string()));
        assert!(res.entries.contains(&".env.example".to_string()));
        assert!(!res.entries.contains(&".env".to_string()));
        assert!(!res.entries.contains(&"server.pem".to_string()));
        assert!(!res.entries.contains(&"id_rsa".to_string()));
        assert!(!res.entries.contains(&"id_rsa.pub".to_string()));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_file_blocks_traversal_and_sensitive_files() {
        let dir = make_temp_repo("read");
        let root = dir.to_str().unwrap();

        let ok = runner_read_file(root, "src/app.ts", Some(1), Some(1)).unwrap();
        assert_eq!(ok.total_lines, 2);
        assert!(ok.content.contains("1|export const hello = 'world';"));
        assert!(ok.truncated);

        let env_ex = runner_read_file(root, ".env.example", None, None).unwrap();
        assert!(env_ex.content.contains("PORT=3000"));

        assert!(runner_read_file(root, ".env", None, None).is_err());
        assert!(runner_read_file(root, "server.pem", None, None).is_err());
        assert!(runner_read_file(root, "id_rsa", None, None).is_err());
        assert!(runner_read_file(root, ".git/config", None, None).is_err());

        assert!(runner_read_file(root, "../etc/passwd", None, None).is_err());
        assert!(runner_read_file(root, "/etc/passwd", None, None).is_err());
        assert!(runner_read_file(root, "bin.dat", None, None).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_safe_path_confines_and_blocks_sensitive_files() {
        let dir = make_temp_repo("safe");
        assert!(resolve_safe_path(&dir, "src/app.ts").is_ok());
        assert!(resolve_safe_path(&dir, "./src/app.ts").is_ok());
        assert!(resolve_safe_path(&dir, ".env.example").is_ok());
        assert!(resolve_safe_path(&dir, ".env").is_err());
        assert!(resolve_safe_path(&dir, "server.pem").is_err());
        assert!(resolve_safe_path(&dir, "id_rsa").is_err());
        assert!(resolve_safe_path(&dir, "../outside.txt").is_err());
        assert!(resolve_safe_path(&dir, "/etc/passwd").is_err());
        assert!(resolve_safe_path(&dir, "src").is_err());
        assert!(resolve_safe_path(&dir, "missing.ts").is_err());
        assert!(resolve_safe_path(&dir, "").is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn symlink_escape_is_blocked() {
        use std::os::unix::fs::symlink;
        let dir = make_temp_repo("symlink");
        let outside = std::env::temp_dir().join(format!(
            "gteam-cpui-outside-secret-{}.txt",
            std::process::id()
        ));
        fs::write(&outside, "TOP_SECRET").unwrap();
        symlink(&outside, dir.join("escape.txt")).unwrap();
        symlink(dir.join(".env"), dir.join("safe-alias.txt")).unwrap();

        let root = dir.to_str().unwrap();
        assert!(runner_read_file(root, "escape.txt", None, None).is_err());
        assert!(runner_read_file(root, "safe-alias.txt", None, None).is_err());

        let found = runner_grep(root, "TOP_SECRET", None, None).unwrap();
        assert!(found.matches.is_empty());

        let _ = fs::remove_file(&outside);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn grep_skips_sensitive_files_and_finds_code() {
        let dir = make_temp_repo("grep");
        let root = dir.to_str().unwrap();
        let found = runner_grep(root, "hello", None, None).unwrap();
        assert_eq!(found.matches.len(), 1);
        assert_eq!(found.matches[0].path, "src/app.ts");

        let leaked = runner_grep(root, "super-secret-value", None, None).unwrap();
        assert!(leaked.matches.is_empty());
        assert!(runner_grep(root, "", None, None).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn git_log_diff_runs_readonly_and_blocks_flag_injection() {
        let dir = make_temp_repo("git");
        let root = dir.to_str().unwrap();
        Command::new("git")
            .current_dir(&dir)
            .args(["init", "-q"])
            .status()
            .unwrap();
        Command::new("git")
            .current_dir(&dir)
            .args(["config", "user.email", "t@e.com"])
            .status()
            .unwrap();
        Command::new("git")
            .current_dir(&dir)
            .args(["config", "user.name", "Tester"])
            .status()
            .unwrap();
        Command::new("git")
            .current_dir(&dir)
            .args(["add", "src/app.ts"])
            .status()
            .unwrap();
        Command::new("git")
            .current_dir(&dir)
            .args(["commit", "-q", "-m", "init commit"])
            .status()
            .unwrap();

        let log = runner_git_log_diff(root, "log", None, Some(5)).unwrap();
        assert!(log.output.contains("init commit"));

        let show = runner_git_log_diff(root, "show", Some("HEAD"), None).unwrap();
        assert!(show.output.contains("src/app.ts"));

        assert!(runner_git_log_diff(root, "push", None, None).is_err());
        assert!(runner_git_log_diff(root, "show", Some("--exec=id"), None).is_err());
        assert!(runner_git_log_diff(root, "show", Some("HEAD;id"), None).is_err());
        assert!(runner_git_log_diff(root, "show", Some("HEAD..main"), None).is_err());
        assert!(is_valid_git_rev_for_test("HEAD~2"));
        assert!(!is_valid_git_rev_for_test("--all"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn system_or_home_dir_cannot_be_repo_root() {
        let home = Path::new("/home/tester");
        assert!(validate_repo_root("/etc", Some(home)).is_err());
        assert!(validate_repo_root("/home/tester", Some(home)).is_err());
        assert!(validate_repo_root("relative/path", Some(home)).is_err());
    }

    #[test]
    fn grant_rejects_home_ancestors_and_credentials() {
        let home = if cfg!(windows) {
            PathBuf::from(r"C:\Users\hunter")
        } else {
            PathBuf::from("/home/hunter")
        };
        let ok = |p: PathBuf, dir: bool| check_grantable(&p, Some(&home), dir);
        assert!(ok(home.clone(), true).is_err());
        assert!(ok(home.parent().unwrap().to_path_buf(), true).is_err());
        assert!(ok(home.join(".ssh"), true).is_err());
        assert!(ok(home.join(".ssh").join("keys"), true).is_err());
        assert!(ok(home.join(".local"), true).is_err());
        assert!(ok(home.join(".gnupg"), false).is_err());
        assert!(ok(home.join("work").join("gteam"), true).is_ok());
        assert!(ok(home.join("Documents"), true).is_ok());
        assert!(ok(home.join("notes.md"), false).is_ok());
        assert!(ok(home.join(".cursor"), true).is_ok());
    }

    #[test]
    fn grant_rejects_system_dirs() {
        if cfg!(unix) {
            for p in ["/etc", "/etc/ssh", "/usr/lib", "/bin", "/proc/1", "/System/Library"] {
                assert!(check_grantable(Path::new(p), None, true).is_err(), "{p}");
            }
            assert!(check_grantable(Path::new("/tmp/gteam-sync"), None, true).is_ok());
            assert!(check_grantable(Path::new("/srv/repos/gteam"), None, true).is_ok());
        }
    }

    #[test]
    fn grant_rejects_case_variants_on_every_platform() {
        let home = if cfg!(windows) {
            PathBuf::from(r"C:\Users\hunter")
        } else {
            PathBuf::from("/home/hunter")
        };
        let upper = PathBuf::from(home.to_string_lossy().to_uppercase());
        let ok = |p: PathBuf, dir: bool| check_grantable(&p, Some(&home), dir);
        for rel in [
            ".SSH",
            ".Ssh",
            ".AWS",
            ".Aws/x",
            ".GnuPG",
            ".KUBE",
            ".Config/GCloud",
            ".Local/Share/KeyRings",
        ] {
            assert!(ok(home.join(rel), true).is_err(), "目录 {rel}");
            assert!(ok(home.join(rel).join("x"), false).is_err(), "文件 {rel}/x");
        }
        assert!(ok(upper.clone(), true).is_err());
        assert!(ok(upper.parent().unwrap().to_path_buf(), true).is_err());
        assert!(check_grantable(&home.join(".ssh"), Some(&upper), true).is_err());
        assert!(ok(home.join("Work").join("App"), true).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn resolve_real_uses_nearest_existing_ancestor() {
        use std::os::unix::fs::symlink;
        let base = std::env::temp_dir().join(format!(
            "gteam-cpui-grant-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = fs::remove_dir_all(&base);
        let home = base.join("home");
        fs::create_dir_all(home.join(".ssh")).unwrap();
        fs::create_dir_all(home.join("work")).unwrap();
        symlink(home.join(".ssh"), home.join("work").join("lnk")).unwrap();

        let real = resolve_real(&home.join("work").join("lnk").join("x").join("y.txt"));
        let ssh_real = fs::canonicalize(home.join(".ssh")).unwrap();
        assert_eq!(real, ssh_real.join("x").join("y.txt"));
        assert!(check_grantable(&home.join("work").join("lnk"), Some(&home), true).is_err());
        assert!(check_grantable(
            &home.join("work").join("lnk").join("nonexistent"),
            Some(&home),
            false
        )
        .is_err());
        assert!(check_grantable(&home.join("work").join("new").join("out.txt"), Some(&home), false).is_ok());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn path_parsing_rejects_roots_and_relative_paths() {
        assert!(parse_user_path("").is_err());
        assert!(parse_user_path("relative/path").is_err());
        assert!(is_fs_root(Path::new("/")));
        assert!(is_fs_root(Path::new("/.")));
        assert!(parse_user_path("/").is_err());
        assert!(parse_user_path("/tmp/../").is_err());
        #[cfg(windows)]
        {
            assert!(parse_user_path("/tmp/gteam").is_err());
            assert!(parse_user_path(r"C:\").is_err());
            assert!(parse_user_path(r"C:\tmp\gteam").is_ok());
        }
        #[cfg(not(windows))]
        assert!(parse_user_path("/tmp/gteam").is_ok());
    }

    #[test]
    fn sensitive_path_classification_matches_contract() {
        assert!(is_sensitive_rel_str(".env"));
        assert!(is_sensitive_rel_str(".env.local"));
        assert!(!is_sensitive_rel_str(".env.example"));
        assert!(!is_sensitive_rel_str(".env.sample"));
        assert!(is_sensitive_rel_str("nested/.env.production"));
        assert!(is_sensitive_rel_str(".git/config"));
        assert!(is_sensitive_rel_str("sub/.git/config"));
        assert!(is_sensitive_rel_str(".git/hooks/pre-commit"));
        assert!(is_sensitive_rel_str("certs/private.pem"));
        assert!(is_sensitive_rel_str("tls/server.key"));
        assert!(is_sensitive_rel_str("id_rsa"));
        assert!(is_sensitive_rel_str("keys/id_rsa.pub"));
        assert!(is_sensitive_rel_str("secrets.json"));
        assert!(is_sensitive_rel_str("service-account-prod.json"));
        assert!(!is_sensitive_rel_str("src/app.ts"));
    }
}
