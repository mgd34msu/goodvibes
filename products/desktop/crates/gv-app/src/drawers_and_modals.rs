//! Right-hand Collapsible Drawers (`Fleet`, `Diff` + Checkpoints & Rewind,
//! `Approvals`, `Embedded PTY Terminal`), unified `Ctrl+K` Command Palette,
//! and the full 13-Topic Settings Dialog matching GoodVibes WebUI.

use gpui::prelude::FluentBuilder;
use gpui::{
    AnyElement, ClipboardItem, Context, Div, FontWeight, InteractiveElement, IntoElement,
    ParentElement, StatefulInteractiveElement, Styled, div, px,
};
use gv_diff::{DiffLineKind, format_review_comments_prompt};
use gv_protocol::HarnessSelectionId;
use gv_state::{ConfirmAction, NavSection, RightPanel, SettingsPage};
use gv_theme::{Density, ThemeMode, ThemeTokens, glyphs, layout};

use crate::daemon_worker::DaemonCommand;
use crate::icons::{Icon, icon};
use crate::views::{
    c, empty_state, hover_bg, kbd_chip, modal_shadow, stat_tile, status_dot, toggle_switch,
};
use crate::{ActiveInput, GoodVibesDesktop, filtered_palette_commands};

fn settings_page_icon(page: SettingsPage) -> Icon {
    match page {
        SettingsPage::LookAndFeel => Icon::Sliders,
        SettingsPage::Models => Icon::Cpu,
        SettingsPage::DecisionModels => Icon::Zap,
        SettingsPage::Safety => Icon::ShieldCheck,
        SettingsPage::Credentials => Icon::Key,
        SettingsPage::Tools => Icon::Wrench,
        SettingsPage::Sessions => Icon::Layers,
        SettingsPage::Memory => Icon::BookOpen,
        SettingsPage::Account => Icon::User,
        SettingsPage::Channels => Icon::Mail,
        SettingsPage::Automation => Icon::Clock,
        SettingsPage::Payments => Icon::CreditCard,
        SettingsPage::Daemon => Icon::Globe,
    }
}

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
            .pb_2p5()
            .border_b_1()
            .border_color(c(t.line))
            .child(
                div()
                    .text_size(px(15.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(c(t.text))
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
                            .w(px(26.0))
                            .h(px(26.0))
                            .rounded(px(6.0))
                            .hover(|s| s.bg(hover_bg(t)))
                            .flex()
                            .items_center()
                            .justify_center()
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.toggle_panel(this.state.right_panel, cx);
                            }))
                            .child(icon(Icon::X, 14.0, t.text_3)),
                    ),
            )
    }

    fn render_fleet_drawer(&self, t: ThemeTokens, cx: &mut Context<Self>) -> Div {
        let rows = self.state.fleet_tree_rows();
        let hidden_bg = self.state.hidden_background_fleet_count();
        let mut list = div().flex().flex_col().gap_2();
        if rows.is_empty() {
            list = list.child(empty_state(
                t,
                "Nothing running right now",
                "Active agents, contracts, and open external harnesses appear here.",
            ));
        } else {
            for (idx, row) in rows.iter().enumerate() {
                let n = &row.node;
                let selected = self.state.selected_fleet_node_id.as_deref() == Some(n.id.as_str());
                let nid_sel = n.id.clone();
                let nid_steer = n.id.clone();
                let nid_stop = n.id.clone();
                let (glyph, col) = match n.state.as_str() {
                    "done" | "completed" => (glyphs::SUCCESS, t.ok),
                    "failed" | "killed" | "interrupted" | "cancelled" | "stopped" => {
                        (glyphs::FAILURE, t.bad)
                    }
                    "awaiting-approval" | "waiting-approval" | "waiting-user" | "stalled" => {
                        (glyphs::WARN, t.warn)
                    }
                    "idle" | "paused" => (glyphs::ACTIVE, t.text_3),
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
                                                .text_color(c(if n.is_hidden_background_by_default() {
                                                    t.text_2
                                                } else {
                                                    t.text
                                                }))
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
                                        .child(n.display_subtitle()),
                                )
                                .child(
                                    div()
                                        .flex()
                                        .gap_1()
                                        .when(
                                            n.capabilities.steerable
                                                && n.kind != "observed-external",
                                            |el| {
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
                                        .when(n.capabilities.killable && !n.is_system_service(), |el| {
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
        if hidden_bg > 0 {
            let showing = self.state.show_system_fleet;
            let toggle_label = if showing {
                format!("Hide background services ({hidden_bg}) ⌄")
            } else {
                format!("Background services ({hidden_bg} hidden) ›")
            };
            list = list.child(
                div()
                    .id("fleet-drawer-toggle-system")
                    .mt_1()
                    .px_2()
                    .py_1p5()
                    .rounded(px(7.0))
                    .hover(|s| s.bg(hover_bg(t)))
                    .text_xs()
                    .text_color(c(t.text_3))
                    .cursor_pointer()
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.state.show_system_fleet = !this.state.show_system_fleet;
                        this.prune_stale_fleet_targets();
                        cx.notify();
                    }))
                    .child(toggle_label),
            );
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
                "Fleet",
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
            let total_files = self.state.diff_files.len();
            let file_limit = if self.state.diff_show_all_files {
                total_files
            } else {
                20
            };
            for (f_idx, file) in self.state.diff_files.iter().take(file_limit).enumerate() {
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
                            .px_1()
                            .rounded(px(5.0))
                            .hover(|s| s.bg(hover_bg(t)))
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
                                    .flex()
                                    .items_center()
                                    .gap_1p5()
                                    .child(icon(
                                        if is_expanded {
                                            Icon::ChevronDown
                                        } else {
                                            Icon::ChevronRight
                                        },
                                        13.0,
                                        t.text_3,
                                    ))
                                    .child(
                                        div()
                                            .flex_1()
                                            .min_w(px(0.0))
                                            .overflow_hidden()
                                            .font_family("monospace")
                                            .text_size(px(12.0))
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(c(t.text))
                                            .child(file.path.clone()),
                                    ),
                            )
                            .child(
                                div()
                                    .flex_none()
                                    .flex()
                                    .items_center()
                                    .gap_1()
                                    .font_family("monospace")
                                    .text_size(px(11.5))
                                    .child(
                                        div()
                                            .text_color(c(t.ok))
                                            .child(format!("+{}", file.additions)),
                                    )
                                    .child(
                                        div()
                                            .text_color(c(t.bad))
                                            .child(format!("-{}", file.deletions)),
                                    ),
                            ),
                    );
                if is_expanded {
                    let max_hunks = if self.state.diff_show_all_files {
                        file.hunks.len()
                    } else {
                        8
                    };
                    for (h_idx, hunk) in file.hunks.iter().take(max_hunks).enumerate() {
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
                                .px_1p5()
                                .rounded(px(4.0))
                                .bg(c(t.surface))
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w(px(0.0))
                                        .font_family("monospace")
                                        .text_size(px(11.5))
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
                                        .text_size(px(11.5))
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
                        let max_lines = if self.state.diff_show_all_files {
                            hunk.lines.len()
                        } else {
                            40
                        };
                        let mut lines_wrap = div()
                            .id(("diff-hunk-scroll", f_idx * 100 + h_idx))
                            .w_full()
                            .overflow_x_scroll()
                            .flex()
                            .flex_col();
                        for (l_idx, line) in hunk.lines.iter().take(max_lines).enumerate() {
                            let (prefix, color) = match line.kind {
                                DiffLineKind::Add => ("+", t.ok),
                                DiffLineKind::Remove => ("-", t.bad),
                                DiffLineKind::Context => (" ", t.text_2),
                            };
                            let line_num = line.new_line.or(line.old_line).unwrap_or(1);
                            let file_path = file.path.clone();
                            let row_id = f_idx * 10000 + h_idx * 1000 + l_idx;
                            lines_wrap = lines_wrap.child(
                                div()
                                    .id(("diff-ln", row_id))
                                    .px_1()
                                    .rounded(px(4.0))
                                    .hover(|s| s.bg(hover_bg(t)))
                                    .font_family("monospace")
                                    .text_size(px(12.0))
                                    .line_height(px(18.0))
                                    .whitespace_nowrap()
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
                        hunk_box = hunk_box.child(lines_wrap);
                        if hunk.lines.len() > max_lines {
                            hunk_box = hunk_box.child(
                                div()
                                    .px_2()
                                    .py_0p5()
                                    .text_size(px(11.5))
                                    .text_color(c(t.text_3))
                                    .child(format!(
                                        "… {} more lines (expand full diff below)",
                                        hunk.lines.len() - max_lines
                                    )),
                            );
                        }
                    }
                }
                files_col = files_col.child(hunk_box);
            }
            if total_files > 20 || self.state.diff_show_all_files {
                files_col = files_col.child(
                    div()
                        .id("diff-toggle-show-all")
                        .px_3()
                        .py_1p5()
                        .rounded(px(8.0))
                        .bg(c(t.surface))
                        .hover(|s| s.bg(hover_bg(t)))
                        .border_1()
                        .border_color(c(t.line))
                        .text_size(px(12.0))
                        .text_color(c(t.text_2))
                        .cursor_pointer()
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.state.diff_show_all_files = !this.state.diff_show_all_files;
                            cx.notify();
                        }))
                        .child(if self.state.diff_show_all_files {
                            "Collapse diff limits".to_string()
                        } else {
                            format!("Show all {total_files} files & full hunks")
                        }),
                );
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
            let turn_id = plan.turn_id.clone();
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
                                        turn_id: turn_id.clone(),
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
        let mut scope_seg = div()
            .flex()
            .items_center()
            .gap(px(2.0))
            .p(px(2.0))
            .rounded(px(7.0))
            .bg(c(t.surface_2));
        for (sidx, (sval, slbl)) in [("both", "Both"), ("files", "Files"), ("conversation", "Chat")]
            .into_iter()
            .enumerate()
        {
            let active = self.state.rewind_scope == sval;
            let sval_owned = sval.to_string();
            scope_seg = scope_seg.child(
                div()
                    .id(("rewind-scope", sidx))
                    .px_1p5()
                    .py_0p5()
                    .rounded(px(5.0))
                    .bg(c(if active { t.surface } else { t.surface_2 }))
                    .text_size(px(11.0))
                    .text_color(c(if active { t.text } else { t.text_3 }))
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.state.rewind_scope = sval_owned.clone();
                        cx.notify();
                    }))
                    .child(slbl),
            );
        }
        let actions = div()
            .flex()
            .items_center()
            .gap_1()
            .when(
                can_rewind && self.state.rewind_undo_snapshot_id.is_some(),
                |el| {
                    el.child(
                        div()
                            .id("undo-rewind-btn")
                            .px_2()
                            .py_1()
                            .rounded(px(6.0))
                            .bg(c(t.surface_2))
                            .hover(|s| s.bg(hover_bg(t)))
                            .text_size(px(11.5))
                            .text_color(c(t.accent))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, _| {
                                if let Some(sid) = this.state.active_session_id.clone()
                                    && let Some(snap_id) =
                                        this.state.rewind_undo_snapshot_id.clone()
                                {
                                    let _ = this.cmd_tx.send(DaemonCommand::UndoRewind {
                                        session_id: sid,
                                        undo_snapshot_id: snap_id,
                                    });
                                }
                            }))
                            .child("Undo"),
                    )
                },
            )
            .when(can_rewind, |el| {
                el.child(scope_seg).child(
                    div()
                        .id("preview-rewind-btn")
                        .px_2()
                        .py_1()
                        .rounded(px(6.0))
                        .bg(c(t.surface))
                        .hover(|s| s.bg(hover_bg(t)))
                        .border_1()
                        .border_color(c(t.line))
                        .text_size(px(11.5))
                        .text_color(c(t.text_2))
                        .cursor_pointer()
                        .on_click(cx.listener(|this, _, _, _| {
                            if let Some(sid) = this.state.active_session_id.clone() {
                                let _ = this.cmd_tx.send(DaemonCommand::PreviewRewind {
                                    session_id: sid,
                                    scope: this.state.rewind_scope.clone(),
                                    turn_id: None,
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
                            this.send_new_chat_prompt(prompt, cx);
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
                format!("Diff ({} files)", self.state.diff_files.len()),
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
        let fleet_attn = self.state.fleet_attention_nodes();
        let mut list = div().flex().flex_col().gap_2();
        if self.state.approvals.is_empty() && fleet_attn.is_empty() {
            list = list.child(empty_state(
                t,
                "No pending approvals",
                "Commands, risky edits, and services needing your attention appear here.",
            ));
        } else {
            for (idx, node) in fleet_attn.iter().enumerate() {
                let nid_open = node.id.clone();
                let nid_resume = node.id.clone();
                let detail = node
                    .needs_attention
                    .as_ref()
                    .map(|a| a.detail.clone())
                    .filter(|d| !d.trim().is_empty())
                    .unwrap_or_else(|| {
                        if node.state == "stalled" {
                            format!("{} stopped answering", node.label)
                        } else {
                            format!("{} is {}", node.label, node.state)
                        }
                    });
                let border_col = if node.state == "failed" { t.bad } else { t.warn };
                list = list.child(
                    div()
                        .p_3()
                        .rounded(px(10.0))
                        .bg(c(t.surface))
                        .border_1()
                        .border_color(c(border_col))
                        .flex()
                        .flex_col()
                        .gap_2()
                        .child(
                            div()
                                .text_xs()
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(c(t.text))
                                .child(node.label.clone()),
                        )
                        .child(
                            div()
                                .p_2()
                                .rounded(px(6.0))
                                .bg(c(t.code))
                                .text_xs()
                                .text_color(c(t.text_2))
                                .child(detail),
                        )
                        .child(
                            div()
                                .flex()
                                .gap_1p5()
                                .child(
                                    div()
                                        .id(("appr-fleet-open", idx))
                                        .px_2p5()
                                        .py_1()
                                        .rounded(px(6.0))
                                        .bg(c(t.surface_2))
                                        .hover(|s| s.bg(hover_bg(t)))
                                        .text_xs()
                                        .text_color(c(t.text))
                                        .cursor_pointer()
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.state.selected_fleet_node_id =
                                                Some(nid_open.clone());
                                            this.state.right_panel = RightPanel::Fleet;
                                            cx.notify();
                                        }))
                                        .child("Inspect"),
                                )
                                .when(node.capabilities.resumable, |el| {
                                    el.child(
                                        div()
                                            .id(("appr-fleet-resume", idx))
                                            .px_2p5()
                                            .py_1()
                                            .rounded(px(6.0))
                                            .bg(c(t.accent_soft))
                                            .hover(|s| s.bg(hover_bg(t)))
                                            .text_xs()
                                            .text_color(c(t.accent))
                                            .cursor_pointer()
                                            .on_click(cx.listener(move |this, _, _, _| {
                                                let _ = this.cmd_tx.send(
                                                    DaemonCommand::ResumeFleetNode(
                                                        nid_resume.clone(),
                                                    ),
                                                );
                                            }))
                                            .child("Restart"),
                                    )
                                }),
                        ),
                );
            }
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
                                                remember_tier: None,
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
                                                remember_tier: Some("session".into()),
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
                                                reason: None,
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
            .child(self.drawer_header(t, "Waiting for you", None, cx))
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
            for line in self.pty_lines.iter().rev().take(60).rev() {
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
                            this.send_new_chat_prompt(tail, cx);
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
                "Terminal",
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

        let mut items = div().flex().flex_col().gap(px(2.0));
        for (idx, (cmd_id, title, desc)) in commands.into_iter().enumerate() {
            let selected = idx == sel_idx;
            items = items.child(
                div()
                    .id(("pal-item", idx))
                    .px_3()
                    .py_2()
                    .rounded(px(8.0))
                    .border_l_2()
                    .border_color(c(if selected { t.accent } else { t.glass_solid }))
                    .bg(c(if selected { t.surface_2 } else { t.glass_solid }))
                    .hover(|s| s.bg(hover_bg(t)))
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, window, cx| {
                        cx.stop_propagation();
                        this.execute_palette_command(cmd_id, window, cx);
                    }))
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_3()
                    .child(
                        div()
                            .text_size(px(13.5))
                            .font_weight(if selected {
                                FontWeight::MEDIUM
                            } else {
                                FontWeight::NORMAL
                            })
                            .text_color(c(t.text))
                            .child(title),
                    )
                    .child(
                        div()
                            .text_size(px(12.0))
                            .text_color(c(t.text_3))
                            .child(desc),
                    ),
            );
        }

        if !self.palette_buf.value.trim().is_empty() && !self.state.session_search_hits.is_empty() {
            items = items.child(
                div()
                    .pt_2()
                    .pb_1()
                    .px_3()
                    .text_size(px(11.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(c(t.text_3))
                    .child("Matching chats"),
            );
            for (hidx, hit) in self.state.session_search_hits.iter().take(8).enumerate() {
                let sid = hit.session_id.clone();
                let snippet = if !hit.snippet.trim().is_empty() {
                    hit.snippet.clone()
                } else {
                    hit.session_id.clone()
                };
                items = items.child(
                    div()
                        .id(("pal-hit", hidx))
                        .px_3()
                        .py_2()
                        .rounded(px(8.0))
                        .hover(|s| s.bg(hover_bg(t)))
                        .cursor_pointer()
                        .on_click(cx.listener(move |this, _, _, cx| {
                            cx.stop_propagation();
                            this.state.command_palette_open = false;
                            this.state.session_search_hits.clear();
                            this.state.renaming_session_id = None;
                            this.state.active_section = NavSection::Chat;
                            this.active_input = ActiveInput::Composer;
                            let _ = this.cmd_tx.send(DaemonCommand::SelectSession {
                                session_id: sid.clone(),
                            });
                            cx.notify();
                        }))
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap_3()
                        .child(
                            div()
                                .flex_1()
                                .min_w(px(0.0))
                                .text_size(px(13.0))
                                .text_color(c(t.text))
                                .child(snippet),
                        )
                        .child(
                            div()
                                .text_size(px(11.5))
                                .text_color(c(t.text_3))
                                .child("Chat"),
                        ),
                );
            }
        }

        let dialog_w = (viewport_w - 40.0).clamp(340.0, 620.0);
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
                        .occlude()
                        .bg(c(t.scrim))
                        .on_click(cx.listener(|this, _, _, cx| {
                            cx.stop_propagation();
                            this.state.command_palette_open = false;
                            this.state.session_search_hits.clear();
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
                        .p_3p5()
                        .rounded(px(16.0))
                        .bg(c(t.glass_solid))
                        .border_1()
                        .border_color(c(t.line_strong))
                        .shadow(modal_shadow())
                        .occlude()
                        .flex()
                        .flex_col()
                        .gap_2p5()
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
                                .flex()
                                .items_center()
                                .gap_2()
                                .text_size(px(14.0))
                                .text_color(c(if is_ph { t.text_3 } else { t.text }))
                                .cursor_text()
                                .on_click(cx.listener(|this, _, window, cx| {
                                    cx.stop_propagation();
                                    this.active_input = ActiveInput::CommandPalette;
                                    window.focus(&this.focus_handle, cx);
                                    cx.notify();
                                }))
                                .child(icon(Icon::Search, 15.0, t.text_3))
                                .child(query_text),
                        )
                        .child(
                            div()
                                .id("palette-items-scroll")
                                .max_h(px(360.0))
                                .overflow_y_scroll()
                                .child(items),
                        )
                        .child(
                            div()
                                .pt_2()
                                .border_t_1()
                                .border_color(c(t.line))
                                .flex()
                                .items_center()
                                .justify_between()
                                .text_size(px(11.5))
                                .text_color(c(t.text_3))
                                .child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .gap_2()
                                        .child(kbd_chip("↑↓", t))
                                        .child("Navigate")
                                        .child(kbd_chip("↵", t))
                                        .child("Open"),
                                )
                                .child(kbd_chip("Esc", t)),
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
                    .px_2p5()
                    .py_2()
                    .rounded(px(8.0))
                    .bg(c(if active { t.surface_2 } else { t.sidebar }))
                    .hover(|s| s.bg(if active { c(t.surface_2) } else { hover_bg(t) }))
                    .flex()
                    .items_center()
                    .gap_2p5()
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        cx.stop_propagation();
                        this.state.settings_page = page;
                        if page != SettingsPage::Models {
                            this.state.harness_code_target = None;
                            if matches!(
                                this.active_input,
                                ActiveInput::HarnessAuthCode | ActiveInput::SettingsModelSearch
                            ) {
                                this.active_input = ActiveInput::Composer;
                            }
                        }
                        if !matches!(
                            page,
                            SettingsPage::DecisionModels
                                | SettingsPage::Memory
                                | SettingsPage::Daemon
                        ) && matches!(
                            this.active_input,
                            ActiveInput::ConfigKey | ActiveInput::ConfigValue
                        ) {
                            this.active_input = ActiveInput::Composer;
                        }
                        if page != SettingsPage::Credentials
                            && matches!(
                                this.active_input,
                                ActiveInput::CredentialKey | ActiveInput::CredentialVal
                            )
                        {
                            this.active_input = ActiveInput::Composer;
                        }
                        if page != SettingsPage::Account
                            && matches!(
                                this.active_input,
                                ActiveInput::ProfileVal | ActiveInput::PrincipalName
                            )
                        {
                            this.active_input = ActiveInput::Composer;
                        }
                        cx.notify();
                    }))
                    .child(icon(
                        settings_page_icon(page),
                        15.0,
                        if active { t.text } else { t.text_3 },
                    ))
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .flex()
                            .flex_col()
                            .gap(px(1.0))
                            .child(
                                div()
                                    .text_size(px(13.0))
                                    .font_weight(if active {
                                        FontWeight::MEDIUM
                                    } else {
                                        FontWeight::NORMAL
                                    })
                                    .text_color(c(if active { t.text } else { t.text_2 }))
                                    .child(page.label()),
                            )
                            .child(
                                div()
                                    .text_size(px(11.0))
                                    .text_color(c(t.text_3))
                                    .child(page.subtitle()),
                            ),
                    ),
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
                        .occlude()
                        .bg(c(t.scrim))
                        .on_click(cx.listener(|this, _, _, cx| {
                            cx.stop_propagation();
                            this.close_settings_modal();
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
                        .shadow(modal_shadow())
                        .occlude()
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
                                                        .text_size(px(20.0))
                                                        .line_height(px(26.0))
                                                        .font_weight(FontWeight::SEMIBOLD)
                                                        .text_color(c(t.text))
                                                        .child(self.state.settings_page.label()),
                                                )
                                                .child(
                                                    div()
                                                        .text_size(px(13.0))
                                                        .text_color(c(t.text_3))
                                                        .child(self.state.settings_page.description()),
                                                ),
                                        )
                                        .child(
                                            div()
                                                .id("close-settings")
                                                .w(px(30.0))
                                                .h(px(30.0))
                                                .rounded(px(8.0))
                                                .hover(|s| s.bg(hover_bg(t)))
                                                .flex()
                                                .items_center()
                                                .justify_center()
                                                .cursor_pointer()
                                                .on_click(cx.listener(|this, _, _, cx| {
                                                    this.close_settings_modal();
                                                    cx.notify();
                                                }))
                                                .child(icon(Icon::X, 16.0, t.text_3)),
                                        ),
                                )
                                .when_some(self.state.status_notice.clone(), |col, notice| {
                                    col.child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .justify_between()
                                            .gap_2()
                                            .px_3()
                                            .py_1p5()
                                            .rounded(px(8.0))
                                            .bg(c(t.surface_2))
                                            .border_1()
                                            .border_color(c(t.line_strong))
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .text_color(c(t.text_2))
                                                    .child(notice),
                                            )
                                            .child(
                                                div()
                                                    .id("dismiss-settings-notice")
                                                    .px_1p5()
                                                    .text_xs()
                                                    .text_color(c(t.text_3))
                                                    .cursor_pointer()
                                                    .on_click(cx.listener(|this, _, _, cx| {
                                                        cx.stop_propagation();
                                                        this.state.status_notice = None;
                                                        cx.notify();
                                                    }))
                                                    .child("×"),
                                            ),
                                    )
                                })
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
                // Unified WebUI recessed segmented control for Theme
                let mut theme_track = div()
                    .flex()
                    .items_center()
                    .gap(px(2.0))
                    .p(px(3.0))
                    .rounded(px(9.0))
                    .bg(c(t.surface_2));
                for (idx, mode) in [ThemeMode::Dark, ThemeMode::Light, ThemeMode::Neon]
                    .into_iter()
                    .enumerate()
                {
                    let active = self.state.theme_mode == mode;
                    theme_track = theme_track.child(
                        div()
                            .id(("set-theme", idx))
                            .px_3p5()
                            .py_1p5()
                            .rounded(px(7.0))
                            .bg(c(if active { t.surface } else { t.surface_2 }))
                            .hover(|s| s.bg(if active { c(t.surface) } else { hover_bg(t) }))
                            .text_size(px(13.0))
                            .font_weight(if active {
                                FontWeight::MEDIUM
                            } else {
                                FontWeight::NORMAL
                            })
                            .text_color(c(if active { t.text } else { t.text_3 }))
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.state.theme_mode = mode;
                                cx.notify();
                            }))
                            .child(mode.label()),
                    );
                }
                let mut density_track = div()
                    .flex()
                    .items_center()
                    .gap(px(2.0))
                    .p(px(3.0))
                    .rounded(px(9.0))
                    .bg(c(t.surface_2));
                for (idx, d) in [Density::Comfortable, Density::Compact]
                    .into_iter()
                    .enumerate()
                {
                    let active = self.state.density == d;
                    let label = match d {
                        Density::Comfortable => "Comfortable",
                        Density::Compact => "Compact",
                    };
                    density_track = density_track.child(
                        div()
                            .id(("set-density", idx))
                            .px_3p5()
                            .py_1p5()
                            .rounded(px(7.0))
                            .bg(c(if active { t.surface } else { t.surface_2 }))
                            .hover(|s| s.bg(if active { c(t.surface) } else { hover_bg(t) }))
                            .text_size(px(13.0))
                            .font_weight(if active {
                                FontWeight::MEDIUM
                            } else {
                                FontWeight::NORMAL
                            })
                            .text_color(c(if active { t.text } else { t.text_3 }))
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.state.density = d;
                                cx.notify();
                            }))
                            .child(label),
                    );
                }

                let settings_row = |title: &'static str, desc: &'static str, control: AnyElement| {
                    div()
                        .py_3()
                        .border_b_1()
                        .border_color(c(t.line))
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap_4()
                        .child(
                            div()
                                .flex_1()
                                .min_w(px(0.0))
                                .flex()
                                .flex_col()
                                .gap_0p5()
                                .child(
                                    div()
                                        .text_size(px(13.5))
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(c(t.text))
                                        .child(title),
                                )
                                .child(
                                    div()
                                        .text_size(px(12.0))
                                        .text_color(c(t.text_3))
                                        .child(desc),
                                ),
                        )
                        .child(control)
                };

                let show_thinking = self.state.show_thinking;
                let show_lines = self.state.show_code_line_numbers;
                body = body
                    .child(settings_row(
                        "Appearance",
                        "Choose Dark, Light, or GoodVibes Neon.",
                        theme_track.into_any_element(),
                    ))
                    .child(settings_row(
                        "Interface density",
                        "Tighten padding across navigation, lists, and messages.",
                        density_track.into_any_element(),
                    ))
                    .child(settings_row(
                        "Keep sidebar open alongside drawers",
                        "Pin the left sidebar open even when Fleet, Diff, or Terminal is expanded.",
                        div()
                            .id("set-pin-toggle")
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.state.sidebar_pinned = !this.state.sidebar_pinned;
                                cx.notify();
                            }))
                            .child(toggle_switch(self.state.sidebar_pinned, t))
                            .into_any_element(),
                    ))
                    .child(settings_row(
                        "Show model reasoning & thinking",
                        "Display thinking blocks in chat turns (syncs display.showThinking).",
                        div()
                            .id("set-thinking-toggle")
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                let next = !show_thinking;
                                this.state.show_thinking = next;
                                let _ = this.cmd_tx.send(DaemonCommand::SetConfigKey {
                                    key: "display.showThinking".into(),
                                    raw_json: if next { "true" } else { "false" }.into(),
                                });
                                cx.notify();
                            }))
                            .child(toggle_switch(show_thinking, t))
                            .into_any_element(),
                    ))
                    .child(settings_row(
                        "Code block line numbers",
                        "Show line numbers inside fenced code blocks.",
                        div()
                            .id("set-code-lines-toggle")
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.state.show_code_line_numbers = !show_lines;
                                cx.notify();
                            }))
                            .child(toggle_switch(show_lines, t))
                            .into_any_element(),
                    ));
            }
            SettingsPage::Models => {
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

                // Subscription Harnesses (Claude Code SDK-over-CLI, Muse Code MSP):
                // in-app OAuth sign-in / code paste / sign-out (Claude Code), live quota bars,
                // and dynamic model + effort/thinking discovery. Antigravity is paused.
                let mut sub_cards = div().flex().flex_col().gap_2();
                for (sidx, (sub_harness, sub_provider, sub_label, supports_in_app_auth)) in [
                    (
                        HarnessSelectionId::ClaudeCode,
                        "anthropic",
                        "Claude Code (claude-agent-sdk)",
                        true,
                    ),
                    (
                        HarnessSelectionId::Muse,
                        "meta",
                        "Muse Code (muse serve)",
                        false,
                    ),
                ]
                .into_iter()
                .enumerate()
                {
                    let hkey = sub_harness.as_str();
                    let status = self.state.harness_auth_status.get(hkey).cloned();
                    let flow = self.state.harness_auth_flows.get(hkey).cloned();
                    let usage = self.state.harness_usage.get(hkey).cloned();
                    let discovered_models = self
                        .state
                        .harness_models
                        .get(hkey)
                        .cloned()
                        .unwrap_or_default();
                    let is_available = status.as_ref().map_or_else(
                        || {
                            self.state
                                .harnesses
                                .iter()
                                .any(|h| h.id == sub_harness && h.available)
                        },
                        |s| s.available,
                    );
                    let is_logged_in = status.as_ref().is_some_and(|s| s.logged_in);
                    let plan_badge = status
                        .as_ref()
                        .and_then(|s| s.account.as_ref())
                        .and_then(|a| {
                            a.plan_label
                                .clone()
                                .or_else(|| a.email.clone())
                                .or_else(|| a.subscription_type.clone())
                        })
                        .unwrap_or_else(|| {
                            if !is_available {
                                "CLI not installed".to_string()
                            } else if !supports_in_app_auth {
                                "CLI ready (muse login)".to_string()
                            } else if is_logged_in {
                                "Signed in".to_string()
                            } else {
                                "Not signed in".to_string()
                            }
                        });

                    let mut card = div()
                        .id(("sub-harness-card", sidx))
                        .p_3()
                        .rounded(px(10.0))
                        .bg(c(t.surface))
                        .border_1()
                        .border_color(c(if is_logged_in { t.ok } else { t.line }))
                        .flex()
                        .flex_col()
                        .gap_2()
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
                                        .flex_wrap()
                                        .items_center()
                                        .gap_2()
                                        .child(
                                            div()
                                                .text_xs()
                                                .text_color(c(t.text))
                                                .child(sub_label),
                                        )
                                        .child(
                                            div()
                                                .px_2()
                                                .py_0p5()
                                                .rounded(px(6.0))
                                                .bg(c(if is_logged_in {
                                                    t.ok_soft
                                                } else {
                                                    t.surface_2
                                                }))
                                                .text_xs()
                                                .text_color(c(if is_logged_in {
                                                    t.ok
                                                } else {
                                                    t.text_3
                                                }))
                                                .child(plan_badge),
                                        ),
                                )
                                .child(
                                    div()
                                        .flex()
                                        .flex_wrap()
                                        .items_center()
                                        .gap_1p5()
                                        .child(
                                            div()
                                                .id(("sub-refresh", sidx))
                                                .flex_none()
                                                .px_2()
                                                .py_1()
                                                .rounded(px(6.0))
                                                .bg(c(t.surface_2))
                                                .hover(|s| s.bg(c(t.line_strong)))
                                                .text_xs()
                                                .text_color(c(t.text))
                                                .cursor_pointer()
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    cx.stop_propagation();
                                                    let _ = this.cmd_tx.send(
                                                        DaemonCommand::RefreshHarnessSubscription {
                                                            harness: sub_harness,
                                                            force_refresh: true,
                                                        },
                                                    );
                                                    cx.notify();
                                                }))
                                                .child("↻ Limits & models"),
                                        )
                                        .when(supports_in_app_auth && is_available && !is_logged_in, |row| {
                                            row.child(
                                                div()
                                                    .id(("sub-signin", sidx))
                                                    .flex_none()
                                                    .px_2p5()
                                                    .py_1()
                                                    .rounded(px(6.0))
                                                    .bg(c(t.primary_bg))
                                                    .text_xs()
                                                    .text_color(c(t.primary_fg))
                                                    .cursor_pointer()
                                                    .on_click(cx.listener(
                                                        move |this, _, _, cx| {
                                                            cx.stop_propagation();
                                                            let method = match sub_harness {
                                                                HarnessSelectionId::ClaudeCode => {
                                                                    Some("claudeai".to_string())
                                                                }
                                                                _ => None,
                                                            };
                                                            let _ = this.cmd_tx.send(
                                                                DaemonCommand::StartHarnessAuth {
                                                                    harness: sub_harness,
                                                                    method_id: method,
                                                                },
                                                            );
                                                            cx.notify();
                                                        },
                                                    ))
                                                    .child("Sign in"),
                                            )
                                        })
                                        .when(supports_in_app_auth && is_logged_in, |row| {
                                            row.child(
                                                div()
                                                    .id(("sub-signout", sidx))
                                                    .flex_none()
                                                    .px_2()
                                                    .py_1()
                                                    .rounded(px(6.0))
                                                    .bg(c(t.surface_2))
                                                    .hover(|s| s.bg(c(t.bad_soft)))
                                                    .text_xs()
                                                    .text_color(c(t.bad))
                                                    .cursor_pointer()
                                                    .on_click(cx.listener(
                                                        move |this, _, _, cx| {
                                                            cx.stop_propagation();
                                                            let _ = this.cmd_tx.send(
                                                                DaemonCommand::LogoutHarnessAuth {
                                                                    harness: sub_harness,
                                                                },
                                                            );
                                                            cx.notify();
                                                        },
                                                    ))
                                                    .child("Sign out"),
                                            )
                                        }),
                                ),
                        );

                    // Status message for terminal-authenticated harnesses (e.g. Muse Code `muse login`)
                    if !supports_in_app_auth
                        && let Some(msg) = status.as_ref().and_then(|s| s.message.as_deref())
                    {
                        card = card.child(
                            div()
                                .text_xs()
                                .text_color(c(t.text_3))
                                .child(msg.to_string()),
                        );
                    }

                    // Failed OAuth flow banner so errors never silently vanish
                    if let Some(failed_flow) = flow.as_ref()
                        && failed_flow.phase == "failed"
                        && let Some(msg) = failed_flow.message.as_deref()
                    {
                        card = card.child(
                            div()
                                .p_2()
                                .rounded(px(8.0))
                                .bg(c(t.surface_2))
                                .border_1()
                                .border_color(c(t.bad))
                                .text_xs()
                                .text_color(c(t.bad))
                                .child(msg.to_string()),
                        );
                    }

                    // Active OAuth flow controls (strictly validated HTTPS URL + per-harness code paste + cancel)
                    if supports_in_app_auth
                        && let Some(active_flow) = flow
                        && matches!(
                            active_flow.phase.as_str(),
                            "starting" | "waiting" | "verifying"
                        )
                    {
                        let flow_id_for_cancel = active_flow.flow_id.clone();
                        let flow_id_for_code = active_flow.flow_id.clone();
                        let flow_id_for_submit = active_flow.flow_id.clone();
                        let mut flow_box = div()
                            .p_2()
                            .rounded(px(8.0))
                            .bg(c(t.surface_2))
                            .flex()
                            .flex_col()
                            .gap_1p5();
                        if let Some(msg) = active_flow.message.as_deref() {
                            flow_box = flow_box
                                .child(div().text_xs().text_color(c(t.text_2)).child(msg.to_string()));
                        }
                        let mut flow_actions = div().flex().flex_wrap().items_center().gap_2();
                        if let Some(raw_url) = active_flow.authorization_url.as_deref()
                            && let Some(validated_url) = safe_harness_auth_url(sub_harness, raw_url)
                        {
                            flow_actions = flow_actions.child(
                                div()
                                    .id(("sub-open-url", sidx))
                                    .flex_none()
                                    .px_2p5()
                                    .py_1()
                                    .rounded(px(6.0))
                                    .bg(c(t.primary_bg))
                                    .text_xs()
                                    .text_color(c(t.primary_fg))
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |_, _, _, cx| {
                                        cx.stop_propagation();
                                        cx.open_url(&validated_url);
                                    }))
                                    .child("Open sign-in page"),
                            );
                        }
                        flow_actions = flow_actions.child(
                            div()
                                .id(("sub-cancel-auth", sidx))
                                .flex_none()
                                .px_2()
                                .py_1()
                                .rounded(px(6.0))
                                .bg(c(t.surface))
                                .text_xs()
                                .text_color(c(t.text_2))
                                .cursor_pointer()
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    cx.stop_propagation();
                                    let _ = this.cmd_tx.send(DaemonCommand::CancelHarnessAuth {
                                        harness: sub_harness,
                                        flow_id: Some(flow_id_for_cancel.clone()),
                                    });
                                    cx.notify();
                                }))
                                .child("Cancel"),
                        );
                        flow_box = flow_box.child(flow_actions);

                        if active_flow.accepts_code
                            && active_flow.phase == "waiting"
                            && let Some(code_buf) = self.harness_code_buf(sub_harness)
                        {
                            let is_focused = self.active_input == ActiveInput::HarnessAuthCode
                                && self
                                    .state
                                    .harness_code_target
                                    .as_ref()
                                    .is_some_and(|(h, _)| *h == sub_harness);
                            let (code_display, code_ph) = code_buf.display_with_caret(
                                "Paste sign-in code or callback URL…",
                                is_focused,
                            );
                            flow_box = flow_box.child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap_2()
                                    .child(
                                        div()
                                            .id(("sub-code-input", sidx))
                                            .flex_1()
                                            .min_w(px(0.0))
                                            .overflow_hidden()
                                            .px_2p5()
                                            .py_1()
                                            .rounded(px(6.0))
                                            .bg(c(t.code))
                                            .border_1()
                                            .border_color(c(if is_focused {
                                                t.accent
                                            } else {
                                                t.line
                                            }))
                                            .text_xs()
                                            .text_color(c(if code_ph { t.text_3 } else { t.text }))
                                            .cursor_text()
                                            .on_click(cx.listener(move |this, _, window, cx| {
                                                cx.stop_propagation();
                                                this.state.harness_code_target = Some((
                                                    sub_harness,
                                                    flow_id_for_code.clone(),
                                                ));
                                                this.active_input = ActiveInput::HarnessAuthCode;
                                                window.focus(&this.focus_handle, cx);
                                                cx.notify();
                                            }))
                                            .child(code_display),
                                    )
                                    .child(
                                        div()
                                            .id(("sub-code-submit", sidx))
                                            .flex_none()
                                            .px_2p5()
                                            .py_1()
                                            .rounded(px(6.0))
                                            .bg(c(t.ok_soft))
                                            .border_1()
                                            .border_color(c(t.ok))
                                            .text_xs()
                                            .text_color(c(t.ok))
                                            .cursor_pointer()
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                cx.stop_propagation();
                                                let Some(code) = this
                                                    .harness_code_buf(sub_harness)
                                                    .map(|buf| buf.value.trim().to_string())
                                                else {
                                                    return;
                                                };
                                                if !code.is_empty() {
                                                    let _ = this.cmd_tx.send(
                                                        DaemonCommand::SubmitHarnessAuthCode {
                                                            harness: sub_harness,
                                                            flow_id: flow_id_for_submit.clone(),
                                                            code,
                                                        },
                                                    );
                                                    this.clear_harness_code_input(sub_harness);
                                                }
                                                cx.notify();
                                            }))
                                            .child("Submit code"),
                                    ),
                            );
                        }
                        card = card.child(flow_box);
                    }

                    // Live subscription quota bars (5h / weekly / per-model / spend)
                    if let Some(limits) = usage {
                        if !limits.windows.is_empty() {
                            let mut bars = div().flex().flex_col().gap_1();
                            for w in limits.windows.iter() {
                                let pct = w.used_percent.clamp(0.0, 100.0);
                                let bar_color = if pct >= 90.0 {
                                    t.bad
                                } else if pct >= 70.0 {
                                    t.warn
                                } else {
                                    t.ok
                                };
                                let reset_note = w
                                    .resets_at
                                    .as_deref()
                                    .map(|r| format!(" · resets {r}"))
                                    .unwrap_or_default();
                                bars = bars.child(
                                    div()
                                        .flex()
                                        .flex_col()
                                        .gap_0p5()
                                        .child(
                                            div()
                                                .flex()
                                                .items_center()
                                                .justify_between()
                                                .text_xs()
                                                .child(
                                                    div()
                                                        .text_color(c(t.text_2))
                                                        .child(format!("{}{reset_note}", w.label)),
                                                )
                                                .child(
                                                    div()
                                                        .text_color(c(bar_color))
                                                        .child(format!("{pct:.0}%")),
                                                ),
                                        )
                                        .child(
                                            div()
                                                .h(px(4.0))
                                                .w_full()
                                                .rounded(px(2.0))
                                                .bg(c(t.surface_2))
                                                .child(
                                                    div()
                                                        .h_full()
                                                        .w(gpui::relative((pct / 100.0) as f32))
                                                        .rounded(px(2.0))
                                                        .bg(c(bar_color)),
                                                ),
                                        ),
                                );
                            }
                            card = card.child(bars);
                        } else if let Some(msg) = limits.message.as_deref() {
                            card = card.child(
                                div().text_xs().text_color(c(t.text_3)).child(msg.to_string()),
                            );
                        }
                    }

                    // Dynamically discovered models & effort/thinking levels
                    if !discovered_models.is_empty() {
                        let mut dm_chips = div().flex().flex_wrap().gap_1();
                        for (midx, dm) in discovered_models.iter().enumerate() {
                            let raw_model = dm
                                .resolved_model
                                .as_deref()
                                .filter(|s| !s.trim().is_empty())
                                .unwrap_or(&dm.id);
                            let bare_model = raw_model
                                .split_once(':')
                                .map(|(_, rest)| rest)
                                .unwrap_or(raw_model);
                            let canonical_key = self
                                .state
                                .models
                                .iter()
                                .find(|m| {
                                    gv_state::canonicalize_harness_provider_id(&m.provider)
                                        == sub_provider
                                        && m.id.eq_ignore_ascii_case(bare_model)
                                })
                                .map(|m| m.qualified_id())
                                .unwrap_or_else(|| format!("{sub_provider}:{bare_model}"));
                            let efforts_hint = dm
                                .effort_levels
                                .as_ref()
                                .filter(|e| !e.is_empty())
                                .map(|e| format!(" ({})", e.join("/")))
                                .unwrap_or_default();
                            dm_chips = dm_chips.child(
                                div()
                                    .id(("sub-dm", sidx * 100 + midx))
                                    .px_2()
                                    .py_0p5()
                                    .rounded(px(6.0))
                                    .bg(c(t.surface_2))
                                    .hover(|s| s.bg(c(t.line_strong)))
                                    .text_xs()
                                    .text_color(c(t.text))
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        cx.stop_propagation();
                                        this.state.session_model_override = None;
                                        this.state.session_effort_override = None;
                                        this.state.current_model = Some(canonical_key.clone());
                                        let _ = this.cmd_tx.send(DaemonCommand::SelectModel {
                                            registry_key: canonical_key.clone(),
                                            effort: this.state.current_model_effort.clone(),
                                        });
                                        cx.notify();
                                    }))
                                    .child(format!("{}{efforts_hint}", dm.name)),
                            );
                        }
                        card = card.child(dm_chips);
                    }

                    sub_cards = sub_cards.child(card);
                }

                body = body
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_2()
                            .child(div().text_xs().text_color(c(t.text_2)).child("Subscription Harnesses (Claude Code & Muse)"))
                            .child(sub_cards),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_2()
                            .child(div().text_xs().text_color(c(t.text_2)).child("Provider Harness Routing (provider.harnesses — default is GoodVibes Native)"))
                            .child(self.render_provider_harness_cards(t, "mod-prov-h", cx)),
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
                let mut quick = div().flex().flex_wrap().gap_1p5();
                for (qidx, (label, key)) in [
                    ("Enabled", "judgment.enabled"),
                    ("Model", "judgment.model"),
                    ("Backend", "judgment.backend"),
                    ("Policy", "judgment.policy"),
                    ("Timeout (ms)", "judgment.timeoutMs"),
                ]
                .into_iter()
                .enumerate()
                {
                    let k = key.to_string();
                    quick = quick.child(
                        div()
                            .id(("jev-quick", qidx))
                            .px_2p5()
                            .py_1()
                            .rounded(px(7.0))
                            .bg(c(t.surface))
                            .hover(|s| s.bg(hover_bg(t)))
                            .border_1()
                            .border_color(c(t.line))
                            .text_size(px(12.0))
                            .text_color(c(t.text_2))
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.config_key_buf.set(k.clone());
                                let _ = this.cmd_tx.send(DaemonCommand::InspectConfigKey(k.clone()));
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
                            .child(
                                div()
                                    .text_size(px(13.0))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(c(t.text))
                                    .child("Judgment Settings"),
                            )
                            .child(quick),
                    )
                    .child(self.render_raw_config_editor(t, "judgment.model", cx));
            }
            SettingsPage::Safety => {
                let modes = [
                    ("ask-me", "Ask me", "Confirm commands & file writes outside safe defaults"),
                    ("jev-decides", "Jev decides", "Use the Jev decision model to classify risk"),
                    ("plan", "Plan", "Read-only planning mode"),
                    ("just-vibes", "Just vibes", "Auto-approve workspace edits; guard destructive ops"),
                    ("yolo", "YOLO", "Run without interactive confirmation"),
                ];
                // Balanced 2-column radio card grid matching WebUI permission-modes.css
                let mut grid = div().flex().flex_wrap().gap_2p5();
                for (idx, (id, label, desc)) in modes.iter().enumerate() {
                    let active = self.state.permission_mode == *id;
                    let m = (*id).to_string();
                    grid = grid.child(
                        div()
                            .id(("set-perm-card", idx))
                            .w(px(290.0))
                            .p_3p5()
                            .rounded(px(12.0))
                            .bg(c(if active { t.surface_2 } else { t.surface }))
                            .hover(|s| s.bg(hover_bg(t)))
                            .border_1()
                            .border_color(c(if active { t.accent } else { t.line }))
                            .flex()
                            .items_start()
                            .gap_2p5()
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
                                    .mt_0p5()
                                    .w(px(15.0))
                                    .h(px(15.0))
                                    .flex_none()
                                    .rounded_full()
                                    .border_1()
                                    .border_color(c(if active { t.accent } else { t.line_strong }))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .when(active, |el| el.child(status_dot(t.accent, 7.0))),
                            )
                            .child(
                                div()
                                    .flex_1()
                                    .min_w(px(0.0))
                                    .flex()
                                    .flex_col()
                                    .gap_0p5()
                                    .child(
                                        div()
                                            .text_size(px(13.5))
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(c(t.text))
                                            .child(*label),
                                    )
                                    .child(
                                        div()
                                            .text_size(px(12.0))
                                            .line_height(px(17.0))
                                            .text_color(c(t.text_3))
                                            .child(*desc),
                                    ),
                            ),
                    );
                }
                body = body.child(grid);

                // Durable Permission Rules (permissions.rules.list / delete)
                body = body.child(
                    div()
                        .pt_2()
                        .text_size(px(13.0))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(c(t.text_2))
                        .child(format!(
                            "Remembered Permission Rules ({})",
                            self.state.permission_rules.len()
                        )),
                );
                if self.state.permission_rules.is_empty() {
                    body = body.child(
                        div()
                            .text_size(px(12.5))
                            .text_color(c(t.text_3))
                            .child("No standing remembered rules yet."),
                    );
                } else {
                    let mut rules_list = div().flex().flex_col();
                    for (ridx, rule) in self.state.permission_rules.iter().take(20).enumerate() {
                        let rid = rule
                            .get("id")
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let label = rule
                            .get("description")
                            .or_else(|| rule.get("summary"))
                            .or_else(|| rule.get("pattern"))
                            .or_else(|| rule.get("tool"))
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or("Remembered rule")
                            .to_string();
                        let effect = rule
                            .get("effect")
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or("allow")
                            .to_string();
                        let tier = rule
                            .get("tier")
                            .or_else(|| rule.get("scope"))
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or("rule")
                            .to_string();
                        let effect_color = match effect.as_str() {
                            "deny" => t.bad,
                            "ask" => t.warn,
                            _ => t.ok,
                        };
                        let rid_del = rid.clone();
                        let label_del = label.clone();
                        rules_list = rules_list.child(
                            div()
                                .py_2()
                                .border_b_1()
                                .border_color(c(t.line))
                                .flex()
                                .items_center()
                                .justify_between()
                                .gap_2()
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w(px(0.0))
                                        .flex()
                                        .flex_col()
                                        .gap_0p5()
                                        .child(
                                            div()
                                                .flex()
                                                .items_center()
                                                .gap_1p5()
                                                .child(
                                                    div()
                                                        .px_1p5()
                                                        .py_0p5()
                                                        .rounded(px(4.0))
                                                        .bg(c(t.surface_2))
                                                        .text_size(px(10.5))
                                                        .font_weight(FontWeight::SEMIBOLD)
                                                        .text_color(c(effect_color))
                                                        .child(effect),
                                                )
                                                .child(
                                                    div()
                                                        .flex_1()
                                                        .min_w(px(0.0))
                                                        .font_family("monospace")
                                                        .text_size(px(12.5))
                                                        .text_color(c(t.text))
                                                        .child(label),
                                                ),
                                        )
                                        .child(
                                            div()
                                                .text_size(px(11.5))
                                                .text_color(c(t.text_3))
                                                .child(tier),
                                        ),
                                )
                                .when(!rid.is_empty(), |el| {
                                    el.child(
                                        div()
                                            .id(("del-perm-rule", ridx))
                                            .px_2()
                                            .py_1()
                                            .rounded(px(6.0))
                                            .bg(c(t.surface_2))
                                            .hover(|s| s.bg(c(t.bad_soft)))
                                            .text_size(px(11.5))
                                            .text_color(c(t.bad))
                                            .cursor_pointer()
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                this.state.pending_confirm =
                                                    Some(ConfirmAction::DeletePermissionRule {
                                                        id: rid_del.clone(),
                                                        label: label_del.clone(),
                                                    });
                                                cx.notify();
                                            }))
                                            .child("Revoke"),
                                    )
                                }),
                        );
                    }
                    body = body.child(rules_list);
                }

                if !self.state.security_settings.is_empty() {
                    body = body.child(
                        div()
                            .pt_2()
                            .text_size(px(13.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(c(t.text_2))
                            .child("Security Posture Audit"),
                    );
                    let mut sec_rows = div().flex().flex_col();
                    for s in self.state.security_settings.iter().take(15) {
                        sec_rows = sec_rows.child(
                            div()
                                .py_2()
                                .border_b_1()
                                .border_color(c(t.line))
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
                                        .child(
                                            div()
                                                .text_size(px(13.0))
                                                .text_color(c(t.text))
                                                .child(s.key.clone()),
                                        )
                                        .child(
                                            div()
                                                .text_size(px(12.0))
                                                .text_color(c(t.text_3))
                                                .child(s.summary.clone()),
                                        ),
                                )
                                .child(
                                    div()
                                        .flex_none()
                                        .text_size(px(12.0))
                                        .text_color(c(if s.insecure { t.warn } else { t.ok }))
                                        .child(s.current_state.clone()),
                                ),
                        );
                    }
                    body = body.child(sec_rows);
                }
            }
            SettingsPage::Credentials => {
                let (ckey, ckey_ph) = self.cred_key_buf.display_with_caret(
                    "Provider or secret key (e.g. openai, anthropic)…",
                    self.active_input == ActiveInput::CredentialKey,
                );
                let cred_focused = self.active_input == ActiveInput::CredentialVal;
                let (cval, cval_ph) = if self.cred_val_buf.value.is_empty() {
                    (
                        if cred_focused {
                            "│ API key or secret value…".to_string()
                        } else {
                            "API key or secret value…".to_string()
                        },
                        true,
                    )
                } else {
                    let bullets = "•".repeat(self.cred_val_buf.value.chars().count().min(32));
                    (
                        if cred_focused {
                            format!("{bullets}│")
                        } else {
                            bullets
                        },
                        false,
                    )
                };
                body = body
                    .child(stat_tile(
                        t,
                        "Local Operator Auth",
                        if self.state.daemon_authenticated {
                            "Authenticated"
                        } else {
                            "Unauthenticated"
                        },
                    ))
                    .child(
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
                                    .text_size(px(13.0))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(c(t.text))
                                    .child("Save API Key or Credential"),
                            )
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap_2()
                                    .child(
                                        div()
                                            .id("cred-key-input")
                                            .flex_1()
                                            .min_w(px(0.0))
                                            .overflow_hidden()
                                            .whitespace_nowrap()
                                            .px_2p5()
                                            .py_1p5()
                                            .rounded(px(7.0))
                                            .bg(c(t.code))
                                            .border_1()
                                            .border_color(c(
                                                if self.active_input == ActiveInput::CredentialKey {
                                                    t.accent
                                                } else {
                                                    t.line
                                                },
                                            ))
                                            .text_size(px(12.5))
                                            .text_color(c(if ckey_ph { t.text_3 } else { t.text }))
                                            .cursor_text()
                                            .on_click(cx.listener(|this, _, window, cx| {
                                                this.active_input = ActiveInput::CredentialKey;
                                                window.focus(&this.focus_handle, cx);
                                                cx.notify();
                                            }))
                                            .child(ckey),
                                    )
                                    .child(
                                        div()
                                            .id("cred-val-input")
                                            .flex_1()
                                            .min_w(px(0.0))
                                            .overflow_hidden()
                                            .whitespace_nowrap()
                                            .px_2p5()
                                            .py_1p5()
                                            .rounded(px(7.0))
                                            .bg(c(t.code))
                                            .border_1()
                                            .border_color(c(
                                                if self.active_input == ActiveInput::CredentialVal {
                                                    t.accent
                                                } else {
                                                    t.line
                                                },
                                            ))
                                            .text_size(px(12.5))
                                            .text_color(c(if cval_ph { t.text_3 } else { t.text }))
                                            .cursor_text()
                                            .on_click(cx.listener(|this, _, window, cx| {
                                                this.active_input = ActiveInput::CredentialVal;
                                                window.focus(&this.focus_handle, cx);
                                                cx.notify();
                                            }))
                                            .child(cval),
                                    )
                                    .child(
                                        div()
                                            .id("cred-save-apikey-btn")
                                            .px_3()
                                            .py_1p5()
                                            .rounded(px(7.0))
                                            .bg(c(t.primary_bg))
                                            .text_size(px(12.5))
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(c(t.primary_fg))
                                            .cursor_pointer()
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                let k = this.cred_key_buf.value.trim().to_string();
                                                let v = this.cred_val_buf.value.trim().to_string();
                                                if !k.is_empty() && !v.is_empty() {
                                                    if matches!(
                                                        k.as_str(),
                                                        "openai"
                                                            | "anthropic"
                                                            | "google"
                                                            | "openrouter"
                                                            | "xai"
                                                            | "groq"
                                                    ) {
                                                        let _ = this.cmd_tx.send(
                                                            DaemonCommand::SetProviderApiKey {
                                                                provider: k,
                                                                api_key: v,
                                                            },
                                                        );
                                                    } else {
                                                        let _ = this.cmd_tx.send(
                                                            DaemonCommand::SetCredential {
                                                                key: k,
                                                                value: v,
                                                            },
                                                        );
                                                    }
                                                    this.cred_key_buf.clear();
                                                    this.cred_val_buf.clear();
                                                    cx.notify();
                                                }
                                            }))
                                            .child("Save"),
                                    ),
                            ),
                    );
                if self.state.account_providers.is_empty() {
                    body = body.child(empty_state(
                        t,
                        "No API-key providers configured yet",
                        "Add a provider API key above or sign into a CLI subscription harness under Models & Harnesses.",
                    ));
                } else {
                    let mut prov_rows = div().flex().flex_col();
                    for p in &self.state.account_providers {
                        prov_rows = prov_rows.child(
                            div()
                                .py_2p5()
                                .border_b_1()
                                .border_color(c(t.line))
                                .flex()
                                .items_center()
                                .justify_between()
                                .child(
                                    div()
                                        .text_size(px(13.0))
                                        .text_color(c(t.text))
                                        .child(format!(
                                            "{} ({} models)",
                                            p.provider_id, p.model_count
                                        )),
                                )
                                .child(
                                    div()
                                        .text_size(px(12.0))
                                        .text_color(c(if p.configured { t.ok } else { t.text_3 }))
                                        .child(format!("{} · {}", p.active_route, p.auth_freshness)),
                                ),
                        );
                    }
                    body = body.child(prov_rows);
                }
                // Configured credential keys from daemon secret store with confirmed Delete action
                if let Some(snap) = &self.state.credentials_snapshot {
                    let mut cred_keys: Vec<String> = Vec::new();
                    if let Some(arr) = snap
                        .get("credentials")
                        .or_else(|| snap.get("keys"))
                        .and_then(serde_json::Value::as_array)
                    {
                        for item in arr {
                            let is_configured = item
                                .get("configured")
                                .and_then(serde_json::Value::as_bool)
                                .unwrap_or(true);
                            if !is_configured {
                                continue;
                            }
                            if let Some(k) = item
                                .as_str()
                                .or_else(|| item.get("key").and_then(serde_json::Value::as_str))
                                .or_else(|| item.get("name").and_then(serde_json::Value::as_str))
                            {
                                cred_keys.push(k.to_string());
                            }
                        }
                    } else if let Some(obj) = snap.as_object() {
                        for (k, v) in obj {
                            if k == "ok" || k == "count" {
                                continue;
                            }
                            let is_configured = v
                                .get("configured")
                                .and_then(serde_json::Value::as_bool)
                                .unwrap_or(true);
                            if is_configured {
                                cred_keys.push(k.clone());
                            }
                        }
                    }
                    if !cred_keys.is_empty() {
                        let mut cred_list = div().flex().flex_col().gap_1().child(
                            div()
                                .pt_2()
                                .text_size(px(12.5))
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(c(t.text_2))
                                .child(format!("Stored Secret Keys ({})", cred_keys.len())),
                        );
                        for (cidx, key) in cred_keys.into_iter().take(24).enumerate() {
                            let key_del = key.clone();
                            cred_list = cred_list.child(
                                div()
                                    .py_2()
                                    .border_b_1()
                                    .border_color(c(t.line))
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .gap_2()
                                    .child(
                                        div()
                                            .font_family("monospace")
                                            .text_size(px(12.5))
                                            .text_color(c(t.text))
                                            .child(key),
                                    )
                                    .child(
                                        div()
                                            .id(("del-cred-key", cidx))
                                            .px_2()
                                            .py_0p5()
                                            .rounded(px(6.0))
                                            .bg(c(t.bad_soft))
                                            .text_size(px(11.5))
                                            .text_color(c(t.bad))
                                            .cursor_pointer()
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                this.state.pending_confirm =
                                                    Some(ConfirmAction::DeleteCredential {
                                                        key: key_del.clone(),
                                                    });
                                                cx.notify();
                                            }))
                                            .child("Delete"),
                                    ),
                            );
                        }
                        body = body.child(cred_list);
                    }
                }
            }
            SettingsPage::Tools => {
                let provider_rows = self.render_provider_harness_cards(t, "set-prov-h", cx);
                body = body
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_2()
                            .child(
                                div()
                                    .text_size(px(13.0))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(c(t.text))
                                    .child("Per-Provider CLI Harnesses"),
                            )
                            .child(provider_rows),
                    )
                    .child(
                        div()
                            .flex()
                            .gap_3()
                            .child(stat_tile(
                                t,
                                "MCP Servers",
                                format!("{}", self.state.mcp_servers.len()),
                            ))
                            .child(stat_tile(
                                t,
                                "MCP Tools",
                                format!("{}", self.state.mcp_tools.len()),
                            ))
                            .child(stat_tile(
                                t,
                                "Worktrees",
                                format!("{}", self.state.local_worktrees.len()),
                            )),
                    )
                    .child(
                        div()
                            .id("set-open-mcp-workbench")
                            .px_3()
                            .py_2()
                            .rounded(px(8.0))
                            .bg(c(t.surface))
                            .hover(|s| s.bg(hover_bg(t)))
                            .border_1()
                            .border_color(c(t.line))
                            .text_size(px(12.5))
                            .text_color(c(t.accent))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.close_settings_modal();
                                this.state.active_section = NavSection::Places;
                                this.state.places_tab = gv_state::PlacesTab::Mcp;
                                cx.notify();
                            }))
                            .child("Open MCP Workbench in Places →"),
                    );
            }
            SettingsPage::Sessions => {
                body = body.child(
                    div()
                        .flex()
                        .gap_3()
                        .child(stat_tile(
                            t,
                            "Companion Sessions",
                            format!("{}", self.state.sessions.len()),
                        ))
                        .child(stat_tile(
                            t,
                            "Checkpoints",
                            format!("{}", self.state.checkpoints.len()),
                        )),
                );
            }
            SettingsPage::Memory => {
                body = body
                    .child(
                        div()
                            .flex()
                            .gap_3()
                            .child(stat_tile(
                                t,
                                "Memory Records",
                                format!("{}", self.state.memory_records.len()),
                            ))
                            .child(stat_tile(
                                t,
                                "Knowledge Nodes",
                                format!("{}", self.state.knowledge_nodes.len()),
                            ))
                            .child(stat_tile(
                                t,
                                "Snapshots",
                                format!("{}", self.state.memory_snapshots.len()),
                            )),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(
                                div()
                                    .id("mem-vec-rebuild")
                                    .px_3()
                                    .py_1p5()
                                    .rounded(px(8.0))
                                    .bg(c(t.surface))
                                    .hover(|s| s.bg(hover_bg(t)))
                                    .border_1()
                                    .border_color(c(t.line))
                                    .text_size(px(12.5))
                                    .text_color(c(t.text))
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, _| {
                                        let _ = this
                                            .cmd_tx
                                            .send(DaemonCommand::RebuildMemoryVectors);
                                    }))
                                    .child("Rebuild vector index"),
                            )
                            .child(
                                div()
                                    .id("mem-run-doctor")
                                    .px_3()
                                    .py_1p5()
                                    .rounded(px(8.0))
                                    .bg(c(t.surface))
                                    .hover(|s| s.bg(hover_bg(t)))
                                    .border_1()
                                    .border_color(c(t.line))
                                    .text_size(px(12.5))
                                    .text_color(c(t.text))
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, _| {
                                        let _ = this.cmd_tx.send(DaemonCommand::RunMemoryDoctor);
                                    }))
                                    .child("Run memory doctor"),
                            ),
                    )
                    .when_some(self.state.memory_vector_stats.clone(), |el, stats| {
                        el.child(
                            div()
                                .p_3()
                                .rounded(px(10.0))
                                .bg(c(t.code))
                                .border_1()
                                .border_color(c(t.line))
                                .font_family("monospace")
                                .text_size(px(11.5))
                                .text_color(c(t.text_2))
                                .child(stats),
                        )
                    })
                    .when(!self.state.memory_snapshots.is_empty(), |el| {
                        let mut snap_col = div().flex().flex_col().gap_1().child(
                            div()
                                .text_size(px(12.5))
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(c(t.text_2))
                                .child(format!(
                                    "Memory Snapshots ({})",
                                    self.state.memory_snapshots.len()
                                )),
                        );
                        for (sidx, snap) in
                            self.state.memory_snapshots.iter().take(10).enumerate()
                        {
                            let snap_name = snap
                                .get("name")
                                .or_else(|| snap.get("id"))
                                .and_then(serde_json::Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let reason = snap
                                .get("reason")
                                .and_then(serde_json::Value::as_str)
                                .unwrap_or("");
                            let count = snap
                                .get("recordCount")
                                .and_then(serde_json::Value::as_u64);
                            let subtitle = match (reason.is_empty(), count) {
                                (false, Some(n)) => format!("{reason} · {n} records"),
                                (false, None) => reason.to_string(),
                                (true, Some(n)) => format!("{n} records"),
                                (true, None) => String::new(),
                            };
                            let snap_restore = snap_name.clone();
                            snap_col = snap_col.child(
                                div()
                                    .py_2()
                                    .border_b_1()
                                    .border_color(c(t.line))
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .gap_2()
                                    .child(
                                        div()
                                            .flex_1()
                                            .min_w(px(0.0))
                                            .flex()
                                            .flex_col()
                                            .child(
                                                div()
                                                    .font_family("monospace")
                                                    .text_size(px(12.5))
                                                    .text_color(c(t.text))
                                                    .child(snap_name.clone()),
                                            )
                                            .when(!subtitle.is_empty(), |el| {
                                                el.child(
                                                    div()
                                                        .text_size(px(11.5))
                                                        .text_color(c(t.text_3))
                                                        .child(subtitle),
                                                )
                                            }),
                                    )
                                    .when(!snap_name.is_empty(), |row| {
                                        row.child(
                                            div()
                                                .id(("restore-mem-snap", sidx))
                                                .px_2p5()
                                                .py_0p5()
                                                .rounded(px(6.0))
                                                .bg(c(t.surface_2))
                                                .hover(|s| s.bg(hover_bg(t)))
                                                .text_size(px(11.5))
                                                .text_color(c(t.text))
                                                .cursor_pointer()
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    this.state.pending_confirm = Some(
                                                        ConfirmAction::RestoreMemorySnapshot {
                                                            snapshot: snap_restore.clone(),
                                                        },
                                                    );
                                                    cx.notify();
                                                }))
                                                .child("Restore"),
                                        )
                                    }),
                            );
                        }
                        el.child(snap_col)
                    })
                    .child(self.render_raw_config_editor(t, "memory.enabled", cx));
            }
            SettingsPage::Account => {
                let (prof_val, prof_ph) = self.profile_val_buf.display_with_caret(
                    "Update owner display name…",
                    self.active_input == ActiveInput::ProfileVal,
                );
                let (prin_val, prin_ph) = self.principal_name_buf.display_with_caret(
                    "Add new principal name…",
                    self.active_input == ActiveInput::PrincipalName,
                );
                body = body
                    .child(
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
                                    .text_size(px(13.0))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(c(t.text))
                                    .child("Owner Profile"),
                            )
                            .when_some(self.state.owner_profile_text.clone(), |el, raw| {
                                el.child(
                                    div()
                                        .p_2()
                                        .rounded(px(7.0))
                                        .bg(c(t.code))
                                        .font_family("monospace")
                                        .text_size(px(11.5))
                                        .text_color(c(t.text_2))
                                        .child(raw),
                                )
                            })
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap_2()
                                    .child(
                                        div()
                                            .id("owner-profile-input")
                                            .flex_1()
                                            .min_w(px(0.0))
                                            .overflow_hidden()
                                            .whitespace_nowrap()
                                            .px_2p5()
                                            .py_1p5()
                                            .rounded(px(7.0))
                                            .bg(c(t.code))
                                            .border_1()
                                            .border_color(c(
                                                if self.active_input == ActiveInput::ProfileVal {
                                                    t.accent
                                                } else {
                                                    t.line
                                                },
                                            ))
                                            .text_size(px(12.5))
                                            .text_color(c(if prof_ph { t.text_3 } else { t.text }))
                                            .cursor_text()
                                            .on_click(cx.listener(|this, _, window, cx| {
                                                this.active_input = ActiveInput::ProfileVal;
                                                window.focus(&this.focus_handle, cx);
                                                cx.notify();
                                            }))
                                            .child(prof_val),
                                    )
                                    .child(
                                        div()
                                            .id("owner-profile-save")
                                            .px_3()
                                            .py_1p5()
                                            .rounded(px(7.0))
                                            .bg(c(t.primary_bg))
                                            .text_size(px(12.5))
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(c(t.primary_fg))
                                            .cursor_pointer()
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                let v = this.profile_val_buf.value.trim().to_string();
                                                if !v.is_empty() {
                                                    let _ = this.cmd_tx.send(
                                                        DaemonCommand::SetOwnerProfile {
                                                            key: "identity.name".into(),
                                                            value: v,
                                                        },
                                                    );
                                                    this.profile_val_buf.clear();
                                                    cx.notify();
                                                }
                                            }))
                                            .child("Save"),
                                    ),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(
                                div()
                                    .id("principal-add-input")
                                    .flex_1()
                                    .min_w(px(0.0))
                                    .overflow_hidden()
                                    .whitespace_nowrap()
                                    .px_2p5()
                                    .py_1p5()
                                    .rounded(px(7.0))
                                    .bg(c(t.code))
                                    .border_1()
                                    .border_color(c(
                                        if self.active_input == ActiveInput::PrincipalName {
                                            t.accent
                                        } else {
                                            t.line
                                        },
                                    ))
                                    .text_size(px(12.5))
                                    .text_color(c(if prin_ph { t.text_3 } else { t.text }))
                                    .cursor_text()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.active_input = ActiveInput::PrincipalName;
                                        window.focus(&this.focus_handle, cx);
                                        cx.notify();
                                    }))
                                    .child(prin_val),
                            )
                            .child(
                                div()
                                    .id("principal-add-btn")
                                    .px_3()
                                    .py_1p5()
                                    .rounded(px(7.0))
                                    .bg(c(t.surface))
                                    .hover(|s| s.bg(hover_bg(t)))
                                    .border_1()
                                    .border_color(c(t.line))
                                    .text_size(px(12.5))
                                    .text_color(c(t.text))
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        let name =
                                            this.principal_name_buf.value.trim().to_string();
                                        if !name.is_empty() {
                                            let _ = this
                                                .cmd_tx
                                                .send(DaemonCommand::CreatePrincipal(name));
                                            this.principal_name_buf.clear();
                                            cx.notify();
                                        }
                                    }))
                                    .child("Add principal"),
                            ),
                    );
                if self.state.principals.is_empty() {
                    body = body.child(empty_state(
                        t,
                        "No principals configured",
                        "Add a principal above to represent people or delegated agents.",
                    ));
                } else {
                    let mut p_rows = div().flex().flex_col();
                    for (pidx, p) in self.state.principals.iter().enumerate() {
                        let pid = p.id.clone();
                        let pname = p.name.clone();
                        p_rows = p_rows.child(
                            div()
                                .py_2p5()
                                .border_b_1()
                                .border_color(c(t.line))
                                .flex()
                                .items_center()
                                .justify_between()
                                .child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .gap_2()
                                        .child(
                                            div()
                                                .text_size(px(13.0))
                                                .text_color(c(t.text))
                                                .child(p.name.clone()),
                                        )
                                        .child(
                                            div()
                                                .text_size(px(11.5))
                                                .text_color(c(t.text_3))
                                                .child(p.kind.clone()),
                                        ),
                                )
                                .when(!pid.is_empty(), |el| {
                                    el.child(
                                        div()
                                            .id(("del-principal", pidx))
                                            .px_2()
                                            .py_0p5()
                                            .rounded(px(6.0))
                                            .bg(c(t.surface_2))
                                            .hover(|s| s.bg(c(t.bad_soft)))
                                            .text_size(px(11.5))
                                            .text_color(c(t.bad))
                                            .cursor_pointer()
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                this.state.pending_confirm =
                                                    Some(ConfirmAction::DeletePrincipal {
                                                        id: pid.clone(),
                                                        name: pname.clone(),
                                                    });
                                                cx.notify();
                                            }))
                                            .child("Remove"),
                                    )
                                }),
                        );
                    }
                    body = body.child(p_rows);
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
                let mut rows = div().flex().flex_col();
                for b in &self.state.route_bindings {
                    rows = rows.child(
                        div()
                            .py_2p5()
                            .border_b_1()
                            .border_color(c(t.line))
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .text_size(px(13.0))
                                    .text_color(c(t.text))
                                    .child(b.title.clone().unwrap_or_else(|| b.id.clone())),
                            )
                            .child(
                                div()
                                    .text_size(px(12.0))
                                    .text_color(c(t.accent))
                                    .child(b.surface_kind.clone()),
                            ),
                    );
                }
                body = body.child(rows);
            }
            SettingsPage::Automation => {
                let checkin_enabled = self
                    .state
                    .checkin_config_json
                    .as_ref()
                    .and_then(|v| {
                        v.get("enabled")
                            .or_else(|| v.get("config").and_then(|c| c.get("enabled")))
                            .and_then(serde_json::Value::as_bool)
                    })
                    .unwrap_or(false);
                body = body
                    .child(
                        div()
                            .flex()
                            .gap_3()
                            .child(stat_tile(
                                t,
                                "Automation Jobs",
                                format!("{}", self.state.automation_jobs.len()),
                            ))
                            .child(stat_tile(
                                t,
                                "Schedules",
                                format!("{}", self.state.automation_schedules.len()),
                            ))
                            .child(stat_tile(
                                t,
                                "Check-in Receipts",
                                format!("{}", self.state.checkin_receipts.len()),
                            )),
                    )
                    .child(
                        div()
                            .py_3()
                            .border_b_1()
                            .border_color(c(t.line))
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .child(
                                        div()
                                            .text_size(px(13.5))
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(c(t.text))
                                            .child("Proactive check-ins"),
                                    )
                                    .child(
                                        div()
                                            .text_size(px(12.0))
                                            .text_color(c(t.text_3))
                                            .child("Allow GoodVibes to send periodic check-ins."),
                                    ),
                            )
                            .child(
                                div()
                                    .id("set-checkin-toggle")
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, _, _| {
                                        let _ = this.cmd_tx.send(
                                            DaemonCommand::SetCheckinEnabled(!checkin_enabled),
                                        );
                                    }))
                                    .child(toggle_switch(checkin_enabled, t)),
                            ),
                    );
                for (jidx, j) in self.state.automation_jobs.iter().enumerate() {
                    let jid_run = j.id.clone();
                    let jid_tog = j.id.clone();
                    let jid_del = j.id.clone();
                    let enabled = j.enabled;
                    body = body.child(
                        div()
                            .py_2p5()
                            .border_b_1()
                            .border_color(c(t.line))
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap_2()
                            .child(
                                div()
                                    .flex_1()
                                    .min_w(px(0.0))
                                    .flex()
                                    .flex_col()
                                    .child(
                                        div()
                                            .text_size(px(13.0))
                                            .text_color(c(t.text))
                                            .child(j.name.clone()),
                                    )
                                    .child(
                                        div()
                                            .text_size(px(11.5))
                                            .text_color(c(if enabled { t.ok } else { t.text_3 }))
                                            .child(j.status.clone()),
                                    ),
                            )
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap_1()
                                    .child(
                                        div()
                                            .id(("job-run", jidx))
                                            .px_2()
                                            .py_1()
                                            .rounded(px(6.0))
                                            .bg(c(t.surface_2))
                                            .hover(|s| s.bg(hover_bg(t)))
                                            .text_size(px(11.5))
                                            .text_color(c(t.text))
                                            .cursor_pointer()
                                            .on_click(cx.listener(move |this, _, _, _| {
                                                let _ = this.cmd_tx.send(
                                                    DaemonCommand::AutomationJobAction {
                                                        id: jid_run.clone(),
                                                        action: "run".into(),
                                                    },
                                                );
                                            }))
                                            .child("Run"),
                                    )
                                    .child(
                                        div()
                                            .id(("job-tog", jidx))
                                            .px_2()
                                            .py_1()
                                            .rounded(px(6.0))
                                            .bg(c(t.surface_2))
                                            .hover(|s| s.bg(hover_bg(t)))
                                            .text_size(px(11.5))
                                            .text_color(c(t.text_2))
                                            .cursor_pointer()
                                            .on_click(cx.listener(move |this, _, _, _| {
                                                let _ = this.cmd_tx.send(
                                                    DaemonCommand::AutomationJobAction {
                                                        id: jid_tog.clone(),
                                                        action: if enabled {
                                                            "disable"
                                                        } else {
                                                            "enable"
                                                        }
                                                        .into(),
                                                    },
                                                );
                                            }))
                                            .child(if enabled { "Disable" } else { "Enable" }),
                                    )
                                    .child(
                                        div()
                                            .id(("job-del", jidx))
                                            .px_2()
                                            .py_1()
                                            .rounded(px(6.0))
                                            .bg(c(t.surface_2))
                                            .hover(|s| s.bg(c(t.bad_soft)))
                                            .text_size(px(11.5))
                                            .text_color(c(t.bad))
                                            .cursor_pointer()
                                            .on_click(cx.listener({
                                                let jname = j.name.clone();
                                                move |this, _, _, cx| {
                                                    this.state.pending_confirm =
                                                        Some(ConfirmAction::DeleteAutomationJob {
                                                            id: jid_del.clone(),
                                                            name: jname.clone(),
                                                        });
                                                    cx.notify();
                                                }
                                            }))
                                            .child("Delete"),
                                    ),
                            ),
                    );
                }
                if !self.state.automation_schedules.is_empty() {
                    body = body.child(
                        div()
                            .pt_2()
                            .text_size(px(13.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(c(t.text_2))
                            .child("Schedules"),
                    );
                    for (sidx, sched) in self.state.automation_schedules.iter().take(15).enumerate()
                    {
                        let sid = sched
                            .get("id")
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let label = sched
                            .get("name")
                            .or_else(|| sched.get("title"))
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or(&sid)
                            .to_string();
                        let paused = sched
                            .get("status")
                            .and_then(serde_json::Value::as_str)
                            .is_some_and(|st| st == "paused")
                            || sched
                                .get("enabled")
                                .and_then(serde_json::Value::as_bool)
                                .is_some_and(|en| !en)
                            || sched
                                .get("paused")
                                .and_then(serde_json::Value::as_bool)
                                .unwrap_or(false);
                        let sid_run = sid.clone();
                        let sid_tog = sid.clone();
                        body = body.child(
                            div()
                                .py_2()
                                .border_b_1()
                                .border_color(c(t.line))
                                .flex()
                                .items_center()
                                .justify_between()
                                .child(
                                    div()
                                        .text_size(px(13.0))
                                        .text_color(c(t.text))
                                        .child(label),
                                )
                                .child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .gap_1()
                                        .child(
                                            div()
                                                .id(("sched-run", sidx))
                                                .px_2()
                                                .py_1()
                                                .rounded(px(6.0))
                                                .bg(c(t.surface_2))
                                                .text_size(px(11.5))
                                                .text_color(c(t.text))
                                                .cursor_pointer()
                                                .on_click(cx.listener(move |this, _, _, _| {
                                                    let _ = this.cmd_tx.send(
                                                        DaemonCommand::AutomationScheduleAction {
                                                            id: sid_run.clone(),
                                                            action: "run".into(),
                                                        },
                                                    );
                                                }))
                                                .child("Run"),
                                        )
                                        .child(
                                            div()
                                                .id(("sched-tog", sidx))
                                                .px_2()
                                                .py_1()
                                                .rounded(px(6.0))
                                                .bg(c(t.surface_2))
                                                .text_size(px(11.5))
                                                .text_color(c(t.text_2))
                                                .cursor_pointer()
                                                .on_click(cx.listener(move |this, _, _, _| {
                                                    let _ = this.cmd_tx.send(
                                                        DaemonCommand::AutomationScheduleAction {
                                                            id: sid_tog.clone(),
                                                            action: if paused {
                                                                "resume"
                                                            } else {
                                                                "pause"
                                                            }
                                                            .into(),
                                                        },
                                                    );
                                                }))
                                                .child(if paused { "Resume" } else { "Pause" }),
                                        ),
                                ),
                        );
                    }
                }
            }
            SettingsPage::Payments => {
                body = body.child(
                    div()
                        .flex()
                        .gap_3()
                        .child(stat_tile(
                            t,
                            "Saved Payment Cards",
                            format!("{}", self.state.payment_cards.len()),
                        ))
                        .child(stat_tile(
                            t,
                            "Provider Accounts",
                            format!("{}", self.state.account_providers.len()),
                        )),
                );
                if self.state.payment_cards.is_empty() {
                    body = body.child(empty_state(
                        t,
                        "No payment cards on file",
                        "Payment guardrails and saved cards managed by the daemon appear here.",
                    ));
                } else {
                    for card in &self.state.payment_cards {
                        let label = card
                            .get("label")
                            .or_else(|| card.get("last4"))
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or("Saved card")
                            .to_string();
                        body = body.child(
                            div()
                                .py_2p5()
                                .border_b_1()
                                .border_color(c(t.line))
                                .text_size(px(13.0))
                                .text_color(c(t.text))
                                .child(label),
                        );
                    }
                }
                if let Some(cost) = self.state.cost_attribution_summary.clone() {
                    body = body.child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_1p5()
                            .child(
                                div()
                                    .text_size(px(13.0))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(c(t.text))
                                    .child("Cost Attribution & Usage"),
                            )
                            .child(
                                div()
                                    .p_3()
                                    .rounded(px(10.0))
                                    .bg(c(t.code))
                                    .border_1()
                                    .border_color(c(t.line))
                                    .font_family("monospace")
                                    .text_size(px(11.5))
                                    .text_color(c(t.text_2))
                                    .child(cost),
                            ),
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
                            .child(stat_tile(
                                t,
                                "Paired Peers",
                                format!("{}", self.state.remote_peers.len()),
                            )),
                    )
                    .children(metrics_row)
                    .child(
                        div()
                            .py_3()
                            .border_b_1()
                            .border_color(c(t.line))
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .child(
                                        div()
                                            .text_size(px(13.5))
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(c(t.text))
                                            .child("Keep machine awake while daemon works"),
                                    )
                                    .child(
                                        div()
                                            .text_size(px(12.0))
                                            .text_color(c(t.text_3))
                                            .child("Prevent system sleep during active agent runs."),
                                    ),
                            )
                            .child(
                                div()
                                    .id("set-keep-awake")
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, _, _| {
                                        let _ = this
                                            .cmd_tx
                                            .send(DaemonCommand::SetKeepAwake(!keep_awake_on));
                                    }))
                                    .child(toggle_switch(keep_awake_on, t)),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(
                                div()
                                    .id("daemon-check-update")
                                    .px_3()
                                    .py_1p5()
                                    .rounded(px(8.0))
                                    .bg(c(t.surface))
                                    .hover(|s| s.bg(hover_bg(t)))
                                    .border_1()
                                    .border_color(c(t.line))
                                    .text_size(px(12.5))
                                    .text_color(c(t.text))
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, _| {
                                        let _ =
                                            this.cmd_tx.send(DaemonCommand::CheckDaemonUpdate);
                                    }))
                                    .child("Check for updates"),
                            )
                            .child(
                                div()
                                    .id("daemon-restart-btn")
                                    .px_3()
                                    .py_1p5()
                                    .rounded(px(8.0))
                                    .bg(c(t.surface_2))
                                    .hover(|s| s.bg(c(t.warn_soft)))
                                    .text_size(px(12.5))
                                    .text_color(c(t.warn))
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.state.pending_confirm =
                                            Some(ConfirmAction::RestartDaemonService);
                                        cx.notify();
                                    }))
                                    .child("Restart daemon"),
                            ),
                    )
                    .when_some(self.state.daemon_update_info.clone(), |el, upd| {
                        el.child(
                            div()
                                .p_2p5()
                                .rounded(px(8.0))
                                .bg(c(t.code))
                                .font_family("monospace")
                                .text_size(px(11.5))
                                .text_color(c(t.text_3))
                                .child(format!("Updates: {upd}")),
                        )
                    })
                    .when_some(self.state.tailscale_info.clone(), |el, ts| {
                        el.child(
                            div()
                                .p_2p5()
                                .rounded(px(8.0))
                                .bg(c(t.code))
                                .font_family("monospace")
                                .text_size(px(11.5))
                                .text_color(c(t.text_3))
                                .child(format!("Tailscale: {ts}")),
                        )
                    })
                    .when_some(self.state.cloudflare_info.clone(), |el, cf| {
                        el.child(
                            div()
                                .p_2p5()
                                .rounded(px(8.0))
                                .bg(c(t.code))
                                .font_family("monospace")
                                .text_size(px(11.5))
                                .text_color(c(t.text_3))
                                .child(format!("Cloudflare Tunnel: {cf}")),
                        )
                    })
                    .child(self.render_raw_config_editor(t, "provider.harnesses", cx));
            }
        }
        body
    }

    /// Pixel-aligned per-provider harness routing cards (`provider.harnesses`).
    /// Shared by the composer harness popover and Settings (Models & Tools) so
    /// every provider row stacks cleanly with a single-line segmented control.
    pub(crate) fn render_provider_harness_cards(
        &self,
        t: ThemeTokens,
        id_prefix: &'static str,
        cx: &mut Context<Self>,
    ) -> Div {
        let mut provider_rows = div().flex().flex_col().gap_1p5();
        let provider_specs: [(&str, &str, &[HarnessSelectionId]); 4] = [
            (
                "openai",
                "OpenAI",
                &[
                    HarnessSelectionId::Native,
                    HarnessSelectionId::Codex,
                    HarnessSelectionId::OpenCode,
                    HarnessSelectionId::Acp,
                ],
            ),
            (
                "anthropic",
                "Anthropic",
                &[
                    HarnessSelectionId::Native,
                    HarnessSelectionId::ClaudeCode,
                    HarnessSelectionId::OpenCode,
                    HarnessSelectionId::Acp,
                ],
            ),
            (
                "google",
                "Google",
                &[
                    HarnessSelectionId::Native,
                    HarnessSelectionId::OpenCode,
                    HarnessSelectionId::Acp,
                ],
            ),
            (
                "meta",
                "Meta AI",
                &[
                    HarnessSelectionId::Native,
                    HarnessSelectionId::Muse,
                    HarnessSelectionId::OpenCode,
                    HarnessSelectionId::Acp,
                ],
            ),
        ];

        let short_label = |hid: HarnessSelectionId| match hid {
            HarnessSelectionId::Native => "Native",
            HarnessSelectionId::ClaudeCode => "Claude Code",
            HarnessSelectionId::Codex => "Codex",
            HarnessSelectionId::Antigravity => "Antigravity",
            HarnessSelectionId::Muse => "Muse",
            HarnessSelectionId::OpenCode => "OpenCode",
            HarnessSelectionId::Acp => "ACP",
        };

        for (pidx, (prov_key, prov_label, allowed)) in provider_specs.into_iter().enumerate() {
            let current = self.state.provider_harness(prov_key);
            let mut segments = div()
                .flex()
                .items_center()
                .gap_1()
                .p_0p5()
                .rounded(px(7.0))
                .bg(c(t.surface_2));

            for (hidx, &hid) in allowed.iter().enumerate() {
                let selected = current == hid;
                let available = hid == HarnessSelectionId::Native
                    || self.state.harnesses.is_empty()
                    || self
                        .state
                        .harnesses
                        .iter()
                        .find(|h| h.id == hid)
                        .is_some_and(|h| h.available);
                let is_secondary = matches!(
                    hid,
                    HarnessSelectionId::OpenCode | HarnessSelectionId::Acp
                );
                if is_secondary && !available && !selected {
                    continue;
                }
                let prov_owned = prov_key.to_string();
                let clickable = available || selected;
                segments = segments.child(
                    div()
                        .id((id_prefix, pidx * 10 + hidx))
                        .flex_1()
                        .min_w(px(0.0))
                        .flex()
                        .items_center()
                        .justify_center()
                        .px_2()
                        .py_1()
                        .rounded(px(5.0))
                        .bg(c(if selected { t.ok_soft } else { t.surface_2 }))
                        .border_1()
                        .border_color(c(if selected { t.ok } else { t.surface_2 }))
                        .text_xs()
                        .font_weight(if selected {
                            FontWeight::MEDIUM
                        } else {
                            FontWeight::NORMAL
                        })
                        .text_color(c(if selected {
                            t.ok
                        } else if available {
                            t.text_2
                        } else {
                            t.text_3
                        }))
                        .when(!clickable, |el| el.opacity(0.45))
                        .when(clickable, |el| {
                            el.cursor_pointer()
                                .hover(|s| s.bg(if selected { c(t.ok_soft) } else { hover_bg(t) }))
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    cx.stop_propagation();
                                    let _ = this.cmd_tx.send(DaemonCommand::SetProviderHarness {
                                        provider: prov_owned.clone(),
                                        harness: hid,
                                    });
                                    cx.notify();
                                }))
                        })
                        .child(short_label(hid)),
                );
            }

            provider_rows = provider_rows.child(
                div()
                    .p_2()
                    .rounded(px(9.0))
                    .bg(c(t.surface))
                    .border_1()
                    .border_color(c(t.line))
                    .flex()
                    .flex_col()
                    .gap_1p5()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .text_xs()
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(c(t.text))
                                    .child(prov_label),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(c(if current == HarnessSelectionId::Native {
                                        t.text_3
                                    } else {
                                        t.ok
                                    }))
                                    .child(short_label(current)),
                            ),
                    )
                    .child(segments),
            );
        }

        provider_rows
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
                            .min_w(px(0.0))
                            .overflow_hidden()
                            .whitespace_nowrap()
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
                            .min_w(px(0.0))
                            .overflow_hidden()
                            .whitespace_nowrap()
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
                    )
                    .child(
                        div()
                            .id("cfg-reset-btn")
                            .px_2p5()
                            .py_1p5()
                            .rounded(px(7.0))
                            .bg(c(t.surface_2))
                            .hover(|s| s.bg(c(t.warn_soft)))
                            .text_size(px(12.0))
                            .text_color(c(t.text_2))
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, _| {
                                let k = if this.config_key_buf.value.trim().is_empty() {
                                    placeholder_key.to_string()
                                } else {
                                    this.config_key_buf.value.trim().to_string()
                                };
                                let _ = this.cmd_tx.send(DaemonCommand::ResetConfigKey(k));
                            }))
                            .child("Reset"),
                    ),
            )
            .when_some(self.state.config_inspect_result.clone(), |el, out| {
                el.child(
                    div()
                        .p_2p5()
                        .rounded(px(7.0))
                        .bg(c(t.code))
                        .font_family("monospace")
                        .text_size(px(11.5))
                        .text_color(c(t.text_2))
                        .child(out),
                )
            })
    }
}

/// Validates an OAuth/sign-in URL emitted by a CLI harness before opening it in
/// the user's system browser. Enforces `https:`, rejects embedded credentials or
/// whitespace, and restricts hostnames strictly per harness.
pub(crate) fn safe_harness_auth_url(harness: HarnessSelectionId, raw_url: &str) -> Option<String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_whitespace) {
        return None;
    }
    let parsed = url::Url::parse(trimmed).ok()?;
    if parsed.scheme() != "https" || !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    let allowed = match harness {
        HarnessSelectionId::ClaudeCode => {
            matches!(
                host.as_str(),
                "claude.ai" | "claude.com" | "anthropic.com"
            ) || host.ends_with(".claude.ai")
                || host.ends_with(".claude.com")
                || host.ends_with(".anthropic.com")
        }
        _ => false,
    };
    allowed.then(|| parsed.to_string())
}

#[cfg(test)]
mod harness_auth_url_tests {
    use super::*;

    #[test]
    fn safe_harness_auth_url_enforces_https_and_per_harness_host_allowlist() {
        assert!(safe_harness_auth_url(
            HarnessSelectionId::ClaudeCode,
            "https://claude.ai/oauth/authorize?client_id=abc",
        )
        .is_some());
        assert!(safe_harness_auth_url(
            HarnessSelectionId::ClaudeCode,
            "https://console.anthropic.com/oauth/authorize",
        )
        .is_some());
        // Paused Antigravity harness is rejected even for accounts.google.com.
        assert!(safe_harness_auth_url(
            HarnessSelectionId::Antigravity,
            "https://accounts.google.com/o/oauth2/v2/auth?scope=openid",
        )
        .is_none());
        // Cross-harness & phishing hosts, non-HTTPS, credentials, and whitespace are rejected.
        assert!(safe_harness_auth_url(
            HarnessSelectionId::ClaudeCode,
            "https://accounts.google.com/o/oauth2/v2/auth",
        )
        .is_none());
        assert!(safe_harness_auth_url(
            HarnessSelectionId::Antigravity,
            "https://claude.ai/oauth/authorize",
        )
        .is_none());
        assert!(safe_harness_auth_url(
            HarnessSelectionId::Muse,
            "https://claude.ai/oauth/authorize",
        )
        .is_none());
        assert!(safe_harness_auth_url(
            HarnessSelectionId::ClaudeCode,
            "https://evil-claude.ai.attacker.test/phish",
        )
        .is_none());
        assert!(safe_harness_auth_url(
            HarnessSelectionId::ClaudeCode,
            "http://claude.ai/oauth/authorize",
        )
        .is_none());
        assert!(safe_harness_auth_url(
            HarnessSelectionId::ClaudeCode,
            "https://user:pass@claude.ai/oauth/authorize",
        )
        .is_none());
        assert!(safe_harness_auth_url(
            HarnessSelectionId::ClaudeCode,
            "file:///etc/passwd",
        )
        .is_none());
    }
}
