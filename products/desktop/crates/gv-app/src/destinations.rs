//! Full GoodVibes Destinations matching WebUI's navigation map:
//! - Work (`All` | `Sessions` | `Agents` | `Processes` | `Approvals` | `Checkpoints`)
//! - Library (`Memory` | `Knowledge` | `Review`)
//! - Personal (`Calendar` | `Mail` | `Occasions` | `Check-ins`)
//! - Places (`MCP Workbench` | `Capabilities` | `Worktrees` | `Devices & Remote`)

use gpui::prelude::FluentBuilder;
use gpui::{
    AnyElement, Context, Div, FontWeight, InteractiveElement, IntoElement, ParentElement, Stateful,
    StatefulInteractiveElement, Styled, div, px,
};
use gv_state::{ConfirmAction, LibraryTab, NavSection, PersonalTab, PlacesTab, RightPanel, WorkTab};
use gv_theme::{ThemeTokens, glyphs};

use crate::app_shell::truncate_chars;
use crate::daemon_worker::DaemonCommand;
use crate::icons::{Icon, icon};
use crate::views::{
    c, empty_state, format_timestamp_short, hover_bg, humanize_status, render_markdown_content,
    stat_tile, status_dot, toggle_switch,
};
use crate::{ActiveInput, GoodVibesDesktop};

fn format_elapsed_ms(ms: u64) -> String {
    let secs = ms / 1000;
    if secs < 60 {
        format!("{secs}s")
    } else if secs < 3600 {
        format!("{}m {}s", secs / 60, secs % 60)
    } else {
        format!("{}h {}m", secs / 3600, (secs % 3600) / 60)
    }
}

fn fleet_node_matches_work_tab(node: &gv_protocol::FleetProcessNode, tab: WorkTab) -> bool {
    match tab {
        WorkTab::Sessions => {
            node.kind.contains("session")
                || node.kind == "hosted"
                || node.kind == "acp-agent"
                || node.kind == "observed-external"
        }
        WorkTab::Agents => matches!(
            node.kind.as_str(),
            "agent"
                | "acp-agent"
                | "observed-external"
                | "contract"
                | "contract-group"
                | "contract-unit"
                | "attempt-group"
                | "workflow"
        ),
        WorkTab::Processes => matches!(
            node.kind.as_str(),
            "background-process"
                | "process"
                | "shell"
                | "watcher"
                | "schedule"
                | "trigger"
                | "hook-action"
                | "code-index"
        ),
        _ => true,
    }
}

impl GoodVibesDesktop {
    // ═══════════════════════════════════════════════════════════════════════
    // WORK (All / Sessions / Agents / Processes / Approvals / Checkpoints)
    // ═══════════════════════════════════════════════════════════════════════
    pub(crate) fn render_work_view(&self, t: ThemeTokens, main_w: f32, cx: &mut Context<Self>) -> Div {
        let dm = self.state.density.metrics();
        let mut tabs = div()
            .p(px(3.0))
            .rounded(px(10.0))
            .bg(c(t.surface_2))
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(2.0));
        for (idx, tab) in WorkTab::ALL.into_iter().enumerate() {
            let active = self.state.work_tab == tab;
            tabs = tabs.child(
                div()
                    .id(("work-tab", idx))
                    .px_3()
                    .py_1p5()
                    .rounded(px(7.0))
                    .bg(c(if active { t.surface } else { t.surface_2 }))
                    .hover(|s| s.bg(if active { c(t.surface) } else { hover_bg(t) }))
                    .text_size(px(12.5))
                    .font_weight(if active {
                        FontWeight::MEDIUM
                    } else {
                        FontWeight::NORMAL
                    })
                    .text_color(c(if active { t.text } else { t.text_3 }))
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.state.work_tab = tab;
                        cx.notify();
                    }))
                    .child(tab.label()),
            );
        }

        let body: AnyElement = match self.state.work_tab {
            WorkTab::All | WorkTab::Sessions | WorkTab::Agents | WorkTab::Processes => {
                self.render_work_fleet_split(t, main_w, cx).into_any_element()
            }
            WorkTab::Approvals => self.render_work_approvals_list(t, cx).into_any_element(),
            WorkTab::Checkpoints => self.render_work_checkpoints_list(t, cx).into_any_element(),
        };

        let new_task_bar = if self.state.new_work_open {
            let (wt, wph) = self.work_create_buf.display_with_caret(
                "Task title, work-plan item, or owner/repo for CI watch…",
                self.active_input == ActiveInput::WorkCreate,
            );
            Some(
                div()
                    .p_3()
                    .rounded(px(10.0))
                    .bg(c(t.surface))
                    .border_1()
                    .border_color(c(t.accent))
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(
                        div()
                            .id("work-create-input")
                            .flex_1()
                            .min_w(px(0.0))
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .px_3()
                            .py_1p5()
                            .rounded(px(8.0))
                            .bg(c(t.code))
                            .text_size(px(13.0))
                            .text_color(c(if wph { t.text_3 } else { t.text }))
                            .cursor_text()
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.active_input = ActiveInput::WorkCreate;
                                window.focus(&this.focus_handle, cx);
                                cx.notify();
                            }))
                            .child(wt),
                    )
                    .child(
                        div()
                            .id("work-create-save")
                            .px_3()
                            .py_1p5()
                            .rounded(px(8.0))
                            .bg(c(t.primary_bg))
                            .text_size(px(12.5))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(c(t.primary_fg))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                let title = std::mem::take(&mut this.work_create_buf.value);
                                this.work_create_buf.cursor = 0;
                                if !title.trim().is_empty() {
                                    let _ = this.cmd_tx.send(DaemonCommand::CreateTask {
                                        title: title.trim().to_string(),
                                        description: None,
                                    });
                                }
                                this.state.new_work_open = false;
                                this.active_input = ActiveInput::Composer;
                                cx.notify();
                            }))
                            .child("Create task"),
                    )
                    .child(
                        div()
                            .id("work-create-plan-item")
                            .px_2p5()
                            .py_1p5()
                            .rounded(px(8.0))
                            .bg(c(t.surface_2))
                            .hover(|s| s.bg(hover_bg(t)))
                            .text_size(px(12.0))
                            .text_color(c(t.text))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                let title = std::mem::take(&mut this.work_create_buf.value);
                                this.work_create_buf.cursor = 0;
                                if !title.trim().is_empty() {
                                    let _ = this.cmd_tx.send(DaemonCommand::CreateWorkPlanTask(
                                        title.trim().to_string(),
                                    ));
                                }
                                this.state.new_work_open = false;
                                this.active_input = ActiveInput::Composer;
                                cx.notify();
                            }))
                            .child("+ Plan item"),
                    )
                    .child(
                        div()
                            .id("work-create-ci-watch")
                            .px_2p5()
                            .py_1p5()
                            .rounded(px(8.0))
                            .bg(c(t.surface_2))
                            .hover(|s| s.bg(hover_bg(t)))
                            .text_size(px(12.0))
                            .text_color(c(t.text_2))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                let repo = std::mem::take(&mut this.work_create_buf.value);
                                this.work_create_buf.cursor = 0;
                                if !repo.trim().is_empty() {
                                    let _ = this.cmd_tx.send(DaemonCommand::CreateCiWatch(
                                        repo.trim().to_string(),
                                    ));
                                }
                                this.state.new_work_open = false;
                                this.active_input = ActiveInput::Composer;
                                cx.notify();
                            }))
                            .child("Watch CI"),
                    ),
            )
        } else {
            None
        };

        div()
            .flex_1()
            .min_w(px(0.0))
            .h_full()
            .bg(c(t.canvas))
            .px(px(dm.page_pad_x))
            .py(px(dm.page_pad_y))
            .flex()
            .flex_col()
            .gap(px(dm.section_gap))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_4()
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_0p5()
                            .child(
                                div()
                                    .text_size(px(22.0))
                                    .line_height(px(28.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(c(t.text))
                                    .child("Work"),
                            )
                            .child(
                                div()
                                    .text_size(px(13.5))
                                    .text_color(c(t.text_2))
                                    .child("What is running for you, and what needs you"),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(
                                div()
                                    .id("work-new-task-btn")
                                    .px_3()
                                    .py_1p5()
                                    .rounded(px(8.0))
                                    .bg(c(t.surface))
                                    .hover(|s| s.bg(hover_bg(t)))
                                    .border_1()
                                    .border_color(c(t.line_strong))
                                    .text_size(px(12.5))
                                    .text_color(c(t.text))
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.state.new_work_open = !this.state.new_work_open;
                                        if this.state.new_work_open {
                                            this.work_create_buf.clear();
                                            this.active_input = ActiveInput::WorkCreate;
                                            window.focus(&this.focus_handle, cx);
                                        }
                                        cx.notify();
                                    }))
                                    .child("+ New task"),
                            )
                            .child(
                                div()
                                    .id("work-clean-btn")
                                    .px_3()
                                    .py_1p5()
                                    .rounded(px(8.0))
                                    .bg(c(t.surface))
                                    .hover(|s| s.bg(hover_bg(t)))
                                    .border_1()
                                    .border_color(c(t.line))
                                    .text_size(px(12.5))
                                    .text_color(c(t.text_2))
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, _| {
                                        let _ = this.cmd_tx.send(DaemonCommand::CleanFleet);
                                    }))
                                    .child("Clean finished"),
                            )
                            .child(
                                div()
                                    .id("work-new-chat-btn")
                                    .px_3()
                                    .py_1p5()
                                    .rounded(px(8.0))
                                    .bg(c(t.primary_bg))
                                    .hover(|s| s.opacity(0.9))
                                    .text_size(px(12.5))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(c(t.primary_fg))
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.start_new_chat(window, cx);
                                    }))
                                    .child("+ New chat"),
                            ),
                    ),
            )
            .child(div().flex().child(tabs))
            .children(new_task_bar)
            .child(body)
    }

    fn render_work_fleet_split(
        &self,
        t: ThemeTokens,
        main_w: f32,
        cx: &mut Context<Self>,
    ) -> Div {
        let rows = self.state.fleet_tree_rows();
        let hidden_bg = self
            .state
            .fleet_nodes
            .iter()
            .filter(|n| {
                n.is_hidden_background_by_default()
                    && fleet_node_matches_work_tab(n, self.state.work_tab)
            })
            .count();
        let filtered: Vec<_> = rows
            .into_iter()
            .filter(|r| fleet_node_matches_work_tab(&r.node, self.state.work_tab))
            .collect();

        let active_selected_id = self
            .state
            .selected_fleet_node_id
            .as_deref()
            .filter(|id| filtered.iter().any(|r| r.node.id == *id))
            .or_else(|| filtered.first().map(|r| r.node.id.as_str()));

        let mut left_list = div().flex().flex_col().gap_2();
        if filtered.is_empty() && self.state.work_items.is_empty() && self.state.ci_watches.is_empty()
        {
            left_list = left_list.child(empty_state(
                t,
                "Nothing running right now",
                "Active contracts, open CLI harnesses, parallel fleet workers, and CI watches appear here live.",
            ));
        } else {
            for (idx, row) in filtered.iter().enumerate() {
                let n = &row.node;
                let selected = active_selected_id == Some(n.id.as_str());
                let nid = n.id.clone();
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
                left_list = left_list.child(
                    div()
                        .id(("work-node-row", idx))
                        .ml(px((row.depth as f32) * 14.0))
                        .p_3()
                        .rounded(px(10.0))
                        .bg(c(if selected { t.surface_2 } else { t.surface }))
                        .hover(|s| s.bg(hover_bg(t)))
                        .border_1()
                        .border_color(c(if selected { t.accent } else { t.line }))
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap_2()
                        .cursor_pointer()
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.state.selected_fleet_node_id = Some(nid.clone());
                            cx.notify();
                        }))
                        .child(
                            div()
                                .flex()
                                .flex_col()
                                .gap_0p5()
                                .child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .gap_2()
                                        .child(div().text_xs().text_color(c(col)).child(glyph))
                                        .child(
                                            div()
                                                .text_sm()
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
                                        .child(format!(
                                            "{} · {} · {}",
                                            humanize_status(&n.kind),
                                            humanize_status(&n.state),
                                            n.display_subtitle()
                                        )),
                                ),
                        )
                        .child(
                            div()
                                .text_xs()
                                .text_color(c(t.text_3))
                                .child(format_elapsed_ms(n.elapsed_ms)),
                        ),
                );
            }

            if !self.state.work_items.is_empty() {
                left_list = left_list.child(
                    div()
                        .pt_2()
                        .text_xs()
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(c(t.text_3))
                        .child(format!("WORK PLANS ({})", self.state.work_items.len())),
                );
                for (widx, w) in self.state.work_items.iter().enumerate() {
                    let wid_app = w.id.clone();
                    let wid_dis = w.id.clone();
                    let has_plan_actions = matches!(
                        w.state.as_str(),
                        "plan-waiting" | "planned" | "draft" | "awaiting-approval" | "pending"
                    );
                    left_list = left_list.child(
                        div()
                            .p_3()
                            .rounded(px(10.0))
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
                                            .text_sm()
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(c(t.text))
                                            .child(w.title.clone()),
                                    )
                                    .child(div().text_xs().text_color(c(t.accent)).child(w.state.clone())),
                            )
                            .when_some(w.goal.clone(), |el, g| {
                                el.child(div().text_xs().text_color(c(t.text_3)).child(g))
                            })
                            .when(has_plan_actions, |el| {
                                el.child(
                                    div()
                                        .flex()
                                        .gap_2()
                                        .pt_1()
                                        .child(
                                            div()
                                                .id(("work-plan-app", widx))
                                                .px_2p5()
                                                .py_1()
                                                .rounded(px(6.0))
                                                .bg(c(t.primary_bg))
                                                .text_xs()
                                                .font_weight(FontWeight::SEMIBOLD)
                                                .text_color(c(t.primary_fg))
                                                .cursor_pointer()
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    cx.stop_propagation();
                                                    let _ = this.cmd_tx.send(
                                                        DaemonCommand::ApproveWorkPlan(wid_app.clone()),
                                                    );
                                                    cx.notify();
                                                }))
                                                .child("Approve plan"),
                                        )
                                        .child(
                                            div()
                                                .id(("work-plan-dis", widx))
                                                .px_2p5()
                                                .py_1()
                                                .rounded(px(6.0))
                                                .bg(c(t.bad_soft))
                                                .text_xs()
                                                .text_color(c(t.bad))
                                                .cursor_pointer()
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    cx.stop_propagation();
                                                    let _ = this.cmd_tx.send(
                                                        DaemonCommand::DiscardWorkPlan(wid_dis.clone()),
                                                    );
                                                    cx.notify();
                                                }))
                                                .child("Discard"),
                                        ),
                                )
                            }),
                    );
                }
            }

            if !self.state.ci_watches.is_empty() {
                left_list = left_list.child(
                    div()
                        .pt_2()
                        .text_xs()
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(c(t.text_3))
                        .child(format!("CI WATCHES ({})", self.state.ci_watches.len())),
                );
                for (cidx, ci) in self.state.ci_watches.iter().enumerate() {
                    let ci_id = ci.id.clone();
                    left_list = left_list.child(
                        div()
                            .p_3()
                            .rounded(px(10.0))
                            .bg(c(t.surface))
                            .border_1()
                            .border_color(c(t.line))
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap_2()
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .gap_0p5()
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(c(t.text))
                                            .child(format!(
                                                "{} {}",
                                                ci.repo,
                                                ci.r#ref.as_deref().unwrap_or("")
                                            )),
                                    )
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(c(t.text_3))
                                            .child(
                                                ci.last_overall
                                                    .clone()
                                                    .unwrap_or_else(|| "watching".into()),
                                            ),
                                    ),
                            )
                                .child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .gap_1()
                                        .child(
                                            div()
                                                .id(("ci-watch-run", cidx))
                                                .px_2p5()
                                                .py_1()
                                                .rounded(px(6.0))
                                                .bg(c(t.surface_2))
                                                .hover(|s| s.bg(hover_bg(t)))
                                                .text_xs()
                                                .text_color(c(t.text))
                                                .cursor_pointer()
                                                .on_click(cx.listener({
                                                    let ci_id = ci_id.clone();
                                                    move |this, _, _, cx| {
                                                        cx.stop_propagation();
                                                        let _ = this.cmd_tx.send(
                                                            DaemonCommand::RunCiWatch(ci_id.clone()),
                                                        );
                                                        cx.notify();
                                                    }
                                                }))
                                                .child("Run now"),
                                        )
                                        .child(
                                            div()
                                                .id(("ci-watch-del", cidx))
                                                .p_1()
                                                .rounded(px(6.0))
                                                .hover(|s| s.bg(c(t.bad_soft)))
                                                .cursor_pointer()
                                                .on_click(cx.listener({
                                                    let repo = ci.repo.clone();
                                                    move |this, _, _, cx| {
                                                        cx.stop_propagation();
                                                        this.state.pending_confirm =
                                                            Some(ConfirmAction::DeleteCiWatch {
                                                                id: ci_id.clone(),
                                                                repo: repo.clone(),
                                                            });
                                                        cx.notify();
                                                    }
                                                }))
                                                .child(icon(Icon::X, 12.5, t.text_3)),
                                        ),
                                ),
                    );
                }
            }
        }

        if hidden_bg > 0 {
            let showing = self.state.show_system_fleet;
            let toggle_label = if showing {
                format!("Hide background services ({hidden_bg}) ⌄")
            } else {
                format!("Background services ({hidden_bg} hidden) ›")
            };
            left_list = left_list.child(
                div()
                    .id("work-toggle-system-fleet")
                    .mt_1()
                    .px_2p5()
                    .py_1p5()
                    .rounded(px(8.0))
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

        // Right master-detail inspector for selected fleet node (only from visible rows)
        let selected_node = active_selected_id
            .and_then(|id| filtered.iter().find(|r| r.node.id == id))
            .map(|r| &r.node);

        let stacked = main_w < 780.0;
        let detail_pane = if let Some(node) = selected_node {
            let nid_steer = node.id.clone();
            let nid_int = node.id.clone();
            let nid_stop = node.id.clone();
            let nid_resume = node.id.clone();
            div()
                .id("work-detail-scroll")
                .when(!stacked, |el| el.flex_1().min_w(px(0.0)))
                .when(stacked, |el| el.w_full().flex_none())
                .min_h(px(0.0))
                .overflow_y_scroll()
                .p_4()
                .rounded(px(12.0))
                .bg(c(t.surface))
                .border_1()
                .border_color(c(t.line))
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
                                .flex_col()
                                .gap_1()
                                .child(
                                    div()
                                        .text_size(px(15.5))
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(c(t.text))
                                        .child(node.label.clone()),
                                )
                                .child(
                                    div()
                                        .text_size(px(12.0))
                                        .text_color(c(t.text_3))
                                        .child(format!(
                                            "{} · {} · {}",
                                            humanize_status(&node.kind),
                                            humanize_status(&node.state),
                                            node.display_subtitle()
                                        )),
                                ),
                        )
                        .when(node.capabilities.resumable, |el| {
                            el.child(
                                div()
                                    .id("work-resume-node")
                                    .px_2p5()
                                    .py_1()
                                    .rounded(px(7.0))
                                    .bg(c(t.surface_2))
                                    .hover(|s| s.bg(hover_bg(t)))
                                    .text_size(px(12.0))
                                    .text_color(c(t.text_2))
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, _, _| {
                                        let _ = this.cmd_tx.send(DaemonCommand::ResumeFleetNode(
                                            nid_resume.clone(),
                                        ));
                                    }))
                                    .child("Resume"),
                            )
                        }),
                )
                .when(!node.task.is_empty(), |el| {
                    el.child(
                        div()
                            .p_3()
                            .rounded(px(8.0))
                            .bg(c(t.code))
                            .text_xs()
                            .text_color(c(t.text_2))
                            .child(node.task.clone()),
                    )
                })
                .when_some(node.current_activity.clone(), |el, act| {
                    el.child(
                        div()
                            .text_xs()
                            .text_color(c(t.accent))
                            .child(format!("Activity: {} · {}", act.kind, act.text)),
                    )
                })
                .child(
                    div()
                        .flex()
                        .flex_wrap()
                        .gap_2()
                        .when(
                            node.capabilities.steerable && node.kind != "observed-external",
                            |el| {
                            el.child(
                                div()
                                    .id("work-detail-steer")
                                    .px_3()
                                    .py_1p5()
                                    .rounded(px(8.0))
                                    .bg(c(t.accent_soft))
                                    .hover(|s| s.bg(hover_bg(t)))
                                    .border_1()
                                    .border_color(c(t.accent))
                                    .text_xs()
                                    .text_color(c(t.accent))
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        cx.stop_propagation();
                                        this.steer_target_id = Some(nid_steer.clone());
                                        this.steer_buf.clear();
                                        this.active_input = ActiveInput::FleetSteer;
                                        window.focus(&this.focus_handle, cx);
                                        cx.notify();
                                    }))
                                    .child("Steer"),
                            )
                        })
                        .when(node.capabilities.interruptible, |el| {
                            el.child(
                                div()
                                    .id("work-detail-interrupt")
                                    .px_3()
                                    .py_1p5()
                                    .rounded(px(8.0))
                                    .bg(c(t.warn_soft))
                                    .hover(|s| s.bg(hover_bg(t)))
                                    .text_xs()
                                    .text_color(c(t.warn))
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        cx.stop_propagation();
                                        let _ = this.cmd_tx.send(
                                            DaemonCommand::InterruptFleetNode(nid_int.clone()),
                                        );
                                        cx.notify();
                                    }))
                                    .child("Interrupt"),
                            )
                        })
                        .when(node.capabilities.killable && !node.is_system_service(), |el| {
                            el.child(
                                div()
                                    .id("work-detail-stop")
                                    .px_3()
                                    .py_1p5()
                                    .rounded(px(8.0))
                                    .bg(c(t.bad_soft))
                                    .hover(|s| s.bg(hover_bg(t)))
                                    .text_xs()
                                    .text_color(c(t.bad))
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        cx.stop_propagation();
                                        let _ = this
                                            .cmd_tx
                                            .send(DaemonCommand::StopFleetNode(nid_stop.clone()));
                                        cx.notify();
                                    }))
                                    .child("Stop"),
                            )
                        }),
                )
                .when(
                    self.steer_target_id.as_deref() == Some(node.id.as_str()),
                    |el| {
                        let (stext, sph) = self.steer_buf.display_with_caret(
                            "Type steer instruction and press Enter…",
                            self.active_input == ActiveInput::FleetSteer,
                        );
                        el.child(
                            div()
                                .id("work-inline-steer-box")
                                .px_2p5()
                                .py_1p5()
                                .rounded(px(8.0))
                                .bg(c(t.code))
                                .border_1()
                                .border_color(c(t.accent))
                                .text_xs()
                                .text_color(c(if sph { t.text_3 } else { t.text }))
                                .cursor_text()
                                .on_click(cx.listener(|this, _, window, cx| {
                                    cx.stop_propagation();
                                    this.active_input = ActiveInput::FleetSteer;
                                    window.focus(&this.focus_handle, cx);
                                    cx.notify();
                                }))
                                .child(stext),
                        )
                    },
                )
        } else {
            div()
                .id("work-detail-scroll")
                .when(!stacked, |el| el.flex_1().min_w(px(0.0)))
                .when(stacked, |el| el.w_full().flex_none())
                .child(empty_state(
                    t,
                    "Select an item",
                    "Click any contract, unit, agent, or process to inspect its state and steer, resume, or stop it.",
                ))
        };

        // Append Contracts, Runtime Tasks, and Project Work Plan into the Work left list
        if !self.state.contract_summaries.is_empty() {
            left_list = left_list.child(
                div()
                    .pt_2()
                    .text_size(px(12.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(c(t.text_3))
                    .child(format!("Contracts ({})", self.state.contract_summaries.len())),
            );
            for (cidx, ct) in self.state.contract_summaries.iter().take(12).enumerate() {
                let cid = ct
                    .get("id")
                    .or_else(|| ct.get("contractId"))
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let title = ct
                    .get("title")
                    .or_else(|| ct.get("goal"))
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or(&cid)
                    .to_string();
                let status = ct
                    .get("status")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("active");
                let cid_cancel = cid.clone();
                left_list = left_list.child(
                    div()
                        .px_3()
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
                                        .text_size(px(13.0))
                                        .text_color(c(t.text))
                                        .child(truncate_chars(&title, 44)),
                                )
                                .child(
                                    div()
                                        .text_size(px(11.5))
                                        .text_color(c(t.text_3))
                                        .child(humanize_status(status)),
                                ),
                        )
                        .when(!cid.is_empty(), |el| {
                            el.child(
                                div()
                                    .id(("cancel-contract", cidx))
                                    .px_2()
                                    .py_0p5()
                                    .rounded(px(6.0))
                                    .bg(c(t.surface_2))
                                    .hover(|s| s.bg(c(t.bad_soft)))
                                    .text_size(px(11.5))
                                    .text_color(c(t.bad))
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, _, _| {
                                        let _ = this.cmd_tx.send(DaemonCommand::CancelContract(
                                            cid_cancel.clone(),
                                        ));
                                    }))
                                    .child("Cancel"),
                            )
                        }),
                );
            }
        }
        if !self.state.runtime_tasks.is_empty() {
            left_list = left_list.child(
                div()
                    .pt_2()
                    .text_size(px(12.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(c(t.text_3))
                    .child(format!("Background Tasks ({})", self.state.runtime_tasks.len())),
            );
            for (tidx, task) in self.state.runtime_tasks.iter().take(12).enumerate() {
                let tid = task
                    .get("id")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let title = task
                    .get("title")
                    .or_else(|| task.get("name"))
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or(&tid)
                    .to_string();
                let status = task
                    .get("status")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("running");
                let tid_retry = tid.clone();
                let tid_cancel = tid.clone();
                left_list = left_list.child(
                    div()
                        .px_3()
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
                                        .text_size(px(13.0))
                                        .text_color(c(t.text))
                                        .child(truncate_chars(&title, 42)),
                                )
                                .child(
                                    div()
                                        .text_size(px(11.5))
                                        .text_color(c(t.text_3))
                                        .child(humanize_status(status)),
                                ),
                        )
                        .when(!tid.is_empty(), |el| {
                            el.child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap_1()
                                    .child(
                                        div()
                                            .id(("retry-rt-task", tidx))
                                            .px_2()
                                            .py_0p5()
                                            .rounded(px(6.0))
                                            .bg(c(t.surface_2))
                                            .text_size(px(11.5))
                                            .text_color(c(t.text_2))
                                            .cursor_pointer()
                                            .on_click(cx.listener(move |this, _, _, _| {
                                                let _ = this.cmd_tx.send(DaemonCommand::RetryTask(
                                                    tid_retry.clone(),
                                                ));
                                            }))
                                            .child("Retry"),
                                    )
                                    .child(
                                        div()
                                            .id(("cancel-rt-task", tidx))
                                            .px_2()
                                            .py_0p5()
                                            .rounded(px(6.0))
                                            .bg(c(t.surface_2))
                                            .hover(|s| s.bg(c(t.bad_soft)))
                                            .text_size(px(11.5))
                                            .text_color(c(t.bad))
                                            .cursor_pointer()
                                            .on_click(cx.listener(move |this, _, _, _| {
                                                let _ = this.cmd_tx.send(
                                                    DaemonCommand::CancelTask(tid_cancel.clone()),
                                                );
                                            }))
                                            .child("Cancel"),
                                    ),
                            )
                        }),
                );
            }
        }
        if !self.state.work_plan_tasks.is_empty() {
            left_list = left_list.child(
                div()
                    .pt_2()
                    .text_size(px(12.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(c(t.text_3))
                    .child(format!("Project Work Plan ({})", self.state.work_plan_tasks.len())),
            );
            for (pidx, pt) in self.state.work_plan_tasks.iter().take(15).enumerate() {
                let pid = pt
                    .get("taskId")
                    .or_else(|| pt.get("id"))
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let title = pt
                    .get("title")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or(&pid)
                    .to_string();
                let done = pt
                    .get("status")
                    .and_then(serde_json::Value::as_str)
                    .is_some_and(|s| s == "done" || s == "completed");
                let pid_tog = pid.clone();
                let pid_del = pid.clone();
                left_list = left_list.child(
                    div()
                        .px_3()
                        .py_2()
                        .border_b_1()
                        .border_color(c(t.line))
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap_2()
                        .child(
                            div()
                                .id(("wp-tog", pidx))
                                .flex_1()
                                .min_w(px(0.0))
                                .flex()
                                .items_center()
                                .gap_2()
                                .cursor_pointer()
                                .on_click(cx.listener(move |this, _, _, _| {
                                    let _ = this.cmd_tx.send(DaemonCommand::ToggleWorkPlanTask {
                                        id: pid_tog.clone(),
                                        done: !done,
                                    });
                                }))
                                .child(status_dot(if done { t.ok } else { t.text_3 }, 7.0))
                                .child(
                                    div()
                                        .text_size(px(13.0))
                                        .text_color(c(if done { t.text_3 } else { t.text }))
                                        .child(title),
                                ),
                        )
                        .when(!pid.is_empty(), |el| {
                            el.child(
                                div()
                                    .id(("wp-del", pidx))
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, _, _| {
                                        let _ = this.cmd_tx.send(DaemonCommand::DeleteWorkPlanTask(
                                            pid_del.clone(),
                                        ));
                                    }))
                                    .child(icon(Icon::X, 12.5, t.text_3)),
                            )
                        }),
                );
            }
        }

        div()
            .flex_1()
            .min_h(px(0.0))
            .flex()
            .when(stacked, |el| el.flex_col())
            .when(!stacked, |el| el.flex_row())
            .gap_4()
            .child(
                div()
                    .id("work-list-scroll")
                    .when(!stacked, |el| el.w(px(380.0)).flex_none())
                    .when(stacked, |el| el.flex_1())
                    .min_h(px(0.0))
                    .overflow_y_scroll()
                    .child(left_list),
            )
            .child(detail_pane)
    }

    fn render_work_approvals_list(&self, t: ThemeTokens, cx: &mut Context<Self>) -> Stateful<Div> {
        let mut list = div().flex().flex_col().gap_3();
        if !self.state.inbox_questions.is_empty() {
            list = list.child(
                div()
                    .text_size(px(12.5))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(c(t.text_2))
                    .child(format!(
                        "Questions waiting for your reply ({})",
                        self.state.inbox_questions.len()
                    )),
            );
            for (qidx, q) in self.state.inbox_questions.iter().take(12).enumerate() {
                let qid = q
                    .get("id")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let qrev = q.get("revision").and_then(serde_json::Value::as_u64);
                let prompt = q
                    .get("question")
                    .or_else(|| q.get("prompt"))
                    .or_else(|| q.get("title"))
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("Agent question")
                    .to_string();
                let qid_yes = qid.clone();
                let qid_no = qid.clone();
                let options: Vec<String> = q
                    .get("options")
                    .and_then(serde_json::Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| {
                                v.as_str()
                                    .or_else(|| v.get("label").and_then(serde_json::Value::as_str))
                                    .or_else(|| v.get("value").and_then(serde_json::Value::as_str))
                                    .map(str::to_string)
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                list = list.child(
                    div()
                        .p_3p5()
                        .rounded(px(10.0))
                        .bg(c(t.surface))
                        .border_1()
                        .border_color(c(t.accent))
                        .flex()
                        .flex_col()
                        .gap_2()
                        .child(
                            div()
                                .text_size(px(13.5))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(c(t.text))
                                .child(prompt),
                        )
                        .when(!qid.is_empty(), |el| {
                            let mut btns = div().flex().flex_wrap().gap_2();
                            if !options.is_empty() {
                                for (oidx, opt) in options.into_iter().take(6).enumerate() {
                                    let qid_opt = qid.clone();
                                    let opt_send = opt.clone();
                                    btns = btns.child(
                                        div()
                                            .id(("inbox-q-opt", qidx * 10 + oidx))
                                            .px_3()
                                            .py_1()
                                            .rounded(px(7.0))
                                            .bg(c(if oidx == 0 {
                                                t.primary_bg
                                            } else {
                                                t.surface_2
                                            }))
                                            .text_xs()
                                            .font_weight(if oidx == 0 {
                                                FontWeight::SEMIBOLD
                                            } else {
                                                FontWeight::NORMAL
                                            })
                                            .text_color(c(if oidx == 0 {
                                                t.primary_fg
                                            } else {
                                                t.text
                                            }))
                                            .cursor_pointer()
                                            .on_click(cx.listener(move |this, _, _, _| {
                                                let _ = this.cmd_tx.send(
                                                    DaemonCommand::AnswerInboxQuestion {
                                                        id: qid_opt.clone(),
                                                        option: Some(opt_send.clone()),
                                                        text: None,
                                                        expected_revision: qrev,
                                                    },
                                                );
                                            }))
                                            .child(opt),
                                    );
                                }
                            } else {
                                btns = btns
                                    .child(
                                        div()
                                            .id(("inbox-q-yes", qidx))
                                            .px_3()
                                            .py_1()
                                            .rounded(px(7.0))
                                            .bg(c(t.primary_bg))
                                            .text_xs()
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(c(t.primary_fg))
                                            .cursor_pointer()
                                            .on_click(cx.listener(move |this, _, _, _| {
                                                let _ = this.cmd_tx.send(
                                                    DaemonCommand::AnswerInboxQuestion {
                                                        id: qid_yes.clone(),
                                                        option: None,
                                                        text: Some("yes".into()),
                                                        expected_revision: qrev,
                                                    },
                                                );
                                            }))
                                            .child("Yes, proceed"),
                                    )
                                    .child(
                                        div()
                                            .id(("inbox-q-no", qidx))
                                            .px_3()
                                            .py_1()
                                            .rounded(px(7.0))
                                            .bg(c(t.surface_2))
                                            .hover(|s| s.bg(c(t.bad_soft)))
                                            .text_xs()
                                            .text_color(c(t.text_2))
                                            .cursor_pointer()
                                            .on_click(cx.listener(move |this, _, _, _| {
                                                let _ = this.cmd_tx.send(
                                                    DaemonCommand::AnswerInboxQuestion {
                                                        id: qid_no.clone(),
                                                        option: None,
                                                        text: Some("no".into()),
                                                        expected_revision: qrev,
                                                    },
                                                );
                                            }))
                                            .child("No"),
                                    );
                            }
                            el.child(btns)
                        }),
                );
            }
        }
        let fleet_attn = self.state.fleet_attention_nodes();
        if !fleet_attn.is_empty() {
            list = list.child(
                div()
                    .text_size(px(12.5))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(c(t.text_2))
                    .child(format!("Needs attention ({})", fleet_attn.len())),
            );
            for (fidx, node) in fleet_attn.iter().enumerate() {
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
                        .p_4()
                        .rounded(px(12.0))
                        .bg(c(t.surface))
                        .border_1()
                        .border_color(c(border_col))
                        .flex()
                        .flex_col()
                        .gap_3()
                        .child(
                            div()
                                .text_sm()
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(c(t.text))
                                .child(node.label.clone()),
                        )
                        .child(
                            div()
                                .px_3()
                                .py_2()
                                .rounded(px(8.0))
                                .bg(c(t.code))
                                .text_xs()
                                .text_color(c(t.text_2))
                                .child(detail),
                        )
                        .child(
                            div()
                                .flex()
                                .gap_2()
                                .child(
                                    div()
                                        .id(("work-attn-open", fidx))
                                        .px_3()
                                        .py_1p5()
                                        .rounded(px(8.0))
                                        .bg(c(t.surface_2))
                                        .hover(|s| s.bg(hover_bg(t)))
                                        .text_xs()
                                        .text_color(c(t.text))
                                        .cursor_pointer()
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.state.selected_fleet_node_id =
                                                Some(nid_open.clone());
                                            this.state.work_tab = WorkTab::All;
                                            cx.notify();
                                        }))
                                        .child("Inspect"),
                                )
                                .when(node.capabilities.resumable, |el| {
                                    el.child(
                                        div()
                                            .id(("work-attn-resume", fidx))
                                            .px_3()
                                            .py_1p5()
                                            .rounded(px(8.0))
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
        }
        if self.state.approvals.is_empty()
            && self.state.inbox_questions.is_empty()
            && fleet_attn.is_empty()
        {
            list = list.child(empty_state(
                t,
                "All caught up",
                "No pending approvals or questions are waiting for your decision.",
            ));
        } else {
            for (idx, item) in self.state.approvals.iter().enumerate() {
                let id_once = item.id.clone();
                let id_always = item.id.clone();
                let id_deny = item.id.clone();
                let rev = item.revision;
                list = list.child(
                    div()
                        .p_4()
                        .rounded(px(12.0))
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
                                .gap_2()
                                .child(
                                    div()
                                        .id(("work-appr-once", idx))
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
                                                remember_tier: None,
                                            });
                                        }))
                                        .child("Yes, once"),
                                )
                                .child(
                                    div()
                                        .id(("work-appr-always", idx))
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
                                                remember_tier: Some("session".into()),
                                            });
                                        }))
                                        .child("Yes, and remember"),
                                )
                                .child(
                                    div()
                                        .id(("work-appr-deny", idx))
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
            .id("work-approvals-scroll")
            .flex_1()
            .min_h(px(0.0))
            .overflow_y_scroll()
            .child(list)
    }

    fn render_work_checkpoints_list(&self, t: ThemeTokens, cx: &mut Context<Self>) -> Stateful<Div> {
        let mut list = div().flex().flex_col().gap_2().child(
            div()
                .flex()
                .items_center()
                .justify_between()
                .pb_1()
                .child(
                    div()
                        .text_xs()
                        .text_color(c(t.text_3))
                        .child(format!("{} checkpoint(s) stored", self.state.checkpoints.len())),
                )
                .child(
                    div()
                        .id("work-cp-create-btn")
                        .px_3()
                        .py_1()
                        .rounded(px(8.0))
                        .bg(c(t.primary_bg))
                        .hover(|s| s.opacity(0.9))
                        .text_xs()
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(c(t.primary_fg))
                        .cursor_pointer()
                        .on_click(cx.listener(|this, _, _, cx| {
                            cx.stop_propagation();
                            let _ = this.cmd_tx.send(DaemonCommand::CreateCheckpoint {
                                label: Some("Manual snapshot from Desktop".into()),
                                session_id: this.state.active_session_id.clone(),
                            });
                            cx.notify();
                        }))
                        .child("+ Create checkpoint"),
                ),
        );

        if let Some(prev) = &self.state.pending_restore_preview {
            let cid = prev.id.clone();
            let tok = prev.resolved_token().map(str::to_string);
            let restore_sid = prev
                .session_id
                .clone()
                .or_else(|| self.state.active_session_id.clone());
            let files_desc = prev.display_summary();
            list = list.child(
                div()
                    .p_3()
                    .rounded(px(10.0))
                    .bg(c(t.surface))
                    .border_1()
                    .border_color(c(t.warn))
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_0p5()
                            .child(
                                div()
                                    .text_xs()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(c(t.warn))
                                    .child(format!("Confirm restore of checkpoint {}?", prev.id)),
                            )
                            .child(div().text_xs().text_color(c(t.text_2)).child(files_desc)),
                    )
                    .child(
                        div()
                            .flex()
                            .gap_2()
                            .child(
                                div()
                                    .id("work-cp-restore-confirm")
                                    .px_3()
                                    .py_1()
                                    .rounded(px(7.0))
                                    .bg(c(t.primary_bg))
                                    .text_xs()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(c(t.primary_fg))
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        cx.stop_propagation();
                                        this.state.pending_restore_preview = None;
                                        let _ = this.cmd_tx.send(
                                            DaemonCommand::ConfirmRestoreCheckpoint {
                                                id: cid.clone(),
                                                confirm_token: tok.clone(),
                                                session_id: restore_sid.clone(),
                                            },
                                        );
                                        cx.notify();
                                    }))
                                    .child("Confirm Restore"),
                            )
                            .child(
                                div()
                                    .id("work-cp-restore-cancel")
                                    .px_2p5()
                                    .py_1()
                                    .rounded(px(7.0))
                                    .bg(c(t.surface_2))
                                    .text_xs()
                                    .text_color(c(t.text_2))
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        cx.stop_propagation();
                                        this.state.pending_restore_preview = None;
                                        cx.notify();
                                    }))
                                    .child("Cancel"),
                            ),
                    ),
            );
        }

        if let Some(diff_preview) = &self.state.checkpoint_diff_preview {
            let short_diff: String = diff_preview.chars().take(800).collect();
            list = list.child(
                div()
                    .p_3()
                    .rounded(px(10.0))
                    .bg(c(t.code))
                    .border_1()
                    .border_color(c(t.line_strong))
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .text_xs()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(c(t.accent))
                                    .child("Checkpoint Diff Preview"),
                            )
                            .child(
                                div()
                                    .id("work-cp-diff-close")
                                    .px_1p5()
                                    .text_xs()
                                    .text_color(c(t.text_3))
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        cx.stop_propagation();
                                        this.state.checkpoint_diff_preview = None;
                                        cx.notify();
                                    }))
                                    .child("×"),
                            ),
                    )
                    .child(div().text_xs().text_color(c(t.text_2)).child(short_diff)),
            );
        }

        if self.state.checkpoints.is_empty() {
            list = list.child(empty_state(
                t,
                "No checkpoints recorded yet",
                "Click + Create checkpoint above or let GoodVibes record safety snapshots before agent edits.",
            ));
        } else {
            for (idx, cp) in self.state.checkpoints.iter().enumerate() {
                let selected = self.state.selected_checkpoint_id.as_deref() == Some(cp.id.as_str());
                let cid = cp.id.clone();
                let cid_diff = cp.id.clone();
                let cid_restore = cp.id.clone();
                let sid = cp.session_id.clone().or_else(|| self.state.active_session_id.clone());
                let sid_restore = sid.clone();
                list = list.child(
                    div()
                        .id(("work-cp-row", idx))
                        .p_3()
                        .rounded(px(10.0))
                        .bg(c(if selected { t.surface_2 } else { t.surface }))
                        .hover(|s| s.bg(hover_bg(t)))
                        .border_1()
                        .border_color(c(if selected { t.accent } else { t.line }))
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap_3()
                        .cursor_pointer()
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.state.selected_checkpoint_id = Some(cid.clone());
                            cx.notify();
                        }))
                        .child(
                            div()
                                .flex()
                                .flex_col()
                                .gap_0p5()
                                .child(
                                    div()
                                        .text_sm()
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(c(t.text))
                                        .child(if cp.label.is_empty() {
                                            cp.id.clone()
                                        } else {
                                            cp.label.clone()
                                        }),
                                )
                                .child(
                                    div()
                                        .text_xs()
                                        .text_color(c(t.text_3))
                                        .child(format!(
                                            "{} · {} bytes · {}",
                                            cp.kind,
                                            cp.size_bytes,
                                            cp.commit.chars().take(8).collect::<String>()
                                        )),
                                ),
                        )
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap_1p5()
                                .child(
                                    div()
                                        .id(("work-cp-diff", idx))
                                        .px_2()
                                        .py_1()
                                        .rounded(px(7.0))
                                        .bg(c(t.surface_2))
                                        .hover(|s| s.bg(c(t.line_strong)))
                                        .text_xs()
                                        .text_color(c(t.text_2))
                                        .cursor_pointer()
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            cx.stop_propagation();
                                            let _ = this.cmd_tx.send(
                                                DaemonCommand::LoadCheckpointDiff(cid_diff.clone()),
                                            );
                                            cx.notify();
                                        }))
                                        .child("Diff"),
                                )
                                .child(
                                    div()
                                        .id(("work-cp-restore", idx))
                                        .px_2()
                                        .py_1()
                                        .rounded(px(7.0))
                                        .bg(c(t.warn_soft))
                                        .hover(|s| s.bg(c(t.line_strong)))
                                        .text_xs()
                                        .text_color(c(t.warn))
                                        .cursor_pointer()
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            cx.stop_propagation();
                                            let _ = this.cmd_tx.send(
                                                DaemonCommand::PreviewRestoreCheckpoint {
                                                    id: cid_restore.clone(),
                                                    session_id: sid_restore.clone(),
                                                },
                                            );
                                            cx.notify();
                                        }))
                                        .child("Restore…"),
                                )
                                .when_some(sid, |el, session_id| {
                                    let cp_turn_id = cp.turn_id.clone();
                                    el.child(
                                        div()
                                            .id(("work-cp-rewind", idx))
                                            .px_2()
                                            .py_1()
                                            .rounded(px(7.0))
                                            .bg(c(t.surface_2))
                                            .hover(|s| s.bg(c(t.line_strong)))
                                            .text_xs()
                                            .text_color(c(t.text))
                                            .cursor_pointer()
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                cx.stop_propagation();
                                                this.state.right_panel = RightPanel::Diff;
                                                let _ = this.cmd_tx.send(
                                                    DaemonCommand::PreviewRewind {
                                                        session_id: session_id.clone(),
                                                        scope: this.state.rewind_scope.clone(),
                                                        turn_id: cp_turn_id.clone(),
                                                    },
                                                );
                                                cx.notify();
                                            }))
                                            .child("Rewind"),
                                    )
                                }),
                        ),
                );
            }
        }
        div()
            .id("work-cp-scroll")
            .flex_1()
            .min_h(px(0.0))
            .overflow_y_scroll()
            .child(list)
    }

    // ═══════════════════════════════════════════════════════════════════════
    // LIBRARY (Memory / Knowledge / Review)
    // ═══════════════════════════════════════════════════════════════════════
    pub(crate) fn render_library_view(&self, t: ThemeTokens, main_w: f32, cx: &mut Context<Self>) -> Div {
        let dm = self.state.density.metrics();
        let mut tabs = div()
            .p(px(3.0))
            .rounded(px(10.0))
            .bg(c(t.surface_2))
            .flex()
            .items_center()
            .gap(px(2.0));
        for (idx, tab) in LibraryTab::ALL.into_iter().enumerate() {
            let active = self.state.library_tab == tab;
            tabs = tabs.child(
                div()
                    .id(("lib-tab", idx))
                    .px_3()
                    .py_1p5()
                    .rounded(px(7.0))
                    .bg(c(if active { t.surface } else { t.surface_2 }))
                    .hover(|s| s.bg(if active { c(t.surface) } else { hover_bg(t) }))
                    .text_size(px(12.5))
                    .font_weight(if active {
                        FontWeight::MEDIUM
                    } else {
                        FontWeight::NORMAL
                    })
                    .text_color(c(if active { t.text } else { t.text_3 }))
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.state.library_tab = tab;
                        cx.notify();
                    }))
                    .child(tab.label()),
            );
        }

        let body = match self.state.library_tab {
            LibraryTab::Memory => self.render_library_memory(t, main_w, cx),
            LibraryTab::Knowledge => self.render_library_knowledge(t, cx),
            LibraryTab::Review => self.render_library_review(t, cx),
        };

        div()
            .flex_1()
            .min_w(px(0.0))
            .h_full()
            .bg(c(t.canvas))
            .px(px(dm.page_pad_x))
            .py(px(dm.page_pad_y))
            .flex()
            .flex_col()
            .gap(px(dm.section_gap))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_0p5()
                            .child(
                                div()
                                    .text_size(px(22.0))
                                    .line_height(px(28.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(c(t.text))
                                    .child("Library"),
                            )
                            .child(
                                div()
                                    .text_size(px(13.5))
                                    .text_color(c(t.text_2))
                                    .child("What GoodVibes remembers and knows"),
                            ),
                    )
                    .when(self.state.library_tab == LibraryTab::Memory, |el| {
                        el.child(
                            div()
                                .id("lib-add-memory-btn")
                                .px_3()
                                .py_1p5()
                                .rounded(px(8.0))
                                .bg(c(t.primary_bg))
                                .hover(|s| s.opacity(0.9))
                                .text_xs()
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(c(t.primary_fg))
                                .cursor_pointer()
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.state.adding_memory_open = !this.state.adding_memory_open;
                                    if this.state.adding_memory_open {
                                        this.memory_add_buf.clear();
                                        this.active_input = ActiveInput::MemoryAdd;
                                        window.focus(&this.focus_handle, cx);
                                    }
                                    cx.notify();
                                }))
                                .child("+ Add memory"),
                        )
                    }),
            )
            .child(div().flex().child(tabs))
            .child(body)
    }

    fn render_library_memory(&self, t: ThemeTokens, main_w: f32, cx: &mut Context<Self>) -> Div {
        let (search_text, is_search_ph) = self.memory_search_buf.display_with_caret(
            "Search memory records and press Enter…",
            self.active_input == ActiveInput::MemorySearch,
        );

        let add_form = self.state.adding_memory_open.then(|| {
            let (add_text, is_add_ph) = self.memory_add_buf.display_with_caret(
                "Fact, decision, or constraint to remember (press Enter to save)…",
                self.active_input == ActiveInput::MemoryAdd,
            );
            let mut class_chips = div().flex().flex_wrap().gap_1();
            for (cidx, cls) in [
                "fact",
                "decision",
                "constraint",
                "architecture",
                "pattern",
                "runbook",
                "risk",
            ]
            .into_iter()
            .enumerate()
            {
                let active = self.state.memory_add_class == cls;
                let cls_str = cls.to_string();
                class_chips = class_chips.child(
                    div()
                        .id(("mem-cls", cidx))
                        .px_2()
                        .py_0p5()
                        .rounded(px(999.0))
                        .bg(c(if active { t.accent_soft } else { t.code }))
                        .border_1()
                        .border_color(c(if active { t.accent } else { t.line }))
                        .text_xs()
                        .text_color(c(if active { t.accent } else { t.text_3 }))
                        .cursor_pointer()
                        .on_click(cx.listener(move |this, _, _, cx| {
                            cx.stop_propagation();
                            this.state.memory_add_class = cls_str.clone();
                            cx.notify();
                        }))
                        .child(cls),
                );
            }
            div()
                .p_3()
                .rounded(px(10.0))
                .bg(c(t.surface))
                .border_1()
                .border_color(c(t.accent))
                .flex()
                .flex_col()
                .gap_2()
                .child(class_chips)
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_2()
                        .child(
                            div()
                                .id("memory-add-input")
                                .flex_1()
                                .min_w(px(0.0))
                                .overflow_hidden()
                                .whitespace_nowrap()
                                .px_3()
                                .py_1p5()
                                .rounded(px(8.0))
                                .bg(c(t.code))
                                .text_xs()
                                .text_color(c(if is_add_ph { t.text_3 } else { t.text }))
                                .cursor_text()
                                .on_click(cx.listener(|this, _, window, cx| {
                                    cx.stop_propagation();
                                    this.active_input = ActiveInput::MemoryAdd;
                                    window.focus(&this.focus_handle, cx);
                                    cx.notify();
                                }))
                                .child(add_text),
                        )
                        .child(
                            div()
                                .id("memory-add-save")
                                .px_3()
                                .py_1p5()
                                .rounded(px(8.0))
                                .bg(c(t.primary_bg))
                                .text_xs()
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(c(t.primary_fg))
                                .cursor_pointer()
                                .on_click(cx.listener(|this, _, _, cx| {
                                    cx.stop_propagation();
                                    let summary = std::mem::take(&mut this.memory_add_buf.value);
                                    this.memory_add_buf.cursor = 0;
                                    if !summary.trim().is_empty() {
                                        let _ = this.cmd_tx.send(DaemonCommand::AddMemory {
                                            cls: this.state.memory_add_class.clone(),
                                            summary: summary.trim().to_string(),
                                            detail: None,
                                        });
                                    }
                                    this.state.adding_memory_open = false;
                                    this.active_input = ActiveInput::Composer;
                                    cx.notify();
                                }))
                                .child("Save"),
                        ),
                )
        });

        let mut list = div().flex().flex_col().gap_2();
        if self.state.memory_records.is_empty() {
            list = list.child(empty_state(
                t,
                "No memory records found",
                "Click + Add memory above or let GoodVibes consolidate facts and decisions as you work.",
            ));
        } else {
            for (idx, rec) in self.state.memory_records.iter().enumerate() {
                let selected = self.state.selected_memory_id.as_deref() == Some(rec.id.as_str());
                let rid = rec.id.clone();
                let title = rec
                    .title
                    .clone()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| rec.id.clone());
                list = list.child(
                    div()
                        .id(("mem-row", idx))
                        .p_3()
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
                            this.state.selected_memory_id = Some(rid.clone());
                            cx.notify();
                        }))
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
                                        .child(title),
                                )
                                .child(
                                    div()
                                        .text_xs()
                                        .text_color(c(t.accent))
                                        .child(rec.class.clone().unwrap_or_else(|| "fact".into())),
                                ),
                        )
                        .when_some(
                            rec.content.clone().filter(|s| !s.trim().is_empty()),
                            |el, body| el.child(div().text_xs().text_color(c(t.text_3)).child(body)),
                        ),
                );
            }
        }

        let selected_rec = self
            .state
            .selected_memory_id
            .as_deref()
            .and_then(|id| self.state.memory_records.iter().find(|r| r.id == id))
            .or_else(|| self.state.memory_records.first());

        let stacked = main_w < 780.0;
        let detail = if let Some(rec) = selected_rec {
            let rid_del = rec.id.clone();
            let rid_edit = rec.id.clone();
            let rid_review = rec.id.clone();
            let title_for_edit = rec.title.clone().unwrap_or_else(|| rec.id.clone());
            let is_editing = self.state.memory_editing_id.as_deref() == Some(rec.id.as_str());
            let mut detail_card = div()
                .id("mem-detail-scroll")
                .when(!stacked, |el| el.flex_1().min_w(px(0.0)))
                .when(stacked, |el| el.w_full().flex_none())
                .min_h(px(0.0))
                .overflow_y_scroll()
                .p_4()
                .rounded(px(12.0))
                .bg(c(t.surface))
                .border_1()
                .border_color(c(t.line))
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
                                .px_2()
                                .py_0p5()
                                .rounded(px(6.0))
                                .bg(c(t.accent_soft))
                                .text_size(px(12.0))
                                .text_color(c(t.accent))
                                .child(rec.class.clone().unwrap_or_else(|| "fact".into())),
                        )
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap_1p5()
                                .child(
                                    div()
                                        .id("mem-edit-btn")
                                        .px_2p5()
                                        .py_1()
                                        .rounded(px(6.0))
                                        .bg(c(t.surface_2))
                                        .hover(|s| s.bg(hover_bg(t)))
                                        .text_size(px(12.0))
                                        .text_color(c(t.text_2))
                                        .cursor_pointer()
                                        .on_click(cx.listener(move |this, _, window, cx| {
                                            this.state.memory_editing_id = Some(rid_edit.clone());
                                            this.memory_edit_buf.set(title_for_edit.clone());
                                            this.active_input = ActiveInput::MemoryEdit;
                                            window.focus(&this.focus_handle, cx);
                                            cx.notify();
                                        }))
                                        .child("Edit"),
                                )
                                .child(
                                    div()
                                        .id("mem-verify-btn")
                                        .px_2p5()
                                        .py_1()
                                        .rounded(px(6.0))
                                        .bg(c(t.surface_2))
                                        .hover(|s| s.bg(hover_bg(t)))
                                        .text_size(px(12.0))
                                        .text_color(c(t.ok))
                                        .cursor_pointer()
                                        .on_click(cx.listener(move |this, _, _, _| {
                                            let _ = this.cmd_tx.send(DaemonCommand::ReviewMemory {
                                                id: rid_review.clone(),
                                                state: "reviewed".into(),
                                            });
                                        }))
                                        .child("Mark reviewed"),
                                )
                                .child(
                                    div()
                                        .id("mem-delete-btn")
                                        .px_2p5()
                                        .py_1()
                                        .rounded(px(6.0))
                                        .bg(c(t.bad_soft))
                                        .hover(|s| s.bg(hover_bg(t)))
                                        .text_size(px(12.0))
                                        .text_color(c(t.bad))
                                        .cursor_pointer()
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.state.pending_confirm =
                                                Some(ConfirmAction::DeleteMemory {
                                                    id: rid_del.clone(),
                                                });
                                            cx.notify();
                                        }))
                                        .child("Delete"),
                                ),
                        ),
                );
            if is_editing {
                let (etext, eph) = self.memory_edit_buf.display_with_caret(
                    "Edit summary (press Enter to save)…",
                    self.active_input == ActiveInput::MemoryEdit,
                );
                detail_card = detail_card.child(
                    div()
                        .id("mem-edit-input")
                        .px_3()
                        .py_2()
                        .rounded(px(8.0))
                        .bg(c(t.code))
                        .border_1()
                        .border_color(c(t.accent))
                        .text_size(px(13.0))
                        .text_color(c(if eph { t.text_3 } else { t.text }))
                        .cursor_text()
                        .on_click(cx.listener(|this, _, window, cx| {
                            this.active_input = ActiveInput::MemoryEdit;
                            window.focus(&this.focus_handle, cx);
                            cx.notify();
                        }))
                        .child(etext),
                );
            } else {
                detail_card = detail_card.child(
                    div()
                        .text_size(px(15.5))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(c(t.text))
                        .child(rec.title.clone().unwrap_or_else(|| rec.id.clone())),
                );
            }
            detail_card.child(
                div()
                    .text_size(px(13.5))
                    .line_height(px(22.0))
                    .text_color(c(t.text_2))
                    .child(
                        rec.content
                            .clone()
                            .filter(|s| !s.trim().is_empty())
                            .unwrap_or_else(|| "No extended detail stored.".into()),
                    ),
            )
        } else {
            div()
                .id("mem-detail-scroll")
                .when(!stacked, |el| el.flex_1().min_w(px(0.0)))
                .when(stacked, |el| el.w_full().flex_none())
                .child(empty_state(
                    t,
                    "Memory Detail",
                    "Select a record to inspect, edit, verify, or delete it.",
                ))
        };

        div()
            .flex_1()
            .min_h(px(0.0))
            .flex()
            .flex_col()
            .gap_3()
            .child(
                div()
                    .id("memory-search-input")
                    .px_3()
                    .py_2()
                    .rounded(px(10.0))
                    .bg(c(t.surface))
                    .border_1()
                    .border_color(c(if self.active_input == ActiveInput::MemorySearch {
                        t.accent
                    } else {
                        t.line_strong
                    }))
                    .text_size(px(13.0))
                    .text_color(c(if is_search_ph { t.text_3 } else { t.text }))
                    .cursor_text()
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.active_input = ActiveInput::MemorySearch;
                        window.focus(&this.focus_handle, cx);
                        cx.notify();
                    }))
                    .child(search_text),
            )
            .children(add_form)
            .child(
                div()
                    .flex_1()
                    .min_h(px(0.0))
                    .flex()
                    .when(stacked, |el| el.flex_col())
                    .when(!stacked, |el| el.flex_row())
                    .gap_4()
                    .child(
                        div()
                            .id("lib-memory-scroll")
                            .when(!stacked, |el| el.w(px(380.0)).flex_none())
                            .when(stacked, |el| el.flex_1())
                            .min_h(px(0.0))
                            .overflow_y_scroll()
                            .child(list),
                    )
                    .child(detail),
            )
    }

    fn render_library_knowledge(&self, t: ThemeTokens, cx: &mut Context<Self>) -> Div {
        let stats = self.state.knowledge_status.clone().unwrap_or_default();
        let (kq, kph) = self.knowledge_query_buf.display_with_caret(
            "Search knowledge, ask a question ending in ?, or paste https:// URL to ingest…",
            self.active_input == ActiveInput::KnowledgeQuery,
        );
        let mut nodes_list = div().flex().flex_col().gap_2();
        if let Some(res) = &self.state.knowledge_query_result {
            nodes_list = nodes_list.child(
                div()
                    .p_3p5()
                    .rounded(px(10.0))
                    .bg(c(t.surface))
                    .border_1()
                    .border_color(c(t.accent))
                    .flex()
                    .flex_col()
                    .gap_2()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .text_size(px(12.5))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(c(t.accent))
                                    .child("Knowledge Result"),
                            )
                            .child(
                                div()
                                    .id("know-res-close")
                                    .p_1()
                                    .rounded(px(6.0))
                                    .hover(|s| s.bg(hover_bg(t)))
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        cx.stop_propagation();
                                        this.state.knowledge_query_result = None;
                                        cx.notify();
                                    }))
                                    .child(icon(Icon::X, 13.0, t.text_3)),
                            ),
                    )
                    .child(render_markdown_content(
                        res,
                        "know-res",
                        self.state.copied_feedback_id.as_deref(),
                        self.state.show_code_line_numbers,
                        t,
                        cx,
                    )),
            );
        }
        if let Some(detail) = &self.state.selected_knowledge_detail {
            nodes_list = nodes_list.child(
                div()
                    .p_3p5()
                    .rounded(px(10.0))
                    .bg(c(t.code))
                    .border_1()
                    .border_color(c(t.line_strong))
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
                                    .text_size(px(12.5))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(c(t.text))
                                    .child("Node Inspector"),
                            )
                            .child(
                                div()
                                    .id("know-detail-close")
                                    .p_1()
                                    .rounded(px(6.0))
                                    .hover(|s| s.bg(hover_bg(t)))
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        cx.stop_propagation();
                                        this.state.selected_knowledge_detail = None;
                                        cx.notify();
                                    }))
                                    .child(icon(Icon::X, 13.0, t.text_3)),
                            ),
                    )
                    .child(
                        div()
                            .font_family("monospace")
                            .text_size(px(12.0))
                            .line_height(px(18.0))
                            .text_color(c(t.text_2))
                            .child(detail.clone()),
                    ),
            );
        }
        if self.state.knowledge_nodes.is_empty() {
            nodes_list = nodes_list.child(empty_state(
                t,
                "Knowledge graph is empty",
                "Paste a URL above to ingest, or search/ask once sources are indexed.",
            ));
        } else {
            for (nidx, node) in self.state.knowledge_nodes.iter().enumerate() {
                let nid = node.id.clone();
                nodes_list = nodes_list.child(
                    div()
                        .id(("know-node-row", nidx))
                        .p_3()
                        .rounded(px(10.0))
                        .bg(c(t.surface))
                        .hover(|s| s.bg(hover_bg(t)))
                        .border_1()
                        .border_color(c(t.line))
                        .flex()
                        .flex_col()
                        .gap_1()
                        .cursor_pointer()
                        .on_click(cx.listener(move |this, _, _, _| {
                            let _ = this
                                .cmd_tx
                                .send(DaemonCommand::InspectKnowledgeItem(nid.clone()));
                        }))
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .child(
                                    div()
                                        .text_sm()
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(c(t.text))
                                        .child(node.title.clone()),
                                )
                                .child({
                                    let pct = if node.confidence <= 1.0 {
                                        (node.confidence * 100.0).clamp(0.0, 100.0)
                                    } else {
                                        node.confidence.clamp(0.0, 100.0)
                                    };
                                    div()
                                        .text_xs()
                                        .text_color(c(t.accent))
                                        .child(format!("{} · {:.0}%", node.kind, pct))
                                }),
                        )
                        .when_some(node.summary.clone(), |el, s| {
                            el.child(div().text_xs().text_color(c(t.text_3)).child(s))
                        }),
                );
            }
        }

        div()
            .flex_1()
            .min_h(px(0.0))
            .flex()
            .flex_col()
            .gap_3()
            .child(
                div()
                    .flex()
                    .gap_2()
                    .child(
                        div()
                            .id("know-query-input")
                            .flex_1()
                            .min_w(px(0.0))
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .px_3()
                            .py_2()
                            .rounded(px(10.0))
                            .bg(c(t.surface))
                            .border_1()
                            .border_color(c(if self.active_input == ActiveInput::KnowledgeQuery {
                                t.accent
                            } else {
                                t.line_strong
                            }))
                            .text_xs()
                            .text_color(c(if kph { t.text_3 } else { t.text }))
                            .cursor_text()
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.active_input = ActiveInput::KnowledgeQuery;
                                window.focus(&this.focus_handle, cx);
                                cx.notify();
                            }))
                            .child(kq),
                    )
                    .child(
                        div()
                            .id("know-search-btn")
                            .px_3()
                            .py_2()
                            .rounded(px(10.0))
                            .bg(c(t.primary_bg))
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(c(t.primary_fg))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                let q = this.knowledge_query_buf.value.trim().to_string();
                                if !q.is_empty() {
                                    if q.starts_with("http://") || q.starts_with("https://") {
                                        let _ = this
                                            .cmd_tx
                                            .send(DaemonCommand::IngestKnowledgeUrl(q));
                                    } else if q.ends_with('?') {
                                        let _ = this.cmd_tx.send(DaemonCommand::AskKnowledge(q));
                                    } else {
                                        let _ = this.cmd_tx.send(DaemonCommand::SearchKnowledge(q));
                                    }
                                    cx.notify();
                                }
                            }))
                            .child("Run"),
                    ),
            )
            .child(
                div()
                    .flex()
                    .gap_3()
                    .child(stat_tile(t, "Sources", format!("{}", stats.source_count)))
                    .child(stat_tile(t, "Nodes", format!("{}", stats.node_count)))
                    .child(stat_tile(t, "Edges", format!("{}", stats.edge_count)))
                    .child(stat_tile(t, "Candidates", format!("{}", stats.candidate_count))),
            )
            .child(
                div()
                    .id("lib-knowledge-scroll")
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scroll()
                    .child(nodes_list),
            )
    }

    fn render_library_review(&self, t: ThemeTokens, cx: &mut Context<Self>) -> Div {
        let rev = self.state.review_snapshot.clone().unwrap_or_default();
        let mut queue_box = div().flex().flex_col().gap_2p5();

        if !self.state.memory_review_queue.is_empty() {
            queue_box = queue_box.child(
                div()
                    .text_size(px(13.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(c(t.text_2))
                    .child(format!(
                        "Memories needing review ({})",
                        self.state.memory_review_queue.len()
                    )),
            );
            for (ridx, rec) in self.state.memory_review_queue.iter().take(12).enumerate() {
                let rid_ok = rec.id.clone();
                let rid_del = rec.id.clone();
                queue_box = queue_box.child(
                    div()
                        .py_2p5()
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
                                .text_size(px(13.0))
                                .text_color(c(t.text))
                                .child(rec.title.clone().unwrap_or_else(|| rec.id.clone())),
                        )
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap_1p5()
                                .child(
                                    div()
                                        .id(("rev-mem-ok", ridx))
                                        .px_2p5()
                                        .py_1()
                                        .rounded(px(6.0))
                                        .bg(c(t.primary_bg))
                                        .text_size(px(11.5))
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(c(t.primary_fg))
                                        .cursor_pointer()
                                        .on_click(cx.listener(move |this, _, _, _| {
                                            let _ = this.cmd_tx.send(DaemonCommand::ReviewMemory {
                                                id: rid_ok.clone(),
                                                state: "reviewed".into(),
                                            });
                                        }))
                                        .child("Keep"),
                                )
                                .child(
                                    div()
                                        .id(("rev-mem-del", ridx))
                                        .px_2p5()
                                        .py_1()
                                        .rounded(px(6.0))
                                        .bg(c(t.bad_soft))
                                        .text_size(px(11.5))
                                        .text_color(c(t.bad))
                                        .cursor_pointer()
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.state.pending_confirm =
                                                Some(ConfirmAction::DeleteMemory {
                                                    id: rid_del.clone(),
                                                });
                                            cx.notify();
                                        }))
                                        .child("Delete"),
                                ),
                        ),
                );
            }
        }

        if !self.state.consolidation_receipts.is_empty() {
            queue_box = queue_box.child(
                div()
                    .pt_2()
                    .text_size(px(13.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(c(t.text_2))
                    .child(format!(
                        "Consolidation proposals ({})",
                        self.state.consolidation_receipts.len()
                    )),
            );
            for (cidx, item) in self.state.consolidation_receipts.iter().take(10).enumerate() {
                let id = item
                    .get("id")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let label = item
                    .get("reason")
                    .or_else(|| item.get("summary"))
                    .or_else(|| item.get("kind"))
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or(&id)
                    .to_string();
                let kind = item
                    .get("kind")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("stale-delete");
                let actions: &[(&str, &str)] = match kind {
                    "contradiction" => &[
                        ("Keep 1st", "keep-first"),
                        ("Keep 2nd", "keep-second"),
                        ("Keep both", "both-stand"),
                    ],
                    "cross-scope-duplicate" => &[
                        ("Keep 1st", "keep-first"),
                        ("Keep 2nd", "keep-second"),
                        ("Keep both", "keep-both"),
                    ],
                    _ => &[("Keep", "keep"), ("Delete", "delete")],
                };
                queue_box = queue_box.child(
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
                                .text_size(px(13.0))
                                .text_color(c(t.text))
                                .child(label),
                        )
                        .when(!id.is_empty(), |el| {
                            let mut btns = div().flex().items_center().gap_1().flex_none();
                            for (aidx, (btn_label, action_val)) in actions.iter().enumerate() {
                                let pid = id.clone();
                                let act = (*action_val).to_string();
                                let primary = aidx == 0;
                                btns = btns.child(
                                    div()
                                        .id(("consol-act", cidx * 10 + aidx))
                                        .px_2()
                                        .py_1()
                                        .rounded(px(6.0))
                                        .bg(c(if primary { t.primary_bg } else { t.surface_2 }))
                                        .text_size(px(11.5))
                                        .text_color(c(if primary { t.primary_fg } else { t.text_2 }))
                                        .cursor_pointer()
                                        .on_click(cx.listener(move |this, _, _, _| {
                                            let _ = this.cmd_tx.send(
                                                DaemonCommand::DecideConsolidation {
                                                    id: pid.clone(),
                                                    decision: act.clone(),
                                                },
                                            );
                                        }))
                                        .child(*btn_label),
                                );
                            }
                            el.child(btns)
                        }),
                );
            }
        }

        if !self.state.knowledge_candidates.is_empty() {
            queue_box = queue_box.child(
                div()
                    .pt_2()
                    .text_size(px(13.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(c(t.text_2))
                    .child(format!(
                        "Knowledge candidates ({})",
                        self.state.knowledge_candidates.len()
                    )),
            );
            for (kidx, item) in self.state.knowledge_candidates.iter().take(10).enumerate() {
                let id = item
                    .get("id")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let label = item
                    .get("title")
                    .or_else(|| item.get("summary"))
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or(&id)
                    .to_string();
                let id_ok = id.clone();
                let id_no = id.clone();
                queue_box = queue_box.child(
                    div()
                        .py_2()
                        .border_b_1()
                        .border_color(c(t.line))
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap_2()
                        .child(div().text_size(px(13.0)).text_color(c(t.text)).child(label))
                        .when(!id.is_empty(), |el| {
                            el.child(
                                div()
                                    .flex()
                                    .gap_1()
                                    .child(
                                        div()
                                            .id(("kcand-ok", kidx))
                                            .px_2()
                                            .py_1()
                                            .rounded(px(6.0))
                                            .bg(c(t.primary_bg))
                                            .text_size(px(11.5))
                                            .text_color(c(t.primary_fg))
                                            .cursor_pointer()
                                            .on_click(cx.listener(move |this, _, _, _| {
                                                let _ = this.cmd_tx.send(
                                                    DaemonCommand::DecideKnowledgeCandidate {
                                                        id: id_ok.clone(),
                                                        decision: "accept".into(),
                                                    },
                                                );
                                            }))
                                            .child("Accept"),
                                    )
                                    .child(
                                        div()
                                            .id(("kcand-no", kidx))
                                            .px_2()
                                            .py_1()
                                            .rounded(px(6.0))
                                            .bg(c(t.surface_2))
                                            .text_size(px(11.5))
                                            .text_color(c(t.text_2))
                                            .cursor_pointer()
                                            .on_click(cx.listener(move |this, _, _, _| {
                                                let _ = this.cmd_tx.send(
                                                    DaemonCommand::DecideKnowledgeCandidate {
                                                        id: id_no.clone(),
                                                        decision: "reject".into(),
                                                    },
                                                );
                                            }))
                                            .child("Dismiss"),
                                    ),
                            )
                        }),
                );
            }
        }

        for (idx, d) in self.state.mcp_drifted.iter().enumerate() {
            let srv = d.server.clone();
            queue_box = queue_box.child(
                div()
                    .p_3()
                    .rounded(px(10.0))
                    .bg(c(t.surface))
                    .border_1()
                    .border_color(c(t.warn))
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .text_size(px(13.0))
                            .text_color(c(t.text))
                            .child(format!("Schema drift · {}:{}", d.server, d.tool_name)),
                    )
                    .child(
                        div()
                            .id(("rev-repin", idx))
                            .px_3()
                            .py_1()
                            .rounded(px(7.0))
                            .bg(c(t.primary_bg))
                            .text_size(px(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(c(t.primary_fg))
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, _| {
                                let _ = this
                                    .cmd_tx
                                    .send(DaemonCommand::RepinMcpServer(srv.clone()));
                            }))
                            .child("Approve & Repin"),
                    ),
            );
        }

        if self.state.memory_review_queue.is_empty()
            && self.state.consolidation_receipts.is_empty()
            && self.state.knowledge_candidates.is_empty()
            && self.state.mcp_drifted.is_empty()
        {
            queue_box = queue_box.child(empty_state(
                t,
                "All clear",
                "No memories, consolidation proposals, knowledge candidates, or drifted tool schemas need review.",
            ));
        }

        div()
            .flex_1()
            .min_h(px(0.0))
            .flex()
            .flex_col()
            .gap_3()
            .child(
                div()
                    .flex()
                    .gap_3()
                    .child(stat_tile(
                        t,
                        "Review Queue",
                        format!("{}", self.state.memory_review_queue.len()),
                    ))
                    .child(stat_tile(
                        t,
                        "Consolidations",
                        format!("{}", self.state.consolidation_receipts.len()),
                    ))
                    .child(stat_tile(
                        t,
                        "Candidates",
                        format!("{}", self.state.knowledge_candidates.len()),
                    ))
                    .child(stat_tile(t, "Pending Approvals", format!("{}", rev.pending_approvals))),
            )
            .child(
                div()
                    .id("lib-review-scroll")
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scroll()
                    .child(queue_box),
            )
    }

    // ═══════════════════════════════════════════════════════════════════════
    // PERSONAL (Calendar / Mail / Occasions / Check-ins)
    // ═══════════════════════════════════════════════════════════════════════
    pub(crate) fn render_personal_view(
        &self,
        t: ThemeTokens,
        main_w: f32,
        cx: &mut Context<Self>,
    ) -> Div {
        let dm = self.state.density.metrics();
        let stacked = main_w < 780.0;
        let mut tabs = div()
            .p(px(3.0))
            .rounded(px(10.0))
            .bg(c(t.surface_2))
            .flex()
            .items_center()
            .gap(px(2.0));
        for (idx, tab) in PersonalTab::ALL.into_iter().enumerate() {
            let active = self.state.personal_tab == tab;
            tabs = tabs.child(
                div()
                    .id(("pers-tab", idx))
                    .px_3()
                    .py_1p5()
                    .rounded(px(7.0))
                    .bg(c(if active { t.surface } else { t.surface_2 }))
                    .hover(|s| s.bg(if active { c(t.surface) } else { hover_bg(t) }))
                    .text_size(px(12.5))
                    .font_weight(if active {
                        FontWeight::MEDIUM
                    } else {
                        FontWeight::NORMAL
                    })
                    .text_color(c(if active { t.text } else { t.text_3 }))
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.state.personal_tab = tab;
                        cx.notify();
                    }))
                    .child(tab.label()),
            );
        }

        let body: AnyElement = match self.state.personal_tab {
            PersonalTab::Calendar => {
                let mut list = div().flex().flex_col().gap_2();
                if self.state.adding_calendar_open {
                    let (ctext, cph) = self.calendar_title_buf.display_with_caret(
                        "Event title (starts in 1h, press Enter to save)…",
                        self.active_input == ActiveInput::CalendarTitle,
                    );
                    list = list.child(
                        div()
                            .p_3()
                            .rounded(px(10.0))
                            .bg(c(t.surface))
                            .border_1()
                            .border_color(c(t.accent))
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(
                                div()
                                    .id("cal-title-input")
                                    .flex_1()
                                    .min_w(px(0.0))
                                    .overflow_hidden()
                                    .whitespace_nowrap()
                                    .px_3()
                                    .py_1p5()
                                    .rounded(px(8.0))
                                    .bg(c(t.code))
                                    .text_xs()
                                    .text_color(c(if cph { t.text_3 } else { t.text }))
                                    .cursor_text()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.active_input = ActiveInput::CalendarTitle;
                                        window.focus(&this.focus_handle, cx);
                                        cx.notify();
                                    }))
                                    .child(ctext),
                            )
                            .child(
                                div()
                                    .id("cal-save-btn")
                                    .px_3()
                                    .py_1p5()
                                    .rounded(px(8.0))
                                    .bg(c(t.primary_bg))
                                    .text_xs()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(c(t.primary_fg))
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        let title = std::mem::take(&mut this.calendar_title_buf.value);
                                        this.calendar_title_buf.cursor = 0;
                                        if !title.trim().is_empty() {
                                            let (start, end) = crate::default_event_iso_window();
                                            let _ = this.cmd_tx.send(
                                                DaemonCommand::CreateCalendarEvent {
                                                    title: title.trim().to_string(),
                                                    start,
                                                    end,
                                                },
                                            );
                                        }
                                        this.state.adding_calendar_open = false;
                                        this.active_input = ActiveInput::Composer;
                                        cx.notify();
                                    }))
                                    .child("Save"),
                            ),
                    );
                }
                if self.state.calendar_events.is_empty() {
                    list = list.child(empty_state(
                        t,
                        "No upcoming calendar events",
                        "Connect a Google or ICS calendar in Settings → Voice, Channels & Mail.",
                    ));
                } else {
                    for (eidx, ev) in self.state.calendar_events.iter().enumerate() {
                        let ev_id = ev.id.clone();
                        list = list.child(
                            div()
                                .py_2p5()
                                .px_3()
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
                                        .gap_0p5()
                                        .child(
                                            div()
                                                .text_size(px(14.0))
                                                .font_weight(FontWeight::MEDIUM)
                                                .text_color(c(t.text))
                                                .child(ev.title.clone()),
                                        )
                                        .when_some(ev.location.clone(), |el, loc| {
                                            el.child(
                                                div()
                                                    .text_size(px(12.0))
                                                    .text_color(c(t.text_3))
                                                    .child(loc),
                                            )
                                        }),
                                )
                                .child(
                                    div()
                                        .flex_none()
                                        .flex()
                                        .items_center()
                                        .gap_2()
                                        .child(
                                            div()
                                                .font_family("monospace")
                                                .text_size(px(12.0))
                                                .text_color(c(t.text_2))
                                                .child(format_timestamp_short(&ev.start)),
                                        )
                                        .when(!ev_id.is_empty(), |el| {
                                            el.child(
                                                div()
                                                    .id(("cal-del", eidx))
                                                    .w(px(24.0))
                                                    .h(px(24.0))
                                                    .rounded(px(6.0))
                                                    .hover(|s| s.bg(c(t.bad_soft)))
                                                    .flex()
                                                    .items_center()
                                                    .justify_center()
                                                    .cursor_pointer()
                                                    .on_click(cx.listener({
                                                        let ev_title = ev.title.clone();
                                                        move |this, _, _, cx| {
                                                            this.state.pending_confirm = Some(
                                                                ConfirmAction::DeleteCalendarEvent {
                                                                    id: ev_id.clone(),
                                                                    title: ev_title.clone(),
                                                                },
                                                            );
                                                            cx.notify();
                                                        }
                                                    }))
                                                    .child(icon(Icon::Trash, 13.0, t.text_3)),
                                            )
                                        }),
                                ),
                        );
                    }
                }
                div()
                    .id("pers-cal-scroll")
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scroll()
                    .child(list)
                    .into_any_element()
            }
            PersonalTab::Mail => {
                let compose_box = if self.state.composing_mail_open {
                    let (to_t, to_ph) = self.mail_to_buf.display_with_caret(
                        "To (email address)…",
                        self.active_input == ActiveInput::MailTo,
                    );
                    let (subj_t, subj_ph) = self.mail_subject_buf.display_with_caret(
                        "Subject…",
                        self.active_input == ActiveInput::MailSubject,
                    );
                    let (body_t, body_ph) = self.mail_body_buf.display_with_caret(
                        "Message body…",
                        self.active_input == ActiveInput::MailBody,
                    );
                    Some(
                        div()
                            .p_3()
                            .rounded(px(12.0))
                            .bg(c(t.surface))
                            .border_1()
                            .border_color(c(t.accent))
                            .flex()
                            .flex_col()
                            .gap_2()
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap_2()
                                    .child(
                                        div()
                                            .id("mail-to-input")
                                            .flex_1()
                                            .min_w(px(0.0))
                                            .overflow_hidden()
                                            .whitespace_nowrap()
                                            .px_2p5()
                                            .py_1p5()
                                            .rounded(px(7.0))
                                            .bg(c(t.code))
                                            .text_size(px(12.5))
                                            .text_color(c(if to_ph { t.text_3 } else { t.text }))
                                            .cursor_text()
                                            .on_click(cx.listener(|this, _, window, cx| {
                                                this.active_input = ActiveInput::MailTo;
                                                window.focus(&this.focus_handle, cx);
                                                cx.notify();
                                            }))
                                            .child(to_t),
                                    )
                                    .child(
                                        div()
                                            .id("mail-subj-input")
                                            .flex_1()
                                            .min_w(px(0.0))
                                            .overflow_hidden()
                                            .whitespace_nowrap()
                                            .px_2p5()
                                            .py_1p5()
                                            .rounded(px(7.0))
                                            .bg(c(t.code))
                                            .text_size(px(12.5))
                                            .text_color(c(if subj_ph { t.text_3 } else { t.text }))
                                            .cursor_text()
                                            .on_click(cx.listener(|this, _, window, cx| {
                                                this.active_input = ActiveInput::MailSubject;
                                                window.focus(&this.focus_handle, cx);
                                                cx.notify();
                                            }))
                                            .child(subj_t),
                                    ),
                            )
                            .child(
                                div()
                                    .id("mail-body-input")
                                    .min_h(px(56.0))
                                    .px_2p5()
                                    .py_1p5()
                                    .rounded(px(7.0))
                                    .bg(c(t.code))
                                    .text_size(px(12.5))
                                    .text_color(c(if body_ph { t.text_3 } else { t.text }))
                                    .cursor_text()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.active_input = ActiveInput::MailBody;
                                        window.focus(&this.focus_handle, cx);
                                        cx.notify();
                                    }))
                                    .child(body_t),
                            )
                            .child(
                                div()
                                    .flex()
                                    .justify_end()
                                    .gap_2()
                                    .child(
                                        div()
                                            .id("mail-compose-cancel")
                                            .px_2p5()
                                            .py_1()
                                            .rounded(px(7.0))
                                            .bg(c(t.surface_2))
                                            .text_size(px(12.0))
                                            .text_color(c(t.text_2))
                                            .cursor_pointer()
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.state.composing_mail_open = false;
                                                this.active_input = ActiveInput::Composer;
                                                cx.notify();
                                            }))
                                            .child("Cancel"),
                                    )
                                    .child(
                                        div()
                                            .id("mail-compose-send")
                                            .px_3()
                                            .py_1()
                                            .rounded(px(7.0))
                                            .bg(c(t.primary_bg))
                                            .text_size(px(12.0))
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(c(t.primary_fg))
                                            .cursor_pointer()
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                let to = this.mail_to_buf.value.trim().to_string();
                                                let subject =
                                                    this.mail_subject_buf.value.trim().to_string();
                                                let text =
                                                    this.mail_body_buf.value.trim().to_string();
                                                if !to.is_empty()
                                                    && !subject.is_empty()
                                                    && !text.is_empty()
                                                {
                                                    let _ = this.cmd_tx.send(
                                                        DaemonCommand::SendEmail {
                                                            to,
                                                            subject,
                                                            text,
                                                        },
                                                    );
                                                    this.mail_to_buf.clear();
                                                    this.mail_subject_buf.clear();
                                                    this.mail_body_buf.clear();
                                                    this.state.composing_mail_open = false;
                                                    this.active_input = ActiveInput::Composer;
                                                } else {
                                                    this.state.status_notice = Some(
                                                        "Fill in To, Subject, and Message body before sending.".into(),
                                                    );
                                                }
                                                cx.notify();
                                            }))
                                            .child("Send"),
                                    ),
                            ),
                    )
                } else {
                    None
                };

                let mut list = div().flex().flex_col();
                if self.state.email_messages.is_empty() {
                    list = list.child(empty_state(
                        t,
                        "Inbox is empty or mail is not configured",
                        "Configure IMAP/SMTP accounts in Settings to read, reply, and triage mail here.",
                    ));
                } else {
                    for (idx, m) in self.state.email_messages.iter().enumerate() {
                        let selected = self.state.selected_email_uid == Some(m.uid);
                        let uid = m.uid;
                        list = list.child(
                            div()
                                .id(("mail-row", idx))
                                .px_3()
                                .py_2p5()
                                .border_b_1()
                                .border_color(c(t.line))
                                .border_l_2()
                                .bg(c(if selected { t.surface_2 } else { t.canvas }))
                                .hover(|s| s.bg(hover_bg(t)))
                                .flex()
                                .flex_col()
                                .gap_1()
                                .cursor_pointer()
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.state.selected_email_uid = Some(uid);
                                    this.state.selected_email_body = None;
                                    let _ = this.cmd_tx.send(DaemonCommand::ReadEmailBody(uid));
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
                                                .flex_1()
                                                .min_w(px(0.0))
                                                .flex()
                                                .items_center()
                                                .gap_1p5()
                                                .when(m.unread, |el| {
                                                    el.child(status_dot(t.accent, 6.0))
                                                })
                                                .child(
                                                    div()
                                                        .flex_1()
                                                        .min_w(px(0.0))
                                                        .overflow_hidden()
                                                        .text_size(px(13.0))
                                                        .font_weight(if m.unread {
                                                            FontWeight::SEMIBOLD
                                                        } else {
                                                            FontWeight::NORMAL
                                                        })
                                                        .text_color(c(t.text))
                                                        .child(truncate_chars(&m.subject, 36)),
                                                ),
                                        )
                                        .child(
                                            div()
                                                .flex_none()
                                                .font_family("monospace")
                                                .text_size(px(11.0))
                                                .text_color(c(t.text_3))
                                                .child(format_timestamp_short(&m.date)),
                                        ),
                                )
                                .child(
                                    div()
                                        .text_size(px(12.0))
                                        .text_color(c(t.text_3))
                                        .child(truncate_chars(&m.from, 40)),
                                ),
                        );
                    }
                }
                let selected_mail = self
                    .state
                    .selected_email_uid
                    .and_then(|u| self.state.email_messages.iter().find(|m| m.uid == u))
                    .or_else(|| self.state.email_messages.first());
                let detail = if let Some(m) = selected_mail {
                    let uid = m.uid;
                    let unread = m.unread;
                    let reply_from = m.from.clone();
                    let reply_subj = if m.subject.to_lowercase().starts_with("re:") {
                        m.subject.clone()
                    } else {
                        format!("Re: {}", m.subject)
                    };
                    div()
                        .id("mail-detail-scroll")
                        .when(!stacked, |el| el.flex_1().min_w(px(0.0)))
                        .when(stacked, |el| el.w_full().flex_none())
                        .min_h(px(0.0))
                        .overflow_y_scroll()
                        .p_4()
                        .rounded(px(12.0))
                        .bg(c(t.surface))
                        .border_1()
                        .border_color(c(t.line))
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
                                        .text_size(px(16.0))
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(c(t.text))
                                        .child(m.subject.clone()),
                                )
                                .child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .gap_1()
                                        .child(
                                            div()
                                                .id("mail-reply-btn")
                                                .px_2p5()
                                                .py_1()
                                                .rounded(px(6.0))
                                                .bg(c(t.primary_bg))
                                                .text_size(px(11.5))
                                                .font_weight(FontWeight::SEMIBOLD)
                                                .text_color(c(t.primary_fg))
                                                .cursor_pointer()
                                                .on_click(cx.listener(move |this, _, window, cx| {
                                                    this.mail_to_buf.set(reply_from.clone());
                                                    this.mail_subject_buf.set(reply_subj.clone());
                                                    this.mail_body_buf.clear();
                                                    this.state.composing_mail_open = true;
                                                    this.active_input = ActiveInput::MailBody;
                                                    window.focus(&this.focus_handle, cx);
                                                    cx.notify();
                                                }))
                                                .child("Reply"),
                                        )
                                        .child(
                                            div()
                                                .id("mail-toggle-read")
                                                .px_2()
                                                .py_1()
                                                .rounded(px(6.0))
                                                .bg(c(t.surface_2))
                                                .text_size(px(11.5))
                                                .text_color(c(t.text_2))
                                                .cursor_pointer()
                                                .on_click(cx.listener(move |this, _, _, _| {
                                                    let _ = this.cmd_tx.send(
                                                        DaemonCommand::UpdateEmailTriage {
                                                            uid,
                                                            action: if unread {
                                                                "seen"
                                                            } else {
                                                                "unseen"
                                                            }
                                                            .into(),
                                                            uid_validity: this
                                                                .state
                                                                .email_uid_validity,
                                                        },
                                                    );
                                                }))
                                                .child(if unread {
                                                    "Mark read"
                                                } else {
                                                    "Unread"
                                                }),
                                        )
                                        .child(
                                            div()
                                                .id("mail-archive-btn")
                                                .px_2()
                                                .py_1()
                                                .rounded(px(6.0))
                                                .bg(c(t.surface_2))
                                                .text_size(px(11.5))
                                                .text_color(c(t.text_2))
                                                .cursor_pointer()
                                                .on_click(cx.listener(move |this, _, _, _| {
                                                    let _ = this.cmd_tx.send(
                                                        DaemonCommand::UpdateEmailTriage {
                                                            uid,
                                                            action: "archive".into(),
                                                            uid_validity: this
                                                                .state
                                                                .email_uid_validity,
                                                        },
                                                    );
                                                }))
                                                .child("Archive"),
                                        )
                                        .child(
                                            div()
                                                .id("mail-delete-btn")
                                                .px_2()
                                                .py_1()
                                                .rounded(px(6.0))
                                                .bg(c(t.bad_soft))
                                                .text_size(px(11.5))
                                                .text_color(c(t.bad))
                                                .cursor_pointer()
                                                .on_click(cx.listener({
                                                    let subj = m.subject.clone();
                                                    move |this, _, _, cx| {
                                                        this.state.pending_confirm =
                                                            Some(ConfirmAction::DeleteEmail {
                                                                uid,
                                                                subject: subj.clone(),
                                                            });
                                                        cx.notify();
                                                    }
                                                }))
                                                .child("Delete"),
                                        ),
                                ),
                        )
                        .child(
                            div()
                                .text_size(px(12.5))
                                .text_color(c(t.text_3))
                                .child(format!(
                                    "From: {} · {}",
                                    m.from,
                                    format_timestamp_short(&m.date)
                                )),
                        )
                        .child(
                            div()
                                .pt_2()
                                .border_t_1()
                                .border_color(c(t.line))
                                .text_size(px(14.0))
                                .line_height(px(22.0))
                                .text_color(c(t.text_2))
                                .child(
                                    self.state
                                        .selected_email_body
                                        .as_ref()
                                        .filter(|b| b.uid == m.uid && !b.body.trim().is_empty())
                                        .map(|b| b.body.clone())
                                        .unwrap_or_else(|| m.body_preview.clone()),
                                ),
                        )
                } else {
                    div()
                        .id("mail-detail-scroll")
                        .when(!stacked, |el| el.flex_1().min_w(px(0.0)))
                        .when(stacked, |el| el.w_full().flex_none())
                        .child(empty_state(
                            t,
                            "Message preview",
                            "Select a message to read, reply, archive, or triage it.",
                        ))
                };
                div()
                    .flex_1()
                    .min_h(px(0.0))
                    .flex()
                    .flex_col()
                    .gap_3()
                    .children(compose_box)
                    .child(
                        div()
                            .flex_1()
                            .min_h(px(0.0))
                            .flex()
                            .when(stacked, |el| el.flex_col())
                            .when(!stacked, |el| el.flex_row())
                            .gap_4()
                            .child(
                                div()
                                    .id("pers-mail-scroll")
                                    .when(!stacked, |el| el.w(px(360.0)).flex_none())
                                    .when(stacked, |el| el.flex_1())
                                    .min_h(px(0.0))
                                    .overflow_y_scroll()
                                    .child(list),
                            )
                            .child(detail),
                    )
                    .into_any_element()
            }
            PersonalTab::Occasions => {
                let mut list = div().flex().flex_col().gap_2();
                if self.state.adding_occasion_open {
                    let (otext, oph) = self.occasion_title_buf.display_with_caret(
                        "Occasion title (e.g. Mom's birthday, press Enter to save)…",
                        self.active_input == ActiveInput::OccasionTitle,
                    );
                    list = list.child(
                        div()
                            .p_3()
                            .rounded(px(10.0))
                            .bg(c(t.surface))
                            .border_1()
                            .border_color(c(t.accent))
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(
                                div()
                                    .id("occ-title-input")
                                    .flex_1()
                                    .min_w(px(0.0))
                                    .overflow_hidden()
                                    .whitespace_nowrap()
                                    .px_3()
                                    .py_1p5()
                                    .rounded(px(8.0))
                                    .bg(c(t.code))
                                    .text_size(px(12.5))
                                    .text_color(c(if oph { t.text_3 } else { t.text }))
                                    .cursor_text()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.active_input = ActiveInput::OccasionTitle;
                                        window.focus(&this.focus_handle, cx);
                                        cx.notify();
                                    }))
                                    .child(otext),
                            )
                            .child(
                                div()
                                    .id("occ-save-btn")
                                    .px_3()
                                    .py_1p5()
                                    .rounded(px(8.0))
                                    .bg(c(t.primary_bg))
                                    .text_size(px(12.5))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(c(t.primary_fg))
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        let title =
                                            std::mem::take(&mut this.occasion_title_buf.value);
                                        this.occasion_title_buf.cursor = 0;
                                        if !title.trim().is_empty() {
                                            let date: String = crate::default_event_iso_window()
                                                .0
                                                .chars()
                                                .take(10)
                                                .collect();
                                            let _ = this.cmd_tx.send(
                                                DaemonCommand::ProposeOccasion {
                                                    title: title.trim().to_string(),
                                                    date,
                                                },
                                            );
                                        }
                                        this.state.adding_occasion_open = false;
                                        this.active_input = ActiveInput::Composer;
                                        cx.notify();
                                    }))
                                    .child("Save"),
                            ),
                    );
                }
                if self.state.occasions.is_empty() {
                    list = list.child(empty_state(
                        t,
                        "No tracked occasions yet",
                        "Click + Add occasion above or ask GoodVibes to remember birthdays and recurring dates.",
                    ));
                } else {
                    for (oidx, o) in self.state.occasions.iter().enumerate() {
                        let oid = o.occasion.id.clone();
                        let oid_rm = o.occasion.id.clone();
                        let countdown = o
                            .days_until
                            .map(|d| format!("in {d}d"))
                            .unwrap_or_else(|| "scheduled".into());
                        list = list.child(
                            div()
                                .p_3()
                                .rounded(px(10.0))
                                .bg(c(t.surface))
                                .border_1()
                                .border_color(c(if o.in_lead_window { t.warn } else { t.line }))
                                .flex()
                                .items_center()
                                .justify_between()
                                .gap_2()
                                .child(
                                    div()
                                        .flex()
                                        .flex_col()
                                        .gap_0p5()
                                        .child(
                                            div()
                                                .text_sm()
                                                .font_weight(FontWeight::MEDIUM)
                                                .text_color(c(t.text))
                                                .child(o.occasion.title.clone()),
                                        )
                                        .child(
                                            div()
                                                .text_xs()
                                                .text_color(c(t.text_3))
                                                .child(format!(
                                                    "{} · {}",
                                                    o.occasion.person, o.occasion.recurrence
                                                )),
                                        ),
                                )
                                .child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .gap_1p5()
                                        .child(
                                            div()
                                                .text_xs()
                                                .text_color(c(t.accent))
                                                .child(countdown),
                                        )
                                        .when(!oid.is_empty(), |el| {
                                            el.child(
                                                div()
                                                    .id(("occ-ack", oidx))
                                                    .px_2()
                                                    .py_1()
                                                    .rounded(px(6.0))
                                                    .bg(c(t.surface_2))
                                                    .hover(|s| s.bg(hover_bg(t)))
                                                    .text_xs()
                                                    .text_color(c(t.text_2))
                                                    .cursor_pointer()
                                                    .on_click(cx.listener(move |this, _, _, cx| {
                                                        cx.stop_propagation();
                                                        let _ = this.cmd_tx.send(
                                                            DaemonCommand::AcknowledgeOccasion(
                                                                oid.clone(),
                                                            ),
                                                        );
                                                        cx.notify();
                                                    }))
                                                    .child("Acknowledge"),
                                            )
                                            .child(
                                                div()
                                                    .id(("occ-rm", oidx))
                                                    .p_1()
                                                    .rounded(px(6.0))
                                                    .hover(|s| s.bg(c(t.bad_soft)))
                                                    .cursor_pointer()
                                                    .on_click(cx.listener({
                                                        let otitle = o.occasion.title.clone();
                                                        let oline = if !o.occasion.text.is_empty() {
                                                            o.occasion.text.clone()
                                                        } else {
                                                            o.occasion.title.clone()
                                                        };
                                                        move |this, _, _, cx| {
                                                            cx.stop_propagation();
                                                            this.state.pending_confirm = Some(
                                                                ConfirmAction::RemoveOccasion {
                                                                    id: oid_rm.clone(),
                                                                    title: otitle.clone(),
                                                                    line: oline.clone(),
                                                                },
                                                            );
                                                            cx.notify();
                                                        }
                                                    }))
                                                    .child(icon(Icon::Trash, 12.5, t.text_3)),
                                            )
                                        }),
                                ),
                        );
                    }
                }
                div()
                    .id("pers-occ-scroll")
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scroll()
                    .child(list)
                    .into_any_element()
            }
            PersonalTab::CheckIns => {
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
                let mut list = div().flex().flex_col().gap_2().child(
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
                                .flex()
                                .flex_col()
                                .child(
                                    div()
                                        .text_size(px(13.5))
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(c(t.text))
                                        .child("Proactive check-ins schedule"),
                                )
                                .child(
                                    div()
                                        .text_size(px(12.0))
                                        .text_color(c(t.text_3))
                                        .child("Enable or pause automatic daemon check-in briefings."),
                                ),
                        )
                        .child(
                            div()
                                .id("pers-checkin-toggle")
                                .cursor_pointer()
                                .on_click(cx.listener(move |this, _, _, _| {
                                    let _ = this.cmd_tx.send(
                                        DaemonCommand::SetCheckinEnabled(!checkin_enabled),
                                    );
                                }))
                                .child(toggle_switch(checkin_enabled, t)),
                        ),
                );
                if self.state.checkin_receipts.is_empty() {
                    list = list.child(empty_state(
                        t,
                        "No check-in receipts yet",
                        "Click \"Run check-in now\" to trigger a proactive daemon briefing.",
                    ));
                } else {
                    for r in &self.state.checkin_receipts {
                        list = list.child(
                            div()
                                .py_2p5()
                                .px_3()
                                .border_b_1()
                                .border_color(c(t.line))
                                .flex()
                                .flex_col()
                                .gap_1()
                                .child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .justify_between()
                                        .child(
                                            div()
                                                .text_size(px(13.0))
                                                .font_weight(FontWeight::MEDIUM)
                                                .text_color(c(t.text))
                                                .child(format!(
                                                    "{} · {}",
                                                    humanize_status(&r.trigger),
                                                    humanize_status(&r.outcome)
                                                )),
                                        )
                                        .child(
                                            div()
                                                .font_family("monospace")
                                                .text_size(px(11.5))
                                                .text_color(c(t.text_3))
                                                .child(truncate_chars(&r.id, 14)),
                                        ),
                                )
                                .child(
                                    div()
                                        .text_size(px(13.0))
                                        .line_height(px(20.0))
                                        .text_color(c(t.text_2))
                                        .child(r.briefing_summary.clone()),
                                ),
                        );
                    }
                }
                div()
                    .id("pers-checkin-scroll")
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scroll()
                    .child(list)
                    .into_any_element()
            }
        };

        div()
            .flex_1()
            .min_w(px(0.0))
            .h_full()
            .bg(c(t.canvas))
            .px(px(dm.page_pad_x))
            .py(px(dm.page_pad_y))
            .flex()
            .flex_col()
            .gap(px(dm.section_gap))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_0p5()
                            .child(
                                div()
                                    .text_size(px(22.0))
                                    .line_height(px(28.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(c(t.text))
                                    .child("Personal"),
                            )
                            .child(
                                div()
                                    .text_size(px(13.5))
                                    .text_color(c(t.text_2))
                                    .child("Your calendar, mail, occasions, and proactive check-ins"),
                            ),
                    )
                    .when(self.state.personal_tab == PersonalTab::Mail, |el| {
                        el.child(
                            div()
                                .id("pers-compose-mail-btn")
                                .px_3()
                                .py_1p5()
                                .rounded(px(8.0))
                                .bg(c(t.primary_bg))
                                .hover(|s| s.opacity(0.9))
                                .text_size(px(12.5))
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(c(t.primary_fg))
                                .cursor_pointer()
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.state.composing_mail_open =
                                        !this.state.composing_mail_open;
                                    if this.state.composing_mail_open {
                                        this.active_input = ActiveInput::MailTo;
                                        window.focus(&this.focus_handle, cx);
                                    }
                                    cx.notify();
                                }))
                                .child("Compose"),
                        )
                    })
                    .when(self.state.personal_tab == PersonalTab::Calendar, |el| {
                        el.child(
                            div()
                                .id("pers-add-event-btn")
                                .px_3()
                                .py_1p5()
                                .rounded(px(8.0))
                                .bg(c(t.primary_bg))
                                .hover(|s| s.opacity(0.9))
                                .text_xs()
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(c(t.primary_fg))
                                .cursor_pointer()
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.state.adding_calendar_open =
                                        !this.state.adding_calendar_open;
                                    if this.state.adding_calendar_open {
                                        this.calendar_title_buf.clear();
                                        this.active_input = ActiveInput::CalendarTitle;
                                        window.focus(&this.focus_handle, cx);
                                    }
                                    cx.notify();
                                }))
                                .child("+ Add event"),
                        )
                    })
                    .when(self.state.personal_tab == PersonalTab::Occasions, |el| {
                        el.child(
                            div()
                                .id("pers-add-occ-btn")
                                .px_3()
                                .py_1p5()
                                .rounded(px(8.0))
                                .bg(c(t.primary_bg))
                                .hover(|s| s.opacity(0.9))
                                .text_size(px(12.5))
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(c(t.primary_fg))
                                .cursor_pointer()
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.state.adding_occasion_open =
                                        !this.state.adding_occasion_open;
                                    if this.state.adding_occasion_open {
                                        this.occasion_title_buf.clear();
                                        this.active_input = ActiveInput::OccasionTitle;
                                        window.focus(&this.focus_handle, cx);
                                    }
                                    cx.notify();
                                }))
                                .child("+ Add occasion"),
                        )
                    })
                    .when(self.state.personal_tab == PersonalTab::CheckIns, |el| {
                        el.child(
                            div()
                                .id("run-checkin-now")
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
                                    let _ = this.cmd_tx.send(DaemonCommand::RunCheckInNow);
                                }))
                                .child("Run check-in now"),
                        )
                    }),
            )
            .child(div().flex().child(tabs))
            .child(body)
    }

    // ═══════════════════════════════════════════════════════════════════════
    // PLACES (MCP Workbench / Capabilities / Worktrees / Devices & Remote)
    // ═══════════════════════════════════════════════════════════════════════
    pub(crate) fn render_places_view(
        &self,
        t: ThemeTokens,
        main_w: f32,
        cx: &mut Context<Self>,
    ) -> Div {
        let dm = self.state.density.metrics();
        let mut tabs = div()
            .p(px(3.0))
            .rounded(px(10.0))
            .bg(c(t.surface_2))
            .flex()
            .items_center()
            .gap(px(2.0));
        for (idx, tab) in PlacesTab::ALL.into_iter().enumerate() {
            let active = self.state.places_tab == tab;
            tabs = tabs.child(
                div()
                    .id(("places-tab", idx))
                    .px_3()
                    .py_1p5()
                    .rounded(px(7.0))
                    .bg(c(if active { t.surface } else { t.surface_2 }))
                    .hover(|s| s.bg(if active { c(t.surface) } else { hover_bg(t) }))
                    .text_size(px(12.5))
                    .font_weight(if active {
                        FontWeight::MEDIUM
                    } else {
                        FontWeight::NORMAL
                    })
                    .text_color(c(if active { t.text } else { t.text_3 }))
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.state.places_tab = tab;
                        cx.notify();
                    }))
                    .child(tab.label()),
            );
        }

        let body: AnyElement = match self.state.places_tab {
            PlacesTab::Mcp => self.render_places_mcp(t, main_w, cx).into_any_element(),
            PlacesTab::Capabilities => self.render_places_capabilities(t, cx).into_any_element(),
            PlacesTab::Worktrees => self.render_places_worktrees(t, cx).into_any_element(),
            PlacesTab::Devices => self.render_places_devices(t, cx).into_any_element(),
        };

        div()
            .flex_1()
            .min_w(px(0.0))
            .h_full()
            .bg(c(t.canvas))
            .px(px(dm.page_pad_x))
            .py(px(dm.page_pad_y))
            .flex()
            .flex_col()
            .gap(px(dm.section_gap))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_0p5()
                            .child(
                                div()
                                    .text_size(px(22.0))
                                    .line_height(px(28.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(c(t.text))
                                    .child("Places"),
                            )
                            .child(
                                div()
                                    .text_size(px(13.5))
                                    .text_color(c(t.text_2))
                                    .child("MCP tool servers, daemon capabilities, worktrees, and paired devices"),
                            ),
                    )
                    .when(self.state.places_tab == PlacesTab::Mcp, |el| {
                        el.child(
                            div()
                                .flex()
                                .items_center()
                                .gap_2()
                                .child(
                                    div()
                                        .id("places-add-mcp-btn")
                                        .px_3()
                                        .py_1p5()
                                        .rounded(px(8.0))
                                        .bg(c(t.primary_bg))
                                        .text_size(px(12.5))
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(c(t.primary_fg))
                                        .cursor_pointer()
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            this.state.adding_mcp_open =
                                                !this.state.adding_mcp_open;
                                            if this.state.adding_mcp_open {
                                                this.active_input = ActiveInput::McpName;
                                                window.focus(&this.focus_handle, cx);
                                            }
                                            cx.notify();
                                        }))
                                        .child("+ Add server"),
                                )
                                .child(
                                    div()
                                        .id("places-reload-mcp")
                                        .px_3()
                                        .py_1p5()
                                        .rounded(px(8.0))
                                        .bg(c(t.surface))
                                        .hover(|s| s.bg(hover_bg(t)))
                                        .border_1()
                                        .border_color(c(t.line_strong))
                                        .text_size(px(12.5))
                                        .text_color(c(t.text))
                                        .cursor_pointer()
                                        .on_click(cx.listener(|this, _, _, _| {
                                            let _ =
                                                this.cmd_tx.send(DaemonCommand::ReloadMcpServers);
                                        }))
                                        .child("Reload"),
                                ),
                        )
                    }),
            )
            .child(div().flex().child(tabs))
            .child(body)
    }

    fn render_places_mcp(&self, t: ThemeTokens, main_w: f32, cx: &mut Context<Self>) -> Div {
        let stacked = main_w < 780.0;
        let mut drifted_box = div().flex().flex_col().gap_2();
        for (idx, d) in self.state.mcp_drifted.iter().enumerate() {
            let srv = d.server.clone();
            drifted_box = drifted_box.child(
                div()
                    .p_3()
                    .rounded(px(10.0))
                    .bg(c(t.surface))
                    .border_1()
                    .border_color(c(t.warn))
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .text_xs()
                            .text_color(c(t.warn))
                            .child(format!("Schema drift · {}:{}", d.server, d.tool_name)),
                    )
                    .child(
                        div()
                            .id(("places-repin", idx))
                            .px_3()
                            .py_1()
                            .rounded(px(7.0))
                            .bg(c(t.primary_bg))
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(c(t.primary_fg))
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, _| {
                                let _ = this
                                    .cmd_tx
                                    .send(DaemonCommand::RepinMcpServer(srv.clone()));
                            }))
                            .child("Approve & Repin"),
                    ),
            );
        }

        let mut servers = div().flex().flex_col().gap_2();
        if self.state.mcp_servers.is_empty() {
            servers = servers.child(empty_state(
                t,
                "No MCP servers configured",
                "Add MCP servers in your GoodVibes config and click Reload MCP servers.",
            ));
        } else {
            for (idx, s) in self.state.mcp_servers.iter().enumerate() {
                let selected = self.state.selected_mcp_server.as_deref() == Some(s.name.as_str());
                let name = s.name.clone();
                let name_trust = s.name.clone();
                let name_rm = s.name.clone();
                let cur_trust = self
                    .state
                    .mcp_server_trust
                    .get(&s.name)
                    .map(String::as_str)
                    .or(s.trust.as_deref())
                    .unwrap_or("constrained");
                let next_trust = match cur_trust {
                    "constrained" => "ask-on-risk",
                    "ask-on-risk" => "allow-all",
                    "allow-all" => "blocked",
                    _ => "constrained",
                }
                .to_string();
                let healthy = s.is_healthy();
                servers = servers.child(
                    div()
                        .id(("mcp-srv-row", idx))
                        .p_3()
                        .rounded(px(10.0))
                        .bg(c(if selected { t.surface_2 } else { t.surface }))
                        .hover(|st| st.bg(hover_bg(t)))
                        .border_1()
                        .border_color(c(if selected { t.accent } else { t.line }))
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap_2()
                        .cursor_pointer()
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.state.selected_mcp_server = Some(name.clone());
                            cx.notify();
                        }))
                        .child(
                            div()
                                .flex_1()
                                .min_w(px(0.0))
                                .flex()
                                .flex_col()
                                .gap_0p5()
                                .child(
                                    div()
                                        .text_sm()
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(c(t.text))
                                        .child(s.name.clone()),
                                )
                                .child(
                                    div()
                                        .text_xs()
                                        .text_color(c(t.text_3))
                                        .child(format!(
                                            "{} · trust: {}",
                                            s.transport.as_deref().unwrap_or("stdio"),
                                            cur_trust
                                        )),
                                ),
                        )
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap_1()
                                .child(
                                    div()
                                        .px_2()
                                        .py_0p5()
                                        .rounded(px(6.0))
                                        .bg(c(if healthy { t.ok_soft } else { t.bad_soft }))
                                        .text_xs()
                                        .text_color(c(if healthy { t.ok } else { t.bad }))
                                        .child(s.display_status()),
                                )
                                .child(
                                    div()
                                        .id(("mcp-srv-trust", idx))
                                        .px_1p5()
                                        .py_0p5()
                                        .rounded(px(6.0))
                                        .bg(c(t.surface_2))
                                        .hover(|st| st.bg(hover_bg(t)))
                                        .text_size(px(11.0))
                                        .text_color(c(t.text_2))
                                        .cursor_pointer()
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            cx.stop_propagation();
                                            let _ = this.cmd_tx.send(DaemonCommand::SetMcpTrust {
                                                name: name_trust.clone(),
                                                trust: next_trust.clone(),
                                            });
                                            cx.notify();
                                        }))
                                        .child("Trust"),
                                )
                                .child(
                                    div()
                                        .id(("mcp-srv-rm", idx))
                                        .p_1()
                                        .rounded(px(6.0))
                                        .hover(|st| st.bg(c(t.bad_soft)))
                                        .cursor_pointer()
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            cx.stop_propagation();
                                            this.state.pending_confirm =
                                                Some(ConfirmAction::RemoveMcpServer {
                                                    name: name_rm.clone(),
                                                });
                                            cx.notify();
                                        }))
                                        .child(icon(Icon::Trash, 12.0, t.text_3)),
                                ),
                        ),
                );
            }
        }

        // Right pane: tools exposed by selected MCP server (or all tools)
        let selected_name = self
            .state
            .selected_mcp_server
            .as_deref()
            .or_else(|| self.state.mcp_servers.first().map(|s| s.name.as_str()));
        let mut tools_list = div().flex().flex_col().gap_2();
        let matching_tools: Vec<_> = self
            .state
            .mcp_tools
            .iter()
            .filter(|tool| selected_name.is_none() || selected_name == Some(tool.server_name.as_str()))
            .collect();
        if matching_tools.is_empty() {
            tools_list = tools_list.child(empty_state(
                t,
                "MCP Tools",
                "Select a connected MCP server to inspect its pinned tools.",
            ));
        } else {
            for (tidx, tool) in matching_tools.iter().take(40).enumerate() {
                let is_blocked = self.state.blocked_mcp_tools.iter().any(|b| {
                    b == &tool.qualified_name
                        || b == &tool.tool_name
                        || b == &format!("{}:{}", tool.server_name, tool.tool_name)
                });
                let srv = tool.server_name.clone();
                let tn = tool.tool_name.clone();
                tools_list = tools_list.child(
                    div()
                        .p_2p5()
                        .rounded(px(8.0))
                        .bg(c(t.surface))
                        .border_1()
                        .border_color(c(if is_blocked { t.bad } else { t.line }))
                        .flex()
                        .flex_col()
                        .gap_1()
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .gap_2()
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w(px(0.0))
                                        .font_family("monospace")
                                        .text_xs()
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(c(if is_blocked { t.bad } else { t.accent }))
                                        .child(tool.qualified_name.clone()),
                                )
                                .child(
                                    div()
                                        .id(("mcp-tool-toggle", tidx))
                                        .px_2()
                                        .py_0p5()
                                        .rounded(px(6.0))
                                        .bg(c(if is_blocked { t.ok_soft } else { t.bad_soft }))
                                        .text_xs()
                                        .text_color(c(if is_blocked { t.ok } else { t.bad }))
                                        .cursor_pointer()
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            cx.stop_propagation();
                                            let cmd = if is_blocked {
                                                DaemonCommand::UnblockMcpTool {
                                                    server_name: srv.clone(),
                                                    tool_name: tn.clone(),
                                                }
                                            } else {
                                                DaemonCommand::BlockMcpTool {
                                                    server_name: srv.clone(),
                                                    tool_name: tn.clone(),
                                                }
                                            };
                                            let _ = this.cmd_tx.send(cmd);
                                            cx.notify();
                                        }))
                                        .child(if is_blocked { "Blocked · Allow" } else { "Block" }),
                                ),
                        )
                        .child(
                            div()
                                .text_xs()
                                .text_color(c(t.text_3))
                                .child(tool.description.clone()),
                        ),
                );
            }
        }

        let add_mcp_box = if self.state.adding_mcp_open {
            let (nm, nm_ph) = self.mcp_name_buf.display_with_caret(
                "Server name (e.g. filesystem)…",
                self.active_input == ActiveInput::McpName,
            );
            let (cm, cm_ph) = self.mcp_cmd_buf.display_with_caret(
                "Stdio command (e.g. npx -y @modelcontextprotocol/server-filesystem)…",
                self.active_input == ActiveInput::McpCommand,
            );
            Some(
                div()
                    .p_3()
                    .rounded(px(10.0))
                    .bg(c(t.surface))
                    .border_1()
                    .border_color(c(t.accent))
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(
                        div()
                            .id("mcp-add-name")
                            .w(px(180.0))
                            .flex_none()
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .px_2p5()
                            .py_1p5()
                            .rounded(px(7.0))
                            .bg(c(t.code))
                            .text_size(px(12.5))
                            .text_color(c(if nm_ph { t.text_3 } else { t.text }))
                            .cursor_text()
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.active_input = ActiveInput::McpName;
                                window.focus(&this.focus_handle, cx);
                                cx.notify();
                            }))
                            .child(nm),
                    )
                    .child(
                        div()
                            .id("mcp-add-cmd")
                            .flex_1()
                            .min_w(px(0.0))
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .px_2p5()
                            .py_1p5()
                            .rounded(px(7.0))
                            .bg(c(t.code))
                            .text_size(px(12.5))
                            .text_color(c(if cm_ph { t.text_3 } else { t.text }))
                            .cursor_text()
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.active_input = ActiveInput::McpCommand;
                                window.focus(&this.focus_handle, cx);
                                cx.notify();
                            }))
                            .child(cm),
                    )
                    .child(
                        div()
                            .id("mcp-add-save")
                            .px_3()
                            .py_1p5()
                            .rounded(px(7.0))
                            .bg(c(t.primary_bg))
                            .text_size(px(12.5))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(c(t.primary_fg))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                let name = this.mcp_name_buf.value.trim().to_string();
                                let cmd = this.mcp_cmd_buf.value.trim().to_string();
                                if !name.is_empty() && !cmd.is_empty() {
                                    let _ = this.cmd_tx.send(DaemonCommand::UpsertMcpServer {
                                        name,
                                        command: cmd,
                                    });
                                    this.mcp_name_buf.clear();
                                    this.mcp_cmd_buf.clear();
                                    this.state.adding_mcp_open = false;
                                    this.active_input = ActiveInput::Composer;
                                    cx.notify();
                                }
                            }))
                            .child("Add"),
                    ),
            )
        } else {
            None
        };

        div()
            .flex_1()
            .min_h(px(0.0))
            .flex()
            .flex_col()
            .gap_3()
            .children(add_mcp_box)
            .when(!self.state.mcp_drifted.is_empty(), |el| el.child(drifted_box))
            .child(
                div()
                    .flex_1()
                    .min_h(px(0.0))
                    .flex()
                    .when(stacked, |el| el.flex_col())
                    .when(!stacked, |el| el.flex_row())
                    .gap_4()
                    .child(
                        div()
                            .id("mcp-servers-scroll")
                            .when(!stacked, |el| el.w(px(360.0)).flex_none())
                            .when(stacked, |el| el.flex_1())
                            .min_h(px(0.0))
                            .overflow_y_scroll()
                            .child(servers),
                    )
                    .child(
                        div()
                            .id("mcp-tools-scroll")
                            .when(!stacked, |el| el.flex_1().min_w(px(0.0)))
                            .when(stacked, |el| el.w_full().flex_1())
                            .min_h(px(0.0))
                            .overflow_y_scroll()
                            .child(tools_list),
                    ),
            )
    }

    fn render_places_capabilities(&self, t: ThemeTokens, cx: &mut Context<Self>) -> Div {
        let (cap_q, is_ph) = self.cap_search_buf.display_with_caret(
            "Search capabilities (e.g. \"rewind\", \"worktree\", \"mail\") and press Enter…",
            self.active_input == ActiveInput::CapabilitySearch,
        );
        let mut list = div().flex().flex_col().gap_2();
        if self.state.capabilities.is_empty() {
            list = list.child(empty_state(
                t,
                "No capabilities loaded",
                "Press Enter in the search box above to query daemon capabilities.",
            ));
        } else {
            for (cidx, cap) in self.state.capabilities.iter().take(60).enumerate() {
                let cid_run = cap.id.clone();
                let cid_chat = cap.id.clone();
                list = list.child(
                    div()
                        .p_3()
                        .rounded(px(10.0))
                        .bg(c(t.surface))
                        .border_1()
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
                                .gap_0p5()
                                .child(
                                    div()
                                        .text_xs()
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(c(t.text))
                                        .child(cap.id.clone()),
                                )
                                .child(div().text_xs().text_color(c(t.text_3)).child(cap.does.clone())),
                        )
                        .child(
                            div()
                                .flex_none()
                                .flex()
                                .items_center()
                                .gap_1p5()
                                .child(
                                    div()
                                        .px_2()
                                        .py_0p5()
                                        .rounded(px(6.0))
                                        .bg(c(t.surface_2))
                                        .text_xs()
                                        .text_color(c(t.text_2))
                                        .child(format!("{} · {}", cap.group, cap.runs_in)),
                                )
                                .child(
                                    div()
                                        .id(("cap-ask", cidx))
                                        .px_2()
                                        .py_1()
                                        .rounded(px(6.0))
                                        .bg(c(t.surface_2))
                                        .hover(|s| s.bg(c(t.line_strong)))
                                        .text_xs()
                                        .text_color(c(t.text))
                                        .cursor_pointer()
                                        .on_click(cx.listener(move |this, _, window, cx| {
                                            cx.stop_propagation();
                                            this.state.active_section = NavSection::Chat;
                                            this.composer_buf
                                                .set(format!("Run capability `{cid_chat}`: "));
                                            this.active_input = ActiveInput::Composer;
                                            window.focus(&this.focus_handle, cx);
                                            cx.notify();
                                        }))
                                        .child("Use"),
                                )
                                .child(
                                    div()
                                        .id(("cap-run", cidx))
                                        .px_2()
                                        .py_1()
                                        .rounded(px(6.0))
                                        .bg(c(t.accent_soft))
                                        .hover(|s| s.bg(hover_bg(t)))
                                        .text_xs()
                                        .text_color(c(t.accent))
                                        .cursor_pointer()
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            cx.stop_propagation();
                                            let _ = this.cmd_tx.send(DaemonCommand::RunCapability {
                                                id: cid_run.clone(),
                                                working_directory: this
                                                    .state
                                                    .active_project
                                                    .clone(),
                                            });
                                            cx.notify();
                                        }))
                                        .child("Run"),
                                ),
                        ),
                );
            }
        }

        div()
            .flex_1()
            .min_h(px(0.0))
            .flex()
            .flex_col()
            .gap_3()
            .child(
                div()
                    .id("cap-search-input")
                    .px_3()
                    .py_2()
                    .rounded(px(10.0))
                    .bg(c(t.surface))
                    .border_1()
                    .border_color(c(if self.active_input == ActiveInput::CapabilitySearch {
                        t.accent
                    } else {
                        t.line_strong
                    }))
                    .text_xs()
                    .text_color(c(if is_ph { t.text_3 } else { t.text }))
                    .cursor_text()
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.active_input = ActiveInput::CapabilitySearch;
                        window.focus(&this.focus_handle, cx);
                        cx.notify();
                    }))
                    .child(cap_q),
            )
            .when_some(self.state.capability_result.clone(), |el, (cid, out)| {
                el.child(
                    div()
                        .p_3()
                        .rounded(px(10.0))
                        .bg(c(t.surface))
                        .border_1()
                        .border_color(c(t.line_strong))
                        .flex()
                        .flex_col()
                        .gap_2()
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .child(
                                    div()
                                        .font_family("monospace")
                                        .text_size(px(12.5))
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(c(t.text))
                                        .child(format!("Result · {cid}")),
                                )
                                .child(
                                    div()
                                        .id("cap-res-dismiss")
                                        .cursor_pointer()
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.state.capability_result = None;
                                            cx.notify();
                                        }))
                                        .child(icon(Icon::X, 13.0, t.text_3)),
                                ),
                        )
                        .child(
                            div()
                                .id("cap-res-scroll")
                                .max_h(px(180.0))
                                .overflow_y_scroll()
                                .p_2p5()
                                .rounded(px(7.0))
                                .bg(c(t.code))
                                .font_family("monospace")
                                .text_size(px(11.5))
                                .text_color(c(t.text_2))
                                .child(out),
                        ),
                )
            })
            .child(
                div()
                    .id("caps-list-scroll")
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scroll()
                    .child(list),
            )
    }

    fn render_places_worktrees(&self, t: ThemeTokens, cx: &mut Context<Self>) -> Stateful<Div> {
        let mut list = div().flex().flex_col().gap_2();
        for (idx, wt) in self.state.local_worktrees.iter().enumerate() {
            let active = self.state.active_project.as_deref() == Some(wt.path.as_str());
            let p_switch = wt.path.clone();
            let p_diff = wt.path.clone();
            let p_term = wt.path.clone();
            let p_setup = wt.path.clone();
            list = list.child(
                div()
                    .id(("places-wt-row", idx))
                    .p_3()
                    .rounded(px(10.0))
                    .bg(c(if active { t.surface_2 } else { t.surface }))
                    .border_1()
                    .border_color(c(if active { t.accent } else { t.line }))
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_3()
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_0p5()
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(c(t.text))
                                    .child(wt.branch.clone().unwrap_or_else(|| "detached".into())),
                            )
                            .child(div().text_xs().text_color(c(t.text_3)).child(wt.path.clone())),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(
                                div()
                                    .id(("wt-use-btn", idx))
                                    .px_2p5()
                                    .py_1()
                                    .rounded(px(7.0))
                                    .bg(c(t.surface_2))
                                    .hover(|s| s.bg(c(t.line_strong)))
                                    .text_xs()
                                    .text_color(c(t.text))
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.switch_active_project(p_switch.clone(), cx);
                                        this.state.active_section = NavSection::Chat;
                                        cx.notify();
                                    }))
                                    .child("Switch"),
                            )
                            .child(
                                div()
                                    .id(("wt-diff-btn", idx))
                                    .px_2p5()
                                    .py_1()
                                    .rounded(px(7.0))
                                    .bg(c(t.surface_2))
                                    .hover(|s| s.bg(c(t.line_strong)))
                                    .text_xs()
                                    .text_color(c(t.text_2))
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.switch_active_project(p_diff.clone(), cx);
                                        this.state.right_panel = RightPanel::Diff;
                                        cx.notify();
                                    }))
                                    .child("Diff"),
                            )
                            .child(
                                div()
                                    .id(("wt-term-btn", idx))
                                    .px_2p5()
                                    .py_1()
                                    .rounded(px(7.0))
                                    .bg(c(t.surface_2))
                                    .hover(|s| s.bg(c(t.line_strong)))
                                    .text_xs()
                                    .text_color(c(t.text_2))
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.switch_active_project(p_term.clone(), cx);
                                        this.state.right_panel = RightPanel::Terminal;
                                        this.ensure_pty();
                                        cx.notify();
                                    }))
                                    .child("Terminal"),
                            )
                            .child(
                                div()
                                    .id(("wt-setup-btn", idx))
                                    .px_2p5()
                                    .py_1()
                                    .rounded(px(7.0))
                                    .bg(c(t.surface_2))
                                    .hover(|s| s.bg(c(t.line_strong)))
                                    .text_xs()
                                    .text_color(c(t.text_2))
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        cx.stop_propagation();
                                        let _ = this.cmd_tx.send(DaemonCommand::RunWorktreeSetup {
                                            path: p_setup.clone(),
                                            project: this.state.active_project.clone(),
                                        });
                                        cx.notify();
                                    }))
                                    .child("Setup"),
                            )
                            .child({
                                let p_discard = wt.path.clone();
                                div()
                                    .id(("wt-discard", idx))
                                    .px_2p5()
                                    .py_1()
                                    .rounded(px(7.0))
                                    .bg(c(t.surface_2))
                                    .hover(|s| s.bg(c(t.bad_soft)))
                                    .text_size(px(11.5))
                                    .text_color(c(t.bad))
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        cx.stop_propagation();
                                        this.state.pending_confirm =
                                            Some(ConfirmAction::DiscardWorktree {
                                                path: p_discard.clone(),
                                                project: this.state.active_project.clone(),
                                            });
                                        cx.notify();
                                    }))
                                    .child("Discard")
                            }),
                    ),
            );
        }
        if self.state.local_worktrees.is_empty() {
            list = list.child(empty_state(
                t,
                "No local git worktrees detected",
                "Open a git repository from the header project picker to inspect its worktrees.",
            ));
        }
        div()
            .id("places-wt-scroll")
            .flex_1()
            .min_h(px(0.0))
            .overflow_y_scroll()
            .child(list)
    }

    fn render_places_devices(&self, t: ThemeTokens, cx: &mut Context<Self>) -> Stateful<Div> {
        let mut content = div().flex().flex_col().gap_3();

        if !self.state.remote_pair_requests.is_empty() {
            content = content.child(
                div()
                    .text_xs()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(c(t.warn))
                    .child(format!(
                        "PENDING PAIRING REQUESTS ({})",
                        self.state.remote_pair_requests.len()
                    )),
            );
            for (idx, req) in self.state.remote_pair_requests.iter().enumerate() {
                let rid_ok = req.id.clone();
                let rid_no = req.id.clone();
                content = content.child(
                    div()
                        .p_3()
                        .rounded(px(10.0))
                        .bg(c(t.surface))
                        .border_1()
                        .border_color(c(t.warn))
                        .flex()
                        .items_center()
                        .justify_between()
                        .child(
                            div()
                                .flex()
                                .flex_col()
                                .gap_0p5()
                                .child(
                                    div()
                                        .text_sm()
                                        .text_color(c(t.text))
                                        .child(format!("{} ({})", req.label, req.peer_kind)),
                                )
                                .child(
                                    div()
                                        .text_xs()
                                        .text_color(c(t.text_3))
                                        .child(format!("Challenge: {}", req.challenge_preview)),
                                ),
                        )
                        .child(
                            div()
                                .flex()
                                .gap_2()
                                .child(
                                    div()
                                        .id(("pair-ok", idx))
                                        .px_3()
                                        .py_1()
                                        .rounded(px(7.0))
                                        .bg(c(t.primary_bg))
                                        .text_xs()
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(c(t.primary_fg))
                                        .cursor_pointer()
                                        .on_click(cx.listener(move |this, _, _, _| {
                                            let _ = this.cmd_tx.send(
                                                DaemonCommand::ApprovePairRequest(rid_ok.clone()),
                                            );
                                        }))
                                        .child("Approve"),
                                )
                                .child(
                                    div()
                                        .id(("pair-no", idx))
                                        .px_3()
                                        .py_1()
                                        .rounded(px(7.0))
                                        .bg(c(t.bad_soft))
                                        .text_xs()
                                        .text_color(c(t.bad))
                                        .cursor_pointer()
                                        .on_click(cx.listener(move |this, _, _, _| {
                                            let _ = this.cmd_tx.send(
                                                DaemonCommand::RejectPairRequest(rid_no.clone()),
                                            );
                                        }))
                                        .child("Reject"),
                                ),
                        ),
                );
            }
        }

        if self.state.remote_peers.is_empty() {
            content = content.child(empty_state(
                t,
                "No paired devices or remote nodes",
                "Run `goodvibes pair` in a terminal to link a phone or remote worker node.",
            ));
        } else {
            for (pidx, peer) in self.state.remote_peers.iter().enumerate() {
                let connected = peer.status == "connected";
                let pid = peer.id.clone();
                content = content.child(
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
                                .flex()
                                .flex_col()
                                .gap_0p5()
                                .child(
                                    div()
                                        .text_sm()
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(c(t.text))
                                        .child(peer.label.clone()),
                                )
                                .child(
                                    div()
                                        .text_xs()
                                        .text_color(c(t.text_3))
                                        .child(format!(
                                            "{} · {}",
                                            peer.kind,
                                            peer.platform.as_deref().unwrap_or("device")
                                        )),
                                ),
                        )
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap_2()
                                .child(
                                    div()
                                        .px_2()
                                        .py_0p5()
                                        .rounded(px(6.0))
                                        .bg(c(if connected { t.ok_soft } else { t.surface_2 }))
                                        .text_xs()
                                        .text_color(c(if connected { t.ok } else { t.text_3 }))
                                        .child(peer.status.clone()),
                                )
                                .when(connected, |el| {
                                    el.child(
                                        div()
                                            .id(("peer-disc", pidx))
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
                                                    DaemonCommand::DisconnectRemotePeer(
                                                        pid.clone(),
                                                    ),
                                                );
                                                cx.notify();
                                            }))
                                            .child("Disconnect"),
                                    )
                                }),
                        ),
                );
            }
        }

        // Pairing Tokens & Relay Codes (pairing.tokens.* & relay.codes.*)
        content = content.child(
            div()
                .pt_3()
                .border_t_1()
                .border_color(c(t.line))
                .flex()
                .items_center()
                .justify_between()
                .child(
                    div()
                        .text_size(px(13.5))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(c(t.text))
                        .child(format!("Pairing Tokens ({})", self.state.pairing_tokens.len())),
                )
                .child(
                    div()
                        .id("create-pairing-token-btn")
                        .px_2p5()
                        .py_1()
                        .rounded(px(7.0))
                        .bg(c(t.surface))
                        .hover(|s| s.bg(hover_bg(t)))
                        .border_1()
                        .border_color(c(t.line_strong))
                        .text_size(px(12.0))
                        .text_color(c(t.text))
                        .cursor_pointer()
                        .on_click(cx.listener(|this, _, _, _| {
                            let _ = this.cmd_tx.send(DaemonCommand::CreatePairingToken(
                                "Desktop pairing token".into(),
                            ));
                        }))
                        .child("+ Create token"),
                ),
        );
        for (tidx, tok) in self.state.pairing_tokens.iter().take(12).enumerate() {
            let tid = tok
                .get("id")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .to_string();
            let label = tok
                .get("label")
                .or_else(|| tok.get("name"))
                .and_then(serde_json::Value::as_str)
                .unwrap_or(&tid)
                .to_string();
            let label_for_confirm = label.clone();
            content = content.child(
                div()
                    .py_2()
                    .border_b_1()
                    .border_color(c(t.line))
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(div().text_size(px(13.0)).text_color(c(t.text)).child(label))
                    .when(!tid.is_empty(), |el| {
                        el.child(
                            div()
                                .id(("del-pair-tok", tidx))
                                .px_2()
                                .py_0p5()
                                .rounded(px(6.0))
                                .bg(c(t.bad_soft))
                                .text_size(px(11.5))
                                .text_color(c(t.bad))
                                .cursor_pointer()
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.state.pending_confirm =
                                        Some(ConfirmAction::DeletePairingToken {
                                            id: tid.clone(),
                                            name: label_for_confirm.clone(),
                                        });
                                    cx.notify();
                                }))
                                .child("Revoke"),
                        )
                    }),
            );
        }
        if !self.state.relay_codes.is_empty() {
            content = content.child(
                div()
                    .pt_2()
                    .text_size(px(13.5))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(c(t.text))
                    .child(format!("Relay Codes ({})", self.state.relay_codes.len())),
            );
            for (ridx, rc) in self.state.relay_codes.iter().take(12).enumerate() {
                let rc_id = rc
                    .get("id")
                    .or_else(|| rc.get("code"))
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let rc_display = rc
                    .get("code")
                    .or_else(|| rc.get("id"))
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or(&rc_id)
                    .to_string();
                let rc_id_rev = rc_id.clone();
                content = content.child(
                    div()
                        .py_2()
                        .border_b_1()
                        .border_color(c(t.line))
                        .flex()
                        .items_center()
                        .justify_between()
                        .child(
                            div()
                                .font_family("monospace")
                                .text_size(px(12.5))
                                .text_color(c(t.text))
                                .child(rc_display),
                        )
                        .when(!rc_id.is_empty(), |el| {
                            el.child(
                                div()
                                    .id(("rev-relay-code", ridx))
                                    .px_2()
                                    .py_0p5()
                                    .rounded(px(6.0))
                                    .bg(c(t.bad_soft))
                                    .text_size(px(11.5))
                                    .text_color(c(t.bad))
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.state.pending_confirm =
                                            Some(ConfirmAction::RevokeRelayCode {
                                                id: rc_id_rev.clone(),
                                            });
                                        cx.notify();
                                    }))
                                    .child("Revoke"),
                            )
                        }),
                );
            }
        }

        div()
            .id("places-dev-scroll")
            .flex_1()
            .min_h(px(0.0))
            .overflow_y_scroll()
            .child(content)
    }
}
