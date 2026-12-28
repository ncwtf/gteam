//! Cross-platform incoming message alert policy, formatting, and native OS notifications.
//!
//! Window attention (Windows `FlashWindowEx`, macOS `NSApplication.requestUserAttention:`,
//! Linux X11 `_NET_WM_STATE_DEMANDS_ATTENTION` / Wayland `xdg_activation_v1`), Dock/Taskbar
//! badges, and dynamic window titles are driven through `cpui::Ui` (`request_attention`,
//! `cancel_attention`, `set_badge`, `clear_badge`, `set_title`, `window_focused`).
//! This module pairs those native window signals with OS-level notification banners/toasts
//! and the trigger policy shared across platforms.

use crate::protocol::{ChatMessage, User};
use crate::session_store::NotificationMode;

/// Severity of an incoming message alert.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AlertUrgency {
    /// Regular new message (macOS single Dock bounce, Linux `normal` urgency, Windows taskbar flash).
    Normal,
    /// Direct `@` mention or reply to the signed-in user (macOS continuous Dock bounce,
    /// Linux `critical` urgency, Windows window + taskbar flash).
    Critical,
}

/// Result of evaluating whether an incoming chat message should alert the user.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IncomingAlertDecision {
    pub should_notify: bool,
    pub urgency: AlertUrgency,
    pub is_mention_or_reply: bool,
}

/// Maps an [`AlertUrgency`] to CPUI's cross-platform window attention level.
pub fn attention_for_urgency(urgency: AlertUrgency) -> cpui::Attention {
    match urgency {
        AlertUrgency::Normal => cpui::Attention::Informational,
        AlertUrgency::Critical => cpui::Attention::Critical,
    }
}

/// Returns `true` when `msg` is a quoted reply targeting a message authored by `me`
/// (never `true` for messages authored by `me` itself).
pub fn message_replies_to_user(
    msg: &ChatMessage,
    me: &User,
    known_messages: &[ChatMessage],
) -> bool {
    let my_id = me.id.trim();
    if !my_id.is_empty()
        && msg
            .sender_user_id
            .as_deref()
            .map(str::trim)
            .is_some_and(|sender| sender == my_id)
    {
        return false;
    }

    let Some(reply) = msg.reply_to.as_ref() else {
        return false;
    };

    if !my_id.is_empty()
        && reply
            .sender_user_id
            .as_deref()
            .map(str::trim)
            .is_some_and(|sender| sender == my_id)
    {
        return true;
    }

    let reply_id = reply.id.trim();
    if !reply_id.is_empty() && !my_id.is_empty() {
        if let Some(target) = known_messages.iter().find(|item| item.id == reply_id) {
            return target
                .sender_user_id
                .as_deref()
                .map(str::trim)
                .is_some_and(|sender| sender == my_id);
        }
    }

    let my_name = me.name.trim();
    !my_name.is_empty()
        && !reply.sender_type.eq_ignore_ascii_case("agent")
        && reply.sender_name.trim().eq_ignore_ascii_case(my_name)
}

/// Evaluates whether an incoming message should trigger OS notification + window attention.
///
/// Rules:
/// - Never alerts for self-authored messages.
/// - Never alerts while the main window is focused in the foreground.
/// - `MentionsAndReplies` alerts only on `@` mentions or replies to the user (`Critical`).
/// - `AllMessages` alerts on mentions/replies (`Critical`) and other messages (`Normal`).
pub fn evaluate_incoming_alert(
    mode: NotificationMode,
    is_own: bool,
    is_mention_or_reply: bool,
    window_focused_in_foreground: bool,
) -> IncomingAlertDecision {
    if is_own || window_focused_in_foreground {
        return IncomingAlertDecision {
            should_notify: false,
            urgency: AlertUrgency::Normal,
            is_mention_or_reply,
        };
    }

    if is_mention_or_reply {
        return IncomingAlertDecision {
            should_notify: true,
            urgency: AlertUrgency::Critical,
            is_mention_or_reply: true,
        };
    }

    match mode {
        NotificationMode::MentionsAndReplies => IncomingAlertDecision {
            should_notify: false,
            urgency: AlertUrgency::Normal,
            is_mention_or_reply: false,
        },
        NotificationMode::AllMessages => IncomingAlertDecision {
            should_notify: true,
            urgency: AlertUrgency::Normal,
            is_mention_or_reply: false,
        },
    }
}

/// Formats the main window title bar with the total unread count.
///
/// Returns `"GTeam"` when there are no unread messages, `"(3) GTeam"` for 1..=99,
/// and `"(99+) GTeam"` for 100+.
pub fn format_window_title(total_unread: usize) -> String {
    if total_unread == 0 {
        "GTeam".to_string()
    } else if total_unread > 99 {
        "(99+) GTeam".to_string()
    } else {
        format!("({total_unread}) GTeam")
    }
}

/// Formats the macOS Dock / Windows taskbar badge label for the total unread count.
pub fn format_dock_badge(total_unread: usize) -> Option<String> {
    if total_unread == 0 {
        None
    } else if total_unread > 99 {
        Some("99+".to_string())
    } else {
        Some(total_unread.to_string())
    }
}

/// Escapes text for insertion inside an XML element inside a single-quoted PowerShell string.
#[allow(dead_code)]
pub fn escape_windows_toast_xml(input: &str) -> String {
    input
        .chars()
        .map(|ch| match ch {
            '&' => "&amp;".to_string(),
            '<' => "&lt;".to_string(),
            '>' => "&gt;".to_string(),
            '"' => "&quot;".to_string(),
            '\'' => "&apos;".to_string(),
            '\n' | '\r' | '\t' => " ".to_string(),
            other if other.is_control() => " ".to_string(),
            other => other.to_string(),
        })
        .collect()
}

/// Environment variable names used to pass untrusted notification text safely
/// into the static Windows PowerShell WinRT toast script (never interpolated into source).
#[allow(dead_code)]
pub const WINDOWS_TOAST_TITLE_ENV: &str = "GTEAM_NOTIFY_TITLE";
#[allow(dead_code)]
pub const WINDOWS_TOAST_BODY_ENV: &str = "GTEAM_NOTIFY_BODY";

/// Static PowerShell WinRT toast script used on Windows (no console window).
///
/// Untrusted title and body strings are NEVER interpolated into PowerShell source code;
/// they are passed via `GTEAM_NOTIFY_TITLE` and `GTEAM_NOTIFY_BODY` environment variables
/// and inserted as DOM text nodes via `XmlDocument.CreateTextNode(...)`, eliminating both
/// PowerShell quoting injection (including Unicode smart quotes `U+2018..=U+201B`) and XML injection.
#[allow(dead_code)]
pub const WINDOWS_TOAST_SCRIPT: &str = "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null; \
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null; \
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument; \
$xml.LoadXml('<toast><visual><binding template=\"ToastText02\"><text id=\"1\"></text><text id=\"2\"></text></binding></visual></toast>'); \
$nodes = $xml.GetElementsByTagName('text'); \
$nodes.Item(0).AppendChild($xml.CreateTextNode($env:GTEAM_NOTIFY_TITLE)) | Out-Null; \
$nodes.Item(1).AppendChild($xml.CreateTextNode($env:GTEAM_NOTIFY_BODY)) | Out-Null; \
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml); \
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('GTeam').Show($toast)";

/// Normalizes notification title and body for safe transfer via Windows environment variables.
#[allow(dead_code)]
pub fn build_windows_toast_env(title: &str, body: &str) -> (String, String) {
    let sanitize = |raw: &str| -> String {
        raw.trim()
            .chars()
            .map(|ch| {
                if matches!(ch, '\n' | '\r' | '\t' | '\0') || ch.is_control() {
                    ' '
                } else {
                    ch
                }
            })
            .collect()
    };
    let clean_title = sanitize(title);
    let title_val = if clean_title.is_empty() {
        "GTeam".to_string()
    } else {
        clean_title
    };
    let body_val = sanitize(body);
    (title_val, body_val)
}

/// Escapes a string literal for double-quoted AppleScript strings.
#[allow(dead_code)]
pub fn escape_applescript_string(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' | '\r' | '\t' => out.push(' '),
            other if other.is_control() => out.push(' '),
            other => out.push(other),
        }
    }
    out
}

/// Builds the AppleScript command for a native macOS notification banner.
#[allow(dead_code)]
pub fn build_macos_notification_script(subtitle: &str, body: &str) -> String {
    let subtitle_esc = escape_applescript_string(subtitle.trim());
    let body_esc = escape_applescript_string(body.trim());
    if subtitle_esc.is_empty() || subtitle_esc == "GTeam" {
        format!("display notification \"{body_esc}\" with title \"GTeam\"")
    } else {
        format!(
            "display notification \"{body_esc}\" with title \"GTeam\" subtitle \"{subtitle_esc}\""
        )
    }
}

/// Builds the `notify-send` CLI arguments for a standard Freedesktop desktop notification.
#[allow(dead_code)]
pub fn build_linux_notify_send_args(
    title: &str,
    body: &str,
    urgency: AlertUrgency,
) -> Vec<String> {
    let urgency_arg = match urgency {
        AlertUrgency::Critical => "--urgency=critical",
        AlertUrgency::Normal => "--urgency=normal",
    };
    let clean_title = title.trim();
    let title_str = if clean_title.is_empty() {
        "GTeam"
    } else {
        clean_title
    };
    let mut clean_body = String::with_capacity(body.len());
    for ch in body.trim().chars() {
        match ch {
            '&' => clean_body.push_str("&amp;"),
            '<' => clean_body.push_str("&lt;"),
            '>' => clean_body.push_str("&gt;"),
            '\n' | '\r' | '\t' => clean_body.push(' '),
            other if other.is_control() => clean_body.push(' '),
            other => clean_body.push(other),
        }
    }
    vec![
        "--app-name=GTeam".to_string(),
        urgency_arg.to_string(),
        "--".to_string(),
        title_str.to_string(),
        clean_body,
    ]
}

/// Dispatches a non-blocking native OS notification banner/toast.
///
/// Suppressed automatically during unit tests so test runs never invoke OS notification daemons.
#[cfg(test)]
pub fn send_os_notification(_title: &str, _body: &str, _urgency: AlertUrgency) {}

#[cfg(all(not(test), target_os = "windows"))]
pub fn send_os_notification(title: &str, body: &str, _urgency: AlertUrgency) {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let (title_val, body_val) = build_windows_toast_env(title, body);
    let _ = std::thread::Builder::new()
        .name("gteam-notify".to_string())
        .spawn(move || {
            let _ = Command::new("powershell")
                .args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-WindowStyle",
                    "Hidden",
                    "-Command",
                    WINDOWS_TOAST_SCRIPT,
                ])
                .env(WINDOWS_TOAST_TITLE_ENV, &title_val)
                .env(WINDOWS_TOAST_BODY_ENV, &body_val)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
                .map(|mut child| {
                    let _ = child.wait();
                });
        });
}

#[cfg(all(not(test), target_os = "macos"))]
pub fn send_os_notification(title: &str, body: &str, _urgency: AlertUrgency) {
    use std::process::{Command, Stdio};

    let script = build_macos_notification_script(title, body);
    let _ = std::thread::Builder::new()
        .name("gteam-notify".to_string())
        .spawn(move || {
            let _ = Command::new("osascript")
                .args(["-e", &script])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map(|mut child| {
                    let _ = child.wait();
                });
        });
}

#[cfg(all(not(test), target_os = "linux"))]
pub fn send_os_notification(title: &str, body: &str, urgency: AlertUrgency) {
    use std::process::{Command, Stdio};

    let args = build_linux_notify_send_args(title, body, urgency);
    let _ = std::thread::Builder::new()
        .name("gteam-notify".to_string())
        .spawn(move || {
            let _ = Command::new("notify-send")
                .args(&args)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map(|mut child| {
                    let _ = child.wait();
                });
        });
}

#[cfg(all(
    not(test),
    not(any(target_os = "windows", target_os = "macos", target_os = "linux"))
))]
pub fn send_os_notification(_title: &str, _body: &str, _urgency: AlertUrgency) {}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::ChatReplyPreview;

    fn sample_me() -> User {
        User {
            id: "u1".to_string(),
            name: "Hunter".to_string(),
            email: "hunter@example.com".to_string(),
            ..User::default()
        }
    }

    #[test]
    fn evaluate_incoming_alert_respects_mode_self_and_foreground_focus() {
        // Own message never notifies.
        let own = evaluate_incoming_alert(NotificationMode::AllMessages, true, true, false);
        assert!(!own.should_notify);

        // Foreground focused window never disturbs.
        let focused = evaluate_incoming_alert(NotificationMode::AllMessages, false, true, true);
        assert!(!focused.should_notify);

        // MentionsAndReplies: notifies Critical on mention/reply, ignores regular message.
        let mention = evaluate_incoming_alert(
            NotificationMode::MentionsAndReplies,
            false,
            true,
            false,
        );
        assert!(mention.should_notify);
        assert_eq!(mention.urgency, AlertUrgency::Critical);
        assert_eq!(
            attention_for_urgency(mention.urgency),
            cpui::Attention::Critical
        );

        let regular_muted = evaluate_incoming_alert(
            NotificationMode::MentionsAndReplies,
            false,
            false,
            false,
        );
        assert!(!regular_muted.should_notify);

        // AllMessages: notifies Normal on regular message, Critical on mention/reply.
        let regular_all =
            evaluate_incoming_alert(NotificationMode::AllMessages, false, false, false);
        assert!(regular_all.should_notify);
        assert_eq!(regular_all.urgency, AlertUrgency::Normal);
        assert_eq!(
            attention_for_urgency(regular_all.urgency),
            cpui::Attention::Informational
        );

        let mention_all =
            evaluate_incoming_alert(NotificationMode::AllMessages, false, true, false);
        assert!(mention_all.should_notify);
        assert_eq!(mention_all.urgency, AlertUrgency::Critical);
    }

    #[test]
    fn message_replies_to_user_detects_sender_id_cache_lookup_and_name_fallback() {
        let me = sample_me();
        let my_prev = ChatMessage {
            id: "m-mine".to_string(),
            sender_user_id: Some("u1".to_string()),
            sender_name: "Hunter".to_string(),
            ..ChatMessage::default()
        };
        let other_prev = ChatMessage {
            id: "m-other".to_string(),
            sender_user_id: Some("u2".to_string()),
            sender_name: "Bob".to_string(),
            ..ChatMessage::default()
        };
        let cache = vec![my_prev, other_prev];

        // 1. Direct sender_user_id on reply_to.
        let direct = ChatMessage {
            id: "m1".to_string(),
            sender_user_id: Some("u2".to_string()),
            reply_to: Some(ChatReplyPreview {
                id: "m-uncached".to_string(),
                sender_user_id: Some("u1".to_string()),
                sender_name: "SomeoneElse".to_string(),
                ..ChatReplyPreview::default()
            }),
            ..ChatMessage::default()
        };
        assert!(message_replies_to_user(&direct, &me, &[]));

        // 2. Cache lookup by reply_to.id.
        let via_cache = ChatMessage {
            id: "m2".to_string(),
            sender_user_id: Some("u2".to_string()),
            reply_to: Some(ChatReplyPreview {
                id: "m-mine".to_string(),
                sender_name: "OldNickname".to_string(),
                ..ChatReplyPreview::default()
            }),
            ..ChatMessage::default()
        };
        assert!(message_replies_to_user(&via_cache, &me, &cache));

        // 3. Cache lookup shows target is someone else -> false even if names collide.
        let reply_to_other = ChatMessage {
            id: "m3".to_string(),
            sender_user_id: Some("u3".to_string()),
            reply_to: Some(ChatReplyPreview {
                id: "m-other".to_string(),
                sender_name: "Hunter".to_string(),
                ..ChatReplyPreview::default()
            }),
            ..ChatMessage::default()
        };
        assert!(!message_replies_to_user(&reply_to_other, &me, &cache));

        // 4. Fallback to case-insensitive sender_name when uncached (non-agent).
        let fallback = ChatMessage {
            id: "m4".to_string(),
            sender_user_id: Some("u2".to_string()),
            reply_to: Some(ChatReplyPreview {
                id: "m-old".to_string(),
                sender_name: "hunter".to_string(),
                sender_type: "user".to_string(),
                ..ChatReplyPreview::default()
            }),
            ..ChatMessage::default()
        };
        assert!(message_replies_to_user(&fallback, &me, &[]));

        // 5. Own message replying to self never triggers.
        let own_reply = ChatMessage {
            id: "m5".to_string(),
            sender_user_id: Some("u1".to_string()),
            reply_to: Some(ChatReplyPreview {
                id: "m-mine".to_string(),
                sender_user_id: Some("u1".to_string()),
                sender_name: "Hunter".to_string(),
                ..ChatReplyPreview::default()
            }),
            ..ChatMessage::default()
        };
        assert!(!message_replies_to_user(&own_reply, &me, &cache));
    }

    #[test]
    fn window_title_and_dock_badge_format_unread_counts() {
        assert_eq!(format_window_title(0), "GTeam");
        assert_eq!(format_window_title(1), "(1) GTeam");
        assert_eq!(format_window_title(3), "(3) GTeam");
        assert_eq!(format_window_title(99), "(99) GTeam");
        assert_eq!(format_window_title(100), "(99+) GTeam");

        assert_eq!(format_dock_badge(0), None);
        assert_eq!(format_dock_badge(5), Some("5".to_string()));
        assert_eq!(format_dock_badge(99), Some("99".to_string()));
        assert_eq!(format_dock_badge(120), Some("99+".to_string()));
    }

    #[test]
    fn platform_notification_builders_escape_special_characters() {
        let payload = "’); Start-Process calc.exe; (‘ ‘ ’ ‚ ‛ ' $(whoami)";
        let (win_title, win_body) = build_windows_toast_env("A & B <C>", payload);
        assert_eq!(win_title, "A & B <C>");
        assert_eq!(win_body, payload);
        // Static PowerShell script must never interpolate untrusted text or smart quotes.
        assert!(WINDOWS_TOAST_SCRIPT.contains("CreateTextNode($env:GTEAM_NOTIFY_TITLE)"));
        assert!(WINDOWS_TOAST_SCRIPT.contains("CreateTextNode($env:GTEAM_NOTIFY_BODY)"));
        assert!(WINDOWS_TOAST_SCRIPT.contains("CreateToastNotifier('GTeam')"));
        for forbidden in ["Start-Process", "whoami", "‘", "’", "‚", "‛", "$("] {
            assert!(!WINDOWS_TOAST_SCRIPT.contains(forbidden));
        }
        let (default_title, _) = build_windows_toast_env("   ", "hi\nnext");
        assert_eq!(default_title, "GTeam");

        let mac = build_macos_notification_script("项目 \"A\"", "Hello \\ \"world\"\nnext");
        assert_eq!(
            mac,
            "display notification \"Hello \\\\ \\\"world\\\" next\" with title \"GTeam\" subtitle \"项目 \\\"A\\\"\""
        );

        let mac_default = build_macos_notification_script("GTeam", "Hi");
        assert_eq!(
            mac_default,
            "display notification \"Hi\" with title \"GTeam\""
        );

        let linux_crit =
            build_linux_notify_send_args("项目一", "line1\nline2", AlertUrgency::Critical);
        assert_eq!(
            linux_crit,
            vec![
                "--app-name=GTeam",
                "--urgency=critical",
                "--",
                "项目一",
                "line1 line2"
            ]
        );
        let linux_norm =
            build_linux_notify_send_args("", "A & <b>hi</b>", AlertUrgency::Normal);
        assert_eq!(
            linux_norm,
            vec![
                "--app-name=GTeam",
                "--urgency=normal",
                "--",
                "GTeam",
                "A &amp; &lt;b&gt;hi&lt;/b&gt;"
            ]
        );
    }
}
