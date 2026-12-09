//! Right-hand Collapsible Drawers (`Fleet`, `Diff` + Checkpoints & Rewind,
//! `Approvals`, `Embedded PTY Terminal`), unified `Ctrl+K` Command Palette,
//! and the full 12-Topic Settings Dialog matching GoodVibes WebUI.

use gpui::prelude::FluentBuilder;
use gpui::{
    AnyElement, ClipboardItem, Context, Div, FontWeight, InteractiveElement, IntoElement,
    ParentElement, StatefulInteractiveElement, Styled, div, px,
};
use gv_diff::{DiffLineKind, format_review_comments_prompt};
use gv_protocol::HarnessSelectionId;
use gv_state::{NavSection, RightPanel, SettingsPage};
use gv_theme::{Density, ThemeMode, ThemeTokens, glyphs, layout};

use crate::daemon_worker::DaemonCommand;
use crate::views::{c, empty_state, hover_bg, stat_tile};
use crate::{ActiveInput, GoodVibesDesktop, filtered_palette_commands};

impl GoodVibesDesktop {
    pub(crate) fn render_right_drawer(&self, t: ThemeTokens, cx: &mut Context<Self>) -> Option<Div> {
        match self.state.right_panel {
            RightPanel::None => None,
            RightPanel::Fleet => Some(self.render_fleet_drawer(t, cx)),
            RightPanel::Diff => Some(self.render_diff_drawer(t, cx)),
            RightPanel::Approvals => Some(self.render_approvals_drawer(t, cx)),
            RightPanel::Terminal => Some(self.render_terminal_drawer(t, cx)),
        }
    }

    fn drawer_header(
        &self,
        t: ThemeTokens,
        title: impl Into<String>,
        trailing: Option<AnyElement>,
        cx: &mut Context<Self>,
    ) -> Div {
        div()
            .flex()
            .items_center()
            .justify_between()
            .gap_2()
            .pb_2()
            .border_b_1()
            .border_color(c(t.line))
            .child(
                div()
                    .text_xs()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(c(t.text_2))
                    .child(title.into()),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_1()
                    .children(trailing)
                    .child(
                        div()
                            .id("close-right-drawer")
                            .w(px(24.0))
                            .h(px(24.0))
                            .rounded(px(6.0))
                            .hover(|s| s.bg(hover_bg(t)))
                            .flex()
                            .items_center()
                            .justify_center()
                            .text_xs()
                            .text_color(c(t.text_3))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.toggle_panel(this.state.right_panel, cx);
                            }))
                            .child("×"),
                    ),
            )
    }

    fn render_fleet_drawer(&self, t: ThemeTokens, cx: &mut Context<Self>) -> Div {
        let rows = self.state.fleet_tree_rows();
        let mut list = div().flex().flex_col().gap_2();
        if rows.is_empty() {
            list = list.child(empty_state(
                t,
                "No active fleet nodes",
                "Spawn agents or contracts to watch their live process tree here.",
            ));
        } else {
            for (idx, row) in rows.iter().enumerate() {
                let n = &row.node;
                let selected = self.state.selected_fleet_node_id.as_deref() == Some(n.id.as_str());
                let nid_sel = n.id.clone();
                let nid_steer = n.id.clone();
                let nid_stop = n.id.clone();
                let (glyph, col) = match n.state.as_str() {
                    "completed" => (glyphs::SUCCESS, t.ok),
                    "failed" => (glyphs::FAILURE, t.bad),
                    "waiting-approval" | "waiting-user" => (glyphs::WARN, t.warn),
                    _ => (glyphs::ACTIVE, t.accent),
                };
                list = list.child(
                    div()
                        .id(("fleet-drawer-row", idx))
                        .ml(px((row.depth as f32) * 12.0))
                        .p_2p5()
                        .rounded(px(10.0))
                        .bg(c(if selected { t.surface_2 } else { t.surface }))
                        .hover(|s| s.bg(hover_bg(t)))
                        .border_1()
                        .border_color(c(if selected { t.accent } else { t.line }))
                        .flex()
                        .flex_col()
                        .gap_1()
                        .cursor_pointer()
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.state.selected_fleet_node_id = Some(nid_sel.clone());
                            cx.notify();
                        }))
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
                                        .child(div().text_xs().text_color(c(col)).child(glyph))
                                        .child(
                                            div()
                                                .text_xs()
                                                .font_weight(FontWeight::MEDIUM)
                                                .text_color(c(t.text))
                                                .child(n.label.clone()),
                                        ),
                                )
                                .child(
                                    div()
                                        .text_xs()
                                        .text_color(c(t.text_3))
                                        .child(n.state.clone()),
                                ),
                        )
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .child(
                                    div()
                                        .text_xs()
                                        .text_color(c(t.text_3))
                                        .child(n.provider.clone().unwrap_or_else(|| "native".into())),
                                )
                                .child(
                                    div()
                                        .flex()
                                        .gap_1()
                                        .when(n.capabilities.steerable, |el| {
                                            el.child(
                                                div()
                                                    .id(("drawer-steer", idx))
                                                    .px_2()
                                                    .py_0p5()
                                                    .rounded(px(6.0))
                                                    .bg(c(t.accent_soft))
                                                    .text_xs()
                                                    .text_color(c(t.accent))
                                                    .cursor_pointer()
                                                    .on_click(cx.listener(
                                                        move |this, _, window, cx| {
                                                            cx.stop_propagation();
                                                            this.steer_target_id =
                                                                Some(nid_steer.clone());
                                                            this.steer_buf.clear();
                                                            this.active_input =
                                                                ActiveInput::FleetSteer;
                                                            window.focus(&this.focus_handle, cx);
                                                            cx.notify();
                                                        },
                                                    ))
                                                    .child("Steer"),
                                            )
                                        })
                                        .when(n.capabilities.killable, |el| {
                                            el.child(
                                                div()
                                                    .id(("drawer-stop", idx))
                                                    .px_2()
                                                    .py_0p5()
                                                    .rounded(px(6.0))
                                                    .bg(c(t.bad_soft))
                                                    .text_xs()
                                                    .text_color(c(t.bad))
                                                    .cursor_pointer()
                                                    .on_click(cx.listener(move |this, _, _, cx| {
                                                        cx.stop_propagation();
                                                        let _ = this.cmd_tx.send(
                                                            DaemonCommand::StopFleetNode(
                                                                nid_stop.clone(),
                                                            ),
                                                        );
                                                        cx.notify();
                                                    }))
                                                    .child("Stop"),
                                            )
                                        }),
                                ),
                        ),
                );
            }
        }

        let steer_box = self.steer_target_id.as_ref().map(|target| {
            let (text, is_ph) = self.steer_buf.display_with_caret(
                "Type steering instruction and press Enter…",
                self.active_input == ActiveInput::FleetSteer,
            );
            div()
                .p_2p5()
                .rounded(px(10.0))
                .bg(c(t.surface))
                .border_1()
                .border_color(c(t.accent))
                .flex()
                .flex_col()
                .gap_1()
                .child(
                    div()
                        .text_xs()
                        .text_color(c(t.accent))
                        .child(format!("Steering {target} (Esc to cancel)")),
                )
                .child(
                    div()
                        .id("fleet-steer-input")
                        .px_2()
                        .py_1()
                        .rounded(px(6.0))
                        .bg(c(t.code))
                        .text_xs()
                        .text_color(c(if is_ph { t.text_3 } else { t.text }))
                        .cursor_text()
                        .on_click(cx.listener(|this, _, window, cx| {
                            this.active_input = ActiveInput::FleetSteer;
                            window.focus(&this.focus_handle, cx);
                            cx.notify();
                        }))
                        .child(text),
                )
        });

        let clean_btn = div()
            .flex()
            .items_center()
            .gap_1()
            .child(
                div()
                    .id("drawer-archive-fleet")
                    .px_2()
                    .py_1()
                    .rounded(px(6.0))
                    .bg(c(t.surface))
                    .hover(|s| s.bg(hover_bg(t)))
                    .border_1()
                    .border_color(c(t.line))
                    .text_xs()
                    .text_color(c(t.text_2))
                    .cursor_pointer()
                    .on_click(cx.listener(|this, _, _, _| {
                        let _ = this.cmd_tx.send(DaemonCommand::ArchiveFinishedFleet);
                    }))
                    .child("Archive"),
            )
            .child(
                div()
                    .id("drawer-clean-fleet")
                    .px_2()
                    .py_1()
                    .rounded(px(6.0))
                    .bg(c(t.surface))
                    .hover(|s| s.bg(hover_bg(t)))
                    .border_1()
                    .border_color(c(t.line))
                    .text_xs()
                    .text_color(c(t.text_2))
                    .cursor_pointer()
                    .on_click(cx.listener(|this, _, _, _| {
                        let _ = this.cmd_tx.send(DaemonCommand::CleanFleet);
                    }))
                    .child("Clean"),
            );

        div()
            .w(px(layout::FLEET_DRAWER_WIDTH_PX))
            .flex_none()
            .h_full()
            .bg(c(t.sidebar))
            .border_l_1()
            .border_color(c(t.line))
            .p_3()
            .flex()
            .flex_col()
            .gap_3()
            .child(self.drawer_header(
                t,
                "FLEET PROCESS TREE",
                Some(clean_btn.into_any_element()),
                cx,
            ))
            .children(steer_box)
            .child(
                div()
                    .id("fleet-scroll")
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scroll()
                    .child(list),
            )
    }

    fn render_diff_drawer(&self, t: ThemeTokens, cx: &mut Context<Self>) -> Div {
        let mut files_col = div().flex().flex_col().gap_3();
        if self.state.diff_files.is_empty() {
            files_col = files_col.child(empty_state(
                t,
                "Working tree is clean",
                "Uncommitted git changes appear here. Click any diff line to attach a file:line review comment.",
            ));
        } else {
            for (f_idx, file) in self.state.diff_files.iter().take(20).enumerate() {
                let is_expanded =
                    (f_idx < 2) ^ self.state.expanded_diff_files.contains(&file.path);
                let toggle_path = file.path.clone();
                let mut hunk_box = div()
                    .p_2p5()
                    .rounded(px(10.0))
                    .bg(c(t.code))
                    .border_1()
                    .border_color(c(t.line))
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(
                        div()
                            .id(("diff-file-hdr", f_idx))
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap_2()
                            .py_0p5()
                            .rounded(px(5.0))
                            .hover(|s| s.bg(c(t.surface)))
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                cx.stop_propagation();
                                if !this.state.expanded_diff_files.remove(&toggle_path) {
                                    this.state.expanded_diff_files.insert(toggle_path.clone());
                                }
                                cx.notify();
                            }))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w(px(0.0))
                                    .font_family("monospace")
                                    .text_xs()
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(c(t.text))
                                    .child(format!(
                                        "{} {}",
                                        if is_expanded { "-" } else { "+" },
                                        file.path
                                    )),
                            )
                            .child(
                                div()
                                    .flex_none()
                                    .font_family("monospace")
                                    .text_xs()
                                    .text_color(c(t.ok))
                                    .child(format!("+{} -{}", file.additions, file.deletions)),
                            ),
                    );
                if is_expanded {
                    for (h_idx, hunk) in file.hunks.iter().take(4).enumerate() {
                        let mut raw_hunk = String::new();
                        raw_hunk.push_str(&hunk.header);
                        raw_hunk.push('\n');
                        for l in &hunk.lines {
                            let ch = match l.kind {
                                DiffLineKind::Add => '+',
                                DiffLineKind::Remove => '-',
                                DiffLineKind::Context => ' ',
                            };
                            raw_hunk.push(ch);
                            raw_hunk.push_str(&l.text);
                            raw_hunk.push('\n');
                        }
                        let rev_path = file.path.clone();
                        let rev_hunk = raw_hunk;
                        hunk_box = hunk_box.child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .py_0p5()
                                .px_1()
                                .rounded(px(4.0))
                                .bg(c(t.surface))
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w(px(0.0))
                                        .font_family("monospace")
                                        .text_xs()
                                        .text_color(c(t.text_3))
                                        .child(hunk.header.clone()),
                                )
                                .child(
                                    div()
                                        .id(("diff-revert-hunk", f_idx * 100 + h_idx))
                                        .px_1p5()
                                        .py_0p5()
                                        .rounded(px(5.0))
                                        .bg(c(t.surface_2))
                                        .hover(|s| s.bg(c(t.warn_soft)))
                                        .text_xs()
                                        .text_color(c(t.warn))
                                        .cursor_pointer()
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            cx.stop_propagation();
                                            let _ =
                                                this.cmd_tx.send(DaemonCommand::PreviewRevertHunk {
                                                    path: rev_path.clone(),
                                                    hunk: rev_hunk.clone(),
                                                    session_id: this
                                                        .state
                                                        .active_session_id
                                                        .clone(),
                                                });
                                            cx.notify();
                                        }))
                                        .child("Revert…"),
                                ),
                        );
                        for (l_idx, line) in hunk.lines.iter().take(24).enumerate() {
                            let (prefix, color) = match line.kind {
                                DiffLineKind::Add => ("+", t.ok),
                                DiffLineKind::Remove => ("-", t.bad),
                                DiffLineKind::Context => (" ", t.text_3),
                            };
                            let line_num = line.new_line.or(line.old_line).unwrap_or(1);
                            let file_path = file.path.clone();
                            let row_id = f_idx * 10000 + h_idx * 1000 + l_idx;
                            hunk_box = hunk_box.child(
                                div()
                                    .id(("diff-ln", row_id))
                                    .px_1()
                                    .rounded(px(4.0))
                                    .hover(|s| s.bg(c(t.surface)))
                                    .font_family("monospace")
                                    .text_xs()
                                    .text_color(c(color))
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        this.state.commenting_target =
                                            Some((file_path.clone(), line_num));
                                        this.diff_comment_buf.clear();
                                        this.active_input = ActiveInput::DiffComment;
                                        window.focus(&this.focus_handle, cx);
                                        cx.notify();
                                    }))
                                    .child(format!("{line_num:>4} {prefix} {}", line.text)),
                            );
                        }
                    }
                }
                files_col = files_col.child(hunk_box);
            }
        }

        let comment_input = self.state.commenting_target.as_ref().map(|(path, ln)| {
            let (text, is_ph) = self.diff_comment_buf.display_with_caret(
                "Add review comment and press Enter…",
                self.active_input == ActiveInput::DiffComment,
            );
            div()
                .p_2p5()
                .rounded(px(10.0))
                .bg(c(t.surface))
                .border_1()
                .border_color(c(t.accent))
                .flex()
                .flex_col()
                .gap_1()
                .child(
                    div()
                        .text_xs()
                        .text_color(c(t.accent))
                        .child(format!("Comment on {path}:{ln} (Esc to cancel)")),
                )
                .child(
                    div()
                        .id("diff-comment-input")
                        .px_2()
                        .py_1()
                        .rounded(px(6.0))
                        .bg(c(t.code))
                        .text_xs()
                        .text_color(c(if is_ph { t.text_3 } else { t.text }))
                        .cursor_text()
                        .on_click(cx.listener(|this, _, window, cx| {
                            this.active_input = ActiveInput::DiffComment;
                            window.focus(&this.focus_handle, cx);
                            cx.notify();
                        }))
                        .child(text),
                )
        });

        let rewind_preview = self.state.pending_rewind_plan.as_ref().map(|plan| {
            let sid = plan.session_id.clone();
            let scope = plan.scope.clone();
            let token = plan.token.clone();
            let files_summary = plan
                .files
                .as_ref()
                .map(|f| format!("{} files", f.affected_file_count))
                .unwrap_or_else(|| "files n/a".into());
            let conv_summary = plan
                .conversation
                .as_ref()
                .map(|cv| format!("{} msgs dropped", cv.messages_to_drop))
                .unwrap_or_else(|| "conversation n/a".into());
            let warnings = plan.warnings.join(" · ");
            div()
                .p_3()
                .rounded(px(10.0))
                .bg(c(t.surface))
                .border_1()
                .border_color(c(t.warn))
                .flex()
                .flex_col()
                .gap_2()
                .child(
                    div()
                        .text_xs()
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(c(t.warn))
                        .child(format!(
                            "Confirm Rewind ({}) · {files_summary} · {conv_summary}",
                            plan.scope
                        )),
                )
                .when(!warnings.is_empty(), |el| {
                    el.child(div().text_xs().text_color(c(t.text_2)).child(warnings))
                })
                .child(
                    div()
                        .flex()
                        .gap_2()
                        .child(
                            div()
                                .id("confirm-rewind")
                                .px_3()
                                .py_1()
                                .rounded(px(7.0))
                                .bg(c(t.primary_bg))
                                .text_xs()
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(c(t.primary_fg))
                                .cursor_pointer()
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.state.pending_rewind_plan = None;
                                    let _ = this.cmd_tx.send(DaemonCommand::ApplyRewind {
                                        session_id: sid.clone(),
                                        scope: scope.clone(),
                                        confirm_token: token.clone(),
                                    });
                                    cx.notify();
                                }))
                                .child("Confirm Rewind"),
                        )
                        .child(
                            div()
                                .id("cancel-rewind")
                                .px_2p5()
                                .py_1()
                                .rounded(px(7.0))
                                .bg(c(t.surface_2))
                                .text_xs()
                                .text_color(c(t.text_2))
                                .cursor_pointer()
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.state.pending_rewind_plan = None;
                                    cx.notify();
                                }))
                                .child("Cancel"),
                        ),
                )
        });

        let comment_count = self.state.review_comments.len();
        let can_rewind = self.state.active_session_id.is_some();
        let actions = div()
            .flex()
            .items_center()
            .gap_1()
            .when(can_rewind, |el| {
                el.child(
                    div()
                        .id("preview-rewind-btn")
                        .px_2()
                        .py_1()
                        .rounded(px(6.0))
                        .bg(c(t.surface))
                        .hover(|s| s.bg(hover_bg(t)))
                        .border_1()
                        .border_color(c(t.line))
                        .text_xs()
                        .text_color(c(t.text_2))
                        .cursor_pointer()
                        .on_click(cx.listener(|this, _, _, _| {
                            if let Some(sid) = this.state.active_session_id.clone() {
                                let _ = this.cmd_tx.send(DaemonCommand::PreviewRewind {
                                    session_id: sid,
                                    scope: "both".into(),
                                });
                            }
                        }))
                        .child("Rewind…"),
                )
            })
            .when(comment_count > 0, |el| {
                el.child(
                    div()
                        .id("send-review-comments")
                        .px_2()
                        .py_1()
                        .rounded(px(6.0))
                        .bg(c(t.primary_bg))
                        .text_xs()
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(c(t.primary_fg))
                        .cursor_pointer()
                        .on_click(cx.listener(|this, _, _, cx| {
                            let comments = std::mem::take(&mut this.state.review_comments);
                            let prompt = format_review_comments_prompt(&comments);
                            this.state.active_section = NavSection::Chat;
                            this.submit_chat_prompt(prompt, cx);
                        }))
                        .child(format!("Send {comment_count}")),
                )
            });

        let hunk_revert_banner = self.state.pending_hunk_revert.as_ref().map(|pending| {
            let path = pending.path.clone();
            let hunk = pending.hunk.clone();
            let token = pending.preview.token.clone();
            let applies = pending.preview.applies;
            let detail = if let Some(conflict) = &pending.preview.conflict {
                format!("Conflict: {conflict}")
            } else {
                format!(
                    "-{} added / +{} removed restored",
                    pending.preview.added_lines_removed, pending.preview.removed_lines_restored
                )
            };
            div()
                .p_3()
                .rounded(px(10.0))
                .bg(c(t.surface))
                .border_1()
                .border_color(c(t.warn))
                .flex()
                .flex_col()
                .gap_2()
                .child(
                    div()
                        .text_xs()
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(c(t.warn))
                        .child(format!("Revert hunk in {}?", pending.path)),
                )
                .child(div().text_xs().text_color(c(t.text_2)).child(detail))
                .child(
                    div()
                        .flex()
                        .gap_2()
                        .when(applies && token.is_some(), |el| {
                            let tok = token.clone().unwrap_or_default();
                            el.child(
                                div()
                                    .id("confirm-revert-hunk")
                                    .px_3()
                                    .py_1()
                                    .rounded(px(7.0))
                                    .bg(c(t.primary_bg))
                                    .text_xs()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(c(t.primary_fg))
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.state.pending_hunk_revert = None;
                                        let _ = this.cmd_tx.send(DaemonCommand::ConfirmRevertHunk {
                                            path: path.clone(),
                                            hunk: hunk.clone(),
                                            confirm_token: tok.clone(),
                                            session_id: this.state.active_session_id.clone(),
                                        });
                                        cx.notify();
                                    }))
                                    .child("Confirm Revert"),
                            )
                        })
                        .child(
                            div()
                                .id("cancel-revert-hunk")
                                .px_2p5()
                                .py_1()
                                .rounded(px(7.0))
                                .bg(c(t.surface_2))
                                .text_xs()
                                .text_color(c(t.text_2))
                                .cursor_pointer()
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.state.pending_hunk_revert = None;
                                    cx.notify();
                                }))
                                .child("Cancel"),
                        ),
                )
        });

        let staged_comments = if self.state.review_comments.is_empty() {
            None
        } else {
            let mut list = div()
                .p_2p5()
                .rounded(px(10.0))
                .bg(c(t.surface))
                .border_1()
                .border_color(c(t.line_strong))
                .flex()
                .flex_col()
                .gap_1p5()
                .child(
                    div()
                        .text_xs()
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(c(t.text_2))
                        .child(format!(
                            "Staged review comments ({})",
                            self.state.review_comments.len()
                        )),
                );
            for (cidx, rc) in self.state.review_comments.iter().enumerate() {
                let rc_id = rc.id.clone();
                list = list.child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap_2()
                        .text_xs()
                        .child(
                            div()
                                .flex_1()
                                .min_w(px(0.0))
                                .text_color(c(t.text))
                                .child(format!("{}:{} — {}", rc.file_path, rc.line_number, rc.body)),
                        )
                        .child(
                            div()
                                .id(("rm-review-comment", cidx))
                                .px_1p5()
                                .rounded(px(4.0))
                                .hover(|s| s.bg(c(t.bad_soft)))
                                .text_color(c(t.text_3))
                                .cursor_pointer()
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    cx.stop_propagation();
                                    this.state.review_comments.retain(|c| c.id != rc_id);
                                    cx.notify();
                                }))
                                .child("×"),
                        ),
                );
            }
            Some(list)
        };

        div()
            .w(px(layout::FLEET_DRAWER_WIDTH_PX))
            .flex_none()
            .h_full()
            .bg(c(t.sidebar))
            .border_l_1()
            .border_color(c(t.line))
            .p_3()
            .flex()
            .flex_col()
            .gap_3()
            .child(self.drawer_header(
                t,
                format!("DIFF ({} files)", self.state.diff_files.len()),
                Some(actions.into_any_element()),
                cx,
            ))
            .children(rewind_preview)
            .children(hunk_revert_banner)
            .children(staged_comments)
            .children(comment_input)
            .child(
                div()
                    .id("diff-scroll")
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scroll()
                    .child(files_col),
            )
    }

    fn render_approvals_drawer(&self, t: ThemeTokens, cx: &mut Context<Self>) -> Div {
        let mut list = div().flex().flex_col().gap_2();
        if self.state.approvals.is_empty() {
            list = list.child(empty_state(
                t,
                "No pending approvals",
                "Commands and risky edits needing your confirmation appear here.",
            ));
        } else {
            for (idx, item) in self.state.approvals.iter().enumerate() {
                let id_once = item.id.clone();
                let id_always = item.id.clone();
                let id_deny = item.id.clone();
                let rev = item.revision;
                list = list.child(
                    div()
                        .p_3()
                        .rounded(px(10.0))
                        .bg(c(t.surface))
                        .border_1()
                        .border_color(c(t.warn))
                        .flex()
                        .flex_col()
                        .gap_2()
                        .child(
                            div()
                                .text_xs()
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(c(t.text))
                                .child(format!("Allow {}?", item.tool_name())),
                        )
                        .child(
                            div()
                                .p_2()
                                .rounded(px(6.0))
                                .bg(c(t.code))
                                .text_xs()
                                .text_color(c(t.text_2))
                                .child(item.display_summary()),
                        )
                        .child(
                            div()
                                .flex()
                                .gap_2()
                                .child(
                                    div()
                                        .id(("approve-once", idx))
                                        .px_2p5()
                                        .py_1()
                                        .rounded(px(7.0))
                                        .bg(c(t.primary_bg))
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
                                        .id(("approve-always", idx))
                                        .px_2p5()
                                        .py_1()
                                        .rounded(px(7.0))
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
                                        .child("Remember"),
                                )
                                .child(
                                    div()
                                        .id(("deny-item", idx))
                                        .px_2p5()
                                        .py_1()
                                        .rounded(px(7.0))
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
                        ),
                );
            }
        }

        div()
            .w(px(layout::FLEET_DRAWER_WIDTH_PX))
            .flex_none()
            .h_full()
            .bg(c(t.sidebar))
            .border_l_1()
            .border_color(c(t.line))
            .p_3()
            .flex()
            .flex_col()
            .gap_3()
            .child(self.drawer_header(t, "WAITING FOR YOU", None, cx))
            .child(
                div()
                    .id("approvals-scroll")
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scroll()
                    .child(list),
            )
    }

    fn render_terminal_drawer(&self, t: ThemeTokens, cx: &mut Context<Self>) -> Div {
        let mut lines_box = div()
            .id("terminal-scroll")
            .flex_1()
            .min_h(px(0.0))
            .overflow_y_scroll()
            .w_full()
            .p_3()
            .rounded(px(10.0))
            .bg(c(t.code))
            .border_1()
            .border_color(c(t.line))
            .flex()
            .flex_col()
            .gap_0p5();

        if let Some(err) = &self.pty_error {
            lines_box = lines_box.child(div().text_xs().text_color(c(t.bad)).child(err.clone()));
        } else if self.pty_lines.is_empty() {
            lines_box = lines_box.child(
                div()
                    .text_xs()
                    .text_color(c(t.text_3))
                    .child("Starting interactive PTY shell…"),
            );
        } else {
            for line in self.pty_lines.iter().rev().take(36).rev() {
                lines_box = lines_box.child(
                    div()
                        .font_family("monospace")
                        .text_xs()
                        .text_color(c(t.text_2))
                        .child(if line.is_empty() { " ".to_string() } else { line.clone() }),
                );
            }
        }

        let (cmd_text, is_ph) = self.terminal_buf.display_with_caret(
            "$ Type shell command and press Enter…",
            self.active_input == ActiveInput::Terminal,
        );

        let cwd_label = self
            .pty
            .as_ref()
            .map(|p| p.cwd().to_string_lossy().to_string())
            .or_else(|| self.state.active_project.clone())
            .unwrap_or_else(|| ".".into());

        let term_actions = div()
            .flex()
            .items_center()
            .gap_1()
            .child(
                div()
                    .id("copy-pty-tail")
                    .px_2()
                    .py_1()
                    .rounded(px(6.0))
                    .bg(c(t.surface))
                    .hover(|s| s.bg(hover_bg(t)))
                    .border_1()
                    .border_color(c(t.line))
                    .text_xs()
                    .text_color(c(t.text_2))
                    .cursor_pointer()
                    .on_click(cx.listener(|this, _, _, cx| {
                        let out = this.pty_lines.join("\n");
                        cx.write_to_clipboard(ClipboardItem::new_string(out));
                        this.state.status_notice = Some("Terminal output copied".into());
                        cx.notify();
                    }))
                    .child("Copy"),
            )
            .child(
                div()
                    .id("clear-pty")
                    .px_2()
                    .py_1()
                    .rounded(px(6.0))
                    .bg(c(t.surface))
                    .hover(|s| s.bg(hover_bg(t)))
                    .border_1()
                    .border_color(c(t.line))
                    .text_xs()
                    .text_color(c(t.text_2))
                    .cursor_pointer()
                    .on_click(cx.listener(|this, _, _, cx| {
                        if let Some(pty) = &this.pty {
                            pty.clear_scrollback();
                        }
                        this.pty_lines.clear();
                        cx.notify();
                    }))
                    .child("Clear"),
            )
            .child(
                div()
                    .id("send-pty-to-agent")
                    .px_2()
                    .py_1()
                    .rounded(px(6.0))
                    .bg(c(t.surface))
                    .hover(|s| s.bg(hover_bg(t)))
                    .border_1()
                    .border_color(c(t.line))
                    .text_xs()
                    .text_color(c(t.accent))
                    .cursor_pointer()
                    .on_click(cx.listener(|this, _, _, cx| {
                        if let Some(pty) = &this.pty {
                            let tail = pty.format_tail_for_agent(40);
                            this.state.active_section = NavSection::Chat;
                            this.submit_chat_prompt(tail, cx);
                        }
                    }))
                    .child("Send to agent"),
            )
            .child(
                div()
                    .id("restart-pty")
                    .px_2()
                    .py_1()
                    .rounded(px(6.0))
                    .bg(c(t.surface))
                    .hover(|s| s.bg(hover_bg(t)))
                    .border_1()
                    .border_color(c(t.line))
                    .text_xs()
                    .text_color(c(t.text_3))
                    .cursor_pointer()
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.pty = None;
                        this.pty_lines.clear();
                        this.ensure_pty();
                        cx.notify();
                    }))
                    .child("Restart"),
            );

        div()
            .w(px(layout::FLEET_DRAWER_WIDTH_PX))
            .flex_none()
            .h_full()
            .bg(c(t.sidebar))
            .border_l_1()
            .border_color(c(t.line))
            .p_3()
            .flex()
            .flex_col()
            .gap_2()
            .child(self.drawer_header(
                t,
                "TERMINAL",
                Some(term_actions.into_any_element()),
                cx,
            ))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .text_xs()
                    .text_color(c(t.text_3))
                    .child(cwd_label)
                    .child("Ctrl+C · ↑↓"),
            )
            .child(lines_box)
            .child(
                div()
                    .id("terminal-cmd-input")
                    .px_3()
                    .py_2()
                    .rounded(px(8.0))
                    .bg(c(t.code))
                    .border_1()
                    .border_color(c(if self.active_input == ActiveInput::Terminal {
                        t.accent
                    } else {
                        t.line_strong
                    }))
                    .text_xs()
                    .text_color(c(if is_ph { t.text_3 } else { t.text }))
                    .cursor_text()
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.active_input = ActiveInput::Terminal;
                        window.focus(&this.focus_handle, cx);
                        cx.notify();
                    }))
                    .child(cmd_text),
            )
    }

    // ═══════════════════════════════════════════════════════════════════════
    // COMMAND PALETTE (Ctrl+K) — sibling scrim dismiss, ↑↓ + Enter navigation
    // ═══════════════════════════════════════════════════════════════════════
    pub(crate) fn render_command_palette(
        &self,
        t: ThemeTokens,
        viewport_w: f32,
        cx: &mut Context<Self>,
    ) -> Option<Div> {
        if !self.state.command_palette_open {
            return None;
        }
        let (query_text, is_ph) = self.palette_buf.display_with_caret(
            "Jump to Chat, Work, Library, Personal, Places, Fleet, Diff, Terminal, Settings…",
            self.active_input == ActiveInput::CommandPalette,
        );
        let commands = filtered_palette_commands(&self.palette_buf.value);
        let sel_idx = self
            .state
            .palette_selected_idx
            .min(commands.len().saturating_sub(1));

        let mut items = div().flex().flex_col().gap_1();
        for (idx, (cmd_id, title, desc)) in commands.into_iter().enumerate() {
            let selected = idx == sel_idx;
            items = items.child(
                div()
                    .id(("pal-item", idx))
                    .px_3()
                    .py_2()
                    .rounded(px(8.0))
                    .bg(c(if selected { t.surface_2 } else { t.glass_solid }))
                    .when(selected, |el| el.border_1().border_color(c(t.accent)))
                    .hover(|s| s.bg(hover_bg(t)))
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, window, cx| {
                        cx.stop_propagation();
                        this.execute_palette_command(cmd_id, window, cx);
                    }))
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(div().text_xs().text_color(c(t.text)).child(title))
                    .child(div().text_xs().text_color(c(t.text_3)).child(desc)),
            );
        }

        let dialog_w = (viewport_w - 40.0).clamp(320.0, 620.0);
        let left_x = ((viewport_w - dialog_w) / 2.0).max(20.0);

        Some(
            div()
                .absolute()
                .inset_0()
                .child(
                    div()
                        .id("palette-scrim")
                        .absolute()
                        .inset_0()
                        .bg(c(t.scrim))
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.state.command_palette_open = false;
                            this.active_input = ActiveInput::Composer;
                            cx.notify();
                        })),
                )
                .child(
                    div()
                        .id("palette-dialog")
                        .absolute()
                        .top(px(64.0))
                        .left(px(left_x))
                        .w(px(dialog_w))
                        .p_4()
                        .rounded(px(16.0))
                        .bg(c(t.glass_solid))
                        .border_1()
                        .border_color(c(t.line_strong))
                        .flex()
                        .flex_col()
                        .gap_3()
                        .on_click(cx.listener(|_, _, _, cx| {
                            cx.stop_propagation();
                        }))
                        .child(
                            div()
                                .id("palette-search-box")
                                .px_3()
                                .py_2()
                                .rounded(px(10.0))
                                .bg(c(t.code))
                                .border_1()
                                .border_color(c(t.accent))
                                .text_sm()
                                .text_color(c(if is_ph { t.text_3 } else { t.text }))
                                .cursor_text()
                                .on_click(cx.listener(|this, _, window, cx| {
                                    cx.stop_propagation();
                                    this.active_input = ActiveInput::CommandPalette;
                                    window.focus(&this.focus_handle, cx);
                                    cx.notify();
                                }))
                                .child(query_text),
                        )
                        .child(
                            div()
                                .id("palette-items-scroll")
                                .max_h(px(360.0))
                                .overflow_y_scroll()
                                .child(items),
                        ),
                ),
        )
    }

    // ═══════════════════════════════════════════════════════════════════════
    // FULL 12-TOPIC SETTINGS DIALOG (matching `SETTING_TOPICS` in WebUI)
    // Sibling scrim prevents ANY click inside the dialog from dismissing it.
    // ═══════════════════════════════════════════════════════════════════════
    pub(crate) fn render_settings_modal(
        &self,
        t: ThemeTokens,
        viewport_w: f32,
        viewport_h: f32,
        cx: &mut Context<Self>,
    ) -> Option<Div> {
        if !self.state.settings_open {
            return None;
        }

        let filter_q = self.settings_filter_buf.value.trim().to_lowercase();
        let (filter_text, filter_ph) = self.settings_filter_buf.display_with_caret(
            "Filter topics…",
            self.active_input == ActiveInput::SettingsFilter,
        );

        let mut nav_col = div().flex().flex_col().gap_0p5();
        for (idx, page) in SettingsPage::ALL.into_iter().enumerate() {
            if !filter_q.is_empty()
                && !page.label().to_lowercase().contains(&filter_q)
                && !page.description().to_lowercase().contains(&filter_q)
            {
                continue;
            }
            let active = self.state.settings_page == page;
            nav_col = nav_col.child(
                div()
                    .id(("set-nav", idx))
                    .px_3()
                    .py_2()
                    .rounded(px(8.0))
                    .bg(c(if active { t.surface_2 } else { t.sidebar }))
                    .hover(|s| s.bg(hover_bg(t)))
                    .text_xs()
                    .font_weight(if active {
                        FontWeight::MEDIUM
                    } else {
                        FontWeight::NORMAL
                    })
                    .text_color(c(if active { t.text } else { t.text_2 }))
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        cx.stop_propagation();
                        this.state.settings_page = page;
                        cx.notify();
                    }))
                    .child(page.label()),
            );
        }

        let page_content = self.render_settings_page_content(t, cx);
        let modal_w = (viewport_w - 40.0).clamp(440.0, 920.0);
        let modal_h = (viewport_h - 56.0).clamp(400.0, 640.0);
        let left_x = ((viewport_w - modal_w) / 2.0).max(20.0);
        let top_y = ((viewport_h - modal_h) / 2.0).max(24.0);

        Some(
            div()
                .absolute()
                .inset_0()
                .child(
                    div()
                        .id("settings-scrim")
                        .absolute()
                        .inset_0()
                        .bg(c(t.scrim))
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.state.settings_open = false;
                            this.active_input = ActiveInput::Composer;
                            cx.notify();
                        })),
                )
                .child(
                    div()
                        .id("settings-dialog-box")
                        .absolute()
                        .left(px(left_x))
                        .top(px(top_y))
                        .w(px(modal_w))
                        .h(px(modal_h))
                        .rounded(px(16.0))
                        .bg(c(t.glass_solid))
                        .border_1()
                        .border_color(c(t.line_strong))
                        .overflow_hidden()
                        .flex()
                        .flex_row()
                        .on_click(cx.listener(|_, _, _, cx| {
                            cx.stop_propagation();
                        }))
                        // Left 12-topic nav column with search filter
                        .child(
                            div()
                                .w(px(if viewport_w < 780.0 { 176.0 } else { 230.0 }))
                                .flex_none()
                                .h_full()
                                .bg(c(t.sidebar))
                                .border_r_1()
                                .border_color(c(t.line))
                                .p_3()
                                .flex()
                                .flex_col()
                                .gap_2()
                                .child(
                                    div()
                                        .px_2()
                                        .text_sm()
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(c(t.text))
                                        .child("Settings"),
                                )
                                .child(
                                    div()
                                        .id("settings-filter-input")
                                        .px_2p5()
                                        .py_1()
                                        .rounded(px(7.0))
                                        .bg(c(t.code))
                                        .border_1()
                                        .border_color(c(
                                            if self.active_input == ActiveInput::SettingsFilter {
                                                t.accent
                                            } else {
                                                t.line
                                            },
                                        ))
                                        .text_xs()
                                        .text_color(c(if filter_ph { t.text_3 } else { t.text }))
                                        .cursor_text()
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            cx.stop_propagation();
                                            this.active_input = ActiveInput::SettingsFilter;
                                            window.focus(&this.focus_handle, cx);
                                            cx.notify();
                                        }))
                                        .child(filter_text),
                                )
                                .child(
                                    div()
                                        .id("settings-nav-scroll")
                                        .flex_1()
                                        .min_h(px(0.0))
                                        .overflow_y_scroll()
                                        .child(nav_col),
                                ),
                        )
                        // Right active page content
                        .child(
                            div()
                                .flex_1()
                                .min_w(px(0.0))
                                .h_full()
                                .p_5()
                                .flex()
                                .flex_col()
                                .gap_4()
                                .child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .justify_between()
                                        .pb_3()
                                        .border_b_1()
                                        .border_color(c(t.line))
                                        .child(
                                            div()
                                                .flex()
                                                .flex_col()
                                                .gap_0p5()
                                                .child(
                                                    div()
                                                        .text_base()
                                                        .font_weight(FontWeight::SEMIBOLD)
                                                        .text_color(c(t.text))
                                                        .child(self.state.settings_page.label()),
                                                )
                                                .child(
                                                    div()
                                                        .text_xs()
                                                        .text_color(c(t.text_3))
                                                        .child(self.state.settings_page.description()),
                                                ),
                                        )
                                        .child(
                                            div()
                                                .id("close-settings")
                                                .px_3()
                                                .py_1()
                                                .rounded(px(8.0))
                                                .bg(c(t.surface))
                                                .hover(|s| s.bg(hover_bg(t)))
                                                .text_xs()
                                                .text_color(c(t.text_2))
                                                .cursor_pointer()
                                                .on_click(cx.listener(|this, _, _, cx| {
                                                    this.state.settings_open = false;
                                                    this.active_input = ActiveInput::Composer;
                                                    cx.notify();
                                                }))
                                                .child("Done"),
                                        ),
                                )
                                .child(
                                    div()
                                        .id("settings-body-scroll")
                                        .flex_1()
                                        .min_h(px(0.0))
                                        .overflow_y_scroll()
                                        .child(page_content),
                                ),
                        ),
                ),
        )
    }

    fn render_settings_page_content(&self, t: ThemeTokens, cx: &mut Context<Self>) -> Div {
        let mut body = div().flex().flex_col().gap_4();
        match self.state.settings_page {
            SettingsPage::LookAndFeel => {
                let mut theme_row = div().flex().gap_2();
                for (idx, mode) in [ThemeMode::Dark, ThemeMode::Light, ThemeMode::Neon]
                    .into_iter()
                    .enumerate()
                {
                    let active = self.state.theme_mode == mode;
                    theme_row = theme_row.child(
                        div()
                            .id(("set-theme", idx))
                            .px_4()
                            .py_2()
                            .rounded(px(8.0))
                            .bg(c(if active { t.primary_bg } else { t.surface }))
                            .hover(|s| s.opacity(0.9))
                            .border_1()
                            .border_color(c(t.line_strong))
                            .text_xs()
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(c(if active { t.primary_fg } else { t.text }))
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.state.theme_mode = mode;
                                cx.notify();
                            }))
                            .child(mode.label()),
                    );
                }
                let mut density_row = div().flex().gap_2();
                for (idx, d) in [Density::Comfortable, Density::Compact]
                    .into_iter()
                    .enumerate()
                {
                    let active = self.state.density == d;
                    let label = match d {
                        Density::Comfortable => "Comfortable",
                        Density::Compact => "Compact",
                    };
                    density_row = density_row.child(
                        div()
                            .id(("set-density", idx))
                            .px_4()
                            .py_2()
                            .rounded(px(8.0))
                            .bg(c(if active { t.surface_2 } else { t.surface }))
                            .border_1()
                            .border_color(c(if active { t.accent } else { t.line }))
                            .text_xs()
                            .text_color(c(if active { t.accent } else { t.text_2 }))
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.state.density = d;
                                cx.notify();
                            }))
                            .child(label),
                    );
                }
                body = body
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_2()
                            .child(div().text_xs().text_color(c(t.text_2)).child("Theme"))
                            .child(theme_row),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_2()
                            .child(div().text_xs().text_color(c(t.text_2)).child("Density"))
                            .child(density_row),
                    )
                    .child(
                        div()
                            .p_3()
                            .rounded(px(10.0))
                            .bg(c(t.surface))
                            .border_1()
                            .border_color(c(t.line))
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(c(t.text))
                                    .child("Keep sidebar open alongside drawers (Pin)"),
                            )
                            .child(
                                div()
                                    .id("set-pin-toggle")
                                    .px_3()
                                    .py_1()
                                    .rounded(px(7.0))
                                    .bg(c(if self.state.sidebar_pinned {
                                        t.accent_soft
                                    } else {
                                        t.surface_2
                                    }))
                                    .text_xs()
                                    .text_color(c(if self.state.sidebar_pinned {
                                        t.accent
                                    } else {
                                        t.text_2
                                    }))
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.state.sidebar_pinned = !this.state.sidebar_pinned;
                                        cx.notify();
                                    }))
                                    .child(if self.state.sidebar_pinned { "Pinned" } else { "Auto" }),
                            ),
                    );
            }
            SettingsPage::Models => {
                let mut sess_chips = div().flex().flex_wrap().gap_2();
                for (idx, h) in self.state.harnesses.iter().enumerate() {
                    let active = self.state.session_harness == h.id;
                    let hid = h.id;
                    sess_chips = sess_chips.child(
                        div()
                            .id(("set-sess-h", idx))
                            .px_3()
                            .py_1p5()
                            .rounded(px(8.0))
                            .bg(c(if active { t.primary_bg } else { t.surface }))
                            .border_1()
                            .border_color(c(t.line))
                            .text_xs()
                            .text_color(c(if active { t.primary_fg } else { t.text }))
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                let _ = this.cmd_tx.send(DaemonCommand::SetDefaultHarness(hid));
                                cx.notify();
                            }))
                            .child(format!(
                                "{} {}",
                                if h.available { glyphs::ACTIVE } else { glyphs::IDLE },
                                h.title
                            )),
                    );
                }
                let (msearch, mph) = self.settings_model_search_buf.display_with_caret(
                    "Search all models (e.g. sol, gpt, claude, gemini)…",
                    self.active_input == ActiveInput::SettingsModelSearch,
                );
                let ranked = self
                    .state
                    .filtered_and_ranked_models(&self.settings_model_search_buf.value, 30);
                let mut effort_chips = div().flex().flex_wrap().gap_1p5();
                for (eidx, eff) in ["low", "medium", "high", "xhigh", "max"]
                    .into_iter()
                    .enumerate()
                {
                    let active = self.state.current_model_effort.as_deref() == Some(eff);
                    let eff_str = eff.to_string();
                    effort_chips = effort_chips.child(
                        div()
                            .id(("set-effort", eidx))
                            .px_2p5()
                            .py_1()
                            .rounded(px(7.0))
                            .bg(c(if active { t.ok_soft } else { t.surface }))
                            .hover(|s| s.bg(hover_bg(t)))
                            .border_1()
                            .border_color(c(if active { t.ok } else { t.line }))
                            .text_xs()
                            .text_color(c(if active { t.ok } else { t.text_2 }))
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                cx.stop_propagation();
                                this.state.current_model_effort = Some(eff_str.clone());
                                if let Some(key) = this.state.current_model.clone() {
                                    let _ = this.cmd_tx.send(DaemonCommand::SelectModel {
                                        registry_key: key,
                                        effort: Some(eff_str.clone()),
                                    });
                                }
                                cx.notify();
                            }))
                            .child(eff),
                    );
                }
                let mut model_rows = div().flex().flex_col().gap_1();
                for (idx, m) in ranked.iter().enumerate() {
                    let qid = m.qualified_id();
                    let active = self.state.current_model.as_deref() == Some(qid.as_str());
                    model_rows = model_rows.child(
                        div()
                            .id(("set-model-row", idx))
                            .px_3()
                            .py_2()
                            .rounded(px(8.0))
                            .bg(c(if active { t.surface_2 } else { t.surface }))
                            .hover(|s| s.bg(hover_bg(t)))
                            .border_1()
                            .border_color(c(if active { t.accent } else { t.line }))
                            .flex()
                            .items_center()
                            .justify_between()
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                cx.stop_propagation();
                                this.state.current_model = Some(qid.clone());
                                let _ = this.cmd_tx.send(DaemonCommand::SelectModel {
                                    registry_key: qid.clone(),
                                    effort: this.state.current_model_effort.clone(),
                                });
                                cx.notify();
                            }))
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .child(div().text_xs().text_color(c(t.text)).child(m.label()))
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(c(t.text_3))
                                            .child(m.qualified_id()),
                                    ),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(c(if active { t.ok } else { t.text_3 }))
                                    .child(if active {
                                        "active".to_string()
                                    } else {
                                        m.provider.clone()
                                    }),
                            ),
                    );
                }
                let route_tag = self
                    .state
                    .current_model_route
                    .as_deref()
                    .map(|r| format!(" · via {r}"))
                    .unwrap_or_default();
                body = body
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_2()
                            .child(div().text_xs().text_color(c(t.text_2)).child("Session Harness (provider.harness)"))
                            .child(sess_chips),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_2()
                            .child(div().text_xs().text_color(c(t.text_2)).child("Reasoning Effort"))
                            .child(effort_chips),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_2()
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .child(div().text_xs().text_color(c(t.text_2)).child(format!(
                                        "Active Model: {}{route_tag} ({} total)",
                                        self.state.current_model.as_deref().unwrap_or("Not set"),
                                        self.state.models.len()
                                    )))
                                    .child(
                                        div()
                                            .id("set-refresh-models")
                                            .px_2p5()
                                            .py_1()
                                            .rounded(px(7.0))
                                            .bg(c(t.surface_2))
                                            .hover(|s| s.bg(c(t.line_strong)))
                                            .text_xs()
                                            .text_color(c(t.text))
                                            .cursor_pointer()
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                cx.stop_propagation();
                                                let _ = this.cmd_tx.send(DaemonCommand::RefreshModels);
                                                cx.notify();
                                            }))
                                            .child("↻ Refresh catalog"),
                                    ),
                            )
                            .child(
                                div()
                                    .id("set-model-search-box")
                                    .px_3()
                                    .py_1p5()
                                    .rounded(px(8.0))
                                    .bg(c(t.code))
                                    .border_1()
                                    .border_color(c(
                                        if self.active_input == ActiveInput::SettingsModelSearch {
                                            t.accent
                                        } else {
                                            t.line
                                        },
                                    ))
                                    .text_xs()
                                    .text_color(c(if mph { t.text_3 } else { t.text }))
                                    .cursor_text()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        cx.stop_propagation();
                                        this.active_input = ActiveInput::SettingsModelSearch;
                                        window.focus(&this.focus_handle, cx);
                                        cx.notify();
                                    }))
                                    .child(msearch),
                            )
                            .child(model_rows),
                    );
            }
            SettingsPage::DecisionModels => {
                body = body
                    .child(empty_state(
                        t,
                        "Jev Decision Layer",
                        "Inspect or update any `judgment.*` setting (e.g. `judgment.enabled`, `judgment.mode`) using the live daemon config editor below.",
                    ))
                    .child(self.render_raw_config_editor(t, "judgment.enabled", cx));
            }
            SettingsPage::Safety => {
                let modes = [
                    ("ask-me", "Ask me", "Confirm commands & file writes outside safe defaults"),
                    ("jev-decides", "Jev decides", "Use the Jev decision model to classify risk"),
                    ("plan", "Plan", "Read-only planning mode"),
                    ("just-vibes", "Just vibes", "Auto-approve workspace edits; guard destructive ops"),
                    ("yolo", "YOLO", "Run without interactive confirmation"),
                ];
                let mut cards = div().flex().flex_col().gap_2();
                for (idx, (id, label, desc)) in modes.iter().enumerate() {
                    let active = self.state.permission_mode == *id;
                    let m = (*id).to_string();
                    cards = cards.child(
                        div()
                            .id(("set-perm-card", idx))
                            .p_3()
                            .rounded(px(10.0))
                            .bg(c(if active { t.surface_2 } else { t.surface }))
                            .hover(|s| s.bg(hover_bg(t)))
                            .border_1()
                            .border_color(c(if active { t.accent } else { t.line }))
                            .flex()
                            .items_center()
                            .justify_between()
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.state.permission_mode = m.clone();
                                let _ = this
                                    .cmd_tx
                                    .send(DaemonCommand::SetPermissionMode(m.clone()));
                                cx.notify();
                            }))
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .gap_0p5()
                                    .child(div().text_xs().font_weight(FontWeight::MEDIUM).text_color(c(t.text)).child(*label))
                                    .child(div().text_xs().text_color(c(t.text_3)).child(*desc)),
                            )
                            .when(active, |el| el.child(div().text_xs().text_color(c(t.accent)).child("Active"))),
                    );
                }
                body = body.child(cards);
                if !self.state.security_settings.is_empty() {
                    body = body.child(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(c(t.text_2))
                            .child("Security Posture Audit (security.settings)"),
                    );
                    for s in self.state.security_settings.iter().take(15) {
                        body = body.child(
                            div()
                                .p_2p5()
                                .rounded(px(8.0))
                                .bg(c(t.surface))
                                .border_1()
                                .border_color(c(if s.insecure { t.warn } else { t.line }))
                                .flex()
                                .items_center()
                                .justify_between()
                                .child(
                                    div()
                                        .flex()
                                        .flex_col()
                                        .child(div().text_xs().text_color(c(t.text)).child(s.key.clone()))
                                        .child(div().text_xs().text_color(c(t.text_3)).child(s.summary.clone())),
                                )
                                .child(
                                    div()
                                        .text_xs()
                                        .text_color(c(if s.insecure { t.warn } else { t.ok }))
                                        .child(s.current_state.clone()),
                                ),
                        );
                    }
                }
            }
            SettingsPage::Credentials => {
                body = body.child(stat_tile(
                    t,
                    "Local Operator Auth",
                    if self.state.daemon_authenticated {
                        "Authenticated (operator-tokens.json / env)"
                    } else {
                        "Unauthenticated"
                    },
                ));
                if self.state.account_providers.is_empty() {
                    body = body.child(empty_state(
                        t,
                        "No API-key provider snapshots loaded",
                        "CLI subscription harnesses (Claude Code, Codex, Antigravity, OpenCode) use their own CLI login.",
                    ));
                } else {
                    for p in &self.state.account_providers {
                        body = body.child(
                            div()
                                .p_3()
                                .rounded(px(10.0))
                                .bg(c(t.surface))
                                .border_1()
                                .border_color(c(t.line))
                                .flex()
                                .items_center()
                                .justify_between()
                                .child(
                                    div()
                                        .text_xs()
                                        .text_color(c(t.text))
                                        .child(format!("{} ({} models)", p.provider_id, p.model_count)),
                                )
                                .child(
                                    div()
                                        .text_xs()
                                        .text_color(c(if p.configured { t.ok } else { t.text_3 }))
                                        .child(format!("{} · {}", p.active_route, p.auth_freshness)),
                                ),
                        );
                    }
                }
            }
            SettingsPage::Tools => {
                let mut provider_rows = div().flex().flex_col().gap_2();
                let provider_specs: [(&str, &str, &[HarnessSelectionId]); 3] = [
                    (
                        "openai",
                        "OpenAI models",
                        &[
                            HarnessSelectionId::Native,
                            HarnessSelectionId::Codex,
                            HarnessSelectionId::OpenCode,
                            HarnessSelectionId::Acp,
                        ],
                    ),
                    (
                        "anthropic",
                        "Anthropic (Claude) models",
                        &[
                            HarnessSelectionId::Native,
                            HarnessSelectionId::ClaudeCode,
                            HarnessSelectionId::OpenCode,
                            HarnessSelectionId::Acp,
                        ],
                    ),
                    (
                        "google",
                        "Google (Gemini) models",
                        &[
                            HarnessSelectionId::Native,
                            HarnessSelectionId::Antigravity,
                            HarnessSelectionId::OpenCode,
                            HarnessSelectionId::Acp,
                        ],
                    ),
                ];
                for (pidx, (prov_key, prov_label, allowed)) in provider_specs.into_iter().enumerate()
                {
                    let current = self.state.provider_harness(prov_key);
                    let mut chips = div().flex().flex_wrap().gap_2();
                    for (hidx, &hid) in allowed.iter().enumerate() {
                        let active = current == hid;
                        let available = self
                            .state
                            .harnesses
                            .iter()
                            .find(|h| h.id == hid)
                            .is_some_and(|h| h.available);
                        let is_secondary = matches!(
                            hid,
                            HarnessSelectionId::OpenCode | HarnessSelectionId::Acp
                        );
                        if is_secondary && !available && !active {
                            continue;
                        }
                        let prov_owned = prov_key.to_string();
                        let label = match hid {
                            HarnessSelectionId::Native => "GoodVibes Native",
                            HarnessSelectionId::ClaudeCode => "Claude Code CLI",
                            HarnessSelectionId::Codex => "Codex CLI",
                            HarnessSelectionId::Antigravity => "Antigravity (agy)",
                            HarnessSelectionId::OpenCode => "OpenCode",
                            HarnessSelectionId::Acp => "ACP",
                        };
                        let dot = if available { glyphs::ACTIVE } else { glyphs::IDLE };
                        chips = chips.child(
                            div()
                                .id(("set-prov-h", pidx * 10 + hidx))
                                .px_3()
                                .py_1p5()
                                .rounded(px(8.0))
                                .bg(c(if active { t.primary_bg } else { t.surface }))
                                .border_1()
                                .border_color(c(t.line))
                                .text_xs()
                                .text_color(c(if active { t.primary_fg } else { t.text }))
                                .cursor_pointer()
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    let _ = this.cmd_tx.send(DaemonCommand::SetProviderHarness {
                                        provider: prov_owned.clone(),
                                        harness: hid,
                                    });
                                    cx.notify();
                                }))
                                .child(format!("{dot} {label}")),
                        );
                    }
                    provider_rows = provider_rows.child(
                        div()
                            .p_2p5()
                            .rounded(px(10.0))
                            .bg(c(t.surface))
                            .border_1()
                            .border_color(c(t.line))
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap_2()
                            .child(div().text_xs().text_color(c(t.text)).child(prov_label))
                            .child(chips),
                    );
                }
                body = body
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_2()
                            .child(div().text_xs().text_color(c(t.text_2)).child("Per-Provider CLI Harnesses (provider.harnesses — runs subscriptions concurrently)"))
                            .child(provider_rows),
                    )
                    .child(
                        div()
                            .flex()
                            .gap_3()
                            .child(stat_tile(t, "MCP Servers", format!("{}", self.state.mcp_servers.len())))
                            .child(stat_tile(t, "MCP Tools", format!("{}", self.state.mcp_tools.len())))
                            .child(stat_tile(t, "Worktrees", format!("{}", self.state.local_worktrees.len()))),
                    );
            }
            SettingsPage::Sessions => {
                body = body.child(
                    div()
                        .flex()
                        .gap_3()
                        .child(stat_tile(t, "Companion Sessions", format!("{}", self.state.sessions.len())))
                        .child(stat_tile(t, "Checkpoints", format!("{}", self.state.checkpoints.len()))),
                );
            }
            SettingsPage::Memory => {
                body = body
                    .child(
                        div()
                            .flex()
                            .gap_3()
                            .child(stat_tile(t, "Memory Records", format!("{}", self.state.memory_records.len())))
                            .child(stat_tile(t, "Knowledge Nodes", format!("{}", self.state.knowledge_nodes.len()))),
                    )
                    .child(self.render_raw_config_editor(t, "memory.enabled", cx));
            }
            SettingsPage::Account => {
                if self.state.principals.is_empty() {
                    body = body.child(empty_state(
                        t,
                        "Operator Account",
                        "No additional principals configured on this daemon.",
                    ));
                } else {
                    for p in &self.state.principals {
                        body = body.child(
                            div()
                                .p_3()
                                .rounded(px(10.0))
                                .bg(c(t.surface))
                                .border_1()
                                .border_color(c(t.line))
                                .flex()
                                .items_center()
                                .justify_between()
                                .child(div().text_xs().text_color(c(t.text)).child(p.name.clone()))
                                .child(div().text_xs().text_color(c(t.text_3)).child(p.kind.clone())),
                        );
                    }
                }
            }
            SettingsPage::Channels => {
                let voice_note = self
                    .state
                    .voice_status
                    .as_ref()
                    .map(|v| format!("{} ({} providers)", v.note, v.provider_count))
                    .unwrap_or_else(|| "Voice status not reported".into());
                body = body
                    .child(stat_tile(t, "Voice", voice_note))
                    .child(stat_tile(
                        t,
                        "Channel Route Bindings",
                        format!("{}", self.state.route_bindings.len()),
                    ));
                for b in &self.state.route_bindings {
                    body = body.child(
                        div()
                            .p_2p5()
                            .rounded(px(8.0))
                            .bg(c(t.surface))
                            .border_1()
                            .border_color(c(t.line))
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(div().text_xs().text_color(c(t.text)).child(b.title.clone().unwrap_or_else(|| b.id.clone())))
                            .child(div().text_xs().text_color(c(t.accent)).child(b.surface_kind.clone())),
                    );
                }
            }
            SettingsPage::Automation => {
                body = body.child(
                    div()
                        .flex()
                        .gap_3()
                        .child(stat_tile(t, "Automation Jobs", format!("{}", self.state.automation_jobs.len())))
                        .child(stat_tile(t, "CI Watches", format!("{}", self.state.ci_watches.len())))
                        .child(stat_tile(t, "Check-in Receipts", format!("{}", self.state.checkin_receipts.len()))),
                );
                for j in &self.state.automation_jobs {
                    body = body.child(
                        div()
                            .p_3()
                            .rounded(px(10.0))
                            .bg(c(t.surface))
                            .border_1()
                            .border_color(c(t.line))
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(div().text_xs().text_color(c(t.text)).child(j.name.clone()))
                            .child(div().text_xs().text_color(c(if j.enabled { t.ok } else { t.text_3 })).child(j.status.clone())),
                    );
                }
            }
            SettingsPage::Daemon => {
                let keep_awake_on = self
                    .state
                    .power_status
                    .as_ref()
                    .is_some_and(|p| p.keep_awake.enabled);
                let metrics_row = self.state.runtime_metrics.as_ref().map(|rm| {
                    div()
                        .flex()
                        .flex_wrap()
                        .gap_3()
                        .child(stat_tile(
                            t,
                            "LLM Turns",
                            format!("{} ok / {} err", rm.llm_success, rm.llm_error),
                        ))
                        .child(stat_tile(t, "Jev Decisions", format!("{}", rm.jev_decisions)))
                        .child(stat_tile(t, "Sandbox Runs", format!("{}", rm.sandbox_executions)))
                        .child(stat_tile(t, "HTTP 2xx", format!("{}", rm.http_2xx)))
                });
                body = body
                    .child(
                        div()
                            .flex()
                            .gap_3()
                            .child(stat_tile(t, "Daemon Endpoint", self.state.daemon_url.clone()))
                            .child(stat_tile(
                                t,
                                "Version",
                                self.state
                                    .daemon_status
                                    .as_ref()
                                    .and_then(|s| s.version.clone())
                                    .unwrap_or_else(|| "offline".into()),
                            ))
                            .child(stat_tile(t, "Paired Peers", format!("{}", self.state.remote_peers.len()))),
                    )
                    .children(metrics_row)
                    .child(
                        div()
                            .p_3()
                            .rounded(px(10.0))
                            .bg(c(t.surface))
                            .border_1()
                            .border_color(c(t.line))
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(c(t.text))
                                    .child("Keep machine awake while daemon works (power.keepAwake)"),
                            )
                            .child(
                                div()
                                    .id("set-keep-awake")
                                    .px_3()
                                    .py_1()
                                    .rounded(px(7.0))
                                    .bg(c(if keep_awake_on { t.ok_soft } else { t.surface_2 }))
                                    .text_xs()
                                    .text_color(c(if keep_awake_on { t.ok } else { t.text_2 }))
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, _, _| {
                                        let _ = this
                                            .cmd_tx
                                            .send(DaemonCommand::SetKeepAwake(!keep_awake_on));
                                    }))
                                    .child(if keep_awake_on { "Enabled" } else { "Off" }),
                            ),
                    )
                    .child(self.render_raw_config_editor(t, "provider.harnesses", cx));
            }
        }
        body
    }

    /// Raw daemon config inspector (`config.get` / `config.set`) so literally ANY
    /// GoodVibes setting key can be inspected and modified live from Settings.
    fn render_raw_config_editor(
        &self,
        t: ThemeTokens,
        placeholder_key: &'static str,
        cx: &mut Context<Self>,
    ) -> Div {
        let (key_text, key_ph) = self.config_key_buf.display_with_caret(
            placeholder_key,
            self.active_input == ActiveInput::ConfigKey,
        );
        let (val_text, val_ph) = self.config_val_buf.display_with_caret(
            "JSON value (optional — leave blank to inspect)",
            self.active_input == ActiveInput::ConfigValue,
        );

        let mut presets = div().flex().flex_wrap().gap_1p5();
        for (pidx, preset) in [
            "provider.harnesses",
            "permissions.mode",
            "provider.model",
            "power.keepAwake",
        ]
        .into_iter()
        .enumerate()
        {
            let k = preset.to_string();
            presets = presets.child(
                div()
                    .id(("cfg-preset", pidx))
                    .px_2()
                    .py_0p5()
                    .rounded(px(6.0))
                    .bg(c(t.surface_2))
                    .hover(|s| s.bg(c(t.line_strong)))
                    .text_xs()
                    .text_color(c(t.text_2))
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        cx.stop_propagation();
                        this.config_key_buf.set(k.clone());
                        let _ = this.cmd_tx.send(DaemonCommand::InspectConfigKey(k.clone()));
                        cx.notify();
                    }))
                    .child(preset),
            );
        }

        div()
            .p_3()
            .rounded(px(10.0))
            .bg(c(t.surface))
            .border_1()
            .border_color(c(t.line))
            .flex()
            .flex_col()
            .gap_2()
            .child(
                div()
                    .text_xs()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(c(t.text_2))
                    .child("Live Daemon Config Editor (config.get / config.set)"),
            )
            .child(presets)
            .child(
                div()
                    .flex()
                    .gap_2()
                    .child(
                        div()
                            .id("cfg-key-input")
                            .flex_1()
                            .px_2p5()
                            .py_1p5()
                            .rounded(px(7.0))
                            .bg(c(t.code))
                            .border_1()
                            .border_color(c(if self.active_input == ActiveInput::ConfigKey {
                                t.accent
                            } else {
                                t.line
                            }))
                            .text_xs()
                            .text_color(c(if key_ph { t.text_3 } else { t.text }))
                            .cursor_text()
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.active_input = ActiveInput::ConfigKey;
                                window.focus(&this.focus_handle, cx);
                                cx.notify();
                            }))
                            .child(key_text),
                    )
                    .child(
                        div()
                            .id("cfg-val-input")
                            .flex_1()
                            .px_2p5()
                            .py_1p5()
                            .rounded(px(7.0))
                            .bg(c(t.code))
                            .border_1()
                            .border_color(c(if self.active_input == ActiveInput::ConfigValue {
                                t.accent
                            } else {
                                t.line
                            }))
                            .text_xs()
                            .text_color(c(if val_ph { t.text_3 } else { t.text }))
                            .cursor_text()
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.active_input = ActiveInput::ConfigValue;
                                window.focus(&this.focus_handle, cx);
                                cx.notify();
                            }))
                            .child(val_text),
                    )
                    .child(
                        div()
                            .id("cfg-get-btn")
                            .px_3()
                            .py_1p5()
                            .rounded(px(7.0))
                            .bg(c(t.surface_2))
                            .hover(|s| s.bg(c(t.line_strong)))
                            .text_xs()
                            .text_color(c(t.text))
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, _| {
                                let k = if this.config_key_buf.value.trim().is_empty() {
                                    placeholder_key.to_string()
                                } else {
                                    this.config_key_buf.value.trim().to_string()
                                };
                                let _ = this.cmd_tx.send(DaemonCommand::InspectConfigKey(k));
                            }))
                            .child("Read"),
                    )
                    .child(
                        div()
                            .id("cfg-set-btn")
                            .px_3()
                            .py_1p5()
                            .rounded(px(7.0))
                            .bg(c(t.primary_bg))
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(c(t.primary_fg))
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, _| {
                                let k = if this.config_key_buf.value.trim().is_empty() {
                                    placeholder_key.to_string()
                                } else {
                                    this.config_key_buf.value.trim().to_string()
                                };
                                let v = this.config_val_buf.value.clone();
                                if !v.trim().is_empty() {
                                    let _ = this.cmd_tx.send(DaemonCommand::SetConfigKey {
                                        key: k,
                                        raw_json: v,
                                    });
                                }
                            }))
                            .child("Save"),
                    ),
            )
            .when_some(self.state.config_inspect_result.clone(), |el, out| {
                el.child(
                    div()
                        .p_2()
                        .rounded(px(7.0))
                        .bg(c(t.code))
                        .text_xs()
                        .text_color(c(t.accent))
                        .child(out),
                )
            })
    }
}
