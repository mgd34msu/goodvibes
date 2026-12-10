//! Streaming incremental Markdown parser, calm token-only syntax highlighter,
//! fixed-point VT500 ANSI/C1 sanitizer, and `safe_terminal_link` allowlist.

use serde::{Deserialize, Serialize};
use url::Url;

/// Fixed-point VT500 ANSI / OSC / CSI / C1 control sequence sanitizer.
/// Runs until no more escape or control sequences remain, preventing nested
/// injection payloads (e.g. `ES[ESC[31mC` or OSC 8 hyperlink spoofing).
pub fn sanitize_ansi_fixed_point(input: &str) -> String {
    let mut current = input.to_string();
    loop {
        let next = strip_ansi_once(&current);
        if next == current {
            return next;
        }
        current = next;
    }
}

fn is_vt500_ignored_in_esc(c: char) -> bool {
    let code = c as u32;
    (code <= 0x17) || code == 0x19 || (0x1c..=0x1f).contains(&code) || code == 0x7f
}

fn is_c1_control(c: char) -> bool {
    let code = c as u32;
    (0x80..=0x9f).contains(&code)
}

fn consume_csi(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) {
    while let Some(&c) = chars.peek() {
        let code = c as u32;
        if (0x20..=0x3f).contains(&code) || is_vt500_ignored_in_esc(c) {
            chars.next();
            continue;
        }
        if (0x40..=0x7e).contains(&code) {
            chars.next();
        }
        // Any other char (ESC, C1, newline, non-ASCII) aborts CSI without consuming it.
        break;
    }
}

fn consume_control_string(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) {
    while let Some(&c) = chars.peek() {
        if c == '\x07' || c == '\u{009c}' || c == '\x18' || c == '\x1a' {
            chars.next();
            break;
        }
        if c == '\x1b' {
            // Peek ahead for ST (`ESC <ignored C0/DEL>* \`); otherwise abort string and let
            // outer loop parse the new ESC sequence.
            let mut look = chars.clone();
            look.next(); // ESC
            while let Some(&next_c) = look.peek() {
                if is_vt500_ignored_in_esc(next_c) {
                    look.next();
                } else {
                    break;
                }
            }
            if look.peek() == Some(&'\\') {
                look.next();
                *chars = look;
            }
            break;
        }
        if is_c1_control(c) {
            // New C1 control aborts the string; let outer loop handle it.
            break;
        }
        chars.next();
    }
}

fn strip_ansi_once(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();

    while let Some(ch) = chars.next() {
        // ESC (0x1B)
        if ch == '\x1b' {
            while let Some(&next_c) = chars.peek() {
                if is_vt500_ignored_in_esc(next_c) {
                    chars.next();
                } else {
                    break;
                }
            }
            match chars.peek().copied() {
                // CSI: ESC [
                Some('[') => {
                    chars.next();
                    consume_csi(&mut chars);
                }
                // OSC/DCS/SOS/PM/APC: ESC ] / P / X / ^ / _
                Some(']' | 'P' | 'X' | '^' | '_') => {
                    chars.next();
                    consume_control_string(&mut chars);
                }
                // nF sequences: ESC (0x20..=0x2F)+ (0x30..=0x7E)
                Some(c) if ('\x20'..='\x2f').contains(&c) => {
                    while let Some(&ic) = chars.peek() {
                        if ('\x20'..='\x2f').contains(&ic) || is_vt500_ignored_in_esc(ic) {
                            chars.next();
                        } else {
                            break;
                        }
                    }
                    if let Some(&fin) = chars.peek()
                        && ('\x30'..='\x7e').contains(&fin)
                    {
                        chars.next();
                    }
                }
                // Two-byte Fe/Fp/Fs final byte (0x30..=0x7E)
                Some(c) if ('\x30'..='\x7e').contains(&c) => {
                    chars.next();
                }
                // New ESC/C1/non-ASCII: leave for outer loop
                Some(_) | None => {}
            }
            continue;
        }

        // 8-bit C1 CSI (0x9B)
        if ch == '\u{009b}' {
            consume_csi(&mut chars);
            continue;
        }

        // 8-bit C1 OSC / DCS / SOS / PM / APC
        if matches!(
            ch,
            '\u{009d}' | '\u{0090}' | '\u{0098}' | '\u{009e}' | '\u{009f}'
        ) {
            consume_control_string(&mut chars);
            continue;
        }

        // Drop C0/C1 control chars except newline and tab
        let code = ch as u32;
        if (code < 0x20 && ch != '\n' && ch != '\t') || code == 0x7f || is_c1_control(ch) {
            continue;
        }

        out.push(ch);
    }

    out
}

/// Strict URL allowlist matching GoodVibes's `safeTerminalLink` rules:
/// allows only `http:`, `https:`, local `file:`, and `mailto:` with zero
/// control/space/C1/BiDi bytes and no embedded credentials.
pub fn safe_terminal_link(raw: &str) -> Option<String> {
    if raw.is_empty() || raw.len() > 2048 {
        return None;
    }
    if raw.chars().any(|c| {
        let code = c as u32;
        code <= 0x20
            || code == 0x7f
            || (0x80..=0x9f).contains(&code)
            || matches!(
                c,
                '\u{061c}'
                    | '\u{200e}'
                    | '\u{200f}'
                    | '\u{202a}'..='\u{202e}'
                    | '\u{2066}'..='\u{2069}'
            )
    }) {
        return None;
    }
    let parsed = Url::parse(raw).ok()?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    match parsed.scheme() {
        "http" | "https" | "mailto" => Some(parsed.to_string()),
        "file" => {
            if parsed.host().is_none() || parsed.host_str() == Some("localhost") {
                Some(parsed.to_string())
            } else {
                None
            }
        }
        _ => None,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum MarkdownBlock {
    Heading {
        level: u8,
        text: String,
    },
    Paragraph {
        text: String,
    },
    CodeBlock {
        language: Option<String>,
        lines: Vec<String>,
    },
    BulletItem {
        text: String,
    },
    OrderedItem {
        number: String,
        text: String,
    },
    Quote {
        text: String,
    },
    Table {
        headers: Vec<String>,
        rows: Vec<Vec<String>>,
    },
    Divider,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyntaxKind {
    Plain,
    Keyword,
    String,
    Comment,
    Number,
    Type,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyntaxSpan {
    pub kind: SyntaxKind,
    pub text: String,
}

/// Parse streaming or complete Markdown into structured blocks after sanitizing
/// control/ANSI sequences. Tolerates unclosed code fences mid-stream.
pub fn parse_markdown_blocks(raw: &str) -> Vec<MarkdownBlock> {
    let clean = sanitize_ansi_fixed_point(raw);
    let mut blocks = Vec::new();
    let mut in_code = false;
    let mut code_lang: Option<String> = None;
    let mut code_lines: Vec<String> = Vec::new();
    let mut paragraph_lines: Vec<String> = Vec::new();

    let flush_paragraph = |lines: &mut Vec<String>, out: &mut Vec<MarkdownBlock>| {
        if !lines.is_empty() {
            out.push(MarkdownBlock::Paragraph {
                text: lines.join("\n"),
            });
            lines.clear();
        }
    };

    let mut lines_iter = clean.lines().peekable();
    while let Some(line) = lines_iter.next() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("```") {
            if in_code {
                blocks.push(MarkdownBlock::CodeBlock {
                    language: code_lang.take(),
                    lines: std::mem::take(&mut code_lines),
                });
                in_code = false;
            } else {
                flush_paragraph(&mut paragraph_lines, &mut blocks);
                let lang = rest.trim();
                code_lang = if lang.is_empty() {
                    None
                } else {
                    Some(lang.to_string())
                };
                in_code = true;
            }
            continue;
        }

        if in_code {
            code_lines.push(line.to_string());
            continue;
        }

        if trimmed.is_empty() {
            flush_paragraph(&mut paragraph_lines, &mut blocks);
            continue;
        }

        if trimmed == "---" || trimmed == "***" || trimmed == "___" {
            flush_paragraph(&mut paragraph_lines, &mut blocks);
            blocks.push(MarkdownBlock::Divider);
            continue;
        }

        if let Some(heading) = parse_heading(trimmed) {
            flush_paragraph(&mut paragraph_lines, &mut blocks);
            blocks.push(heading);
            continue;
        }

        // Markdown pipe table: header row followed by | --- | separator row
        if trimmed.contains('|')
            && let Some(&next_line) = lines_iter.peek()
            && is_table_separator(next_line.trim())
        {
            flush_paragraph(&mut paragraph_lines, &mut blocks);
            let headers = split_table_cells(trimmed);
            let _ = lines_iter.next(); // consume separator
            let mut rows = Vec::new();
            while let Some(&row_line) = lines_iter.peek() {
                let rt = row_line.trim();
                if rt.is_empty() || !rt.contains('|') {
                    break;
                }
                rows.push(split_table_cells(rt));
                let _ = lines_iter.next();
            }
            blocks.push(MarkdownBlock::Table { headers, rows });
            continue;
        }

        if let Some(quoted) = trimmed.strip_prefix("> ") {
            flush_paragraph(&mut paragraph_lines, &mut blocks);
            blocks.push(MarkdownBlock::Quote {
                text: quoted.to_string(),
            });
            continue;
        }

        if let Some(item) = trimmed
            .strip_prefix("- ")
            .or_else(|| trimmed.strip_prefix("* "))
        {
            flush_paragraph(&mut paragraph_lines, &mut blocks);
            blocks.push(MarkdownBlock::BulletItem {
                text: item.to_string(),
            });
            continue;
        }

        if let Some((number, text)) = parse_ordered_item(trimmed) {
            flush_paragraph(&mut paragraph_lines, &mut blocks);
            blocks.push(MarkdownBlock::OrderedItem { number, text });
            continue;
        }

        paragraph_lines.push(line.to_string());
    }

    if in_code {
        blocks.push(MarkdownBlock::CodeBlock {
            language: code_lang,
            lines: code_lines,
        });
    } else {
        flush_paragraph(&mut paragraph_lines, &mut blocks);
    }

    blocks
}

fn parse_heading(trimmed: &str) -> Option<MarkdownBlock> {
    let hashes = trimmed.bytes().take_while(|&b| b == b'#').count();
    if hashes == 0 || hashes > 6 {
        return None;
    }
    let rest = trimmed.get(hashes..)?;
    let text = rest.strip_prefix(' ')?.trim();
    if text.is_empty() {
        return None;
    }
    Some(MarkdownBlock::Heading {
        level: hashes as u8,
        text: text.to_string(),
    })
}

fn parse_ordered_item(trimmed: &str) -> Option<(String, String)> {
    let digits = trimmed.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digits == 0 || digits > 4 {
        return None;
    }
    let rest = trimmed.get(digits..)?;
    let text = rest.strip_prefix(". ")?.trim();
    if text.is_empty() {
        return None;
    }
    Some((trimmed[..digits].to_string(), text.to_string()))
}

fn is_table_separator(trimmed: &str) -> bool {
    if !trimmed.contains('-') || !trimmed.contains('|') {
        return false;
    }
    trimmed
        .chars()
        .all(|c| matches!(c, '|' | '-' | ':' | ' ' | '\t'))
}

fn split_table_cells(trimmed: &str) -> Vec<String> {
    let inner = trimmed.strip_prefix('|').unwrap_or(trimmed);
    let inner = inner.strip_suffix('|').unwrap_or(inner);
    inner.split('|').map(|cell| cell.trim().to_string()).collect()
}

const KEYWORDS: &[&str] = &[
    "fn", "pub", "let", "mut", "const", "struct", "enum", "impl", "trait", "for", "while", "loop",
    "match", "if", "else", "return", "async", "await", "use", "mod", "crate", "type", "where",
    "function", "export", "import", "from", "class", "interface", "readonly", "def", "class",
    "try", "catch", "throw", "true", "false", "null", "None", "Some", "Ok", "Err",
];

/// Calm token-only line syntax highlighter (maps onto GoodVibes `--accent-2`,
/// `--accent`, `--ok`, `--warn`, `--text-3`).
pub fn highlight_code_line(line: &str) -> Vec<SyntaxSpan> {
    let trimmed = line.trim_start();
    if trimmed.starts_with("//") || trimmed.starts_with('#') || trimmed.starts_with("--") {
        return vec![SyntaxSpan {
            kind: SyntaxKind::Comment,
            text: line.to_string(),
        }];
    }

    let mut spans = Vec::new();
    let mut chars = line.char_indices().peekable();

    while let Some((start, ch)) = chars.next() {
        if ch == '"' || ch == '\'' || ch == '`' {
            let quote = ch;
            let mut end = start + ch.len_utf8();
            let mut escaped = false;
            for (idx, c) in chars.by_ref() {
                end = idx + c.len_utf8();
                if escaped {
                    escaped = false;
                } else if c == '\\' {
                    escaped = true;
                } else if c == quote {
                    break;
                }
            }
            spans.push(SyntaxSpan {
                kind: SyntaxKind::String,
                text: line[start..end].to_string(),
            });
            continue;
        }

        if ch.is_ascii_digit() {
            let mut end = start + ch.len_utf8();
            while let Some(&(idx, c)) = chars.peek() {
                if c.is_ascii_alphanumeric() || c == '.' || c == '_' {
                    end = idx + c.len_utf8();
                    chars.next();
                } else {
                    break;
                }
            }
            spans.push(SyntaxSpan {
                kind: SyntaxKind::Number,
                text: line[start..end].to_string(),
            });
            continue;
        }

        if ch.is_ascii_alphabetic() || ch == '_' {
            let mut end = start + ch.len_utf8();
            while let Some(&(idx, c)) = chars.peek() {
                if c.is_ascii_alphanumeric() || c == '_' {
                    end = idx + c.len_utf8();
                    chars.next();
                } else {
                    break;
                }
            }
            let word = &line[start..end];
            let kind = if KEYWORDS.contains(&word) {
                SyntaxKind::Keyword
            } else if word.chars().next().is_some_and(|c| c.is_ascii_uppercase()) {
                SyntaxKind::Type
            } else {
                SyntaxKind::Plain
            };
            spans.push(SyntaxSpan {
                kind,
                text: word.to_string(),
            });
            continue;
        }

        if let Some(last) = spans.last_mut()
            && last.kind == SyntaxKind::Plain
        {
            last.text.push(ch);
        } else {
            spans.push(SyntaxSpan {
                kind: SyntaxKind::Plain,
                text: ch.to_string(),
            });
        }
    }

    spans
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ansi_sanitizer_strips_csi_osc8_c1_and_nested_sequences() {
        let hostile = "\x1b[31mred\x1b[0m \x1b]8;;https://evil.test\x07click\x1b]8;;\x07 \u{009b}32mC1\u{009b}0m";
        assert_eq!(sanitize_ansi_fixed_point(hostile), "red click C1");

        // Nested escape reconstruction attack: ESC inside ESC[
        let nested = "\x1b[\x1b[31m31mowned";
        assert!(!sanitize_ansi_fixed_point(nested).contains('\x1b'));

        // VT500 hardening: unterminated OSC/DCS, CSI before non-ASCII, ESC ignored C0, nF intermediates
        assert_eq!(sanitize_ansi_fixed_point("\x1b]0;x\x1b[31mhello"), "hello");
        assert_eq!(sanitize_ansi_fixed_point("\x1b[31日本語"), "日本語");
        assert_eq!(
            sanitize_ansi_fixed_point("\x1b\x00]8;;https://evil.test\x07click"),
            "click"
        );
        assert_eq!(sanitize_ansi_fixed_point("\x1b%Ghello"), "hello");
    }

    #[test]
    fn safe_terminal_link_blocks_unsafe_schemes_and_control_bytes() {
        assert_eq!(
            safe_terminal_link("https://example.com/docs"),
            Some("https://example.com/docs".into())
        );
        assert_eq!(
            safe_terminal_link("file:///tmp/readme.md"),
            Some("file:///tmp/readme.md".into())
        );
        assert!(safe_terminal_link("javascript:alert(1)").is_none());
        assert!(safe_terminal_link("data:text/html,hi").is_none());
        assert!(safe_terminal_link("https://example.com/\x1b[31m").is_none());
        assert!(safe_terminal_link("\r\nhttps://example.com").is_none());
        assert!(safe_terminal_link("https://example.com/has space").is_none());
        assert!(safe_terminal_link("file://attacker.example/share/evil.exe").is_none());
        assert!(safe_terminal_link("https://github.com@evil.example/login").is_none());
        assert!(safe_terminal_link("https://example.com/\u{202e}fdp.exe").is_none());
    }

    #[test]
    fn markdown_parser_handles_streaming_unclosed_code_blocks() {
        let blocks = parse_markdown_blocks("## Plan\n- Step 1\n```rust\nlet x = 42;");
        assert_eq!(blocks.len(), 3);
        assert!(matches!(blocks[0], MarkdownBlock::Heading { level: 2, .. }));
        assert!(matches!(blocks[1], MarkdownBlock::BulletItem { .. }));
        assert!(matches!(
            blocks[2],
            MarkdownBlock::CodeBlock {
                language: Some(_),
                ..
            }
        ));
    }
}
