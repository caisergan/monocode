//! SwarmSheet: dedicated interactive Antigravity `/swarm` control plane folded
//! into the SwarmDock ledge. Features Board (workstreams, roster, chronological
//! feed, markdown reader), Topology (convex ellipse pill-node graph + peer
//! exchanges), Member inspector (Activity & Brief), and an anchored
//! "Stop entire swarm?" confirmation popover.
use super::*;
use crate::{
    conversation::swarm_dock::{swarm_amber, swarm_amber_ink, swarm_rose, swarm_rose_ink},
    markdown::{self, MarkdownRow, Part, Tone},
    markdown_model,
    reveal::Tween,
    shell::live_agents::live_elapsed,
    transcript::mascot::subagent_face,
};
use gpui::{Bounds, Corners, Edges, PathBuilder, Pixels, Point, point, size};
use monocode_core::{
    context::format_tokens,
    tool::{
        ToolState,
        swarm::{
            SwarmMember, SwarmMemberRole, SwarmMemberState, SwarmPost, SwarmPostKind, SwarmState,
            SwarmStatus, SwarmWorkstream, SwarmWorkstreamStatus,
        },
    },
};
use std::{collections::BTreeMap, rc::Rc};

const OPEN_MS: f32 = 300.;
const OPEN_EASE: (f32, f32, f32, f32) = (0.22, 1., 0.36, 1.);
const CLOSE_MS: f32 = 190.;
const CLOSE_EASE: (f32, f32, f32, f32) = (0.4, 0., 0.2, 1.);
const RADIUS: f32 = 10.;
const SHEET_INSET: f32 = 14.;

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub(super) enum SwarmTab {
    #[default]
    Board,
    Topology,
    Member,
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum MemberSubTab {
    #[default]
    Activity,
    Brief,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum StopAnchor {
    Header,
    Dock,
    Composer,
}

pub(super) struct SwarmSheet {
    pub(super) open: bool,
    pub(super) expanded: bool,
    pub(super) tab: SwarmTab,
    member_subtab: MemberSubTab,
    pub(super) follow: bool,
    pub(super) selected_seq: Option<u64>,
    pub(super) selected_member: Option<String>,
    filter_member: Option<String>,
    filter_workstream: Option<String>,
    hovered_node: Option<String>,
    pub(super) stop_confirm: Option<StopAnchor>,
    fold: Option<Tween>,
    overlay: AnchorSlot,
    header_stop_anchor: AnchorSlot,
    markdown_cache: std::cell::RefCell<Option<(String, String, Rc<Vec<MarkdownRow>>)>>,
}

impl Default for SwarmSheet {
    fn default() -> Self {
        Self {
            open: false,
            expanded: false,
            tab: SwarmTab::Board,
            member_subtab: MemberSubTab::Activity,
            follow: true,
            selected_seq: None,
            selected_member: None,
            filter_member: None,
            filter_workstream: None,
            hovered_node: None,
            stop_confirm: None,
            fold: None,
            overlay: AnchorSlot::default(),
            header_stop_anchor: AnchorSlot::default(),
            markdown_cache: Default::default(),
        }
    }
}

impl Conversation {
    pub(crate) fn swarm_sheet_open(&self) -> bool {
        self.swarm_sheet.open && self.swarm.is_some()
    }

    pub(crate) fn swarm_stop_confirm_open(&self) -> bool {
        self.swarm_sheet.stop_confirm.is_some()
    }

    pub(crate) fn toggle_swarm_sheet(&mut self, cx: &mut Context<Self>) {
        if self.swarm.is_none() {
            return;
        }
        if self.swarm_sheet.open {
            self.close_swarm_sheet(cx);
        } else {
            self.open_swarm_sheet(SwarmTab::Board, cx);
        }
    }

    pub(super) fn open_swarm_sheet(&mut self, tab: SwarmTab, cx: &mut Context<Self>) {
        if self.swarm.is_none() {
            return;
        }
        self.close_subagent_sheet(cx);
        self.swarm_sheet.open = true;
        self.swarm_sheet.tab = tab;
        self.swarm_unread = 0;
        if let Some(swarm) = &self.swarm {
            if self.swarm_sheet.selected_seq.is_none() {
                self.swarm_sheet.selected_seq = swarm.posts.last().map(|p| p.seq);
            }
            if self.swarm_sheet.selected_member.is_none() {
                self.swarm_sheet.selected_member = swarm
                    .members
                    .iter()
                    .find(|m| m.state == SwarmMemberState::Working)
                    .or_else(|| swarm.members.first())
                    .map(|m| m.name.clone());
            }
        }
        self.note_subagents_changed(cx);
        cx.notify();
    }

    pub(crate) fn open_swarm_member(&mut self, name: &str, cx: &mut Context<Self>) {
        self.swarm_sheet.selected_member = Some(name.to_owned());
        self.open_swarm_sheet(SwarmTab::Member, cx);
    }

    pub(crate) fn close_swarm_sheet(&mut self, cx: &mut Context<Self>) {
        if !self.swarm_sheet.open {
            return;
        }
        self.swarm_sheet.open = false;
        if self.swarm_sheet.stop_confirm == Some(StopAnchor::Header) {
            self.swarm_sheet.stop_confirm = None;
        }
        self.note_subagents_changed(cx);
        cx.notify();
    }

    pub(crate) fn request_stop_swarm(&mut self, anchor: StopAnchor, cx: &mut Context<Self>) {
        if !self.has_active_swarm() {
            self.stop(cx);
            return;
        }
        self.swarm_sheet.stop_confirm = Some(anchor);
        cx.notify();
    }

    pub(crate) fn dismiss_stop_swarm(&mut self, cx: &mut Context<Self>) {
        if self.swarm_sheet.stop_confirm.take().is_some() {
            cx.notify();
        }
    }

    pub(super) fn confirm_stop_swarm(&mut self, cx: &mut Context<Self>) {
        self.swarm_sheet.stop_confirm = None;
        if let Some(swarm) = self.swarm.as_mut() {
            swarm.stop_all();
            if let Some(last) = swarm.posts.last() {
                self.swarm_sheet.selected_seq = Some(last.seq);
            }
        }
        self.stop(cx);
        self.note_subagents_changed(cx);
        cx.notify();
    }

    fn prefill_swarm_reply(&mut self, mention: &str, window: &mut Window, cx: &mut Context<Self>) {
        let prefix = format!("@{mention} ");
        self.input.update(cx, |input, cx| {
            let trimmed = input.content.trim_start();
            if !trimmed.starts_with(&prefix) {
                let next = if trimmed.is_empty() {
                    prefix
                } else {
                    format!("{prefix}{trimmed}")
                };
                input.set_text(next, cx);
            }
        });
        window.focus(&self.input.focus_handle(cx), cx);
        cx.notify();
    }

    pub(super) fn step_swarm_sheet(&mut self, window: &Window, cx: &mut Context<Self>) {
        let now = Instant::now();
        let reduced = cx.reduce_motion();
        let open = self.swarm_sheet_open();
        let fold = self
            .swarm_sheet
            .fold
            .unwrap_or_else(|| Tween::settled(0., now))
            .toward(
                if open { 1. } else { 0. },
                if open { OPEN_MS } else { CLOSE_MS },
                if open { OPEN_EASE } else { CLOSE_EASE },
                reduced,
                now,
            );
        self.swarm_sheet.fold = Some(fold);
        if !fold.done(now) {
            window.request_animation_frame();
        } else if !open && fold.to <= 0. {
            self.swarm_sheet.fold = None;
        }
    }

    /// Anchored confirmation popover (`PromptCacheSendConfirm` pattern) floating
    /// directly over whichever Stop trigger was clicked.
    pub(super) fn swarm_stop_confirm_popover(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let anchor_kind = self.swarm_sheet.stop_confirm?;
        let swarm = self.swarm.as_ref()?;
        let (slot, side) = match anchor_kind {
            StopAnchor::Header => (self.swarm_sheet.header_stop_anchor.clone(), Side::Bottom),
            StopAnchor::Dock => (self.swarm_dock.stop_anchor.clone(), Side::Top),
            StopAnchor::Composer => (self.prompt_cache.send_area.clone(), Side::Top),
        };
        let active_workers = swarm
            .members
            .iter()
            .filter(|m| {
                m.role != SwarmMemberRole::Coordinator && m.state == SwarmMemberState::Working
            })
            .count();
        let summary = if active_workers > 0 {
            format!(
                "Halts the coordinator agent and {active_workers} active {} ({} members total). In-progress edits will be cancelled.",
                if active_workers == 1 {
                    "worker"
                } else {
                    "workers"
                },
                swarm.members.len()
            )
        } else {
            format!(
                "Halts the coordinator agent and all {} standing-by swarm members.",
                swarm.members.len()
            )
        };
        let pills: Vec<AnyElement> = swarm
            .members
            .iter()
            .filter(|m| m.state != SwarmMemberState::Retired)
            .take(8)
            .map(|member| {
                let working = member.state == SwarmMemberState::Working;
                div()
                    .flex()
                    .items_center()
                    .gap(px(4.))
                    .rounded(px(5.))
                    .border_1()
                    .border_color(if working {
                        swarm_amber(0.32)
                    } else {
                        content(0.1)
                    })
                    .bg(content(0.05))
                    .px(px(6.))
                    .py(px(2.))
                    .text_size(px(11.))
                    .text_color(content(0.8))
                    .child(subagent_face(
                        &member.name,
                        member.state.to_run_state(),
                        11.,
                    ))
                    .child(format!("@{}", member.name))
                    .when(working, |d| {
                        d.child(div().size(px(5.)).rounded_full().bg(swarm_amber(1.)))
                    })
                    .into_any_element()
            })
            .collect();

        let this = cx.entity().downgrade();
        Some(
            popover("swarm-stop-confirm-popover", Anchor::Slot(slot))
                .side(side)
                .align(Align::End)
                .width(316.)
                .padding(12.)
                .on_dismiss(move |_, cx| {
                    let _ = this.update(cx, |this, cx| this.dismiss_stop_swarm(cx));
                })
                .child(
                    div()
                        .id("swarm-stop-confirm")
                        .debug_selector(|| "swarm-stop-confirm".into())
                        .role(Role::AlertDialog)
                        .aria_label("Stop entire swarm?")
                        .flex()
                        .flex_col()
                        .gap(px(10.))
                        .text_size(px(12.))
                        .line_height(px(16.))
                        .text_color(content(1.))
                        .child(
                            div()
                                .child(
                                    div()
                                        .font_weight(gpui::FontWeight::MEDIUM)
                                        .child("Stop entire swarm?"),
                                )
                                .child(
                                    div()
                                        .mt(px(4.))
                                        .text_size(px(11.))
                                        .text_color(content(0.6))
                                        .child(summary),
                                ),
                        )
                        .when(!pills.is_empty(), |d| {
                            d.child(div().flex().flex_wrap().gap(px(4.)).children(pills))
                        })
                        .child(
                            div()
                                .flex()
                                .justify_end()
                                .gap(px(8.))
                                .child(
                                    div()
                                        .id("swarm-stop-cancel")
                                        .debug_selector(|| "swarm-stop-cancel".into())
                                        .role(Role::Button)
                                        .cursor_pointer()
                                        .rounded(px(6.))
                                        .px(px(10.))
                                        .py(px(4.))
                                        .text_color(content(0.8))
                                        .hover(|s| s.bg(content(0.08)).text_color(content(1.)))
                                        .child("Cancel")
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.dismiss_stop_swarm(cx);
                                        })),
                                )
                                .child(
                                    div()
                                        .id("swarm-stop-confirm-btn")
                                        .debug_selector(|| "swarm-stop-confirm-btn".into())
                                        .role(Role::Button)
                                        .cursor_pointer()
                                        .flex()
                                        .items_center()
                                        .gap(px(5.))
                                        .rounded(px(6.))
                                        .border_1()
                                        .border_color(swarm_rose(0.55))
                                        .bg(swarm_rose(0.2))
                                        .hover(|s| s.bg(swarm_rose(0.32)))
                                        .px(px(10.))
                                        .py(px(4.))
                                        .font_weight(gpui::FontWeight::MEDIUM)
                                        .text_color(swarm_rose_ink())
                                        .child(
                                            div()
                                                .size(px(7.))
                                                .rounded(px(1.5))
                                                .bg(swarm_rose_ink()),
                                        )
                                        .child("Stop swarm & agent")
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.confirm_stop_swarm(cx);
                                        })),
                                ),
                        ),
                )
                .into_any_element(),
        )
    }

    pub(super) fn swarm_sheet(
        &mut self,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let swarm = self.swarm.clone()?;
        let fold = self.swarm_sheet.fold?;
        let now = Instant::now();
        let progress = fold.value(now).clamp(0., 1.);
        if progress <= 0. && !self.swarm_sheet.open {
            return None;
        }
        let open = self.swarm_sheet.open;
        let expanded = self.swarm_sheet.expanded;
        let overlay_slot = self.swarm_sheet.overlay.clone();
        let content_root = self.swarm_sheet_content(&swarm, cx);
        let probe = overlay_slot.layout_probe();
        let (overlay, stand) = (overlay_slot.get(), self.composer_anchor.get());
        let mut root = div().absolute().inset_0().child(probe);
        let geometry = overlay
            .zip(stand)
            .map(|(overlay, stand)| swarm_sheet_bounds(overlay, stand, expanded));
        match (overlay, geometry) {
            (Some(overlay), Some(sheet)) => {
                let backdrop = sheet.bottom() - overlay.top();
                root = root.when(open, |d| {
                    d.child(
                        div()
                            .id("swarm-sheet-backdrop")
                            .absolute()
                            .top_0()
                            .left_0()
                            .right_0()
                            .h(backdrop)
                            .occlude()
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _, _, cx| this.close_swarm_sheet(cx)),
                            ),
                    )
                });
                let height = sheet.size.height * progress;
                let clip = Bounds::new(
                    point(sheet.left(), sheet.bottom() - height),
                    size(sheet.size.width, height),
                );
                let opacity = if progress >= 1. {
                    1.
                } else {
                    0.4 + 0.6 * progress
                };
                let at = clip.origin - overlay.origin;
                root = root
                    .child(
                        div().absolute().inset_0().opacity(opacity).child(
                            canvas(
                                |_, _, _| {},
                                move |_, _, window, _| paint_swarm_glass(clip, window),
                            )
                            .size_full(),
                        ),
                    )
                    .child(
                        div()
                            .absolute()
                            .left(at.x)
                            .top(at.y)
                            .w(clip.size.width)
                            .h(clip.size.height)
                            .overflow_hidden()
                            .opacity(opacity)
                            .occlude()
                            .child(
                                div()
                                    .absolute()
                                    .left_0()
                                    .bottom_0()
                                    .w(sheet.size.width)
                                    .h(sheet.size.height)
                                    .child(content_root),
                            ),
                    );
            }
            _ => {
                window.request_animation_frame();
            }
        }
        Some(root.into_any_element())
    }

    fn swarm_sheet_content(&mut self, swarm: &SwarmState, cx: &mut Context<Self>) -> AnyElement {
        let tab = self.swarm_sheet.tab;
        let selected_member_name = self
            .swarm_sheet
            .selected_member
            .clone()
            .or_else(|| swarm.members.first().map(|m| m.name.clone()))
            .unwrap_or_else(|| "coordinator".into());

        let header = self.swarm_sheet_header(swarm, cx);
        let stats = swarm_stats_strip(swarm);
        let tabs = div()
            .id("swarm-tabs")
            .role(Role::TabList)
            .aria_label("Swarm views")
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(px(4.))
            .border_b_1()
            .border_color(content(0.08))
            .px(px(16.))
            .py(px(8.))
            .child(swarm_tab_btn(
                "swarm-tab-board",
                "Board",
                Some(swarm.posts.len().to_string()),
                tab == SwarmTab::Board,
                cx.listener(|this, _, _, cx| {
                    this.swarm_sheet.tab = SwarmTab::Board;
                    cx.notify();
                }),
            ))
            .child(swarm_tab_btn(
                "swarm-tab-topology",
                "Topology",
                Some(swarm.members.len().to_string()),
                tab == SwarmTab::Topology,
                cx.listener(|this, _, _, cx| {
                    this.swarm_sheet.tab = SwarmTab::Topology;
                    cx.notify();
                }),
            ))
            .child(swarm_tab_btn(
                "swarm-tab-member",
                "Member",
                Some(format!("@{selected_member_name}")),
                tab == SwarmTab::Member,
                cx.listener(|this, _, _, cx| {
                    this.swarm_sheet.tab = SwarmTab::Member;
                    cx.notify();
                }),
            ));

        let body = match tab {
            SwarmTab::Board => self.swarm_board_view(swarm, cx),
            SwarmTab::Topology => self.swarm_topology_view(swarm, cx),
            SwarmTab::Member => self.swarm_member_view(swarm, &selected_member_name, cx),
        };

        let footer = div()
            .flex_shrink_0()
            .flex()
            .items_center()
            .justify_between()
            .border_t_1()
            .border_color(content(0.08))
            .px(px(16.))
            .py(px(6.))
            .text_size(px(11.))
            .text_color(content(0.42))
            .child("⌥S toggle · Esc fold")
            .child(div().font_features(crate::right_panel::tabular()).child(
                match self.swarm_sheet.selected_seq {
                    Some(seq) => format!("{} posts · seq #{seq}", swarm.posts.len()),
                    None => format!("{} posts", swarm.posts.len()),
                },
            ));

        div()
            .id("swarm-sheet")
            .debug_selector(|| "swarm-sheet".into())
            .role(Role::Dialog)
            .aria_label(format!("Swarm: {}", swarm.title))
            .size_full()
            .flex()
            .flex_col()
            .text_size(px(13.))
            .text_color(content(1.))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(header)
            .child(stats)
            .child(tabs)
            .child(div().flex_1().min_h_0().flex().flex_col().child(body))
            .child(footer)
            .into_any_element()
    }

    fn swarm_sheet_header(&self, swarm: &SwarmState, cx: &mut Context<Self>) -> AnyElement {
        let active = swarm.is_active();
        let active_count = swarm.active_count();
        let waiting = swarm
            .members
            .iter()
            .filter(|m| m.state == SwarmMemberState::Waiting)
            .count();
        let stopped = swarm
            .members
            .iter()
            .filter(|m| m.state == SwarmMemberState::Stopped)
            .count();
        let retired = swarm
            .members
            .iter()
            .filter(|m| m.state == SwarmMemberState::Retired)
            .count();

        let (pill_label, pill_bg, pill_border, pill_ink) = match swarm.status {
            SwarmStatus::Stopped => (
                "Stopped".to_owned(),
                swarm_rose(0.14),
                swarm_rose(0.35),
                swarm_rose_ink(),
            ),
            SwarmStatus::Stalled => (
                "Stalled".to_owned(),
                swarm_amber(0.16),
                swarm_amber(0.4),
                swarm_amber_ink(),
            ),
            SwarmStatus::Done if active_count == 0 => (
                "Settled".to_owned(),
                content(0.06),
                content(0.12),
                content(0.65),
            ),
            _ => (
                if active_count > 0 {
                    format!("{active_count} active")
                } else {
                    "Active".to_owned()
                },
                swarm_amber(0.14),
                swarm_amber(0.35),
                swarm_amber_ink(),
            ),
        };

        let mut counts = Vec::new();
        counts.push(format!("{} members", swarm.members.len()));
        if active_count > 0 {
            counts.push(format!("{active_count} working"));
        }
        if waiting > 0 {
            counts.push(format!("{waiting} waiting"));
        }
        if stopped > 0 {
            counts.push(format!("{stopped} stopped"));
        }
        if retired > 0 {
            counts.push(format!("{retired} retired"));
        }
        if !swarm.model_summary.is_empty() {
            counts.push(swarm.model_summary.clone());
        }
        let meta = counts.join(" · ");

        let follow = self.swarm_sheet.follow;
        let expanded = self.swarm_sheet.expanded;
        let stop_slot = self.swarm_sheet.header_stop_anchor.clone();

        div()
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(px(10.))
            .border_b_1()
            .border_color(content(0.08))
            .px(px(16.))
            .py(px(12.))
            .child(
                div()
                    .size(px(28.))
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(px(8.))
                    .border_1()
                    .border_color(swarm_amber(0.32))
                    .bg(swarm_amber(0.12))
                    .child(icon("share", 14.).text_color(swarm_amber_ink())),
            )
            .child(
                div()
                    .min_w_0()
                    .flex_1()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .child(
                                div()
                                    .truncate()
                                    .text_size(px(14.))
                                    .line_height(px(20.))
                                    .font_weight(gpui::FontWeight::MEDIUM)
                                    .text_color(content(1.))
                                    .child(swarm.title.clone()),
                            )
                            .child(
                                div()
                                    .flex_shrink_0()
                                    .flex()
                                    .items_center()
                                    .gap(px(4.))
                                    .rounded_full()
                                    .border_1()
                                    .border_color(pill_border)
                                    .bg(pill_bg)
                                    .px(px(7.))
                                    .py(px(1.))
                                    .text_size(px(11.))
                                    .font_weight(gpui::FontWeight::MEDIUM)
                                    .text_color(pill_ink)
                                    .when(active, |d| {
                                        d.child(
                                            div().size(px(5.)).rounded_full().bg(swarm_amber(1.)),
                                        )
                                    })
                                    .child(pill_label),
                            ),
                    )
                    .child(
                        div()
                            .truncate()
                            .text_size(px(11.))
                            .line_height(px(16.))
                            .text_color(content(0.45))
                            .child(meta),
                    ),
            )
            .when(active, |d| {
                d.child(
                    div()
                        .id("swarm-header-stop")
                        .debug_selector(|| "swarm-header-stop".into())
                        .role(Role::Button)
                        .aria_label("Stop swarm and main agent")
                        .relative()
                        .h(px(24.))
                        .flex_shrink_0()
                        .flex()
                        .items_center()
                        .gap(px(5.))
                        .rounded(px(6.))
                        .border_1()
                        .border_color(swarm_rose(0.35))
                        .bg(swarm_rose(0.12))
                        .px(px(8.))
                        .text_size(px(11.))
                        .font_weight(gpui::FontWeight::MEDIUM)
                        .text_color(swarm_rose_ink())
                        .cursor_pointer()
                        .hover(|s| s.bg(swarm_rose(0.22)).border_color(swarm_rose(0.5)))
                        .child(stop_slot.probe())
                        .child(div().size(px(7.)).rounded(px(1.5)).bg(swarm_rose_ink()))
                        .child("Stop swarm")
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.request_stop_swarm(StopAnchor::Header, cx);
                        })),
                )
            })
            .child(
                div()
                    .id("swarm-follow")
                    .debug_selector(|| "swarm-follow".into())
                    .role(Role::Button)
                    .aria_label(if follow { "Follow on" } else { "Follow paused" })
                    .h(px(24.))
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .gap(px(4.))
                    .rounded(px(6.))
                    .border_1()
                    .px(px(8.))
                    .text_size(px(11.))
                    .cursor_pointer()
                    .when(follow, |d| {
                        d.border_color(swarm_amber(0.35))
                            .bg(swarm_amber(0.12))
                            .text_color(swarm_amber_ink())
                    })
                    .when(!follow, |d| {
                        d.border_color(content(0.1))
                            .text_color(content(0.55))
                            .hover(|s| s.bg(content(0.06)).text_color(content(0.9)))
                    })
                    .child(icon("arrow-down-circle", 12.).text_color(if follow {
                        swarm_amber_ink()
                    } else {
                        content(0.45)
                    }))
                    .child(if follow { "Follow" } else { "Paused" })
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.swarm_sheet.follow = !this.swarm_sheet.follow;
                        if this.swarm_sheet.follow
                            && let Some(last) = this.swarm.as_ref().and_then(|s| s.posts.last())
                        {
                            this.swarm_sheet.selected_seq = Some(last.seq);
                        }
                        cx.notify();
                    })),
            )
            .child(
                icon_button(
                    "swarm-expand",
                    if expanded {
                        "Restore height"
                    } else {
                        "Expand sheet"
                    },
                    if expanded {
                        "window-restore"
                    } else {
                        "window-maximize"
                    },
                )
                .on_click(cx.listener(|this, _, _, cx| {
                    this.swarm_sheet.expanded = !this.swarm_sheet.expanded;
                    cx.notify();
                })),
            )
            .child(
                icon_button("swarm-close", "Close swarm sheet (Esc)", "x").on_click(cx.listener(
                    |this, _, _, cx| {
                        this.close_swarm_sheet(cx);
                    },
                )),
            )
            .into_any_element()
    }

    fn swarm_board_view(&self, swarm: &SwarmState, cx: &mut Context<Self>) -> AnyElement {
        let filter_member = self.swarm_sheet.filter_member.as_deref();
        let filter_ws = self.swarm_sheet.filter_workstream.as_deref();

        let filtered_posts: Vec<&SwarmPost> = swarm
            .posts
            .iter()
            .filter(|post| {
                if let Some(member) = filter_member
                    && post.author != member
                    && !post.mentions.iter().any(|m| m == member)
                {
                    return false;
                }
                if let Some(ws_id) = filter_ws {
                    let ws_owners = swarm
                        .workstreams
                        .iter()
                        .find(|w| w.id == ws_id)
                        .map(|w| w.owners.as_slice())
                        .unwrap_or(&[]);
                    let matches_ws = post.workstream_id.as_deref() == Some(ws_id)
                        || ws_owners
                            .iter()
                            .any(|o| o == &post.author || post.mentions.iter().any(|m| m == o));
                    if !matches_ws {
                        return false;
                    }
                }
                true
            })
            .collect();

        let selected_post = self
            .swarm_sheet
            .selected_seq
            .and_then(|seq| filtered_posts.iter().copied().find(|p| p.seq == seq))
            .or_else(|| filtered_posts.last().copied());

        // Goal & Workstreams strip
        let workstreams_strip =
            (!swarm.goal.is_empty() || !swarm.workstreams.is_empty()).then(|| {
                div()
                    .flex_shrink_0()
                    .border_b_1()
                    .border_color(content(0.06))
                    .px(px(16.))
                    .py(px(8.))
                    .flex()
                    .flex_col()
                    .gap(px(6.))
                    .when(!swarm.goal.is_empty(), |d| {
                        d.child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .gap(px(8.))
                                .child(
                                    div()
                                        .min_w_0()
                                        .truncate()
                                        .text_size(px(12.))
                                        .text_color(content(0.7))
                                        .child(swarm.goal.clone()),
                                )
                                .when(!swarm.workstreams.is_empty(), |d| {
                                    d.child(
                                        div()
                                            .flex_shrink_0()
                                            .text_size(px(11.))
                                            .text_color(content(0.38))
                                            .child("Click stream to filter"),
                                    )
                                }),
                        )
                    })
                    .when(!swarm.workstreams.is_empty(), |d| {
                        d.child(div().flex().flex_wrap().gap(px(6.)).children(
                            swarm.workstreams.iter().map(|ws| {
                                self.workstream_pill(ws, filter_ws == Some(ws.id.as_str()), cx)
                            }),
                        ))
                    })
            });

        // Single-row Roster strip
        let roster_strip = div()
            .flex_shrink_0()
            .border_b_1()
            .border_color(content(0.06))
            .px(px(16.))
            .py(px(7.))
            .flex()
            .items_center()
            .gap(px(5.))
            .flex_wrap()
            .children(swarm.members.iter().map(|member| {
                let active_filter = filter_member == Some(member.name.as_str());
                self.roster_pill(member, active_filter, cx)
            }))
            .when(filter_member.is_some() || filter_ws.is_some(), |d| {
                d.child(
                    div()
                        .id("swarm-clear-filter")
                        .role(Role::Button)
                        .ml_auto()
                        .cursor_pointer()
                        .rounded(px(5.))
                        .px(px(6.))
                        .py(px(2.))
                        .text_size(px(11.))
                        .text_color(swarm_amber_ink())
                        .hover(|s| s.bg(swarm_amber(0.12)))
                        .child("Clear filter")
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.swarm_sheet.filter_member = None;
                            this.swarm_sheet.filter_workstream = None;
                            cx.notify();
                        })),
                )
            });

        // Posts feed
        let feed = div()
            .id("swarm-board-feed")
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .px(px(8.))
            .py(px(4.))
            .when(filtered_posts.is_empty(), |d| {
                d.child(
                    div()
                        .px(px(12.))
                        .py(px(16.))
                        .text_size(px(12.))
                        .text_color(content(0.45))
                        .child("No board posts match this filter yet."),
                )
            })
            .children(filtered_posts.iter().map(|post| {
                let selected = selected_post.is_some_and(|sel| sel.seq == post.seq);
                self.board_post_row(post, selected, cx)
            }));

        // Bottom Message Reader
        let reader = selected_post.map(|post| {
            let author = post.author.clone();
            let reply_author = author.clone();
            let inspect_author = author.clone();
            div()
                .flex_shrink_0()
                .max_h(px(168.))
                .border_t_1()
                .border_color(content(0.08))
                .bg(content(0.025))
                .px(px(16.))
                .py(px(10.))
                .flex()
                .flex_col()
                .gap(px(6.))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap(px(8.))
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(6.))
                                .text_size(px(11.))
                                .font_features(crate::right_panel::tabular())
                                .child(
                                    div()
                                        .font_weight(gpui::FontWeight::MEDIUM)
                                        .text_color(content(0.75))
                                        .child(format!("#{}", post.seq)),
                                )
                                .child(div().text_color(content(0.35)).child("·"))
                                .child(
                                    div()
                                        .font_weight(gpui::FontWeight::MEDIUM)
                                        .text_color(author_color(&author))
                                        .child(format!("@{author}")),
                                )
                                .child(div().text_color(content(0.35)).child("·"))
                                .child(
                                    div()
                                        .text_color(content(0.45))
                                        .child(post.time_label.clone()),
                                ),
                        )
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(10.))
                                .child(
                                    div()
                                        .id("swarm-reply-author")
                                        .role(Role::Button)
                                        .cursor_pointer()
                                        .rounded(px(5.))
                                        .px(px(6.))
                                        .py(px(2.))
                                        .text_size(px(11.))
                                        .text_color(content(0.65))
                                        .hover(|s| s.bg(content(0.08)).text_color(content(1.)))
                                        .child(format!("Reply @{reply_author}"))
                                        .on_click(cx.listener(move |this, _, window, cx| {
                                            this.prefill_swarm_reply(&reply_author, window, cx);
                                        })),
                                )
                                .child(
                                    div()
                                        .id("swarm-inspect-author")
                                        .role(Role::Button)
                                        .cursor_pointer()
                                        .flex()
                                        .items_center()
                                        .gap(px(3.))
                                        .rounded(px(5.))
                                        .px(px(6.))
                                        .py(px(2.))
                                        .text_size(px(11.))
                                        .text_color(content(0.65))
                                        .hover(|s| s.bg(content(0.08)).text_color(content(1.)))
                                        .child("Inspect")
                                        .child(icon("external-link", 11.).text_color(content(0.5)))
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.open_swarm_member(&inspect_author, cx);
                                        })),
                                ),
                        ),
                )
                .child(
                    div()
                        .id("swarm-reader-body")
                        .flex_1()
                        .min_h_0()
                        .overflow_y_scroll()
                        .child(self.swarm_markdown(&post.body)),
                )
        });

        div()
            .flex_1()
            .min_h_0()
            .flex()
            .flex_col()
            .children(workstreams_strip)
            .child(roster_strip)
            .child(feed)
            .children(reader)
            .into_any_element()
    }

    fn workstream_pill(
        &self,
        ws: &SwarmWorkstream,
        selected: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let dot_color: gpui::Hsla = match ws.status {
            SwarmWorkstreamStatus::Done => gpui::rgb(0x34d399).into(),
            SwarmWorkstreamStatus::Review => gpui::rgb(0x38bdf8).into(),
            SwarmWorkstreamStatus::Blocked => gpui::rgb(0xf87171).into(),
            SwarmWorkstreamStatus::Working => swarm_amber(1.),
        };
        let ws_id = ws.id.clone();
        let squares = (0..ws.total.min(6)).map(|ix| {
            let filled = ix < ws.done;
            div().size(px(6.)).rounded(px(1.5)).bg(if filled {
                gpui::rgb(0x34d399).into()
            } else {
                content(0.18)
            })
        });
        div()
            .id(SharedString::from(format!("swarm-ws-{}", ws.id)))
            .role(Role::Button)
            .cursor_pointer()
            .flex()
            .items_center()
            .gap(px(6.))
            .rounded(px(6.))
            .border_1()
            .px(px(8.))
            .py(px(3.))
            .text_size(px(11.))
            .when(selected, |d| {
                d.border_color(swarm_amber(0.45))
                    .bg(swarm_amber(0.12))
                    .text_color(content(1.))
            })
            .when(!selected, |d| {
                d.border_color(content(0.08))
                    .bg(content(0.03))
                    .text_color(content(0.75))
                    .hover(|s| s.bg(content(0.07)).text_color(content(1.)))
            })
            .child(div().size(px(6.)).rounded_full().bg(dot_color))
            .child(ws.title.clone())
            .child(div().flex().items_center().gap(px(2.)).children(squares))
            .child(
                div()
                    .font_features(crate::right_panel::tabular())
                    .text_color(content(0.45))
                    .child(format!("{}/{}", ws.done, ws.total)),
            )
            .on_click(cx.listener(move |this, _, _, cx| {
                if this.swarm_sheet.filter_workstream.as_deref() == Some(ws_id.as_str()) {
                    this.swarm_sheet.filter_workstream = None;
                } else {
                    this.swarm_sheet.filter_workstream = Some(ws_id.clone());
                }
                cx.notify();
            }))
            .into_any_element()
    }

    fn roster_pill(
        &self,
        member: &SwarmMember,
        selected: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let name = member.name.clone();
        let filter_name = name.clone();
        let inspect_name = name.clone();
        let working = member.state == SwarmMemberState::Working;
        let state_color = match member.state {
            SwarmMemberState::Working => swarm_amber_ink(),
            SwarmMemberState::Stopped => swarm_rose_ink(),
            SwarmMemberState::Retired => content(0.32),
            SwarmMemberState::Waiting => content(0.42),
        };
        div()
            .id(SharedString::from(format!("swarm-roster-{name}")))
            .flex()
            .items_center()
            .gap(px(4.))
            .rounded(px(6.))
            .border_1()
            .px(px(6.))
            .py(px(3.))
            .text_size(px(11.))
            .when(selected, |d| {
                d.border_color(swarm_amber(0.45))
                    .bg(swarm_amber(0.14))
                    .text_color(content(1.))
            })
            .when(!selected, |d| {
                d.border_color(if working {
                    swarm_amber(0.28)
                } else {
                    content(0.08)
                })
                .bg(content(0.03))
                .text_color(content(0.8))
                .hover(|s| s.bg(content(0.07)))
            })
            .cursor_pointer()
            .child(subagent_face(&name, member.state.to_run_state(), 13.))
            .child(
                div()
                    .font_weight(gpui::FontWeight::MEDIUM)
                    .child(name.clone()),
            )
            .when(member.role == SwarmMemberRole::Coordinator, |d| {
                d.child(
                    div()
                        .text_size(px(10.))
                        .text_color(swarm_amber_ink())
                        .child("★"),
                )
            })
            .when_some(member.workspace.badge(), |d, badge| {
                d.child(
                    div()
                        .rounded(px(3.))
                        .bg(content(0.08))
                        .px(px(4.))
                        .text_size(px(9.))
                        .text_color(content(0.55))
                        .child(badge),
                )
            })
            .child(div().text_color(state_color).child(member.state.label()))
            .child(
                div()
                    .id(SharedString::from(format!("swarm-roster-open-{name}")))
                    .role(Role::Button)
                    .ml(px(1.))
                    .p(px(1.))
                    .rounded(px(3.))
                    .hover(|s| s.bg(content(0.12)))
                    .child(icon("external-link", 10.).text_color(content(0.45)))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        cx.stop_propagation();
                        this.open_swarm_member(&inspect_name, cx);
                    })),
            )
            .on_click(cx.listener(move |this, _, _, cx| {
                if this.swarm_sheet.filter_member.as_deref() == Some(filter_name.as_str()) {
                    this.swarm_sheet.filter_member = None;
                } else {
                    this.swarm_sheet.filter_member = Some(filter_name.clone());
                }
                cx.notify();
            }))
            .into_any_element()
    }

    fn board_post_row(
        &self,
        post: &SwarmPost,
        selected: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let seq = post.seq;
        let short_time: String = post.time_label.chars().take(5).collect();
        let snippet: String = post
            .body
            .lines()
            .next()
            .unwrap_or("")
            .chars()
            .take(140)
            .collect();
        let kind_badge = match post.kind {
            SwarmPostKind::Done => Some(("[done]", gpui::rgb(0x34d399).into())),
            SwarmPostKind::Review => Some(("[review]", swarm_amber_ink())),
            SwarmPostKind::Stall => Some(("[stall]", swarm_amber_ink())),
            SwarmPostKind::Stopped => Some(("[stopped]", swarm_rose_ink())),
            _ => None,
        };
        div()
            .id(SharedString::from(format!("swarm-post-{seq}")))
            .role(Role::ListItem)
            .cursor_pointer()
            .flex()
            .items_center()
            .gap(px(8.))
            .rounded(px(6.))
            .px(px(8.))
            .py(px(5.))
            .text_size(px(12.))
            .when(selected, |d| d.bg(content(0.09)))
            .when(!selected, |d| d.hover(|s| s.bg(content(0.045))))
            .child(
                div()
                    .w(px(26.))
                    .flex_shrink_0()
                    .font_features(crate::right_panel::tabular())
                    .text_size(px(11.))
                    .text_color(content(0.38))
                    .child(format!("#{seq}")),
            )
            .child(
                div()
                    .w(px(36.))
                    .flex_shrink_0()
                    .font_features(crate::right_panel::tabular())
                    .text_size(px(11.))
                    .text_color(content(0.38))
                    .child(short_time),
            )
            .child(
                div()
                    .w(px(96.))
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .gap(px(5.))
                    .child(subagent_face(
                        &post.author,
                        monocode_core::tool::tasks::RunState::Done,
                        12.,
                    ))
                    .child(
                        div()
                            .truncate()
                            .font_weight(gpui::FontWeight::MEDIUM)
                            .text_color(author_color(&post.author))
                            .child(post.author.clone()),
                    ),
            )
            .when_some(kind_badge, |d, (tag, color)| {
                d.child(
                    div()
                        .flex_shrink_0()
                        .text_size(px(11.))
                        .font_weight(gpui::FontWeight::MEDIUM)
                        .text_color(color)
                        .child(tag),
                )
            })
            .child(
                div()
                    .min_w_0()
                    .flex_1()
                    .truncate()
                    .text_color(if selected {
                        content(0.92)
                    } else {
                        content(0.68)
                    })
                    .child(snippet),
            )
            .on_click(cx.listener(move |this, _, _, cx| {
                this.swarm_sheet.selected_seq = Some(seq);
                this.swarm_sheet.follow = false;
                cx.notify();
            }))
            .into_any_element()
    }

    fn swarm_topology_view(&self, swarm: &SwarmState, cx: &mut Context<Self>) -> AnyElement {
        // Compute directed message counts (from -> to) and latest post per pair.
        let mut edges: BTreeMap<(String, String), (usize, u64, String)> = BTreeMap::new();
        for post in &swarm.posts {
            for target in &post.mentions {
                if target == "all" || target == &post.author {
                    continue;
                }
                if !swarm.members.iter().any(|m| &m.name == target) {
                    continue;
                }
                let entry = edges
                    .entry((post.author.clone(), target.clone()))
                    .or_insert_with(|| (0, post.seq, String::new()));
                entry.0 += 1;
                entry.1 = post.seq;
                entry.2 = post
                    .body
                    .lines()
                    .next()
                    .unwrap_or("")
                    .chars()
                    .take(72)
                    .collect();
            }
        }

        // Convex ellipse positions in normalized [0..1] space: coordinator at top.
        let n = swarm.members.len().max(1);
        let mut positions: Vec<(&SwarmMember, f32, f32)> = Vec::with_capacity(n);
        for (ix, member) in swarm.members.iter().enumerate() {
            let angle =
                -std::f32::consts::FRAC_PI_2 + (ix as f32 / n as f32) * std::f32::consts::TAU;
            let nx = 0.5 + 0.34 * angle.cos();
            let ny = 0.5 + 0.33 * angle.sin();
            positions.push((member, nx, ny));
        }

        struct TopologyEdge {
            fx: f32,
            fy: f32,
            tx: f32,
            ty: f32,
            peer: bool,
            count: usize,
            has_reverse: bool,
            active: bool,
        }
        let hovered = self.swarm_sheet.hovered_node.clone();
        let canvas_edges: Vec<TopologyEdge> = edges
            .iter()
            .filter_map(|((from, to), (count, _, _))| {
                let (_, fx, fy) = positions.iter().find(|(m, _, _)| &m.name == from)?;
                let (_, tx, ty) = positions.iter().find(|(m, _, _)| &m.name == to)?;
                let peer = from != "coordinator" && to != "coordinator";
                let has_reverse = edges.contains_key(&(to.clone(), from.clone()));
                let active = hovered.as_deref().is_none_or(|h| h == from || h == to);
                Some(TopologyEdge {
                    fx: *fx,
                    fy: *fy,
                    tx: *tx,
                    ty: *ty,
                    peer,
                    count: *count,
                    has_reverse,
                    active,
                })
            })
            .collect();

        // Canvas for Bezier curves, arrowheads, and edge-count badges.
        let graph_canvas = canvas(
            |_, _, _| {},
            move |bounds, _, window, cx| {
                let w = f32::from(bounds.size.width);
                let h = f32::from(bounds.size.height);
                if w < 60. || h < 60. {
                    return;
                }
                const HALF_W: f32 = 58.;
                const HALF_H: f32 = 20.;
                for edge in &canvas_edges {
                    let TopologyEdge {
                        fx,
                        fy,
                        tx,
                        ty,
                        peer,
                        count,
                        has_reverse,
                        active,
                    } = *edge;
                    let p0 = point(bounds.left() + px(fx * w), bounds.top() + px(fy * h));
                    let p1 = point(bounds.left() + px(tx * w), bounds.top() + px(ty * h));
                    let dx = f32::from(p1.x - p0.x);
                    let dy = f32::from(p1.y - p0.y);
                    let dist = (dx * dx + dy * dy).sqrt().max(1.);
                    let ux = dx / dist;
                    let uy = dy / dist;
                    let nx = -uy;
                    let ny = ux;
                    let curve = if has_reverse { 26. } else { 14. };
                    let ctrl = point(
                        px((f32::from(p0.x) + f32::from(p1.x)) * 0.5 + nx * curve),
                        px((f32::from(p0.y) + f32::from(p1.y)) * 0.5 + ny * curve),
                    );
                    let s_pad = rect_edge_distance(ux, uy, HALF_W + 4., HALF_H + 4.);
                    let e_pad = rect_edge_distance(ux, uy, HALF_W + 7., HALF_H + 7.);
                    let t_start = (s_pad / dist).clamp(0.05, 0.35);
                    let t_end = (1. - e_pad / dist).clamp(0.65, 0.95);

                    let mut stroke_color: gpui::Hsla = if peer {
                        swarm_amber(if active { 0.85 } else { 0.16 })
                    } else {
                        gpui::rgb(0x38bdf8).into()
                    };
                    if !peer {
                        stroke_color.a = if active { 0.65 } else { 0.12 };
                    }

                    let steps = 20usize;
                    if peer {
                        // Dashed quadratic Bezier segments for peer handoffs.
                        for i in (0..steps).step_by(2) {
                            let t0 = t_start + (t_end - t_start) * (i as f32 / steps as f32);
                            let t1 = t_start
                                + (t_end - t_start) * (((i + 1).min(steps)) as f32 / steps as f32);
                            let a = quad_point(p0, ctrl, p1, t0);
                            let b = quad_point(p0, ctrl, p1, t1);
                            let mut seg = PathBuilder::stroke(px(1.5));
                            seg.move_to(a);
                            seg.line_to(b);
                            if let Ok(path) = seg.build() {
                                window.paint_path(path, stroke_color);
                            }
                        }
                    } else {
                        let mut line = PathBuilder::stroke(px(1.5));
                        for i in 0..=steps {
                            let t = t_start + (t_end - t_start) * (i as f32 / steps as f32);
                            let pt = quad_point(p0, ctrl, p1, t);
                            if i == 0 {
                                line.move_to(pt);
                            } else {
                                line.line_to(pt);
                            }
                        }
                        if let Ok(path) = line.build() {
                            window.paint_path(path, stroke_color);
                        }
                    }

                    // Directional arrowhead at t_end.
                    let tip = quad_point(p0, ctrl, p1, t_end);
                    let prev = quad_point(p0, ctrl, p1, (t_end - 0.06).max(t_start));
                    let adx = f32::from(tip.x - prev.x);
                    let ady = f32::from(tip.y - prev.y);
                    let alen = (adx * adx + ady * ady).sqrt().max(1.);
                    let aux = adx / alen;
                    let auy = ady / alen;
                    let left_wing = point(
                        tip.x - px(aux * 7. - auy * 3.5),
                        tip.y - px(auy * 7. + aux * 3.5),
                    );
                    let right_wing = point(
                        tip.x - px(aux * 7. + auy * 3.5),
                        tip.y - px(auy * 7. - aux * 3.5),
                    );
                    let mut arrow = PathBuilder::fill();
                    arrow.move_to(tip);
                    arrow.line_to(left_wing);
                    arrow.line_to(right_wing);
                    arrow.close();
                    if let Ok(path) = arrow.build() {
                        window.paint_path(path, stroke_color);
                    }

                    // Midpoint count circle + centered count label.
                    let mid = quad_point(p0, ctrl, p1, 0.5);
                    let badge = Bounds::new(
                        point(mid.x - px(9.), mid.y - px(9.)),
                        size(px(18.), px(18.)),
                    );
                    window.paint_quad(
                        gpui::fill(badge, background_base())
                            .corner_radii(px(9.))
                            .border_widths(px(1.))
                            .border_color(stroke_color),
                    );
                    let label = count.to_string();
                    let label_line = window.text_system().shape_line(
                        label.clone().into(),
                        px(10.),
                        &[gpui::TextRun {
                            len: label.len(),
                            font: gpui::font(crate::fonts::mono()),
                            color: stroke_color,
                            background_color: None,
                            underline: None,
                            strikethrough: None,
                        }],
                        None,
                    );
                    let text_origin = mid - point(label_line.width * 0.5, px(5.5));
                    let _ = label_line.paint(
                        text_origin,
                        px(10.),
                        gpui::TextAlign::Left,
                        None,
                        window,
                        cx,
                    );
                }
            },
        )
        .absolute()
        .inset_0();

        // Positioned interactive pill nodes + midpoint count labels over the canvas.
        let node_elements: Vec<AnyElement> = positions
            .iter()
            .map(|(member, nx, ny)| {
                let name = member.name.clone();
                let click_name = name.clone();
                let hover_name = name.clone();
                let working = member.state == SwarmMemberState::Working;
                let dimmed = hovered.as_deref().is_some_and(|h| {
                    h != name
                        && !edges.contains_key(&(h.to_owned(), name.clone()))
                        && !edges.contains_key(&(name.clone(), h.to_owned()))
                });
                let sub = match member.workspace.badge() {
                    Some(ws) => format!("{} · {ws}", member.state.label()),
                    None => member.state.label().to_owned(),
                };
                div()
                    .id(SharedString::from(format!("swarm-topo-node-{name}")))
                    .role(Role::Button)
                    .cursor_pointer()
                    .absolute()
                    .left(gpui::relative(*nx))
                    .top(gpui::relative(*ny))
                    .ml(px(-58.))
                    .mt(px(-20.))
                    .w(px(116.))
                    .h(px(40.))
                    .flex()
                    .flex_col()
                    .justify_center()
                    .rounded(px(10.))
                    .border_1()
                    .border_color(if working {
                        swarm_amber(0.75)
                    } else if member.role == SwarmMemberRole::Coordinator {
                        swarm_amber(0.35)
                    } else {
                        content(0.14)
                    })
                    .bg(background_base())
                    .px(px(8.))
                    .when(dimmed, |d| d.opacity(0.32))
                    .hover(|s| s.border_color(swarm_amber(0.85)))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(4.))
                            .child(div().size(px(6.)).flex_shrink_0().rounded_full().bg(
                                if working {
                                    swarm_amber(1.)
                                } else if member.state == SwarmMemberState::Stopped {
                                    swarm_rose(0.85)
                                } else {
                                    gpui::rgb(0x34d399).into()
                                },
                            ))
                            .child(
                                div()
                                    .min_w_0()
                                    .flex_1()
                                    .truncate()
                                    .text_size(px(11.))
                                    .font_weight(gpui::FontWeight::MEDIUM)
                                    .text_color(content(0.95))
                                    .child(format!("@{name}")),
                            )
                            .when(member.role == SwarmMemberRole::Coordinator, |d| {
                                d.child(
                                    div()
                                        .text_size(px(10.))
                                        .text_color(swarm_amber_ink())
                                        .child("★"),
                                )
                            }),
                    )
                    .child(
                        div()
                            .truncate()
                            .text_size(px(10.))
                            .text_color(if working {
                                swarm_amber_ink()
                            } else {
                                content(0.48)
                            })
                            .child(sub),
                    )
                    .on_hover(cx.listener(move |this, entered: &bool, _, cx| {
                        this.swarm_sheet.hovered_node = (*entered).then(|| hover_name.clone());
                        cx.notify();
                    }))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.open_swarm_member(&click_name, cx);
                    }))
                    .into_any_element()
            })
            .collect();

        // Peer exchanges sidebar
        let peer_cards: Vec<AnyElement> = edges
            .iter()
            .filter(|((from, to), _)| from != "coordinator" && to != "coordinator")
            .map(|((from, to), (count, seq, preview))| {
                let jump_seq = *seq;
                div()
                    .id(SharedString::from(format!("swarm-peer-{from}-{to}")))
                    .role(Role::Button)
                    .cursor_pointer()
                    .rounded(px(8.))
                    .border_1()
                    .border_color(content(0.08))
                    .bg(content(0.03))
                    .hover(|s| s.bg(content(0.07)))
                    .p(px(8.))
                    .flex()
                    .flex_col()
                    .gap(px(3.))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .text_size(px(11.))
                            .child(
                                div()
                                    .font_weight(gpui::FontWeight::MEDIUM)
                                    .text_color(swarm_amber_ink())
                                    .child(format!("@{from} → @{to}")),
                            )
                            .child(div().text_color(content(0.45)).child(format!(
                                "{count} {}",
                                if *count == 1 { "post" } else { "posts" }
                            ))),
                    )
                    .child(
                        div()
                            .text_size(px(11.))
                            .text_color(content(0.55))
                            .child(format!("#{seq}: {preview}")),
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.swarm_sheet.selected_seq = Some(jump_seq);
                        this.swarm_sheet.follow = false;
                        this.swarm_sheet.tab = SwarmTab::Board;
                        cx.notify();
                    }))
                    .into_any_element()
            })
            .collect();

        div()
            .flex_1()
            .min_h_0()
            .flex()
            .child(
                div()
                    .relative()
                    .flex_1()
                    .min_w_0()
                    .min_h(px(220.))
                    .overflow_hidden()
                    .child(graph_canvas)
                    .children(node_elements)
                    .child(
                        div()
                            .absolute()
                            .left(px(12.))
                            .bottom(px(8.))
                            .flex()
                            .items_center()
                            .gap(px(12.))
                            .text_size(px(10.))
                            .text_color(content(0.45))
                            .child("┅ Peer handoff")
                            .child("━ Coordinator dispatch"),
                    ),
            )
            .child(
                div()
                    .w(px(210.))
                    .flex_shrink_0()
                    .border_l_1()
                    .border_color(content(0.08))
                    .p(px(10.))
                    .flex()
                    .flex_col()
                    .gap(px(6.))
                    .child(
                        div()
                            .text_size(px(10.))
                            .font_weight(gpui::FontWeight::MEDIUM)
                            .text_color(content(0.42))
                            .child("PEER EXCHANGES"),
                    )
                    .child(
                        div()
                            .id("swarm-peer-list")
                            .flex_1()
                            .min_h_0()
                            .overflow_y_scroll()
                            .flex()
                            .flex_col()
                            .gap(px(6.))
                            .when(peer_cards.is_empty(), |d| {
                                d.child(
                                    div()
                                        .text_size(px(11.))
                                        .text_color(content(0.4))
                                        .child("No worker-to-worker handoffs yet."),
                                )
                            })
                            .children(peer_cards),
                    ),
            )
            .into_any_element()
    }

    fn swarm_member_view(
        &self,
        swarm: &SwarmState,
        selected_name: &str,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(member) = swarm
            .members
            .iter()
            .find(|m| m.name == selected_name)
            .or_else(|| swarm.members.first())
        else {
            return div()
                .p(px(16.))
                .text_color(content(0.45))
                .child("No members in this swarm yet.")
                .into_any_element();
        };

        let switcher = div()
            .flex_shrink_0()
            .border_b_1()
            .border_color(content(0.08))
            .px(px(16.))
            .py(px(8.))
            .flex()
            .flex_wrap()
            .gap(px(4.))
            .children(swarm.members.iter().map(|m| {
                let active = m.name == member.name;
                let pick = m.name.clone();
                div()
                    .id(SharedString::from(format!(
                        "swarm-member-switch-{}",
                        m.name
                    )))
                    .role(Role::Button)
                    .cursor_pointer()
                    .flex()
                    .items_center()
                    .gap(px(5.))
                    .rounded(px(6.))
                    .px(px(8.))
                    .py(px(4.))
                    .text_size(px(12.))
                    .when(active, |d| d.bg(content(0.1)).text_color(content(1.)))
                    .when(!active, |d| {
                        d.text_color(content(0.55))
                            .hover(|s| s.bg(content(0.05)).text_color(content(0.9)))
                    })
                    .child(subagent_face(&m.name, m.state.to_run_state(), 13.))
                    .child(format!("@{}", m.name))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.swarm_sheet.selected_member = Some(pick.clone());
                        this.note_subagents_changed(cx);
                        cx.notify();
                    }))
            }));

        let steer_name = member.name.clone();
        let board_name = member.name.clone();
        let member_posts = swarm
            .posts
            .iter()
            .filter(|p| p.author == member.name || p.mentions.iter().any(|m| m == &member.name))
            .count();

        let elapsed = if member.started_at > 0 {
            let end = member.ended_at.unwrap_or_else(monocode_core::time::now_ms);
            Some(live_elapsed(end.saturating_sub(member.started_at)))
        } else {
            None
        };
        let member_meta = [
            (!member.model.is_empty()).then(|| member.model.clone()),
            member.workspace.badge().map(|b| format!("{b} worktree")),
            Some(member.state.label().to_owned()),
            elapsed,
        ]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(" · ");

        let member_header = div()
            .flex_shrink_0()
            .flex()
            .items_center()
            .justify_between()
            .gap(px(10.))
            .border_b_1()
            .border_color(content(0.06))
            .px(px(16.))
            .py(px(10.))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .min_w_0()
                    .child(subagent_face(
                        &member.name,
                        member.state.to_run_state(),
                        18.,
                    ))
                    .child(
                        div()
                            .min_w_0()
                            .child(
                                div()
                                    .font_weight(gpui::FontWeight::MEDIUM)
                                    .text_color(content(1.))
                                    .child(format!("@{}", member.name)),
                            )
                            .child(
                                div()
                                    .truncate()
                                    .text_size(px(11.))
                                    .text_color(content(0.48))
                                    .child(member_meta),
                            ),
                    ),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .child(
                        div()
                            .id("swarm-member-steer")
                            .role(Role::Button)
                            .cursor_pointer()
                            .rounded(px(6.))
                            .border_1()
                            .border_color(content(0.1))
                            .px(px(8.))
                            .py(px(3.))
                            .text_size(px(11.))
                            .text_color(content(0.8))
                            .hover(|s| s.bg(content(0.08)).text_color(content(1.)))
                            .child(format!("Steer @{steer_name}"))
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.prefill_swarm_reply(&steer_name, window, cx);
                            })),
                    )
                    .child(
                        div()
                            .id("swarm-member-board-link")
                            .role(Role::Button)
                            .cursor_pointer()
                            .rounded(px(6.))
                            .border_1()
                            .border_color(content(0.1))
                            .px(px(8.))
                            .py(px(3.))
                            .text_size(px(11.))
                            .text_color(content(0.65))
                            .hover(|s| s.bg(content(0.08)).text_color(content(1.)))
                            .child(format!("Board ({member_posts})"))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.swarm_sheet.filter_member = Some(board_name.clone());
                                this.swarm_sheet.tab = SwarmTab::Board;
                                cx.notify();
                            })),
                    ),
            );

        let usage_strip = member.usage.as_ref().map(|usage| {
            let ratio = usage
                .context_used
                .zip(usage.context_window.filter(|w| *w > 0))
                .map(|(used, win)| (used as f32 / win as f32).clamp(0., 1.));
            div()
                .flex_shrink_0()
                .flex()
                .gap(px(12.))
                .border_b_1()
                .border_color(content(0.06))
                .px(px(16.))
                .py(px(8.))
                .child(stat_col(
                    "Input",
                    format!("↑ {}", format_tokens(usage.uncached)),
                ))
                .child(stat_col(
                    "Output",
                    format!("↓ {}", format_tokens(usage.output)),
                ))
                .child(stat_col("Cached", format_tokens(usage.cache_read)))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .child(
                            div()
                                .text_size(px(11.))
                                .text_color(content(0.4))
                                .child("Context"),
                        )
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(6.))
                                .text_size(px(12.))
                                .font_features(crate::right_panel::tabular())
                                .text_color(content(0.85))
                                .children(ratio.map(crate::context_meter::ring))
                                .child(match (usage.context_used, usage.context_window) {
                                    (Some(u), Some(w)) => {
                                        format!("{} / {}", format_tokens(u), format_tokens(w))
                                    }
                                    (Some(u), None) => format_tokens(u),
                                    _ => "–".into(),
                                }),
                        ),
                )
        });

        let subtab = self.swarm_sheet.member_subtab;
        let subtabs = div()
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(px(4.))
            .px(px(16.))
            .py(px(6.))
            .child(swarm_tab_btn(
                "swarm-member-subtab-activity",
                "Activity",
                Some(member.steps.len().to_string()),
                subtab == MemberSubTab::Activity,
                cx.listener(|this, _, _, cx| {
                    this.swarm_sheet.member_subtab = MemberSubTab::Activity;
                    cx.notify();
                }),
            ))
            .child(swarm_tab_btn(
                "swarm-member-subtab-brief",
                "Brief",
                None,
                subtab == MemberSubTab::Brief,
                cx.listener(|this, _, _, cx| {
                    this.swarm_sheet.member_subtab = MemberSubTab::Brief;
                    cx.notify();
                }),
            ));

        let detail_body = match subtab {
            MemberSubTab::Activity => div()
                .id("swarm-member-activity")
                .flex_1()
                .min_h_0()
                .overflow_y_scroll()
                .px(px(16.))
                .pb(px(12.))
                .flex()
                .flex_col()
                .gap(px(4.))
                .when(member.steps.is_empty(), |d| {
                    d.child(
                        div()
                            .py(px(8.))
                            .text_size(px(12.))
                            .text_color(content(0.45))
                            .child("No recorded tool activity for this member yet."),
                    )
                })
                .children(member.steps.iter().map(|step| {
                    let dot: gpui::Hsla = match step.state {
                        Some(ToolState::Running) => swarm_amber(1.),
                        Some(ToolState::Failed) => swarm_rose(0.9),
                        Some(ToolState::Cancelled) => content(0.35),
                        _ => gpui::rgb(0x34d399).into(),
                    };
                    div()
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .rounded(px(6.))
                        .bg(content(0.025))
                        .px(px(8.))
                        .py(px(5.))
                        .text_size(px(12.))
                        .child(div().size(px(6.)).flex_shrink_0().rounded_full().bg(dot))
                        .child(
                            div()
                                .min_w_0()
                                .flex_1()
                                .truncate()
                                .text_color(content(0.82))
                                .child(step.text.clone()),
                        )
                }))
                .into_any_element(),
            MemberSubTab::Brief => {
                let text = member
                    .brief
                    .as_deref()
                    .unwrap_or("No assignment brief recorded for this member.");
                div()
                    .id("swarm-member-brief")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .px(px(16.))
                    .pb(px(12.))
                    .child(
                        div()
                            .rounded(px(8.))
                            .border_1()
                            .border_color(content(0.08))
                            .bg(content(0.03))
                            .p(px(12.))
                            .child(self.swarm_markdown(text)),
                    )
                    .into_any_element()
            }
        };

        div()
            .flex_1()
            .min_h_0()
            .flex()
            .flex_col()
            .child(switcher)
            .child(member_header)
            .children(usage_strip)
            .child(subtabs)
            .child(detail_body)
            .into_any_element()
    }

    fn swarm_markdown(&self, text: &str) -> AnyElement {
        let cwd = self.execution_cwd();
        let rows = {
            let mut cache = self.swarm_sheet.markdown_cache.borrow_mut();
            match cache.as_ref() {
                Some((cached_cwd, cached, rows)) if cached_cwd == cwd && cached == text => {
                    rows.clone()
                }
                _ => {
                    let parsed: Rc<Vec<MarkdownRow>> = Rc::new(
                        markdown_model::parse_full(text)
                            .blocks
                            .iter()
                            .flat_map(|block| markdown::rows_unsplit(&block.block))
                            .map(|mut row| {
                                markdown::resolve_file_links(&mut row, cwd);
                                row
                            })
                            .collect(),
                    );
                    *cache = Some((cwd.to_owned(), text.to_owned(), parsed.clone()));
                    parsed
                }
            }
        };
        let now = Instant::now();
        div()
            .flex()
            .flex_col()
            .min_w_0()
            .children(rows.iter().enumerate().map(|(at, row)| {
                let id: SharedString = format!("swarm-md-row-{at}").into();
                let body = match &row.part {
                    Part::Code { fence, lines } => div()
                        .id(id.clone())
                        .overflow_x_scroll()
                        .restrict_scroll_to_axis()
                        .rounded_lg()
                        .border_1()
                        .border_color(content(0.1))
                        .bg(content(0.03))
                        .py_2()
                        .child(markdown::code_lines(fence, lines.clone(), None, "", false))
                        .into_any_element(),
                    _ => markdown::body(row, id, Tone::Normal, None, now),
                };
                div()
                    .pt(px(if at == 0 { 0. } else { row.gap }))
                    .flex()
                    .min_w_0()
                    .gap_2()
                    .pl(px(row.indent.saturating_sub(1) as f32 * 16.))
                    .child(div().min_w_0().flex_1().child(body))
            }))
            .into_any_element()
    }
}

fn swarm_stats_strip(swarm: &SwarmState) -> AnyElement {
    let (done, total, pct) = swarm.progress();
    let active = swarm.active_count();
    let waiting = swarm
        .members
        .iter()
        .filter(|m| m.state == SwarmMemberState::Waiting)
        .count();
    let stopped = swarm
        .members
        .iter()
        .filter(|m| m.state == SwarmMemberState::Stopped)
        .count();
    let retired = swarm
        .members
        .iter()
        .filter(|m| m.state == SwarmMemberState::Retired)
        .count();
    let mentions = swarm.mention_count();
    let tokens = swarm.token_totals();

    let crew_value = if swarm.status == SwarmStatus::Stopped {
        format!("{stopped} stopped")
    } else if active > 0 {
        format!("{active} active · {waiting} waiting")
    } else if retired > 0 {
        format!("{waiting} waiting · {retired} retired")
    } else {
        format!("{} members", swarm.members.len())
    };

    let progress_fill: gpui::Hsla = if total > 0 && done >= total {
        gpui::rgb(0x34d399).into()
    } else {
        swarm_amber(1.)
    };
    let bar_ratio = if total > 0 {
        (done as f32 / total as f32).clamp(0., 1.)
    } else if swarm.status == SwarmStatus::Done {
        1.
    } else {
        0.
    };

    div()
        .flex_shrink_0()
        .flex()
        .gap(px(14.))
        .border_b_1()
        .border_color(content(0.08))
        .px(px(16.))
        .py(px(9.))
        .child(
            div()
                .flex_1()
                .min_w_0()
                .child(
                    div()
                        .text_size(px(11.))
                        .text_color(content(0.42))
                        .child("Overview"),
                )
                .child(
                    div()
                        .mt(px(3.))
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .child(
                            div()
                                .w(px(56.))
                                .h(px(5.))
                                .flex_shrink_0()
                                .rounded_full()
                                .bg(content(0.1))
                                .overflow_hidden()
                                .child(
                                    div()
                                        .h_full()
                                        .w(gpui::relative(bar_ratio))
                                        .rounded_full()
                                        .bg(progress_fill),
                                ),
                        )
                        .child(
                            div()
                                .truncate()
                                .text_size(px(12.))
                                .font_features(crate::right_panel::tabular())
                                .text_color(content(0.88))
                                .child(if total > 0 {
                                    format!("{done}/{total} · {pct}%")
                                } else {
                                    format!("{pct}%")
                                }),
                        ),
                ),
        )
        .child(stat_col("Crew", crew_value))
        .child(stat_col(
            "Board",
            format!("{} posts · {} @", swarm.posts.len(), mentions),
        ))
        .child(stat_col(
            "Combined tokens",
            match tokens {
                Some((u, _, o)) => format!("↑ {} ↓ {}", format_tokens(u), format_tokens(o)),
                None => "–".into(),
            },
        ))
        .into_any_element()
}

fn stat_col(label: &'static str, value: String) -> impl IntoElement {
    div()
        .flex_1()
        .min_w_0()
        .child(
            div()
                .text_size(px(11.))
                .text_color(content(0.42))
                .child(label),
        )
        .child(
            div()
                .mt(px(1.))
                .truncate()
                .text_size(px(12.))
                .font_features(crate::right_panel::tabular())
                .text_color(content(0.88))
                .child(value),
        )
}

fn swarm_tab_btn(
    id: &'static str,
    label: &'static str,
    badge: Option<String>,
    selected: bool,
    on_click: impl Fn(&gpui::ClickEvent, &mut Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    div()
        .id(id)
        .debug_selector(move || id.into())
        .role(Role::Tab)
        .aria_label(label)
        .aria_selected(selected)
        .h(px(26.))
        .flex()
        .items_center()
        .gap(px(5.))
        .rounded(px(6.))
        .px(px(9.))
        .text_size(px(12.))
        .cursor_pointer()
        .when(selected, |d| d.bg(content(0.1)).text_color(content(1.)))
        .when(!selected, |d| {
            d.text_color(content(0.5))
                .hover(|s| s.bg(content(0.05)).text_color(content(0.85)))
        })
        .child(label)
        .when_some(badge, |d, badge| {
            d.child(
                div()
                    .text_size(px(11.))
                    .font_features(crate::right_panel::tabular())
                    .text_color(if selected {
                        content(0.65)
                    } else {
                        content(0.38)
                    })
                    .child(badge),
            )
        })
        .on_click(on_click)
}

fn author_color(name: &str) -> gpui::Hsla {
    if name == "coordinator" {
        return swarm_amber_ink();
    }
    let palette = [0x38bdf8, 0x34d399, 0xa78bfa, 0xfb923c, 0xf472b6];
    let hash = name.bytes().fold(0usize, |acc, b| {
        acc.wrapping_mul(31).wrapping_add(b as usize)
    });
    gpui::rgb(palette[hash % palette.len()]).into()
}

fn swarm_sheet_bounds(
    overlay: Bounds<Pixels>,
    stand: Bounds<Pixels>,
    expanded: bool,
) -> Bounds<Pixels> {
    let bottom = stand.top();
    let height = f32::from(bottom - overlay.top()).max(0.);
    let top_inset = if expanded {
        20.
    } else {
        (height * 0.14).clamp(36., 148.)
    };
    let top = overlay.top() + px(top_inset);
    Bounds::new(
        point(stand.left() + px(SHEET_INSET), top),
        size(
            stand.size.width - px(2. * SHEET_INSET),
            (bottom - top).max(px(0.)),
        ),
    )
}

fn paint_swarm_glass(clip: Bounds<Pixels>, window: &mut Window) {
    let corners = Corners {
        top_left: px(RADIUS),
        top_right: px(RADIUS),
        bottom_right: px(0.),
        bottom_left: px(0.),
    };
    window.paint_drop_shadows(clip, corners, &crate::popover::shadow());
    let mut tint = background_base();
    tint.a = if is_light() { 1. } else { 0.93 };
    crate::popover::paint_glass(clip, corners, tint, window);
    window.paint_quad(
        gpui::fill(clip, gpui::transparent_black())
            .corner_radii(corners)
            .border_widths(Edges {
                top: px(1.),
                right: px(1.),
                bottom: px(0.),
                left: px(1.),
            })
            .border_color(content(0.12)),
    );
}

fn quad_point(p0: Point<Pixels>, c: Point<Pixels>, p1: Point<Pixels>, t: f32) -> Point<Pixels> {
    let inv = 1. - t;
    let x = inv * inv * f32::from(p0.x) + 2. * inv * t * f32::from(c.x) + t * t * f32::from(p1.x);
    let y = inv * inv * f32::from(p0.y) + 2. * inv * t * f32::from(c.y) + t * t * f32::from(p1.y);
    point(px(x), px(y))
}

fn rect_edge_distance(ux: f32, uy: f32, half_w: f32, half_h: f32) -> f32 {
    let tx = if ux.abs() > 1e-4 {
        half_w / ux.abs()
    } else {
        f32::INFINITY
    };
    let ty = if uy.abs() > 1e-4 {
        half_h / uy.abs()
    } else {
        f32::INFINITY
    };
    tx.min(ty)
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::{TestAppContext, VisualTestContext};
    use monocode_core::{
        store::Store,
        tool::swarm::{SwarmMember, SwarmPost, SwarmWorkstream},
    };

    fn demo_swarm() -> SwarmState {
        SwarmState {
            id: "swarm-test".into(),
            title: "Auth Refactor Swarm".into(),
            goal: "Migrate session auth to rotating refresh tokens.".into(),
            status: SwarmStatus::Working,
            model_summary: "Gemini 4 Neon (Medium)".into(),
            workstreams: vec![SwarmWorkstream {
                id: "ws-1".into(),
                title: "Token store".into(),
                goal: None,
                done: 1,
                total: 2,
                status: SwarmWorkstreamStatus::Working,
                owners: vec!["backend".into()],
            }],
            members: vec![
                SwarmMember {
                    name: "coordinator".into(),
                    role: SwarmMemberRole::Coordinator,
                    state: SwarmMemberState::Waiting,
                    model: "Gemini 4 Neon (Medium)".into(),
                    ..Default::default()
                },
                SwarmMember {
                    name: "backend".into(),
                    role: SwarmMemberRole::Worker,
                    state: SwarmMemberState::Working,
                    model: "Gemini 4 Neon (Medium)".into(),
                    started_at: monocode_core::time::now_ms().saturating_sub(15_000),
                    ..Default::default()
                },
            ],
            posts: vec![SwarmPost {
                seq: 1,
                timestamp: monocode_core::time::now_ms(),
                time_label: "04:36:00".into(),
                author: "coordinator".into(),
                mentions: vec!["backend".into()],
                workstream_id: Some("ws-1".into()),
                body: "@backend Own auth.rs refresh token rotation.".into(),
                kind: SwarmPostKind::Brief,
            }],
        }
    }

    #[gpui::test]
    fn swarm_dock_sheet_and_stop_confirmation_flow(cx: &mut TestAppContext) {
        let store = Store::open(Path::new(":memory:")).unwrap();
        let summary = store.create("antigravity", "/tmp").unwrap();
        let subagents_changed = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let changed_counter = subagents_changed.clone();
        let window = cx.update(|cx| {
            input::bind(cx);
            crate::popover::bind(cx);
            cx.set_reduce_motion(true);
            cx.open_window(Default::default(), |_, cx| {
                let entity = cx.new(|cx| {
                    let mut view =
                        Conversation::new(summary, Arc::new(std::sync::Mutex::new(store)), cx);
                    view.loaded = true;
                    view.summary.has_messages = true;
                    view.busy = true;
                    view
                });
                cx.subscribe(&entity, move |_, _: &SubagentsChanged, _| {
                    changed_counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                })
                .detach();
                entity.update(cx, |view, cx| {
                    view.apply_swarm_state(demo_swarm(), cx);
                });
                entity
            })
            .unwrap()
        });
        assert!(
            subagents_changed.load(std::sync::atomic::Ordering::SeqCst) >= 1,
            "applying swarm state must notify sidebar SubagentTree"
        );
        let visual = &mut VisualTestContext::from_window(window.into(), cx);
        visual.refresh().unwrap();
        visual.update(|_, _| {});
        assert!(visual.debug_bounds("swarm-dock").is_some());
        assert!(visual.debug_bounds("swarm-dock-stop").is_some());
        assert!(visual.debug_bounds("swarm-dock-board").is_some());

        // Open SwarmSheet and switch through Board, Topology, and Member tabs.
        window
            .update(visual, |view, _, cx| {
                view.toggle_swarm_sheet(cx);
            })
            .unwrap();
        visual.refresh().unwrap();
        visual.update(|_, _| {});
        assert!(visual.debug_bounds("swarm-sheet").is_some());
        assert!(visual.debug_bounds("swarm-header-stop").is_some());

        // Exercise Topology (Bezier curves + midpoint count labels) and Member views.
        window
            .update(visual, |view, _, cx| {
                view.swarm_sheet.tab = SwarmTab::Topology;
                cx.notify();
            })
            .unwrap();
        visual.refresh().unwrap();
        visual.update(|_, _| {});
        window
            .update(visual, |view, _, cx| {
                view.open_swarm_member("backend", cx);
            })
            .unwrap();
        visual.refresh().unwrap();
        visual.update(|_, _| {});

        // Clicking Stop opens the anchored confirmation popover instead of stopping immediately.
        window
            .update(visual, |view, _, cx| {
                view.request_stop_swarm(StopAnchor::Dock, cx);
                assert!(view.busy);
                assert!(view.has_active_swarm());
            })
            .unwrap();
        visual.refresh().unwrap();
        visual.update(|_, _| {});
        assert!(visual.debug_bounds("swarm-stop-confirm").is_some());

        // Confirming stops both the swarm and the busy coordinator turn.
        window
            .update(visual, |view, _, cx| {
                view.confirm_stop_swarm(cx);
                assert!(!view.busy);
                assert!(!view.has_active_swarm());
                assert_eq!(view.swarm.as_ref().unwrap().status, SwarmStatus::Stopped);
            })
            .unwrap();
    }
}
