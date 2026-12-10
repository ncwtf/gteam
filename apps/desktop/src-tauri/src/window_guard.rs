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

/// 在 setup 里调用：主窗口状态异常则恢复到默认尺寸并居中。返回是否做了重置。
pub fn sanitize_main_window<R: Runtime>(app: &AppHandle<R>) -> bool {
    let Some(window) = app.get_webview_window("main") else {
        return false;
    };
    let minimized = window.is_minimized().unwrap_or(false);
    let (Ok(pos), Ok(size)) = (window.outer_position(), window.outer_size()) else {
        return false;
    };
    let monitors: Vec<Rect> = window
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| Rect {
            x: m.position().x,
            y: m.position().y,
            w: m.size().width,
            h: m.size().height,
        })
        .collect();
    let scale = window.scale_factor().unwrap_or(1.0);
    let rect = Rect { x: pos.x, y: pos.y, w: size.width, h: size.height };
    if !needs_reset(rect, &monitors, minimized, scale) {
        return false;
    }
    eprintln!(
        "[window_guard] 主窗口保存状态异常（{}x{} @ {},{} 最小化={}），恢复默认尺寸并居中",
        size.width, size.height, pos.x, pos.y, minimized
    );
    let _ = window.unmaximize();
    let _ = window.unminimize();
    let _ = window.set_size(tauri::LogicalSize::new(DEFAULT_WIDTH, DEFAULT_HEIGHT));
    if window.center().is_err() {
        let _ = window.set_position(PhysicalPosition::new(100, 100));
    }
    // 某些 WM 下 set_size 后还要再保底一次
    if let Ok(after) = window.outer_size() {
        if after.width < MIN_SANE_WIDTH || after.height < MIN_SANE_HEIGHT {
            let _ = window.set_size(PhysicalSize::new(DEFAULT_WIDTH as u32, DEFAULT_HEIGHT as u32));
        }
    }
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
    fn edge_docked_strip_is_reset() {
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
