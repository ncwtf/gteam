//! Pure UX helpers for Project Docs path formatting, move/drag validation,
//! wide-screen chat layout, long-message collapse, Markdown table sizing,
//! and acceptance-list filtering/counts.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};

use crate::protocol::{PersonalBotTask, ProjectDocument, ProjectFolder};

/// Separator used when formatting human-readable document/folder paths.
pub const PATH_SEPARATOR: &str = " / ";

/// Max width of the centered conversation column in wide windows.
pub const CHAT_COLUMN_MAX_WIDTH: f32 = 920.0;

/// Drag distance threshold (logical pixels) before a pointer press in the
/// document tree becomes an active drag operation.
pub const DOCS_DRAG_THRESHOLD_PX: f32 = 6.0;

/// Line threshold above which a chat message is collapsed by default.
pub const LONG_MESSAGE_LINE_THRESHOLD: usize = 14;

/// Character threshold above which a chat message is collapsed by default.
pub const LONG_MESSAGE_CHAR_THRESHOLD: usize = 650;

/// Default collapsed preview limits for long chat messages.
pub const COLLAPSED_PREVIEW_MAX_LINES: usize = 10;
pub const COLLAPSED_PREVIEW_MAX_CHARS: usize = 460;

/// Persisted chat typography scale.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChatFontSize {
    Small,
    #[default]
    Standard,
    Large,
}

impl ChatFontSize {
    pub const ALL: [ChatFontSize; 3] = [
        ChatFontSize::Small,
        ChatFontSize::Standard,
        ChatFontSize::Large,
    ];

    pub fn from_setting(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "small" | "sm" => Self::Small,
            "large" | "lg" => Self::Large,
            _ => Self::Standard,
        }
    }

    pub fn as_setting(self) -> &'static str {
        match self {
            Self::Small => "small",
            Self::Standard => "standard",
            Self::Large => "large",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Small => "小",
            Self::Standard => "标准",
            Self::Large => "大",
        }
    }

    pub fn body_px(self) -> f32 {
        match self {
            Self::Small => 13.0,
            Self::Standard => 14.5,
            Self::Large => 16.5,
        }
    }

    pub fn code_px(self) -> f32 {
        match self {
            Self::Small => 11.5,
            Self::Standard => 12.5,
            Self::Large => 14.0,
        }
    }

    pub fn heading_px(self, level: u8) -> f32 {
        let delta = match level {
            1 => 3.5,
            2 => 2.0,
            _ => 0.8,
        };
        self.body_px() + delta
    }
}

/// Computes the centered conversation column width for a given scroll viewport width.
pub fn chat_column_width(viewport_width: f32) -> f32 {
    if !viewport_width.is_finite() || viewport_width <= 0.0 {
        return CHAT_COLUMN_MAX_WIDTH;
    }
    viewport_width.min(CHAT_COLUMN_MAX_WIDTH).max(320.0)
}

/// Computes max message bubble width proportionally to the conversation column width.
/// Wide enough (~78%) so long Bot replies aren't cramped into a narrow column.
pub fn chat_bubble_max_width(column_width: f32) -> f32 {
    if !column_width.is_finite() || column_width <= 0.0 {
        return 640.0;
    }
    let ratio_width = column_width * 0.78;
    ratio_width.clamp(260.0, 740.0).min((column_width - 48.0).max(220.0))
}

/// Returns whether a chat message exceeds the long-message collapse threshold.
pub fn is_long_chat_message(content: &str) -> bool {
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return false;
    }
    trimmed.lines().count() > LONG_MESSAGE_LINE_THRESHOLD
        || trimmed.chars().count() > LONG_MESSAGE_CHAR_THRESHOLD
}

/// Builds a compact preview for a collapsed long chat message, preserving clean
/// UTF-8 boundaries and avoiding mid-fence truncation artefacts.
pub fn collapsed_message_preview(content: &str, max_lines: usize, max_chars: usize) -> String {
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let max_lines = max_lines.max(1);
    let max_chars = max_chars.max(32);

    let mut out = String::new();
    let mut chars_used = 0usize;
    let mut truncated = false;
    let mut open_fence = false;

    for (idx, line) in trimmed.lines().enumerate() {
        if idx >= max_lines {
            truncated = true;
            break;
        }
        let line_chars = line.chars().count();
        let extra_newline = usize::from(idx > 0);
        if chars_used + extra_newline + line_chars > max_chars {
            if idx > 0 {
                out.push('\n');
                chars_used += 1;
            }
            let remaining = max_chars.saturating_sub(chars_used);
            if remaining > 0 {
                let slice: String = line.chars().take(remaining).collect();
                if slice.trim_start().starts_with("```") {
                    open_fence = !open_fence;
                }
                out.push_str(slice.trim_end());
            }
            truncated = true;
            break;
        }
        if idx > 0 {
            out.push('\n');
            chars_used += 1;
        }
        if line.trim_start().starts_with("```") {
            open_fence = !open_fence;
        }
        out.push_str(line);
        chars_used += line_chars;
    }

    if open_fence {
        out.push_str("\n```");
    }
    if truncated {
        out.push_str("\n…");
    }
    out
}

/// Returns the parent folder id if a folder is nested inside another folder.
pub fn folder_parent_folder_id(folder: &ProjectFolder) -> Option<&str> {
    if folder.parent_type.as_deref() == Some("folder") {
        folder
            .parent_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
    } else {
        None
    }
}

/// Returns the parent folder id if a document is placed inside a folder.
pub fn document_parent_folder_id(doc: &ProjectDocument) -> Option<&str> {
    if doc.parent_type.as_deref() == Some("folder") {
        doc.parent_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
    } else {
        None
    }
}

/// Resolves the ordered list of folder names from top-most ancestor down to `folder_id`.
pub fn folder_ancestor_names(folder_id: &str, folders: &[ProjectFolder]) -> Vec<String> {
    let mut chain = Vec::new();
    let mut visited = HashSet::new();
    let mut cursor = Some(folder_id.trim());

    while let Some(id) = cursor {
        if id.is_empty() || !visited.insert(id.to_string()) {
            break;
        }
        let Some(folder) = folders.iter().find(|f| f.id == id) else {
            break;
        };
        let name = folder.name.trim();
        chain.push(if name.is_empty() {
            "未命名目录".to_string()
        } else {
            name.to_string()
        });
        cursor = folder_parent_folder_id(folder);
    }
    chain.reverse();
    chain
}

/// Formats a folder path relative to the project (e.g. `项目名 / 目录A / 目录B`),
/// or `项目根目录` when `folder_id` is `None`.
pub fn format_target_dir_label(
    project_name: &str,
    folder_id: Option<&str>,
    folders: &[ProjectFolder],
) -> String {
    let Some(fid) = folder_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return "项目根目录".to_string();
    };
    let chain = folder_ancestor_names(fid, folders);
    if chain.is_empty() {
        return "项目根目录".to_string();
    }
    let project = project_name.trim();
    if project.is_empty() {
        chain.join(PATH_SEPARATOR)
    } else {
        format!("{project}{PATH_SEPARATOR}{}", chain.join(PATH_SEPARATOR))
    }
}

/// Formats a shareable full document path including project name, nested folders, and title.
/// Example: `GTeam项目 / 问题反馈 / GTeam 体验反馈（2026-12-28）`
/// Root document example: `GTeam项目 / README.md`
pub fn format_document_full_path(
    project_name: &str,
    doc: &ProjectDocument,
    folders: &[ProjectFolder],
) -> String {
    let mut parts: Vec<String> = Vec::new();
    let project = project_name.trim();
    if !project.is_empty() {
        parts.push(project.to_string());
    }
    if let Some(fid) = document_parent_folder_id(doc) {
        parts.extend(folder_ancestor_names(fid, folders));
    }
    let title = doc.title.trim();
    parts.push(if title.is_empty() {
        "未命名文档".to_string()
    } else {
        title.to_string()
    });
    parts.join(PATH_SEPARATOR)
}

/// Item being moved via drag-and-drop or the 「移动到…」 dialog.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DocMoveItem {
    Document {
        id: String,
        title: String,
        current_parent_folder: Option<String>,
    },
    Folder {
        id: String,
        name: String,
        current_parent_folder: Option<String>,
    },
}

impl DocMoveItem {
    pub fn from_document(doc: &ProjectDocument, display_title: String) -> Self {
        Self::Document {
            id: doc.id.clone(),
            title: display_title,
            current_parent_folder: document_parent_folder_id(doc).map(str::to_string),
        }
    }

    pub fn from_folder(folder: &ProjectFolder) -> Self {
        Self::Folder {
            id: folder.id.clone(),
            name: folder.name.trim().to_string(),
            current_parent_folder: folder_parent_folder_id(folder).map(str::to_string),
        }
    }

    pub fn display_name(&self) -> &str {
        match self {
            Self::Document { title, .. } => title,
            Self::Folder { name, .. } => name,
        }
    }

    pub fn current_parent(&self) -> Option<&str> {
        match self {
            Self::Document {
                current_parent_folder,
                ..
            }
            | Self::Folder {
                current_parent_folder,
                ..
            } => current_parent_folder.as_deref(),
        }
    }

    pub fn is_folder(&self) -> bool {
        matches!(self, Self::Folder { .. })
    }
}

/// Validation result for moving a document or folder to a target folder (or root `None`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MoveValidation {
    Valid,
    NoOp,
    InvalidCycle,
}

/// Returns `true` if `candidate_target_id` is `folder_id` itself or any descendant of `folder_id`.
pub fn folder_is_self_or_descendant(
    folder_id: &str,
    candidate_target_id: &str,
    folders: &[ProjectFolder],
) -> bool {
    let source = folder_id.trim();
    let target = candidate_target_id.trim();
    if source.is_empty() || target.is_empty() {
        return false;
    }
    if source == target {
        return true;
    }
    let mut visited = HashSet::new();
    let mut cursor = Some(target);
    while let Some(id) = cursor {
        if !visited.insert(id.to_string()) {
            break;
        }
        let Some(folder) = folders.iter().find(|f| f.id == id) else {
            break;
        };
        if let Some(parent) = folder_parent_folder_id(folder) {
            if parent == source {
                return true;
            }
            cursor = Some(parent);
        } else {
            break;
        }
    }
    false
}

/// Validates whether `item` can be moved to `target_folder_id` (`None` = project root).
pub fn validate_move(
    item: &DocMoveItem,
    target_folder_id: Option<&str>,
    folders: &[ProjectFolder],
) -> MoveValidation {
    let normalized_target = target_folder_id.map(str::trim).filter(|s| !s.is_empty());
    let current = item
        .current_parent()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if let DocMoveItem::Folder { id, .. } = item {
        if let Some(target_id) = normalized_target {
            if folder_is_self_or_descendant(id, target_id, folders) {
                return MoveValidation::InvalidCycle;
            }
        }
    }

    if current == normalized_target {
        return MoveValidation::NoOp;
    }

    MoveValidation::Valid
}

/// Returns valid target folders for the 「移动到…」 picker: `(folder_id, display_path)`.
/// Excludes self and descendants when moving a folder.
pub fn eligible_move_target_folders(
    item: &DocMoveItem,
    folders: &[ProjectFolder],
) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = folders
        .iter()
        .filter(|folder| {
            if let DocMoveItem::Folder { id, .. } = item {
                !folder_is_self_or_descendant(id, &folder.id, folders)
            } else {
                true
            }
        })
        .map(|folder| {
            let path = folder_ancestor_names(&folder.id, folders).join(PATH_SEPARATOR);
            (folder.id.clone(), path)
        })
        .collect();
    out.sort_by(|a, b| a.1.to_lowercase().cmp(&b.1.to_lowercase()));
    out
}

/// Estimates display width of a text string in logical pixels for table/code layout.
pub fn estimate_text_width_px(text: &str, ascii_px: f32, cjk_px: f32) -> f32 {
    text.chars()
        .map(|ch| if ch.is_ascii() { ascii_px } else { cjk_px })
        .sum()
}

/// Computes content-based column widths for a Markdown table, clamped to `[88.0, 320.0]`.
pub fn estimate_markdown_table_column_widths(rows: &[Vec<String>]) -> Vec<f32> {
    let col_count = rows.iter().map(Vec::len).max().unwrap_or(0);
    if col_count == 0 {
        return Vec::new();
    }
    let mut widths = vec![88.0f32; col_count];
    for row in rows {
        for (idx, cell) in row.iter().enumerate() {
            let est = estimate_text_width_px(cell.trim(), 7.8, 14.0) + 26.0;
            widths[idx] = widths[idx].max(est).clamp(88.0, 320.0);
        }
    }
    widths
}

/// Project scope toggle for 「待我拍板 / 产出」.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum AcceptanceProjectScope {
    #[default]
    AllProjects,
    CurrentProject,
}

/// Filters personal bot tasks by the selected acceptance project scope.
pub fn filter_tasks_by_project_scope<'a>(
    tasks: &'a [PersonalBotTask],
    scope: AcceptanceProjectScope,
    current_project_id: Option<&str>,
) -> Vec<&'a PersonalBotTask> {
    match scope {
        AcceptanceProjectScope::AllProjects => tasks.iter().collect(),
        AcceptanceProjectScope::CurrentProject => {
            let Some(pid) = current_project_id.map(str::trim).filter(|s| !s.is_empty()) else {
                return Vec::new();
            };
            tasks
                .iter()
                .filter(|task| task.project_id.trim() == pid)
                .collect()
        }
    }
}


/// Cooldown before a focus/open refresh of the project-docs window may run again.
pub const DOCS_FOCUS_REFRESH_COOLDOWN_MS: u64 = 2_500;
/// Fallback poll interval while the project-docs window stays open.
pub const DOCS_FALLBACK_POLL_MS: u64 = 30_000;

/// True when enough time has passed since the last docs refresh to revalidate on focus/open.
pub fn should_refresh_docs_on_focus(now_ms: u64, last_refresh_ms: u64, cooldown_ms: u64) -> bool {
    last_refresh_ms == 0 || now_ms.saturating_sub(last_refresh_ms) >= cooldown_ms
}

/// True when the fallback poll should refresh an open docs window.
pub fn should_poll_docs(now_ms: u64, last_refresh_ms: u64, interval_ms: u64) -> bool {
    last_refresh_ms != 0 && now_ms.saturating_sub(last_refresh_ms) >= interval_ms
}

/// How a remote document update should affect the currently displayed document.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemoteDocApply {
    /// Not the open document, or the remote body is identical.
    Ignore,
    /// Open document has no unsaved edits: replace the displayed body.
    ApplyInPlace,
    /// Open document has unsaved edits: keep local text and show the conflict banner.
    ShowConflictBanner,
    /// Body is missing or truncated (or a binary file): fetch the latest content.
    Refetch,
}

/// Decides how to handle a remote update for the open document.
pub fn decide_remote_document_update(
    is_open: bool,
    dirty: bool,
    is_file: bool,
    content_truncated: bool,
    remote_content: &str,
    local_content: &str,
) -> RemoteDocApply {
    if !is_open {
        return RemoteDocApply::Ignore;
    }
    if is_file || content_truncated {
        return if dirty {
            RemoteDocApply::ShowConflictBanner
        } else {
            RemoteDocApply::Refetch
        };
    }
    if remote_content == local_content {
        return RemoteDocApply::Ignore;
    }
    if dirty {
        RemoteDocApply::ShowConflictBanner
    } else {
        RemoteDocApply::ApplyInPlace
    }
}

/// A background content response must not clobber unsaved local edits.
pub fn background_content_should_apply(dirty: bool, force_reload: bool) -> bool {
    force_reload || !dirty
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_folder(id: &str, name: &str, parent_id: Option<&str>) -> ProjectFolder {
        ProjectFolder {
            id: id.into(),
            project_id: "p1".into(),
            name: name.into(),
            parent_type: Some(if parent_id.is_some() { "folder" } else { "project" }.into()),
            parent_id: parent_id.map(str::to_string),
            stage: None,
            owner_id: None,
        }
    }

    fn mk_doc(id: &str, title: &str, parent_folder: Option<&str>) -> ProjectDocument {
        ProjectDocument {
            id: id.into(),
            project_id: "p1".into(),
            title: title.into(),
            parent_type: parent_folder.map(|_| "folder".to_string()),
            parent_id: parent_folder.map(str::to_string),
            ..ProjectDocument::default()
        }
    }

    fn mk_task(id: &str, project_id: &str) -> PersonalBotTask {
        PersonalBotTask {
            id: id.into(),
            project_id: project_id.into(),
            ..PersonalBotTask::default()
        }
    }

    #[test]
    fn format_document_full_path_covers_root_single_and_nested_folders() {
        let folders = vec![
            mk_folder("f1", "问题反馈", None),
            mk_folder("f2", "2026-12", Some("f1")),
            mk_folder("f3", "客户端", Some("f2")),
        ];

        let root_doc = mk_doc("d1", "README.md", None);
        assert_eq!(
            format_document_full_path("GTeam项目", &root_doc, &folders),
            "GTeam项目 / README.md"
        );

        let single_doc = mk_doc("d2", "GTeam 体验反馈（2026-12-28）", Some("f1"));
        assert_eq!(
            format_document_full_path("GTeam项目", &single_doc, &folders),
            "GTeam项目 / 问题反馈 / GTeam 体验反馈（2026-12-28）"
        );

        let nested_doc = mk_doc("d3", "UI评审记录", Some("f3"));
        assert_eq!(
            format_document_full_path("GTeam项目", &nested_doc, &folders),
            "GTeam项目 / 问题反馈 / 2026-12 / 客户端 / UI评审记录"
        );
    }

    #[test]
    fn format_target_dir_label_handles_root_and_nested() {
        let folders = vec![
            mk_folder("f1", "问题反馈", None),
            mk_folder("f2", "2026-12", Some("f1")),
        ];
        assert_eq!(format_target_dir_label("GTeam项目", None, &folders), "项目根目录");
        assert_eq!(
            format_target_dir_label("GTeam项目", Some("f2"), &folders),
            "GTeam项目 / 问题反馈 / 2026-12"
        );
    }

    #[test]
    fn folder_cycle_detection_and_move_validation() {
        let folders = vec![
            mk_folder("f1", "根目录A", None),
            mk_folder("f2", "子目录B", Some("f1")),
            mk_folder("f3", "孙目录C", Some("f2")),
            mk_folder("f4", "平级目录D", None),
        ];

        assert!(folder_is_self_or_descendant("f1", "f1", &folders));
        assert!(folder_is_self_or_descendant("f1", "f2", &folders));
        assert!(folder_is_self_or_descendant("f1", "f3", &folders));
        assert!(!folder_is_self_or_descendant("f1", "f4", &folders));
        assert!(!folder_is_self_or_descendant("f3", "f1", &folders));

        let move_f1 = DocMoveItem::from_folder(&folders[0]);
        assert_eq!(validate_move(&move_f1, Some("f1"), &folders), MoveValidation::InvalidCycle);
        assert_eq!(validate_move(&move_f1, Some("f3"), &folders), MoveValidation::InvalidCycle);
        assert_eq!(validate_move(&move_f1, None, &folders), MoveValidation::NoOp);
        assert_eq!(validate_move(&move_f1, Some("f4"), &folders), MoveValidation::Valid);

        let move_f2 = DocMoveItem::from_folder(&folders[1]);
        assert_eq!(validate_move(&move_f2, None, &folders), MoveValidation::Valid);
        assert_eq!(validate_move(&move_f2, Some("f1"), &folders), MoveValidation::NoOp);
        assert_eq!(validate_move(&move_f2, Some("f3"), &folders), MoveValidation::InvalidCycle);

        let eligible = eligible_move_target_folders(&move_f1, &folders);
        assert_eq!(eligible, vec![("f4".to_string(), "平级目录D".to_string())]);

        let doc = mk_doc("d1", "测试文档", Some("f2"));
        let move_doc = DocMoveItem::from_document(&doc, "测试文档".into());
        assert_eq!(validate_move(&move_doc, Some("f2"), &folders), MoveValidation::NoOp);
        assert_eq!(validate_move(&move_doc, None, &folders), MoveValidation::Valid);
        assert_eq!(validate_move(&move_doc, Some("f4"), &folders), MoveValidation::Valid);
    }

    #[test]
    fn long_message_collapse_and_wide_layout_helpers() {
        let short = "这是一条短消息";
        assert!(!is_long_chat_message(short));

        let many_lines = (1..=20)
            .map(|i| format!("第 {i} 行内容"))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(is_long_chat_message(&many_lines));
        let preview = collapsed_message_preview(&many_lines, 10, 460);
        assert!(preview.ends_with("…"));
        assert!(preview.lines().count() <= 12);

        let long_code = format!("```rust\n{}\n```", "let x = 1;\n".repeat(25));
        assert!(is_long_chat_message(&long_code));
        let code_preview = collapsed_message_preview(&long_code, 8, 200);
        // Should close unclosed fence cleanly
        assert!(code_preview.matches("```").count() >= 2);

        assert_eq!(chat_column_width(1440.0), CHAT_COLUMN_MAX_WIDTH);
        assert_eq!(chat_column_width(700.0), 700.0);
        assert!(chat_bubble_max_width(920.0) >= 700.0);
    }

    #[test]
    fn table_column_widths_expand_with_content_and_clamp() {
        let rows = vec![
            vec!["编号".into(), "详细说明内容非常非常长的描述文本用于测试上限截断".repeat(3)],
            vec!["1".into(), "短".into()],
        ];
        let widths = estimate_markdown_table_column_widths(&rows);
        assert_eq!(widths.len(), 2);
        assert_eq!(widths[0], 88.0);
        assert_eq!(widths[1], 320.0);
    }

    #[test]
    fn project_scope_filtering_works() {
        let tasks = vec![mk_task("t1", "p1"), mk_task("t2", "p2"), mk_task("t3", "p1")];
        assert_eq!(
            filter_tasks_by_project_scope(&tasks, AcceptanceProjectScope::AllProjects, Some("p1"))
                .len(),
            3
        );
        assert_eq!(
            filter_tasks_by_project_scope(
                &tasks,
                AcceptanceProjectScope::CurrentProject,
                Some("p1")
            )
            .len(),
            2
        );
        assert_eq!(
            filter_tasks_by_project_scope(&tasks, AcceptanceProjectScope::CurrentProject, None)
                .len(),
            0
        );
    }

    #[test]
    fn remote_update_applies_when_clean_and_banners_when_dirty() {
        assert_eq!(
            decide_remote_document_update(true, false, false, false, "new", "old"),
            RemoteDocApply::ApplyInPlace
        );
        assert_eq!(
            decide_remote_document_update(true, true, false, false, "new", "old"),
            RemoteDocApply::ShowConflictBanner
        );
        assert_eq!(
            decide_remote_document_update(true, false, false, false, "same", "same"),
            RemoteDocApply::Ignore
        );
        assert_eq!(
            decide_remote_document_update(false, false, false, false, "new", "old"),
            RemoteDocApply::Ignore
        );
        assert_eq!(
            decide_remote_document_update(true, false, false, true, "", "old"),
            RemoteDocApply::Refetch
        );
        assert_eq!(
            decide_remote_document_update(true, true, false, true, "", "old"),
            RemoteDocApply::ShowConflictBanner
        );
        assert!(background_content_should_apply(false, false));
        assert!(!background_content_should_apply(true, false));
        assert!(background_content_should_apply(true, true));
    }

    #[test]
    fn focus_refresh_throttle_and_fallback_poll() {
        assert!(should_refresh_docs_on_focus(10_000, 0, DOCS_FOCUS_REFRESH_COOLDOWN_MS));
        assert!(!should_refresh_docs_on_focus(11_000, 10_000, DOCS_FOCUS_REFRESH_COOLDOWN_MS));
        assert!(should_refresh_docs_on_focus(12_500, 10_000, DOCS_FOCUS_REFRESH_COOLDOWN_MS));
        assert!(!should_poll_docs(20_000, 0, DOCS_FALLBACK_POLL_MS));
        assert!(!should_poll_docs(30_000, 10_000, DOCS_FALLBACK_POLL_MS));
        assert!(should_poll_docs(40_000, 10_000, DOCS_FALLBACK_POLL_MS));
    }
}
