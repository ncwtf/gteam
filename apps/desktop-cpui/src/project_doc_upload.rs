//! Project docs manual upload (「项目文档」 window: 「上传文件」 / drag-and-drop).
//!
//! Mirrors the legacy desktop client (`apps/desktop/src/lib/libraryFiles.ts`):
//! - `<= 100MB`: `POST /api/documents/upload` (multipart, field `file`)
//! - `> 100MB`: `POST /api/documents/upload-sessions`, `PUT .../chunks/:index`, `POST .../complete`
//! - `> 1024MB`: rejected locally

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Deserialize;
use serde_json::json;

use crate::client::{ClientEvent, ClientShared, EventSink};
use crate::protocol::{ProjectDocument, ProjectFolder};

/// Single-request upload limit (server `MAX_UPLOAD_BYTES`).
pub(crate) const PROJECT_DOC_SINGLE_UPLOAD_MAX_BYTES: u64 = 100 * 1024 * 1024;
/// Chunked upload session limit (server `MAX_UPLOAD_SESSION_BYTES`, 1 GiB).
pub(crate) const PROJECT_DOC_SESSION_UPLOAD_MAX_BYTES: u64 = 1024 * 1024 * 1024;
const PROJECT_DOC_CHUNK_ATTEMPTS: usize = 3;
/// Upper bound on files collected from dropped folders.
const PROJECT_DOC_UPLOAD_MAX_FILES: usize = 2000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ProjectDocUploadRoute {
    Single,
    Session,
}

/// Decides how a file of `size` bytes is uploaded, or returns a Chinese rejection message.
pub(crate) fn project_doc_upload_route(
    file_name: &str,
    size: u64,
) -> Result<ProjectDocUploadRoute, String> {
    let label = if file_name.trim().is_empty() {
        "未命名文件"
    } else {
        file_name
    };
    if size > PROJECT_DOC_SESSION_UPLOAD_MAX_BYTES {
        return Err(format!("{label}：文件超过大小限制（最大 1024MB）"));
    }
    if size > PROJECT_DOC_SINGLE_UPLOAD_MAX_BYTES {
        Ok(ProjectDocUploadRoute::Session)
    } else {
        Ok(ProjectDocUploadRoute::Single)
    }
}

/// Parent form fields for an upload target. `None` means the project root, which the
/// legacy client sends as `parentType=project`.
pub(crate) fn project_doc_upload_parent_fields(
    folder_id: Option<&str>,
) -> Vec<(&'static str, String)> {
    match folder_id.map(str::trim).filter(|id| !id.is_empty()) {
        Some(id) => vec![
            ("parentType", "folder".to_string()),
            ("parentId", id.to_string()),
        ],
        None => vec![("parentType", "project".to_string())],
    }
}

/// Best-effort MIME type from a file extension for library uploads.
pub(crate) fn project_doc_mime_for_name(file_name: &str) -> &'static str {
    let ext = file_name
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "md" | "markdown" => "text/markdown",
        "txt" | "log" => "text/plain",
        "csv" => "text/csv",
        "json" => "application/json",
        "xml" => "application/xml",
        "html" | "htm" => "text/html",
        "css" => "text/css",
        "js" | "mjs" => "text/javascript",
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" => "application/vnd.ms-excel",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "ppt" => "application/vnd.ms-powerpoint",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "zip" => "application/zip",
        "7z" => "application/x-7z-compressed",
        "gz" | "tgz" => "application/gzip",
        "tar" => "application/x-tar",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "mp4" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        _ => "application/octet-stream",
    }
}

/// One local file to upload, plus the folder names (relative to the upload target)
/// that must exist above it when a directory was dropped.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ProjectDocUploadItem {
    pub path: PathBuf,
    pub relative_dirs: Vec<String>,
}

fn entry_label(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| path.display().to_string())
}

fn walk_upload_path(
    path: &Path,
    relative_dirs: &mut Vec<String>,
    items: &mut Vec<ProjectDocUploadItem>,
    notes: &mut Vec<String>,
    depth: usize,
) {
    let label = entry_label(path);
    let metadata = match std::fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(error) => {
            notes.push(format!("{label}：读取失败（{error}）"));
            return;
        }
    };
    if metadata.is_file() {
        items.push(ProjectDocUploadItem {
            path: path.to_path_buf(),
            relative_dirs: relative_dirs.clone(),
        });
        return;
    }
    if !metadata.is_dir() {
        notes.push(format!("{label}：不是可上传的文件"));
        return;
    }
    if depth > 32 {
        notes.push(format!("{label}：文件夹层级过深，已跳过"));
        return;
    }
    let entries = match std::fs::read_dir(path) {
        Ok(entries) => entries,
        Err(error) => {
            notes.push(format!("{label}：无法读取文件夹（{error}）"));
            return;
        }
    };
    let mut children: Vec<PathBuf> = entries
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .collect();
    children.sort();
    let before = items.len();
    relative_dirs.push(label.clone());
    for child in children {
        if items.len() >= PROJECT_DOC_UPLOAD_MAX_FILES {
            notes.push(format!(
                "文件数量超过 {PROJECT_DOC_UPLOAD_MAX_FILES} 个，其余已跳过"
            ));
            break;
        }
        // Do not follow symlinked directories (avoid cycles).
        let symlinked_dir = std::fs::symlink_metadata(&child)
            .map(|meta| meta.file_type().is_symlink())
            .unwrap_or(false)
            && child.is_dir();
        if symlinked_dir {
            continue;
        }
        walk_upload_path(&child, relative_dirs, items, notes, depth + 1);
    }
    relative_dirs.pop();
    if items.len() == before {
        notes.push(format!("文件夹「{label}」中没有可上传的文件"));
    }
}

/// Expands picked/dropped paths into files. Dropped directories are walked recursively and
/// their structure is preserved through `relative_dirs`. Returns notes for skipped entries.
pub(crate) fn expand_project_doc_upload_paths(
    paths: &[PathBuf],
) -> (Vec<ProjectDocUploadItem>, Vec<String>) {
    let mut items = Vec::new();
    let mut notes = Vec::new();
    for path in paths {
        walk_upload_path(path, &mut Vec::new(), &mut items, &mut notes, 0);
    }
    (items, notes)
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadSessionView {
    #[serde(default)]
    session_id: String,
    #[serde(default)]
    status: String,
    #[serde(default)]
    chunk_size: u64,
    #[serde(default)]
    chunk_count: u64,
    #[serde(default)]
    received_indexes: Vec<u64>,
}

fn upload_http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(30 * 60))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

/// Uploads one large file through the chunked upload session endpoints.
#[allow(clippy::too_many_arguments)]
async fn upload_project_doc_session(
    http: &reqwest::Client,
    shared: &ClientShared,
    state: &crate::client::AuthState,
    project_id: &str,
    folder_id: Option<&str>,
    path: &Path,
    file_name: &str,
    mime: &str,
    size: u64,
    progress: &(dyn Fn(u64) + Send + Sync),
) -> Result<ProjectDocument, String> {
    let auth = &shared.auth;
    let mut body = json!({
        "projectId": project_id,
        "fileName": file_name,
        "mimeType": mime,
        "size": size,
    });
    for (key, value) in project_doc_upload_parent_fields(folder_id) {
        body[key] = json!(value);
    }
    let create_url = crate::client::api_url(&state.server_url, "/api/documents/upload-sessions");
    let response = http
        .post(&create_url)
        .bearer_auth(&state.token)
        .json(&body)
        .send()
        .await
        .map_err(|error| format!("创建上传会话失败：{error}"))?;
    let (status, text) =
        crate::client::upload_response_text(response, auth, "创建上传会话失败").await?;
    let mut session = crate::client::decode_envelope::<UploadSessionView>(status, &text)
        .map_err(|error| format!("创建上传会话失败：{error}"))?;
    if session.session_id.trim().is_empty() || session.chunk_size == 0 {
        return Err("上传会话无效".into());
    }
    let session_path = format!(
        "/api/documents/upload-sessions/{}",
        crate::client::percent_encode_segment(&session.session_id)
    );

    if let Err(error) = upload_project_doc_session_chunks(
        http,
        shared,
        state,
        &session_path,
        path,
        size,
        &mut session,
        progress,
    )
    .await
    {
        // Best effort: release the unfinished session on the server.
        let _ = http
            .delete(crate::client::api_url(&state.server_url, &session_path))
            .bearer_auth(&state.token)
            .send()
            .await;
        return Err(error);
    }

    let complete_url = crate::client::api_url(
        &state.server_url,
        &format!("{session_path}/complete"),
    );
    let response = http
        .post(&complete_url)
        .bearer_auth(&state.token)
        .send()
        .await
        .map_err(|error| format!("完成上传失败：{error}"))?;
    let (status, text) = crate::client::upload_response_text(response, auth, "完成上传失败").await?;
    let document = crate::client::decode_envelope::<ProjectDocument>(status, &text)
        .map_err(|error| format!("完成上传失败：{error}"))?;
    progress(size);
    Ok(document)
}

#[allow(clippy::too_many_arguments)]
async fn upload_project_doc_session_chunks(
    http: &reqwest::Client,
    shared: &ClientShared,
    state: &crate::client::AuthState,
    session_path: &str,
    path: &Path,
    size: u64,
    session: &mut UploadSessionView,
    progress: &(dyn Fn(u64) + Send + Sync),
) -> Result<(), String> {
    use tokio::io::{AsyncReadExt, AsyncSeekExt};

    let auth = &shared.auth;
    if session.status == "completed" {
        return Ok(());
    }
    let mut file = tokio::fs::File::open(path)
        .await
        .map_err(|error| format!("读取文件失败：{error}"))?;
    let chunk_size = session.chunk_size;
    let chunk_count = if session.chunk_count > 0 {
        session.chunk_count
    } else {
        size.div_ceil(chunk_size)
    };
    for index in 0..chunk_count {
        if session.received_indexes.contains(&index) {
            continue;
        }
        let start = index * chunk_size;
        let end = (start + chunk_size).min(size);
        if end <= start {
            break;
        }
        let mut buffer = vec![0u8; (end - start) as usize];
        file.seek(std::io::SeekFrom::Start(start))
            .await
            .map_err(|error| format!("读取文件失败：{error}"))?;
        file.read_exact(&mut buffer)
            .await
            .map_err(|error| format!("读取文件失败：{error}"))?;
        let chunk_url = crate::client::api_url(
            &state.server_url,
            &format!("{session_path}/chunks/{index}"),
        );
        let mut last_error = String::from("上传分片失败");
        let mut sent = false;
        for _ in 0..PROJECT_DOC_CHUNK_ATTEMPTS {
            match http
                .put(&chunk_url)
                .bearer_auth(&state.token)
                .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
                .body(buffer.clone())
                .send()
                .await
            {
                Ok(response) => {
                    match crate::client::upload_response_text(response, auth, "上传分片失败").await
                    {
                        Ok((status, text)) => {
                            match crate::client::decode_envelope::<UploadSessionView>(status, &text)
                            {
                                Ok(view) => {
                                    *session = view;
                                    sent = true;
                                    break;
                                }
                                Err(error) => last_error = format!("上传分片失败：{error}"),
                            }
                        }
                        Err(error) => last_error = error,
                    }
                }
                Err(error) => last_error = format!("上传分片失败：{error}"),
            }
            // The chunk may have been stored even if the response was lost.
            if let Ok(response) = http
                .get(crate::client::api_url(&state.server_url, session_path))
                .bearer_auth(&state.token)
                .send()
                .await
                && let Ok((status, text)) =
                    crate::client::upload_response_text(response, auth, "查询上传会话失败").await
                && let Ok(view) =
                    crate::client::decode_envelope::<UploadSessionView>(status, &text)
                && view.received_indexes.contains(&index)
            {
                *session = view;
                sent = true;
                break;
            }
        }
        if !sent {
            return Err(last_error);
        }
        progress(end);
    }
    Ok(())
}

fn folder_matches_parent(folder: &ProjectFolder, parent_folder: Option<&str>) -> bool {
    match parent_folder {
        Some(parent) => {
            matches!(
                folder.parent_type.as_deref(),
                None | Some("") | Some("folder")
            ) && folder.parent_id.as_deref().map(str::trim) == Some(parent)
        }
        None => matches!(
            folder.parent_type.as_deref(),
            None | Some("") | Some("project")
        ),
    }
}

/// Finds or creates a folder named `name` under `parent_folder` (project root when `None`).
async fn ensure_project_doc_folder(
    shared: &ClientShared,
    state: &crate::client::AuthState,
    project_id: &str,
    name: &str,
    parent_folder: Option<&str>,
    cache: &mut HashMap<(Option<String>, String), String>,
) -> Result<String, String> {
    let key = (parent_folder.map(str::to_string), name.to_string());
    if let Some(id) = cache.get(&key) {
        return Ok(id.clone());
    }
    let mut body = json!({ "name": name });
    for (field, value) in project_doc_upload_parent_fields(parent_folder) {
        body[field] = json!(value);
    }
    let base = format!(
        "/api/projects/{}/folders",
        crate::client::percent_encode_segment(project_id)
    );
    let created = crate::client::api_request::<ProjectFolder>(
        &shared.http,
        reqwest::Method::POST,
        &crate::client::api_url(&state.server_url, &base),
        Some(&state.token),
        Some(&body),
        Some(&shared.auth),
    )
    .await;
    let id = match created {
        Ok(folder) if !folder.id.trim().is_empty() => folder.id,
        Ok(_) => return Err(format!("创建文件夹「{name}」失败")),
        Err(error) if error.contains("同名文件夹") => {
            let folders = crate::client::api_request::<Vec<ProjectFolder>>(
                &shared.http,
                reqwest::Method::GET,
                &crate::client::api_url(&state.server_url, &base),
                Some(&state.token),
                None,
                Some(&shared.auth),
            )
            .await
            .map_err(|error| format!("获取项目文件夹失败：{error}"))?;
            folders
                .iter()
                .find(|folder| {
                    folder.name.trim() == name.trim()
                        && folder_matches_parent(folder, parent_folder)
                })
                .map(|folder| folder.id.clone())
                .ok_or_else(|| format!("创建文件夹「{name}」失败：{error}"))?
        }
        Err(error) => return Err(format!("创建文件夹「{name}」失败：{error}")),
    };
    cache.insert(key, id.clone());
    Ok(id)
}

pub(crate) async fn handle_upload_project_doc_files(
    shared: &ClientShared,
    project_id: String,
    folder_id: Option<String>,
    paths: Vec<PathBuf>,
) {
    let sink: &EventSink = &shared.sink;
    let finish = |uploaded: usize, failed: usize, last: Option<String>, notes: Vec<String>| {
        sink.emit(ClientEvent::ProjectDocUploadFinished {
            project_id: project_id.clone(),
            uploaded,
            failed,
            last_document_id: last,
            notes,
        });
    };
    let Some(state) = shared.auth.current() else {
        finish(0, paths.len().max(1), None, vec!["尚未登录".into()]);
        return;
    };
    let (items, mut notes) = expand_project_doc_upload_paths(&paths);
    if items.is_empty() {
        if notes.is_empty() {
            notes.push("没有可上传的文件".into());
        }
        finish(0, 0, None, notes);
        return;
    }
    let http = upload_http_client();
    let target = folder_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string);
    let mut folder_cache: HashMap<(Option<String>, String), String> = HashMap::new();
    let total = items.len();
    let mut uploaded = 0usize;
    let mut failed = 0usize;
    let mut last_document_id: Option<String> = None;

    for (offset, item) in items.iter().enumerate() {
        let index = offset + 1;
        let file_name = entry_label(&item.path);
        let display_name = if item.relative_dirs.is_empty() {
            file_name.clone()
        } else {
            format!("{}/{file_name}", item.relative_dirs.join("/"))
        };
        sink.emit(ClientEvent::ProjectDocUploadProgress {
            project_id: project_id.clone(),
            file_name: display_name.clone(),
            index,
            total,
            loaded: 0,
            total_bytes: 0,
        });

        let mut failure: Option<String> = None;
        let size = match tokio::fs::metadata(&item.path).await {
            Ok(metadata) if metadata.is_file() => metadata.len(),
            Ok(_) => {
                failure = Some("不是可上传的文件".into());
                0
            }
            Err(error) => {
                failure = Some(format!("读取文件失败：{error}"));
                0
            }
        };
        let mut route = ProjectDocUploadRoute::Single;
        if failure.is_none() {
            match project_doc_upload_route(&file_name, size) {
                Ok(value) => route = value,
                Err(error) => failure = Some(error),
            }
        }

        // Resolve (and create) the folder chain for files that came from a dropped directory.
        let mut destination = target.clone();
        if failure.is_none() {
            for dir in &item.relative_dirs {
                match ensure_project_doc_folder(
                    shared,
                    &state,
                    &project_id,
                    dir,
                    destination.as_deref(),
                    &mut folder_cache,
                )
                .await
                {
                    Ok(id) => destination = Some(id),
                    Err(error) => {
                        failure = Some(error);
                        break;
                    }
                }
            }
        }

        if failure.is_none() {
            let mime = project_doc_mime_for_name(&file_name);
            let outcome = match route {
                ProjectDocUploadRoute::Single => match tokio::fs::read(&item.path).await {
                    Ok(bytes) => {
                        let mut fields: Vec<(&str, String)> = vec![
                            ("projectId", project_id.clone()),
                            ("filename", file_name.clone()),
                            ("fileName", file_name.clone()),
                            ("mimeType", mime.to_string()),
                        ];
                        fields.extend(project_doc_upload_parent_fields(destination.as_deref()));
                        crate::client::post_document_upload(
                            &http,
                            &state,
                            &shared.auth,
                            &fields,
                            &file_name,
                            mime,
                            &bytes,
                        )
                        .await
                    }
                    Err(error) => Err(format!("读取文件失败：{error}")),
                },
                ProjectDocUploadRoute::Session => {
                    let progress_project = project_id.clone();
                    let progress_name = display_name.clone();
                    let progress_sink = sink.clone();
                    let progress = move |loaded: u64| {
                        progress_sink.emit(ClientEvent::ProjectDocUploadProgress {
                            project_id: progress_project.clone(),
                            file_name: progress_name.clone(),
                            index,
                            total,
                            loaded,
                            total_bytes: size,
                        });
                    };
                    upload_project_doc_session(
                        &http,
                        shared,
                        &state,
                        &project_id,
                        destination.as_deref(),
                        &item.path,
                        &file_name,
                        mime,
                        size,
                        &progress,
                    )
                    .await
                }
            };
            match outcome {
                Ok(document) if !document.id.trim().is_empty() => {
                    uploaded += 1;
                    last_document_id = Some(document.id.clone());
                    sink.emit(ClientEvent::ProjectDocUploaded {
                        project_id: project_id.clone(),
                        document,
                    });
                }
                Ok(_) => failure = Some("上传成功但未返回文档".into()),
                Err(error) => failure = Some(error),
            }
        }

        if let Some(error) = failure {
            failed += 1;
            sink.emit(ClientEvent::ProjectDocUploadFailed {
                project_id: project_id.clone(),
                file_name: display_name,
                error,
            });
        }
    }
    finish(uploaded, failed, last_document_id, notes);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upload_route_follows_legacy_thresholds() {
        let mb = 1024 * 1024;
        assert_eq!(
            project_doc_upload_route("a.txt", 0).unwrap(),
            ProjectDocUploadRoute::Single
        );
        assert_eq!(
            project_doc_upload_route("a.txt", 100 * mb).unwrap(),
            ProjectDocUploadRoute::Single
        );
        assert_eq!(
            project_doc_upload_route("a.bin", 100 * mb + 1).unwrap(),
            ProjectDocUploadRoute::Session
        );
        assert_eq!(
            project_doc_upload_route("a.bin", 1024 * mb).unwrap(),
            ProjectDocUploadRoute::Session
        );
        let error = project_doc_upload_route("big.iso", 1024 * mb + 1).unwrap_err();
        assert!(error.contains("big.iso"));
        assert!(error.contains("1024MB"));
    }

    #[test]
    fn parent_fields_target_folder_or_project_root() {
        assert_eq!(
            project_doc_upload_parent_fields(Some("f-1")),
            vec![
                ("parentType", "folder".to_string()),
                ("parentId", "f-1".to_string())
            ]
        );
        assert_eq!(
            project_doc_upload_parent_fields(None),
            vec![("parentType", "project".to_string())]
        );
        assert_eq!(
            project_doc_upload_parent_fields(Some("  ")),
            vec![("parentType", "project".to_string())]
        );
    }

    #[test]
    fn dropped_directories_keep_their_structure() {
        let root = std::env::temp_dir().join(format!(
            "gteam-doc-upload-test-{}-{}",
            std::process::id(),
            current_nanos()
        ));
        let nested = root.join("资料").join("子目录");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::create_dir_all(root.join("空目录")).unwrap();
        std::fs::write(root.join("top.md"), b"# top").unwrap();
        std::fs::write(root.join("资料").join("a.txt"), b"a").unwrap();
        std::fs::write(nested.join("b.txt"), b"b").unwrap();

        let (items, notes) = expand_project_doc_upload_paths(&[
            root.join("top.md"),
            root.join("资料"),
            root.join("空目录"),
            root.join("missing.txt"),
        ]);
        let described: Vec<(String, Vec<String>)> = items
            .iter()
            .map(|item| {
                (
                    item.path.file_name().unwrap().to_string_lossy().to_string(),
                    item.relative_dirs.clone(),
                )
            })
            .collect();
        assert!(described.contains(&("top.md".into(), vec![])));
        assert!(described.contains(&("a.txt".into(), vec!["资料".into()])));
        assert!(described.contains(&(
            "b.txt".into(),
            vec!["资料".into(), "子目录".into()]
        )));
        assert_eq!(items.len(), 3);
        assert!(notes.iter().any(|note| note.contains("空目录")));
        assert!(notes.iter().any(|note| note.contains("missing.txt")));
        let _ = std::fs::remove_dir_all(&root);
    }

    fn current_nanos() -> u128 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    }

    #[test]
    fn mime_guess_falls_back_to_octet_stream() {
        assert_eq!(project_doc_mime_for_name("报告.PDF"), "application/pdf");
        assert_eq!(project_doc_mime_for_name("readme.md"), "text/markdown");
        assert_eq!(
            project_doc_mime_for_name("blob.unknownext"),
            "application/octet-stream"
        );
    }
}
