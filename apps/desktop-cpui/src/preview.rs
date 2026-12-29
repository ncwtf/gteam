#![allow(dead_code)]
//! Native Preview + Editor engine.
//!
//! - Markdown parsing and heading outline via `winc_preview::markdown`.
//! - Markdown typesetting via `winc_typeset` (`Cx`, `LaidBlock`, `Memo`, `Colors`) measured with
//!   a dedicated offscreen `cpui_render::Renderer`; `LaidBlock::items` are then painted onto a
//!   `cpui::Painter` inside `ui.canvas(...)`.
//! - Standalone code syntax highlighting via `winc_syntax`.
//! - Image decoding via `winc_preview::image::decode_bytes` into `cpui::Bitmap::from_rgba`.

use std::collections::{HashMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::PathBuf;
use std::sync::OnceLock;

use regex::Regex;

use cpui::{Bitmap, Color, FillRule, Font, FontSystem, IconName, Painter, Path, Rect, StrokeStyle};
use cpui_render::{FontKind, Renderer};
use winc_preview::image::decode_bytes as decode_image_bytes;
use winc_preview::markdown::{Block, Markdown, parse as parse_markdown_doc};
use winc_syntax::{
    Language, Token, TokenKind, detect_with_first_line, find as find_language, highlight_block,
};
use winc_typeset::{
    Colors, Cx, Env, ImageSlot, Item, LaidBlock, Memo, margins, shift as shift_stroke,
};

use crate::protocol::{ProjectDocument, ProjectFolder};

/// Heading outline entry extracted from parsed Markdown.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutlineEntry {
    pub level: u8,
    pub title: String,
    pub anchor: String,
    pub block_index: usize,
}

/// Palette extracted from the active UI theme for typesetting and painting.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PreviewPalette {
    pub text: Color,
    pub muted: Color,
    pub accent: Color,
    pub surface: Color,
    pub dark: bool,
}

impl PreviewPalette {
    pub fn from_theme(theme: &cpui::Theme) -> Self {
        Self {
            text: theme.foreground,
            muted: theme.muted_foreground,
            accent: theme.accent,
            surface: theme.surface,
            dark: theme.is_dark(),
        }
    }
}

/// Extracts heading outline entries from a parsed Markdown document.
pub fn extract_outline(markdown: &Markdown) -> Vec<OutlineEntry> {
    let keys = markdown.heading_keys();
    markdown
        .blocks
        .iter()
        .zip(keys)
        .enumerate()
        .filter_map(|(block_index, (block, key))| match block {
            Block::Heading(level, inline) if !inline.text.trim().is_empty() => {
                let title = inline.text.trim().to_string();
                let anchor = key.unwrap_or_else(|| winc_preview::markdown::slug(&title));
                Some(OutlineEntry {
                    level: *level,
                    title,
                    anchor,
                    block_index,
                })
            }
            _ => None,
        })
        .collect()
}

/// Convenience helper: parse Markdown text and return its heading outline.
#[allow(dead_code)]
pub fn parse_outline(source: &str) -> Vec<OutlineEntry> {
    extract_outline(&parse_markdown_doc(source))
}

fn layout_key(source: &str, width: f32, base: f32, palette: PreviewPalette) -> u64 {
    let mut hasher = DefaultHasher::new();
    source.hash(&mut hasher);
    width.to_bits().hash(&mut hasher);
    base.to_bits().hash(&mut hasher);
    palette.dark.hash(&mut hasher);
    for color in [palette.text, palette.muted, palette.accent, palette.surface] {
        [color.r, color.g, color.b, color.a]
            .map(f32::to_bits)
            .hash(&mut hasher);
    }
    hasher.finish()
}

fn has_toggles(block: &Block) -> bool {
    match block {
        Block::Details { .. } => true,
        Block::Code { lang, .. } => lang == "mermaid",
        Block::Quote(_, inner) | Block::Footnote(_, inner) => inner.iter().any(has_toggles),
        Block::List(_, items) => items.iter().any(|item| item.blocks.iter().any(has_toggles)),
        _ => false,
    }
}

/// Syntax token colors for both light and dark themes.
pub fn token_color(kind: TokenKind, dark: bool) -> Color {
    let (light, night) = match kind {
        TokenKind::Keyword => (0x7c3aed, 0xc4b5fd),
        TokenKind::Builtin => (0x0e7490, 0x67e8f9),
        TokenKind::Type => (0x0f766e, 0x5eead4),
        TokenKind::String | TokenKind::Escape => (0x15803d, 0x86efac),
        TokenKind::Number | TokenKind::Constant => (0xc2410c, 0xfdba74),
        TokenKind::Comment => (0x71717a, 0xa1a1aa),
        TokenKind::Function | TokenKind::Macro => (0x1d4ed8, 0x93c5fd),
        TokenKind::Decorator | TokenKind::Property | TokenKind::Attribute => (0x9333ea, 0xd8b4fe),
        TokenKind::Variable | TokenKind::Parameter | TokenKind::Interpolation => {
            (0xb45309, 0xfcd34d)
        }
        TokenKind::Operator => (0xbe123c, 0xfda4af),
        TokenKind::Tag | TokenKind::Heading => (0xbe185d, 0xf9a8d4),
        TokenKind::Emphasis | TokenKind::Strong | TokenKind::Link => (0x0369a1, 0x7dd3fc),
        TokenKind::Inserted => (0x15803d, 0x4ade80),
        TokenKind::Deleted => (0xb91c1c, 0xfca5a5),
        TokenKind::Warning => (0xa16207, 0xfde047),
        TokenKind::Namespace => (0x4338ca, 0xa5b4fc),
        TokenKind::Separator | TokenKind::Text => (0x52525b, 0xd4d4d8),
    };
    Color::hex(if dark { night } else { light })
}

/// Markdown preview engine: parsing, outline, typesetting cache and painting.
pub struct PreviewEngine {
    renderer: Option<Renderer>,
    font_system: Option<FontSystem>,
    render_error: Option<String>,
    parsed: Markdown,
    outline: Vec<OutlineEntry>,
    blocks: Vec<LaidBlock>,
    tops: Vec<f32>,
    height: f32,
    memo: Memo,
    last_key: Option<u64>,
}

impl Default for PreviewEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl PreviewEngine {
    pub fn new() -> Self {
        let (renderer, font_system, render_error) =
            match Renderer::offscreen(32.0, 32.0, 1.0, Color::hex(0xffffff)) {
                Ok(renderer) => {
                    let font_system = renderer.font_system().clone();
                    (Some(renderer), Some(font_system), None)
                }
                Err(error) => (None, None, Some(format!("字体初始化失败：{error}"))),
            };
        Self {
            renderer,
            font_system,
            render_error,
            parsed: Markdown::default(),
            outline: Vec::new(),
            blocks: Vec::new(),
            tops: Vec::new(),
            height: 0.0,
            memo: Memo::default(),
            last_key: None,
        }
    }

    pub fn render_error(&self) -> Option<&str> {
        self.render_error.as_deref()
    }

    #[allow(dead_code)]
    pub fn parsed(&self) -> &Markdown {
        &self.parsed
    }

    #[allow(dead_code)]
    pub fn outline(&self) -> &[OutlineEntry] {
        &self.outline
    }

    #[allow(dead_code)]
    pub fn blocks(&self) -> &[LaidBlock] {
        &self.blocks
    }

    #[allow(dead_code)]
    pub fn tops(&self) -> &[f32] {
        &self.tops
    }

    pub fn total_height(&self) -> f32 {
        self.height
    }

    /// Top offset in logical pixels of the top-level block at `index`.
    #[allow(dead_code)]
    pub fn block_top(&self, index: usize) -> f32 {
        self.tops.get(index).copied().unwrap_or(0.0)
    }

    /// Parses `source` and extracts the heading outline.
    #[allow(dead_code)]
    pub fn parse_markdown(&mut self, source: &str) -> Vec<OutlineEntry> {
        let parsed = parse_markdown_doc(source);
        let outline = extract_outline(&parsed);
        self.parsed = parsed;
        self.outline = outline.clone();
        outline
    }

    /// Lays out `source` at `width` logical pixels with body size `base`.
    pub fn layout(&mut self, source: &str, width: f32, base: f32, palette: PreviewPalette) {
        let width = width.max(120.0);
        let base = base.max(8.0);
        let key = layout_key(source, width, base, palette);
        if self.last_key == Some(key) {
            return;
        }

        let parsed = parse_markdown_doc(source);
        let outline = extract_outline(&parsed);
        let colors = Colors::new(palette.text, palette.muted, palette.accent, palette.dark);

        let Some(renderer) = self.renderer.as_mut() else {
            self.parsed = parsed;
            self.outline = outline;
            self.blocks.clear();
            self.tops.clear();
            self.height = 0.0;
            self.last_key = Some(key);
            return;
        };

        let mut memo = std::mem::take(&mut self.memo);
        memo.prepare(winc_typeset::memo_key(|hasher| {
            width.to_bits().hash(hasher);
            base.to_bits().hash(hasher);
            palette.dark.hash(hasher);
            for color in [palette.text, palette.muted, palette.accent, palette.surface] {
                [color.r, color.g, color.b, color.a]
                    .map(f32::to_bits)
                    .hash(hasher);
            }
        }));

        let mut blocks: Vec<LaidBlock> = Vec::with_capacity(parsed.blocks.len());
        let mut tops: Vec<f32> = Vec::with_capacity(parsed.blocks.len());
        let mut total_height = 0.0f32;

        let dark = palette.dark;
        let accent = palette.accent;
        let surface = palette.surface;
        let token = |kind: TokenKind| token_color(kind, dark);
        let images: HashMap<PathBuf, ImageSlot> = HashMap::new();
        let image_path = |_url: &str| -> Option<PathBuf> { None };
        let toggled: HashSet<u64> = HashSet::new();

        renderer.draw(|frame| {
            let mut cx = Cx {
                frame,
                base,
                prose: FontKind::Ui,
                token: &token,
                surface,
                accent,
                colors,
                dark,
                images: &images,
                image_path: &image_path,
                wanted: Vec::new(),
                memo: &mut memo,
                toggled: &toggled,
                text: String::new(),
                chars: 0,
                raw: None,
                cell: None,
                preedit: false,
                line_numbers: false,
                code_wrap: true,
                tall: f32::INFINITY,
                repeat: 0,
                toggles: HashMap::new(),
                bleed: (0.0, 0.0),
                heading_number: None,
            };
            let env = Env {
                color: colors.text,
                depth: 0,
            };
            let mut repeats: HashMap<u64, u32> = HashMap::new();
            let mut y = 0.0f32;
            let mut below: Option<f32> = None;

            for (index, block) in parsed.blocks.iter().enumerate() {
                let content_hash = parsed.hashes.get(index).copied().unwrap_or(0);
                if has_toggles(block) {
                    let count = repeats.entry(content_hash).or_insert(0);
                    cx.repeat = *count;
                    *count += 1;
                } else {
                    cx.repeat = 0;
                }

                let mut out = winc_typeset::Out::default();
                cx.text.clear();
                cx.chars = 0;
                cx.toggles.clear();
                let flow = cx.block(block, 0.0, 0.0, width, env, &mut out);
                let mut laid = LaidBlock::new(
                    flow.height,
                    out.items,
                    out.anchors,
                    cx.text.as_str().into(),
                    cx.chars,
                    cx.memo.take_touched(),
                );
                laid.preedit = cx.preedit;
                laid.scrolls = out.scrolls;
                laid.preview = out.preview;

                let (margin_top, margin_bottom) = margins(block, base, false);
                if let Some(below) = below {
                    y += below.max(margin_top);
                }
                tops.push(y);
                y += laid.height;
                below = Some(margin_bottom);
                blocks.push(laid);
            }
            total_height = y;
        });

        memo.sweep(blocks.iter().map(|block| &*block.memo));

        self.memo = memo;
        self.parsed = parsed;
        self.outline = outline;
        self.blocks = blocks;
        self.tops = tops;
        self.height = total_height;
        self.last_key = Some(key);
    }

    /// Paints all laid-out blocks onto a UI painter. `origin` is the content inset inside the
    /// canvas (left, top).
    pub fn paint(&self, painter: &mut Painter<'_>, origin: (f32, f32)) {
        let Some(font_system) = self.font_system.as_ref() else {
            return;
        };
        for (index, block) in self.blocks.iter().enumerate() {
            let top = self.tops.get(index).copied().unwrap_or(0.0) + origin.1;
            paint_items(painter, font_system, &block.items, (origin.0, top));
        }
    }
}

fn text_baseline_offset(font_system: &FontSystem, font: Font) -> f32 {
    let metrics = font_system.metrics(font);
    let line = metrics.ascent + metrics.descent;
    if metrics.cap_height > 0.0 {
        (line + metrics.cap_height) / 2.0
    } else {
        (line - metrics.ascent - metrics.descent) / 2.0 + metrics.ascent
    }
}

/// Paints `winc_typeset::Item` values onto a canvas painter.
fn paint_items(
    painter: &mut Painter<'_>,
    font_system: &FontSystem,
    items: &[Item],
    origin: (f32, f32),
) {
    let (left, top) = origin;
    let theme = *painter.theme();
    let map = |rect: &Rect| Rect::new(left + rect.x, top + rect.y, rect.w, rect.h);

    for item in items {
        match item {
            Item::Text {
                x,
                baseline,
                text,
                font,
                color,
                ..
            } => {
                // `Painter::text` takes the top-left of a line and aligns the baseline from the
                // font metrics; convert the typeset baseline back to that top-left position.
                let offset = text_baseline_offset(font_system, *font);
                let top_left = (left + *x, top + *baseline - offset);
                painter.text(*font, top_left, text.as_ref(), *color);
            }
            Item::Fill {
                rect,
                color,
                radius,
            } => {
                painter.rounded(map(rect), *radius, *color);
            }
            Item::Corners {
                rect,
                color,
                radii,
            } => {
                painter.rounded(map(rect), *radii, *color);
            }
            Item::Path {
                strokes,
                width,
                color,
                ..
            } => {
                for stroke in strokes.iter() {
                    match shift_stroke(*stroke, left, top) {
                        cpui::Stroke::Line(ax, ay, bx, by) => {
                            painter.line((ax, ay), (bx, by), *width, *color);
                        }
                        cpui::Stroke::Circle(cx, cy, radius) => {
                            painter.circle((cx, cy), radius, *width, *color);
                        }
                        cpui::Stroke::Arc(cx, cy, radius, from, to) => {
                            let mut path = Path::new();
                            path.arc((cx, cy), radius, from, to);
                            let style = StrokeStyle::new(*width).cap(cpui::LineCap::Round);
                            painter.stroke_path(&path, style, *color);
                        }
                        _ => {}
                    }
                }
            }
            Item::Polygon { points, color, .. } => {
                let mut iter = points.iter();
                if let Some(&(x0, y0)) = iter.next() {
                    let mut path = Path::new();
                    path.move_to(left + x0, top + y0);
                    for &(x, y) in iter {
                        path.line_to(left + x, top + y);
                    }
                    path.close();
                    painter.fill_path(&path, FillRule::NonZero, *color);
                }
            }
            Item::Check { rect, checked, .. } => {
                let r = map(rect);
                if *checked {
                    painter.rounded(r, 3.0, theme.accent);
                    let inner = Rect::new(r.x + 2.0, r.y + 2.0, (r.w - 4.0).max(0.0), (r.h - 4.0).max(0.0));
                    painter.icon(IconName::Check, inner, theme.accent_foreground);
                } else {
                    painter.rounded(r, 3.0, theme.surface);
                    let border = theme.border_strong;
                    painter.line((r.x, r.y), (r.right(), r.y), 1.0, border);
                    painter.line((r.right(), r.y), (r.right(), r.bottom()), 1.0, border);
                    painter.line((r.right(), r.bottom()), (r.x, r.bottom()), 1.0, border);
                    painter.line((r.x, r.bottom()), (r.x, r.y), 1.0, border);
                }
            }
            Item::Code { rect, .. } => {
                // Code block backgrounds are separate Fill items; draw a subtle outline to mark
                // the code container / copy-button hit region.
                let r = map(rect);
                let border = theme.border.alpha(0.7);
                painter.line((r.x, r.y), (r.right(), r.y), 1.0, border);
                painter.line((r.right(), r.y), (r.right(), r.bottom()), 1.0, border);
                painter.line((r.right(), r.bottom()), (r.x, r.bottom()), 1.0, border);
                painter.line((r.x, r.bottom()), (r.x, r.y), 1.0, border);
            }
            Item::Link { .. } | Item::Spot { .. } | Item::Table { .. } => {
                // Non-drawing metadata items (link hit boxes, math spots, table geometry).
            }
            Item::Image { rect, path, .. } => {
                let r = map(rect);
                painter.rounded(r, 6.0, theme.muted);
                let border = theme.border_strong;
                painter.line((r.x, r.y), (r.right(), r.y), 1.0, border);
                painter.line((r.right(), r.y), (r.right(), r.bottom()), 1.0, border);
                painter.line((r.right(), r.bottom()), (r.x, r.bottom()), 1.0, border);
                painter.line((r.x, r.bottom()), (r.x, r.y), 1.0, border);
                let name = path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("image");
                let label = format!("[图片] {name}");
                painter.text(
                    Font::ui(12.0),
                    (r.x + 8.0, r.y + 8.0),
                    label,
                    theme.muted_foreground,
                );
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Standalone code highlighting (winc_syntax)
// ---------------------------------------------------------------------------

/// Highlighted standalone source document.
#[derive(Debug, Clone)]
pub struct CodeDoc {
    #[allow(dead_code)]
    pub language: String,
    #[allow(dead_code)]
    pub language_name: String,
    pub lines: Vec<String>,
    pub tokens: Vec<Vec<Token>>,
}

fn code_file_base_name(file_name: &str) -> &str {
    file_name
        .rsplit(|ch| ch == '/' || ch == '\\')
        .next()
        .unwrap_or(file_name)
}

fn code_extension_lower(file_name: &str) -> String {
    let base = code_file_base_name(file_name);
    match base.rsplit_once('.') {
        Some((stem, ext))
            if !ext.is_empty() && (!stem.is_empty() || base.starts_with('.')) =>
        {
            ext.to_ascii_lowercase()
        }
        _ => String::new(),
    }
}

/// Resolves the highlight language for a file using its base name, extension aliases and
/// first-line shebang/mode line.
fn resolve_code_language(file_name: &str, first_line: &str) -> &'static Language {
    let base = code_file_base_name(file_name);
    let detected = detect_with_first_line(base, first_line);
    if detected.id != "text" {
        return detected;
    }
    let lower = base.to_ascii_lowercase();
    if lower == ".env"
        || lower.starts_with(".env.")
        || (lower == "dockerfile" || lower.starts_with("dockerfile."))
        || (lower == "containerfile" || lower.starts_with("containerfile."))
        || lower == "makefile"
        || lower == "gnumakefile"
        || lower.starts_with("makefile.")
        || lower == "cmakelists.txt"
        || lower == "justfile"
    {
        let id = if lower.starts_with(".env") {
            "dotenv"
        } else if lower.starts_with("dockerfile") || lower.starts_with("containerfile") {
            "dockerfile"
        } else if lower.starts_with("makefile") || lower == "gnumakefile" {
            "makefile"
        } else if lower == "cmakelists.txt" {
            "cmake"
        } else {
            "justfile"
        };
        if let Some(language) = find_language(id) {
            return language;
        }
    }
    let ext = code_extension_lower(base);
    let alias = match ext.as_str() {
        "rs" => "rust",
        "py" | "pyi" | "pyw" => "python",
        "ts" | "mts" | "cts" => "typescript",
        "tsx" => "tsx",
        "js" | "mjs" | "cjs" | "jsx" => "javascript",
        "json" | "jsonc" | "json5" | "jsonl" | "ndjson" => "json",
        "yaml" | "yml" => "yaml",
        "toml" => "toml",
        "html" | "htm" | "xhtml" => "html",
        "css" => "css",
        "scss" => "scss",
        "sass" => "sass",
        "less" => "less",
        "sql" => "sql",
        "sh" | "bash" | "zsh" | "ksh" | "ash" => "shell",
        "go" => "go",
        "java" => "java",
        "kt" | "kts" => "kotlin",
        "c" | "h" => "c",
        "cpp" | "cc" | "cxx" | "c++" | "hpp" | "hh" | "hxx" => "cpp",
        "cs" | "csx" => "csharp",
        "xml" | "csproj" | "fsproj" | "vbproj" | "xaml" | "plist" | "xsd" | "xsl"
        | "xslt" => "xml",
        "svg" => "svg",
        "dockerfile" => "dockerfile",
        "ini" | "cfg" | "conf" => "ini",
        "properties" => "properties",
        "md" | "markdown" | "mdown" | "mkd" | "mkdn" => "markdown",
        "mdx" => "mdx",
        "csv" => "csv",
        "tsv" | "tab" => "tsv",
        "mk" | "mak" => "makefile",
        "env" => "dotenv",
        "vue" => "vue",
        "svelte" => "svelte",
        "proto" => "protobuf",
        "graphql" | "gql" => "graphql",
        "rb" => "ruby",
        "php" => "php",
        "swift" => "swift",
        "dart" => "dart",
        "lua" => "lua",
        "r" => "r",
        "bat" | "cmd" => "batch",
        "ps1" | "psm1" | "psd1" => "powershell",
        "tf" | "tfvars" | "hcl" => "hcl",
        "diff" | "patch" => "diff",
        "log" => "log",
        "zig" => "zig",
        "scala" => "scala",
        "d" => "d",
        _ => "",
    };
    if !alias.is_empty() {
        if let Some(language) = find_language(alias) {
            return language;
        }
    }
    detected
}

/// Returns whether `file_name` is a source/config file that should open in the default
/// read-only syntax-highlighted preview mode (line numbers + selectable text).
pub fn is_code_preview_file(file_name: &str) -> bool {
    let base = code_file_base_name(file_name);
    if base.is_empty() {
        return false;
    }
    let lower = base.to_ascii_lowercase();
    if lower == "dockerfile"
        || lower.starts_with("dockerfile.")
        || lower == "containerfile"
        || lower.starts_with("containerfile.")
        || lower == "makefile"
        || lower == "gnumakefile"
        || lower.starts_with("makefile.")
        || lower == "cmakelists.txt"
        || lower == "justfile"
        || lower == ".env"
        || lower.starts_with(".env.")
        || matches!(
            lower.as_str(),
            ".gitignore"
                | ".dockerignore"
                | ".npmignore"
                | ".prettierignore"
                | ".eslintignore"
                | ".editorconfig"
                | ".gitattributes"
                | ".bashrc"
                | ".zshrc"
                | ".profile"
                | ".bash_profile"
                | ".zprofile"
                | ".zshenv"
                | ".envrc"
                | "cargo.lock"
                | "pipfile"
                | "yarn.lock"
        )
    {
        return true;
    }
    let ext = code_extension_lower(base);
    if matches!(
        ext.as_str(),
        "txt" | "text" | "md" | "markdown" | "mdown" | "mkd" | "mkdn" | "rtf" | "log"
    ) {
        return false;
    }
    if matches!(
        ext.as_str(),
        "rs" | "py"
            | "pyi"
            | "pyw"
            | "ts"
            | "tsx"
            | "mts"
            | "cts"
            | "js"
            | "jsx"
            | "mjs"
            | "cjs"
            | "json"
            | "jsonc"
            | "json5"
            | "jsonl"
            | "ndjson"
            | "webmanifest"
            | "yaml"
            | "yml"
            | "toml"
            | "html"
            | "htm"
            | "xhtml"
            | "css"
            | "scss"
            | "sass"
            | "less"
            | "sql"
            | "sh"
            | "bash"
            | "zsh"
            | "ksh"
            | "ash"
            | "go"
            | "java"
            | "kt"
            | "kts"
            | "c"
            | "h"
            | "cpp"
            | "cc"
            | "cxx"
            | "hpp"
            | "hh"
            | "hxx"
            | "cs"
            | "csx"
            | "xml"
            | "xsd"
            | "xsl"
            | "xslt"
            | "xaml"
            | "csproj"
            | "fsproj"
            | "vbproj"
            | "props"
            | "targets"
            | "svg"
            | "dockerfile"
            | "ini"
            | "cfg"
            | "conf"
            | "properties"
            | "env"
            | "csv"
            | "tsv"
            | "tab"
            | "mk"
            | "mak"
            | "vue"
            | "svelte"
            | "proto"
            | "graphql"
            | "gql"
            | "rb"
            | "php"
            | "swift"
            | "dart"
            | "lua"
            | "r"
            | "zig"
            | "scala"
            | "d"
            | "bat"
            | "cmd"
            | "ps1"
            | "psm1"
            | "psd1"
            | "tf"
            | "tfvars"
            | "hcl"
            | "diff"
            | "patch"
            | "m"
            | "mm"
            | "pl"
            | "pm"
            | "ex"
            | "exs"
            | "erl"
            | "hrl"
            | "hs"
            | "ml"
            | "clj"
            | "el"
    ) {
        return true;
    }
    resolve_code_language(base, "").id != "text"
}

fn is_ident_start(ch: char) -> bool {
    ch.is_alphabetic() || ch == '_' || ch == '$'
}

fn is_ident_char(ch: char) -> bool {
    ch.is_alphanumeric() || ch == '_' || ch == '$'
}

fn starts_with_chars(chars: &[char], at: usize, needle: &str) -> bool {
    let mut index = at;
    for ch in needle.chars() {
        if chars.get(index) != Some(&ch) {
            return false;
        }
        index += 1;
    }
    true
}

fn consume_until(chars: &[char], from: usize, end: &str) -> usize {
    let mut index = from;
    while index < chars.len() {
        if starts_with_chars(chars, index, end) {
            return index + end.chars().count();
        }
        index += 1;
    }
    chars.len()
}

fn line_comment_markers(language: &str) -> &'static [&'static str] {
    match language {
        "python" | "shell" | "yaml" | "toml" | "properties" | "dotenv" | "dockerfile"
        | "makefile" | "ruby" | "perl" | "r" | "julia" | "nix" | "cmake" | "powershell"
        | "elixir" | "ignore" | "awk" | "fish" | "nim" | "justfile" | "just" => &["#"],
        "ini" => &["#", ";"],
        "sql" | "lua" | "haskell" | "ada" | "vhdl" | "elm" => &["--"],
        "lisp" | "common-lisp" | "clojure" | "scheme" | "assembly" | "asm" => &[";"],
        "latex" | "matlab" => &["%"],
        "html" | "xml" | "svg" | "vue" | "svelte" | "markdown" | "mdx" => &["<!--"],
        "rust" | "javascript" | "typescript" | "tsx" | "jsx" | "go" | "java" | "kotlin"
        | "c" | "cpp" | "csharp" | "swift" | "dart" | "scala" | "groovy" | "php" | "scss"
        | "less" | "sass" | "zig" | "d" | "vala" | "solidity" | "protobuf" | "graphql"
        | "hcl" | "objective-c" | "objective-cpp" => &["//"],
        "json" | "jsonc" | "json5" => &["//"],
        "css" => &["/*"],
        _ => &["//", "#", "/*"],
    }
}

fn language_has_block_comments(language: &str) -> bool {
    matches!(
        language,
        "rust"
            | "javascript"
            | "typescript"
            | "tsx"
            | "jsx"
            | "go"
            | "java"
            | "kotlin"
            | "c"
            | "cpp"
            | "csharp"
            | "swift"
            | "dart"
            | "scala"
            | "groovy"
            | "php"
            | "css"
            | "scss"
            | "less"
            | "sass"
            | "json"
            | "jsonc"
            | "json5"
            | "zig"
            | "d"
            | "vala"
            | "solidity"
            | "hcl"
            | "protobuf"
            | "graphql"
            | "objective-c"
            | "objective-cpp"
            | ""
    )
}

fn marker_starts_comment(chars: &[char], index: usize, marker: &str) -> bool {
    if !starts_with_chars(chars, index, marker) {
        return false;
    }
    match marker {
        "#" => index == 0 || chars[index - 1].is_whitespace(),
        ";" => {
            index == 0
                || chars[index - 1].is_whitespace()
                || chars[index - 1] == ']'
        }
        "//" => !(index > 0 && chars[index - 1] == ':'),
        _ => true,
    }
}

fn scan_string_token(chars: &[char], start: usize) -> usize {
    let quote = chars[start];
    let len = chars.len();
    let triple = matches!(quote, '"' | '\'')
        && chars.get(start + 1) == Some(&quote)
        && chars.get(start + 2) == Some(&quote);
    let mut index = start + if triple { 3 } else { 1 };
    while index < len {
        let ch = chars[index];
        if ch == '\\' {
            index = (index + 2).min(len);
            continue;
        }
        if triple {
            if ch == quote
                && chars.get(index + 1) == Some(&quote)
                && chars.get(index + 2) == Some(&quote)
            {
                return index + 3;
            }
        } else if ch == quote {
            return index + 1;
        }
        index += 1;
    }
    len
}

fn scan_number_token(chars: &[char], start: usize) -> usize {
    let len = chars.len();
    let mut index = start;
    if chars[index] == '0' && index + 1 < len {
        match chars[index + 1] {
            'x' | 'X' | 'b' | 'B' | 'o' | 'O' => {
                index += 2;
                while index < len && (chars[index].is_ascii_hexdigit() || chars[index] == '_') {
                    index += 1;
                }
                while index < len && (chars[index].is_ascii_alphanumeric() || chars[index] == '_')
                {
                    index += 1;
                }
                return index;
            }
            _ => {}
        }
    }
    while index < len && (chars[index].is_ascii_digit() || chars[index] == '_') {
        index += 1;
    }
    if index < len
        && chars[index] == '.'
        && index + 1 < len
        && chars[index + 1].is_ascii_digit()
    {
        index += 1;
        while index < len && (chars[index].is_ascii_digit() || chars[index] == '_') {
            index += 1;
        }
    }
    if index < len && matches!(chars[index], 'e' | 'E') {
        let mut next = index + 1;
        if next < len && matches!(chars[next], '+' | '-') {
            next += 1;
        }
        if next < len && chars[next].is_ascii_digit() {
            index = next + 1;
            while index < len && chars[index].is_ascii_digit() {
                index += 1;
            }
        }
    }
    while index < len && (chars[index].is_ascii_alphanumeric() || chars[index] == '_') {
        index += 1;
    }
    index
}

fn next_non_whitespace(chars: &[char], mut index: usize) -> Option<char> {
    while index < chars.len() {
        if !chars[index].is_whitespace() {
            return Some(chars[index]);
        }
        index += 1;
    }
    None
}

const FALLBACK_KEYWORDS: &[&str] = &[
    "abstract", "and", "any", "as", "assert", "async", "await", "boolean", "break", "byte",
    "case", "catch", "chan", "char", "class", "const", "continue", "crate", "def", "default",
    "defer", "del", "delete", "do", "done", "double", "dyn", "elif", "else", "end", "enum",
    "esac", "except", "export", "extends", "extern", "fi", "final", "finally", "float", "fn",
    "for", "from", "func", "function", "global", "go", "goto", "if", "impl", "implements",
    "import", "in", "inline", "instanceof", "int", "interface", "is", "keyof", "lambda", "let",
    "local", "long", "loop", "map", "match", "mod", "module", "move", "mut", "namespace",
    "never", "new", "nonlocal", "not", "number", "object", "of", "or", "override", "package",
    "pass", "private", "protected", "pub", "public", "raise", "range", "readonly", "ref",
    "register", "return", "satisfies", "select", "self", "short", "signed", "sizeof", "static",
    "string", "struct", "super", "switch", "then", "this", "throw", "throws", "trait", "try",
    "type", "typedef", "typeof", "union", "unknown", "unsafe", "unsigned", "use", "using", "val",
    "var", "virtual", "void", "volatile", "when", "where", "while", "with", "yield",
];

const FALLBACK_SQL_KEYWORDS: &[&str] = &[
    "all", "alter", "and", "as", "avg", "by", "case", "count", "create", "database", "delete",
    "distinct", "drop", "else", "end", "exists", "foreign", "from", "group", "having", "if",
    "in", "index", "inner", "insert", "into", "is", "join", "key", "left", "like", "limit",
    "max", "min", "not", "null", "offset", "on", "or", "order", "outer", "primary", "references",
    "right", "select", "set", "sum", "table", "then", "union", "update", "values", "view",
    "when", "where",
];

const FALLBACK_BUILTINS: &[&str] = &[
    "assert", "bool", "cin", "console", "cout", "dict", "echo", "endl", "filter", "float",
    "format", "int", "json", "len", "list", "log", "map", "math", "open", "os", "panic", "pop",
    "print", "printf", "println", "push", "range", "read", "reduce", "require", "set", "std",
    "str", "string", "sys", "tuple", "vec",
];

fn word_kind(word: &str, language: &str) -> Option<TokenKind> {
    let lower = word.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "true" | "false" | "null" | "none" | "nil" | "undefined" | "nan" | "infinity"
    ) {
        return Some(TokenKind::Constant);
    }
    if language == "sql" {
        if FALLBACK_SQL_KEYWORDS.contains(&lower.as_str()) {
            return Some(TokenKind::Keyword);
        }
    } else if FALLBACK_KEYWORDS.contains(&word) {
        return Some(TokenKind::Keyword);
    }
    if FALLBACK_BUILTINS.contains(&word) {
        return Some(TokenKind::Builtin);
    }
    if word.starts_with('$') && word.len() > 1 {
        return Some(TokenKind::Variable);
    }
    let mut chars = word.chars();
    if chars.next().is_some_and(char::is_uppercase) {
        if word.chars().any(char::is_lowercase) {
            return Some(TokenKind::Type);
        }
        if word.chars().any(char::is_alphabetic) {
            return Some(TokenKind::Constant);
        }
    }
    None
}

fn push_token(tokens: &mut Vec<Token>, start: usize, end: usize, kind: TokenKind) {
    if end > start {
        tokens.push(Token { start, end, kind });
    }
}

fn is_operator_char(ch: char) -> bool {
    matches!(
        ch,
        '+' | '-' | '*' | '/' | '%' | '=' | '!' | '<' | '>' | '&' | '|' | '^' | '~' | '?' | ':'
    )
}

/// Lightweight, dependency-free lexical fallback highlighter for a single line.
///
/// Used when `winc_syntax` has no language rule for a file or produces only plain tokens.
pub fn fallback_tokenize_line(line: &str) -> Vec<Token> {
    fallback_tokenize_line_with_language(line, "")
}

/// Same as [`fallback_tokenize_line`] with a language id/alias for keyword/comment selection.
pub fn fallback_tokenize_line_with_language(line: &str, language: &str) -> Vec<Token> {
    let raw = language.trim().to_ascii_lowercase();
    let normalized: &str = match raw.as_str() {
        "sh" | "bash" | "zsh" => "shell",
        "js" => "javascript",
        "ts" => "typescript",
        "yml" => "yaml",
        "conf" | "cfg" => "ini",
        "md" => "markdown",
        "py" => "python",
        "rs" => "rust",
        "kt" => "kotlin",
        "cs" => "csharp",
        "c++" => "cpp",
        "docker" => "dockerfile",
        "make" => "makefile",
        "jsonc" | "json5" => "json",
        other => other,
    };
    fallback_tokenize_line_impl(line, normalized)
}

fn fallback_tokenize_line_impl(line: &str, language: &str) -> Vec<Token> {
    let chars: Vec<char> = line.chars().collect();
    let len = chars.len();
    let mut tokens: Vec<Token> = Vec::new();
    if len == 0 {
        return tokens;
    }
    let markup = matches!(
        language,
        "html" | "xml" | "svg" | "vue" | "svelte" | "xhtml"
    );
    let css = matches!(language, "css" | "scss" | "sass" | "less" | "wxss");
    let config_props = matches!(
        language,
        "json" | "yaml" | "toml" | "ini" | "properties" | "dotenv"
    );
    let markers = line_comment_markers(language);
    let has_block = language_has_block_comments(language);
    let allow_dash = css || markup;
    let first_non_ws = chars
        .iter()
        .position(|ch| !ch.is_whitespace())
        .unwrap_or(len);
    let mut in_tag = false;
    let mut expect_tag_name = false;
    let mut index = 0usize;

    while index < len {
        let ch = chars[index];

        // Comments (line/block/markup) are recognized before any other token.
        if has_block && starts_with_chars(&chars, index, "/*") {
            let end = consume_until(&chars, index + 2, "*/");
            push_token(&mut tokens, index, end, TokenKind::Comment);
            index = end;
            continue;
        }
        if markers.contains(&"<!--") && starts_with_chars(&chars, index, "<!--") {
            let end = consume_until(&chars, index + 4, "-->");
            push_token(&mut tokens, index, end, TokenKind::Comment);
            index = end;
            continue;
        }
        let mut line_comment_end: Option<usize> = None;
        for marker in markers {
            if *marker == "/*" || *marker == "<!--" {
                continue;
            }
            if marker_starts_comment(&chars, index, marker) {
                line_comment_end = Some(len);
                break;
            }
        }
        if let Some(end) = line_comment_end {
            push_token(&mut tokens, index, end, TokenKind::Comment);
            break;
        }

        if markup && !in_tag {
            if ch == '<' {
                push_token(&mut tokens, index, index + 1, TokenKind::Operator);
                in_tag = true;
                expect_tag_name = true;
                index += 1;
                continue;
            }
            if ch == '&' {
                let end = consume_until(&chars, index + 1, ";");
                if end > index + 1 && end <= len && chars.get(end - 1) == Some(&';') {
                    push_token(&mut tokens, index, end, TokenKind::Escape);
                    index = end;
                    continue;
                }
            }
            index += 1;
            continue;
        }

        if markup && in_tag {
            if ch == '>' {
                push_token(&mut tokens, index, index + 1, TokenKind::Operator);
                in_tag = false;
                expect_tag_name = false;
                index += 1;
                continue;
            }
            if matches!(ch, '"' | '\'') {
                let end = scan_string_token(&chars, index);
                push_token(&mut tokens, index, end, TokenKind::String);
                index = end;
                continue;
            }
            if is_ident_start(ch) {
                let start = index;
                let mut end = index + 1;
                while end < len && (is_ident_char(chars[end]) || chars[end] == '-') {
                    end += 1;
                }
                let kind = if expect_tag_name {
                    expect_tag_name = false;
                    TokenKind::Tag
                } else {
                    TokenKind::Attribute
                };
                push_token(&mut tokens, start, end, kind);
                index = end;
                continue;
            }
            if is_operator_char(ch) {
                let start = index;
                index += 1;
                while index < len
                    && is_operator_char(chars[index])
                    && !starts_with_chars(&chars, index, "//")
                    && !starts_with_chars(&chars, index, "/*")
                {
                    index += 1;
                }
                push_token(&mut tokens, start, index, TokenKind::Operator);
                continue;
            }
            index += 1;
            continue;
        }

        if matches!(ch, '"' | '\'' | '`') {
            let end = scan_string_token(&chars, index);
            let kind = if config_props && next_non_whitespace(&chars, end) == Some(':') {
                TokenKind::Property
            } else {
                TokenKind::String
            };
            push_token(&mut tokens, index, end, kind);
            index = end;
            continue;
        }

        if (language == "toml" || language == "ini") && index == first_non_ws && ch == '[' {
            if let Some(close) = chars[index..].iter().position(|&c| c == ']') {
                let end = index + close + 1;
                push_token(&mut tokens, index, end, TokenKind::Heading);
                index = end;
                continue;
            }
        }

        if css && ch == '#' {
            let mut end = index + 1;
            while end < len && chars[end].is_ascii_hexdigit() {
                end += 1;
            }
            if end > index + 1 && (end - index - 1 == 3 || end - index - 1 == 4 || end - index - 1 == 6 || end - index - 1 == 8) {
                push_token(&mut tokens, index, end, TokenKind::Number);
                index = end;
                continue;
            }
        }

        if ch == '#' && language == "rust" {
            if chars.get(index + 1) == Some(&'[') {
                let mut end = index + 2;
                while end < len && is_ident_char(chars[end]) {
                    end += 1;
                }
                push_token(&mut tokens, index, end, TokenKind::Decorator);
                index = end;
                continue;
            }
        }

        if ch == '#'
            && index == first_non_ws
            && matches!(language, "c" | "cpp" | "csharp" | "objective-c" | "objective-cpp")
        {
            let mut end = index + 1;
            if end < len && is_ident_start(chars[end]) {
                end += 1;
                while end < len && is_ident_char(chars[end]) {
                    end += 1;
                }
            }
            push_token(&mut tokens, index, end, TokenKind::Decorator);
            index = end;
            continue;
        }

        if ch == '@' && chars.get(index + 1).is_some_and(|next| is_ident_start(*next)) {
            let mut end = index + 2;
            while end < len && is_ident_char(chars[end]) {
                end += 1;
            }
            push_token(&mut tokens, index, end, TokenKind::Decorator);
            index = end;
            continue;
        }

        if ch.is_ascii_digit() {
            let end = scan_number_token(&chars, index);
            push_token(&mut tokens, index, end, TokenKind::Number);
            index = end;
            continue;
        }

        if is_ident_start(ch) {
            let start = index;
            let mut end = index + 1;
            while end < len
                && (is_ident_char(chars[end]) || (allow_dash && chars[end] == '-'))
            {
                end += 1;
            }
            if language == "rust" && chars.get(end) == Some(&'!') {
                push_token(&mut tokens, start, end + 1, TokenKind::Macro);
                index = end + 1;
                continue;
            }
            let word: String = chars[start..end].iter().collect();
            let next = next_non_whitespace(&chars, end);
            let is_key_value_key = config_props && matches!(next, Some(':') | Some('='))
                || css && next == Some(':');
            let kind = if is_key_value_key {
                Some(TokenKind::Property)
            } else {
                word_kind(&word, language).or_else(|| {
                    if next == Some('(') {
                        Some(TokenKind::Function)
                    } else {
                        None
                    }
                })
            };
            if let Some(kind) = kind {
                push_token(&mut tokens, start, end, kind);
            }
            index = end;
            continue;
        }

        if is_operator_char(ch) {
            let start = index;
            index += 1;
            while index < len
                && is_operator_char(chars[index])
                && !starts_with_chars(&chars, index, "//")
                && !starts_with_chars(&chars, index, "/*")
                && !starts_with_chars(&chars, index, "--")
            {
                index += 1;
            }
            push_token(&mut tokens, start, index, TokenKind::Operator);
            continue;
        }

        index += 1;
    }
    tokens
}

/// Detects the language from `file_name` (with first-line shebang fallback) and highlights
/// `source` line by line. Falls back to the lexical highlighter when `winc_syntax` yields only
/// plain tokens.
pub fn tokenize_code(file_name: &str, source: &str) -> CodeDoc {
    let base = code_file_base_name(file_name);
    let first_line = source.lines().next().unwrap_or("");
    let language = resolve_code_language(base, first_line);
    let mut lines: Vec<String> = source.split('\n').map(str::to_string).collect();
    let mut rows = if language.id == "text" {
        vec![Vec::new(); lines.len()]
    } else {
        highlight_block(language, source)
    };
    while rows.len() < lines.len() {
        rows.push(Vec::new());
    }
    while lines.len() < rows.len() {
        lines.push(String::new());
    }
    let fallback_language = if language.id == "text" {
        ""
    } else {
        language.id
    };
    for (index, line) in lines.iter().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        let only_plain = rows[index].is_empty()
            || rows[index]
                .iter()
                .all(|token| token.kind == TokenKind::Text);
        if only_plain {
            let fallback = fallback_tokenize_line_with_language(line, fallback_language);
            if !fallback.is_empty() {
                rows[index] = fallback;
            }
        }
    }
    CodeDoc {
        language: language.id.to_string(),
        language_name: language.name.to_string(),
        lines,
        tokens: rows,
    }
}

/// Paints a highlighted code document onto a canvas painter.
pub fn paint_code(painter: &mut Painter<'_>, doc: &CodeDoc, origin: (f32, f32)) {
    let theme = *painter.theme();
    let (width, height) = painter.size();
    if width > 0.0 && height > 0.0 {
        painter.rect(Rect::new(0.0, 0.0, width, height), theme.surface);
        painter.opaque();
    }
    let font = Font::mono(13.0);
    let line_height = 19.0;
    let gutter = 42.0;
    let mut y = origin.1;
    for (index, line) in doc.lines.iter().enumerate() {
        let number = format!("{:>4}", index + 1);
        painter.text(
            font,
            (origin.0, y),
            number,
            theme.muted_foreground,
        );
        let chars: Vec<char> = line.chars().collect();
        let mut x = origin.0 + gutter;
        let mut cursor = 0usize;
        if let Some(tokens) = doc.tokens.get(index) {
            for token in tokens {
                let start = token.start.min(chars.len());
                let end = token.end.min(chars.len());
                if start > cursor {
                    let chunk: String = chars[cursor..start].iter().collect();
                    painter.text(font, (x, y), &chunk, theme.foreground);
                    x += painter.measure(font, &chunk);
                }
                if end > start && end > cursor {
                    let from = cursor.max(start);
                    let chunk: String = chars[from..end].iter().collect();
                    painter.text(
                        font,
                        (x, y),
                        &chunk,
                        token_color(token.kind, theme.is_dark()),
                    );
                    x += painter.measure(font, &chunk);
                    cursor = end;
                }
            }
        }
        if cursor < chars.len() {
            let rest: String = chars[cursor..].iter().collect();
            painter.text(font, (x, y), &rest, theme.foreground);
        }
        y += line_height;
    }
}

/// Height needed to display a highlighted code document.
pub fn code_doc_height(doc: &CodeDoc) -> f32 {
    doc.lines.len().max(1) as f32 * 19.0 + 32.0
}

// ---------------------------------------------------------------------------
// Unified image preview state (document window + chat lightbox)
// ---------------------------------------------------------------------------

pub const IMAGE_ZOOM_MIN: f32 = 0.01;
pub const IMAGE_ZOOM_MAX: f32 = 5.0;
pub const IMAGE_ZOOM_STEP: f32 = 1.25;

/// Pan/zoom/fit state shared by the document-window image preview and the chat image lightbox.
#[derive(Debug, Clone, PartialEq)]
pub struct ImagePreviewState {
    pub zoom: f32,
    pub fit_to_window: bool,
    pub pan_x: f32,
    pub pan_y: f32,
    pub dragging: bool,
    pub drag_start_x: f32,
    pub drag_start_y: f32,
    pub drag_origin_pan_x: f32,
    pub drag_origin_pan_y: f32,
}

impl Default for ImagePreviewState {
    fn default() -> Self {
        Self {
            zoom: 1.0,
            fit_to_window: true,
            pan_x: 0.0,
            pan_y: 0.0,
            dragging: false,
            drag_start_x: 0.0,
            drag_start_y: 0.0,
            drag_origin_pan_x: 0.0,
            drag_origin_pan_y: 0.0,
        }
    }
}

impl ImagePreviewState {
    pub fn new() -> Self {
        Self::default()
    }

    /// Keep the point under the cursor stationary as the scale changes.
    pub fn anchor_zoom(&mut self, previous: f32, (x, y): (f32, f32)) {
        let factor = self.zoom / previous.max(f32::EPSILON);
        self.pan_x = x - (x - self.pan_x) * factor;
        self.pan_y = y - (y - self.pan_y) * factor;
        self.end_drag();
    }

    /// Center images smaller than the viewport and never pan beyond an image edge.
    pub fn clamp_pan(&mut self, width: f32, height: f32, view_w: f32, view_h: f32) {
        let dx = (width - view_w).max(0.0) / 2.0;
        let dy = (height - view_h).max(0.0) / 2.0;
        self.pan_x = self.pan_x.clamp(-dx, dx);
        self.pan_y = self.pan_y.clamp(-dy, dy);
    }

    /// Multiplies the zoom by `factor`, clamped to `[0.01, 5.0]`.
    pub fn zoom_by_factor(&mut self, factor: f32) {
        if !factor.is_finite() || factor <= 0.0 {
            return;
        }
        self.zoom = (self.zoom * factor).clamp(IMAGE_ZOOM_MIN, IMAGE_ZOOM_MAX);
        self.fit_to_window = false;
    }

    pub fn zoom_in(&mut self) {
        self.zoom_by_factor(IMAGE_ZOOM_STEP);
    }

    pub fn zoom_out(&mut self) {
        self.zoom_by_factor(1.0 / IMAGE_ZOOM_STEP);
    }

    /// Handles a mouse-wheel delta: positive scrolls up (zoom in), negative zooms out.
    pub fn zoom_wheel(&mut self, delta_y: f32) {
        if !delta_y.is_finite() || delta_y == 0.0 {
            return;
        }
        if delta_y > 0.0 {
            self.zoom_by_factor(1.1);
        } else {
            self.zoom_by_factor(1.0 / 1.1);
        }
    }

    /// Restores fit-to-window mode (100% base zoom, no pan).
    pub fn reset_fit(&mut self) {
        self.zoom = 1.0;
        self.fit_to_window = true;
        self.pan_x = 0.0;
        self.pan_y = 0.0;
        self.dragging = false;
        self.drag_start_x = 0.0;
        self.drag_start_y = 0.0;
        self.drag_origin_pan_x = 0.0;
        self.drag_origin_pan_y = 0.0;
    }

    /// Switches to 1:1 actual size (leaves fit-to-window mode, clears pan).
    pub fn reset_actual_size(&mut self) {
        self.zoom = 1.0;
        self.fit_to_window = false;
        self.pan_x = 0.0;
        self.pan_y = 0.0;
        self.dragging = false;
        self.drag_start_x = 0.0;
        self.drag_start_y = 0.0;
        self.drag_origin_pan_x = 0.0;
        self.drag_origin_pan_y = 0.0;
    }

    pub fn begin_drag(&mut self, x: f32, y: f32) {
        if !x.is_finite() || !y.is_finite() {
            return;
        }
        self.dragging = true;
        self.drag_start_x = x;
        self.drag_start_y = y;
        self.drag_origin_pan_x = self.pan_x;
        self.drag_origin_pan_y = self.pan_y;
    }

    pub fn update_drag(&mut self, x: f32, y: f32) {
        if !self.dragging || !x.is_finite() || !y.is_finite() {
            return;
        }
        self.fit_to_window = false;
        self.pan_x = self.drag_origin_pan_x + (x - self.drag_start_x);
        self.pan_y = self.drag_origin_pan_y + (y - self.drag_start_y);
    }

    pub fn end_drag(&mut self) {
        self.dragging = false;
    }

    #[cfg(test)]
    pub fn zoom_percent(&self) -> u32 {
        (self.zoom * 100.0).round() as u32
    }
}

/// Steps a gallery index by `delta`, wrapping around `[0, total)` cleanly.
pub fn step_gallery_index(current: usize, total: usize, delta: isize) -> usize {
    if total == 0 {
        return 0;
    }
    let current = current.min(total - 1) as i128;
    let total = total as i128;
    ((current + delta as i128).rem_euclid(total)) as usize
}

// ---------------------------------------------------------------------------
// Image decoding (image bytes -> cpui::Bitmap)
// ---------------------------------------------------------------------------

/// Decodes PNG/JPEG/GIF/WebP/BMP/ICO bytes into a bitmap.
pub fn decode_image_bitmap(bytes: &[u8]) -> Result<Bitmap, String> {
    let pixels = decode_image_bytes(bytes)?;
    Bitmap::from_rgba(pixels.width, pixels.height, pixels.rgba)
        .ok_or_else(|| "图片尺寸与像素数据不匹配".to_string())
}


/// Decodes SVG text into a bitmap by rasterizing at its intrinsic size (capped for safety).
pub fn decode_svg_bitmap(text: &str) -> Result<Bitmap, String> {
    let picture = winc_preview::svg::load(text, None, None)?;
    let width = picture.width.clamp(1, 2048);
    let height = picture.height.clamp(1, 2048);
    let pixels = picture.render(width, height);
    Bitmap::from_rgba(pixels.width, pixels.height, pixels.rgba)
        .ok_or_else(|| "SVG 渲染结果与尺寸不匹配".to_string())
}

/// Returns whether `path` has an `.svg` extension.
pub fn is_svg_path(path: &std::path::Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("svg"))
}

/// Returns whether `path` looks like a Markdown file.
pub fn is_markdown_path(path: &std::path::Path) -> bool {
    if winc_preview::markdown::is_markdown(path) {
        return true;
    }
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("txt"))
}

/// Returns whether `path` has a raster image extension supported by `decode_bytes`.
pub fn is_image_path(path: &std::path::Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .is_some_and(|ext| {
            matches!(
                ext.as_str(),
                "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "ico" | "cur"
            )
        })
}

// ---------------------------------------------------------------------------
// File content classification + text sniffing
// ---------------------------------------------------------------------------

/// Number of leading bytes inspected for text/binary sniffing.
pub const CONTENT_SNIFF_BYTES: usize = 8192;

/// Classification of a document/file payload for preview and editing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocumentFileKind {
    /// Raster image format decoded by `decode_bytes` / rendered as a bitmap.
    Image,
    /// SVG markup (previewable as an image and editable as text).
    Svg,
    /// HTML markup (safe structural preview and editable as source).
    Html,
    /// Audio or video container.
    AudioVideo,
    /// PDF document.
    Pdf,
    /// Office / document container (docx, xlsx, pptx, legacy Office, epub).
    Office,
    /// Text-like content (source code, markup, config, logs, GBK text, ...).
    Text,
    /// Binary payload that should not be rendered as text.
    Binary,
}

fn path_extension_lower(file_name: &str) -> String {
    std::path::Path::new(file_name)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .unwrap_or_default()
}

fn classify_extension(ext: &str) -> Option<DocumentFileKind> {
    match ext {
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "ico" | "cur" => {
            Some(DocumentFileKind::Image)
        }
        "svg" => Some(DocumentFileKind::Svg),
        "html" | "htm" | "xhtml" => Some(DocumentFileKind::Html),
        "mp3" | "wav" | "ogg" | "flac" | "m4a" | "aac" | "mp4" | "webm" | "mov" | "mkv"
        | "avi" => Some(DocumentFileKind::AudioVideo),
        "pdf" => Some(DocumentFileKind::Pdf),
        "docx" | "docm" | "dotx" | "dotm" | "xlsx" | "xlsm" | "pptx" | "epub" | "doc"
        | "xls" | "ppt" => Some(DocumentFileKind::Office),
        _ => None,
    }
}

fn classify_magic(bytes: &[u8]) -> Option<DocumentFileKind> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n")
        || bytes.starts_with(&[0xFF, 0xD8, 0xFF])
        || bytes.starts_with(b"GIF87a")
        || bytes.starts_with(b"GIF89a")
        || (bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP")
    {
        return Some(DocumentFileKind::Image);
    }
    if bytes.starts_with(b"%PDF-") {
        return Some(DocumentFileKind::Pdf);
    }
    // Legacy OLE compound document magic (legacy Office formats).
    if bytes.starts_with(&[0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]) {
        return Some(DocumentFileKind::Office);
    }
    None
}

fn classify_mime(mime: &str) -> Option<DocumentFileKind> {
    let mime = mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if mime.is_empty() {
        return None;
    }
    if mime == "image/svg+xml" {
        return Some(DocumentFileKind::Svg);
    }
    if mime == "text/html" || mime == "application/xhtml+xml" {
        return Some(DocumentFileKind::Html);
    }
    if mime.starts_with("image/") {
        return Some(DocumentFileKind::Image);
    }
    if mime.starts_with("audio/") || mime.starts_with("video/") {
        return Some(DocumentFileKind::AudioVideo);
    }
    if mime == "application/pdf" {
        return Some(DocumentFileKind::Pdf);
    }
    if matches!(
        mime.as_str(),
        "application/msword"
            | "application/vnd.ms-excel"
            | "application/vnd.ms-powerpoint"
            | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            | "application/vnd.openxmlformats-officedocument.presentationml.presentation"
            | "application/epub+zip"
    ) {
        return Some(DocumentFileKind::Office);
    }
    None
}

/// Decodes text content by sniffing leading bytes: rejects NUL-containing payloads and falls
/// back to `chardetng` + `encoding_rs` for legacy encodings such as GBK/GB18030/Shift-JIS.
pub fn sniff_text_content(bytes: &[u8]) -> Option<String> {
    let sample = &bytes[..bytes.len().min(CONTENT_SNIFF_BYTES)];
    if sample.contains(&0) {
        return None;
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        return Some(text.to_string());
    }
    let mut detector = chardetng::EncodingDetector::new();
    detector.feed(sample, true);
    let encoding = detector.guess(None, false);
    let (decoded, had_errors) = encoding.decode_without_bom_handling(bytes);
    if had_errors {
        None
    } else {
        Some(decoded.into_owned())
    }
}

/// Classifies a file using extension + magic bytes first, then content sniffing for everything
/// else (so e.g. `.py` served as `application/octet-stream` is treated as text).
pub fn classify_document_file(
    file_name: &str,
    mime_type: &str,
    bytes: &[u8],
) -> DocumentFileKind {
    let ext = path_extension_lower(file_name);
    if let Some(kind) = classify_extension(&ext) {
        return kind;
    }
    if let Some(kind) = classify_magic(bytes) {
        return kind;
    }
    if let Some(kind) = classify_mime(mime_type) {
        return kind;
    }
    if sniff_text_content(bytes).is_some() {
        DocumentFileKind::Text
    } else {
        DocumentFileKind::Binary
    }
}

/// Returns decoded text for text-like documents (including SVG markup and legacy-encoded code),
/// or `None` for binary formats.
pub fn decode_file_text(file_name: &str, mime_type: &str, bytes: &[u8]) -> Option<String> {
    match classify_document_file(file_name, mime_type, bytes) {
        DocumentFileKind::Text | DocumentFileKind::Svg | DocumentFileKind::Html => {
            sniff_text_content(bytes)
        }
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Chat collaboration helpers (M2-4)
// ---------------------------------------------------------------------------

/// Maximum number of repository file references surfaced on a chat message card.
#[allow(dead_code)]
pub const MAX_REPO_FILE_REFS: usize = 4;

#[allow(dead_code)]
fn collab_token_re() -> &'static Regex {
    static TOKEN: OnceLock<Regex> = OnceLock::new();
    TOKEN.get_or_init(|| Regex::new(r"[A-Za-z0-9_.\-/]+").expect("valid path token regex"))
}

#[allow(dead_code)]
fn collab_backtick_re() -> &'static Regex {
    static BACKTICK: OnceLock<Regex> = OnceLock::new();
    BACKTICK.get_or_init(|| Regex::new(r"`([^`\r\n]{1,200})`").expect("valid backtick regex"))
}

#[allow(dead_code)]
fn trim_path_candidate(raw: &str) -> Option<String> {
    let mut candidate = raw.trim().trim_matches(|ch: char| {
        matches!(
            ch,
            '"' | '\''
                | '`'
                | '('
                | ')'
                | '['
                | ']'
                | '{'
                | '}'
                | '<'
                | '>'
                | ','
                | ';'
                | ':'
                | '，'
                | '。'
                | '；'
                | '：'
                | '、'
                | '（'
                | '）'
        )
    });
    while let Some(stripped) = candidate.strip_suffix('.') {
        candidate = stripped;
    }
    if candidate.is_empty() || candidate.len() > 200 {
        return None;
    }
    if candidate.chars().any(char::is_whitespace) {
        return None;
    }
    if candidate.contains("://") || candidate.starts_with('/') || candidate.starts_with('~') {
        return None;
    }
    if candidate == "." || candidate == ".." || !(candidate.contains('.') || candidate.contains('/'))
    {
        return None;
    }
    Some(candidate.to_string())
}

/// Extracts safe, existing repository-relative file paths referenced in a chat message.
///
/// Paths may be wrapped in backticks or written as plain relative paths. Every candidate is
/// validated through the read-only sandbox (`resolve_safe_path`), so `..` traversal, absolute
/// paths, symlink escapes and sensitive files (`.env`, keys, secrets) are rejected. Results are
/// deduplicated in message order and capped at [`MAX_REPO_FILE_REFS`].
#[allow(dead_code)]
pub fn extract_repo_file_refs(content: &str, repo_root: &std::path::Path) -> Vec<String> {
    if content.trim().is_empty() {
        return Vec::new();
    }
    let Ok(canonical_root) = std::fs::canonicalize(repo_root) else {
        return Vec::new();
    };
    if !canonical_root.is_dir() {
        return Vec::new();
    }

    let mut candidates: Vec<(usize, String)> = Vec::new();
    for captures in collab_backtick_re().captures_iter(content) {
        if let Some(inner) = captures.get(1) {
            candidates.push((inner.start(), inner.as_str().to_string()));
        }
    }
    for found in collab_token_re().find_iter(content) {
        candidates.push((found.start(), found.as_str().to_string()));
    }
    candidates.sort_by_key(|(position, _)| *position);

    let mut refs = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for (_, raw) in candidates {
        if refs.len() >= MAX_REPO_FILE_REFS {
            break;
        }
        let Some(candidate) = trim_path_candidate(&raw) else {
            continue;
        };
        let Ok(resolved) =
            crate::runner_sandbox::resolve_safe_path(&canonical_root, &candidate)
        else {
            continue;
        };
        let Ok(relative) = resolved.strip_prefix(&canonical_root) else {
            continue;
        };
        let rel_str = relative.to_string_lossy().replace('\\', "/");
        if rel_str.is_empty() {
            continue;
        }
        if seen.insert(rel_str.clone()) {
            refs.push(rel_str);
        }
    }
    refs
}

/// Formats preview/editor content as a Markdown quote snippet suitable for pasting into
/// the chat composer. Secrets are redacted via `runner_engine::redact_secrets` before any
/// truncation, and long content is cleanly clipped on a character boundary.
#[allow(dead_code)]
pub fn format_winc_snippet_for_chat(title: &str, content: &str, max_chars: usize) -> String {
    let safe_title = crate::runner_engine::redact_secrets(title.trim());
    let normalized = content.replace("\r\n", "\n").replace('\r', "\n");
    let redacted = crate::runner_engine::redact_secrets(normalized.trim());
    let total_chars = redacted.chars().count();
    let excerpt = if total_chars > max_chars {
        if max_chars == 0 {
            String::new()
        } else {
            let mut clipped: String = redacted.chars().take(max_chars - 1).collect();
            clipped.push('…');
            clipped
        }
    } else {
        redacted
    };

    let mut out = if safe_title.is_empty() {
        "> 【文档引用】".to_string()
    } else {
        format!("> 【文档引用】{safe_title}")
    };
    if !excerpt.is_empty() {
        for line in excerpt.split('\n') {
            out.push('\n');
            out.push('>');
            if !line.is_empty() {
                out.push(' ');
                out.push_str(line);
            }
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Markdown internal document link resolution
// ---------------------------------------------------------------------------

/// Result of resolving a link target clicked inside a project document.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DocLinkTarget {
    /// External `http://` or `https://` URL to open in the system browser.
    External(String),
    /// A project document matched by id, relative path, filename or title.
    ProjectDoc(String),
    /// No project document matched the target.
    Unresolved(String),
}

fn link_hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn link_percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) =
                (link_hex_value(bytes[i + 1]), link_hex_value(bytes[i + 2]))
            {
                out.push(hi * 16 + lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.to_string())
}

fn strip_markdown_extension(name: &str) -> &str {
    for suffix in [".markdown", ".md"] {
        if name.len() > suffix.len()
            && name
                .get(name.len() - suffix.len()..)
                .is_some_and(|tail| tail.eq_ignore_ascii_case(suffix))
        {
            return &name[..name.len() - suffix.len()];
        }
    }
    name
}

fn document_matches_link_name(doc: &ProjectDocument, target_name: &str) -> bool {
    let target = target_name.trim();
    if target.is_empty() {
        return false;
    }
    let target_lower = target.to_lowercase();
    let target_stem = strip_markdown_extension(&target_lower);
    let mut candidates: Vec<String> = Vec::new();
    if !doc.title.trim().is_empty() {
        candidates.push(doc.title.trim().to_lowercase());
    }
    if let Some(file_name) = doc
        .file_name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
    {
        candidates.push(file_name.to_lowercase());
    }
    candidates.iter().any(|candidate| {
        candidate == &target_lower || strip_markdown_extension(candidate) == target_stem
    })
}

fn doc_folder_components(
    doc: &ProjectDocument,
    folder_map: &HashMap<&str, &ProjectFolder>,
) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = if matches!(
        doc.parent_type.as_deref(),
        None | Some("") | Some("folder")
    ) {
        doc.parent_id.as_deref()
    } else {
        None
    };
    let mut seen: HashSet<String> = HashSet::new();
    while let Some(id) = current {
        let id = id.trim();
        if id.is_empty() || !seen.insert(id.to_string()) {
            break;
        }
        let Some(folder) = folder_map.get(id) else {
            break;
        };
        out.push(folder.name.trim().to_lowercase());
        current = if matches!(
            folder.parent_type.as_deref(),
            None | Some("") | Some("folder")
        ) {
            folder.parent_id.as_deref()
        } else {
            None
        };
    }
    out.reverse();
    out
}

fn components_match_ignore_case(left: &[String], right: &[String]) -> bool {
    left.len() == right.len()
        && left
            .iter()
            .zip(right)
            .all(|(a, b)| a.eq_ignore_ascii_case(b))
}

/// Resolves a Markdown link target against the current project document tree.
///
/// - `http://` / `https://` targets resolve to [`DocLinkTarget::External`].
/// - Relative targets (`./foo.md`, `../bar.md`, `sub/baz.md`, bare `foo.md` / `foo`) are resolved
///   against the current document's folder path first, then fall back to matching any project
///   document by `file_name`, `title` (with or without `.md`) or exact document id.
/// - Optional `#anchor` / `?query` suffixes are stripped for relative targets.
pub fn resolve_doc_link(
    target: &str,
    current_doc: Option<&ProjectDocument>,
    docs: &[ProjectDocument],
    folders: &[ProjectFolder],
) -> DocLinkTarget {
    let trimmed = target.trim();
    if trimmed.is_empty() {
        return DocLinkTarget::Unresolved(String::new());
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return DocLinkTarget::External(trimmed.to_string());
    }
    // Exact document id (unmodified target first, then the stripped path).
    if let Some(doc) = docs
        .iter()
        .find(|doc| !doc.id.is_empty() && doc.id == trimmed)
    {
        return DocLinkTarget::ProjectDoc(doc.id.clone());
    }
    if let Some(doc) = current_doc.filter(|doc| !doc.id.is_empty() && doc.id == trimmed) {
        return DocLinkTarget::ProjectDoc(doc.id.clone());
    }
    let base = trimmed.split(['#', '?']).next().unwrap_or("");
    let decoded = link_percent_decode(base);
    let decoded = decoded.trim();
    if decoded.is_empty() {
        if let Some(doc) = current_doc {
            return DocLinkTarget::ProjectDoc(doc.id.clone());
        }
        return DocLinkTarget::Unresolved(trimmed.to_string());
    }
    if let Some(doc) = docs
        .iter()
        .find(|doc| !doc.id.is_empty() && doc.id == decoded)
    {
        return DocLinkTarget::ProjectDoc(doc.id.clone());
    }
    if let Some(doc) = current_doc.filter(|doc| !doc.id.is_empty() && doc.id == decoded) {
        return DocLinkTarget::ProjectDoc(doc.id.clone());
    }

    let cleaned = decoded.replace('\\', "/");
    let cleaned = cleaned.trim_start_matches('/');
    let segments: Vec<&str> = cleaned
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect();
    if segments.is_empty() {
        return DocLinkTarget::Unresolved(trimmed.to_string());
    }

    let folder_map: HashMap<&str, &ProjectFolder> = folders
        .iter()
        .filter(|folder| !folder.id.is_empty())
        .map(|folder| (folder.id.as_str(), folder))
        .collect();
    let current_folders = current_doc
        .map(|doc| doc_folder_components(doc, &folder_map))
        .unwrap_or_default();
    let mut resolved: Vec<String> = current_folders;
    let mut escaped_root = false;
    for segment in &segments {
        match *segment {
            "." => {}
            ".." => {
                if resolved.pop().is_none() {
                    escaped_root = true;
                }
            }
            other => resolved.push(other.to_lowercase()),
        }
    }
    if !escaped_root && !resolved.is_empty() {
        let file_name = resolved.last().map(String::as_str).unwrap_or("");
        let folder_part = &resolved[..resolved.len() - 1];
        for doc in docs {
            let doc_folders = doc_folder_components(doc, &folder_map);
            if components_match_ignore_case(&doc_folders, folder_part)
                && document_matches_link_name(doc, file_name)
            {
                return DocLinkTarget::ProjectDoc(doc.id.clone());
            }
        }
    }
    // Fallback: match any document by filename/title anywhere in the project.
    let bare_name = segments.last().copied().unwrap_or("");
    for doc in docs {
        if document_matches_link_name(doc, bare_name) {
            return DocLinkTarget::ProjectDoc(doc.id.clone());
        }
    }
    DocLinkTarget::Unresolved(trimmed.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"# GTeam PoC

A paragraph with inline math $E=mc^2$ and **bold** text.

## Highlights

- First bullet
- Second bullet

### Rust Code

```rust
fn main() {
    let answer = 42;
}
```

### Mermaid Diagram

```mermaid
graph TD
    A[Start] --> B[End]
```
"#;

    fn palette(dark: bool) -> PreviewPalette {
        let theme = if dark {
            cpui::Theme::dark()
        } else {
            cpui::Theme::light()
        };
        PreviewPalette::from_theme(&theme)
    }

    #[test]
    fn markdown_parse_extracts_heading_outline() {
        let mut engine = PreviewEngine::new();
        let outline = engine.parse_markdown(SAMPLE);
        assert_eq!(outline.len(), 4);
        assert_eq!(
            outline[0],
            OutlineEntry {
                level: 1,
                title: "GTeam PoC".into(),
                anchor: "gteam-poc".into(),
                block_index: 0,
            }
        );
        assert_eq!(outline[1].level, 2);
        assert_eq!(outline[1].title, "Highlights");
        assert_eq!(outline[1].anchor, "highlights");
        assert_eq!(outline[2].level, 3);
        assert_eq!(outline[2].anchor, "rust-code");
        assert_eq!(outline[3].anchor, "mermaid-diagram");
        assert!(outline.windows(2).all(|w| w[0].block_index < w[1].block_index));
    }

    #[test]
    fn markdown_typeset_layout_produces_text_math_code_and_diagram_items() {
        let mut engine = PreviewEngine::new();
        assert_eq!(engine.render_error(), None);
        engine.layout(SAMPLE, 720.0, 16.0, palette(false));

        assert!(!engine.blocks().is_empty());
        assert!(engine.total_height() > 100.0);
        assert_eq!(engine.blocks().len(), engine.parsed().blocks.len());

        let mut text_items = 0usize;
        let mut fill_items = 0usize;
        let mut code_items = 0usize;
        let mut diagram_items = 0usize;
        let mut path_items = 0usize;
        let mut polygon_items = 0usize;
        let mut heading_anchors: Vec<String> = Vec::new();

        for block in engine.blocks() {
            for item in &block.items {
                match item {
                    Item::Text { .. } => text_items += 1,
                    Item::Fill { .. } => fill_items += 1,
                    Item::Code { diagram, .. } => {
                        code_items += 1;
                        if *diagram {
                            diagram_items += 1;
                        }
                    }
                    Item::Path { .. } => path_items += 1,
                    Item::Polygon { .. } => polygon_items += 1,
                    _ => {}
                }
            }
            heading_anchors.extend(block.anchors.iter().map(|(anchor, _, _)| anchor.clone()));
        }

        assert!(text_items > 10, "expected laid out text items, got {text_items}");
        assert!(fill_items > 0, "expected fills (code/heading backgrounds)");
        assert!(code_items >= 2, "expected Rust code block and mermaid code block");
        assert!(diagram_items >= 1, "expected mermaid diagram item");
        assert!(
            path_items + polygon_items > 0,
            "expected math/diagram vector items, got path={path_items} polygon={polygon_items}"
        );
        assert!(heading_anchors.iter().any(|a| a == "gteam-poc"));
        assert!(heading_anchors.iter().any(|a| a == "mermaid-diagram"));
    }

    #[test]
    fn markdown_layout_is_cached_and_dark_theme_relayouts() {
        let mut engine = PreviewEngine::new();
        engine.layout(SAMPLE, 640.0, 16.0, palette(false));
        let first_height = engine.total_height();
        let first_tops = engine.tops().to_vec();
        engine.layout(SAMPLE, 640.0, 16.0, palette(false));
        assert_eq!(engine.total_height(), first_height);
        assert_eq!(engine.tops(), first_tops.as_slice());

        engine.layout(SAMPLE, 640.0, 16.0, palette(true));
        assert!(engine.total_height() > 0.0);
    }

    #[test]
    fn syntax_highlighting_identifies_rust_keywords() {
        let doc = tokenize_code(
            "main.rs",
            "fn main() {\n    let answer = 42;\n    println!(\"{answer}\");\n}\n",
        );
        assert_eq!(doc.language, "rust");
        assert_eq!(doc.language_name, "Rust");
        assert_eq!(doc.lines.len(), 5);
        assert_eq!(doc.tokens.len(), doc.lines.len());

        let first_line = &doc.tokens[0];
        assert!(!first_line.is_empty());
        assert!(
            first_line
                .iter()
                .any(|token| token.kind == TokenKind::Keyword || token.kind == TokenKind::Function),
            "expected keyword/function tokens for `fn main`, got {first_line:?}"
        );
        let second_line = &doc.tokens[1];
        assert!(
            second_line
                .iter()
                .any(|token| token.kind == TokenKind::Number),
            "expected number token for `42`, got {second_line:?}"
        );
    }

    #[test]
    fn minimal_png_decodes_to_rgba_bitmap() {
        // 1x1 opaque red PNG.
        const RED_PNG: &[u8] = &[
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00,
            0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x78,
            0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0xc9, 0xfe, 0x92,
            0xef, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
        ];

        let pixels = decode_image_bytes(RED_PNG).unwrap();
        assert_eq!((pixels.width, pixels.height), (1, 1));
        assert_eq!(&pixels.rgba[..4], &[255, 0, 0, 255]);

        let bitmap = decode_image_bitmap(RED_PNG).unwrap();
        assert_eq!(bitmap.size(), (1, 1));
        assert_eq!(bitmap.rgba(), &[255, 0, 0, 255]);

        assert!(decode_image_bitmap(b"not an image").is_err());
    }


    #[test]
    fn minimal_svg_renders_to_bitmap() {
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2" fill="#ff0000"/></svg>"##;
        let bitmap = decode_svg_bitmap(svg).unwrap();
        assert_eq!(bitmap.size(), (2, 2));
        assert_eq!(bitmap.rgba().len(), 2 * 2 * 4);
        assert!(decode_svg_bitmap("<not-svg>").is_err());
    }

    #[test]
    fn extract_repo_file_refs_finds_safe_duplicates_deduped_and_blocks_unsafe() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "gteam-cpui-preview-collab-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::create_dir_all(dir.join("docs")).unwrap();
        std::fs::write(dir.join("src/app.ts"), "export const x = 1;\n").unwrap();
        std::fs::write(dir.join("src/other.rs"), "fn main() {}\n").unwrap();
        std::fs::write(dir.join("docs/guide.md"), "# Guide\n").unwrap();
        for i in 0..6 {
            std::fs::write(dir.join(format!("src/f{i}.ts")), "x\n").unwrap();
        }
        std::fs::write(dir.join(".env"), "SECRET=1\n").unwrap();
        std::fs::write(dir.join("server.pem"), "PRIVATE\n").unwrap();
        let outside = std::env::temp_dir().join(format!(
            "gteam-cpui-preview-outside-{}-{nanos}.txt",
            std::process::id()
        ));
        std::fs::write(&outside, "outside\n").unwrap();

        let content = "请看 `src/app.ts` 和 src/app.ts，以及 docs/guide.md、.env、server.pem、../outside.txt、missing.rs，还有 `src/other.rs`。";
        let refs = extract_repo_file_refs(content, &dir);
        assert_eq!(
            refs,
            vec![
                "src/app.ts".to_string(),
                "docs/guide.md".to_string(),
                "src/other.rs".to_string()
            ]
        );

        // Missing/invalid repo returns empty.
        assert!(extract_repo_file_refs(content, &dir.join("nope")).is_empty());
        assert!(extract_repo_file_refs("   ", &dir).is_empty());

        // Cap is 4 unique refs in message order.
        let many = "src/f0.ts src/f1.ts src/f2.ts src/f3.ts src/f4.ts src/f5.ts";
        let refs = extract_repo_file_refs(many, &dir);
        assert_eq!(refs.len(), MAX_REPO_FILE_REFS);

        let _ = std::fs::remove_file(&outside);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn format_winc_snippet_redacts_secrets_and_truncates_cleanly() {
        let content = "API_KEY=supersecretvalue123\n第二行内容比较长需要被截断处理";
        let snippet = format_winc_snippet_for_chat("README.md", content, 30);
        assert!(snippet.contains("【文档引用】README.md"));
        assert!(!snippet.contains("supersecretvalue123"));
        assert!(snippet.contains("[REDACTED]"));
        assert!(snippet.contains('…'));
        for line in snippet.lines() {
            assert!(line.starts_with('>'), "line={line}");
        }

        let title_secret = format_winc_snippet_for_chat("sk-proj-abcdefghijklmnopqrstuvwxyz123456", "ok", 100);
        assert!(!title_secret.contains("sk-proj-"));
        assert!(title_secret.contains("[REDACTED]"));

        let short = format_winc_snippet_for_chat("a.md", "hello", 100);
        assert_eq!(short, "> 【文档引用】a.md\n> hello");
        assert_eq!(format_winc_snippet_for_chat("", "", 10), "> 【文档引用】");
    }

    #[test]
    fn path_kind_detection() {
        use std::path::Path;
        assert!(is_markdown_path(Path::new("notes.md")));
        assert!(is_markdown_path(Path::new("README.markdown")));
        assert!(is_markdown_path(Path::new("notes.txt")));
        assert!(!is_markdown_path(Path::new("main.rs")));
        assert!(is_image_path(Path::new("a.png")));
        assert!(is_image_path(Path::new("photo.JPG")));
        assert!(!is_image_path(Path::new("main.rs")));
    }

    #[test]
    fn python_octet_stream_is_sniffed_as_text_and_highlighted() {
        let source = "def greet(name):\n    return f\"hi {name}\"\n";
        let bytes = source.as_bytes();
        assert_eq!(
            classify_document_file("main.py", "application/octet-stream", bytes),
            DocumentFileKind::Text
        );
        let decoded = decode_file_text("main.py", "application/octet-stream", bytes).unwrap();
        assert_eq!(decoded, source);

        let doc = tokenize_code("main.py", &decoded);
        assert_eq!(doc.language, "python");
        assert!(
            doc.tokens[0]
                .iter()
                .any(|token| token.kind == TokenKind::Keyword),
            "expected Python keyword token, got {:?}",
            doc.tokens[0]
        );
    }

    #[test]
    fn gbk_encoded_text_is_detected_and_decoded() {
        let original = "这是一个使用 GBK 编码保存的中文测试文件，用于验证自动检测与解码。";
        let (bytes, _, had_errors) = encoding_rs::GBK.encode(original);
        assert!(!had_errors);
        assert!(std::str::from_utf8(&bytes).is_err());
        assert_eq!(
            classify_document_file("legacy.txt", "application/octet-stream", &bytes),
            DocumentFileKind::Text
        );
        assert_eq!(
            decode_file_text("legacy.txt", "application/octet-stream", &bytes).as_deref(),
            Some(original)
        );
    }

    #[test]
    fn nul_containing_payload_is_binary() {
        let mut bytes = b"hello world".to_vec();
        bytes.insert(4, 0);
        assert_eq!(sniff_text_content(&bytes), None);
        assert_eq!(
            classify_document_file("blob.dat", "application/octet-stream", &bytes),
            DocumentFileKind::Binary
        );
        assert!(decode_file_text("blob.dat", "application/octet-stream", &bytes).is_none());
    }

    #[test]
    fn known_non_text_formats_classified_by_extension_and_magic() {
        assert_eq!(
            classify_document_file("logo.png", "application/octet-stream", b"not-png"),
            DocumentFileKind::Image
        );
        assert_eq!(
            classify_document_file("page.html", "application/octet-stream", b"<html></html>"),
            DocumentFileKind::Html
        );
        assert_eq!(
            classify_document_file("page.htm", "text/html; charset=utf-8", b"<p>x</p>"),
            DocumentFileKind::Html
        );
        assert_eq!(
            decode_file_text("page.html", "text/html", b"<p>hello</p>").as_deref(),
            Some("<p>hello</p>")
        );
        assert!(decode_file_text(
            "icon.svg",
            "image/svg+xml",
            b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>"
        )
        .is_some());
        assert_eq!(
            classify_document_file("photo.jpeg", "", b""),
            DocumentFileKind::Image
        );
        assert_eq!(
            classify_document_file("icon.svg", "image/svg+xml", b"<svg/>"),
            DocumentFileKind::Svg
        );
        assert_eq!(
            classify_document_file("spec.pdf", "application/octet-stream", b"%PDF-1.7"),
            DocumentFileKind::Pdf
        );
        assert_eq!(
            classify_document_file("unknown.pages", "application/octet-stream", b"%PDF-1.7"),
            DocumentFileKind::Pdf
        );
        assert_eq!(
            classify_document_file(
                "report.docx",
                "application/octet-stream",
                b"PK\x03\x04"
            ),
            DocumentFileKind::Office
        );
        assert_eq!(
            classify_document_file("legacy.doc", "", &[0xD0, 0xCF, 0x11, 0xE0]),
            DocumentFileKind::Office
        );
        assert_eq!(
            classify_document_file("book.epub", "application/epub+zip", b"PK\x03\x04"),
            DocumentFileKind::Office
        );
        assert_eq!(
            classify_document_file("clip.mp4", "video/mp4", &[0, 0, 0, 1]),
            DocumentFileKind::AudioVideo
        );
        assert_eq!(
            classify_document_file("voice.mp3", "audio/mpeg", &[0, 0, 0, 1]),
            DocumentFileKind::AudioVideo
        );
    }

    #[test]
    fn resolve_doc_link_handles_external_relative_title_id_and_unresolved() {
        let folders = vec![
            ProjectFolder {
                id: "f-docs".into(),
                project_id: "p1".into(),
                name: "docs".into(),
                ..ProjectFolder::default()
            },
            ProjectFolder {
                id: "f-sub".into(),
                project_id: "p1".into(),
                name: "sub".into(),
                parent_type: Some("folder".into()),
                parent_id: Some("f-docs".into()),
                ..ProjectFolder::default()
            },
        ];
        let documents = vec![
            ProjectDocument {
                id: "doc-main".into(),
                project_id: "p1".into(),
                title: "指南".into(),
                parent_type: Some("folder".into()),
                parent_id: Some("f-docs".into()),
                file_name: Some("guide.md".into()),
                ..ProjectDocument::default()
            },
            ProjectDocument {
                id: "doc-foo".into(),
                project_id: "p1".into(),
                title: "Foo".into(),
                parent_type: Some("folder".into()),
                parent_id: Some("f-docs".into()),
                file_name: Some("foo.md".into()),
                ..ProjectDocument::default()
            },
            ProjectDocument {
                id: "doc-bar".into(),
                project_id: "p1".into(),
                title: "Bar 文档".into(),
                file_name: Some("bar.md".into()),
                ..ProjectDocument::default()
            },
            ProjectDocument {
                id: "6f1c8c2a-1b2c-4d5e-9f00-123456789abc".into(),
                project_id: "p1".into(),
                title: "深层".into(),
                parent_type: Some("folder".into()),
                parent_id: Some("f-sub".into()),
                file_name: Some("deep.md".into()),
                ..ProjectDocument::default()
            },
        ];
        let current = &documents[0];

        assert_eq!(
            resolve_doc_link(
                "https://example.com/a?b=1#c",
                Some(current),
                &documents,
                &folders
            ),
            DocLinkTarget::External("https://example.com/a?b=1#c".into())
        );
        assert_eq!(
            resolve_doc_link("http://example.com", Some(current), &documents, &folders),
            DocLinkTarget::External("http://example.com".into())
        );
        assert_eq!(
            resolve_doc_link("./foo.md#section", Some(current), &documents, &folders),
            DocLinkTarget::ProjectDoc("doc-foo".into())
        );
        assert_eq!(
            resolve_doc_link("../bar.md?x=1", Some(current), &documents, &folders),
            DocLinkTarget::ProjectDoc("doc-bar".into())
        );
        assert_eq!(
            resolve_doc_link("sub/deep.md", Some(current), &documents, &folders),
            DocLinkTarget::ProjectDoc("6f1c8c2a-1b2c-4d5e-9f00-123456789abc".into())
        );
        assert_eq!(
            resolve_doc_link("foo", Some(current), &documents, &folders),
            DocLinkTarget::ProjectDoc("doc-foo".into())
        );
        assert_eq!(
            resolve_doc_link("BAR.MD", Some(current), &documents, &folders),
            DocLinkTarget::ProjectDoc("doc-bar".into())
        );
        assert_eq!(
            resolve_doc_link("指南", Some(current), &documents, &folders),
            DocLinkTarget::ProjectDoc("doc-main".into())
        );
        assert_eq!(
            resolve_doc_link(
                "6f1c8c2a-1b2c-4d5e-9f00-123456789abc",
                Some(current),
                &documents,
                &folders
            ),
            DocLinkTarget::ProjectDoc("6f1c8c2a-1b2c-4d5e-9f00-123456789abc".into())
        );
        assert_eq!(
            resolve_doc_link("missing.md", Some(current), &documents, &folders),
            DocLinkTarget::Unresolved("missing.md".into())
        );
    }

    fn non_plain_count(doc: &CodeDoc) -> usize {
        doc.tokens
            .iter()
            .flatten()
            .filter(|token| token.kind != TokenKind::Text)
            .count()
    }

    #[test]
    fn code_highlighting_covers_all_required_languages() {
        let cases: &[(&str, &str)] = &[
            ("main.rs", "fn main() {\n    let answer = 42;\n}\n"),
            ("main.py", "def greet(name):\n    return f\"hi {name}\"\n"),
            ("app.ts", "const value: number = 42;\n"),
            ("app.js", "function add(a, b) { return a + b; }\n"),
            ("App.tsx", "export const App = () => <div className=\"x\">{1}</div>;\n"),
            ("App.jsx", "const el = <div>hi</div>;\n"),
            ("config.json", "{\"name\": \"gteam\", \"count\": 42}\n"),
            ("config.yaml", "name: gteam\ncount: 42\n"),
            ("Cargo.toml", "name = \"gteam\"\n[mcp_servers.gteam]\ncommand = \"gteam-mcp\"\n"),
            ("index.html", "<div class=\"box\">hello</div>\n"),
            ("style.css", ".box { color: #fff; margin: 10px; }\n"),
            ("style.scss", "$primary: #ff0000;\n.box { color: $primary; }\n"),
            ("query.sql", "SELECT id FROM users WHERE id = 42;\n"),
            ("script.sh", "#!/bin/bash\nif [ -f \"x\" ]; then echo \"ok\"; fi\n"),
            ("main.go", "package main\nfunc main() { x := 42 }\n"),
            ("Main.java", "public class Main { public static void main(String[] args) {} }\n"),
            ("Main.kt", "fun main() { val x = 42 }\n"),
            ("main.c", "#include <stdio.h>\nint main(void) { return 0; }\n"),
            ("main.cpp", "#include <iostream>\nint main() { std::cout << \"hi\"; return 0; }\n"),
            ("Main.cs", "public class Main { public static int X = 42; }\n"),
            ("layout.xml", "<root attr=\"value\"><child>42</child></root>\n"),
            ("Dockerfile", "FROM rust:1.80\nRUN cargo build --release\n"),
            ("server.conf", "[server]\nport = 8080\n"),
            ("README.md", "# Title\n\n**bold** and [link](https://example.com)\n"),
            ("data.csv", "name,count\nAda,42\nBob,7\n"),
            ("data.tsv", "name\tcount\nAda\t42\n"),
            ("Makefile", "all:\n\techo \"build\"\n"),
            (".env", "GTEAM_TOKEN=${GTEAM_TOKEN}\nPORT=3000\n"),
        ];
        for (file_name, source) in cases {
            let doc = tokenize_code(file_name, source);
            assert_eq!(doc.lines.len(), doc.tokens.len(), "{file_name}");
            assert!(
                non_plain_count(&doc) > 0,
                "{file_name} ({}) produced no highlighted tokens: {:?}",
                doc.language,
                doc.tokens
            );
        }
    }

    #[test]
    fn code_language_mapping_handles_extensions_and_filenames() {
        let cases: &[(&str, &str)] = &[
            ("src/main.rs", "rust"),
            ("app.py", "python"),
            ("app.ts", "typescript"),
            ("app.mts", "typescript"),
            ("app.cts", "typescript"),
            ("app.tsx", "tsx"),
            ("app.js", "javascript"),
            ("app.jsx", "javascript"),
            ("app.mjs", "javascript"),
            ("app.cjs", "javascript"),
            ("data.json", "json"),
            ("conf.yml", "yaml"),
            ("conf.yaml", "yaml"),
            ("Cargo.toml", "toml"),
            ("index.html", "html"),
            ("style.css", "css"),
            ("style.scss", "scss"),
            ("query.sql", "sql"),
            ("run.sh", "shell"),
            ("run.bash", "shell"),
            ("run.zsh", "shell"),
            ("main.go", "go"),
            ("Main.java", "java"),
            ("Main.kt", "kotlin"),
            ("main.c", "c"),
            ("main.h", "c"),
            ("main.cpp", "cpp"),
            ("main.hpp", "cpp"),
            ("Program.cs", "csharp"),
            ("layout.xml", "xml"),
            ("app.csproj", "xml"),
            ("Dockerfile", "dockerfile"),
            ("Dockerfile.dev", "dockerfile"),
            ("/tmp/nested/Dockerfile.prod", "dockerfile"),
            ("server.conf", "ini"),
            ("settings.cfg", "ini"),
            ("app.ini", "ini"),
            ("app.properties", "properties"),
            ("/tmp/Makefile", "makefile"),
            ("script.mk", "makefile"),
            (".env", "dotenv"),
            (".env.local", "dotenv"),
            ("prod.env", "dotenv"),
            ("README.md", "markdown"),
            ("data.csv", "csv"),
            ("data.tsv", "tsv"),
            ("notes.txt", "text"),
            ("unknown.xyz", "text"),
        ];
        for (file_name, expected) in cases {
            let doc = tokenize_code(file_name, "plain\n");
            assert_eq!(&doc.language, expected, "language mismatch for {file_name}");
        }
    }

    #[test]
    fn code_preview_file_detection_covers_code_and_config() {
        for file_name in [
            "src/main.rs",
            "config.yml",
            "config.yaml",
            "Cargo.toml",
            "Dockerfile",
            "Dockerfile.dev",
            ".env",
            ".env.local",
            "server.conf",
            "settings.cfg",
            "Makefile",
            "app.csproj",
            "query.sql",
            "script.sh",
            "index.html",
            "style.scss",
            "data.json",
        ] {
            assert!(is_code_preview_file(file_name), "expected code preview: {file_name}");
        }
        for file_name in ["notes.txt", "README.md", "photo.png", "archive.zip", ""] {
            assert!(!is_code_preview_file(file_name), "expected non-code: {file_name}");
        }
    }

    #[test]
    fn token_colors_are_readable_and_distinct_for_light_and_dark() {
        let kinds = [
            TokenKind::Keyword,
            TokenKind::Builtin,
            TokenKind::Type,
            TokenKind::String,
            TokenKind::Escape,
            TokenKind::Number,
            TokenKind::Constant,
            TokenKind::Comment,
            TokenKind::Function,
            TokenKind::Macro,
            TokenKind::Decorator,
            TokenKind::Property,
            TokenKind::Attribute,
            TokenKind::Variable,
            TokenKind::Parameter,
            TokenKind::Interpolation,
            TokenKind::Operator,
            TokenKind::Tag,
            TokenKind::Heading,
            TokenKind::Emphasis,
            TokenKind::Strong,
            TokenKind::Link,
            TokenKind::Inserted,
            TokenKind::Deleted,
            TokenKind::Warning,
            TokenKind::Namespace,
            TokenKind::Separator,
            TokenKind::Text,
        ];
        for kind in kinds {
            let light = token_color(kind, false);
            let dark = token_color(kind, true);
            assert_ne!(light, dark, "{kind:?} should differ between light and dark themes");
        }
        assert_ne!(
            token_color(TokenKind::Keyword, false),
            token_color(TokenKind::Comment, false)
        );
        assert_ne!(
            token_color(TokenKind::String, true),
            token_color(TokenKind::Number, true)
        );
    }

    #[test]
    fn fallback_tokenizer_highlights_lexical_categories() {
        let line = r#"let answer: i32 = 42; // result "ok""#;
        let tokens = fallback_tokenize_line_with_language(line, "rust");
        let kinds: Vec<TokenKind> = tokens.iter().map(|token| token.kind).collect();
        assert!(kinds.contains(&TokenKind::Keyword));
        assert!(kinds.contains(&TokenKind::Number));
        assert!(kinds.contains(&TokenKind::Comment));
        assert!(kinds.contains(&TokenKind::Operator));
        let chars: Vec<char> = line.chars().collect();
        let comment = tokens
            .iter()
            .find(|token| token.kind == TokenKind::Comment)
            .unwrap();
        let comment_text: String = chars[comment.start..comment.end].iter().collect();
        assert_eq!(comment_text, "// result \"ok\"");

        let tokens = fallback_tokenize_line_with_language(r#"port = 8080"#, "toml");
        assert!(tokens.iter().any(|token| token.kind == TokenKind::Property));
        let tokens = fallback_tokenize_line_with_language(r#"let s = "hello";"#, "rust");
        assert!(tokens.iter().any(|token| token.kind == TokenKind::String));

        let tokens = fallback_tokenize_line_with_language(
            "#[derive(Debug)] fn main() { println!(\"hi\"); }",
            "rust",
        );
        assert!(tokens.iter().any(|token| token.kind == TokenKind::Decorator));
        assert!(tokens.iter().any(|token| token.kind == TokenKind::Macro));
        assert!(tokens.iter().any(|token| token.kind == TokenKind::Type));
        let tokens = fallback_tokenize_line("@decorator");
        assert!(tokens.iter().any(|token| token.kind == TokenKind::Decorator));

        let tokens = fallback_tokenize_line("x = 1 + 2");
        assert!(tokens.iter().any(|token| token.kind == TokenKind::Number));
        assert!(tokens.iter().any(|token| token.kind == TokenKind::Operator));

        // Unknown file types still get lexical highlighting through the fallback.
        let doc = tokenize_code(
            "unknown.xyz",
            "fn main() {\n  let x = 42; // comment\n}\n",
        );
        assert_eq!(doc.language, "text");
        assert!(doc
            .tokens
            .iter()
            .flatten()
            .any(|token| token.kind == TokenKind::Keyword));
        assert!(doc
            .tokens
            .iter()
            .flatten()
            .any(|token| token.kind == TokenKind::Number));
        assert!(doc
            .tokens
            .iter()
            .flatten()
            .any(|token| token.kind == TokenKind::Comment));
    }

    #[test]
    fn image_zoom_anchors_pointer_and_clamps_both_edges() {
        let mut state = ImagePreviewState::new();
        state.reset_actual_size();
        state.anchor_zoom(0.5, (100.0, -70.0));
        assert_eq!((state.pan_x, state.pan_y), (-100.0, 70.0));
        state.clamp_pan(420.0, 200.0, 300.0, 300.0);
        assert_eq!((state.pan_x, state.pan_y), (-60.0, 0.0));
        state.clamp_pan(420.0, 200.0, 500.0, 500.0);
        assert_eq!((state.pan_x, state.pan_y), (0.0, 0.0));
    }

    #[test]
    fn image_preview_state_handles_zoom_pan_reset_and_gallery_navigation() {
        let mut state = ImagePreviewState::new();
        assert_eq!(state.zoom, 1.0);
        assert!(state.fit_to_window);
        assert_eq!(state.zoom_percent(), 100);

        state.zoom_in();
        assert!(state.zoom > 1.0);
        assert!(!state.fit_to_window);
        state.zoom_out();
        assert!((state.zoom - 1.0).abs() < 1e-4);

        for _ in 0..100 {
            state.zoom_in();
        }
        assert_eq!(state.zoom, IMAGE_ZOOM_MAX);
        assert_eq!(state.zoom_percent(), 500);
        for _ in 0..100 {
            state.zoom_out();
        }
        assert_eq!(state.zoom, IMAGE_ZOOM_MIN);
        assert_eq!(state.zoom_percent(), 1);

        let before = state.zoom;
        state.zoom_by_factor(f32::NAN);
        state.zoom_by_factor(f32::INFINITY);
        state.zoom_by_factor(-1.0);
        state.zoom_by_factor(0.0);
        assert_eq!(state.zoom, before);

        state.reset_actual_size();
        assert_eq!(state.zoom, 1.0);
        assert!(!state.fit_to_window);
        assert_eq!((state.pan_x, state.pan_y), (0.0, 0.0));

        state.zoom_wheel(1.0);
        let zoomed_in = state.zoom;
        assert!(zoomed_in > 1.0);
        state.zoom_wheel(-1.0);
        assert!(state.zoom < zoomed_in);

        state.begin_drag(100.0, 50.0);
        assert!(state.dragging);
        state.update_drag(130.0, 70.0);
        assert_eq!((state.pan_x, state.pan_y), (30.0, 20.0));
        state.update_drag(180.0, 10.0);
        assert_eq!((state.pan_x, state.pan_y), (80.0, -40.0));
        state.end_drag();
        assert!(!state.dragging);
        state.update_drag(0.0, 0.0);
        assert_eq!((state.pan_x, state.pan_y), (80.0, -40.0));

        state.reset_fit();
        assert_eq!(state.zoom, 1.0);
        assert!(state.fit_to_window);
        assert_eq!((state.pan_x, state.pan_y), (0.0, 0.0));
        assert!(!state.dragging);

        assert_eq!(step_gallery_index(0, 5, 1), 1);
        assert_eq!(step_gallery_index(4, 5, 1), 0);
        assert_eq!(step_gallery_index(0, 5, -1), 4);
        assert_eq!(step_gallery_index(2, 5, -3), 4);
        assert_eq!(step_gallery_index(2, 5, 0), 2);
        assert_eq!(step_gallery_index(9, 5, 1), 0);
        assert_eq!(step_gallery_index(0, 0, 1), 0);
    }
}
