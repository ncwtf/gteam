// Prevents additional console window on Windows in release
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod git_monitor;
mod git_watcher;
mod keyring_store;
mod mcp_runtime;
mod mcp_sidecar_path;
mod mcp_sidecar_stop;
mod wsl_mcp;
mod mcp_verify;
mod local_fs_scope;
mod process_win;
mod quarantine;
mod runner_sandbox;
#[cfg(test)]
mod capability_scope_tests;
mod window_guard;

use tauri::Emitter;
use tauri::Manager;

const MAIN_STATE_FLAGS: tauri_plugin_window_state::StateFlags = tauri_plugin_window_state::StateFlags::SIZE
    .union(tauri_plugin_window_state::StateFlags::POSITION)
    .union(tauri_plugin_window_state::StateFlags::MAXIMIZED);

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::SIZE
                        | tauri_plugin_window_state::StateFlags::POSITION
                        | tauri_plugin_window_state::StateFlags::MAXIMIZED,
                )
                // 主窗口必记；预览窗共用一份状态（位置/大小），避免每个文件各存一份。
                // 不含 VISIBLE：主窗口点关闭只是隐藏到托盘，下次启动不应还原成不可见。
                .with_filter(|label| label == "main" || label.starts_with("preview-"))
                // 主窗口不在创建时自动还原：setup 里先校验保存的状态（最小化/细条/屏外则用默认尺寸居中）
                .skip_initial_state("main")
                .map_label(|label| {
                    if label.starts_with("preview-") {
                        "preview"
                    } else {
                        label
                    }
                })
                .build(),
        )
        .manage(git_watcher::GitWatcher::new())
        .manage(window_guard::HiddenMainSnapshot::default())
        .manage(quarantine::StartupState::default())
        .invoke_handler(tauri::generate_handler![
            git_watcher::list_git_monitors,
            git_watcher::inspect_git_source,
            git_watcher::add_git_monitor,
            git_watcher::update_git_monitor,
            git_watcher::remove_git_monitor,
            git_watcher::pending_git_progress,
            git_watcher::ack_git_progress,
            git_watcher::set_git_sync_error,
            keyring_store::store_team_token,
            keyring_store::get_team_token,
            keyring_store::delete_team_token,
            keyring_store::list_stored_teams,
            mcp_runtime::mcp_server_path,
            mcp_runtime::cred_helper_path,
            mcp_runtime::paths_exist,
            wsl_mcp::list_wsl_distros_raw,
            wsl_mcp::resolve_host_ips,
            wsl_mcp::linux_mcp_sidecar_path,
            wsl_mcp::inspect_wsl_cursor_mcp,
            wsl_mcp::read_wsl_cursor_mcp,
            wsl_mcp::read_wsl_home_files,
            wsl_mcp::wsl_paths_exist,
            wsl_mcp::install_wsl_cursor_mcp,
            wsl_mcp::write_restricted_file,
            mcp_verify::verify_mcp_binary,
            local_fs_scope::allow_user_fs_path,
            local_fs_scope::open_user_fs_path,
            quarantine::quarantine_status,
            runner_sandbox::runner_list_files,
            runner_sandbox::runner_read_file,
            runner_sandbox::runner_grep,
            runner_sandbox::runner_git_log_diff,
        ])
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                // 关窗口只隐藏，托盘常驻；不要在这里停 sidecar。托盘「退出」仍会停。
                // 隐藏前先存一次窗口状态并记快照，避免之后从托盘退出时把「最大化」存丢。
                api.prevent_close();
                window_guard::hide_main(window.app_handle(), MAIN_STATE_FLAGS);
            }
        })
        .setup(|app| {
            // window-state 插件已在窗口创建时还原了上次的位置尺寸；最小化/细条/屏外则兜底成默认尺寸居中
            window_guard::restore_main_window(app.handle(), MAIN_STATE_FLAGS);
            git_watcher::restore(app.handle())?;
            // macOS：移除自己 .app 的 Gatekeeper 隔离标记（只处理自己的 bundle），其他平台无操作。
            // 放到后台线程：遍历 bundle 文件不拖慢窗口显示。
            {
                let handle = app.handle().clone();
                std::thread::spawn(move || quarantine::run_startup_cleanup(&handle));
            }
            #[cfg(desktop)]
            setup_tray(app)?;

            #[cfg(desktop)]
            {
                use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
                app.handle().plugin(
                    tauri_plugin_global_shortcut::Builder::new()
                        .with_handler(|app, _shortcut, event| {
                            if event.state == ShortcutState::Pressed {
                                toggle_main_visibility(app);
                            }
                        })
                        .build(),
                )?;
                // 主路径：全局快捷键显示/隐藏主窗口（Win/Mac/Linux）
                let _ = app.global_shortcut().register("CommandOrControl+Shift+G");
                // 贴边收起已按 Hunter 要求移除（与 Windows 窗口化/贴靠布局冲突）；不再监听鼠标或改动窗口几何。
            }

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if matches!(
                event,
                tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit
            ) {
                mcp_runtime::stop_mcp_sidecars(app);
            }
            if matches!(event, tauri::RunEvent::Exit) {
                // window-state 插件已先存过盘；主窗口隐藏时把 main 改回隐藏前的快照（保住最大化）
                window_guard::fix_saved_state_on_exit(app);
            }
        });
}

#[cfg(desktop)]
fn setup_tray(app: &mut tauri::App) -> tauri::Result<()> {
    use tauri::image::Image;
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let show = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
    let hide = MenuItem::with_id(app, "hide", "隐藏主窗口", true, None::<&str>)?;
    let check_update = MenuItem::with_id(app, "check-update", "检查更新", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &hide, &check_update, &separator, &quit])?;

    // The monochrome template glyph disappears on light taskbars and, on Linux,
    // the status icon is not shown at all until a menu is attached.
    let tray_icon = Image::from_bytes(include_bytes!("../icons/32x32.png"))
        .expect("failed to load the app icon");

    let tray = TrayIconBuilder::with_id("gteam")
        .icon(tray_icon)
        .tooltip("GTeam")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => reveal_main(app),
            "hide" => window_guard::hide_main(app, MAIN_STATE_FLAGS),
            "check-update" => {
                reveal_main(app);
                let _ = app.emit("gteam-check-update", ());
            }
            "quit" => {
                mcp_runtime::stop_mcp_sidecars(app);
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            let activate = matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } | TrayIconEvent::DoubleClick {
                    button: MouseButton::Left,
                    ..
                }
            );
            if activate {
                toggle_main_visibility(tray.app_handle());
            }
        })
        .build(app)?;

    // Keep the handle alive. Dropping it removes the icon on some platforms.
    std::mem::forget(tray);
    Ok(())
}

#[cfg(desktop)]
fn reveal_main(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        window_guard::forget_hidden_snapshot(app);
    }
}

/// 托盘左键 / 全局快捷键：显示或隐藏主窗口（只 show/hide，不改位置尺寸、不碰最大化状态）。
#[cfg(desktop)]
fn toggle_main_visibility<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main") {
        match window.is_visible() {
            Ok(true) => window_guard::hide_main(app, MAIN_STATE_FLAGS),
            _ => {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
                window_guard::forget_hidden_snapshot(app);
            }
        }
    }
}
