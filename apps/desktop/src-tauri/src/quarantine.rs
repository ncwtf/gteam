//! macOS Gatekeeper 隔离标记（com.apple.quarantine）。
//!
//! 背景：从网上下载的 gteam.app 带隔离标记，ad-hoc 签名又没有公证。IDE（Codex/Cursor/Claude Code）
//! 直接拉起 .app 里的 gteam-mcp 时，Gatekeeper 弹「Apple 无法验证……」，MCP 一直没响应直到超时。
//!
//! 处理：
//! - 应用启动时（只在 macOS）检查自己的 .app：本身或 Contents/MacOS/gteam-mcp 带隔离标记就移除，
//!   等价于 `xattr -dr com.apple.quarantine <自己的 .app>`。
//! - 只处理“自己的 bundle”：路径从正在运行的可执行文件推出，且每一个被碰的路径都必须在 bundle 内；
//!   符号链接不跟随、不处理，所以不会走出 bundle。
//! - 移除失败（没写权限、只读卷、不在 /Applications 等）不报错退出：记录日志，界面提示用户手动执行命令。
//! - 文件系统/xattr 访问都在 QuarantineFs 后面，单元测试用内存实现。

use serde::Serialize;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

pub const QUARANTINE_ATTR: &str = "com.apple.quarantine";
pub const DEFAULT_APP_PATH: &str = "/Applications/gteam.app";
/// 遍历上限，防止异常目录结构拖住启动。正常的 gteam.app 只有几百个文件。
const MAX_VISITED: usize = 100_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EntryKind {
    File,
    Dir,
    Symlink,
}

pub trait QuarantineFs {
    /// 不跟随符号链接。
    fn kind(&self, path: &Path) -> io::Result<EntryKind>;
    fn list_dir(&self, dir: &Path) -> io::Result<Vec<PathBuf>>;
    fn has_quarantine(&self, path: &Path) -> io::Result<bool>;
    fn remove_quarantine(&self, path: &Path) -> io::Result<()>;
}

/// 从正在运行的可执行文件推出自己的 .app：必须正好是 <X>.app/Contents/MacOS/<bin>。
/// 其他任何形状（开发构建、/usr/bin、符号链接指向别处后再解析成非 bundle 路径……）都返回 None。
pub fn own_app_bundle(exe: &Path) -> Option<PathBuf> {
    if exe.components().any(|part| matches!(part, Component::ParentDir | Component::CurDir)) {
        return None;
    }
    let macos = exe.parent()?;
    let contents = macos.parent()?;
    let app = contents.parent()?;
    if macos.file_name()? != "MacOS" || contents.file_name()? != "Contents" {
        return None;
    }
    let name = app.file_name()?.to_str()?;
    if name.len() <= ".app".len() || !name.ends_with(".app") {
        return None;
    }
    Some(app.to_path_buf())
}

pub fn own_mcp_binary(bundle: &Path) -> PathBuf {
    bundle.join("Contents").join("MacOS").join("gteam-mcp")
}

fn within(bundle: &Path, path: &Path) -> bool {
    path.starts_with(bundle)
        && !path
            .components()
            .any(|part| matches!(part, Component::ParentDir | Component::CurDir))
}

/// 给用户复制的命令。路径只含安全字符时不加引号，否则用单引号包起来。
pub fn xattr_command(app: &Path) -> String {
    format!("xattr -dr {QUARANTINE_ATTR} {}", shell_quote(&app.to_string_lossy()))
}

pub fn default_xattr_command() -> String {
    xattr_command(Path::new(DEFAULT_APP_PATH))
}

fn shell_quote(value: &str) -> String {
    let safe = !value.is_empty()
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || "_-./:@%+=,".contains(ch));
    if safe {
        value.to_string()
    } else {
        format!("'{}'", value.replace('\'', "'\\''"))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// 不是 macOS：什么都不做。
    NotMac,
    /// 不是从 .app bundle 里运行（开发构建等）。
    NotInAppBundle,
    /// 自己的 bundle 里没有隔离标记。
    NotPresent { app: PathBuf },
    Removed { app: PathBuf, count: usize },
    Failed { app: PathBuf, reason: String },
}

impl Outcome {
    pub fn key(&self) -> &'static str {
        match self {
            Outcome::NotMac => "not_mac",
            Outcome::NotInAppBundle => "not_in_app_bundle",
            Outcome::NotPresent { .. } => "not_present",
            Outcome::Removed { .. } => "removed",
            Outcome::Failed { .. } => "failed",
        }
    }

    /// 只在 macOS 上写日志；其他平台完全无操作。
    pub fn log_line(&self) -> Option<String> {
        match self {
            Outcome::NotMac => None,
            Outcome::NotInAppBundle => {
                Some("[quarantine] skipped: not running from a .app bundle".to_string())
            }
            Outcome::NotPresent { app } => Some(format!(
                "[quarantine] not present: {} has no {QUARANTINE_ATTR}",
                app.display()
            )),
            Outcome::Removed { app, count } => Some(format!(
                "[quarantine] removed: {QUARANTINE_ATTR} cleared on {count} item(s) in {}",
                app.display()
            )),
            Outcome::Failed { app, reason } => Some(format!(
                "[quarantine] failed: {} ({reason}); manual command: {}",
                app.display(),
                xattr_command(app)
            )),
        }
    }
}

fn collect_quarantined<F: QuarantineFs + ?Sized>(fs: &F, bundle: &Path) -> Result<Vec<PathBuf>, String> {
    let mut found = Vec::new();
    let mut stack = vec![bundle.to_path_buf()];
    let mut visited = 0usize;
    while let Some(path) = stack.pop() {
        if !within(bundle, &path) {
            return Err(format!("路径越出 bundle：{}", path.display()));
        }
        visited += 1;
        if visited > MAX_VISITED {
            return Err("bundle 内文件过多，已停止检查".to_string());
        }
        let kind = fs
            .kind(&path)
            .map_err(|err| format!("读取 {} 失败：{err}", path.display()))?;
        if kind == EntryKind::Symlink {
            // 不跟随符号链接，也不处理链接本身：保证绝不走出 bundle。
            continue;
        }
        if fs
            .has_quarantine(&path)
            .map_err(|err| format!("读取 {} 的扩展属性失败：{err}", path.display()))?
        {
            found.push(path.clone());
        }
        if kind == EntryKind::Dir {
            let children = fs
                .list_dir(&path)
                .map_err(|err| format!("列目录 {} 失败：{err}", path.display()))?;
            stack.extend(children);
        }
    }
    Ok(found)
}

/// 移除自己 bundle 里的隔离标记（等价于 xattr -dr）。绝不碰 bundle 之外的路径。
pub fn remove_own_quarantine<F: QuarantineFs + ?Sized>(
    fs: &F,
    exe: Option<&Path>,
    is_macos: bool,
) -> Outcome {
    if !is_macos {
        return Outcome::NotMac;
    }
    let Some(app) = exe.and_then(own_app_bundle) else {
        return Outcome::NotInAppBundle;
    };
    let targets = match collect_quarantined(fs, &app) {
        Ok(list) => list,
        Err(reason) => return Outcome::Failed { app, reason },
    };
    if targets.is_empty() {
        return Outcome::NotPresent { app };
    }
    let mut removed = 0usize;
    let mut first_error: Option<String> = None;
    let mut failures = 0usize;
    for path in &targets {
        if !within(&app, path) {
            failures += 1;
            first_error.get_or_insert_with(|| format!("拒绝处理 bundle 之外的路径：{}", path.display()));
            continue;
        }
        match fs.remove_quarantine(path) {
            Ok(()) => removed += 1,
            Err(err) => {
                failures += 1;
                first_error.get_or_insert_with(|| format!("{}：{err}", path.display()));
            }
        }
    }
    if failures > 0 {
        let detail = first_error.unwrap_or_default();
        return Outcome::Failed {
            app,
            reason: format!("{failures} 项移除失败，首个错误：{detail}"),
        };
    }
    // 关键两项再确认一次：App 本身和 gteam-mcp。
    for key in [app.clone(), own_mcp_binary(&app)] {
        if matches!(fs.has_quarantine(&key), Ok(true)) {
            return Outcome::Failed {
                app,
                reason: format!("移除后 {} 仍带隔离标记", key.display()),
            };
        }
    }
    Outcome::Removed { app, count: removed }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// 只有 macOS 才显示提示和检测。
    pub applicable: bool,
    /// 自己的 .app 路径；不在 bundle 里（开发构建）时为空，界面用默认的 /Applications/gteam.app。
    pub app_path: Option<String>,
    pub mcp_path: Option<String>,
    pub app_quarantined: bool,
    pub mcp_quarantined: bool,
    /// 要给用户复制的命令（用实际路径，未知时用默认路径）。
    pub command: String,
    /// 启动时自动移除的结果：removed / not_present / failed / not_in_app_bundle / not_mac / 未执行时为空。
    pub startup: Option<String>,
    pub startup_detail: Option<String>,
}

/// 现场检测（配置完 MCP 之后调用）：只读，不会移除任何标记。
pub fn check_status<F: QuarantineFs + ?Sized>(
    fs: &F,
    exe: Option<&Path>,
    is_macos: bool,
    startup: Option<&Outcome>,
) -> Status {
    let startup_key = startup.map(|outcome| outcome.key().to_string());
    let startup_detail = match startup {
        Some(Outcome::Failed { reason, .. }) => Some(reason.clone()),
        _ => None,
    };
    if !is_macos {
        return Status {
            applicable: false,
            app_path: None,
            mcp_path: None,
            app_quarantined: false,
            mcp_quarantined: false,
            command: default_xattr_command(),
            startup: startup_key,
            startup_detail,
        };
    }
    let app = exe.and_then(own_app_bundle);
    let (mcp, app_quarantined, mcp_quarantined, command) = match &app {
        Some(app) => {
            let mcp = own_mcp_binary(app);
            (
                Some(mcp.clone()),
                matches!(fs.has_quarantine(app), Ok(true)),
                matches!(fs.has_quarantine(&mcp), Ok(true)),
                xattr_command(app),
            )
        }
        None => (None, false, false, default_xattr_command()),
    };
    Status {
        applicable: true,
        app_path: app.as_ref().map(|path| path.to_string_lossy().to_string()),
        mcp_path: mcp.as_ref().map(|path| path.to_string_lossy().to_string()),
        app_quarantined,
        mcp_quarantined,
        command,
        startup: startup_key,
        startup_detail,
    }
}

// ---------- 真实实现 ----------

pub struct RealFs {
    #[cfg_attr(not(unix), allow(dead_code))]
    attr: &'static str,
}

impl RealFs {
    pub fn new() -> Self {
        Self { attr: QUARANTINE_ATTR }
    }

    /// 测试用：Linux 的 xattr 只能写 user.* 命名空间。
    #[cfg(test)]
    pub fn with_attr(attr: &'static str) -> Self {
        Self { attr }
    }
}

impl QuarantineFs for RealFs {
    fn kind(&self, path: &Path) -> io::Result<EntryKind> {
        let file_type = std::fs::symlink_metadata(path)?.file_type();
        Ok(if file_type.is_symlink() {
            EntryKind::Symlink
        } else if file_type.is_dir() {
            EntryKind::Dir
        } else {
            EntryKind::File
        })
    }

    fn list_dir(&self, dir: &Path) -> io::Result<Vec<PathBuf>> {
        std::fs::read_dir(dir)?
            .map(|entry| entry.map(|item| item.path()))
            .collect()
    }

    #[cfg(unix)]
    fn has_quarantine(&self, path: &Path) -> io::Result<bool> {
        Ok(xattr::get(path, self.attr)?.is_some())
    }

    #[cfg(unix)]
    fn remove_quarantine(&self, path: &Path) -> io::Result<()> {
        match xattr::remove(path, self.attr) {
            Ok(()) => Ok(()),
            // 刚好被别的进程清掉：目标状态已经达到。
            Err(_) if matches!(xattr::get(path, self.attr), Ok(None)) => Ok(()),
            Err(err) => Err(err),
        }
    }

    #[cfg(not(unix))]
    fn has_quarantine(&self, _path: &Path) -> io::Result<bool> {
        Ok(false)
    }

    #[cfg(not(unix))]
    fn remove_quarantine(&self, _path: &Path) -> io::Result<()> {
        Ok(())
    }
}

// ---------- Tauri 接线 ----------

#[derive(Default)]
pub struct StartupState(pub Mutex<Option<Outcome>>);

fn running_exe() -> Option<PathBuf> {
    tauri::utils::platform::current_exe()
        .ok()
        .or_else(|| std::env::current_exe().ok())
}

/// 日期时间用 UTC，免得引入时间库。
pub fn iso_utc(unix_secs: u64) -> String {
    let days = (unix_secs / 86_400) as i64;
    let rem = unix_secs % 86_400;
    // civil_from_days（Howard Hinnant）
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { year + 1 } else { year };
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

fn append_log(dir: &Path, line: &str) -> io::Result<()> {
    use std::io::Write;
    std::fs::create_dir_all(dir)?;
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("gteam.log"))?;
    writeln!(file, "{} {line}", iso_utc(secs))
}

/// 启动时执行一次：移除自己 bundle 的隔离标记，记一行日志，结果存起来给界面读。
pub fn run_startup_cleanup(app: &tauri::AppHandle) {
    use tauri::Manager;
    let exe = running_exe();
    let outcome = remove_own_quarantine(&RealFs::new(), exe.as_deref(), cfg!(target_os = "macos"));
    if let Some(line) = outcome.log_line() {
        eprintln!("{line}");
        if let Ok(dir) = app.path().app_log_dir() {
            if let Err(err) = append_log(&dir, &line) {
                eprintln!("[quarantine] 写日志失败：{err}");
            }
        }
    }
    if let Some(state) = app.try_state::<StartupState>() {
        if let Ok(mut slot) = state.0.lock() {
            *slot = Some(outcome);
        }
    }
}

/// 只读检测：配置 MCP 之后调用。不会移除任何标记。
#[tauri::command]
pub fn quarantine_status(state: tauri::State<'_, StartupState>) -> Status {
    let startup = state.0.lock().ok().and_then(|slot| slot.clone());
    check_status(
        &RealFs::new(),
        running_exe().as_deref(),
        cfg!(target_os = "macos"),
        startup.as_ref(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::{BTreeMap, BTreeSet};

    /// 内存里的文件树：记录每次被碰的路径，用来证明不会走出 bundle。
    #[derive(Default)]
    struct MockFs {
        kinds: BTreeMap<PathBuf, EntryKind>,
        quarantined: RefCell<BTreeSet<PathBuf>>,
        deny_remove: BTreeSet<PathBuf>,
        touched: RefCell<Vec<PathBuf>>,
        removed_calls: RefCell<Vec<PathBuf>>,
    }

    impl MockFs {
        fn add(&mut self, path: &str, kind: EntryKind, quarantined: bool) {
            let path = PathBuf::from(path);
            self.kinds.insert(path.clone(), kind);
            if quarantined {
                self.quarantined.borrow_mut().insert(path);
            }
        }
    }

    impl QuarantineFs for MockFs {
        fn kind(&self, path: &Path) -> io::Result<EntryKind> {
            self.touched.borrow_mut().push(path.to_path_buf());
            self.kinds
                .get(path)
                .copied()
                .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "no such path"))
        }
        fn list_dir(&self, dir: &Path) -> io::Result<Vec<PathBuf>> {
            self.touched.borrow_mut().push(dir.to_path_buf());
            Ok(self
                .kinds
                .keys()
                .filter(|path| path.parent() == Some(dir))
                .cloned()
                .collect())
        }
        fn has_quarantine(&self, path: &Path) -> io::Result<bool> {
            self.touched.borrow_mut().push(path.to_path_buf());
            Ok(self.quarantined.borrow().contains(path))
        }
        fn remove_quarantine(&self, path: &Path) -> io::Result<()> {
            self.touched.borrow_mut().push(path.to_path_buf());
            self.removed_calls.borrow_mut().push(path.to_path_buf());
            if self.deny_remove.contains(path) {
                return Err(io::Error::new(io::ErrorKind::PermissionDenied, "Operation not permitted"));
            }
            self.quarantined.borrow_mut().remove(path);
            Ok(())
        }
    }

    const APP: &str = "/Applications/gteam.app";
    const EXE: &str = "/Applications/gteam.app/Contents/MacOS/gteam";

    fn bundle(q_app: bool, q_mcp: bool) -> MockFs {
        let mut fs = MockFs::default();
        fs.add(APP, EntryKind::Dir, q_app);
        fs.add("/Applications/gteam.app/Contents", EntryKind::Dir, false);
        fs.add("/Applications/gteam.app/Contents/MacOS", EntryKind::Dir, false);
        fs.add(EXE, EntryKind::File, false);
        fs.add("/Applications/gteam.app/Contents/MacOS/gteam-mcp", EntryKind::File, q_mcp);
        fs.add("/Applications/gteam.app/Contents/Resources", EntryKind::Dir, false);
        fs.add("/Applications/gteam.app/Contents/Resources/icon.icns", EntryKind::File, q_mcp);
        // 指向 bundle 外的符号链接：绝不能被跟随或处理
        fs.add("/Applications/gteam.app/Contents/Frameworks", EntryKind::Symlink, true);
        // bundle 之外、同样带标记的无关文件
        fs.add("/Applications/other.app", EntryKind::Dir, true);
        fs.add("/Applications/gteam.app.bak", EntryKind::Dir, true);
        fs
    }

    #[test]
    fn own_bundle_comes_from_the_running_executable() {
        assert_eq!(own_app_bundle(Path::new(EXE)), Some(PathBuf::from(APP)));
        assert_eq!(
            own_app_bundle(Path::new("/Users/me/Apps/My gteam.app/Contents/MacOS/gteam-mcp")),
            Some(PathBuf::from("/Users/me/Apps/My gteam.app"))
        );
    }

    #[test]
    fn own_bundle_rejects_everything_that_is_not_an_app_bundle_layout() {
        for path in [
            "/usr/bin/gteam",
            "/home/me/gteam/target/debug/gteam",
            "/Applications/gteam.app/Contents/Resources/gteam",
            "/Applications/gteam.app/MacOS/gteam",
            "/Applications/gteam/Contents/MacOS/gteam",
            "/Applications/.app/Contents/MacOS/gteam",
            "/Applications/gteam.app/Contents/MacOS/../../../evil.app/Contents/MacOS/x",
            "gteam",
            "/",
        ] {
            assert_eq!(own_app_bundle(Path::new(path)), None, "{path}");
        }
    }

    #[test]
    fn removal_clears_the_bundle_and_never_leaves_it() {
        let fs = bundle(true, true);
        let outcome = remove_own_quarantine(&fs, Some(Path::new(EXE)), true);
        assert_eq!(
            outcome,
            Outcome::Removed { app: PathBuf::from(APP), count: 3 },
            "app 目录、gteam-mcp、icon.icns 三项"
        );
        // 被碰过的每个路径都在 bundle 内
        for path in fs.touched.borrow().iter() {
            assert!(path.starts_with(APP), "touched outside bundle: {}", path.display());
        }
        // bundle 之外的、同名前缀的、符号链接的标记都还在
        let left = fs.quarantined.borrow();
        assert!(left.contains(Path::new("/Applications/other.app")));
        assert!(left.contains(Path::new("/Applications/gteam.app.bak")));
        assert!(left.contains(Path::new("/Applications/gteam.app/Contents/Frameworks")));
        assert!(!left.contains(Path::new(APP)));
        assert!(!left.contains(Path::new("/Applications/gteam.app/Contents/MacOS/gteam-mcp")));
        assert!(outcome.log_line().unwrap().contains("removed"));
    }

    #[test]
    fn nothing_to_remove_is_reported_as_not_present_and_changes_nothing() {
        let fs = bundle(false, false);
        let outcome = remove_own_quarantine(&fs, Some(Path::new(EXE)), true);
        assert_eq!(outcome, Outcome::NotPresent { app: PathBuf::from(APP) });
        assert!(fs.removed_calls.borrow().is_empty());
        assert!(outcome.log_line().unwrap().contains("not present"));
    }

    #[test]
    fn removal_failure_is_reported_and_falls_back_to_the_manual_command() {
        let mut fs = bundle(true, true);
        fs.deny_remove.insert(PathBuf::from("/Applications/gteam.app/Contents/MacOS/gteam-mcp"));
        let outcome = remove_own_quarantine(&fs, Some(Path::new(EXE)), true);
        let Outcome::Failed { app, reason } = &outcome else {
            panic!("expected Failed, got {outcome:?}");
        };
        assert_eq!(app, Path::new(APP));
        assert!(reason.contains("Operation not permitted"), "{reason}");
        let line = outcome.log_line().unwrap();
        assert!(line.contains("failed"));
        assert!(line.contains("xattr -dr com.apple.quarantine /Applications/gteam.app"), "{line}");
        // 现场检测仍报告 gteam-mcp 带标记，界面据此显示提示和命令
        let status = check_status(&fs, Some(Path::new(EXE)), true, Some(&outcome));
        assert!(status.applicable && status.mcp_quarantined);
        assert_eq!(status.startup.as_deref(), Some("failed"));
        assert_eq!(status.command, "xattr -dr com.apple.quarantine /Applications/gteam.app");
        assert!(status.startup_detail.unwrap().contains("Operation not permitted"));
    }

    #[test]
    fn unreadable_bundle_is_a_failure_not_a_panic() {
        let fs = MockFs::default(); // 什么都读不到
        let outcome = remove_own_quarantine(&fs, Some(Path::new(EXE)), true);
        assert!(matches!(outcome, Outcome::Failed { .. }));
    }

    #[test]
    fn non_mac_is_a_no_op_that_touches_nothing_and_logs_nothing() {
        let fs = bundle(true, true);
        let outcome = remove_own_quarantine(&fs, Some(Path::new(EXE)), false);
        assert_eq!(outcome, Outcome::NotMac);
        assert!(fs.touched.borrow().is_empty());
        assert!(fs.removed_calls.borrow().is_empty());
        assert_eq!(outcome.log_line(), None);
        let status = check_status(&fs, Some(Path::new(EXE)), false, Some(&outcome));
        assert!(!status.applicable && !status.app_quarantined && !status.mcp_quarantined);
        assert!(fs.touched.borrow().is_empty());
    }

    #[test]
    fn dev_builds_outside_an_app_bundle_are_skipped() {
        let fs = bundle(true, true);
        let outcome = remove_own_quarantine(&fs, Some(Path::new("/Users/me/gteam/target/debug/gteam")), true);
        assert_eq!(outcome, Outcome::NotInAppBundle);
        assert!(fs.touched.borrow().is_empty());
        let status = check_status(&fs, Some(Path::new("/Users/me/gteam/target/debug/gteam")), true, None);
        assert!(status.applicable);
        assert_eq!(status.app_path, None);
        assert_eq!(status.command, "xattr -dr com.apple.quarantine /Applications/gteam.app");
    }

    #[test]
    fn status_check_is_read_only_and_reports_the_actual_install_path() {
        let mut fs = MockFs::default();
        let exe = "/Users/me/Apps/My gteam.app/Contents/MacOS/gteam";
        fs.add("/Users/me/Apps/My gteam.app", EntryKind::Dir, false);
        fs.add("/Users/me/Apps/My gteam.app/Contents/MacOS/gteam-mcp", EntryKind::File, true);
        let status = check_status(&fs, Some(Path::new(exe)), true, None);
        assert!(status.mcp_quarantined && !status.app_quarantined);
        assert_eq!(status.app_path.as_deref(), Some("/Users/me/Apps/My gteam.app"));
        assert_eq!(
            status.command,
            "xattr -dr com.apple.quarantine '/Users/me/Apps/My gteam.app'"
        );
        assert!(fs.removed_calls.borrow().is_empty());
    }

    #[test]
    fn shell_quote_handles_spaces_and_single_quotes() {
        assert_eq!(shell_quote("/Applications/gteam.app"), "/Applications/gteam.app");
        assert_eq!(shell_quote("/Apps/a b.app"), "'/Apps/a b.app'");
        assert_eq!(shell_quote("/Apps/it's.app"), "'/Apps/it'\\''s.app'");
        assert_eq!(shell_quote("/Apps/$(x).app"), "'/Apps/$(x).app'");
    }

    #[test]
    fn iso_utc_formats_known_instants() {
        assert_eq!(iso_utc(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso_utc(951_782_400), "2000-02-29T00:00:00Z");
        assert_eq!(iso_utc(1_797_300_000), "2026-12-15T02:00:00Z");
    }

    #[cfg(unix)]
    #[test]
    fn real_fs_removes_xattrs_recursively_and_skips_symlinks() {
        // Linux 上 xattr 只能用 user.* 命名空间，所以这里换个属性名验证真实实现；
        // 文件系统不支持 user xattr（例如 tmpfs）时跳过。
        const ATTR: &str = "user.gteam.test.quarantine";
        let root = std::env::temp_dir().join(format!("gteam-quarantine-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let app = root.join("gteam.app");
        let macos = app.join("Contents/MacOS");
        std::fs::create_dir_all(&macos).unwrap();
        let exe = macos.join("gteam");
        let mcp = macos.join("gteam-mcp");
        std::fs::write(&exe, b"x").unwrap();
        std::fs::write(&mcp, b"y").unwrap();
        let outside = root.join("outside.txt");
        std::fs::write(&outside, b"z").unwrap();
        std::os::unix::fs::symlink(&outside, app.join("Contents/link")).unwrap();
        if xattr::set(&app, ATTR, b"0083;0;Safari;").is_err() {
            eprintln!("skip: 文件系统不支持 user xattr");
            let _ = std::fs::remove_dir_all(&root);
            return;
        }
        xattr::set(&mcp, ATTR, b"0083;0;Safari;").unwrap();
        xattr::set(&outside, ATTR, b"0083;0;Safari;").unwrap();
        let fs = RealFs::with_attr(ATTR);
        let outcome = remove_own_quarantine(&fs, Some(&exe), true);
        // exe 路径不是 /Applications 下也没关系，只要形状是 .app/Contents/MacOS/<bin>
        assert_eq!(outcome, Outcome::Removed { app: app.clone(), count: 2 });
        assert!(xattr::get(&app, ATTR).unwrap().is_none());
        assert!(xattr::get(&mcp, ATTR).unwrap().is_none());
        assert!(xattr::get(&outside, ATTR).unwrap().is_some(), "bundle 外的文件不能被动");
        assert_eq!(remove_own_quarantine(&fs, Some(&exe), true), Outcome::NotPresent { app });
        let _ = std::fs::remove_dir_all(&root);
    }
}
