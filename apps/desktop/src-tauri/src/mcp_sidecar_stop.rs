use std::path::{Path, PathBuf};
use std::process::Command;
use std::thread;
use std::time::Duration;

/// 判断一个进程的可执行路径是不是本应用附带的 gteam-mcp sidecar。
/// 有明确 sidecar 路径时，只匹配同一文件（含 Linux /proc 的 " (deleted)" 后缀，以及同目录下带 triple 的开发文件名）。
/// 找不到安装路径时，才退回按文件名 `gteam-mcp` / `gteam-mcp.exe` / `gteam-mcp-<triple>` 匹配。
pub fn exe_is_our_sidecar(exe: &Path, sidecar: Option<&Path>) -> bool {
    let exe = normalize_exe_path(exe);
    if let Some(sidecar) = sidecar {
        let sidecar = normalize_exe_path(sidecar);
        if paths_refer_to_same_file(&exe, &sidecar) {
            return true;
        }
        if let (Some(exe_dir), Some(side_dir)) = (exe.parent(), sidecar.parent()) {
            if exe_dir == side_dir && is_sidecar_file_name(&exe) && is_sidecar_file_name(&sidecar) {
                return true;
            }
        }
        return false;
    }
    is_sidecar_file_name(&exe)
}

pub fn pids_to_stop(processes: &[(u32, PathBuf)], sidecar: Option<&Path>, self_pid: u32) -> Vec<u32> {
    processes
        .iter()
        .filter(|(pid, exe)| *pid != 0 && *pid != self_pid && exe_is_our_sidecar(exe, sidecar))
        .map(|(pid, _)| *pid)
        .collect()
}

/// 去掉 Linux `/proc/<pid>/exe` 在文件被替换后附带的 ` (deleted)`。
pub fn normalize_exe_path(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    let trimmed = raw.strip_suffix(" (deleted)").unwrap_or(raw.as_ref());
    PathBuf::from(trimmed)
}

fn is_sidecar_file_name(path: &Path) -> bool {
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("");
    let stem = name
        .strip_suffix(".exe")
        .or_else(|| name.strip_suffix(".EXE"))
        .unwrap_or(name);
    stem == crate::mcp_sidecar_path::SIDECAR_STEM
        || stem.starts_with(&(crate::mcp_sidecar_path::SIDECAR_STEM.to_string() + "-"))
}

fn paths_refer_to_same_file(left: &Path, right: &Path) -> bool {
    if left == right {
        return true;
    }
    match (left.canonicalize(), right.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => {
            let a = left.to_string_lossy().replace('\\', "/");
            let b = right.to_string_lossy().replace('\\', "/");
            a.eq_ignore_ascii_case(&b)
        }
    }
}

fn list_process_exes() -> Vec<(u32, PathBuf)> {
    #[cfg(target_os = "linux")]
    {
        return list_linux_process_exes();
    }
    #[cfg(windows)]
    {
        return list_windows_process_exes();
    }
    #[cfg(not(any(target_os = "linux", windows)))]
    {
        let output = Command::new("ps")
            .args(["-ax", "-o", "pid=", "-o", "command="])
            .output();
        let Ok(output) = output else {
            return Vec::new();
        };
        parse_pid_command_lines(&String::from_utf8_lossy(&output.stdout))
    }
}

#[cfg(target_os = "linux")]
fn list_linux_process_exes() -> Vec<(u32, PathBuf)> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return out;
    };
    for entry in entries.flatten() {
        let pid: u32 = match entry.file_name().to_str().and_then(|name| name.parse().ok()) {
            Some(pid) => pid,
            None => continue,
        };
        match std::fs::read_link(format!("/proc/{pid}/exe")) {
            Ok(exe) => out.push((pid, exe)),
            Err(_) => continue,
        }
    }
    out
}

#[cfg(windows)]
fn list_windows_process_exes() -> Vec<(u32, PathBuf)> {
    let mut command = Command::new("powershell");
    crate::process_win::hide_console(&mut command);
    let output = command
        .args([
            "-NoProfile",
            "-Command",
            "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1}' -f $_.ProcessId, $_.ExecutablePath }",
        ])
        .output();
    let Ok(output) = output else {
        return Vec::new();
    };
    parse_pid_command_lines(&String::from_utf8_lossy(&output.stdout))
}

/// 解析 `PID<空白>可执行路径或命令行` 的文本。命令行取第一个 token 作为 exe。
#[allow(dead_code)]
pub fn parse_pid_command_lines(text: &str) -> Vec<(u32, PathBuf)> {
    let mut out = Vec::new();
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        let Some((pid_text, rest)) = line.split_once(|c: char| c.is_whitespace()) else {
            continue;
        };
        let Ok(pid) = pid_text.parse::<u32>() else {
            continue;
        };
        let command = rest.trim();
        if command.is_empty() {
            continue;
        }
        let exe = first_command_token(command);
        if !exe.is_empty() {
            out.push((pid, PathBuf::from(exe)));
        }
    }
    out
}

fn first_command_token(command: &str) -> &str {
    let command = command.trim();
    if let Some(stripped) = command.strip_prefix('"') {
        return stripped.split('"').next().unwrap_or(stripped);
    }
    command.split_whitespace().next().unwrap_or(command)
}

fn terminate_pid(pid: u32) {
    if pid == 0 || pid == std::process::id() {
        return;
    }
    #[cfg(windows)]
    {
        let mut command = Command::new("taskkill");
        crate::process_win::hide_console(&mut command);
        let _ = command.args(["/F", "/PID", &pid.to_string()]).status();
        return;
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .status();
    }
}

fn force_kill_pid(pid: u32) {
    if pid == 0 || pid == std::process::id() {
        return;
    }
    #[cfg(windows)]
    {
        let mut command = Command::new("taskkill");
        crate::process_win::hide_console(&mut command);
        let _ = command.args(["/F", "/PID", &pid.to_string()]).status();
        return;
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("kill")
            .args(["-KILL", &pid.to_string()])
            .status();
    }
}

/// 客户端退出时停止本安装路径下的 gteam-mcp sidecar，避免进程留在后台。
/// IDE 之后再连 MCP 时会重新拉起该程序。
pub fn stop_sidecar_processes(sidecar: Option<&Path>) {
    let self_pid = std::process::id();
    let pids = pids_to_stop(&list_process_exes(), sidecar, self_pid);
    for pid in &pids {
        terminate_pid(*pid);
    }
    if pids.is_empty() {
        return;
    }
    thread::sleep(Duration::from_millis(150));
    let still = pids_to_stop(&list_process_exes(), sidecar, self_pid);
    for pid in still {
        force_kill_pid(pid);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deleted_proc_suffix_is_stripped() {
        let path = Path::new("/usr/bin/gteam-mcp (deleted)");
        assert_eq!(normalize_exe_path(path), PathBuf::from("/usr/bin/gteam-mcp"));
    }

    #[test]
    fn matches_the_resolved_sidecar_path() {
        let sidecar = Path::new("/usr/bin/gteam-mcp");
        assert!(exe_is_our_sidecar(Path::new("/usr/bin/gteam-mcp"), Some(sidecar)));
        assert!(exe_is_our_sidecar(
            Path::new("/usr/bin/gteam-mcp (deleted)"),
            Some(sidecar)
        ));
        assert!(exe_is_our_sidecar(
            Path::new("/usr/bin/gteam-mcp-x86_64-unknown-linux-gnu"),
            Some(sidecar)
        ));
        assert!(!exe_is_our_sidecar(Path::new("/usr/bin/gteam"), Some(sidecar)));
        assert!(!exe_is_our_sidecar(
            Path::new("/opt/other/gteam-mcp"),
            Some(sidecar)
        ));
    }

    #[test]
    fn without_a_resolved_path_matches_sidecar_file_names_only() {
        assert!(exe_is_our_sidecar(Path::new("C:/Program Files/gteam/gteam-mcp.exe"), None));
        assert!(exe_is_our_sidecar(
            Path::new("/tmp/gteam-mcp-x86_64-unknown-linux-gnu"),
            None
        ));
        assert!(!exe_is_our_sidecar(Path::new("/usr/bin/gteam"), None));
        assert!(!exe_is_our_sidecar(Path::new("/usr/bin/node"), None));
    }

    #[test]
    fn pids_to_stop_skips_self_and_unrelated_processes() {
        let sidecar = Path::new("/usr/bin/gteam-mcp");
        let processes = vec![
            (1, PathBuf::from("/usr/bin/gteam-mcp")),
            (42, PathBuf::from("/usr/bin/gteam-mcp")),
            (7, PathBuf::from("/usr/bin/gteam")),
            (9, PathBuf::from("/usr/bin/node")),
        ];
        assert_eq!(pids_to_stop(&processes, Some(sidecar), 42), vec![1]);
    }

    #[test]
    fn parse_ps_style_lines() {
        let text = "  101 /usr/bin/gteam-mcp\n  202 \"C:\\Program Files\\gteam\\gteam-mcp.exe\" --stdio\n";
        let parsed = parse_pid_command_lines(text);
        assert_eq!(parsed[0], (101, PathBuf::from("/usr/bin/gteam-mcp")));
        assert_eq!(
            parsed[1],
            (
                202,
                PathBuf::from("C:\\Program Files\\gteam\\gteam-mcp.exe")
            )
        );
    }
}
