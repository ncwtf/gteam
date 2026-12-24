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
    /// Safely converted HTML markup (`.html` / `.htm`): scripts/styles/inline event payloads are
    /// stripped and only structural rich text is emitted as Markdown.
    HtmlSafe {
        markdown: String,
        plain_text: String,
    },
    /// Safely rasterized SVG image plus the original source for code editing.
    SvgRaster {
        width: u32,
        height: u32,
        rgba: Vec<u8>,
        source: String,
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
            OfficePreview::HtmlSafe { plain_text, .. } => plain_text.clone(),
            OfficePreview::SvgRaster {
                width,
                height,
                source,
                ..
            } => {
                if source.trim().is_empty() {
                    format!("SVG 图片（{width}×{height}）")
                } else {
                    source.clone()
                }
            }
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

/// Returns `true` when the file extension has a built-in preview parser in this module
/// (Office containers, spreadsheets, PDF, HTML and SVG).
pub fn is_office_or_pdf_extension(file_name: &str) -> bool {
    matches!(
        file_extension(file_name).as_str(),
        "docx"
            | "docm"
            | "dotx"
            | "dotm"
            | "epub"
            | "xlsx"
            | "xlsm"
            | "csv"
            | "tsv"
            | "tab"
            | "pdf"
            | "pptx"
            | "pptm"
            | "doc"
            | "xls"
            | "ppt"
            | "html"
            | "htm"
            | "xhtml"
            | "svg"
    )
}

/// Parse an Office or PDF file by extension.
///
/// Never panics; corrupted or unsupported inputs map to [`OfficePreview::Unsupported`].
pub fn parse_office_or_pdf(file_name: &str, bytes: &[u8]) -> OfficePreview {
    let ext = file_extension(file_name);
    match ext.as_str() {
        "docx" | "docm" | "dotx" | "dotm" => parse_docx(bytes),
        "epub" => parse_epub(bytes),
        "html" | "htm" | "xhtml" => parse_html_safe(bytes),
        "svg" => parse_svg_raster(bytes),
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

// ---------------------------------------------------------------------------
// Safe HTML -> Markdown conversion
// ---------------------------------------------------------------------------

/// Maximum nesting depth kept while converting untrusted HTML.
const MAX_HTML_DEPTH: usize = 128;
/// Maximum rendered SVG side length (matches the image preview clamp).
const MAX_SVG_RENDER_SIDE: u32 = 2048;

/// Tags whose entire subtree (including inner text) is discarded.
const HTML_STRIP_CONTENT_TAGS: &[&str] = &[
    "script", "style", "noscript", "iframe", "object", "embed", "template", "head", "title",
    "meta", "link", "base", "frameset",
];

/// HTML void elements that never have children.
const HTML_VOID_TAGS: &[&str] = &[
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source",
    "track", "wbr",
];

#[derive(Debug, Clone)]
enum HtmlNode {
    Element {
        name: String,
        attrs: Vec<(String, String)>,
        children: Vec<HtmlNode>,
    },
    Text(String),
}

enum HtmlToken {
    Start {
        name: String,
        attrs: Vec<(String, String)>,
        self_closing: bool,
    },
    End {
        name: String,
    },
    Text(String),
}

fn decode_named_entity(name: &str) -> Option<&'static str> {
    let value = match name {
        "amp" => "&",
        "lt" => "<",
        "gt" => ">",
        "quot" => "\"",
        "apos" => "'",
        "nbsp" => " ",
        "copy" => "©",
        "reg" => "®",
        "trade" => "™",
        "hellip" => "…",
        "mdash" => "—",
        "ndash" => "–",
        "lsquo" => "‘",
        "rsquo" => "’",
        "ldquo" => "“",
        "rdquo" => "”",
        "times" => "×",
        "divide" => "÷",
        "middot" => "·",
        _ => return None,
    };
    Some(value)
}

/// Decodes common named entities plus decimal and hexadecimal numeric character references.
fn decode_html_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(at) = rest.find('&') {
        out.push_str(&rest[..at]);
        rest = &rest[at + 1..];
        let semi = rest.find(';').filter(|&idx| idx > 0 && idx <= 12);
        if let Some(idx) = semi {
            let entity = &rest[..idx];
            if let Some(decoded) = decode_named_entity(entity) {
                out.push_str(decoded);
                rest = &rest[idx + 1..];
                continue;
            }
            if let Some(number) = entity.strip_prefix('#') {
                let code = if let Some(hex) = number.strip_prefix(['x', 'X']) {
                    u32::from_str_radix(hex, 16).ok()
                } else {
                    number.parse::<u32>().ok()
                };
                if let Some(ch) = code.and_then(char::from_u32) {
                    out.push(ch);
                    rest = &rest[idx + 1..];
                    continue;
                }
            }
        }
        out.push('&');
    }
    out.push_str(rest);
    out
}

fn find_closing_tag(haystack: &str, name: &str) -> Option<usize> {
    let lower = haystack.to_ascii_lowercase();
    let needle = format!("</{name}");
    let mut from = 0usize;
    while let Some(at) = lower[from..].find(&needle) {
        let pos = from + at;
        let after = pos + needle.len();
        let boundary = lower
            .as_bytes()
            .get(after)
            .is_none_or(|byte| byte.is_ascii_whitespace() || *byte == b'>');
        if boundary {
            return match haystack[after..].find('>') {
                Some(gt) => Some(after + gt + 1),
                None => Some(haystack.len()),
            };
        }
        from = pos + 2;
    }
    None
}

fn tokenize_html(input: &str) -> Vec<HtmlToken> {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut tokens = Vec::new();
    let mut i = 0usize;
    while i < len {
        if bytes[i] != b'<' {
            let end = input[i..].find('<').map(|at| i + at).unwrap_or(len);
            let text = decode_html_entities(&input[i..end]);
            if !text.is_empty() {
                tokens.push(HtmlToken::Text(text));
            }
            i = end;
            continue;
        }
        if input[i..].starts_with("<!--") {
            i += 4;
            i = match input[i..].find("-->") {
                Some(at) => i + at + 3,
                None => len,
            };
            continue;
        }
        if input[i..].starts_with("<![CDATA[") {
            i += 9;
            match input[i..].find("]]>") {
                Some(at) => {
                    let text = decode_html_entities(&input[i..i + at]);
                    if !text.is_empty() {
                        tokens.push(HtmlToken::Text(text));
                    }
                    i += at + 3;
                }
                None => i = len,
            }
            continue;
        }
        if input[i..].starts_with("<!") || input[i..].starts_with("<?") {
            i = match input[i..].find('>') {
                Some(at) => i + at + 1,
                None => len,
            };
            continue;
        }
        if input[i..].starts_with("</") {
            let start = i + 2;
            match input[start..].find('>') {
                Some(at) => {
                    let name = input[start..start + at].trim().to_ascii_lowercase();
                    if !name.is_empty() {
                        tokens.push(HtmlToken::End { name });
                    }
                    i = start + at + 1;
                }
                None => break,
            }
            continue;
        }
        let next = i + 1;
        if next >= len || !bytes[next].is_ascii_alphabetic() {
            tokens.push(HtmlToken::Text("<".to_string()));
            i += 1;
            continue;
        }
        let mut j = next;
        while j < len
            && (bytes[j].is_ascii_alphanumeric() || matches!(bytes[j], b'-' | b':' | b'_'))
        {
            j += 1;
        }
        let name = input[next..j].to_ascii_lowercase();
        let mut attrs: Vec<(String, String)> = Vec::new();
        let mut self_closing = false;
        let mut closed = false;
        while j < len {
            while j < len && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j >= len {
                break;
            }
            if bytes[j] == b'>' {
                j += 1;
                closed = true;
                break;
            }
            if bytes[j] == b'/' {
                if j + 1 < len && bytes[j + 1] == b'>' {
                    self_closing = true;
                    j += 2;
                    closed = true;
                    break;
                }
                j += 1;
                continue;
            }
            let attr_start = j;
            while j < len
                && !bytes[j].is_ascii_whitespace()
                && !matches!(bytes[j], b'=' | b'>' | b'/')
            {
                j += 1;
            }
            if j == attr_start {
                j += 1;
                continue;
            }
            let attr_name = input[attr_start..j].to_ascii_lowercase();
            let mut k = j;
            while k < len && bytes[k].is_ascii_whitespace() {
                k += 1;
            }
            let mut value = String::new();
            if k < len && bytes[k] == b'=' {
                k += 1;
                while k < len && bytes[k].is_ascii_whitespace() {
                    k += 1;
                }
                if k < len && (bytes[k] == b'"' || bytes[k] == b'\'') {
                    let quote = bytes[k];
                    k += 1;
                    let value_start = k;
                    while k < len && bytes[k] != quote {
                        k += 1;
                    }
                    value = decode_html_entities(&input[value_start..k]);
                    if k < len {
                        k += 1;
                    }
                } else {
                    let value_start = k;
                    while k < len && !bytes[k].is_ascii_whitespace() && bytes[k] != b'>' {
                        k += 1;
                    }
                    value = decode_html_entities(&input[value_start..k]);
                }
            }
            attrs.push((attr_name, value));
            j = k;
        }
        if !closed {
            break;
        }
        i = j;
        if HTML_VOID_TAGS.contains(&name.as_str()) {
            tokens.push(HtmlToken::Start {
                name,
                attrs,
                self_closing: true,
            });
            continue;
        }
        if !self_closing && HTML_STRIP_CONTENT_TAGS.contains(&name.as_str()) {
            i = match find_closing_tag(&input[i..], &name) {
                Some(consumed) => i + consumed,
                None => len,
            };
            continue;
        }
        tokens.push(HtmlToken::Start {
            name,
            attrs,
            self_closing,
        });
    }
    tokens
}

type OpenHtmlElement = (String, Vec<(String, String)>, Vec<HtmlNode>);

fn html_push_node(stack: &mut Vec<OpenHtmlElement>, roots: &mut Vec<HtmlNode>, node: HtmlNode) {
    if let Some(top) = stack.last_mut() {
        top.2.push(node);
    } else {
        roots.push(node);
    }
}

fn html_close_top(stack: &mut Vec<OpenHtmlElement>, roots: &mut Vec<HtmlNode>) {
    if let Some((name, attrs, children)) = stack.pop() {
        html_push_node(
            stack,
            roots,
            HtmlNode::Element {
                name,
                attrs,
                children,
            },
        );
    }
}

fn html_close_named(stack: &mut Vec<OpenHtmlElement>, roots: &mut Vec<HtmlNode>, name: &str) {
    let Some(position) = stack.iter().rposition(|(open, _, _)| open == name) else {
        return;
    };
    while stack.len() > position {
        html_close_top(stack, roots);
    }
}

fn html_auto_close_for_open(stack: &mut Vec<OpenHtmlElement>, roots: &mut Vec<HtmlNode>, name: &str) {
    const P_CLOSING_TAGS: &[&str] = &[
        "address", "article", "aside", "blockquote", "div", "dl", "fieldset", "footer", "form",
        "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "main", "nav", "ol", "p", "pre",
        "section", "table", "ul",
    ];
    if P_CLOSING_TAGS.contains(&name) {
        while stack.last().is_some_and(|(open, _, _)| open == "p") {
            html_close_top(stack, roots);
        }
    }
    if name == "li" {
        if let Some(position) = stack.iter().rposition(|(open, _, _)| open == "li") {
            let nested_list_above = stack[position + 1..]
                .iter()
                .any(|(open, _, _)| open == "ul" || open == "ol");
            if !nested_list_above {
                while stack.len() > position {
                    html_close_top(stack, roots);
                }
            }
        }
    }
    if matches!(name, "td" | "th") {
        while stack
            .last()
            .is_some_and(|(open, _, _)| open == "td" || open == "th")
        {
            html_close_top(stack, roots);
        }
    }
    if name == "tr" {
        while stack
            .last()
            .is_some_and(|(open, _, _)| matches!(open.as_str(), "td" | "th" | "tr"))
        {
            html_close_top(stack, roots);
        }
    }
    if matches!(name, "thead" | "tbody" | "tfoot") {
        while stack.last().is_some_and(|(open, _, _)| {
            matches!(open.as_str(), "tr" | "td" | "th" | "thead" | "tbody" | "tfoot")
        }) {
            html_close_top(stack, roots);
        }
    }
    if name == "dt" || name == "dd" {
        while stack
            .last()
            .is_some_and(|(open, _, _)| open == "dt" || open == "dd")
        {
            html_close_top(stack, roots);
        }
    }
}

fn parse_html_tree(input: &str) -> Vec<HtmlNode> {
    let tokens = tokenize_html(input);
    let mut roots: Vec<HtmlNode> = Vec::new();
    let mut stack: Vec<OpenHtmlElement> = Vec::new();
    let mut ignored_depth = 0usize;

    for token in tokens {
        match token {
            HtmlToken::Text(text) => {
                html_push_node(&mut stack, &mut roots, HtmlNode::Text(text));
            }
            HtmlToken::Start {
                name,
                attrs,
                self_closing,
            } => {
                if ignored_depth > 0 {
                    if !self_closing {
                        ignored_depth += 1;
                    }
                    continue;
                }
                if stack.len() >= MAX_HTML_DEPTH {
                    if !self_closing {
                        ignored_depth += 1;
                    }
                    continue;
                }
                html_auto_close_for_open(&mut stack, &mut roots, &name);
                if self_closing {
                    html_push_node(
                        &mut stack,
                        &mut roots,
                        HtmlNode::Element {
                            name,
                            attrs,
                            children: Vec::new(),
                        },
                    );
                } else {
                    stack.push((name, attrs, Vec::new()));
                }
            }
            HtmlToken::End { name } => {
                if ignored_depth > 0 {
                    ignored_depth -= 1;
                    continue;
                }
                html_close_named(&mut stack, &mut roots, &name);
            }
        }
    }
    while !stack.is_empty() {
        html_close_top(&mut stack, &mut roots);
    }
    roots
}

fn is_stripped_html_tag(name: &str) -> bool {
    HTML_STRIP_CONTENT_TAGS.contains(&name)
}

fn is_block_html_tag(name: &str) -> bool {
    matches!(
        name,
        "address"
            | "article"
            | "aside"
            | "body"
            | "blockquote"
            | "caption"
            | "center"
            | "dd"
            | "details"
            | "dialog"
            | "dir"
            | "div"
            | "dl"
            | "dt"
            | "fieldset"
            | "figcaption"
            | "figure"
            | "footer"
            | "form"
            | "h1"
            | "h2"
            | "h3"
            | "h4"
            | "h5"
            | "h6"
            | "header"
            | "hgroup"
            | "hr"
            | "html"
            | "legend"
            | "li"
            | "main"
            | "menu"
            | "nav"
            | "ol"
            | "optgroup"
            | "option"
            | "p"
            | "pre"
            | "section"
            | "select"
            | "summary"
            | "table"
            | "tbody"
            | "td"
            | "textarea"
            | "tfoot"
            | "th"
            | "thead"
            | "tr"
            | "ul"
    )
}

fn append_collapsed_text(out: &mut String, text: &str) {
    let mut last_space = out.chars().last().is_some_and(char::is_whitespace);
    for ch in text.chars() {
        if ch.is_whitespace() {
            if !last_space {
                out.push(' ');
                last_space = true;
            }
        } else {
            out.push(ch);
            last_space = false;
        }
    }
}

fn normalize_inline(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut prev_space = false;
    for ch in input.chars() {
        match ch {
            '\n' => {
                while out.ends_with(' ') {
                    out.pop();
                }
                out.push('\n');
                prev_space = false;
            }
            ' ' | '\t' | '\r' => {
                if !prev_space && !out.is_empty() && !out.ends_with('\n') {
                    out.push(' ');
                }
                prev_space = true;
            }
            _ => {
                out.push(ch);
                prev_space = false;
            }
        }
    }
    out
}

fn collect_pre_text(nodes: &[HtmlNode]) -> String {
    let mut out = String::new();
    for node in nodes {
        match node {
            HtmlNode::Text(text) => out.push_str(text),
            HtmlNode::Element {
                name, children, ..
            } => match name.as_str() {
                "br" => out.push('\n'),
                other if is_stripped_html_tag(other) => {}
                _ => out.push_str(&collect_pre_text(children)),
            },
        }
    }
    out
}

fn sanitize_html_href(href: &str) -> Option<String> {
    let cleaned: String = href
        .trim()
        .chars()
        .filter(|ch| !ch.is_control())
        .collect();
    if cleaned.is_empty() {
        return None;
    }
    let lower = cleaned.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return None;
    }
    let rest = lower.split_once("://").map(|(_, rest)| rest).unwrap_or("");
    if rest.is_empty() || rest.starts_with('/') {
        return None;
    }
    Some(cleaned)
}

fn markdown_link_url(url: &str) -> String {
    url.chars()
        .filter_map(|ch| match ch {
            ' ' => Some("%20".to_string()),
            '(' => Some("%28".to_string()),
            ')' => Some("%29".to_string()),
            '\n' | '\r' => None,
            other => Some(other.to_string()),
        })
        .collect()
}

fn wrap_emphasis(inner: String, marker: &str) -> String {
    let trimmed = inner.trim();
    if trimmed.is_empty() {
        return inner;
    }
    format!("{marker}{trimmed}{marker}")
}

fn inline_code(text: &str) -> String {
    let cleaned: String = text
        .chars()
        .map(|ch| if matches!(ch, '\n' | '\r' | '\t') { ' ' } else { ch })
        .collect();
    let cleaned = cleaned.trim();
    if cleaned.is_empty() {
        return String::new();
    }
    let longest = cleaned.split(|ch| ch != '`').map(str::len).max().unwrap_or(0);
    let fence = "`".repeat(longest + 1);
    if cleaned.starts_with('`')
        || cleaned.ends_with('`')
        || (cleaned.starts_with(' ') && cleaned.ends_with(' '))
    {
        format!("{fence} {cleaned} {fence}")
    } else {
        format!("{fence}{cleaned}{fence}")
    }
}

fn pre_language(attrs: &[(String, String)], children: &[HtmlNode]) -> String {
    let mut candidates: Vec<&str> = Vec::new();
    for (key, value) in attrs {
        if key == "class" {
            candidates.push(value.as_str());
        }
    }
    for child in children {
        if let HtmlNode::Element {
            name,
            attrs: child_attrs,
            ..
        } = child
            && name == "code"
        {
            for (key, value) in child_attrs {
                if key == "class" {
                    candidates.push(value.as_str());
                }
            }
        }
    }
    for classes in candidates {
        for class in classes.split_whitespace() {
            let lower = class.to_ascii_lowercase();
            let lang = lower
                .strip_prefix("language-")
                .or_else(|| lower.strip_prefix("lang-"));
            if let Some(lang) = lang {
                let sanitized: String = lang
                    .chars()
                    .filter(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '+' | '#' | '_' | '-'))
                    .collect();
                if !sanitized.is_empty() {
                    return sanitized;
                }
            }
        }
    }
    String::new()
}

fn render_inline_element(
    name: &str,
    attrs: &[(String, String)],
    children: &[HtmlNode],
    depth: usize,
) -> String {
    if depth > MAX_HTML_DEPTH || is_stripped_html_tag(name) {
        return String::new();
    }
    match name {
        "br" => "\n".to_string(),
        "strong" | "b" => wrap_emphasis(render_inline_nodes(children, depth + 1), "**"),
        "em" | "i" | "cite" | "dfn" | "var" => {
            wrap_emphasis(render_inline_nodes(children, depth + 1), "*")
        }
        "del" | "s" | "strike" => {
            wrap_emphasis(render_inline_nodes(children, depth + 1), "~~")
        }
        "code" | "kbd" | "samp" | "tt" => inline_code(&collect_pre_text(children)),
        "a" => {
            let text = render_inline_nodes(children, depth + 1);
            let label = text.trim();
            let href = attrs
                .iter()
                .find(|(key, _)| key == "href")
                .map(|(_, value)| value.as_str())
                .and_then(sanitize_html_href);
            match (href, label.is_empty()) {
                (Some(url), false) => {
                    let escaped_label = label.replace(']', "\\]");
                    format!("[{escaped_label}]({})", markdown_link_url(&url))
                }
                _ => text,
            }
        }
        "img" => attrs
            .iter()
            .find(|(key, _)| key == "alt")
            .map(|(_, value)| normalize_inline(value))
            .unwrap_or_default(),
        _ => render_inline_nodes(children, depth + 1),
    }
}

fn render_inline_nodes(nodes: &[HtmlNode], depth: usize) -> String {
    if depth > MAX_HTML_DEPTH {
        return String::new();
    }
    let mut out = String::new();
    for node in nodes {
        match node {
            HtmlNode::Text(text) => append_collapsed_text(&mut out, text),
            HtmlNode::Element {
                name,
                attrs,
                children,
            } => {
                if is_stripped_html_tag(name) {
                    continue;
                }
                if is_block_html_tag(name) {
                    let mut blocks = Vec::new();
                    render_block_element(name, attrs, children, depth + 1, &mut blocks);
                    let joined = normalize_inline(&blocks.join(" "));
                    if !joined.trim().is_empty() {
                        if !out.is_empty()
                            && !out.ends_with(char::is_whitespace)
                            && !joined.starts_with(char::is_whitespace)
                        {
                            out.push(' ');
                        }
                        out.push_str(&joined);
                    }
                } else {
                    out.push_str(&render_inline_element(name, attrs, children, depth + 1));
                }
            }
        }
    }
    normalize_inline(&out)
}

fn render_list(
    ordered: bool,
    attrs: &[(String, String)],
    children: &[HtmlNode],
    depth: usize,
) -> String {
    if depth > MAX_HTML_DEPTH {
        return String::new();
    }
    let start: u64 = if ordered {
        attrs
            .iter()
            .find(|(key, _)| key == "start")
            .and_then(|(_, value)| value.trim().parse().ok())
            .unwrap_or(1)
    } else {
        1
    };
    let mut items: Vec<String> = Vec::new();
    let mut index = start;
    for child in children {
        match child {
            HtmlNode::Text(text) => {
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    let marker = if ordered {
                        format!("{index}. ")
                    } else {
                        "- ".to_string()
                    };
                    items.push(format!("{marker}{trimmed}"));
                    if ordered {
                        index += 1;
                    }
                }
            }
            HtmlNode::Element {
                name,
                attrs: child_attrs,
                children: li_children,
            } => {
                if name == "li" {
                    let blocks = render_blocks(li_children, depth + 1);
                    if blocks.is_empty() {
                        if ordered {
                            index += 1;
                        }
                        continue;
                    }
                    let marker = if ordered {
                        format!("{index}. ")
                    } else {
                        "- ".to_string()
                    };
                    let indent = " ".repeat(marker.len());
                    let mut lines: Vec<String> = Vec::new();
                    for (block_index, block) in blocks.iter().enumerate() {
                        for (line_index, line) in block.lines().enumerate() {
                            if block_index == 0 && line_index == 0 {
                                lines.push(format!("{marker}{line}"));
                            } else if line.trim().is_empty() {
                                lines.push(String::new());
                            } else {
                                lines.push(format!("{indent}{line}"));
                            }
                        }
                    }
                    items.push(lines.join("\n"));
                    if ordered {
                        index += 1;
                    }
                } else if name == "ul" || name == "ol" {
                    let nested = render_list(name == "ol", child_attrs, li_children, depth + 1);
                    if !nested.is_empty() {
                        items.push(nested);
                    }
                } else {
                    let mut blocks = Vec::new();
                    render_block_element(name, child_attrs, li_children, depth + 1, &mut blocks);
                    if !blocks.is_empty() {
                        let marker = if ordered {
                            format!("{index}. ")
                        } else {
                            "- ".to_string()
                        };
                        let indent = " ".repeat(marker.len());
                        let mut lines: Vec<String> = Vec::new();
                        for (block_index, block) in blocks.iter().enumerate() {
                            for (line_index, line) in block.lines().enumerate() {
                                if block_index == 0 && line_index == 0 {
                                    lines.push(format!("{marker}{line}"));
                                } else if line.trim().is_empty() {
                                    lines.push(String::new());
                                } else {
                                    lines.push(format!("{indent}{line}"));
                                }
                            }
                        }
                        items.push(lines.join("\n"));
                        if ordered {
                            index += 1;
                        }
                    }
                }
            }
        }
    }
    items.join("\n")
}

fn collect_table_rows(nodes: &[HtmlNode], rows: &mut Vec<Vec<String>>, depth: usize) {
    if depth > MAX_HTML_DEPTH {
        return;
    }
    for node in nodes {
        if let HtmlNode::Element {
            name, children, ..
        } = node
        {
            if name == "tr" {
                let mut cells = Vec::new();
                for cell in children {
                    if let HtmlNode::Element {
                        name: cell_name,
                        children: cell_children,
                        ..
                    } = cell
                        && (cell_name == "td" || cell_name == "th")
                    {
                        let text = render_inline_nodes(cell_children, depth + 1);
                        let text = text.trim().replace('\n', " ").replace('|', "\\|");
                        cells.push(text);
                    }
                }
                if !cells.is_empty() {
                    rows.push(cells);
                }
            } else if !is_stripped_html_tag(name) {
                collect_table_rows(children, rows, depth + 1);
            }
        }
    }
}

fn render_table(children: &[HtmlNode], depth: usize) -> Option<String> {
    let mut rows: Vec<Vec<String>> = Vec::new();
    collect_table_rows(children, &mut rows, depth);
    let columns = rows.iter().map(Vec::len).max().unwrap_or(0);
    if columns == 0 {
        return None;
    }
    let mut out = String::new();
    for (index, row) in rows.iter().enumerate() {
        out.push('|');
        for col in 0..columns {
            out.push(' ');
            out.push_str(row.get(col).map_or("", String::as_str));
            out.push_str(" |");
        }
        out.push('\n');
        if index == 0 {
            out.push('|');
            for _ in 0..columns {
                out.push_str(" --- |");
            }
            out.push('\n');
        }
    }
    while out.ends_with('\n') {
        out.pop();
    }
    Some(out)
}

fn render_block_element(
    name: &str,
    attrs: &[(String, String)],
    children: &[HtmlNode],
    depth: usize,
    blocks: &mut Vec<String>,
) {
    if depth > MAX_HTML_DEPTH || is_stripped_html_tag(name) {
        return;
    }
    match name {
        "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => {
            let level = usize::from(name.as_bytes()[1] - b'0');
            let text = render_inline_nodes(children, depth + 1);
            let text = text.replace('\n', " ");
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                blocks.push(format!("{} {trimmed}", "#".repeat(level)));
            }
        }
        "ul" | "ol" | "menu" => {
            let list = render_list(name == "ol", attrs, children, depth + 1);
            if !list.is_empty() {
                blocks.push(list);
            }
        }
        "blockquote" => {
            let inner = render_blocks(children, depth + 1);
            if !inner.is_empty() {
                let text = inner.join("\n\n");
                let quoted = text
                    .lines()
                    .map(|line| {
                        if line.trim().is_empty() {
                            ">".to_string()
                        } else {
                            format!("> {line}")
                        }
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                blocks.push(quoted);
            }
        }
        "pre" => {
            let text = collect_pre_text(children);
            let text = text.trim_matches('\n');
            if !text.is_empty() {
                let longest = text
                    .split(|ch| ch != '`')
                    .map(str::len)
                    .max()
                    .unwrap_or(0);
                let fence = "`".repeat((longest + 1).max(3));
                let lang = pre_language(attrs, children);
                blocks.push(format!("{fence}{lang}\n{text}\n{fence}"));
            }
        }
        "table" => {
            if let Some(table) = render_table(children, depth + 1) {
                blocks.push(table);
            }
        }
        "hr" => blocks.push("---".to_string()),
        _ => {
            let mut inner = render_blocks(children, depth + 1);
            blocks.append(&mut inner);
        }
    }
}

fn render_blocks(nodes: &[HtmlNode], depth: usize) -> Vec<String> {
    if depth > MAX_HTML_DEPTH {
        return Vec::new();
    }
    let mut blocks: Vec<String> = Vec::new();
    let mut inline = String::new();
    let flush_inline = |blocks: &mut Vec<String>, inline: &mut String| {
        let text = normalize_inline(inline);
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            blocks.push(trimmed.to_string());
        }
        inline.clear();
    };
    for node in nodes {
        match node {
            HtmlNode::Text(text) => append_collapsed_text(&mut inline, text),
            HtmlNode::Element {
                name,
                attrs,
                children,
            } => {
                if is_stripped_html_tag(name) {
                    continue;
                }
                if is_block_html_tag(name) {
                    flush_inline(&mut blocks, &mut inline);
                    render_block_element(name, attrs, children, depth + 1, &mut blocks);
                } else {
                    inline.push_str(&render_inline_element(name, attrs, children, depth + 1));
                }
            }
        }
    }
    flush_inline(&mut blocks, &mut inline);
    blocks
}

fn html_to_markdown(html: &str) -> String {
    let nodes = parse_html_tree(html);
    let blocks = render_blocks(&nodes, 0);
    if blocks.is_empty() {
        return String::new();
    }
    let mut out = blocks.join("\n\n");
    out.push('\n');
    out
}

fn parse_html_safe(bytes: &[u8]) -> OfficePreview {
    let html = decode_text(bytes);
    let markdown = html_to_markdown(&html);
    let plain_text = markdown_to_plain_text(&markdown);
    OfficePreview::HtmlSafe {
        markdown,
        plain_text,
    }
}

fn parse_svg_raster(bytes: &[u8]) -> OfficePreview {
    let source = decode_text(bytes);
    match winc_preview::svg::load(&source, None, None) {
        Ok(picture) => {
            let width = picture.width.clamp(1, MAX_SVG_RENDER_SIDE);
            let height = picture.height.clamp(1, MAX_SVG_RENDER_SIDE);
            let pixels = picture.render(width, height);
            let expected = (pixels.width as usize)
                .checked_mul(pixels.height as usize)
                .and_then(|pixels| pixels.checked_mul(4));
            if pixels.width == 0
                || pixels.height == 0
                || expected != Some(pixels.rgba.len())
            {
                return OfficePreview::Unsupported {
                    error: "SVG 渲染结果无效".to_string(),
                };
            }
            OfficePreview::SvgRaster {
                width: pixels.width,
                height: pixels.height,
                rgba: pixels.rgba,
                source,
            }
        }
        Err(error) => OfficePreview::Unsupported {
            error: format!("无法解析 SVG 文件：{error}"),
        },
    }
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

    #[test]
    fn html_preview_strips_scripts_and_converts_structure_safely() {
        let html = r#"<!DOCTYPE html>
<html><head><title>Page</title><style>body{color:red}</style></head>
<body>
<script>alert(1)</script>
<h1>Hello &amp; Welcome</h1>
<p>Line one<br>Line two &lt;tag&gt; &#39;quoted&#39; &nbsp;end</p>
<p><strong>bold</strong> and <em>italic</em> and <a href="https://example.com/a?x=1">safe link</a></p>
<p><a href="javascript:alert(2)">bad link</a> <a href="data:text/html,<script>">data link</a></p>
<ul><li>First</li><li>Second</li></ul>
<ol><li>One</li><li>Two</li></ol>
<blockquote>Quote text</blockquote>
<pre><code class="language-rust">fn main() { let x = 1; }</code></pre>
<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>
<noscript>NO SCRIPT</noscript>
<iframe src="https://evil.example"></iframe>
<object data="x">OBJECT TEXT</object>
<embed src="x">
</body></html>"#;
        let preview = parse_office_or_pdf("page.html", html.as_bytes());
        match preview {
            OfficePreview::HtmlSafe {
                markdown,
                plain_text,
            } => {
                assert!(!markdown.contains("alert(1)"), "markdown: {markdown}");
                assert!(!markdown.contains("alert(2)"), "markdown: {markdown}");
                assert!(!markdown.contains("body{color:red}"));
                assert!(!markdown.contains("NO SCRIPT"));
                assert!(!markdown.contains("OBJECT TEXT"));
                assert!(!markdown.contains("javascript:"));
                assert!(!markdown.contains("data:text/html"));
                assert!(!markdown.contains("&lt;"));
                assert!(!markdown.contains("&amp;"));
                assert!(!markdown.contains("Page"));
                assert!(markdown.contains("# Hello & Welcome"), "markdown: {markdown}");
                assert!(
                    markdown.contains("Line one\nLine two <tag> 'quoted' end"),
                    "markdown: {markdown}"
                );
                assert!(markdown.contains("**bold**"), "markdown: {markdown}");
                assert!(markdown.contains("*italic*"), "markdown: {markdown}");
                assert!(
                    markdown.contains("[safe link](https://example.com/a?x=1)"),
                    "markdown: {markdown}"
                );
                assert!(markdown.contains("- First\n- Second"), "markdown: {markdown}");
                assert!(markdown.contains("1. One\n2. Two"), "markdown: {markdown}");
                assert!(markdown.contains("> Quote text"), "markdown: {markdown}");
                assert!(markdown.contains("```rust"), "markdown: {markdown}");
                assert!(markdown.contains("fn main() { let x = 1; }"));
                assert!(markdown.contains("| A | B |"), "markdown: {markdown}");
                assert!(markdown.contains("| --- | --- |"), "markdown: {markdown}");
                assert!(markdown.contains("| 1 | 2 |"), "markdown: {markdown}");
                assert!(markdown.contains("bad link"));
                assert!(plain_text.contains("Hello & Welcome"));
                assert!(!plain_text.contains("alert"));
                assert!(!plain_text.contains("NO SCRIPT"));
                assert!(!plain_text.contains("Winc"));
                assert!(!plain_text.contains("CPUI"));
            }
            other => panic!("expected HtmlSafe, got {other:?}"),
        }
    }

    #[test]
    fn html_preview_handles_unclosed_tags_and_numeric_entities() {
        let html = "<div><p>Alpha<p>Beta &amp; &#x4E2D;&#25991;</div><br>Gamma";
        let preview = parse_office_or_pdf("/tmp/notes.HTM", html.as_bytes());
        match preview {
            OfficePreview::HtmlSafe {
                markdown,
                plain_text,
            } => {
                assert!(markdown.contains("Alpha"), "markdown: {markdown}");
                assert!(markdown.contains("Beta & 中文"), "markdown: {markdown}");
                assert!(markdown.contains("Gamma"), "markdown: {markdown}");
                assert!(plain_text.contains("中文"));
            }
            other => panic!("expected HtmlSafe, got {other:?}"),
        }
        assert!(is_office_or_pdf_extension("page.html"));
        assert!(is_office_or_pdf_extension("page.HTM"));
        assert!(is_office_or_pdf_extension("icon.svg"));
        assert!(is_office_or_pdf_extension("report.docx"));
        assert!(!is_office_or_pdf_extension("archive.zip"));
    }

    #[test]
    fn svg_preview_rasterizes_safely_and_preserves_source() {
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><script>alert(1)</script><rect width="2" height="2" fill="#ff0000"/></svg>"##;
        let preview = parse_office_or_pdf("icon.svg", svg.as_bytes());
        match preview {
            OfficePreview::SvgRaster {
                width,
                height,
                rgba,
                source,
            } => {
                assert_eq!((width, height), (2, 2));
                assert_eq!(rgba.len(), 2 * 2 * 4);
                assert_eq!(source, svg);
                assert!(rgba[0] > 200, "pixel={:?}", &rgba[..4]);
                assert!(rgba[3] > 200, "pixel={:?}", &rgba[..4]);
            }
            other => panic!("expected SvgRaster, got {other:?}"),
        }
        let broken = parse_office_or_pdf("broken.svg", b"<not-svg>");
        assert!(matches!(broken, OfficePreview::Unsupported { .. }));
        let unparsable = parse_office_or_pdf("broken.svg", b"not xml at all");
        assert!(matches!(unparsable, OfficePreview::Unsupported { .. }));
    }

    #[test]
    fn html_and_svg_preview_plain_text_variants() {
        let html = OfficePreview::HtmlSafe {
            markdown: "# Title\n\nBody".into(),
            plain_text: "Title\n\nBody".into(),
        };
        assert_eq!(html.plain_text(), "Title\n\nBody");
        let svg = OfficePreview::SvgRaster {
            width: 2,
            height: 2,
            rgba: vec![0; 16],
            source: "<svg/>".into(),
        };
        assert_eq!(svg.plain_text(), "<svg/>");
        let empty_svg = OfficePreview::SvgRaster {
            width: 3,
            height: 4,
            rgba: Vec::new(),
            source: "  ".into(),
        };
        assert!(empty_svg.plain_text().contains("3×4"));
    }
}
