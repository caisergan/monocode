//! Antigravity account profiles (Google Cloud ADC & Gemini API Key) and
//! official ACP-based OAuth flows for the default account.
//!
//! ToS guardrails:
//! - Never read, copy, decode, modify, or delete `agy`'s own OS keyring entry
//!   or `~/.gemini/antigravity-cli/` auth tokens.
//! - Never call Google's private CCPA endpoints directly.
//! - Store Gemini API keys exclusively in MonoCode's own OS keyring service
//!   (`com.monocode.antigravity-api-key`), never in `profile.json`, `Book`,
//!   SQLite, or logs.

use super::Profile;
use crate::{
    process,
    provider::{self, Kind},
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fmt,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex, OnceLock,
    },
    thread,
    time::{Duration, Instant},
};

const PROFILE_FILE: &str = "profile.json";
const KEYRING_SERVICE: &str = "com.monocode.antigravity-api-key";
const DEFAULT_PROFILE_ERROR: &str =
    "The default Antigravity account uses your active Google sign-in.";
const ACP_EOF_SENTINEL: &str = "__monocode_antigravity_acp_eof__";

/// Google OAuth account type for Antigravity's default ACP sign-in flow.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum AntigravityOAuthKind {
    #[default]
    Personal,
    Business,
}

impl AntigravityOAuthKind {
    pub fn acp_method_id(self) -> &'static str {
        match self {
            Self::Personal => "oauth-personal",
            Self::Business => "oauth-business",
        }
    }
}

/// Non-secret metadata persisted in `<profile_dir>/profile.json`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum AntigravityProfileConfig {
    Adc {
        credentials_path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        quota_project: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        location: Option<String>,
    },
    GeminiApiKey {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        base_url: Option<String>,
    },
}

/// Input submitted when creating or updating an isolated Antigravity profile.
#[derive(Clone, PartialEq, Eq)]
pub enum AntigravityProfileInput {
    Adc {
        credentials_path: String,
        quota_project: Option<String>,
        location: Option<String>,
    },
    GeminiApiKey {
        api_key: String,
        base_url: Option<String>,
    },
}

impl fmt::Debug for AntigravityProfileInput {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Adc {
                credentials_path,
                quota_project,
                location,
            } => f
                .debug_struct("Adc")
                .field("credentials_path", credentials_path)
                .field("quota_project", quota_project)
                .field("location", location)
                .finish(),
            Self::GeminiApiKey { base_url, .. } => f
                .debug_struct("GeminiApiKey")
                .field("api_key", &"<redacted>")
                .field("base_url", base_url)
                .finish(),
        }
    }
}

/// Official ACP OAuth operations supported for the default Antigravity account.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AntigravityAcpAuthAction {
    SignIn(AntigravityOAuthKind),
    SignOut,
    SwitchAccount(AntigravityOAuthKind),
}

fn keyring_account(dir: &Path) -> String {
    format!("profile:{}", dir.display())
}

static USE_MEMORY_SECRET_STORE: AtomicBool = AtomicBool::new(cfg!(test));

/// Switch Antigravity API-key secret storage to an in-memory map for tests in
/// downstream crates (e.g. `monocode-gpui`), preventing real OS keyring writes.
#[doc(hidden)]
pub fn use_memory_secret_store_for_tests() {
    USE_MEMORY_SECRET_STORE.store(true, Ordering::Relaxed);
}

fn memory_secrets() -> &'static Mutex<HashMap<String, String>> {
    static SECRETS: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    SECRETS.get_or_init(Default::default)
}

fn set_secret(account: &str, secret: &str) -> Result<(), String> {
    if USE_MEMORY_SECRET_STORE.load(Ordering::Relaxed) {
        memory_secrets()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(format!("{KEYRING_SERVICE}:{account}"), secret.to_owned());
        return Ok(());
    }
    let entry = keyring::Entry::new(KEYRING_SERVICE, account)
        .map_err(|e| format!("Could not access system keyring: {e}"))?;
    entry
        .set_password(secret)
        .map_err(|e| format!("Could not save Gemini API key in system keyring: {e}"))
}

fn get_secret(account: &str) -> Result<Option<String>, String> {
    if USE_MEMORY_SECRET_STORE.load(Ordering::Relaxed) {
        return Ok(memory_secrets()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&format!("{KEYRING_SERVICE}:{account}"))
            .cloned());
    }
    let entry = keyring::Entry::new(KEYRING_SERVICE, account)
        .map_err(|e| format!("Could not access system keyring: {e}"))?;
    match entry.get_password() {
        Ok(secret) => Ok(Some(secret)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!(
            "Could not read Gemini API key from system keyring: {e}"
        )),
    }
}

fn delete_secret(account: &str) -> Result<(), String> {
    if USE_MEMORY_SECRET_STORE.load(Ordering::Relaxed) {
        memory_secrets()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&format!("{KEYRING_SERVICE}:{account}"));
        return Ok(());
    }
    let entry = keyring::Entry::new(KEYRING_SERVICE, account)
        .map_err(|e| format!("Could not access system keyring: {e}"))?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!(
            "Could not remove Gemini API key from system keyring: {e}"
        )),
    }
}

fn trim_optional(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn expand_credentials_path(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Google Cloud ADC credentials path is required.".into());
    }
    if trimmed == "~" {
        return super::home()
            .ok_or_else(|| "Could not find home directory to expand credentials path.".into());
    }
    let rest = trimmed.strip_prefix("~/").or_else(|| {
        if cfg!(windows) {
            trimmed.strip_prefix("~\\")
        } else {
            None
        }
    });
    if let Some(rest) = rest {
        let home = super::home().ok_or_else(|| {
            "Could not find home directory to expand credentials path.".to_string()
        })?;
        return Ok(home.join(rest));
    }
    Ok(PathBuf::from(trimmed))
}

fn validate_adc_file(path: &Path) -> Result<(), String> {
    let metadata = std::fs::metadata(path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            "Google Cloud ADC credentials file does not exist.".to_string()
        } else {
            format!("Could not access Google Cloud ADC credentials file: {e}")
        }
    })?;
    if !metadata.is_file() {
        return Err("Google Cloud ADC credentials path must point to a regular file.".into());
    }
    let raw = std::fs::read_to_string(path)
        .map_err(|e| format!("Could not read Google Cloud ADC credentials file: {e}"))?;
    let parsed: Value = serde_json::from_str(&raw)
        .map_err(|_| "Google Cloud ADC credentials file must be valid JSON.".to_string())?;
    if !parsed.is_object() {
        return Err("Google Cloud ADC credentials file must contain a JSON object.".into());
    }
    Ok(())
}

fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir)
        .map_err(|e| format!("Could not create the account directory: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn write_private_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "Invalid Antigravity profile path".to_string())?;
    let temp = parent.join(format!(".profile-{}.json.tmp", uuid::Uuid::new_v4()));
    let write_result = (|| -> std::io::Result<()> {
        #[cfg(unix)]
        let mut file = {
            use std::os::unix::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&temp)?
        };
        #[cfg(not(unix))]
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(0o600))?;
        }
        Ok(())
    })();
    if let Err(error) = write_result {
        let _ = std::fs::remove_file(&temp);
        return Err(format!("Could not save Antigravity profile: {error}"));
    }
    if let Err(error) = std::fs::rename(&temp, path) {
        let _ = std::fs::remove_file(&temp);
        return Err(format!("Could not save Antigravity profile: {error}"));
    }
    Ok(())
}

fn validate_gemini_base_url(base_url: Option<&str>) -> Result<Option<String>, String> {
    let base_url = trim_optional(base_url);
    if let Some(ref raw_url) = base_url {
        let parsed = url::Url::parse(raw_url).map_err(|_| {
            "Gemini API base URL must be a valid http:// or https:// URL.".to_string()
        })?;
        if !matches!(parsed.scheme(), "http" | "https")
            || parsed.host_str().is_none_or(|host| host.is_empty())
        {
            return Err(
                "Gemini API base URL must use http:// or https:// and include a host.".into(),
            );
        }
    }
    Ok(base_url)
}

/// Update only the optional `base_url` on an existing `GeminiApiKey` profile
/// without replacing its stored keyring secret. Fails closed if no API key exists.
pub fn update_gemini_base_url(
    profile: &Profile,
    base_url: Option<String>,
) -> Result<AntigravityProfileConfig, String> {
    if profile.id == super::DEFAULT {
        return Err(DEFAULT_PROFILE_ERROR.into());
    }
    let dir = profile
        .directory(Kind::Antigravity)?
        .ok_or_else(|| DEFAULT_PROFILE_ERROR.to_string())?;
    if load_api_key(profile)?.is_none() {
        return Err("Gemini API key is required.".into());
    }
    let base_url = validate_gemini_base_url(base_url.as_deref())?;
    let config = AntigravityProfileConfig::GeminiApiKey { base_url };
    let serialized = serde_json::to_vec_pretty(&config)
        .map_err(|e| format!("Could not encode Antigravity profile: {e}"))?;
    ensure_private_dir(&dir)?;
    write_private_file(&dir.join(PROFILE_FILE), &serialized)?;
    invalidate_tier(profile);
    Ok(config)
}

/// Persist an isolated Antigravity profile (`Google Cloud ADC` or `Gemini API Key`).
/// API keys are written exclusively to MonoCode's OS keyring service and never to disk.
pub fn save_profile(
    profile: &Profile,
    input: &AntigravityProfileInput,
) -> Result<AntigravityProfileConfig, String> {
    if profile.id == super::DEFAULT {
        return Err(DEFAULT_PROFILE_ERROR.into());
    }
    let dir = profile
        .directory(Kind::Antigravity)?
        .ok_or_else(|| DEFAULT_PROFILE_ERROR.to_string())?;

    match input {
        AntigravityProfileInput::Adc {
            credentials_path,
            quota_project,
            location,
        } => {
            let expanded = expand_credentials_path(credentials_path)?;
            validate_adc_file(&expanded)?;
            let config = AntigravityProfileConfig::Adc {
                credentials_path: expanded.to_string_lossy().into_owned(),
                quota_project: trim_optional(quota_project.as_deref()),
                location: trim_optional(location.as_deref()),
            };
            let serialized = serde_json::to_vec_pretty(&config)
                .map_err(|e| format!("Could not encode Antigravity profile: {e}"))?;
            ensure_private_dir(&dir)?;
            write_private_file(&dir.join(PROFILE_FILE), &serialized)?;
            delete_profile_secret(&dir)?;
            invalidate_tier(profile);
            Ok(config)
        }
        AntigravityProfileInput::GeminiApiKey { api_key, base_url } => {
            let api_key = api_key.trim();
            if api_key.is_empty() {
                return Err("Gemini API key is required.".into());
            }
            let base_url = validate_gemini_base_url(base_url.as_deref())?;
            let config = AntigravityProfileConfig::GeminiApiKey { base_url };
            let serialized = serde_json::to_vec_pretty(&config)
                .map_err(|e| format!("Could not encode Antigravity profile: {e}"))?;
            ensure_private_dir(&dir)?;
            set_secret(&keyring_account(&dir), api_key)?;
            write_private_file(&dir.join(PROFILE_FILE), &serialized)?;
            invalidate_tier(profile);
            Ok(config)
        }
    }
}

/// Load non-secret metadata for an isolated Antigravity profile.
/// Returns `Ok(None)` for the default account or when `profile.json` does not exist yet.
pub fn load_profile(profile: &Profile) -> Result<Option<AntigravityProfileConfig>, String> {
    if profile.id == super::DEFAULT {
        return Ok(None);
    }
    let Some(dir) = profile.directory(Kind::Antigravity)? else {
        return Ok(None);
    };
    let path = dir.join(PROFILE_FILE);
    let raw = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("Could not read Antigravity profile: {e}")),
    };
    serde_json::from_str::<AntigravityProfileConfig>(&raw)
        .map(Some)
        .map_err(|e| format!("Invalid Antigravity profile configuration: {e}"))
}

/// Load a Gemini API key stored for an isolated Antigravity profile from MonoCode's keyring.
pub fn load_api_key(profile: &Profile) -> Result<Option<String>, String> {
    if profile.id == super::DEFAULT {
        return Ok(None);
    }
    let Some(dir) = profile.directory(Kind::Antigravity)? else {
        return Ok(None);
    };
    Ok(get_secret(&keyring_account(&dir))?
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty()))
}

/// Remove any Gemini API key stored in MonoCode's keyring for `<dir>`.
pub fn delete_profile_secret(dir: &Path) -> Result<(), String> {
    delete_secret(&keyring_account(dir))
}

/// Read only the non-secret `"quota_project_id"` string field from a GCP ADC JSON file.
pub fn adc_quota_project_from_file(path: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(path).ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    value
        .as_object()?
        .get("quota_project_id")?
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn resolve_gcloud() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("MONOCODE_GCLOUD_BINARY").filter(|s| !s.is_empty()) {
        return Some(PathBuf::from(path));
    }
    if let Some(path) = crate::scm::shell::resolve_gui_binary("gcloud") {
        return Some(path);
    }
    let mut candidates = Vec::new();
    if let Some(home) = super::home() {
        candidates.push(home.join("google-cloud-sdk/bin/gcloud"));
    }
    candidates.push(PathBuf::from(
        "/opt/homebrew/share/google-cloud-sdk/bin/gcloud",
    ));
    candidates.push(PathBuf::from(
        "/usr/local/share/google-cloud-sdk/bin/gcloud",
    ));
    candidates.into_iter().find(|path| is_executable_file(path))
}

/// Run an isolated `gcloud auth application-default login` inside `<dir>/gcloud`
/// and return the created `application_default_credentials.json` path.
pub fn authenticate_gcloud_adc(
    profile: &Profile,
    cancel: Arc<AtomicBool>,
) -> Result<PathBuf, String> {
    if profile.id == super::DEFAULT {
        return Err(DEFAULT_PROFILE_ERROR.into());
    }
    let dir = profile
        .directory(Kind::Antigravity)?
        .ok_or_else(|| DEFAULT_PROFILE_ERROR.to_string())?;
    if cancel.load(Ordering::Relaxed) {
        return Err("Sign-in cancelled".into());
    }
    let binary = resolve_gcloud().ok_or_else(|| {
        "Google Cloud CLI (`gcloud`) not found. Install Google Cloud SDK or select an existing ADC JSON file."
            .to_string()
    })?;
    if cancel.load(Ordering::Relaxed) {
        return Err("Sign-in cancelled".into());
    }
    ensure_private_dir(&dir)?;
    let gcloud_dir = dir.join("gcloud");
    ensure_private_dir(&gcloud_dir)?;

    let mut command = Command::new(binary);
    crate::scm::shell::apply_gui_env(&mut command);
    command
        .env("CLOUDSDK_CONFIG", &gcloud_dir)
        .args(["auth", "application-default", "login"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    if let Some(home) = super::home() {
        command.current_dir(home);
    }
    process::isolate(&mut command);

    let mut child = command
        .spawn()
        .map_err(|e| format!("Could not start Google Cloud ADC sign-in: {e}"))?;
    let _registration = process::register(child.id());
    let _account_process = super::track(child.id(), Kind::Antigravity, profile);
    let mut stderr = child.stderr.take().unwrap();
    let (tx, rx) = mpsc::sync_channel(1);
    let reader = thread::spawn(move || {
        let mut bytes = Vec::new();
        let mut buffer = [0; 4096];
        while let Ok(n) = stderr.read(&mut buffer) {
            if n == 0 {
                break;
            }
            bytes.extend_from_slice(&buffer[..n]);
            if bytes.len() > 65_536 {
                bytes.drain(..bytes.len() - 65_536);
            }
        }
        let _ = tx.send(String::from_utf8_lossy(&bytes).into_owned());
    });

    let deadline = Instant::now() + Duration::from_secs(600);
    let mut exited = false;
    let result = loop {
        if cancel.load(Ordering::Relaxed) {
            break Err("Sign-in cancelled".into());
        }
        if Instant::now() >= deadline {
            break Err("Google Cloud ADC sign-in timed out. Please try again.".into());
        }
        match child.try_wait() {
            Ok(Some(status)) if status.success() => {
                exited = true;
                break Ok(());
            }
            Ok(Some(_)) => {
                exited = true;
                let detail = rx.recv_timeout(Duration::from_secs(1)).unwrap_or_default();
                let message = super::login::safe_detail(&detail);
                break Err(if message.is_empty() {
                    "Google Cloud ADC sign-in exited unexpectedly".into()
                } else {
                    message
                });
            }
            Err(e) => break Err(format!("Could not complete Google Cloud ADC sign-in: {e}")),
            Ok(None) => thread::sleep(Duration::from_millis(50)),
        }
    };
    drop(rx);
    if !exited {
        process::terminate(&mut child);
        let _ = reader.join();
    }
    result?;

    let adc_path = gcloud_dir.join("application_default_credentials.json");
    validate_adc_file(&adc_path).map_err(|_| {
        "Google Cloud ADC sign-in finished, but application_default_credentials.json was not created."
            .to_string()
    })?;
    Ok(adc_path)
}

fn spawn_line_reader<R: BufRead + Send + 'static>(
    mut reader: R,
) -> (
    mpsc::Receiver<Result<String, String>>,
    thread::JoinHandle<()>,
) {
    let (tx, rx) = mpsc::sync_channel(64);
    let handle = thread::spawn(move || loop {
        let mut line = String::new();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {
                if tx.send(Ok(line)).is_err() {
                    break;
                }
            }
            Err(e) => {
                let _ = tx.send(Err(e.to_string()));
                break;
            }
        }
    });
    (rx, handle)
}

fn write_rpc(writer: &mut impl Write, value: Value) -> Result<(), String> {
    let mut frame = serde_json::to_vec(&value).map_err(|e| e.to_string())?;
    frame.push(b'\n');
    writer
        .write_all(&frame)
        .and_then(|_| writer.flush())
        .map_err(|e| format!("Could not communicate with Antigravity CLI: {e}"))
}

fn rpc_error_text(error: &Value) -> &str {
    let message = error["message"]
        .as_str()
        .or_else(|| error.as_str())
        .unwrap_or("");
    if message != "Internal error" {
        return message;
    }
    error["data"]["details"]
        .as_str()
        .or_else(|| error["data"].as_str())
        .map(str::trim)
        .filter(|details| !details.is_empty())
        .unwrap_or(message)
}

fn cancel_message(action: AntigravityAcpAuthAction) -> &'static str {
    match action {
        AntigravityAcpAuthAction::SignOut => "Sign-out cancelled",
        AntigravityAcpAuthAction::SignIn(_) | AntigravityAcpAuthAction::SwitchAccount(_) => {
            "Sign-in cancelled"
        }
    }
}

fn timeout_message(action: AntigravityAcpAuthAction) -> &'static str {
    match action {
        AntigravityAcpAuthAction::SignOut => "Antigravity sign-out timed out. Please try again.",
        AntigravityAcpAuthAction::SignIn(_) | AntigravityAcpAuthAction::SwitchAccount(_) => {
            "Antigravity sign-in timed out. Please try again."
        }
    }
}

fn unexpected_exit_message(action: AntigravityAcpAuthAction) -> &'static str {
    match action {
        AntigravityAcpAuthAction::SignOut => "Antigravity sign-out exited unexpectedly",
        AntigravityAcpAuthAction::SignIn(_) | AntigravityAcpAuthAction::SwitchAccount(_) => {
            "Antigravity sign-in exited unexpectedly"
        }
    }
}

fn fallback_failure_message(action: AntigravityAcpAuthAction) -> &'static str {
    match action {
        AntigravityAcpAuthAction::SignOut => "Antigravity sign-out failed.",
        AntigravityAcpAuthAction::SignIn(_) | AntigravityAcpAuthAction::SwitchAccount(_) => {
            "Antigravity sign-in failed."
        }
    }
}

enum RpcOutcome {
    Ok,
    Err { code: Option<i64>, message: String },
}

fn await_rpc_response(
    rx: &mpsc::Receiver<Result<String, String>>,
    expected_id: u64,
    cancel: &AtomicBool,
    deadline: Instant,
    action: AntigravityAcpAuthAction,
) -> Result<RpcOutcome, String> {
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(cancel_message(action).into());
        }
        let now = Instant::now();
        if now >= deadline {
            return Err(timeout_message(action).into());
        }
        let wait = deadline
            .saturating_duration_since(now)
            .min(Duration::from_millis(50));
        match rx.recv_timeout(wait) {
            Ok(Ok(line)) => {
                let trimmed = line.trim();
                if trimmed.is_empty() || !trimmed.starts_with('{') {
                    continue;
                }
                let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                if value.get("method").is_some() {
                    continue;
                }
                if value.get("id").and_then(Value::as_u64) != Some(expected_id) {
                    continue;
                }
                if let Some(error) = value.get("error").filter(|e| !e.is_null()) {
                    let code = error.get("code").and_then(Value::as_i64);
                    let message = super::login::safe_detail(rpc_error_text(error));
                    return Ok(RpcOutcome::Err { code, message });
                }
                return Ok(RpcOutcome::Ok);
            }
            Ok(Err(error)) => {
                return Err(format!("Could not read Antigravity CLI output: {error}"));
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                return Err(ACP_EOF_SENTINEL.into());
            }
        }
    }
}

fn format_rpc_error(message: String, action: AntigravityAcpAuthAction) -> String {
    if message.is_empty() {
        fallback_failure_message(action).into()
    } else {
        message
    }
}

/// Drive the official Antigravity ACP auth JSON-RPC handshake over a line channel,
/// checking cancellation and deadlines every 50 ms.
fn run_acp_auth_protocol_channel<W: Write>(
    action: AntigravityAcpAuthAction,
    rx: &mpsc::Receiver<Result<String, String>>,
    writer: &mut W,
    cancel: &AtomicBool,
    deadline: Instant,
) -> Result<(), String> {
    if cancel.load(Ordering::Relaxed) {
        return Err(cancel_message(action).into());
    }
    if Instant::now() >= deadline {
        return Err(timeout_message(action).into());
    }

    let mut next_id = 1u64;

    // 1. initialize
    let init_id = next_id;
    next_id += 1;
    write_rpc(
        writer,
        json!({
            "jsonrpc": "2.0",
            "id": init_id,
            "method": "initialize",
            "params": {
                "protocolVersion": 1,
                "clientInfo": {
                    "name": "monocode",
                    "version": env!("CARGO_PKG_VERSION"),
                },
                "clientCapabilities": {},
            }
        }),
    )?;
    let init_deadline = deadline.min(Instant::now() + Duration::from_secs(15));
    match await_rpc_response(rx, init_id, cancel, init_deadline, action)? {
        RpcOutcome::Ok => {}
        RpcOutcome::Err { message, .. } => {
            return Err(format_rpc_error(message, action));
        }
    }

    // 2. logout (with fallback to auth/logout on -32601 Method not found)
    if matches!(
        action,
        AntigravityAcpAuthAction::SignOut | AntigravityAcpAuthAction::SwitchAccount(_)
    ) {
        let logout_id = next_id;
        next_id += 1;
        write_rpc(
            writer,
            json!({
                "jsonrpc": "2.0",
                "id": logout_id,
                "method": "logout",
                "params": {},
            }),
        )?;
        let logout_deadline = deadline.min(Instant::now() + Duration::from_secs(30));
        match await_rpc_response(rx, logout_id, cancel, logout_deadline, action)? {
            RpcOutcome::Ok => {}
            RpcOutcome::Err {
                code: Some(-32601), ..
            } => {
                let fallback_id = next_id;
                next_id += 1;
                write_rpc(
                    writer,
                    json!({
                        "jsonrpc": "2.0",
                        "id": fallback_id,
                        "method": "auth/logout",
                        "params": {},
                    }),
                )?;
                let fallback_deadline = deadline.min(Instant::now() + Duration::from_secs(30));
                match await_rpc_response(rx, fallback_id, cancel, fallback_deadline, action)? {
                    RpcOutcome::Ok => {}
                    RpcOutcome::Err { message, .. } => {
                        return Err(format_rpc_error(message, action));
                    }
                }
            }
            RpcOutcome::Err { message, .. } => {
                return Err(format_rpc_error(message, action));
            }
        }
    }

    // 3. authenticate
    let oauth_kind = match action {
        AntigravityAcpAuthAction::SignIn(kind) | AntigravityAcpAuthAction::SwitchAccount(kind) => {
            Some(kind)
        }
        AntigravityAcpAuthAction::SignOut => None,
    };
    if let Some(kind) = oauth_kind {
        let auth_id = next_id;
        write_rpc(
            writer,
            json!({
                "jsonrpc": "2.0",
                "id": auth_id,
                "method": "authenticate",
                "params": {
                    "methodId": kind.acp_method_id(),
                },
            }),
        )?;
        match await_rpc_response(rx, auth_id, cancel, deadline, action)? {
            RpcOutcome::Ok => {}
            RpcOutcome::Err { message, .. } => {
                return Err(format_rpc_error(message, action));
            }
        }
    }

    Ok(())
}

/// Drive the official Antigravity ACP auth JSON-RPC handshake over generic `BufRead + Write`.
pub fn run_acp_auth_protocol<R, W>(
    action: AntigravityAcpAuthAction,
    reader: R,
    writer: &mut W,
    cancel: &AtomicBool,
    deadline: Instant,
) -> Result<(), String>
where
    R: BufRead + Send + 'static,
    W: Write,
{
    let (rx, _reader) = spawn_line_reader(reader);
    run_acp_auth_protocol_channel(action, &rx, writer, cancel, deadline).map_err(|e| {
        if e == ACP_EOF_SENTINEL {
            unexpected_exit_message(action).into()
        } else {
            e
        }
    })
}

/// Run an official ACP OAuth action (`SignIn`, `SignOut`, or `SwitchAccount`)
/// against `agy acp` for the default Antigravity account.
pub fn authenticate_default(
    action: AntigravityAcpAuthAction,
    cancel: Arc<AtomicBool>,
) -> Result<(), String> {
    if cancel.load(Ordering::Relaxed) {
        return Err(cancel_message(action).into());
    }
    let binary = provider::resolve(Kind::Antigravity)
        .ok_or_else(|| format!("{} CLI not installed", Kind::Antigravity.label()))?;
    if cancel.load(Ordering::Relaxed) {
        return Err(cancel_message(action).into());
    }
    invalidate_tier(&Profile::default());
    let mut command = Command::new(binary);
    crate::scm::shell::apply_gui_env(&mut command);
    Profile::default().apply(Kind::Antigravity, &mut command)?;
    command
        .arg("acp")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(home) = super::home() {
        command.current_dir(home);
    }
    process::isolate(&mut command);

    let mut child = command
        .spawn()
        .map_err(|e| format!("Could not start Antigravity sign-in: {e}"))?;
    let _registration = process::register(child.id());
    let _account_process = super::track(child.id(), Kind::Antigravity, &Profile::default());

    let mut stdin = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();

    let (stdout_rx, stdout_reader) = spawn_line_reader(BufReader::new(stdout));
    let stderr_tail = Arc::new(Mutex::new(Vec::<u8>::new()));
    let stderr_buf = stderr_tail.clone();
    let stderr_reader = thread::spawn(move || {
        let mut buffer = [0u8; 4096];
        while let Ok(n) = stderr.read(&mut buffer) {
            if n == 0 {
                break;
            }
            let mut tail = stderr_buf.lock().unwrap_or_else(|e| e.into_inner());
            tail.extend_from_slice(&buffer[..n]);
            if tail.len() > 65_536 {
                let excess = tail.len() - 65_536;
                tail.drain(..excess);
            }
        }
    });

    let timeout_secs = match action {
        AntigravityAcpAuthAction::SignOut => 30,
        AntigravityAcpAuthAction::SignIn(_) | AntigravityAcpAuthAction::SwitchAccount(_) => 600,
    };
    let deadline = Instant::now() + Duration::from_secs(timeout_secs);
    let result = run_acp_auth_protocol_channel(action, &stdout_rx, &mut stdin, &cancel, deadline);

    drop(stdin);
    let mut exited = false;
    if result.is_ok() {
        let grace = Instant::now() + Duration::from_millis(250);
        while Instant::now() < grace {
            if matches!(child.try_wait(), Ok(Some(_))) {
                exited = true;
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
    }
    drop(stdout_rx);
    if !exited {
        process::terminate(&mut child);
        let _ = stdout_reader.join();
        let _ = stderr_reader.join();
    }
    invalidate_tier(&Profile::default());

    result.map_err(|error| {
        if error == ACP_EOF_SENTINEL {
            let detail =
                String::from_utf8_lossy(&stderr_tail.lock().unwrap_or_else(|e| e.into_inner()))
                    .into_owned();
            let message = super::login::safe_detail(&detail);
            if message.is_empty() {
                unexpected_exit_message(action).into()
            } else {
                message
            }
        } else {
            error
        }
    })
}

/// Stop running default Antigravity processes, sign out and sign into a new
/// Google account via official ACP OAuth, and invalidate the default model catalog.
pub fn switch_account(
    oauth_kind: AntigravityOAuthKind,
    cancel: Arc<AtomicBool>,
) -> Result<(), String> {
    if cancel.load(Ordering::Relaxed) {
        return Err("Sign-in cancelled".into());
    }
    let default = Profile::default();
    super::stop_processes(Kind::Antigravity, &default);
    let result = authenticate_default(AntigravityAcpAuthAction::SwitchAccount(oauth_kind), cancel);
    invalidate_tier(&default);
    crate::catalog::invalidate(Kind::Antigravity, &default);
    result
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct TierCacheKey {
    id: String,
    root: Option<PathBuf>,
}

impl TierCacheKey {
    fn from_profile(profile: &Profile) -> Self {
        if profile.id == super::DEFAULT {
            Self {
                id: super::DEFAULT.to_owned(),
                root: None,
            }
        } else {
            Self {
                id: profile.id.clone(),
                root: profile.root.clone(),
            }
        }
    }
}

#[derive(Default)]
struct TierCache {
    tiers: HashMap<TierCacheKey, String>,
    generations: HashMap<TierCacheKey, u64>,
}

fn tier_cache() -> &'static Mutex<TierCache> {
    static CACHE: OnceLock<Mutex<TierCache>> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

fn is_multiplier_token(word: &str) -> bool {
    let Some(digits) = word.strip_suffix('x') else {
        return false;
    };
    !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
}

fn humanize_tier_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let normalized = trimmed.to_ascii_lowercase().replace('_', "-");
    let known = match normalized.as_str() {
        "g1-ultra-tier" => Some("Google AI Ultra"),
        "g1-pro-tier" => Some("Google AI Pro"),
        "g1-plus-tier" => Some("Google AI Plus"),
        "free-tier" | "standard-tier" => Some("Free"),
        "legacy-tier" => Some("Legacy"),
        _ => None,
    };
    if let Some(known) = known {
        return Some(known.to_owned());
    }
    let stripped = normalized.strip_prefix("g1-").unwrap_or(&normalized);
    let stripped = stripped.strip_suffix("-tier").unwrap_or(stripped);
    let words: Vec<String> = stripped
        .split(|c: char| c == '-' || c.is_whitespace())
        .filter(|word| !word.is_empty())
        .map(|word| {
            if is_multiplier_token(word) {
                word.to_owned()
            } else if word == "ai" {
                "AI".to_owned()
            } else {
                let mut chars = word.chars();
                match chars.next() {
                    Some(first) => first.to_uppercase().chain(chars).collect(),
                    None => String::new(),
                }
            }
        })
        .collect();
    (!words.is_empty()).then(|| words.join(" "))
}

/// Extract a human-readable Antigravity subscription tier from an official
/// `agy acp` `session/new` response (either the `result` object or full JSON-RPC
/// envelope).
pub fn parse_acp_tier(value: &Value) -> Option<String> {
    let tier = value
        .get("_meta")
        .and_then(|meta| meta.get("antigravity"))
        .and_then(|ag| ag.get("tier"))
        .or_else(|| {
            value
                .get("result")
                .and_then(|result| result.get("_meta"))
                .and_then(|meta| meta.get("antigravity"))
                .and_then(|ag| ag.get("tier"))
        })?;
    if let Some(raw) = tier.as_str() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return None;
        }
        let lower = trimmed.to_ascii_lowercase().replace('_', "-");
        if !trimmed.contains(char::is_whitespace)
            && (lower.starts_with("g1-") || lower.ends_with("-tier"))
        {
            return humanize_tier_id(trimmed);
        }
        return Some(trimmed.to_owned());
    }
    let obj = tier.as_object()?;
    if let Some(name) = obj
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(name.to_owned());
    }
    obj.get("id")
        .and_then(Value::as_str)
        .and_then(humanize_tier_id)
}

fn supports_tier_cache(profile: &Profile) -> bool {
    profile.id == super::DEFAULT
        || matches!(
            load_profile(profile),
            Ok(Some(AntigravityProfileConfig::Adc { .. }))
        )
}

/// Read the current invalidation generation for `profile`'s cached Antigravity tier.
pub fn tier_generation(profile: &Profile) -> u64 {
    tier_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .generations
        .get(&TierCacheKey::from_profile(profile))
        .copied()
        .unwrap_or_default()
}

/// Cache an Antigravity account tier observed from an official `agy acp` session.
pub fn remember_tier(profile: &Profile, tier: &str) {
    let trimmed = tier.trim();
    if trimmed.is_empty() || !supports_tier_cache(profile) {
        return;
    }
    let mut cache = tier_cache().lock().unwrap_or_else(|e| e.into_inner());
    cache
        .tiers
        .insert(TierCacheKey::from_profile(profile), trimmed.to_owned());
}

/// Cache an Antigravity account tier only if `profile` has not been invalidated
/// since `generation` was captured.
pub fn remember_tier_if_current(profile: &Profile, generation: u64, tier: &str) {
    let trimmed = tier.trim();
    if trimmed.is_empty() || !supports_tier_cache(profile) {
        return;
    }
    let key = TierCacheKey::from_profile(profile);
    let mut cache = tier_cache().lock().unwrap_or_else(|e| e.into_inner());
    if cache.generations.get(&key).copied().unwrap_or_default() == generation {
        cache.tiers.insert(key, trimmed.to_owned());
    }
}

/// Read the last observed Antigravity account tier for `profile`, if cached.
pub fn cached_tier(profile: &Profile) -> Option<String> {
    tier_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .tiers
        .get(&TierCacheKey::from_profile(profile))
        .cloned()
}

/// Clear any cached Antigravity account tier for `profile`.
pub fn invalidate_tier(profile: &Profile) {
    let key = TierCacheKey::from_profile(profile);
    let mut cache = tier_cache().lock().unwrap_or_else(|e| e.into_inner());
    cache.tiers.remove(&key);
    *cache.generations.entry(key).or_default() += 1;
}

enum ProbeRpcResult {
    Result(Value),
    Error,
    ClosedOrTimeout,
}

fn await_probe_rpc(
    rx: &mpsc::Receiver<Result<String, String>>,
    expected_id: u64,
    deadline: Instant,
) -> ProbeRpcResult {
    loop {
        let now = Instant::now();
        if now >= deadline {
            return ProbeRpcResult::ClosedOrTimeout;
        }
        let wait = deadline
            .saturating_duration_since(now)
            .min(Duration::from_millis(50));
        match rx.recv_timeout(wait) {
            Ok(Ok(line)) => {
                let trimmed = line.trim();
                if trimmed.is_empty() || !trimmed.starts_with('{') {
                    continue;
                }
                let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                if value.get("method").is_some() {
                    continue;
                }
                if value.get("id").and_then(Value::as_u64) != Some(expected_id) {
                    continue;
                }
                if value.get("error").is_some_and(|e| !e.is_null()) {
                    return ProbeRpcResult::Error;
                }
                return ProbeRpcResult::Result(
                    value.get("result").cloned().unwrap_or(Value::Null),
                );
            }
            Ok(Err(_)) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                return ProbeRpcResult::ClosedOrTimeout;
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
    }
}

fn run_acp_tier_probe_protocol_channel<W: Write>(
    cwd: &Path,
    rx: &mpsc::Receiver<Result<String, String>>,
    writer: &mut W,
    deadline: Instant,
) -> Result<Option<String>, String> {
    if Instant::now() >= deadline {
        return Err("Antigravity ACP tier probe timed out.".into());
    }

    // 1. initialize
    write_rpc(
        writer,
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": 1,
                "clientInfo": {
                    "name": "monocode",
                    "version": env!("CARGO_PKG_VERSION"),
                },
                "clientCapabilities": {},
            }
        }),
    )?;
    match await_probe_rpc(rx, 1, deadline) {
        ProbeRpcResult::Result(_) => {}
        ProbeRpcResult::Error | ProbeRpcResult::ClosedOrTimeout => {
            return Err("Antigravity ACP tier probe initialize failed.".into());
        }
    }

    // 2. session/new
    write_rpc(
        writer,
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "session/new",
            "params": {
                "cwd": cwd.to_string_lossy(),
                "mcpServers": [],
            }
        }),
    )?;
    let session_result = match await_probe_rpc(rx, 2, deadline) {
        ProbeRpcResult::Result(result) => result,
        ProbeRpcResult::Error | ProbeRpcResult::ClosedOrTimeout => {
            return Err("Antigravity ACP tier probe session/new failed.".into());
        }
    };

    // 3. Extract tier
    let tier = parse_acp_tier(&session_result);

    // 4. Cleanly close the ephemeral session so no ghost session lingers
    if let Some(session_id) = session_result
        .get("sessionId")
        .or_else(|| session_result.get("session_id"))
        .or_else(|| session_result.get("id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
    {
        if write_rpc(
            writer,
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "session/close",
                "params": {
                    "sessionId": session_id,
                }
            }),
        )
        .is_ok()
        {
            let close_deadline = deadline.min(Instant::now() + Duration::from_secs(1));
            let _ = await_probe_rpc(rx, 3, close_deadline);
        }
    }

    Ok(tier)
}

/// Drive the official Antigravity ACP tier probe handshake (`initialize` ->
/// `session/new` -> `session/close`) over generic `BufRead + Write`.
pub fn run_acp_tier_probe_protocol<R, W>(
    cwd: &Path,
    reader: R,
    writer: &mut W,
    deadline: Instant,
) -> Result<Option<String>, String>
where
    R: BufRead + Send + 'static,
    W: Write,
{
    let (rx, _reader) = spawn_line_reader(reader);
    run_acp_tier_probe_protocol_channel(cwd, &rx, writer, deadline)
}

/// Fetch the Antigravity account tier for `profile`, returning the cached value
/// immediately when available or probing via official `agy acp` `session/new`.
pub fn fetch_tier(profile: &Profile) -> Option<String> {
    if !supports_tier_cache(profile) {
        return None;
    }
    if let Some(tier) = cached_tier(profile) {
        return Some(tier);
    }
    let binary = provider::resolve(Kind::Antigravity)?;
    let generation = tier_generation(profile);

    let cwd = super::home().unwrap_or_else(std::env::temp_dir);
    let mut command = Command::new(binary);
    crate::scm::shell::apply_gui_env(&mut command);
    profile.apply(Kind::Antigravity, &mut command).ok()?;
    command
        .arg("acp")
        .current_dir(&cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    process::isolate(&mut command);

    let mut child = command.spawn().ok()?;
    let _registration = process::register(child.id());
    let _account_process = super::track(child.id(), Kind::Antigravity, profile);

    let mut stdin = child.stdin.take()?;
    let stdout = child.stdout.take()?;
    let (stdout_rx, stdout_reader) = spawn_line_reader(BufReader::new(stdout));

    let deadline = Instant::now() + Duration::from_secs(12);
    let tier_result =
        run_acp_tier_probe_protocol_channel(&cwd, &stdout_rx, &mut stdin, deadline);
    let protocol_ok = tier_result.is_ok();
    let tier = tier_result.ok().flatten();

    drop(stdin);
    let mut exited = false;
    if protocol_ok {
        let grace = Instant::now() + Duration::from_millis(250);
        while Instant::now() < grace {
            if matches!(child.try_wait(), Ok(Some(_))) {
                exited = true;
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
    } else if matches!(child.try_wait(), Ok(Some(_))) {
        exited = true;
    }
    drop(stdout_rx);
    if !exited {
        process::terminate(&mut child);
        let _ = stdout_reader.join();
    }

    if let Some(ref tier) = tier {
        remember_tier_if_current(profile, generation, tier);
    }
    tier
}

#[cfg(test)]
pub(crate) fn lock_antigravity_binary_test() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn parse_sent_frames(bytes: &[u8]) -> Vec<Value> {
        String::from_utf8(bytes.to_vec())
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .collect()
    }

    #[test]
    fn oauth_kind_maps_to_expected_acp_method_ids() {
        assert_eq!(
            AntigravityOAuthKind::default(),
            AntigravityOAuthKind::Personal
        );
        assert_eq!(
            AntigravityOAuthKind::Personal.acp_method_id(),
            "oauth-personal"
        );
        assert_eq!(
            AntigravityOAuthKind::Business.acp_method_id(),
            "oauth-business"
        );
    }

    #[test]
    fn adc_profile_saves_loads_expands_tilde_and_clears_stale_api_key() {
        let root = tempfile::tempdir().unwrap();
        let profile = Profile::new("adc-work", root.path());
        let adc_file = root.path().join("adc.json");
        std::fs::write(
            &adc_file,
            r#"{"type":"authorized_user","quota_project_id":"  my-gcp-project  ","refresh_token":"do-not-expose"}"#,
        )
        .unwrap();

        // Start as GeminiApiKey so a secret exists in the test keyring.
        save_profile(
            &profile,
            &AntigravityProfileInput::GeminiApiKey {
                api_key: "secret-key-123".into(),
                base_url: Some("https://generativelanguage.googleapis.com".into()),
            },
        )
        .unwrap();
        assert_eq!(
            load_api_key(&profile).unwrap().as_deref(),
            Some("secret-key-123")
        );

        // Overwrite as Adc — stale secret must be removed.
        let saved = save_profile(
            &profile,
            &AntigravityProfileInput::Adc {
                credentials_path: format!("  {}  ", adc_file.display()),
                quota_project: Some("  ".into()),
                location: Some(" us-central1 ".into()),
            },
        )
        .unwrap();
        assert_eq!(
            saved,
            AntigravityProfileConfig::Adc {
                credentials_path: adc_file.to_string_lossy().into_owned(),
                quota_project: None,
                location: Some("us-central1".into()),
            }
        );
        assert_eq!(load_profile(&profile).unwrap(), Some(saved));
        assert_eq!(load_api_key(&profile).unwrap(), None);
        assert_eq!(
            adc_quota_project_from_file(&adc_file).as_deref(),
            Some("my-gcp-project")
        );

        let dir = profile.directory(Kind::Antigravity).unwrap().unwrap();
        let raw_profile = std::fs::read_to_string(dir.join(PROFILE_FILE)).unwrap();
        assert!(!raw_profile.contains("secret-key-123"));
        assert!(!raw_profile.contains("do-not-expose"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
                0o700
            );
            assert_eq!(
                std::fs::metadata(dir.join(PROFILE_FILE))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }
    }

    #[test]
    fn gemini_api_key_profile_keeps_secret_out_of_profile_json_and_validates_inputs() {
        let root = tempfile::tempdir().unwrap();
        let profile = Profile::new("api-key-1", root.path());

        assert!(save_profile(
            &Profile::default(),
            &AntigravityProfileInput::GeminiApiKey {
                api_key: "key".into(),
                base_url: None,
            },
        )
        .is_err());
        assert!(save_profile(
            &profile,
            &AntigravityProfileInput::GeminiApiKey {
                api_key: "   ".into(),
                base_url: None,
            },
        )
        .is_err());
        for bad_url in [
            "ftp://example.com",
            "not-a-url",
            "https://",
            "javascript:alert(1)",
        ] {
            assert!(
                save_profile(
                    &profile,
                    &AntigravityProfileInput::GeminiApiKey {
                        api_key: "valid-key".into(),
                        base_url: Some(bad_url.into()),
                    },
                )
                .is_err(),
                "expected {bad_url} to be rejected"
            );
        }

        let input = AntigravityProfileInput::GeminiApiKey {
            api_key: "  AIza-super-secret  ".into(),
            base_url: Some(" https://proxy.example.com/v1 ".into()),
        };
        assert!(!format!("{input:?}").contains("AIza-super-secret"));

        let saved = save_profile(&profile, &input).unwrap();
        assert_eq!(
            saved,
            AntigravityProfileConfig::GeminiApiKey {
                base_url: Some("https://proxy.example.com/v1".into()),
            }
        );
        assert_eq!(load_profile(&profile).unwrap(), Some(saved));
        assert_eq!(
            load_api_key(&profile).unwrap().as_deref(),
            Some("AIza-super-secret")
        );

        let dir = profile.directory(Kind::Antigravity).unwrap().unwrap();
        let raw_profile = std::fs::read_to_string(dir.join(PROFILE_FILE)).unwrap();
        assert!(!raw_profile.contains("AIza-super-secret"));
        let parsed: Value = serde_json::from_str(&raw_profile).unwrap();
        assert_eq!(parsed["mode"], "gemini_api_key");
        assert_eq!(parsed["base_url"], "https://proxy.example.com/v1");
        assert!(parsed.get("api_key").is_none());

        delete_profile_secret(&dir).unwrap();
        assert_eq!(load_api_key(&profile).unwrap(), None);
        // Deleting a missing secret is idempotent.
        delete_profile_secret(&dir).unwrap();
    }

    #[test]
    fn adc_validation_rejects_missing_directory_and_non_object_json() {
        let root = tempfile::tempdir().unwrap();
        let profile = Profile::new("adc-bad", root.path());

        assert!(save_profile(
            &profile,
            &AntigravityProfileInput::Adc {
                credentials_path: "   ".into(),
                quota_project: None,
                location: None,
            },
        )
        .is_err());

        assert!(save_profile(
            &profile,
            &AntigravityProfileInput::Adc {
                credentials_path: root.path().join("missing.json").to_string_lossy().into(),
                quota_project: None,
                location: None,
            },
        )
        .is_err());

        // Directory is rejected.
        assert!(save_profile(
            &profile,
            &AntigravityProfileInput::Adc {
                credentials_path: root.path().to_string_lossy().into(),
                quota_project: None,
                location: None,
            },
        )
        .is_err());

        // Non-object JSON array is rejected.
        let arr_file = root.path().join("array.json");
        std::fs::write(&arr_file, "[1, 2, 3]").unwrap();
        assert!(save_profile(
            &profile,
            &AntigravityProfileInput::Adc {
                credentials_path: arr_file.to_string_lossy().into(),
                quota_project: None,
                location: None,
            },
        )
        .is_err());

        // Invalid JSON is rejected.
        let bad_file = root.path().join("bad.json");
        std::fs::write(&bad_file, "{not-json").unwrap();
        assert!(save_profile(
            &profile,
            &AntigravityProfileInput::Adc {
                credentials_path: bad_file.to_string_lossy().into(),
                quota_project: None,
                location: None,
            },
        )
        .is_err());

        // Default returns None for load_profile and load_api_key.
        assert_eq!(load_profile(&Profile::default()).unwrap(), None);
        assert_eq!(load_api_key(&Profile::default()).unwrap(), None);
    }

    #[test]
    fn acp_sign_in_protocol_sends_initialize_and_authenticate_skipping_notifications() {
        let server_output = concat!(
            "Antigravity ACP server starting...\n",
            "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"note\":\"ignore\"}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":999,\"result\":{}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1}}\n",
            "{\"jsonrpc\":\"2.0\",\"method\":\"auth/progress\",\"params\":{\"status\":\"waiting\"}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{}}\n"
        );
        let mut sent = Vec::new();
        let cancel = AtomicBool::new(false);
        run_acp_auth_protocol(
            AntigravityAcpAuthAction::SignIn(AntigravityOAuthKind::Business),
            Cursor::new(server_output.as_bytes()),
            &mut sent,
            &cancel,
            Instant::now() + Duration::from_secs(5),
        )
        .unwrap();

        let frames = parse_sent_frames(&sent);
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0]["id"], 1);
        assert_eq!(frames[0]["method"], "initialize");
        assert_eq!(frames[0]["params"]["protocolVersion"], 1);
        assert_eq!(frames[0]["params"]["clientInfo"]["name"], "monocode");
        assert_eq!(frames[1]["id"], 2);
        assert_eq!(frames[1]["method"], "authenticate");
        assert_eq!(frames[1]["params"]["methodId"], "oauth-business");
    }

    #[test]
    fn acp_switch_account_falls_back_to_auth_logout_on_method_not_found() {
        let server_output = concat!(
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":2,\"error\":{\"code\":-32601,\"message\":\"Method not found\"}}\n",
            "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/message\",\"params\":{}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":3,\"result\":{}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":4,\"result\":{}}\n"
        );
        let mut sent = Vec::new();
        let cancel = AtomicBool::new(false);
        run_acp_auth_protocol(
            AntigravityAcpAuthAction::SwitchAccount(AntigravityOAuthKind::Personal),
            Cursor::new(server_output.as_bytes()),
            &mut sent,
            &cancel,
            Instant::now() + Duration::from_secs(5),
        )
        .unwrap();

        let frames = parse_sent_frames(&sent);
        assert_eq!(frames.len(), 4);
        assert_eq!(
            (frames[0]["id"].as_u64(), frames[0]["method"].as_str()),
            (Some(1), Some("initialize"))
        );
        assert_eq!(
            (frames[1]["id"].as_u64(), frames[1]["method"].as_str()),
            (Some(2), Some("logout"))
        );
        assert_eq!(
            (frames[2]["id"].as_u64(), frames[2]["method"].as_str()),
            (Some(3), Some("auth/logout"))
        );
        assert_eq!(
            (frames[3]["id"].as_u64(), frames[3]["method"].as_str()),
            (Some(4), Some("authenticate"))
        );
        assert_eq!(frames[3]["params"]["methodId"], "oauth-personal");
    }

    #[test]
    fn acp_sign_out_stops_after_logout_and_redacts_urls_in_errors() {
        // Success path without fallback
        let server_output = concat!(
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{}}\n"
        );
        let mut sent = Vec::new();
        run_acp_auth_protocol(
            AntigravityAcpAuthAction::SignOut,
            Cursor::new(server_output.as_bytes()),
            &mut sent,
            &AtomicBool::new(false),
            Instant::now() + Duration::from_secs(5),
        )
        .unwrap();
        let frames = parse_sent_frames(&sent);
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[1]["method"], "logout");

        // Error path redacts OAuth URLs
        let error_output = concat!(
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":2,\"error\":{\"code\":-32000,\"message\":\"Failed at https://accounts.google.com/o/oauth2/auth?code=super-secret\"}}\n"
        );
        let mut sent = Vec::new();
        let err = run_acp_auth_protocol(
            AntigravityAcpAuthAction::SignIn(AntigravityOAuthKind::Personal),
            Cursor::new(error_output.as_bytes()),
            &mut sent,
            &AtomicBool::new(false),
            Instant::now() + Duration::from_secs(5),
        )
        .unwrap_err();
        assert!(!err.contains("super-secret"));
        assert!(!err.contains("https://"));
        assert!(err.contains("sign-in link"));
    }

    #[test]
    fn acp_protocol_observes_cancellation_and_deadline_while_waiting_for_browser() {
        // Cancellation wakes up promptly while waiting for authenticate response.
        let (tx, rx) = mpsc::sync_channel::<Result<String, String>>(8);
        tx.send(Ok("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\n".into()))
            .unwrap();
        let cancel = Arc::new(AtomicBool::new(false));
        let trigger = cancel.clone();
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(60));
            trigger.store(true, Ordering::Relaxed);
        });
        let started = Instant::now();
        let mut sent = Vec::new();
        let err = run_acp_auth_protocol_channel(
            AntigravityAcpAuthAction::SignIn(AntigravityOAuthKind::Personal),
            &rx,
            &mut sent,
            &cancel,
            Instant::now() + Duration::from_secs(30),
        )
        .unwrap_err();
        assert_eq!(err, "Sign-in cancelled");
        assert!(started.elapsed() < Duration::from_secs(2));
        drop(tx);

        // Deadline fires promptly when server never answers authenticate.
        let (_tx2, rx2) = mpsc::sync_channel::<Result<String, String>>(8);
        _tx2.send(Ok("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\n".into()))
            .unwrap();
        let started = Instant::now();
        let mut sent = Vec::new();
        let err = run_acp_auth_protocol_channel(
            AntigravityAcpAuthAction::SignIn(AntigravityOAuthKind::Personal),
            &rx2,
            &mut sent,
            &AtomicBool::new(false),
            Instant::now() + Duration::from_millis(120),
        )
        .unwrap_err();
        assert!(err.contains("timed out"));
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[cfg(unix)]
    #[test]
    fn authenticate_gcloud_adc_isolates_cloudsdk_config_and_returns_adc_path() {
        use std::os::unix::fs::PermissionsExt;

        let _lock = lock_antigravity_binary_test();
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

        let dir = tempfile::tempdir().unwrap();
        let fake_gcloud = dir.path().join("gcloud");
        std::fs::write(
            &fake_gcloud,
            r#"#!/usr/bin/env python3
import json, os, pathlib, sys
assert sys.argv[1:] == ['auth', 'application-default', 'login']
cfg = pathlib.Path(os.environ['CLOUDSDK_CONFIG'])
cfg.mkdir(parents=True, exist_ok=True)
(cfg / 'application_default_credentials.json').write_text(
    json.dumps({'type': 'authorized_user', 'quota_project_id': 'gcp-demo'})
)
"#,
        )
        .unwrap();
        std::fs::set_permissions(&fake_gcloud, std::fs::Permissions::from_mode(0o700)).unwrap();

        let _guard = EnvGuard(
            "MONOCODE_GCLOUD_BINARY",
            std::env::var_os("MONOCODE_GCLOUD_BINARY"),
        );
        unsafe {
            std::env::set_var("MONOCODE_GCLOUD_BINARY", &fake_gcloud);
        }

        let profile = Profile::new("adc-flow", dir.path());
        let adc_path = authenticate_gcloud_adc(&profile, Arc::new(AtomicBool::new(false))).unwrap();
        assert!(adc_path.is_file());
        assert!(adc_path.ends_with("gcloud/application_default_credentials.json"));
        assert_eq!(
            adc_quota_project_from_file(&adc_path).as_deref(),
            Some("gcp-demo")
        );

        let gcloud_dir = adc_path.parent().unwrap();
        assert_eq!(
            std::fs::metadata(gcloud_dir).unwrap().permissions().mode() & 0o777,
            0o700
        );
    }

    #[test]
    fn expand_credentials_path_expands_leading_tilde() {
        if let Some(home) = super::super::home() {
            assert_eq!(
                expand_credentials_path("~/creds/adc.json").unwrap(),
                home.join("creds/adc.json")
            );
            assert_eq!(expand_credentials_path("~").unwrap(), home);
        }
    }

    #[cfg(unix)]
    #[test]
    fn authenticate_default_and_switch_account_drive_agy_acp_and_invalidate_catalog() {
        use std::os::unix::fs::PermissionsExt;

        let _lock = lock_antigravity_binary_test();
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

        let dir = tempfile::tempdir().unwrap();
        let fake_agy = dir.path().join("agy");
        let trace = dir.path().join("trace.jsonl");
        std::fs::write(
            &fake_agy,
            format!(
                r#"#!/usr/bin/env python3
import json, sys
assert sys.argv[1:] == ['acp']
trace = open({:?}, 'a')
for line in sys.stdin:
    req = json.loads(line)
    trace.write(json.dumps(req) + '\n')
    trace.flush()
    m = req.get('method')
    rid = req.get('id')
    if m == 'initialize':
        print(json.dumps({{'jsonrpc':'2.0','id':rid,'result':{{'protocolVersion':1}}}}), flush=True)
    elif m == 'logout':
        print(json.dumps({{'jsonrpc':'2.0','id':rid,'error':{{'code':-32601,'message':'Method not found'}}}}), flush=True)
    elif m == 'auth/logout':
        print(json.dumps({{'jsonrpc':'2.0','id':rid,'result':{{}}}}), flush=True)
    elif m == 'authenticate':
        print(json.dumps({{'jsonrpc':'2.0','id':rid,'result':{{}}}}), flush=True)
"#,
                trace.to_str().unwrap()
            ),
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

        // Seed cached catalog for default Antigravity so we verify switch_account invalidates it.
        crate::catalog::remember_for_tests(
            Kind::Antigravity,
            &Profile::default(),
            vec![crate::catalog::Model {
                id: "gemini-test".into(),
                name: "Gemini Test".into(),
                alias_target: None,
                efforts: vec![],
                default_effort: None,
                fast: false,
                thinking: false,
                default: true,
                tiers: vec![],
                controls: vec![],
            }],
        );
        assert!(
            crate::catalog::cached_models_for(Kind::Antigravity, &Profile::default()).is_some()
        );

        switch_account(
            AntigravityOAuthKind::Business,
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();

        assert!(
            crate::catalog::cached_models_for(Kind::Antigravity, &Profile::default()).is_none()
        );
        let recorded: Vec<Value> = std::fs::read_to_string(&trace)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        let methods: Vec<&str> = recorded
            .iter()
            .filter_map(|v| v["method"].as_str())
            .collect();
        assert_eq!(
            methods,
            ["initialize", "logout", "auth/logout", "authenticate"]
        );
        assert_eq!(recorded[3]["params"]["methodId"], "oauth-business");
    }

    #[test]
    fn update_gemini_base_url_preserves_existing_secret_and_fails_closed_without_key() {
        let root = tempfile::tempdir().unwrap();
        let profile = Profile::new("update-base-url", root.path());
        assert!(update_gemini_base_url(&profile, Some("https://proxy.example.com".into())).is_err());

        save_profile(
            &profile,
            &AntigravityProfileInput::GeminiApiKey {
                api_key: "AIza-keep-me".into(),
                base_url: None,
            },
        )
        .unwrap();
        let updated =
            update_gemini_base_url(&profile, Some("https://proxy.example.com".into())).unwrap();
        assert_eq!(
            updated,
            AntigravityProfileConfig::GeminiApiKey {
                base_url: Some("https://proxy.example.com".into()),
            }
        );
        assert_eq!(
            load_api_key(&profile).unwrap().as_deref(),
            Some("AIza-keep-me")
        );
        assert!(update_gemini_base_url(&profile, Some("ftp://invalid.example.com".into())).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn exited_auth_helpers_do_not_hang_when_descendant_inherits_pipes() {
        use std::os::unix::fs::PermissionsExt;

        let _lock = lock_antigravity_binary_test();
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

        let dir = tempfile::tempdir().unwrap();
        // Warm up the process-wide GUI login-shell env cache before timing auth calls.
        let mut warmup = Command::new("true");
        crate::scm::shell::apply_gui_env(&mut warmup);

        // 1. gcloud exits successfully while a background helper (e.g. browser) inherits stderr.
        let fake_gcloud = dir.path().join("gcloud-browser");
        let gcloud_pid = dir.path().join("gcloud-helper.pid");
        std::fs::write(
            &fake_gcloud,
            format!(
                r#"#!/usr/bin/env python3
import json, os, pathlib, subprocess
cfg = pathlib.Path(os.environ['CLOUDSDK_CONFIG'])
cfg.mkdir(parents=True, exist_ok=True)
(cfg / 'application_default_credentials.json').write_text(
    json.dumps({{'type': 'authorized_user', 'quota_project_id': 'pipe-proj'}})
)
helper = subprocess.Popen(['sleep', '10'], close_fds=False)
pathlib.Path({:?}).write_text(str(helper.pid))
"#,
                gcloud_pid.to_str().unwrap()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&fake_gcloud, std::fs::Permissions::from_mode(0o700)).unwrap();

        let _gcloud_guard = EnvGuard(
            "MONOCODE_GCLOUD_BINARY",
            std::env::var_os("MONOCODE_GCLOUD_BINARY"),
        );
        unsafe {
            std::env::set_var("MONOCODE_GCLOUD_BINARY", &fake_gcloud);
        }
        let profile = Profile::new("adc-pipe-test", dir.path());
        let started = Instant::now();
        let adc_path =
            authenticate_gcloud_adc(&profile, Arc::new(AtomicBool::new(false))).unwrap();
        let elapsed = started.elapsed();
        if let Ok(pid) = std::fs::read_to_string(&gcloud_pid)
            .unwrap_or_default()
            .trim()
            .parse::<i32>()
        {
            unsafe {
                libc::kill(pid, libc::SIGKILL);
            }
        }
        assert!(adc_path.is_file());
        assert!(
            elapsed < Duration::from_secs(3),
            "authenticate_gcloud_adc hung waiting for inherited stderr pipe: {elapsed:?}"
        );

        // 2. agy acp exits cleanly after authenticate while a background helper inherits stdout/stderr.
        let fake_agy = dir.path().join("agy-browser");
        let agy_pid = dir.path().join("agy-helper.pid");
        std::fs::write(
            &fake_agy,
            format!(
                r#"#!/usr/bin/env python3
import json, pathlib, subprocess, sys
for line in sys.stdin:
    req = json.loads(line)
    rid = req.get('id')
    m = req.get('method')
    if m == 'initialize':
        print(json.dumps({{'jsonrpc':'2.0','id':rid,'result':{{'protocolVersion':1}}}}), flush=True)
    elif m == 'authenticate':
        helper = subprocess.Popen(['sleep', '10'], close_fds=False)
        pathlib.Path({:?}).write_text(str(helper.pid))
        print(json.dumps({{'jsonrpc':'2.0','id':rid,'result':{{}}}}), flush=True)
        break
"#,
                agy_pid.to_str().unwrap()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&fake_agy, std::fs::Permissions::from_mode(0o700)).unwrap();

        let _agy_guard = EnvGuard(
            "MONOCODE_ANTIGRAVITY_BINARY",
            std::env::var_os("MONOCODE_ANTIGRAVITY_BINARY"),
        );
        unsafe {
            std::env::set_var("MONOCODE_ANTIGRAVITY_BINARY", &fake_agy);
        }
        let started = Instant::now();
        authenticate_default(
            AntigravityAcpAuthAction::SignIn(AntigravityOAuthKind::Personal),
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let elapsed = started.elapsed();
        if let Ok(pid) = std::fs::read_to_string(&agy_pid)
            .unwrap_or_default()
            .trim()
            .parse::<i32>()
        {
            unsafe {
                libc::kill(pid, libc::SIGKILL);
            }
        }
        assert!(
            elapsed < Duration::from_secs(3),
            "authenticate_default hung waiting for inherited stdout/stderr pipes: {elapsed:?}"
        );
    }

    #[test]
    fn parse_acp_tier_handles_objects_envelopes_strings_id_fallbacks_and_empty_meta() {
        for (name, id) in [
            ("Google AI Ultra", "g1-ultra-tier"),
            ("Google AI Pro", "g1-pro-tier"),
            ("Google AI Ultra 5x", "g1-ultra-5x-tier"),
            ("Google AI Ultra 20x", "g1-ultra-20x-tier"),
            ("Gemini Enterprise", "gemini-enterprise-tier"),
        ] {
            let payload = json!({
                "sessionId": "s-1",
                "_meta": {
                    "antigravity": {
                        "tier": {
                            "name": name,
                            "id": id,
                            "upgradeUri": ""
                        }
                    }
                }
            });
            assert_eq!(parse_acp_tier(&payload).as_deref(), Some(name));

            let envelope = json!({
                "jsonrpc": "2.0",
                "id": 2,
                "result": payload
            });
            assert_eq!(parse_acp_tier(&envelope).as_deref(), Some(name));
        }

        // Plain string forms (display name or tier id)
        assert_eq!(
            parse_acp_tier(&json!({ "_meta": { "antigravity": { "tier": "  Google AI Ultra  " } } }))
                .as_deref(),
            Some("Google AI Ultra")
        );
        assert_eq!(
            parse_acp_tier(&json!({ "_meta": { "antigravity": { "tier": "g1-ultra-tier" } } }))
                .as_deref(),
            Some("Google AI Ultra")
        );

        // id-only fallbacks (missing or blank name)
        for (id, expected) in [
            ("g1-ultra-tier", "Google AI Ultra"),
            ("g1-pro-tier", "Google AI Pro"),
            ("g1-plus-tier", "Google AI Plus"),
            ("g1-ultra-5x-tier", "Ultra 5x"),
            ("g1-ultra-20x-tier", "Ultra 20x"),
            ("free-tier", "Free"),
            ("standard-tier", "Free"),
            ("legacy-tier", "Legacy"),
            ("google_ai_enterprise_tier", "Google AI Enterprise"),
        ] {
            assert_eq!(
                parse_acp_tier(&json!({
                    "_meta": { "antigravity": { "tier": { "name": "   ", "id": id } } }
                }))
                .as_deref(),
                Some(expected),
                "id={id}"
            );
            assert_eq!(
                parse_acp_tier(&json!({
                    "_meta": { "antigravity": { "tier": { "id": id } } }
                }))
                .as_deref(),
                Some(expected),
                "id-only={id}"
            );
        }

        // Missing or empty _meta
        for empty in [
            json!({}),
            json!({ "_meta": {} }),
            json!({ "_meta": { "antigravity": {} } }),
            json!({ "_meta": { "antigravity": { "tier": {} } } }),
            json!({ "_meta": { "antigravity": { "tier": "   " } } }),
            json!({ "_meta": { "antigravity": { "tier": { "name": "", "id": "" } } } }),
        ] {
            assert_eq!(parse_acp_tier(&empty), None, "expected None for {empty}");
        }
    }

    #[test]
    fn acp_tier_probe_protocol_initializes_extracts_tier_and_closes_session() {
        let server_output = concat!(
            "Antigravity ACP server starting...\n",
            "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/message\",\"params\":{\"note\":\"ignore\"}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1,\"agentCapabilities\":{\"sessionCapabilities\":{\"close\":{}}}}}\n",
            "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"note\":\"still ignore\"}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"sessionId\":\"sess-42\",\"_meta\":{\"antigravity\":{\"tier\":{\"name\":\"Google AI Ultra\",\"id\":\"g1-ultra-tier\",\"upgradeUri\":\"\"}}}}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":3,\"result\":{}}\n"
        );
        let mut sent = Vec::new();
        let tier = run_acp_tier_probe_protocol(
            Path::new("/tmp/agy-probe-cwd"),
            Cursor::new(server_output.as_bytes()),
            &mut sent,
            Instant::now() + Duration::from_secs(5),
        );
        assert_eq!(tier, Ok(Some("Google AI Ultra".to_owned())));

        let frames = parse_sent_frames(&sent);
        assert_eq!(frames.len(), 3);
        assert_eq!(frames[0]["id"], 1);
        assert_eq!(frames[0]["method"], "initialize");
        assert_eq!(frames[0]["params"]["protocolVersion"], 1);
        assert_eq!(frames[0]["params"]["clientInfo"]["name"], "monocode");
        assert_eq!(frames[1]["id"], 2);
        assert_eq!(frames[1]["method"], "session/new");
        assert_eq!(frames[1]["params"]["cwd"], "/tmp/agy-probe-cwd");
        assert_eq!(frames[1]["params"]["mcpServers"], json!([]));
        assert_eq!(frames[2]["id"], 3);
        assert_eq!(frames[2]["method"], "session/close");
        assert_eq!(frames[2]["params"]["sessionId"], "sess-42");

        // Clean handshake without tier metadata returns Ok(None) and still closes session.
        let no_tier_output = concat!(
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"sessionId\":\"sess-empty\"}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":3,\"result\":{}}\n"
        );
        let mut sent = Vec::new();
        assert_eq!(
            run_acp_tier_probe_protocol(
                Path::new("/tmp"),
                Cursor::new(no_tier_output.as_bytes()),
                &mut sent,
                Instant::now() + Duration::from_secs(5),
            ),
            Ok(None)
        );
        let frames = parse_sent_frames(&sent);
        assert_eq!(frames.len(), 3);
        assert_eq!(frames[2]["method"], "session/close");

        // Error during session/new returns Err without sending session/close.
        let error_output = concat!(
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":2,\"error\":{\"code\":-32000,\"message\":\"Auth required\"}}\n"
        );
        let mut sent = Vec::new();
        assert!(
            run_acp_tier_probe_protocol(
                Path::new("/tmp"),
                Cursor::new(error_output.as_bytes()),
                &mut sent,
                Instant::now() + Duration::from_secs(5),
            )
            .is_err()
        );
        let frames = parse_sent_frames(&sent);
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[1]["method"], "session/new");
    }

    #[test]
    fn tier_cache_isolates_profiles_and_invalidates_on_profile_mutations() {
        let _lock = lock_antigravity_binary_test();
        struct DefaultTierGuard;
        impl Drop for DefaultTierGuard {
            fn drop(&mut self) {
                invalidate_tier(&Profile::default());
            }
        }
        let _default_guard = DefaultTierGuard;
        invalidate_tier(&Profile::default());

        let root_a = tempfile::tempdir().unwrap();
        let root_b = tempfile::tempdir().unwrap();
        let profile_a = Profile::new("tier-iso", root_a.path());
        let profile_b = Profile::new("tier-iso", root_b.path());
        let default = Profile::default();

        let adc_file_a = root_a.path().join("adc.json");
        let adc_file_b = root_b.path().join("adc.json");
        std::fs::write(&adc_file_a, r#"{"type":"authorized_user"}"#).unwrap();
        std::fs::write(&adc_file_b, r#"{"type":"authorized_user"}"#).unwrap();
        save_profile(
            &profile_a,
            &AntigravityProfileInput::Adc {
                credentials_path: adc_file_a.to_string_lossy().into_owned(),
                quota_project: None,
                location: None,
            },
        )
        .unwrap();
        save_profile(
            &profile_b,
            &AntigravityProfileInput::Adc {
                credentials_path: adc_file_b.to_string_lossy().into_owned(),
                quota_project: None,
                location: None,
            },
        )
        .unwrap();

        remember_tier(&default, "Google AI Ultra");
        remember_tier(&profile_a, "Gemini Enterprise");
        remember_tier(&profile_b, "Google AI Pro");
        remember_tier(&profile_a, "   "); // whitespace ignored

        assert_eq!(cached_tier(&default).as_deref(), Some("Google AI Ultra"));
        assert_eq!(
            cached_tier(&profile_a).as_deref(),
            Some("Gemini Enterprise")
        );
        assert_eq!(cached_tier(&profile_b).as_deref(), Some("Google AI Pro"));

        // save_profile invalidates only the target profile
        save_profile(
            &profile_a,
            &AntigravityProfileInput::Adc {
                credentials_path: adc_file_a.to_string_lossy().into_owned(),
                quota_project: Some("proj-2".into()),
                location: None,
            },
        )
        .unwrap();
        assert_eq!(cached_tier(&profile_a), None);
        assert_eq!(cached_tier(&profile_b).as_deref(), Some("Google AI Pro"));
        assert_eq!(cached_tier(&default).as_deref(), Some("Google AI Ultra"));

        // update_gemini_base_url bumps generation and keeps cached_tier cleared
        save_profile(
            &profile_a,
            &AntigravityProfileInput::GeminiApiKey {
                api_key: "AIza-tier-test".into(),
                base_url: None,
            },
        )
        .unwrap();
        let gen_before_update = tier_generation(&profile_a);
        update_gemini_base_url(&profile_a, Some("https://proxy.example.test".into())).unwrap();
        assert!(tier_generation(&profile_a) > gen_before_update);
        assert_eq!(cached_tier(&profile_a), None);

        // remove_credentials invalidates the target ADC profile without touching others
        save_profile(
            &profile_a,
            &AntigravityProfileInput::Adc {
                credentials_path: adc_file_a.to_string_lossy().into_owned(),
                quota_project: None,
                location: None,
            },
        )
        .unwrap();
        remember_tier(&profile_a, "Stale Before Remove");
        assert_eq!(
            cached_tier(&profile_a).as_deref(),
            Some("Stale Before Remove")
        );
        profile_a.remove_credentials(Kind::Antigravity).unwrap();
        assert_eq!(cached_tier(&profile_a), None);
        assert_eq!(cached_tier(&profile_b).as_deref(), Some("Google AI Pro"));

        // Explicit invalidate_tier clears default without touching others
        invalidate_tier(&default);
        assert_eq!(cached_tier(&default), None);
        assert_eq!(cached_tier(&profile_b).as_deref(), Some("Google AI Pro"));
        invalidate_tier(&profile_b);
    }

    #[test]
    fn remember_tier_if_current_discards_stale_generation_after_invalidate() {
        let root = tempfile::tempdir().unwrap();
        let adc_file = root.path().join("adc.json");
        std::fs::write(&adc_file, r#"{"type":"authorized_user"}"#).unwrap();
        let profile = Profile::new("tier-gen-check", root.path());
        save_profile(
            &profile,
            &AntigravityProfileInput::Adc {
                credentials_path: adc_file.to_string_lossy().into_owned(),
                quota_project: None,
                location: None,
            },
        )
        .unwrap();

        let gen0 = tier_generation(&profile);
        remember_tier_if_current(&profile, gen0, "Gemini Enterprise");
        assert_eq!(
            cached_tier(&profile).as_deref(),
            Some("Gemini Enterprise")
        );

        invalidate_tier(&profile);
        assert_eq!(cached_tier(&profile), None);
        let gen1 = tier_generation(&profile);
        assert!(gen1 > gen0);

        // Stale generation is discarded.
        remember_tier_if_current(&profile, gen0, "Stale Enterprise");
        assert_eq!(cached_tier(&profile), None);

        // Current generation succeeds.
        remember_tier_if_current(&profile, gen1, "Google AI Ultra");
        assert_eq!(cached_tier(&profile).as_deref(), Some("Google AI Ultra"));
        invalidate_tier(&profile);
    }

    #[test]
    fn tier_cache_and_fetch_tier_ignore_gemini_api_key_profiles() {
        let root = tempfile::tempdir().unwrap();
        let api_profile = Profile::new("tier-api-key-only", root.path());
        save_profile(
            &api_profile,
            &AntigravityProfileInput::GeminiApiKey {
                api_key: "AIza-ignore-tier".into(),
                base_url: None,
            },
        )
        .unwrap();

        let gen = tier_generation(&api_profile);
        remember_tier(&api_profile, "Google AI Ultra");
        assert_eq!(cached_tier(&api_profile), None);
        remember_tier_if_current(&api_profile, gen, "Google AI Ultra");
        assert_eq!(cached_tier(&api_profile), None);
        assert_eq!(fetch_tier(&api_profile), None);

        // Even if a tier were ever present in memory, fetch_tier checks supports_tier_cache first.
        {
            let mut cache = tier_cache().lock().unwrap_or_else(|e| e.into_inner());
            cache
                .tiers
                .insert(TierCacheKey::from_profile(&api_profile), "Bogus Tier".into());
        }
        assert_eq!(fetch_tier(&api_profile), None);
        invalidate_tier(&api_profile);
    }

    #[cfg(unix)]
    #[test]
    fn fetch_tier_probes_acp_caches_result_skips_api_key_and_invalidates_on_switch() {
        use std::os::unix::fs::PermissionsExt;

        let _lock = lock_antigravity_binary_test();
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
        struct DefaultTierGuard;
        impl Drop for DefaultTierGuard {
            fn drop(&mut self) {
                invalidate_tier(&Profile::default());
            }
        }
        let _default_guard = DefaultTierGuard;
        invalidate_tier(&Profile::default());

        let dir = tempfile::tempdir().unwrap();
        let fake_agy = dir.path().join("agy-tier");
        let count_file = dir.path().join("calls.txt");
        std::fs::write(
            &fake_agy,
            format!(
                r#"#!/usr/bin/env python3
import json, pathlib, sys
assert sys.argv[1:] == ['acp']
counter = pathlib.Path({:?})
with counter.open('a') as f:
    f.write('call\n')
for line in sys.stdin:
    req = json.loads(line)
    rid = req.get('id')
    m = req.get('method')
    if m == 'initialize':
        print(json.dumps({{'jsonrpc':'2.0','id':rid,'result':{{'protocolVersion':1}}}}), flush=True)
    elif m == 'session/new':
        print(json.dumps({{
            'jsonrpc':'2.0',
            'id':rid,
            'result':{{
                'sessionId':'probe-session-1',
                '_meta':{{'antigravity':{{'tier':{{'name':'Google AI Ultra','id':'g1-ultra-tier','upgradeUri':''}}}}}}
            }}
        }}), flush=True)
    elif m == 'session/close':
        print(json.dumps({{'jsonrpc':'2.0','id':rid,'result':{{}}}}), flush=True)
        break
    elif m in ('logout', 'authenticate'):
        print(json.dumps({{'jsonrpc':'2.0','id':rid,'result':{{}}}}), flush=True)
"#,
                count_file.to_str().unwrap()
            ),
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

        // Unconfigured and GeminiApiKey isolated profiles never spawn agy acp.
        let unconfigured = Profile::new("tier-unconfigured", dir.path());
        assert_eq!(fetch_tier(&unconfigured), None);
        let api_profile = Profile::new("tier-api-key", dir.path());
        save_profile(
            &api_profile,
            &AntigravityProfileInput::GeminiApiKey {
                api_key: "AIza-skip-tier".into(),
                base_url: None,
            },
        )
        .unwrap();
        assert_eq!(fetch_tier(&api_profile), None);
        assert!(!count_file.exists());

        // Cold probe spawns agy acp once and caches result.
        let default = Profile::default();
        assert_eq!(fetch_tier(&default).as_deref(), Some("Google AI Ultra"));
        assert_eq!(cached_tier(&default).as_deref(), Some("Google AI Ultra"));
        assert_eq!(
            std::fs::read_to_string(&count_file).unwrap().lines().count(),
            1
        );

        // Warm call hits cache without spawning agy again.
        assert_eq!(fetch_tier(&default).as_deref(), Some("Google AI Ultra"));
        assert_eq!(
            std::fs::read_to_string(&count_file).unwrap().lines().count(),
            1
        );

        // switch_account invalidates the cached default tier.
        switch_account(
            AntigravityOAuthKind::Personal,
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        assert_eq!(cached_tier(&default), None);
    }

    #[cfg(unix)]
    #[test]
    fn fetch_tier_does_not_hang_when_descendant_inherits_stdout_after_clean_exit() {
        use std::os::unix::fs::PermissionsExt;

        let _lock = lock_antigravity_binary_test();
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
        struct DefaultTierGuard;
        impl Drop for DefaultTierGuard {
            fn drop(&mut self) {
                invalidate_tier(&Profile::default());
            }
        }
        let _default_guard = DefaultTierGuard;
        invalidate_tier(&Profile::default());

        let dir = tempfile::tempdir().unwrap();
        // Warm up the process-wide GUI login-shell env cache before timing fetch_tier.
        let mut warmup = Command::new("true");
        crate::scm::shell::apply_gui_env(&mut warmup);

        let fake_agy = dir.path().join("agy-tier-pipe");
        let helper_pid = dir.path().join("tier-helper.pid");
        std::fs::write(
            &fake_agy,
            format!(
                r#"#!/usr/bin/env python3
import json, pathlib, subprocess, sys
for line in sys.stdin:
    req = json.loads(line)
    rid = req.get('id')
    m = req.get('method')
    if m == 'initialize':
        print(json.dumps({{'jsonrpc':'2.0','id':rid,'result':{{'protocolVersion':1}}}}), flush=True)
    elif m == 'session/new':
        print(json.dumps({{
            'jsonrpc':'2.0',
            'id':rid,
            'result':{{
                'sessionId':'probe-pipe-1',
                '_meta':{{'antigravity':{{'tier':{{'name':'Google AI Pro','id':'g1-pro-tier'}}}}}}
            }}
        }}), flush=True)
    elif m == 'session/close':
        helper = subprocess.Popen(['sleep', '10'], close_fds=False)
        pathlib.Path({:?}).write_text(str(helper.pid))
        print(json.dumps({{'jsonrpc':'2.0','id':rid,'result':{{}}}}), flush=True)
        break
"#,
                helper_pid.to_str().unwrap()
            ),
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

        let started = Instant::now();
        let tier = fetch_tier(&Profile::default());
        let elapsed = started.elapsed();

        if let Ok(pid) = std::fs::read_to_string(&helper_pid)
            .unwrap_or_default()
            .trim()
            .parse::<i32>()
        {
            unsafe {
                libc::kill(pid, libc::SIGKILL);
            }
        }

        assert_eq!(tier.as_deref(), Some("Google AI Pro"));
        assert!(
            elapsed < Duration::from_secs(3),
            "fetch_tier hung waiting for inherited stdout pipe: {elapsed:?}"
        );

        // Clean Ok(None) exit (no tier metadata) also waits gracefully and does not hang on inherited stdout.
        invalidate_tier(&Profile::default());
        let fake_agy_none = dir.path().join("agy-tier-pipe-none");
        let helper_none_pid = dir.path().join("tier-helper-none.pid");
        std::fs::write(
            &fake_agy_none,
            format!(
                r#"#!/usr/bin/env python3
import json, pathlib, subprocess, sys, time
for line in sys.stdin:
    req = json.loads(line)
    rid = req.get('id')
    m = req.get('method')
    if m == 'initialize':
        print(json.dumps({{'jsonrpc':'2.0','id':rid,'result':{{'protocolVersion':1}}}}), flush=True)
    elif m == 'session/new':
        print(json.dumps({{'jsonrpc':'2.0','id':rid,'result':{{'sessionId':'probe-pipe-none'}}}}), flush=True)
    elif m == 'session/close':
        helper = subprocess.Popen(['sleep', '10'], close_fds=False)
        pathlib.Path({:?}).write_text(str(helper.pid))
        print(json.dumps({{'jsonrpc':'2.0','id':rid,'result':{{}}}}), flush=True)
        time.sleep(0.05)
        break
"#,
                helper_none_pid.to_str().unwrap()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&fake_agy_none, std::fs::Permissions::from_mode(0o700)).unwrap();
        unsafe {
            std::env::set_var("MONOCODE_ANTIGRAVITY_BINARY", &fake_agy_none);
        }

        let started = Instant::now();
        let tier = fetch_tier(&Profile::default());
        let elapsed = started.elapsed();

        if let Ok(pid) = std::fs::read_to_string(&helper_none_pid)
            .unwrap_or_default()
            .trim()
            .parse::<i32>()
        {
            unsafe {
                libc::kill(pid, libc::SIGKILL);
            }
        }

        assert_eq!(tier, None);
        assert!(
            elapsed < Duration::from_secs(3),
            "fetch_tier(Ok(None)) hung waiting for inherited stdout pipe: {elapsed:?}"
        );
    }
}
