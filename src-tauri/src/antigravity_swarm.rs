//! Read Antigravity's native `.system_generated/swarm/` files for a session so
//! the Tauri web frontend can render the live Swarm Dock, Board, Topology, and
//! Member views from the exact same on-disk source as Native GPUI.
use serde::Serialize;
use std::{collections::HashMap, fs, path::PathBuf};

const MAX_TRANSCRIPT_TAIL_BYTES: usize = 256 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RawAntigravitySwarm {
    pub swarm_json: Option<String>,
    pub plan_json: Option<String>,
    pub members_json: Option<String>,
    pub board_jsonl: String,
    pub subagent_states: HashMap<String, String>,
    pub member_transcripts: HashMap<String, String>,
}

fn antigravity_data_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("AGY_DATA_DIR").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(dir));
    }
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
    Some(PathBuf::from(home).join(".gemini").join("antigravity-cli"))
}

fn read_tail(path: &PathBuf) -> Option<String> {
    let bytes = fs::read(path).ok()?;
    if bytes.len() <= MAX_TRANSCRIPT_TAIL_BYTES {
        return String::from_utf8(bytes).ok();
    }
    let slice = &bytes[bytes.len() - MAX_TRANSCRIPT_TAIL_BYTES..];
    let start = slice
        .iter()
        .position(|&b| b == b'\n')
        .map_or(0, |ix| ix + 1);
    Some(String::from_utf8_lossy(&slice[start..]).into_owned())
}

fn read_antigravity_swarm_sync(session_id: &str) -> Option<RawAntigravitySwarm> {
    let session_id = session_id.trim();
    if session_id.is_empty()
        || session_id.contains('/')
        || session_id.contains('\\')
        || session_id.contains("..")
    {
        return None;
    }
    let root = antigravity_data_dir()?;
    let brain = root.join("brain");
    let swarm_dir = brain
        .join(session_id)
        .join(".system_generated")
        .join("swarm");
    if !swarm_dir.is_dir() {
        return None;
    }
    let swarm_json = fs::read_to_string(swarm_dir.join("swarm.json")).ok();
    let plan_json = fs::read_to_string(swarm_dir.join("plan.json")).ok();
    let members_json = fs::read_to_string(swarm_dir.join("members.json")).ok();
    let board_jsonl = fs::read_to_string(swarm_dir.join("board.jsonl")).unwrap_or_default();

    let mut subagent_states = HashMap::new();
    let mut member_transcripts = HashMap::new();
    let subagents_dir = brain
        .join(session_id)
        .join(".system_generated")
        .join("subagents");

    if let Some(raw) = members_json.as_deref() {
        if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(raw) {
            if let Some(members) = parsed["members"].as_object() {
                for (name, member) in members {
                    let Some(cid) = member["conversation_id"].as_str() else {
                        continue;
                    };
                    if cid.is_empty()
                        || cid.contains('/')
                        || cid.contains('\\')
                        || cid.contains("..")
                    {
                        continue;
                    }
                    if let Ok(sub_raw) =
                        fs::read_to_string(subagents_dir.join(format!("{cid}.json")))
                    {
                        if let Ok(sub_val) = serde_json::from_str::<serde_json::Value>(&sub_raw) {
                            if let Some(state) = sub_val["state"].as_str() {
                                subagent_states.insert(name.clone(), state.to_owned());
                            }
                        }
                    }
                    let log_path = brain
                        .join(cid)
                        .join(".system_generated")
                        .join("logs")
                        .join("transcript.jsonl");
                    if let Some(tail) = read_tail(&log_path) {
                        member_transcripts.insert(name.clone(), tail);
                    }
                }
            }
        }
    }

    Some(RawAntigravitySwarm {
        swarm_json,
        plan_json,
        members_json,
        board_jsonl,
        subagent_states,
        member_transcripts,
    })
}

#[tauri::command]
pub async fn read_antigravity_swarm(
    session_id: String,
) -> Result<Option<RawAntigravitySwarm>, String> {
    tauri::async_runtime::spawn_blocking(move || read_antigravity_swarm_sync(&session_id))
        .await
        .map_err(|e| e.to_string())
}
