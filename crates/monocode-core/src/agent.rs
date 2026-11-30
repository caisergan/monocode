//! Composer settings and approval decisions shared by the native view and transports.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AccessMode {
    ReadOnly,
    #[default]
    Supervised,
    AutoAcceptEdits,
    Auto,
    FullAccess,
}
impl AccessMode {
    pub fn id(self) -> &'static str {
        match self {
            Self::ReadOnly => "read-only",
            Self::Supervised => "supervised",
            Self::AutoAcceptEdits => "auto-accept-edits",
            Self::Auto => "auto",
            Self::FullAccess => "full-access",
        }
    }
    pub fn label(self) -> &'static str {
        match self {
            Self::ReadOnly => "Read-only",
            Self::Supervised => "Supervised",
            Self::AutoAcceptEdits => "Auto-accept edits",
            Self::Auto => "Auto",
            Self::FullAccess => "Full access",
        }
    }
    pub fn from_id(id: &str) -> Self {
        match id {
            "read-only" => Self::ReadOnly,
            "auto-accept-edits" => Self::AutoAcceptEdits,
            "auto" => Self::Auto,
            "full-access" => Self::FullAccess,
            _ => Self::Supervised,
        }
    }
    /// codexProtocol.ts::runtimeModeToCodexConfig.
    pub fn codex(self) -> (Value, &'static str, Value, &'static str) {
        match self {
            Self::ReadOnly => (
                json!("never"),
                "read-only",
                json!({"type":"readOnly"}),
                "user",
            ),
            Self::Supervised => (
                json!("untrusted"),
                "read-only",
                json!({"type":"readOnly"}),
                "user",
            ),
            Self::AutoAcceptEdits => (
                json!("on-request"),
                "workspace-write",
                json!({"type":"workspaceWrite"}),
                "user",
            ),
            Self::Auto => (
                json!("on-request"),
                "workspace-write",
                json!({"type":"workspaceWrite"}),
                "auto_review",
            ),
            Self::FullAccess => (
                json!("on-request"),
                "danger-full-access",
                json!({"type":"dangerFullAccess"}),
                "user",
            ),
        }
    }
    pub fn claude(self) -> &'static str {
        match self {
            Self::ReadOnly => "plan",
            Self::Supervised => "default",
            Self::AutoAcceptEdits => "acceptEdits",
            Self::Auto => "auto",
            Self::FullAccess => "bypassPermissions",
        }
    }
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    /// Native remote control invocation, never saved as provider configuration.
    #[serde(skip)]
    pub remote_action: Option<serde_json::Value>,
    pub account: crate::accounts::Profile,
    pub usage_limit: Option<crate::usage::Limit>,
    /// Isolated background text jobs; never persisted as conversation settings.
    #[serde(skip)]
    pub text_only: bool,
    /// Transport-only context (for example selected MCP servers). The raw user
    /// message remains the transcript and queue label.
    #[serde(skip)]
    pub prepared_prompt: Option<String>,
    /// Immutable identity captured for this newly submitted turn.
    #[serde(skip)]
    pub turn_model: Option<TurnInfo>,
    #[serde(skip)]
    pub disable_claude_hooks: bool,
    #[serde(skip)]
    pub environment: std::collections::HashMap<String, String>,
    /// Owning window's app-bridge server ID, used to route remote app calls
    /// back to the window that owns this session. Never saved.
    #[serde(skip)]
    pub app_bridge_id: Option<u64>,
    #[serde(skip)]
    pub mono: Option<MonoContext>,
    #[serde(skip)]
    pub mono_message_id: Option<String>,
    /// Master's own chat: its turns get Master's context and tool, and no
    /// shell or edit tool. Never saved; the shell marks that one session.
    #[serde(skip)]
    pub master: bool,
    /// The sender of the queued message this turn starts with. Never saved.
    #[serde(skip)]
    pub message_sender: Option<String>,
    /// The access the queued message's turn runs with. Never saved: the
    /// session keeps its own setting for the user's turns.
    #[serde(skip)]
    pub message_access: Option<AccessMode>,
    #[serde(skip)]
    pub mono_sent_at: Option<u64>,
    #[serde(skip)]
    pub internal_message: bool,
    #[serde(skip)]
    pub attachments: Vec<std::path::PathBuf>,
    pub revision: u64,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub access: AccessMode,
    pub fast: bool,
    pub service_tier: Option<String>,
    pub thinking: Option<bool>,
    /// Provider-advertised controls beyond the common effort/speed switches.
    pub model_settings: std::collections::HashMap<String, String>,
    pub plan: bool,
    pub operator: bool,
    /// A submitted /operator grants this thread access independently of its next draft.
    pub operator_enabled: bool,
    pub orchestrator: bool,
    /// A submitted /orchestrator makes this thread a lead: it keeps the
    /// `agents.*` actions and its agents' wake-ups across turns.
    pub orchestrator_enabled: bool,
    pub new_worktree: bool,
    pub worktree_base: Option<String>,
    pub worktree_cwd: Option<String>,
    pub worktree_removed: bool,
    pub handoff: Option<Handoff>,
    /// The first prompt with the recap of the chat it continues, for a
    /// provider that could not branch that chat after all. Never saved.
    #[serde(skip)]
    pub fork_fallback_prompt: Option<String>,
    pub pending_provider_switch: Option<ProviderSwitch>,
    pub turns: std::collections::HashMap<usize, TurnInfo>,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct ProviderSwitch {
    pub from: String,
    /// The outgoing model's display name, for the transfer status.
    pub model_label: String,
    pub cwd: String,
    pub model: Option<String>,
    pub model_settings: std::collections::HashMap<String, String>,
    pub effort: Option<String>,
    pub fast: bool,
    pub service_tier: Option<String>,
    pub thinking: Option<bool>,
    pub skip_outgoing_recap: bool,
    pub account: crate::accounts::Profile,
    pub provider_id: Option<String>,
}
#[derive(Clone, Debug)]
pub struct MonoContext {
    pub mono: crate::mono::Mono,
    pub root: std::path::PathBuf,
    pub executable: std::path::PathBuf,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct TurnInfo {
    /// An accepted steer belongs to the provider run that opened this receipt.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub joined_turn: Option<usize>,
    /// Who sent the message that started this turn, when not the user.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sender: Option<String>,
    pub provider_turn_id: Option<String>,
    pub provider: String,
    pub model: String,
    pub model_id: Option<String>,
    pub duration_ms: u64,
    /// Distinguishes a measured zero from a legacy turn without timing.
    pub duration_known: bool,
    pub started_at: Option<u64>,
    pub completed_at: Option<u64>,
    pub metrics: Option<TurnMetrics>,
    /// Tokens a second while the reply was writing, measured from the stream:
    /// tool calls and waits are left out, unlike output over `duration_ms`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_rate: Option<f64>,
    /// The user or a Mono stopped this turn. Native stops leave no transcript
    /// row, so completion reports read this after a reload or restart.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub stopped: bool,
}
impl TurnInfo {
    pub fn has_duration(&self) -> bool {
        self.duration_known || self.duration_ms > 0
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Handoff {
    pub from: String,
    pub brief: String,
    /// The chat this one continues in a fresh session, rather than a
    /// provider switch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continued: Option<ContinuedChat>,
}
/// The source of a chat started with "Continue in new session".
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContinuedChat {
    pub session: i64,
    pub title: String,
    /// The source's own session with its provider, where the provider can
    /// branch it (Hermes's `session/fork`): the new chat then starts with the
    /// whole history, not a recap of it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fork: Option<String>,
}
/// What a continued chat keeps once its first message has gone out: the
/// chat it continues and the recap that went with that message.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContinuedFrom {
    pub session: i64,
    pub title: String,
    /// The source chat's provider, for its mark.
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub brief: String,
    /// The chat the source itself continued, whose recap this one carries.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub earlier: Option<ContinuedChat>,
}
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct TurnMetrics {
    #[serde(alias = "inputTokens", deserialize_with = "null_as_zero")]
    pub input_tokens: u64,
    #[serde(alias = "outputTokens", deserialize_with = "null_as_zero")]
    pub output_tokens: u64,
    #[serde(alias = "cacheReadTokens", deserialize_with = "null_as_zero")]
    pub cache_read_tokens: u64,
    #[serde(alias = "cacheWriteTokens", deserialize_with = "null_as_zero")]
    pub cache_write_tokens: u64,
    #[serde(alias = "cacheHitPercent")]
    pub cache_hit_percent: Option<f64>,
    /// How long the provider keeps the prompt cache this turn wrote, in seconds.
    #[serde(alias = "cacheTtlSeconds", skip_serializing_if = "Option::is_none")]
    pub cache_ttl_seconds: Option<u64>,
    /// The part of the output the model spent thinking, where the provider counts it.
    #[serde(
        alias = "reasoningTokens",
        deserialize_with = "null_as_zero",
        skip_serializing_if = "is_zero"
    )]
    pub reasoning_tokens: u64,
    /// What the turn's tokens cost at the provider's list price, in dollars.
    #[serde(alias = "costUsd", skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
}
fn is_zero(n: &u64) -> bool {
    *n == 0
}
fn null_as_zero<'de, D>(deserializer: D) -> Result<u64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<u64>::deserialize(deserializer)?.unwrap_or(0))
}
impl TurnMetrics {
    pub fn reported(self) -> bool {
        self.input_tokens > 0
            || self.output_tokens > 0
            || self.cache_read_tokens > 0
            || self.cache_write_tokens > 0
            || self.cache_hit_percent.is_some()
            || self.reasoning_tokens > 0
            || self.cost_usd.is_some_and(|c| c.is_finite() && c >= 0.0)
    }
}
#[derive(Clone, Debug, PartialEq)]
pub struct Approval {
    pub id: String,
    pub title: String,
    pub detail: String,
    pub can_remember: bool,
    /// What "Allow for this session" allows from then on, when the provider
    /// says: Claude rules such as `Bash(npm test:*)` or `acceptEdits mode`.
    pub remembers: Vec<String>,
}
#[derive(Clone, Debug)]
pub enum Decision {
    Steer(crate::follow_up::Message),
    Allow,
    Session,
    Deny,
    Answer(Vec<Vec<String>>),
    KeepOpen,
    /// Stop one subagent, by the id of the call that spawned it. The rest of
    /// the turn keeps going.
    StopAgent,
}
#[derive(Clone, Debug, PartialEq)]
pub struct QuestionOption {
    pub id: String,
    pub label: String,
    pub description: String,
}
#[derive(Clone, Debug, PartialEq)]
pub struct QuestionItem {
    pub id: String,
    pub prompt: String,
    pub multiple: bool,
    pub allow_custom: bool,
    pub options: Vec<QuestionOption>,
}
#[derive(Clone, Debug, PartialEq)]
pub struct Question {
    pub id: String,
    pub title: String,
    pub items: Vec<QuestionItem>,
    pub auto_resolve_at: Option<u64>,
}
pub struct Control {
    pub id: String,
    pub decision: Decision,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn turn_metrics_reported_accepts_zero_cost_and_rejects_invalid_cost() {
        assert!(!TurnMetrics::default().reported());
        assert!(TurnMetrics {
            cost_usd: Some(0.0),
            ..Default::default()
        }
        .reported());
        assert!(TurnMetrics {
            cost_usd: Some(0.0125),
            ..Default::default()
        }
        .reported());
        assert!(!TurnMetrics {
            cost_usd: Some(-0.01),
            ..Default::default()
        }
        .reported());
        assert!(!TurnMetrics {
            cost_usd: Some(f64::NAN),
            ..Default::default()
        }
        .reported());
        assert!(!TurnMetrics {
            cost_usd: Some(f64::INFINITY),
            ..Default::default()
        }
        .reported());
    }
}
