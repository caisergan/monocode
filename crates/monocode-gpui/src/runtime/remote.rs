//! The host owns agent execution. Desktop disconnection never cancels it.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use monocode_core::{
    agent::{Decision, Question, QuestionItem, QuestionOption},
    store::{RemoteSession, RemoteUpload},
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    io::Read,
};

fn update(status: impl Into<String>, finished: bool) -> Update {
    Update {
        worktree_cwd: None,
        commands: None,
        provider_turn_id: None,
        turn_ready: false,
        follow_up_delivered: vec![],
        follow_up_errors: vec![],
        follow_up_deferred: vec![],
        requeue: None,
        outbox_pending: None,
        delivered: None,
        start: 0,
        rows: vec![],
        provider_id: None,
        model: None,
        config_model: None,
        config_settings: None,
        config_effort: None,
        title: None,
        provider_title: None,
        context: None,
        metrics: None,
        output_rate: None,
        live_speed: None,
        usage_limit: None,
        background: None,
        swarm: None,
        approvals: vec![],
        approvals_resolved: vec![],
        questions: vec![],
        questions_resolved: vec![],
        handoff: None,
        detached: false,
        error_row: None,
        orchestration: None,
        status: status.into(),
        finished,
    }
}
fn command(kind: &str, session_id: Option<&str>) -> Value {
    let mut value = json!({"type":kind,"commandId":monocode_core::mono::new_id()});
    if let Some(id) = session_id {
        value["sessionId"] = json!(id);
    }
    value
}
pub(crate) fn host_model(provider: &str, model: Option<&str>) -> Result<String, String> {
    let model = model
        .filter(|value| !value.trim().is_empty())
        .ok_or("Choose a model on the remote machine before sending")?;
    Ok(if model.starts_with(&format!("{provider}:")) {
        model.into()
    } else {
        format!("{provider}:{model}")
    })
}
fn model_settings(provider: &str, settings: &Settings) -> HashMap<String, String> {
    monocode_core::remote::protocol::wire_model_settings(provider, settings)
}
/// Serializes command preparation with idle setting updates for this desktop
/// session, while observation itself never holds an operation lock.
fn operation_lock(store: &Database, id: i64) -> Arc<Mutex<()>> {
    type Locks = Mutex<HashMap<(usize, i64), std::sync::Weak<Mutex<()>>>>;
    static LOCKS: std::sync::OnceLock<Locks> = std::sync::OnceLock::new();
    let mut locks = LOCKS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    locks.retain(|_, lock| lock.strong_count() > 0);
    let key = (Arc::as_ptr(store) as usize, id);
    if let Some(lock) = locks.get(&key).and_then(std::sync::Weak::upgrade) {
        return lock;
    }
    let lock = Arc::new(Mutex::new(()));
    locks.insert(key, Arc::downgrade(&lock));
    lock
}
fn configure_command(
    provider: &str,
    settings: &Settings,
    session_id: &str,
) -> Result<Value, String> {
    let mut value = command("configure", Some(session_id));
    value["model"] = json!(host_model(provider, settings.model.as_deref())?);
    value["modelSettings"] = json!(model_settings(provider, settings));
    value["runtimeMode"] = json!(settings.access.id());
    Ok(value)
}
/// Called off-thread after saving an idle remote conversation's settings.
/// Read the latest settings after acquiring the operation lock so an older
/// background callback cannot overwrite a more recent model/access choice.
pub(crate) fn configure_saved(store: Database, id: i64) -> Result<(), String> {
    let lock = operation_lock(&store, id);
    let _guard = lock.lock().map_err(|_| "Remote session is unavailable")?;
    let (mut binding, settings) = {
        let store = locked(&store)?;
        let Some(binding) = store.remote_session(id)? else {
            return Ok(());
        };
        if binding.session_id.is_none() || !binding.outbox.is_empty() {
            return Ok(());
        }
        (binding, store.agent_settings(id)?.unwrap_or_default())
    };
    let client = monocode_core::remote::default_connections()?;
    let machine = binding.machine(&client)?;
    let snapshot =
        client.load_session(&machine.id, binding.session_id.as_deref().unwrap(), None)?;
    if snapshot["status"] == "running" {
        return Ok(());
    }
    let next = configure_command(
        &binding.summary.provider,
        &settings,
        binding.session_id.as_deref().unwrap(),
    )?;
    if next["model"] == snapshot["session"]["model"]
        && next["modelSettings"] == snapshot["session"]["modelSettings"]
        && next["runtimeMode"] == snapshot["session"]["runtimeMode"]
    {
        return Ok(());
    }
    binding.outbox.push(next);
    journal(&store, &binding)?;
    dispatch_outbox(&client, &machine.id, &store, &mut binding)
}

fn journal(store: &Database, binding: &RemoteSession) -> Result<(), String> {
    locked(store)?.save_remote_session(binding)
}
/// Commit durable state before changing the worker's view of pending commands.
fn commit(
    store: &Database,
    binding: &mut RemoteSession,
    next: RemoteSession,
) -> Result<(), String> {
    journal(store, &next)?;
    *binding = next;
    Ok(())
}
/// Commands are written before I/O. A lost response leaves the original ID for
/// Retry or restart recovery; the host's receipt is the only commit boundary.
fn dispatch_outbox(
    client: &monocode_core::remote::Connections,
    machine: &str,
    store: &Database,
    binding: &mut RemoteSession,
) -> Result<(), String> {
    while let Some(mut next) = binding.outbox.first().cloned() {
        if next["type"] != "create" && next["sessionId"].is_null() {
            next["sessionId"] = json!(
                binding
                    .session_id
                    .as_deref()
                    .ok_or("Remote session creation has not been confirmed")?
            );
            let mut durable = binding.clone();
            durable.outbox[0] = next.clone();
            commit(store, binding, durable)?;
        }
        if binding
            .uploads
            .iter()
            .any(|upload| Some(upload.command_id.as_str()) == next["commandId"].as_str())
        {
            return Err("Remote attachments have not finished uploading".into());
        }
        let receipt = match client.request(machine, "commands.dispatch", next.clone()) {
            Ok(receipt) => receipt,
            Err(error) => {
                if error.starts_with("Host rejected request:") {
                    let mut durable = binding.clone();
                    durable.rejected = Some(
                        json!({"error":error,"commands":binding.outbox,"uploads":binding.uploads}),
                    );
                    durable.outbox.clear();
                    durable.uploads.clear();
                    commit(store, binding, durable)?;
                }
                return Err(error);
            }
        };
        let id = receipt["sessionId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or("Host command receipt has no session identity")?;
        if receipt["commandId"] != next["commandId"] {
            return Err("Host returned a receipt for another command".into());
        }
        if next["type"] != "create" && binding.session_id.as_deref() != Some(id) {
            return Err("Host returned a receipt for another session".into());
        }
        if receipt["revision"].as_u64().is_none() {
            return Err("Host command receipt has no revision".into());
        }
        let mut durable = binding.clone();
        if next["type"] == "create" {
            durable.session_id = Some(id.into());
        }
        durable.outbox.remove(0);
        commit(store, binding, durable)?;
    }
    Ok(())
}
/// A mid-turn message on its way to the host.
struct PendingSteer {
    message: String,
    command: Value,
    /// In the outbox; its receipt has not arrived yet.
    attempted: bool,
}
fn host_rejected(error: &str) -> bool {
    error.starts_with("Host rejected request:")
}
/// The host refused a steer because its turn is over; the message goes as
/// the next turn.
fn turn_finished(error: &str) -> bool {
    host_rejected(error)
        && (error.contains("has finished") || error.contains("finished or replaced turn"))
}
/// The host refused a send because one of its turns is running.
fn host_turn_running(error: &str) -> bool {
    host_rejected(error)
        && (error.contains("already running") || error.contains("Wait for the current turn"))
}
/// Whether a `configure` would change nothing the host's recent sync shows.
fn same_configuration(configure: &Value, snapshot: &Value) -> bool {
    let session = &snapshot["session"];
    configure["model"] == session["model"]
        && configure["modelSettings"] == session["modelSettings"]
        && configure["runtimeMode"] == session["runtimeMode"]
}
/// Writes the observer's part of a remote session into the stored record:
/// the turn's state and the host's metadata. Local choices made meanwhile,
/// such as a pin or an archive, stay as stored.
fn journal_observed(store: &Database, binding: &RemoteSession) -> Result<(), String> {
    let store = locked(store)?;
    let mut stored = store
        .remote_session(binding.summary.id)?
        .unwrap_or_else(|| binding.clone());
    stored.session_id = binding.session_id.clone();
    stored.outbox = binding.outbox.clone();
    stored.uploads = binding.uploads.clone();
    stored.rejected = binding.rejected.clone();
    stored.running = binding.running;
    stored.needs_input = binding.needs_input;
    stored.orchestration = binding.orchestration.clone();
    stored.summary.title = binding.summary.title.clone();
    stored.summary.provider_id = binding.summary.provider_id.clone();
    stored.summary.updated_at = binding.summary.updated_at;
    stored.summary.has_messages |= binding.summary.has_messages;
    if let Some(enabled) = binding
        .orchestration
        .as_ref()
        .and_then(|o| o["enabled"].as_bool())
    {
        let mut settings = store
            .agent_settings(binding.summary.id)?
            .unwrap_or_default();
        if settings.orchestrator_enabled != enabled {
            settings.orchestrator_enabled = enabled;
            store.save_agent_settings(binding.summary.id, &settings)?;
        }
    }
    store.save_remote_session(&stored)
}
fn take_pending(pending: &mut Vec<PendingSteer>, command_id: &str) -> Option<String> {
    let index = pending
        .iter()
        .position(|steer| steer.command["commandId"].as_str() == Some(command_id))?;
    Some(pending.remove(index).message)
}
/// Removes a steer from both queues, returning its message.
fn take_steer(
    pending: &mut Vec<PendingSteer>,
    binding: &mut RemoteSession,
    command_id: &str,
) -> Option<String> {
    binding
        .outbox
        .retain(|queued| queued["commandId"].as_str() != Some(command_id));
    binding
        .uploads
        .retain(|upload| upload.command_id != command_id);
    take_pending(pending, command_id)
}
/// Sends one command and checks its receipt.
fn dispatch_command(
    client: &monocode_core::remote::Connections,
    machine: &str,
    binding: &RemoteSession,
    command: &Value,
) -> Result<(), String> {
    let receipt = client.request(machine, "commands.dispatch", command.clone())?;
    if receipt["commandId"] != command["commandId"] {
        return Err("Host returned a receipt for another command".into());
    }
    if receipt["sessionId"].as_str() != binding.session_id.as_deref() {
        return Err("Host returned a receipt for another session".into());
    }
    Ok(())
}
/// Commands an observed turn sends itself. A send waiting for its receipt is
/// left to an explicit Retry, so observing never replays it.
fn observer_command(command: &Value) -> bool {
    matches!(
        command["type"].as_str(),
        Some("steer" | "approve" | "answer" | "cancel")
    )
}
/// Sends a running turn's own queued commands in order until one gets no
/// answer, which keeps its ID for the next sync. A refused command leaves
/// the queue: a steer refused because the turn finished goes as the next
/// turn, another refused steer fails, and a refused decision is moot.
fn flush_observed(
    client: &monocode_core::remote::Connections,
    machine: &str,
    binding: &mut RemoteSession,
    pending: &mut Vec<PendingSteer>,
    next: &mut Update,
) {
    let mut index = 0;
    while let Some(command) = binding.outbox.get(index).cloned() {
        if !observer_command(&command) {
            index += 1;
            continue;
        }
        let command_id = command["commandId"].as_str().unwrap_or_default().to_owned();
        if binding
            .uploads
            .iter()
            .any(|upload| upload.command_id == command_id)
        {
            break;
        }
        let steer = command["type"] == "steer";
        match dispatch_command(client, machine, binding, &command) {
            Ok(()) => {
                binding.outbox.remove(index);
                if steer && let Some(message) = take_pending(pending, &command_id) {
                    next.follow_up_delivered.push(message);
                }
            }
            Err(error) if host_rejected(&error) => {
                binding.outbox.remove(index);
                binding
                    .uploads
                    .retain(|upload| upload.command_id != command_id);
                if steer && let Some(message) = take_pending(pending, &command_id) {
                    if turn_finished(&error) {
                        next.follow_up_deferred.push(message);
                    } else {
                        next.follow_up_errors.push((message, error));
                    }
                }
            }
            Err(_) => break,
        }
    }
}
/// Settles mid-turn messages when observation ends. One never sent goes as
/// the next turn. One sent without an answer may have reached the agent, so
/// it is reported instead of being sent twice.
fn settle_unsent(
    pending: &mut Vec<PendingSteer>,
    binding: &mut RemoteSession,
) -> (Vec<String>, Vec<(String, String)>) {
    let mut deferred = Vec::new();
    let mut unconfirmed = Vec::new();
    for steer in pending.drain(..) {
        let command_id = steer.command["commandId"].as_str().unwrap_or_default();
        binding
            .outbox
            .retain(|queued| queued["commandId"].as_str() != Some(command_id));
        binding
            .uploads
            .retain(|upload| upload.command_id != command_id);
        if steer.attempted {
            unconfirmed.push((
                steer.message,
                "The host did not confirm this message before the turn ended. Check the conversation before sending it again.".into(),
            ));
        } else {
            deferred.push(steer.message);
        }
    }
    (deferred, unconfirmed)
}
const MAX_ATTACHMENT_BYTES: u64 = 20 * 1024 * 1024;
const ATTACHMENT_CHUNK_BYTES: usize = 512 * 1024;

fn attachment_type(path: &std::path::Path) -> (&'static str, &'static str) {
    if let Some(mime) = monocode_core::composer::detected_image_mime(path) {
        return (mime, "image");
    }
    match path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "png" => ("image/png", "image"),
        "jpg" | "jpeg" => ("image/jpeg", "image"),
        "webp" => ("image/webp", "image"),
        "gif" => ("image/gif", "image"),
        "wav" => ("audio/wav", "audio"),
        "mp3" => ("audio/mpeg", "audio"),
        "m4a" => ("audio/mp4", "audio"),
        "pdf" => ("application/pdf", "file"),
        _ => ("application/octet-stream", "file"),
    }
}
/// Reserves host references locally so the whole send can be journaled before
/// any attachment bytes leave this desktop. The local paths never go on wire.
fn prepare_attachments(
    files: &[std::path::PathBuf],
    command_id: &str,
) -> Result<(Vec<Value>, Vec<RemoteUpload>), String> {
    if files.len() > 20 {
        return Err("Too many attachments (20 maximum)".into());
    }
    let mut references = Vec::new();
    let mut uploads = Vec::new();
    for path in files {
        let metadata =
            std::fs::metadata(path).map_err(|e| format!("Cannot read {}: {e}", path.display()))?;
        if !metadata.is_file() {
            return Err(format!("{} is not a file", path.display()));
        }
        let size = metadata.len();
        if size > MAX_ATTACHMENT_BYTES {
            return Err(format!(
                "{} is too large to send to a remote machine (20 MB maximum)",
                path.display()
            ));
        }
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|name| !name.trim().is_empty() && name.encode_utf16().count() <= 255)
            .ok_or("Invalid attachment file name")?;
        let id = monocode_core::remote::protocol::new_attachment_id();
        let (mime, kind) = attachment_type(path);
        references.push(json!({"id":id,"name":name,"size":size,"mimeType":mime,"kind":kind}));
        uploads.push(RemoteUpload {
            command_id: command_id.into(),
            id,
            path: path.clone(),
            size,
        });
    }
    Ok((references, uploads))
}
fn prepare_for_session(
    client: &monocode_core::remote::Connections,
    machine: &str,
    environment: &str,
    files: &[std::path::PathBuf],
    command_id: &str,
) -> Result<(Vec<Value>, Vec<RemoteUpload>), String> {
    if files.len() > 20 {
        return Err("Too many attachments (20 maximum)".into());
    }
    let mut references = Vec::new();
    let mut uploads = Vec::new();
    for path in files {
        let source = path.to_string_lossy();
        if monocode_core::remote::attachments::is_attachment_source(&source) {
            let source = monocode_core::remote::attachments::parse_source(&source)
                .ok_or("Invalid remote attachment")?;
            if source.environment != environment {
                return Err("Attachment belongs to another machine".into());
            }
            let snapshot = client.load_session(machine, &source.session, None)?;
            let file = snapshot["session"]["blocks"]
                .as_array()
                .into_iter()
                .flatten()
                .flat_map(|block| block["attachments"].as_array().into_iter().flatten())
                .find(|file| {
                    file["id"].as_str() == Some(source.id.as_str())
                        && file["size"].as_u64() == Some(source.size as u64)
                })
                .ok_or("Original remote attachment is no longer available")?;
            let mut reference = json!({});
            for key in ["id", "name", "mimeType", "kind", "size"] {
                reference[key] = file[key].clone();
            }
            references.push(reference);
        } else {
            let (files, pending) = prepare_attachments(std::slice::from_ref(path), command_id)?;
            references.extend(files);
            uploads.extend(pending);
        }
    }
    Ok((references, uploads))
}

fn upload_pending(
    client: &monocode_core::remote::Connections,
    machine: &str,
    store: &Database,
    binding: &mut RemoteSession,
) -> Result<(), String> {
    while let Some(upload) = binding.uploads.first().cloned() {
        let mut file = std::fs::File::open(&upload.path)
            .map_err(|e| format!("Cannot read {}: {e}", upload.path.display()))?;
        let metadata = file.metadata().map_err(|e| e.to_string())?;
        if !metadata.is_file()
            || metadata.len() != upload.size
            || upload.size > MAX_ATTACHMENT_BYTES
        {
            return Err(
                "Attachment changed before upload. Restore the original file before retrying."
                    .into(),
            );
        }
        let mut offset = 0u64;
        loop {
            let mut data = vec![0; ATTACHMENT_CHUNK_BYTES];
            let read = file.read(&mut data).map_err(|e| e.to_string())?;
            data.truncate(read);
            if read == 0 && offset > 0 {
                break;
            }
            let expected = offset + read as u64;
            if expected > upload.size {
                return Err("Attachment changed during upload".into());
            }
            let reply = client.request(machine,"attachments.upload",json!({"id":upload.id,"offset":offset,"size":upload.size,"data":STANDARD.encode(&data)}))?;
            if reply["offset"].as_u64() != Some(expected) {
                return Err("Host returned an invalid attachment offset".into());
            }
            offset = expected;
            if read == 0 {
                break;
            }
        }
        if offset != upload.size {
            return Err("Attachment changed during upload".into());
        }
        let mut durable = binding.clone();
        durable.uploads.remove(0);
        commit(store, binding, durable)?;
    }
    Ok(())
}
fn accounting(
    snapshot: &Value,
) -> (
    Option<monocode_core::context::Usage>,
    Option<monocode_core::agent::TurnMetrics>,
) {
    let context = snapshot["session"]
        .get("context")
        .cloned()
        .and_then(|value| serde_json::from_value(value).ok());
    let metrics = snapshot["session"]["blocks"]
        .as_array()
        .into_iter()
        .flatten()
        .rev()
        .find(|block| block["role"] == "user" && block["draft"] != true)
        .and_then(|block| block.get("turnMetrics"))
        .cloned()
        .and_then(|value| serde_json::from_value(value).ok());
    (context, metrics)
}

pub(crate) fn question(snapshot: &Value) -> Option<Question> {
    let prompt = &snapshot["session"]["pendingQuestion"];
    let id = prompt["requestId"].as_i64()?;
    let items = prompt["questions"]
        .as_array()?
        .iter()
        .map(|item| QuestionItem {
            id: item["id"].as_str().unwrap_or("").into(),
            prompt: item["prompt"].as_str().unwrap_or("").into(),
            multiple: item["multiSelect"] == true,
            allow_custom: item["allowCustom"] == true,
            options: item["options"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|option| QuestionOption {
                    id: option["id"].as_str().unwrap_or("").into(),
                    label: option["label"].as_str().unwrap_or("").into(),
                    description: option["description"].as_str().unwrap_or("").into(),
                })
                .collect(),
        })
        .collect();
    Some(Question {
        id: id.to_string(),
        title: prompt["title"].as_str().unwrap_or("Question").into(),
        items,
        auto_resolve_at: prompt["autoResolveAt"].as_u64(),
    })
}
pub(crate) fn approvals(snapshot: &Value) -> Vec<Approval> {
    snapshot["session"]["blocks"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|block| {
            let approval = &block["approval"];
            if !approval.is_object()
                || approval
                    .get("decided")
                    .is_some_and(|value| !value.is_null())
            {
                return None;
            }
            Some(Approval {
                id: approval["requestId"].as_i64()?.to_string(),
                title: block["tool"]["title"]
                    .as_str()
                    .or(block["text"].as_str())
                    .unwrap_or("Approval required")
                    .into(),
                detail: block["tool"]["preview"]["title"]
                    .as_str()
                    .or(block["tool"]["detail"].as_str())
                    .unwrap_or("")
                    .into(),
                // Hosts mark the requests their agent can allow for the rest
                // of its session, and what that allows.
                can_remember: approval["canRemember"] == true,
                remembers: approval["remembers"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|rule| rule.as_str().map(str::to_owned))
                    .collect(),
            })
        })
        .collect()
}
fn reply(question: &Question, answers: Vec<Vec<String>>) -> Value {
    let mut selected = serde_json::Map::new();
    let mut custom = serde_json::Map::new();
    for (item, values) in question.items.iter().zip(answers) {
        let mut ids = vec![];
        for value in values {
            if let Some(option) = item
                .options
                .iter()
                .find(|option| option.id == value)
                .or_else(|| item.options.iter().find(|option| option.label == value))
            {
                ids.push(option.id.clone());
            } else if item.allow_custom {
                custom.insert(item.id.clone(), json!(value));
            }
        }
        if !ids.is_empty() {
            selected.insert(item.id.clone(), json!(ids));
        }
    }
    json!({"kind":"answered","answers":selected,"custom":custom})
}
/// Threads that may reach the app from their remote turn: leads, and threads
/// that may still delegate. Agents, background text-only jobs and read-only
/// turns may not.
fn remote_app_access(settings: &Settings) -> bool {
    !settings.text_only
        && ((settings.orchestrator_enabled && settings.mono.is_none() && !settings.master)
            || super::may_delegate(settings))
}
fn has_capability(descriptor: &Value, capability: &str) -> bool {
    descriptor["capabilities"]
        .as_array()
        .is_some_and(|all| all.iter().any(|c| c == capability))
}
fn is_unsupported_method_error(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("unsupported host method")
        || lower.contains("unknown method")
        || lower.contains("method not found")
}
/// When the host provides `pendingAppRequests` on `sessions.sync`, only poll
/// `app.pending` when requests are waiting. Older hosts omit the hint.
fn should_poll_app_pending(snapshot: &Value) -> bool {
    match snapshot.get("pendingAppRequests") {
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(count)) => count.as_u64().unwrap_or(0) > 0,
        _ => true,
    }
}
fn is_placeholder_title(title: &str) -> bool {
    let trimmed = title.trim();
    trimmed.is_empty()
        || trimmed == "New chat"
        || trimmed.ends_with(" · New chat")
        || trimmed == "Remote session"
        || trimmed == "New remote session"
        || (trimmed.starts_with("New ") && trimmed.ends_with(" session"))
}
/// The app instructions this turn's agent reads ahead of the prompt, as a
/// local turn gets them, naming the host's own CLI. None when the host cannot
/// relay app calls, for native slash commands, and for threads without access.
fn app_context(
    settings: &Settings,
    prompt: &str,
    descriptor: &Value,
) -> Result<Option<String>, String> {
    if has_capability(
        descriptor,
        monocode_core::remote::protocol::HOST_ORCHESTRATION_CAPABILITY,
    ) {
        return Ok(None);
    }
    let cli = descriptor["appCli"].as_str().filter(|_| {
        has_capability(
            descriptor,
            monocode_core::remote::protocol::HOST_APP_ACCESS_CAPABILITY,
        )
    });
    let Some(cli) = cli else {
        if settings.orchestrator {
            return Err(
                "Update MonoCode Host in Connections settings to use Orchestrator on this machine."
                    .into(),
            );
        }
        return Ok(None);
    };
    if prompt.trim_start().starts_with('/') || !remote_app_access(settings) {
        return Ok(None);
    }
    Ok(Some(if settings.orchestrator_enabled {
        monocode_core::orchestration::lead_context(cli, settings.orchestrator)
    } else {
        monocode_core::orchestration::delegation_hint(cli)
    }))
}
/// Hand one call an agent made through its host to the app, as the app's own
/// bridge does for a local turn, and send the answer back. The caller is the
/// desktop session that follows the turn, so the app checks it like one of
/// its own calls.
fn relay_app_call(
    client: &Arc<monocode_core::remote::Connections>,
    machine: &str,
    host_session: &str,
    session: i64,
    bridge_id: Option<u64>,
    request: &Value,
) {
    let Some(call_id) = request["id"].as_str().map(str::to_owned) else {
        return;
    };
    let (client, machine, host_session) =
        (client.clone(), machine.to_owned(), host_session.to_owned());
    let (request_id, action, input) = (
        request["requestId"].as_str().unwrap_or_default().to_owned(),
        request["action"].as_str().unwrap_or_default().to_owned(),
        request["input"].clone(),
    );
    std::thread::spawn(move || {
        let answer = if request_id.is_empty() || action.is_empty() || !input.is_object() {
            Err("Invalid app request".to_owned())
        } else {
            let (reply, result) = std::sync::mpsc::channel();
            monocode_core::mono::bridge::relay_remote(
                bridge_id,
                monocode_core::mono::bridge::Call {
                    session,
                    request_id,
                    action,
                    input,
                    reply,
                },
            )
            .and_then(|()| {
                result
                    .recv_timeout(Duration::from_secs(60))
                    .unwrap_or_else(|_| {
                        Err("App request timed out; retry using the same request ID".into())
                    })
            })
        };
        let mut params = json!({"sessionId": host_session, "id": call_id});
        match answer {
            Ok(result) => {
                params["ok"] = json!(true);
                params["result"] = result;
            }
            Err(error) => {
                params["ok"] = json!(false);
                params["error"] = json!(error);
            }
        }
        let _ = client.request(&machine, "app.reply", params);
    });
}
pub(crate) fn run(
    summary: Session,
    prompt: String,
    settings: Settings,
    controls: std::sync::mpsc::Receiver<Control>,
    store: Database,
    cancel: Arc<AtomicBool>,
    tx: async_channel::Sender<Update>,
) {
    match monocode_core::remote::default_connections() {
        Ok(client) => run_with_client(
            client, summary, prompt, settings, controls, store, cancel, tx,
        ),
        Err(error) => {
            let _ = tx.send_blocking(update(error, true));
        }
    }
}
#[allow(
    clippy::too_many_arguments,
    reason = "Mirrors the turn worker inputs while injecting the remote transport for isolation"
)]
pub(crate) fn run_with_client(
    client: Arc<monocode_core::remote::Connections>,
    summary: Session,
    prompt: String,
    mut settings: Settings,
    controls: std::sync::mpsc::Receiver<Control>,
    store: Database,
    cancel: Arc<AtomicBool>,
    tx: async_channel::Sender<Update>,
) {
    let mut latest_rows = Vec::new();
    let result = (|| -> Result<(), String> {
        if tx.is_closed() {
            return Ok(());
        }
        let operation = operation_lock(&store, summary.id);
        let guard = operation
            .lock()
            .map_err(|_| "Remote session is unavailable")?;
        let mut binding = locked(&store)?
            .remote_session(summary.id)?
            .ok_or("Remote session no longer exists")?;
        let action = settings
            .remote_action
            .take()
            .unwrap_or_else(|| json!({"type":"send"}));
        let attaching = action["type"] == "attach";
        let retrying = action["type"] == "retry";
        let bridge_id = settings.app_bridge_id;
        let mut handed_off = false;
        // Whether this turn's agent may call the app through its host. A
        // re-observed turn keeps the grant its send carried.
        let mut relay = remote_app_access(&settings);
        if !attaching
            && let Some(recovery) = binding
                .rejected
                .as_ref()
                .filter(|value| value["legacyRecovery"] == true)
        {
            return Err(recovery["error"]
                .as_str()
                .unwrap_or("Older pending requests need recovery in the original desktop app.")
                .into());
        }
        let machine = binding.machine(&client)?;
        if !attaching && !retrying {
            if !binding.outbox.is_empty() {
                return Err("A remote command needs confirmation. Choose Retry before sending another message.".into());
            }
            if settings.operator {
                return Err("Operator is not available on remote projects".into());
            }
            if settings
                .model
                .as_deref()
                .is_none_or(|value| value.trim().is_empty())
            {
                let models =
                    monocode_core::catalog::remote_models(&summary.cwd, &summary.provider)?;
                if let Some(model) = models
                    .iter()
                    .find(|model| model.default)
                    .or_else(|| models.first())
                {
                    settings.model = Some(model.id.clone());
                    if settings.effort.is_none() {
                        settings.effort = model.default_effort.clone();
                    }
                    for control in &model.controls {
                        settings
                            .model_settings
                            .entry(control.id.clone())
                            .or_insert_with(|| control.current.clone());
                    }
                }
            }
            // Fetch environment capabilities once. If the host is unreachable,
            // journal the command for Retry and recompute context/appAccess
            // once `environment.describe` succeeds during retry (no duplicate call).
            // A descriptor from the last half minute is current enough; a
            // send no longer waits for its own describe round trip.
            let described = client.describe(&machine.id, Duration::from_secs(30));
            let host_orchestration = described.as_ref().is_ok_and(|descriptor| {
                has_capability(
                    descriptor,
                    monocode_core::remote::protocol::HOST_ORCHESTRATION_CAPABILITY,
                )
            });
            let context = match &described {
                Ok(_) if host_orchestration => None,
                Ok(descriptor) => app_context(&settings, &prompt, descriptor)?,
                Err(_) => None,
            };
            if binding.session_id.is_none() {
                let mut create = command("create", None);
                create["projectId"] = json!(binding.project.project_id);
                create["harness"] = json!(summary.provider);
                create["model"] = json!(host_model(&summary.provider, settings.model.as_deref())?);
                create["modelSettings"] = json!(model_settings(&summary.provider, &settings));
                create["runtimeMode"] = json!(settings.access.id());
                if !is_placeholder_title(&binding.summary.title) {
                    create["title"] = json!(binding.summary.title);
                }
                if let Some(agent_of) = &binding.agent_of {
                    create["agentOf"] = json!(agent_of);
                }
                if let Some(path) = &settings.worktree_cwd {
                    let remote = monocode_core::remote::parse_remote_path(path)
                        .ok_or("Invalid remote worktree")?;
                    if remote.environment_id != binding.project.environment_id {
                        return Err("Worktree belongs to another machine".into());
                    }
                    create["worktreeCwd"] = json!(remote.host_path);
                }
                binding.outbox.push(create);
            } else {
                let session = binding.session_id.clone().unwrap_or_default();
                let configure = configure_command(&summary.provider, &settings, &session)?;
                // Skip the round trip when the host's sync from moments ago
                // already shows these settings.
                let current =
                    client.recent_snapshot(&machine.id, &session, Duration::from_secs(10));
                if !current.is_some_and(|snapshot| same_configuration(&configure, &snapshot)) {
                    binding.outbox.push(configure);
                }
            }
            let operation = action["type"].as_str().unwrap_or("send");
            let operation = if prompt.trim() == "/compact" {
                "compact"
            } else {
                operation
            };
            let mut send = command(operation, binding.session_id.as_deref());
            if matches!(operation, "send" | "draft") {
                send["text"] = json!(prompt);
                if settings.internal_message && operation == "send" {
                    send["internal"] = json!(true);
                    send["origin"] = json!("orchestration");
                }
                let (references, uploads) = prepare_for_session(
                    &client,
                    &machine.id,
                    &binding.project.environment_id,
                    &settings.attachments,
                    send["commandId"]
                        .as_str()
                        .ok_or("Remote command identity is missing")?,
                )?;
                send["attachments"] = json!(references);
                binding.uploads.extend(uploads);
                if settings.plan {
                    send["intent"] = json!("plan");
                }
                if host_orchestration && operation == "send" {
                    if settings.plan {
                        send["mode"] = json!("plan");
                    } else if settings.orchestrator || settings.orchestrator_enabled {
                        send["mode"] = json!("orchestrator");
                    }
                }
                // The agent reads the app instructions; the transcript keeps
                // only what the user wrote, as in local turns.
                if let Some(context) = context.as_ref().filter(|_| operation == "send") {
                    send["context"] = json!(context);
                    send["appAccess"] = json!(true);
                }
                // A continued chat's recap goes out with its first message.
                // Hosts without sessions.handoff would drop it and send only
                // the typed text.
                if let Some((handoff, source)) = settings
                    .handoff
                    .as_ref()
                    .filter(|_| operation == "send")
                    .and_then(|handoff| Some((handoff, handoff.continued.as_ref()?)))
                {
                    let descriptor = described.as_ref().map_err(Clone::clone)?;
                    if !has_capability(descriptor, "sessions.handoff") {
                        return Err("Update MonoCode Host in Connections settings to continue a chat on this machine.".into());
                    }
                    let mut value = json!({
                        "from": handoff.from,
                        "brief": handoff.brief,
                        "source": source.title,
                    });
                    if let Some(id) = locked(&store)?
                        .remote_session(source.session)?
                        .and_then(|source| source.session_id)
                    {
                        value["sourceId"] = json!(id);
                    }
                    send["handoff"] = value;
                    handed_off = true;
                }
                for key in ["draftBlockId", "planBlockId", "intent", "mode"] {
                    if let Some(value) = action.get(key) {
                        send[key] = value.clone();
                    }
                }
            } else if operation == "removeDraft" {
                send["draftBlockId"] = action["draftBlockId"].clone();
            }
            relay =
                send["appAccess"] == true || (host_orchestration && remote_app_access(&settings));
            binding.outbox.push(send);
            binding.rejected = None;
            binding.summary.has_messages = true;
            binding.summary.updated_at = monocode_core::time::now_ms();
            journal(&store, &binding)?;
            let descriptor = described?;
            if !descriptor["providers"].as_array().is_some_and(|providers| {
                providers
                    .iter()
                    .any(|provider| provider.as_str() == Some(&summary.provider))
            }) {
                return Err(format!(
                    "{} is not installed on this machine",
                    summary.provider
                ));
            }
        } else if retrying {
            // Recompute context/appAccess (or host orchestration mode) once
            // `environment.describe` succeeds after a disconnect before dispatch.
            let descriptor = client.request(&machine.id, "environment.describe", json!({}))?;
            if !descriptor["providers"].as_array().is_some_and(|providers| {
                providers
                    .iter()
                    .any(|provider| provider.as_str() == Some(&summary.provider))
            }) {
                return Err(format!(
                    "{} is not installed on this machine",
                    summary.provider
                ));
            }
            let host_orchestration = has_capability(
                &descriptor,
                monocode_core::remote::protocol::HOST_ORCHESTRATION_CAPABILITY,
            );
            let mut updated_outbox = false;
            for queued in &mut binding.outbox {
                if queued["type"] != "send" {
                    continue;
                }
                if host_orchestration {
                    if queued.get("mode").is_none() {
                        if queued["intent"] == "plan" || settings.plan {
                            queued["mode"] = json!("plan");
                            updated_outbox = true;
                        } else if settings.orchestrator || settings.orchestrator_enabled {
                            queued["mode"] = json!("orchestrator");
                            updated_outbox = true;
                        }
                    }
                    relay = remote_app_access(&settings);
                } else if queued.get("appAccess").is_none() {
                    let text = queued["text"].as_str().unwrap_or("");
                    if let Some(context) = app_context(&settings, text, &descriptor)? {
                        queued["context"] = json!(context);
                        queued["appAccess"] = json!(true);
                        updated_outbox = true;
                    }
                    relay = queued["appAccess"] == true;
                } else {
                    relay = queued["appAccess"] == true;
                }
            }
            if updated_outbox {
                journal(&store, &binding)?;
            }
        }
        let mut requeued = None;
        if !attaching {
            upload_pending(&client, &machine.id, &store, &mut binding)?;
            if let Err(error) = dispatch_outbox(&client, &machine.id, &store, &mut binding) {
                // The host was already running a turn this desktop had not
                // seen (started from a phone, by the host, or before a
                // reconnect). The message joins the queue and steers that turn
                // instead of failing as a rejected send.
                let plain_send = action["type"] == "send"
                    && action.get("draftBlockId").is_none()
                    && action.get("planBlockId").is_none()
                    && !handed_off
                    && prompt.trim() != "/compact";
                if !retrying && plain_send && host_turn_running(&error) {
                    binding.rejected = None;
                    binding.outbox.clear();
                    binding.uploads.clear();
                    journal(&store, &binding)?;
                    requeued = Some((
                        prompt.clone(),
                        settings.attachments.clone(),
                        settings.internal_message,
                    ));
                    relay = remote_app_access(&settings);
                } else {
                    return Err(error);
                }
            }
        }
        if handed_off {
            // The host holds the recap now; the composer card goes.
            let store = locked(&store)?;
            let mut persisted = store.agent_settings(summary.id)?.unwrap_or_default();
            persisted.handoff = None;
            store.save_agent_settings(summary.id, &persisted)?;
            let mut cleared = update("Working…", false);
            cleared.handoff = Some(None);
            tx.send_blocking(cleared).map_err(|_| "Window closed")?;
        }
        drop(guard);
        let id = binding
            .session_id
            .clone()
            .ok_or("No remote session has been started")?;
        let session_wake = client.session_wake(&machine.id, &id);
        let mut buffered_controls = std::collections::VecDeque::<Control>::new();
        let mut controls_disconnected = false;
        let mut known: Option<Value> = None;
        let mut seen_approvals = HashSet::new();
        let mut seen_questions = HashSet::new();
        let mut last_revision = None;
        let mut stopping_run = None::<String>;
        // Mid-turn messages on their way to the host, oldest first.
        let mut pending_steers = Vec::<PendingSteer>::new();
        let mut reported_outbox = None::<bool>;
        let mut journaled = serde_json::to_string(&binding).unwrap_or_default();
        let backoff_ms: &[u64] = if cfg!(test) {
            &[10, 10, 10, 10]
        } else {
            &[250, 500, 1000, 1500]
        };
        // The last transcript goes to the connection's cache, so the refresh
        // after this turn asks the host only for what changed.
        let keep = |snapshot: Option<Value>| {
            if let Some(snapshot) = snapshot {
                client.remember_snapshot(&machine.id, &id, Arc::new(snapshot));
            }
        };
        loop {
            // Cancel is explicit Stop. Dropping the desktop receiver simply
            // ends observation, leaving the host process and run untouched.
            if tx.is_closed() {
                keep(known);
                return Ok(());
            }
            let wake_gen = session_wake.generation();
            let snapshot = {
                let mut attempt = 0;
                loop {
                    match client.load_session(&machine.id, &id, known.as_ref()) {
                        Ok(snapshot) => break snapshot,
                        Err(error) => {
                            if tx.is_closed() {
                                keep(known);
                                return Ok(());
                            }
                            if attempt < backoff_ms.len() && !cancel.load(Ordering::Relaxed) {
                                std::thread::sleep(Duration::from_millis(backoff_ms[attempt]));
                                attempt += 1;
                                continue;
                            }
                            // Emit a non-finished detached status update instead of
                            // dropping straight to Idle (prevents false Finished wake-ups).
                            let mut detached =
                                update(format!("Disconnected from host: {error}"), true);
                            detached.detached = true;
                            detached.start = latest_rows.len();
                            (detached.follow_up_deferred, detached.follow_up_errors) =
                                settle_unsent(&mut pending_steers, &mut binding);
                            detached.outbox_pending = Some(!binding.outbox.is_empty());
                            let _ = journal_observed(&store, &binding);
                            let _ = tx.send_blocking(detached);
                            keep(known);
                            return Ok(());
                        }
                    }
                }
            };
            let revision = snapshot["revision"].as_u64();
            let running = snapshot["status"] == "running";
            let current_approvals = approvals(&snapshot);
            let current_question = question(&snapshot);
            let mut next = update(if running { "Working…" } else { "Ready" }, !running);
            // A running remote turn takes queued messages from here on. The
            // host holds one its agent cannot take yet and retries it.
            next.turn_ready = running;
            next.start = latest_rows.len();
            next.requeue = requeued.take();
            if let Some(orch) = snapshot
                .get("orchestration")
                .or_else(|| snapshot["session"].get("orchestration"))
                .filter(|value| !value.is_null())
            {
                binding.orchestration = Some(orch.clone());
                next.orchestration = Some(orch.clone());
            }
            if revision != last_revision {
                let mut projected = snapshot.clone();
                monocode_core::remote::attachments::qualify_snapshot(
                    &mut projected,
                    &binding.project.environment_id,
                    &id,
                );
                let (history, _) = monocode_core::store::Store::project_remote_history(&projected)?;
                let prefix = latest_rows
                    .iter()
                    .zip(&history.rows)
                    .take_while(|(known, next)| known == next)
                    .count();
                next.start = prefix;
                next.rows = history.rows[prefix..].to_vec();
                latest_rows = history.rows;
            }
            next.provider_id = snapshot["session"]["providerSessionId"]
                .as_str()
                .map(str::to_owned);
            next.model = snapshot["session"]["model"].as_str().map(str::to_owned);
            (next.context, next.metrics) = accounting(&snapshot);
            let current_ids: HashSet<_> = current_approvals.iter().map(|a| a.id.clone()).collect();
            next.approvals_resolved = seen_approvals.difference(&current_ids).cloned().collect();
            next.approvals = current_approvals
                .into_iter()
                .filter(|a| !seen_approvals.contains(&a.id))
                .collect();
            seen_approvals = current_ids;
            let question_ids: HashSet<_> = current_question.iter().map(|q| q.id.clone()).collect();
            next.questions_resolved = seen_questions.difference(&question_ids).cloned().collect();
            next.questions = current_question
                .iter()
                .filter(|q| !seen_questions.contains(&q.id))
                .cloned()
                .collect();
            seen_questions = question_ids;
            // Keep the selected desktop handle when creation's receipt binds a
            // new host session. Metadata refreshes find this binding by host ID.
            binding.running = running;
            binding.needs_input = !seen_approvals.is_empty() || !seen_questions.is_empty();
            let title = snapshot["session"]["title"]
                .as_str()
                .unwrap_or(&binding.summary.title)
                .to_owned();
            // Only a host change reaches the open view; it is never written back.
            if binding.summary.title != title {
                next.title = Some(title.clone());
            }
            binding.summary.title = title;
            binding.summary.provider_id = next.provider_id.clone();
            binding.summary.updated_at = snapshot["updatedAt"]
                .as_u64()
                .unwrap_or(binding.summary.updated_at);
            // Take what the composer handed over since the last sync, even
            // when the turn just ended, so no message is dropped here.
            while let Some(control) = buffered_controls
                .pop_front()
                .or_else(|| controls.try_recv().ok())
            {
                if let Decision::Steer(message) = &control.decision {
                    // sessions.steer: the host records the message in the
                    // transcript and the agent reads it now.
                    let mut steer = command("steer", Some(&id));
                    steer["runId"] = snapshot["runId"].clone();
                    steer["text"] = json!(message.text);
                    if message.internal {
                        steer["internal"] = json!(true);
                        steer["origin"] = json!("orchestration");
                    }
                    match prepare_for_session(
                        &client,
                        &machine.id,
                        &binding.project.environment_id,
                        &message.attachments,
                        steer["commandId"].as_str().unwrap_or_default(),
                    ) {
                        Ok((references, uploads)) => {
                            if !references.is_empty() {
                                steer["attachments"] = json!(references);
                            }
                            binding.uploads.extend(uploads);
                            pending_steers.push(PendingSteer {
                                message: message.id.clone(),
                                command: steer,
                                attempted: false,
                            });
                        }
                        Err(error) => next.follow_up_errors.push((message.id.clone(), error)),
                    }
                    continue;
                }
                if !running {
                    // The turn these answered has ended.
                    continue;
                }
                let mut decision = command("approve", Some(&id));
                decision["runId"] = snapshot["runId"].clone();
                let Ok(request) = control.id.parse::<i64>() else {
                    continue;
                };
                decision["requestId"] = json!(request);
                match control.decision {
                    Decision::Allow => decision["decision"] = json!("allow"),
                    // Offered only where the host marked the request
                    // `canRemember`; any other request takes it as allow.
                    Decision::Session => decision["decision"] = json!("session"),
                    Decision::Deny
                        if current_question
                            .as_ref()
                            .is_some_and(|q| q.id == control.id) =>
                    {
                        decision["type"] = json!("answer");
                        decision["reply"] = json!({"kind":"skipped"});
                    }
                    Decision::Deny => decision["decision"] = json!("deny"),
                    Decision::Answer(answers) => {
                        let Some(question) =
                            current_question.as_ref().filter(|q| q.id == control.id)
                        else {
                            continue;
                        };
                        decision["type"] = json!("answer");
                        decision["reply"] = reply(question, answers);
                    }
                    Decision::KeepOpen | Decision::StopAgent => continue,
                    Decision::Steer(_) => unreachable!("steers are handled above"),
                }
                binding.outbox.push(decision);
            }
            if running {
                if cancel.load(Ordering::Relaxed) && stopping_run.is_none() {
                    let run_id = snapshot["runId"]
                        .as_str()
                        .filter(|id| !id.is_empty())
                        .ok_or("Running host session has no run identity")?;
                    let mut stop = command("cancel", Some(&id));
                    stop["runId"] = json!(run_id);
                    binding.outbox.push(stop);
                    stopping_run = Some(run_id.into());
                }
                // Steers go out behind any command still waiting for its
                // receipt, in order.
                for steer in pending_steers.iter_mut().filter(|steer| !steer.attempted) {
                    steer.attempted = true;
                    binding.outbox.push(steer.command.clone());
                }
                // A file that did not upload fails only its own message.
                if let Err(error) = upload_pending(&client, &machine.id, &store, &mut binding) {
                    let failed = binding
                        .uploads
                        .first()
                        .map(|upload| upload.command_id.clone())
                        .unwrap_or_default();
                    if let Some(message) = take_steer(&mut pending_steers, &mut binding, &failed) {
                        next.follow_up_errors.push((message, error));
                    }
                }
                flush_observed(
                    &client,
                    &machine.id,
                    &mut binding,
                    &mut pending_steers,
                    &mut next,
                );
            } else {
                // The turn ended: a message it never received goes as the
                // next turn. One sent without an answer is asked about once
                // more; its repeated ID returns the host's first receipt.
                flush_observed(
                    &client,
                    &machine.id,
                    &mut binding,
                    &mut pending_steers,
                    &mut next,
                );
                let (deferred, unconfirmed) = settle_unsent(&mut pending_steers, &mut binding);
                next.follow_up_deferred.extend(deferred);
                next.follow_up_errors.extend(unconfirmed);
                // Decisions for the ended turn are moot.
                binding.outbox.retain(|queued| {
                    !matches!(
                        queued["type"].as_str(),
                        Some("approve" | "answer" | "cancel")
                    )
                });
            }
            let outbox_pending = !binding.outbox.is_empty();
            if reported_outbox != Some(outbox_pending) {
                next.outbox_pending = Some(outbox_pending);
                reported_outbox = Some(outbox_pending);
            }
            // The observer writes only what changed, merged into the stored
            // record, so a pin, archive or rename meanwhile is kept.
            let current = serde_json::to_string(&binding).unwrap_or_default();
            if current != journaled {
                journal_observed(&store, &binding)?;
                journaled = current;
            }
            tx.send_blocking(next).map_err(|_| "Window closed")?;
            last_revision = revision;
            // Drain pending relayed app calls (such as `agents.open` or
            // `agents.start { reveal: true }` queued right before turn end)
            // BEFORE exiting on `!running`.
            if relay && should_poll_app_pending(&snapshot) {
                match client.request(&machine.id, "app.pending", json!({"sessionId": id})) {
                    Ok(pending) => {
                        for request in pending["requests"].as_array().into_iter().flatten() {
                            relay_app_call(
                                &client,
                                &machine.id,
                                &id,
                                summary.id,
                                bridge_id,
                                request,
                            );
                        }
                    }
                    // Disable polling only when the host explicitly reports
                    // that `app.pending` is unsupported (never on transient errors).
                    Err(error) => {
                        if is_unsupported_method_error(&error) {
                            relay = false;
                        }
                    }
                }
            }
            if !running {
                keep(Some(snapshot));
                break;
            }
            known = Some(snapshot);
            let wait_deadline = std::time::Instant::now() + Duration::from_millis(750);
            let step = Duration::from_millis(8);
            while std::time::Instant::now() < wait_deadline {
                if tx.is_closed() {
                    keep(known);
                    return Ok(());
                }
                if cancel.load(Ordering::Relaxed) && stopping_run.is_none() {
                    break;
                }
                if session_wake.generation() != wake_gen {
                    break;
                }
                let remaining = wait_deadline.saturating_duration_since(std::time::Instant::now());
                if remaining.is_zero() {
                    break;
                }
                let slice = remaining.min(step);
                if controls_disconnected {
                    if session_wake.wait_timeout(wake_gen, slice) {
                        break;
                    }
                } else {
                    match controls.recv_timeout(slice) {
                        Ok(control) => {
                            buffered_controls.push_back(control);
                            break;
                        }
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                            controls_disconnected = true;
                        }
                    }
                }
            }
        }
        Ok(())
    })();
    if let Err(error) = result {
        let mut next = update(error.clone(), true);
        // Preserve any prior or optimistic rows; Conversation appends `error_row`
        // so desktop-side launch failures classify as Failed instead of Starting.
        next.start = latest_rows.len();
        next.error_row = Some(error);
        let _ = tx.send_blocking(next);
    }
}

#[cfg(test)]
mod tests;
