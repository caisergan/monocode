//! Shared provider accounts, identities and per-account subscription snapshots.
mod masked;
pub(crate) mod resets;
mod signin;
pub(crate) mod ui;
use crate::{
    input::{self, Input},
    runtime::{Database, locked},
};
use gpui::{
    App, Context, Entity, EventEmitter, Focusable, Global, Subscription, Task, Window, prelude::*,
};
use monocode_core::{
    accounts::{self, Account, AuthAction, Book, Profile},
    provider::Kind,
    usage::{self, FetchError, Snapshot},
};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

pub(crate) struct Shared(pub Entity<Accounts>);
impl Global for Shared {}
pub(crate) fn get(cx: &App) -> Option<Entity<Accounts>> {
    cx.try_global::<Shared>().map(|s| s.0.clone())
}
pub(crate) fn install(store: Database, cx: &mut App) {
    if get(cx).is_some() {
        return;
    }
    let (root, book) = locked(&store)
        .map(|s| {
            (
                s.data_dir().map(Path::to_path_buf),
                s.provider_accounts().unwrap_or_default(),
            )
        })
        .unwrap_or_default();
    let root = root.unwrap_or_else(|| {
        std::env::temp_dir().join(format!(
            "monocode-test-accounts-{}",
            monocode_core::mono::new_id()
        ))
    });
    let center = cx.new(|cx| Accounts::new(root, book, store, cx));
    cx.set_global(Shared(center));
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct Key {
    pub kind: Kind,
    pub profile: Profile,
    pub billing: String,
}
impl Key {
    pub(crate) fn new(kind: Kind, profile: Profile, model: Option<&str>) -> Self {
        let billing = if kind == Kind::Pi {
            model
                .unwrap_or("")
                .trim_start_matches("pi:")
                .split('/')
                .next()
                .unwrap_or("")
                .into()
        } else if kind == Kind::Hermes {
            // `<provider>:<model>` or `<provider>/<model>`: Hermes bills
            // through the provider, so a change of provider is a different
            // usage to show. Share the exact normalization used by
            // `monocode_core::usage::hermes`.
            usage::hermes_model_provider(model).unwrap_or_default()
        } else {
            String::new()
        };
        Self {
            kind,
            profile,
            billing,
        }
    }
    fn model(&self) -> Option<String> {
        (!self.billing.is_empty()).then(|| format!("{}/", self.billing))
    }
}
#[derive(Clone, Default)]
pub(crate) struct Cached {
    pub snapshot: Option<Snapshot>,
    pub fetching: bool,
    pub error: Option<FetchError>,
    pub attempted: Option<Instant>,
    pub generation: u64,
    pub queued: bool,
}
impl Cached {
    pub(crate) fn complete(&mut self, result: Result<Snapshot, FetchError>) {
        self.fetching = false;
        match result {
            Ok(snapshot) => {
                self.snapshot = Some(snapshot);
                self.error = None;
            }
            Err(error) => {
                if error.unavailable {
                    self.snapshot = None;
                }
                self.error = Some(error);
            }
        }
    }
}
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Tone {
    Ready,
    Low,
    Exhausted,
    Checking,
    Unknown,
}
pub(crate) struct Status {
    pub tone: Tone,
    pub label: String,
    pub detail: Option<String>,
}
#[derive(Clone)]
pub(crate) enum AccountEvent {
    Updated,
    AuthStarted,
    PickerDismiss,
    Manage,
    Authenticated(Kind, String),
    Removing(Kind, String),
    Select {
        kind: Kind,
        id: String,
        project: String,
        session: Option<i64>,
    },
}
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Surface {
    Settings,
    InlineSettings,
    Footer,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AntigravityEditorMode {
    Adc,
    GeminiApiKey,
}
struct AntigravityEditor {
    mode: AntigravityEditorMode,
    pending_id: Option<String>,
    has_existing_api_key: bool,
    loading_profile: bool,
    load_generation: u64,
    initial_config: Option<accounts::antigravity::AntigravityProfileConfig>,
    gcloud_refreshed: bool,
    adc_path: Entity<Input>,
    adc_project: Entity<Input>,
    adc_location: Entity<Input>,
    api_key: Entity<Input>,
    base_url: Entity<Input>,
    gcloud_cancel: Option<Arc<AtomicBool>>,
    _subscriptions: Vec<Subscription>,
}
struct Editor {
    kind: Kind,
    id: Option<String>,
    input: Entity<Input>,
    surface: Surface,
    previous_focus: Option<gpui::FocusHandle>,
    antigravity: Option<AntigravityEditor>,
    _submit: Subscription,
    _changed: Subscription,
}
struct SignIn {
    kind: Kind,
    profile: Profile,
    action: AuthAction,
    antigravity_switch: Option<accounts::antigravity::AntigravityOAuthKind>,
    surface: Surface,
    cancel: Arc<AtomicBool>,
    complete: bool,
    error: Option<String>,
    adding: Option<Account>,
    started: Instant,
}
struct Picker {
    kind: Kind,
    project: String,
    session: Option<i64>,
    index: usize,
}
pub(crate) struct Accounts {
    pub book: Book,
    pub root: PathBuf,
    pub usage: HashMap<Key, Cached>,
    pub reset_actions: HashMap<Key, resets::ResetAction>,
    pub identities: HashMap<(Kind, String), accounts::Identity>,
    identity_loading: std::collections::HashSet<(Kind, String)>,
    identity_generation: HashMap<(Kind, String), u64>,
    store: Database,
    editor: Option<Editor>,
    editor_generation: u64,
    signin: Option<SignIn>,
    pub error: Option<String>,
    working: bool,
    pub mask_emails: bool,
    pub show_remaining: bool,
    revealed: std::collections::HashSet<(Kind, String)>,
    dialog_focus: gpui::FocusHandle,
    dialog_presented: bool,
    previous_focus: Option<gpui::FocusHandle>,
    picker_focus: gpui::FocusHandle,
    picker: Option<Picker>,
    _clock: Task<()>,
}
impl EventEmitter<AccountEvent> for Accounts {}
impl Accounts {
    fn new(root: PathBuf, book: Book, store: Database, cx: &mut Context<Self>) -> Self {
        #[cfg(test)]
        accounts::antigravity::use_memory_secret_store_for_tests();
        let clock = cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor()
                    .timer(Duration::from_secs(30))
                    .await;
                if this
                    .update(cx, |this, cx| {
                        let keys: Vec<_> = this.usage.keys().cloned().collect();
                        for key in keys {
                            this.refresh(key, false, cx);
                        }
                        cx.notify();
                    })
                    .is_err()
                {
                    break;
                }
            }
        });
        Self {
            book,
            root,
            store,
            usage: HashMap::new(),
            reset_actions: HashMap::new(),
            identities: HashMap::new(),
            identity_loading: Default::default(),
            identity_generation: Default::default(),
            editor: None,
            editor_generation: 0,
            signin: None,
            error: None,
            working: false,
            mask_emails: true,
            show_remaining: false,
            revealed: Default::default(),
            dialog_focus: cx.focus_handle(),
            dialog_presented: false,
            previous_focus: None,
            picker_focus: cx.focus_handle(),
            picker: None,
            _clock: clock,
        }
    }
    pub(crate) fn profile(&self, id: &str) -> Profile {
        Profile::new(id, &self.root)
    }
    pub(crate) fn hide_emails(&mut self) {
        self.revealed.clear();
    }
    pub(crate) fn open_picker(
        &mut self,
        kind: Kind,
        selected: &str,
        project: &str,
        session: Option<i64>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.picker = Some(Picker {
            kind,
            project: project.into(),
            session,
            index: self
                .book
                .list(kind)
                .iter()
                .position(|a| a.id == selected)
                .unwrap_or_default(),
        });
        window.focus(&self.picker_focus, cx);
        cx.notify();
    }
    fn picker_key(&mut self, event: &gpui::KeyDownEvent, _: &mut Window, cx: &mut Context<Self>) {
        let Some(picker) = &mut self.picker else {
            return;
        };
        let rows = self.book.list(picker.kind);
        if rows.is_empty() {
            return;
        }
        match event.keystroke.key.as_str() {
            "down" => picker.index = (picker.index + 1) % rows.len(),
            "up" => picker.index = (picker.index + rows.len() - 1) % rows.len(),
            "home" => picker.index = 0,
            "end" => picker.index = rows.len() - 1,
            "enter" | "space" => {
                let (kind, project, session) =
                    (picker.kind, picker.project.clone(), picker.session);
                let id = rows[picker.index.min(rows.len() - 1)].id.clone();
                self.choose(kind, id, project, session, cx);
            }
            "escape" | "tab" => cx.emit(AccountEvent::PickerDismiss),
            _ => return,
        }
        cx.stop_propagation();
        cx.notify();
    }
    pub(crate) fn suggestion(&self, kind: Kind, selected: &str) -> Option<Account> {
        // ToS guardrail: never suggest automated or proactive quota-hopping
        // across Antigravity accounts.
        if kind == Kind::Antigravity {
            return None;
        }
        let now = usage::now_ms();
        let room = |id: &str| {
            self.usage
                .get(&Key::new(kind, self.profile(id), None))?
                .snapshot
                .as_ref()?
                .headroom(now)
        };
        if room(selected)? > 20. {
            return None;
        }
        self.book
            .list(kind)
            .into_iter()
            .filter(|a| a.id != selected)
            .filter_map(|a| {
                let n = room(&a.id)?;
                (n > 20.).then_some((a, n))
            })
            .max_by(|a, b| a.1.total_cmp(&b.1))
            .map(|(a, _)| a)
    }
    pub(crate) fn selected(&self, kind: Kind, project: &str) -> Profile {
        self.profile(&self.book.selected(kind, project))
    }
    /// React's `accountStatus`: a tone, a word, and an optional detail.
    pub(crate) fn status(&self, kind: Kind, id: &str) -> Status {
        self.status_for(&Key::new(kind, self.profile(id), None))
    }
    pub(crate) fn status_for(&self, key: &Key) -> Status {
        let checking = Status {
            tone: Tone::Checking,
            label: "Checking…".into(),
            detail: None,
        };
        let Some(state) = self.usage.get(key) else {
            return checking;
        };
        let now = usage::now_ms();
        if let Some(snapshot) = &state.snapshot
            && let Some(headroom) = snapshot.headroom(now)
        {
            if headroom <= 0. {
                return Status {
                    tone: Tone::Exhausted,
                    label: "Exhausted".into(),
                    detail: snapshot
                        .exhausted_reset()
                        .filter(|at| *at > now)
                        .map(|at| format!("back in {}", usage::duration(at - now))),
                };
            }
            if headroom <= 20. {
                return Status {
                    tone: Tone::Low,
                    label: "Running low".into(),
                    detail: Some(format!("{headroom:.0}% left")),
                };
            }
            return Status {
                tone: Tone::Ready,
                label: "Ready".into(),
                detail: None,
            };
        }
        if state.fetching || (state.snapshot.is_none() && state.error.is_none()) {
            return checking;
        }
        if key.kind == Kind::Antigravity
            && key.profile.id != accounts::DEFAULT
            && state.snapshot.is_none()
            && let Some(error) = &state.error
            && error.unavailable
            && let Some(identity) = self
                .identities
                .get(&(Kind::Antigravity, key.profile.id.clone()))
        {
            if identity.plan.as_deref() == Some("Gemini API Key") {
                return Status {
                    tone: Tone::Ready,
                    label: "Ready".into(),
                    detail: Some("AI Studio billing".into()),
                };
            }
            if !error.message.to_ascii_lowercase().contains("cli not found") {
                return Status {
                    tone: Tone::Ready,
                    label: "Ready".into(),
                    detail: Some("Google Cloud ADC".into()),
                };
            }
        }
        Status {
            tone: Tone::Unknown,
            label: state
                .error
                .as_ref()
                .map(|e| e.message.clone())
                .unwrap_or_else(|| "Usage unavailable".into()),
            detail: None,
        }
    }
    pub(crate) fn refresh(&mut self, key: Key, force: bool, cx: &mut Context<Self>) {
        if cfg!(test) {
            return;
        }
        if key.kind == Kind::Antigravity && key.profile.id != accounts::DEFAULT {
            self.identity(key.kind, &key.profile.id, cx);
        }
        let state = self.usage.entry(key.clone()).or_default();
        if state.fetching {
            state.queued |= force;
            return;
        }
        let reset = state.snapshot.as_ref().is_some_and(|s| {
            s.windows.iter().any(|w| {
                w.resets_at
                    .is_some_and(|at| at > s.updated_at && at <= usage::now_ms())
            })
        });
        if !force
            && state
                .attempted
                .is_some_and(|at| at.elapsed() < Duration::from_secs(if reset { 300 } else { 900 }))
        {
            return;
        }
        state.fetching = true;
        state.attempted = Some(Instant::now());
        if force && key.kind == Kind::Antigravity {
            accounts::antigravity::invalidate_tier(&key.profile);
        }
        let generation = state.generation;
        let request = key.clone();
        let work = cx.background_executor().spawn(async move {
            usage::fetch_for(request.kind, &request.profile, request.model().as_deref())
        });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, cx| {
                this.complete_refresh(key, generation, result, cx);
            });
        })
        .detach();
        cx.notify();
    }
    fn complete_refresh(
        &mut self,
        key: Key,
        generation: u64,
        result: Result<Snapshot, FetchError>,
        cx: &mut Context<Self>,
    ) {
        if key.profile.id != accounts::DEFAULT && !self.book.exists(key.kind, &key.profile.id) {
            return;
        }
        let state = self.usage.entry(key.clone()).or_default();
        if state.generation != generation {
            return;
        }
        let queued = std::mem::take(&mut state.queued);
        let refreshed = result.is_ok();
        let adc_quota_unavailable = matches!(
            &result,
            Err(err)
                if key.kind == Kind::Antigravity
                    && key.profile.id != accounts::DEFAULT
                    && err.unavailable
                    && !err.message.to_ascii_lowercase().contains("cli not found")
        );
        state.complete(result);
        let snapshot_identity = state.snapshot.as_ref().and_then(|s| s.identity.clone());
        if refreshed
            && let Some(action) = self.reset_actions.get_mut(&key)
            && !action.applying()
        {
            action.row = None;
        }
        if let Some(identity) = snapshot_identity {
            self.identities
                .insert((key.kind, key.profile.id.clone()), identity);
        } else if adc_quota_unavailable
            && let Some(tier) = accounts::antigravity::cached_tier(&key.profile)
        {
            let identity_key = (Kind::Antigravity, key.profile.id.clone());
            if let Some(identity) = self.identities.get_mut(&identity_key) {
                identity.plan = Some(tier);
            } else {
                self.identity_loading.remove(&identity_key);
                *self.identity_generation.entry(identity_key).or_default() += 1;
                self.identity(key.kind, &key.profile.id, cx);
            }
        }
        if queued {
            self.refresh(key, true, cx);
        }
        cx.notify();
    }
    pub(crate) fn load_provider(&mut self, kind: Kind, force: bool, cx: &mut Context<Self>) {
        for account in self.book.list(kind) {
            let profile = self.profile(&account.id);
            if force {
                if kind == Kind::Antigravity {
                    accounts::antigravity::invalidate_tier(&profile);
                }
                self.identities.remove(&(kind, account.id.clone()));
                self.identity_loading.remove(&(kind, account.id.clone()));
                *self
                    .identity_generation
                    .entry((kind, account.id.clone()))
                    .or_default() += 1;
            }
            self.refresh(Key::new(kind, profile, None), force, cx);
            self.identity(kind, &account.id, cx);
        }
    }
    fn apply_loaded_identity(
        &mut self,
        key: (Kind, String),
        generation: u64,
        identity: Option<accounts::Identity>,
    ) -> bool {
        if self
            .identity_generation
            .get(&key)
            .copied()
            .unwrap_or_default()
            != generation
            || !self.book.exists(key.0, &key.1)
        {
            self.identity_loading.remove(&key);
            return false;
        }
        if !self.identities.contains_key(&key)
            && let Some(identity) = identity
        {
            self.identities.insert(key, identity);
        }
        true
    }
    fn identity(&mut self, kind: Kind, id: &str, cx: &mut Context<Self>) {
        let key = (kind, id.to_owned());
        if cfg!(test)
            || self.identities.contains_key(&key)
            || !self.identity_loading.insert(key.clone())
        {
            return;
        }
        let profile = self.profile(id);
        let generation = *self.identity_generation.entry(key.clone()).or_default();
        let work = cx
            .background_executor()
            .spawn(async move { profile.identity(kind) });
        cx.spawn(async move |this, cx| {
            let identity = work.await;
            let _ = this.update(cx, |this, cx| {
                if this.apply_loaded_identity(key, generation, identity) {
                    cx.notify();
                }
            });
        })
        .detach();
    }
    pub(super) fn sync_editor_read_only(&self, cx: &mut Context<Self>) {
        let read_only = self.working
            || self
                .editor
                .as_ref()
                .and_then(|e| e.antigravity.as_ref())
                .is_some_and(|ag| ag.loading_profile || ag.gcloud_cancel.is_some());
        if let Some(editor) = &self.editor {
            editor
                .input
                .update(cx, |input, _| input.set_read_only(read_only));
            if let Some(ag) = &editor.antigravity {
                for field in [
                    &ag.adc_path,
                    &ag.adc_project,
                    &ag.adc_location,
                    &ag.api_key,
                    &ag.base_url,
                ] {
                    field.update(cx, |input, _| input.set_read_only(read_only));
                }
            }
        }
    }
    fn cleanup_antigravity_editor(&self, editor: Editor, cx: &Context<Self>) {
        if let Some(ag) = editor.antigravity {
            if let Some(cancel) = ag.gcloud_cancel {
                cancel.store(true, Ordering::Relaxed);
            }
            if let Some(pending_id) = ag.pending_id {
                let profile = self.profile(&pending_id);
                cx.background_executor()
                    .spawn(async move {
                        accounts::stop_processes(Kind::Antigravity, &profile);
                        let _ = profile.remove_credentials(Kind::Antigravity);
                    })
                    .detach();
            }
        }
    }
    pub(crate) fn cancel_editor(&mut self, window: Option<&mut Window>, cx: &mut Context<Self>) {
        if self.working && self.signin.is_some() {
            self.cancel_auth(cx);
        }
        if let Some(editor) = self.editor.take() {
            let focus = editor.previous_focus.clone();
            self.cleanup_antigravity_editor(editor, cx);
            if let (Some(window), Some(focus)) = (window, focus) {
                window.focus(&focus, cx);
            }
        }
        self.error = None;
        if self
            .signin
            .as_ref()
            .is_some_and(|s| s.surface == Surface::InlineSettings)
        {
            self.signin = None;
        }
        cx.notify();
    }
    pub(crate) fn cancel_editor_for_surface(
        &mut self,
        surface: Surface,
        window: Option<&mut Window>,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.working
            || !self
                .editor
                .as_ref()
                .is_some_and(|e| e.surface == surface)
        {
            return false;
        }
        if let Some(editor) = self.editor.take() {
            let focus = editor.previous_focus.clone();
            self.cleanup_antigravity_editor(editor, cx);
            if let (Some(window), Some(focus)) = (window, focus) {
                window.focus(&focus, cx);
            }
        }
        self.error = None;
        cx.notify();
        true
    }
    pub(crate) fn set_antigravity_mode(
        &mut self,
        mode: AntigravityEditorMode,
        cx: &mut Context<Self>,
    ) {
        if self.working {
            return;
        }
        if let Some(editor) = &mut self.editor
            && let Some(ag) = &mut editor.antigravity
            && !ag.loading_profile
            && ag.gcloud_cancel.is_none()
            && ag.mode != mode
        {
            ag.mode = mode;
            self.error = None;
            cx.notify();
        }
    }
    pub(crate) fn start_gcloud_adc(&mut self, cx: &mut Context<Self>) {
        if self.working {
            return;
        }
        let target_id = {
            let Some(editor) = &mut self.editor else {
                return;
            };
            let Some(ag) = &mut editor.antigravity else {
                return;
            };
            if ag.loading_profile || ag.gcloud_cancel.is_some() {
                return;
            }
            match editor.id.as_deref().or(ag.pending_id.as_deref()) {
                Some(id) => id.to_owned(),
                None => return,
            }
        };
        let cancel = Arc::new(AtomicBool::new(false));
        let request = cancel.clone();
        if let Some(ag) = self.editor.as_mut().and_then(|e| e.antigravity.as_mut()) {
            ag.gcloud_cancel = Some(cancel.clone());
        }
        let profile = self.profile(&target_id);
        self.error = None;
        self.sync_editor_read_only(cx);
        let work = cx.background_executor().spawn(async move {
            accounts::antigravity::authenticate_gcloud_adc(&profile, cancel).map(|path| {
                let quota_project = accounts::antigravity::adc_quota_project_from_file(&path);
                (path, quota_project)
            })
        });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, cx| {
                let matching = this
                    .editor
                    .as_ref()
                    .and_then(|e| e.antigravity.as_ref())
                    .and_then(|ag| ag.gcloud_cancel.as_ref())
                    .is_some_and(|c| Arc::ptr_eq(c, &request) && !c.load(Ordering::Relaxed));
                if !matching {
                    return;
                }
                let (adc_path, adc_project) = {
                    let ag = this.editor.as_mut().unwrap().antigravity.as_mut().unwrap();
                    ag.gcloud_cancel = None;
                    (ag.adc_path.clone(), ag.adc_project.clone())
                };
                this.sync_editor_read_only(cx);
                match result {
                    Ok((path, quota_project)) => {
                        if let Some(ag) = this.editor.as_mut().and_then(|e| e.antigravity.as_mut())
                        {
                            ag.gcloud_refreshed = true;
                        }
                        adc_path.update(cx, |input, cx| {
                            input.set_text(path.to_string_lossy().into_owned(), cx);
                        });
                        if adc_project.read(cx).content.trim().is_empty()
                            && let Some(project) = quota_project
                        {
                            adc_project.update(cx, |input, cx| input.set_text(project, cx));
                        }
                    }
                    Err(error) => {
                        this.error = Some(error);
                    }
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }
    pub(crate) fn cancel_gcloud_adc(&mut self, cx: &mut Context<Self>) {
        let cancelled = self
            .editor
            .as_mut()
            .and_then(|e| e.antigravity.as_mut())
            .and_then(|ag| ag.gcloud_cancel.take());
        if let Some(cancel) = cancelled {
            cancel.store(true, Ordering::Relaxed);
            self.sync_editor_read_only(cx);
            cx.notify();
        }
    }
    fn persist(&mut self, book: Book, cx: &mut Context<Self>) {
        self.working = true;
        self.sync_editor_read_only(cx);
        self.error = None;
        let store = self.store.clone();
        let saved = book.clone();
        let work = cx
            .background_executor()
            .spawn(async move { locked(&store)?.save_provider_accounts(&saved) });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, cx| {
                this.working = false;
                this.sync_editor_read_only(cx);
                match result {
                    Ok(()) => {
                        let added: Vec<_> = book
                            .accounts
                            .iter()
                            .filter(|a| !this.book.exists(Kind::from_id(&a.provider), &a.id))
                            .cloned()
                            .collect();
                        this.book = book;
                        this.editor = None;
                        for account in added {
                            this.invalidate(Kind::from_id(&account.provider), &account.id, cx);
                        }
                        cx.emit(AccountEvent::Updated);
                    }
                    Err(error) => this.error = Some(error),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }
    pub(crate) fn choose(
        &mut self,
        kind: Kind,
        id: String,
        project: String,
        session: Option<i64>,
        cx: &mut Context<Self>,
    ) {
        if self.working || !self.book.exists(kind, &id) {
            return;
        }
        let mut book = self.book.clone();
        if let Err(error) = book.select(kind, &project, &id) {
            self.error = Some(error);
            return;
        }
        self.persist(book, cx);
        cx.emit(AccountEvent::Select {
            kind,
            id,
            project,
            session,
        });
    }
    pub(crate) fn start_edit(
        &mut self,
        kind: Kind,
        id: Option<String>,
        surface: Surface,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.working {
            return;
        }
        if let Some(previous) = self.editor.take() {
            self.cleanup_antigravity_editor(previous, cx);
        }
        let isolated_antigravity = is_isolated_antigravity_edit(kind, id.as_deref());
        let value = id
            .as_ref()
            .and_then(|id| self.book.list(kind).into_iter().find(|a| a.id == *id))
            .map(|a| a.label)
            .unwrap_or_default();
        let placeholder = if isolated_antigravity {
            "Work GCP or AI Studio"
        } else {
            "Work or Personal"
        };
        let input = cx.new(|cx| {
            let mut input = Input::field(
                format!(
                    "{} {} account",
                    if id.is_some() {
                        if isolated_antigravity {
                            "Edit"
                        } else {
                            "Rename"
                        }
                    } else {
                        "New"
                    },
                    kind.label()
                ),
                placeholder,
                crate::theme::content(0.25),
                cx,
            );
            input.set_font_size(12.);
            input.set_max_chars(48);
            input
        });
        input.update(cx, |input, cx| input.set_text(value, cx));
        let submit = cx.subscribe_in(&input, window, |this, _, _: &input::Submitted, _, cx| {
            this.submit_editor(cx)
        });
        let changed = cx.subscribe(&input, |_, _, _: &input::Changed, cx| cx.notify());
        let previous_focus = window.focused(cx);
        window.focus(&input.read(cx).focus_handle(cx), cx);
        self.editor_generation += 1;
        let load_generation = self.editor_generation;
        let antigravity = isolated_antigravity.then(|| {
            let existing_plan = id
                .as_ref()
                .and_then(|id| self.identities.get(&(Kind::Antigravity, id.clone())))
                .and_then(|identity| identity.plan.as_deref());
            let initial_is_api_key = existing_plan == Some("Gemini API Key");
            let mode = if initial_is_api_key {
                AntigravityEditorMode::GeminiApiKey
            } else {
                AntigravityEditorMode::Adc
            };
            let pending_id = id.is_none().then(|| {
                self.book
                    .clone()
                    .add(Kind::Antigravity, "Account")
                    .map(|account| account.id)
                    .unwrap_or_else(|_| format!("account-{}", monocode_core::mono::new_id()))
            });
            let field = |label: &'static str,
                         placeholder: &'static str,
                         secret: bool,
                         cx: &mut Context<Self>| {
                cx.new(|cx| {
                    let mut input =
                        Input::field(label, placeholder, crate::theme::content(0.25), cx);
                    input.set_font_size(12.);
                    if secret {
                        input.set_secret(true);
                    }
                    input
                })
            };
            let adc_path = field(
                "Google Cloud ADC credentials path",
                "/path/to/application_default_credentials.json",
                false,
                cx,
            );
            let adc_project = field(
                "GCP quota project",
                "GCP quota project (optional)",
                false,
                cx,
            );
            let adc_location = field(
                "Google Cloud location",
                "Location (default: global)",
                false,
                cx,
            );
            let api_key = field(
                "Gemini API key",
                if initial_is_api_key {
                    "Leave blank to keep existing key"
                } else {
                    "Gemini API key (AIza…)"
                },
                true,
                cx,
            );
            let base_url = field(
                "Custom Gemini API base URL",
                "Custom base URL (optional)",
                false,
                cx,
            );
            let mut subscriptions = Vec::with_capacity(10);
            for entity in [&adc_path, &adc_project, &adc_location, &api_key, &base_url] {
                subscriptions.push(cx.subscribe_in(
                    entity,
                    window,
                    |this, _, _: &input::Submitted, _, cx| this.submit_editor(cx),
                ));
                subscriptions.push(cx.subscribe(
                    entity,
                    |_, _, _: &input::Changed, cx| cx.notify(),
                ));
            }
            AntigravityEditor {
                mode,
                pending_id,
                has_existing_api_key: initial_is_api_key,
                loading_profile: id.is_some(),
                load_generation,
                initial_config: None,
                gcloud_refreshed: false,
                adc_path,
                adc_project,
                adc_location,
                api_key,
                base_url,
                gcloud_cancel: None,
                _subscriptions: subscriptions,
            }
        });
        self.editor = Some(Editor {
            kind,
            id: id.clone(),
            input,
            surface,
            previous_focus,
            antigravity,
            _submit: submit,
            _changed: changed,
        });
        if isolated_antigravity && let Some(edit_id) = id {
            self.sync_editor_read_only(cx);
            let profile = self.profile(&edit_id);
            let work = cx
                .background_executor()
                .spawn(async move { accounts::antigravity::load_profile(&profile) });
            cx.spawn(async move |this, cx| {
                let loaded = work.await;
                let _ = this.update(cx, |this, cx| {
                    let matches = this
                        .editor
                        .as_ref()
                        .and_then(|e| e.antigravity.as_ref())
                        .is_some_and(|ag| ag.load_generation == load_generation);
                    if !matches {
                        return;
                    }
                    let (adc_path, adc_project, adc_location, api_key, base_url) = {
                        let ag = this.editor.as_mut().unwrap().antigravity.as_mut().unwrap();
                        ag.loading_profile = false;
                        (
                            ag.adc_path.clone(),
                            ag.adc_project.clone(),
                            ag.adc_location.clone(),
                            ag.api_key.clone(),
                            ag.base_url.clone(),
                        )
                    };
                    this.sync_editor_read_only(cx);
                    match loaded {
                        Ok(Some(config)) => {
                            let ag = this.editor.as_mut().unwrap().antigravity.as_mut().unwrap();
                            ag.initial_config = Some(config.clone());
                            match config {
                                accounts::antigravity::AntigravityProfileConfig::Adc {
                                    credentials_path,
                                    quota_project,
                                    location,
                                } => {
                                    ag.mode = AntigravityEditorMode::Adc;
                                    ag.has_existing_api_key = false;
                                    adc_path.update(cx, |i, cx| i.set_text(credentials_path, cx));
                                    adc_project.update(cx, |i, cx| {
                                        i.set_text(quota_project.unwrap_or_default(), cx)
                                    });
                                    adc_location.update(cx, |i, cx| {
                                        i.set_text(location.unwrap_or_default(), cx)
                                    });
                                    api_key.update(cx, |i, cx| {
                                        i.set_placeholder("Gemini API key (AIza…)", cx)
                                    });
                                }
                                accounts::antigravity::AntigravityProfileConfig::GeminiApiKey {
                                    base_url: saved_base_url,
                                } => {
                                    ag.mode = AntigravityEditorMode::GeminiApiKey;
                                    ag.has_existing_api_key = true;
                                    base_url.update(cx, |i, cx| {
                                        i.set_text(saved_base_url.unwrap_or_default(), cx)
                                    });
                                    api_key.update(cx, |i, cx| {
                                        i.set_placeholder("Leave blank to keep existing key", cx)
                                    });
                                }
                            }
                        }
                        Ok(None) => {}
                        Err(error) => {
                            this.error = Some(error);
                        }
                    }
                    cx.notify();
                });
            })
            .detach();
        }
        self.error = None;
        cx.notify();
    }
    fn submit_antigravity_editor(&mut self, cx: &mut Context<Self>) {
        let Some(editor) = &self.editor else {
            return;
        };
        let Some(ag) = &editor.antigravity else {
            return;
        };
        if self.working || ag.loading_profile || ag.gcloud_cancel.is_some() {
            return;
        }
        let label = clean_label(editor.input.read(cx).content.as_ref());
        if label.is_empty() {
            self.error = Some("Account name is required.".into());
            cx.notify();
            return;
        }
        let editing_id = editor.id.clone();
        let is_edit = editing_id.is_some();
        let target_id = match editing_id.clone().or_else(|| ag.pending_id.clone()) {
            Some(id) => id,
            None => match self.book.clone().add(Kind::Antigravity, &label) {
                Ok(account) => account.id,
                Err(error) => {
                    self.error = Some(error);
                    cx.notify();
                    return;
                }
            },
        };
        if let Err(error) = accounts::validate_id(&target_id) {
            self.error = Some(error);
            cx.notify();
            return;
        }
        enum SaveOp {
            Save(accounts::antigravity::AntigravityProfileInput),
            UpdateGeminiBaseUrl(Option<String>),
        }
        let save_op = match ag.mode {
            AntigravityEditorMode::Adc => {
                SaveOp::Save(accounts::antigravity::AntigravityProfileInput::Adc {
                    credentials_path: ag.adc_path.read(cx).content.to_string(),
                    quota_project: trim_optional(ag.adc_project.read(cx).content.as_ref()),
                    location: trim_optional(ag.adc_location.read(cx).content.as_ref()),
                })
            }
            AntigravityEditorMode::GeminiApiKey => {
                let api_key = ag.api_key.read(cx).content.to_string();
                let base_url = trim_optional(ag.base_url.read(cx).content.as_ref());
                if is_edit && ag.has_existing_api_key && api_key.trim().is_empty() {
                    SaveOp::UpdateGeminiBaseUrl(base_url)
                } else {
                    SaveOp::Save(
                        accounts::antigravity::AntigravityProfileInput::GeminiApiKey {
                            api_key,
                            base_url,
                        },
                    )
                }
            }
        };
        let credentials_changed = is_edit
            && match (&save_op, &ag.initial_config) {
                (
                    SaveOp::UpdateGeminiBaseUrl(new_url),
                    Some(accounts::antigravity::AntigravityProfileConfig::GeminiApiKey {
                        base_url,
                    }),
                ) => new_url != base_url,
                (
                    SaveOp::Save(accounts::antigravity::AntigravityProfileInput::Adc {
                        credentials_path,
                        quota_project,
                        location,
                    }),
                    Some(accounts::antigravity::AntigravityProfileConfig::Adc {
                        credentials_path: old_path,
                        quota_project: old_project,
                        location: old_location,
                    }),
                ) => {
                    ag.gcloud_refreshed
                        || credentials_path.trim() != old_path
                        || quota_project != old_project
                        || location != old_location
                }
                _ => true,
            };

        let mut book = self.book.clone();
        if is_edit {
            if let Err(error) = book.rename(Kind::Antigravity, &target_id, &label) {
                self.error = Some(error);
                cx.notify();
                return;
            }
        } else {
            book.accounts.push(Account {
                id: target_id.clone(),
                provider: Kind::Antigravity.id().into(),
                label,
            });
        }

        self.working = true;
        self.error = None;
        self.sync_editor_read_only(cx);
        let profile = self.profile(&target_id);
        let store = self.store.clone();
        let saved_book = book.clone();
        let save_credentials = !is_edit || credentials_changed;
        let work = cx.background_executor().spawn(async move {
            if save_credentials {
                match save_op {
                    SaveOp::Save(input) => {
                        accounts::antigravity::save_profile(&profile, &input)?;
                    }
                    SaveOp::UpdateGeminiBaseUrl(base_url) => {
                        accounts::antigravity::update_gemini_base_url(&profile, base_url)?;
                    }
                }
                if is_edit {
                    accounts::stop_processes(Kind::Antigravity, &profile);
                    monocode_core::catalog::invalidate(Kind::Antigravity, &profile);
                }
            }
            locked(&store)?.save_provider_accounts(&saved_book)
        });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, cx| {
                this.working = false;
                match result {
                    Ok(()) => {
                        this.book = book;
                        this.editor = None;
                        if is_edit && credentials_changed {
                            cx.emit(AccountEvent::Removing(Kind::Antigravity, target_id.clone()));
                            cx.emit(AccountEvent::Authenticated(
                                Kind::Antigravity,
                                target_id.clone(),
                            ));
                        }
                        if save_credentials {
                            this.invalidate(Kind::Antigravity, &target_id, cx);
                        }
                        cx.emit(AccountEvent::Updated);
                    }
                    Err(error) => {
                        this.sync_editor_read_only(cx);
                        this.error = Some(error);
                    }
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }
    fn submit_editor(&mut self, cx: &mut Context<Self>) {
        if self
            .editor
            .as_ref()
            .is_some_and(|e| e.antigravity.is_some())
        {
            self.submit_antigravity_editor(cx);
            return;
        }
        let Some(editor) = &self.editor else {
            return;
        };
        if self.working {
            return;
        }
        let label = editor.input.read(cx).content.to_string();
        if label.trim().is_empty() {
            return;
        }
        let kind = editor.kind;
        let id = editor.id.clone();
        let mut book = self.book.clone();
        if let Some(id) = id {
            match book.rename(kind, &id, &label) {
                Ok(()) => self.persist(book, cx),
                Err(error) => {
                    self.error = Some(error);
                    cx.notify();
                }
            }
        } else {
            match book.add(kind, &label) {
                Ok(account) => self.begin_auth(
                    kind,
                    &account.id.clone(),
                    AuthAction::SignIn,
                    Some(account),
                    cx,
                ),
                Err(error) => {
                    self.error = Some(error);
                    cx.notify();
                }
            }
        }
    }
    pub(crate) fn prompt_switch_antigravity_account(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.working
            || self
                .signin
                .as_ref()
                .is_some_and(|s| !s.complete && s.error.is_none())
        {
            return;
        }
        let answer = window.prompt(
            gpui::PromptLevel::Warning,
            "Switch Antigravity Google account?",
            Some("Antigravity shares its Google OAuth sign-in across Antigravity App, IDE, and CLI. Switching will stop any running Default Antigravity turns and open Google sign-in in your browser."),
            &[
                "Personal Google account",
                "Business / Enterprise account",
                "Cancel",
            ],
            cx,
        );
        cx.spawn_in(window, async move |this, cx| {
            let oauth_kind = match answer.await {
                Ok(0) => accounts::antigravity::AntigravityOAuthKind::Personal,
                Ok(1) => accounts::antigravity::AntigravityOAuthKind::Business,
                _ => return,
            };
            let _ = this.update(cx, |this, cx| {
                this.begin_antigravity_switch(oauth_kind, cx);
            });
        })
        .detach();
    }
    pub(crate) fn begin_antigravity_switch(
        &mut self,
        oauth_kind: accounts::antigravity::AntigravityOAuthKind,
        cx: &mut Context<Self>,
    ) {
        if self.working
            || self
                .signin
                .as_ref()
                .is_some_and(|s| !s.complete && s.error.is_none())
        {
            return;
        }
        let cancel = Arc::new(AtomicBool::new(false));
        let request = cancel.clone();
        self.working = true;
        self.error = None;
        if self.signin.is_none() {
            self.dialog_presented = false;
        }
        cx.emit(AccountEvent::Removing(
            Kind::Antigravity,
            accounts::DEFAULT.into(),
        ));
        self.signin = Some(SignIn {
            kind: Kind::Antigravity,
            profile: Profile::default(),
            action: AuthAction::SignIn,
            antigravity_switch: Some(oauth_kind),
            surface: Surface::Settings,
            cancel: cancel.clone(),
            complete: false,
            error: None,
            adding: None,
            started: Instant::now(),
        });
        if self.has_modal_auth() {
            cx.emit(AccountEvent::AuthStarted);
        }
        self.sync_editor_read_only(cx);
        let work = cx
            .background_executor()
            .spawn(async move { accounts::antigravity::switch_account(oauth_kind, cancel) });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, cx| {
                let Some(signin) = &mut this.signin else {
                    return;
                };
                if !Arc::ptr_eq(&signin.cancel, &request) || signin.cancel.load(Ordering::Relaxed) {
                    return;
                }
                this.working = false;
                match result {
                    Err(error) => {
                        signin.error = Some(error);
                        this.invalidate(Kind::Antigravity, accounts::DEFAULT, cx);
                    }
                    Ok(()) => {
                        signin.complete = true;
                        this.invalidate(Kind::Antigravity, accounts::DEFAULT, cx);
                        cx.emit(AccountEvent::Authenticated(
                            Kind::Antigravity,
                            accounts::DEFAULT.into(),
                        ));
                    }
                }
                this.sync_editor_read_only(cx);
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }
    pub(crate) fn begin_auth(
        &mut self,
        kind: Kind,
        id: &str,
        action: AuthAction,
        adding: Option<Account>,
        cx: &mut Context<Self>,
    ) {
        let surface = self
            .editor
            .as_ref()
            .filter(|_| adding.is_some())
            .map_or(Surface::Settings, |editor| editor.surface);
        self.start_auth(kind, id, action, adding, surface, cx);
    }
    pub(crate) fn begin_footer_auth(&mut self, kind: Kind, id: &str, cx: &mut Context<Self>) {
        self.start_auth(kind, id, AuthAction::SignIn, None, Surface::Footer, cx);
    }
    fn start_auth(
        &mut self,
        kind: Kind,
        id: &str,
        action: AuthAction,
        adding: Option<Account>,
        surface: Surface,
        cx: &mut Context<Self>,
    ) {
        if self.working
            || self
                .signin
                .as_ref()
                .is_some_and(|s| !s.complete && s.error.is_none())
        {
            return;
        }
        let surface = if surface == Surface::Settings && adding.is_some() {
            Surface::InlineSettings
        } else {
            surface
        };
        let cancel = Arc::new(AtomicBool::new(false));
        let request = cancel.clone();
        if surface != Surface::Footer || adding.is_some() {
            self.working = true;
        }
        self.error = None;
        let profile = self.profile(id);
        if self.signin.is_none() {
            self.dialog_presented = false;
        }
        if action == AuthAction::SignOut {
            cx.emit(AccountEvent::Removing(kind, id.into()));
        }
        self.signin = Some(SignIn {
            kind,
            profile: profile.clone(),
            action,
            antigravity_switch: None,
            surface,
            cancel: cancel.clone(),
            complete: false,
            error: None,
            adding,
            started: Instant::now(),
        });
        if self.has_modal_auth() {
            cx.emit(AccountEvent::AuthStarted);
        }
        self.sync_editor_read_only(cx);
        let work = cx.background_executor().spawn(async move {
            if action == AuthAction::SignOut {
                accounts::stop_processes(kind, &profile);
            }
            let result = accounts::authenticate(kind, &profile, action, cancel);
            monocode_core::catalog::invalidate(kind, &profile);
            result
        });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, cx| {
                let Some(signin) = &mut this.signin else {
                    return;
                };
                let kind = signin.kind;
                let id = signin.profile.id.clone();
                if !Arc::ptr_eq(&signin.cancel, &request) || signin.cancel.load(Ordering::Relaxed) {
                    return;
                }
                if signin.surface != Surface::Footer || signin.adding.is_some() {
                    this.working = false;
                }
                match result {
                    Err(error) => {
                        signin.error = Some(error.clone());
                        if signin.adding.is_some() {
                            this.error = Some(error);
                        }
                    }
                    Ok(()) => {
                        signin.complete = true;
                        let adding = signin.adding.take();
                        if let Some(account) = adding {
                            let mut book = this.book.clone();
                            book.accounts.push(account);
                            this.persist(book, cx);
                        }
                        this.invalidate(kind, &id, cx);
                        cx.emit(AccountEvent::Authenticated(kind, id));
                    }
                }
                this.sync_editor_read_only(cx);
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }
    fn invalidate(&mut self, kind: Kind, id: &str, cx: &mut Context<Self>) {
        let profile = self.profile(id);
        if kind == Kind::Antigravity {
            accounts::antigravity::invalidate_tier(&profile);
        }
        self.reset_actions
            .retain(|key, _| key.kind != kind || key.profile.id != id);
        self.identities.remove(&(kind, id.to_owned()));
        self.identity_loading.remove(&(kind, id.to_owned()));
        *self
            .identity_generation
            .entry((kind, id.to_owned()))
            .or_default() += 1;
        for (key, state) in &mut self.usage {
            if key.kind == kind && key.profile.id == id {
                state.generation += 1;
                state.fetching = false;
                state.snapshot = None;
                state.attempted = None;
            }
        }
        self.refresh(Key::new(kind, profile, None), true, cx);
        self.identity(kind, id, cx);
    }
    fn remove(&mut self, account: Account, window: &mut Window, cx: &mut Context<Self>) {
        if self.working || account.is_default() {
            return;
        }
        let answer=window.prompt(gpui::PromptLevel::Warning,&format!("Remove “{}”?",account.label),Some("Its stored credentials will be deleted and any running turns for this account will stop. Existing conversations stay in history, but cannot continue until you switch accounts."),&["Remove account","Cancel"],cx);
        cx.spawn_in(window, async move |this, cx| {
            if !matches!(answer.await, Ok(0)) {
                return;
            }
            let _ = this.update(cx, |this, cx| {
                let kind = Kind::from_id(&account.provider);
                let profile = this.profile(&account.id);
                let mut book = this.book.clone();
                if book.remove(kind, &account.id).is_err() {
                    return;
                }
                this.working = true;
                this.sync_editor_read_only(cx);
                cx.emit(AccountEvent::Removing(kind, account.id.clone()));
                let store = this.store.clone();
                let saved = book.clone();
                let work = cx.background_executor().spawn(async move {
                    accounts::stop_processes(kind, &profile);
                    profile.remove_credentials(kind)?;
                    locked(&store)?.save_provider_accounts(&saved)
                });
                cx.spawn(async move |this, cx| {
                    let result = work.await;
                    let _ = this.update(cx, |this, cx| {
                        this.working = false;
                        this.sync_editor_read_only(cx);
                        match result {
                            Ok(()) => {
                                this.book = book;
                                this.usage.retain(|key, _| {
                                    key.kind != kind || key.profile.id != account.id
                                });
                                this.reset_actions.retain(|key, _| {
                                    key.kind != kind || key.profile.id != account.id
                                });
                                this.identities.remove(&(kind, account.id));
                                cx.emit(AccountEvent::Updated);
                            }
                            Err(error) => this.error = Some(error),
                        }
                        cx.notify();
                    });
                })
                .detach();
                cx.notify();
            });
        })
        .detach();
    }
}
impl Accounts {
    /// Monocode came back to the front while a browser sign-in is still
    /// waiting. A finished login reaches the CLI within a second or two, so if
    /// it is still waiting after a short grace the browser was closed or
    /// abandoned: reset to Sign in instead of waiting out the CLI's 10 minutes.
    pub(crate) fn app_reactivated(&mut self, cx: &mut Context<Self>) {
        let Some(signin) = &self.signin else {
            return;
        };
        if signin.complete
            || signin.error.is_some()
            || signin.action != AuthAction::SignIn
            || signin.started.elapsed() < Duration::from_secs(2)
        {
            return;
        }
        let attempt = signin.cancel.clone();
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(Duration::from_secs(5)).await;
            let _ = this.update(cx, |this, cx| {
                let waiting = this.signin.as_ref().is_some_and(|s| {
                    Arc::ptr_eq(&s.cancel, &attempt) && !s.complete && s.error.is_none()
                });
                if waiting {
                    this.cancel_auth(cx);
                }
            });
        })
        .detach();
    }
}
impl Drop for Accounts {
    fn drop(&mut self) {
        if let Some(signin) = &self.signin {
            signin.cancel.store(true, Ordering::Relaxed);
        }
        if let Some(ag) = self.editor.as_ref().and_then(|e| e.antigravity.as_ref()) {
            if let Some(cancel) = &ag.gcloud_cancel {
                cancel.store(true, Ordering::Relaxed);
            }
            if let Some(pending_id) = &ag.pending_id
                && !self.book.exists(Kind::Antigravity, pending_id)
            {
                let profile = self.profile(pending_id);
                accounts::stop_processes(Kind::Antigravity, &profile);
                let _ = profile.remove_credentials(Kind::Antigravity);
            }
        }
    }
}

fn clean_label(label: &str) -> String {
    label
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(48)
        .collect()
}

fn trim_optional(value: &str) -> Option<String> {
    let trimmed = value.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

fn is_isolated_antigravity_edit(kind: Kind, id: Option<&str>) -> bool {
    kind == Kind::Antigravity && id != Some(accounts::DEFAULT)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn usage_cache_preserves_stale_data_on_errors_and_separates_accounts_and_pi_billing() {
        let snapshot = Snapshot {
            windows: vec![usage::Window {
                used_percent: 40.,
                minutes: 300,
                resets_at: None,
            }],
            ..Default::default()
        };
        let mut state = Cached::default();
        state.complete(Ok(snapshot));
        state.complete(Err(FetchError {
            message: "Offline".into(),
            unavailable: false,
        }));
        assert_eq!(
            state.snapshot.as_ref().unwrap().windows[0].used_percent,
            40.
        );
        state.complete(Err(FetchError {
            message: "Not signed in".into(),
            unavailable: true,
        }));
        assert!(state.snapshot.is_none());
        assert_ne!(
            Key::new(Kind::Codex, Profile::new("a", Path::new("/fixture")), None),
            Key::new(Kind::Codex, Profile::new("b", Path::new("/fixture")), None)
        );
        assert_eq!(
            Key::new(Kind::Pi, Profile::default(), Some("anthropic/model-a")),
            Key::new(Kind::Pi, Profile::default(), Some("pi:anthropic/model-b"))
        );
        assert_ne!(
            Key::new(Kind::Pi, Profile::default(), Some("anthropic/model")),
            Key::new(Kind::Pi, Profile::default(), Some("openai-codex/model"))
        );
    }

    #[test]
    fn hermes_keys_normalize_colon_slash_prefix_and_case_identically() {
        let canonical = Key::new(
            Kind::Hermes,
            Profile::default(),
            Some("opencode-go:deepseek-v4.1-flash"),
        );
        assert_eq!(canonical.billing, "opencode-go");
        for model in [
            "hermes:opencode-go:glm-5.3",
            "opencode-go/deepseek-v4.1-flash",
            "hermes:opencode-go/glm-5.3",
            "OpenCode-Go/",
            " OpenCode-Go : glm-5.3 ",
            "opencode-go:anthropic/claude-sonnet",
            "hermes:opencode-go/anthropic/claude-sonnet",
        ] {
            assert_eq!(
                Key::new(Kind::Hermes, Profile::default(), Some(model)),
                canonical,
                "model `{model}` should share the same Hermes cache key"
            );
        }
        assert_ne!(
            Key::new(Kind::Hermes, Profile::default(), Some("anthropic/claude")),
            canonical
        );
        assert_eq!(
            Key::new(Kind::Hermes, Profile::default(), Some("anthropic/claude")),
            Key::new(
                Kind::Hermes,
                Profile::default(),
                Some("hermes:anthropic:claude")
            )
        );
        for bare in [None, Some(""), Some("deepseek-v4.1-flash"), Some("hermes:glm-5.3")] {
            assert_eq!(
                Key::new(Kind::Hermes, Profile::default(), bare).billing,
                ""
            );
        }
    }

    struct TestDir(PathBuf);
    impl TestDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "monocode-gpui-accounts-test-{}",
                monocode_core::mono::new_id()
            ));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn unavailable_error(message: &str) -> FetchError {
        FetchError {
            message: message.into(),
            unavailable: true,
        }
    }

    fn test_accounts(root: PathBuf, cx: &mut gpui::TestAppContext) -> (Entity<Accounts>, Database) {
        let store = Arc::new(std::sync::Mutex::new(
            monocode_core::store::Store::open(Path::new(":memory:")).unwrap(),
        ));
        let store_ref = store.clone();
        let entity = cx.new(|cx| Accounts::new(root, Book::default(), store, cx));
        (entity, store_ref)
    }

    fn snapshot_with_used(used_percent: f64) -> Snapshot {
        Snapshot {
            windows: vec![usage::Window {
                used_percent,
                minutes: 300,
                resets_at: Some(usage::now_ms() + 3_600_000),
            }],
            updated_at: usage::now_ms(),
            ..Default::default()
        }
    }

    #[gpui::test]
    fn antigravity_suggestion_always_returns_none_even_when_default_is_exhausted(
        cx: &mut gpui::TestAppContext,
    ) {
        let dir = TestDir::new();
        let (accounts, _) = test_accounts(dir.path().to_path_buf(), cx);
        accounts.update(cx, |accounts, _| {
            let ag_other = accounts.book.add(Kind::Antigravity, "Work GCP").unwrap();
            let claude_other = accounts.book.add(Kind::Claude, "Claude Backup").unwrap();

            for (kind, id, used) in [
                (Kind::Antigravity, accounts::DEFAULT, 100.),
                (Kind::Antigravity, ag_other.id.as_str(), 10.),
                (Kind::Claude, accounts::DEFAULT, 100.),
                (Kind::Claude, claude_other.id.as_str(), 10.),
            ] {
                let key = Key::new(kind, accounts.profile(id), None);
                let mut cached = Cached::default();
                cached.complete(Ok(snapshot_with_used(used)));
                accounts.usage.insert(key, cached);
            }

            // Hard ToS guardrail: never proactively suggest quota rotation across Antigravity accounts.
            assert!(
                accounts
                    .suggestion(Kind::Antigravity, accounts::DEFAULT)
                    .is_none()
            );
            // Control check: non-Antigravity providers still surface suggestions.
            assert_eq!(
                accounts
                    .suggestion(Kind::Claude, accounts::DEFAULT)
                    .map(|a| a.id),
                Some(claude_other.id)
            );
        });
    }

    #[gpui::test]
    fn antigravity_status_for_handles_isolated_profiles_and_default_account(
        cx: &mut gpui::TestAppContext,
    ) {
        let dir = TestDir::new();
        let (accounts, _) = test_accounts(dir.path().to_path_buf(), cx);
        accounts.update(cx, |accounts, _| {
            let api_key = accounts.book.add(Kind::Antigravity, "AI Studio").unwrap();
            let adc = accounts.book.add(Kind::Antigravity, "Work GCP").unwrap();
            let adc_quota = accounts.book.add(Kind::Antigravity, "Quota GCP").unwrap();
            let unconfigured = accounts.book.add(Kind::Antigravity, "Empty").unwrap();

            accounts.identities.insert(
                (Kind::Antigravity, api_key.id.clone()),
                accounts::Identity {
                    plan: Some("Gemini API Key".into()),
                    name: Some("Google AI Studio".into()),
                    ..Default::default()
                },
            );
            accounts.identities.insert(
                (Kind::Antigravity, adc.id.clone()),
                accounts::Identity {
                    plan: Some("Google Cloud ADC".into()),
                    name: Some("my-proj · global".into()),
                    organization: Some("my-proj".into()),
                    ..Default::default()
                },
            );
            accounts.identities.insert(
                (Kind::Antigravity, adc_quota.id.clone()),
                accounts::Identity {
                    plan: Some("Google Cloud ADC".into()),
                    ..Default::default()
                },
            );

            for (id, message) in [
                (accounts::DEFAULT, "Sign in to Antigravity"),
                (
                    api_key.id.as_str(),
                    "Gemini API key profiles bill through Google AI Studio.",
                ),
                (adc.id.as_str(), "No subscription quota reported."),
                (
                    unconfigured.id.as_str(),
                    "Antigravity profile is not configured.",
                ),
            ] {
                let key = Key::new(Kind::Antigravity, accounts.profile(id), None);
                let mut cached = Cached::default();
                cached.complete(Err(unavailable_error(message)));
                accounts.usage.insert(key, cached);
            }
            let adc_quota_key = Key::new(Kind::Antigravity, accounts.profile(&adc_quota.id), None);
            let mut adc_quota_cached = Cached::default();
            adc_quota_cached.complete(Ok(snapshot_with_used(85.)));
            accounts.usage.insert(adc_quota_key, adc_quota_cached);

            let api_status = accounts.status(Kind::Antigravity, &api_key.id);
            assert!(api_status.tone == Tone::Ready);
            assert_eq!(api_status.label, "Ready");
            assert_eq!(api_status.detail.as_deref(), Some("AI Studio billing"));

            let adc_status = accounts.status(Kind::Antigravity, &adc.id);
            assert!(adc_status.tone == Tone::Ready);
            assert_eq!(adc_status.label, "Ready");
            assert_eq!(adc_status.detail.as_deref(), Some("Google Cloud ADC"));

            // Missing agy CLI or transient /usage timeout on an ADC profile must NOT show Ready.
            let adc_key = Key::new(Kind::Antigravity, accounts.profile(&adc.id), None);
            accounts
                .usage
                .get_mut(&adc_key)
                .unwrap()
                .complete(Err(unavailable_error("Antigravity CLI not found")));
            let adc_missing_cli = accounts.status(Kind::Antigravity, &adc.id);
            assert!(adc_missing_cli.tone == Tone::Unknown);
            assert_eq!(adc_missing_cli.label, "Antigravity CLI not found");
            assert_eq!(adc_missing_cli.detail, None);

            accounts.usage.get_mut(&adc_key).unwrap().complete(Err(FetchError {
                message: "Provider request timed out".into(),
                unavailable: false,
            }));
            let adc_timeout = accounts.status(Kind::Antigravity, &adc.id);
            assert!(adc_timeout.tone == Tone::Unknown);
            assert_eq!(adc_timeout.label, "Provider request timed out");
            assert_eq!(adc_timeout.detail, None);

            // Isolated ADC profile with valid quota windows uses normal quota status.
            let adc_quota_status = accounts.status(Kind::Antigravity, &adc_quota.id);
            assert!(adc_quota_status.tone == Tone::Low);
            assert_eq!(adc_quota_status.label, "Running low");
            assert_eq!(adc_quota_status.detail.as_deref(), Some("15% left"));

            // Unconfigured isolated profile stays unknown.
            let unconfigured_status = accounts.status(Kind::Antigravity, &unconfigured.id);
            assert!(unconfigured_status.tone == Tone::Unknown);

            // Default Antigravity shows unavailable error when disconnected and Ready with quota.
            let default_disconnected = accounts.status(Kind::Antigravity, accounts::DEFAULT);
            assert!(default_disconnected.tone == Tone::Unknown);
            assert_eq!(default_disconnected.label, "Sign in to Antigravity");

            let default_key = Key::new(Kind::Antigravity, Profile::default(), None);
            accounts
                .usage
                .get_mut(&default_key)
                .unwrap()
                .complete(Ok(snapshot_with_used(30.)));
            let default_ready = accounts.status(Kind::Antigravity, accounts::DEFAULT);
            assert!(default_ready.tone == Tone::Ready);
            assert_eq!(default_ready.label, "Ready");
            assert_eq!(default_ready.detail, None);
        });
    }

    #[gpui::test]
    fn antigravity_editor_adds_edits_preserves_key_and_cleans_up_on_cancel(
        cx: &mut gpui::TestAppContext,
    ) {
        accounts::antigravity::use_memory_secret_store_for_tests();
        let dir = TestDir::new();
        let adc_file = dir.path().join("adc.json");
        std::fs::write(
            &adc_file,
            r#"{"type":"authorized_user","quota_project_id":"demo-gcp-proj"}"#,
        )
        .unwrap();

        let store = Arc::new(std::sync::Mutex::new(
            monocode_core::store::Store::open(Path::new(":memory:")).unwrap(),
        ));
        let root = dir.path().to_path_buf();
        let store_for_view = store.clone();
        let window = cx.update(|cx| {
            cx.open_window(Default::default(), |_, cx| {
                cx.new(|cx| Accounts::new(root.clone(), Book::default(), store_for_view, cx))
            })
            .unwrap()
        });

        let events = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let recorded = events.clone();
        window
            .update(cx, |_, _, cx| {
                let entity = cx.entity();
                cx.subscribe(&entity, move |_, _, event: &AccountEvent, _| {
                    let tag = match event {
                        AccountEvent::Removing(kind, id) => format!("removing:{}:{id}", kind.id()),
                        AccountEvent::Authenticated(kind, id) => {
                            format!("authenticated:{}:{id}", kind.id())
                        }
                        AccountEvent::Updated => "updated".into(),
                        _ => return,
                    };
                    recorded.lock().unwrap().push(tag);
                })
                .detach();
            })
            .unwrap();

        // 1. Add an isolated Google Cloud ADC profile.
        let adc_id = window
            .update(cx, |accounts, window, cx| {
                accounts.start_edit(Kind::Antigravity, None, Surface::Settings, window, cx);
                let editor = accounts.editor.as_ref().unwrap();
                let ag = editor.antigravity.as_ref().unwrap();
                assert_eq!(ag.mode, AntigravityEditorMode::Adc);
                assert!(ag.api_key.read(cx).is_secret());
                let pending_id = ag.pending_id.clone().unwrap();
                let input = editor.input.clone();
                let adc_path = ag.adc_path.clone();
                let adc_location = ag.adc_location.clone();
                input.update(cx, |i, cx| i.set_text("Work GCP".into(), cx));
                adc_path.update(cx, |i, cx| {
                    i.set_text(adc_file.to_string_lossy().into_owned(), cx)
                });
                adc_location.update(cx, |i, cx| i.set_text("us-central1".into(), cx));
                accounts.submit_editor(cx);
                pending_id
            })
            .unwrap();
        cx.run_until_parked();
        window
            .update(cx, |accounts, _, _| {
                assert!(accounts.editor.is_none());
                assert!(accounts.error.is_none());
                assert!(accounts.book.exists(Kind::Antigravity, &adc_id));
                let profile = accounts.profile(&adc_id);
                assert_eq!(
                    accounts::antigravity::load_profile(&profile).unwrap(),
                    Some(accounts::antigravity::AntigravityProfileConfig::Adc {
                        credentials_path: adc_file.to_string_lossy().into_owned(),
                        quota_project: None,
                        location: Some("us-central1".into()),
                    })
                );
                let persisted = locked(&store).unwrap().provider_accounts().unwrap();
                assert!(persisted.exists(Kind::Antigravity, &adc_id));
            })
            .unwrap();

        // 2. Add a Gemini API Key profile (including validation error preserving fields).
        let api_key_id = window
            .update(cx, |accounts, window, cx| {
                accounts.start_edit(Kind::Antigravity, None, Surface::Footer, window, cx);
                accounts.set_antigravity_mode(AntigravityEditorMode::GeminiApiKey, cx);
                let editor = accounts.editor.as_ref().unwrap();
                let ag = editor.antigravity.as_ref().unwrap();
                assert_eq!(ag.mode, AntigravityEditorMode::GeminiApiKey);
                assert!(ag.api_key.read(cx).is_secret());
                let pending_id = ag.pending_id.clone().unwrap();
                let input = editor.input.clone();
                let base_url = ag.base_url.clone();
                input.update(cx, |i, cx| i.set_text("AI Studio".into(), cx));
                base_url.update(cx, |i, cx| {
                    i.set_text("https://proxy.example.com/v1".into(), cx)
                });
                // Empty API key triggers validation error without dropping typed inputs.
                accounts.submit_editor(cx);
                pending_id
            })
            .unwrap();
        cx.run_until_parked();
        window
            .update(cx, |accounts, _, cx| {
                assert!(accounts.editor.is_some());
                assert!(
                    accounts
                        .error
                        .as_deref()
                        .is_some_and(|e| e.contains("API key"))
                );
                let editor = accounts.editor.as_ref().unwrap();
                assert_eq!(editor.input.read(cx).content.as_ref(), "AI Studio");
                let api_key = editor.antigravity.as_ref().unwrap().api_key.clone();
                assert!(api_key.read(cx).is_secret());
                api_key.update(cx, |i, cx| i.set_text("AIza-test-secret-999".into(), cx));
                accounts.submit_editor(cx);
            })
            .unwrap();
        cx.run_until_parked();
        window
            .update(cx, |accounts, _, _| {
                assert!(accounts.editor.is_none());
                assert!(accounts.error.is_none());
                let profile = accounts.profile(&api_key_id);
                assert_eq!(
                    accounts::antigravity::load_profile(&profile).unwrap(),
                    Some(
                        accounts::antigravity::AntigravityProfileConfig::GeminiApiKey {
                            base_url: Some("https://proxy.example.com/v1".into()),
                        }
                    )
                );
                assert_eq!(
                    accounts::antigravity::load_api_key(&profile)
                        .unwrap()
                        .as_deref(),
                    Some("AIza-test-secret-999")
                );
                let profile_json = std::fs::read_to_string(
                    profile
                        .directory(Kind::Antigravity)
                        .unwrap()
                        .unwrap()
                        .join("profile.json"),
                )
                .unwrap();
                assert!(!profile_json.contains("AIza-test-secret-999"));
            })
            .unwrap();

        // 3. Edit existing Gemini API Key profile's base_url while leaving api_key blank.
        events.lock().unwrap().clear();
        window
            .update(cx, |accounts, window, cx| {
                accounts.start_edit(
                    Kind::Antigravity,
                    Some(api_key_id.clone()),
                    Surface::Settings,
                    window,
                    cx,
                );
            })
            .unwrap();
        cx.run_until_parked();
        window
            .update(cx, |accounts, _, cx| {
                let editor = accounts.editor.as_ref().unwrap();
                let ag = editor.antigravity.as_ref().unwrap();
                assert_eq!(ag.mode, AntigravityEditorMode::GeminiApiKey);
                assert!(ag.has_existing_api_key);
                assert!(!ag.loading_profile);
                assert!(ag.api_key.read(cx).is_secret());
                assert_eq!(ag.api_key.read(cx).content.as_ref(), "");
                assert_eq!(
                    ag.api_key.read(cx).placeholder_text(),
                    "Leave blank to keep existing key"
                );
                assert_eq!(
                    ag.base_url.read(cx).content.as_ref(),
                    "https://proxy.example.com/v1"
                );
                let input = editor.input.clone();
                let base_url = ag.base_url.clone();
                input.update(cx, |i, cx| i.set_text("AI Studio Proxy".into(), cx));
                base_url.update(cx, |i, cx| {
                    i.set_text("https://proxy2.example.com/v1".into(), cx)
                });
                accounts.submit_editor(cx);
            })
            .unwrap();
        cx.run_until_parked();
        window
            .update(cx, |accounts, _, _| {
                assert!(accounts.editor.is_none());
                assert!(accounts.error.is_none());
                let profile = accounts.profile(&api_key_id);
                assert_eq!(
                    accounts::antigravity::load_profile(&profile).unwrap(),
                    Some(
                        accounts::antigravity::AntigravityProfileConfig::GeminiApiKey {
                            base_url: Some("https://proxy2.example.com/v1".into()),
                        }
                    )
                );
                assert_eq!(
                    accounts::antigravity::load_api_key(&profile)
                        .unwrap()
                        .as_deref(),
                    Some("AIza-test-secret-999")
                );
                let label = accounts
                    .book
                    .list(Kind::Antigravity)
                    .into_iter()
                    .find(|a| a.id == api_key_id)
                    .unwrap()
                    .label;
                assert_eq!(label, "AI Studio Proxy");
                let log = events.lock().unwrap();
                assert!(log.contains(&format!("removing:antigravity:{api_key_id}")));
                assert!(log.contains(&format!("authenticated:antigravity:{api_key_id}")));
                assert!(log.contains(&"updated".to_string()));
            })
            .unwrap();

        // 4. Mode switch + cancel removes any temporary pending directory.
        let temp_dir_path = window
            .update(cx, |accounts, window, cx| {
                accounts.start_edit(Kind::Antigravity, None, Surface::Settings, window, cx);
                accounts.set_antigravity_mode(AntigravityEditorMode::GeminiApiKey, cx);
                assert_eq!(
                    accounts.editor.as_ref().unwrap().antigravity.as_ref().unwrap().mode,
                    AntigravityEditorMode::GeminiApiKey
                );
                accounts.set_antigravity_mode(AntigravityEditorMode::Adc, cx);
                assert_eq!(
                    accounts.editor.as_ref().unwrap().antigravity.as_ref().unwrap().mode,
                    AntigravityEditorMode::Adc
                );
                let pending_id = accounts
                    .editor
                    .as_ref()
                    .unwrap()
                    .antigravity
                    .as_ref()
                    .unwrap()
                    .pending_id
                    .clone()
                    .unwrap();
                let profile_dir = accounts
                    .profile(&pending_id)
                    .directory(Kind::Antigravity)
                    .unwrap()
                    .unwrap();
                std::fs::create_dir_all(profile_dir.join("gcloud")).unwrap();
                std::fs::write(profile_dir.join("gcloud/tmp.json"), "{}").unwrap();
                assert!(profile_dir.exists());
                accounts.cancel_editor(Some(window), cx);
                profile_dir
            })
            .unwrap();
        cx.run_until_parked();
        assert!(!temp_dir_path.exists());

        // 5. Renaming Default Antigravity stays a simple label rename editor.
        window
            .update(cx, |accounts, window, cx| {
                accounts.start_edit(
                    Kind::Antigravity,
                    Some(accounts::DEFAULT.into()),
                    Surface::Settings,
                    window,
                    cx,
                );
                assert!(accounts.editor.as_ref().unwrap().antigravity.is_none());
                accounts.cancel_editor(Some(window), cx);
            })
            .unwrap();
    }

    struct SettingsRowsHarness(Entity<Accounts>);
    impl Render for SettingsRowsHarness {
        fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
            let rows = self.0.update(cx, |accounts, cx| accounts.settings_rows("/fixture", cx));
            gpui::div().size_full().children(rows)
        }
    }

    #[gpui::test]
    fn settings_rows_renders_antigravity_alongside_claude_codex_and_devin(
        cx: &mut gpui::TestAppContext,
    ) {
        accounts::antigravity::use_memory_secret_store_for_tests();
        let dir = TestDir::new();
        let store = Arc::new(std::sync::Mutex::new(
            monocode_core::store::Store::open(Path::new(":memory:")).unwrap(),
        ));
        let root = dir.path().to_path_buf();
        let mut entity = None;
        let window = cx.update(|cx| {
            cx.open_window(Default::default(), |_, cx| {
                let accounts = cx.new(|cx| Accounts::new(root.clone(), Book::default(), store, cx));
                entity = Some(accounts.clone());
                cx.new(|_| SettingsRowsHarness(accounts))
            })
            .unwrap()
        });
        let accounts = entity.unwrap();
        assert_eq!(
            accounts::PROVIDERS,
            [Kind::Claude, Kind::Codex, Kind::Devin, Kind::Antigravity]
        );
        accounts.update(cx, |accounts, cx| {
            let api = accounts.book.add(Kind::Antigravity, "AI Studio").unwrap();
            accounts.identities.insert(
                (Kind::Antigravity, accounts::DEFAULT.into()),
                accounts::Identity {
                    plan: Some("Google Account".into()),
                    ..Default::default()
                },
            );
            accounts.identities.insert(
                (Kind::Antigravity, api.id.clone()),
                accounts::Identity {
                    plan: Some("Gemini API Key".into()),
                    name: Some("Google AI Studio".into()),
                    ..Default::default()
                },
            );
            let rows = accounts.settings_rows("/fixture", cx);
            assert_eq!(rows.len(), accounts::PROVIDERS.len());
            cx.notify();
        });
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        visual.refresh().unwrap();

        // Also smoke-render the Antigravity add editor in Settings and the switch modal.
        window
            .update(cx, |_, window, cx| {
                accounts.update(cx, |accounts, cx| {
                    accounts.start_edit(Kind::Antigravity, None, Surface::Settings, window, cx);
                    let rows = accounts.settings_rows("/fixture", cx);
                    assert_eq!(rows.len(), accounts::PROVIDERS.len());
                });
            })
            .unwrap();
        visual.refresh().unwrap();

        window
            .update(cx, |_, window, cx| {
                accounts.update(cx, |accounts, cx| {
                    accounts.set_antigravity_mode(AntigravityEditorMode::GeminiApiKey, cx);
                    let rows = accounts.settings_rows("/fixture", cx);
                    assert_eq!(rows.len(), accounts::PROVIDERS.len());
                    accounts.cancel_editor(Some(window), cx);
                });
            })
            .unwrap();
        visual.refresh().unwrap();
    }

    #[gpui::test]
    fn antigravity_label_only_rename_skips_credentials_and_gcloud_refresh_marks_changed(
        cx: &mut gpui::TestAppContext,
    ) {
        let dir = TestDir::new();
        let store = Arc::new(std::sync::Mutex::new(
            monocode_core::store::Store::open(Path::new(":memory:")).unwrap(),
        ));
        let root = dir.path().to_path_buf();
        let store_for_view = store.clone();
        let window = cx.update(|cx| {
            cx.open_window(Default::default(), |_, cx| {
                cx.new(|cx| Accounts::new(root.clone(), Book::default(), store_for_view, cx))
            })
            .unwrap()
        });

        let events = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let recorded = events.clone();
        window
            .update(cx, |_, _, cx| {
                let entity = cx.entity();
                cx.subscribe(&entity, move |_, _, event: &AccountEvent, _| {
                    let tag = match event {
                        AccountEvent::Removing(kind, id) => format!("removing:{}:{id}", kind.id()),
                        AccountEvent::Authenticated(kind, id) => {
                            format!("authenticated:{}:{id}", kind.id())
                        }
                        AccountEvent::Updated => "updated".into(),
                        _ => return,
                    };
                    recorded.lock().unwrap().push(tag);
                })
                .detach();
            })
            .unwrap();

        // 1. Seed a Gemini API Key profile, then remove its keyring secret so any
        //    accidental credential/keyring touch during a label-only rename would fail closed.
        let api_id = window
            .update(cx, |accounts, _, _| {
                let account = accounts.book.add(Kind::Antigravity, "AI Studio").unwrap();
                let profile = accounts.profile(&account.id);
                accounts::antigravity::save_profile(
                    &profile,
                    &accounts::antigravity::AntigravityProfileInput::GeminiApiKey {
                        api_key: "AIza-initial-secret".into(),
                        base_url: Some("https://proxy.example.com/v1".into()),
                    },
                )
                .unwrap();
                let profile_dir = profile.directory(Kind::Antigravity).unwrap().unwrap();
                accounts::antigravity::delete_profile_secret(&profile_dir).unwrap();
                let key = Key::new(Kind::Antigravity, profile, None);
                let mut cached = Cached::default();
                cached.complete(Ok(snapshot_with_used(20.)));
                accounts.usage.insert(key, cached);
                account.id
            })
            .unwrap();

        window
            .update(cx, |accounts, window, cx| {
                accounts.start_edit(
                    Kind::Antigravity,
                    Some(api_id.clone()),
                    Surface::Settings,
                    window,
                    cx,
                );
            })
            .unwrap();
        cx.run_until_parked();
        events.lock().unwrap().clear();
        window
            .update(cx, |accounts, _, cx| {
                let input = accounts.editor.as_ref().unwrap().input.clone();
                input.update(cx, |i, cx| i.set_text("AI Studio Renamed".into(), cx));
                accounts.submit_editor(cx);
            })
            .unwrap();
        cx.run_until_parked();
        window
            .update(cx, |accounts, _, _| {
                assert!(accounts.editor.is_none());
                assert!(accounts.error.is_none());
                let renamed = accounts
                    .book
                    .list(Kind::Antigravity)
                    .into_iter()
                    .find(|a| a.id == api_id)
                    .unwrap();
                assert_eq!(renamed.label, "AI Studio Renamed");
                let key = Key::new(Kind::Antigravity, accounts.profile(&api_id), None);
                assert!(
                    accounts.usage.get(&key).unwrap().snapshot.is_some(),
                    "pure label rename must not invalidate cached usage"
                );
                assert_eq!(*events.lock().unwrap(), vec!["updated".to_string()]);
            })
            .unwrap();

        // 2. Existing ADC profile: in-place gcloud refresh overwrites the same path,
        //    sets gcloud_refreshed = true, and marks credentials_changed = true.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            struct EnvGuard(&'static str, Option<std::ffi::OsString>);
            impl Drop for EnvGuard {
                fn drop(&mut self) {
                    unsafe {
                        if let Some(v) = &self.1 {
                            std::env::set_var(self.0, v);
                        } else {
                            std::env::remove_var(self.0);
                        }
                    }
                }
            }

            let (adc_id, adc_path) = window
                .update(cx, |accounts, _, _| {
                    let account = accounts.book.add(Kind::Antigravity, "Work GCP").unwrap();
                    let profile = accounts.profile(&account.id);
                    let gcloud_dir = profile
                        .directory(Kind::Antigravity)
                        .unwrap()
                        .unwrap()
                        .join("gcloud");
                    std::fs::create_dir_all(&gcloud_dir).unwrap();
                    let adc_path = gcloud_dir.join("application_default_credentials.json");
                    std::fs::write(
                        &adc_path,
                        r#"{"type":"authorized_user","quota_project_id":"proj-1"}"#,
                    )
                    .unwrap();
                    accounts::antigravity::save_profile(
                        &profile,
                        &accounts::antigravity::AntigravityProfileInput::Adc {
                            credentials_path: adc_path.to_string_lossy().into_owned(),
                            quota_project: Some("proj-1".into()),
                            location: None,
                        },
                    )
                    .unwrap();
                    let key = Key::new(Kind::Antigravity, profile, None);
                    let mut cached = Cached::default();
                    cached.complete(Ok(snapshot_with_used(35.)));
                    accounts.usage.insert(key, cached);
                    (account.id, adc_path)
                })
                .unwrap();

            let fake_gcloud = dir.path().join("fake-gcloud");
            std::fs::write(
                &fake_gcloud,
                r#"#!/usr/bin/env python3
import json, os, pathlib
cfg = pathlib.Path(os.environ['CLOUDSDK_CONFIG'])
cfg.mkdir(parents=True, exist_ok=True)
(cfg / 'application_default_credentials.json').write_text(
    json.dumps({'type': 'authorized_user', 'quota_project_id': 'proj-1', 'refreshed': True})
)
"#,
            )
            .unwrap();
            std::fs::set_permissions(&fake_gcloud, std::fs::Permissions::from_mode(0o700))
                .unwrap();
            let _guard = EnvGuard(
                "MONOCODE_GCLOUD_BINARY",
                std::env::var_os("MONOCODE_GCLOUD_BINARY"),
            );
            unsafe {
                std::env::set_var("MONOCODE_GCLOUD_BINARY", &fake_gcloud);
            }

            window
                .update(cx, |accounts, window, cx| {
                    accounts.start_edit(
                        Kind::Antigravity,
                        Some(adc_id.clone()),
                        Surface::Settings,
                        window,
                        cx,
                    );
                })
                .unwrap();
            cx.run_until_parked();
            window
                .update(cx, |accounts, _, cx| {
                    assert!(
                        !accounts
                            .editor
                            .as_ref()
                            .unwrap()
                            .antigravity
                            .as_ref()
                            .unwrap()
                            .gcloud_refreshed
                    );
                    accounts.start_gcloud_adc(cx);
                })
                .unwrap();
            cx.run_until_parked();
            events.lock().unwrap().clear();
            window
                .update(cx, |accounts, _, cx| {
                    let ag = accounts
                        .editor
                        .as_ref()
                        .unwrap()
                        .antigravity
                        .as_ref()
                        .unwrap();
                    assert!(ag.gcloud_refreshed);
                    assert_eq!(
                        ag.adc_path.read(cx).content.as_ref(),
                        adc_path.to_string_lossy().as_ref()
                    );
                    // Submit without editing any fields: gcloud_refreshed forces credentials_changed.
                    accounts.submit_editor(cx);
                })
                .unwrap();
            cx.run_until_parked();
            window
                .update(cx, |accounts, _, _| {
                    assert!(accounts.editor.is_none());
                    assert!(accounts.error.is_none());
                    let key = Key::new(Kind::Antigravity, accounts.profile(&adc_id), None);
                    assert!(accounts.usage.get(&key).unwrap().snapshot.is_none());
                    let log = events.lock().unwrap();
                    assert_eq!(
                        *log,
                        vec![
                            format!("removing:antigravity:{adc_id}"),
                            format!("authenticated:antigravity:{adc_id}"),
                            "updated".to_string(),
                        ]
                    );
                })
                .unwrap();
        }
    }

    #[gpui::test]
    fn cancel_editor_for_surface_and_drop_clean_up_pending_antigravity_dirs(
        cx: &mut gpui::TestAppContext,
    ) {
        let dir = TestDir::new();
        let store = Arc::new(std::sync::Mutex::new(
            monocode_core::store::Store::open(Path::new(":memory:")).unwrap(),
        ));
        let root = dir.path().to_path_buf();
        let store_for_view = store.clone();
        let window = cx.update(|cx| {
            cx.open_window(Default::default(), |_, cx| {
                cx.new(|cx| Accounts::new(root.clone(), Book::default(), store_for_view, cx))
            })
            .unwrap()
        });

        let (pending_dir, gcloud_cancel) = window
            .update(cx, |accounts, window, cx| {
                let prev = cx.focus_handle();
                window.focus(&prev, cx);
                accounts.start_edit(Kind::Antigravity, None, Surface::Settings, window, cx);
                let cancel = Arc::new(AtomicBool::new(false));
                let pending_id = {
                    let ag = accounts
                        .editor
                        .as_mut()
                        .unwrap()
                        .antigravity
                        .as_mut()
                        .unwrap();
                    ag.gcloud_cancel = Some(cancel.clone());
                    ag.pending_id.clone().unwrap()
                };
                let profile_dir = accounts
                    .profile(&pending_id)
                    .directory(Kind::Antigravity)
                    .unwrap()
                    .unwrap();
                std::fs::create_dir_all(profile_dir.join("gcloud")).unwrap();
                std::fs::write(profile_dir.join("gcloud/tmp.json"), "{}").unwrap();
                accounts.error = Some("temporary error".into());

                // Mismatched surface does nothing.
                assert!(!accounts.cancel_editor_for_surface(Surface::Footer, Some(window), cx));
                assert!(accounts.editor.is_some());
                assert!(!cancel.load(Ordering::Relaxed));

                // Active save (working == true) refuses to cancel.
                accounts.working = true;
                assert!(!accounts.cancel_editor_for_surface(Surface::Settings, Some(window), cx));
                assert!(accounts.editor.is_some());
                accounts.working = false;

                // Matching surface cleans up pending dir, cancels gcloud, restores focus & clears error.
                assert!(accounts.cancel_editor_for_surface(Surface::Settings, Some(window), cx));
                assert!(accounts.editor.is_none());
                assert!(accounts.error.is_none());
                assert!(prev.is_focused(window));
                (profile_dir, cancel)
            })
            .unwrap();
        cx.run_until_parked();
        assert!(gcloud_cancel.load(Ordering::Relaxed));
        assert!(!pending_dir.exists());

        // Dropping Accounts directly cleans up any unpersisted pending_id dir & cancels gcloud.
        let (drop_dir, drop_cancel) = {
            let standalone =
                cx.new(|cx| Accounts::new(root.clone(), Book::default(), store.clone(), cx));
            let res = window
                .update(cx, |_, window, cx| {
                    standalone.update(cx, |accounts, cx| {
                        accounts.start_edit(Kind::Antigravity, None, Surface::Footer, window, cx);
                        let cancel = Arc::new(AtomicBool::new(false));
                        let pending_id = {
                            let ag = accounts
                                .editor
                                .as_mut()
                                .unwrap()
                                .antigravity
                                .as_mut()
                                .unwrap();
                            ag.gcloud_cancel = Some(cancel.clone());
                            ag.pending_id.clone().unwrap()
                        };
                        let profile_dir = accounts
                            .profile(&pending_id)
                            .directory(Kind::Antigravity)
                            .unwrap()
                            .unwrap();
                        std::fs::create_dir_all(profile_dir.join("gcloud")).unwrap();
                        std::fs::write(profile_dir.join("gcloud/tmp.json"), "{}").unwrap();
                        assert!(profile_dir.exists());
                        (profile_dir, cancel)
                    })
                })
                .unwrap();
            drop(standalone);
            res
        };
        cx.update(|_| {});
        assert!(drop_cancel.load(Ordering::Relaxed));
        assert!(!drop_dir.exists());
    }

    #[gpui::test]
    fn sync_editor_read_only_keeps_inputs_locked_during_loading_or_gcloud(
        cx: &mut gpui::TestAppContext,
    ) {
        let dir = TestDir::new();
        let store = Arc::new(std::sync::Mutex::new(
            monocode_core::store::Store::open(Path::new(":memory:")).unwrap(),
        ));
        let root = dir.path().to_path_buf();
        let window = cx.update(|cx| {
            cx.open_window(Default::default(), |_, cx| {
                cx.new(|cx| Accounts::new(root.clone(), Book::default(), store, cx))
            })
            .unwrap()
        });

        window
            .update(cx, |accounts, window, cx| {
                accounts.start_edit(Kind::Antigravity, None, Surface::Settings, window, cx);
                let all_read_only = |accounts: &Accounts, cx: &Context<Accounts>| {
                    let editor = accounts.editor.as_ref().unwrap();
                    let ag = editor.antigravity.as_ref().unwrap();
                    [
                        &editor.input,
                        &ag.adc_path,
                        &ag.adc_project,
                        &ag.adc_location,
                        &ag.api_key,
                        &ag.base_url,
                    ]
                    .into_iter()
                    .all(|input| input.read(cx).is_read_only())
                };
                let any_read_only = |accounts: &Accounts, cx: &Context<Accounts>| {
                    let editor = accounts.editor.as_ref().unwrap();
                    let ag = editor.antigravity.as_ref().unwrap();
                    [
                        &editor.input,
                        &ag.adc_path,
                        &ag.adc_project,
                        &ag.adc_location,
                        &ag.api_key,
                        &ag.base_url,
                    ]
                    .into_iter()
                    .any(|input| input.read(cx).is_read_only())
                };

                assert!(!any_read_only(accounts, cx));

                // While loading_profile is true, finishing another operation (e.g. cancel_auth)
                // must NOT unlock editor inputs.
                accounts
                    .editor
                    .as_mut()
                    .unwrap()
                    .antigravity
                    .as_mut()
                    .unwrap()
                    .loading_profile = true;
                accounts.sync_editor_read_only(cx);
                assert!(all_read_only(accounts, cx));
                accounts.cancel_auth(cx);
                assert!(all_read_only(accounts, cx));

                // While gcloud_cancel is active, cancel_auth must NOT unlock editor inputs.
                {
                    let ag = accounts
                        .editor
                        .as_mut()
                        .unwrap()
                        .antigravity
                        .as_mut()
                        .unwrap();
                    ag.loading_profile = false;
                    ag.gcloud_cancel = Some(Arc::new(AtomicBool::new(false)));
                }
                accounts.cancel_auth(cx);
                assert!(all_read_only(accounts, cx));

                // Clearing gcloud_cancel unlocks inputs when working is false.
                accounts.cancel_gcloud_adc(cx);
                assert!(!any_read_only(accounts, cx));

                accounts.cancel_editor(Some(window), cx);
            })
            .unwrap();
    }

    #[gpui::test]
    fn antigravity_switch_failure_and_cancel_invalidate_default_usage_without_duplicating_error(
        cx: &mut gpui::TestAppContext,
    ) {
        let dir = TestDir::new();
        let (accounts, _) = test_accounts(dir.path().to_path_buf(), cx);
        let default_key = Key::new(Kind::Antigravity, Profile::default(), None);

        // 1. Failing switch records error ONLY on signin modal (not this.error) and clears default usage.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            struct EnvGuard(&'static str, Option<std::ffi::OsString>);
            impl Drop for EnvGuard {
                fn drop(&mut self) {
                    unsafe {
                        if let Some(v) = &self.1 {
                            std::env::set_var(self.0, v);
                        } else {
                            std::env::remove_var(self.0);
                        }
                    }
                }
            }

            let fake_agy = dir.path().join("agy-fail-switch");
            std::fs::write(
                &fake_agy,
                r#"#!/usr/bin/env python3
import json, sys
for line in sys.stdin:
    req = json.loads(line)
    rid = req.get('id')
    m = req.get('method')
    if m in ('initialize', 'logout'):
        print(json.dumps({'jsonrpc':'2.0','id':rid,'result':{}}), flush=True)
    elif m == 'authenticate':
        print(json.dumps({'jsonrpc':'2.0','id':rid,'error':{'code':-32000,'message':'Browser closed'}}), flush=True)
        break
"#,
            )
            .unwrap();
            std::fs::set_permissions(&fake_agy, std::fs::Permissions::from_mode(0o700)).unwrap();
            let _guard = EnvGuard(
                "MONOCODE_ANTIGRAVITY_BINARY",
                std::env::var_os("MONOCODE_ANTIGRAVITY_BINARY"),
            );
            unsafe {
                std::env::set_var("MONOCODE_ANTIGRAVITY_BINARY", &fake_agy);
            }

            accounts.update(cx, |accounts, cx| {
                let mut cached = Cached::default();
                cached.complete(Ok(snapshot_with_used(55.)));
                accounts.usage.insert(default_key.clone(), cached);
                accounts.begin_antigravity_switch(
                    accounts::antigravity::AntigravityOAuthKind::Personal,
                    cx,
                );
            });
            cx.run_until_parked();
            accounts.update(cx, |accounts, _| {
                assert_eq!(
                    accounts.signin.as_ref().unwrap().error.as_deref(),
                    Some("Browser closed")
                );
                assert!(
                    accounts.error.is_none(),
                    "switch failure must not duplicate modal error onto Accounts::error"
                );
                assert!(
                    accounts.usage.get(&default_key).unwrap().snapshot.is_none(),
                    "switch failure must invalidate cached Default Antigravity usage"
                );
            });
        }

        // 2. Cancelling an in-flight switch invalidates cached Default Antigravity usage.
        accounts.update(cx, |accounts, cx| {
            let mut cached = Cached::default();
            cached.complete(Ok(snapshot_with_used(40.)));
            accounts.usage.insert(default_key.clone(), cached);
            let cancel = Arc::new(AtomicBool::new(false));
            accounts.signin = Some(SignIn {
                kind: Kind::Antigravity,
                profile: Profile::default(),
                action: AuthAction::SignIn,
                antigravity_switch: Some(accounts::antigravity::AntigravityOAuthKind::Business),
                surface: Surface::Settings,
                cancel: cancel.clone(),
                complete: false,
                error: None,
                adding: None,
                started: Instant::now(),
            });
            accounts.working = true;
            accounts.cancel_auth(cx);
            assert!(cancel.load(Ordering::Relaxed));
            assert!(accounts.signin.is_none());
            assert!(!accounts.working);
            assert!(
                accounts.usage.get(&default_key).unwrap().snapshot.is_none(),
                "cancelling in-flight switch must invalidate cached Default Antigravity usage"
            );
        });
    }

    struct FooterEditorHarness(Entity<Accounts>);
    impl Render for FooterEditorHarness {
        fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
            let picker = self.0.update(cx, |accounts, cx| {
                accounts.picker(Kind::Antigravity, accounts::DEFAULT, "/fixture", None, |_, _| {}, cx)
            });
            gpui::div().w(gpui::px(320.)).child(picker)
        }
    }

    #[gpui::test]
    fn footer_antigravity_editor_renders_cleanly_while_gcloud_running_at_320px(
        cx: &mut gpui::TestAppContext,
    ) {
        let dir = TestDir::new();
        let store = Arc::new(std::sync::Mutex::new(
            monocode_core::store::Store::open(Path::new(":memory:")).unwrap(),
        ));
        let root = dir.path().to_path_buf();
        let mut entity = None;
        let window = cx.update(|cx| {
            cx.open_window(Default::default(), |_, cx| {
                let accounts = cx.new(|cx| Accounts::new(root.clone(), Book::default(), store, cx));
                entity = Some(accounts.clone());
                cx.new(|_| FooterEditorHarness(accounts))
            })
            .unwrap()
        });
        let accounts = entity.unwrap();
        window
            .update(cx, |_, window, cx| {
                accounts.update(cx, |accounts, cx| {
                    accounts.start_edit(Kind::Antigravity, None, Surface::Footer, window, cx);
                    accounts
                        .editor
                        .as_mut()
                        .unwrap()
                        .antigravity
                        .as_mut()
                        .unwrap()
                        .gcloud_cancel = Some(Arc::new(AtomicBool::new(false)));
                    accounts.sync_editor_read_only(cx);
                    cx.notify();
                });
            })
            .unwrap();
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        visual.refresh().unwrap();
        window
            .update(visual, |_, window, cx| {
                accounts.update(cx, |accounts, cx| accounts.cancel_editor(Some(window), cx));
            })
            .unwrap();
    }

    #[test]
    fn short_group_label_condenses_gemini_claude_and_other_groups() {
        assert_eq!(ui::short_group_label("Gemini Models"), "Gemini");
        assert_eq!(ui::short_group_label("  gemini pro  "), "Gemini");
        assert_eq!(ui::short_group_label("Claude and GPT models"), "Claude");
        assert_eq!(ui::short_group_label("Claude Models"), "Claude");
        assert_eq!(ui::short_group_label("OpenAI Models"), "OpenAI");
        assert_eq!(ui::short_group_label("Other models"), "Other");
        assert_eq!(ui::short_group_label("DeepSeek"), "DeepSeek");
    }

    fn antigravity_multi_group_snapshot() -> Snapshot {
        let now = usage::now_ms();
        let gemini_windows = vec![
            usage::Window {
                used_percent: 10.,
                minutes: 300,
                resets_at: Some(now + 3_600_000),
            },
            usage::Window {
                used_percent: 25.,
                minutes: 10_080,
                resets_at: Some(now + 4 * 86_400_000),
            },
        ];
        let claude_windows = vec![
            usage::Window {
                used_percent: 45.,
                minutes: 300,
                resets_at: Some(now + 7_200_000),
            },
            usage::Window {
                used_percent: 85.,
                minutes: 10_080,
                resets_at: Some(now + 2 * 86_400_000),
            },
        ];
        Snapshot {
            windows: gemini_windows.clone(),
            updated_at: now,
            identity: Some(accounts::Identity {
                plan: Some("Google AI Ultra".into()),
                ..Default::default()
            }),
            groups: vec![
                usage::WindowGroup {
                    name: "Gemini Models".into(),
                    models: None,
                    windows: gemini_windows,
                },
                usage::WindowGroup {
                    name: "Claude and GPT models".into(),
                    models: Some("Claude Opus 5.5, Claude Sonnet 5.5".into()),
                    windows: claude_windows,
                },
            ],
            ..Default::default()
        }
    }

    #[gpui::test]
    fn antigravity_multi_group_settings_rows_picker_and_enriched_adc_status_render_cleanly(
        cx: &mut gpui::TestAppContext,
    ) {
        let dir = TestDir::new();
        let store = Arc::new(std::sync::Mutex::new(
            monocode_core::store::Store::open(Path::new(":memory:")).unwrap(),
        ));
        let root = dir.path().to_path_buf();
        let mut settings_entity = None;
        let settings_window = cx.update(|cx| {
            cx.open_window(Default::default(), |_, cx| {
                let accounts =
                    cx.new(|cx| Accounts::new(root.clone(), Book::default(), store.clone(), cx));
                settings_entity = Some(accounts.clone());
                cx.new(|_| SettingsRowsHarness(accounts))
            })
            .unwrap()
        });
        let accounts = settings_entity.unwrap();
        let adc_id = accounts.update(cx, |accounts, cx| {
            let adc = accounts.book.add(Kind::Antigravity, "Enterprise GCP").unwrap();
            accounts.identities.insert(
                (Kind::Antigravity, accounts::DEFAULT.into()),
                accounts::Identity {
                    plan: Some("Google AI Ultra".into()),
                    ..Default::default()
                },
            );
            accounts.identities.insert(
                (Kind::Antigravity, adc.id.clone()),
                accounts::Identity {
                    plan: Some("Gemini Enterprise".into()),
                    name: Some("ent-proj · global".into()),
                    organization: Some("ent-proj".into()),
                    ..Default::default()
                },
            );

            let default_key = Key::new(Kind::Antigravity, Profile::default(), None);
            let mut default_cached = Cached::default();
            default_cached.complete(Ok(antigravity_multi_group_snapshot()));
            accounts.usage.insert(default_key, default_cached);

            let adc_key = Key::new(Kind::Antigravity, accounts.profile(&adc.id), None);
            let mut adc_cached = Cached::default();
            adc_cached.complete(Err(unavailable_error("No subscription quota reported.")));
            accounts.usage.insert(adc_key.clone(), adc_cached);

            // Isolated ADC profile with enriched tier ("Gemini Enterprise") still reports Ready / Google Cloud ADC.
            let adc_status = accounts.status(Kind::Antigravity, &adc.id);
            assert!(adc_status.tone == Tone::Ready);
            assert_eq!(adc_status.label, "Ready");
            assert_eq!(adc_status.detail.as_deref(), Some("Google Cloud ADC"));

            // Single-group provider alongside Antigravity remains intact.
            let claude_key = Key::new(Kind::Claude, Profile::default(), None);
            let mut claude_cached = Cached::default();
            claude_cached.complete(Ok(snapshot_with_used(30.)));
            accounts.usage.insert(claude_key, claude_cached);

            let rows = accounts.settings_rows("/fixture", cx);
            assert_eq!(rows.len(), accounts::PROVIDERS.len());
            cx.notify();
            adc.id
        });
        let visual = &mut gpui::VisualTestContext::from_window(settings_window.into(), cx);
        visual.refresh().unwrap();

        // Also smoke-render with show_remaining = true.
        accounts.update(visual, |accounts, cx| {
            accounts.show_remaining = true;
            cx.notify();
        });
        visual.refresh().unwrap();

        // Smoke-render the Usage Footer account picker with the multi-group Antigravity snapshot.
        let picker_window = visual.update(|_, cx| {
            cx.open_window(Default::default(), |_, cx| {
                cx.new(|_| FooterEditorHarness(accounts.clone()))
            })
            .unwrap()
        });
        let picker_visual = &mut gpui::VisualTestContext::from_window(picker_window.into(), cx);
        picker_visual.refresh().unwrap();

        // Missing CLI still reports Unknown for enriched ADC tier.
        accounts.update(picker_visual, |accounts, _| {
            let adc_key = Key::new(Kind::Antigravity, accounts.profile(&adc_id), None);
            accounts
                .usage
                .get_mut(&adc_key)
                .unwrap()
                .complete(Err(unavailable_error("Antigravity CLI not found")));
            let status = accounts.status(Kind::Antigravity, &adc_id);
            assert!(status.tone == Tone::Unknown);
        });
    }

    #[gpui::test]
    fn accounts_identity_preserves_richer_snapshot_tier_and_force_invalidates_tier_cache(
        cx: &mut gpui::TestAppContext,
    ) {
        let dir = TestDir::new();
        let (accounts, _) = test_accounts(dir.path().to_path_buf(), cx);

        accounts.update(cx, |accounts, cx| {
            let key = (Kind::Antigravity, accounts::DEFAULT.to_owned());
            let adc = accounts.book.add(Kind::Antigravity, "Work ADC").unwrap();
            let adc_profile = accounts.profile(&adc.id);
            let adc_file = dir.path().join("adc.json");
            std::fs::write(&adc_file, r#"{"type":"authorized_user"}"#).unwrap();
            accounts::antigravity::save_profile(
                &adc_profile,
                &accounts::antigravity::AntigravityProfileInput::Adc {
                    credentials_path: adc_file.to_string_lossy().into_owned(),
                    quota_project: None,
                    location: None,
                },
            )
            .unwrap();

            // 1. When identities already holds a richer tier from snapshot.identity,
            //    a slower profile.identity() fallback must NOT clobber it.
            accounts.identities.insert(
                key.clone(),
                accounts::Identity {
                    plan: Some("Google AI Ultra".into()),
                    ..Default::default()
                },
            );
            assert!(accounts.apply_loaded_identity(
                key.clone(),
                0,
                Some(accounts::Identity {
                    plan: Some("Google Account".into()),
                    ..Default::default()
                }),
            ));
            assert_eq!(
                accounts.identities.get(&key).and_then(|i| i.plan.as_deref()),
                Some("Google AI Ultra")
            );

            // 2. When empty, apply_loaded_identity populates it; stale generation is ignored.
            let adc_key = (Kind::Antigravity, adc.id.clone());
            assert!(!accounts.apply_loaded_identity(
                adc_key.clone(),
                99,
                Some(accounts::Identity {
                    plan: Some("Stale".into()),
                    ..Default::default()
                }),
            ));
            assert!(!accounts.identities.contains_key(&adc_key));
            assert!(accounts.apply_loaded_identity(
                adc_key.clone(),
                0,
                Some(accounts::Identity {
                    plan: Some("Google Cloud ADC".into()),
                    ..Default::default()
                }),
            ));
            assert_eq!(
                accounts
                    .identities
                    .get(&adc_key)
                    .and_then(|i| i.plan.as_deref()),
                Some("Google Cloud ADC")
            );

            // 3. load_provider(Kind::Antigravity, true) and invalidate() clear cached tier.
            accounts::antigravity::remember_tier(&adc_profile, "Gemini Enterprise");
            assert_eq!(
                accounts::antigravity::cached_tier(&adc_profile).as_deref(),
                Some("Gemini Enterprise")
            );
            accounts.load_provider(Kind::Antigravity, false, cx);
            assert_eq!(
                accounts::antigravity::cached_tier(&adc_profile).as_deref(),
                Some("Gemini Enterprise")
            );
            accounts.load_provider(Kind::Antigravity, true, cx);
            assert_eq!(accounts::antigravity::cached_tier(&adc_profile), None);

            accounts::antigravity::remember_tier(&adc_profile, "Gemini Enterprise");
            accounts.invalidate(Kind::Antigravity, &adc.id, cx);
            assert_eq!(accounts::antigravity::cached_tier(&adc_profile), None);
        });
    }

    #[gpui::test]
    fn settings_rows_use_active_switch_login_and_antigravity_tier_badge(
        cx: &mut gpui::TestAppContext,
    ) {
        accounts::antigravity::use_memory_secret_store_for_tests();
        assert_eq!(ui::DEFAULT_ANTIGRAVITY_SWITCH_LABEL, "Switch login");
        assert_eq!(
            ui::DEFAULT_ANTIGRAVITY_SWITCH_ARIA_LABEL,
            "Switch Antigravity Google login"
        );
        let adc_identity = accounts::Identity {
            plan: Some("Gemini Enterprise Plus".into()),
            name: Some("ent-proj · global".into()),
            organization: Some("ent-proj".into()),
            ..Default::default()
        };
        assert_eq!(
            ui::settings_row_badge(Kind::Antigravity, Some(&adc_identity)).as_deref(),
            Some("Gemini Enterprise Plus")
        );
        assert_eq!(
            ui::settings_row_badge(
                Kind::Antigravity,
                Some(&accounts::Identity {
                    organization: Some("ent-proj".into()),
                    ..Default::default()
                })
            )
            .as_deref(),
            Some("ent-proj")
        );
        let claude_identity = accounts::Identity {
            plan: Some("Max".into()),
            organization: Some("Acme".into()),
            ..Default::default()
        };
        assert_eq!(
            ui::settings_row_badge(Kind::Claude, Some(&claude_identity)).as_deref(),
            Some("Acme")
        );
        assert_eq!(
            ui::settings_row_badge(
                Kind::Codex,
                Some(&accounts::Identity {
                    plan: Some("Plus".into()),
                    ..Default::default()
                })
            )
            .as_deref(),
            Some("Plus")
        );

        let dir = TestDir::new();
        let store = Arc::new(std::sync::Mutex::new(
            monocode_core::store::Store::open(Path::new(":memory:")).unwrap(),
        ));
        let root = dir.path().to_path_buf();
        let mut entity = None;
        let window = cx.update(|cx| {
            cx.open_window(Default::default(), |_, cx| {
                let accounts = cx.new(|cx| Accounts::new(root.clone(), Book::default(), store, cx));
                entity = Some(accounts.clone());
                cx.new(|_| SettingsRowsHarness(accounts))
            })
            .unwrap()
        });
        let accounts = entity.unwrap();

        let selected_events = Arc::new(std::sync::Mutex::new(Vec::<(
            Kind,
            String,
            String,
            Option<i64>,
        )>::new()));
        let recorded = selected_events.clone();
        accounts.update(cx, |_, cx| {
            let entity = cx.entity();
            cx.subscribe(&entity, move |_, _, event: &AccountEvent, _| {
                if let AccountEvent::Select {
                    kind,
                    id,
                    project,
                    session,
                } = event
                {
                    recorded
                        .lock()
                        .unwrap()
                        .push((*kind, id.clone(), project.clone(), *session));
                }
            })
            .detach();
        });

        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        visual.refresh().unwrap();

        // 1. With only 1 account per provider, Use/Active are hidden, while Default Antigravity keeps Switch login.
        assert!(visual.debug_bounds("switch-default-antigravity").is_some());
        assert!(visual.debug_bounds("account-active-antigravity-default").is_none());
        assert!(visual.debug_bounds("account-use-antigravity-default").is_none());
        assert!(visual.debug_bounds("account-active-claude-default").is_none());
        assert!(visual.debug_bounds("account-active-devin-default").is_none());

        // 2. Adding a second Antigravity ADC profile and Claude profile shows Active/Use and tier badges.
        let (adc_id, claude_id) = accounts.update(visual, |accounts, cx| {
            let adc = accounts.book.add(Kind::Antigravity, "Work GCP").unwrap();
            let claude = accounts.book.add(Kind::Claude, "Work Claude").unwrap();
            accounts
                .identities
                .insert((Kind::Antigravity, adc.id.clone()), adc_identity);
            accounts
                .identities
                .insert((Kind::Claude, claude.id.clone()), claude_identity);
            cx.notify();
            (adc.id, claude.id)
        });
        visual.refresh().unwrap();

        let bounds = |visual: &mut gpui::VisualTestContext, selector: String| {
            visual.debug_bounds(Box::leak(selector.into_boxed_str()))
        };

        assert!(
            bounds(
                visual,
                format!("account-badge-antigravity-{adc_id}-Gemini Enterprise Plus")
            )
            .is_some(),
            "Antigravity ADC row must prefer identity.plan over organization"
        );
        assert!(
            bounds(visual, format!("account-badge-antigravity-{adc_id}-ent-proj")).is_none()
        );
        assert!(
            bounds(visual, format!("account-badge-claude-{claude_id}-Acme")).is_some(),
            "Claude row keeps organization priority"
        );

        let switch_bounds = visual
            .debug_bounds("switch-default-antigravity")
            .expect("Default Antigravity Switch login button renders");
        let active_default = visual
            .debug_bounds("account-active-antigravity-default")
            .expect("Active badge renders on selected Default Antigravity");
        assert!(
            switch_bounds.right() <= active_default.left(),
            "Switch login and Active badge must not collide"
        );
        assert!(bounds(visual, format!("account-active-antigravity-{adc_id}")).is_none());
        let use_adc = bounds(visual, format!("account-use-antigravity-{adc_id}"))
            .expect("Use button renders on non-active ADC profile");
        assert!(visual.debug_bounds("account-active-claude-default").is_some());
        assert!(bounds(visual, format!("account-use-claude-{claude_id}")).is_some());
        assert!(
            visual.debug_bounds("account-active-codex-default").is_none(),
            "1-account Codex provider hides Active/Use"
        );
        assert!(
            visual.debug_bounds("account-active-devin-default").is_none(),
            "Devin (no profile support) hides Active/Use"
        );

        // 3. Clicking Use switches the selected profile for the project and emits Select with session: None.
        visual.simulate_click(use_adc.center(), Default::default());
        visual.run_until_parked();
        visual.refresh().unwrap();

        assert_eq!(
            accounts.read_with(visual, |a, _| a.book.selected(Kind::Antigravity, "/fixture")),
            adc_id
        );
        assert_eq!(
            *selected_events.lock().unwrap(),
            vec![(Kind::Antigravity, adc_id.clone(), "/fixture".into(), None)]
        );
        assert!(bounds(visual, format!("account-active-antigravity-{adc_id}")).is_some());
        let use_default = visual
            .debug_bounds("account-use-antigravity-default")
            .expect("Default Antigravity now shows Use");
        let switch_after = visual.debug_bounds("switch-default-antigravity").unwrap();
        assert!(
            switch_after.right() <= use_default.left(),
            "Switch login and Use button must not collide"
        );
    }

    #[gpui::test]
    fn complete_refresh_updates_adc_identity_plan_from_cached_tier_when_quota_unavailable(
        cx: &mut gpui::TestAppContext,
    ) {
        let dir = TestDir::new();
        let (accounts, _) = test_accounts(dir.path().to_path_buf(), cx);
        let adc_file = dir.path().join("adc.json");
        std::fs::write(
            &adc_file,
            r#"{"type":"authorized_user","quota_project_id":"ent-proj"}"#,
        )
        .unwrap();

        accounts.update(cx, |accounts, cx| {
            let adc = accounts.book.add(Kind::Antigravity, "Work GCP").unwrap();
            let api = accounts.book.add(Kind::Antigravity, "AI Studio").unwrap();
            let adc_profile = accounts.profile(&adc.id);
            let api_profile = accounts.profile(&api.id);
            accounts::antigravity::save_profile(
                &adc_profile,
                &accounts::antigravity::AntigravityProfileInput::Adc {
                    credentials_path: adc_file.to_string_lossy().into_owned(),
                    quota_project: Some("ent-proj".into()),
                    location: Some("global".into()),
                },
            )
            .unwrap();
            accounts::antigravity::save_profile(
                &api_profile,
                &accounts::antigravity::AntigravityProfileInput::GeminiApiKey {
                    api_key: "AIza-test".into(),
                    base_url: None,
                },
            )
            .unwrap();

            let adc_identity_key = (Kind::Antigravity, adc.id.clone());
            let adc_usage_key = Key::new(Kind::Antigravity, adc_profile.clone(), None);
            accounts.identities.insert(
                adc_identity_key.clone(),
                accounts::Identity {
                    name: Some("ent-proj · global".into()),
                    plan: Some("Google Cloud ADC".into()),
                    organization: Some("ent-proj".into()),
                    ..Default::default()
                },
            );
            accounts::antigravity::remember_tier(&adc_profile, "Gemini Enterprise Plus");

            // 1. CLI-not-found and non-unavailable errors must NOT update identity.plan.
            accounts.complete_refresh(
                adc_usage_key.clone(),
                0,
                Err(unavailable_error("Antigravity CLI not found")),
                cx,
            );
            assert_eq!(
                accounts
                    .identities
                    .get(&adc_identity_key)
                    .and_then(|i| i.plan.as_deref()),
                Some("Google Cloud ADC")
            );
            accounts.complete_refresh(
                adc_usage_key.clone(),
                0,
                Err(FetchError {
                    message: "Provider request timed out".into(),
                    unavailable: false,
                }),
                cx,
            );
            assert_eq!(
                accounts
                    .identities
                    .get(&adc_identity_key)
                    .and_then(|i| i.plan.as_deref()),
                Some("Google Cloud ADC")
            );

            // 2. Quota-unavailable /usage error immediately updates stored ADC identity.plan from cached_tier.
            accounts.complete_refresh(
                adc_usage_key.clone(),
                0,
                Err(unavailable_error("No Antigravity quota is available.")),
                cx,
            );
            let updated = accounts.identities.get(&adc_identity_key).unwrap();
            assert_eq!(updated.plan.as_deref(), Some("Gemini Enterprise Plus"));
            assert_eq!(updated.name.as_deref(), Some("ent-proj · global"));
            assert_eq!(updated.organization.as_deref(), Some("ent-proj"));

            // 3. When identity wasn't stored yet, complete_refresh clears identity_loading and bumps generation to reload.
            accounts.identities.remove(&adc_identity_key);
            accounts.identity_loading.insert(adc_identity_key.clone());
            let prev_gen = accounts
                .identity_generation
                .get(&adc_identity_key)
                .copied()
                .unwrap_or_default();
            accounts.complete_refresh(
                adc_usage_key,
                0,
                Err(unavailable_error("No Antigravity quota is available.")),
                cx,
            );
            assert!(!accounts.identity_loading.contains(&adc_identity_key));
            assert_eq!(
                accounts
                    .identity_generation
                    .get(&adc_identity_key)
                    .copied()
                    .unwrap_or_default(),
                prev_gen + 1
            );

            // 4. Gemini API Key profile keeps its plan unchanged.
            let api_identity_key = (Kind::Antigravity, api.id.clone());
            accounts.identities.insert(
                api_identity_key.clone(),
                accounts::Identity {
                    name: Some("Google AI Studio".into()),
                    plan: Some("Gemini API Key".into()),
                    ..Default::default()
                },
            );
            accounts.complete_refresh(
                Key::new(Kind::Antigravity, api_profile, None),
                0,
                Err(unavailable_error(
                    "Gemini API key profiles bill through Google AI Studio.",
                )),
                cx,
            );
            assert_eq!(
                accounts
                    .identities
                    .get(&api_identity_key)
                    .and_then(|i| i.plan.as_deref()),
                Some("Gemini API Key")
            );

            accounts::antigravity::invalidate_tier(&adc_profile);
        });
    }
}
