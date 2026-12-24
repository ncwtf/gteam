#![allow(dead_code)]
//! Built-in Office / PDF preview parsing.
//!
//! Turns uploaded document bytes into lightweight, render-ready structures:
//! - Word processing documents (`.docx` / `.docm` / `.dotx` / `.dotm`) and `.epub` become Markdown
//!   plus plain text for copy-all.
//! - Spreadsheets (`.xlsx` / `.xlsm` / `.csv` / `.tsv` / `.tab`) become sized-down cell rows.
//! - Presentation decks (`.pptx` / `.pptm`) become slide paragraphs extracted from slide XML.
//! - PDFs expose page count and on-demand page rasterization with a graceful notice on platforms
//!   without a built-in renderer.
//! - Legacy binary `.doc` / `.xls` / `.ppt` files are classified with an actionable notice.

use std::path::PathBuf;

use winc_preview::xml::{Token, Tokens};

/// Maximum rows shown in a spreadsheet view to keep the UI responsive.
const MAX_VISIBLE_ROWS: usize = 500;
/// Maximum columns shown in a spreadsheet view to keep the UI responsive.
const MAX_VISIBLE_COLS: usize = 50;
/// Scale factor used when eagerly rendering the first PDF page.
const INITIAL_PDF_SCALE: f32 = 1.25;
/// Notice shown on platforms where the built-in PDF rasterizer is unavailable or failed.
const PDF_UNSUPPORTED_NOTICE: &str = "当前平台暂不支持内置 PDF 渲染，请点击「系统程序打开」查看";

/// One rendered PDF page bitmap (premultiplied-free RGBA, row-major).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PdfPageBitmap {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

/// One spreadsheet sheet capped to a UI-friendly number of rows and columns.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SheetData {
    pub name: String,
    pub rows: Vec<Vec<String>>,
}

/// One presentation slide's extracted text.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SlideData {
    /// 1-based slide number taken from `ppt/slides/slide{N}.xml`.
    pub index: usize,
    /// First non-empty paragraph on the slide.
    pub title: String,
    /// All non-empty paragraphs in document order.
    pub lines: Vec<String>,
}

/// Parsed result of an Office / PDF preview.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OfficePreview {
    DocxMarkdown {
        markdown: String,
        plain_text: String,
    },
    Spreadsheet {
        sheets: Vec<SheetData>,
    },
    Pdf {
        page_count: usize,
        rendered_pages: Vec<PdfPageBitmap>,
        notice: Option<String>,
    },
    Presentation {
        slides: Vec<SlideData>,
    },
    LegacyBinary {
        ext: String,
        notice: String,
    },
    Unsupported {
        error: String,
    },
}

impl OfficePreview {
    /// Flattened plain text for 「复制全文」.
    pub fn plain_text(&self) -> String {
        match self {
            OfficePreview::DocxMarkdown { plain_text, .. } => plain_text.clone(),
            OfficePreview::Spreadsheet { sheets } => sheets
                .iter()
                .map(|sheet| {
                    sheet
                        .rows
                        .iter()
                        .map(|row| row.join("\t"))
                        .collect::<Vec<_>>()
                        .join("\n")
                })
                .collect::<Vec<_>>()
                .join("\n\n"),
            OfficePreview::Pdf {
                page_count, notice, ..
            } => notice
                .clone()
                .unwrap_or_else(|| format!("PDF 文档（共 {page_count} 页）")),
            OfficePreview::Presentation { slides } => slides
                .iter()
                .map(|slide| slide.lines.join("\n"))
                .collect::<Vec<_>>()
                .join("\n\n"),
            OfficePreview::LegacyBinary { notice, .. } => notice.clone(),
            OfficePreview::Unsupported { error } => error.clone(),
        }
    }
}

/// Parse an Office or PDF file by extension.
///
/// Never panics; corrupted or unsupported inputs map to [`OfficePreview::Unsupported`].
pub fn parse_office_or_pdf(file_name: &str, bytes: &[u8]) -> OfficePreview {
    let ext = file_extension(file_name);
    match ext.as_str() {
        "docx" | "docm" | "dotx" | "dotm" => parse_docx(bytes),
        "epub" => parse_epub(bytes),
        "xlsx" | "xlsm" => match winc_preview::table::read_workbook(bytes) {
            Ok(table) => spreadsheet_preview(file_name, &table),
            Err(error) => OfficePreview::Unsupported {
                error: format!("无法解析表格文件：{error}"),
            },
        },
        "csv" | "tsv" | "tab" => {
            let text = decode_text(bytes);
            let tabs = ext != "csv";
            let sheet = winc_preview::table::read_delimited(&text, tabs);
            let default_name = default_sheet_name(file_name, if tabs { "TSV" } else { "CSV" });
            let data = sheet_to_data(&sheet, &default_name);
            OfficePreview::Spreadsheet { sheets: vec![data] }
        }
        "pdf" => parse_pdf(bytes),
        "pptx" | "pptm" => match parse_presentation(bytes) {
            Ok(slides) => OfficePreview::Presentation { slides },
            Err(error) => OfficePreview::Unsupported { error },
        },
        "doc" | "xls" | "ppt" => OfficePreview::LegacyBinary {
            notice: legacy_notice(&ext),
            ext,
        },
        _ => {
            let label = if ext.is_empty() {
                file_name.to_string()
            } else {
                format!(".{ext}")
            };
            OfficePreview::Unsupported {
                error: format!("暂不支持预览该文件类型：{label}"),
            }
        }
    }
}

/// Rasterize a single PDF page at `scale` (1.0 ≈ 72 DPI) without blocking the UI thread.
///
/// The document is opened for each call so callers can render pages lazily at different zoom
/// levels from a background task.
pub fn render_pdf_page(
    bytes: &[u8],
    page_index: usize,
    scale: f32,
) -> Result<PdfPageBitmap, String> {
    let document = winc_preview::pdf::Document::from_bytes(bytes)?;
    render_from_document(&document, page_index, scale)
}

fn render_from_document(
    document: &winc_preview::pdf::Document,
    page_index: usize,
    scale: f32,
) -> Result<PdfPageBitmap, String> {
    let page = document
        .pages()
        .get(page_index)
        .ok_or_else(|| "PDF 页码超出范围".to_string())?;
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let max_side = f64::from(winc_preview::pdf::MAX_SIDE);
    let width = (page.width.abs() * f64::from(scale))
        .round()
        .clamp(1.0, max_side) as u32;
    let height = (page.height.abs() * f64::from(scale))
        .round()
        .clamp(1.0, max_side) as u32;
    let pixels = document.render(page_index, width, height)?;
    Ok(PdfPageBitmap {
        width: pixels.width,
        height: pixels.height,
        rgba: pixels.rgba,
    })
}

fn parse_docx(bytes: &[u8]) -> OfficePreview {
    match winc_preview::docx::convert(bytes) {
        Ok(converted) => {
            let plain_text = markdown_to_plain_text(&converted.markdown);
            OfficePreview::DocxMarkdown {
                markdown: converted.markdown,
                plain_text,
            }
        }
        Err(error) => OfficePreview::Unsupported {
            error: format!("无法解析 Word 文档：{error}"),
        },
    }
}

fn parse_epub(bytes: &[u8]) -> OfficePreview {
    match winc_preview::epub::convert(bytes) {
        Ok(book) => {
            let plain_text = markdown_to_plain_text(&book.markdown);
            OfficePreview::DocxMarkdown {
                markdown: book.markdown,
                plain_text,
            }
        }
        Err(error) => OfficePreview::Unsupported {
            error: format!("无法解析 EPUB 电子书：{error}"),
        },
    }
}

fn parse_pdf(bytes: &[u8]) -> OfficePreview {
    match winc_preview::pdf::Document::from_bytes(bytes) {
        Ok(document) => {
            let page_count = document.pages().len();
            match render_from_document(&document, 0, INITIAL_PDF_SCALE) {
                Ok(first_page) => OfficePreview::Pdf {
                    page_count,
                    rendered_pages: vec![first_page],
                    notice: None,
                },
                Err(error) => OfficePreview::Pdf {
                    page_count,
                    rendered_pages: Vec::new(),
                    notice: Some(format!("无法渲染 PDF 页面：{error}")),
                },
            }
        }
        Err(_error) => {
            #[cfg(not(any(target_os = "macos", windows)))]
            let notice = PDF_UNSUPPORTED_NOTICE.to_string();
            #[cfg(any(target_os = "macos", windows))]
            let notice = format!("无法打开 PDF：{_error}");
            OfficePreview::Pdf {
                page_count: 0,
                rendered_pages: Vec::new(),
                notice: Some(notice),
            }
        }
    }
}

fn zip_error_message(error: winc_preview::zip::Error) -> String {
    match error {
        winc_preview::zip::Error::Invalid => "演示文稿文件已损坏或不是有效的 PPTX".to_string(),
        winc_preview::zip::Error::Unsupported => "不支持该演示文稿的压缩格式".to_string(),
        winc_preview::zip::Error::TooLarge => "演示文稿文件过大".to_string(),
    }
}

fn parse_presentation(bytes: &[u8]) -> Result<Vec<SlideData>, String> {
    let archive =
        winc_preview::zip::Archive::open(bytes).map_err(zip_error_message)?;
    let mut slide_names: Vec<(usize, String)> = archive
        .names()
        .filter_map(|name| {
            let rest = name.strip_prefix("ppt/slides/slide")?;
            let number = rest.strip_suffix(".xml")?;
            if number.is_empty() || !number.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let index: usize = number.parse().ok()?;
            Some((index, name.to_string()))
        })
        .collect();
    slide_names.sort_by_key(|(index, _)| *index);

    let mut slides = Vec::with_capacity(slide_names.len());
    for (index, name) in slide_names {
        let xml_bytes = match archive.read_exact(&name) {
            Some(Ok(data)) => data,
            Some(Err(error)) => return Err(zip_error_message(error)),
            None => continue,
        };
        let xml = String::from_utf8_lossy(&xml_bytes);
        let lines = extract_slide_paragraphs(&xml);
        let title = lines.first().cloned().unwrap_or_default();
        slides.push(SlideData { index, title, lines });
    }
    Ok(slides)
}

/// Extract `<a:t>` text runs grouped by `<a:p>` paragraphs from a slide XML document.
fn extract_slide_paragraphs(xml: &str) -> Vec<String> {
    let mut paragraphs: Vec<String> = Vec::new();
    let mut current: Option<String> = None;
    let mut in_text = false;
    let mut text_buf = String::new();

    let flush = |current: &mut Option<String>, paragraphs: &mut Vec<String>| {
        if let Some(paragraph) = current.take() {
            let trimmed = paragraph.trim();
            if !trimmed.is_empty() {
                paragraphs.push(trimmed.to_string());
            }
        }
    };

    for token in Tokens::new(xml) {
        match token {
            Token::Open { name, empty, .. } => {
                if name == "p" {
                    if !empty {
                        flush(&mut current, &mut paragraphs);
                        current = Some(String::new());
                    }
                } else if name == "t" && !empty {
                    in_text = true;
                    text_buf.clear();
                }
            }
            Token::Close(name) => {
                if name == "t" && in_text {
                    in_text = false;
                    if let Some(paragraph) = current.as_mut() {
                        paragraph.push_str(&text_buf);
                    }
                    text_buf.clear();
                } else if name == "p" {
                    flush(&mut current, &mut paragraphs);
                }
            }
            Token::Text(text) => {
                if in_text {
                    text_buf.push_str(&text);
                }
            }
        }
    }
    flush(&mut current, &mut paragraphs);
    paragraphs
}

fn spreadsheet_preview(file_name: &str, table: &winc_preview::table::Table) -> OfficePreview {
    let default_name = default_sheet_name(file_name, "Sheet1");
    let sheets = table
        .sheets
        .iter()
        .enumerate()
        .map(|(index, sheet)| {
            let fallback = if index == 0 {
                default_name.clone()
            } else {
                format!("Sheet{}", index + 1)
            };
            sheet_to_data(sheet, &fallback)
        })
        .collect();
    OfficePreview::Spreadsheet { sheets }
}

fn sheet_to_data(sheet: &winc_preview::table::Sheet, default_name: &str) -> SheetData {
    let row_count = sheet.row_count();
    let col_count = sheet.columns;
    let rows_to_read = row_count.min(MAX_VISIBLE_ROWS);
    let cols_to_read = col_count.min(MAX_VISIBLE_COLS);
    let mut rows = Vec::with_capacity(rows_to_read + 1);
    for row in 0..rows_to_read {
        let mut cells = Vec::with_capacity(cols_to_read);
        for col in 0..cols_to_read {
            cells.push(sheet.cell(row, col).to_string());
        }
        while cells.last().is_some_and(|cell| cell.is_empty()) {
            cells.pop();
        }
        rows.push(cells);
    }
    while rows.last().is_some_and(|row| row.is_empty()) {
        rows.pop();
    }
    if row_count > rows_to_read || col_count > cols_to_read || sheet.truncated {
        rows.push(vec![format!(
            "（已截断：仅显示前 {MAX_VISIBLE_ROWS} 行、{MAX_VISIBLE_COLS} 列）"
        )]);
    }
    let name = if sheet.name.trim().is_empty() {
        default_name.to_string()
    } else {
        sheet.name.clone()
    };
    SheetData { name, rows }
}

fn legacy_notice(ext: &str) -> String {
    format!(
        "暂不支持在客户端内直接预览旧版二进制 Office 格式（.{ext}），请点击「系统程序打开」使用系统程序查看。"
    )
}

fn file_extension(file_name: &str) -> String {
    let name = file_name
        .rsplit(|ch| ch == '/' || ch == '\\')
        .next()
        .unwrap_or(file_name);
    match name.rsplit_once('.') {
        Some((_, ext)) if !ext.is_empty() => ext.to_ascii_lowercase(),
        _ => String::new(),
    }
}

fn default_sheet_name(file_name: &str, fallback: &str) -> String {
    let name = file_name
        .rsplit(|ch| ch == '/' || ch == '\\')
        .next()
        .unwrap_or(file_name);
    let stem = name.rsplit_once('.').map(|(stem, _)| stem).unwrap_or(name);
    let stem = stem.trim();
    if stem.is_empty() {
        fallback.to_string()
    } else {
        stem.to_string()
    }
}

fn decode_text(bytes: &[u8]) -> String {
    let bytes = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    if let Ok(text) = std::str::from_utf8(bytes) {
        return text.to_string();
    }
    let mut detector = chardetng::EncodingDetector::new();
    detector.feed(bytes, true);
    let encoding = detector.guess(None, true);
    let (text, _, _) = encoding.decode(bytes);
    text.into_owned()
}

/// Writes `bytes` to a sanitized filename under `<temp>/gteam-preview` and opens it with the
/// operating system's default application.
pub fn open_bytes_with_system_app(file_name: &str, bytes: &[u8]) -> Result<PathBuf, String> {
    let safe_name = sanitize_preview_file_name(file_name);
    let dir = std::env::temp_dir().join("gteam-preview");
    std::fs::create_dir_all(&dir).map_err(|error| format!("创建临时预览目录失败：{error}"))?;
    let path = dir.join(safe_name);
    std::fs::write(&path, bytes).map_err(|error| format!("写入临时预览文件失败：{error}"))?;
    open::that_detached(&path).map_err(|error| format!("无法呼出系统打开程序：{error}"))?;
    Ok(path)
}

fn sanitize_preview_file_name(file_name: &str) -> String {
    let base = file_name
        .rsplit(|ch| ch == '/' || ch == '\\')
        .next()
        .unwrap_or(file_name)
        .trim();
    let mut out: String = base
        .chars()
        .map(|ch| {
            if ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
            {
                '_'
            } else {
                ch
            }
        })
        .collect();
    if out.trim_matches('.').is_empty() {
        out = "preview.bin".to_string();
    }
    if out.chars().count() > 120 {
        let (stem, ext) = match out.rsplit_once('.') {
            Some((stem, ext)) if !ext.is_empty() => (
                stem.to_string(),
                format!(".{}", ext.chars().take(16).collect::<String>()),
            ),
            _ => (out.clone(), String::new()),
        };
        let stem: String = stem.chars().take(100).collect();
        out = format!("{stem}{ext}");
    }
    out
}

/// Lightweight Markdown-to-plain-text reduction for the copy-all action.
fn markdown_to_plain_text(markdown: &str) -> String {
    let mut result: Vec<String> = Vec::new();
    let mut in_code_fence = false;
    for raw_line in markdown.lines() {
        let trimmed = raw_line.trim();
        if trimmed.starts_with("```") {
            in_code_fence = !in_code_fence;
            continue;
        }
        if in_code_fence {
            result.push(raw_line.to_string());
            continue;
        }
        if trimmed.is_empty() {
            if result.last().is_some_and(|line| !line.is_empty()) {
                result.push(String::new());
            }
            continue;
        }
        if is_horizontal_rule(trimmed) || is_table_separator(trimmed) {
            continue;
        }
        let mut line = trimmed;
        // Blockquotes can be nested.
        while let Some(rest) = line.strip_prefix('>') {
            line = rest.trim_start();
        }
        // Headings.
        let heading = line.trim_start_matches('#');
        if heading.len() < line.len() && (heading.starts_with(' ') || heading.is_empty()) {
            line = heading.trim_start();
        }
        // Lists and task checkboxes.
        if let Some(rest) = strip_list_prefix(line) {
            line = rest;
        }
        // Table rows become tab-separated text.
        if line.contains('|') && (line.starts_with('|') || line.ends_with('|')) {
            let cells: Vec<String> = line
                .trim_matches('|')
                .split('|')
                .map(|cell| strip_inline_markdown(cell.trim()))
                .collect();
            let joined = cells.join("\t");
            let joined = joined.trim_end_matches('\t').to_string();
            if !joined.is_empty() {
                result.push(joined);
            }
            continue;
        }
        let plain = strip_inline_markdown(line);
        if !plain.is_empty() {
            result.push(plain);
        }
    }
    while result.last().is_some_and(|line| line.is_empty()) {
        result.pop();
    }
    result.join("\n")
}

fn is_horizontal_rule(line: &str) -> bool {
    let stripped: String = line.chars().filter(|ch| !ch.is_whitespace()).collect();
    stripped.len() >= 3
        && (stripped.chars().all(|ch| ch == '-')
            || stripped.chars().all(|ch| ch == '*')
            || stripped.chars().all(|ch| ch == '_'))
}

fn is_table_separator(line: &str) -> bool {
    if !line.contains('-') || !(line.starts_with('|') || line.contains('|')) {
        return false;
    }
    line.chars()
        .all(|ch| matches!(ch, '|' | '-' | ':' | ' ' | '\t'))
}

fn strip_list_prefix(line: &str) -> Option<&str> {
    for marker in ["- ", "* ", "+ "] {
        if let Some(rest) = line.strip_prefix(marker) {
            return Some(strip_task_prefix(rest.trim_start()));
        }
    }
    let digits = line.chars().take_while(|ch| ch.is_ascii_digit()).count();
    if digits > 0 {
        let rest = &line[digits..];
        if let Some(rest) = rest.strip_prefix(". ").or_else(|| rest.strip_prefix(") ")) {
            return Some(strip_task_prefix(rest.trim_start()));
        }
    }
    None
}

fn strip_task_prefix(text: &str) -> &str {
    for prefix in ["[ ] ", "[x] ", "[X] "] {
        if let Some(rest) = text.strip_prefix(prefix) {
            return rest;
        }
    }
    text
}

fn strip_inline_markdown(text: &str) -> String {
    let linked = strip_markdown_links(text);
    let mut out = String::with_capacity(linked.len());
    let mut chars = linked.chars();
    while let Some(ch) = chars.next() {
        match ch {
            '*' | '`' | '~' => {}
            '\\' => {
                if let Some(escaped) = chars.next() {
                    out.push(escaped);
                }
            }
            _ => out.push(ch),
        }
    }
    out.trim().to_string()
}

fn strip_markdown_links(input: &str) -> String {
    let chars: Vec<char> = input.chars().collect();
    let mut out = String::with_capacity(input.len());
    let mut index = 0;
    while index < chars.len() {
        let is_image = chars[index] == '!' && chars.get(index + 1) == Some(&'[');
        if is_image || chars[index] == '[' {
            let start = if is_image { index + 2 } else { index + 1 };
            if let Some(rel_close) = chars[start..].iter().position(|&ch| ch == ']') {
                let close = start + rel_close;
                if chars.get(close + 1) == Some(&'(')
                    && let Some(rel_paren) = chars[close + 2..].iter().position(|&ch| ch == ')')
                {
                    let end = close + 2 + rel_paren;
                    out.extend(&chars[start..close]);
                    index = end + 1;
                    continue;
                }
            }
        }
        out.push(chars[index]);
        index += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_binary_formats_are_classified_with_actionable_notice() {
        for ext in ["doc", "xls", "ppt"] {
            let preview = parse_office_or_pdf(&format!("legacy.{ext}"), b"\xD0\xCF\x11\xE0");
            match preview {
                OfficePreview::LegacyBinary { ext: parsed, notice } => {
                    assert_eq!(parsed, ext);
                    assert!(notice.contains("系统程序打开"), "notice: {notice}");
                    assert!(notice.contains(&format!(".{ext}")), "notice: {notice}");
                    assert!(!notice.contains("Winc"));
                    assert!(!notice.contains("CPUI"));
                }
                other => panic!("expected LegacyBinary for .{ext}, got {other:?}"),
            }
        }
        // Extension matching is case-insensitive and respects path components.
        let preview = parse_office_or_pdf("/tmp/report.DOC", b"");
        assert!(matches!(preview, OfficePreview::LegacyBinary { ref ext, .. } if ext == "doc"));
    }

    #[test]
    fn csv_and_tsv_are_parsed_into_capped_sheet_rows() {
        let csv = b"name,note\nAda,\"hello, world\"\nLinus,\"line1\nline2\"\n";
        let preview = parse_office_or_pdf("team.csv", csv);
        match preview {
            OfficePreview::Spreadsheet { sheets } => {
                assert_eq!(sheets.len(), 1);
                assert_eq!(sheets[0].name, "team");
                assert_eq!(sheets[0].rows[0], vec!["name", "note"]);
                assert_eq!(sheets[0].rows[1], vec!["Ada", "hello, world"]);
                assert_eq!(sheets[0].rows[2], vec!["Linus", "line1\nline2"]);
            }
            other => panic!("expected Spreadsheet, got {other:?}"),
        }

        let tsv = "a\tb\tc\n1\t2\t3\n";
        let preview = parse_office_or_pdf("/docs/tab.tsv", tsv.as_bytes());
        match preview {
            OfficePreview::Spreadsheet { sheets } => {
                assert_eq!(sheets[0].name, "tab");
                assert_eq!(sheets[0].rows[0], vec!["a", "b", "c"]);
                assert_eq!(sheets[0].rows[1], vec!["1", "2", "3"]);
            }
            other => panic!("expected Spreadsheet, got {other:?}"),
        }

        // Large tables are capped with a truncation note while plain text stays copyable.
        let mut huge = String::from("c1,c2\n");
        for row in 0..600 {
            huge.push_str(&format!("r{row},v{row}\n"));
        }
        let preview = parse_office_or_pdf("huge.csv", huge.as_bytes());
        match &preview {
            OfficePreview::Spreadsheet { sheets } => {
                // 600 data rows + header row = 601 source rows, capped to 500 + note row.
                assert_eq!(sheets[0].rows.len(), MAX_VISIBLE_ROWS + 1);
                let note = sheets[0].rows.last().unwrap();
                assert!(note[0].contains("已截断"), "note: {note:?}");
            }
            other => panic!("expected Spreadsheet, got {other:?}"),
        }
        let text = preview.plain_text();
        assert!(text.contains("r0\tv0"));
        assert!(text.contains("已截断"));
    }

    #[test]
    fn pptx_slides_are_sorted_numerically_and_paragraphs_merge_runs() {
        let slide = |title: &str, body: &str| {
            format!(
                r#"<?xml version="1.0" encoding="UTF-8"?>
                <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
                  <p:cSld><p:spTree><p:sp><p:txBody>
                    <a:p><a:r><a:t>{title}</a:t></a:r></a:p>
                    <a:empty/>
                    <a:p><a:r><a:t>{body}</a:t></a:r><a:r><a:t> tail</a:t></a:r></a:p>
                  </p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#
            )
        };
        let slide1 = slide("Intro", "first");
        let slide2 = slide("Agenda", "second");
        let slide10 = slide("End", "last");
        let files: Vec<(&str, &[u8], bool)> = vec![
            ("ppt/slides/slide10.xml", slide10.as_bytes(), false),
            ("ppt/slides/slide2.xml", slide2.as_bytes(), false),
            ("ppt/slides/slide1.xml", slide1.as_bytes(), false),
            ("ppt/presentation.xml", b"<p:presentation/>", false),
        ];
        let bytes = winc_preview::zip::write(&files).expect("build zip");
        let preview = parse_office_or_pdf("deck.pptx", &bytes);
        match preview {
            OfficePreview::Presentation { slides } => {
                let indexes: Vec<usize> = slides.iter().map(|s| s.index).collect();
                assert_eq!(indexes, vec![1, 2, 10]);
                assert_eq!(slides[0].title, "Intro");
                assert_eq!(slides[0].lines, vec!["Intro", "first tail"]);
                assert_eq!(slides[2].index, 10);
                assert_eq!(slides[2].title, "End");
            }
            other => panic!("expected Presentation, got {other:?}"),
        }
    }

    #[test]
    fn slide_xml_extraction_handles_entities_and_empty_paragraphs() {
        let xml = r#"<a:p><a:r><a:t>A &amp; B</a:t></a:r></a:p>
            <a:p><a:pPr/></a:p>
            <a:p><a:r><a:t>  第二行  </a:t></a:r></a:p>"#;
        assert_eq!(
            extract_slide_paragraphs(xml),
            vec!["A & B".to_string(), "第二行".to_string()]
        );
    }

    #[test]
    fn plain_text_covers_all_preview_variants() {
        let docx = OfficePreview::DocxMarkdown {
            markdown: "# Title\n\n**bold** [link](https://x)".into(),
            plain_text: "Title\n\nbold link".into(),
        };
        assert_eq!(docx.plain_text(), "Title\n\nbold link");

        let legacy = OfficePreview::LegacyBinary {
            ext: "xls".into(),
            notice: legacy_notice("xls"),
        };
        assert_eq!(legacy.plain_text(), legacy_notice("xls"));

        let unsupported = OfficePreview::Unsupported {
            error: "bad".into(),
        };
        assert_eq!(unsupported.plain_text(), "bad");

        let pdf = OfficePreview::Pdf {
            page_count: 3,
            rendered_pages: Vec::new(),
            notice: None,
        };
        assert!(pdf.plain_text().contains('3'));
        let pdf_notice = OfficePreview::Pdf {
            page_count: 0,
            rendered_pages: Vec::new(),
            notice: Some("notice".into()),
        };
        assert_eq!(pdf_notice.plain_text(), "notice");

        let sheets = OfficePreview::Spreadsheet {
            sheets: vec![
                SheetData {
                    name: "S1".into(),
                    rows: vec![vec!["a".into(), "b".into()], vec!["1".into(), "2".into()]],
                },
                SheetData {
                    name: "S2".into(),
                    rows: vec![vec!["x".into()]],
                },
            ],
        };
        assert_eq!(sheets.plain_text(), "a\tb\n1\t2\n\nx");

        let slides = OfficePreview::Presentation {
            slides: vec![
                SlideData {
                    index: 1,
                    title: "One".into(),
                    lines: vec!["One".into(), "body".into()],
                },
                SlideData {
                    index: 2,
                    title: "Two".into(),
                    lines: vec!["Two".into()],
                },
            ],
        };
        assert_eq!(slides.plain_text(), "One\nbody\n\nTwo");
    }

    #[test]
    fn markdown_reduction_strips_common_syntax() {
        let md = "# 标题\n\n> 引用 **粗体**\n\n- [x] 任务 `code`\n\n1. 第一项\n\n[链接](https://example.com) ![图](a.png)\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n```rust\nlet x = 1;\n```";
        let plain = markdown_to_plain_text(md);
        assert!(plain.contains("标题"));
        assert!(plain.contains("引用 粗体"));
        assert!(plain.contains("任务 code"));
        assert!(plain.contains("第一项"));
        assert!(plain.contains("链接 图"));
        assert!(plain.contains("A\tB"));
        assert!(plain.contains("1\t2"));
        assert!(plain.contains("let x = 1;"));
        assert!(!plain.contains("**"));
        assert!(!plain.contains("]("));
    }

    #[test]
    fn pdf_failure_returns_graceful_notice() {
        let preview = parse_office_or_pdf("broken.pdf", b"not a pdf");
        match preview {
            OfficePreview::Pdf {
                page_count,
                rendered_pages,
                notice,
            } => {
                assert_eq!(page_count, 0);
                assert!(rendered_pages.is_empty());
                let notice = notice.expect("notice should be set");
                #[cfg(not(any(target_os = "macos", windows)))]
                assert_eq!(notice, PDF_UNSUPPORTED_NOTICE);
                #[cfg(any(target_os = "macos", windows))]
                assert!(!notice.is_empty());
            }
            other => panic!("expected Pdf, got {other:?}"),
        }
        assert!(render_pdf_page(b"not a pdf", 0, 1.0).is_err());
    }

    #[test]
    fn unsupported_extension_and_corrupted_archives_are_graceful() {
        let unknown = parse_office_or_pdf("archive.zip", b"PK");
        assert!(matches!(unknown, OfficePreview::Unsupported { .. }));

        let broken_docx = parse_office_or_pdf("broken.docx", b"not a zip");
        assert!(matches!(broken_docx, OfficePreview::Unsupported { .. }));

        let broken_xlsx = parse_office_or_pdf("broken.xlsx", b"not a zip");
        assert!(matches!(broken_xlsx, OfficePreview::Unsupported { .. }));

        let broken_pptx = parse_office_or_pdf("broken.pptx", b"not a zip");
        assert!(matches!(broken_pptx, OfficePreview::Unsupported { .. }));
    }

    #[test]
    fn preview_file_names_are_sanitized_for_temp_directory() {
        assert_eq!(sanitize_preview_file_name("../../evil name?.pdf"), "evil name_.pdf");
        assert_eq!(sanitize_preview_file_name("C:\\docs\\报告.docx"), "报告.docx");
        assert_eq!(sanitize_preview_file_name(".."), "preview.bin");
        assert_eq!(sanitize_preview_file_name("  "), "preview.bin");
        let long = format!("{}.pdf", "长".repeat(200));
        let safe = sanitize_preview_file_name(&long);
        assert!(safe.chars().count() <= 120);
        assert!(safe.ends_with(".pdf"));
    }
}
