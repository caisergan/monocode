//! App-wide preferences the Settings pages edit. Defaults are the React
//! app's (`settings.ts`, `appearance.ts`, `displayPrefs.ts`, `sounds.ts`).
use monocode_core::provider::Kind;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Full-screen preference. Windowed mode retains the native glass treatment.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum WindowBackground {
    #[cfg_attr(not(target_os = "macos"), default)]
    Solid,
    #[cfg_attr(target_os = "macos", default)]
    Wallpaper,
    Photo(String),
    Glass,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Preferences {
    // General
    pub sounds: bool,
    pub notifications: bool,
    pub project_notifications: serde_json::Value,
    pub notification_projects: serde_json::Value,
    pub file_tabs: String,
    pub file_word_wrap: bool,
    pub file_view_mode: String,
    pub tab_animations: bool,
    pub notes: bool,
    pub quick_composer: bool,
    /// Global search floats as a command panel instead of opening a page.
    pub search_panel: bool,
    pub working_agents: bool,
    pub close_to_tray: bool,
    /// Running an action shows the terminal it runs in.
    pub action_opens_terminal: bool,
    /// Legacy: the new layout opens the terminal as a right panel tab, not a
    /// dock. Read when `terminal_placement` is unset, and kept in step with it.
    pub terminal_in_panel: bool,
    /// Where terminals open: "bottom" (the dock), "panel" (the right panel's
    /// Terminal tab) or "title" (their own title bar tabs). Empty falls back
    /// to `terminal_in_panel`.
    pub terminal_placement: String,
    /// Keep awake: show its footer chip, the mode Start begins ("agents",
    /// "1h", "2h", "4h" or "always"), keep the display on too, keep running
    /// with the lid closed (pmset disablesleep), and the battery percent that ends a session on battery power (0 never does).
    pub keep_awake_footer: bool,
    pub keep_awake_mode: String,
    pub keep_awake_display: bool,
    pub keep_awake_lid: bool,
    pub keep_awake_battery: u32,
    // Appearance
    pub theme: String,
    pub wayland_window_decorations: bool,
    pub workspace_theme: String,
    /// Gentle winter snowfall, accumulating snowdrift, and corner frost around the composer.
    pub composer_snow: bool,
    // Retain the legacy inset-only key when reading and saving preferences.
    pub inset_glass: bool,
    pub accent_color: Option<String>,
    pub diff_palette: String,
    pub theme_hue: u32,
    pub theme_saturation: u32,
    pub theme_dark_lightness: u32,
    pub window_background: WindowBackground,
    pub photo_visibility: u32,
    pub sidebar_opacity: u32,
    // Retain the saved value for compatibility; native window blur is fixed.
    pub sidebar_blur: u32,
    pub body_glass: bool,
    pub chat_background: Option<String>,
    pub chat_background_effect: String,
    pub chat_background_scope: String,
    pub chat_background_empty: u32,
    pub chat_background_session: u32,
    pub collapsed_project_rail: String,
    pub ui_scale: u32,
    pub show_excluded_files: bool,
    // Chat
    pub transcript_layout: String,
    pub anchor_prompts: bool,
    pub paced_reveal: bool,
    /// Tool groups stay closed, even while they run, until clicked open.
    pub collapse_tool_groups: bool,
    /// A finished reply folds its work under "worked for"; off keeps the
    /// text and tool groups inline.
    pub fold_finished_work: bool,
    pub follow_up: String,
    pub model_controls: String,
    pub autocorrect: bool,
    /// Ask before a send re-reads a Claude chat whose prompt cache expired.
    pub confirm_expired_cache_send: bool,
    /// A chat that hits its usage limit continues by itself once it resets.
    pub resume_usage_at_reset: bool,
    pub format_on_save: bool,
    pub autosave: bool,
    pub diff_view: String,
    pub composer_mascot: bool,
    pub composer_hero: String,
    /// What fills an empty session: "ink", "games" or "none".
    pub empty_session: String,
    // Providers
    pub show_remaining_usage: bool,
    /// Providers whose usage the footer always shows; `None` shows each one
    /// turned on in the picker once it has usage.
    pub footer_usage_providers: Option<Vec<String>>,
    /// The footer also shows the open tab's provider, with that tab's
    /// account and model, so it changes as tabs change.
    pub usage_follows_tab: bool,
    pub mask_emails: bool,
    pub idle_agents: u32,
    pub claude_hooks: bool,
    /// Experimental: report Monocode instead of `sdk-cli` as Claude's entrypoint.
    pub claude_entrypoint: bool,
    /// Optional `AGY_CLI_AUTO_COMPACT_OVERRIDE` value for Antigravity (`agy`).
    pub antigravity_auto_compact: Option<String>,
    pub binary_paths: HashMap<String, String>,
    pub disabled_skill_paths: Vec<String>,
    pub skill_source_paths: Vec<String>,
    pub default_provider: Option<String>,
    pub default_models: HashMap<String, String>,
    pub hidden_providers: Vec<String>,
    pub project_providers: HashMap<String, ProviderDefaults>,
    pub favorite_models: Vec<ModelChoice>,
    pub recent_models: Vec<ModelChoice>,
    pub model_picker_tab: Option<String>,
    /// The last access mode picked in a composer; new chats start with it.
    pub default_access: Option<String>,
    /// Last explicit effort choice for each provider, shared across projects.
    pub provider_efforts: HashMap<String, String>,
    /// The model for session titles, branch names, commit messages and pull
    /// requests; `None` lets each use its own harness's quick model.
    pub background_model: Option<ModelChoice>,
    // Monos
    pub monos: bool,
    pub rail_monos_pinned: bool,
    pub mono_menu_bar_icon: bool,
    // Archive
    pub show_archived: bool,
    // Keybindings: a changed shortcut, or `None` for a disabled one.
    pub keybindings: HashMap<String, Option<String>>,
}

pub(crate) const UI_SCALE_PERCENTS: [u32; 16] = [
    50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160, 170, 180, 190, 200,
];

impl Default for Preferences {
    fn default() -> Self {
        Self {
            sounds: true,
            notifications: false,
            project_notifications: serde_json::json!({}),
            notification_projects: serde_json::json!([]),
            file_tabs: "pane".into(),
            file_word_wrap: true,
            file_view_mode: "preview".into(),
            tab_animations: false,
            notes: true,
            quick_composer: true,
            search_panel: false,
            working_agents: true,
            close_to_tray: true,
            action_opens_terminal: true,
            terminal_in_panel: false,
            terminal_placement: String::new(),
            keep_awake_footer: false,
            keep_awake_mode: "agents".into(),
            keep_awake_display: false,
            keep_awake_lid: false,
            keep_awake_battery: 20,
            theme: "dark".into(),
            wayland_window_decorations: true,
            workspace_theme: "default".into(),
            composer_snow: false,
            inset_glass: true,
            accent_color: None,
            diff_palette: "default".into(),
            theme_hue: 240,
            theme_saturation: 0,
            theme_dark_lightness: 9,
            window_background: WindowBackground::default(),
            photo_visibility: 24,
            sidebar_opacity: 85,
            sidebar_blur: 24,
            body_glass: true,
            chat_background: None,
            chat_background_effect: "none".into(),
            chat_background_scope: "all".into(),
            chat_background_empty: 24,
            chat_background_session: 24,
            collapsed_project_rail: "compact".into(),
            ui_scale: 100,
            show_excluded_files: false,
            transcript_layout: "chat".into(),
            anchor_prompts: true,
            paced_reveal: true,
            collapse_tool_groups: false,
            fold_finished_work: true,
            follow_up: "steer".into(),
            model_controls: "menu".into(),
            autocorrect: false,
            confirm_expired_cache_send: true,
            resume_usage_at_reset: true,
            format_on_save: true,
            autosave: false,
            diff_view: "editor".into(),
            composer_mascot: true,
            composer_hero: "all".into(),
            empty_session: "ink".into(),
            show_remaining_usage: false,
            footer_usage_providers: None,
            usage_follows_tab: false,
            mask_emails: true,
            idle_agents: 3,
            claude_hooks: true,
            claude_entrypoint: false,
            antigravity_auto_compact: None,
            binary_paths: HashMap::new(),
            disabled_skill_paths: Vec::new(),
            skill_source_paths: Vec::new(),
            default_provider: None,
            default_models: HashMap::new(),
            hidden_providers: Vec::new(),
            project_providers: HashMap::new(),
            favorite_models: Vec::new(),
            recent_models: Vec::new(),
            model_picker_tab: None,
            default_access: None,
            provider_efforts: HashMap::new(),
            background_model: None,
            monos: true,
            rail_monos_pinned: false,
            mono_menu_bar_icon: true,
            show_archived: false,
            keybindings: HashMap::new(),
        }
    }
}

impl Preferences {
    /// "bottom", "panel" or "title".
    pub(crate) fn terminal_placement(&self) -> &str {
        match self.terminal_placement.as_str() {
            placement @ ("bottom" | "panel" | "title") => placement,
            _ if self.terminal_in_panel => "panel",
            _ => "bottom",
        }
    }

    pub(crate) fn set_terminal_placement(&mut self, placement: &str) {
        self.terminal_placement = placement.to_owned();
        self.terminal_in_panel = placement == "panel";
    }

    pub(crate) fn apply_workspace_theme(&mut self, id: String) {
        let color: gpui::Hsla = gpui::rgb(super::palette(&id, false).surface).into();
        self.theme_hue = (color.h * 360.).round() as u32;
        self.theme_saturation = (color.s * 100.).round() as u32;
        self.theme_dark_lightness = ((color.l * 100.).round() as u32).min(30);
        if id == "winter" {
            self.composer_snow = true;
        }
        self.workspace_theme = id;
    }

    /// The color settings a project copies when it gets its own theme.
    pub(crate) fn project_theme(&self) -> monocode_core::project_appearance::ProjectTheme {
        monocode_core::project_appearance::ProjectTheme {
            workspace_theme: self.workspace_theme.clone(),
            accent_color: self.accent_color.clone(),
            hue: self.theme_hue,
            saturation: self.theme_saturation,
            dark_lightness: self.theme_dark_lightness,
        }
    }

    pub(crate) fn wayland_decorations(&self, compositor: &str) -> Option<gpui::WindowDecorations> {
        (compositor == "Wayland").then_some(if self.wayland_window_decorations {
            gpui::WindowDecorations::Server
        } else {
            gpui::WindowDecorations::Client
        })
    }

    /// SettingsView's Restore defaults: the Appearance page only.
    pub(crate) fn restore_appearance(&mut self) {
        let d = Self::default();
        self.theme = d.theme;
        self.wayland_window_decorations = d.wayland_window_decorations;
        self.accent_color = d.accent_color;
        self.workspace_theme = d.workspace_theme;
        self.composer_snow = d.composer_snow;
        self.window_background = d.window_background;
        self.photo_visibility = d.photo_visibility;
        self.sidebar_opacity = d.sidebar_opacity;
        self.sidebar_blur = d.sidebar_blur;
        self.theme_hue = d.theme_hue;
        self.theme_saturation = d.theme_saturation;
        self.theme_dark_lightness = d.theme_dark_lightness;
        self.body_glass = d.body_glass;
        self.inset_glass = d.inset_glass;
        self.show_excluded_files = d.show_excluded_files;
        self.chat_background_empty = d.chat_background_empty;
        self.chat_background_session = d.chat_background_session;
        self.chat_background_scope = d.chat_background_scope;
        self.diff_palette = d.diff_palette;
        self.chat_background_effect = d.chat_background_effect;
        self.chat_background = d.chat_background;
        self.ui_scale = d.ui_scale;
        self.collapsed_project_rail = d.collapsed_project_rail;
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct ProviderDefaults {
    pub provider: Option<String>,
    pub models: HashMap<String, String>,
    pub hidden: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct ModelChoice {
    pub provider: String,
    pub model: Option<String>,
}

impl gpui::Global for Preferences {}
impl Preferences {
    /// The background model picked in Settings, if any.
    pub(crate) fn background_text_model(&self) -> Option<(Kind, Option<String>)> {
        let choice = self.background_model.as_ref()?;
        Some((Kind::parse(&choice.provider)?, choice.model.clone()))
    }
    pub(crate) fn hidden_for(&self, project: &str) -> Vec<String> {
        let mut hidden = self.hidden_providers.clone();
        if let Some(settings) = self.project_providers.get(project) {
            hidden.extend(settings.hidden.clone());
        }
        hidden.sort();
        hidden.dedup();
        hidden
    }
}

#[cfg(test)]
mod background_tests {
    use super::{Preferences, WindowBackground};

    #[test]
    fn platform_default_applies_to_legacy_settings_and_reset_but_preserves_saved_choices() {
        let mut p: Preferences = serde_json::from_str(
            r#"{"theme":"dark","sidebar_opacity":50,"body_glass":true,"inset_glass":true}"#,
        )
        .unwrap();
        let expected = if cfg!(target_os = "macos") {
            WindowBackground::Wallpaper
        } else {
            WindowBackground::Solid
        };
        assert_eq!(p.window_background, expected);
        assert!(!crate::theme::window_glass(&p, false, true));
        assert_eq!(
            crate::theme::window_glass(&p, false, false),
            crate::theme::GLASS_PLATFORM
        );
        let saved: Preferences = serde_json::from_str(r#"{"window_background":"solid"}"#).unwrap();
        assert_eq!(saved.window_background, WindowBackground::Solid);
        p.window_background = WindowBackground::Wallpaper;
        assert_eq!(
            serde_json::from_value::<Preferences>(serde_json::to_value(&p).unwrap()).unwrap(),
            p
        );
        p.window_background = WindowBackground::Photo("photo.png".into());
        p.photo_visibility = 25;
        let mut restored: Preferences =
            serde_json::from_value(serde_json::to_value(&p).unwrap()).unwrap();
        assert_eq!(restored, p);
        restored.restore_appearance();
        assert_eq!(restored.window_background, expected);
        assert_eq!(
            restored.photo_visibility,
            Preferences::default().photo_visibility
        );
    }
}

#[cfg(test)]
mod decoration_tests {
    use super::Preferences;

    #[test]
    fn decoration_requests_are_scoped_to_the_wayland_backend() {
        for enabled in [true, false] {
            let prefs = Preferences {
                wayland_window_decorations: enabled,
                ..Default::default()
            };
            for compositor in ["X11", "Headless", ""] {
                assert_eq!(prefs.wayland_decorations(compositor), None);
            }
            assert_eq!(
                prefs.wayland_decorations("Wayland"),
                Some(if enabled {
                    gpui::WindowDecorations::Server
                } else {
                    gpui::WindowDecorations::Client
                })
            );
        }
    }

    #[test]
    fn decorations_default_persist_and_restore() {
        let mut prefs: Preferences = serde_json::from_str("{}").unwrap();
        assert!(prefs.wayland_window_decorations);
        prefs.wayland_window_decorations = false;
        let saved = serde_json::to_string(&prefs).unwrap();
        let mut restored: Preferences = serde_json::from_str(&saved).unwrap();
        assert!(!restored.wayland_window_decorations);
        restored.restore_appearance();
        assert!(restored.wayland_window_decorations);
    }

    #[test]
    fn antigravity_auto_compact_defaults_to_none_and_persists() {
        let mut prefs: Preferences = serde_json::from_str("{}").unwrap();
        assert_eq!(prefs.antigravity_auto_compact, None);
        prefs.antigravity_auto_compact = Some("85%".into());
        let saved = serde_json::to_string(&prefs).unwrap();
        let restored: Preferences = serde_json::from_str(&saved).unwrap();
        assert_eq!(restored.antigravity_auto_compact.as_deref(), Some("85%"));
    }
}

#[cfg(test)]
mod hero_tests {
    use super::Preferences;

    #[test]
    fn legacy_toggle_and_all_roster_selections_round_trip() {
        let mut prefs: Preferences = serde_json::from_str(r#"{"composer_mascot":false}"#).unwrap();
        assert_eq!(prefs.composer_hero, "all");
        assert!(!prefs.composer_mascot);
        for (id, _) in crate::superhero::choices() {
            prefs.composer_hero = id.into();
            let saved = serde_json::to_string(&prefs).unwrap();
            assert_eq!(serde_json::from_str::<Preferences>(&saved).unwrap(), prefs);
        }
    }
}
