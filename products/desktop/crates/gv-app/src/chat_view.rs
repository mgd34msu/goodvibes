//! WebUI-faithful Chat view: vertically centered New-Chat hero, full-width
//! scroll pane with centered 720px reading column, crisp User & Assistant
//! messages with Markdown & persistent collapsible tool activity, interactive
//! Queued Messages, upgraded inline AskCard (remember-tier + deny-with-reason),
//! attachments, context usage meter, and a single-surface composer with
//! floating keyboard-navigable Slash Command popover.

use gpui::prelude::FluentBuilder;
use gpui::{
    ClipboardItem, Context, Div, FontWeight, InteractiveElement, ParentElement,
    StatefulInteractiveElement, Styled, div, px,
};
use gv_protocol::{ChatRole, HarnessSelectionId};
use gv_state::{DaemonConnectionState, NavSection, RightPanel};
use gv_theme::{ThemeTokens, layout};

use crate::app_shell::truncate_chars;
use crate::daemon_worker::DaemonCommand;
use crate::icons::{Icon, icon};
use crate::views::{
    c, hover_bg, kbd_chip, popover_shadow, render_markdown_content, status_dot,
};
use crate::{ActiveInput, GoodVibesDesktop};

pub(crate) const SLASH_COMMANDS: &[(&str, &str)] = &[
    ("/new", "Start a new chat thread"),
    ("/model", "Switch model & reasoning effort"),
    ("/harness", "Switch provider or session CLI harness"),
    ("/fleet", "Toggle Fleet drawer"),
    ("/diff", "Toggle Git Diff & Rewind drawer"),
    ("/terminal", "Toggle Embedded PTY terminal"),
    ("/approvals", "Toggle Approvals drawer"),
    ("/settings", "Open Settings dialog"),
    ("/theme", "Cycle Dark / Light / Neon theme"),
    ("/refresh", "Refresh daemon state now"),
];

pub(crate) fn matching_slash_commands(raw_input: &str) -> Vec<(&'static str, &'static str)> {
    if !raw_input.starts_with('/') || raw_input.chars().any(char::is_whitespace) {
        return Vec::new();
    }
    let typed = raw_input.trim().to_lowercase();
    SLASH_COMMANDS
        .iter()
        .copied()
        .filter(|(cmd, _)| typed == "/" || cmd.starts_with(&typed))
        .collect()
}

impl GoodVibesDesktop {
    pub(crate) fn render_chat_column(&self, t: ThemeTokens, cx: &mut Context<Self>) -> Div {
        let dm = self.state.density.metrics();
        let is_empty_hero = self.state.messages.is_empty()
            && !self.state.is_turn_in_flight
            && self.state.approvals.is_empty();

        // Build composer surface once — reused in both the centered New-Chat hero
        // and the bottom-docked active conversation layout.
        let composer_box = self.render_composer_box(t, is_empty_hero, cx);

        let error_bar = if self.state.daemon_connection == DaemonConnectionState::Unreachable {
            let err_text = self
                .state
                .daemon_error
                .clone()
                .unwrap_or_else(|| "goodvibes-daemon is not responding on localhost.".into());
            Some(
                div()
                    .w_full()
                    .max_w(px(layout::READING_COLUMN_MAX_WIDTH_PX))
                    .p_3()
                    .rounded(px(12.0))
                    .bg(c(t.surface))
                    .border_1()
                    .border_color(c(t.bad))
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_3()
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .flex()
                            .flex_col()
                            .gap_0p5()
                            .child(
                                div()
                                    .text_size(px(13.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(c(t.bad))
                                    .child("Local daemon unreachable · drafts preserved"),
                            )
                            .child(
                                div()
                                    .text_size(px(12.0))
                                    .text_color(c(t.text_3))
                                    .child(err_text),
                            ),
                    )
                    .child(
                        div()
                            .flex_none()
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(
                                div()
                                    .id("start-local-daemon")
                                    .px_3()
                                    .py_1p5()
                                    .rounded(px(8.0))
                                    .bg(c(t.primary_bg))
                                    .hover(|s| s.opacity(0.9))
                                    .text_size(px(12.5))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(c(t.primary_fg))
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, _| {
                                        let _ = this.cmd_tx.send(DaemonCommand::StartLocalDaemon);
                                    }))
                                    .child("Start daemon"),
                            )
                            .child(
                                div()
                                    .id("retry-daemon")
                                    .px_2p5()
                                    .py_1p5()
                                    .rounded(px(8.0))
                                    .bg(c(t.surface_2))
                                    .hover(|s| s.bg(hover_bg(t)))
                                    .text_size(px(12.5))
                                    .text_color(c(t.text_2))
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, _| {
                                        let _ = this.cmd_tx.send(DaemonCommand::RefreshAll {
                                            active_project: this.state.active_project.clone(),
                                            active_session_id: this.state.active_session_id.clone(),
                                        });
                                    }))
                                    .child("Retry"),
                            ),
                    ),
            )
        } else {
            None
        };

        // WebUI New-Chat Hero: vertically centered greeting + composer + 4 starter pills
        if is_empty_hero {
            let starters = [
                (
                    "Inspect working tree",
                    "Review my current git diff and flag any risks.",
                ),
                (
                    "Check active fleet",
                    "Summarize running agents, contracts, and pending approvals.",
                ),
                (
                    "Explore this codebase",
                    "Map out the architecture of the active project.",
                ),
                (
                    "Check recent tasks",
                    "What work items or follow-ups are open in this project?",
                ),
            ];
            let mut chips = div()
                .flex()
                .flex_wrap()
                .justify_center()
                .gap_2()
                .pt_2();
            for (idx, (label, prompt)) in starters.iter().enumerate() {
                let p_str = (*prompt).to_string();
                chips = chips.child(
                    div()
                        .id(("starter-chip", idx))
                        .px_3p5()
                        .py_2()
                        .rounded_full()
                        .bg(c(t.surface))
                        .hover(|s| s.bg(hover_bg(t)))
                        .border_1()
                        .border_color(c(t.line))
                        .text_size(px(13.0))
                        .text_color(c(t.text_2))
                        .cursor_pointer()
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.submit_chat_prompt(p_str.clone(), cx);
                        }))
                        .child(*label),
                );
            }

            return div()
                .flex_1()
                .min_w(px(0.0))
                .h_full()
                .bg(c(t.canvas))
                .px_6()
                .pb_12()
                .flex()
                .flex_col()
                .items_center()
                .justify_center()
                .gap_5()
                .children(error_bar)
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_3()
                        .child(icon(Icon::Spark, 28.0, t.accent))
                        .child(
                            div()
                                .text_size(px(30.0))
                                .line_height(px(36.0))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(c(t.text))
                                .child("How can GoodVibes help?"),
                        ),
                )
                .child(composer_box)
                .child(chips);
        }

        // Active thread messages
        let mut msg_list = div()
            .flex()
            .flex_col()
            .gap(px(dm.msg_gap))
            .w_full();
        let total_msgs = self.state.messages.len();
        for (msg_idx, msg) in self.state.messages.iter().enumerate() {
            match msg.role {
                ChatRole::User => {
                    let copy_id = format!("usr-copy-{msg_idx}");
                    let is_copied =
                        self.state.copied_feedback_id.as_deref() == Some(copy_id.as_str());
                    let copy_text = msg.content.clone();
                    let copy_key = copy_id.clone();
                    let resend_text = msg.content.clone();

                    msg_list = msg_list.child(
                        div()
                            .w_full()
                            .flex()
                            .flex_col()
                            .items_end()
                            .gap_1()
                            .child(
                                div()
                                    .max_w(px(520.0))
                                    .px(px(dm.bubble_px))
                                    .py(px(dm.bubble_py))
                                    .rounded(px(12.0))
                                    .bg(c(t.surface_2))
                                    .text_size(px(15.0))
                                    .line_height(px(24.0))
                                    .text_color(c(t.text))
                                    .child(msg.content.clone()),
                            )
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap_1()
                                    .child(
                                        div()
                                            .id(gpui::SharedString::from(copy_id))
                                            .px_1p5()
                                            .py_0p5()
                                            .rounded(px(6.0))
                                            .hover(|s| s.bg(hover_bg(t)))
                                            .flex()
                                            .items_center()
                                            .gap_1()
                                            .text_size(px(11.5))
                                            .text_color(c(if is_copied { t.ok } else { t.text_3 }))
                                            .cursor_pointer()
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                cx.stop_propagation();
                                                cx.write_to_clipboard(ClipboardItem::new_string(
                                                    copy_text.clone(),
                                                ));
                                                this.state.copied_feedback_id =
                                                    Some(copy_key.clone());
                                                this.state.status_notice =
                                                    Some("Message copied".into());
                                                cx.notify();
                                            }))
                                            .child(icon(
                                                if is_copied { Icon::Check } else { Icon::Copy },
                                                12.0,
                                                if is_copied { t.ok } else { t.text_3 },
                                            )),
                                    )
                                    .when(
                                        !self.state.is_turn_in_flight
                                            && !msg.id.starts_with("local-")
                                            && !msg.id.is_empty(),
                                        |el| {
                                            let edit_id = msg.id.clone();
                                            let edit_content = msg.content.clone();
                                            el.child(
                                                div()
                                                    .id(("usr-edit", msg_idx))
                                                    .px_1p5()
                                                    .py_0p5()
                                                    .rounded(px(6.0))
                                                    .hover(|s| s.bg(hover_bg(t)))
                                                    .flex()
                                                    .items_center()
                                                    .cursor_pointer()
                                                    .on_click(cx.listener(
                                                        move |this, _, window, cx| {
                                                            cx.stop_propagation();
                                                            this.state.editing_queued_id = None;
                                                            this.state.editing_message_id =
                                                                Some(edit_id.clone());
                                                            this.composer_buf
                                                                .set(edit_content.clone());
                                                            this.active_input =
                                                                ActiveInput::Composer;
                                                            window.focus(&this.focus_handle, cx);
                                                            cx.notify();
                                                        },
                                                    ))
                                                    .child(icon(Icon::Pencil, 12.0, t.text_3)),
                                            )
                                        },
                                    )
                                    .when(!self.state.is_turn_in_flight, |el| {
                                        el.child(
                                            div()
                                                .id(("usr-resend", msg_idx))
                                                .px_1p5()
                                                .py_0p5()
                                                .rounded(px(6.0))
                                                .hover(|s| s.bg(hover_bg(t)))
                                                .flex()
                                                .items_center()
                                                .gap_1()
                                                .text_size(px(11.5))
                                                .text_color(c(t.text_3))
                                                .cursor_pointer()
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    cx.stop_propagation();
                                                    this.send_new_chat_prompt(
                                                        resend_text.clone(),
                                                        cx,
                                                    );
                                                }))
                                                .child(icon(Icon::RotateCcw, 12.0, t.text_3)),
                                        )
                                    }),
                            ),
                    );
                }
                ChatRole::System => {
                    msg_list = msg_list.child(
                        div()
                            .w_full()
                            .px_3p5()
                            .py_2p5()
                            .rounded(px(10.0))
                            .bg(c(t.surface))
                            .border_1()
                            .border_color(c(t.line))
                            .text_size(px(13.0))
                            .line_height(px(20.0))
                            .text_color(c(t.text_2))
                            .child(msg.content.clone()),
                    );
                }
                ChatRole::Assistant => {
                    let copy_msg_id = format!("msg-copy-{msg_idx}");
                    let is_copied =
                        self.state.copied_feedback_id.as_deref() == Some(copy_msg_id.as_str());
                    let copy_msg_text = msg.content.clone();
                    let copy_msg_key = copy_msg_id.clone();
                    let can_retry =
                        !self.state.is_turn_in_flight && self.state.active_session_id.is_some();
                    let retry_sid = self.state.active_session_id.clone();
                    let retry_mid = if msg.id.starts_with("local-") || msg.id.is_empty() {
                        None
                    } else {
                        Some(msg.id.clone())
                    };
                    let is_last_assistant = msg_idx + 1 == total_msgs;
                    let scope = format!("m{msg_idx}");
                    let md_el = render_markdown_content(
                        &msg.content,
                        &scope,
                        self.state.copied_feedback_id.as_deref(),
                        self.state.show_code_line_numbers,
                        t,
                        cx,
                    );

                    // Persistent collapsible tool summary on the last completed assistant turn
                    let tool_summary_el = if is_last_assistant
                        && !self.state.is_turn_in_flight
                        && !self.state.completed_tool_activities.is_empty()
                    {
                        let count = self.state.completed_tool_activities.len();
                        let expanded = self.state.tool_activity_expanded;
                        let mut box_el = div().flex().flex_col().gap_1().pb_1().child(
                            div()
                                .id("completed-tools-toggle")
                                .px_2()
                                .py_1()
                                .rounded(px(7.0))
                                .hover(|s| s.bg(hover_bg(t)))
                                .flex()
                                .items_center()
                                .gap_1p5()
                                .text_size(px(12.5))
                                .text_color(c(t.text_3))
                                .cursor_pointer()
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.state.tool_activity_expanded =
                                        !this.state.tool_activity_expanded;
                                    cx.notify();
                                }))
                                .child(icon(
                                    if expanded {
                                        Icon::ChevronDown
                                    } else {
                                        Icon::ChevronRight
                                    },
                                    13.0,
                                    t.text_3,
                                ))
                                .child(format!(
                                    "Used {} tool{}",
                                    count,
                                    if count == 1 { "" } else { "s" }
                                )),
                        );
                        if expanded {
                            let mut rows = div()
                                .pl_3()
                                .border_l_2()
                                .border_color(c(t.line))
                                .flex()
                                .flex_col()
                                .gap_1();
                            for act in &self.state.completed_tool_activities {
                                let col = match act.status.as_str() {
                                    "done" => t.ok,
                                    "error" => t.bad,
                                    _ => t.text_3,
                                };
                                rows = rows.child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .gap_2()
                                        .text_size(px(12.0))
                                        .child(status_dot(col, 5.5))
                                        .child(
                                            div()
                                                .font_family("monospace")
                                                .text_color(c(t.text_2))
                                                .child(act.tool_name.clone()),
                                        )
                                        .when_some(act.detail.clone(), |el, d| {
                                            el.child(
                                                div()
                                                    .text_color(c(t.text_3))
                                                    .child(truncate_chars(&d, 56)),
                                            )
                                        }),
                                );
                            }
                            box_el = box_el.child(rows);
                        }
                        Some(box_el)
                    } else {
                        None
                    };

                    msg_list = msg_list.child(
                        div()
                            .w_full()
                            .flex()
                            .items_start()
                            .gap_3()
                            .child(div().pt_1().child(icon(Icon::Spark, 16.0, t.accent)))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w(px(0.0))
                                    .flex()
                                    .flex_col()
                                    .gap_1p5()
                                    .children(tool_summary_el)
                                    .child(md_el)
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .gap_1()
                                            .pt_0p5()
                                            .child(
                                                div()
                                                    .id(gpui::SharedString::from(copy_msg_id))
                                                    .w(px(26.0))
                                                    .h(px(26.0))
                                                    .rounded(px(6.0))
                                                    .hover(|s| s.bg(hover_bg(t)))
                                                    .flex()
                                                    .items_center()
                                                    .justify_center()
                                                    .cursor_pointer()
                                                    .on_click(cx.listener(move |this, _, _, cx| {
                                                        cx.stop_propagation();
                                                        cx.write_to_clipboard(
                                                            ClipboardItem::new_string(
                                                                copy_msg_text.clone(),
                                                            ),
                                                        );
                                                        this.state.copied_feedback_id =
                                                            Some(copy_msg_key.clone());
                                                        this.state.status_notice =
                                                            Some("Message copied".into());
                                                        cx.notify();
                                                    }))
                                                    .child(icon(
                                                        if is_copied {
                                                            Icon::Check
                                                        } else {
                                                            Icon::Copy
                                                        },
                                                        13.5,
                                                        if is_copied { t.ok } else { t.text_3 },
                                                    )),
                                            )
                                            .when(can_retry, |el| {
                                                let sid_clone = retry_sid.clone();
                                                let mid_clone = retry_mid.clone();
                                                el.child(
                                                    div()
                                                        .id(("retry-turn-btn", msg_idx))
                                                        .w(px(26.0))
                                                        .h(px(26.0))
                                                        .rounded(px(6.0))
                                                        .hover(|s| s.bg(hover_bg(t)))
                                                        .flex()
                                                        .items_center()
                                                        .justify_center()
                                                        .cursor_pointer()
                                                        .on_click(cx.listener(
                                                            move |this, _, _, cx| {
                                                                cx.stop_propagation();
                                                                if let Some(sid) = sid_clone.clone()
                                                                {
                                                                    this.state.is_turn_in_flight =
                                                                        true;
                                                                    this.state
                                                                        .streaming_assistant =
                                                                        Some(String::new());
                                                                    let _ = this.cmd_tx.send(
                                                                        DaemonCommand::RetryLastTurn {
                                                                            session_id: sid,
                                                                            message_id: mid_clone
                                                                                .clone(),
                                                                        },
                                                                    );
                                                                    cx.notify();
                                                                }
                                                            },
                                                        ))
                                                        .child(icon(Icon::RotateCcw, 13.5, t.text_3)),
                                                )
                                            }),
                                    ),
                            ),
                    );
                }
            }
        }

        // Live streaming row with calm transparent Stop pill + clean tool lines
        if self.state.is_turn_in_flight {
            let live_text = self
                .state
                .streaming_assistant
                .clone()
                .filter(|s| !s.is_empty());
            let live_md = live_text.as_deref().map(|content| {
                render_markdown_content(
                    content,
                    "stream",
                    self.state.copied_feedback_id.as_deref(),
                    self.state.show_code_line_numbers,
                    t,
                    cx,
                )
            });
            let mut tool_rows = div()
                .pl_3()
                .border_l_2()
                .border_color(c(t.line_strong))
                .flex()
                .flex_col()
                .gap_1();
            for act in &self.state.live_tool_activities {
                let col = match act.status.as_str() {
                    "done" => t.ok,
                    "error" => t.bad,
                    _ => t.accent,
                };
                tool_rows = tool_rows.child(
                    div()
                        .flex()
                        .items_center()
                        .gap_2()
                        .text_size(px(12.5))
                        .child(status_dot(col, 6.0))
                        .child(
                            div()
                                .font_family("monospace")
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(c(t.text_2))
                                .child(act.tool_name.clone()),
                        )
                        .when_some(act.detail.clone(), |el, det| {
                            el.child(
                                div()
                                    .flex_1()
                                    .min_w(px(0.0))
                                    .text_color(c(t.text_3))
                                    .child(truncate_chars(&det, 64)),
                            )
                        }),
                );
            }
            let stop_sid = self.state.active_session_id.clone();
            msg_list = msg_list.child(
                div()
                    .w_full()
                    .flex()
                    .items_start()
                    .gap_3()
                    .child(div().pt_1().child(icon(Icon::Spark, 16.0, t.accent)))
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .flex()
                            .flex_col()
                            .gap_2()
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap_3()
                                    .child(
                                        div()
                                            .text_size(px(13.5))
                                            .text_color(c(t.text_2))
                                            .child(format!(
                                                "Working via {}…",
                                                self.state.effective_chat_harness().display_name()
                                            )),
                                    )
                                    .child(
                                        div()
                                            .id("inline-stop-turn")
                                            .px_2p5()
                                            .py_1()
                                            .rounded_full()
                                            .hover(|s| s.bg(hover_bg(t)))
                                            .border_1()
                                            .border_color(c(t.line_strong))
                                            .flex()
                                            .items_center()
                                            .gap_1p5()
                                            .text_size(px(12.0))
                                            .text_color(c(t.text))
                                            .cursor_pointer()
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                cx.stop_propagation();
                                                if let Some(sid) = stop_sid.clone() {
                                                    let _ = this.cmd_tx.send(
                                                        DaemonCommand::CancelTurn {
                                                            session_id: sid,
                                                        },
                                                    );
                                                    this.state.status_notice =
                                                        Some("Stopping turn…".into());
                                                } else {
                                                    this.state.is_turn_in_flight = false;
                                                    this.state.active_turn_id = None;
                                                }
                                                cx.notify();
                                            }))
                                            .child(icon(Icon::Square, 10.0, t.text_2))
                                            .child("Stop")
                                            .child(kbd_chip("Esc", t)),
                                    ),
                            )
                            .when(!self.state.live_tool_activities.is_empty(), |el| {
                                el.child(tool_rows)
                            })
                            .children(live_md),
                    ),
            );
        }

        // Interactive Queued Messages panel (shows each queued item with Remove button)
        let queued_strip = if !self.state.queued_messages.is_empty() {
            let sid_opt = self.state.active_session_id.clone();
            let mut q_rows = div().flex().flex_col().gap_1();
            for (qidx, item) in self.state.queued_messages.iter().enumerate() {
                let qid = item.id.clone();
                let is_optimistic = qid.starts_with("local-queued-");
                let sid_del = if is_optimistic { None } else { sid_opt.clone() };
                let preview = if item.body.trim().is_empty() {
                    "Queued follow-up".to_string()
                } else {
                    item.body.clone()
                };
                q_rows = q_rows.child(
                    div()
                        .px_2p5()
                        .py_1p5()
                        .rounded(px(8.0))
                        .bg(c(t.surface_2))
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap_2()
                        .child(
                            div()
                                .flex_1()
                                .min_w(px(0.0))
                                .text_size(px(12.5))
                                .text_color(c(t.text_2))
                                .child(truncate_chars(&preview, 110)),
                        )
                        .when(is_optimistic, |el| {
                            el.child(
                                div()
                                    .text_size(px(11.0))
                                    .text_color(c(t.text_3))
                                    .child("Queuing…"),
                            )
                        })
                        .when_some(sid_del, |el, sid| {
                            let qid_edit = qid.clone();
                            let edit_body = preview.clone();
                            el.child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap_1()
                                    .child(
                                        div()
                                            .id(("edit-queued", qidx))
                                            .w(px(22.0))
                                            .h(px(22.0))
                                            .rounded(px(5.0))
                                            .hover(|s| s.bg(hover_bg(t)))
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .cursor_pointer()
                                            .on_click(cx.listener(move |this, _, window, cx| {
                                                cx.stop_propagation();
                                                this.state.editing_message_id = None;
                                                this.state.editing_queued_id =
                                                    Some(qid_edit.clone());
                                                this.composer_buf.set(edit_body.clone());
                                                this.active_input = ActiveInput::Composer;
                                                window.focus(&this.focus_handle, cx);
                                                cx.notify();
                                            }))
                                            .child(icon(Icon::Pencil, 11.5, t.text_3)),
                                    )
                                    .child(
                                        div()
                                            .id(("drop-queued", qidx))
                                            .w(px(22.0))
                                            .h(px(22.0))
                                            .rounded(px(5.0))
                                            .hover(|s| s.bg(c(t.bad_soft)))
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .cursor_pointer()
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                cx.stop_propagation();
                                                let _ = this.cmd_tx.send(
                                                    DaemonCommand::DeleteQueuedMessage {
                                                        session_id: sid.clone(),
                                                        queued_id: qid.clone(),
                                                    },
                                                );
                                                cx.notify();
                                            }))
                                            .child(icon(Icon::X, 12.0, t.text_3)),
                                    ),
                            )
                        }),
                );
            }
            Some(
                div()
                    .w_full()
                    .p_3()
                    .rounded(px(12.0))
                    .bg(c(t.surface))
                    .border_1()
                    .border_color(c(t.line))
                    .flex()
                    .flex_col()
                    .gap_2()
                    .child(
                        div()
                            .text_size(px(12.0))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(c(t.text_3))
                            .child(format!(
                                "Queued follow-ups ({})",
                                self.state.queued_messages.len()
                            )),
                    )
                    .child(q_rows),
            )
        } else {
            None
        };

        // Upgraded inline AskCard: severity accent, Remember-Tier picker, Deny-with-Reason, multi-ask link
        let inline_ask = self.state.approvals.first().map(|item| {
            let id_once = item.id.clone();
            let id_always = item.id.clone();
            let id_deny = item.id.clone();
            let id_deny_toggle = item.id.clone();
            let id_deny_submit = item.id.clone();
            let rev = item.revision;
            let total_asks = self.state.approvals.len();
            let risk = item
                .risk_level
                .as_deref()
                .or_else(|| {
                    item.request
                        .as_ref()
                        .and_then(|r| r.analysis.as_ref().and_then(|a| a.risk_level.as_deref()))
                })
                .unwrap_or("medium");
            let is_high_risk = matches!(risk, "high" | "critical" | "destructive");
            let accent_col = if is_high_risk { t.bad } else { t.warn };
            let details_text = item
                .details
                .as_ref()
                .and_then(|v| serde_json::to_string_pretty(v).ok());
            let is_denying_this =
                self.state.denying_approval_id.as_deref() == Some(item.id.as_str());

            // Extract remember tiers from request.remember_options or offer standard tiers
            let tiers: Vec<(String, String)> = item
                .request
                .as_ref()
                .and_then(|r| r.remember_options.as_ref())
                .map(|opts| {
                    opts.iter()
                        .filter_map(|v| {
                            let tier = v
                                .get("tier")
                                .or_else(|| v.get("id"))
                                .and_then(serde_json::Value::as_str)?
                                .to_string();
                            let label = v
                                .get("label")
                                .and_then(serde_json::Value::as_str)
                                .unwrap_or(&tier)
                                .to_string();
                            Some((tier, label))
                        })
                        .collect()
                })
                .filter(|v: &Vec<(String, String)>| !v.is_empty())
                .unwrap_or_else(|| {
                    vec![
                        ("session".into(), "This session".into()),
                        ("exact".into(), "Exact action".into()),
                        ("tool".into(), "This tool".into()),
                    ]
                });
            let active_tier = self
                .state
                .selected_remember_tier
                .clone()
                .unwrap_or_else(|| tiers[0].0.clone());

            let mut tier_chips = div().flex().flex_wrap().items_center().gap_1();
            for (tidx, (tier_val, tier_label)) in tiers.iter().enumerate() {
                let selected = active_tier == *tier_val;
                let tv = tier_val.clone();
                tier_chips = tier_chips.child(
                    div()
                        .id(("ask-tier", tidx))
                        .px_2()
                        .py_0p5()
                        .rounded(px(6.0))
                        .bg(c(if selected { t.surface_2 } else { t.surface }))
                        .border_1()
                        .border_color(c(if selected { t.line_strong } else { t.line }))
                        .text_size(px(11.5))
                        .text_color(c(if selected { t.text } else { t.text_3 }))
                        .cursor_pointer()
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.state.selected_remember_tier = Some(tv.clone());
                            cx.notify();
                        }))
                        .child(tier_label.clone()),
                );
            }

            let tier_for_approve = active_tier.clone();
            let mut card = div()
                .w_full()
                .p_4()
                .rounded(px(14.0))
                .bg(c(t.surface))
                .border_1()
                .border_color(c(accent_col))
                .flex()
                .flex_col()
                .gap_3()
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap_2()
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap_2()
                                .child(icon(
                                    if is_high_risk {
                                        Icon::AlertTriangle
                                    } else {
                                        Icon::ShieldAlert
                                    },
                                    16.0,
                                    accent_col,
                                ))
                                .child(
                                    div()
                                        .text_size(px(14.5))
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(c(t.text))
                                        .child(format!("Allow {}?", item.tool_name())),
                                ),
                        )
                        .when(total_asks > 1, |el| {
                            el.child(
                                div()
                                    .id("inline-asks-more")
                                    .px_2()
                                    .py_0p5()
                                    .rounded_full()
                                    .bg(c(t.warn_soft))
                                    .text_size(px(11.5))
                                    .text_color(c(t.warn))
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.toggle_panel(RightPanel::Approvals, cx);
                                    }))
                                    .child(format!("1 of {total_asks} asks")),
                            )
                        }),
                )
                .child(
                    div()
                        .px_3()
                        .py_2()
                        .rounded(px(8.0))
                        .bg(c(t.code))
                        .font_family("monospace")
                        .text_size(px(12.5))
                        .line_height(px(19.0))
                        .text_color(c(t.text_2))
                        .child(item.display_summary()),
                )
                .child(
                    div()
                        .flex()
                        .flex_wrap()
                        .items_center()
                        .gap_2()
                        .child(
                            div()
                                .id("inline-approve-once")
                                .px_3()
                                .py_1p5()
                                .rounded(px(8.0))
                                .bg(c(t.primary_bg))
                                .hover(|s| s.opacity(0.9))
                                .text_size(px(13.0))
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(c(t.primary_fg))
                                .cursor_pointer()
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.state.denying_approval_id = None;
                                    if this.active_input == ActiveInput::DenyReason {
                                        this.active_input = ActiveInput::Composer;
                                    }
                                    let _ = this.cmd_tx.send(DaemonCommand::ApproveItem {
                                        id: id_once.clone(),
                                        expected_revision: rev,
                                        remember: false,
                                        remember_tier: None,
                                    });
                                    cx.notify();
                                }))
                                .child("Yes, once"),
                        )
                        .child(
                            div()
                                .id("inline-approve-always")
                                .px_3()
                                .py_1p5()
                                .rounded(px(8.0))
                                .bg(c(t.surface_2))
                                .hover(|s| s.bg(hover_bg(t)))
                                .text_size(px(13.0))
                                .text_color(c(t.text))
                                .cursor_pointer()
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.state.denying_approval_id = None;
                                    if this.active_input == ActiveInput::DenyReason {
                                        this.active_input = ActiveInput::Composer;
                                    }
                                    let _ = this.cmd_tx.send(DaemonCommand::ApproveItem {
                                        id: id_always.clone(),
                                        expected_revision: rev,
                                        remember: true,
                                        remember_tier: Some(tier_for_approve.clone()),
                                    });
                                    cx.notify();
                                }))
                                .child("Yes, remember"),
                        )
                        .child(
                            div()
                                .id("inline-deny")
                                .px_3()
                                .py_1p5()
                                .rounded(px(8.0))
                                .bg(c(t.surface_2))
                                .hover(|s| s.bg(c(t.bad_soft)))
                                .text_size(px(13.0))
                                .text_color(c(t.text))
                                .cursor_pointer()
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.state.denying_approval_id = None;
                                    if this.active_input == ActiveInput::DenyReason {
                                        this.active_input = ActiveInput::Composer;
                                    }
                                    let _ = this.cmd_tx.send(DaemonCommand::DenyItem {
                                        id: id_deny.clone(),
                                        expected_revision: rev,
                                        reason: None,
                                    });
                                    cx.notify();
                                }))
                                .child("No"),
                        )
                        .child(
                            div()
                                .id("inline-deny-reason-toggle")
                                .px_2()
                                .py_1p5()
                                .rounded(px(8.0))
                                .hover(|s| s.bg(hover_bg(t)))
                                .text_size(px(12.0))
                                .text_color(c(t.text_3))
                                .cursor_pointer()
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    if this.state.denying_approval_id.as_deref()
                                        == Some(id_deny_toggle.as_str())
                                    {
                                        this.state.denying_approval_id = None;
                                        this.active_input = ActiveInput::Composer;
                                    } else {
                                        this.state.denying_approval_id =
                                            Some(id_deny_toggle.clone());
                                        this.deny_reason_buf.clear();
                                        this.active_input = ActiveInput::DenyReason;
                                        window.focus(&this.focus_handle, cx);
                                    }
                                    cx.notify();
                                }))
                                .child("No with reason…"),
                        ),
                )
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap_2()
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap_1p5()
                                .child(
                                    div()
                                        .text_size(px(11.5))
                                        .text_color(c(t.text_3))
                                        .child("Remember scope:"),
                                )
                                .child(tier_chips),
                        )
                        .child(
                            div()
                                .id("inline-ask-details-toggle")
                                .text_size(px(12.0))
                                .text_color(c(t.text_3))
                                .cursor_pointer()
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.state.ask_details_expanded =
                                        !this.state.ask_details_expanded;
                                    cx.notify();
                                }))
                                .child(if self.state.ask_details_expanded {
                                    "Hide details"
                                } else {
                                    "Details"
                                }),
                        ),
                );

            if is_denying_this {
                let (reason_display, reason_ph) = self.deny_reason_buf.display_with_caret(
                    "Reason for declining (sent back to the agent)…",
                    self.active_input == ActiveInput::DenyReason,
                );
                card = card.child(
                    div()
                        .flex()
                        .items_center()
                        .gap_2()
                        .child(
                            div()
                                .id("inline-deny-reason-input")
                                .flex_1()
                                .min_w(px(0.0))
                                .overflow_hidden()
                                .whitespace_nowrap()
                                .px_3()
                                .py_1p5()
                                .rounded(px(8.0))
                                .bg(c(t.code))
                                .border_1()
                                .border_color(c(t.bad))
                                .text_size(px(12.5))
                                .text_color(c(if reason_ph { t.text_3 } else { t.text }))
                                .cursor_text()
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.active_input = ActiveInput::DenyReason;
                                    window.focus(&this.focus_handle, cx);
                                    cx.notify();
                                }))
                                .child(reason_display),
                        )
                        .child(
                            div()
                                .id("inline-deny-reason-send")
                                .px_3()
                                .py_1p5()
                                .rounded(px(8.0))
                                .bg(c(t.bad_soft))
                                .border_1()
                                .border_color(c(t.bad))
                                .text_size(px(12.5))
                                .text_color(c(t.bad))
                                .cursor_pointer()
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    let reason =
                                        std::mem::take(&mut this.deny_reason_buf.value);
                                    this.deny_reason_buf.cursor = 0;
                                    this.state.denying_approval_id = None;
                                    this.active_input = ActiveInput::Composer;
                                    let trimmed = reason.trim().to_string();
                                    let _ = this.cmd_tx.send(DaemonCommand::DenyItem {
                                        id: id_deny_submit.clone(),
                                        expected_revision: rev,
                                        reason: if trimmed.is_empty() {
                                            None
                                        } else {
                                            Some(trimmed)
                                        },
                                    });
                                    cx.notify();
                                }))
                                .child("Decline"),
                        ),
                );
            }

            if self.state.ask_details_expanded
                && let Some(raw) = details_text
            {
                card = card.child(
                    div()
                        .p_2p5()
                        .rounded(px(8.0))
                        .bg(c(t.code))
                        .font_family("monospace")
                        .text_size(px(11.5))
                        .line_height(px(18.0))
                        .text_color(c(t.text_3))
                        .child(raw),
                );
            }
            card
        });

        // Full-width scrollable transcript container with centered 720px reading column inside
        div()
            .flex_1()
            .min_w(px(0.0))
            .h_full()
            .bg(c(t.canvas))
            .flex()
            .flex_col()
            .items_center()
            .child(
                div()
                    .id("chat-scroll-pane")
                    .track_scroll(&self.chat_scroll)
                    .w_full()
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scroll()
                    .px_6()
                    .pt_5()
                    .pb_5()
                    .flex()
                    .flex_col()
                    .items_center()
                    .child(
                        div()
                            .w_full()
                            .max_w(px(layout::READING_COLUMN_MAX_WIDTH_PX))
                            .flex()
                            .flex_col()
                            .gap_4()
                            .children(error_bar)
                            .child(msg_list)
                            .children(inline_ask),
                    ),
            )
            .when_some(queued_strip, |el, strip| {
                el.child(
                    div()
                        .w_full()
                        .flex_none()
                        .px_6()
                        .pb_2()
                        .flex()
                        .justify_center()
                        .child(
                            div()
                                .w_full()
                                .max_w(px(layout::READING_COLUMN_MAX_WIDTH_PX))
                                .child(strip),
                        ),
                )
            })
            .child(
                div()
                    .w_full()
                    .flex_none()
                    .px_6()
                    .pb_5()
                    .pt_1()
                    .flex()
                    .justify_center()
                    .child(composer_box),
            )
    }

    fn render_composer_box(
        &self,
        t: ThemeTokens,
        hero_mode: bool,
        cx: &mut Context<Self>,
    ) -> Div {
        let (composer_text, is_placeholder) = self.composer_buf.display_with_caret(
            "Reply to GoodVibes",
            self.active_input == ActiveInput::Composer,
        );
        let has_draft =
            !self.composer_buf.value.trim().is_empty() || !self.state.pending_attachments.is_empty();
        let active_harness = self.state.effective_chat_harness();
        let non_native_harness = active_harness != HarnessSelectionId::Native;
        let harness_label = match active_harness {
            HarnessSelectionId::Native => "Native",
            HarnessSelectionId::ClaudeCode => "Claude",
            HarnessSelectionId::Codex => "Codex",
            HarnessSelectionId::Antigravity => "Antigravity",
            HarnessSelectionId::Muse => "Muse",
            HarnessSelectionId::OpenCode => "OpenCode",
            HarnessSelectionId::Acp => "ACP",
        };
        let model_base = self
            .state
            .current_model
            .as_deref()
            .and_then(|s| s.split(':').next_back())
            .unwrap_or("Model");
        let model_label = match self.state.current_model_effort.as_deref() {
            Some(eff) if !eff.is_empty() => format!("{model_base} · {eff}"),
            _ => model_base.to_string(),
        };

        // Floating Slash Command Popover (zero layout shift, positioned dynamically above card)
        let show_slash = self.active_input == ActiveInput::Composer
            && self.state.editing_message_id.is_none()
            && self.state.editing_queued_id.is_none();
        let slash_matches = if show_slash {
            matching_slash_commands(&self.composer_buf.value)
        } else {
            Vec::new()
        };
        let slash_floating = if !slash_matches.is_empty() {
            let sel = self
                .state
                .slash_selected_idx
                .min(slash_matches.len().saturating_sub(1));
            let mut list = div()
                .id("slash-floating-menu")
                .absolute()
                .left_0()
                .right_0()
                .bottom(px(8.0))
                .max_h(px(300.0))
                .overflow_y_scroll()
                .p_2()
                .rounded(px(12.0))
                .bg(c(t.glass_solid))
                .border_1()
                .border_color(c(t.line_strong))
                .shadow(popover_shadow())
                .occlude()
                .flex()
                .flex_col()
                .gap(px(2.0))
                .on_click(cx.listener(|_, _, _, cx| {
                    cx.stop_propagation();
                }))
                .child(
                    div()
                        .px_2p5()
                        .py_1()
                        .flex()
                        .items_center()
                        .justify_between()
                        .child(
                            div()
                                .text_size(px(11.5))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(c(t.text_3))
                                .child("Commands"),
                        )
                        .child(kbd_chip("↑↓ Tab ↵", t)),
                );
            for (idx, (cmd, desc)) in slash_matches.into_iter().enumerate() {
                let cmd_str = cmd.to_string();
                let is_sel = idx == sel;
                list = list.child(
                    div()
                        .id(("slash-item", idx))
                        .px_2p5()
                        .py_1p5()
                        .rounded(px(7.0))
                        .border_l_2()
                        .border_color(c(if is_sel { t.accent } else { t.glass_solid }))
                        .bg(c(if is_sel { t.surface_2 } else { t.glass_solid }))
                        .hover(|s| s.bg(hover_bg(t)))
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap_3()
                        .cursor_pointer()
                        .on_click(cx.listener(move |this, _, _, cx| {
                            cx.stop_propagation();
                            this.composer_buf.clear();
                            this.state.slash_selected_idx = 0;
                            this.submit_chat_prompt(cmd_str.clone(), cx);
                        }))
                        .child(
                            div()
                                .font_family("monospace")
                                .text_size(px(13.0))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(c(t.text))
                                .child(cmd),
                        )
                        .child(
                            div()
                                .text_size(px(12.0))
                                .text_color(c(t.text_3))
                                .child(desc),
                        ),
                );
            }
            Some(list)
        } else {
            None
        };

        // Pending attachment chips
        let att_row = if !self.state.pending_attachments.is_empty() {
            let mut row = div().flex().flex_wrap().items_center().gap_1p5();
            for (aidx, (aid, name)) in self.state.pending_attachments.iter().enumerate() {
                let aid_rem = aid.clone();
                row = row.child(
                    div()
                        .px_2()
                        .py_1()
                        .rounded(px(7.0))
                        .bg(c(t.surface_2))
                        .border_1()
                        .border_color(c(t.line))
                        .flex()
                        .items_center()
                        .gap_1p5()
                        .text_size(px(12.0))
                        .text_color(c(t.text_2))
                        .child(icon(Icon::Paperclip, 12.0, t.text_3))
                        .child(truncate_chars(name, 24))
                        .child(
                            div()
                                .id(("att-rm", aidx))
                                .cursor_pointer()
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    cx.stop_propagation();
                                    this.state
                                        .pending_attachments
                                        .retain(|(id, _)| id != &aid_rem);
                                    cx.notify();
                                }))
                                .child(icon(Icon::X, 11.5, t.text_3)),
                        ),
                );
            }
            Some(row)
        } else {
            None
        };

        let composer_focused = self.active_input == ActiveInput::Composer && has_draft;
        let max_w = if hero_mode {
            680.0
        } else {
            layout::READING_COLUMN_MAX_WIDTH_PX
        };

        let mut card = div()
            .w_full()
            .px_4()
            .pt_3()
            .pb_2p5()
            .rounded(px(18.0))
            .bg(c(t.surface))
            .border_color(c(if composer_focused {
                t.accent
            } else {
                t.line_strong
            }))
            .flex()
            .flex_col()
            .gap_2();
        card = if composer_focused {
            card.border_2()
        } else {
            card.border_1()
        };

        let edit_banner = if self.state.editing_message_id.is_some()
            || self.state.editing_queued_id.is_some()
        {
            let label = if self.state.editing_queued_id.is_some() {
                "Editing queued follow-up — press Enter to save"
            } else {
                "Editing message — press Enter to save"
            };
            Some(
                div()
                    .px_2p5()
                    .py_1()
                    .rounded(px(8.0))
                    .bg(c(t.accent_soft))
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .child(
                        div()
                            .text_size(px(12.0))
                            .text_color(c(t.accent))
                            .child(label),
                    )
                    .child(
                        div()
                            .id("cancel-composer-edit")
                            .px_1p5()
                            .py_0p5()
                            .rounded(px(5.0))
                            .hover(|s| s.bg(hover_bg(t)))
                            .text_size(px(11.5))
                            .text_color(c(t.text_2))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                cx.stop_propagation();
                                this.state.editing_message_id = None;
                                this.state.editing_queued_id = None;
                                this.composer_buf.clear();
                                cx.notify();
                            }))
                            .child("Cancel"),
                    ),
            )
        } else {
            None
        };

        card = card
            .children(edit_banner)
            .children(att_row)
            .child(
                div()
                    .id("composer-input")
                    .min_h(px(if hero_mode { 52.0 } else { 42.0 }))
                    .max_h(px(180.0))
                    .overflow_y_scroll()
                    .w_full()
                    .px_0p5()
                    .py_1()
                    .text_size(px(15.0))
                    .line_height(px(23.0))
                    .text_color(c(if is_placeholder { t.text_3 } else { t.text }))
                    .cursor_text()
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.state.close_all_popovers();
                        this.active_input = ActiveInput::Composer;
                        window.focus(&this.focus_handle, cx);
                        cx.notify();
                    }))
                    .child(composer_text),
            )
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .flex_none()
                            .child(
                                div()
                                    .id("composer-plus-btn")
                                    .w(px(32.0))
                                    .h(px(32.0))
                                    .rounded_full()
                                    .bg(c(if self.state.composer_plus_open {
                                        t.surface_2
                                    } else {
                                        t.surface
                                    }))
                                    .hover(|s| s.bg(hover_bg(t)))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        let next = !this.state.composer_plus_open;
                                        this.state.close_all_popovers();
                                        this.state.composer_plus_open = next;
                                        cx.notify();
                                    }))
                                    .child(icon(Icon::Plus, 17.0, t.text_2)),
                            )
                            .when_some(self.state.context_usage_label.clone(), |el, ctx_lbl| {
                                let high = self.state.context_usage_pct.is_some_and(|p| p >= 80.0);
                                el.child(
                                    div()
                                        .px_2()
                                        .py_0p5()
                                        .rounded_full()
                                        .bg(c(if high { t.warn_soft } else { t.surface_2 }))
                                        .font_family("monospace")
                                        .text_size(px(11.0))
                                        .text_color(c(if high { t.warn } else { t.text_3 }))
                                        .child(ctx_lbl),
                                )
                            }),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_wrap()
                            .items_center()
                            .justify_end()
                            .gap_1p5()
                            .min_w(px(0.0))
                            // Harness selector button (tints icon accent when non-native)
                            .child(
                                div()
                                    .id("composer-harness-btn")
                                    .h(px(30.0))
                                    .px_2p5()
                                    .rounded(px(8.0))
                                    .bg(c(if self.state.harness_picker_open {
                                        t.surface_2
                                    } else {
                                        t.surface
                                    }))
                                    .hover(|s| s.bg(hover_bg(t)))
                                    .flex()
                                    .items_center()
                                    .gap_1p5()
                                    .text_size(px(12.5))
                                    .text_color(c(if non_native_harness {
                                        t.text
                                    } else {
                                        t.text_2
                                    }))
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        let next = !this.state.harness_picker_open;
                                        this.state.close_all_popovers();
                                        this.state.harness_picker_open = next;
                                        cx.notify();
                                    }))
                                    .child(icon(
                                        Icon::Terminal,
                                        13.5,
                                        if non_native_harness {
                                            t.accent
                                        } else {
                                            t.text_3
                                        },
                                    ))
                                    .child(harness_label)
                                    .child(icon(Icon::ChevronDown, 12.0, t.text_3)),
                            )
                            // Model + effort dropdown button
                            .child(
                                div()
                                    .id("composer-model-btn")
                                    .h(px(30.0))
                                    .px_2p5()
                                    .rounded(px(8.0))
                                    .bg(c(if self.state.model_picker_open {
                                        t.surface_2
                                    } else {
                                        t.surface
                                    }))
                                    .hover(|s| s.bg(hover_bg(t)))
                                    .flex()
                                    .items_center()
                                    .gap_1p5()
                                    .text_size(px(12.5))
                                    .text_color(c(t.text_2))
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        let next = !this.state.model_picker_open;
                                        this.state.close_all_popovers();
                                        this.state.model_picker_open = next;
                                        if next {
                                            this.state.model_picker_selected_idx = 0;
                                            this.model_search_buf.clear();
                                            this.active_input = ActiveInput::ModelSearch;
                                            window.focus(&this.focus_handle, cx);
                                        }
                                        cx.notify();
                                    }))
                                    .child(truncate_chars(&model_label, 18))
                                    .child(icon(Icon::ChevronDown, 12.0, t.text_3)),
                            )
                            // Steer now pill while streaming
                            .when(
                                self.state.is_turn_in_flight
                                    && has_draft
                                    && self.state.active_session_id.is_some(),
                                |el| {
                                    el.child(
                                        div()
                                            .id("composer-steer-btn")
                                            .h(px(32.0))
                                            .px_3()
                                            .flex_none()
                                            .rounded_full()
                                            .bg(c(t.surface_2))
                                            .hover(|s| s.bg(hover_bg(t)))
                                            .flex()
                                            .items_center()
                                            .gap_1()
                                            .whitespace_nowrap()
                                            .text_size(px(12.5))
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(c(t.text))
                                            .cursor_pointer()
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.steer_active_turn(cx);
                                            }))
                                            .child("Steer now"),
                                    )
                                },
                            )
                            // WebUI circular 32×32 ArrowUp Send button (or "Queue" pill while streaming)
                            .child(if self.state.is_turn_in_flight && has_draft {
                                div()
                                    .id("composer-send-btn")
                                    .h(px(32.0))
                                    .px_3()
                                    .flex_none()
                                    .rounded_full()
                                    .bg(c(t.primary_bg))
                                    .hover(|s| s.opacity(0.9))
                                    .flex()
                                    .items_center()
                                    .gap_1()
                                    .whitespace_nowrap()
                                    .text_size(px(12.5))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(c(t.primary_fg))
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        let prompt =
                                            std::mem::take(&mut this.composer_buf.value);
                                        this.composer_buf.cursor = 0;
                                        this.state.active_section = NavSection::Chat;
                                        this.submit_chat_prompt(prompt, cx);
                                    }))
                                    .child(icon(Icon::ArrowUp, 14.0, t.primary_fg))
                                    .child("Queue")
                            } else {
                                div()
                                    .id("composer-send-btn")
                                    .w(px(32.0))
                                    .h(px(32.0))
                                    .flex_none()
                                    .rounded_full()
                                    .bg(c(if has_draft {
                                        t.primary_bg
                                    } else {
                                        t.surface_2
                                    }))
                                    .hover(|s| s.opacity(0.9))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        let prompt =
                                            std::mem::take(&mut this.composer_buf.value);
                                        this.composer_buf.cursor = 0;
                                        this.state.active_section = NavSection::Chat;
                                        this.submit_chat_prompt(prompt, cx);
                                    }))
                                    .child(icon(
                                        Icon::ArrowUp,
                                        16.0,
                                        if has_draft { t.primary_fg } else { t.text_3 },
                                    ))
                            }),
                    ),
            );

        div()
            .w_full()
            .max_w(px(max_w))
            .flex_none()
            .flex()
            .flex_col()
            .child(
                div()
                    .relative()
                    .w_full()
                    .h(px(0.0))
                    .children(slash_floating),
            )
            .child(card)
    }
}
