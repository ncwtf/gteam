#![allow(dead_code)]
//! Block-level live Markdown splitting helpers.
//!
//! Splits a Markdown document into editable top-level blocks while preserving exact byte
//! offsets into the original source, so a single block can be edited in place and spliced back
//! without disturbing anything else in the document.

/// One editable top-level Markdown block with exact byte offsets into the source document.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MarkdownBlock {
    pub index: usize,
    pub start: usize,
    pub end: usize,
    pub raw: String,
}

struct SourceLine<'a> {
    start: usize,
    content_end: usize,
    text: &'a str,
}

fn parse_lines(src: &str) -> Vec<SourceLine<'_>> {
    let mut lines = Vec::new();
    let bytes = src.as_bytes();
    let mut start = 0usize;
    for (i, byte) in bytes.iter().enumerate() {
        if *byte == b'\n' {
            let mut content_end = i;
            if content_end > start && bytes[content_end - 1] == b'\r' {
                content_end -= 1;
            }
            lines.push(SourceLine {
                start,
                content_end,
                text: &src[start..content_end],
            });
            start = i + 1;
        }
    }
    if start < src.len() {
        lines.push(SourceLine {
            start,
            content_end: src.len(),
            text: &src[start..],
        });
    }
    lines
}

fn leading_indent(line: &str) -> usize {
    line.chars()
        .take_while(|ch| *ch == ' ' || *ch == '\t')
        .map(|ch| if ch == '\t' { 4 } else { 1 })
        .sum()
}

/// Returns the line without up to three leading spaces; `None` when indented by four or more.
fn strip_up_to_three_spaces(line: &str) -> Option<&str> {
    let bytes = line.as_bytes();
    let mut spaces = 0usize;
    while spaces < bytes.len() && bytes[spaces] == b' ' {
        spaces += 1;
        if spaces > 3 {
            return None;
        }
    }
    Some(&line[spaces..])
}

fn fence_marker(line: &str) -> Option<(char, usize)> {
    let t = strip_up_to_three_spaces(line)?;
    let ch = t.chars().next()?;
    if ch != '`' && ch != '~' {
        return None;
    }
    let count = t.chars().take_while(|c| *c == ch).count();
    (count >= 3).then_some((ch, count))
}

fn is_closing_fence(line: &str, marker: char, count: usize) -> bool {
    let Some(t) = strip_up_to_three_spaces(line) else {
        return false;
    };
    let run = t.chars().take_while(|c| *c == marker).count();
    if run < count {
        return false;
    }
    t[run..].trim().is_empty()
}

fn is_atx_heading(line: &str) -> bool {
    let Some(t) = strip_up_to_three_spaces(line) else {
        return false;
    };
    let count = t.chars().take_while(|ch| *ch == '#').count();
    if !(1..=6).contains(&count) {
        return false;
    }
    match t[count..].chars().next() {
        None => true,
        Some(ch) => ch == ' ' || ch == '\t',
    }
}

fn is_thematic_break(line: &str) -> bool {
    let Some(t) = strip_up_to_three_spaces(line) else {
        return false;
    };
    let t = t.trim();
    if t.len() < 3 {
        return false;
    }
    let Some(first) = t.chars().next() else {
        return false;
    };
    if !matches!(first, '*' | '-' | '_') {
        return false;
    }
    let mut count = 0usize;
    for ch in t.chars() {
        if ch == first {
            count += 1;
        } else if !ch.is_whitespace() {
            return false;
        }
    }
    count >= 3
}

fn is_blockquote(line: &str) -> bool {
    strip_up_to_three_spaces(line).is_some_and(|t| t.starts_with('>'))
}

fn is_list_marker_line(line: &str) -> bool {
    let t = line.trim_start();
    let mut chars = t.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    match first {
        '-' | '+' | '*' => chars.next().is_some_and(char::is_whitespace),
        ch if ch.is_ascii_digit() => {
            let digits = t
                .bytes()
                .take_while(|byte| byte.is_ascii_digit())
                .count();
            let after = &t[digits..];
            let mut after_chars = after.chars();
            matches!(after_chars.next(), Some('.' | ')'))
                && after_chars.next().is_some_and(char::is_whitespace)
        }
        _ => false,
    }
}

fn is_table_delimiter(line: &str) -> bool {
    let t = line.trim();
    if !t.contains('|') {
        return false;
    }
    let cells: Vec<&str> = t
        .trim_matches('|')
        .split('|')
        .map(str::trim)
        .collect();
    if cells.is_empty() {
        return false;
    }
    cells.iter().all(|cell| {
        let cell = cell.trim();
        let cell = cell.strip_prefix(':').unwrap_or(cell);
        let cell = cell.strip_suffix(':').unwrap_or(cell);
        !cell.is_empty() && cell.chars().all(|ch| ch == '-')
    })
}

fn is_table_start(lines: &[SourceLine<'_>], index: usize) -> bool {
    index + 1 < lines.len()
        && lines[index].text.contains('|')
        && is_table_delimiter(lines[index + 1].text)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LineKind {
    Fence(char, usize),
    Heading,
    Rule,
    Quote,
    List,
    Paragraph,
}

fn classify_line(line: &str) -> LineKind {
    if let Some((marker, count)) = fence_marker(line) {
        return LineKind::Fence(marker, count);
    }
    if is_atx_heading(line) {
        return LineKind::Heading;
    }
    if is_thematic_break(line) {
        return LineKind::Rule;
    }
    if is_blockquote(line) {
        return LineKind::Quote;
    }
    if is_list_marker_line(line) {
        return LineKind::List;
    }
    LineKind::Paragraph
}

fn starts_new_block(line: &str) -> bool {
    classify_line(line) != LineKind::Paragraph
}

/// Splits a Markdown document into editable top-level blocks with exact byte offsets.
///
/// Headings, fenced code blocks, tables, blockquotes, lists, thematic breaks and paragraphs are
/// recognized. Blank lines between blocks stay outside block ranges so splicing one block keeps
/// the surrounding document byte-for-byte intact.
pub fn split_markdown_blocks(src: &str) -> Vec<MarkdownBlock> {
    let lines = parse_lines(src);
    let mut blocks = Vec::new();
    let mut i = 0usize;
    while i < lines.len() {
        if lines[i].text.trim().is_empty() {
            i += 1;
            continue;
        }
        let start_index = i;
        let end_index = if let Some((marker, count)) = fence_marker(lines[i].text) {
            let mut j = i + 1;
            while j < lines.len() {
                if is_closing_fence(lines[j].text, marker, count) {
                    break;
                }
                j += 1;
            }
            if j < lines.len() {
                j
            } else {
                lines.len() - 1
            }
        } else if is_atx_heading(lines[i].text) || is_thematic_break(lines[i].text) {
            i
        } else if is_table_start(&lines, i) {
            let mut j = i + 2;
            while j < lines.len() {
                let text = lines[j].text;
                if text.trim().is_empty()
                    || !text.contains('|')
                    || is_atx_heading(text)
                    || fence_marker(text).is_some()
                    || is_thematic_break(text)
                {
                    break;
                }
                j += 1;
            }
            j - 1
        } else if is_blockquote(lines[i].text) {
            let mut j = i + 1;
            while j < lines.len() {
                let text = lines[j].text;
                if text.trim().is_empty() {
                    break;
                }
                if is_blockquote(text) || !starts_new_block(text) {
                    j += 1;
                } else {
                    break;
                }
            }
            j - 1
        } else if is_list_marker_line(lines[i].text) {
            let mut j = i + 1;
            while j < lines.len() {
                let text = lines[j].text;
                if text.trim().is_empty() {
                    let mut k = j + 1;
                    while k < lines.len() && lines[k].text.trim().is_empty() {
                        k += 1;
                    }
                    if k < lines.len()
                        && (is_list_marker_line(lines[k].text)
                            || leading_indent(lines[k].text) > 0)
                    {
                        j = k;
                        continue;
                    }
                    break;
                }
                if is_list_marker_line(text) || leading_indent(text) > 0 {
                    j += 1;
                    continue;
                }
                if !starts_new_block(text) && !is_table_start(&lines, j) {
                    j += 1;
                    continue;
                }
                break;
            }
            j - 1
        } else {
            let mut j = i + 1;
            while j < lines.len() {
                let text = lines[j].text;
                if text.trim().is_empty()
                    || starts_new_block(text)
                    || is_table_start(&lines, j)
                {
                    break;
                }
                j += 1;
            }
            j - 1
        };
        let start = lines[start_index].start;
        let end = lines[end_index].content_end;
        let index = blocks.len();
        blocks.push(MarkdownBlock {
            index,
            start,
            end,
            raw: src[start..end].to_string(),
        });
        i = end_index + 1;
    }
    blocks
}

/// Normalizes CRLF (`\r\n`) and lone CR (`\r`) line endings to LF (`\n`).
pub fn normalize_newlines(text: &str) -> String {
    if !text.contains('\r') {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            out.push('\n');
        } else {
            out.push(ch);
        }
    }
    out
}

/// Applies an incremental edit to a tracked live-editing byte range `start..end` in `src`.
///
/// Normalizes `\r\n`/`\r` to `\n` and returns `(updated_document, (next_start, next_end))`
/// so subsequent keystrokes (including repeated Enter presses or blank lines that would otherwise
/// split the block) always replace the exact same edited span instead of leaving trailing newlines
/// outside `block.end`.
pub fn apply_live_block_edit(
    src: &str,
    start: usize,
    end: usize,
    new_raw: &str,
) -> (String, (usize, usize)) {
    let mut start = start.min(src.len());
    let mut end = end.min(src.len());
    if start > end {
        std::mem::swap(&mut start, &mut end);
    }
    while start > 0 && !src.is_char_boundary(start) {
        start -= 1;
    }
    while end < src.len() && !src.is_char_boundary(end) {
        end += 1;
    }
    if end < start {
        end = start;
    }
    let normalized = normalize_newlines(new_raw);
    let mut out = String::with_capacity(src.len() - (end - start) + normalized.len());
    out.push_str(&src[..start]);
    out.push_str(&normalized);
    out.push_str(&src[end..]);
    let next_end = start + normalized.len();
    (out, (start, next_end))
}

/// Splices `new_raw` over the `start..end` byte range of `src`, returning the updated document.
pub fn splice_markdown_block(src: &str, start: usize, end: usize, new_raw: &str) -> String {
    let mut start = start.min(src.len());
    let mut end = end.min(src.len());
    if start > end {
        std::mem::swap(&mut start, &mut end);
    }
    while start > 0 && !src.is_char_boundary(start) {
        start -= 1;
    }
    while end < src.len() && !src.is_char_boundary(end) {
        end += 1;
    }
    if end < start {
        end = start;
    }
    let mut out = String::with_capacity(src.len() - (end - start) + new_raw.len());
    out.push_str(&src[..start]);
    out.push_str(new_raw);
    out.push_str(&src[end..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_headings_fences_lists_quotes_tables_and_paragraphs() {
        let src = "# 标题\n\n第一段\n第二行\n\n> 引用\n> 第二行\n\n- 一\n- 二\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n```rust\nfn main() {\n    // # not a heading\n\n    println!(\"hi\");\n}\n```\n\n---\n\n结尾段落";
        let blocks = split_markdown_blocks(src);
        let kinds: Vec<&str> = blocks.iter().map(|block| block.raw.as_str()).collect();
        assert_eq!(kinds.len(), 8, "blocks: {kinds:?}");
        assert_eq!(kinds[0], "# 标题");
        assert_eq!(kinds[1], "第一段\n第二行");
        assert_eq!(kinds[2], "> 引用\n> 第二行");
        assert_eq!(kinds[3], "- 一\n- 二");
        assert_eq!(kinds[4], "| A | B |\n| --- | --- |\n| 1 | 2 |");
        assert!(kinds[5].starts_with("```rust"));
        assert!(kinds[5].ends_with('}') || kinds[5].ends_with("```"));
        assert!(kinds[5].contains("# not a heading"));
        assert_eq!(kinds[6], "---");
        assert_eq!(kinds[7], "结尾段落");
        for (index, block) in blocks.iter().enumerate() {
            assert_eq!(block.index, index);
            assert_eq!(&src[block.start..block.end], block.raw);
        }
    }

    #[test]
    fn tables_are_only_split_when_a_delimiter_row_follows() {
        let src = "a | b\nnot a table\n\n| x | y |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |";
        let blocks = split_markdown_blocks(src);
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[0].raw, "a | b\nnot a table");
        assert_eq!(
            blocks[1].raw,
            "| x | y |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |"
        );
    }

    #[test]
    fn splice_round_trips_and_edits_single_block() {
        let src = "# 标题\n\n第一段\n\n- 一\n- 二\n\n结尾";
        let blocks = split_markdown_blocks(src);
        assert_eq!(blocks.len(), 4);
        for block in &blocks {
            let same = splice_markdown_block(src, block.start, block.end, &block.raw);
            assert_eq!(same, src);
        }
        let second = &blocks[1];
        let updated = splice_markdown_block(src, second.start, second.end, "新的段落\n内容");
        assert_eq!(updated, "# 标题\n\n新的段落\n内容\n\n- 一\n- 二\n\n结尾");
        let updated_blocks = split_markdown_blocks(&updated);
        assert_eq!(updated_blocks.len(), 4);
        assert_eq!(updated_blocks[1].raw, "新的段落\n内容");
        assert_eq!(updated_blocks[2].raw, "- 一\n- 二");
        assert_eq!(updated_blocks[3].raw, "结尾");
    }

    #[test]
    fn empty_and_blank_documents_have_no_blocks() {
        assert!(split_markdown_blocks("").is_empty());
        assert!(split_markdown_blocks("   \n\n\t\n").is_empty());
        let only_heading = split_markdown_blocks("## 只有标题");
        assert_eq!(only_heading.len(), 1);
        assert_eq!(only_heading[0].raw, "## 只有标题");
    }

    #[test]
    fn unterminated_fence_and_crlf_offsets_stay_exact() {
        let src = "```text\r\nline1\r\nline2";
        let blocks = split_markdown_blocks(src);
        assert_eq!(blocks.len(), 1);
        assert_eq!(blocks[0].raw, "```text\r\nline1\r\nline2");
        let crlf = "# A\r\n\r\nbody\r\n";
        let blocks = split_markdown_blocks(crlf);
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[0].raw, "# A");
        assert_eq!(blocks[1].raw, "body");
        assert_eq!(&crlf[blocks[1].start..blocks[1].end], "body");
        let spliced = splice_markdown_block(crlf, blocks[1].start, blocks[1].end, "new body");
        assert_eq!(spliced, "# A\r\n\r\nnew body\r\n");
    }

    #[test]
    fn repeated_enter_presses_in_live_block_never_multiply_newlines() {
        let initial = "## 系统信息\n\n默认密码：a9cL6CayE37HzEnH";
        let blocks = split_markdown_blocks(initial);
        let target = blocks.last().unwrap();
        assert_eq!(target.raw, "默认密码：a9cL6CayE37HzEnH");

        let mut doc = initial.to_string();
        let mut range = (target.start, target.end);
        let mut buf = target.raw.clone();

        // Press Enter #1
        buf.push('\n');
        (doc, range) = apply_live_block_edit(&doc, range.0, range.1, &buf);
        assert_eq!(doc, "## 系统信息\n\n默认密码：a9cL6CayE37HzEnH\n");

        // Press Enter #2
        buf.push('\n');
        (doc, range) = apply_live_block_edit(&doc, range.0, range.1, &buf);
        assert_eq!(doc, "## 系统信息\n\n默认密码：a9cL6CayE37HzEnH\n\n");

        // Type text on the new paragraph after a blank line (which splits into 2 Markdown blocks)
        buf.push_str("新的一行");
        (doc, range) = apply_live_block_edit(&doc, range.0, range.1, &buf);
        assert_eq!(doc, "## 系统信息\n\n默认密码：a9cL6CayE37HzEnH\n\n新的一行");

        // Continue typing on the new paragraph — must NOT duplicate "新的一行" or add extra newlines
        buf.push('!');
        (doc, range) = apply_live_block_edit(&doc, range.0, range.1, &buf);
        assert_eq!(doc, "## 系统信息\n\n默认密码：a9cL6CayE37HzEnH\n\n新的一行!");
        assert_eq!(&doc[range.0..range.1], "默认密码：a9cL6CayE37HzEnH\n\n新的一行!");
    }

    #[test]
    fn normalize_newlines_converts_crlf_and_cr_to_single_lf() {
        assert_eq!(normalize_newlines("a\r\nb\rc\nd"), "a\nb\nc\nd");
        assert_eq!(normalize_newlines("a\r\n\r\nb"), "a\n\nb");
        let (doc, range) = apply_live_block_edit("hello", 0, 5, "hello\r\nworld\r!");
        assert_eq!(doc, "hello\nworld\n!");
        assert_eq!(range, (0, doc.len()));
    }
}
