//! Native file pickers, clipboard screenshot paste and media temp-cache helpers.
//!
//! All dialogs and clipboard reads run on short-lived background threads so the UI thread
//! is never blocked. Results are delivered back through the `NativeIoEvent` channel; the UI
//! pumps that channel in its frame loop and wakes the window when a new event arrives.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::Sender;
use std::time::{SystemTime, UNIX_EPOCH};

/// Maximum accepted image attachment size (10 MB).
pub const MAX_IMAGE_BYTES: u64 = 10 * 1024 * 1024;
/// Maximum accepted audio attachment size (25 MB).
pub const MAX_AUDIO_BYTES: u64 = 25 * 1024 * 1024;
/// Maximum accepted video attachment size (50 MB).
pub const MAX_VIDEO_BYTES: u64 = 50 * 1024 * 1024;
/// Maximum accepted clipboard PNG size (10 MB), matching chat image attachment limits.
pub const MAX_CLIPBOARD_PNG_BYTES: usize = 10 * 1024 * 1024;
/// Maximum accepted generic chat attachment size (all file types, 50 MiB).
pub const MAX_CHAT_ATTACHMENT_BYTES: u64 = 50 * 1024 * 1024;

/// High-level media category for an attachment.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaKind {
    Image,
    Audio,
    Video,
}

impl MediaKind {
    #[allow(dead_code)]
    pub fn as_str(self) -> &'static str {
        match self {
            MediaKind::Image => "image",
            MediaKind::Audio => "audio",
            MediaKind::Video => "video",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            MediaKind::Image => "图片",
            MediaKind::Audio => "音频",
            MediaKind::Video => "视频",
        }
    }

    pub fn max_bytes(self) -> u64 {
        match self {
            MediaKind::Image => MAX_IMAGE_BYTES,
            MediaKind::Audio => MAX_AUDIO_BYTES,
            MediaKind::Video => MAX_VIDEO_BYTES,
        }
    }
}

/// Validated media classification derived from a filename / MIME hint.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MediaSpec {
    pub mime_type: &'static str,
    pub media_kind: MediaKind,
    pub max_bytes: u64,
}

/// Events produced by background native I/O tasks.
pub enum NativeIoEvent {
    McpPathsSynced {
        manual: bool,
        report: crate::onboarding::McpPathSyncReport,
    },
    AttachmentFilePicked(PathBuf),
    ClipboardImageReady {
        filename: String,
        mime_type: String,
        bytes: Vec<u8>,
        thumbnail: cpui::Bitmap,
    },
    AttachmentThumbnailReady {
        local_id: u64,
        width: u32,
        height: u32,
        rgba: Vec<u8>,
    },
    AttachmentCached {
        project_id: String,
        attachment_id: String,
        path: PathBuf,
    },
    MediaTempOpened {
        attachment_id: String,
        path: PathBuf,
    },
    /// The document auto-save debounce timer fired for edit generation `u64`.
    DocsAutosaveDue(u64),
    /// A file chosen in the save-as dialog was written successfully.
    FileSaved { path: PathBuf },
    Error(String),
}

fn spawn_io_thread(
    name: &'static str,
    tx: Sender<NativeIoEvent>,
    task: impl FnOnce(Sender<NativeIoEvent>) + Send + 'static,
) {
    let error_tx = tx.clone();
    if let Err(error) = std::thread::Builder::new()
        .name(name.to_string())
        .spawn(move || task(tx))
    {
        let _ = error_tx.send(NativeIoEvent::Error(format!(
            "无法启动后台任务：{error}"
        )));
    }
}

/// Opens a native file picker for chat attachments (all file types, including
/// documents, archives, source files and extensionless files).
pub fn spawn_pick_attachment_file(tx: Sender<NativeIoEvent>) {
    spawn_io_thread("gteam-pick-attachment", tx, |tx| {
        // No extension filters: every OS file picker shows all files by default so
        // `.docx`, `.pdf`, `.py`, `.zip` and extensionless files are never hidden.
        let picked = rfd::FileDialog::new()
            .set_title("选择聊天附件")
            .pick_file();
        if let Some(path) = picked {
            let _ = tx.send(NativeIoEvent::AttachmentFilePicked(path));
        }
    });
}

/// Reads an image from the system clipboard, encodes it as PNG and reports the result.
///
/// When the clipboard holds no image and `report_missing` is `false`, no event is sent so that a
/// plain text paste is never interrupted with an error banner.
pub fn spawn_read_clipboard_image(tx: Sender<NativeIoEvent>, report_missing: bool) {
    spawn_io_thread("gteam-read-clipboard", tx, move |tx| {
        let event = match read_clipboard_image_payload() {
            Ok((filename, bytes, thumbnail)) => Some(NativeIoEvent::ClipboardImageReady {
                filename,
                mime_type: "image/png".to_string(),
                bytes,
                thumbnail,
            }),
            Err(ClipboardReadError::NoImage) => report_missing.then(|| {
                NativeIoEvent::Error("剪贴板中没有图片，请先截图或复制一张图片".to_string())
            }),
            Err(ClipboardReadError::Other(error)) => Some(NativeIoEvent::Error(error)),
        };
        if let Some(event) = event {
            let _ = tx.send(event);
        }
    });
}

/// Writes fetched image bytes into the temp cache off the UI thread so the lightbox can hand
/// the cached file to the system default application.
pub fn spawn_cache_attachment(
    dir: PathBuf,
    project_id: String,
    attachment_id: String,
    filename: String,
    bytes: Vec<u8>,
    tx: Sender<NativeIoEvent>,
) {
    spawn_io_thread("gteam-cache-attachment", tx, move |tx| {
        if let Ok(path) = write_media_to_dir(&dir, &attachment_id, &filename, &bytes) {
            let _ = tx.send(NativeIoEvent::AttachmentCached {
                project_id,
                attachment_id,
                path,
            });
        }
    });
}

/// Builds a thumbnail for a local image attachment entirely off the UI thread.
pub fn spawn_attachment_thumbnail(
    path: PathBuf,
    local_id: u64,
    tx: Sender<NativeIoEvent>,
) {
    spawn_io_thread("gteam-attachment-thumbnail", tx, move |tx| {
        let Ok(bytes) = std::fs::read(&path) else {
            return;
        };
        let Ok(pixels) = winc_preview::image::decode_bytes(&bytes) else {
            return;
        };
        let _ = tx.send(NativeIoEvent::AttachmentThumbnailReady {
            local_id,
            width: pixels.width,
            height: pixels.height,
            rgba: pixels.rgba,
        });
    });
}

/// Opens a native save-as dialog off the UI thread and writes `bytes` to the chosen path.
pub fn spawn_save_bytes_as(filename: String, bytes: Vec<u8>, tx: Sender<NativeIoEvent>) {
    spawn_io_thread("gteam-save-attachment", tx, move |tx| {
        write_with_save_dialog(&filename, &bytes, &tx);
    });
}

/// Encodes a decoded RGBA bitmap as PNG off the UI thread and saves it through a save-as dialog.
pub fn spawn_save_png_as(
    filename: String,
    width: u32,
    height: u32,
    rgba: Vec<u8>,
    tx: Sender<NativeIoEvent>,
) {
    spawn_io_thread("gteam-save-image", tx, move |tx| {
        match encode_rgba_to_png(width as usize, height as usize, &rgba) {
            Ok(bytes) => write_with_save_dialog(&filename, &bytes, &tx),
            Err(error) => {
                let _ = tx.send(NativeIoEvent::Error(format!("保存图片失败：{error}")));
            }
        }
    });
}

/// Copies an already-cached local file to a user-chosen path off the UI thread.
pub fn spawn_copy_file_as(source: PathBuf, filename: String, tx: Sender<NativeIoEvent>) {
    spawn_io_thread("gteam-save-cached", tx, move |tx| {
        match std::fs::read(&source) {
            Ok(bytes) => write_with_save_dialog(&filename, &bytes, &tx),
            Err(error) => {
                let _ = tx.send(NativeIoEvent::Error(format!("读取缓存文件失败：{error}")));
            }
        }
    });
}

fn write_with_save_dialog(filename: &str, bytes: &[u8], tx: &Sender<NativeIoEvent>) {
    let picked = rfd::FileDialog::new()
        .set_title("保存附件到本地")
        .set_file_name(filename)
        .save_file();
    if let Some(path) = picked {
        match std::fs::write(&path, bytes) {
            Ok(()) => {
                let _ = tx.send(NativeIoEvent::FileSaved { path });
            }
            Err(error) => {
                let _ = tx.send(NativeIoEvent::Error(format!("保存附件失败：{error}")));
            }
        }
    }
}

enum ClipboardReadError {
    NoImage,
    Other(String),
}

fn read_clipboard_image_payload(
) -> Result<(String, Vec<u8>, cpui::Bitmap), ClipboardReadError> {
    let image = arboard::Clipboard::new()
        .and_then(|mut clipboard| clipboard.get_image())
        .map_err(|error| match error {
            arboard::Error::ContentNotAvailable => ClipboardReadError::NoImage,
            other => ClipboardReadError::Other(format!(
                "无法读取剪贴板图片（剪贴板不可用或不包含图片）：{other}"
            )),
        })?;
    let png_bytes = encode_rgba_to_png(image.width, image.height, image.bytes.as_ref())
        .map_err(ClipboardReadError::Other)?;
    validate_clipboard_png_size(&png_bytes).map_err(ClipboardReadError::Other)?;
    let width = u32::try_from(image.width)
        .map_err(|_| ClipboardReadError::Other("剪贴板图片宽度超出范围".to_string()))?;
    let height = u32::try_from(image.height)
        .map_err(|_| ClipboardReadError::Other("剪贴板图片高度超出范围".to_string()))?;
    let thumbnail = cpui::Bitmap::from_rgba(width, height, image.bytes.into_owned())
        .ok_or_else(|| ClipboardReadError::Other("剪贴板图片数据无效".to_string()))?;
    let filename = clipboard_png_filename(SystemTime::now());
    Ok((filename, png_bytes, thumbnail))
}

/// Encodes raw RGBA pixels into PNG bytes.
pub fn encode_rgba_to_png(width: usize, height: usize, rgba: &[u8]) -> Result<Vec<u8>, String> {
    if width == 0 || height == 0 {
        return Err("图片尺寸无效（宽高必须大于 0）".into());
    }
    let expected = width
        .checked_mul(height)
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or_else(|| "图片尺寸过大".to_string())?;
    if rgba.len() != expected {
        return Err(format!(
            "RGBA 像素数据长度不匹配：期望 {expected} 字节，实际 {} 字节",
            rgba.len()
        ));
    }
    let width = u32::try_from(width).map_err(|_| "图片宽度超出范围".to_string())?;
    let height = u32::try_from(height).map_err(|_| "图片高度超出范围".to_string())?;

    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder
            .write_header()
            .map_err(|error| format!("PNG 编码失败：{error}"))?;
        writer
            .write_image_data(rgba)
            .map_err(|error| format!("PNG 写入失败：{error}"))?;
    }
    Ok(out)
}

/// Validates a clipboard PNG payload before uploading (non-empty and <= 10 MB).
pub fn validate_clipboard_png_size(bytes: &[u8]) -> Result<(), String> {
    if bytes.is_empty() {
        return Err("剪贴板截图为空".into());
    }
    if bytes.len() > MAX_CLIPBOARD_PNG_BYTES {
        return Err(format!(
            "剪贴板截图超过 10MB 限制（当前 {:.1}MB）",
            bytes.len() as f64 / (1024.0 * 1024.0)
        ));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Media validation (M2-0 contract)
// ---------------------------------------------------------------------------

/// Returns the normalized lowercase extension (without the dot) for `filename`.
fn file_extension_lower(filename: &str) -> Option<String> {
    let base = filename
        .rsplit(|ch| ch == '/' || ch == '\\')
        .next()
        .unwrap_or(filename);
    let (_, ext) = base.rsplit_once('.')?;
    let ext = ext.trim().to_ascii_lowercase();
    if ext.is_empty() || ext.len() > 16 || !ext.chars().all(|ch| ch.is_ascii_alphanumeric()) {
        return None;
    }
    Some(ext)
}

/// Validates a filename + optional MIME hint and maps it to the M2-0 media contract.
pub fn media_spec_for(filename: &str, mime_hint: Option<&str>) -> Result<MediaSpec, String> {
    let base = filename
        .rsplit(|ch| ch == '/' || ch == '\\')
        .next()
        .unwrap_or(filename)
        .trim();
    if base.is_empty() {
        return Err("文件名不能为空".into());
    }
    let Some(ext) = file_extension_lower(base) else {
        return Err("无法识别文件类型：仅支持图片 PNG/JPEG/WEBP/GIF、音频 MP3/WAV/OGG/M4A、视频 MP4/MOV/WEBM".into());
    };

    // Explicitly refuse active/credential-bearing formats with clear messages.
    match ext.as_str() {
        "svg" => {
            return Err("出于安全考虑，不支持 SVG 文件（仅支持 PNG/JPEG/WEBP/GIF 图片）".into());
        }
        "html" | "htm" | "xhtml" => {
            return Err("出于安全考虑，不支持 HTML 文件".into());
        }
        "xml" => {
            return Err("出于安全考虑，不支持 XML 文件".into());
        }
        "js" | "mjs" | "cjs" => {
            return Err("出于安全考虑，不支持 JavaScript 文件".into());
        }
        _ => {}
    }

    let hint = mime_hint
        .map(|mime| mime.split(';').next().unwrap_or("").trim().to_ascii_lowercase())
        .filter(|mime| !mime.is_empty());
    if let Some(hint) = hint.as_deref() {
        if !is_allowed_upload_mime(hint) {
            return Err(format!("不支持的 MIME 类型：{hint}"));
        }
    }

    let (mime_type, media_kind) = match ext.as_str() {
        "png" => ("image/png", MediaKind::Image),
        "jpg" | "jpeg" => ("image/jpeg", MediaKind::Image),
        "webp" => ("image/webp", MediaKind::Image),
        "gif" => ("image/gif", MediaKind::Image),
        "bmp" => ("image/bmp", MediaKind::Image),
        "mp3" => ("audio/mpeg", MediaKind::Audio),
        "wav" => ("audio/wav", MediaKind::Audio),
        "ogg" => ("audio/ogg", MediaKind::Audio),
        "m4a" => ("audio/mp4", MediaKind::Audio),
        "mp4" | "mov" => ("video/mp4", MediaKind::Video),
        "webm" => {
            if hint.as_deref() == Some("audio/webm") {
                ("audio/webm", MediaKind::Audio)
            } else {
                ("video/webm", MediaKind::Video)
            }
        }
        other => {
            return Err(format!(
                "不支持的附件类型：.{other}（仅支持图片 PNG/JPEG/WEBP/GIF、音频 MP3/WAV/OGG/M4A、视频 MP4/MOV/WEBM）"
            ));
        }
    };

    if let Some(hint) = hint.as_deref() {
        let compatible = match media_kind {
            MediaKind::Image => hint == mime_type,
            MediaKind::Audio => {
                hint.starts_with("audio/") && (hint == mime_type || ext == "webm")
            }
            MediaKind::Video => hint.starts_with("video/") && (hint == mime_type || ext == "webm"),
        };
        if !compatible {
            return Err(format!(
                "文件类型与 MIME 不匹配：.{ext} 应以 {mime_type} 上传，实际为 {hint}"
            ));
        }
    }

    Ok(MediaSpec {
        mime_type,
        media_kind,
        max_bytes: media_kind.max_bytes(),
    })
}

fn is_allowed_upload_mime(mime: &str) -> bool {
    matches!(
        mime,
        "image/png"
            | "image/jpeg"
            | "image/webp"
            | "image/gif"
            | "audio/mpeg"
            | "audio/wav"
            | "audio/ogg"
            | "audio/mp4"
            | "audio/webm"
            | "video/mp4"
            | "video/webm"
    )
}

/// Validates a media payload size against the M2-0 limits (image 10MB, audio 25MB, video 50MB).
pub fn validate_media_size(spec: &MediaSpec, size: u64) -> Result<(), String> {
    if size == 0 {
        return Err("文件内容为空".into());
    }
    if size > spec.max_bytes {
        let max_mb = spec.max_bytes / (1024 * 1024);
        return Err(format!(
            "{}大小超过 {max_mb}MB 限制（当前 {:.1}MB）",
            spec.media_kind.label(),
            size as f64 / (1024.0 * 1024.0)
        ));
    }
    Ok(())
}

/// Validates filename, optional MIME hint and payload size together.
#[allow(dead_code)]
pub fn validate_media_bytes(
    filename: &str,
    mime_hint: Option<&str>,
    size: u64,
) -> Result<MediaSpec, String> {
    let spec = media_spec_for(filename, mime_hint)?;
    validate_media_size(&spec, size)?;
    Ok(spec)
}

/// Validates a local attachment file path (images/audio/video) before upload.
#[allow(dead_code)]
pub fn validate_attachment_path(path: &Path) -> Result<(String, &'static str, u64), String> {
    let filename = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("")
        .to_string();
    if filename.trim().is_empty() || path.as_os_str().is_empty() {
        return Err("请输入附件文件路径".into());
    }
    let spec = media_spec_for(&filename, None)?;
    let metadata = std::fs::metadata(path).map_err(|error| format!("读取文件失败：{error}"))?;
    if !metadata.is_file() {
        return Err("附件必须是有效文件".into());
    }
    let size = metadata.len();
    validate_media_size(&spec, size)?;
    Ok((filename, spec.mime_type, size))
}

/// Classification for a general chat attachment (any file type, not just media).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatAttachmentSpec {
    pub mime_type: String,
    pub media_kind: Option<MediaKind>,
    pub max_bytes: u64,
}

/// Maps a filename extension to a conservative MIME type. Unknown extensions and
/// extensionless files fall back to `application/octet-stream`.
pub fn chat_attachment_mime(filename: &str, mime_hint: Option<&str>) -> String {
    let hint = mime_hint
        .map(|mime| mime.split(';').next().unwrap_or("").trim().to_ascii_lowercase())
        .filter(|mime| !mime.is_empty() && !mime.contains('\r') && !mime.contains('\n'));
    let ext = file_extension_lower(filename);
    let mapped = match ext.as_deref() {
        Some("png") => Some("image/png"),
        Some("jpg") | Some("jpeg") => Some("image/jpeg"),
        Some("webp") => Some("image/webp"),
        Some("gif") => Some("image/gif"),
        Some("bmp") => Some("image/bmp"),
        Some("mp3") => Some("audio/mpeg"),
        Some("wav") => Some("audio/wav"),
        Some("ogg") => Some("audio/ogg"),
        Some("m4a") => Some("audio/mp4"),
        Some("mp4") | Some("mov") => Some("video/mp4"),
        Some("webm") => Some("video/webm"),
        Some("pdf") => Some("application/pdf"),
        Some("doc") => Some("application/msword"),
        Some("docx") => Some("application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
        Some("xls") => Some("application/vnd.ms-excel"),
        Some("xlsx") => Some("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
        Some("ppt") => Some("application/vnd.ms-powerpoint"),
        Some("pptx") => Some("application/vnd.openxmlformats-officedocument.presentationml.presentation"),
        Some("txt") => Some("text/plain"),
        Some("md") | Some("markdown") => Some("text/markdown"),
        Some("csv") => Some("text/csv"),
        Some("json") => Some("application/json"),
        Some("zip") => Some("application/zip"),
        Some("gz") | Some("gzip") => Some("application/gzip"),
        Some("tar") => Some("application/x-tar"),
        Some("7z") => Some("application/x-7z-compressed"),
        Some("rar") => Some("application/vnd.rar"),
        Some("py") => Some("text/x-python"),
        Some("js") | Some("mjs") | Some("cjs") => Some("text/javascript"),
        Some("ts") | Some("tsx") => Some("text/typescript"),
        Some("rs") => Some("text/x-rust"),
        Some("html") | Some("htm") => Some("text/html"),
        Some("xml") => Some("application/xml"),
        Some("svg") => Some("image/svg+xml"),
        _ => None,
    };
    match hint {
        // Keep a caller-provided MIME hint (e.g. audio/webm) unless it is generic.
        Some(hint) if hint != "application/octet-stream" => hint,
        _ => mapped.unwrap_or("application/octet-stream").to_string(),
    }
}

/// Validates any chat attachment regardless of file type (images, documents, archives,
/// source code, extensionless files). Size limits still apply per media kind (image 10MB,
/// audio 25MB, video 50MB; every other file type 50MB).
pub fn validate_chat_attachment(
    filename: &str,
    mime_hint: Option<&str>,
    size: u64,
) -> Result<ChatAttachmentSpec, String> {
    let base = filename
        .rsplit(|ch| ch == '/' || ch == '\\')
        .next()
        .unwrap_or(filename)
        .trim();
    if base.is_empty() {
        return Err("文件名不能为空".into());
    }
    let mime_type = chat_attachment_mime(base, mime_hint);
    let ext = file_extension_lower(base);
    let media_kind = if matches!(
        mime_type.as_str(),
        "image/png" | "image/jpeg" | "image/webp" | "image/gif" | "image/bmp"
    ) {
        Some(MediaKind::Image)
    } else if mime_type.starts_with("audio/") {
        Some(MediaKind::Audio)
    } else if mime_type.starts_with("video/") {
        Some(MediaKind::Video)
    } else {
        match ext.as_deref() {
            Some("mp3") | Some("wav") | Some("ogg") | Some("m4a") => Some(MediaKind::Audio),
            Some("mp4") | Some("mov") | Some("webm") => Some(MediaKind::Video),
            _ => None,
        }
    };
    let max_bytes = media_kind
        .map(MediaKind::max_bytes)
        .unwrap_or(MAX_CHAT_ATTACHMENT_BYTES);
    if size == 0 {
        return Err("文件内容为空".into());
    }
    if size > max_bytes {
        let max_mb = max_bytes / (1024 * 1024);
        let label = media_kind.map(MediaKind::label).unwrap_or("附件");
        return Err(format!(
            "{label}大小超过 {max_mb}MB 限制（当前 {:.1}MB）",
            size as f64 / (1024.0 * 1024.0)
        ));
    }
    Ok(ChatAttachmentSpec {
        mime_type,
        media_kind,
        max_bytes,
    })
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (
        if month <= 2 { y + 1 } else { y },
        month,
        day,
    )
}

/// Builds a `clipboard-YYYYMMDD-HHMMSS.png` filename in Asia/Shanghai (UTC+8), falling back to
/// a monotonic counter when the system clock is before the Unix epoch.
pub fn clipboard_png_filename(now: SystemTime) -> String {
    static FALLBACK_COUNTER: AtomicU64 = AtomicU64::new(0);
    match now.duration_since(UNIX_EPOCH) {
        Ok(duration) => {
            let shanghai_seconds = duration.as_secs() as i64 + 8 * 3600;
            let day_number = shanghai_seconds.div_euclid(86400);
            let second_of_day = shanghai_seconds.rem_euclid(86400);
            let (year, month, day) = civil_from_days(day_number);
            let hour = second_of_day / 3600;
            let minute = (second_of_day % 3600) / 60;
            let second = second_of_day % 60;
            format!(
                "clipboard-{year:04}{month:02}{day:02}-{hour:02}{minute:02}{second:02}.png"
            )
        }
        Err(_) => {
            let sequence = FALLBACK_COUNTER.fetch_add(1, Ordering::Relaxed) + 1;
            format!("clipboard-fallback-{sequence:06}.png")
        }
    }
}

// ---------------------------------------------------------------------------
// Temp media cache
// ---------------------------------------------------------------------------

fn looks_like_jwt(value: &str) -> bool {
    let parts: Vec<&str> = value.split('.').collect();
    parts.len() >= 3
        && parts[0].starts_with("eyJ")
        && parts.iter().all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        })
}

/// Keeps a readable, strictly safe filename component: preserves Unicode/CJK characters while
/// stripping path separators, Windows reserved characters (`<>:"/\|?*`), control chars and
/// `..` traversal, plus JWT-like values. Never used to store credentials — only local
/// attachment ids/names.
fn sanitize_component(raw: &str, fallback: &str, max_len: usize) -> String {
    let base = raw.rsplit(|ch| ch == '/' || ch == '\\').next().unwrap_or(raw);
    let mut out: String = base
        .chars()
        .filter(|ch| !ch.is_control())
        .map(|ch| {
            if matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
                '_'
            } else {
                ch
            }
        })
        .collect();
    // Remove traversal sequences and leading/trailing dots so hidden files are never created.
    while out.contains("..") {
        out = out.replace("..", "_");
    }
    out = out.trim_matches('.').trim().to_string();
    if looks_like_jwt(&out) || out.contains("eyJ") && out.len() > 40 {
        out = fallback.to_string();
    }
    if out.len() > max_len {
        let ext = out
            .rsplit_once('.')
            .map(|(_, ext)| ext.to_string())
            .filter(|ext| !ext.is_empty() && ext.len() <= 12);
        out = match ext {
            Some(ext) => {
                let keep = max_len.saturating_sub(ext.len() + 1).max(1);
                let stem: String = out
                    .strip_suffix(&format!(".{ext}"))
                    .unwrap_or(&out)
                    .chars()
                    .take(keep)
                    .collect();
                format!("{stem}.{ext}")
            }
            None => out.chars().take(max_len).collect(),
        };
    }
    if out.is_empty() || out.chars().all(|ch| ch == '_' || ch == '.') {
        fallback.to_string()
    } else {
        out
    }
}

fn media_cache_file_name(attachment_id: &str, filename: &str) -> String {
    let safe_id = sanitize_component(attachment_id, "media", 64);
    let safe_name = sanitize_component(filename, "media.bin", 96);
    format!("{safe_id}_{safe_name}")
}

/// Deterministic cache path for an attachment under `dir`, matching [`MediaTempCache`].
pub fn cached_media_path(dir: &Path, attachment_id: &str, filename: &str) -> PathBuf {
    dir.join(media_cache_file_name(attachment_id, filename))
}

fn write_media_to_dir(
    dir: &Path,
    attachment_id: &str,
    filename: &str,
    bytes: &[u8],
) -> Result<PathBuf, String> {
    if bytes.is_empty() {
        return Err("下载的媒体内容为空".into());
    }
    std::fs::create_dir_all(dir).map_err(|error| format!("创建媒体缓存目录失败：{error}"))?;
    let path = cached_media_path(dir, attachment_id, filename);
    if path.parent() != Some(dir) {
        return Err("媒体缓存路径非法".into());
    }
    std::fs::write(&path, bytes).map_err(|error| format!("写入媒体缓存失败：{error}"))?;
    Ok(path)
}

/// App-owned temporary cache for downloaded audio/video attachments.
///
/// Files are written under `std::env::temp_dir()/gteam-media-<pid>` with strictly sanitized
/// filenames (`<safe_id>_<safe_name>`). No credentials or JWTs are ever written into paths.
#[derive(Debug, Clone)]
pub struct MediaTempCache {
    dir: PathBuf,
}

impl Default for MediaTempCache {
    fn default() -> Self {
        Self::new()
    }
}

impl MediaTempCache {
    pub fn new() -> Self {
        let dir = std::env::temp_dir().join(format!(
            "gteam-media-{}",
            std::process::id()
        ));
        Self { dir }
    }

    #[allow(dead_code)]
    pub fn with_dir(dir: PathBuf) -> Self {
        Self { dir }
    }

    #[allow(dead_code)]
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Deterministic path this attachment would occupy in the cache directory.
    pub fn cached_path(&self, attachment_id: &str, filename: &str) -> PathBuf {
        cached_media_path(&self.dir, attachment_id, filename)
    }

    /// Writes downloaded media bytes into the cache and returns the local file path.
    pub fn write_media(
        &self,
        attachment_id: &str,
        filename: &str,
        bytes: &[u8],
    ) -> Result<PathBuf, String> {
        write_media_to_dir(&self.dir, attachment_id, filename, bytes)
    }

    /// Removes the temp dir and all cached files. Safe to call repeatedly.
    pub fn cleanup(&self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

impl Drop for MediaTempCache {
    fn drop(&mut self) {
        self.cleanup();
    }
}

/// Opens a locally cached media file with the OS default player. Uses the `open` crate so
/// paths containing `&`, spaces or other shell metacharacters are passed safely without a shell.
pub fn open_media_file(path: &Path) -> Result<(), String> {
    if !path.is_file() {
        return Err("媒体缓存文件不存在".into());
    }
    open::that_detached(path).map_err(|error| format!("无法呼出系统打开程序：{error}"))
}

/// Opens any local file with the OS default application.
pub fn open_with_system(path: &Path) -> Result<(), String> {
    if !path.is_file() {
        return Err("文件不存在".into());
    }
    open::that_detached(path).map_err(|error| format!("无法呼出系统打开程序：{error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!(
            "gteam-cpui-native-{tag}-{}-{nanos}",
            std::process::id()
        ))
    }

    #[test]
    fn encode_rgba_to_png_round_trips_through_preview_decoder() {
        // 2x2 RGBA: red, green, blue, half-transparent white.
        let rgba = [
            255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 128,
        ];
        let png = encode_rgba_to_png(2, 2, &rgba).unwrap();
        assert!(png.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]));
        validate_clipboard_png_size(&png).unwrap();

        let bitmap = crate::preview::decode_image_bitmap(&png).unwrap();
        assert_eq!(bitmap.size(), (2, 2));
        assert_eq!(bitmap.rgba(), &rgba);
    }

    #[test]
    fn encode_rgba_to_png_rejects_invalid_dimensions_and_lengths() {
        assert!(encode_rgba_to_png(0, 1, &[]).is_err());
        assert!(encode_rgba_to_png(1, 0, &[]).is_err());
        assert!(encode_rgba_to_png(2, 2, &[0; 4]).is_err());
    }

    #[test]
    fn oversized_or_empty_clipboard_png_is_rejected() {
        assert!(validate_clipboard_png_size(&[]).is_err());
        assert!(validate_clipboard_png_size(&vec![0u8; MAX_CLIPBOARD_PNG_BYTES]).is_ok());
        let oversized = vec![0u8; MAX_CLIPBOARD_PNG_BYTES + 1];
        assert!(validate_clipboard_png_size(&oversized).is_err());
    }

    #[test]
    fn clipboard_filename_uses_shanghai_time_and_monotonic_fallback() {
        // 2026-12-23T09:30:00Z is 2026-12-23 17:30:00 in UTC+8.
        let now = UNIX_EPOCH + Duration::from_secs(1_798_018_200);
        assert_eq!(clipboard_png_filename(now), "clipboard-20261223-173000.png");
        // Rollover into the next day in UTC+8.
        let later = UNIX_EPOCH + Duration::from_secs(1_798_018_200 + 6 * 3600 + 30 * 60);
        assert_eq!(
            clipboard_png_filename(later),
            "clipboard-20261224-000000.png"
        );
        // Clock before the epoch uses the monotonic fallback.
        let fallback = clipboard_png_filename(UNIX_EPOCH - Duration::from_secs(1));
        assert!(fallback.starts_with("clipboard-fallback-"));
        assert!(fallback.ends_with(".png"));
    }

    #[test]
    fn media_spec_maps_m2_contract_mimes_and_limits() {
        let cases = [
            ("a.png", "image/png", MediaKind::Image, MAX_IMAGE_BYTES),
            ("a.JPG", "image/jpeg", MediaKind::Image, MAX_IMAGE_BYTES),
            ("a.jpeg", "image/jpeg", MediaKind::Image, MAX_IMAGE_BYTES),
            ("a.webp", "image/webp", MediaKind::Image, MAX_IMAGE_BYTES),
            ("a.gif", "image/gif", MediaKind::Image, MAX_IMAGE_BYTES),
            ("a.mp3", "audio/mpeg", MediaKind::Audio, MAX_AUDIO_BYTES),
            ("a.wav", "audio/wav", MediaKind::Audio, MAX_AUDIO_BYTES),
            ("a.ogg", "audio/ogg", MediaKind::Audio, MAX_AUDIO_BYTES),
            ("a.m4a", "audio/mp4", MediaKind::Audio, MAX_AUDIO_BYTES),
            ("a.mp4", "video/mp4", MediaKind::Video, MAX_VIDEO_BYTES),
            ("a.mov", "video/mp4", MediaKind::Video, MAX_VIDEO_BYTES),
            ("a.webm", "video/webm", MediaKind::Video, MAX_VIDEO_BYTES),
        ];
        for (name, mime, kind, max) in cases {
            let spec = media_spec_for(name, None).unwrap();
            assert_eq!(spec.mime_type, mime, "{name}");
            assert_eq!(spec.media_kind, kind, "{name}");
            assert_eq!(spec.max_bytes, max, "{name}");
        }
        let audio_webm = media_spec_for("voice.webm", Some("audio/webm")).unwrap();
        assert_eq!(audio_webm.mime_type, "audio/webm");
        assert_eq!(audio_webm.media_kind, MediaKind::Audio);
        assert_eq!(audio_webm.max_bytes, MAX_AUDIO_BYTES);
    }

    #[test]
    fn media_validation_enforces_per_kind_size_limits() {
        let image = media_spec_for("shot.png", None).unwrap();
        assert!(validate_media_size(&image, MAX_IMAGE_BYTES).is_ok());
        assert!(validate_media_size(&image, MAX_IMAGE_BYTES + 1).is_err());

        let audio = media_spec_for("song.mp3", None).unwrap();
        assert!(validate_media_size(&audio, MAX_AUDIO_BYTES).is_ok());
        let audio_err = validate_media_size(&audio, MAX_AUDIO_BYTES + 1).unwrap_err();
        assert!(audio_err.contains("25MB"), "{audio_err}");

        let video = media_spec_for("clip.mp4", None).unwrap();
        assert!(validate_media_size(&video, MAX_VIDEO_BYTES).is_ok());
        let video_err = validate_media_size(&video, MAX_VIDEO_BYTES + 1).unwrap_err();
        assert!(video_err.contains("50MB"), "{video_err}");

        assert!(validate_media_bytes("empty.png", None, 0).is_err());
    }

    #[test]
    fn media_validation_rejects_active_formats_and_unknown_extensions() {
        for name in [
            "vector.svg",
            "page.html",
            "page.htm",
            "data.xml",
            "script.js",
            "module.mjs",
            "notes.txt",
            "archive.zip",
            "noext",
        ] {
            assert!(media_spec_for(name, None).is_err(), "{name} should be rejected");
        }
        assert!(media_spec_for("a.png", Some("image/svg+xml")).is_err());
        assert!(media_spec_for("a.png", Some("application/octet-stream")).is_err());
        assert!(media_spec_for("a.png", Some("audio/mpeg")).is_err());
    }

    #[test]
    fn media_temp_cache_writes_sanitized_files_and_cleans_up() {
        let dir = temp_dir("cache");
        let cache = MediaTempCache::with_dir(dir.clone());
        let path = cache
            .write_media("att-1", "clip.mp3", b"audio-bytes")
            .unwrap();
        assert!(path.exists());
        assert_eq!(path.parent(), Some(dir.as_path()));
        let name = path.file_name().unwrap().to_string_lossy();
        assert_eq!(name, "att-1_clip.mp3");
        assert_eq!(std::fs::read(&path).unwrap(), b"audio-bytes");
        assert!(!path.to_string_lossy().contains("eyJ"));
        assert!(!path.to_string_lossy().contains("token"));

        cache.cleanup();
        assert!(!dir.exists());
        // Cleanup is idempotent.
        cache.cleanup();
    }

    #[test]
    fn media_temp_cache_sanitizes_traversal_and_jwt_like_names() {
        let dir = temp_dir("sanitize");
        let cache = MediaTempCache::with_dir(dir.clone());
        let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop";
        let path = cache
            .write_media("../../evil", &format!("../{jwt}"), b"x")
            .unwrap();
        assert_eq!(path.parent(), Some(dir.as_path()));
        let name = path.file_name().unwrap().to_string_lossy();
        assert!(!name.contains(".."));
        assert!(!name.contains('/'));
        assert!(!name.contains('\\'));
        assert!(!name.contains(jwt));
        assert!(!path.to_string_lossy().contains(jwt));
        cache.cleanup();
        assert!(!dir.exists());
    }

    #[test]
    fn sanitize_component_preserves_unicode_and_strips_windows_reserved_chars() {
        assert_eq!(
            sanitize_component("会议纪要-2026年.md", "fallback", 96),
            "会议纪要-2026年.md"
        );
        assert_eq!(
            sanitize_component("日本語ファイル.txt", "fallback", 96),
            "日本語ファイル.txt"
        );
        // Windows reserved characters are replaced, path separators are never kept.
        assert_eq!(
            sanitize_component("a<b>c:d\"e|f?g*h.txt", "fallback", 96),
            "a_b_c_d_e_f_g_h.txt"
        );
        let stripped = sanitize_component("../../etc/passwd", "fallback", 96);
        assert!(!stripped.contains(".."));
        assert!(!stripped.contains('/'));
        assert!(!stripped.contains('\\'));
        // Control characters are dropped.
        assert_eq!(
            sanitize_component("a\u{0000}b\nc\u{001f}d.txt", "fallback", 96),
            "abcd.txt"
        );
        // Empty/only-dots input falls back.
        assert_eq!(sanitize_component("...", "fallback", 96), "fallback");
    }

    #[test]
    fn media_temp_cache_uses_gteam_media_prefix() {
        let cache = MediaTempCache::new();
        let name = cache
            .dir()
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        assert!(name.starts_with("gteam-media-"), "unexpected cache dir {name}");
        assert!(!name.contains("gteam-cpui-"));
    }

    #[test]
    fn open_media_file_rejects_missing_files() {
        let missing = temp_dir("missing").join("nope.mp3");
        assert!(open_media_file(&missing).is_err());
    }

    #[test]
    fn chat_attachment_validation_supports_all_file_types_and_mime_fallback() {
        for (name, expected_mime, expected_kind) in [
            ("shot.png", "image/png", Some(MediaKind::Image)),
            ("song.mp3", "audio/mpeg", Some(MediaKind::Audio)),
            ("clip.mp4", "video/mp4", Some(MediaKind::Video)),
            ("report.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", None),
            ("slides.pdf", "application/pdf", None),
            ("script.py", "text/x-python", None),
            ("archive.zip", "application/zip", None),
            ("README", "application/octet-stream", None),
            ("unknown.weird", "application/octet-stream", None),
        ] {
            let spec = validate_chat_attachment(name, None, 128).unwrap();
            assert_eq!(spec.mime_type, expected_mime, "{name}");
            assert_eq!(spec.media_kind, expected_kind, "{name}");
        }
        assert_eq!(
            chat_attachment_mime("README", Some("text/plain")),
            "text/plain"
        );
        assert_eq!(
            chat_attachment_mime("shot.png", Some("application/octet-stream")),
            "image/png"
        );
        assert_eq!(
            chat_attachment_mime("voice.webm", Some("audio/webm")),
            "audio/webm"
        );
        assert!(validate_chat_attachment("empty.docx", None, 0).is_err());
        assert!(validate_chat_attachment("huge.png", None, MAX_IMAGE_BYTES + 1).is_err());
        assert!(validate_chat_attachment("huge.docx", None, MAX_CHAT_ATTACHMENT_BYTES + 1).is_err());
        assert!(validate_chat_attachment("ok.docx", None, MAX_CHAT_ATTACHMENT_BYTES).is_ok());
        assert!(validate_chat_attachment("   ", None, 1).is_err());
    }
}
