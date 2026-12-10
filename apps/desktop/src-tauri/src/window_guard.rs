//! 启动时兜底主窗口尺寸/位置：上次保存的状态可能是最小化（Windows 下 x/y = -32000）、
//! 贴边收起后的细条（宽 4px）或已经拔掉的副屏坐标，直接还原会变成「一个小条、看不到窗口」。

use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, Runtime};

/// 主窗口低于这个尺寸就视为异常（物理像素，按 1x 估计，已经比 tauri.conf 的最小可用尺寸宽松）。
pub const MIN_SANE_WIDTH: u32 = 480;
pub const MIN_SANE_HEIGHT: u32 = 320;
/// 异常时还原成的默认逻辑尺寸（与 tauri.conf.json 一致）。
pub const DEFAULT_WIDTH: f64 = 1200.0;
pub const DEFAULT_HEIGHT: f64 = 800.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
}

impl Rect {
    fn intersection_area(&self, other: &Rect) -> i64 {
        let left = self.x.max(other.x) as i64;
        let top = self.y.max(other.y) as i64;
        let right = (self.x as i64 + self.w as i64).min(other.x as i64 + other.w as i64);
        let bottom = (self.y as i64 + self.h as i64).min(other.y as i64 + other.h as i64);
        if right <= left || bottom <= top {
            0
        } else {
            (right - left) * (bottom - top)
        }
    }
}

/// 判断保存下来的窗口几何是否需要重置。`scale` 为主屏缩放（尺寸阈值随缩放放大）。
pub fn needs_reset(window: Rect, monitors: &[Rect], minimized: bool, scale: f64) -> bool {
    if minimized {
        return true;
    }
    // Windows 最小化窗口的哨兵坐标
    if window.x <= -30000 || window.y <= -30000 {
        return true;
    }
    let scale = if scale.is_finite() && scale > 0.0 { scale } else { 1.0 };
    let min_w = (MIN_SANE_WIDTH as f64 * scale.min(1.0)) as u32;
    let min_h = (MIN_SANE_HEIGHT as f64 * scale.min(1.0)) as u32;
    if window.w < min_w || window.h < min_h {
        return true;
    }
    if monitors.is_empty() {
        return false;
    }
    // 至少要有 120x80 的区域（或窗口自身面积的 1/4）落在某块屏幕里，标题栏才抓得到
    let visible: i64 = monitors.iter().map(|m| window.intersection_area(m)).max().unwrap_or(0);
    let needed = (120i64 * 80).min((window.w as i64 * window.h as i64) / 4);
    visible < needed
}

/// 读 window-state 插件存的主窗口状态（插件对 main 设了 skip_initial_state，由这里决定要不要还原）。
fn read_saved_main_state<R: Runtime>(app: &AppHandle<R>) -> Option<(Rect, bool)> {
    let dir = app.path().app_config_dir().ok()?;
    let text = std::fs::read_to_string(dir.join(tauri_plugin_window_state::DEFAULT_FILENAME)).ok()?;
    let json: serde_json::Value = serde_json::from_str(&text).ok()?;
    let main = json.get("main")?;
    let num = |key: &str| main.get(key).and_then(|v| v.as_i64());
    let rect = Rect {
        x: num("x")? as i32,
        y: num("y")? as i32,
        w: num("width")?.max(0) as u32,
        h: num("height")?.max(0) as u32,
    };
    let maximized = main.get("maximized").and_then(|v| v.as_bool()).unwrap_or(false);
    Some((rect, maximized))
}

fn monitor_rects<R: Runtime>(window: &tauri::WebviewWindow<R>) -> Vec<Rect> {
    window
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| Rect {
            x: m.position().x,
            y: m.position().y,
            w: m.size().width,
            h: m.size().height,
        })
        .collect()
}

/// 默认尺寸（按主屏缩放）并在主屏居中；窗口还没映射时 outer_size 可能是 0，不能用 center()。
fn apply_default_geometry<R: Runtime>(window: &tauri::WebviewWindow<R>) {
    let monitor = window
        .primary_monitor()
        .ok()
        .flatten()
        .or_else(|| window.available_monitors().ok().and_then(|list| list.into_iter().next()));
    let _ = window.unmaximize();
    let _ = window.unminimize();
    match monitor {
        Some(m) => {
            let scale = if m.scale_factor() > 0.0 { m.scale_factor() } else { 1.0 };
            let max_w = (m.size().width as f64 * 0.95) as u32;
            let max_h = (m.size().height as f64 * 0.95) as u32;
            let w = ((DEFAULT_WIDTH * scale) as u32).min(max_w).max(MIN_SANE_WIDTH.min(max_w));
            let h = ((DEFAULT_HEIGHT * scale) as u32).min(max_h).max(MIN_SANE_HEIGHT.min(max_h));
            let x = m.position().x + (m.size().width as i32 - w as i32) / 2;
            let y = m.position().y + (m.size().height as i32 - h as i32) / 2;
            let _ = window.set_size(PhysicalSize::new(w, h));
            let _ = window.set_position(PhysicalPosition::new(x, y));
        }
        None => {
            let _ = window.set_size(tauri::LogicalSize::new(DEFAULT_WIDTH, DEFAULT_HEIGHT));
            let _ = window.center();
        }
    }
}

/// 在 setup 里调用：上次保存的主窗口状态正常就交给 window-state 插件还原；
/// 最小化 / 细条 / 屏外则不还原，改用默认尺寸居中。返回是否做了重置。
pub fn restore_main_window<R: Runtime>(app: &AppHandle<R>, flags: tauri_plugin_window_state::StateFlags) -> bool {
    use tauri_plugin_window_state::WindowExt;
    let Some(window) = app.get_webview_window("main") else {
        return false;
    };
    let Some((saved, _maximized)) = read_saved_main_state(app) else {
        // 首次启动没有保存状态：用 tauri.conf 的默认尺寸
        let _ = window.restore_state(flags);
        return false;
    };
    let monitors = monitor_rects(&window);
    let scale = window.scale_factor().unwrap_or(1.0);
    if !needs_reset(saved, &monitors, false, scale) {
        let _ = window.restore_state(flags);
        return false;
    }
    eprintln!(
        "[window_guard] 上次保存的主窗口状态异常（{}x{} @ {},{}），不还原，改用默认尺寸居中",
        saved.w, saved.h, saved.x, saved.y
    );
    apply_default_geometry(&window);
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    const SCREEN: Rect = Rect { x: 0, y: 0, w: 1920, h: 1080 };

    #[test]
    fn normal_window_is_kept() {
        let win = Rect { x: 100, y: 80, w: 1200, h: 800 };
        assert!(!needs_reset(win, &[SCREEN], false, 1.0));
    }

    #[test]
    fn minimized_sentinel_is_reset() {
        // 实际现场：.window-state.json 里 width 4, height 67, y -32000
        let win = Rect { x: -32000, y: -32000, w: 4, h: 67 };
        assert!(needs_reset(win, &[SCREEN], false, 1.0));
        let win = Rect { x: 100, y: 100, w: 1200, h: 800 };
        assert!(needs_reset(win, &[SCREEN], true, 1.0));
    }

    #[test]
    fn legacy_edge_docked_strip_is_reset() {
        // 0.3.0 贴边收起留下的细条状态（功能已移除，但旧的 .window-state.json 里可能还存着）
        let win = Rect { x: 0, y: 200, w: 4, h: 800 };
        assert!(needs_reset(win, &[SCREEN], false, 1.0));
        let tiny = Rect { x: 300, y: 300, w: 20, h: 106 };
        assert!(needs_reset(tiny, &[SCREEN], false, 1.0));
    }

    #[test]
    fn offscreen_window_is_reset() {
        // 副屏拔掉后残留的坐标
        let win = Rect { x: 3000, y: 100, w: 1200, h: 800 };
        assert!(needs_reset(win, &[SCREEN], false, 1.0));
        let second = Rect { x: 1920, y: 0, w: 1920, h: 1080 };
        assert!(!needs_reset(win, &[SCREEN, second], false, 1.0));
    }

    #[test]
    fn maximized_windows_negative_border_is_kept() {
        // Windows 最大化时外框是 -8,-8
        let win = Rect { x: -8, y: -8, w: 1936, h: 1056 };
        assert!(!needs_reset(win, &[SCREEN], false, 1.0));
    }
}
