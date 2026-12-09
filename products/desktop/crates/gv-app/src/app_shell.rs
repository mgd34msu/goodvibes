//! WebUI-faithful App Shell: 260px Sidebar / 56px Rail, 48px Top Header,
//! and floating click-to-dismiss Popovers (Project picker, Permission mode,
//! Harness + Fleet Worker Harness, Searchable Model picker, Composer `+`,
//! and Operator Account Menu).

use gpui::prelude::FluentBuilder;
use gpui::{
    Context, Div, FontWeight, InteractiveElement, ParentElement, Stateful,
    StatefulInteractiveElement, Styled, div, px,
};
use gv_protocol::HarnessSelectionId;
use gv_state::{DaemonConnectionState, NavSection, PlacesTab, PersonalTab, RightPanel, SettingsPage, SseLaneStatus, WorkTab};
use gv_theme::{ThemeTokens, glyphs, layout};

use crate::daemon_worker::DaemonCommand;
use crate::views::{c, hover_bg};
use crate::{ActiveInput, GoodVibesDesktop};

impl GoodVibesDesktop {
    pub(crate) fn render_sidebar(
        &self,
        t: ThemeTokens,
        collapsed: bool,
        cx: &mut Context<Self>,
    ) -> Div {
        let attn = self.state.attention_count();
        let conn_dot_color = match self.state.daemon_connection {
            DaemonConnectionState::Connected => t.ok,
            DaemonConnectionState::Connecting => t.warn,
            DaemonConnectionState::Unreachable => t.bad,
        };

        if collapsed {
            let rail_btn = |id: &'static str,
                            glyph: &'static str,
                            active: bool,
                            badge: bool,
                            section: Option<NavSection>| {
                div()
                    .id(id)
                    .w(px(38.0))
                    .h(px(34.0))
                    .rounded(px(8.0))
                    .bg(c(if active { t.surface_2 } else { t.sidebar }))
                    .hover(|s| s.bg(hover_bg(t)))
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_sm()
                    .text_color(c(if active { t.text } else { t.text_2 }))
                    .cursor_pointer()
                    .when(badge, |el| el.border_1().border_color(c(t.warn)))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.state.close_all_popovers();
                        if let Some(sec) = section {
                            this.state.active_section = sec;
                            if !matches!(
                                this.active_input,
                                ActiveInput::Terminal
                                    | ActiveInput::FleetSteer
                                    | ActiveInput::DiffComment
                            ) {
                                this.active_input = ActiveInput::Composer;
                            }
                            if sec != NavSection::Chat {
                                let _ = this.cmd_tx.send(DaemonCommand::RefreshExtended);
                            }
                        } else {
                            this.state.sidebar_collapsed_manual = false;
                            this.state.sidebar_pinned = true;
                        }
                        cx.notify();
                    }))
                    .child(glyph)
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
                        .gap_2()
                        .child(
                            div()
                                .id("rail-expand")
                                .w(px(38.0))
                                .h(px(34.0))
                                .rounded(px(8.0))
                                .hover(|s| s.bg(hover_bg(t)))
                                .flex()
                                .items_center()
                                .justify_center()
                                .text_base()
                                .text_color(c(t.accent))
                                .cursor_pointer()
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.state.sidebar_collapsed_manual = false;
                                    this.state.sidebar_pinned = true;
                                    cx.notify();
                                }))
                                .child(glyphs::SPARK),
                        )
                        .child(
                            div()
                                .id("rail-new-chat")
                                .w(px(38.0))
                                .h(px(34.0))
                                .rounded(px(8.0))
                                .hover(|s| s.bg(hover_bg(t)))
                                .flex()
                                .items_center()
                                .justify_center()
                                .text_base()
                                .text_color(c(t.text_2))
                                .cursor_pointer()
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.start_new_chat(window, cx);
                                }))
                                .child("+"),
                        )
                        .child(rail_btn(
                            "rail-work",
                            "⊞",
                            self.state.active_section == NavSection::Work,
                            attn > 0,
                            Some(NavSection::Work),
                        ))
                        .child(rail_btn(
                            "rail-library",
                            "▤",
                            self.state.active_section == NavSection::Library,
                            false,
                            Some(NavSection::Library),
                        ))
                        .child(rail_btn(
                            "rail-personal",
                            "◫",
                            self.state.active_section == NavSection::Personal,
                            false,
                            Some(NavSection::Personal),
                        ))
                        .child(rail_btn(
                            "rail-places",
                            "◎",
                            self.state.active_section == NavSection::Places,
                            false,
                            Some(NavSection::Places),
                        )),
                )
                .child(
                    div()
                        .id("rail-account")
                        .w(px(36.0))
                        .h(px(36.0))
                        .rounded(px(999.0))
                        .bg(c(t.surface))
                        .border_1()
                        .border_color(c(conn_dot_color))
                        .hover(|s| s.bg(hover_bg(t)))
                        .flex()
                        .items_center()
                        .justify_center()
                        .text_xs()
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(c(t.text))
                        .cursor_pointer()
                        .on_click(cx.listener(|this, _, _, cx| {
                            let next = !this.state.account_menu_open;
                            this.state.close_all_popovers();
                            this.state.account_menu_open = next;
                            cx.notify();
                        }))
                        .child("O"),
                );
        }

        // Expanded 260px sidebar matching `webui-overview.png`
        let nav_item = |id: &'static str,
                        icon: &'static str,
                        label: &'static str,
                        active: bool,
                        trailing: Option<Div>,
                        section: NavSection| {
            div()
                .id(id)
                .h(px(34.0))
                .px_3()
                .rounded(px(8.0))
                .bg(c(if active { t.surface_2 } else { t.sidebar }))
                .hover(|s| s.bg(hover_bg(t)))
                .flex()
                .items_center()
                .justify_between()
                .cursor_pointer()
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.state.close_all_popovers();
                    this.state.active_section = section;
                    if !matches!(
                        this.active_input,
                        ActiveInput::Terminal | ActiveInput::FleetSteer | ActiveInput::DiffComment
                    ) {
                        this.active_input = ActiveInput::Composer;
                    }
                    if section != NavSection::Chat {
                        let _ = this.cmd_tx.send(DaemonCommand::RefreshExtended);
                    }
                    cx.notify();
                }))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_3()
                        .child(
                            div()
                                .w(px(16.0))
                                .text_sm()
                                .text_color(c(if active { t.text } else { t.text_3 }))
                                .child(icon),
                        )
                        .child(
                            div()
                                .text_sm()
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
                    .py_0p5()
                    .rounded(px(999.0))
                    .bg(c(t.surface_2))
                    .flex()
                    .items_center()
                    .gap_1()
                    .text_xs()
                    .child(div().text_color(c(t.warn)).child(glyphs::ACTIVE))
                    .child(div().text_color(c(t.text_2)).child(format!("{attn}"))),
            )
        } else {
            None
        };

        // Recent chats list (filtered by sidebar search, scrollable, with rename & delete)
        let sess_q = self.session_search_buf.value.trim().to_lowercase();
        let mut recent_list = div().flex().flex_col().gap_0p5();
        if !self.state.session_search_hits.is_empty() && !sess_q.is_empty() {
            for (hidx, hit) in self.state.session_search_hits.iter().take(6).enumerate() {
                let sid_hit = hit.session_id.clone();
                recent_list = recent_list.child(
                    div()
                        .id(("sess-search-hit", hidx))
                        .px_2p5()
                        .py_1p5()
                        .rounded(px(8.0))
                        .bg(c(t.surface))
                        .hover(|s| s.bg(hover_bg(t)))
                        .flex()
                        .flex_col()
                        .gap_0p5()
                        .cursor_pointer()
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.state.close_all_popovers();
                            this.state.active_section = NavSection::Chat;
                            this.active_input = ActiveInput::Composer;
                            let _ = this.cmd_tx.send(DaemonCommand::SelectSession {
                                session_id: sid_hit.clone(),
                            });
                            cx.notify();
                        }))
                        .child(
                            div()
                                .text_xs()
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(c(t.accent))
                                .child(truncate_chars(&hit.session_title, 26)),
                        )
                        .child(
                            div()
                                .text_xs()
                                .text_color(c(t.text_3))
                                .child(truncate_chars(&hit.snippet, 34)),
                        ),
                );
            }
        }
        let filtered_sessions: Vec<_> = self
            .state
            .sessions
            .iter()
            .filter(|s| {
                sess_q.is_empty()
                    || s.title
                        .as_deref()
                        .unwrap_or("")
                        .to_lowercase()
                        .contains(&sess_q)
                    || s.id.to_lowercase().contains(&sess_q)
            })
            .take(25)
            .collect();
        if filtered_sessions.is_empty() && self.state.session_search_hits.is_empty() {
            recent_list = recent_list.child(
                div()
                    .px_3()
                    .py_2()
                    .text_xs()
                    .text_color(c(t.text_3))
                    .child(if sess_q.is_empty() {
                        "No chats yet"
                    } else {
                        "No matching chats (Enter searches messages)"
                    }),
            );
        } else {
            for (idx, sess) in filtered_sessions.into_iter().enumerate() {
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

                if is_renaming {
                    let (rename_text, _) = self.rename_buf.display_with_caret(
                        "Chat title…",
                        self.active_input == ActiveInput::RenameSession,
                    );
                    recent_list = recent_list.child(
                        div()
                            .id(("sess-rename-box", idx))
                            .h(px(34.0))
                            .px_2()
                            .rounded(px(8.0))
                            .bg(c(t.code))
                            .border_1()
                            .border_color(c(t.accent))
                            .flex()
                            .items_center()
                            .text_xs()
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
                            .h(px(34.0))
                            .px_3()
                            .rounded(px(8.0))
                            .bg(c(if is_active { t.surface_2 } else { t.sidebar }))
                            .hover(|s| s.bg(hover_bg(t)))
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
                                    .text_sm()
                                    .text_color(c(if is_active { t.text } else { t.text_2 }))
                                    .child(truncate_chars(&title, 26)),
                            )
                            .when(is_active, |el| {
                                el.child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .gap_1()
                                        .child(
                                            div()
                                                .id(("rename-sess", idx))
                                                .px_1()
                                                .rounded(px(4.0))
                                                .hover(|s| s.bg(c(t.surface)))
                                                .text_xs()
                                                .text_color(c(t.text_3))
                                                .cursor_pointer()
                                                .on_click(cx.listener(
                                                    move |this, _, window, cx| {
                                                        cx.stop_propagation();
                                                        this.state.renaming_session_id =
                                                            Some(sid_rename.clone());
                                                        this.rename_buf
                                                            .set(title_for_rename.clone());
                                                        this.active_input =
                                                            ActiveInput::RenameSession;
                                                        window.focus(&this.focus_handle, cx);
                                                        cx.notify();
                                                    },
                                                ))
                                                .child("✎"),
                                        )
                                        .child(
                                            div()
                                                .id(("delete-sess", idx))
                                                .px_1()
                                                .rounded(px(4.0))
                                                .hover(|s| s.bg(c(t.bad_soft)))
                                                .text_xs()
                                                .text_color(c(t.text_3))
                                                .cursor_pointer()
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    cx.stop_propagation();
                                                    let _ = this.cmd_tx.send(
                                                        DaemonCommand::DeleteSession {
                                                            session_id: sid_delete.clone(),
                                                        },
                                                    );
                                                    cx.notify();
                                                }))
                                                .child("×"),
                                        ),
                                )
                            }),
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
            .p_3()
            .flex()
            .flex_col()
            .justify_between()
            .gap_2()
            .child(
                div()
                    .flex_1()
                    .min_h(px(0.0))
                    .flex()
                    .flex_col()
                    .gap_2()
                    // Brand row (matches WebUI 36px brand bar: ✦ GoodVibes + Pin + Collapse)
                    .child(
                        div()
                            .h(px(36.0))
                            .px_2()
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
                                            .text_base()
                                            .text_color(c(t.accent))
                                            .child(glyphs::SPARK),
                                    )
                                    .child(
                                        div()
                                            .text_base()
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(c(t.text))
                                            .child("GoodVibes"),
                                    ),
                            )
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap_1()
                                    .child(
                                        div()
                                            .id("sidebar-pin-btn")
                                            .w(px(28.0))
                                            .h(px(28.0))
                                            .rounded(px(6.0))
                                            .bg(c(if self.state.sidebar_pinned {
                                                t.accent_soft
                                            } else {
                                                t.sidebar
                                            }))
                                            .hover(|s| s.bg(hover_bg(t)))
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .text_xs()
                                            .text_color(c(if self.state.sidebar_pinned {
                                                t.accent
                                            } else {
                                                t.text_3
                                            }))
                                            .cursor_pointer()
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.state.sidebar_pinned =
                                                    !this.state.sidebar_pinned;
                                                cx.notify();
                                            }))
                                            .child("⌖"),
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
                                            .text_xs()
                                            .text_color(c(t.text_3))
                                            .cursor_pointer()
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.state.sidebar_collapsed_manual = true;
                                                cx.notify();
                                            }))
                                            .child("◧"),
                                    ),
                            ),
                    )
                    // Primary actions: + New chat, Search (Ctrl K), Work, Library, Personal, Places
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_0p5()
                            .child(
                                div()
                                    .id("nav-new-chat")
                                    .h(px(34.0))
                                    .px_3()
                                    .rounded(px(8.0))
                                    .hover(|s| s.bg(hover_bg(t)))
                                    .flex()
                                    .items_center()
                                    .gap_3()
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.start_new_chat(window, cx);
                                    }))
                                    .child(
                                        div()
                                            .w(px(16.0))
                                            .text_sm()
                                            .text_color(c(t.text_2))
                                            .child("+"),
                                    )
                                    .child(
                                        div()
                                            .text_sm()
                                            .text_color(c(t.text))
                                            .child("New chat"),
                                    ),
                            )
                            .child(
                                div()
                                    .id("nav-search")
                                    .h(px(34.0))
                                    .px_3()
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
                                            .gap_3()
                                            .child(
                                                div()
                                                    .w(px(16.0))
                                                    .text_sm()
                                                    .text_color(c(t.text_3))
                                                    .child("⌕"),
                                            )
                                            .child(
                                                div()
                                                    .text_sm()
                                                    .text_color(c(t.text_2))
                                                    .child("Search"),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(c(t.text_3))
                                            .child("Ctrl K"),
                                    ),
                            )
                            .child(nav_item(
                                "nav-work",
                                "⊞",
                                "Work",
                                self.state.active_section == NavSection::Work,
                                work_badge,
                                NavSection::Work,
                            ))
                            .child(nav_item(
                                "nav-library",
                                "▤",
                                "Library",
                                self.state.active_section == NavSection::Library,
                                None,
                                NavSection::Library,
                            ))
                            .child(nav_item(
                                "nav-personal",
                                "◫",
                                "Personal",
                                self.state.active_section == NavSection::Personal,
                                None,
                                NavSection::Personal,
                            ))
                            .child(nav_item(
                                "nav-places",
                                "◎",
                                "Places",
                                self.state.active_section == NavSection::Places,
                                None,
                                NavSection::Places,
                            )),
                    )
                    // Recent chats section (searchable & scrollable)
                    .child(
                        div()
                            .flex_1()
                            .min_h(px(0.0))
                            .pt_3()
                            .flex()
                            .flex_col()
                            .gap_1p5()
                            .child(
                                div()
                                    .px_2()
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(c(t.text_3))
                                            .child("Recent"),
                                    )
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(c(t.text_3))
                                            .child(format!("{}", self.state.sessions.len())),
                                    ),
                            )
                            .child({
                                let (sq, is_ph) = self.session_search_buf.display_with_caret(
                                    "Filter chats…",
                                    self.active_input == ActiveInput::SessionSearch,
                                );
                                div()
                                    .id("sidebar-session-search")
                                    .mx_1()
                                    .px_2p5()
                                    .py_1()
                                    .rounded(px(7.0))
                                    .bg(c(t.code))
                                    .border_1()
                                    .border_color(c(
                                        if self.active_input == ActiveInput::SessionSearch {
                                            t.accent
                                        } else {
                                            t.line
                                        },
                                    ))
                                    .text_xs()
                                    .text_color(c(if is_ph { t.text_3 } else { t.text }))
                                    .cursor_text()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.active_input = ActiveInput::SessionSearch;
                                        window.focus(&this.focus_handle, cx);
                                        cx.notify();
                                    }))
                                    .child(sq)
                            })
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
            // Account footer button (44px tall, matches `webui-overview.png`)
            .child(
                div()
                    .id("sidebar-account-btn")
                    .h(px(44.0))
                    .px_2()
                    .rounded(px(10.0))
                    .bg(c(if self.state.account_menu_open {
                        t.surface_2
                    } else {
                        t.sidebar
                    }))
                    .hover(|s| s.bg(hover_bg(t)))
                    .border_t_1()
                    .border_color(c(t.line))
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
                            .gap_2()
                            .child(
                                div()
                                    .w(px(26.0))
                                    .h(px(26.0))
                                    .rounded(px(999.0))
                                    .bg(c(t.surface))
                                    .border_1()
                                    .border_color(c(conn_dot_color))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .text_xs()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(c(t.text))
                                    .child("O"),
                            )
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .child(
                                        div()
                                            .text_sm()
                                            .text_color(c(t.text))
                                            .child("Operator"),
                                    ),
                            ),
                    )
                    .child(div().text_xs().text_color(c(t.text_3)).child("⌄")),
            )
    }

    /// Clean 48px Header matching `docs/assets/webui-overview.png`, responsive
    /// down to narrow Hyprland tiled panes (never overlaps title or clips right).
    pub(crate) fn render_header(
        &self,
        t: ThemeTokens,
        main_w: f32,
        cx: &mut Context<Self>,
    ) -> Div {
        let compact = main_w < 780.0;
        let title = match self.state.active_section {
            NavSection::Chat => self.state.active_chat_title(),
            other => other.label().to_string(),
        };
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
        let diff_label = if !compact && (adds > 0 || dels > 0) {
            format!("Diff +{adds} -{dels}")
        } else {
            "Diff".to_string()
        };
        let perm_label = if compact {
            self.state.permission_mode_label().to_string()
        } else {
            format!("Permissions: {}", self.state.permission_mode_label())
        };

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
            // Left: Title + Clickable Project/Worktree Picker (clips cleanly, never collides)
            .child(
                div()
                    .flex_1()
                    .min_w(px(0.0))
                    .overflow_hidden()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(
                        div()
                            .min_w(px(0.0))
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(c(t.text))
                            .child(truncate_chars(&title, if compact { 14 } else { 32 })),
                    )
                    .child(
                        div()
                            .flex_none()
                            .flex()
                            .items_center()
                            .gap_1p5()
                            .when(!compact, |el| {
                                el.child(div().text_xs().text_color(c(t.text_3)).child("In"))
                            })
                            .child(
                                div()
                                    .id("header-project-picker")
                                    .h(px(28.0))
                                    .px_2p5()
                                    .rounded(px(8.0))
                                    .bg(c(if self.state.project_picker_open {
                                        t.surface_2
                                    } else {
                                        t.surface
                                    }))
                                    .hover(|s| s.bg(hover_bg(t)))
                                    .border_1()
                                    .border_color(c(if self.state.project_picker_open {
                                        t.accent
                                    } else {
                                        t.line_strong
                                    }))
                                    .flex()
                                    .items_center()
                                    .gap_1p5()
                                    .whitespace_nowrap()
                                    .text_xs()
                                    .text_color(c(t.text))
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        let next = !this.state.project_picker_open;
                                        this.state.close_all_popovers();
                                        this.state.project_picker_open = next;
                                        cx.notify();
                                    }))
                                    .child(truncate_chars(project_label, if compact { 12 } else { 22 }))
                                    .child(div().text_color(c(t.text_3)).child("⌄")),
                            ),
                    ),
            )
            // Right: Permissions chip, Attention pill, Drawer toggles, Search, Refresh
            .child(
                div()
                    .flex_none()
                    .flex()
                    .items_center()
                    .gap_1p5()
                    .child(
                        div()
                            .id("header-perm-chip")
                            .h(px(28.0))
                            .px_2p5()
                            .rounded(px(999.0))
                            .bg(c(if self.state.perm_picker_open {
                                t.surface_2
                            } else {
                                t.surface
                            }))
                            .hover(|s| s.bg(hover_bg(t)))
                            .border_1()
                            .border_color(c(t.line))
                            .flex()
                            .items_center()
                            .whitespace_nowrap()
                            .text_xs()
                            .text_color(c(t.text_2))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                let next = !this.state.perm_picker_open;
                                this.state.close_all_popovers();
                                this.state.perm_picker_open = next;
                                cx.notify();
                            }))
                            .child(perm_label),
                    )
                    .when(attn > 0, |el| {
                        el.child(
                            div()
                                .id("header-asking-pill")
                                .h(px(28.0))
                                .px_2p5()
                                .rounded(px(999.0))
                                .bg(c(t.warn_soft))
                                .hover(|s| s.bg(c(t.surface_2)))
                                .border_1()
                                .border_color(c(t.warn))
                                .flex()
                                .items_center()
                                .whitespace_nowrap()
                                .text_xs()
                                .text_color(c(t.warn))
                                .cursor_pointer()
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.state.close_all_popovers();
                                    this.toggle_panel(RightPanel::Approvals, cx);
                                }))
                                .child(if compact {
                                    format!("ask · {attn}")
                                } else {
                                    format!("asking you · {attn}")
                                }),
                        )
                    })
                    .child(
                        div()
                            .id("header-toggle-fleet")
                            .h(px(28.0))
                            .px_2()
                            .rounded(px(8.0))
                            .bg(c(if self.state.right_panel == RightPanel::Fleet {
                                t.surface_2
                            } else {
                                t.canvas
                            }))
                            .hover(|s| s.bg(hover_bg(t)))
                            .border_1()
                            .border_color(c(if self.state.right_panel == RightPanel::Fleet {
                                t.line_strong
                            } else {
                                t.line
                            }))
                            .flex()
                            .items_center()
                            .whitespace_nowrap()
                            .text_xs()
                            .text_color(c(if self.state.right_panel == RightPanel::Fleet {
                                t.accent
                            } else {
                                t.text_2
                            }))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.state.close_all_popovers();
                                this.toggle_panel(RightPanel::Fleet, cx);
                            }))
                            .child(if active_fleet > 0 {
                                format!("Fleet · {active_fleet}")
                            } else {
                                "Fleet".into()
                            }),
                    )
                    .child(
                        div()
                            .id("header-toggle-diff")
                            .h(px(28.0))
                            .px_2()
                            .rounded(px(8.0))
                            .bg(c(if self.state.right_panel == RightPanel::Diff {
                                t.surface_2
                            } else {
                                t.canvas
                            }))
                            .hover(|s| s.bg(hover_bg(t)))
                            .border_1()
                            .border_color(c(if self.state.right_panel == RightPanel::Diff {
                                t.line_strong
                            } else {
                                t.line
                            }))
                            .flex()
                            .items_center()
                            .whitespace_nowrap()
                            .text_xs()
                            .text_color(c(if self.state.right_panel == RightPanel::Diff {
                                t.accent
                            } else {
                                t.text_2
                            }))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.state.close_all_popovers();
                                this.toggle_panel(RightPanel::Diff, cx);
                            }))
                            .child(diff_label),
                    )
                    .child(
                        div()
                            .id("header-toggle-term")
                            .h(px(28.0))
                            .px_2()
                            .rounded(px(8.0))
                            .bg(c(if self.state.right_panel == RightPanel::Terminal {
                                t.surface_2
                            } else {
                                t.canvas
                            }))
                            .hover(|s| s.bg(hover_bg(t)))
                            .border_1()
                            .border_color(c(if self.state.right_panel == RightPanel::Terminal {
                                t.line_strong
                            } else {
                                t.line
                            }))
                            .flex()
                            .items_center()
                            .whitespace_nowrap()
                            .text_xs()
                            .text_color(c(if self.state.right_panel == RightPanel::Terminal {
                                t.accent
                            } else {
                                t.text_2
                            }))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.state.close_all_popovers();
                                this.toggle_panel(RightPanel::Terminal, cx);
                            }))
                            .child(">_"),
                    )
                    .when(!compact, |el| {
                        el.child(
                            div()
                                .id("header-search-btn")
                                .w(px(28.0))
                                .h(px(28.0))
                                .rounded(px(8.0))
                                .hover(|s| s.bg(hover_bg(t)))
                                .flex()
                                .items_center()
                                .justify_center()
                                .text_sm()
                                .text_color(c(t.text_2))
                                .cursor_pointer()
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.open_command_palette(window, cx);
                                }))
                                .child("⌕"),
                        )
                    })
                    .child(
                        div()
                            .id("header-refresh-btn")
                            .w(px(28.0))
                            .h(px(28.0))
                            .rounded(px(8.0))
                            .hover(|s| s.bg(hover_bg(t)))
                            .flex()
                            .items_center()
                            .justify_center()
                            .text_sm()
                            .text_color(c(t.text_2))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, _| {
                                let _ = this.cmd_tx.send(DaemonCommand::RefreshAll {
                                    active_project: this.state.active_project.clone(),
                                    active_session_id: this.state.active_session_id.clone(),
                                });
                            }))
                            .child("↻"),
                    ),
            )
    }

    /// Floating popover overlay layer with click-outside backdrop dismissal and
    /// viewport-safe positioning on both tiled and wide windows.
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

        let mut layer = div().absolute().inset_0().child(
            div()
                .id("popover-dismiss-backdrop")
                .absolute()
                .inset_0()
                .on_click(cx.listener(|this, _, _, cx| {
                    this.state.close_all_popovers();
                    if matches!(this.active_input, ActiveInput::ModelSearch) {
                        this.active_input = ActiveInput::Composer;
                    }
                    cx.notify();
                })),
        );

        if self.state.project_picker_open {
            layer = layer.child(self.render_project_popover(t, viewport_w, viewport_h, sidebar_w, cx));
        }
        if self.state.perm_picker_open {
            layer = layer.child(self.render_perm_popover(t, viewport_w, cx));
        }
        if self.state.harness_picker_open {
            layer = layer.child(self.render_harness_popover(t, viewport_w, viewport_h, cx));
        }
        if self.state.model_picker_open {
            layer = layer.child(self.render_model_popover(t, viewport_w, viewport_h, cx));
        }
        if self.state.composer_plus_open {
            layer = layer.child(self.render_composer_plus_popover(t, viewport_w, sidebar_w, cx));
        }
        if self.state.account_menu_open {
            layer = layer.child(self.render_account_popover(t, cx));
        }

        Some(layer)
    }

    fn render_project_popover(
        &self,
        t: ThemeTokens,
        viewport_w: f32,
        viewport_h: f32,
        sidebar_w: f32,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let mut rows = div().flex().flex_col().gap_1();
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
                    .flex_col()
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.state.close_all_popovers();
                        this.switch_active_project(path.clone(), cx);
                    }))
                    .child(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(c(if active { t.accent } else { t.text }))
                            .child(label),
                    )
                    .child(div().text_xs().text_color(c(t.text_3)).child(p.path.clone())),
            );
        }

        if !self.state.local_worktrees.is_empty() {
            rows = rows.child(
                div()
                    .px_3()
                    .pt_2()
                    .text_xs()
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
                        .bg(c(if active { t.accent_soft } else { t.glass_solid }))
                        .hover(|s| s.bg(hover_bg(t)))
                        .flex()
                        .items_center()
                        .justify_between()
                        .text_xs()
                        .text_color(c(if active { t.accent } else { t.text_2 }))
                        .cursor_pointer()
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.state.close_all_popovers();
                            this.switch_active_project(path.clone(), cx);
                        }))
                        .child(format!("{} {branch}", glyphs::HANDOFF))
                        .child(
                            div()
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
                    .py_2()
                    .text_xs()
                    .text_color(c(t.text_3))
                    .child("No projects reported by daemon yet."),
            );
        }

        let pop_w = (viewport_w - 32.0).clamp(240.0, 340.0);
        let left_x = (sidebar_w + 16.0).min((viewport_w - pop_w - 16.0).max(8.0));
        let max_h = (viewport_h - 110.0).clamp(160.0, 420.0);
        div()
            .id("project-popover-card")
            .absolute()
            .top(px(52.0))
            .left(px(left_x))
            .w(px(pop_w))
            .max_h(px(max_h))
            .overflow_y_scroll()
            .p_2()
            .rounded(px(12.0))
            .bg(c(t.glass_solid))
            .border_1()
            .border_color(c(t.line_strong))
            .on_click(cx.listener(|_, _, _, cx| {
                cx.stop_propagation();
            }))
            .child(rows)
    }

    fn render_perm_popover(
        &self,
        t: ThemeTokens,
        viewport_w: f32,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let modes = [
            ("ask-me", "Ask me", "Prompt before shell commands & risky writes"),
            ("jev-decides", "Jev decides", "Let the Jev decision model evaluate risk"),
            ("plan", "Plan", "Read-only planning and investigation"),
            ("just-vibes", "Just vibes", "Auto-approve workspace work, guard destructive ops"),
            ("yolo", "YOLO", "Unattended execution without approval prompts"),
        ];
        let mut rows = div().flex().flex_col().gap_1();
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
                                    .text_xs()
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(c(if active { t.accent } else { t.text }))
                                    .child(*label),
                            )
                            .when(active, |el| {
                                el.child(div().text_xs().text_color(c(t.accent)).child("✓"))
                            }),
                    )
                    .child(div().text_xs().text_color(c(t.text_3)).child(*desc)),
            );
        }

        let pop_w = (viewport_w - 32.0).clamp(240.0, 300.0);
        div()
            .id("perm-popover-card")
            .absolute()
            .top(px(52.0))
            .right(px(16.0))
            .w(px(pop_w))
            .p_2()
            .rounded(px(12.0))
            .bg(c(t.glass_solid))
            .border_1()
            .border_color(c(t.line_strong))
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
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let mut session_rows = div().flex().flex_col().gap_1();
        for (idx, h) in self.state.harnesses.iter().enumerate() {
            let active = self.state.session_harness == h.id;
            let hid = h.id;
            session_rows = session_rows.child(
                div()
                    .id(("pop-sess-h", idx))
                    .px_3()
                    .py_1p5()
                    .rounded(px(8.0))
                    .bg(c(if active { t.surface_2 } else { t.glass_solid }))
                    .hover(|s| s.bg(hover_bg(t)))
                    .flex()
                    .items_center()
                    .justify_between()
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.state.close_all_popovers();
                        let _ = this.cmd_tx.send(DaemonCommand::SelectSessionHarness {
                            session_id: this.state.active_session_id.clone(),
                            harness: hid,
                        });
                        cx.notify();
                    }))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(c(if h.available { t.ok } else { t.text_3 }))
                                    .child(if h.available {
                                        glyphs::ACTIVE
                                    } else {
                                        glyphs::IDLE
                                    }),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(c(if active { t.accent } else { t.text }))
                                    .child(h.title.clone()),
                            ),
                    )
                    .child(
                        div()
                            .text_xs()
                            .text_color(c(t.text_3))
                            .child(if active { "active".to_string() } else { h.transport.clone() }),
                    ),
            );
        }

        let mut provider_rows = div().flex().flex_col().gap_1p5().pt_1();
        let provider_specs: [(&str, &str, &[HarnessSelectionId]); 3] = [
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
                "Anthropic (Claude)",
                &[
                    HarnessSelectionId::Native,
                    HarnessSelectionId::ClaudeCode,
                    HarnessSelectionId::OpenCode,
                    HarnessSelectionId::Acp,
                ],
            ),
            (
                "google",
                "Google (Gemini)",
                &[
                    HarnessSelectionId::Native,
                    HarnessSelectionId::Antigravity,
                    HarnessSelectionId::OpenCode,
                    HarnessSelectionId::Acp,
                ],
            ),
        ];
        for (pidx, (prov_key, prov_label, allowed)) in provider_specs.into_iter().enumerate() {
            let current = self.state.provider_harness(prov_key);
            let mut chips = div().flex().flex_wrap().gap_1();
            for (hidx, &hid) in allowed.iter().enumerate() {
                let selected = current == hid;
                let available = self
                    .state
                    .harnesses
                    .iter()
                    .find(|h| h.id == hid)
                    .is_some_and(|h| h.available);
                // Keep OpenCode / ACP compact: always show Native + primary vendor CLI,
                // plus OpenCode/ACP when installed or currently selected.
                let is_secondary = matches!(hid, HarnessSelectionId::OpenCode | HarnessSelectionId::Acp);
                if is_secondary && !available && !selected {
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
                        .id(("pop-prov-h", pidx * 10 + hidx))
                        .px_2()
                        .py_0p5()
                        .rounded(px(6.0))
                        .bg(c(if selected { t.ok_soft } else { t.surface }))
                        .hover(|s| s.bg(hover_bg(t)))
                        .border_1()
                        .border_color(c(if selected { t.ok } else { t.line }))
                        .text_xs()
                        .text_color(c(if selected { t.ok } else { t.text_2 }))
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
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .child(
                        div()
                            .text_xs()
                            .text_color(c(t.text_2))
                            .child(prov_label),
                    )
                    .child(chips),
            );
        }

        let pop_w = (viewport_w - 32.0).clamp(300.0, 390.0);
        let max_h = (viewport_h - 110.0).clamp(220.0, 500.0);
        div()
            .id("harness-popover-card")
            .absolute()
            .bottom(px(92.0))
            .right(px(24.0))
            .w(px(pop_w))
            .max_h(px(max_h))
            .overflow_y_scroll()
            .p_3()
            .rounded(px(14.0))
            .bg(c(t.glass_solid))
            .border_1()
            .border_color(c(t.line_strong))
            .flex()
            .flex_col()
            .gap_2()
            .on_click(cx.listener(|_, _, _, cx| {
                cx.stop_propagation();
            }))
            .child(
                div()
                    .text_xs()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(c(t.text_2))
                    .child("Session Harness Override"),
            )
            .child(session_rows)
            .child(
                div()
                    .pt_2()
                    .border_t_1()
                    .border_color(c(t.line))
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(c(t.text_2))
                            .child("Per-Provider CLI Harnesses (concurrent)"),
                    )
                    .child(
                        div()
                            .text_xs()
                            .text_color(c(t.text_3))
                            .child("Default is GoodVibes Native. Run OpenAI, Claude, and Gemini subs side by side."),
                    )
                    .child(provider_rows),
            )
    }

    fn render_model_popover(
        &self,
        t: ThemeTokens,
        viewport_w: f32,
        viewport_h: f32,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let (search_text, is_ph) = self.model_search_buf.display_with_caret(
            "Search models (e.g. sol, claude, gemini)…",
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
        let route_badge = self
            .state
            .current_model_route
            .clone()
            .unwrap_or_else(|| "configured".into());

        // Provider quick-filter pills
        let mut provider_pills = div().flex().flex_wrap().gap_1();
        let filters: [(&str, Option<&str>); 5] = [
            ("All", None),
            ("OpenAI", Some("openai")),
            ("Anthropic", Some("anthropic")),
            ("Google", Some("google")),
            ("Active", Some("configured")),
        ];
        for (idx, (label, val)) in filters.into_iter().enumerate() {
            let active = self.state.model_provider_filter.as_deref() == val;
            let val_owned = val.map(str::to_string);
            provider_pills = provider_pills.child(
                div()
                    .id(("model-prov-filter", idx))
                    .px_2()
                    .py_0p5()
                    .rounded(px(999.0))
                    .bg(c(if active { t.surface_2 } else { t.surface }))
                    .hover(|s| s.bg(hover_bg(t)))
                    .border_1()
                    .border_color(c(if active { t.accent } else { t.line }))
                    .text_xs()
                    .text_color(c(if active { t.accent } else { t.text_3 }))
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

        // Reasoning effort chips wired to `models.current.set { registryKey, effort }`
        let mut effort_row = div().flex().items_center().flex_wrap().gap_1().child(
            div()
                .text_xs()
                .text_color(c(t.text_3))
                .pr_1()
                .child("Effort:"),
        );
        for (idx, eff) in ["low", "medium", "high", "xhigh", "max"]
            .into_iter()
            .enumerate()
        {
            let active = self.state.current_model_effort.as_deref() == Some(eff);
            let eff_str = eff.to_string();
            effort_row = effort_row.child(
                div()
                    .id(("model-effort", idx))
                    .px_2()
                    .py_0p5()
                    .rounded(px(6.0))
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

        let mut rows = div().flex().flex_col().gap_1();
        for (idx, m) in ranked.iter().enumerate() {
            let qid = m.qualified_id();
            let qid_click = qid.clone();
            let label = m.label();
            let active = self.state.current_model.as_deref() == Some(qid.as_str());
            let highlighted = idx == self.state.model_picker_selected_idx;
            rows = rows.child(
                div()
                    .id(("pop-model", idx))
                    .px_3()
                    .py_1p5()
                    .rounded(px(8.0))
                    .bg(c(if active || highlighted {
                        t.surface_2
                    } else {
                        t.glass_solid
                    }))
                    .hover(|s| s.bg(hover_bg(t)))
                    .when(highlighted, |el| el.border_1().border_color(c(t.accent)))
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
                        let _ = this.cmd_tx.send(DaemonCommand::SelectModel {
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
                            .child(
                                div()
                                    .text_xs()
                                    .font_weight(if active {
                                        FontWeight::SEMIBOLD
                                    } else {
                                        FontWeight::NORMAL
                                    })
                                    .text_color(c(if active { t.accent } else { t.text }))
                                    .child(truncate_chars(&label, 30)),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(c(t.text_3))
                                    .child(truncate_chars(&qid, 34)),
                            ),
                    )
                    .child(
                        div()
                            .flex_none()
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
        if ranked.is_empty() {
            rows = rows.child(
                div()
                    .px_3()
                    .py_2()
                    .text_xs()
                    .text_color(c(t.text_3))
                    .child("No matching models."),
            );
        }

        let pop_w = (viewport_w - 32.0).clamp(300.0, 400.0);
        let list_max_h = (viewport_h - 290.0).clamp(110.0, 270.0);
        div()
            .id("model-popover-card")
            .absolute()
            .bottom(px(92.0))
            .right(px(24.0))
            .w(px(pop_w))
            .max_h(px((viewport_h - 108.0).max(200.0)))
            .p_3()
            .rounded(px(14.0))
            .bg(c(t.glass_solid))
            .border_1()
            .border_color(c(t.line_strong))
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
                            .text_xs()
                            .child(div().text_color(c(t.ok)).child(glyphs::ACTIVE))
                            .child(
                                div()
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(c(t.text))
                                    .child(truncate_chars(&current_key, 24)),
                            )
                            .child(
                                div()
                                    .px_1p5()
                                    .py_0p5()
                                    .rounded(px(999.0))
                                    .bg(c(t.ok_soft))
                                    .text_color(c(t.ok))
                                    .child(route_badge),
                            ),
                    )
                    .child(
                        div()
                            .id("pop-refresh-models")
                            .px_2()
                            .py_0p5()
                            .rounded(px(6.0))
                            .bg(c(t.surface))
                            .hover(|s| s.bg(hover_bg(t)))
                            .text_xs()
                            .text_color(c(t.text_3))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                cx.stop_propagation();
                                let _ = this.cmd_tx.send(DaemonCommand::RefreshModels);
                                cx.notify();
                            }))
                            .child("↻"),
                    ),
            )
            .child(
                div()
                    .id("model-search-input")
                    .px_3()
                    .py_1p5()
                    .rounded(px(8.0))
                    .bg(c(t.code))
                    .border_1()
                    .border_color(c(t.accent))
                    .text_xs()
                    .text_color(c(if is_ph { t.text_3 } else { t.text }))
                    .cursor_text()
                    .on_click(cx.listener(|this, _, window, cx| {
                        cx.stop_propagation();
                        this.active_input = ActiveInput::ModelSearch;
                        window.focus(&this.focus_handle, cx);
                        cx.notify();
                    }))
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
                    .pt_1()
                    .border_t_1()
                    .border_color(c(t.line))
                    .flex()
                    .items_center()
                    .justify_between()
                    .text_xs()
                    .text_color(c(t.text_3))
                    .child(if total_matches == self.state.models.len() {
                        format!(
                            "Showing {} of {} models",
                            ranked.len(),
                            self.state.models.len()
                        )
                    } else {
                        format!(
                            "Showing {} of {} matching ({} total)",
                            ranked.len(),
                            total_matches,
                            self.state.models.len()
                        )
                    })
                    .child("↑↓ Enter"),
            )
    }

    fn render_composer_plus_popover(
        &self,
        t: ThemeTokens,
        viewport_w: f32,
        sidebar_w: f32,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let mut rows = div().flex().flex_col().gap_1();
        let actions: [(&str, &str, &str); 5] = [
            ("plus-diff", "Inspect Git Diff", "Open Diff Multibuffer drawer"),
            ("plus-term", "Open Terminal", "Launch embedded PTY shell"),
            ("plus-pty-attach", "Attach Terminal Tail", "Insert recent PTY output into prompt"),
            ("plus-fleet", "Open Fleet Cockpit", "Monitor contracts & agent workers"),
            ("plus-rewind", "Preview Session Rewind", "Plan rollback of files / conversation"),
        ];
        for (id, title, desc) in actions {
            rows = rows.child(
                div()
                    .id(id)
                    .px_3()
                    .py_2()
                    .rounded(px(8.0))
                    .hover(|s| s.bg(hover_bg(t)))
                    .flex()
                    .flex_col()
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.state.close_all_popovers();
                        match id {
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
                                    this.state.right_panel = RightPanel::Diff;
                                    let _ = this.cmd_tx.send(DaemonCommand::PreviewRewind {
                                        session_id: sid,
                                        scope: "both".into(),
                                    });
                                } else {
                                    this.state.status_notice =
                                        Some("Open an active chat session to preview rewind.".into());
                                }
                            }
                            _ => {}
                        }
                        cx.notify();
                    }))
                    .child(div().text_xs().text_color(c(t.text)).child(title))
                    .child(div().text_xs().text_color(c(t.text_3)).child(desc)),
            );
        }

        let pop_w = (viewport_w - 32.0).clamp(240.0, 280.0);
        let left_x = (sidebar_w + 16.0).min((viewport_w - pop_w - 16.0).max(8.0));
        div()
            .id("composer-plus-card")
            .absolute()
            .bottom(px(92.0))
            .left(px(left_x))
            .w(px(pop_w))
            .p_2()
            .rounded(px(12.0))
            .bg(c(t.glass_solid))
            .border_1()
            .border_color(c(t.line_strong))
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
        let sse = match self.state.sse_status {
            SseLaneStatus::Live => "SSE Live",
            SseLaneStatus::Connecting => "SSE Connecting",
            SseLaneStatus::Reconnecting => "SSE Reconnecting",
        };
        let running = self.state.active_fleet_count();
        let waiting = self.state.attention_count();

        let menu_row = |id: &'static str, label: &'static str, right: &'static str| {
            div()
                .id(id)
                .px_3()
                .py_2()
                .rounded(px(8.0))
                .hover(|s| s.bg(hover_bg(t)))
                .flex()
                .items_center()
                .justify_between()
                .text_xs()
                .text_color(c(t.text))
                .cursor_pointer()
                .child(label)
                .child(div().text_color(c(t.text_3)).child(right))
        };

        div()
            .id("account-popover-card")
            .absolute()
            .bottom(px(62.0))
            .left(px(12.0))
            .w(px(268.0))
            .p_2()
            .rounded(px(14.0))
            .bg(c(t.glass_solid))
            .border_1()
            .border_color(c(t.line_strong))
            .flex()
            .flex_col()
            .gap_1()
            .on_click(cx.listener(|_, _, _, cx| {
                cx.stop_propagation();
            }))
            .child(
                div()
                    .px_3()
                    .py_2()
                    .border_b_1()
                    .border_color(c(t.line))
                    .flex()
                    .flex_col()
                    .gap_0p5()
                    .child(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(c(t.text))
                            .child(format!("Operator · Daemon {ver}")),
                    )
                    .child(
                        div()
                            .text_xs()
                            .text_color(c(t.text_3))
                            .child(format!("{sse} · {running} running · {waiting} waiting")),
                    ),
            )
            .child(
                menu_row("acct-settings", "Settings", "12 topics").on_click(cx.listener(
                    |this, _, _, cx| {
                        this.state.close_all_popovers();
                        this.state.settings_open = true;
                        let _ = this.cmd_tx.send(DaemonCommand::RefreshExtended);
                        cx.notify();
                    },
                )),
            )
            .child(
                menu_row("acct-waiting", "Waiting for you", "Work").on_click(cx.listener(
                    |this, _, _, cx| {
                        this.state.close_all_popovers();
                        this.state.active_section = NavSection::Work;
                        this.state.work_tab = WorkTab::Approvals;
                        cx.notify();
                    },
                )),
            )
            .child(
                menu_row("acct-checkins", "Proactive Check-ins", "Personal").on_click(
                    cx.listener(|this, _, _, cx| {
                        this.state.close_all_popovers();
                        this.state.active_section = NavSection::Personal;
                        this.state.personal_tab = PersonalTab::CheckIns;
                        let _ = this.cmd_tx.send(DaemonCommand::RefreshExtended);
                        cx.notify();
                    }),
                ),
            )
            .child(
                menu_row("acct-devices", "Devices & Phone Node", "Places").on_click(cx.listener(
                    |this, _, _, cx| {
                        this.state.close_all_popovers();
                        this.state.active_section = NavSection::Places;
                        this.state.places_tab = PlacesTab::Devices;
                        let _ = this.cmd_tx.send(DaemonCommand::RefreshExtended);
                        cx.notify();
                    },
                )),
            )
            .child(
                menu_row("acct-daemon", "Daemon & Diagnostics", "Settings").on_click(cx.listener(
                    |this, _, _, cx| {
                        this.state.close_all_popovers();
                        this.state.settings_open = true;
                        this.state.settings_page = SettingsPage::Daemon;
                        let _ = this.cmd_tx.send(DaemonCommand::RefreshExtended);
                        cx.notify();
                    },
                )),
            )
            .child(
                menu_row("acct-theme", "Switch Theme", self.state.theme_mode.label()).on_click(
                    cx.listener(|this, _, _, cx| {
                        this.state.theme_mode = this.state.theme_mode.next();
                        cx.notify();
                    }),
                ),
            )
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
