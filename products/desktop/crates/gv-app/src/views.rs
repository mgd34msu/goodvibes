//! Reusable GoodVibes WebUI-faithful design primitives and Markdown +
//! calm token-only syntax renderer for GPUI using `gpui::StyledText` so
//! whitespace, indentation, inline code/bold, and monospace typography render
//! crisply with zero token-spacing collapse or phantom line wraps.

use std::ops::Range;

use gpui::{
    ClipboardItem, Context, Div, FontWeight, HighlightStyle, Hsla, InteractiveElement,
    ParentElement, Rgba, StatefulInteractiveElement, Styled, StyledText, div, hsla, px, rgba,
};
use gv_markdown::{MarkdownBlock, SyntaxKind, highlight_code_line, parse_markdown_blocks};
use gv_theme::{RgbaColor, ThemeTokens, glyphs};

use crate::GoodVibesDesktop;

pub fn c(color: RgbaColor) -> Rgba {
    rgba(color.to_u32_rgba())
}

fn ch(color: RgbaColor) -> Hsla {
    let r = (color.r as f32) / 255.0;
    let g = (color.g as f32) / 255.0;
    let b = (color.b as f32) / 255.0;
    let a = (color.a as f32) / 255.0;
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let l = (max + min) * 0.5;
    let d = max - min;
    let (h, s) = if d.abs() < f32::EPSILON {
        (0.0, 0.0)
    } else {
        let s = if l > 0.5 {
            d / (2.0 - max - min)
        } else {
            d / (max + min)
        };
        let mut h = if (max - r).abs() < f32::EPSILON {
            (g - b) / d + if g < b { 6.0 } else { 0.0 }
        } else if (max - g).abs() < f32::EPSILON {
            (b - r) / d + 2.0
        } else {
            (r - g) / d + 4.0
        };
        h /= 6.0;
        (h, s)
    };
    hsla(h, s, l, a)
}

/// Subtle hover color derived cleanly from theme tokens.
pub fn hover_bg(t: ThemeTokens) -> Rgba {
    c(t.surface_2)
}

/// Render a calm, empty-state card with title and muted description.
pub fn empty_state(t: ThemeTokens, title: impl Into<String>, body: impl Into<String>) -> Div {
    div()
        .p_5()
        .rounded(px(12.0))
        .bg(c(t.surface))
        .border_1()
        .border_color(c(t.line))
        .flex()
        .flex_col()
        .gap_1()
        .child(
            div()
                .text_sm()
                .font_weight(FontWeight::MEDIUM)
                .text_color(c(t.text))
                .child(title.into()),
        )
        .child(div().text_xs().text_color(c(t.text_3)).child(body.into()))
}

/// Render a compact KPI stat tile (used in Review, Knowledge, Daemon, and Settings).
pub fn stat_tile(t: ThemeTokens, label: impl Into<String>, value: impl Into<String>) -> Div {
    div()
        .flex_1()
        .min_w(px(110.0))
        .p_3()
        .rounded(px(10.0))
        .bg(c(t.surface))
        .border_1()
        .border_color(c(t.line))
        .flex()
        .flex_col()
        .gap_1()
        .child(div().text_xs().text_color(c(t.text_3)).child(label.into()))
        .child(
            div()
                .text_lg()
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(c(t.text))
                .child(value.into()),
        )
}

/// Parse lightweight inline Markdown (`code` and **bold**) into plain text plus
/// GPUI `HighlightStyle` byte ranges so backticks and asterisks render cleanly.
fn render_inline_markdown(raw: &str, t: ThemeTokens) -> StyledText {
    let mut out = String::with_capacity(raw.len());
    let mut highlights: Vec<(Range<usize>, HighlightStyle)> = Vec::new();
    let bytes = raw.as_bytes();
    let mut i = 0usize;

    while i < bytes.len() {
        // Inline code span: `...`
        if bytes[i] == b'`'
            && let Some(rel_end) = raw[i + 1..].find('`')
            && rel_end > 0
        {
            let content = &raw[i + 1..i + 1 + rel_end];
            let start = out.len();
            out.push_str(content);
            let end = out.len();
            highlights.push((
                start..end,
                HighlightStyle {
                    color: Some(ch(t.accent)),
                    background_color: Some(ch(t.surface_2)),
                    ..Default::default()
                },
            ));
            i = i + 1 + rel_end + 1;
            continue;
        }

        // Bold span: **...**
        if raw[i..].starts_with("**")
            && let Some(rel_end) = raw[i + 2..].find("**")
            && rel_end > 0
        {
            let content = &raw[i + 2..i + 2 + rel_end];
            let start = out.len();
            out.push_str(content);
            let end = out.len();
            highlights.push((
                start..end,
                HighlightStyle {
                    font_weight: Some(FontWeight::SEMIBOLD),
                    color: Some(ch(t.text)),
                    ..Default::default()
                },
            ));
            i = i + 2 + rel_end + 2;
            continue;
        }

        // Copy one valid UTF-8 char
        let ch = raw[i..].chars().next().unwrap_or(' ');
        out.push(ch);
        i += ch.len_utf8();
    }

    if highlights.is_empty() {
        StyledText::new(out)
    } else {
        StyledText::new(out).with_highlights(highlights)
    }
}

/// Build a single `gpui::StyledText` for one syntax-highlighted code line so
/// spaces, leading indentation, and punctuation stay 100% intact.
fn render_highlighted_code_line(line: &str, t: ThemeTokens) -> StyledText {
    if line.is_empty() {
        return StyledText::new(" ");
    }
    let spans = highlight_code_line(line);
    let mut full = String::with_capacity(line.len());
    let mut highlights: Vec<(Range<usize>, HighlightStyle)> = Vec::new();
    for span in spans {
        let start = full.len();
        full.push_str(&span.text);
        let end = full.len();
        if end > start {
            let color = match span.kind {
                SyntaxKind::Keyword => t.accent,
                SyntaxKind::String => t.ok,
                SyntaxKind::Comment => t.text_3,
                SyntaxKind::Number => t.warn,
                SyntaxKind::Type => t.accent_2,
                SyntaxKind::Plain => t.text_2,
            };
            highlights.push((
                start..end,
                HighlightStyle {
                    color: Some(ch(color)),
                    ..Default::default()
                },
            ));
        }
    }
    if full.is_empty() {
        StyledText::new(" ")
    } else {
        StyledText::new(full).with_highlights(highlights)
    }
}

/// Render sanitized Markdown blocks with GoodVibes calm token-only syntax
/// highlighting, monospace code blocks, inline code/bold, and a working
/// clipboard `Copy` button on every fenced code block.
pub fn render_markdown_content(
    raw: &str,
    scope_id: &str,
    copied_id: Option<&str>,
    t: ThemeTokens,
    cx: &mut Context<GoodVibesDesktop>,
) -> Div {
    let blocks = parse_markdown_blocks(raw);
    let mut container = div().flex().flex_col().gap_2().w_full().min_w(px(0.0));

    for (block_idx, block) in blocks.into_iter().enumerate() {
        match block {
            MarkdownBlock::Heading { level, text } => {
                let mut h = div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(c(t.text))
                    .pt_1();
                h = match level {
                    1 => h.text_lg(),
                    2 => h.text_base(),
                    _ => h.text_sm(),
                };
                container = container.child(h.child(render_inline_markdown(&text, t)));
            }
            MarkdownBlock::Paragraph { text } => {
                container = container.child(
                    div()
                        .text_sm()
                        .text_color(c(t.text))
                        .child(render_inline_markdown(&text, t)),
                );
            }
            MarkdownBlock::BulletItem { text } => {
                container = container.child(
                    div()
                        .flex()
                        .items_start()
                        .gap_2()
                        .pl_2()
                        .text_sm()
                        .child(div().flex_none().text_color(c(t.accent)).child(glyphs::ACTIVE))
                        .child(
                            div()
                                .flex_1()
                                .min_w(px(0.0))
                                .text_color(c(t.text))
                                .child(render_inline_markdown(&text, t)),
                        ),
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
                        .child(render_inline_markdown(&text, t)),
                );
            }
            MarkdownBlock::CodeBlock { language, lines } => {
                let lang_label = language.unwrap_or_else(|| "code".to_string());
                let raw_code = lines.join("\n");
                let copy_key = format!("code-{scope_id}-{block_idx}");
                let is_copied = copied_id == Some(copy_key.as_str());
                let copy_key_click = copy_key.clone();

                let mut code_box = div()
                    .w_full()
                    .min_w(px(0.0))
                    .rounded(px(10.0))
                    .bg(c(t.code))
                    .border_1()
                    .border_color(c(t.line))
                    .p_3()
                    .flex()
                    .flex_col()
                    .gap_0p5()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .pb_1p5()
                            .mb_1()
                            .border_b_1()
                            .border_color(c(t.line))
                            .child(
                                div()
                                    .font_family("monospace")
                                    .text_xs()
                                    .text_color(c(t.text_3))
                                    .child(lang_label),
                            )
                            .child(
                                div()
                                    .id(gpui::SharedString::from(copy_key))
                                    .px_2()
                                    .py_0p5()
                                    .rounded(px(6.0))
                                    .bg(c(if is_copied { t.ok_soft } else { t.surface }))
                                    .hover(|s| s.bg(hover_bg(t)))
                                    .border_1()
                                    .border_color(c(if is_copied { t.ok } else { t.line }))
                                    .text_xs()
                                    .text_color(c(if is_copied { t.ok } else { t.text_2 }))
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        cx.stop_propagation();
                                        cx.write_to_clipboard(ClipboardItem::new_string(
                                            raw_code.clone(),
                                        ));
                                        this.state.copied_feedback_id =
                                            Some(copy_key_click.clone());
                                        this.state.status_notice =
                                            Some("Code copied to clipboard".into());
                                        cx.notify();
                                    }))
                                    .child(if is_copied { "Copied ✓" } else { "Copy" }),
                            ),
                    );

                for (idx, line) in lines.iter().enumerate() {
                    let row = div()
                        .flex()
                        .items_start()
                        .w_full()
                        .min_w(px(0.0))
                        .font_family("monospace")
                        .text_xs()
                        .child(
                            div()
                                .w(px(28.0))
                                .flex_none()
                                .text_color(c(t.text_3))
                                .child(format!("{:>2}", idx + 1)),
                        )
                        .child(
                            div()
                                .flex_1()
                                .min_w(px(0.0))
                                .text_color(c(t.text_2))
                                .child(render_highlighted_code_line(line, t)),
                        );
                    code_box = code_box.child(row);
                }
                container = container.child(code_box);
            }
            MarkdownBlock::Divider => {
                container = container.child(div().w_full().h(px(1.0)).my_1().bg(c(t.line)));
            }
        }
    }

    container
}
