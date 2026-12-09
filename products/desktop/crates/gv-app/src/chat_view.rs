//! WebUI-faithful Chat view matching `docs/assets/webui-overview.png`:
//! calm centered 740px reading column, crisp user bubbles, assistant Markdown
//! with live streaming & Stop bar, exact warm-amber inline `AskCard`, and a
//! single-surface rounded composer with compact Harness & Model dropdowns.

use gpui::prelude::FluentBuilder;
use gpui::{
    ClipboardItem, Context, Div, FontWeight, InteractiveElement, ParentElement,
    StatefulInteractiveElement, Styled, div, px,
};
use gv_protocol::ChatRole;
use gv_state::{DaemonConnectionState, NavSection};
use gv_theme::{ThemeTokens, glyphs, layout};

use crate::app_shell::truncate_chars;
use crate::daemon_worker::DaemonCommand;
use crate::views::{c, hover_bg, render_markdown_content};
use crate::{ActiveInput, GoodVibesDesktop};

impl GoodVibesDesktop {
    pub(crate) fn render_chat_column(&self, t: ThemeTokens, cx: &mut Context<Self>) -> Div {
        let mut msg_list = div().flex().flex_col().gap_5().w_full();

        if self.state.messages.is_empty() && !self.state.is_turn_in_flight {
            // Calm, centered WebUI welcome state with 3 subtle clickable starters
            let starters = [
                ("Inspect working tree", "Review my current git diff and flag any risks."),
                ("Check active fleet", "Summarize running agents, contracts, and pending approvals."),
                ("Explore this codebase", "Map out the architecture of the active project."),
            ];
            let mut chips = div().flex().flex_wrap().justify_center().gap_2().pt_2();
            for (idx, (label, prompt)) in starters.iter().enumerate() {
                let p_str = (*prompt).to_string();
                chips = chips.child(
                    div()
                        .id(("starter-chip", idx))
                        .px_3()
                        .py_2()
                        .rounded(px(10.0))
                        .bg(c(t.surface))
                        .hover(|s| s.bg(hover_bg(t)))
                        .border_1()
                        .border_color(c(t.line))
                        .text_xs()
                        .text_color(c(t.text_2))
                        .cursor_pointer()
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.submit_chat_prompt(p_str.clone(), cx);
                        }))
                        .child(*label),
                );
            }
            msg_list = msg_list.child(
                div()
                    .w_full()
                    .pt_12()
                    .pb_6()
                    .flex()
                    .flex_col()
                    .items_center()
                    .gap_3()
                    .child(
                        div()
                            .text_2xl()
                            .text_color(c(t.accent))
                            .child(glyphs::SPARK),
                    )
                    .child(
                        div()
                            .text_xl()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(c(t.text))
                            .child("How can GoodVibes help?"),
                    )
                    .child(
                        div()
                            .text_sm()
                            .text_color(c(t.text_3))
                            .child("Chat, switch harnesses mid-thread, or supervise parallel agent fleets."),
                    )
                    .child(chips),
            );
        } else {
            let total_msgs = self.state.messages.len();
            for (msg_idx, msg) in self.state.messages.iter().enumerate() {
                match msg.role {
                    ChatRole::User => {
                        msg_list = msg_list.child(
                            div()
                                .w_full()
                                .flex()
                                .justify_end()
                                .child(
                                    div()
                                        .max_w(px(540.0))
                                        .px_4()
                                        .py_3()
                                        .rounded(px(14.0))
                                        .bg(c(t.surface_2))
                                        .text_sm()
                                        .text_color(c(t.text))
                                        .child(msg.content.clone()),
                                ),
                        );
                    }
                    ChatRole::Assistant | ChatRole::System => {
                        let harness_tag = msg
                            .harness
                            .map(|h| format!(" · {}", h.display_name()))
                            .unwrap_or_default();
                        let copy_msg_id = format!("msg-copy-{msg_idx}");
                        let is_copied =
                            self.state.copied_feedback_id.as_deref() == Some(copy_msg_id.as_str());
                        let copy_msg_text = msg.content.clone();
                        let copy_msg_key = copy_msg_id.clone();
                        let is_last_assistant = msg_idx + 1 == total_msgs
                            && msg.role == ChatRole::Assistant
                            && !self.state.is_turn_in_flight
                            && self.state.active_session_id.is_some();
                        let retry_sid = self.state.active_session_id.clone();
                        let scope = format!("m{msg_idx}");
                        let md_el = render_markdown_content(
                            &msg.content,
                            &scope,
                            self.state.copied_feedback_id.as_deref(),
                            t,
                            cx,
                        );
                        msg_list = msg_list.child(
                            div()
                                .w_full()
                                .flex()
                                .items_start()
                                .gap_3()
                                .child(
                                    div()
                                        .pt_0p5()
                                        .text_base()
                                        .text_color(c(t.accent))
                                        .child(glyphs::SPARK),
                                )
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w(px(0.0))
                                        .flex()
                                        .flex_col()
                                        .gap_1p5()
                                        .when(!harness_tag.is_empty(), |el| {
                                            el.child(
                                                div()
                                                    .text_xs()
                                                    .text_color(c(t.text_3))
                                                    .child(format!("GoodVibes{harness_tag}")),
                                            )
                                        })
                                        .child(md_el)
                                        .child(
                                            div()
                                                .flex()
                                                .items_center()
                                                .gap_2()
                                                .pt_0p5()
                                                .child(
                                                    div()
                                                        .id(gpui::SharedString::from(copy_msg_id))
                                                        .px_2()
                                                        .py_0p5()
                                                        .rounded(px(6.0))
                                                        .bg(c(t.canvas))
                                                        .hover(|s| s.bg(hover_bg(t)))
                                                        .text_xs()
                                                        .text_color(c(if is_copied {
                                                            t.ok
                                                        } else {
                                                            t.text_3
                                                        }))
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
                                                        .child(if is_copied {
                                                            "Copied ✓"
                                                        } else {
                                                            "Copy"
                                                        }),
                                                )
                                                .when(is_last_assistant, |el| {
                                                    let sid_clone = retry_sid.clone();
                                                    el.child(
                                                        div()
                                                            .id("retry-last-turn-btn")
                                                            .px_2()
                                                            .py_0p5()
                                                            .rounded(px(6.0))
                                                            .bg(c(t.canvas))
                                                            .hover(|s| s.bg(hover_bg(t)))
                                                            .text_xs()
                                                            .text_color(c(t.text_3))
                                                            .cursor_pointer()
                                                            .on_click(cx.listener(
                                                                move |this, _, _, cx| {
                                                                    cx.stop_propagation();
                                                                    if let Some(sid) =
                                                                        sid_clone.clone()
                                                                    {
                                                                        this.state.is_turn_in_flight =
                                                                            true;
                                                                        this.state
                                                                            .streaming_assistant =
                                                                            Some(String::new());
                                                                        let _ = this.cmd_tx.send(
                                                                            DaemonCommand::RetryLastTurn {
                                                                                session_id: sid,
                                                                            },
                                                                        );
                                                                        cx.notify();
                                                                    }
                                                                },
                                                            ))
                                                            .child("↻ Retry"),
                                                    )
                                                }),
                                        ),
                                ),
                        );
                    }
                }
            }
        }

        // Live streaming turn row matching `webui-overview.png`: ✦ Running… [■ Stop Esc] + inline tool activity cards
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
                    t,
                    cx,
                )
            });
            let mut tool_rows = div().flex().flex_col().gap_1p5();
            for act in &self.state.live_tool_activities {
                let (glyph, col) = match act.status.as_str() {
                    "done" => ("✓", t.ok),
                    "error" => ("×", t.bad),
                    _ => (glyphs::ACTIVE, t.accent),
                };
                tool_rows = tool_rows.child(
                    div()
                        .px_3()
                        .py_1p5()
                        .rounded(px(8.0))
                        .bg(c(t.surface))
                        .border_1()
                        .border_color(c(t.line))
                        .flex()
                        .items_center()
                        .gap_2()
                        .text_xs()
                        .child(div().text_color(c(col)).child(glyph))
                        .child(
                            div()
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(c(t.text))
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
                    .child(
                        div()
                            .pt_0p5()
                            .text_base()
                            .text_color(c(t.accent))
                            .child(glyphs::SPARK),
                    )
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
                                            .text_sm()
                                            .text_color(c(t.text_2))
                                            .child(format!(
                                                "Running via {}…",
                                                self.state.effective_chat_harness().display_name()
                                            )),
                                    )
                                    .child(
                                        div()
                                            .id("inline-stop-turn")
                                            .px_2p5()
                                            .py_1()
                                            .rounded(px(8.0))
                                            .bg(c(t.surface))
                                            .hover(|s| s.bg(hover_bg(t)))
                                            .border_1()
                                            .border_color(c(t.line_strong))
                                            .flex()
                                            .items_center()
                                            .gap_2()
                                            .text_xs()
                                            .text_color(c(t.text))
                                            .cursor_pointer()
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                cx.stop_propagation();
                                                if let Some(sid) = stop_sid.clone() {
                                                    let _ = this
                                                        .cmd_tx
                                                        .send(DaemonCommand::CancelTurn {
                                                            session_id: sid,
                                                        });
                                                }
                                                this.state.is_turn_in_flight = false;
                                                cx.notify();
                                            }))
                                            .child("■ Stop")
                                            .child(
                                                div()
                                                    .px_1()
                                                    .rounded(px(4.0))
                                                    .border_1()
                                                    .border_color(c(t.line))
                                                    .text_color(c(t.text_3))
                                                    .child("Esc"),
                                            ),
                                    ),
                            )
                            .when(!self.state.live_tool_activities.is_empty(), |el| {
                                el.child(tool_rows)
                            })
                            .children(live_md),
                    ),
            );
        }

        // Exact `webui-overview.png` inline AskCard for the first pending approval
        let inline_ask = self.state.approvals.first().map(|item| {
            let id_once = item.id.clone();
            let id_always = item.id.clone();
            let id_deny = item.id.clone();
            let rev = item.revision;
            let details_text = item
                .details
                .as_ref()
                .and_then(|v| serde_json::to_string_pretty(v).ok());
            div()
                .w_full()
                .p_4()
                .rounded(px(14.0))
                .bg(c(t.surface))
                .border_1()
                .border_color(c(t.warn))
                .flex()
                .flex_col()
                .gap_3()
                .child(
                    div()
                        .text_sm()
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(c(t.text))
                        .child(format!("Allow {}?", item.tool_name())),
                )
                .child(
                    div()
                        .px_3()
                        .py_2()
                        .rounded(px(8.0))
                        .bg(c(t.code))
                        .text_xs()
                        .text_color(c(t.text_2))
                        .child(item.display_summary()),
                )
                .child(
                    div()
                        .flex()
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
                                .text_xs()
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(c(t.primary_fg))
                                .cursor_pointer()
                                .on_click(cx.listener(move |this, _, _, _| {
                                    let _ = this.cmd_tx.send(DaemonCommand::ApproveItem {
                                        id: id_once.clone(),
                                        expected_revision: rev,
                                        remember: false,
                                    });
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
                                .hover(|s| s.bg(c(t.line_strong)))
                                .text_xs()
                                .text_color(c(t.text))
                                .cursor_pointer()
                                .on_click(cx.listener(move |this, _, _, _| {
                                    let _ = this.cmd_tx.send(DaemonCommand::ApproveItem {
                                        id: id_always.clone(),
                                        expected_revision: rev,
                                        remember: true,
                                    });
                                }))
                                .child("Yes, and remember"),
                        )
                        .child(
                            div()
                                .id("inline-deny")
                                .px_3()
                                .py_1p5()
                                .rounded(px(8.0))
                                .bg(c(t.surface_2))
                                .hover(|s| s.bg(c(t.bad_soft)))
                                .text_xs()
                                .text_color(c(t.text))
                                .cursor_pointer()
                                .on_click(cx.listener(move |this, _, _, _| {
                                    let _ = this.cmd_tx.send(DaemonCommand::DenyItem {
                                        id: id_deny.clone(),
                                        expected_revision: rev,
                                    });
                                }))
                                .child("No"),
                        ),
                )
                .child(
                    div()
                        .id("inline-ask-details-toggle")
                        .text_xs()
                        .text_color(c(t.text_3))
                        .cursor_pointer()
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.state.ask_details_expanded = !this.state.ask_details_expanded;
                            cx.notify();
                        }))
                        .child(if self.state.ask_details_expanded {
                            "Hide details"
                        } else {
                            "Why am I asked? · Details"
                        }),
                )
                .when(self.state.ask_details_expanded, |el| {
                    el.when_some(details_text, |inner, raw| {
                        inner.child(
                            div()
                                .p_2()
                                .rounded(px(8.0))
                                .bg(c(t.code))
                                .text_xs()
                                .text_color(c(t.text_3))
                                .child(raw),
                        )
                    })
                })
        });

        let notice_bar = self.state.status_notice.as_ref().map(|notice| {
            div()
                .w_full()
                .px_3()
                .py_2()
                .rounded(px(10.0))
                .bg(c(t.surface))
                .border_1()
                .border_color(c(t.line_strong))
                .flex()
                .items_center()
                .justify_between()
                .gap_2()
                .child(
                    div()
                        .flex_1()
                        .min_w(px(0.0))
                        .flex()
                        .items_center()
                        .gap_2()
                        .text_xs()
                        .text_color(c(t.text_2))
                        .child(div().flex_none().text_color(c(t.accent)).child(glyphs::ACTIVE))
                        .child(div().flex_1().min_w(px(0.0)).child(notice.clone())),
                )
                .child(
                    div()
                        .id("dismiss-notice")
                        .flex_none()
                        .px_1()
                        .text_xs()
                        .text_color(c(t.text_3))
                        .cursor_pointer()
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.state.status_notice = None;
                            cx.notify();
                        }))
                        .child("×"),
                )
        });

        let error_bar = if self.state.daemon_connection == DaemonConnectionState::Unreachable {
            let err_text = self
                .state
                .daemon_error
                .clone()
                .unwrap_or_else(|| "goodvibes-daemon is not responding on localhost.".into());
            Some(
                div()
                    .w_full()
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
                                    .text_xs()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(c(t.bad))
                                    .child("Local daemon unreachable · drafts preserved"),
                            )
                            .child(div().text_xs().text_color(c(t.text_3)).child(err_text)),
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
                                    .text_xs()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(c(t.primary_fg))
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, _| {
                                        let _ = this.cmd_tx.send(DaemonCommand::StartLocalDaemon);
                                    }))
                                    .child("Start local daemon"),
                            )
                            .child(
                                div()
                                    .id("retry-daemon")
                                    .px_2p5()
                                    .py_1p5()
                                    .rounded(px(8.0))
                                    .bg(c(t.surface_2))
                                    .hover(|s| s.bg(c(t.line_strong)))
                                    .text_xs()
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

        // Clean single-surface composer matching `webui-overview.png`
        let (composer_text, is_placeholder) = self.composer_buf.display_with_caret(
            "Reply to GoodVibes",
            self.active_input == ActiveInput::Composer,
        );
        let has_draft = !self.composer_buf.value.trim().is_empty();
        let harness_label = match self.state.effective_chat_harness() {
            gv_protocol::HarnessSelectionId::Native => "Native",
            gv_protocol::HarnessSelectionId::ClaudeCode => "Claude",
            gv_protocol::HarnessSelectionId::Codex => "Codex",
            gv_protocol::HarnessSelectionId::Antigravity => "Antigravity",
            gv_protocol::HarnessSelectionId::OpenCode => "OpenCode",
            gv_protocol::HarnessSelectionId::Acp => "ACP",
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

        // Inline slash command picker whenever composer starts with `/`
        let slash_menu = if self.composer_buf.value.starts_with('/') {
            let typed = self.composer_buf.value.trim().to_lowercase();
            let slash_cmds = [
                ("/new", "Start a new chat thread"),
                ("/model", "Switch model & reasoning effort"),
                ("/harness", "Switch session or per-provider CLI harness"),
                ("/fleet", "Toggle Fleet drawer"),
                ("/diff", "Toggle Git Diff & Rewind drawer"),
                ("/terminal", "Toggle Embedded PTY terminal"),
                ("/approvals", "Toggle Approvals drawer"),
                ("/settings", "Open 12-topic Settings dialog"),
                ("/theme", "Cycle Dark / Light / Neon theme"),
                ("/refresh", "Refresh daemon state now"),
            ];
            let matching: Vec<_> = slash_cmds
                .into_iter()
                .filter(|(c, d)| {
                    typed == "/"
                        || c.starts_with(&typed)
                        || d.to_lowercase().contains(typed.trim_start_matches('/'))
                })
                .collect();
            if matching.is_empty() {
                None
            } else {
                let mut list = div()
                    .w_full()
                    .max_w(px(layout::READING_COLUMN_MAX_WIDTH_PX))
                    .mb_2()
                    .p_2()
                    .rounded(px(12.0))
                    .bg(c(t.glass_solid))
                    .border_1()
                    .border_color(c(t.line_strong))
                    .flex()
                    .flex_col()
                    .gap_0p5();
                for (idx, (cmd, desc)) in matching.into_iter().take(6).enumerate() {
                    let cmd_str = cmd.to_string();
                    list = list.child(
                        div()
                            .id(("slash-item", idx))
                            .px_2p5()
                            .py_1p5()
                            .rounded(px(7.0))
                            .hover(|s| s.bg(hover_bg(t)))
                            .flex()
                            .items_center()
                            .justify_between()
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                cx.stop_propagation();
                                this.composer_buf.clear();
                                this.submit_chat_prompt(cmd_str.clone(), cx);
                            }))
                            .child(
                                div()
                                    .text_xs()
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(c(t.accent))
                                    .child(cmd),
                            )
                            .child(div().text_xs().text_color(c(t.text_3)).child(desc)),
                    );
                }
                Some(list)
            }
        } else {
            None
        };

        let queued_strip = if !self.state.queued_messages.is_empty() {
            Some(
                div()
                    .w_full()
                    .px_3()
                    .py_2()
                    .rounded(px(10.0))
                    .bg(c(t.surface))
                    .border_1()
                    .border_color(c(t.line))
                    .text_xs()
                    .text_color(c(t.text_3))
                    .child(format!(
                        "{} queued follow-up message(s) waiting for current turn",
                        self.state.queued_messages.len()
                    )),
            )
        } else {
            None
        };

        div()
            .flex_1()
            .min_w(px(0.0))
            .h_full()
            .bg(c(t.canvas))
            .flex()
            .flex_col()
            .items_center()
            .justify_between()
            .px_6()
            .pt_5()
            .pb_5()
            .child(
                div()
                    .id("chat-scroll-pane")
                    .track_scroll(&self.chat_scroll)
                    .w_full()
                    .max_w(px(layout::READING_COLUMN_MAX_WIDTH_PX))
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scroll()
                    .pb_4()
                    .flex()
                    .flex_col()
                    .gap_4()
                    .children(error_bar)
                    .children(notice_bar)
                    .child(msg_list)
                    .children(queued_strip)
                    .children(inline_ask),
            )
            .children(slash_menu)
            // Single clean rounded composer surface (`#1c1d23`, radius 18px, one toolbar row)
            .child(
                div()
                    .w_full()
                    .max_w(px(layout::READING_COLUMN_MAX_WIDTH_PX))
                    .flex_none()
                    .px_3p5()
                    .pt_3()
                    .pb_2p5()
                    .rounded(px(18.0))
                    .bg(c(t.surface))
                    .border_1()
                    .border_color(c(if self.active_input == ActiveInput::Composer {
                        t.accent
                    } else {
                        t.line_strong
                    }))
                    .flex()
                    .flex_col()
                    .gap_2()
                    .child(
                        div()
                            .id("composer-input")
                            .min_h(px(40.0))
                            .max_h(px(180.0))
                            .overflow_y_scroll()
                            .w_full()
                            .px_1()
                            .py_1()
                            .text_sm()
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
                            .items_center()
                            .justify_between()
                            .gap_2()
                            .child(
                                div()
                                    .id("composer-plus-btn")
                                    .w(px(30.0))
                                    .h(px(30.0))
                                    .rounded(px(8.0))
                                    .bg(c(if self.state.composer_plus_open {
                                        t.surface_2
                                    } else {
                                        t.surface
                                    }))
                                    .hover(|s| s.bg(hover_bg(t)))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .text_base()
                                    .text_color(c(t.text_2))
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        let next = !this.state.composer_plus_open;
                                        this.state.close_all_popovers();
                                        this.state.composer_plus_open = next;
                                        cx.notify();
                                    }))
                                    .child("+"),
                            )
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap_2()
                                    // Compact Harness dropdown trigger (`>_ Native ⌄`)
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
                                            .text_xs()
                                            .text_color(c(t.text_2))
                                            .cursor_pointer()
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                let next = !this.state.harness_picker_open;
                                                this.state.close_all_popovers();
                                                this.state.harness_picker_open = next;
                                                cx.notify();
                                            }))
                                            .child(div().text_color(c(t.text_3)).child(">_"))
                                            .child(harness_label)
                                            .child(div().text_color(c(t.text_3)).child("⌄")),
                                    )
                                    // Compact Model dropdown trigger (`claude-sonnet… ⌄`)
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
                                            .text_xs()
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
                                            .child(truncate_chars(&model_label, 26))
                                            .child(div().text_color(c(t.text_3)).child("⌄")),
                                    )
                                    // Settings shortcut icon
                                    .child(
                                        div()
                                            .id("composer-settings-btn")
                                            .w(px(30.0))
                                            .h(px(30.0))
                                            .flex_none()
                                            .rounded(px(8.0))
                                            .hover(|s| s.bg(hover_bg(t)))
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .text_xs()
                                            .text_color(c(t.text_3))
                                            .cursor_pointer()
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.state.close_all_popovers();
                                                this.state.settings_open = true;
                                                let _ = this
                                                    .cmd_tx
                                                    .send(DaemonCommand::RefreshExtended);
                                                cx.notify();
                                            }))
                                            .child("⚙"),
                                    )
                                    // Primary Send / Steer button (exact WebUI light fill when active)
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
                                                .rounded(px(999.0))
                                                .bg(c(t.surface_2))
                                                .hover(|s| s.bg(c(t.line_strong)))
                                                .flex()
                                                .items_center()
                                                .whitespace_nowrap()
                                                .text_xs()
                                                .font_weight(FontWeight::MEDIUM)
                                                .text_color(c(t.text))
                                                .cursor_pointer()
                                                .on_click(cx.listener(|this, _, _, cx| {
                                                    if let Some(sid) =
                                                        this.state.active_session_id.clone()
                                                    {
                                                        let text = std::mem::take(
                                                            &mut this.composer_buf.value,
                                                        );
                                                        this.composer_buf.cursor = 0;
                                                        let _ = this.cmd_tx.send(
                                                            DaemonCommand::SteerChat {
                                                                session_id: sid,
                                                                content: text,
                                                            },
                                                        );
                                                        cx.notify();
                                                    }
                                                }))
                                                .child("Steer"),
                                        )
                                    })
                                    .child(
                                        div()
                                            .id("composer-send-btn")
                                            .h(px(32.0))
                                            .px_3()
                                            .flex_none()
                                            .rounded(px(999.0))
                                            .bg(c(if has_draft {
                                                t.primary_bg
                                            } else {
                                                t.surface_2
                                            }))
                                            .hover(|s| s.opacity(0.9))
                                            .flex()
                                            .items_center()
                                            .whitespace_nowrap()
                                            .text_xs()
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(c(if has_draft {
                                                t.primary_fg
                                            } else {
                                                t.text_3
                                            }))
                                            .cursor_pointer()
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                let prompt =
                                                    std::mem::take(&mut this.composer_buf.value);
                                                this.composer_buf.cursor = 0;
                                                this.state.active_section = NavSection::Chat;
                                                this.submit_chat_prompt(prompt, cx);
                                            }))
                                            .child("↑ Send"),
                                    ),
                            ),
                    ),
            )
    }
}
