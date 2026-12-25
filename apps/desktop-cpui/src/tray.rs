#![allow(dead_code)]
//! System tray integration.
//!
//! On Windows a native tray icon is installed with a two-item menu (`打开 GTeam` / `退出 GTeam`),
//! left-click activation, and dynamic unread red-dot icon + tooltip updates. On other platforms
//! this module compiles to a clean no-op handle.

use std::sync::{Arc, Mutex};

/// Embedded tray icon (32×32 RGBA PNG shared with the desktop icon set).
const TRAY_ICON_PNG: &[u8] = include_bytes!("../../desktop/src-tauri/icons/32x32.png");

/// Actions emitted by the tray icon for the UI thread to consume.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayAction {
    Open,
    Quit,
}

/// UI-side handle to the tray icon and its action queue.
pub struct TrayHandle {
    actions: Arc<Mutex<Vec<TrayAction>>>,
    #[cfg(windows)]
    active: bool,
    /// Keeps the native tray icon alive for the lifetime of the application.
    #[cfg(windows)]
    tray_icon: Option<tray_icon::TrayIcon>,
    #[cfg(windows)]
    normal_icon: Option<tray_icon::Icon>,
    #[cfg(windows)]
    unread_icon: Option<tray_icon::Icon>,
    #[cfg(windows)]
    last_unread_count: usize,
}

impl TrayHandle {
    /// Installs the tray icon (best-effort; failures degrade to an inactive handle).
    pub fn new(waker: cpui::Waker) -> Self {
        let actions = Arc::new(Mutex::new(Vec::new()));
        #[cfg(windows)]
        {
            let (tray_icon, normal_icon, unread_icon) =
                install_windows_tray(actions.clone(), waker);
            let active = tray_icon.is_some();
            Self {
                actions,
                active,
                tray_icon,
                normal_icon,
                unread_icon,
                last_unread_count: 0,
            }
        }
        #[cfg(not(windows))]
        {
            let _ = waker;
            Self { actions }
        }
    }

    /// Whether the native tray icon is currently installed.
    pub fn is_active(&self) -> bool {
        #[cfg(windows)]
        {
            self.active
        }
        #[cfg(not(windows))]
        {
            false
        }
    }

    /// Updates the tray icon (normal vs. unread red-dot) and tooltip when `unread_count` changes.
    pub fn set_unread_count(&mut self, unread_count: usize) {
        #[cfg(windows)]
        {
            if unread_count == self.last_unread_count {
                return;
            }
            self.last_unread_count = unread_count;
            let Some(tray) = self.tray_icon.as_ref() else {
                return;
            };
            let target_icon = if unread_count > 0 {
                self.unread_icon.clone().or_else(|| self.normal_icon.clone())
            } else {
                self.normal_icon.clone()
            };
            if let Some(icon) = target_icon {
                let _ = tray.set_icon(Some(icon));
            }
            let _ = tray.set_tooltip(Some(format_tray_tooltip(unread_count)));
        }
        #[cfg(not(windows))]
        {
            let _ = unread_count;
        }
    }

    /// Drains pending tray actions in the order they were triggered.
    pub fn drain_actions(&self) -> Vec<TrayAction> {
        self.actions
            .lock()
            .map(|mut guard| std::mem::take(&mut *guard))
            .unwrap_or_default()
    }
}

/// Formats the Windows tray icon tooltip with the current unread count.
pub fn format_tray_tooltip(unread_count: usize) -> String {
    if unread_count == 0 {
        "GTeam".to_string()
    } else if unread_count > 99 {
        "GTeam (99+ 条未读)".to_string()
    } else {
        format!("GTeam ({unread_count} 条未读)")
    }
}

/// Composites a crisp unread red dot with a white halo onto the top-right corner of an RGBA icon.
pub fn render_unread_tray_rgba(base_rgba: &[u8], width: u32, height: u32) -> Vec<u8> {
    let mut out = base_rgba.to_vec();
    let expected = (width as usize)
        .saturating_mul(height as usize)
        .saturating_mul(4);
    if width == 0 || height == 0 || out.len() != expected {
        return out;
    }

    let w = width as f32;
    let h = height as f32;
    let cx = w * 0.76;
    let cy = h * 0.24;
    let inner_r = (w.min(h) * 0.17).max(2.0);
    let outer_r = inner_r + (w.min(h) * 0.05).max(1.0);

    for y in 0..height {
        for x in 0..width {
            let dx = (x as f32 + 0.5) - cx;
            let dy = (y as f32 + 0.5) - cy;
            let dist = (dx * dx + dy * dy).sqrt();
            if dist > outer_r + 0.75 {
                continue;
            }
            let idx = ((y as usize) * (width as usize) + (x as usize)) * 4;
            let (src_r, src_g, src_b, coverage) = if dist <= inner_r - 0.5 {
                // Solid #EF4444 red dot
                (239.0_f32, 68.0_f32, 68.0_f32, 1.0_f32)
            } else if dist <= inner_r + 0.5 {
                // Smooth transition between red dot and white halo
                let t = (dist - (inner_r - 0.5)).clamp(0.0, 1.0);
                let r = 239.0 * (1.0 - t) + 255.0 * t;
                let g = 68.0 * (1.0 - t) + 255.0 * t;
                let b = 68.0 * (1.0 - t) + 255.0 * t;
                (r, g, b, 1.0_f32)
            } else {
                // White halo outer edge with soft anti-aliasing
                let cov = (outer_r + 0.75 - dist).clamp(0.0, 1.0);
                (255.0_f32, 255.0_f32, 255.0_f32, cov)
            };

            let dst_a = out[idx + 3] as f32 / 255.0;
            let out_a = coverage + dst_a * (1.0 - coverage);
            if out_a > 0.0 {
                let blend = |src: f32, dst: u8| -> u8 {
                    let v = (src * coverage + (dst as f32) * dst_a * (1.0 - coverage)) / out_a;
                    v.round().clamp(0.0, 255.0) as u8
                };
                out[idx] = blend(src_r, out[idx]);
                out[idx + 1] = blend(src_g, out[idx + 1]);
                out[idx + 2] = blend(src_b, out[idx + 2]);
                out[idx + 3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
            }
        }
    }

    out
}

/// Decodes a PNG into unpremultiplied 8-bit RGBA bytes.
#[cfg_attr(not(windows), allow(dead_code))]
fn decode_tray_icon_png(bytes: &[u8]) -> Result<(u32, u32, Vec<u8>), String> {
    let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder
        .read_info()
        .map_err(|error| format!("PNG 解码失败：{error}"))?;
    let buffer_size = reader
        .output_buffer_size()
        .ok_or_else(|| "PNG 缓冲区大小无效".to_string())?;
    let mut buffer = vec![0_u8; buffer_size];
    let info = reader
        .next_frame(&mut buffer)
        .map_err(|error| format!("PNG 帧解码失败：{error}"))?;
    let width = info.width;
    let height = info.height;
    let pixels = (width as usize)
        .checked_mul(height as usize)
        .ok_or_else(|| "PNG 尺寸超出范围".to_string())?;
    let data = &buffer[..info.buffer_size()];
    let mut rgba = Vec::with_capacity(
        pixels
            .checked_mul(4)
            .ok_or_else(|| "PNG 像素数量超出范围".to_string())?,
    );
    match info.color_type {
        png::ColorType::Rgba => {
            if data.len() < pixels * 4 {
                return Err("PNG 像素数据不完整".into());
            }
            rgba.extend_from_slice(&data[..pixels * 4]);
        }
        png::ColorType::Rgb => {
            if data.len() < pixels * 3 {
                return Err("PNG 像素数据不完整".into());
            }
            for pixel in data[..pixels * 3].chunks_exact(3) {
                rgba.extend_from_slice(pixel);
                rgba.push(255);
            }
        }
        png::ColorType::GrayscaleAlpha => {
            if data.len() < pixels * 2 {
                return Err("PNG 像素数据不完整".into());
            }
            for pixel in data[..pixels * 2].chunks_exact(2) {
                rgba.extend_from_slice(&[pixel[0], pixel[0], pixel[0], pixel[1]]);
            }
        }
        png::ColorType::Grayscale => {
            if data.len() < pixels {
                return Err("PNG 像素数据不完整".into());
            }
            for &value in &data[..pixels] {
                rgba.extend_from_slice(&[value, value, value, 255]);
            }
        }
        png::ColorType::Indexed => return Err("不支持索引颜色 PNG".into()),
    }
    Ok((width, height, rgba))
}

#[cfg(windows)]
const TRAY_MENU_OPEN_ID: &str = "gteam-tray-open";
#[cfg(windows)]
const TRAY_MENU_QUIT_ID: &str = "gteam-tray-quit";

#[cfg(windows)]
fn install_windows_tray(
    actions: Arc<Mutex<Vec<TrayAction>>>,
    waker: cpui::Waker,
) -> (
    Option<tray_icon::TrayIcon>,
    Option<tray_icon::Icon>,
    Option<tray_icon::Icon>,
) {
    use tray_icon::menu::{Menu, MenuEvent, MenuItem};
    use tray_icon::{Icon, MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let Ok((width, height, rgba)) = decode_tray_icon_png(TRAY_ICON_PNG) else {
        return (None, None, None);
    };
    let unread_rgba = render_unread_tray_rgba(&rgba, width, height);
    let Ok(normal_icon) = Icon::from_rgba(rgba, width, height) else {
        return (None, None, None);
    };
    let unread_icon = Icon::from_rgba(unread_rgba, width, height).ok();

    let open_item = MenuItem::with_id(TRAY_MENU_OPEN_ID, "打开 GTeam", true, None);
    let quit_item = MenuItem::with_id(TRAY_MENU_QUIT_ID, "退出 GTeam", true, None);
    let menu = Menu::new();
    if menu.append_items(&[&open_item, &quit_item]).is_err() {
        return (None, None, None);
    }

    let Ok(tray_icon) = TrayIconBuilder::new()
        .with_tooltip("GTeam")
        .with_icon(normal_icon.clone())
        .with_menu(Box::new(menu))
        .build()
    else {
        return (None, None, None);
    };

    let menu_actions = actions.clone();
    let menu_waker = waker.clone();
    MenuEvent::set_event_handler(Some(move |event: MenuEvent| {
        let action = if event.id().as_ref() == TRAY_MENU_OPEN_ID {
            Some(TrayAction::Open)
        } else if event.id().as_ref() == TRAY_MENU_QUIT_ID {
            Some(TrayAction::Quit)
        } else {
            None
        };
        if let Some(action) = action {
            if let Ok(mut guard) = menu_actions.lock() {
                guard.push(action);
            }
            menu_waker.wake();
        }
    }));

    let tray_actions = actions;
    let tray_waker = waker;
    TrayIconEvent::set_event_handler(Some(move |event: TrayIconEvent| {
        if let TrayIconEvent::Click {
            button: MouseButton::Left,
            button_state: MouseButtonState::Up,
            ..
        } = event
        {
            if let Ok(mut guard) = tray_actions.lock() {
                guard.push(TrayAction::Open);
            }
            tray_waker.wake();
        }
    }));

    (Some(tray_icon), Some(normal_icon), unread_icon)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_tray_icon_png_decodes_to_rgba() {
        let (width, height, rgba) =
            decode_tray_icon_png(TRAY_ICON_PNG).expect("embedded 32x32 icon must decode");
        assert_eq!((width, height), (32, 32));
        assert_eq!(rgba.len(), 32 * 32 * 4);
        // The icon has non-trivial pixels (not a fully transparent placeholder).
        assert!(rgba.chunks_exact(4).any(|pixel| pixel[3] > 0));
    }

    #[test]
    fn unread_tray_overlay_adds_red_dot_preserving_dimensions() {
        let (width, height, base) =
            decode_tray_icon_png(TRAY_ICON_PNG).expect("embedded 32x32 icon must decode");
        let with_dot = render_unread_tray_rgba(&base, width, height);
        assert_eq!(with_dot.len(), base.len());
        assert_ne!(with_dot, base);
        // Center of the top-right red dot (~(24, 8)) must be bright red (#EF4444).
        let idx = (8 * (width as usize) + 24) * 4;
        assert_eq!(with_dot[idx], 239);
        assert_eq!(with_dot[idx + 1], 68);
        assert_eq!(with_dot[idx + 2], 68);
        assert_eq!(with_dot[idx + 3], 255);
    }

    #[test]
    fn tray_tooltip_formats_unread_count() {
        assert_eq!(format_tray_tooltip(0), "GTeam");
        assert_eq!(format_tray_tooltip(1), "GTeam (1 条未读)");
        assert_eq!(format_tray_tooltip(42), "GTeam (42 条未读)");
        assert_eq!(format_tray_tooltip(120), "GTeam (99+ 条未读)");
    }

    #[cfg(not(windows))]
    #[test]
    fn non_windows_tray_handle_is_inactive_noop() {
        let mut handle = TrayHandle::new(cpui::Waker::new(|| {}));
        assert!(!handle.is_active());
        handle.set_unread_count(3);
        assert!(handle.drain_actions().is_empty());
    }
}
