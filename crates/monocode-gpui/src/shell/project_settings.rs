use super::*;
use crate::{
    project_background::ProjectBackground,
    project_settings::{AppearanceControls, BackgroundDialog, Event, project_icon_active},
    project_theme::ThemeDialog,
};
use monocode_core::project_appearance::ProjectAppearance;

/// A project dialog from the project menu: its background or theme colors.
pub(super) struct OpenBackground {
    view: ProjectDialog,
    _events: Subscription,
}
#[derive(Clone)]
enum ProjectDialog {
    Background(Entity<BackgroundDialog>),
    Theme(Entity<ThemeDialog>),
}
impl Shell {
    pub(super) fn appearance(&self, path: &str) -> ProjectAppearance {
        self.workspace
            .project_appearance
            .get(path)
            .cloned()
            .unwrap_or_default()
    }
    pub(super) fn project_label(&self, path: &str) -> String {
        self.appearance(path).label(path)
    }
    pub(super) fn project_mark(&self, path: &str, side: f32) -> AnyElement {
        self.project_mark_active(path, side, false)
    }
    pub(super) fn project_mark_active(&self, path: &str, side: f32, active: bool) -> AnyElement {
        project_icon_active(&self.appearance(path), path, side, active)
    }
    /// Whether `project` has at least one live working session not halted on approval.
    /// Matches session `cwd` via `path_key` (and any active `worktree_focus` path)
    /// so worktree sessions animate their parent project without false positives on
    /// sibling or nested projects, and skips archived/deleting sessions.
    pub(super) fn project_is_busy(&self, project: &str, cx: &App) -> bool {
        if project.is_empty() {
            return false;
        }
        let key = monocode_core::files::path_key(project);
        let focus_key = self
            .worktree_focus
            .get(project)
            .map(|focus| monocode_core::files::path_key(&focus.path));
        let matches_project = |cwd: &str| {
            let cwd_key = monocode_core::files::path_key(cwd);
            cwd_key == key || focus_key.as_deref() == Some(cwd_key.as_str())
        };
        let mut seen = HashSet::new();
        self.order
            .iter()
            .copied()
            .chain(self.remote_marks.keys().copied())
            .filter(|id| seen.insert(*id))
            .any(|id| {
                if self.deleting.contains(&id) {
                    return false;
                }
                if let Some(view) = self.sessions.get(&id) {
                    let view = view.read(cx);
                    if view.summary.archived {
                        return false;
                    }
                    if view.responding() {
                        return !view.needs_approval() && matches_project(&view.summary.cwd);
                    }
                    // Loaded live sessions stay authoritative over stale remote_marks,
                    // except when their history was evicted or never loaded yet.
                    if view.history_loaded() {
                        return false;
                    }
                }
                let Some(&(running, waiting)) = self.remote_marks.get(&id) else {
                    return false;
                };
                if !running || waiting {
                    return false;
                }
                let Some(summary) = self.session_summaries.get(&id) else {
                    return false;
                };
                !summary.archived && matches_project(&summary.cwd)
            })
    }
    pub(super) fn save_project_appearance(
        &mut self,
        path: String,
        mut appearance: ProjectAppearance,
        cx: &mut Context<Self>,
    ) {
        appearance.normalize();
        for session in self.sessions.values() {
            if session.read(cx).summary.cwd == path {
                session.update(cx, |session, cx| {
                    session.set_project_appearance(appearance.clone(), cx)
                });
            }
        }
        self.workspace.project_appearance.insert(path, appearance);
        self.invalidate_chrome(cx);
        self.persist(cx);
        cx.notify();
    }
    pub(super) fn project_appearance_controls(
        &self,
        path: &str,
        events: &mut Vec<Subscription>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Entity<AppearanceControls> {
        let path = path.to_owned();
        let controls =
            cx.new(|cx| AppearanceControls::new(path.clone(), self.appearance(&path), cx));
        events.push(cx.subscribe_in(
            &controls,
            window,
            move |this, _, event: &Event, window, cx| match event {
                Event::Changed(appearance) => {
                    this.save_project_appearance(path.clone(), appearance.clone(), cx)
                }
                Event::Close => {
                    this.close_menu(cx);
                    this.focus_workspace(window, cx);
                }
            },
        ));
        controls
    }
    pub(super) fn project_settings_flyout(
        &self,
        events: &mut Vec<Subscription>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Flyout {
        let target = MenuTarget::Project {
            path: self.workspace.project.clone(),
            rail: false,
        };
        let (label, items, width, style) = self.menu_items(&target, events, window, cx);
        let menu = cx.new(|cx| Menu::embedded(label, items, cx).width(width).style(style));
        let surface = menu.read(cx).surface_region();
        let focus = menu.read(cx).content_focus();
        events.push(cx.subscribe_in(
            &menu,
            window,
            move |this, _, event: &MenuEvent, window, cx| {
                this.close_menu(cx);
                if let MenuEvent::Picked(action, row) = event {
                    this.run_menu(target.clone(), action, *row, window, cx);
                }
                if this.background_dialog.is_none() {
                    this.focus_workspace(window, cx);
                }
                cx.notify();
            },
        ));
        Flyout {
            view: menu.into(),
            width,
            max_width: None,
            padding: 8.,
            height: None,
            max_height: Some(640.),
            focus: Some(focus),
            surface: Some(surface),
        }
    }
    /// The Theme colors dialog for `path`. Its colors show live, so the
    /// project opens first.
    pub(super) fn open_project_theme(
        &mut self,
        path: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.workspace.project != path {
            self.select_project(path.clone(), window, cx);
        }
        self.close_menu(cx);
        self.close_preview(cx);
        let prefs = &self.workspace.preferences;
        let light = prefs.theme == "light"
            || (prefs.theme == "system"
                && matches!(
                    window.appearance(),
                    gpui::WindowAppearance::Light | gpui::WindowAppearance::VibrantLight
                ));
        let app = prefs.project_theme();
        let appearance = self.appearance(&path);
        let view = cx.new(|cx| ThemeDialog::new(path.clone(), appearance, app, light, cx));
        let events = self.project_dialog_events(&view, path, window, cx);
        window.focus(&view.focus_handle(cx), cx);
        self.background_dialog = Some(OpenBackground {
            view: ProjectDialog::Theme(view),
            _events: events,
        });
        cx.notify();
    }
    fn project_dialog_events<T: gpui::EventEmitter<Event>>(
        &mut self,
        view: &Entity<T>,
        path: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Subscription {
        cx.subscribe_in(
            view,
            window,
            move |this, _, event: &Event, window, cx| match event {
                Event::Changed(appearance) => {
                    this.save_project_appearance(path.clone(), appearance.clone(), cx)
                }
                Event::Close => this.close_background_dialog(window, cx),
            },
        )
    }
    pub(super) fn open_background_dialog(
        &mut self,
        path: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.close_menu(cx);
        self.close_preview(cx);
        let view = cx.new(|cx| BackgroundDialog::new(path.clone(), self.appearance(&path), cx));
        let events = self.project_dialog_events(&view, path, window, cx);
        window.focus(&view.focus_handle(cx), cx);
        self.background_dialog = Some(OpenBackground {
            view: ProjectDialog::Background(view),
            _events: events,
        });
        cx.notify();
    }
    fn close_background_dialog(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.background_dialog = None;
        self.focus_workspace(window, cx);
        cx.notify();
    }
    pub(super) fn background_modal(
        &self,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let view = self.background_dialog.as_ref()?.view.clone();
        let viewport = window.viewport_size();
        let width = 420f32.min(viewport.width.as_f32() - 24.);
        let (measured, popup_region, view): (_, _, gpui::AnyView) = match view {
            ProjectDialog::Background(view) => (
                view.read(cx).measured_height().unwrap_or(622.),
                view.read(cx).popup_region(),
                view.into(),
            ),
            ProjectDialog::Theme(view) => (
                view.read(cx).measured_height().unwrap_or(490.),
                Default::default(),
                view.into(),
            ),
        };
        let height = (measured + 2.).min(viewport.height.as_f32() - 32.);
        let anchor = Anchor::Point(gpui::point(
            px((viewport.width.as_f32() - width) / 2.),
            px((viewport.height.as_f32() - height) / 2.),
        ));
        let weak = cx.weak_entity();
        Some(
            div()
                .absolute()
                .size_full()
                .child(crate::modal::scrim("project-background-scrim"))
                .child(
                    popover("project-background-modal", anchor)
                        .modal_surface(self.workspace.boxy_layout())
                        .width(width)
                        .gap(0.)
                        .max_height(viewport.height.as_f32() - 32.)
                        .ignore(popup_region)
                        .priority(60)
                        .on_dismiss(move |window, cx| {
                            let _ = weak
                                .update(cx, |this, cx| this.close_background_dialog(window, cx));
                        })
                        .child(view),
                )
                .into_any_element(),
        )
    }
    /// Resolve one image for the whole window. The focused conversation
    /// supplies the scope and opacity even when several panes are visible.
    pub(super) fn fullscreen_artwork(
        &mut self,
        expanded: bool,
        cx: &mut Context<Self>,
    ) -> Option<Entity<ProjectBackground>> {
        let p = &self.workspace.preferences;
        let active = self
            .workspace
            .active
            .and_then(|id| self.sessions.get(&id))
            .map(|chat| chat.read(cx));
        let empty = active.is_none_or(|chat| !chat.summary.has_messages);
        let artwork = if !expanded {
            None
        } else if let crate::settings::WindowBackground::Photo(path) = &p.window_background {
            let opacity = p.photo_visibility.clamp(5, 40) as f32 / 100.;
            Some(monocode_core::project_appearance::Background {
                path: path.clone(),
                empty_opacity: opacity,
                session_opacity: opacity,
                ..Default::default()
            })
        } else if cfg!(target_os = "macos")
            && p.window_background == crate::settings::WindowBackground::Wallpaper
        {
            None
        } else if p.chat_background.is_some()
            && !active.is_some_and(|chat| {
                self.workspace
                    .project_appearance
                    .get(&chat.summary.cwd)
                    .is_some_and(|a| a.background.is_some())
            })
        {
            use monocode_core::project_appearance::{Background, Effect, Scope};
            p.chat_background.as_ref().map(|path| Background {
                path: path.clone(),
                effect: match p.chat_background_effect.as_str() {
                    "dither" => Effect::Dither,
                    "ascii" => Effect::Ascii,
                    "halftone" => Effect::Halftone,
                    "scanlines" => Effect::Scanlines,
                    "gradient-blur" => Effect::GradientBlur,
                    _ => Effect::None,
                },
                scope: if p.chat_background_scope == "empty" {
                    Scope::Empty
                } else {
                    Scope::All
                },
                empty_opacity: p.chat_background_empty.clamp(5, 65) as f32 / 100.,
                session_opacity: p.chat_background_session.clamp(5, 65) as f32 / 100.,
            })
        } else {
            None
        };
        let Some(artwork) = artwork.filter(|b| b.opacity(empty) > 0.) else {
            self.window_photo = None;
            return None;
        };
        let view = self
            .window_photo
            .get_or_insert_with(|| cx.new(|_| ProjectBackground::wallpaper()));
        view.update(cx, |view, cx| {
            view.configure(Some(artwork), empty, None, cx)
        });
        Some(view.clone())
    }

    pub(super) fn chat_with_background(
        &mut self,
        id: i64,
        chat: Option<Entity<Conversation>>,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let Some(chat) = chat else {
            return div().flex_1().min_h_0();
        };
        let (path, empty) = {
            let session = chat.read(cx);
            (session.summary.cwd.clone(), !session.summary.has_messages)
        };
        let appearance = self.appearance(&path);
        let classic = self.workspace.boxy_layout();
        chat.update(cx, |session, cx| {
            session.set_project_appearance(appearance.clone(), cx);
            session.set_classic_layout(classic, cx);
        });
        let settings = appearance.background.filter(|b| b.opacity(empty) > 0.);
        if settings.is_none() {
            self.backgrounds.remove(&id);
        }
        let background = settings.map(|settings| {
            let clip = (!self.workspace.boxy_layout()).then(|| self.background_card.clone());
            let background = self
                .backgrounds
                .entry(id)
                .or_insert_with(|| cx.new(|_| ProjectBackground::default()))
                .clone();
            background.update(cx, |background, cx| {
                background.configure(Some(settings), empty, clip, cx)
            });
            background
        });
        if self.workspace.active == Some(id) {
            let previous = self.backdrop.replace((id, background.is_some()));
            if let (Some((previous, false)), Some(background)) = (previous, &background)
                && previous != id
            {
                background.update(cx, |background, cx| background.fade_in(cx));
            }
        }
        let linked = if self.workspace.active == Some(id) && !self.review_focused {
            self.linked_notice(id, cx)
        } else {
            None
        };
        div()
            .flex_1()
            .min_h_0()
            .relative()
            .overflow_hidden()
            .when_some(background, |d, background| {
                d.child(background.cached(StyleRefinement::default().absolute().size_full()))
            })
            .child(
                div()
                    .relative()
                    .size_full()
                    .child(chat.cached(StyleRefinement::default().size_full())),
            )
            .children(linked.map(|notice| {
                div()
                    .absolute()
                    .top(px(12.))
                    .right(px(12.))
                    .w(px(320.))
                    .max_w_full()
                    .child(notice)
            }))
    }
}

impl Shell {
    pub(super) fn project_notification_menu(&self, cwd: &str) -> MenuAction {
        let now = monocode_core::time::now_ms();
        let prefs = &self.workspace.preferences;
        let muted = prefs.known_notification_project_id(cwd).is_some_and(|id| {
            let preference = &prefs.project_notifications[id];
            preference.get("mutedUntil") == Some(&serde_json::Value::Null)
                || preference["mutedUntil"].as_u64().is_some_and(|at| at > now)
        });
        if muted {
            MenuAction::new("mute:resume", "Resume notifications").icon("bell")
        } else {
            MenuAction::new("notifications-mute", "Mute notifications")
                .icon("bell-off")
                .submenu(vec![
                    MenuAction::new("mute:1h", "For 1 hour"),
                    MenuAction::new("mute:4h", "For 4 hours"),
                    MenuAction::new("mute:8h", "For 8 hours"),
                    MenuAction::new("mute:forever", "Until resumed"),
                    MenuAction::new("mute:custom", "Custom…"),
                ])
        }
    }

    pub(super) fn run_project_notification_menu(
        &mut self,
        cwd: &str,
        action: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if action == "mute:custom" {
            self.open_settings(crate::settings::Section::Inbox, window, cx);
            return;
        }
        if action == "mute:resume" {
            self.workspace.preferences.resume_notification_project(cwd);
        } else {
            let hours = match action {
                "mute:1h" => Some(1),
                "mute:4h" => Some(4),
                "mute:8h" => Some(8),
                "mute:forever" => None,
                _ => return,
            };
            let until = hours.map(|hours| monocode_core::time::now_ms() + hours * 3_600_000);
            self.workspace
                .preferences
                .mute_notification_project(cwd, until);
        }
        self.apply_preferences(cx);
        self.sync_settings(cx);
        self.persist(cx);
        cx.notify();
    }
}
