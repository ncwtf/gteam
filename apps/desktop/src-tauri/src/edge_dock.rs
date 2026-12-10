//! Windows 贴边收起 + 边缘热区（远古 QQ 风格）。Mac/Linux 不启用完整贴边。

use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager, Runtime};
#[cfg(windows)]
use tauri::{PhysicalPosition, PhysicalSize};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum DockSide {
    #[default]
    None,
    Left,
    Right,
    Top,
}

#[derive(Default)]
struct DockState {
    side: DockSide,
    hidden: bool,
    restore_pos: Option<(i32, i32)>,
    restore_size: Option<(u32, u32)>,
}

pub struct EdgeDock {
    inner: Arc<Mutex<DockState>>,
}

impl EdgeDock {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(DockState::default())),
        }
    }
}

/// 退出前若主窗口正贴边收起（细条 + 隐藏），先还原原来的位置尺寸，避免 window-state 存下细条。
pub fn restore_docked_main<R: Runtime>(app: &AppHandle<R>) {
    let Some(dock) = app.try_state::<Arc<EdgeDock>>() else {
        return;
    };
    let Ok(mut state) = dock.inner.lock() else {
        return;
    };
    if !state.hidden {
        return;
    }
    if let (Some(window), Some((x, y)), Some((w, h))) =
        (app.get_webview_window("main"), state.restore_pos, state.restore_size)
    {
        let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
        let _ = window.set_size(tauri::PhysicalSize::new(w, h));
    }
    state.hidden = false;
}

pub fn toggle_main_visibility<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main") {
        match window.is_visible() {
            Ok(true) => {
                let _ = window.hide();
            }
            _ => {
                restore_docked_main(app);
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }
    }
}

#[cfg(windows)]
pub fn start_edge_dock_watcher<R: Runtime>(app: AppHandle<R>, dock: Arc<EdgeDock>) {
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(std::time::Duration::from_millis(200));
            let Some(window) = app.get_webview_window("main") else {
                continue;
            };
            let Ok(Some(monitor)) = window.current_monitor() else {
                continue;
            };
            let scale = monitor.scale_factor();
            let mon_pos = monitor.position();
            let mon_size = monitor.size();
            let Ok(pos) = window.outer_position() else { continue };
            let Ok(size) = window.outer_size() else { continue };
            let cursor = cursor_position();
            let edge_px = (6.0 * scale) as i32;
            let hot_px = (8.0 * scale) as i32;

            let left = mon_pos.x;
            let right = mon_pos.x + mon_size.width as i32;
            let top = mon_pos.y;

            let mut state = dock.inner.lock().unwrap();

            // 已贴边隐藏：鼠标靠边缘则唤出
            if state.hidden {
                let reveal = match state.side {
                    DockSide::Left => cursor.0 <= left + hot_px,
                    DockSide::Right => cursor.0 >= right - hot_px,
                    DockSide::Top => cursor.1 <= top + hot_px,
                    DockSide::None => false,
                };
                if reveal {
                    if let (Some((x, y)), Some((w, h))) = (state.restore_pos, state.restore_size) {
                        let _ = window.set_position(PhysicalPosition::new(x, y));
                        let _ = window.set_size(PhysicalSize::new(w, h));
                    }
                    let _ = window.show();
                    let _ = window.set_focus();
                    state.hidden = false;
                }
                continue;
            }

            // 可见窗口贴边：靠近边缘则收起只留一条缝
            if !window.is_visible().unwrap_or(false) {
                continue;
            }
            // 最小化（Windows 坐标 -32000）、最大化（外框 -8）、全屏都不算贴边。
            // 以前最小化窗口会被当成贴左边收成 4px 细条，再被 window-state 存下来，下次启动就是一个小条。
            if window.is_minimized().unwrap_or(false)
                || window.is_maximized().unwrap_or(false)
                || window.is_fullscreen().unwrap_or(false)
                || pos.x <= -30000
                || pos.y <= -30000
                || pos.x + (size.width as i32) < left
                || pos.x > right
            {
                state.side = DockSide::None;
                continue;
            }

            let near_left = pos.x <= left + edge_px;
            let near_right = pos.x + size.width as i32 >= right - edge_px;
            let near_top = pos.y <= top + edge_px;

            let side = if near_left {
                DockSide::Left
            } else if near_right {
                DockSide::Right
            } else if near_top {
                DockSide::Top
            } else {
                DockSide::None
            };

            if side == DockSide::None {
                state.side = DockSide::None;
                continue;
            }

            // 鼠标仍在窗口内不收起
            let in_window = cursor.0 >= pos.x
                && cursor.0 <= pos.x + size.width as i32
                && cursor.1 >= pos.y
                && cursor.1 <= pos.y + size.height as i32;
            if in_window {
                state.side = side;
                continue;
            }

            state.side = side;
            state.restore_pos = Some((pos.x, pos.y));
            state.restore_size = Some((size.width, size.height));
            let strip = (4.0 * scale) as i32;
            match side {
                DockSide::Left => {
                    let _ = window.set_position(PhysicalPosition::new(left, pos.y));
                    let _ = window.set_size(PhysicalSize::new(strip.max(1) as u32, size.height));
                }
                DockSide::Right => {
                    let _ = window.set_position(PhysicalPosition::new(right - strip, pos.y));
                    let _ = window.set_size(PhysicalSize::new(strip.max(1) as u32, size.height));
                }
                DockSide::Top => {
                    let _ = window.set_position(PhysicalPosition::new(pos.x, top));
                    let _ = window.set_size(PhysicalSize::new(size.width, strip.max(1) as u32));
                }
                DockSide::None => {}
            }
            // 真正隐藏主窗口，靠热区唤出（条带仅作过渡；这里直接 hide）
            let _ = window.hide();
            state.hidden = true;
        }
    });
}

#[cfg(windows)]
fn cursor_position() -> (i32, i32) {
    #[repr(C)]
    struct Point { x: i32, y: i32 }
    extern "system" {
        fn GetCursorPos(lp_point: *mut Point) -> i32;
    }
    let mut pt = Point { x: 0, y: 0 };
    unsafe {
        if GetCursorPos(&mut pt) != 0 {
            (pt.x, pt.y)
        } else {
            (0, 0)
        }
    }
}

#[cfg(not(windows))]
pub fn start_edge_dock_watcher<R: Runtime>(_app: AppHandle<R>, _dock: Arc<EdgeDock>) {}
