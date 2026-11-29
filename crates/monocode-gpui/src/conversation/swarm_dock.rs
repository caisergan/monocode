//! SwarmDock: docked 32px control-plane ledge above the composer for Antigravity
//! `/swarm` sessions. Mirrors `subagent_dock.rs` while surfacing crew chips,
//! combined tokens, an anchored Stop trigger, and the Board toggle pill (⌥S).
use super::*;
use crate::{
    conversation::swarm_sheet::StopAnchor, reveal::Tween, shell::live_agents::live_elapsed,
    transcript::mascot::subagent_face,
};
use monocode_core::{
    context::format_tokens,
    tool::swarm::{SwarmMember, SwarmMemberRole, SwarmMemberState, SwarmState, SwarmStatus},
};
use std::{cell::RefCell, collections::HashMap, time::Duration};

const CHIP_LIMIT: usize = 3;
const PEEK_DELAY: Duration = Duration::from_millis(280);
const CARD_HEIGHT: f32 = 32.;
const FOLD_MS: f32 = 260.;
const FOLD_EASE: (f32, f32, f32, f32) = (0.22, 1., 0.36, 1.);
const LABEL_MIN_WIDTH: f32 = 660.;

pub(crate) fn swarm_amber(alpha: f32) -> gpui::Hsla {
    let mut c: gpui::Hsla = gpui::rgb(0xf59e0b).into();
    c.a = alpha;
    c
}

pub(crate) fn swarm_amber_ink() -> gpui::Hsla {
    if is_light() {
        gpui::rgb(0xb45309).into()
    } else {
        gpui::rgb(0xfbbf24).into()
    }
}

pub(crate) fn swarm_rose(alpha: f32) -> gpui::Hsla {
    let mut c: gpui::Hsla = gpui::rgb(0xf43f5e).into();
    c.a = alpha;
    c
}

pub(crate) fn swarm_rose_ink() -> gpui::Hsla {
    if is_light() {
        gpui::rgb(0xbe123c).into()
    } else {
        gpui::rgb(0xfda4af).into()
    }
}

#[derive(Default)]
pub(super) struct SwarmDock {
    fold: Option<Tween>,
    slots: RefCell<HashMap<String, AnchorSlot>>,
    tokens_slot: AnchorSlot,
    pub(super) stop_anchor: AnchorSlot,
    peek: Option<String>,
    peek_wait: Option<gpui::Task<()>>,
    tokens_hovered: bool,
}

impl Conversation {
    pub(crate) fn has_swarm(&self) -> bool {
        self.swarm.is_some()
    }

    pub(crate) fn has_active_swarm(&self) -> bool {
        self.swarm.as_ref().is_some_and(SwarmState::is_active)
    }

    /// Sidebar `SubagentTree` rows for a swarm session, showing each non-coordinator
    /// worker with its mascot, elapsed clock, and status mark.
    pub(crate) fn swarm_sidebar_agents(
        &self,
    ) -> Option<(
        std::rc::Rc<Vec<monocode_core::tool::tasks::Subagent>>,
        bool,
        Option<String>,
    )> {
        let swarm = self.swarm.as_ref()?;
        let mut runs = Vec::new();
        for member in swarm
            .members
            .iter()
            .filter(|m| m.role != SwarmMemberRole::Coordinator)
        {
            let tool_state = match member.state {
                SwarmMemberState::Working => monocode_core::tool::ToolState::Running,
                SwarmMemberState::Stopped => monocode_core::tool::ToolState::Cancelled,
                SwarmMemberState::Waiting | SwarmMemberState::Retired => {
                    monocode_core::tool::ToolState::Completed
                }
            };
            runs.push(monocode_core::tool::tasks::Subagent {
                id: format!("swarm:{}", member.name),
                running: member.state == SwarmMemberState::Working,
                tool_state,
                run: monocode_core::tool::tasks::AgentRun {
                    name: Some(format!("@{}", member.name)),
                    model: (!member.model.is_empty()).then(|| member.model.clone()),
                    brief: member
                        .brief
                        .clone()
                        .unwrap_or_else(|| format!("Swarm worker ({})", member.state.label())),
                    started_at: (member.started_at > 0).then_some(member.started_at),
                    ended_at: member.ended_at,
                    stopped: member.state == SwarmMemberState::Stopped,
                    usage: member.usage.clone(),
                    steps: member.steps.clone(),
                    ..Default::default()
                },
                source: String::new(),
            });
        }
        if runs.is_empty() {
            return None;
        }
        let open_member = (self.swarm_sheet_open()
            && self.swarm_sheet.tab == super::swarm_sheet::SwarmTab::Member)
            .then(|| {
                self.swarm_sheet
                    .selected_member
                    .as_ref()
                    .map(|name| format!("swarm:{name}"))
            })
            .flatten();
        Some((std::rc::Rc::new(runs), swarm.is_active(), open_member))
    }

    /// Update the conversation's live swarm snapshot and track unread board posts
    /// while the Swarm Sheet is folded.
    pub(super) fn apply_swarm_state(&mut self, next: SwarmState, cx: &mut Context<Self>) {
        self.install_swarm_state(next, false, cx);
    }

    fn install_swarm_state(&mut self, next: SwarmState, from_disk: bool, cx: &mut Context<Self>) {
        let prev_len = self.swarm.as_ref().map_or(0, |s| s.posts.len());
        let next_len = next.posts.len();
        if next_len > prev_len {
            if !self.swarm_sheet_open() {
                self.swarm_unread = self.swarm_unread.saturating_add(next_len - prev_len);
            } else if self.swarm_sheet.follow
                && let Some(last) = next.posts.last()
            {
                self.swarm_sheet.selected_seq = Some(last.seq);
            }
        }
        if self.swarm_sheet.selected_seq.is_none()
            && let Some(last) = next.posts.last()
        {
            self.swarm_sheet.selected_seq = Some(last.seq);
        }
        if self.swarm_sheet.selected_member.is_none()
            && let Some(member) = next
                .members
                .iter()
                .find(|m| m.state == SwarmMemberState::Working)
                .or_else(|| next.members.first())
        {
            self.swarm_sheet.selected_member = Some(member.name.clone());
        }
        let swarm_prs = next.created_pull_requests();
        self.swarm = Some(next);
        self.link_swarm_pull_requests(swarm_prs, from_disk, cx);
        self.note_subagents_changed(cx);
        cx.notify();
    }

    /// Load persisted Antigravity swarm state from disk when reopening a session.
    pub(super) fn load_swarm_from_disk(&mut self, cx: &mut Context<Self>) {
        if self.summary.provider != "antigravity" || self.is_remote() {
            return;
        }
        let Some(provider_id) = self.summary.provider_id.clone() else {
            return;
        };
        let live = self.busy;
        let work = cx.background_executor().spawn(async move {
            monocode_core::tool::swarm::load_antigravity_swarm(&provider_id, live)
        });
        cx.spawn(async move |this, cx| {
            let loaded = work.await;
            let Some(state) = loaded else {
                return;
            };
            let _ = this.update(cx, |this, cx| {
                if this.swarm.is_none() {
                    this.install_swarm_state(state, true, cx);
                }
            });
        })
        .detach();
    }

    pub(super) fn swarm_dock(
        &mut self,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if self.settings.mono.is_some() {
            return None;
        }
        let swarm = self.swarm.clone()?;
        let now = Instant::now();
        let reduced = cx.reduce_motion();
        let fold = self
            .swarm_dock
            .fold
            .unwrap_or_else(|| Tween::settled(0., now))
            .toward(1., FOLD_MS, FOLD_EASE, reduced, now);
        self.swarm_dock.fold = Some(fold);
        if !fold.done(now) {
            window.request_animation_frame();
        }
        self.step_swarm_sheet(window, cx);

        let attached = self.swarm_sheet_open();
        let active_count = swarm.active_count();
        let active = swarm.is_active();
        let (done, total, _) = swarm.progress();
        let totals = swarm.token_totals();
        let selected_member = attached
            .then_some(self.swarm_sheet.selected_member.as_deref())
            .flatten();
        let (visible, hidden) = swarm.visible_members(CHIP_LIMIT, selected_member);

        let status_label = match swarm.status {
            SwarmStatus::Stopped => "Swarm stopped".to_owned(),
            SwarmStatus::Stalled => "Swarm stalled".to_owned(),
            SwarmStatus::Done if active_count == 0 => "Swarm done".to_owned(),
            _ if active_count > 0 => format!("{active_count} swarming"),
            _ => "Swarm active".to_owned(),
        };

        let width = self
            .composer_anchor
            .get()
            .map_or(720., |bounds| f32::from(bounds.size.width) - 16.);

        let chips: Vec<AnyElement> = visible
            .iter()
            .map(|&ix| {
                let member = &swarm.members[ix];
                let is_selected = attached
                    && self.swarm_sheet.tab == super::swarm_sheet::SwarmTab::Member
                    && self.swarm_sheet.selected_member.as_deref() == Some(member.name.as_str());
                self.swarm_chip(member, is_selected, cx)
            })
            .collect();

        let more = (!hidden.is_empty()).then(|| {
            let names = hidden
                .iter()
                .map(|&ix| format!("@{}", swarm.members[ix].name))
                .collect::<Vec<_>>()
                .join("\n");
            let first = swarm.members[hidden[0]].name.clone();
            div()
                .id("swarm-more")
                .debug_selector(|| "swarm-more".into())
                .role(Role::Button)
                .aria_label(format!("{} more swarm members", hidden.len()))
                .tooltip(move |_, cx| {
                    cx.new(|_| crate::transcript::tasks::AgentBrief(names.clone()))
                        .into()
                })
                .h(px(24.))
                .flex_shrink_0()
                .flex()
                .items_center()
                .rounded(px(6.))
                .px(px(6.))
                .font_features(crate::right_panel::tabular())
                .cursor_pointer()
                .hover(|s| s.bg(content(0.1)).text_color(content(1.)))
                .child(format!("+{}", hidden.len()))
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.open_swarm_member(&first, cx);
                }))
        });

        let stop_btn = active.then(|| {
            let stop_slot = self.swarm_dock.stop_anchor.clone();
            div()
                .id("swarm-dock-stop")
                .debug_selector(|| "swarm-dock-stop".into())
                .role(Role::Button)
                .aria_label("Stop entire swarm and main agent")
                .tooltip(move |_, cx| {
                    cx.new(|_| {
                        crate::transcript::tasks::AgentBrief(
                            "Stop entire swarm and main agent".into(),
                        )
                    })
                    .into()
                })
                .relative()
                .h(px(22.))
                .flex_shrink_0()
                .flex()
                .items_center()
                .gap(px(5.))
                .rounded(px(6.))
                .border_1()
                .border_color(swarm_rose(0.32))
                .bg(swarm_rose(0.12))
                .px(px(7.))
                .text_size(px(11.))
                .font_weight(gpui::FontWeight::MEDIUM)
                .text_color(swarm_rose_ink())
                .cursor_pointer()
                .hover(|s| s.bg(swarm_rose(0.22)).border_color(swarm_rose(0.45)))
                .child(stop_slot.probe())
                .child(div().size(px(7.)).rounded(px(1.5)).bg(swarm_rose_ink()))
                .child("Stop")
                .on_click(cx.listener(|this, _, _, cx| {
                    this.request_stop_swarm(StopAnchor::Dock, cx);
                }))
        });

        let unread = self.swarm_unread;
        let board_label = if total > 0 {
            format!("{done}/{total} · {} posts", swarm.posts.len())
        } else {
            format!("{} posts", swarm.posts.len())
        };
        let board_accent = attached || active || unread > 0;
        let board_pill = div()
            .id("swarm-dock-board")
            .debug_selector(|| "swarm-dock-board".into())
            .role(Role::Button)
            .aria_label(format!("Toggle swarm board ({board_label})"))
            .tooltip(move |_, cx| {
                cx.new(|_| crate::transcript::tasks::AgentBrief("Toggle Swarm Board (⌥S)".into()))
                    .into()
            })
            .h(px(22.))
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(px(5.))
            .rounded(px(6.))
            .border_1()
            .px(px(7.))
            .text_size(px(11.))
            .font_features(crate::right_panel::tabular())
            .cursor_pointer()
            .when(board_accent, |d| {
                d.border_color(swarm_amber(0.35))
                    .bg(swarm_amber(0.12))
                    .text_color(swarm_amber_ink())
                    .hover(|s| s.bg(swarm_amber(0.2)))
            })
            .when(!board_accent, |d| {
                d.border_color(content(0.1))
                    .bg(content(0.04))
                    .text_color(content(0.7))
                    .hover(|s| s.bg(content(0.1)).text_color(content(1.)))
            })
            .child(icon("message-multiple", 12.).text_color(if board_accent {
                swarm_amber_ink()
            } else {
                content(0.55)
            }))
            .child(board_label)
            .when(unread > 0 && !attached, |d| {
                d.child(div().size(px(5.)).rounded_full().bg(swarm_amber(1.)))
            })
            .on_click(cx.listener(|this, _, _, cx| {
                this.toggle_swarm_sheet(cx);
            }));

        let card = div()
            .id("swarm-dock")
            .debug_selector(|| "swarm-dock".into())
            .role(Role::Region)
            .aria_label(format!("Swarm: {}", swarm.title))
            .relative()
            .h(px(CARD_HEIGHT))
            .min_w_0()
            .flex()
            .items_center()
            .gap(px(5.))
            .when(attached, |d| d.rounded_t(px(0.)))
            .when(!attached, |d| d.rounded_t(px(10.)))
            .border_1()
            .border_b_0()
            .border_color(if active {
                swarm_amber(0.24)
            } else {
                content(0.1)
            })
            .bg(content(0.05))
            .pr(px(6.))
            .pl(px(10.))
            .text_size(px(12.))
            .child(swarm_beacon(active, swarm.status == SwarmStatus::Stopped))
            .when(width >= LABEL_MIN_WIDTH, |d| {
                d.child(
                    div()
                        .debug_selector(|| "swarm-dock-label".into())
                        .mr(px(2.))
                        .flex_shrink_0()
                        .font_weight(gpui::FontWeight::MEDIUM)
                        .text_color(if active {
                            swarm_amber_ink()
                        } else if swarm.status == SwarmStatus::Stopped {
                            swarm_rose_ink()
                        } else {
                            content(0.75)
                        })
                        .child(status_label),
                )
            })
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .items_center()
                    .gap(px(2.))
                    .children(chips)
                    .children(more),
            )
            .when_some(totals, |d, totals| {
                d.child(self.swarm_dock_tokens(totals, cx))
            })
            .children(stop_btn)
            .child(board_pill);

        let value = fold.value(now).clamp(0., 1.);
        let opacity = (value * 1.3).min(1.);
        Some(
            div()
                .px(px(8.))
                .text_color(content(0.55))
                .child(
                    div()
                        .h(px(CARD_HEIGHT * value))
                        .overflow_hidden()
                        .opacity(opacity)
                        .child(card),
                )
                .children(self.swarm_peek(&swarm, cx))
                .into_any_element(),
        )
    }

    fn swarm_chip(
        &self,
        member: &SwarmMember,
        selected: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let name = member.name.clone();
        let state = member.state;
        let run_state = state.to_run_state();
        let slot = self
            .swarm_dock
            .slots
            .borrow_mut()
            .entry(name.clone())
            .or_default()
            .clone();
        let group = SharedString::from(format!("swarm-chip-{name}"));
        let click_name = name.clone();
        let hover_name = name.clone();
        let selector = name.clone();

        let mark: Option<AnyElement> = match state {
            SwarmMemberState::Working => {
                let started = member.started_at;
                Some(
                    crate::pulse::looping(
                        SharedString::from(format!("swarm-clock-{name}")),
                        Duration::from_millis(1_000),
                        crate::pulse::Rate::Low,
                        move |_| {
                            let elapsed = monocode_core::time::now_ms().saturating_sub(started);
                            div()
                                .flex_shrink_0()
                                .text_size(px(11.))
                                .font_features(crate::right_panel::tabular())
                                .text_color(swarm_amber_ink())
                                .child(live_elapsed(elapsed))
                        },
                    )
                    .into_any_element(),
                )
            }
            SwarmMemberState::Waiting => Some(
                div()
                    .flex_shrink_0()
                    .text_size(px(10.))
                    .text_color(content(0.35))
                    .child("○")
                    .into_any_element(),
            ),
            SwarmMemberState::Retired => Some(
                icon("check", 11.)
                    .text_color(content(0.35))
                    .into_any_element(),
            ),
            SwarmMemberState::Stopped => Some(
                icon("x", 11.)
                    .text_color(swarm_rose_ink())
                    .into_any_element(),
            ),
        };

        div()
            .id(group.clone())
            .debug_selector(move || format!("swarm-chip-{selector}"))
            .role(Role::Button)
            .aria_label(format!("@{name}, {}. Inspect member", state.label()))
            .aria_selected(selected)
            .group(group.clone())
            .relative()
            .h(px(24.))
            .min_w_0()
            .flex()
            .items_center()
            .gap(px(5.))
            .rounded(px(6.))
            .px(px(6.))
            .cursor_pointer()
            .hover(|s| s.bg(content(0.1)).text_color(content(1.)))
            .when(selected, |d| d.bg(content(0.1)).text_color(content(1.)))
            .child(slot.probe())
            .child(subagent_face(&name, run_state, 14.))
            .child(
                div()
                    .min_w_0()
                    .max_w(px(120.))
                    .truncate()
                    .text_color(match state {
                        SwarmMemberState::Working => content(0.9),
                        SwarmMemberState::Stopped => swarm_rose_ink(),
                        _ => content(0.55),
                    })
                    .child(name),
            )
            .when(member.role == SwarmMemberRole::Coordinator, |d| {
                d.child(
                    div()
                        .text_size(px(10.))
                        .text_color(swarm_amber_ink())
                        .child("★"),
                )
            })
            .children(mark)
            .on_click(cx.listener(move |this, _, _, cx| {
                this.swarm_dock.peek = None;
                this.swarm_dock.peek_wait = None;
                this.open_swarm_member(&click_name, cx);
            }))
            .on_hover(cx.listener(move |this, hovered: &bool, _, cx| {
                let dock = &mut this.swarm_dock;
                dock.peek_wait = None;
                if !*hovered {
                    if dock.peek.take().is_some() {
                        cx.notify();
                    }
                    return;
                }
                let id = hover_name.clone();
                dock.peek_wait = Some(cx.spawn(async move |this, cx| {
                    cx.background_executor().timer(PEEK_DELAY).await;
                    let _ = this.update(cx, |this, cx| {
                        this.swarm_dock.peek = Some(id);
                        this.swarm_dock.peek_wait = None;
                        cx.notify();
                    });
                }));
            }))
            .into_any_element()
    }

    fn swarm_peek(&self, swarm: &SwarmState, cx: &mut Context<Self>) -> Option<AnyElement> {
        if self.swarm_sheet_open() {
            return None;
        }
        let name = self.swarm_dock.peek.as_deref()?;
        let member = swarm.members.iter().find(|m| m.name == name)?;
        let slot = self.swarm_dock.slots.borrow().get(name)?.clone();
        let subtitle = [
            (!member.model.is_empty()).then(|| member.model.clone()),
            member.workspace.badge().map(str::to_owned),
            Some(member.state.label().to_owned()),
        ]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(" · ");
        let owner = cx.weak_entity();
        Some(
            popover(
                SharedString::from(format!("swarm-peek-{name}")),
                Anchor::Slot(slot),
            )
            .side(Side::Top)
            .align(Align::Start)
            .max_width(320.)
            .allow_outside_press()
            .on_dismiss(move |_, cx| {
                let _ = owner.update(cx, |this, cx| {
                    this.swarm_dock.peek = None;
                    cx.notify();
                });
            })
            .child(
                div()
                    .px(px(10.))
                    .py(px(8.))
                    .child(
                        div()
                            .truncate()
                            .text_size(px(12.))
                            .line_height(px(16.))
                            .font_weight(gpui::FontWeight::MEDIUM)
                            .text_color(content(1.))
                            .child(format!("@{}", member.name)),
                    )
                    .child(
                        div()
                            .truncate()
                            .text_size(px(11.))
                            .line_height(px(16.))
                            .text_color(content(0.5))
                            .child(subtitle),
                    )
                    .when_some(member.now.as_ref(), |d, now_text| {
                        d.child(
                            div()
                                .mt(px(6.))
                                .flex()
                                .gap(px(4.))
                                .text_size(px(11.))
                                .line_height(px(16.))
                                .text_color(content(0.75))
                                .child(div().flex_shrink_0().text_color(content(0.4)).child("Now"))
                                .child(div().min_w_0().truncate().child(now_text.clone())),
                        )
                    })
                    .when_some(member.usage.as_ref(), |d, usage| {
                        d.child(
                            div()
                                .mt(px(6.))
                                .flex()
                                .items_center()
                                .gap(px(8.))
                                .text_size(px(11.))
                                .line_height(px(16.))
                                .font_features(crate::right_panel::tabular())
                                .text_color(content(0.5))
                                .child(format!("↑{}", format_tokens(usage.uncached)))
                                .child(format!("↓{}", format_tokens(usage.output))),
                        )
                    }),
            )
            .into_any_element(),
        )
    }

    fn swarm_dock_tokens(&self, totals: (u64, u64, u64), cx: &mut Context<Self>) -> AnyElement {
        let (uncached, cached, output) = totals;
        let detail = format!(
            "{} uncached · {} cached · {} output",
            format_tokens(uncached),
            format_tokens(cached),
            format_tokens(output)
        );
        let slot = self.swarm_dock.tokens_slot.clone();
        div()
            .id("swarm-dock-tokens")
            .debug_selector(|| "swarm-dock-tokens".into())
            .role(Role::Image)
            .aria_label(format!("Swarm tokens: {detail}"))
            .relative()
            .ml(px(2.))
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(px(5.))
            .text_size(px(11.))
            .line_height(px(16.))
            .font_features(crate::right_panel::tabular())
            .text_color(content(0.45))
            .child(slot.probe())
            .child(format!("↑{}", format_tokens(uncached)))
            .child(format!("↓{}", format_tokens(output)))
            .on_hover(cx.listener(|this, hovered: &bool, _, cx| {
                this.swarm_dock.tokens_hovered = *hovered;
                cx.notify();
            }))
            .when(self.swarm_dock.tokens_hovered, |d| {
                d.child(
                    popover("swarm-dock-tokens-tip", Anchor::Slot(slot.clone()))
                        .side(Side::Top)
                        .align(Align::End)
                        .max_width(420.)
                        .allow_outside_press()
                        .child(
                            div()
                                .px(px(10.))
                                .py(px(6.))
                                .child(
                                    div()
                                        .text_size(px(12.))
                                        .line_height(px(16.))
                                        .text_color(content(1.))
                                        .child("Combined swarm tokens"),
                                )
                                .child(
                                    div()
                                        .text_size(px(11.))
                                        .line_height(px(16.))
                                        .text_color(content(0.5))
                                        .child(detail),
                                ),
                        ),
                )
            })
            .into_any_element()
    }
}

fn swarm_beacon(active: bool, stopped: bool) -> AnyElement {
    if stopped {
        return div()
            .size(px(6.))
            .flex_shrink_0()
            .rounded_full()
            .bg(swarm_rose(0.85))
            .into_any_element();
    }
    if !active {
        return div()
            .size(px(6.))
            .flex_shrink_0()
            .rounded_full()
            .bg(content(0.28))
            .into_any_element();
    }
    crate::pulse::looping(
        "swarm-dock-dot",
        Duration::from_millis(2_000),
        crate::pulse::Rate::Low,
        |phase| {
            let breath = 0.72 + 0.28 * (phase * std::f32::consts::TAU).cos();
            let amber = swarm_amber(breath);
            div()
                .size(px(6.))
                .flex_shrink_0()
                .rounded_full()
                .bg(amber)
                .shadow(vec![
                    gpui::BoxShadow::new(px(0.), px(0.), amber).blur_radius(px(8.)),
                ])
        },
    )
    .into_any_element()
}
