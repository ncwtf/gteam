//! Lightweight chat-bubble Markdown parsing with soft-newline preservation and strict link
//! filtering. Bubbles use compact, chat-friendly blocks instead of full document typography.

use std::collections::HashMap;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::sync::Arc;

/// Inline style flags for a chat Markdown run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ChatMdStyle {
    pub bold: bool,
    pub italic: bool,
    pub code: bool,
    pub mention: bool,
}

/// A styled inline span inside a line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatMdRun {
    pub text: String,
    pub style: ChatMdStyle,
    pub link: Option<String>,
}

/// One logical line of inline runs. Single newlines in chat text stay real line breaks.
pub type ChatMdLine = Vec<ChatMdRun>;

/// One item of a bullet or numbered list.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatMdListItem {
    pub task: Option<bool>,
    pub lines: Vec<ChatMdLine>,
}

/// A parsed chat Markdown block.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChatMdBlock {
    Paragraph(Vec<ChatMdLine>),
    Heading { level: u8, lines: Vec<ChatMdLine> },
    Code { lang: String, lines: Vec<String> },
    Quote(Vec<ChatMdBlock>),
    List {
        ordered: bool,
        start: u64,
        items: Vec<ChatMdListItem>,
    },
    Rule,
}

/// Parsed chat Markdown document.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ChatMarkdown {
    pub blocks: Vec<ChatMdBlock>,
}

/// Returns `Some(url)` only for absolute `http://` and `https://` links with a host.
pub fn safe_link_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return None;
    }
    let parsed = url::Url::parse(trimmed).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    let host = parsed.host_str()?;
    if host.is_empty() {
        return None;
    }
    Some(trimmed.to_string())
}

fn content_hash(content: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    content.hash(&mut hasher);
    hasher.finish()
}

struct CachedChatMarkdown {
    content_hash: u64,
    dark_mode: bool,
    parsed: Arc<ChatMarkdown>,
}

/// Per-message parsed Markdown cache keyed by message id, content hash and dark mode.
#[derive(Default)]
pub struct ChatMarkdownCache {
    entries: HashMap<String, CachedChatMarkdown>,
}

impl ChatMarkdownCache {
    /// Returns the parsed Markdown for a message, reparsing only when its content or theme changed.
    pub fn get_or_parse(
        &mut self,
        message_id: &str,
        content: &str,
        dark_mode: bool,
    ) -> Arc<ChatMarkdown> {
        let hash = content_hash(content);
        let key = if message_id.trim().is_empty() {
            format!("anon:{hash:016x}")
        } else {
            message_id.to_string()
        };
        if let Some(entry) = self.entries.get(&key)
            && entry.content_hash == hash
            && entry.dark_mode == dark_mode
        {
            return entry.parsed.clone();
        }
        if self.entries.len() >= 2000 {
            self.entries.clear();
        }
        let parsed = Arc::new(parse_chat_markdown(content));
        self.entries.insert(
            key,
            CachedChatMarkdown {
                content_hash: hash,
                dark_mode,
                parsed: parsed.clone(),
            },
        );
        parsed
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn len(&self) -> usize {
        self.entries.len()
    }
}

/// Parses chat message text into compact Markdown blocks.
///
/// Soft line breaks (single `\n`) are preserved as separate lines inside the same block so
/// normal multi-line chat messages are never collapsed into one line.
pub fn parse_chat_markdown(source: &str) -> ChatMarkdown {
    let normalized = source.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<String> = normalized.split('\n').map(str::to_string).collect();
    ChatMarkdown {
        blocks: parse_blocks(&lines),
    }
}

fn fence_marker(line: &str) -> Option<(char, usize, String)> {
    let trimmed = line.trim_start();
    let ch = trimmed.chars().next()?;
    if ch != '`' && ch != '~' {
        return None;
    }
    let count = trimmed.chars().take_while(|c| *c == ch).count();
    if count < 3 {
        return None;
    }
    let rest = trimmed[count..].trim();
    if ch == '`' && rest.contains('`') {
        return None;
    }
    Some((ch, count, rest.to_string()))
}

fn is_rule(trimmed: &str) -> bool {
    if trimmed.is_empty() {
        return false;
    }
    let mut marker: Option<char> = None;
    let mut count = 0usize;
    for ch in trimmed.chars() {
        if ch == ' ' || ch == '\t' {
            continue;
        }
        if !matches!(ch, '-' | '*' | '_') {
            return false;
        }
        match marker {
            Some(existing) if existing != ch => return false,
            None => marker = Some(ch),
            _ => {}
        }
        count += 1;
    }
    count >= 3
}

fn parse_heading(trimmed: &str) -> Option<(u8, &str)> {
    let hashes = trimmed.chars().take_while(|c| *c == '#').count();
    if hashes == 0 || hashes > 6 {
        return None;
    }
    let rest = &trimmed[hashes..];
    if rest.is_empty() {
        return Some((hashes as u8, ""));
    }
    if !rest.starts_with(' ') && !rest.starts_with('\t') {
        return None;
    }
    Some((hashes as u8, rest.trim_start()))
}

fn is_quote_line(line: &str) -> bool {
    line.trim_start().starts_with('>')
}

fn strip_quote_line(line: &str) -> &str {
    let trimmed = line.trim_start();
    let rest = trimmed.strip_prefix('>').unwrap_or(trimmed);
    rest.strip_prefix(' ').unwrap_or(rest)
}

fn parse_list_marker(line: &str) -> Option<ChatMdListItemMarker> {
    let trimmed = line.trim_start();
    let bytes = trimmed.as_bytes();
    if bytes.is_empty() {
        return None;
    }
    if matches!(bytes[0], b'-' | b'*' | b'+')
        && (bytes.len() == 1 || bytes[1] == b' ' || bytes[1] == b'\t')
    {
        let rest = trimmed[1..].trim_start();
        let (task, content) = if rest.len() >= 3
            && rest.as_bytes()[0] == b'['
            && rest.as_bytes()[2] == b']'
        {
            match rest.as_bytes()[1] {
                b'x' | b'X' => (Some(true), rest[3..].trim_start().to_string()),
                b' ' => (Some(false), rest[3..].trim_start().to_string()),
                _ => (None, rest.to_string()),
            }
        } else {
            (None, rest.to_string())
        };
        return Some(ChatMdListItemMarker::Unordered {
            task,
            content,
        });
    }
    let digits = trimmed.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digits == 0 || digits > 9 {
        return None;
    }
    let after = &trimmed[digits..];
    let mut chars = after.chars();
    let delimiter = chars.next()?;
    if delimiter != '.' && delimiter != ')' {
        return None;
    }
    let rest = &after[1..];
    if !rest.is_empty() && !rest.starts_with(' ') && !rest.starts_with('\t') {
        return None;
    }
    let number = trimmed[..digits].parse::<u64>().ok()?;
    Some(ChatMdListItemMarker::Ordered {
        number,
        content: rest.trim_start().to_string(),
    })
}

enum ChatMdListItemMarker {
    Unordered { task: Option<bool>, content: String },
    Ordered { number: u64, content: String },
}

fn is_block_start(line: &str) -> bool {
    let trimmed = line.trim();
    fence_marker(line).is_some()
        || is_rule(trimmed)
        || parse_heading(trimmed).is_some()
        || is_quote_line(line)
        || parse_list_marker(line).is_some()
}

fn parse_blocks(lines: &[String]) -> Vec<ChatMdBlock> {
    let mut blocks = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let line = &lines[i];
        let trimmed = line.trim();
        if trimmed.is_empty() {
            i += 1;
            continue;
        }
        if let Some((ch, count, lang)) = fence_marker(line) {
            i += 1;
            let mut code_lines = Vec::new();
            while i < lines.len() {
                let candidate = lines[i].trim_start();
                let closing = candidate.chars().take_while(|c| *c == ch).count();
                if closing >= count && candidate[closing..].trim().is_empty() {
                    i += 1;
                    break;
                }
                code_lines.push(lines[i].clone());
                i += 1;
            }
            blocks.push(ChatMdBlock::Code {
                lang,
                lines: code_lines,
            });
            continue;
        }
        if is_rule(trimmed) {
            blocks.push(ChatMdBlock::Rule);
            i += 1;
            continue;
        }
        if let Some((level, text)) = parse_heading(trimmed) {
            blocks.push(ChatMdBlock::Heading {
                level,
                lines: vec![parse_inline(text)],
            });
            i += 1;
            continue;
        }
        if is_quote_line(line) {
            let mut inner = Vec::new();
            while i < lines.len() && is_quote_line(&lines[i]) {
                inner.push(strip_quote_line(&lines[i]).to_string());
                i += 1;
            }
            blocks.push(ChatMdBlock::Quote(parse_blocks(&inner)));
            continue;
        }
        if let Some(first) = parse_list_marker(line) {
            let ordered = matches!(first, ChatMdListItemMarker::Ordered { .. });
            let start = match first {
                ChatMdListItemMarker::Ordered { number, .. } => number,
                ChatMdListItemMarker::Unordered { .. } => 1,
            };
            let mut items = Vec::new();
            while i < lines.len() {
                if lines[i].trim().is_empty() {
                    let mut j = i + 1;
                    while j < lines.len() && lines[j].trim().is_empty() {
                        j += 1;
                    }
                    if j < lines.len()
                        && let Some(marker) = parse_list_marker(&lines[j])
                        && matches!(marker, ChatMdListItemMarker::Ordered { .. }) == ordered
                    {
                        i = j;
                        continue;
                    }
                    break;
                }
                let Some(marker) = parse_list_marker(&lines[i]) else {
                    break;
                };
                let (task, content) = match marker {
                    ChatMdListItemMarker::Unordered { task, content } if !ordered => {
                        (task, content)
                    }
                    ChatMdListItemMarker::Ordered { content, .. } if ordered => (None, content),
                    _ => break,
                };
                let mut item_lines = vec![parse_inline(content.trim_end())];
                i += 1;
                while i < lines.len() {
                    let next = &lines[i];
                    if next.trim().is_empty() || is_block_start(next) {
                        break;
                    }
                    item_lines.push(parse_inline(next.trim()));
                    i += 1;
                }
                items.push(ChatMdListItem {
                    task,
                    lines: item_lines,
                });
            }
            blocks.push(ChatMdBlock::List {
                ordered,
                start,
                items,
            });
            continue;
        }
        let mut paragraph_lines = Vec::new();
        while i < lines.len() {
            let current = &lines[i];
            if current.trim().is_empty() {
                break;
            }
            if !paragraph_lines.is_empty() && is_block_start(current) {
                break;
            }
            paragraph_lines.push(parse_inline(current.trim()));
            i += 1;
        }
        if paragraph_lines.is_empty() {
            i += 1;
        } else {
            blocks.push(ChatMdBlock::Paragraph(paragraph_lines));
        }
    }
    blocks
}

fn push_plain(runs: &mut Vec<ChatMdRun>, buffer: &mut String, bold: bool, italic: bool) {
    if buffer.is_empty() {
        return;
    }
    let text = std::mem::take(buffer);
    let style = ChatMdStyle {
        bold,
        italic,
        code: false,
        mention: false,
    };
    if let Some(last) = runs.last_mut()
        && last.style == style
        && last.link.is_none()
    {
        last.text.push_str(&text);
        return;
    }
    runs.push(ChatMdRun {
        text,
        style,
        link: None,
    });
}

fn parse_link_at(text: &str) -> Option<(String, String, usize)> {
    let close = text[1..].find(']')? + 1;
    if text.as_bytes().get(close + 1) != Some(&b'(') {
        return None;
    }
    let url_start = close + 2;
    let mut depth = 1usize;
    let mut url_end = None;
    for (offset, ch) in text[url_start..].char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 {
                    url_end = Some(url_start + offset);
                    break;
                }
            }
            _ => {}
        }
    }
    let url_end = url_end?;
    Some((
        text[1..close].to_string(),
        text[url_start..url_end].to_string(),
        url_end + 1,
    ))
}

fn starts_http_at(text: &str, index: usize) -> bool {
    let rest = &text[index..];
    let lower_prefix = rest.get(..8).unwrap_or("").to_ascii_lowercase();
    rest.len() >= 7
        && (lower_prefix.starts_with("http://") || lower_prefix.starts_with("https://"))
}

fn is_mention_terminator(ch: char) -> bool {
    ch.is_whitespace()
        || matches!(
            ch,
            ',' | '.'
                | ';'
                | ':'
                | '!'
                | '?'
                | ')'
                | '('
                | '['
                | ']'
                | '{'
                | '}'
                | '<'
                | '>'
                | '"'
                | '\''
                | '/'
                | '\\'
                | '，'
                | '。'
                | '；'
                | '：'
                | '！'
                | '？'
                | '、'
                | '（'
                | '）'
                | '《'
                | '》'
        )
}

fn parse_inline_styled(text: &str, bold: bool, italic: bool) -> ChatMdLine {
    let mut runs: Vec<ChatMdRun> = Vec::new();
    let mut buffer = String::new();
    let mut i = 0usize;
    while i < text.len() {
        let ch = text[i..].chars().next().unwrap();
        if ch == '\\' {
            let next_i = i + 1;
            if next_i < text.len() {
                let next = text[next_i..].chars().next().unwrap();
                buffer.push(next);
                i = next_i + next.len_utf8();
            } else {
                buffer.push('\\');
                i += 1;
            }
            continue;
        }
        if ch == '`' {
            let count = text[i..].bytes().take_while(|b| *b == b'`').count();
            let marker = &text[i..i + count];
            if let Some(rel) = text[i + count..].find(marker) {
                let inner = &text[i + count..i + count + rel];
                if !inner.is_empty() {
                    push_plain(&mut runs, &mut buffer, bold, italic);
                    runs.push(ChatMdRun {
                        text: inner.to_string(),
                        style: ChatMdStyle {
                            bold,
                            italic,
                            code: true,
                            mention: false,
                        },
                        link: None,
                    });
                    i = i + count + rel + count;
                    continue;
                }
            }
            buffer.push('`');
            i += 1;
            continue;
        }
        if ch == '[' {
            if let Some((label, url, consumed)) = parse_link_at(&text[i..]) {
                push_plain(&mut runs, &mut buffer, bold, italic);
                let label_runs = parse_inline_styled(&label, bold, italic);
                if let Some(safe) = safe_link_url(&url) {
                    for mut run in label_runs {
                        run.link = Some(safe.clone());
                        runs.push(run);
                    }
                } else {
                    runs.extend(label_runs);
                }
                i += consumed;
                continue;
            }
        }
        if ch == '<' {
            if let Some(close) = text[i + 1..].find('>') {
                let inner = &text[i + 1..i + 1 + close];
                if let Some(url) = safe_link_url(inner) {
                    push_plain(&mut runs, &mut buffer, bold, italic);
                    runs.push(ChatMdRun {
                        text: inner.to_string(),
                        style: ChatMdStyle {
                            bold,
                            italic,
                            code: false,
                            mention: false,
                        },
                        link: Some(url),
                    });
                    i = i + 1 + close + 1;
                    continue;
                }
            }
        }
        if ch == '*' || ch == '_' {
            let count = text[i..].bytes().take_while(|b| *b == ch as u8).count();
            let marker_len = if count >= 3 {
                3
            } else if count == 2 {
                2
            } else {
                1
            };
            let marker = &text[i..i + marker_len];
            if let Some(rel) = text[i + marker_len..].find(marker) {
                let inner = &text[i + marker_len..i + marker_len + rel];
                let non_empty = !inner.is_empty();
                let starts_ws = inner.chars().next().is_some_and(char::is_whitespace);
                let ends_ws = inner.chars().next_back().is_some_and(char::is_whitespace);
                let boundary_ok = if ch == '_' {
                    let prev_ok = text[..i]
                        .chars()
                        .next_back()
                        .is_none_or(|c| !c.is_alphanumeric());
                    let after = i + marker_len + rel + marker_len;
                    let next_ok = text[after..]
                        .chars()
                        .next()
                        .is_none_or(|c| !c.is_alphanumeric());
                    prev_ok && next_ok
                } else {
                    true
                };
                if non_empty && !starts_ws && !ends_ws && boundary_ok {
                    push_plain(&mut runs, &mut buffer, bold, italic);
                    let (next_bold, next_italic) = match marker_len {
                        3 => (true, true),
                        2 => (true, italic),
                        _ => (bold, true),
                    };
                    runs.extend(parse_inline_styled(inner, next_bold, next_italic));
                    i = i + marker_len + rel + marker_len;
                    continue;
                }
            }
            buffer.push(ch);
            i += ch.len_utf8();
            continue;
        }
        if (ch == 'h' || ch == 'H') && starts_http_at(text, i) {
            let prev_ok = text[..i]
                .chars()
                .next_back()
                .is_none_or(|c| !c.is_alphanumeric() && c != '_');
            if prev_ok {
                let mut end = text.len();
                for (offset, candidate) in text[i..].char_indices() {
                    if candidate.is_whitespace()
                        || matches!(
                            candidate,
                            '<' | '>'
                                | '"'
                                | '\''
                                | '，'
                                | '。'
                                | '；'
                                | '：'
                                | '！'
                                | '？'
                                | '、'
                                | '）'
                                | '》'
                        )
                    {
                        end = i + offset;
                        break;
                    }
                }
                let mut candidate = &text[i..end];
                loop {
                    let trimmed = candidate.trim_end_matches(|c: char| {
                        matches!(c, '.' | ',' | ';' | ':' | '!' | '?')
                    });
                    let mut next = trimmed;
                    if next.ends_with(')')
                        && next.matches('(').count() < next.matches(')').count()
                    {
                        next = &next[..next.len() - 1];
                    }
                    if next.len() == candidate.len() {
                        break;
                    }
                    candidate = next;
                }
                if let Some(url) = safe_link_url(candidate) {
                    push_plain(&mut runs, &mut buffer, bold, italic);
                    runs.push(ChatMdRun {
                        text: candidate.to_string(),
                        style: ChatMdStyle {
                            bold,
                            italic,
                            code: false,
                            mention: false,
                        },
                        link: Some(url),
                    });
                    i += candidate.len();
                    continue;
                }
            }
        }
        if ch == '@' {
            let mut end = i + 1;
            for (offset, candidate) in text[i + 1..].char_indices() {
                if is_mention_terminator(candidate) {
                    break;
                }
                end = i + 1 + offset + candidate.len_utf8();
            }
            if end > i + 1 {
                push_plain(&mut runs, &mut buffer, bold, italic);
                runs.push(ChatMdRun {
                    text: text[i..end].to_string(),
                    style: ChatMdStyle {
                        bold,
                        italic,
                        code: false,
                        mention: true,
                    },
                    link: None,
                });
                i = end;
                continue;
            }
        }
        buffer.push(ch);
        i += ch.len_utf8();
    }
    push_plain(&mut runs, &mut buffer, bold, italic);
    runs
}

fn parse_inline(text: &str) -> ChatMdLine {
    parse_inline_styled(text, false, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line_text(line: &ChatMdLine) -> String {
        line.iter().map(|run| run.text.as_str()).collect()
    }

    #[test]
    fn soft_newlines_stay_separate_lines_inside_paragraph() {
        let parsed = parse_chat_markdown("第一行\n第二行\n第三行\n\n下一段");
        assert_eq!(parsed.blocks.len(), 2);
        match &parsed.blocks[0] {
            ChatMdBlock::Paragraph(lines) => {
                assert_eq!(lines.len(), 3);
                assert_eq!(line_text(&lines[0]), "第一行");
                assert_eq!(line_text(&lines[1]), "第二行");
                assert_eq!(line_text(&lines[2]), "第三行");
            }
            other => panic!("unexpected block: {other:?}"),
        }
        match &parsed.blocks[1] {
            ChatMdBlock::Paragraph(lines) => {
                assert_eq!(lines.len(), 1);
                assert_eq!(line_text(&lines[0]), "下一段");
            }
            other => panic!("unexpected block: {other:?}"),
        }
    }

    #[test]
    fn parses_headings_lists_quotes_and_code_blocks() {
        let source = "# 标题\n## 二级\n- 第一项\n- [x] 完成项\n1. 有序\n> 引用\n```rust\nfn main() {}\n```\n---";
        let parsed = parse_chat_markdown(source);
        assert!(matches!(
            &parsed.blocks[0],
            ChatMdBlock::Heading { level: 1, lines } if line_text(&lines[0]) == "标题"
        ));
        assert!(matches!(
            &parsed.blocks[1],
            ChatMdBlock::Heading { level: 2, .. }
        ));
        match &parsed.blocks[2] {
            ChatMdBlock::List {
                ordered,
                items,
                start,
            } => {
                assert!(!ordered);
                assert_eq!(*start, 1);
                assert_eq!(items.len(), 2);
                assert_eq!(items[0].task, None);
                assert_eq!(items[1].task, Some(true));
                assert_eq!(line_text(&items[1].lines[0]), "完成项");
            }
            other => panic!("unexpected block: {other:?}"),
        }
        assert!(matches!(
            &parsed.blocks[3],
            ChatMdBlock::List { ordered: true, start: 1, items } if items.len() == 1
        ));
        match &parsed.blocks[4] {
            ChatMdBlock::Quote(inner) => assert!(matches!(
                &inner[0],
                ChatMdBlock::Paragraph(lines) if line_text(&lines[0]) == "引用"
            )),
            other => panic!("unexpected block: {other:?}"),
        }
        match &parsed.blocks[5] {
            ChatMdBlock::Code { lang, lines } => {
                assert_eq!(lang, "rust");
                assert_eq!(lines, &vec!["fn main() {}".to_string()]);
            }
            other => panic!("unexpected block: {other:?}"),
        }
        assert!(matches!(parsed.blocks[6], ChatMdBlock::Rule));
    }

    #[test]
    fn inline_markdown_parses_styles_code_links_and_mentions() {
        let line = parse_inline("**粗体** *斜体* `code` [文档](https://example.com/a) @Ada 你好");
        assert!(line
            .iter()
            .any(|run| run.style.bold && run.text == "粗体"));
        assert!(line
            .iter()
            .any(|run| run.style.italic && run.text == "斜体"));
        assert!(line.iter().any(|run| run.style.code && run.text == "code"));
        let link = line.iter().find(|run| run.link.is_some()).unwrap();
        assert_eq!(link.text, "文档");
        assert_eq!(link.link.as_deref(), Some("https://example.com/a"));
        let mention = line.iter().find(|run| run.style.mention).unwrap();
        assert_eq!(mention.text, "@Ada");
    }

    #[test]
    fn safe_link_filter_allows_only_http_and_https() {
        assert_eq!(
            safe_link_url(" https://example.com/path?q=1 ").as_deref(),
            Some("https://example.com/path?q=1")
        );
        assert_eq!(
            safe_link_url("http://localhost:3000").as_deref(),
            Some("http://localhost:3000")
        );
        for unsafe_url in [
            "javascript:alert(1)",
            "JavaScript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,<script>alert(1)</script>",
            "vbscript:msgbox(1)",
            "mailto:ada@example.com",
            "//example.com",
            "not a url",
            "",
        ] {
            assert_eq!(safe_link_url(unsafe_url), None, "{unsafe_url} must be rejected");
        }
        // Unsafe Markdown links render as plain text without a clickable link.
        let line = parse_inline("[点击](javascript:alert(1))");
        assert_eq!(line_text(&line), "点击");
        assert!(line.iter().all(|run| run.link.is_none()));
        // Autolinks allow http/https and reject other schemes.
        let line = parse_inline("see https://example.com/a. 和 javascript:alert(1)");
        assert_eq!(
            line.iter().find_map(|run| run.link.clone()).as_deref(),
            Some("https://example.com/a")
        );
    }

    #[test]
    fn markdown_cache_reuses_until_content_or_theme_changes() {
        let mut cache = ChatMarkdownCache::default();
        let first = cache.get_or_parse("m1", "hello **world**", false);
        let same = cache.get_or_parse("m1", "hello **world**", false);
        assert!(Arc::ptr_eq(&first, &same));
        assert_eq!(cache.len(), 1);

        let dark = cache.get_or_parse("m1", "hello **world**", true);
        assert!(!Arc::ptr_eq(&first, &dark));
        assert_eq!(cache.len(), 1);

        let changed = cache.get_or_parse("m1", "changed", false);
        assert!(!Arc::ptr_eq(&first, &changed));
        assert_eq!(cache.len(), 1);
    }
}
