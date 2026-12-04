//! The same live model catalogs the React model picker queries. No inference.
mod claude;
pub(crate) mod hermes;
use crate::{
    process,
    provider::{self, Kind},
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Read, Write},
    process::{Command, Stdio},
    sync::{mpsc, Mutex, OnceLock},
    thread,
    time::{Duration, Instant},
};

const CATALOG_BYTES: usize = 2 * 1024 * 1024;

/// Ordered effort / reasoning levels from lowest to highest, shared across
/// catalog parsing, ACP clamping, and composer pickers.
pub const EFFORT_ORDER: [&str; 8] = [
    "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra",
];

/// The model-setting keys providers use for the effort level, in the order a
/// saved level is looked up.
pub const EFFORT_KEYS: [&str; 6] = [
    "effort",
    "reasoningEffort",
    "reasoning",
    "reasoning_effort",
    "thought_level",
    "thinking_level",
];

/// Whether a model-setting key names a reasoning/effort control across providers.
pub fn is_effort_key(key: &str) -> bool {
    let key = key.trim();
    EFFORT_KEYS
        .iter()
        .any(|known| known.eq_ignore_ascii_case(key))
}

/// The effort level saved in `settings` under any provider's key. OpenCode
/// keeps it as its `variant`.
pub fn saved_effort(settings: &std::collections::HashMap<String, String>) -> Option<&str> {
    EFFORT_KEYS
        .iter()
        .chain(&["variant"])
        .find_map(|key| settings.get(*key).map(String::as_str))
}

/// The level of `model` a saved `effort` runs at: the same level, or the
/// nearest one the model offers. Hermes fails a turn whose level its model
/// lacks, so it gets none then. `None` too for a model without levels.
pub fn model_effort<'a>(kind: Kind, effort: &str, model: &'a Model) -> Option<&'a str> {
    if kind == Kind::Hermes {
        let effort = effort.trim();
        return model
            .efforts
            .iter()
            .find(|level| level.eq_ignore_ascii_case(effort))
            .map(String::as_str);
    }
    nearest_effort(effort, &model.efforts)
}

/// Whether `model` sets its effort through one of its own controls instead of
/// a level list.
pub fn has_effort_control(model: &Model) -> bool {
    model
        .controls
        .iter()
        .any(|control| is_effort_key(&control.id))
}

/// The row of `rows` a session's model `id` names, by its own ID or the
/// concrete model behind an alias; with no model, the default row.
pub fn selected_model<'a>(rows: &'a [Model], id: Option<&str>) -> Option<&'a Model> {
    match id {
        Some(id) => rows
            .iter()
            .find(|m| m.id == id || m.alias_target.as_deref() == Some(id)),
        None => rows.iter().find(|m| m.default).or_else(|| rows.first()),
    }
}

/// Match `value` directly (case-insensitively) or snap to the closest offered
/// choice along `EFFORT_ORDER`.
pub fn nearest_effort<'a>(value: &str, choices: &'a [String]) -> Option<&'a str> {
    let needle = value.trim();
    if let Some(exact) = choices
        .iter()
        .find(|choice| choice.eq_ignore_ascii_case(needle))
    {
        return Some(exact.as_str());
    }
    let requested = EFFORT_ORDER
        .iter()
        .position(|effort| effort.eq_ignore_ascii_case(needle))?;
    EFFORT_ORDER
        .iter()
        .enumerate()
        .filter_map(|(index, effort)| {
            choices
                .iter()
                .find(|choice| choice.eq_ignore_ascii_case(effort))
                .map(|choice| (index.abs_diff(requested), choice.as_str()))
        })
        .min_by_key(|(distance, _)| *distance)
        .map(|(_, choice)| choice)
}

/// Installed providers and their project-specific catalogs on a remote host.
/// The host owns discovery, credentials, catalog caching, and model defaults.
#[derive(Clone)]
pub struct RemoteCatalog {
    pub providers: Vec<Kind>,
    pub models: std::collections::HashMap<Kind, Vec<Model>>,
    pub errors: std::collections::HashMap<Kind, String>,
}

fn remote_cache() -> &'static Mutex<std::collections::HashMap<String, RemoteCatalog>> {
    static CACHE: OnceLock<Mutex<std::collections::HashMap<String, RemoteCatalog>>> =
        OnceLock::new();
    CACHE.get_or_init(Default::default)
}
/// The project's last catalog from its host. It never expires: the picker
/// asks the host again only when the person refreshes it.
pub fn cached_remote_catalog(cwd: &str) -> Option<RemoteCatalog> {
    remote_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(cwd)
        .cloned()
}
pub fn remember_remote_catalog(cwd: &str, catalog: &RemoteCatalog) {
    remote_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(cwd.into(), catalog.clone());
    save();
}

/// The host's catalog, which the host itself keeps for a few minutes.
pub fn remote_catalog(cwd: &str) -> Result<RemoteCatalog, String> {
    let catalog = fetch_remote_catalog(cwd, false)?;
    remember_remote_catalog(cwd, &catalog);
    Ok(catalog)
}
/// Asks the host to probe its provider CLIs again now, as the picker's
/// refresh does.
pub fn refresh_remote_catalog(cwd: &str) -> Result<RemoteCatalog, String> {
    let catalog = fetch_remote_catalog(cwd, true)?;
    remember_remote_catalog(cwd, &catalog);
    Ok(catalog)
}

fn fetch_remote_catalog(cwd: &str, refresh: bool) -> Result<RemoteCatalog, String> {
    let remote = crate::remote::parse_remote_path(cwd).ok_or("Invalid remote project")?;
    let connections = crate::remote::default_connections()?;
    let machine = connections.machine_for_environment(&remote.environment_id)?;
    let descriptor = connections.request(&machine.id, "environment.describe", json!({"supportedProviders":Kind::ALL.into_iter().map(|kind|kind.id()).collect::<Vec<_>>()}))?;
    let providers: Vec<Kind> = descriptor["providers"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|value| value.as_str().and_then(Kind::parse))
        .collect();
    let projects = connections.request(&machine.id, "projects.list", json!({}))?;
    let projects = projects
        .as_array()
        .ok_or("Invalid remote projects response")?;
    let mut project = projects.iter().find(|project| {
        project["cwd"].as_str().is_some_and(|path| {
            crate::files::path_key(path) == crate::files::path_key(&remote.host_path)
        })
    });
    if project.is_none() {
        for candidate in projects {
            let listed = connections.request(
                &machine.id,
                "git.worktrees",
                json!({"projectId":candidate["id"]}),
            );
            if listed
                .ok()
                .as_ref()
                .and_then(|value| value["worktrees"].as_array())
                .is_some_and(|trees| {
                    trees.iter().any(|tree| {
                        tree["missing"] != true
                            && tree["path"].as_str().is_some_and(|path| {
                                crate::files::path_key(path)
                                    == crate::files::path_key(&remote.host_path)
                            })
                    })
                })
            {
                project = Some(candidate);
                break;
            }
        }
    }
    let project = project.ok_or("Remote project is unavailable")?;
    let response = connections.request(
        &machine.id,
        "models.list",
        json!({"projectId":project["id"], "refresh": refresh}),
    )?;
    remote_catalog_response(&response, providers)
}

/// A provider's models on a remote project: the kept catalog when it lists
/// them, otherwise the host's. The picker's refresh asks the host again.
pub fn remote_models(cwd: &str, provider: &str) -> Result<Vec<Model>, String> {
    let kind = Kind::parse(provider).ok_or("Unknown remote provider")?;
    let mut catalog = match cached_remote_catalog(cwd) {
        Some(catalog)
            if catalog.providers.contains(&kind)
                && !catalog.errors.contains_key(&kind)
                && catalog
                    .models
                    .get(&kind)
                    .is_some_and(|models| !models.is_empty()) =>
        {
            catalog
        }
        _ => remote_catalog(cwd)?,
    };
    if !catalog.providers.contains(&kind) {
        return Err(format!(
            "{} CLI is not installed on this machine",
            kind.label()
        ));
    }
    if let Some(error) = catalog.errors.remove(&kind) {
        return Err(error);
    }
    catalog
        .models
        .remove(&kind)
        .filter(|models| !models.is_empty())
        .ok_or_else(|| format!("{} returned an empty model catalog", kind.label()))
}

fn remote_catalog_response(value: &Value, providers: Vec<Kind>) -> Result<RemoteCatalog, String> {
    if !value["models"].is_object() || !value["errors"].is_object() {
        return Err("Invalid remote model catalog".into());
    }
    let mut models = std::collections::HashMap::new();
    let mut errors = std::collections::HashMap::new();
    for kind in &providers {
        if let Some(error) = value["errors"][kind.id()].as_str() {
            errors.insert(*kind, error.into());
        }
        if let Some(rows) = value["models"][kind.id()].as_array() {
            let mut seen = std::collections::HashSet::new();
            let entries = rows
                .iter()
                .filter_map(|row| {
                    let id = row["id"].as_str()?;
                    if row["hidden"] == true || !seen.insert(id) {
                        return None;
                    }
                    let mut model = model(id, row["name"].as_str().unwrap_or(id));
                    model.default = row["isDefault"] == true || rows.first() == Some(row);
                    for setting in row["settings"].as_array().into_iter().flatten() {
                        let Some(id) = setting["id"].as_str() else {
                            continue;
                        };
                        let choices: Vec<(String, String)> = setting["options"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(|choice| {
                                let value = choice["value"].as_str()?;
                                Some((
                                    value.into(),
                                    choice["label"].as_str().unwrap_or(value).into(),
                                ))
                            })
                            .collect();
                        let current = setting["value"].as_str().unwrap_or("");
                        match id {
                            "effort" | "reasoningEffort" => {
                                model.efforts =
                                    choices.iter().map(|(value, _)| value.clone()).collect();
                                model.default_effort =
                                    (!current.is_empty()).then(|| current.into());
                            }
                            "serviceTier" => {
                                model.tiers = choices
                                    .into_iter()
                                    .filter(|(value, _)| value != "default")
                                    .collect()
                            }
                            "fast" => model.fast = true,
                            "thinking" if setting["kind"] == "toggle" => model.thinking = true,
                            _ if !choices.is_empty() => model.controls.push(ModelControl {
                                id: id.into(),
                                name: setting["label"].as_str().unwrap_or(id).into(),
                                current: current.into(),
                                choices,
                            }),
                            _ => {}
                        }
                    }
                    Some(model)
                })
                .collect();
            models.insert(*kind, entries);
        }
    }
    Ok(RemoteCatalog {
        providers,
        models,
        errors,
    })
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Model {
    pub id: String,
    pub name: String,
    /// Concrete id behind a moving provider alias, retained for comparisons.
    #[serde(default)]
    pub alias_target: Option<String>,
    pub efforts: Vec<String>,
    pub default_effort: Option<String>,
    pub fast: bool,
    pub thinking: bool,
    pub default: bool,
    pub tiers: Vec<(String, String)>,
    #[serde(default)]
    pub controls: Vec<ModelControl>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ModelControl {
    pub id: String,
    pub name: String,
    pub current: String,
    pub choices: Vec<(String, String)>,
}
/// How long a failed or empty model discovery is remembered before
/// `models_for` probes the CLI again. Explicit `refresh_models_for` and
/// `invalidate` / `invalidate_all` bypass it.
const NEGATIVE_CACHE_TTL: Duration = Duration::from_secs(120);

#[derive(Default)]
struct CatalogCache {
    entries: Vec<(Kind, crate::accounts::Profile, Vec<Model>)>,
    failures: std::collections::HashMap<(Kind, crate::accounts::Profile), (Instant, String)>,
    generation: std::collections::HashMap<(Kind, crate::accounts::Profile), u64>,
}
fn cache() -> &'static Mutex<CatalogCache> {
    static CACHE: OnceLock<Mutex<CatalogCache>> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

/// Catalogs are kept on disk so a restart doesn't query every CLI again.
/// Only a refresh, a CLI update or a sign-in replaces one.
static SAVED: OnceLock<std::path::PathBuf> = OnceLock::new();
/// Bump when a catalog parser change requires refreshing previously saved
/// provider entries (v1: Antigravity per-model effort levels; v2: include
/// non-Gemini Antigravity models such as Claude and GPT-OSS).
const SAVED_CATALOG_VERSION: u32 = 2;
#[derive(Serialize, Deserialize, Default)]
struct SavedCatalogs {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    local: Vec<SavedLocal>,
    #[serde(default)]
    remote: Vec<SavedRemote>,
}
#[derive(Serialize, Deserialize)]
struct SavedLocal {
    provider: String,
    account: crate::accounts::Profile,
    models: Vec<Model>,
}
#[derive(Serialize, Deserialize)]
struct SavedRemote {
    project: String,
    providers: Vec<String>,
    models: std::collections::BTreeMap<String, Vec<Model>>,
}
fn migrate_saved_catalogs(mut saved: SavedCatalogs) -> SavedCatalogs {
    if saved.version < SAVED_CATALOG_VERSION {
        saved
            .local
            .retain(|entry| Kind::parse(&entry.provider) != Some(Kind::Antigravity));
        // A saved host catalog counts as loaded for every provider it lists,
        // so dropping only its Antigravity models would leave an empty tab.
        // Drop the whole catalog and let the picker ask the host again.
        saved.remote.retain(|entry| {
            !entry
                .models
                .keys()
                .any(|id| Kind::parse(id) == Some(Kind::Antigravity))
        });
    }
    saved
}
/// Load the catalogs saved at `path` and keep saving there. Catalogs already
/// fetched in this run win over saved ones.
pub fn persist_in(path: std::path::PathBuf) {
    let saved: SavedCatalogs = migrate_saved_catalogs(
        std::fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default(),
    );
    if SAVED.set(path).is_err() {
        return;
    }
    {
        let mut cache = cache().lock().unwrap_or_else(|e| e.into_inner());
        for entry in saved.local {
            let Some(kind) = Kind::parse(&entry.provider) else {
                continue;
            };
            if entry.models.is_empty()
                || cache
                    .entries
                    .iter()
                    .any(|(k, profile, _)| *k == kind && *profile == entry.account)
            {
                continue;
            }
            cache.failures.remove(&(kind, entry.account.clone()));
            cache.entries.push((kind, entry.account, entry.models));
        }
    }
    let mut remote = remote_cache().lock().unwrap_or_else(|e| e.into_inner());
    for entry in saved.remote {
        remote
            .entry(entry.project)
            .or_insert_with(|| RemoteCatalog {
                providers: entry
                    .providers
                    .iter()
                    .filter_map(|id| Kind::parse(id))
                    .collect(),
                models: entry
                    .models
                    .into_iter()
                    .filter_map(|(id, models)| Some((Kind::parse(&id)?, models)))
                    .collect(),
                errors: Default::default(),
            });
    }
}
fn save() {
    let Some(path) = SAVED.get() else {
        return;
    };
    let local = cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .entries
        .iter()
        .map(|(kind, account, models)| SavedLocal {
            provider: kind.id().into(),
            account: account.clone(),
            models: models.clone(),
        })
        .collect();
    let remote = remote_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .map(|(project, catalog)| SavedRemote {
            project: project.clone(),
            providers: catalog.providers.iter().map(|k| k.id().into()).collect(),
            models: catalog
                .models
                .iter()
                .map(|(kind, models)| (kind.id().into(), models.clone()))
                .collect(),
        })
        .collect();
    let Ok(bytes) = serde_json::to_vec(&SavedCatalogs {
        version: SAVED_CATALOG_VERSION,
        local,
        remote,
    }) else {
        return;
    };
    // Written beside and renamed, so a crash never leaves half a file.
    static WRITE: Mutex<()> = Mutex::new(());
    let _gate = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let temp = path.with_extension("json.tmp");
    if std::fs::write(&temp, bytes).is_ok() {
        let _ = std::fs::rename(&temp, path);
    }
}
/// A CLI update changes every account's catalog for that provider.
pub fn invalidate_all(kind: Kind) {
    invalidate_all_in(cache(), kind);
    save();
}
fn invalidate_all_in(store: &Mutex<CatalogCache>, kind: Kind) {
    let mut cache = store.lock().unwrap_or_else(|e| e.into_inner());
    // Bump fetches still in flight too, so none stores a pre-update catalog.
    let accounts: Vec<_> = cache
        .entries
        .iter()
        .map(|(k, profile, ..)| (*k, profile))
        .chain(cache.failures.keys().map(|(k, profile)| (*k, profile)))
        .chain(cache.generation.keys().map(|(k, profile)| (*k, profile)))
        .filter(|(k, _)| *k == kind)
        .map(|(_, profile)| profile.clone())
        .collect();
    for account in accounts {
        *cache.generation.entry((kind, account)).or_default() += 1;
    }
    cache.entries.retain(|(k, ..)| *k != kind);
    cache.failures.retain(|(k, _), _| *k != kind);
}
pub fn invalidate(kind: Kind, account: &crate::accounts::Profile) {
    invalidate_in(cache(), kind, account);
    save();
}
fn invalidate_in(store: &Mutex<CatalogCache>, kind: Kind, account: &crate::accounts::Profile) {
    let mut cache = store.lock().unwrap_or_else(|e| e.into_inner());
    *cache.generation.entry((kind, account.clone())).or_default() += 1;
    cache.entries.retain(|(k, p, _)| *k != kind || p != account);
    cache.failures.remove(&(kind, account.clone()));
}
/// A model's catalog name from any account's cached catalog, without querying.
pub fn cached_name(kind: Kind, id: &str) -> Option<String> {
    let cache = cache().lock().unwrap_or_else(|e| e.into_inner());
    let mut rows = cache
        .entries
        .iter()
        .filter(|(k, ..)| *k == kind)
        .flat_map(|(_, _, rows)| rows.iter());
    if let Some(model) = rows.clone().find(|m| m.id == id) {
        return Some(model.name.clone());
    }
    if kind == Kind::Antigravity {
        // agy transcripts record effort-suffixed or `-tiered` model slugs
        // (`gemini-4-neon-high`, `gemini-4-hydrogen-tiered-high`) while the
        // catalog keys by base id (`gemini-4-neon`, `gemini-4-hydrogen`).
        let mut base = id;
        let mut effort = None;
        if let Some((stem, suffix)) = base.rsplit_once('-') {
            if EFFORT_ORDER.contains(&suffix) {
                base = stem;
                effort = Some(suffix);
            }
        }
        let base = base.strip_suffix("-tiered").unwrap_or(base);
        if let Some(model) = rows.clone().find(|m| m.id == base) {
            return Some(match effort {
                Some(level) => format!("{} ({})", model.name, effort_label(level)),
                None => model.name.clone(),
            });
        }
    }
    if kind.is_pi() && !id.contains('/') {
        // Pi subagents often report a bare model id (`claude-haiku-4-5`) while
        // the catalog stores `provider/model-id`.
        let suffix = format!("/{id}");
        if let Some(model) = rows.find(|m| m.id.ends_with(&suffix)) {
            return Some(model.name.clone());
        }
    }
    None
}
fn effort_label(level: &str) -> &'static str {
    match level {
        "none" => "None",
        "minimal" => "Minimal",
        "low" => "Low",
        "medium" => "Medium",
        "high" => "High",
        "xhigh" => "XHigh",
        "max" => "Max",
        "ultra" => "Ultra",
        _ => "High",
    }
}
/// The account's saved catalog, without querying.
pub fn cached_models_for(kind: Kind, account: &crate::accounts::Profile) -> Option<Vec<Model>> {
    cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .entries
        .iter()
        .find(|(k, profile, _)| *k == kind && profile == account)
        .map(|(_, _, models)| models.clone())
}
/// Seed an account's cached catalog, as a finished catalog query would.
#[cfg(test)]
pub(crate) fn remember_for_tests(
    kind: Kind,
    account: &crate::accounts::Profile,
    models: Vec<Model>,
) {
    let mut cache = cache().lock().unwrap_or_else(|e| e.into_inner());
    cache.failures.remove(&(kind, account.clone()));
    cache.entries.retain(|(k, p, _)| *k != kind || p != account);
    cache.entries.push((kind, account.clone(), models));
}
pub fn models(kind: Kind) -> Result<Vec<Model>, String> {
    models_for(kind, &crate::accounts::Profile::default())
}
/// The account's catalog: the saved one if there is one, else a fresh query.
/// Recent failed or empty probes are cached for `NEGATIVE_CACHE_TTL` so
/// repeated lookups don't re-spawn failing or unauthenticated CLIs.
pub fn models_for(kind: Kind, account: &crate::accounts::Profile) -> Result<Vec<Model>, String> {
    models_for_with(
        cache(),
        kind,
        account,
        Instant::now,
        NEGATIVE_CACHE_TTL,
        || probe_models_for(kind, account),
        save,
    )
}
/// Query the CLI again, bypassing both the saved catalog and any negative
/// cache entry. A failed refresh leaves the saved catalog in place.
pub fn refresh_models_for(
    kind: Kind,
    account: &crate::accounts::Profile,
) -> Result<Vec<Model>, String> {
    refresh_models_for_with(
        cache(),
        kind,
        account,
        Instant::now,
        || probe_models_for(kind, account),
        save,
    )
}
fn models_for_with(
    store: &Mutex<CatalogCache>,
    kind: Kind,
    account: &crate::accounts::Profile,
    now: impl Fn() -> Instant,
    negative_ttl: Duration,
    probe: impl FnOnce() -> Result<Vec<Model>, String>,
    persist: impl FnOnce(),
) -> Result<Vec<Model>, String> {
    {
        let mut cache = store.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, _, models)) = cache
            .entries
            .iter()
            .find(|(k, profile, _)| *k == kind && profile == account)
        {
            return Ok(models.clone());
        }
        let key = (kind, account.clone());
        if let Some((failed_at, error)) = cache.failures.get(&key) {
            if now().saturating_duration_since(*failed_at) < negative_ttl {
                return Err(error.clone());
            }
            cache.failures.remove(&key);
        }
    }
    refresh_models_for_with(store, kind, account, now, probe, persist)
}
fn refresh_models_for_with(
    store: &Mutex<CatalogCache>,
    kind: Kind,
    account: &crate::accounts::Profile,
    now: impl Fn() -> Instant,
    probe: impl FnOnce() -> Result<Vec<Model>, String>,
    persist: impl FnOnce(),
) -> Result<Vec<Model>, String> {
    let key = (kind, account.clone());
    let generation = *store
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .generation
        .entry(key.clone())
        .or_default();
    let result = probe().and_then(|models| {
        if models.is_empty() {
            Err(format!("{} returned an empty model catalog", kind.label()))
        } else {
            Ok(models)
        }
    });
    match result {
        Ok(models) => {
            {
                let mut cache = store.lock().unwrap_or_else(|e| e.into_inner());
                if cache.generation.get(&key).copied().unwrap_or(0) != generation {
                    return Ok(models);
                }
                cache.failures.remove(&key);
                cache
                    .entries
                    .retain(|(k, profile, _)| *k != kind || profile != account);
                cache.entries.push((kind, account.clone(), models.clone()));
            }
            persist();
            Ok(models)
        }
        Err(error) => {
            let mut cache = store.lock().unwrap_or_else(|e| e.into_inner());
            if cache.generation.get(&key).copied().unwrap_or(0) == generation {
                cache.failures.insert(key, (now(), error.clone()));
            }
            Err(error)
        }
    }
}
fn probe_models_for(
    kind: Kind,
    account: &crate::accounts::Profile,
) -> Result<Vec<Model>, String> {
    let tier_gen = (kind == Kind::Antigravity)
        .then(|| crate::accounts::antigravity::tier_generation(account));
    let value = if kind == Kind::Fx {
        cli_json(kind, &["models", "--json"])?
    } else if kind.is_acp() || kind.is_pi() {
        provider::catalog_for(kind, account.clone())?
    } else {
        query_provider(kind, "model/list", json!({"limit":100}), account)?
    };
    let rows = if kind == Kind::Codex {
        &value["result"]["data"]
    } else {
        &value["response"]["response"]["models"]
    };
    let mut models: Vec<_> = if kind == Kind::Fx {
        fx_models(&value)
    } else if kind == Kind::Devin {
        provider::devin::catalog_models(&value)
    } else if kind.is_acp() {
        let mut models = acp_models(&value);
        if kind == Kind::Antigravity {
            if let (Some(tier_gen), Some(tier)) = (
                tier_gen,
                crate::accounts::antigravity::parse_acp_tier(&value),
            ) {
                crate::accounts::antigravity::remember_tier_if_current(account, tier_gen, &tier);
            }
            narrow_antigravity_efforts(&mut models, &value);
        }
        if kind == Kind::Hermes {
            hermes::narrow(&mut models);
        }
        models
    } else if kind.is_pi() {
        pi_models(kind, &value)
    } else if kind == Kind::Claude {
        claude::models(rows)
    } else {
        rows.as_array()
            .into_iter()
            .flatten()
            .filter_map(|row| {
                if row["hidden"] == true {
                    return None;
                }
                let id = if kind == Kind::Codex {
                    row["model"].as_str().or(row["id"].as_str())
                } else {
                    row["value"].as_str().or(row["id"].as_str())
                }?;
                let efforts: Vec<String> = if kind == Kind::Codex {
                    row["supportedReasoningEfforts"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|e| e["reasoningEffort"].as_str().map(str::to_owned))
                        .collect()
                } else {
                    row["supportedEffortLevels"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|e| e.as_str().map(str::to_owned))
                        .collect()
                };
                let tiers = row["serviceTiers"]
                    .as_array()
                    .filter(|v| !v.is_empty())
                    .or_else(|| row["additionalSpeedTiers"].as_array())
                    .into_iter()
                    .flatten()
                    .filter_map(|t| {
                        let id = t.as_str().or_else(|| t["id"].as_str())?;
                        if id == "default" {
                            return None;
                        }
                        Some((
                            id.to_owned(),
                            t["name"]
                                .as_str()
                                .unwrap_or(if id == "fast" { "Fast" } else { id })
                                .to_owned(),
                        ))
                    })
                    .collect();
                let thinking = row["supportsAdaptiveThinking"] == true;
                Some(Model {
                    id: id.into(),
                    name: row["displayName"].as_str().unwrap_or(id).into(),
                    alias_target: None,
                    default_effort: row["defaultReasoningEffort"]
                        .as_str()
                        .map(str::to_owned)
                        .or_else(|| efforts.iter().find(|e| *e == "high").cloned()),
                    efforts,
                    fast: row["supportsFastMode"] == true,
                    thinking,
                    default: row["isDefault"] == true,
                    tiers,
                    controls: Vec::new(),
                })
            })
            .collect()
    };
    if kind == Kind::Fx {
        if let Ok(status) = cli_json(kind, &["status", "--json"]) {
            if let Some(id) = status["model"].as_str() {
                if !models.iter().any(|m| m.id == id) {
                    models.insert(0, model(id, id));
                }
            }
        }
    }
    if models.is_empty() {
        return Err(format!("{} returned an empty model catalog", kind.label()));
    }
    Ok(models)
}

pub(crate) fn model(id: &str, name: &str) -> Model {
    Model {
        id: id.into(),
        name: name.into(),
        alias_target: None,
        efforts: Vec::new(),
        default_effort: None,
        fast: false,
        thinking: false,
        default: false,
        tiers: Vec::new(),
        controls: Vec::new(),
    }
}
fn leaves<'a>(values: &'a Value, out: &mut Vec<&'a Value>) {
    for value in values.as_array().into_iter().flatten() {
        if value["options"].is_array() {
            leaves(&value["options"], out);
        } else {
            out.push(value);
        }
    }
}
#[cfg(test)]
pub(crate) fn acp_models_for_tests(value: &Value) -> Vec<Model> {
    acp_models(value)
}
fn acp_models(value: &Value) -> Vec<Model> {
    let configs: Vec<_> = value["configOptions"]
        .as_array()
        .into_iter()
        .flatten()
        .collect();
    let option = configs.iter().find(|o| o["id"] == "model").or_else(|| {
        configs
            .iter()
            .find(|o| o["category"] == "model" && o["id"] != "provider")
    });
    let mut rows = Vec::new();
    if let Some(option) = option {
        leaves(&option["options"], &mut rows);
    }
    if rows.is_empty() {
        leaves(&value["models"]["availableModels"], &mut rows);
    }
    if rows.is_empty() {
        leaves(&value["models"], &mut rows);
    }
    if rows.is_empty() {
        leaves(&value["availableModels"], &mut rows);
    }
    let effort = configs.iter().find(|o| {
        o["id"] != "thinking"
            && o["type"] != "boolean"
            && (o["category"] == "thought_level" || o["id"].as_str().is_some_and(is_effort_key))
    });
    let mut choices = Vec::new();
    if let Some(effort) = effort {
        leaves(&effort["options"], &mut choices);
    }
    let mut efforts: Vec<String> = choices
        .iter()
        .filter_map(|o| o.as_str().or_else(|| o["value"].as_str()))
        .map(str::to_owned)
        .collect();
    if effort.is_some_and(|o| o["id"] == "reasoning_effort")
        && !efforts.is_empty()
        && !efforts.iter().any(|e| e == "default")
    {
        efforts.insert(0, "default".into());
    }
    let current = option
        .and_then(|o| o["currentValue"].as_str())
        .or_else(|| value["models"]["currentModelId"].as_str());
    let mut seen = std::collections::HashSet::new();
    rows.into_iter()
        .filter_map(|row| {
            let id = row
                .as_str()
                .or_else(|| row["value"].as_str())
                .or_else(|| row["modelId"].as_str())
                .or_else(|| row["id"].as_str())?;
            if !seen.insert(id.to_owned()) || row["hidden"] == true {
                return None;
            }
            let mut model = model(
                id,
                row["name"]
                    .as_str()
                    .or_else(|| row["label"].as_str())
                    .unwrap_or(id),
            );
            let row_config: Vec<_> = row["configOptions"]
                .as_array()
                .into_iter()
                .flatten()
                .collect();
            let row_effort = row_config.iter().find(|o| {
                o["id"] != "thinking"
                    && o["type"] != "boolean"
                    && (o["category"] == "thought_level"
                        || o["id"].as_str().is_some_and(is_effort_key))
            });
            let mut row_choices = Vec::new();
            if let Some(option) = row_effort {
                leaves(&option["options"], &mut row_choices);
            }
            model.efforts = if row_choices.is_empty() {
                efforts.clone()
            } else {
                row_choices
                    .iter()
                    .filter_map(|o| o.as_str().or_else(|| o["value"].as_str()))
                    .map(str::to_owned)
                    .collect()
            };
            model.default_effort = effort
                .and_then(|o| o["currentValue"].as_str())
                .map(str::to_owned);
            model.default_effort = row_effort
                .and_then(|o| o["currentValue"].as_str())
                .map(str::to_owned)
                .or(model.default_effort);
            model.fast = configs
                .iter()
                .chain(row_config.iter())
                .any(|o| o["id"] == "fast" || o["category"] == "fast");
            let options = if row_config.is_empty() {
                &configs
            } else {
                &row_config
            };
            model.controls = options
                .iter()
                .filter_map(|option| {
                    let id = option["id"].as_str()?;
                    if matches!(id, "model" | "provider" | "mode" | "fast")
                        || is_effort_key(id)
                        || matches!(option["category"].as_str(), Some("model" | "mode"))
                        || (option["category"] == "thought_level" && id != "thinking")
                    {
                        return None;
                    }
                    let mut choices = Vec::new();
                    leaves(&option["options"], &mut choices);
                    let choices: Vec<_> = if option["type"] == "boolean" {
                        vec![("false".into(), "Off".into()), ("true".into(), "On".into())]
                    } else {
                        choices
                            .into_iter()
                            .filter_map(|choice| {
                                let value = choice.as_str().or_else(|| choice["value"].as_str())?;
                                Some((
                                    value.into(),
                                    choice["name"]
                                        .as_str()
                                        .or_else(|| choice["label"].as_str())
                                        .unwrap_or(value)
                                        .into(),
                                ))
                            })
                            .collect()
                    };
                    if choices.is_empty() {
                        return None;
                    }
                    Some(ModelControl {
                        id: id.into(),
                        name: option["name"]
                            .as_str()
                            .or_else(|| option["label"].as_str())
                            .unwrap_or(id)
                            .into(),
                        current: option["currentValue"]
                            .as_str()
                            .map(str::to_owned)
                            .unwrap_or_else(|| option["currentValue"].to_string()),
                        choices,
                    })
                })
                .collect();
            model.default = current == Some(id);
            Some(model)
        })
        .collect()
}
/// `agy acp`'s `configOptions.thought_level` only reflects the model active at
/// `session/new`, while `models.availableModels` lists every valid `(model, effort)`
/// variant in default order (and lists effort-less models such as Orchestrators
/// without a suffix). Narrow each model's effort list from `availableModels` when
/// both are present so models without `xhigh` or without thinking levels never
/// inherit another model's options.
fn narrow_antigravity_efforts(models: &mut [Model], value: &Value) {
    let has_config_models = value["configOptions"].as_array().is_some_and(|configs| {
        configs
            .iter()
            .any(|o| o["id"] == "model" || (o["category"] == "model" && o["id"] != "provider"))
    });
    if !has_config_models {
        return;
    }
    let mut avail_rows = Vec::new();
    leaves(&value["models"]["availableModels"], &mut avail_rows);
    let available: Vec<&str> = avail_rows
        .into_iter()
        .filter_map(|row| {
            row.as_str()
                .or_else(|| row["modelId"].as_str())
                .or_else(|| row["id"].as_str())
                .or_else(|| row["value"].as_str())
        })
        .collect();
    if available.is_empty() {
        return;
    }
    let session_thought = value["configOptions"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|o| {
            o["id"] != "thinking"
                && o["type"] != "boolean"
                && (o["category"] == "thought_level" || o["id"].as_str().is_some_and(is_effort_key))
        })
        .and_then(|o| o["currentValue"].as_str());
    let base_ids: std::collections::HashSet<String> = models.iter().map(|m| m.id.clone()).collect();
    for model in models {
        let mut variants = Vec::new();
        let mut exact = false;
        for id in &available {
            if *id == model.id {
                exact = true;
            } else if !base_ids.contains(*id) {
                if let Some(suffix) = id
                    .strip_prefix(&model.id)
                    .and_then(|rest| rest.strip_prefix('-'))
                {
                    if EFFORT_ORDER.contains(&suffix) && !variants.contains(&suffix) {
                        variants.push(suffix);
                    }
                }
            }
        }
        if variants.len() >= 2 {
            let ordered: Vec<String> = EFFORT_ORDER
                .iter()
                .filter(|level| variants.contains(level))
                .map(|level| (*level).to_owned())
                .collect();
            let default = session_thought
                .and_then(|cur| nearest_effort(cur, &ordered).map(str::to_owned))
                .or_else(|| variants.first().map(|e| (*e).to_owned()));
            model.efforts = ordered;
            model.default_effort = default;
        } else if exact || variants.len() == 1 {
            model.efforts.clear();
            model.default_effort = None;
        }
    }
}
fn fx_models(value: &Value) -> Vec<Model> {
    value
        .as_array()
        .or_else(|| value["models"].as_array())
        .or_else(|| value["ids"].as_array())
        .or_else(|| value["data"].as_array())
        .into_iter()
        .flatten()
        .filter_map(|row| {
            let id = row
                .as_str()
                .or_else(|| row["id"].as_str())
                .or_else(|| row["model"].as_str())?;
            Some(model(
                id,
                row["name"]
                    .as_str()
                    .or_else(|| row["displayName"].as_str())
                    .unwrap_or(id),
            ))
        })
        .collect()
}
/// Read-only CLI catalog probes bound output and clean up their processes,
/// with an absolute deadline even for noisy children.
fn cli_json(kind: Kind, args: &[&str]) -> Result<Value, String> {
    let binary =
        provider::resolve(kind).ok_or_else(|| format!("{} CLI not installed", kind.label()))?;
    let mut command = Command::new(binary);
    crate::scm::shell::apply_gui_env(&mut command);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    process::isolate(&mut command);
    let mut child = command.spawn().map_err(|e| e.to_string())?;
    let _registration = process::register(child.id());
    let stdout = child.stdout.take().unwrap();
    let (tx, rx) = mpsc::sync_channel(1);
    let reader = thread::spawn(move || {
        let mut bytes = Vec::new();
        let result = stdout
            .take((CATALOG_BYTES + 1) as u64)
            .read_to_end(&mut bytes);
        let _ = tx.send(result.map(|_| bytes));
    });
    let result = (|| {
        let bytes = rx
            .recv_timeout(Duration::from_secs(20))
            .map_err(|_| "Model discovery timed out".to_string())?
            .map_err(|e| e.to_string())?;
        if bytes.len() > CATALOG_BYTES {
            return Err("Model catalog exceeded 2 MiB".into());
        }
        let text = String::from_utf8_lossy(&bytes);
        let start = text
            .find(['{', '['])
            .ok_or("Provider returned no JSON model catalog")?;
        serde_json::from_str(&text[start..]).map_err(|e| format!("Invalid model catalog: {e}"))
    })();
    process::terminate(&mut child);
    drop(rx);
    let _ = reader.join();
    result
}
fn pi_models(kind: Kind, value: &Value) -> Vec<Model> {
    let mut seen = std::collections::HashSet::new();
    let mut models: Vec<_> = value
        .get("models")
        .unwrap_or(value)
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| {
            let id = row["id"].as_str()?;
            let provider = row["provider"].as_str()?;
            let id = format!("{provider}/{id}");
            if !seen.insert(id.clone()) {
                return None;
            }
            let mut model = model(&id, row["name"].as_str().unwrap_or(&id));
            if row["reasoning"] == true {
                model.efforts = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
                    .map(str::to_owned)
                    .to_vec();
                model.default_effort = Some("medium".into());
            }
            model.fast = kind == Kind::Omp;
            Some(model)
        })
        .collect();
    models.sort_by(|a, b| a.name.cmp(&b.name));
    models
}

fn send(out: &mut impl Write, v: Value) -> Result<(), String> {
    writeln!(out, "{v}")
        .and_then(|_| out.flush())
        .map_err(|e| e.to_string())
}
/// Read-only account probes use the same bounded, supervised app-server transport.
pub fn codex_request(
    account: &crate::accounts::Profile,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    query_provider(Kind::Codex, method, params, account).map(|value| value["result"].clone())
}
fn query_provider(
    kind: Kind,
    method: &str,
    params: Value,
    account: &crate::accounts::Profile,
) -> Result<Value, String> {
    let binary =
        provider::resolve(kind).ok_or_else(|| format!("{} CLI not installed", kind.label()))?;
    let mut command = Command::new(binary);
    crate::scm::shell::apply_gui_env(&mut command);
    account.apply(kind, &mut command)?;
    if kind == Kind::Codex {
        command.arg("app-server");
    } else {
        command.args([
            "--print",
            "--verbose",
            "--no-session-persistence",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--strict-mcp-config",
            "--mcp-config",
            "{\"mcpServers\":{}}",
            "--settings",
            "{\"disableAllHooks\":true}",
        ]);
    }
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    process::isolate(&mut command);
    let mut child = command.spawn().map_err(|e| e.to_string())?;
    let _registration = process::register(child.id());
    let _account_process = crate::accounts::track(child.id(), kind, account);
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let (tx, rx) = mpsc::sync_channel(8);
    let reader = thread::spawn(move || loop {
        let mut line = Vec::new();
        match stdout
            .by_ref()
            .take((CATALOG_BYTES + 1) as u64)
            .read_until(b'\n', &mut line)
        {
            Ok(0) | Err(_) => break,
            Ok(_) if line.len() > CATALOG_BYTES => break,
            Ok(_) => {
                if tx.send(line).is_err() {
                    break;
                }
            }
        }
    });
    let result = (|| {
        if kind == Kind::Codex {
            send(
                &mut stdin,
                json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"monocode_native_catalog","version":env!("CARGO_PKG_VERSION")},"capabilities":{"experimentalApi":true}}}),
            )?;
        } else {
            send(
                &mut stdin,
                json!({"type":"control_request","request_id":"init-models","request":{"subtype":"initialize"}}),
            )?;
        }
        let deadline =
            Instant::now() + Duration::from_secs(if method == "model/list" { 15 } else { 20 });
        let mut request_deadline = Instant::now() + Duration::from_secs(12);
        let operation = if method == "model/list" {
            "model discovery"
        } else {
            "usage request"
        };
        let mut catalog_rows = Vec::new();
        let mut cursors = std::collections::HashSet::new();
        let mut claude_asked = false;
        loop {
            let receive_deadline = if kind == Kind::Codex && method == "model/list" {
                deadline.min(request_deadline)
            } else {
                deadline
            };
            let line = rx
                .recv_timeout(receive_deadline.saturating_duration_since(Instant::now()))
                .map_err(|_| format!("{} {operation} timed out or exited", kind.label()))?;
            let Ok(mut v) = serde_json::from_slice::<Value>(&line) else {
                continue;
            };
            if kind == Kind::Codex {
                if v.get("method").is_some() && v.get("id").is_some() {
                    if v["method"] == "currentTime/read" {
                        send(
                            &mut stdin,
                            json!({"id":v["id"],"result":{"currentTimeAt":crate::time::now_ms()/1000}}),
                        )?;
                    } else {
                        send(
                            &mut stdin,
                            json!({"id":v["id"],"error":{"code":-32601,"message":"Unsupported method"}}),
                        )?;
                    }
                    continue;
                }
                if v["id"] == 1 {
                    if v.get("error").is_some_and(|error| !error.is_null()) {
                        return Err(v["error"]["message"]
                            .as_str()
                            .unwrap_or("Codex initialization failed")
                            .to_owned());
                    }
                    send(&mut stdin, json!({"method":"initialized"}))?;
                    send(&mut stdin, json!({"id":2,"method":method,"params":params}))?;
                    request_deadline = Instant::now() + Duration::from_secs(12);
                }
                if v["id"] == 2 {
                    if v.get("error").is_some_and(|error| !error.is_null()) {
                        return Err(v["error"].to_string());
                    }
                    if method == "model/list" {
                        catalog_rows.extend(
                            v["result"]["data"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .cloned(),
                        );
                        if let Some(cursor) =
                            v["result"]["nextCursor"].as_str().filter(|s| !s.is_empty())
                        {
                            if !cursors.insert(cursor.to_owned()) {
                                return Err("Codex model catalog repeated a page cursor".into());
                            }
                            let mut next = params.clone();
                            next["cursor"] = cursor.into();
                            send(&mut stdin, json!({"id":2,"method":method,"params":next}))?;
                            request_deadline = Instant::now() + Duration::from_secs(12);
                            continue;
                        }
                        v["result"]["data"] = catalog_rows.into();
                    }
                    return Ok(v);
                }
            } else {
                let initialized = v["response"]["request_id"] == "init-models"
                    && v["response"]["subtype"] == "success"
                    || v["type"] == "system"
                        && matches!(v["subtype"].as_str(), Some("init" | "initialized"));
                if initialized && !claude_asked {
                    claude_asked = true;
                    send(
                        &mut stdin,
                        json!({"type":"control_request","request_id":"list-models","request":{"subtype":"list_models"}}),
                    )?;
                }
                if v["response"]["request_id"] == "list-models" {
                    if v["response"]["subtype"] != "success" {
                        return Err(v["response"]["error"]
                            .as_str()
                            .unwrap_or("Claude model discovery failed")
                            .into());
                    }
                    return Ok(v);
                }
            }
        }
    })();
    // A cold Claude probe is often the first process to refresh an expired
    // OAuth token. Let it exit on stdin EOF instead of killing it mid-save;
    // the reader ends with the process, so it is detached rather than joined.
    drop(stdin);
    drop(rx);
    process::retire(child);
    drop(reader);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cached_catalogs_are_account_scoped_and_invalidated_together() {
        let account = crate::accounts::Profile {
            id: "catalog-cache-test".into(),
            root: None,
        };
        let other = crate::accounts::Profile {
            id: "catalog-cache-other".into(),
            root: None,
        };
        cache().lock().unwrap().entries.push((
            Kind::Claude,
            account.clone(),
            vec![model("opus", "Opus test")],
        ));
        assert_eq!(
            cached_models_for(Kind::Claude, &account).unwrap()[0].id,
            "opus"
        );
        assert!(cached_models_for(Kind::Claude, &other).is_none());
        assert!(cached_models_for(Kind::Codex, &account).is_none());
        invalidate(Kind::Claude, &account);
        assert!(cached_models_for(Kind::Claude, &account).is_none());
    }

    #[test]
    fn saved_catalogs_survive_a_restart_until_invalidated() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("model-catalogs.json");
        let account = crate::accounts::Profile {
            id: "catalog-saved-test".into(),
            root: None,
        };
        std::fs::write(
            &path,
            serde_json::to_vec(&SavedCatalogs {
                version: SAVED_CATALOG_VERSION,
                local: vec![SavedLocal {
                    provider: "pi".into(),
                    account: account.clone(),
                    models: vec![model("explabs/kept", "Kept")],
                }],
                remote: vec![SavedRemote {
                    project: "remote://saved-test/work".into(),
                    providers: vec!["codex".into()],
                    models: [("codex".into(), vec![model("gpt-host", "Host")])].into(),
                }],
            })
            .unwrap(),
        )
        .unwrap();
        persist_in(path.clone());
        // Saved catalogs answer without asking the CLI, however old they are.
        assert_eq!(
            models_for(Kind::Pi, &account).unwrap()[0].id,
            "explabs/kept"
        );
        let remote = cached_remote_catalog("remote://saved-test/work").unwrap();
        assert_eq!(remote.providers, [Kind::Codex]);
        assert_eq!(remote.models[&Kind::Codex][0].id, "gpt-host");
        invalidate(Kind::Pi, &account);
        let saved: SavedCatalogs = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert!(!saved
            .local
            .iter()
            .any(|entry| entry.account == account && entry.provider == "pi"));
        assert!(saved
            .remote
            .iter()
            .any(|entry| entry.project == "remote://saved-test/work"));
    }

    #[test]
    fn remote_catalog_keeps_host_ids_defaults_settings_and_provider_errors() {
        let catalog = remote_catalog_response(&json!({"models":{
            "codex":[{"id":"codex:gpt-test","nativeId":"gpt-test","harness":"codex","name":"Host model","settings":[
                {"id":"reasoningEffort","kind":"select","value":"high","options":[{"value":"low","label":"Low"},{"value":"high","label":"High"}]},
                {"id":"serviceTier","kind":"select","value":"default","options":[{"value":"default","label":"Standard"},{"value":"fast","label":"Fast"}]},
                {"id":"context","label":"Context window","kind":"select","value":"1m","options":[{"value":"1m","label":"1M"}]}]},
                {"id":"codex:gpt-test","name":"Duplicate"}],
            "claude":[{"id":"claude:opus","name":"Opus","settings":[{"id":"fast","kind":"toggle"},{"id":"thinking","kind":"toggle"}]}]
        },"errors":{"devin":"Sign in on the host"}}), vec![Kind::Codex,Kind::Claude,Kind::Devin]).unwrap();
        assert_eq!(catalog.models[&Kind::Codex].len(), 1);
        let model = &catalog.models[&Kind::Codex][0];
        assert_eq!(model.id, "codex:gpt-test");
        assert!(model.default);
        assert_eq!(model.efforts, ["low", "high"]);
        assert_eq!(model.default_effort.as_deref(), Some("high"));
        assert_eq!(model.tiers, [("fast".into(), "Fast".into())]);
        assert_eq!(model.controls[0].id, "context");
        assert_eq!(model.controls[0].current, "1m");
        assert!(catalog.models[&Kind::Claude][0].fast);
        assert!(catalog.models[&Kind::Claude][0].thinking);
        assert_eq!(catalog.errors[&Kind::Devin], "Sign in on the host");
        assert!(!catalog.models.contains_key(&Kind::Cursor));
    }
    #[test]
    fn acp_catalogs_accept_grouped_options_and_legacy_models() {
        let rows = acp_models(&json!({"configOptions":[
            {"id":"model","category":"model","currentValue":"a","options":[{"group":"Anthropic","options":[{"value":"a","name":"A"},{"value":"b","name":"B"}]}]},
            {"id":"thought_level","currentValue":"high","options":[{"value":"low"},{"value":"high"}]}
        ]}));
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].name, "A");
        assert!(rows[0].default);
        assert_eq!(rows[0].efforts, vec!["low", "high"]);
        let rows = acp_models(
            &json!({"models":{"currentModelId":"x","availableModels":[{"modelId":"x","name":"X"},{"modelId":"x","name":"Duplicate"}]}}),
        );
        assert_eq!(rows.len(), 1);
        assert!(rows[0].default);
    }
    #[test]
    fn pi_catalog_keeps_the_upstream_provider_in_model_ids() {
        let rows = pi_models(
            Kind::Omp,
            &json!({"models":[{"provider":"openai","id":"same","name":"A","reasoning":true},{"provider":"anthropic","id":"same","name":"B"}]}),
        );
        assert_eq!(rows[0].id, "openai/same");
        assert_eq!(rows[1].id, "anthropic/same");
        assert!(rows[0].efforts.contains(&"xhigh".into()));
        assert!(rows[1].efforts.is_empty());
        assert!(rows.iter().all(|m| m.fast));
    }
    #[test]
    fn parameterized_cursor_catalog_keeps_thinking_and_context_controls() {
        let rows = acp_models(
            &json!({"models":[{"value":"opus","name":"Opus","configOptions":[
                {"id":"thinking","category":"thought_level","name":"Thinking","currentValue":"false","options":[{"value":"false","name":"Off"},{"value":"true","name":"On"}]},
                {"id":"context","name":"Context window","currentValue":"300k","options":[{"value":"300k","name":"300K"},{"value":"1m","name":"1M"}]}
            ]}]}),
        );
        assert!(rows[0].efforts.is_empty());
        assert_eq!(rows[0].controls.len(), 2);
        assert_eq!(rows[0].controls[0].current, "false");
        assert_eq!(rows[0].controls[1].choices[1], ("1m".into(), "1M".into()));
    }
    #[test]
    fn antigravity_narrows_per_model_efforts_from_available_models() {
        let payload = json!({
            "models": {
                "currentModelId": "gemini-4-neon-high",
                "availableModels": [
                    {"modelId":"gemini-4-neon-high","name":"Gemini 4 Neon (High)"},
                    {"modelId":"gemini-4-neon-xhigh","name":"Gemini 4 Neon (XHigh)"},
                    {"modelId":"gemini-4-neon-medium","name":"Gemini 4 Neon (Medium)"},
                    {"modelId":"gemini-4-neon-low","name":"Gemini 4 Neon (Low)"},
                    {"modelId":"gemini-4-carbon-medium","name":"Gemini 4 Carbon (Medium)"},
                    {"modelId":"gemini-4-carbon-high","name":"Gemini 4 Carbon (High)"},
                    {"modelId":"gemini-4-carbon-low","name":"Gemini 4 Carbon (Low)"},
                    {"modelId":"gemini-pro-orchestrator-neon","name":"Orchestrator (Neon)"},
                    {"modelId":"gemini-3.8-flash-high","name":"Gemini 3.8 Flash (High)"},
                    {"modelId":"gemini-3.8-flash-medium","name":"Gemini 3.8 Flash (Medium)"},
                    {"modelId":"gemini-3.8-flash-low","name":"Gemini 3.8 Flash (Low)"},
                    {"modelId":"claude-opus-5-5-low","name":"Claude Opus 5.5 (Low)"},
                    {"modelId":"claude-opus-5-5-medium","name":"Claude Opus 5.5 (Medium)"},
                    {"modelId":"claude-opus-5-5-high","name":"Claude Opus 5.5 (High)"},
                    {"modelId":"claude-sonnet-5-5-low","name":"Claude Sonnet 5.5 (Low)"},
                    {"modelId":"claude-sonnet-5-5-medium","name":"Claude Sonnet 5.5 (Medium)"},
                    {"modelId":"claude-sonnet-5-5-high","name":"Claude Sonnet 5.5 (High)"},
                    {"modelId":"gpt-oss-120b-medium","name":"GPT-OSS 120B (Medium)"}
                ]
            },
            "configOptions": [
                {"id":"model","category":"model","currentValue":"gemini-4-neon","options":[
                    {"value":"gemini-4-neon","name":"Gemini 4 Neon"},
                    {"value":"gemini-4-carbon","name":"Gemini 4 Carbon"},
                    {"value":"gemini-pro-orchestrator-neon","name":"Orchestrator (Neon)"},
                    {"value":"gemini-3.8-flash","name":"Gemini 3.8 Flash"},
                    {"value":"claude-opus-5-5","name":"Claude Opus 5.5"},
                    {"value":"claude-sonnet-5-5","name":"Claude Sonnet 5.5"},
                    {"value":"gpt-oss-120b-medium","name":"GPT-OSS 120B (Medium)"}
                ]},
                {"id":"thought_level","category":"thought_level","type":"select","currentValue":"xhigh","options":[
                    {"value":"low","name":"Low"},
                    {"value":"medium","name":"Medium"},
                    {"value":"high","name":"High"},
                    {"value":"xhigh","name":"Extra"}
                ]}
            ]
        });
        let mut rows = acp_models(&payload);
        narrow_antigravity_efforts(&mut rows, &payload);
        assert_eq!(rows[0].efforts, vec!["low", "medium", "high", "xhigh"]);
        assert_eq!(rows[0].default_effort.as_deref(), Some("xhigh"));
        assert_eq!(rows[1].efforts, vec!["low", "medium", "high"]);
        assert_eq!(rows[1].default_effort.as_deref(), Some("high"));
        assert!(rows[2].efforts.is_empty());
        assert_eq!(rows[2].default_effort, None);
        assert_eq!(rows[3].efforts, vec!["low", "medium", "high"]);
        assert_eq!(rows[3].default_effort.as_deref(), Some("high"));
        assert_eq!(rows[4].id, "claude-opus-5-5");
        assert_eq!(rows[4].efforts, vec!["low", "medium", "high"]);
        assert_eq!(rows[4].default_effort.as_deref(), Some("high"));
        assert_eq!(rows[5].id, "claude-sonnet-5-5");
        assert_eq!(rows[5].efforts, vec!["low", "medium", "high"]);
        assert_eq!(rows[5].default_effort.as_deref(), Some("high"));
        assert_eq!(rows[6].id, "gpt-oss-120b-medium");
        assert!(rows[6].efforts.is_empty());
        assert_eq!(rows[6].default_effort, None);

        // Even when session/new opens on an effort-less Orchestrator (so
        // configOptions omits thought_level), Neon and Carbon still get their levels.
        let mut orchestrator_payload = payload.clone();
        orchestrator_payload["configOptions"] = json!([
            {"id":"model","category":"model","currentValue":"gemini-pro-orchestrator-neon","options":[
                {"value":"gemini-4-neon","name":"Gemini 4 Neon"},
                {"value":"gemini-4-carbon","name":"Gemini 4 Carbon"},
                {"value":"gemini-pro-orchestrator-neon","name":"Orchestrator (Neon)"}
            ]}
        ]);
        let mut rows = acp_models(&orchestrator_payload);
        narrow_antigravity_efforts(&mut rows, &orchestrator_payload);
        assert_eq!(rows[0].efforts, vec!["low", "medium", "high", "xhigh"]);
        assert_eq!(rows[0].default_effort.as_deref(), Some("high"));
        assert_eq!(rows[1].efforts, vec!["low", "medium", "high"]);
        assert_eq!(rows[1].default_effort.as_deref(), Some("medium"));
        assert!(rows[2].efforts.is_empty());
        assert_eq!(rows[2].default_effort, None);

        // A distinct base model whose id happens to end with an effort word
        // (e.g. `gemini-5-pro-max`) must not be misread as an effort suffix of
        // `gemini-5-pro`.
        let collision_payload = json!({
            "models": {
                "availableModels": [
                    {"modelId":"gemini-5-pro-low","name":"Gemini 5 Pro (Low)"},
                    {"modelId":"gemini-5-pro-high","name":"Gemini 5 Pro (High)"},
                    {"modelId":"gemini-5-pro-max","name":"Gemini 5 Pro Max"}
                ]
            },
            "configOptions": [
                {"id":"model","category":"model","currentValue":"gemini-5-pro","options":[
                    {"value":"gemini-5-pro","name":"Gemini 5 Pro"},
                    {"value":"gemini-5-pro-max","name":"Gemini 5 Pro Max"}
                ]}
            ]
        });
        let mut rows = acp_models(&collision_payload);
        narrow_antigravity_efforts(&mut rows, &collision_payload);
        assert_eq!(rows[0].efforts, vec!["low", "high"]);
        assert!(rows[1].efforts.is_empty());
    }

    #[test]
    fn a_saved_effort_runs_at_a_level_the_model_offers() {
        let with = |efforts: &[&str]| Model {
            efforts: efforts.iter().map(|e| (*e).to_owned()).collect(),
            ..model("m", "M")
        };
        let neon = with(&["low", "medium", "high", "xhigh"]);
        let carbon = with(&["low", "medium", "high"]);
        let orchestrator = with(&[]);
        assert_eq!(
            model_effort(Kind::Antigravity, "xhigh", &neon),
            Some("xhigh")
        );
        assert_eq!(
            model_effort(Kind::Antigravity, "xhigh", &carbon),
            Some("high")
        );
        assert_eq!(
            model_effort(Kind::Antigravity, "xhigh", &orchestrator),
            None
        );
        assert_eq!(model_effort(Kind::Hermes, "xhigh", &carbon), None);
        assert_eq!(model_effort(Kind::Hermes, "high", &carbon), Some("high"));

        let settings: std::collections::HashMap<String, String> =
            [("thought_level".into(), "low".into())].into();
        assert_eq!(saved_effort(&settings), Some("low"));
        let settings: std::collections::HashMap<String, String> =
            [("variant".into(), "max".into())].into();
        assert_eq!(saved_effort(&settings), Some("max"));
        assert!(is_effort_key(" ReasoningEffort "));
        assert!(!is_effort_key("variant"));
    }

    #[test]
    fn saved_catalog_migration_drops_legacy_antigravity_entries_only() {
        let legacy = SavedCatalogs {
            version: SAVED_CATALOG_VERSION - 1,
            local: vec![
                SavedLocal {
                    provider: "antigravity".into(),
                    account: crate::accounts::Profile::default(),
                    models: vec![model("gemini-4-carbon", "Carbon")],
                },
                SavedLocal {
                    provider: "codex".into(),
                    account: crate::accounts::Profile::default(),
                    models: vec![model("gpt-5", "GPT-5")],
                },
            ],
            remote: vec![
                SavedRemote {
                    project: "remote://host/work".into(),
                    providers: vec!["antigravity".into(), "codex".into()],
                    models: [
                        (
                            "antigravity".into(),
                            vec![model("gemini-4-carbon", "Carbon")],
                        ),
                        ("codex".into(), vec![model("gpt-5", "GPT-5")]),
                    ]
                    .into(),
                },
                SavedRemote {
                    project: "remote://host/other".into(),
                    providers: vec!["codex".into()],
                    models: [("codex".into(), vec![model("gpt-5", "GPT-5")])].into(),
                },
            ],
        };
        let migrated = migrate_saved_catalogs(legacy);
        assert_eq!(migrated.local.len(), 1);
        assert_eq!(migrated.local[0].provider, "codex");
        // A host catalog with Antigravity goes whole, so the picker fetches it
        // again instead of listing an Antigravity tab without models.
        assert_eq!(migrated.remote.len(), 1);
        assert_eq!(migrated.remote[0].project, "remote://host/other");

        let current = SavedCatalogs {
            version: SAVED_CATALOG_VERSION,
            local: vec![SavedLocal {
                provider: "antigravity".into(),
                account: crate::accounts::Profile::default(),
                models: vec![model("gemini-4-carbon", "Carbon")],
            }],
            remote: vec![SavedRemote {
                project: "remote://host/work".into(),
                providers: vec!["antigravity".into()],
                models: [(
                    "antigravity".into(),
                    vec![model("gemini-4-carbon", "Carbon")],
                )]
                .into(),
            }],
        };
        let kept = migrate_saved_catalogs(current);
        assert_eq!(kept.local.len(), 1);
        assert!(kept.remote[0].models.contains_key("antigravity"));
    }

    #[test]
    fn negative_cache_suppresses_repeated_failures_and_empty_catalogs_until_ttl_refresh_or_invalidation()
    {
        let store = Mutex::new(CatalogCache::default());
        let account = crate::accounts::Profile {
            id: "neg-account-a".into(),
            root: None,
        };
        let other_account = crate::accounts::Profile {
            id: "neg-account-b".into(),
            root: None,
        };
        let t0 = Instant::now();
        let mut probes = 0;

        // 1. Failed discovery is negatively cached for NEGATIVE_CACHE_TTL.
        let err = models_for_with(
            &store,
            Kind::Devin,
            &account,
            || t0,
            NEGATIVE_CACHE_TTL,
            || {
                probes += 1;
                Err("Devin not authenticated".into())
            },
            || {},
        )
        .unwrap_err();
        assert_eq!(err, "Devin not authenticated");
        assert_eq!(probes, 1);

        // Within TTL, models_for returns the cached error without re-probing.
        let cached_err = models_for_with(
            &store,
            Kind::Devin,
            &account,
            || t0 + Duration::from_secs(30),
            NEGATIVE_CACHE_TTL,
            || {
                probes += 1;
                Ok(vec![model("swe-1", "SWE-1")])
            },
            || {},
        )
        .unwrap_err();
        assert_eq!(cached_err, "Devin not authenticated");
        assert_eq!(probes, 1);

        // Another account or provider is not affected by account A's negative entry.
        let other_rows = models_for_with(
            &store,
            Kind::Devin,
            &other_account,
            || t0 + Duration::from_secs(30),
            NEGATIVE_CACHE_TTL,
            || {
                probes += 1;
                Ok(vec![model("swe-other", "SWE Other")])
            },
            || {},
        )
        .unwrap();
        assert_eq!(other_rows[0].id, "swe-other");
        assert_eq!(probes, 2);

        // 2. Empty model list is converted into an error and negatively cached too.
        let empty_err = models_for_with(
            &store,
            Kind::Grok,
            &account,
            || t0,
            NEGATIVE_CACHE_TTL,
            || {
                probes += 1;
                Ok(Vec::new())
            },
            || {},
        )
        .unwrap_err();
        assert!(empty_err.contains("empty model catalog"), "{empty_err}");
        assert_eq!(probes, 3);
        let empty_cached = models_for_with(
            &store,
            Kind::Grok,
            &account,
            || t0 + Duration::from_secs(30),
            NEGATIVE_CACHE_TTL,
            || {
                probes += 1;
                Ok(vec![model("grok-code", "Grok Code")])
            },
            || {},
        )
        .unwrap_err();
        assert_eq!(empty_cached, empty_err);
        assert_eq!(probes, 3);

        // 3. Explicit refresh bypasses the negative cache immediately and clears it on success.
        let mut persisted = 0;
        let refreshed = refresh_models_for_with(
            &store,
            Kind::Devin,
            &account,
            || t0 + Duration::from_secs(35),
            || {
                probes += 1;
                Ok(vec![model("swe-2", "SWE-2")])
            },
            || persisted += 1,
        )
        .unwrap();
        assert_eq!(refreshed[0].id, "swe-2");
        assert_eq!(probes, 4);
        assert_eq!(persisted, 1);

        // Positive cache now serves subsequent models_for calls, even if a later explicit refresh fails.
        let failed_refresh = refresh_models_for_with(
            &store,
            Kind::Devin,
            &account,
            || t0 + Duration::from_secs(40),
            || {
                probes += 1;
                Err("transient failure".into())
            },
            || persisted += 1,
        )
        .unwrap_err();
        assert_eq!(failed_refresh, "transient failure");
        assert_eq!(probes, 5);
        assert_eq!(persisted, 1);
        let kept = models_for_with(
            &store,
            Kind::Devin,
            &account,
            || t0 + Duration::from_secs(45),
            NEGATIVE_CACHE_TTL,
            || {
                probes += 1;
                Err("must not re-probe when positive cache exists".into())
            },
            || {},
        )
        .unwrap();
        assert_eq!(kept[0].id, "swe-2");
        assert_eq!(probes, 5);

        // 4. After TTL expiry, Grok's negative entry expires and re-probes.
        let grok_after_ttl = models_for_with(
            &store,
            Kind::Grok,
            &account,
            || t0 + NEGATIVE_CACHE_TTL,
            NEGATIVE_CACHE_TTL,
            || {
                probes += 1;
                Ok(vec![model("grok-code", "Grok Code")])
            },
            || {},
        )
        .unwrap();
        assert_eq!(grok_after_ttl[0].id, "grok-code");
        assert_eq!(probes, 6);

        // 5. invalidate / invalidate_all clear negative cache immediately, and an
        // invalidation while a failing probe is in flight prevents stale failure caching.
        let _ = models_for_with(
            &store,
            Kind::Fx,
            &account,
            || t0,
            NEGATIVE_CACHE_TTL,
            || {
                probes += 1;
                Err("fx login required".into())
            },
            || {},
        );
        assert_eq!(probes, 7);
        invalidate_in(&store, Kind::Fx, &account);
        let fx_ok = models_for_with(
            &store,
            Kind::Fx,
            &account,
            || t0 + Duration::from_secs(1),
            NEGATIVE_CACHE_TTL,
            || {
                probes += 1;
                Ok(vec![model("fx-1", "FX 1")])
            },
            || {},
        )
        .unwrap();
        assert_eq!(fx_ok[0].id, "fx-1");
        assert_eq!(probes, 8);

        let _ = models_for_with(
            &store,
            Kind::Dsh,
            &account,
            || t0,
            NEGATIVE_CACHE_TTL,
            || {
                probes += 1;
                // Simulate invalidate_all racing while the failing probe is in flight.
                invalidate_all_in(&store, Kind::Dsh);
                Err("stale pre-update failure".into())
            },
            || {},
        );
        assert_eq!(probes, 9);
        // Because generation changed mid-flight, the stale failure must NOT be cached.
        let dsh_ok = models_for_with(
            &store,
            Kind::Dsh,
            &account,
            || t0 + Duration::from_secs(1),
            NEGATIVE_CACHE_TTL,
            || {
                probes += 1;
                Ok(vec![model("dsh-1", "DSH 1")])
            },
            || {},
        )
        .unwrap();
        assert_eq!(dsh_ok[0].id, "dsh-1");
        assert_eq!(probes, 10);
    }
}
