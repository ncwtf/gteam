#![allow(dead_code)]
//! System tray integration.
//!
//! On Windows a native tray icon is installed with a two-item menu (`打开 GTeam` / `退出 GTeam`)
//! and left-click activation. On other platforms this module compiles to a clean no-op handle.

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
    _tray_icon: Option<tray_icon::TrayIcon>,
}

impl TrayHandle {
    /// Installs the tray icon (best-effort; failures degrade to an inactive handle).
    pub fn new(waker: cpui::Waker) -> Self {
        let actions = Arc::new(Mutex::new(Vec::new()));
        #[cfg(windows)]
        {
            let tray_icon = install_windows_tray(actions.clone(), waker);
            let active = tray_icon.is_some();
            Self {
                actions,
                active,
                _tray_icon: tray_icon,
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

    /// Drains pending tray actions in the order they were triggered.
    pub fn drain_actions(&self) -> Vec<TrayAction> {
        self.actions
            .lock()
            .map(|mut guard| std::mem::take(&mut *guard))
            .unwrap_or_default()
    }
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
) -> Option<tray_icon::TrayIcon> {
    use tray_icon::menu::{Menu, MenuEvent, MenuItem};
    use tray_icon::{Icon, MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let (width, height, rgba) = decode_tray_icon_png(TRAY_ICON_PNG).ok()?;
    let icon = Icon::from_rgba(rgba, width, height).ok()?;

    let open_item = MenuItem::with_id(TRAY_MENU_OPEN_ID, "打开 GTeam", true, None);
    let quit_item = MenuItem::with_id(TRAY_MENU_QUIT_ID, "退出 GTeam", true, None);
    let menu = Menu::new();
    menu.append_items(&[&open_item, &quit_item]).ok()?;

    let tray_icon = TrayIconBuilder::new()
        .with_tooltip("GTeam")
        .with_icon(icon)
        .with_menu(Box::new(menu))
        .build()
        .ok()?;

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

    Some(tray_icon)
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

    #[cfg(not(windows))]
    #[test]
    fn non_windows_tray_handle_is_inactive_noop() {
        let handle = TrayHandle::new(cpui::Waker::new(|| {}));
        assert!(!handle.is_active());
        assert!(handle.drain_actions().is_empty());
    }
}
