use std::path::{Component, Path, PathBuf};
use tauri::AppHandle;
use tauri_plugin_fs::FsExt;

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

fn is_fs_root(path: &Path) -> bool {
    let normalized = lexical_normalize(path);
    matches!(
        normalized.components().collect::<Vec<_>>().as_slice(),
        [Component::RootDir]
            | [Component::Prefix(_)]
            | [Component::Prefix(_), Component::RootDir]
    )
}

fn parse_user_path(path: &str) -> Result<PathBuf, String> {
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

/// 用户主目录下不能整个授权出去的凭据/密钥目录（相对主目录，统一用 / 分隔）。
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

/// 不能授权的系统目录（Unix）。Windows 另按环境变量里的 Windows / Program Files 判断。
const SYSTEM_DIRS_UNIX: &[&str] = &[
    "/etc", "/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/boot", "/sys", "/proc", "/dev",
    "/System", "/Library", "/private/etc",
];

/// 比较路径前统一转小写，所有平台都一样。
/// Tauri 的 fs scope 用 glob 匹配，而 glob 的 MatchOptions 是 `Default`（case_sensitive = false），
/// 也就是说在 Linux 上授权 `~/.SSH`、`~/.Ssh/x` 同样会放开真实的 `~/.ssh`。
/// 所以拒绝名单（家目录及上级、凭据目录、系统目录）不能只在 Windows / macOS 上忽略大小写。
fn fold_case(path: &Path) -> PathBuf {
    PathBuf::from(path.to_string_lossy().to_lowercase())
}

/// `path` 是否等于 `base` 或在它下面（Windows / macOS 不区分大小写）。
fn is_within(path: &Path, base: &Path) -> bool {
    fold_case(path).starts_with(fold_case(base))
}

/// 运行时授权的安全检查：只授权用户选的代码/同步目录，不能把家目录、它的上级、凭据目录或系统目录整个放开。
/// `is_dir` 为 false 时（只授权一个文件）不做「家目录及上级」检查，允许把文件直接存到家目录。
/// 路径和（存在时）它的真实路径都要过一遍，避免用符号链接绕开。
/// 解析出路径的「真实位置」：存在的部分用 canonicalize（跟随符号链接），
/// 不存在的部分（文件名、缺的多级目录）接在「最近的已存在祖先」的真实路径后面。
/// 悬空符号链接（链接存在、目标不存在）会读出目标继续解析，不能当成「不存在」放过去。
pub(crate) fn resolve_real(path: &Path) -> PathBuf {
    resolve_real_depth(path, 0)
}

fn resolve_real_depth(path: &Path, depth: u32) -> PathBuf {
    if depth > 40 {
        return path.to_path_buf();
    }
    if let Ok(real) = std::fs::canonicalize(path) {
        return lexical_normalize(&real);
    }
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            if let Ok(target) = std::fs::read_link(path) {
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

/// 运行时授权的安全检查：只授权用户选的代码/同步目录，不能把家目录、它的上级、凭据目录或系统目录整个放开。
/// `is_dir` 为 false 时（只授权一个文件）不做「家目录及上级」检查，允许把文件直接存到家目录。
/// 路径本身和它的真实位置都要过一遍；路径不存在时用「最近的已存在祖先」的真实路径，避免用
/// 「符号链接/不存在的文件名」绕开（例如 link-to-.ssh/nonexistent）。
pub(crate) fn check_grantable(path: &Path, home: Option<&Path>, is_dir: bool) -> Result<(), String> {
    let mut candidates = vec![path.to_path_buf()];
    let real = resolve_real(path);
    if real != lexical_normalize(path) {
        candidates.push(real);
    }
    let home_real = home.and_then(|h| std::fs::canonicalize(h).ok());
    for candidate in &candidates {
        for home in home.into_iter().chain(home_real.as_deref()) {
            if is_dir && is_within(home, candidate) {
                return Err("不能授权用户主目录或它的上级目录，请选具体的项目目录".into());
            }
            for rel in HOME_PROTECTED {
                let protected = home.join(rel);
                if is_within(candidate, &protected) || (is_dir && is_within(&protected, candidate)) {
                    return Err(format!("不能授权凭据/密钥目录「{rel}」及其上级目录"));
                }
            }
        }
        if cfg!(windows) {
            for var in ["SystemRoot", "windir", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"] {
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

/// 授权一个文件时是否连它的父目录一起放开（父目录只授权目录本身，不递归）。
/// 父目录必须和授权目录一样通过全部检查（符号链接、凭据目录、系统目录）。
/// 唯一的例外：文件直接放在用户主目录（或它的上级）下，这时只授权这一个文件，不放开整个主目录，
/// 否则等于能写 ~/.bashrc 之类。
pub(crate) fn file_parent_grant(parent: &Path, home: Option<&Path>) -> Result<bool, String> {
    match check_grantable(parent, home, true) {
        Ok(()) => Ok(true),
        Err(err) => {
            let real_parent = resolve_real(parent);
            let home_real = home.map(resolve_real);
            let is_home_or_ancestor = home
                .into_iter()
                .chain(home_real.as_deref())
                .any(|h| is_within(h, &real_parent) || is_within(h, parent));
            // 家目录/其上级本身：仍然要过「凭据目录 / 系统目录」检查，只放过「家目录及上级」这一条。
            if is_home_or_ancestor && check_grantable(parent, home, false).is_ok() {
                Ok(false)
            } else {
                Err(err)
            }
        }
    }
}

/// 主窗口才能打开已运行时授权过的绝对路径；拒绝盘符根和 `/`。
pub fn validate_open_user_fs_path(window_label: &str, path: &str) -> Result<PathBuf, String> {
    if window_label != "main" {
        return Err("只能由主窗口打开本地路径".into());
    }
    parse_user_path(path)
}

/// 在用户选定同步根目录或另存目标后，只把这一条路径加入运行时 FS 权限。
/// kind = "dir"：授权该目录及其子目录；kind = "file"：授权该文件及其直接父目录（不递归）。
/// 拒绝盘符根和 `/`；仅主窗口可调用。
#[tauri::command]
pub fn allow_user_fs_path(
    app: AppHandle,
    window: tauri::Window,
    path: String,
    kind: Option<String>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("只能由主窗口授权路径".into());
    }
    let parsed = parse_user_path(&path)?;
    let home = tauri::Manager::path(&app).home_dir().ok();
    let kind = kind.as_deref().unwrap_or("dir");
    check_grantable(&parsed, home.as_deref(), kind != "file")?;
    match kind {
        "file" => allow_file_and_parent(&app, &parsed, home.as_deref()),
        "repo" => allow_repo_directory(&app, &parsed, home.as_deref()),
        _ => app
            .fs_scope()
            .allow_directory(&parsed, true)
            .map_err(|err| err.to_string()),
    }
}

/// 确认路径存在且是目录。文件（含 .exe/.bat/.cmd）一律拒绝，避免被系统当成程序执行。
pub fn assert_existing_directory(path: &Path) -> Result<(), String> {
    let metadata = std::fs::metadata(path).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            format!("找不到路径「{}」", path.display())
        } else {
            format!("无法访问「{}」：{err}", path.display())
        }
    })?;
    if !metadata.is_dir() {
        return Err("只能打开目录，不能打开文件".into());
    }
    Ok(())
}

/// 用系统文件管理器打开目录。Windows 走 explorer.exe，不使用 ShellExecute
///（`open::that_detached` 在 Windows 上会执行 .exe/.bat/.cmd）。
pub fn open_directory_in_file_manager(path: &Path) -> Result<(), String> {
    assert_existing_directory(path)?;
    #[cfg(windows)]
    {
        let mut command = std::process::Command::new("explorer.exe");
        command.arg(path);
        crate::process_win::hide_console(&mut command);
        command
            .spawn()
            .map_err(|err| format!("无法打开资源管理器：{err}"))?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        open::that_detached(path).map_err(|err| err.to_string())
    }
}

/// 用系统文件管理器打开已经在运行时 FS 权限里的**目录**。
/// 不走 shell.open（默认只允许 http/mailto/tel），因此不会把本地路径误报成权限失败。
/// 拒绝盘符根、`/` 和文件；仅主窗口可调用；不在权限范围里的路径直接拒绝，不会顺便扩大授权。
/// Windows 用 explorer.exe 打开文件夹，不用 ShellExecute。
#[tauri::command]
pub fn open_user_fs_path(app: AppHandle, window: tauri::Window, path: String) -> Result<(), String> {
    let parsed = validate_open_user_fs_path(window.label(), &path)?;
    if !app.fs_scope().is_allowed(&parsed) {
        return Err("没有权限打开该路径，请确认已授权同步根目录".into());
    }
    open_directory_in_file_manager(&parsed)
}

/// 代码仓库目录：除了目录本身，还要显式放开 `.cursor/rules`。
/// Linux / macOS 上 `目录/**` 不匹配以点开头的子目录（glob 的 require_literal_leading_dot），
/// 不显式授权的话 AGENTS.md 能写、`.cursor/rules/gteam.mdc` 会报 forbidden path。Windows 没有这个限制，多授权无害。
/// 只放开 `.cursor` 这个目录路径本身（用于 exists/mkdir，不含里面的其他文件）和递归的 `.cursor/rules`，
/// 不放开别的点目录（.git、.vscode 等），也不放开 `.cursor/mcp.json` 之类。
pub(crate) fn repo_extra_paths(repo: &Path) -> (PathBuf, PathBuf) {
    let cursor = repo.join(".cursor");
    let rules = cursor.join("rules");
    (cursor, rules)
}

fn allow_repo_directory(app: &AppHandle, repo: &Path, home: Option<&Path>) -> Result<(), String> {
    let scope = app.fs_scope();
    let (cursor, rules) = repo_extra_paths(repo);
    // `.cursor`、`.cursor/rules` 可能是指向别处的符号链接，也要过一遍检查。
    check_grantable(&cursor, home, true)?;
    check_grantable(&rules, home, true)?;
    scope.allow_directory(repo, true).map_err(|err| err.to_string())?;
    scope.allow_file(&cursor).map_err(|err| err.to_string())?;
    scope.allow_directory(&rules, true).map_err(|err| err.to_string())?;
    Ok(())
}

fn allow_file_and_parent(app: &AppHandle, path: &Path, home: Option<&Path>) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            if is_fs_root(parent) {
                return Err("不能授权盘符根或系统根目录".into());
            }
            if file_parent_grant(parent, home)? {
                app.fs_scope()
                    .allow_directory(parent, false)
                    .map_err(|err| err.to_string())?;
            }
        }
    }
    app.fs_scope()
        .allow_file(path)
        .map_err(|err| err.to_string())
}

#[cfg(test)]
mod tests {
    use super::{
        assert_existing_directory, check_grantable, file_parent_grant, is_fs_root, resolve_real, parse_user_path, repo_extra_paths,
        validate_open_user_fs_path,
    };
    use std::path::{Path, PathBuf};

    #[test]
    fn grant_rejects_home_ancestors_and_credentials() {
        let home = if cfg!(windows) { PathBuf::from(r"C:\Users\hunter") } else { PathBuf::from("/home/hunter") };
        let ok = |p: PathBuf, dir: bool| check_grantable(&p, Some(&home), dir);
        assert!(ok(home.clone(), true).is_err(), "家目录本身");
        assert!(ok(home.parent().unwrap().to_path_buf(), true).is_err(), "家目录的上级");
        assert!(ok(home.join(".ssh"), true).is_err());
        assert!(ok(home.join(".ssh").join("keys"), true).is_err());
        assert!(ok(home.join(".local"), true).is_err(), "包含 keyrings 的上级");
        assert!(ok(home.join(".gnupg"), false).is_err(), "文件也不行");
        assert!(ok(home.join("work").join("gteam"), true).is_ok());
        assert!(ok(home.join("Documents"), true).is_ok());
        assert!(ok(home.join("notes.md"), false).is_ok(), "文件可以直接存到家目录");
        assert!(ok(home.join(".cursor"), true).is_ok(), ".cursor 不在保护名单里");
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
    fn grant_follows_symlinks() {
        if cfg!(unix) {
            let base = std::env::temp_dir().join(format!("gteam-grant-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&base);
            let home = base.join("home");
            std::fs::create_dir_all(home.join(".ssh")).unwrap();
            std::os::unix::fs::symlink(home.join(".ssh"), base.join("innocent")).unwrap();
            assert!(check_grantable(&base.join("innocent"), Some(&home), true).is_err());
            let _ = std::fs::remove_dir_all(&base);
        }
    }

    #[cfg(unix)]
    fn symlink_fixture(tag: &str) -> (PathBuf, PathBuf) {
        let base = std::env::temp_dir().join(format!("gteam-grant-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let home = base.join("home");
        std::fs::create_dir_all(home.join(".ssh")).unwrap();
        std::fs::create_dir_all(home.join("work")).unwrap();
        std::os::unix::fs::symlink(home.join(".ssh"), home.join("work").join("lnk")).unwrap();
        (base, home)
    }

    #[test]
    fn grant_rejects_case_variants_on_every_platform() {
        let home = if cfg!(windows) { PathBuf::from(r"C:\Users\hunter") } else { PathBuf::from("/home/hunter") };
        let upper = PathBuf::from(home.to_string_lossy().to_uppercase());
        let ok = |p: PathBuf, dir: bool| check_grantable(&p, Some(&home), dir);
        // 凭据目录：~/.SSH、~/.Ssh/x、~/.AWS 等
        for rel in [".SSH", ".Ssh", ".AWS", ".Aws/x", ".GnuPG", ".KUBE", ".Config/GCloud", ".Local/Share/KeyRings"] {
            assert!(ok(home.join(rel), true).is_err(), "目录 {rel}");
            assert!(ok(home.join(rel).join("x"), false).is_err(), "文件 {rel}/x");
        }
        assert!(ok(home.join(".Ssh").join("x"), false).is_err(), "~/.Ssh/x 文件授权");
        // 上级：.Local 包含 keyrings；.CONFIG 包含 gcloud
        assert!(ok(home.join(".LOCAL"), true).is_err());
        assert!(ok(home.join(".Config"), true).is_err());
        // 家目录本身及上级：全大写 / 大小写混用
        assert!(ok(upper.clone(), true).is_err(), "全大写家目录");
        assert!(ok(upper.parent().unwrap().to_path_buf(), true).is_err(), "全大写家目录的上级");
        // 家目录用大写传进来、凭据目录用小写：同样拒绝
        assert!(check_grantable(&home.join(".ssh"), Some(&upper), true).is_err());
        assert!(check_grantable(&upper.join(".ssh"), Some(&home), false).is_err());
        // 正常路径不受影响
        assert!(ok(home.join("Work").join("App"), true).is_ok());
        assert!(ok(home.join("Documents"), true).is_ok());
        // 系统目录
        if cfg!(unix) {
            for p in ["/ETC", "/Etc/ssh", "/USR/lib", "/Usr", "/BIN", "/Proc/1", "/SYSTEM/library"] {
                assert!(check_grantable(Path::new(p), None, true).is_err(), "{p}");
            }
            assert!(check_grantable(Path::new("/tmp/Gteam-Sync"), None, true).is_ok());
        }
    }

    #[test]
    fn file_parent_grant_is_case_insensitive_too() {
        let home = if cfg!(windows) { PathBuf::from(r"C:\Users\hunter") } else { PathBuf::from("/home/hunter") };
        let upper = PathBuf::from(home.to_string_lossy().to_uppercase());
        assert!(file_parent_grant(&home.join(".SSH"), Some(&home)).is_err());
        assert!(file_parent_grant(&upper.join(".Ssh"), Some(&home)).is_err());
        // 全大写的家目录本身：和家目录一样，只授权文件、不放开目录
        assert_eq!(file_parent_grant(&upper, Some(&home)), Ok(false));
        assert_eq!(file_parent_grant(&home.join("Work"), Some(&home)), Ok(true));
    }

    #[test]
    fn repo_extra_paths_cannot_escape_through_case_variant_dirs() {
        // 代码仓库授权只多放开 .cursor（文件本身）和 .cursor/rules；它们本身也要过拒绝名单
        let home = if cfg!(windows) { PathBuf::from(r"C:\Users\hunter") } else { PathBuf::from("/home/hunter") };
        let repo = home.join(".SSH").join("proj");
        let (cursor, rules) = repo_extra_paths(&repo);
        assert!(check_grantable(&repo, Some(&home), true).is_err());
        assert!(check_grantable(&cursor, Some(&home), true).is_err());
        assert!(check_grantable(&rules, Some(&home), true).is_err());
        let ok_repo = home.join("Work").join("App");
        let (c2, r2) = repo_extra_paths(&ok_repo);
        assert!(check_grantable(&c2, Some(&home), true).is_ok());
        assert!(check_grantable(&r2, Some(&home), true).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn grant_rejects_symlink_to_ssh_with_missing_file() {
        let (base, home) = symlink_fixture("miss");
        let lnk = home.join("work").join("lnk");
        // 马斯克的复现：符号链接 + 不存在的文件名
        assert!(check_grantable(&lnk.join("nonexistent-file"), Some(&home), false).is_err());
        assert!(check_grantable(&lnk.join("nonexistent-file"), Some(&home), true).is_err());
        // 缺多级
        assert!(check_grantable(&lnk.join("a").join("b").join("c.txt"), Some(&home), false).is_err());
        assert!(check_grantable(&lnk.join("a").join("b"), Some(&home), true).is_err());
        // 代码仓库授权的 .cursor / .cursor/rules 也一样
        assert!(check_grantable(&lnk.join("proj").join(".cursor").join("rules"), Some(&home), true).is_err());
        // 正常的不存在路径仍然可以
        assert!(check_grantable(&home.join("work").join("new").join("out.txt"), Some(&home), false).is_ok());
        assert!(check_grantable(&home.join("work").join("new"), Some(&home), true).is_ok());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn grant_rejects_dangling_symlink_into_ssh() {
        let (base, home) = symlink_fixture("dangle");
        let dangling = home.join("work").join("dangling");
        std::os::unix::fs::symlink(home.join(".ssh").join("newkey"), &dangling).unwrap();
        assert!(!home.join(".ssh").join("newkey").exists());
        assert!(check_grantable(&dangling, Some(&home), false).is_err(), "悬空链接指向 .ssh 下");
        // 相对目标的悬空链接
        let rel = home.join("work").join("rel");
        std::os::unix::fs::symlink("lnk/other", &rel).unwrap();
        assert!(check_grantable(&rel, Some(&home), false).is_err(), "相对目标的悬空链接");
        // 链的链
        let chain = home.join("work").join("chain");
        std::os::unix::fs::symlink(&dangling, &chain).unwrap();
        assert!(check_grantable(&chain, Some(&home), false).is_err(), "链接指向悬空链接");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn resolve_real_uses_nearest_existing_ancestor() {
        let (base, home) = symlink_fixture("real");
        let real = resolve_real(&home.join("work").join("lnk").join("x").join("y.txt"));
        let ssh_real = std::fs::canonicalize(home.join(".ssh")).unwrap();
        assert_eq!(real, ssh_real.join("x").join("y.txt"));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn file_grant_parent_must_pass_same_checks() {
        let (base, home) = symlink_fixture("parent");
        let lnk = home.join("work").join("lnk");
        // 父目录是指向 .ssh 的链接 → 拒绝
        assert!(file_parent_grant(&lnk, Some(&home)).is_err());
        assert!(file_parent_grant(&lnk.join("sub"), Some(&home)).is_err());
        // 父目录是 .ssh 本身 / 系统目录 → 拒绝
        assert!(file_parent_grant(&home.join(".ssh"), Some(&home)).is_err());
        assert!(file_parent_grant(Path::new("/etc"), Some(&home)).is_err());
        // 普通父目录 → 放开父目录
        assert_eq!(file_parent_grant(&home.join("work"), Some(&home)), Ok(true));
        // 文件直接放在家目录：只授权文件，不放开家目录
        assert_eq!(file_parent_grant(&home, Some(&home)), Ok(false));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn repo_grant_adds_cursor_rules_only() {
        let (cursor, rules) = repo_extra_paths(Path::new("/work/app"));
        assert_eq!(cursor, PathBuf::from("/work/app/.cursor"));
        assert_eq!(rules, PathBuf::from("/work/app/.cursor/rules"));
    }

    #[test]
    fn rejects_empty_and_relative() {
        assert!(parse_user_path("").is_err());
        assert!(parse_user_path("   ").is_err());
        assert!(parse_user_path("relative/path").is_err());
    }

    #[test]
    fn rejects_unix_root() {
        assert!(is_fs_root(Path::new("/")));
        assert!(is_fs_root(Path::new("/.")));
        assert!(is_fs_root(Path::new("/../")));
        assert!(is_fs_root(Path::new("//")));
        if cfg!(unix) {
            assert!(parse_user_path("/").is_err());
            assert!(parse_user_path("/.").is_err());
            assert!(parse_user_path("/..").is_err());
            assert!(parse_user_path("/tmp/../").is_err());
        }
    }

    #[test]
    fn accepts_non_root_absolute_paths() {
        if cfg!(windows) {
            assert!(parse_user_path(r"D:\DATA\gteam").is_ok());
            assert!(parse_user_path(r"D:\DATA\gteam\..").is_ok());
            assert!(parse_user_path(r"D:\").is_err());
            assert!(parse_user_path(r"D:").is_err());
            assert!(parse_user_path("D:/").is_err());
            assert!(parse_user_path(r"C:\.").is_err());
            assert!(parse_user_path(r"D:\DATA\gteam\..\..").is_err());
        } else {
            assert!(parse_user_path("/home/hunter/gteam").is_ok());
            assert!(parse_user_path("/tmp").is_ok());
            assert!(parse_user_path("/tmp/.").is_ok());
            assert!(parse_user_path("/home/hunter/../gteam").is_ok());
        }
    }

    #[test]
    fn open_rejects_non_main_window() {
        let err = validate_open_user_fs_path("preview-1", "/tmp/gteam-sync").unwrap_err();
        assert!(err.contains("主窗口"), "{err}");
    }

    #[test]
    fn open_rejects_fs_roots() {
        if cfg!(windows) {
            let err = validate_open_user_fs_path("main", r"D:\").unwrap_err();
            assert!(err.contains("根"), "{err}");
            assert!(validate_open_user_fs_path("main", r"C:").is_err());
        } else {
            let err = validate_open_user_fs_path("main", "/").unwrap_err();
            assert!(err.contains("根"), "{err}");
            assert!(validate_open_user_fs_path("main", "/.").is_err());
        }
    }

    #[test]
    fn open_accepts_main_non_root() {
        if cfg!(windows) {
            assert!(validate_open_user_fs_path("main", r"D:\DATA\gteam\Mi_team").is_ok());
        } else {
            assert!(validate_open_user_fs_path("main", "/tmp/gteam-sync").is_ok());
        }
    }

    #[test]
    fn open_rejects_files_and_accepts_directories() {
        let dir = std::env::temp_dir().join(format!("gteam-open-dir-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("payload.exe");
        std::fs::write(&file, b"not-a-dir").unwrap();
        let err = assert_existing_directory(&file).unwrap_err();
        assert!(err.contains("只能打开目录"), "{err}");
        assert!(assert_existing_directory(&dir).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
