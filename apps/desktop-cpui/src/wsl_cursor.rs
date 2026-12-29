//! Windows delegates migration to the bundled Linux MCP executable. Only a
//! status word is returned, never the distribution's Cursor configuration.

fn running_distros(bytes: &[u8]) -> Vec<String> {
    let text = if bytes.starts_with(&[0xff, 0xfe]) || bytes.contains(&0) {
        let units: Vec<_> = bytes
            .chunks_exact(2)
            .map(|b| u16::from_le_bytes([b[0], b[1]]))
            .collect();
        String::from_utf16_lossy(&units)
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    };
    text.trim_start_matches('\u{feff}')
        .lines()
        .map(str::trim)
        .filter(|d| {
            !d.is_empty()
                && !d.starts_with('-')
                && d.chars().all(|c| c.is_alphanumeric() || "-_.".contains(c))
                && !matches!(
                    d.to_ascii_lowercase().as_str(),
                    "docker-desktop" | "docker-desktop-data"
                )
        })
        .map(str::to_owned)
        .collect()
}

fn bundled_linux_binary(binary: &str) -> bool {
    binary.starts_with("/mnt/") && binary.ends_with("/gteam-mcp-x86_64-unknown-linux-gnu")
}

#[cfg(windows)]
fn run(wsl: &std::path::Path, args: &[&str]) -> Result<Vec<u8>, &'static str> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    let mut child = Command::new(wsl)
        .args(args)
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|_| "无法启动 WSL")?;
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if start.elapsed() < Duration::from_secs(10) => {
                std::thread::sleep(Duration::from_millis(50));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("WSL 响应超时，请稍后重试");
            }
        }
    }
    let output = child.wait_with_output().map_err(|_| "无法读取同步结果")?;
    if !output.status.success() {
        return Err("请检查 WSL 运行状态、Linux 版 MCP 和 Cursor 配置");
    }
    Ok(output.stdout)
}

#[cfg(windows)]
pub fn sync_running(
    binary: &str,
    mut report: crate::onboarding::McpPathSyncReport,
) -> crate::onboarding::McpPathSyncReport {
    if !bundled_linux_binary(binary) {
        return report;
    }
    let Some(root) = std::env::var_os("SystemRoot") else {
        return report;
    };
    let wsl = std::path::PathBuf::from(root).join("System32/wsl.exe");
    if !wsl.is_file() {
        return report;
    }
    let listing = match run(&wsl, &["--list", "--running", "--quiet"]) {
        Ok(listing) => listing,
        Err(error) => {
            report.errors.push(format!("WSL：{error}"));
            return report;
        }
    };
    for distro in running_distros(&listing) {
        let label = format!("Cursor (WSL · {distro})");
        let args = [
            "--distribution",
            &distro,
            "--exec",
            binary,
            "--sync-wsl-cursor",
        ];
        match run(&wsl, &args) {
            Ok(bytes) => match String::from_utf8_lossy(&bytes).trim() {
                "updated" => report.updated.push(label),
                "skipped" | "unchanged" => {}
                _ => report.errors.push(format!("{label}：未收到同步结果")),
            },
            Err(error) => report.errors.push(format!("{label}：{error}")),
        }
    }
    report
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_utf16_and_utf8_without_docker_or_invalid_names() {
        let text =
            "\u{feff}Ubuntu-24.04\r\ndocker-desktop\r\nDebian\r\ndocker-desktop-data\r\n--bad\r\n";
        let wide: Vec<_> = text.encode_utf16().flat_map(u16::to_le_bytes).collect();
        for bytes in [text.as_bytes(), wide.as_slice()] {
            assert_eq!(running_distros(bytes), ["Ubuntu-24.04", "Debian"]);
        }
        assert!(running_distros(&[]).is_empty());
    }

    #[test]
    fn never_launches_native_fallback_in_a_distribution() {
        assert!(!bundled_linux_binary("/mnt/c/bin/gteam-mcp.exe"));
        assert!(!bundled_linux_binary("gteam-mcp"));
        assert!(bundled_linux_binary(
            "/mnt/d/Program Files/gteam/binaries/gteam-mcp-x86_64-unknown-linux-gnu"
        ));
    }
}
