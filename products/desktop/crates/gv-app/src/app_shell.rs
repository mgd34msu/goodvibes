//! WebUI-faithful App Shell: 260px Sidebar / 56px Rail, calm 48px Header,
//! anchored glass/shadow Popovers (Project, Permission mode, Provider/Session
//! Harness, Searchable Model picker, Composer `+`, Operator Account Menu),
//! and Delete Chat confirmation dialog.

use gpui::prelude::FluentBuilder;
use gpui::{
    Context, Div, FontWeight, InteractiveElement, ParentElement, Stateful,
    StatefulInteractiveElement, Styled, div, px,
};
use gv_protocol::HarnessSelectionId;
use gv_state::{
    ConfirmAction, DaemonConnectionState, NavSection, PersonalTab, PlacesTab, RightPanel,
    SettingsPage, SseLaneStatus, WorkTab,
};
use gv_theme::{ThemeMode, ThemeTokens, layout};

use crate::daemon_worker::DaemonCommand;
use crate::icons::{Icon, icon};
use crate::views::{c, hover_bg, kbd_chip, modal_shadow, popover_shadow, status_dot};
use crate::{ActiveInput, GoodVibesDesktop};

impl GoodVibesDesktop {
    pub(crate) fn render_sidebar(
        &self,
        t: ThemeTokens,
        collapsed: bool,
        cx: &mut Context<Self>,
    ) -> Div {
        let dm = self.state.density.metrics();
        let attn = self.state.attention_count();
        let conn_dot_color = match self.state.daemon_connection {
            DaemonConnectionState::Connected => t.ok,
            DaemonConnectionState::Connecting => t.warn,
            DaemonConnectionState::Unreachable => t.bad,
        };
        let operator_name = self
            .state
            .principals
            .first()
            .map(|p| p.name.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("Operator");
        let operator_initial: String = operator_name
            .chars()
            .next()
            .map(|ch| ch.to_uppercase().to_string())
            .unwrap_or_else(|| "O".to_string());

        if collapsed {
            let rail_btn = |id: &'static str,
                            ic: Icon,
                            active: bool,
                            badge: bool,
                            section: Option<NavSection>| {
                div()
                    .id(id)
                    .relative()
                    .w(px(38.0))
                    .h(px(36.0))
                    .rounded(px(8.0))
                    .bg(c(if active { t.surface_2 } else { t.sidebar }))
                    .hover(|s| s.bg(if active { c(t.surface_2) } else { hover_bg(t) }))
                    .flex()
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.state.close_all_popovers();
                        if let Some(sec) = section {
                            this.state.active_section = sec;
                            let drawer_input_alive = match this.active_input {
                                ActiveInput::Terminal => {
                                    this.state.right_panel == RightPanel::Terminal
                                }
                                ActiveInput::FleetSteer => {
                                    this.state.right_panel == RightPanel::Fleet
                                }
                                ActiveInput::DiffComment => {
                                    this.state.right_panel == RightPanel::Diff
                                }
                                _ => false,
                            };
                            if !drawer_input_alive {
                                this.active_input = ActiveInput::Composer;
                            }
                            this.clear_hidden_rename_if_needed();
                            if sec != NavSection::Chat {
                                let _ = this.cmd_tx.send(DaemonCommand::RefreshExtended);
                            }
                        } else {
                            this.state.sidebar_collapsed_manual = false;
                            this.state.sidebar_pinned = true;
                        }
                        cx.notify();
                    }))
                    .child(icon(ic, 17.0, if active { t.text } else { t.text_2 }))
                    .when(badge, |el| {
                        el.child(
                            div()
                                .absolute()
                                .top(px(6.0))
                                .right(px(6.0))
                                .child(status_dot(t.warn, 7.0)),
                        )
                    })
            };

            return div()
                .w(px(layout::SIDEBAR_RAIL_WIDTH_PX))
                .h_full()
                .flex_none()
                .bg(c(t.sidebar))
                .border_r_1()
                .border_color(c(t.line))
                .py_3()
                .flex()
                .flex_col()
                .items_center()
                .justify_between()
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .items_center()
                        .gap_1p5()
                        .child(
                            div()
                                .id("rail-expand")
                                .w(px(38.0))
                                .h(px(36.0))
                                .rounded(px(8.0))
                                .hover(|s| s.bg(hover_bg(t)))
                                .flex()
                                .items_center()
                                .justify_center()
                                .cursor_pointer()
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.state.sidebar_collapsed_manual = false;
                                    this.state.sidebar_pinned = true;
                                    cx.notify();
                                }))
                                .child(icon(Icon::Spark, 18.0, t.accent)),
                        )
                        .child(
                            div()
                                .id("rail-new-chat")
                                .w(px(38.0))
                                .h(px(36.0))
                                .rounded(px(8.0))
                                .hover(|s| s.bg(hover_bg(t)))
                                .flex()
                                .items_center()
                                .justify_center()
                                .cursor_pointer()
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.start_new_chat(window, cx);
                                }))
                                .child(icon(Icon::Plus, 17.0, t.text_2)),
                        )
                        .child(rail_btn(
                            "rail-work",
                            Icon::Briefcase,
                            self.state.active_section == NavSection::Work,
                            attn > 0,
                            Some(NavSection::Work),
                        ))
                        .child(rail_btn(
                            "rail-library",
                            Icon::BookOpen,
                            self.state.active_section == NavSection::Library,
                            false,
                            Some(NavSection::Library),
                        ))
                        .child(rail_btn(
                            "rail-personal",
                            Icon::User,
                            self.state.active_section == NavSection::Personal,
                            false,
                            Some(NavSection::Personal),
                        ))
                        .child(rail_btn(
                            "rail-places",
                            Icon::Compass,
                            self.state.active_section == NavSection::Places,
                            false,
                            Some(NavSection::Places),
                        )),
                )
                .child(
                    div()
                        .id("rail-account")
                        .relative()
                        .w(px(34.0))
                        .h(px(34.0))
                        .rounded_full()
                        .bg(c(t.surface_2))
                        .hover(|s| s.bg(hover_bg(t)))
                        .flex()
                        .items_center()
                        .justify_center()
                        .text_size(px(12.5))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(c(t.text))
                        .cursor_pointer()
                        .on_click(cx.listener(|this, _, _, cx| {
                            let next = !this.state.account_menu_open;
                            this.state.close_all_popovers();
                            this.state.account_menu_open = next;
                            cx.notify();
                        }))
                        .child(operator_initial)
                        .child(
                            div()
                                .absolute()
                                .bottom(px(0.0))
                                .right(px(0.0))
                                .p(px(1.5))
                                .rounded_full()
                                .bg(c(t.sidebar))
                                .child(status_dot(conn_dot_color, 7.5)),
                        ),
                );
        }

        // Expanded 260px sidebar matching WebUI proportions & calm typography
        let nav_item = |id: &'static str,
                        ic: Icon,
                        label: &'static str,
                        active: bool,
                        trailing: Option<Div>,
                        section: NavSection| {
            div()
                .id(id)
                .px_2p5()
                .py(px(dm.nav_py))
                .rounded(px(8.0))
                .bg(c(if active { t.surface_2 } else { t.sidebar }))
                .hover(|s| s.bg(if active { c(t.surface_2) } else { hover_bg(t) }))
                .flex()
                .items_center()
                .justify_between()
                .cursor_pointer()
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.state.close_all_popovers();
                    this.state.active_section = section;
                    let drawer_input_alive = match this.active_input {
                        ActiveInput::Terminal => this.state.right_panel == RightPanel::Terminal,
                        ActiveInput::FleetSteer => this.state.right_panel == RightPanel::Fleet,
                        ActiveInput::DiffComment => this.state.right_panel == RightPanel::Diff,
                        _ => false,
                    };
                    if !drawer_input_alive {
                        this.active_input = ActiveInput::Composer;
                    }
                    this.clear_hidden_rename_if_needed();
                    if section != NavSection::Chat {
                        let _ = this.cmd_tx.send(DaemonCommand::RefreshExtended);
                    }
                    cx.notify();
                }))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_2p5()
                        .child(icon(ic, 16.0, if active { t.text } else { t.text_3 }))
                        .child(
                            div()
                                .text_size(px(14.0))
                                .font_weight(if active {
                                    FontWeight::MEDIUM
                                } else {
                                    FontWeight::NORMAL
                                })
                                .text_color(c(if active { t.text } else { t.text_2 }))
                                .child(label),
                        ),
                )
                .children(trailing)
        };

        let work_badge = if attn > 0 {
            Some(
                div()
                    .px_2()
                    .py(px(1.5))
                    .rounded_full()
                    .bg(c(t.warn_soft))
                    .flex()
                    .items_center()
                    .gap_1()
                    .text_size(px(11.5))
                    .font_weight(FontWeight::MEDIUM)
                    .child(status_dot(t.warn, 5.5))
                    .child(div().text_color(c(t.warn)).child(format!("{attn}"))),
            )
        } else {
            None
        };

        let is_draft_chat =
            self.state.active_section == NavSection::Chat && self.state.active_session_id.is_none();

        // Recent chats list (clean, quiet, rename & confirm-delete on any session)
        let mut recent_list = div().flex().flex_col().gap(px(2.0));
        if self.state.sessions.is_empty() {
            recent_list = recent_list.child(
                div()
                    .px_2p5()
                    .py_2()
                    .text_size(px(13.0))
                    .text_color(c(t.text_3))
                    .child("No chats yet"),
            );
        } else {
            for (idx, sess) in self.state.sessions.iter().take(30).enumerate() {
                let is_active = self.state.active_section == NavSection::Chat
                    && self.state.active_session_id.as_deref() == Some(sess.id.as_str());
                let is_renaming =
                    self.state.renaming_session_id.as_deref() == Some(sess.id.as_str());
                let title = sess
                    .title
                    .clone()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "Untitled chat".to_string());
                let sid_open = sess.id.clone();
                let sid_rename = sess.id.clone();
                let title_for_rename = title.clone();
                let sid_delete = sess.id.clone();
                let title_for_delete = title.clone();

                if is_renaming {
                    let (rename_text, _) = self.rename_buf.display_with_caret(
                        "Chat title…",
                        self.active_input == ActiveInput::RenameSession,
                    );
                    recent_list = recent_list.child(
                        div()
                            .id(("sess-rename-box", idx))
                            .px_2p5()
                            .py(px(dm.nav_py))
                            .rounded(px(8.0))
                            .bg(c(t.code))
                            .border_1()
                            .border_color(c(t.accent))
                            .flex()
                            .items_center()
                            .text_size(px(13.5))
                            .text_color(c(t.text))
                            .cursor_text()
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.active_input = ActiveInput::RenameSession;
                                window.focus(&this.focus_handle, cx);
                                cx.notify();
                            }))
                            .child(rename_text),
                    );
                } else {
                    recent_list = recent_list.child(
                        div()
                            .id(("sess-row", idx))
                            .px_2p5()
                            .py(px(dm.nav_py))
                            .rounded(px(8.0))
                            .bg(c(if is_active { t.surface_2 } else { t.sidebar }))
                            .hover(|s| s.bg(if is_active { c(t.surface_2) } else { hover_bg(t) }))
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap_1()
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.state.close_all_popovers();
                                this.state.active_section = NavSection::Chat;
                                this.state.pending_rewind_plan = None;
                                this.state.renaming_session_id = None;
                                this.active_input = ActiveInput::Composer;
                                let _ = this.cmd_tx.send(DaemonCommand::SelectSession {
                                    session_id: sid_open.clone(),
                                });
                                cx.notify();
                            }))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w(px(0.0))
                                    .overflow_hidden()
                                    .whitespace_nowrap()
                                    .text_size(px(13.5))
                                    .font_weight(if is_active {
                                        FontWeight::MEDIUM
                                    } else {
                                        FontWeight::NORMAL
                                    })
                                    .text_color(c(if is_active { t.text } else { t.text_2 }))
                                    .child(truncate_chars(&title, 24)),
                            )
                            .child(
                                div()
                                    .flex_none()
                                    .flex()
                                    .items_center()
                                    .gap(px(2.0))
                                    .opacity(if is_active { 1.0 } else { 0.45 })
                                    .child(
                                        div()
                                            .id(("rename-sess", idx))
                                            .w(px(22.0))
                                            .h(px(22.0))
                                            .rounded(px(5.0))
                                            .hover(|s| s.bg(c(t.surface)))
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .cursor_pointer()
                                            .on_click(cx.listener(move |this, _, window, cx| {
                                                cx.stop_propagation();
                                                this.state.renaming_session_id =
                                                    Some(sid_rename.clone());
                                                this.rename_buf.set(title_for_rename.clone());
                                                this.active_input = ActiveInput::RenameSession;
                                                window.focus(&this.focus_handle, cx);
                                                cx.notify();
                                            }))
                                            .child(icon(Icon::Pencil, 12.5, t.text_3)),
                                    )
                                    .child(
                                        div()
                                            .id(("delete-sess", idx))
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
                                                this.state.close_all_popovers();
                                                this.state.pending_confirm =
                                                    Some(ConfirmAction::DeleteSession {
                                                        id: sid_delete.clone(),
                                                        title: title_for_delete.clone(),
                                                    });
                                                cx.notify();
                                            }))
                                            .child(icon(Icon::Trash, 12.5, t.text_3)),
                                    ),
                            ),
                    );
                }
            }
        }

        div()
            .w(px(layout::SIDEBAR_WIDTH_PX))
            .h_full()
            .flex_none()
            .bg(c(t.sidebar))
            .border_r_1()
            .border_color(c(t.line))
            .flex()
            .flex_col()
            .justify_between()
            .child(
                div()
                    .flex_1()
                    .min_h(px(0.0))
                    .p_3()
                    .pb_2()
                    .flex()
                    .flex_col()
                    .gap_2p5()
                    // Brand row: Spark SVG + GoodVibes + quiet Pin & Collapse icon buttons
                    .child(
                        div()
                            .h(px(34.0))
                            .px_1p5()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap_2()
                                    .child(icon(Icon::Spark, 18.0, t.accent))
                                    .child(
                                        div()
                                            .text_size(px(15.0))
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(c(t.text))
                                            .child("GoodVibes"),
                                    ),
                            )
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(2.0))
                                    .child(
                                        div()
                                            .id("sidebar-pin-btn")
                                            .w(px(28.0))
                                            .h(px(28.0))
                                            .rounded(px(6.0))
                                            .bg(c(if self.state.sidebar_pinned {
                                                t.surface_2
                                            } else {
                                                t.sidebar
                                            }))
                                            .hover(|s| s.bg(hover_bg(t)))
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .cursor_pointer()
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.state.sidebar_pinned =
                                                    !this.state.sidebar_pinned;
                                                this.clear_hidden_rename_if_needed();
                                                cx.notify();
                                            }))
                                            .child(icon(
                                                Icon::Pin,
                                                14.5,
                                                if self.state.sidebar_pinned {
                                                    t.text
                                                } else {
                                                    t.text_3
                                                },
                                            )),
                                    )
                                    .child(
                                        div()
                                            .id("sidebar-collapse-btn")
                                            .w(px(28.0))
                                            .h(px(28.0))
                                            .rounded(px(6.0))
                                            .hover(|s| s.bg(hover_bg(t)))
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .cursor_pointer()
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.state.sidebar_collapsed_manual = true;
                                                this.clear_hidden_rename_if_needed();
                                                cx.notify();
                                            }))
                                            .child(icon(Icon::PanelLeft, 15.0, t.text_3)),
                                    ),
                            ),
                    )
                    // Primary actions: New chat, Search, Work, Library, Personal, Places
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(2.0))
                            .child(
                                div()
                                    .id("nav-new-chat")
                                    .px_2p5()
                                    .py(px(dm.nav_py))
                                    .rounded(px(8.0))
                                    .bg(c(if is_draft_chat {
                                        t.surface_2
                                    } else {
                                        t.sidebar
                                    }))
                                    .hover(|s| {
                                        s.bg(if is_draft_chat {
                                            c(t.surface_2)
                                        } else {
                                            hover_bg(t)
                                        })
                                    })
                                    .flex()
                                    .items_center()
                                    .gap_2p5()
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.start_new_chat(window, cx);
                                    }))
                                    .child(icon(
                                        Icon::Plus,
                                        16.0,
                                        if is_draft_chat { t.text } else { t.text_2 },
                                    ))
                                    .child(
                                        div()
                                            .text_size(px(14.0))
                                            .font_weight(if is_draft_chat {
                                                FontWeight::MEDIUM
                                            } else {
                                                FontWeight::NORMAL
                                            })
                                            .text_color(c(t.text))
                                            .child("New chat"),
                                    ),
                            )
                            .child(
                                div()
                                    .id("nav-search")
                                    .px_2p5()
                                    .py(px(dm.nav_py))
                                    .rounded(px(8.0))
                                    .hover(|s| s.bg(hover_bg(t)))
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.open_command_palette(window, cx);
                                    }))
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .gap_2p5()
                                            .child(icon(Icon::Search, 15.5, t.text_3))
                                            .child(
                                                div()
                                                    .text_size(px(14.0))
                                                    .text_color(c(t.text_2))
                                                    .child("Search"),
                                            ),
                                    )
                                    .child(kbd_chip("Ctrl K", t)),
                            )
                            .child(nav_item(
                                "nav-work",
                                Icon::Briefcase,
                                "Work",
                                self.state.active_section == NavSection::Work,
                                work_badge,
                                NavSection::Work,
                            ))
                            .child(nav_item(
                                "nav-library",
                                Icon::BookOpen,
                                "Library",
                                self.state.active_section == NavSection::Library,
                                None,
                                NavSection::Library,
                            ))
                            .child(nav_item(
                                "nav-personal",
                                Icon::User,
                                "Personal",
                                self.state.active_section == NavSection::Personal,
                                None,
                                NavSection::Personal,
                            ))
                            .child(nav_item(
                                "nav-places",
                                Icon::Compass,
                                "Places",
                                self.state.active_section == NavSection::Places,
                                None,
                                NavSection::Places,
                            )),
                    )
                    // Recent chats section (clean, uncluttered — no noisy box)
                    .child(
                        div()
                            .flex_1()
                            .min_h(px(0.0))
                            .pt_2()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(
                                div()
                                    .px_2p5()
                                    .py_0p5()
                                    .text_size(px(11.5))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(c(t.text_3))
                                    .child("Recent"),
                            )
                            .child(
                                div()
                                    .id("sidebar-recent-scroll")
                                    .flex_1()
                                    .min_h(px(0.0))
                                    .overflow_y_scroll()
                                    .child(recent_list),
                            ),
                    ),
            )
            // Account footer wrapped cleanly with a full-width top hairline
            .child(
                div()
                    .p_2()
                    .border_t_1()
                    .border_color(c(t.line))
                    .child(
                        div()
                            .id("sidebar-account-btn")
                            .h(px(42.0))
                            .px_2()
                            .rounded(px(9.0))
                            .bg(c(if self.state.account_menu_open {
                                t.surface_2
                            } else {
                                t.sidebar
                            }))
                            .hover(|s| {
                                s.bg(if self.state.account_menu_open {
                                    c(t.surface_2)
                                } else {
                                    hover_bg(t)
                                })
                            })
                            .flex()
                            .items_center()
                            .justify_between()
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                let next = !this.state.account_menu_open;
                                this.state.close_all_popovers();
                                this.state.account_menu_open = next;
                                cx.notify();
                            }))
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap_2p5()
                                    .child(
                                        div()
                                            .relative()
                                            .w(px(28.0))
                                            .h(px(28.0))
                                            .rounded_full()
                                            .bg(c(t.surface_2))
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .text_size(px(12.0))
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(c(t.text))
                                            .child(operator_initial)
                                            .child(
                                                div()
                                                    .absolute()
                                                    .bottom(px(-1.0))
                                                    .right(px(-1.0))
                                                    .p(px(1.5))
                                                    .rounded_full()
                                                    .bg(c(t.sidebar))
                                                    .child(status_dot(conn_dot_color, 7.0)),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .text_size(px(13.5))
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(c(t.text))
                                            .child(truncate_chars(operator_name, 18)),
                                    ),
                            )
                            .child(icon(Icon::ChevronDown, 14.0, t.text_3)),
                    ),
            )
    }

    /// Calm 48px WebUI Header: click-to-rename title, subtle Chat-only project
    /// selector, borderless status pills with vector icons, and ghost drawer buttons.
    pub(crate) fn render_header(
        &self,
        t: ThemeTokens,
        main_w: f32,
        cx: &mut Context<Self>,
    ) -> Div {
        let compact = main_w < 780.0;
        let is_chat = self.state.active_section == NavSection::Chat;
        let title = match self.state.active_section {
            NavSection::Chat => self.state.active_chat_title(),
            other => other.label().to_string(),
        };
        let active_sid_for_rename = if is_chat {
            self.state.active_session_id.clone()
        } else {
            None
        };
        let title_for_rename = title.clone();
        let project_label = self
            .state
            .active_project
            .as_deref()
            .and_then(|p| p.rsplit('/').next())
            .filter(|s| !s.is_empty())
            .unwrap_or("Project");
        let attn = self.state.attention_count();
        let active_fleet = self.state.active_fleet_count();
        let (adds, dels) = self.state.total_diff_stats();
        let risky_perm = matches!(self.state.permission_mode.as_str(), "yolo" | "just-vibes");

        let mut left_group = div()
            .flex_1()
            .min_w(px(0.0))
            .overflow_hidden()
            .flex()
            .items_center()
            .gap_2();

        if let Some(sid) = active_sid_for_rename {
            if self.state.renaming_session_id.as_deref() == Some(sid.as_str()) {
                let (rtext, rph) = self.rename_buf.display_with_caret(
                    "Session title…",
                    self.active_input == ActiveInput::RenameSession,
                );
                left_group = left_group.child(
                    div()
                        .id("header-rename-box")
                        .min_w(px(140.0))
                        .max_w(px(280.0))
                        .px_2p5()
                        .py_1()
                        .rounded(px(7.0))
                        .bg(c(t.code))
                        .border_1()
                        .border_color(c(t.accent))
                        .overflow_hidden()
                        .whitespace_nowrap()
                        .text_size(px(13.5))
                        .text_color(c(if rph { t.text_3 } else { t.text }))
                        .cursor_text()
                        .on_click(cx.listener(|this, _, window, cx| {
                            cx.stop_propagation();
                            this.active_input = ActiveInput::RenameSession;
                            window.focus(&this.focus_handle, cx);
                            cx.notify();
                        }))
                        .child(rtext),
                );
            } else {
                left_group = left_group.child(
                    div()
                        .id("header-title-rename")
                        .min_w(px(0.0))
                        .px_2()
                        .py_1()
                        .rounded(px(7.0))
                        .hover(|s| s.bg(hover_bg(t)))
                        .flex()
                        .items_center()
                        .gap_1p5()
                        .cursor_pointer()
                        .on_click(cx.listener(move |this, _, window, cx| {
                            this.state.renaming_session_id = Some(sid.clone());
                            this.rename_buf.set(title_for_rename.clone());
                            this.active_input = ActiveInput::RenameSession;
                            window.focus(&this.focus_handle, cx);
                            cx.notify();
                        }))
                        .child(
                            div()
                                .min_w(px(0.0))
                                .overflow_hidden()
                                .whitespace_nowrap()
                                .text_size(px(14.5))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(c(t.text))
                                .child(truncate_chars(&title, if compact { 16 } else { 34 })),
                        )
                        .child(icon(Icon::Pencil, 12.0, t.text_3)),
                );
            }
        } else {
            left_group = left_group.child(
                div()
                    .min_w(px(0.0))
                    .overflow_hidden()
                    .whitespace_nowrap()
                    .text_size(px(14.5))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(c(t.text))
                    .child(truncate_chars(&title, if compact { 16 } else { 34 })),
            );
        }

        if is_chat {
            left_group = left_group.child(
                div()
                    .flex_none()
                    .flex()
                    .items_center()
                    .gap_1()
                    .when(!compact, |el| {
                        el.child(
                            div()
                                .text_size(px(12.5))
                                .text_color(c(t.text_3))
                                .child("in"),
                        )
                    })
                    .child(
                        div()
                            .id("header-project-picker")
                            .h(px(26.0))
                            .px_2()
                            .rounded(px(7.0))
                            .bg(c(if self.state.project_picker_open {
                                t.surface_2
                            } else {
                                t.canvas
                            }))
                            .hover(|s| s.bg(hover_bg(t)))
                            .flex()
                            .items_center()
                            .gap_1()
                            .whitespace_nowrap()
                            .text_size(px(13.0))
                            .text_color(c(t.text_2))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                let next = !this.state.project_picker_open;
                                this.state.close_all_popovers();
                                this.state.project_picker_open = next;
                                cx.notify();
                            }))
                            .child(icon(Icon::Folder, 13.5, t.text_3))
                            .child(truncate_chars(project_label, if compact { 12 } else { 22 }))
                            .child(icon(Icon::ChevronDown, 12.5, t.text_3)),
                    ),
            );
        }

        div()
            .h(px(layout::HEADER_HEIGHT_PX))
            .w_full()
            .flex_none()
            .overflow_hidden()
            .bg(c(t.canvas))
            .border_b_1()
            .border_color(c(t.line))
            .px_4()
            .flex()
            .items_center()
            .justify_between()
            .gap_3()
            .child(left_group)
            // Right: quiet borderless status pills + ghost drawer icon buttons
            .child(
                div()
                    .flex_none()
                    .flex()
                    .items_center()
                    .gap_1()
                    .child(
                        div()
                            .id("header-perm-chip")
                            .h(px(26.0))
                            .px_2p5()
                            .rounded_full()
                            .bg(c(if risky_perm {
                                t.warn_soft
                            } else if self.state.perm_picker_open {
                                t.surface_2
                            } else {
                                t.surface
                            }))
                            .hover(|s| s.bg(hover_bg(t)))
                            .flex()
                            .items_center()
                            .gap_1p5()
                            .whitespace_nowrap()
                            .text_size(px(12.5))
                            .text_color(c(if risky_perm { t.warn } else { t.text_2 }))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                let next = !this.state.perm_picker_open;
                                this.state.close_all_popovers();
                                this.state.perm_picker_open = next;
                                cx.notify();
                            }))
                            .child(icon(
                                if risky_perm {
                                    Icon::ShieldAlert
                                } else {
                                    Icon::ShieldCheck
                                },
                                13.5,
                                if risky_perm { t.warn } else { t.text_3 },
                            ))
                            .child(self.state.permission_mode_label()),
                    )
                    .when(attn > 0, |el| {
                        el.child(
                            div()
                                .id("header-asking-pill")
                                .h(px(26.0))
                                .px_2p5()
                                .rounded_full()
                                .bg(c(t.warn_soft))
                                .hover(|s| s.bg(c(t.surface_2)))
                                .flex()
                                .items_center()
                                .gap_1p5()
                                .whitespace_nowrap()
                                .text_size(px(12.5))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(c(t.warn))
                                .cursor_pointer()
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.state.close_all_popovers();
                                    this.toggle_panel(RightPanel::Approvals, cx);
                                }))
                                .child(status_dot(t.warn, 6.0))
                                .child(if compact {
                                    format!("{attn}")
                                } else {
                                    format!("Asking you · {attn}")
                                }),
                        )
                    })
                    .child(div().w(px(1.0)).h(px(16.0)).mx_1().bg(c(t.line)))
                    .child(
                        div()
                            .id("header-toggle-fleet")
                            .h(px(30.0))
                            .px_2()
                            .rounded(px(7.0))
                            .bg(c(if self.state.right_panel == RightPanel::Fleet {
                                t.surface_2
                            } else {
                                t.canvas
                            }))
                            .hover(|s| s.bg(hover_bg(t)))
                            .flex()
                            .items_center()
                            .gap_1p5()
                            .whitespace_nowrap()
                            .text_size(px(12.5))
                            .text_color(c(if self.state.right_panel == RightPanel::Fleet {
                                t.text
                            } else {
                                t.text_2
                            }))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.state.close_all_popovers();
                                this.toggle_panel(RightPanel::Fleet, cx);
                            }))
                            .child(icon(
                                Icon::Layers,
                                14.5,
                                if self.state.right_panel == RightPanel::Fleet {
                                    t.accent
                                } else {
                                    t.text_3
                                },
                            ))
                            .when(!compact || active_fleet > 0, |el| {
                                el.child(if active_fleet > 0 {
                                    format!("Fleet · {active_fleet}")
                                } else {
                                    "Fleet".into()
                                })
                            }),
                    )
                    .child(
                        div()
                            .id("header-toggle-diff")
                            .h(px(30.0))
                            .px_2()
                            .rounded(px(7.0))
                            .bg(c(if self.state.right_panel == RightPanel::Diff {
                                t.surface_2
                            } else {
                                t.canvas
                            }))
                            .hover(|s| s.bg(hover_bg(t)))
                            .flex()
                            .items_center()
                            .gap_1p5()
                            .whitespace_nowrap()
                            .text_size(px(12.5))
                            .text_color(c(if self.state.right_panel == RightPanel::Diff {
                                t.text
                            } else {
                                t.text_2
                            }))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.state.close_all_popovers();
                                this.toggle_panel(RightPanel::Diff, cx);
                            }))
                            .child(icon(
                                Icon::GitDiff,
                                14.5,
                                if self.state.right_panel == RightPanel::Diff {
                                    t.accent
                                } else {
                                    t.text_3
                                },
                            ))
                            .when(!compact && (adds > 0 || dels > 0), |el| {
                                el.child(
                                    div()
                                        .font_family("monospace")
                                        .text_size(px(11.5))
                                        .text_color(c(t.ok))
                                        .child(format!("+{adds}")),
                                )
                                .child(
                                    div()
                                        .font_family("monospace")
                                        .text_size(px(11.5))
                                        .text_color(c(t.bad))
                                        .child(format!("-{dels}")),
                                )
                            })
                            .when(!compact && adds == 0 && dels == 0, |el| el.child("Diff")),
                    )
                    .child(
                        div()
                            .id("header-toggle-term")
                            .w(px(30.0))
                            .h(px(30.0))
                            .rounded(px(7.0))
                            .bg(c(if self.state.right_panel == RightPanel::Terminal {
                                t.surface_2
                            } else {
                                t.canvas
                            }))
                            .hover(|s| s.bg(hover_bg(t)))
                            .flex()
                            .items_center()
                            .justify_center()
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.state.close_all_popovers();
                                this.toggle_panel(RightPanel::Terminal, cx);
                            }))
                            .child(icon(
                                Icon::Terminal,
                                15.0,
                                if self.state.right_panel == RightPanel::Terminal {
                                    t.accent
                                } else {
                                    t.text_2
                                },
                            )),
                    )
                    .when(!compact, |el| {
                        el.child(
                            div()
                                .id("header-search-btn")
                                .w(px(30.0))
                                .h(px(30.0))
                                .rounded(px(7.0))
                                .hover(|s| s.bg(hover_bg(t)))
                                .flex()
                                .items_center()
                                .justify_center()
                                .cursor_pointer()
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.open_command_palette(window, cx);
                                }))
                                .child(icon(Icon::Search, 15.0, t.text_2)),
                        )
                    })
                    .child(
                        div()
                            .id("header-refresh-btn")
                            .w(px(30.0))
                            .h(px(30.0))
                            .rounded(px(7.0))
                            .hover(|s| s.bg(hover_bg(t)))
                            .flex()
                            .items_center()
                            .justify_center()
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, _| {
                                let _ = this.cmd_tx.send(DaemonCommand::RefreshAll {
                                    active_project: this.state.active_project.clone(),
                                    active_session_id: this.state.active_session_id.clone(),
                                });
                            }))
                            .child(icon(Icon::Refresh, 14.5, t.text_2)),
                    ),
            )
    }

    /// Floating popover overlay layer with click-outside dismissal and
    /// drawer-aware anchored positioning.
    pub(crate) fn render_popovers(
        &self,
        t: ThemeTokens,
        viewport_w: f32,
        viewport_h: f32,
        sidebar_w: f32,
        cx: &mut Context<Self>,
    ) -> Option<Div> {
        if !self.state.has_any_popover() {
            return None;
        }

        let drawer_w = self.state.right_panel.width_px();
        let main_w = (viewport_w - sidebar_w - drawer_w).max(320.0);
        // Compute centered composer column bounds inside the main pane so composer
        // popovers anchor directly above the composer controls instead of window edges.
        let composer_col_w = main_w.min(layout::READING_COLUMN_MAX_WIDTH_PX);
        let composer_left = sidebar_w + ((main_w - composer_col_w) * 0.5).max(16.0);
        let composer_right_from_viewport =
            (viewport_w - (composer_left + composer_col_w)).max(drawer_w + 16.0);

        let mut layer = div().absolute().inset_0().child(
            div()
                .id("popover-dismiss-backdrop")
                .absolute()
                .inset_0()
                .occlude()
                .on_click(cx.listener(|this, _, _, cx| {
                    cx.stop_propagation();
                    this.state.close_all_popovers();
                    if matches!(this.active_input, ActiveInput::ModelSearch) {
                        this.active_input = ActiveInput::Composer;
                    }
                    cx.notify();
                })),
        );

        if self.state.project_picker_open {
            layer =
                layer.child(self.render_project_popover(t, viewport_w, viewport_h, sidebar_w, cx));
        }
        if self.state.perm_picker_open {
            layer = layer.child(self.render_perm_popover(t, viewport_w, drawer_w, cx));
        }
        if self.state.harness_picker_open {
            layer = layer.child(self.render_harness_popover(
                t,
                viewport_w,
                viewport_h,
                composer_right_from_viewport,
                cx,
            ));
        }
        if self.state.model_picker_open {
            layer = layer.child(self.render_model_popover(
                t,
                viewport_w,
                viewport_h,
                composer_right_from_viewport,
                cx,
            ));
        }
        if self.state.composer_plus_open {
            layer = layer.child(self.render_composer_plus_popover(
                t,
                viewport_w,
                composer_left,
                cx,
            ));
        }
        if self.state.account_menu_open {
            layer = layer.child(self.render_account_popover(t, cx));
        }

        Some(layer)
    }

    /// Top-most destructive action confirmation modal (renders above Settings & drawers).
    pub(crate) fn render_confirm_modal(
        &self,
        t: ThemeTokens,
        viewport_w: f32,
        cx: &mut Context<Self>,
    ) -> Option<Div> {
        let action = self.state.pending_confirm.clone()?;
        let (heading, body, confirm_label) = match &action {
            ConfirmAction::DeleteSession { title, .. } => (
                "Delete chat?",
                format!(
                    "Permanently delete \"{}\" and its conversation history? This cannot be undone.",
                    truncate_chars(title, 48)
                ),
                "Delete chat",
            ),
            ConfirmAction::DeleteMemory { .. } => (
                "Delete memory?",
                "Permanently delete this memory record from the spine? This cannot be undone."
                    .to_string(),
                "Delete memory",
            ),
            ConfirmAction::DeleteCredential { key } => (
                "Delete stored secret?",
                format!("Remove secret key \"{key}\" from the daemon secret store?"),
                "Delete secret",
            ),
            ConfirmAction::RestoreMemorySnapshot { snapshot } => (
                "Restore memory snapshot?",
                format!("Replace the current memory spine with snapshot \"{snapshot}\"?"),
                "Restore snapshot",
            ),
            ConfirmAction::DeletePrincipal { name, .. } => (
                "Remove principal?",
                format!("Revoke access for principal \"{name}\"?"),
                "Remove principal",
            ),
            ConfirmAction::DeleteAutomationJob { name, .. } => (
                "Delete automation job?",
                format!("Permanently delete automation job \"{name}\"?"),
                "Delete job",
            ),
            ConfirmAction::RestartDaemonService => (
                "Restart daemon?",
                "Restart goodvibes-daemon now? Active turns and streams will briefly reconnect."
                    .to_string(),
                "Restart daemon",
            ),
            ConfirmAction::DeletePermissionRule { label, .. } => (
                "Revoke permission rule?",
                format!(
                    "Remove durable rule \"{}\"? Future actions will ask again.",
                    truncate_chars(label, 52)
                ),
                "Revoke rule",
            ),
            ConfirmAction::DeleteCalendarEvent { title, .. } => (
                "Delete calendar event?",
                format!("Permanently delete event \"{}\"?", truncate_chars(title, 48)),
                "Delete event",
            ),
            ConfirmAction::DeleteEmail { subject, .. } => (
                "Delete email?",
                format!("Delete \"{}\" from your mailbox?", truncate_chars(subject, 48)),
                "Delete email",
            ),
            ConfirmAction::RemoveOccasion { title, .. } => (
                "Remove occasion?",
                format!("Stop tracking \"{}\"?", truncate_chars(title, 48)),
                "Remove occasion",
            ),
            ConfirmAction::RemoveMcpServer { name } => (
                "Remove MCP server?",
                format!("Remove MCP server \"{name}\" from configuration and disconnect it?"),
                "Remove server",
            ),
            ConfirmAction::DiscardWorktree { path, .. } => (
                "Discard worktree?",
                format!(
                    "Preserve uncommitted work on its branch and remove worktree directory \"{path}\"?"
                ),
                "Discard worktree",
            ),
            ConfirmAction::DeletePairingToken { name, .. } => (
                "Delete pairing token?",
                format!(
                    "Revoke pairing token \"{name}\"? Paired devices using it will be disconnected."
                ),
                "Delete token",
            ),
            ConfirmAction::RevokeRelayCode { id } => (
                "Revoke relay code?",
                format!("Invalidate relay code \"{id}\"?"),
                "Revoke code",
            ),
            ConfirmAction::DeleteCiWatch { repo, .. } => (
                "Delete CI watch?",
                format!("Stop watching CI checks for \"{}\"?", truncate_chars(repo, 48)),
                "Delete watch",
            ),
        };

        let modal_w = (viewport_w - 40.0).clamp(320.0, 440.0);
        let left_x = ((viewport_w - modal_w) * 0.5).max(20.0);
        Some(
            div()
                .absolute()
                .inset_0()
                .child(
                    div()
                        .id("confirm-modal-scrim")
                        .absolute()
                        .inset_0()
                        .occlude()
                        .bg(c(t.scrim))
                        .on_click(cx.listener(|this, _, _, cx| {
                            cx.stop_propagation();
                            this.state.pending_confirm = None;
                            cx.notify();
                        })),
                )
                .child(
                    div()
                        .id("confirm-delete-modal")
                        .absolute()
                        .top(px(160.0))
                        .left(px(left_x))
                        .w(px(modal_w))
                        .p_5()
                        .rounded(px(14.0))
                        .bg(c(t.glass_solid))
                        .border_1()
                        .border_color(c(t.line_strong))
                        .shadow(modal_shadow())
                        .occlude()
                        .flex()
                        .flex_col()
                        .gap_3()
                        .on_click(cx.listener(|_, _, _, cx| {
                            cx.stop_propagation();
                        }))
                        .child(
                            div()
                                .text_size(px(16.0))
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(c(t.text))
                                .child(heading),
                        )
                        .child(
                            div()
                                .text_size(px(13.5))
                                .line_height(px(20.0))
                                .text_color(c(t.text_2))
                                .child(body),
                        )
                        .child(
                            div()
                                .pt_2()
                                .flex()
                                .items_center()
                                .justify_end()
                                .gap_2()
                                .child(
                                    div()
                                        .id("confirm-delete-cancel")
                                        .px_3()
                                        .py_1p5()
                                        .rounded(px(8.0))
                                        .bg(c(t.surface_2))
                                        .hover(|s| s.bg(hover_bg(t)))
                                        .text_size(px(13.0))
                                        .text_color(c(t.text))
                                        .cursor_pointer()
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            cx.stop_propagation();
                                            this.state.pending_confirm = None;
                                            cx.notify();
                                        }))
                                        .child("Cancel"),
                                )
                                .child(
                                    div()
                                        .id("confirm-delete-ok")
                                        .px_3()
                                        .py_1p5()
                                        .rounded(px(8.0))
                                        .bg(c(t.bad_soft))
                                        .border_1()
                                        .border_color(c(t.bad))
                                        .hover(|s| s.opacity(0.82))
                                        .text_size(px(13.0))
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(c(t.bad))
                                        .cursor_pointer()
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            cx.stop_propagation();
                                            this.state.pending_confirm = None;
                                            this.dispatch_confirmed_action(action.clone());
                                            cx.notify();
                                        }))
                                        .child(confirm_label),
                                ),
                        ),
                ),
        )
    }

    fn render_project_popover(
        &self,
        t: ThemeTokens,
        viewport_w: f32,
        viewport_h: f32,
        sidebar_w: f32,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let mut rows = div().flex().flex_col().gap(px(2.0));
        for (idx, p) in self.state.projects.iter().enumerate() {
            let label = p
                .name
                .clone()
                .or_else(|| p.path.rsplit('/').next().map(str::to_string))
                .unwrap_or_else(|| p.path.clone());
            let active = self.state.active_project.as_deref() == Some(p.path.as_str());
            let path = p.path.clone();
            rows = rows.child(
                div()
                    .id(("pop-proj", idx))
                    .px_3()
                    .py_2()
                    .rounded(px(8.0))
                    .bg(c(if active { t.surface_2 } else { t.glass_solid }))
                    .hover(|s| s.bg(hover_bg(t)))
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.state.close_all_popovers();
                        this.switch_active_project(path.clone(), cx);
                    }))
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .flex()
                            .flex_col()
                            .gap(px(1.0))
                            .child(
                                div()
                                    .text_size(px(13.5))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(c(if active { t.text } else { t.text_2 }))
                                    .child(label),
                            )
                            .child(
                                div()
                                    .font_family("monospace")
                                    .text_size(px(11.5))
                                    .text_color(c(t.text_3))
                                    .child(truncate_chars(&p.path, 38)),
                            ),
                    )
                    .when(active, |el| el.child(icon(Icon::Check, 14.0, t.accent))),
            );
        }

        if !self.state.local_worktrees.is_empty() {
            rows = rows.child(
                div()
                    .px_3()
                    .pt_2()
                    .pb_1()
                    .text_size(px(11.5))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(c(t.text_3))
                    .child("Git Worktrees"),
            );
            for (idx, wt) in self.state.local_worktrees.iter().enumerate() {
                let branch = wt.branch.clone().unwrap_or_else(|| "detached".into());
                let active = self.state.active_project.as_deref() == Some(wt.path.as_str());
                let path = wt.path.clone();
                rows = rows.child(
                    div()
                        .id(("pop-wt", idx))
                        .px_3()
                        .py_1p5()
                        .rounded(px(8.0))
                        .bg(c(if active { t.surface_2 } else { t.glass_solid }))
                        .hover(|s| s.bg(hover_bg(t)))
                        .flex()
                        .items_center()
                        .justify_between()
                        .text_size(px(13.0))
                        .text_color(c(if active { t.accent } else { t.text_2 }))
                        .cursor_pointer()
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.state.close_all_popovers();
                            this.switch_active_project(path.clone(), cx);
                        }))
                        .child(branch)
                        .child(
                            div()
                                .font_family("monospace")
                                .text_size(px(11.5))
                                .text_color(c(t.text_3))
                                .child(wt.head.clone().unwrap_or_default()),
                        ),
                );
            }
        }

        if self.state.projects.is_empty() && self.state.local_worktrees.is_empty() {
            rows = rows.child(
                div()
                    .px_3()
                    .py_3()
                    .text_size(px(13.0))
                    .text_color(c(t.text_3))
                    .child("No projects reported by daemon yet."),
            );
        }

        let pop_w = (viewport_w - 32.0).clamp(260.0, 360.0);
        let left_x = (sidebar_w + 16.0).min((viewport_w - pop_w - 16.0).max(8.0));
        let max_h = (viewport_h - 110.0).clamp(180.0, 440.0);
        div()
            .id("project-popover-card")
            .absolute()
            .top(px(52.0))
            .left(px(left_x))
            .w(px(pop_w))
            .max_h(px(max_h))
            .overflow_y_scroll()
            .p_2()
            .rounded(px(14.0))
            .bg(c(t.glass_solid))
            .border_1()
            .border_color(c(t.line_strong))
            .shadow(popover_shadow())
            .occlude()
            .on_click(cx.listener(|_, _, _, cx| {
                cx.stop_propagation();
            }))
            .child(rows)
    }

    fn render_perm_popover(
        &self,
        t: ThemeTokens,
        viewport_w: f32,
        drawer_w: f32,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let modes = [
            ("ask-me", "Ask me", "Prompt before shell commands & risky writes"),
            ("jev-decides", "Jev decides", "Let the Jev decision model evaluate risk"),
            ("plan", "Plan", "Read-only planning and investigation"),
            (
                "just-vibes",
                "Just vibes",
                "Auto-approve workspace work, guard destructive ops",
            ),
            ("yolo", "YOLO", "Unattended execution without approval prompts"),
        ];
        let mut rows = div().flex().flex_col().gap(px(2.0));
        for (idx, (id, label, desc)) in modes.iter().enumerate() {
            let active = self.state.permission_mode == *id;
            let mode_str = (*id).to_string();
            rows = rows.child(
                div()
                    .id(("pop-perm", idx))
                    .px_3()
                    .py_2()
                    .rounded(px(8.0))
                    .bg(c(if active { t.surface_2 } else { t.glass_solid }))
                    .hover(|s| s.bg(hover_bg(t)))
                    .flex()
                    .flex_col()
                    .gap(px(2.0))
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.state.permission_mode = mode_str.clone();
                        this.state.close_all_popovers();
                        let _ = this
                            .cmd_tx
                            .send(DaemonCommand::SetPermissionMode(mode_str.clone()));
                        cx.notify();
                    }))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .text_size(px(13.5))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(c(if active { t.text } else { t.text_2 }))
                                    .child(*label),
                            )
                            .when(active, |el| el.child(icon(Icon::Check, 14.0, t.accent))),
                    )
                    .child(
                        div()
                            .text_size(px(12.0))
                            .text_color(c(t.text_3))
                            .child(*desc),
                    ),
            );
        }

        let pop_w = (viewport_w - 32.0).clamp(260.0, 320.0);
        // Anchor directly below the Permissions chip (to the left of drawer buttons)
        let right_x = (drawer_w + 190.0).min((viewport_w - pop_w - 16.0).max(16.0));
        div()
            .id("perm-popover-card")
            .absolute()
            .top(px(52.0))
            .right(px(right_x))
            .w(px(pop_w))
            .p_2()
            .rounded(px(14.0))
            .bg(c(t.glass_solid))
            .border_1()
            .border_color(c(t.line_strong))
            .shadow(popover_shadow())
            .occlude()
            .on_click(cx.listener(|_, _, _, cx| {
                cx.stop_propagation();
            }))
            .child(rows)
    }

    fn render_harness_popover(
        &self,
        t: ThemeTokens,
        viewport_w: f32,
        viewport_h: f32,
        right_anchor: f32,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let provider_rows = self.render_provider_harness_cards(t, "pop-prov-h", cx);

        let mut session_rows = div().flex().flex_col().gap(px(2.0));
        let effective_session_harness = if self.state.session_harness.is_paused() {
            HarnessSelectionId::Native
        } else {
            self.state.session_harness
        };
        for (idx, h) in self
            .state
            .harnesses
            .iter()
            .filter(|h| !h.id.is_paused())
            .enumerate()
        {
            let active = effective_session_harness == h.id;
            let hid = h.id;
            let available = h.available || hid == HarnessSelectionId::Native;
            let label = match hid {
                HarnessSelectionId::Native => "Auto (per-provider)",
                HarnessSelectionId::ClaudeCode => "Claude Code",
                HarnessSelectionId::Codex => "Codex",
                HarnessSelectionId::Antigravity => "Antigravity",
                HarnessSelectionId::Muse => "Muse Code",
                HarnessSelectionId::OpenCode => "OpenCode",
                HarnessSelectionId::Acp => "ACP",
            };
            session_rows = session_rows.child(
                div()
                    .id(("pop-sess-h", idx))
                    .flex()
                    .items_center()
                    .justify_between()
                    .px_2p5()
                    .py_1p5()
                    .rounded(px(8.0))
                    .bg(c(if active { t.surface_2 } else { t.glass_solid }))
                    .when(available, |row| {
                        row.hover(|s| s.bg(hover_bg(t)))
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.state.close_all_popovers();
                                let _ = this.cmd_tx.send(DaemonCommand::SelectSessionHarness {
                                    session_id: this.state.active_session_id.clone(),
                                    harness: hid,
                                });
                                cx.notify();
                            }))
                    })
                    .when(!available, |row| row.opacity(0.45))
                    .child(
                        div()
                            .text_size(px(13.0))
                            .font_weight(if active {
                                FontWeight::MEDIUM
                            } else {
                                FontWeight::NORMAL
                            })
                            .text_color(c(if active { t.text } else { t.text_2 }))
                            .child(label),
                    )
                    .child(if active {
                        div().child(icon(Icon::Check, 13.5, t.accent))
                    } else if !available {
                        div()
                            .text_size(px(11.5))
                            .text_color(c(t.text_3))
                            .child("Not installed")
                    } else {
                        div()
                    }),
            );
        }

        let pop_w = (viewport_w - 32.0).clamp(340.0, 410.0);
        let max_h = (viewport_h - 110.0).clamp(260.0, 560.0);
        let right_x = right_anchor.min((viewport_w - pop_w - 16.0).max(16.0));
        div()
            .id("harness-popover-card")
            .absolute()
            .bottom(px(94.0))
            .right(px(right_x))
            .w(px(pop_w))
            .max_h(px(max_h))
            .overflow_y_scroll()
            .p_3()
            .rounded(px(14.0))
            .bg(c(t.glass_solid))
            .border_1()
            .border_color(c(t.line_strong))
            .shadow(popover_shadow())
            .occlude()
            .flex()
            .flex_col()
            .gap_3()
            .on_click(cx.listener(|_, _, _, cx| {
                cx.stop_propagation();
            }))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_1p5()
                    .child(
                        div()
                            .text_size(px(13.5))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(c(t.text))
                            .child("Provider Harnesses"),
                    )
                    .child(
                        div()
                            .text_size(px(12.0))
                            .text_color(c(t.text_3))
                            .child(
                                "Default is GoodVibes Native. Route each provider to its own subscription harness.",
                            ),
                    )
                    .child(provider_rows),
            )
            .child(
                div()
                    .pt_2p5()
                    .border_t_1()
                    .border_color(c(t.line))
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(
                        div()
                            .text_size(px(12.5))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(c(t.text_2))
                            .child("This Session"),
                    )
                    .child(session_rows),
            )
    }

    fn render_model_popover(
        &self,
        t: ThemeTokens,
        viewport_w: f32,
        viewport_h: f32,
        right_anchor: f32,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let (search_text, is_ph) = self.model_search_buf.display_with_caret(
            "Search models (sol, claude, gemini, muse)…",
            self.active_input == ActiveInput::ModelSearch,
        );
        let (ranked, total_matches) = self
            .state
            .filtered_and_ranked_models_with_total(&self.model_search_buf.value, 40);
        let current_key = self
            .state
            .current_model
            .clone()
            .unwrap_or_else(|| "Unset".into());

        // Provider quick-filter pills (including Meta AI)
        let mut provider_pills = div().flex().flex_wrap().gap_1();
        let filters: [(&str, Option<&str>); 6] = [
            ("All", None),
            ("OpenAI", Some("openai")),
            ("Anthropic", Some("anthropic")),
            ("Google", Some("google")),
            ("Meta", Some("meta")),
            ("Active", Some("configured")),
        ];
        for (idx, (label, val)) in filters.into_iter().enumerate() {
            let active = self.state.model_provider_filter.as_deref() == val;
            let val_owned = val.map(str::to_string);
            provider_pills = provider_pills.child(
                div()
                    .id(("model-prov-filter", idx))
                    .px_2()
                    .py(px(3.0))
                    .rounded_full()
                    .bg(c(if active { t.surface_2 } else { t.glass_solid }))
                    .hover(|s| s.bg(hover_bg(t)))
                    .text_size(px(12.0))
                    .font_weight(if active {
                        FontWeight::MEDIUM
                    } else {
                        FontWeight::NORMAL
                    })
                    .text_color(c(if active { t.text } else { t.text_3 }))
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        cx.stop_propagation();
                        this.state.model_provider_filter = val_owned.clone();
                        this.state.model_picker_selected_idx = 0;
                        cx.notify();
                    }))
                    .child(label),
            );
        }

        // Dynamic model-aware effort ladder in a calm recessed segmented track (NOT green status paint)
        let effort_levels = self.effort_ladder_for_current_model();
        let mut effort_segments = div()
            .flex_1()
            .flex()
            .items_center()
            .gap(px(2.0))
            .p(px(2.0))
            .rounded(px(8.0))
            .bg(c(t.surface_2));
        for (idx, eff) in effort_levels.iter().enumerate() {
            let active = self.state.current_model_effort.as_deref() == Some(eff.as_str());
            let eff_str = eff.clone();
            effort_segments = effort_segments.child(
                div()
                    .id(("model-effort", idx))
                    .flex_1()
                    .py_1()
                    .rounded(px(6.0))
                    .bg(c(if active { t.surface } else { t.surface_2 }))
                    .hover(|s| s.bg(if active { c(t.surface) } else { hover_bg(t) }))
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_size(px(12.0))
                    .font_weight(if active {
                        FontWeight::MEDIUM
                    } else {
                        FontWeight::NORMAL
                    })
                    .text_color(c(if active { t.text } else { t.text_3 }))
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        cx.stop_propagation();
                        this.state.current_model_effort = Some(eff_str.clone());
                        if let Some(key) = this.state.current_model.clone() {
                            let _ = this.cmd_tx.send(DaemonCommand::SelectSessionModel {
                                session_id: this.state.active_session_id.clone(),
                                registry_key: key,
                                effort: Some(eff_str.clone()),
                            });
                        }
                        cx.notify();
                    }))
                    .child(eff.clone()),
            );
        }
        let effort_row = div()
            .flex()
            .items_center()
            .gap_2()
            .child(
                div()
                    .text_size(px(12.0))
                    .text_color(c(t.text_3))
                    .child("Effort"),
            )
            .child(effort_segments);

        let mut rows = div().flex().flex_col().gap(px(2.0));
        for (idx, m) in ranked.iter().enumerate() {
            let qid = m.qualified_id();
            let qid_click = qid.clone();
            let label = m.label();
            let active = self.state.current_model.as_deref() == Some(qid.as_str());
            let highlighted = idx == self.state.model_picker_selected_idx;
            rows = rows.child(
                div()
                    .id(("pop-model", idx))
                    .px_2p5()
                    .py_2()
                    .rounded(px(8.0))
                    .border_l_2()
                    .border_color(c(if highlighted {
                        t.accent
                    } else {
                        t.glass_solid
                    }))
                    .bg(c(if active || highlighted {
                        t.surface_2
                    } else {
                        t.glass_solid
                    }))
                    .hover(|s| s.bg(hover_bg(t)))
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        cx.stop_propagation();
                        this.state.current_model = Some(qid_click.clone());
                        this.state.close_all_popovers();
                        this.active_input = ActiveInput::Composer;
                        let _ = this.cmd_tx.send(DaemonCommand::SelectSessionModel {
                            session_id: this.state.active_session_id.clone(),
                            registry_key: qid_click.clone(),
                            effort: this.state.current_model_effort.clone(),
                        });
                        cx.notify();
                    }))
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .flex()
                            .flex_col()
                            .gap(px(1.0))
                            .child(
                                div()
                                    .text_size(px(13.5))
                                    .font_weight(if active {
                                        FontWeight::MEDIUM
                                    } else {
                                        FontWeight::NORMAL
                                    })
                                    .text_color(c(if active { t.text } else { t.text_2 }))
                                    .child(truncate_chars(&label, 30)),
                            )
                            .child(
                                div()
                                    .font_family("monospace")
                                    .text_size(px(11.5))
                                    .text_color(c(t.text_3))
                                    .child(truncate_chars(&qid, 36)),
                            ),
                    )
                    .child(if active {
                        div().child(icon(Icon::Check, 14.0, t.accent))
                    } else {
                        div()
                            .flex_none()
                            .text_size(px(11.5))
                            .text_color(c(t.text_3))
                            .child(m.provider.clone())
                    }),
            );
        }
        if ranked.is_empty() {
            rows = rows.child(
                div()
                    .px_3()
                    .py_3()
                    .text_size(px(13.0))
                    .text_color(c(t.text_3))
                    .child("No matching models."),
            );
        }

        let pop_w = (viewport_w - 32.0).clamp(320.0, 420.0);
        let list_max_h = (viewport_h - 310.0).clamp(120.0, 280.0);
        let right_x = right_anchor.min((viewport_w - pop_w - 16.0).max(16.0));
        let make_default_key = self.state.current_model.clone();
        div()
            .id("model-popover-card")
            .absolute()
            .bottom(px(94.0))
            .right(px(right_x))
            .w(px(pop_w))
            .max_h(px((viewport_h - 108.0).max(220.0)))
            .p_3()
            .rounded(px(14.0))
            .bg(c(t.glass_solid))
            .border_1()
            .border_color(c(t.line_strong))
            .shadow(popover_shadow())
            .occlude()
            .flex()
            .flex_col()
            .gap_2()
            .on_click(cx.listener(|_, _, _, cx| {
                cx.stop_propagation();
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
                            .child(status_dot(t.ok, 6.5))
                            .child(
                                div()
                                    .font_family("monospace")
                                    .text_size(px(12.5))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(c(t.text))
                                    .child(truncate_chars(&current_key, 28)),
                            ),
                    )
                    .child(
                        div()
                            .id("pop-refresh-models")
                            .w(px(26.0))
                            .h(px(26.0))
                            .rounded(px(6.0))
                            .hover(|s| s.bg(hover_bg(t)))
                            .flex()
                            .items_center()
                            .justify_center()
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                cx.stop_propagation();
                                let _ = this.cmd_tx.send(DaemonCommand::RefreshModels);
                                cx.notify();
                            }))
                            .child(icon(Icon::Refresh, 13.5, t.text_3)),
                    ),
            )
            .child(
                div()
                    .id("model-search-input")
                    .px_2p5()
                    .py_1p5()
                    .rounded(px(8.0))
                    .bg(c(t.code))
                    .border_1()
                    .border_color(c(if self.active_input == ActiveInput::ModelSearch {
                        t.accent
                    } else {
                        t.line
                    }))
                    .flex()
                    .items_center()
                    .gap_2()
                    .text_size(px(13.0))
                    .text_color(c(if is_ph { t.text_3 } else { t.text }))
                    .cursor_text()
                    .on_click(cx.listener(|this, _, window, cx| {
                        cx.stop_propagation();
                        this.active_input = ActiveInput::ModelSearch;
                        window.focus(&this.focus_handle, cx);
                        cx.notify();
                    }))
                    .child(icon(Icon::Search, 13.5, t.text_3))
                    .child(search_text),
            )
            .child(provider_pills)
            .child(effort_row)
            .child(
                div()
                    .id("model-list-scroll")
                    .max_h(px(list_max_h))
                    .overflow_y_scroll()
                    .child(rows),
            )
            .child(
                div()
                    .pt_2()
                    .border_t_1()
                    .border_color(c(t.line))
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .text_size(px(11.5))
                    .text_color(c(t.text_3))
                    .child(if total_matches == self.state.models.len() {
                        format!("{} of {} models", ranked.len(), self.state.models.len())
                    } else {
                        format!("{} of {} matching", ranked.len(), total_matches)
                    })
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .when_some(make_default_key, |el, key| {
                                el.child(
                                    div()
                                        .id("model-make-default")
                                        .px_2()
                                        .py_0p5()
                                        .rounded(px(6.0))
                                        .hover(|s| s.bg(hover_bg(t)))
                                        .text_size(px(11.5))
                                        .text_color(c(t.accent))
                                        .cursor_pointer()
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            cx.stop_propagation();
                                            let _ = this.cmd_tx.send(DaemonCommand::SelectModel {
                                                registry_key: key.clone(),
                                                effort: this.state.current_model_effort.clone(),
                                            });
                                            this.state.status_notice =
                                                Some(format!("Set default model to {key}"));
                                            cx.notify();
                                        }))
                                        .child("Make default"),
                                )
                            })
                            .child(kbd_chip("↑↓ ↵", t)),
                    ),
            )
    }

    fn render_composer_plus_popover(
        &self,
        t: ThemeTokens,
        viewport_w: f32,
        composer_left: f32,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let mut rows = div().flex().flex_col().gap(px(2.0));
        let actions: [(&str, Icon, &str, &str); 6] = [
            (
                "plus-attach-clip",
                Icon::Paperclip,
                "Attach Clipboard as File",
                "Upload clipboard snippet as a session artifact",
            ),
            (
                "plus-pty-attach",
                Icon::Terminal,
                "Attach Terminal Tail",
                "Insert recent PTY output into prompt",
            ),
            (
                "plus-diff",
                Icon::GitDiff,
                "Inspect Git Diff",
                "Open Diff drawer",
            ),
            (
                "plus-term",
                Icon::Terminal,
                "Open Terminal",
                "Launch embedded PTY shell",
            ),
            (
                "plus-fleet",
                Icon::Layers,
                "Open Fleet Cockpit",
                "Monitor contracts & agent workers",
            ),
            (
                "plus-rewind",
                Icon::RotateCcw,
                "Preview Session Rewind",
                "Plan rollback of files or conversation",
            ),
        ];
        for (id, ic, title, desc) in actions {
            rows = rows.child(
                div()
                    .id(id)
                    .px_2p5()
                    .py_2()
                    .rounded(px(8.0))
                    .hover(|s| s.bg(hover_bg(t)))
                    .flex()
                    .items_center()
                    .gap_2p5()
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.state.close_all_popovers();
                        match id {
                            "plus-attach-clip" => {
                                if let Some(text) =
                                    cx.read_from_clipboard().and_then(|item| item.text())
                                    && !text.trim().is_empty()
                                {
                                    let name = format!(
                                        "clipboard-{}.txt",
                                        this.state.pending_attachments.len() + 1
                                    );
                                    let _ = this.cmd_tx.send(DaemonCommand::CreateAttachment {
                                        name,
                                        content: text,
                                    });
                                } else {
                                    this.state.status_notice =
                                        Some("Clipboard is empty — copy text or code first.".into());
                                }
                            }
                            "plus-diff" => this.toggle_panel(RightPanel::Diff, cx),
                            "plus-term" => this.toggle_panel(RightPanel::Terminal, cx),
                            "plus-pty-attach" => {
                                this.ensure_pty();
                                if let Some(pty) = &this.pty {
                                    let tail = pty.format_tail_for_agent(40);
                                    this.composer_buf.push_sanitized(&tail, true);
                                    this.active_input = ActiveInput::Composer;
                                }
                            }
                            "plus-fleet" => this.toggle_panel(RightPanel::Fleet, cx),
                            "plus-rewind" => {
                                if let Some(sid) = this.state.active_session_id.clone() {
                                    if this.state.right_panel != RightPanel::Diff {
                                        this.toggle_panel(RightPanel::Diff, cx);
                                    }
                                    let _ = this.cmd_tx.send(DaemonCommand::PreviewRewind {
                                        session_id: sid,
                                        scope: this.state.rewind_scope.clone(),
                                        turn_id: None,
                                    });
                                } else {
                                    this.state.status_notice = Some(
                                        "Open an active chat session to preview rewind.".into(),
                                    );
                                }
                            }
                            _ => {}
                        }
                        cx.notify();
                    }))
                    .child(icon(ic, 15.0, t.text_3))
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .flex()
                            .flex_col()
                            .child(
                                div()
                                    .text_size(px(13.0))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(c(t.text))
                                    .child(title),
                            )
                            .child(
                                div()
                                    .text_size(px(11.5))
                                    .text_color(c(t.text_3))
                                    .child(desc),
                            ),
                    ),
            );
        }

        let pop_w = (viewport_w - 32.0).clamp(260.0, 300.0);
        let left_x = composer_left.min((viewport_w - pop_w - 16.0).max(8.0));
        div()
            .id("composer-plus-card")
            .absolute()
            .bottom(px(94.0))
            .left(px(left_x))
            .w(px(pop_w))
            .p_2()
            .rounded(px(14.0))
            .bg(c(t.glass_solid))
            .border_1()
            .border_color(c(t.line_strong))
            .shadow(popover_shadow())
            .occlude()
            .on_click(cx.listener(|_, _, _, cx| {
                cx.stop_propagation();
            }))
            .child(rows)
    }

    fn render_account_popover(&self, t: ThemeTokens, cx: &mut Context<Self>) -> Stateful<Div> {
        let ver = self
            .state
            .daemon_status
            .as_ref()
            .and_then(|s| s.version.as_deref())
            .unwrap_or("offline");
        let conn_label = match (self.state.daemon_connection, self.state.sse_status) {
            (DaemonConnectionState::Connected, SseLaneStatus::Live) => "Connected to your daemon",
            (DaemonConnectionState::Unreachable, _) => "Daemon unreachable",
            (_, SseLaneStatus::Reconnecting) => "Reconnecting to daemon…",
            _ => "Connecting to daemon…",
        };
        let conn_dot = match self.state.daemon_connection {
            DaemonConnectionState::Connected => t.ok,
            DaemonConnectionState::Connecting => t.warn,
            DaemonConnectionState::Unreachable => t.bad,
        };
        let running = self.state.active_fleet_count();
        let waiting = self.state.attention_count();

        let menu_row = |id: &'static str, ic: Icon, label: &'static str, right: &'static str| {
            div()
                .id(id)
                .px_2p5()
                .py_2()
                .rounded(px(8.0))
                .hover(|s| s.bg(hover_bg(t)))
                .flex()
                .items_center()
                .justify_between()
                .text_size(px(13.0))
                .text_color(c(t.text))
                .cursor_pointer()
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_2p5()
                        .child(icon(ic, 14.5, t.text_3))
                        .child(label),
                )
                .child(
                    div()
                        .text_size(px(11.5))
                        .text_color(c(t.text_3))
                        .child(right),
                )
        };

        // Inline segmented theme control matching WebUI AccountMenu
        let mut theme_seg = div()
            .flex()
            .items_center()
            .gap(px(2.0))
            .p(px(2.0))
            .rounded(px(8.0))
            .bg(c(t.surface_2));
        for (idx, mode) in [ThemeMode::Dark, ThemeMode::Light, ThemeMode::Neon]
            .into_iter()
            .enumerate()
        {
            let active = self.state.theme_mode == mode;
            theme_seg = theme_seg.child(
                div()
                    .id(("acct-theme-seg", idx))
                    .flex_1()
                    .py_1()
                    .rounded(px(6.0))
                    .bg(c(if active { t.surface } else { t.surface_2 }))
                    .hover(|s| s.bg(if active { c(t.surface) } else { hover_bg(t) }))
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_size(px(12.0))
                    .font_weight(if active {
                        FontWeight::MEDIUM
                    } else {
                        FontWeight::NORMAL
                    })
                    .text_color(c(if active { t.text } else { t.text_3 }))
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        cx.stop_propagation();
                        this.state.theme_mode = mode;
                        cx.notify();
                    }))
                    .child(mode.label()),
            );
        }

        div()
            .id("account-popover-card")
            .absolute()
            .bottom(px(60.0))
            .left(px(12.0))
            .w(px(276.0))
            .p_2()
            .rounded(px(14.0))
            .bg(c(t.glass_solid))
            .border_1()
            .border_color(c(t.line_strong))
            .shadow(popover_shadow())
            .occlude()
            .flex()
            .flex_col()
            .gap_1()
            .on_click(cx.listener(|_, _, _, cx| {
                cx.stop_propagation();
            }))
            .child(
                div()
                    .px_2p5()
                    .py_2()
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
                                    .flex()
                                    .items_center()
                                    .gap_1p5()
                                    .child(status_dot(conn_dot, 7.0))
                                    .child(
                                        div()
                                            .text_size(px(13.0))
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(c(t.text))
                                            .child(conn_label),
                                    ),
                            )
                            .child(
                                div()
                                    .font_family("monospace")
                                    .text_size(px(11.0))
                                    .text_color(c(t.text_3))
                                    .child(format!("v{ver}")),
                            ),
                    )
                    .child(
                        div()
                            .text_size(px(11.5))
                            .text_color(c(t.text_3))
                            .child(format!("{running} running · {waiting} waiting")),
                    ),
            )
            .child(
                menu_row("acct-settings", Icon::Settings, "Settings", "13 topics").on_click(
                    cx.listener(|this, _, _, cx| {
                        this.state.close_all_popovers();
                        this.state.settings_open = true;
                        let _ = this.cmd_tx.send(DaemonCommand::RefreshExtended);
                        cx.notify();
                    }),
                ),
            )
            .child(
                menu_row("acct-waiting", Icon::Bell, "Waiting for you", "Work").on_click(
                    cx.listener(|this, _, _, cx| {
                        this.state.close_all_popovers();
                        this.state.active_section = NavSection::Work;
                        this.state.work_tab = WorkTab::Approvals;
                        this.active_input = ActiveInput::Composer;
                        cx.notify();
                    }),
                ),
            )
            .child(
                menu_row("acct-checkins", Icon::Clock, "Proactive Check-ins", "Personal").on_click(
                    cx.listener(|this, _, _, cx| {
                        this.state.close_all_popovers();
                        this.state.active_section = NavSection::Personal;
                        this.state.personal_tab = PersonalTab::CheckIns;
                        this.active_input = ActiveInput::Composer;
                        let _ = this.cmd_tx.send(DaemonCommand::RefreshExtended);
                        cx.notify();
                    }),
                ),
            )
            .child(
                menu_row("acct-devices", Icon::Globe, "Devices & Remote", "Places").on_click(
                    cx.listener(|this, _, _, cx| {
                        this.state.close_all_popovers();
                        this.state.active_section = NavSection::Places;
                        this.state.places_tab = PlacesTab::Devices;
                        this.active_input = ActiveInput::Composer;
                        let _ = this.cmd_tx.send(DaemonCommand::RefreshExtended);
                        cx.notify();
                    }),
                ),
            )
            .child(
                menu_row("acct-daemon", Icon::Cpu, "Daemon & Updates", "Settings").on_click(
                    cx.listener(|this, _, _, cx| {
                        this.state.close_all_popovers();
                        this.state.settings_open = true;
                        this.state.settings_page = SettingsPage::Daemon;
                        let _ = this.cmd_tx.send(DaemonCommand::RefreshExtended);
                        cx.notify();
                    }),
                ),
            )
            .child(
                div()
                    .pt_1p5()
                    .mt_0p5()
                    .border_t_1()
                    .border_color(c(t.line))
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(
                        div()
                            .px_1()
                            .text_size(px(11.5))
                            .text_color(c(t.text_3))
                            .child("Theme"),
                    )
                    .child(theme_seg),
            )
    }

    /// Return the valid reasoning effort ladder for the currently selected model
    /// (falling back to standard levels when the catalog doesn't specify one).
    pub(crate) fn effort_ladder_for_current_model(&self) -> Vec<String> {
        if let Some(current) = self.state.current_model.as_deref() {
            let bare = current
                .split_once(':')
                .map(|(_, r)| r)
                .unwrap_or(current)
                .to_lowercase();
            for models in self.state.harness_models.values() {
                for m in models {
                    let mid = m.id.to_lowercase();
                    let mres = m
                        .resolved_model
                        .as_deref()
                        .unwrap_or("")
                        .to_lowercase();
                    if (mid == bare || mres == bare || mres.ends_with(&format!(":{bare}")))
                        && let Some(levels) = &m.effort_levels
                        && !levels.is_empty()
                    {
                        return levels.clone();
                    }
                }
            }
            if bare.contains("claude") {
                return vec![
                    "low".into(),
                    "medium".into(),
                    "high".into(),
                    "max".into(),
                ];
            }
            if bare.contains("gemini") {
                return vec!["low".into(), "medium".into(), "high".into()];
            }
        }
        vec![
            "low".into(),
            "medium".into(),
            "high".into(),
            "xhigh".into(),
            "max".into(),
        ]
    }
}

pub(crate) fn truncate_chars(s: &str, max_chars: usize) -> String {
    let count = s.chars().count();
    if count <= max_chars {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(max_chars.saturating_sub(1)).collect();
        out.push('…');
        out
    }
}
