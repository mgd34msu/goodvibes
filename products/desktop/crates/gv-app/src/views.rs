//! Reusable GoodVibes WebUI-faithful design primitives and Markdown +
//! calm token-only syntax renderer for GPUI using `gpui::StyledText` so
//! whitespace, indentation, inline code/bold/italic, tables, and monospace
//! typography render crisply with zero token-spacing collapse.

use std::ops::Range;

use gpui::{
    BoxShadow, ClipboardItem, Context, Div, FontStyle, FontWeight, HighlightStyle, Hsla,
    InteractiveElement, ParentElement, Rgba, StatefulInteractiveElement, Styled, StyledText, div,
    hsla, point, px, rgba,
};
use gv_markdown::{MarkdownBlock, SyntaxKind, highlight_code_line, parse_markdown_blocks};
use gv_theme::{RgbaColor, ThemeTokens};

use crate::GoodVibesDesktop;
use crate::icons::{Icon, icon};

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

/// Subtle hover background distinct from active/selected `surface_2`.
pub fn hover_bg(t: ThemeTokens) -> Rgba {
    c(t.hover)
}

/// WebUI-faithful elevation shadow for floating popovers & menus.
pub fn popover_shadow() -> Vec<BoxShadow> {
    vec![
        BoxShadow {
            color: hsla(0.0, 0.0, 0.0, 0.42).into(),
            offset: point(px(0.0), px(14.0)),
            blur_radius: px(36.0),
            spread_radius: px(0.0),
            inset: false,
        },
        BoxShadow {
            color: hsla(0.0, 0.0, 0.0, 0.24).into(),
            offset: point(px(0.0), px(2.0)),
            blur_radius: px(8.0),
            spread_radius: px(0.0),
            inset: false,
        },
    ]
}

/// WebUI-faithful deeper elevation shadow for modal dialogs & command palette.
pub fn modal_shadow() -> Vec<BoxShadow> {
    vec![
        BoxShadow {
            color: hsla(0.0, 0.0, 0.0, 0.52).into(),
            offset: point(px(0.0), px(24.0)),
            blur_radius: px(64.0),
            spread_radius: px(0.0),
            inset: false,
        },
        BoxShadow {
            color: hsla(0.0, 0.0, 0.0, 0.30).into(),
            offset: point(px(0.0), px(2.0)),
            blur_radius: px(10.0),
            spread_radius: px(0.0),
            inset: false,
        },
    ]
}

/// Quiet circular status dot ("status in form, not paint").
pub fn status_dot(color: RgbaColor, size_px: f32) -> Div {
    div()
        .w(px(size_px))
        .h(px(size_px))
        .flex_none()
        .rounded_full()
        .bg(c(color))
}

/// WebUI-faithful 34×20 pill toggle switch visual (wrap in an `.id().on_click(...)` container).
pub fn toggle_switch(checked: bool, t: ThemeTokens) -> Div {
    let mut track = div()
        .w(px(34.0))
        .h(px(20.0))
        .flex_none()
        .rounded_full()
        .p(px(2.0))
        .flex()
        .items_center()
        .bg(c(if checked { t.accent } else { t.surface_2 }))
        .border_1()
        .border_color(c(if checked { t.accent } else { t.line_strong }));
    if checked {
        track = track.justify_end();
    } else {
        track = track.justify_start();
    }
    track.child(
        div()
            .w(px(14.0))
            .h(px(14.0))
            .rounded_full()
            .bg(c(if checked { t.on_accent } else { t.text_2 })),
    )
}

/// Compact monospace keyboard-shortcut badge (`Ctrl K`, `Esc`, `↵`).
pub fn kbd_chip(label: impl Into<String>, t: ThemeTokens) -> Div {
    div()
        .px(px(5.0))
        .py(px(1.5))
        .rounded(px(5.0))
        .bg(c(t.surface_2))
        .border_1()
        .border_color(c(t.line))
        .font_family("monospace")
        .text_size(px(11.0))
        .text_color(c(t.text_3))
        .child(label.into())
}

/// Render a calm, centered, borderless WebUI-style empty state.
pub fn empty_state(t: ThemeTokens, title: impl Into<String>, body: impl Into<String>) -> Div {
    div()
        .w_full()
        .py_10()
        .px_6()
        .flex()
        .flex_col()
        .items_center()
        .justify_center()
        .gap_2()
        .child(
            div()
                .text_size(px(15.0))
                .font_weight(FontWeight::MEDIUM)
                .text_color(c(t.text))
                .child(title.into()),
        )
        .child(
            div()
                .max_w(px(380.0))
                .text_center()
                .text_size(px(13.0))
                .line_height(px(20.0))
                .text_color(c(t.text_3))
                .child(body.into()),
        )
}

/// Render a clean KPI stat tile (used in Review, Knowledge, Daemon, and Settings).
pub fn stat_tile(t: ThemeTokens, label: impl Into<String>, value: impl Into<String>) -> Div {
    div()
        .flex_1()
        .min_w(px(116.0))
        .px_3p5()
        .py_3()
        .rounded(px(10.0))
        .bg(c(t.surface))
        .border_1()
        .border_color(c(t.line))
        .flex()
        .flex_col()
        .gap_1()
        .child(
            div()
                .text_size(px(12.0))
                .text_color(c(t.text_3))
                .child(label.into()),
        )
        .child(
            div()
                .text_size(px(18.0))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(c(t.text))
                .child(value.into()),
        )
}

/// Format an ISO-8601 / RFC-3339 timestamp into a readable compact string
/// (`2026-12-10 06:59` instead of `2026-12-10T06:59:24.123456Z`).
pub fn format_timestamp_short(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() >= 16
        && trimmed.as_bytes().get(10) == Some(&b'T')
        && trimmed.is_char_boundary(10)
        && trimmed.is_char_boundary(11)
        && trimmed.is_char_boundary(16)
    {
        let date = &trimmed[0..10];
        let time = &trimmed[11..16];
        return format!("{date} {time}");
    }
    trimmed.to_string()
}

/// Humanize snake_case / kebab-case daemon status enums for display.
pub fn humanize_status(raw: &str) -> String {
    match raw {
        "plan-waiting" | "awaiting_approval" | "waiting" => "Waiting for you".to_string(),
        "in_progress" | "running" | "active" => "Running".to_string(),
        "completed" | "done" | "succeeded" => "Completed".to_string(),
        "failed" | "error" => "Failed".to_string(),
        "cancelled" | "canceled" => "Cancelled".to_string(),
        "queued" | "pending" => "Queued".to_string(),
        "idle" => "Idle".to_string(),
        "paused" => "Paused".to_string(),
        other => {
            let clean = other.replace(['_', '-'], " ");
            let mut chars = clean.chars();
            match chars.next() {
                Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
                None => String::new(),
            }
        }
    }
}

/// Parse lightweight inline Markdown (`code`, **bold**, *italic*, and [label](url))
/// into plain text plus GPUI `HighlightStyle` byte ranges.
/// Inline code uses WebUI's quiet `surface_2` chip + `text` color (never cyan).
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
                    color: Some(ch(t.text)),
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

        // Italic span: *...* (single asterisk, not followed by space)
        if bytes[i] == b'*'
            && !raw[i..].starts_with("**")
            && bytes.get(i + 1).is_some_and(|b| !b.is_ascii_whitespace())
            && let Some(rel_end) = raw[i + 1..].find('*')
            && rel_end > 0
        {
            let content = &raw[i + 1..i + 1 + rel_end];
            let start = out.len();
            out.push_str(content);
            let end = out.len();
            highlights.push((
                start..end,
                HighlightStyle {
                    font_style: Some(FontStyle::Italic),
                    color: Some(ch(t.text)),
                    ..Default::default()
                },
            ));
            i = i + 1 + rel_end + 1;
            continue;
        }

        // Markdown link: [label](url) -> render clean label in accent color
        if bytes[i] == b'['
            && let Some(close_bracket) = raw[i + 1..].find("](")
            && close_bracket > 0
            && let Some(close_paren) = raw[i + 1 + close_bracket + 2..].find(')')
        {
            let label = &raw[i + 1..i + 1 + close_bracket];
            let start = out.len();
            out.push_str(label);
            let end = out.len();
            highlights.push((
                start..end,
                HighlightStyle {
                    color: Some(ch(t.accent)),
                    ..Default::default()
                },
            ));
            i = i + 1 + close_bracket + 2 + close_paren + 1;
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

/// Build a single `gpui::StyledText` for one syntax-highlighted code line matching
/// WebUI's exact calm token palette (`markdown.css`):
/// Keyword -> violet (`accent_2`), Type -> cyan (`accent`), String -> `ok`,
/// Number -> `warn`, Comment -> `text_3` italic, Plain -> `text`.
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
            let (color, font_style) = match span.kind {
                SyntaxKind::Keyword => (t.accent_2, None),
                SyntaxKind::Type => (t.accent, None),
                SyntaxKind::String => (t.ok, None),
                SyntaxKind::Comment => (t.text_3, Some(FontStyle::Italic)),
                SyntaxKind::Number => (t.warn, None),
                SyntaxKind::Plain => (t.text, None),
            };
            highlights.push((
                start..end,
                HighlightStyle {
                    color: Some(ch(color)),
                    font_style,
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

/// Render sanitized Markdown blocks with WebUI-matched typography (15.5px/26px prose,
/// 20/18/16px headings, quiet monospace inline code, full-bleed code block headers,
/// horizontal scroll, ordered lists, tables, and ghost Copy button).
pub fn render_markdown_content(
    raw: &str,
    scope_id: &str,
    copied_id: Option<&str>,
    show_line_numbers: bool,
    t: ThemeTokens,
    cx: &mut Context<GoodVibesDesktop>,
) -> Div {
    let blocks = parse_markdown_blocks(raw);
    let mut container = div().flex().flex_col().gap_2p5().w_full().min_w(px(0.0));

    for (block_idx, block) in blocks.into_iter().enumerate() {
        match block {
            MarkdownBlock::Heading { level, text } => {
                let mut h = div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(c(t.text))
                    .pt_2p5()
                    .pb_0p5();
                h = match level {
                    1 => h.text_size(px(20.0)).line_height(px(28.0)),
                    2 => h.text_size(px(17.5)).line_height(px(25.0)),
                    _ => h.text_size(px(15.5)).line_height(px(23.0)),
                };
                container = container.child(h.child(render_inline_markdown(&text, t)));
            }
            MarkdownBlock::Paragraph { text } => {
                container = container.child(
                    div()
                        .text_size(px(15.0))
                        .line_height(px(25.0))
                        .text_color(c(t.text))
                        .child(render_inline_markdown(&text, t)),
                );
            }
            MarkdownBlock::BulletItem { text } => {
                container = container.child(
                    div()
                        .flex()
                        .items_start()
                        .gap_2p5()
                        .pl_2()
                        .text_size(px(15.0))
                        .line_height(px(25.0))
                        .child(
                            div()
                                .pt(px(9.0))
                                .flex_none()
                                .child(status_dot(t.text_3, 4.5)),
                        )
                        .child(
                            div()
                                .flex_1()
                                .min_w(px(0.0))
                                .text_color(c(t.text))
                                .child(render_inline_markdown(&text, t)),
                        ),
                );
            }
            MarkdownBlock::OrderedItem { number, text } => {
                container = container.child(
                    div()
                        .flex()
                        .items_start()
                        .gap_2()
                        .pl_1()
                        .text_size(px(15.0))
                        .line_height(px(25.0))
                        .child(
                            div()
                                .min_w(px(20.0))
                                .flex_none()
                                .font_family("monospace")
                                .text_size(px(13.0))
                                .text_color(c(t.text_3))
                                .child(format!("{number}.")),
                        )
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
                        .pl_3p5()
                        .py_1()
                        .border_l_2()
                        .border_color(c(t.line_strong))
                        .text_size(px(14.5))
                        .line_height(px(24.0))
                        .text_color(c(t.text_2))
                        .child(render_inline_markdown(&text, t)),
                );
            }
            MarkdownBlock::Table { headers, rows } => {
                let mut tbl = div()
                    .w_full()
                    .rounded(px(10.0))
                    .border_1()
                    .border_color(c(t.line))
                    .overflow_hidden()
                    .flex()
                    .flex_col();
                let mut hdr_row = div()
                    .flex()
                    .items_center()
                    .bg(c(t.surface))
                    .border_b_1()
                    .border_color(c(t.line));
                for cell in &headers {
                    hdr_row = hdr_row.child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .px_3()
                            .py_2()
                            .text_size(px(12.5))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(c(t.text_2))
                            .child(render_inline_markdown(cell, t)),
                    );
                }
                tbl = tbl.child(hdr_row);
                for (ridx, row) in rows.iter().enumerate() {
                    let mut tr = div()
                        .flex()
                        .items_start()
                        .bg(c(if ridx % 2 == 1 { t.surface } else { t.canvas }));
                    if ridx + 1 < rows.len() {
                        tr = tr.border_b_1().border_color(c(t.line));
                    }
                    for cell in row {
                        tr = tr.child(
                            div()
                                .flex_1()
                                .min_w(px(0.0))
                                .px_3()
                                .py_2()
                                .text_size(px(13.5))
                                .line_height(px(20.0))
                                .text_color(c(t.text))
                                .child(render_inline_markdown(cell, t)),
                        );
                    }
                    tbl = tbl.child(tr);
                }
                container = container.child(tbl);
            }
            MarkdownBlock::CodeBlock { language, lines } => {
                let lang_label = language.unwrap_or_else(|| "text".to_string());
                let raw_code = lines.join("\n");
                let copy_key = format!("code-{scope_id}-{block_idx}");
                let is_copied = copied_id == Some(copy_key.as_str());
                let copy_key_click = copy_key.clone();
                let code_scroll_id = format!("code-scroll-{scope_id}-{block_idx}");

                let mut code_lines_col = div()
                    .id(gpui::SharedString::from(code_scroll_id))
                    .w_full()
                    .overflow_x_scroll()
                    .px_3p5()
                    .py_3()
                    .flex()
                    .flex_col()
                    .gap(px(2.0));

                for (lidx, line) in lines.iter().enumerate() {
                    if show_line_numbers {
                        code_lines_col = code_lines_col.child(
                            div()
                                .flex()
                                .items_start()
                                .gap_3()
                                .font_family("monospace")
                                .text_size(px(13.0))
                                .line_height(px(21.0))
                                .whitespace_nowrap()
                                .child(
                                    div()
                                        .w(px(28.0))
                                        .flex_none()
                                        .text_color(c(t.text_3))
                                        .child(format!("{:>3}", lidx + 1)),
                                )
                                .child(
                                    div()
                                        .text_color(c(t.text))
                                        .child(render_highlighted_code_line(line, t)),
                                ),
                        );
                    } else {
                        code_lines_col = code_lines_col.child(
                            div()
                                .font_family("monospace")
                                .text_size(px(13.0))
                                .line_height(px(21.0))
                                .text_color(c(t.text))
                                .whitespace_nowrap()
                                .child(render_highlighted_code_line(line, t)),
                        );
                    }
                }

                let code_box = div()
                    .w_full()
                    .min_w(px(0.0))
                    .rounded(px(10.0))
                    .bg(c(t.code))
                    .border_1()
                    .border_color(c(t.line))
                    .overflow_hidden()
                    .flex()
                    .flex_col()
                    .child(
                        div()
                            .h(px(34.0))
                            .px_3p5()
                            .bg(c(t.surface))
                            .border_b_1()
                            .border_color(c(t.line))
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .font_family("monospace")
                                    .text_size(px(12.0))
                                    .text_color(c(t.text_3))
                                    .child(lang_label),
                            )
                            .child(
                                div()
                                    .id(gpui::SharedString::from(copy_key))
                                    .px_2()
                                    .py_1()
                                    .rounded(px(6.0))
                                    .hover(|s| s.bg(hover_bg(t)))
                                    .flex()
                                    .items_center()
                                    .gap_1()
                                    .text_size(px(12.0))
                                    .text_color(c(if is_copied { t.ok } else { t.text_3 }))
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
                                    .child(icon(
                                        if is_copied { Icon::Check } else { Icon::Copy },
                                        13.0,
                                        if is_copied { t.ok } else { t.text_3 },
                                    ))
                                    .child(if is_copied { "Copied" } else { "Copy" }),
                            ),
                    )
                    .child(code_lines_col);

                container = container.child(code_box);
            }
            MarkdownBlock::Divider => {
                container = container.child(div().w_full().h(px(1.0)).my_2().bg(c(t.line)));
            }
        }
    }

    container
}
