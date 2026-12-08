//! Reusable GPUI renderers for Markdown + syntax-highlighted code blocks,
//! Diff Multibuffer, MCP Workbench, and Library views.

use gpui::{Div, FontWeight, ParentElement, Rgba, Styled, div, px, rgba};
use gv_markdown::{MarkdownBlock, SyntaxKind, highlight_code_line, parse_markdown_blocks};
use gv_theme::{RgbaColor, ThemeTokens, glyphs};

pub fn c(color: RgbaColor) -> Rgba {
    rgba(color.to_u32_rgba())
}

/// Render sanitized Markdown blocks with GoodVibes calm token-only syntax highlighting.
pub fn render_markdown_content(raw: &str, t: ThemeTokens) -> Div {
    let blocks = parse_markdown_blocks(raw);
    let mut container = div().flex().flex_col().gap_2().w_full();

    for block in blocks {
        match block {
            MarkdownBlock::Heading { level, text } => {
                let el = div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(c(t.text))
                    .child(text);
                let el = match level {
                    1 => el.text_lg(),
                    2 => el.text_base(),
                    _ => el.text_sm(),
                };
                container = container.child(el);
            }
            MarkdownBlock::Paragraph { text } => {
                container = container.child(div().text_sm().text_color(c(t.text)).child(text));
            }
            MarkdownBlock::BulletItem { text } => {
                container = container.child(
                    div()
                        .flex()
                        .gap_2()
                        .text_sm()
                        .child(div().text_color(c(t.accent)).child(glyphs::PENDING))
                        .child(div().flex_1().text_color(c(t.text)).child(text)),
                );
            }
            MarkdownBlock::Quote { text } => {
                container = container.child(
                    div()
                        .pl_3()
                        .py_1()
                        .border_l_2()
                        .border_color(c(t.accent))
                        .text_sm()
                        .text_color(c(t.text_2))
                        .child(text),
                );
            }
            MarkdownBlock::Divider => {
                container = container.child(div().h(px(1.0)).w_full().bg(c(t.line)));
            }
            MarkdownBlock::CodeBlock { language, lines } => {
                let mut code_box = div()
                    .w_full()
                    .p_3()
                    .rounded(px(8.0))
                    .bg(c(t.code))
                    .border_1()
                    .border_color(c(t.line))
                    .flex()
                    .flex_col()
                    .gap_1();

                if let Some(lang) = language {
                    code_box = code_box.child(
                        div()
                            .text_xs()
                            .text_color(c(t.text_3))
                            .child(lang),
                    );
                }

                for line in lines.iter().take(120) {
                    let spans = highlight_code_line(line);
                    let mut row = div().flex().flex_wrap().text_xs();
                    if spans.is_empty() {
                        row = row.child(div().text_color(c(t.text_2)).child(" "));
                    } else {
                        for span in spans {
                            let color = match span.kind {
                                SyntaxKind::Keyword => t.accent_2,
                                SyntaxKind::Type => t.accent,
                                SyntaxKind::String => t.ok,
                                SyntaxKind::Number => t.warn,
                                SyntaxKind::Comment => t.text_3,
                                SyntaxKind::Plain => t.text,
                            };
                            row = row.child(div().text_color(c(color)).child(span.text));
                        }
                    }
                    code_box = code_box.child(row);
                }

                container = container.child(code_box);
            }
        }
    }

    container
}
