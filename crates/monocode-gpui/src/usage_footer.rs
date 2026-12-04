use crate::{
    popover::{Anchor, AnchorSlot, Side, popover},
    theme::*,
};
use gpui::{
    App, Context, FocusHandle, FontWeight, KeyBinding, Role, Window, actions, div, prelude::*, px,
    rgb,
};
#[cfg(test)]
use monocode_core::usage::{FetchError, Snapshot};
use monocode_core::{provider::Kind, usage};
use std::time::{Duration, Instant};

mod resets;
mod strip;
pub(crate) use strip::{UsageStrip, reports_usage};

actions!(usage_footer, [DismissUsage, ToggleUsage, RefreshUsage]);
pub(crate) fn bind(cx: &mut App) {
    cx.bind_keys([
        KeyBinding::new("escape", DismissUsage, Some("UsageDetails")),
        KeyBinding::new("enter", ToggleUsage, Some("UsageChip")),
        KeyBinding::new("space", ToggleUsage, Some("UsageChip")),
        KeyBinding::new("enter", RefreshUsage, Some("UsageRefresh")),
        KeyBinding::new("space", RefreshUsage, Some("UsageRefresh")),
    ]);
}

use crate::accounts::{Cached as CachedUsage, Key};

fn index(kind: Kind) -> usize {
    match kind {
        Kind::Codex => 0,
        Kind::Claude => 1,
        _ => {
            2 + Kind::ALL
                .iter()
                .filter(|k| !matches!(k, Kind::Codex | Kind::Claude))
                .position(|k| *k == kind)
                .unwrap()
        }
    }
}

/// Its own cached surface: clock ticks and probe completions don't rebuild chat.
pub(crate) struct UsageFooter {
    kind: Kind,
    key: Key,
    model: Option<String>,
    project: String,
    session: Option<i64>,
    show_accounts: bool,
    confirm_reset: Option<String>,
    _accounts_observation: Option<gpui::Subscription>,
    _account_events: Option<gpui::Subscription>,
    cache: [CachedUsage; Kind::ALL.len()],
    anchor: AnchorSlot,
    trigger: FocusHandle,
    details: FocusHandle,
    previous_focus: Option<FocusHandle>,
    open: bool,
    /// UsageFooter's `footer` variant: the classic layout's bordered strip.
    classic: bool,
    show_remaining: bool,
    _clock: gpui::Task<()>,
}
impl UsageFooter {
    pub(crate) fn context(
        &mut self,
        kind: Kind,
        profile: monocode_core::accounts::Profile,
        model: Option<&str>,
        project: String,
        session: Option<i64>,
        cx: &mut Context<Self>,
    ) {
        let key = Key::new(kind, profile, model);
        let next_model = model.map(str::to_owned);
        let model_changed = self.model != next_model;
        self.model = next_model;
        self.project = project;
        self.session = session;
        if self.key != key {
            self.kind = kind;
            self.key = key;
            self.open = false;
            self.show_accounts = false;
            self.confirm_reset = None;
            if let Some(center) = crate::accounts::get(cx) {
                center.update(cx, |center, cx| {
                    center.cancel_editor_for_surface(crate::accounts::Surface::Footer, None, cx);
                });
            }
            self.cache[index(kind)] = Default::default();
            self.refresh(false, cx);
            cx.notify();
        } else if model_changed {
            cx.notify();
        }
    }
    pub(crate) fn new(kind: Kind, cx: &mut Context<Self>) -> Self {
        let clock = cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor()
                    .timer(Duration::from_secs(30))
                    .await;
                if this
                    .update(cx, |this, cx| {
                        this.refresh(false, cx);
                        cx.notify();
                    })
                    .is_err()
                {
                    break;
                }
            }
        });
        let observation = crate::accounts::get(cx).map(|center| {
            cx.observe(&center, |this, center, cx| {
                if let Some(state) = center.read(cx).usage.get(&this.key).cloned() {
                    this.cache[index(this.kind)] = state;
                }
                cx.notify();
            })
        });
        let mut this = Self {
            _account_events: crate::accounts::get(cx).map(|center| {
                cx.subscribe(
                    &center,
                    |_this, center, event: &crate::accounts::AccountEvent, cx| {
                        let modal_auth =
                            matches!(event, crate::accounts::AccountEvent::AuthStarted)
                                && center.read(cx).has_modal_auth();
                        if modal_auth
                            || matches!(
                                event,
                                crate::accounts::AccountEvent::Select { .. }
                                    | crate::accounts::AccountEvent::PickerDismiss
                                    | crate::accounts::AccountEvent::Manage
                            )
                        {
                            cx.spawn(async move |this, cx| {
                                let _ =
                                    this.update_in(cx, |this, window, cx| this.dismiss(window, cx));
                            })
                            .detach();
                        }
                    },
                )
            }),
            kind,
            key: Key::new(kind, Default::default(), None),
            model: None,
            project: String::new(),
            session: None,
            show_accounts: false,
            confirm_reset: None,
            _accounts_observation: observation,
            cache: Default::default(),
            anchor: AnchorSlot::default(),
            trigger: cx.focus_handle(),
            details: cx.focus_handle(),
            previous_focus: None,
            open: false,
            classic: false,
            show_remaining: false,
            _clock: clock,
        };
        this.refresh(false, cx);
        this
    }
    pub(crate) fn set_remaining(&mut self, remaining: bool, cx: &mut Context<Self>) {
        if self.show_remaining != remaining {
            self.show_remaining = remaining;
            cx.notify();
        }
    }
    fn display_percent(&self, used: f64) -> f64 {
        if self.show_remaining {
            100. - used
        } else {
            used
        }
    }
    fn percent_label(&self, used: f64) -> String {
        format!(
            "{:.0}% {}",
            self.display_percent(used),
            if self.show_remaining { "left" } else { "used" }
        )
    }
    pub(crate) fn set_classic(&mut self, classic: bool, cx: &mut Context<Self>) {
        if self.classic != classic {
            self.classic = classic;
            cx.notify();
        }
    }
    #[cfg(test)]
    pub(crate) fn provider(&mut self, kind: Kind, cx: &mut Context<Self>) {
        if self.kind != kind {
            self.kind = kind;
            self.key = Key::new(kind, Default::default(), None);
            self.model = None;
            self.open = false;
            self.refresh(false, cx);
            cx.notify();
        }
    }
    /// Something to show: windows, or Codex's banked resets.
    pub(crate) fn has_usage(&self) -> bool {
        self.cache[index(self.kind)]
            .snapshot
            .as_ref()
            .is_some_and(|s| !s.windows.is_empty())
            || self.has_banked_resets()
    }
    /// Whether the chip has meaningful content to show in the strip: either
    /// usage windows/resets, or a configured isolated Antigravity profile
    /// (Google Cloud ADC or Gemini API Key) that bills outside consumer quota.
    pub(crate) fn has_display(&self, cx: &App) -> bool {
        if self.has_usage() {
            return true;
        }
        if self.kind != Kind::Antigravity
            || self.key.profile.id == monocode_core::accounts::DEFAULT
            || self.isolated_antigravity_plan(cx).is_none()
        {
            return false;
        }
        !self.cache[index(self.kind)]
            .error
            .as_ref()
            .is_some_and(|e| e.message.to_ascii_lowercase().contains("cli not found"))
    }
    pub(crate) fn fetching(&self) -> bool {
        self.cache[index(self.kind)].fetching
    }
    pub(crate) fn refresh(&mut self, force: bool, cx: &mut Context<Self>) {
        if let Some(center) = crate::accounts::get(cx) {
            let key = self.key.clone();
            center.update(cx, |center, cx| center.refresh(key.clone(), force, cx));
            if let Some(state) = center.read(cx).usage.get(&key).cloned() {
                self.cache[index(self.kind)] = state;
            }
            cx.notify();
            return;
        }
        if cfg!(test) {
            return;
        }
        let slot = index(self.kind);
        let state = &mut self.cache[slot];
        let reset = state.snapshot.as_ref().is_some_and(|s| {
            s.windows.iter().any(|w| {
                w.resets_at
                    .is_some_and(|at| at > s.updated_at && at <= usage::now_ms())
            })
        });
        let interval = if reset { 300 } else { 900 };
        if state.fetching
            || (!force
                && state
                    .attempted
                    .is_some_and(|at| at.elapsed() < Duration::from_secs(interval)))
        {
            return;
        }
        state.fetching = true;
        state.attempted = Some(Instant::now());
        let kind = self.kind;
        let work = cx
            .background_executor()
            .spawn(async move { usage::fetch(kind) });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, cx| {
                // Store by the requested provider, even if the user changed tabs.
                this.cache[slot].complete(result);
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }
    #[cfg(test)]
    pub(crate) fn kind(&self) -> Kind {
        self.kind
    }
    fn toggle(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.open {
            self.dismiss(window, cx);
        } else {
            self.previous_focus = window.focused(cx).filter(|f| *f != self.trigger);
            self.open = true;
            self.show_accounts = false;
            if let Some(center) = crate::accounts::get(cx) {
                let kind = self.kind;
                let key = self.key.clone();
                center.update(cx, |center, cx| {
                    if center
                        .reset_actions
                        .get(&key)
                        .is_some_and(|a| !a.applying() && a.row.is_none())
                    {
                        center.reset_actions.remove(&key);
                    }
                    center.hide_emails();
                    center.load_provider(kind, false, cx);
                });
            }
            window.focus(&self.details, cx);
            cx.notify();
        }
    }
    fn dismiss(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.open {
            return;
        }
        self.open = false;
        self.show_accounts = false;
        self.confirm_reset = None;
        if let Some(center) = crate::accounts::get(cx) {
            center.update(cx, |center, cx| {
                center.cancel_editor_for_surface(crate::accounts::Surface::Footer, None, cx);
            });
        }
        window.focus(self.previous_focus.as_ref().unwrap_or(&self.trigger), cx);
        cx.notify();
    }
    fn chip_windows<'a>(&self, snapshot: &'a usage::Snapshot) -> &'a [usage::Window] {
        if self.kind == Kind::Antigravity
            && snapshot.groups.len() > 1
            && let Some(model) = self.model.as_deref()
        {
            let lower_model = model.to_ascii_lowercase();
            let wants_third_party = lower_model.contains("claude") || lower_model.contains("gpt");
            if wants_third_party
                && let Some(group) = snapshot.groups.iter().find(|group| {
                    let name = group.name.to_ascii_lowercase();
                    let models = group
                        .models
                        .as_deref()
                        .map(str::to_ascii_lowercase)
                        .unwrap_or_default();
                    name.contains("claude")
                        || name.contains("gpt")
                        || models.contains("claude")
                        || models.contains("gpt")
                })
                && !group.windows.is_empty()
            {
                return &group.windows;
            }
        }
        &snapshot.windows
    }
    fn isolated_antigravity_plan(&self, cx: &App) -> Option<&'static str> {
        if self.kind != Kind::Antigravity
            || self.key.profile.id == monocode_core::accounts::DEFAULT
        {
            return None;
        }
        crate::accounts::get(cx).and_then(|center| {
            let identity = center
                .read(cx)
                .identities
                .get(&(Kind::Antigravity, self.key.profile.id.clone()))?;
            if identity.plan.as_deref() == Some("Gemini API Key") {
                Some("Gemini API Key")
            } else {
                Some("Google Cloud ADC")
            }
        })
    }
    fn empty_state_heading(&self, loading: bool, state: &CachedUsage, cx: &App) -> &'static str {
        if loading {
            "Loading usage…"
        } else if let Some(error) = state.error.as_ref().filter(|e| e.unavailable) {
            match self.isolated_antigravity_plan(cx) {
                Some("Gemini API Key") => "Billed via Google AI Studio",
                Some("Google Cloud ADC")
                    if !error.message.to_ascii_lowercase().contains("cli not found") =>
                {
                    "Billed via Google Cloud ADC"
                }
                _ => "Not connected",
            }
        } else {
            "Usage unavailable"
        }
    }
    fn login_view(&self, cx: &App) -> bool {
        let state = &self.cache[index(self.kind)];
        monocode_core::accounts::supports_auth(
            self.kind,
            &self.key.profile,
            monocode_core::accounts::AuthAction::SignIn,
        )
            && state.snapshot.as_ref().is_none_or(|s| s.windows.is_empty())
            && (state.error.as_ref().is_some_and(|e| e.unavailable)
                || crate::accounts::get(cx).is_some_and(|center| {
                    center
                        .read(cx)
                        .has_footer_auth(self.kind, &self.key.profile.id)
                }))
    }
    /// React's AccountSwitchRow, above the sign-in panel.
    fn account_row(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let label = crate::accounts::get(cx)
            .and_then(|center| {
                center
                    .read(cx)
                    .book
                    .list(self.kind)
                    .into_iter()
                    .find(|a| a.id == self.key.profile.id)
            })
            .map(|a| a.label)
            .unwrap_or_else(|| "Removed account".into());
        div()
            .id("usage-switch-account")
            .role(Role::Button)
            .aria_label(format!("Switch account from {label}"))
            .h_8()
            .px(px(10.))
            .rounded_lg()
            .bg(content(0.045))
            .border_1()
            .border_color(content(0.06))
            .hover(|s| s.bg(content(0.08)))
            .cursor_pointer()
            .flex()
            .items_center()
            .gap_2()
            .text_size(px(11.))
            .child(div().flex_1().min_w_0().truncate().child(label))
            .child(
                div()
                    .text_size(px(10.))
                    .text_color(content(0.4))
                    .child("Switch"),
            )
            .child(icon("chevron-right", 12.).text_color(content(0.35)))
            .on_click(cx.listener(|this, _, window, cx| this.open_accounts(window, cx)))
            .into_any_element()
    }
    fn details(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        if self.show_accounts
            && let Some(center) = crate::accounts::get(cx)
        {
            let kind = self.kind;
            let selected = self.key.profile.id.clone();
            let project = self.project.clone();
            let session = self.session;
            let weak = cx.weak_entity();
            let picker = center.update(cx, |center, cx| {
                center.picker(
                    kind,
                    &selected,
                    &project,
                    session,
                    move |window, cx| {
                        let _ = weak.update(cx, |this, cx| {
                            this.show_accounts = false;
                            window.focus(&this.details, cx);
                            cx.notify();
                        });
                    },
                    cx,
                )
            });
            return div()
                .id("footer-account-picker")
                .role(Role::Dialog)
                .aria_label("Choose account")
                .track_focus(&self.details)
                .key_context("UsageDetails")
                .on_action(
                    cx.listener(|this, _: &DismissUsage, window, cx| this.dismiss(window, cx)),
                )
                .child(picker)
                .into_any_element();
        }

        if self.login_view(cx)
            && let Some(center) = crate::accounts::get(cx)
        {
            let panel = center.update(cx, |center, cx| {
                center.footer_auth_panel(self.kind, &self.key.profile.id, cx)
            });
            return div()
                .id("usage-details-content")
                .role(Role::Dialog)
                .aria_label(format!("{} usage details", self.kind.label()))
                .track_focus(&self.details)
                .key_context("UsageDetails")
                .on_action(
                    cx.listener(|this, _: &DismissUsage, window, cx| this.dismiss(window, cx)),
                )
                .flex()
                .flex_col()
                .when(monocode_core::accounts::supports_accounts(self.kind), |d| {
                    d.child(div().px(px(10.)).pt(px(10.)).child(self.account_row(cx)))
                })
                .child(panel)
                .into_any_element();
        }
        let state = &self.cache[index(self.kind)];
        let now = usage::now_ms();
        let updated = match &state.snapshot {
            Some(snapshot) if snapshot.updated_at > 0 => {
                match (now - snapshot.updated_at).max(0) / 60_000 {
                    0 => "Updated just now".to_owned(),
                    minutes @ 1..60 => format!("Updated {minutes}m ago"),
                    minutes => format!("Updated {}h ago", minutes / 60),
                }
            }
            _ => "Rate-limit details".into(),
        };
        let windows = state.snapshot.iter().flat_map(|s| &s.windows);
        // Antigravity's model groups each have their own limits.
        let groups = state
            .snapshot
            .as_ref()
            .map(|s| s.groups.as_slice())
            .filter(|groups| groups.len() > 1)
            .unwrap_or_default();
        let has_windows = state
            .snapshot
            .as_ref()
            .is_some_and(|s| !s.windows.is_empty());
        div()
            .id("usage-details-content")
            .role(Role::Dialog)
            .aria_label(format!("{} usage details", self.kind.label()))
            .track_focus(&self.details)
            .key_context("UsageDetails")
            .on_action(cx.listener(|this, _: &DismissUsage, window, cx| {
                this.dismiss(window, cx);
            }))
            .flex()
            .flex_col()
            .text_size(px(11.))
            .text_color(content(1.))
            .child(
                div()
                    .flex()
                    .items_start()
                    .gap(px(10.))
                    .px_1()
                    .pt(px(2.))
                    .pb(px(10.))
                    .child(
                        div()
                            .size_7()
                            .flex_shrink_0()
                            .rounded_lg()
                            .bg(content(0.06))
                            .border_1()
                            .border_color(content(0.07))
                            .flex()
                            .items_center()
                            .justify_center()
                            .child(provider_icon(self.kind.id(), 16.)),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .child(
                                div()
                                    .text_size(px(13.))
                                    .line_height(px(16.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .child(format!("{} usage", self.kind.label())),
                            )
                            .child(
                                div()
                                    .mt(px(2.))
                                    .text_size(px(10.))
                                    .line_height(px(16.))
                                    .text_color(content(0.4))
                                    .child(updated),
                            )
                            .when(monocode_core::accounts::supports_accounts(self.kind), |d| {
                                d.child(self.account_line(cx))
                            }),
                    )
                    .when(state.fetching, |d| {
                        d.child(
                            div()
                                .mt(px(2.))
                                .flex()
                                .items_center()
                                .gap_1()
                                .text_size(px(10.))
                                .text_color(content(0.4))
                                .child(icon("refresh", 10.).text_color(content(0.4)))
                                .child("Updating"),
                        )
                    }),
            )
            .when(
                state.error.is_some() && (has_windows || self.has_banked_resets()),
                |d| {
                    d.child(
                        div()
                            .mb_2()
                            .rounded_lg()
                            .px(px(10.))
                            .py_2()
                            .bg(gpui::rgba(0xfbbf241a))
                            .text_size(px(10.))
                            .line_height(px(16.))
                            .text_color(rgb(0xfcd34d))
                            .child("Couldn’t refresh. Showing the last available snapshot."),
                    )
                },
            )
            .when(!has_windows && !self.has_banked_resets(), |d| {
                let loading = state.fetching || (state.snapshot.is_none() && state.error.is_none());
                let heading = self.empty_state_heading(loading, state, cx);
                d.child(
                    div()
                        .rounded_lg()
                        .bg(content(0.04))
                        .border_1()
                        .border_color(content(0.06))
                        .px_3()
                        .py_4()
                        .flex()
                        .flex_col()
                        .items_center()
                        .child(
                            div()
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(content(0.65))
                                .child(heading),
                        )
                        .children(state.error.as_ref().map(|error| {
                            div()
                                .mt_1()
                                .max_w(px(240.))
                                .text_center()
                                .text_size(px(10.))
                                .line_height(px(16.))
                                .text_color(content(0.4))
                                .child(error.message.clone())
                        })),
                )
            })
            .when(groups.is_empty(), |d| {
                d.child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(6.))
                        .children(windows.map(|w| self.window_card(w, now))),
                )
            })
            .children(
                groups
                    .iter()
                    .enumerate()
                    .map(|(at, group)| self.group_section(group, at > 0, now)),
            )
            .children(
                state
                    .snapshot
                    .as_ref()
                    .and_then(|s| s.extra_usage_balance)
                    .map(|balance| {
                        div()
                            .mt(px(6.))
                            .rounded_lg()
                            .bg(content(0.045))
                            .border_1()
                            .border_color(content(0.06))
                            .px_3()
                            .py(px(10.))
                            .flex()
                            .justify_between()
                            .items_baseline()
                            .gap_3()
                            .child(
                                div()
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(content(0.65))
                                    .child("Extra usage balance"),
                            )
                            .child(
                                div()
                                    .flex_shrink_0()
                                    .font_weight(FontWeight::MEDIUM)
                                    .child(format!("${balance:.2}")),
                            )
                    }),
            )
            .children(self.suggestion(cx))
            .children(self.banked_resets(cx))
            .into_any()
    }
    /// The active account under the title: "Default account Pro · email ›".
    fn account_line(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let kind = self.kind;
        let id = self.key.profile.id.clone();
        let center = crate::accounts::get(cx);
        let label = center
            .as_ref()
            .and_then(|center| {
                center
                    .read(cx)
                    .book
                    .list(kind)
                    .into_iter()
                    .find(|a| a.id == id)
            })
            .map(|a| a.label)
            .unwrap_or_else(|| "Removed account".into());
        let subtitle = center
            .and_then(|center| center.update(cx, |center, cx| center.subtitle(kind, &id, cx)));
        div()
            .id("usage-switch-account")
            .role(Role::Button)
            .aria_label(format!("Switch {} account", kind.label()))
            .mt_1()
            .ml(px(-4.))
            .max_w_full()
            .px_1()
            .py(px(2.))
            .rounded_sm()
            .flex()
            .items_center()
            .gap_1()
            .text_size(px(10.))
            .text_color(content(0.55))
            .cursor_pointer()
            .hover(|s| s.bg(content(0.1)))
            .child(
                div()
                    .max_w(gpui::relative(0.6))
                    .flex_shrink_0()
                    .truncate()
                    .child(label),
            )
            .children(subtitle.map(|d| d.text_color(content(0.35))))
            .child(icon("chevron-right", 10.).text_color(content(0.55)))
            .on_click(cx.listener(|this, _, window, cx| this.open_accounts(window, cx)))
            .into_any_element()
    }
    fn open_accounts(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.confirm_reset = None;
        self.show_accounts = true;
        if let Some(center) = crate::accounts::get(cx) {
            center.update(cx, |center, cx| {
                center.open_picker(
                    self.kind,
                    &self.key.profile.id,
                    &self.project,
                    self.session,
                    window,
                    cx,
                )
            });
        }
        cx.notify();
    }
    /// A model group's name and its limits.
    fn group_section(&self, group: &usage::WindowGroup, later: bool, now: i64) -> gpui::Div {
        div()
            .flex()
            .flex_col()
            .gap(px(6.))
            .when(later, |d| d.mt(px(10.)))
            .child(
                div()
                    .px_1()
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(content(0.65))
                    .child(group.name.clone()),
            )
            .children(group.windows.iter().map(|w| self.window_card(w, now)))
    }
    fn window_card(&self, w: &usage::Window, now: i64) -> gpui::Div {
        let used = w.used_percent.clamp(0., 100.);
        let shown = self.display_percent(used);
        let label = match w.minutes {
            1_440 => "Daily limit",
            10_080 => "Weekly limit",
            43_200 => "Monthly limit",
            _ => "5-hour limit",
        };
        div()
            .rounded_lg()
            .bg(content(0.045))
            .border_1()
            .border_color(content(0.06))
            .px_3()
            .py(px(10.))
            .child(
                div()
                    .flex()
                    .justify_between()
                    .items_baseline()
                    .gap_3()
                    .child(
                        div()
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(content(0.65))
                            .child(label),
                    )
                    .child(
                        div()
                            .flex_shrink_0()
                            .font_weight(FontWeight::MEDIUM)
                            .child(format!(
                                "{shown:.0}% {}",
                                if self.show_remaining {
                                    "remaining"
                                } else {
                                    "used"
                                }
                            )),
                    ),
            )
            .child(
                div()
                    .mt_2()
                    .h(px(6.))
                    .w_full()
                    .rounded_full()
                    .bg(content(0.1))
                    .overflow_hidden()
                    .child(
                        div()
                            .h_full()
                            .w(gpui::relative(shown as f32 / 100.))
                            .rounded_full()
                            .bg(usage_color(used)),
                    ),
            )
            .child(
                div()
                    .mt(px(6.))
                    .flex()
                    .justify_between()
                    .gap_3()
                    .text_size(px(10.))
                    .line_height(px(16.))
                    .text_color(content(0.4))
                    .child(format!(
                        "{:.0}% {}",
                        100. - shown,
                        if self.show_remaining {
                            "used"
                        } else {
                            "remaining"
                        }
                    ))
                    .child(div().truncate().child(w.reset_label(now))),
            )
    }
    fn suggestion(&self, cx: &mut Context<Self>) -> Option<gpui::AnyElement> {
        let center = crate::accounts::get(cx)?;
        let account = center
            .read(cx)
            .suggestion(self.kind, &self.key.profile.id)?;
        let kind = self.kind;
        let project = self.project.clone();
        let session = self.session;
        let (status, exhausted) = {
            let center = center.read(cx);
            (
                center.status(kind, &account.id),
                center.status(kind, &self.key.profile.id).tone == crate::accounts::Tone::Exhausted,
            )
        };
        Some(
            div()
                .mt_2()
                .rounded_lg()
                .bg(content(0.045))
                .border_1()
                .border_color(content(0.06))
                .px_3()
                .py(px(10.))
                .flex()
                .items_center()
                .gap(px(10.))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .child(
                            div()
                                .text_size(px(10.))
                                .line_height(px(16.))
                                .text_color(content(0.45))
                                .child(format!(
                                    "{} · switch to",
                                    if exhausted {
                                        "Out of usage"
                                    } else {
                                        "Running low"
                                    }
                                )),
                        )
                        .child(
                            div()
                                .mt(px(2.))
                                .flex()
                                .items_center()
                                .gap_2()
                                .min_w_0()
                                .child(
                                    div()
                                        .min_w_0()
                                        .truncate()
                                        .font_weight(FontWeight::MEDIUM)
                                        .child(account.label.clone()),
                                )
                                .child(
                                    crate::accounts::ui::status_label(&status).text_size(px(10.)),
                                ),
                        ),
                )
                .child(
                    crate::settings::widgets::primary_button(
                        "switch-suggested-account",
                        "Switch account",
                        false,
                    )
                    .h_7()
                    .flex_shrink_0()
                    .px(px(10.))
                    .rounded_md()
                    .text_size(px(11.))
                    .child("Switch")
                    .on_click(cx.listener(move |_, _, _, cx| {
                        center.update(cx, |center, cx| {
                            center.choose(kind, account.id.clone(), project.clone(), session, cx)
                        });
                    })),
                )
                .into_any_element(),
        )
    }
}
use crate::accounts::ui::bar_color as usage_color;
impl Render for UsageFooter {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let state = &self.cache[index(self.kind)];
        let now = usage::now_ms();
        let label = if let Some(snapshot) = &state.snapshot {
            self.chip_windows(snapshot)
                .iter()
                .map(|w| {
                    format!(
                        "{:.0}% {}",
                        self.display_percent(w.used_percent),
                        w.countdown(now)
                    )
                })
                .collect::<Vec<_>>()
                .join(" · ")
        } else if state.fetching || state.error.is_none() {
            "···".into()
        } else if let Some(error) = state.error.as_ref().filter(|e| e.unavailable) {
            match self.isolated_antigravity_plan(cx) {
                Some("Gemini API Key") => "AI Studio".into(),
                Some("Google Cloud ADC")
                    if !error.message.to_ascii_lowercase().contains("cli not found") =>
                {
                    "Google Cloud".into()
                }
                _ => "not connected".into(),
            }
        } else {
            "usage unavailable".into()
        };
        let description = state
            .snapshot
            .as_ref()
            .map(|s| {
                self.chip_windows(s)
                    .iter()
                    .map(|w| {
                        format!(
                            "{} · {}",
                            self.percent_label(w.used_percent),
                            w.reset_label(now)
                        )
                    })
                    .collect::<Vec<_>>()
                    .join(" · ")
            })
            .or_else(|| state.error.as_ref().map(|e| e.message.clone()))
            .unwrap_or_else(|| "Loading usage".into());
        let tightest = state.snapshot.as_ref().and_then(|s| {
            self.chip_windows(s)
                .iter()
                .map(|w| w.used_percent)
                .reduce(f64::max)
        });
        let weak = cx.weak_entity();
        let classic = self.classic;
        div()
            .flex_shrink_0()
            .flex()
            .items_center()
            .child(
                div()
                    .id("usage-provider-chip")
                    .role(Role::Button)
                    .aria_label(format!("{} usage details", self.kind.label()))
                    .aria_description(description)
                    .track_focus(&self.trigger)
                    .key_context("UsageChip")
                    .tab_index(0)
                    .relative()
                    .h(px(20.))
                    .map(|d| {
                        if classic {
                            // No negative margin: it leaves the strip
                            // reserving no width, which hides the chip.
                            d.px(px(4.)).rounded_md()
                        } else {
                            d.px(px(8.)).rounded_full()
                        }
                    })
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .cursor_pointer()
                    .hover(|s| s.bg(content(0.1)).text_color(content(1.)))
                    .child(self.anchor.probe())
                    .child(provider_icon(self.kind.id(), 12.))
                    .when_some(tightest, |d, percent| {
                        d.child(
                            div()
                                .w(px(32.))
                                .h(px(4.))
                                .rounded_full()
                                .bg(content(0.1))
                                .overflow_hidden()
                                .child(
                                    div()
                                        .h_full()
                                        .w(gpui::relative(percent as f32 / 100.))
                                        .rounded_full()
                                        .bg(usage_color(percent)),
                                ),
                        )
                    })
                    .child(label)
                    .on_click(cx.listener(|this, _, window, cx| this.toggle(window, cx)))
                    .on_action(
                        cx.listener(|this, _: &ToggleUsage, window, cx| this.toggle(window, cx)),
                    ),
            )
            .when(self.open, |d| {
                d.child(
                    popover("usage-details", Anchor::Slot(self.anchor.clone()))
                        .side(Side::Top)
                        .gap(7.)
                        .width(if self.show_accounts { 340. } else { 300. })
                        .max_height(460.)
                        .padding(if !self.show_accounts && self.login_view(cx) {
                            0.
                        } else {
                            10.
                        })
                        .on_dismiss(move |window, cx| {
                            let _ = weak.update(cx, |this, cx| this.dismiss(window, cx));
                        })
                        .child(self.details(cx)),
                )
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[gpui::test]
    fn details_open_with_keyboard_escape_restores_focus_and_provider_caches_stay_separate(
        cx: &mut gpui::TestAppContext,
    ) {
        cx.update(bind);
        let window = cx.update(|cx| {
            cx.open_window(Default::default(), |_, cx| {
                cx.new(|cx| UsageFooter::new(Kind::Codex, cx))
            })
            .unwrap()
        });
        window
            .update(cx, |footer, w, cx| {
                footer.cache[0].complete(Ok(Snapshot {
                    windows: vec![usage::Window {
                        used_percent: 28.,
                        minutes: 300,
                        resets_at: None,
                    }],
                    updated_at: usage::now_ms(),
                    ..Default::default()
                }));
                w.focus(&footer.trigger, cx);
            })
            .unwrap();
        cx.refresh().unwrap();
        cx.simulate_keystrokes(window.into(), "enter");
        cx.run_until_parked();
        window
            .update(cx, |footer, w, cx| {
                assert!(footer.open);
                assert!(footer.details.is_focused(w));
                cx.notify();
            })
            .unwrap();
        cx.simulate_keystrokes(window.into(), "escape");
        cx.run_until_parked();
        window
            .update(cx, |footer, w, cx| {
                assert!(!footer.open);
                assert!(footer.trigger.is_focused(w));
                footer.provider(Kind::Claude, cx);
                assert!(footer.cache[index(footer.kind)].snapshot.is_none());
                // A late Codex response belongs to Codex, while Claude stays in view.
                footer.cache[0].complete(Ok(Snapshot {
                    windows: vec![usage::Window {
                        used_percent: 42.,
                        minutes: 300,
                        resets_at: None,
                    }],
                    updated_at: usage::now_ms(),
                    ..Default::default()
                }));
                assert!(footer.cache[index(footer.kind)].snapshot.is_none());
                footer.provider(Kind::Codex, cx);
                assert_eq!(
                    footer.cache[0].snapshot.as_ref().unwrap().windows[0].used_percent,
                    42.
                );
            })
            .unwrap();
    }
    #[test]
    fn failed_refresh_keeps_snapshot_but_sign_out_clears_it() {
        let mut state = CachedUsage {
            snapshot: Some(Snapshot::default()),
            fetching: true,
            ..Default::default()
        };
        state.complete(Err(FetchError {
            message: "Offline".into(),
            unavailable: false,
        }));
        assert!(state.snapshot.is_some());
        assert!(!state.fetching);
        state.complete(Err(FetchError {
            message: "Signed out".into(),
            unavailable: true,
        }));
        assert!(state.snapshot.is_none());
        state.complete(Ok(Snapshot::default()));
        assert!(state.error.is_none());
    }

    #[gpui::test]
    fn antigravity_login_view_and_empty_state_distinguish_default_from_isolated_profiles(
        cx: &mut gpui::TestAppContext,
    ) {
        let store = std::sync::Arc::new(std::sync::Mutex::new(
            monocode_core::store::Store::open(std::path::Path::new(":memory:")).unwrap(),
        ));
        cx.update(|cx| {
            bind(cx);
            crate::accounts::install(store, cx);
        });
        let center = cx.update(|cx| crate::accounts::get(cx).unwrap());
        let (api_profile, adc_profile) = center.update(cx, |center, _| {
            let api = center.book.add(Kind::Antigravity, "AI Studio").unwrap();
            let adc = center.book.add(Kind::Antigravity, "Work GCP").unwrap();
            center.identities.insert(
                (Kind::Antigravity, api.id.clone()),
                monocode_core::accounts::Identity {
                    plan: Some("Gemini API Key".into()),
                    name: Some("Google AI Studio".into()),
                    ..Default::default()
                },
            );
            center.identities.insert(
                (Kind::Antigravity, adc.id.clone()),
                monocode_core::accounts::Identity {
                    plan: Some("Google Cloud ADC".into()),
                    name: Some("my-proj · global".into()),
                    organization: Some("my-proj".into()),
                    ..Default::default()
                },
            );
            (center.profile(&api.id), center.profile(&adc.id))
        });

        let window = cx.update(|cx| {
            cx.open_window(Default::default(), |_, cx| {
                cx.new(|cx| UsageFooter::new(Kind::Antigravity, cx))
            })
            .unwrap()
        });

        // Default Antigravity unavailable -> login_view() is true and heading is "Not connected".
        window
            .update(cx, |footer, _, cx| {
                footer.cache[index(Kind::Antigravity)].complete(Err(FetchError {
                    message: "Not signed in".into(),
                    unavailable: true,
                }));
                assert!(footer.login_view(cx));
                assert!(!footer.has_display(cx));
                assert_eq!(
                    footer.empty_state_heading(false, &footer.cache[index(Kind::Antigravity)], cx),
                    "Not connected"
                );
                footer.open = true;
                cx.notify();
            })
            .unwrap();
        cx.refresh().unwrap();

        // Isolated Gemini API Key profile -> login_view() is false, has_display() is true, and non-error billing heading.
        window
            .update(cx, |footer, _, cx| {
                footer.context(
                    Kind::Antigravity,
                    api_profile.clone(),
                    None,
                    "/fixture".into(),
                    None,
                    cx,
                );
                assert!(footer.has_display(cx));
                footer.cache[index(Kind::Antigravity)].complete(Err(FetchError {
                    message: "Gemini API key profiles bill through Google AI Studio.".into(),
                    unavailable: true,
                }));
                assert!(!footer.login_view(cx));
                assert!(footer.has_display(cx));
                assert_eq!(
                    footer.empty_state_heading(false, &footer.cache[index(Kind::Antigravity)], cx),
                    "Billed via Google AI Studio"
                );
                footer.open = true;
                cx.notify();
            })
            .unwrap();
        cx.refresh().unwrap();

        // Isolated Google Cloud ADC profile -> login_view() is false, has_display() is true, and ADC billing heading.
        window
            .update(cx, |footer, _, cx| {
                footer.context(
                    Kind::Antigravity,
                    adc_profile.clone(),
                    None,
                    "/fixture".into(),
                    None,
                    cx,
                );
                assert!(footer.has_display(cx));
                footer.cache[index(Kind::Antigravity)].complete(Err(FetchError {
                    message: "No Antigravity quota.".into(),
                    unavailable: true,
                }));
                assert!(!footer.login_view(cx));
                assert!(footer.has_display(cx));
                assert_eq!(
                    footer.empty_state_heading(false, &footer.cache[index(Kind::Antigravity)], cx),
                    "Billed via Google Cloud ADC"
                );
                // Missing agy CLI must NOT keep chip displayed or masquerade as Google Cloud ADC ready.
                footer.cache[index(Kind::Antigravity)].complete(Err(FetchError {
                    message: "Antigravity CLI not found".into(),
                    unavailable: true,
                }));
                assert!(!footer.has_display(cx));
                assert_eq!(
                    footer.empty_state_heading(false, &footer.cache[index(Kind::Antigravity)], cx),
                    "Not connected"
                );
                footer.cache[index(Kind::Antigravity)].complete(Err(FetchError {
                    message: "Provider request timed out".into(),
                    unavailable: false,
                }));
                assert_eq!(
                    footer.empty_state_heading(false, &footer.cache[index(Kind::Antigravity)], cx),
                    "Usage unavailable"
                );
                footer.open = true;
                cx.notify();
            })
            .unwrap();
        cx.refresh().unwrap();
    }

    #[gpui::test]
    fn footer_dismiss_and_context_change_cancel_pending_antigravity_editor(
        cx: &mut gpui::TestAppContext,
    ) {
        let store = std::sync::Arc::new(std::sync::Mutex::new(
            monocode_core::store::Store::open(std::path::Path::new(":memory:")).unwrap(),
        ));
        cx.update(|cx| {
            bind(cx);
            crate::accounts::install(store, cx);
        });
        let center = cx.update(|cx| crate::accounts::get(cx).unwrap());
        let window = cx.update(|cx| {
            cx.open_window(Default::default(), |_, cx| {
                cx.new(|cx| UsageFooter::new(Kind::Antigravity, cx))
            })
            .unwrap()
        });

        // 1. Dismissing an open footer popover cancels the Footer account editor.
        window
            .update(cx, |footer, window, cx| {
                footer.open = true;
                footer.show_accounts = true;
                center.update(cx, |center, cx| {
                    center.start_edit(
                        Kind::Antigravity,
                        None,
                        crate::accounts::Surface::Footer,
                        window,
                        cx,
                    );
                });
                footer.dismiss(window, cx);
                assert!(!footer.open);
                assert!(!footer.show_accounts);
                // Calling cancel_editor_for_surface again returns false since dismiss already cleared it.
                assert!(!center.update(cx, |center, cx| {
                    center.cancel_editor_for_surface(crate::accounts::Surface::Footer, None, cx)
                }));
            })
            .unwrap();

        // 2. Switching provider context while footer editor is open cancels it too.
        window
            .update(cx, |footer, window, cx| {
                footer.open = true;
                footer.show_accounts = true;
                center.update(cx, |center, cx| {
                    center.start_edit(
                        Kind::Antigravity,
                        None,
                        crate::accounts::Surface::Footer,
                        window,
                        cx,
                    );
                });
                footer.context(
                    Kind::Claude,
                    Default::default(),
                    None,
                    "/fixture".into(),
                    None,
                    cx,
                );
                assert!(!footer.open);
                assert!(!footer.show_accounts);
                assert!(!center.update(cx, |center, cx| {
                    center.cancel_editor_for_surface(crate::accounts::Surface::Footer, None, cx)
                }));
            })
            .unwrap();
    }

    #[gpui::test]
    fn antigravity_chip_windows_follows_active_model_and_details_renders_both_groups(
        cx: &mut gpui::TestAppContext,
    ) {
        let store = std::sync::Arc::new(std::sync::Mutex::new(
            monocode_core::store::Store::open(std::path::Path::new(":memory:")).unwrap(),
        ));
        cx.update(|cx| {
            bind(cx);
            crate::accounts::install(store, cx);
        });
        let center = cx.update(|cx| crate::accounts::get(cx).unwrap());
        let adc_profile = center.update(cx, |center, _| {
            let adc = center.book.add(Kind::Antigravity, "Enterprise GCP").unwrap();
            center.identities.insert(
                (Kind::Antigravity, monocode_core::accounts::DEFAULT.into()),
                monocode_core::accounts::Identity {
                    plan: Some("Google AI Ultra".into()),
                    ..Default::default()
                },
            );
            center.identities.insert(
                (Kind::Antigravity, adc.id.clone()),
                monocode_core::accounts::Identity {
                    plan: Some("Gemini Enterprise".into()),
                    name: Some("ent-proj · global".into()),
                    organization: Some("ent-proj".into()),
                    ..Default::default()
                },
            );
            center.profile(&adc.id)
        });

        let now = usage::now_ms();
        let gemini_windows = vec![
            usage::Window {
                used_percent: 10.,
                minutes: 300,
                resets_at: Some(now + 3_600_000),
            },
            usage::Window {
                used_percent: 15.,
                minutes: 10_080,
                resets_at: Some(now + 4 * 86_400_000),
            },
        ];
        let claude_windows = vec![
            usage::Window {
                used_percent: 50.,
                minutes: 300,
                resets_at: Some(now + 5_400_000),
            },
            usage::Window {
                used_percent: 90.,
                minutes: 10_080,
                resets_at: Some(now + 86_400_000),
            },
        ];
        let snapshot = Snapshot {
            windows: gemini_windows.clone(),
            updated_at: now,
            identity: Some(monocode_core::accounts::Identity {
                plan: Some("Google AI Ultra".into()),
                ..Default::default()
            }),
            groups: vec![
                usage::WindowGroup {
                    name: "Gemini Models".into(),
                    models: None,
                    windows: gemini_windows.clone(),
                },
                usage::WindowGroup {
                    name: "Claude and GPT models".into(),
                    models: Some("Claude Opus 5.5, Claude Sonnet 5.5".into()),
                    windows: claude_windows.clone(),
                },
            ],
            ..Default::default()
        };

        let window = cx.update(|cx| {
            cx.open_window(Default::default(), |_, cx| {
                cx.new(|cx| UsageFooter::new(Kind::Antigravity, cx))
            })
            .unwrap()
        });

        window
            .update(cx, |footer, _, cx| {
                footer.cache[index(Kind::Antigravity)].complete(Ok(snapshot.clone()));
                // Default / Gemini model selects Gemini Models windows.
                assert_eq!(footer.chip_windows(&snapshot), gemini_windows.as_slice());

                footer.context(
                    Kind::Antigravity,
                    Default::default(),
                    Some("gemini-4-neon"),
                    "/fixture".into(),
                    None,
                    cx,
                );
                assert_eq!(footer.chip_windows(&snapshot), gemini_windows.as_slice());
                assert!(footer.cache[index(Kind::Antigravity)].snapshot.is_some());

                // Claude and GPT models select "Claude and GPT models" windows without dropping cached snapshot.
                for model in ["claude-opus-5-5", "claude-sonnet-5-5", "gpt-oss-120b"] {
                    footer.context(
                        Kind::Antigravity,
                        Default::default(),
                        Some(model),
                        "/fixture".into(),
                        None,
                        cx,
                    );
                    assert_eq!(
                        footer.chip_windows(&snapshot),
                        claude_windows.as_slice(),
                        "expected Claude/GPT group for model `{model}`"
                    );
                    assert!(footer.cache[index(Kind::Antigravity)].snapshot.is_some());
                }

                // Switching back to Gemini model restores Gemini windows.
                footer.context(
                    Kind::Antigravity,
                    Default::default(),
                    Some("gemini-4-neon"),
                    "/fixture".into(),
                    None,
                    cx,
                );
                assert_eq!(footer.chip_windows(&snapshot), gemini_windows.as_slice());

                // Open multi-group details popover to smoke-render both Gemini and Claude sections.
                footer.open = true;
                cx.notify();
            })
            .unwrap();
        cx.refresh().unwrap();

        // Isolated ADC profile with enriched tier ("Gemini Enterprise") still uses ADC billing fallback.
        window
            .update(cx, |footer, _, cx| {
                footer.context(
                    Kind::Antigravity,
                    adc_profile.clone(),
                    None,
                    "/fixture".into(),
                    None,
                    cx,
                );
                footer.cache[index(Kind::Antigravity)].complete(Err(FetchError {
                    message: "No Antigravity quota.".into(),
                    unavailable: true,
                }));
                assert_eq!(
                    footer.empty_state_heading(false, &footer.cache[index(Kind::Antigravity)], cx),
                    "Billed via Google Cloud ADC"
                );
                // Non-Antigravity providers always use primary snapshot.windows.
                footer.context(
                    Kind::Claude,
                    Default::default(),
                    Some("claude-opus-5-5"),
                    "/fixture".into(),
                    None,
                    cx,
                );
                assert_eq!(footer.chip_windows(&snapshot), gemini_windows.as_slice());
            })
            .unwrap();
    }
}
