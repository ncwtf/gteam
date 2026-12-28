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

/// Cell alignment hint: pure numbers right-align, text left-aligns.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CellAlign {
    Left,
    Right,
}

/// Default bounds for computed spreadsheet column widths.
pub const SHEET_MIN_COLUMN_WIDTH: f32 = 64.0;
pub const SHEET_MAX_COLUMN_WIDTH: f32 = 280.0;
/// Cell padding added around measured text width.
pub const SHEET_CELL_PADDING_PX: f32 = 20.0;
/// Approximate display widths used for column sizing.
pub const SHEET_ASCII_CHAR_WIDTH_PX: f32 = 8.0;
pub const SHEET_CJK_CHAR_WIDTH_PX: f32 = 14.0;

/// Returns `true` when `value` is a pure number: integers, floats, percentages, currency
/// amounts (`¥100`, `$99.90`) or comma-grouped numbers (`1,234.56`, `-42.5%`).
pub fn is_numeric_cell(value: &str) -> bool {
    let mut text = value.trim();
    if text.is_empty() {
        return false;
    }
    // Percent sign (trailing) and currency symbols (leading, before or after the sign).
    if let Some(rest) = text.strip_suffix('%') {
        text = rest.trim_end();
    }
    if let Some(rest) = text.strip_prefix(['+', '-']) {
        text = rest.trim_start();
    }
    if let Some(rest) = text.strip_prefix(['¥', '￥', '$', '€', '£']) {
        text = rest.trim_start();
    }
    if let Some(rest) = text.strip_prefix(['+', '-']) {
        text = rest.trim_start();
    }
    if text.is_empty() {
        return false;
    }
    let cleaned: String = text.chars().filter(|&ch| ch != ',').collect();
    if cleaned.is_empty()
        || !cleaned
            .chars()
            .all(|ch| ch.is_ascii_digit() || matches!(ch, '.' | 'e' | 'E' | '+' | '-'))
        || !cleaned.chars().any(|ch| ch.is_ascii_digit())
    {
        return false;
    }
    cleaned.parse::<f64>().is_ok_and(f64::is_finite)
}

/// Right-aligns pure numeric cells and left-aligns everything else.
pub fn cell_alignment(value: &str) -> CellAlign {
    if is_numeric_cell(value) {
        CellAlign::Right
    } else {
        CellAlign::Left
    }
}

fn is_wide_display_char(ch: char) -> bool {
    matches!(
        ch as u32,
        0x1100..=0x115F
            | 0x2E80..=0xA4CF
            | 0xAC00..=0xD7A3
            | 0xF900..=0xFAFF
            | 0xFE30..=0xFE4F
            | 0xFF00..=0xFF60
            | 0xFFE0..=0xFFE6
            | 0x1F300..=0x1FAFF
            | 0x20000..=0x3FFFD
    )
}

fn display_text_width_px(text: &str) -> f32 {
    text.chars()
        .map(|ch| match ch {
            '\t' => 32.0,
            _ if is_wide_display_char(ch) => SHEET_CJK_CHAR_WIDTH_PX,
            _ => SHEET_ASCII_CHAR_WIDTH_PX,
        })
        .sum()
}

/// Computes per-column pixel widths using CJK (~14px) and ASCII (~8px) character estimates plus
/// cell padding, clamped to `[min_px, max_px]`.
pub fn compute_sheet_column_widths(rows: &[Vec<String>], min_px: f32, max_px: f32) -> Vec<f32> {
    let columns = rows.iter().map(Vec::len).max().unwrap_or(0);
    if columns == 0 {
        return Vec::new();
    }
    let min_px = if min_px.is_finite() && min_px > 0.0 {
        min_px
    } else {
        SHEET_MIN_COLUMN_WIDTH
    };
    let max_px = if max_px.is_finite() && max_px >= min_px {
        max_px
    } else {
        SHEET_MAX_COLUMN_WIDTH.max(min_px)
    };
    let mut widths = vec![min_px; columns];
    for row in rows {
        for (col, cell) in row.iter().enumerate().take(columns) {
            let required =
                (display_text_width_px(cell.trim()) + SHEET_CELL_PADDING_PX).clamp(min_px, max_px);
            if required > widths[col] {
                widths[col] = required;
            }
        }
    }
    widths
}

/// Heuristically detects whether the first row is a header row: it must be non-empty, contain no
/// numeric-only cells, and be followed by at least one non-empty data row.
pub fn detect_header_row(rows: &[Vec<String>]) -> bool {
    if rows.len() < 2 {
        return false;
    }
    let first_cells: Vec<&str> = rows[0]
        .iter()
        .map(|cell| cell.trim())
        .filter(|cell| !cell.is_empty())
        .collect();
    if first_cells.is_empty() {
        return false;
    }
    if first_cells.iter().any(|cell| is_numeric_cell(cell)) {
        return false;
    }
    rows[1..]
        .iter()
        .any(|row| row.iter().any(|cell| !cell.trim().is_empty()))
}

impl SheetData {
    /// Whether the first row looks like a header row.
    pub fn has_header_row(&self) -> bool {
        detect_header_row(&self.rows)
    }

    /// 1-based row number for a zero-based `rows` index.
    pub fn row_number(&self, index: usize) -> usize {
        index + 1
    }

    /// Computed column widths for this sheet's rows.
    pub fn column_widths(&self) -> Vec<f32> {
        compute_sheet_column_widths(
            &self.rows,
            SHEET_MIN_COLUMN_WIDTH,
            SHEET_MAX_COLUMN_WIDTH,
        )
    }

    /// Cell text for `(row, col)`, returning an empty string when the row/column is absent.
    pub fn display_cell(&self, row: usize, col: usize) -> &str {
        self.rows
            .get(row)
            .and_then(|cells| cells.get(col))
            .map(String::as_str)
            .unwrap_or("")
    }

    /// Alignment hint for a cell (numeric right-aligned, text left-aligned).
    pub fn cell_alignment(&self, row: usize, col: usize) -> CellAlign {
        cell_alignment(self.display_cell(row, col))
    }
}

/// One alignment entry in a Word table.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum DocxAlign {
    #[default]
    Left,
    Center,
    Right,
}

fn normalize_table_row(mut cells: Vec<String>, columns: usize) -> Vec<String> {
    cells.truncate(columns);
    while cells.len() < columns {
        cells.push(String::new());
    }
    cells
}

/// Structured Word table with header row, column alignments and width helpers.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DocxTable {
    pub header: Vec<String>,
    pub rows: Vec<Vec<String>>,
    pub alignments: Vec<DocxAlign>,
    pub columns: usize,
    pub has_header: bool,
}

impl DocxTable {
    pub fn new(
        header: Vec<String>,
        rows: Vec<Vec<String>>,
        alignments: Vec<DocxAlign>,
        has_header: bool,
    ) -> Self {
        let columns = header
            .len()
            .max(rows.iter().map(Vec::len).max().unwrap_or(0));
        let header = normalize_table_row(header, columns);
        let rows: Vec<Vec<String>> = rows
            .into_iter()
            .map(|row| normalize_table_row(row, columns))
            .collect();
        let mut alignments = alignments;
        alignments.truncate(columns);
        while alignments.len() < columns {
            alignments.push(DocxAlign::Left);
        }
        Self {
            header,
            rows,
            alignments,
            columns,
            has_header,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.columns == 0
            || (self.rows.is_empty() && self.header.iter().all(|cell| cell.trim().is_empty()))
    }

    /// All rows in display order (header first when present).
    pub fn all_rows(&self) -> Vec<Vec<String>> {
        let mut all = Vec::with_capacity(self.rows.len() + usize::from(self.has_header));
        if self.has_header {
            all.push(self.header.clone());
        }
        all.extend(self.rows.iter().cloned());
        all
    }

    /// Computed column widths for bordered table layout.
    pub fn column_widths(&self) -> Vec<f32> {
        compute_sheet_column_widths(&self.all_rows(), 80.0, 320.0)
    }
}

/// Structured Word document block for clean reading-paper rendering.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DocxBlock {
    Heading {
        level: u8,
        text: String,
    },
    Paragraph {
        text: String,
    },
    ListItem {
        ordered: bool,
        level: usize,
        marker: String,
        text: String,
    },
    Table(DocxTable),
    Code {
        language: String,
        text: String,
    },
}

impl DocxBlock {
    pub fn is_heading(&self) -> bool {
        matches!(self, DocxBlock::Heading { .. })
    }

    pub fn heading_level(&self) -> Option<u8> {
        match self {
            DocxBlock::Heading { level, .. } => Some((*level).clamp(1, 6)),
            _ => None,
        }
    }
}

/// Word reading-paper layout constants.
pub const DOCX_PAPER_MAX_WIDTH: f32 = 760.0;
pub const DOCX_PAPER_PADDING_X: f32 = 56.0;
pub const DOCX_PAPER_PADDING_Y: f32 = 48.0;
pub const DOCX_BODY_FONT_SIZE: f32 = 15.0;
pub const DOCX_BODY_LINE_HEIGHT: f32 = 1.65;
pub const DOCX_PARAGRAPH_GAP: f32 = 12.0;
pub const DOCX_LIST_ITEM_GAP: f32 = 6.0;
pub const DOCX_LIST_INDENT_PER_LEVEL: f32 = 20.0;
pub const DOCX_TABLE_FONT_SIZE: f32 = 14.0;
pub const DOCX_TABLE_HEADER_TINT_LIGHT: u32 = 0xF1F5F9;
pub const DOCX_TABLE_HEADER_TINT_DARK: u32 = 0x1E293B;
pub const DOCX_TABLE_BORDER_LIGHT: u32 = 0xE2E8F0;
pub const DOCX_TABLE_BORDER_DARK: u32 = 0x334155;

/// Font size for a Word heading level (H1-H3 hierarchy, smaller levels H4-H6).
pub fn docx_heading_font_size(level: u8) -> f32 {
    match level.clamp(1, 6) {
        1 => 28.0,
        2 => 22.0,
        3 => 18.0,
        4 => 16.0,
        _ => 15.0,
    }
}

/// Tinted header row background for Word tables.
pub fn docx_table_header_color(dark: bool) -> u32 {
    if dark {
        DOCX_TABLE_HEADER_TINT_DARK
    } else {
        DOCX_TABLE_HEADER_TINT_LIGHT
    }
}

/// Border color for Word tables.
pub fn docx_table_border_color(dark: bool) -> u32 {
    if dark {
        DOCX_TABLE_BORDER_DARK
    } else {
        DOCX_TABLE_BORDER_LIGHT
    }
}

/// Clamps the reading-paper width to the centered ~760px document column.
pub fn docx_paper_width(available_width: f32) -> f32 {
    let available = if available_width.is_finite() && available_width > 0.0 {
        available_width
    } else {
        DOCX_PAPER_MAX_WIDTH
    };
    available.min(DOCX_PAPER_MAX_WIDTH)
}

/// Typography/spacing style for one [`DocxBlock`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DocxBlockStyle {
    pub font_size: f32,
    pub line_height: f32,
    pub margin_top: f32,
    pub margin_bottom: f32,
    pub indent: f32,
    pub bold: bool,
    pub is_heading: bool,
}

pub fn docx_block_style(block: &DocxBlock) -> DocxBlockStyle {
    match block {
        DocxBlock::Heading { level, .. } => {
            let level = (*level).clamp(1, 6);
            let (margin_top, margin_bottom) = match level {
                1 => (24.0, 12.0),
                2 => (20.0, 10.0),
                3 => (16.0, 8.0),
                _ => (14.0, 6.0),
            };
            DocxBlockStyle {
                font_size: docx_heading_font_size(level),
                line_height: 1.3,
                margin_top,
                margin_bottom,
                indent: 0.0,
                bold: true,
                is_heading: true,
            }
        }
        DocxBlock::Paragraph { .. } => DocxBlockStyle {
            font_size: DOCX_BODY_FONT_SIZE,
            line_height: DOCX_BODY_LINE_HEIGHT,
            margin_top: 0.0,
            margin_bottom: DOCX_PARAGRAPH_GAP,
            indent: 0.0,
            bold: false,
            is_heading: false,
        },
        DocxBlock::ListItem { level, .. } => DocxBlockStyle {
            font_size: DOCX_BODY_FONT_SIZE,
            line_height: DOCX_BODY_LINE_HEIGHT,
            margin_top: 2.0,
            margin_bottom: DOCX_LIST_ITEM_GAP,
            indent: DOCX_LIST_INDENT_PER_LEVEL * (*level as f32 + 1.0),
            bold: false,
            is_heading: false,
        },
        DocxBlock::Table(_) => DocxBlockStyle {
            font_size: DOCX_TABLE_FONT_SIZE,
            line_height: 1.45,
            margin_top: 12.0,
            margin_bottom: 16.0,
            indent: 0.0,
            bold: false,
            is_heading: false,
        },
        DocxBlock::Code { .. } => DocxBlockStyle {
            font_size: 13.0,
            line_height: 1.5,
            margin_top: 10.0,
            margin_bottom: 14.0,
            indent: 12.0,
            bold: false,
            is_heading: false,
        },
    }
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
        blocks: Vec<DocxBlock>,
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
            let blocks = parse_docx_blocks(&converted.markdown);
            OfficePreview::DocxMarkdown {
                markdown: converted.markdown,
                plain_text,
                blocks,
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
            let blocks = parse_docx_blocks(&book.markdown);
            OfficePreview::DocxMarkdown {
                markdown: book.markdown,
                plain_text,
                blocks,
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
        // Trim trailing empty cells but keep at least one cell so an all-empty row does not
        // collapse its height.
        while cells.len() > 1 && cells.last().is_some_and(|cell| cell.is_empty()) {
            cells.pop();
        }
        rows.push(cells);
    }
    while rows
        .last()
        .is_some_and(|row| row.iter().all(|cell| cell.trim().is_empty()))
    {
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

// ---------------------------------------------------------------------------
// Structured Word (docx) blocks
// ---------------------------------------------------------------------------

fn split_table_row(line: &str) -> Vec<String> {
    let mut trimmed = line.trim();
    if let Some(rest) = trimmed.strip_prefix('|') {
        trimmed = rest;
    }
    if let Some(rest) = trimmed.strip_suffix('|') {
        trimmed = rest;
    }
    trimmed
        .split('|')
        .map(|cell| cell.trim().to_string())
        .collect()
}

fn parse_table_alignments(line: &str) -> Option<Vec<DocxAlign>> {
    if !line.contains('|') {
        return None;
    }
    let cells = split_table_row(line);
    if cells.is_empty() {
        return None;
    }
    let mut alignments = Vec::with_capacity(cells.len());
    for cell in cells {
        if cell.is_empty()
            || !cell.contains('-')
            || !cell
                .chars()
                .all(|ch| matches!(ch, '-' | ':' | ' '))
        {
            return None;
        }
        let left = cell.starts_with(':');
        let right = cell.ends_with(':');
        alignments.push(match (left, right) {
            (true, true) => DocxAlign::Center,
            (false, true) => DocxAlign::Right,
            _ => DocxAlign::Left,
        });
    }
    Some(alignments)
}

fn count_indent_columns(line: &str) -> usize {
    let mut columns = 0usize;
    for ch in line.chars() {
        match ch {
            ' ' => columns += 1,
            '\t' => columns += 4,
            _ => break,
        }
    }
    columns
}

fn parse_docx_list_item(trimmed: &str, indent_columns: usize) -> Option<DocxBlock> {
    let level = (indent_columns / 2).min(8);
    let (ordered, marker, rest) = if let Some(rest) = trimmed.strip_prefix("- ") {
        (false, "•".to_string(), rest)
    } else if let Some(rest) = trimmed.strip_prefix("* ") {
        (false, "•".to_string(), rest)
    } else if let Some(rest) = trimmed.strip_prefix("+ ") {
        (false, "•".to_string(), rest)
    } else if let Some(rest) = trimmed.strip_prefix("• ") {
        (false, "•".to_string(), rest)
    } else if let Some(rest) = trimmed.strip_prefix("· ") {
        (false, "•".to_string(), rest)
    } else {
        let digits = trimmed.chars().take_while(|ch| ch.is_ascii_digit()).count();
        if digits == 0 {
            return None;
        }
        let after = &trimmed[digits..];
        let (separator, rest) = if let Some(rest) = after.strip_prefix(". ") {
            (".", rest)
        } else if let Some(rest) = after.strip_prefix(") ") {
            (")", rest)
        } else if let Some(rest) = after.strip_prefix('.') {
            (".", rest.trim_start())
        } else {
            return None;
        };
        let number = &trimmed[..digits];
        (true, format!("{number}{separator}"), rest)
    };
    let mut text_part = rest.trim_start();
    let mut final_marker = marker;
    if let Some(after) = text_part.strip_prefix("[ ] ") {
        if !ordered {
            final_marker = "☐".to_string();
        }
        text_part = after;
    } else if let Some(after) = text_part
        .strip_prefix("[x] ")
        .or_else(|| text_part.strip_prefix("[X] "))
    {
        if !ordered {
            final_marker = "☑".to_string();
        }
        text_part = after;
    }
    let cleaned = strip_inline_markdown(text_part);
    if cleaned.trim().is_empty() {
        return None;
    }
    Some(DocxBlock::ListItem {
        ordered,
        level,
        marker: final_marker,
        text: cleaned,
    })
}

/// Parses converted Word Markdown into structured [`DocxBlock`] values (headings, paragraphs,
/// ordered/unordered list items with indent + marker, tables with header/alignment, code blocks).
pub fn parse_docx_blocks(markdown: &str) -> Vec<DocxBlock> {
    let normalized = markdown.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<&str> = normalized.lines().collect();
    let mut blocks: Vec<DocxBlock> = Vec::new();
    let mut paragraph: Vec<String> = Vec::new();

    fn flush_paragraph(paragraph: &mut Vec<String>, blocks: &mut Vec<DocxBlock>) {
        if paragraph.is_empty() {
            return;
        }
        let text = paragraph.join(" ");
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            blocks.push(DocxBlock::Paragraph {
                text: trimmed.to_string(),
            });
        }
        paragraph.clear();
    }

    let mut index = 0usize;
    while index < lines.len() {
        let raw = lines[index];
        let trimmed = raw.trim();

        let fence = if trimmed.starts_with("```") {
            "```"
        } else if trimmed.starts_with("~~~") {
            "~~~"
        } else {
            ""
        };
        if !fence.is_empty() {
            flush_paragraph(&mut paragraph, &mut blocks);
            let language = trimmed
                .trim_start_matches('`')
                .trim_start_matches('~')
                .trim()
                .to_string();
            index += 1;
            let mut code_lines: Vec<&str> = Vec::new();
            while index < lines.len() && !lines[index].trim().starts_with(fence) {
                code_lines.push(lines[index]);
                index += 1;
            }
            if index < lines.len() {
                index += 1;
            }
            let text = code_lines.join("\n");
            if !text.trim().is_empty() || !language.is_empty() {
                blocks.push(DocxBlock::Code { language, text });
            }
            continue;
        }

        if trimmed.is_empty() {
            flush_paragraph(&mut paragraph, &mut blocks);
            index += 1;
            continue;
        }

        if is_horizontal_rule(trimmed) {
            flush_paragraph(&mut paragraph, &mut blocks);
            index += 1;
            continue;
        }

        let hashes = trimmed.chars().take_while(|ch| *ch == '#').count();
        if (1..=6).contains(&hashes) {
            let rest = &trimmed[hashes..];
            if rest.is_empty() || rest.starts_with(' ') || rest.starts_with('\t') {
                flush_paragraph(&mut paragraph, &mut blocks);
                let text = strip_inline_markdown(rest.trim());
                if !text.is_empty() {
                    blocks.push(DocxBlock::Heading {
                        level: hashes as u8,
                        text,
                    });
                }
                index += 1;
                continue;
            }
        }

        let next_is_separator =
            lines
                .get(index + 1)
                .is_some_and(|next| parse_table_alignments(next).is_some());
        let next_is_row = lines.get(index + 1).is_some_and(|next| {
            let trimmed_next = next.trim();
            trimmed_next.contains('|')
                && trimmed_next.starts_with('|')
                && trimmed_next.ends_with('|')
        });
        if trimmed.contains('|')
            && ((trimmed.starts_with('|') && trimmed.ends_with('|')) || next_is_separator)
            && (next_is_separator || next_is_row)
        {
            flush_paragraph(&mut paragraph, &mut blocks);
            let header: Vec<String> = split_table_row(trimmed)
                .into_iter()
                .map(|cell| strip_inline_markdown(&cell))
                .collect();
            index += 1;
            let alignments = match lines.get(index).and_then(|next| parse_table_alignments(next)) {
                Some(alignments) => {
                    index += 1;
                    alignments
                }
                None => Vec::new(),
            };
            let mut rows: Vec<Vec<String>> = Vec::new();
            while index < lines.len() {
                let row_trimmed = lines[index].trim();
                if row_trimmed.is_empty() || !row_trimmed.contains('|') {
                    break;
                }
                if parse_table_alignments(row_trimmed).is_some() {
                    index += 1;
                    continue;
                }
                rows.push(
                    split_table_row(row_trimmed)
                        .into_iter()
                        .map(|cell| strip_inline_markdown(&cell))
                        .collect(),
                );
                index += 1;
            }
            blocks.push(DocxBlock::Table(DocxTable::new(
                header, rows, alignments, true,
            )));
            continue;
        }

        let indent = count_indent_columns(raw);
        if let Some(item) = parse_docx_list_item(trimmed, indent) {
            flush_paragraph(&mut paragraph, &mut blocks);
            blocks.push(item);
            index += 1;
            continue;
        }

        if let Some(rest) = trimmed.strip_prefix('>') {
            flush_paragraph(&mut paragraph, &mut blocks);
            let mut quote = rest.trim_start();
            while let Some(stripped) = quote.strip_prefix('>') {
                quote = stripped.trim_start();
            }
            let text = strip_inline_markdown(quote);
            if !text.is_empty() {
                blocks.push(DocxBlock::Paragraph { text });
            }
            index += 1;
            continue;
        }

        if indent > 0 && paragraph.is_empty() {
            let cleaned = strip_inline_markdown(trimmed);
            if !cleaned.is_empty() {
                if let Some(DocxBlock::ListItem { text, .. }) = blocks.last_mut() {
                    text.push(' ');
                    text.push_str(&cleaned);
                    index += 1;
                    continue;
                }
            }
        }

        let cleaned = strip_inline_markdown(trimmed);
        if !cleaned.is_empty() {
            paragraph.push(cleaned);
        }
        index += 1;
    }
    flush_paragraph(&mut paragraph, &mut blocks);
    blocks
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
                    let forbidden_a = ["Wi", "nc"].join("");
                    let forbidden_b = ["CP", "UI"].join("");
                    assert!(!notice.contains(&forbidden_a));
                    assert!(!notice.contains(&forbidden_b));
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
            blocks: Vec::new(),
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
                let forbidden_a = ["Wi", "nc"].join("");
                let forbidden_b = ["CP", "UI"].join("");
                assert!(!plain_text.contains(&forbidden_a));
                assert!(!plain_text.contains(&forbidden_b));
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

    #[test]
    fn numeric_cell_detection_covers_numbers_currency_percent_and_rejects_text() {
        for numeric in [
            "0",
            "42",
            "-42",
            "+7",
            "3.14",
            ".5",
            "1,234.56",
            "-42.5%",
            "100%",
            "¥100",
            "￥100",
            "$99.90",
            "-$12.50",
            "$-12.50",
            "€1,000",
            "1e5",
            "  1,234.56  ",
        ] {
            assert!(is_numeric_cell(numeric), "expected numeric: {numeric:?}");
        }
        for non_numeric in [
            "",
            "   ",
            "abc",
            "12abc",
            "NaN",
            "inf",
            "%",
            "$",
            "1.2.3",
            "1,2,3abc",
            "42% extra",
            "hello 42",
            "2026-12-24",
        ] {
            assert!(!is_numeric_cell(non_numeric), "expected non-numeric: {non_numeric:?}");
        }
        assert_eq!(cell_alignment("¥100"), CellAlign::Right);
        assert_eq!(cell_alignment("名字"), CellAlign::Left);
    }

    #[test]
    fn sheet_column_widths_clamp_and_size_cjk_wider_than_ascii() {
        let ascii_rows = vec![vec!["abcdefghij".to_string()]];
        let cjk_rows = vec![vec!["中文中文中文中文中文".to_string()]];
        let wide_rows = vec![vec!["x".repeat(200)]];
        let short_rows = vec![vec!["a".to_string()]];

        let ascii_width = compute_sheet_column_widths(&ascii_rows, 64.0, 280.0);
        let cjk_width = compute_sheet_column_widths(&cjk_rows, 64.0, 280.0);
        assert_eq!(ascii_width.len(), 1);
        assert_eq!(cjk_width.len(), 1);
        assert!(
            cjk_width[0] > ascii_width[0],
            "CJK width {} should exceed ASCII width {}",
            cjk_width[0],
            ascii_width[0]
        );
        assert_eq!(ascii_width[0], 10.0 * 8.0 + SHEET_CELL_PADDING_PX);
        assert_eq!(cjk_width[0], 10.0 * 14.0 + SHEET_CELL_PADDING_PX);
        assert_eq!(
            compute_sheet_column_widths(&wide_rows, 64.0, 280.0),
            vec![280.0]
        );
        assert_eq!(
            compute_sheet_column_widths(&short_rows, 64.0, 280.0),
            vec![64.0]
        );
        assert!(compute_sheet_column_widths(&[], 64.0, 280.0).is_empty());
        // Multiple columns are sized independently.
        let mixed = vec![
            vec!["short".to_string(), "a-much-longer-value".to_string()],
            vec!["x".to_string(), "y".to_string()],
        ];
        let widths = compute_sheet_column_widths(&mixed, 64.0, 280.0);
        assert_eq!(widths.len(), 2);
        assert!(widths[1] > widths[0]);
    }

    #[test]
    fn sheet_metadata_handles_headers_row_numbers_and_empty_cells() {
        let sheet = SheetData {
            name: "Data".into(),
            rows: vec![
                vec!["Name".into(), "Age".into()],
                vec!["Alice".into(), "30".into()],
                vec!["".into(), "".into()],
                vec!["Bob".into(), "42".into()],
            ],
        };
        assert!(sheet.has_header_row());
        assert_eq!(sheet.row_number(0), 1);
        assert_eq!(sheet.row_number(2), 3);
        assert_eq!(sheet.display_cell(1, 1), "30");
        assert_eq!(sheet.cell_alignment(1, 1), CellAlign::Right);
        assert_eq!(sheet.cell_alignment(1, 0), CellAlign::Left);
        assert_eq!(sheet.display_cell(99, 9), "");
        let widths = sheet.column_widths();
        assert_eq!(widths.len(), 2);
        assert!(widths.iter().all(|width| (64.0..=280.0).contains(width)));

        // Numeric first rows are not treated as headers.
        let numbers: Vec<Vec<String>> = vec![
            vec!["1".into(), "2".into()],
            vec!["3".into(), "4".into()],
        ];
        assert!(!detect_header_row(&numbers));
        assert!(!detect_header_row(&[vec!["only".into()]]));
    }

    #[test]
    fn docx_blocks_distinguish_headings_paragraphs_lists_and_tables() {
        let markdown = "# 一级标题\n\n正文段落包含 **重点** 与 `代码`。\n\n## 二级标题\n\n### 三级标题\n\n- 无序项目\n  - 嵌套项目\n\n1. 第一项\n2. 第二项\n\n| 名称 | 数量 | 备注 |\n| :--- | ---: | :---: |\n| 苹果 | 12 | 新鲜 |\n| 香蕉 | 3 | |\n";
        let blocks = parse_docx_blocks(markdown);
        assert!(blocks.iter().any(|b| matches!(b, DocxBlock::Heading { level: 1, text } if text == "一级标题")));
        assert!(blocks.iter().any(|b| matches!(b, DocxBlock::Heading { level: 2, .. })));
        assert!(blocks.iter().any(|b| matches!(b, DocxBlock::Heading { level: 3, .. })));
        assert!(blocks.iter().any(|b| matches!(b, DocxBlock::Paragraph { text } if text.contains("正文段落") && !text.contains("**"))));

        let list_items: Vec<&DocxBlock> = blocks
            .iter()
            .filter(|b| matches!(b, DocxBlock::ListItem { .. }))
            .collect();
        assert_eq!(list_items.len(), 4, "blocks: {blocks:?}");
        match list_items[0] {
            DocxBlock::ListItem { ordered, level, marker, text } => {
                assert!(!ordered);
                assert_eq!(*level, 0);
                assert!(!marker.is_empty());
                assert_eq!(text, "无序项目");
            }
            _ => unreachable!(),
        }
        match list_items[1] {
            DocxBlock::ListItem { ordered, level, .. } => {
                assert!(!ordered);
                assert!(*level >= 1, "nested list level should increase");
            }
            _ => unreachable!(),
        }
        match list_items[2] {
            DocxBlock::ListItem { ordered, marker, text, .. } => {
                assert!(ordered);
                assert!(marker.starts_with('1'), "marker: {marker}");
                assert_eq!(text, "第一项");
            }
            _ => unreachable!(),
        }

        let table = blocks
            .iter()
            .find_map(|block| match block {
                DocxBlock::Table(table) => Some(table),
                _ => None,
            })
            .expect("expected embedded table");
        assert!(table.has_header);
        assert_eq!(table.header, vec!["名称", "数量", "备注"]);
        assert_eq!(table.rows.len(), 2);
        assert_eq!(table.rows[0], vec!["苹果", "12", "新鲜"]);
        assert_eq!(table.rows[1], vec!["香蕉", "3", ""]);
        assert_eq!(
            table.alignments,
            vec![DocxAlign::Left, DocxAlign::Right, DocxAlign::Center]
        );
        assert_eq!(table.columns, 3);
        let widths = table.column_widths();
        assert_eq!(widths.len(), 3);
        assert!(widths.iter().all(|width| *width >= 80.0 && *width <= 320.0));
        assert!(!table.is_empty());
    }

    #[test]
    fn docx_style_hierarchy_and_reading_paper_constants() {
        let h1 = docx_block_style(&DocxBlock::Heading { level: 1, text: "H1".into() });
        let h2 = docx_block_style(&DocxBlock::Heading { level: 2, text: "H2".into() });
        let h3 = docx_block_style(&DocxBlock::Heading { level: 3, text: "H3".into() });
        assert!(h1.font_size > h2.font_size && h2.font_size > h3.font_size);
        assert!(h1.bold && h2.bold && h3.bold);
        assert!(h1.is_heading);
        assert!(h1.margin_bottom >= DOCX_PARAGRAPH_GAP);

        let paragraph = docx_block_style(&DocxBlock::Paragraph { text: "Body".into() });
        assert!(!paragraph.is_heading);
        assert_eq!(paragraph.font_size, DOCX_BODY_FONT_SIZE);
        assert!(paragraph.margin_bottom >= DOCX_PARAGRAPH_GAP);

        let list0 = docx_block_style(&DocxBlock::ListItem {
            ordered: false,
            level: 0,
            marker: "•".into(),
            text: "One".into(),
        });
        let list2 = docx_block_style(&DocxBlock::ListItem {
            ordered: true,
            level: 2,
            marker: "2.".into(),
            text: "Two".into(),
        });
        assert!(list2.indent > list0.indent);
        assert!(list0.margin_bottom >= DOCX_LIST_ITEM_GAP);

        let table = docx_block_style(&DocxBlock::Table(DocxTable::default()));
        assert_eq!(table.font_size, DOCX_TABLE_FONT_SIZE);
        assert!(table.margin_top > 0.0 && table.margin_bottom > 0.0);

        assert_eq!(docx_paper_width(2000.0), DOCX_PAPER_MAX_WIDTH);
        assert_eq!(docx_paper_width(600.0), 600.0);
        assert_eq!(docx_paper_width(f32::NAN), DOCX_PAPER_MAX_WIDTH);
        assert_ne!(docx_table_header_color(false), docx_table_header_color(true));
        assert_ne!(docx_table_border_color(false), docx_table_border_color(true));
    }

    #[test]
    fn docx_blocks_handle_code_and_blockquotes() {
        let blocks = parse_docx_blocks("> 引用内容\n\n```rust\nfn main() {}\n```\n\n尾段");
        assert!(blocks.iter().any(|b| matches!(b, DocxBlock::Paragraph { text } if text == "引用内容")));
        assert!(blocks.iter().any(|b| matches!(b, DocxBlock::Code { language, text } if language == "rust" && text.contains("fn main()"))));
        assert!(blocks.iter().any(|b| matches!(b, DocxBlock::Paragraph { text } if text == "尾段")));
    }
}
