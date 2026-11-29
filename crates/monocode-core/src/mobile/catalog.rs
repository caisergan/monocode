//! The workspace catalog a phone polls, and the session pages it browses.
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

/// How many of a project's sessions the workspace poll carries; the sessions
/// sheet pages through the rest with `sessions.list`.
const RECENT_SESSIONS: usize = 20;
const SESSION_PAGE_MAX: usize = 100;

/// The workspace poll's sessions: each project's most recent, every busy one,
/// and every Mono's. `sessions` is newest first, as the catalog is sorted.
pub fn recent_sessions(sessions: &Value) -> Vec<Value> {
    let mut per_project: HashMap<&str, usize> = HashMap::new();
    sessions
        .as_array()
        .into_iter()
        .flatten()
        .filter(|session| {
            let count = per_project
                .entry(session["projectId"].as_str().unwrap_or(""))
                .or_default();
            *count += 1;
            *count <= RECENT_SESSIONS
                || session["busy"] == true
                || session["waiting"].is_string()
                || session["waiting"] == true
                || session["orchestration"]["live"] == true
                || session["monoId"].is_string()
        })
        .cloned()
        .collect()
}

/// Child agent sessions belonging to any returned lead session, plus any busy
/// or waiting child agents so phones can always navigate to live subagents.
pub fn recent_agent_sessions(recent_leads: &[Value], agent_sessions: &Value) -> Vec<Value> {
    let lead_ids: HashSet<&str> = recent_leads
        .iter()
        .filter_map(|s| s["id"].as_str())
        .collect();
    agent_sessions
        .as_array()
        .into_iter()
        .flatten()
        .filter(|agent| {
            agent["busy"] == true
                || agent["waiting"].is_string()
                || agent["waiting"] == true
                || agent["agentOf"]["sessionId"]
                    .as_str()
                    .is_some_and(|lead| lead_ids.contains(lead))
        })
        .cloned()
        .collect()
}

/// One page of a project's sessions, newest first, optionally matching a query
/// against title, model and branch.
pub fn session_page(sessions: &Value, params: &Value) -> Value {
    session_page_with_agents(sessions, None, params)
}

/// One page of a project's top-level sessions plus matching/child agent
/// sessions kept in `agentSessions` (out of top-level `sessions` so older
/// mobile apps stay uncluttered).
pub fn session_page_with_agents(
    sessions: &Value,
    agent_sessions: Option<&Value>,
    params: &Value,
) -> Value {
    let project = params["projectId"].as_str().unwrap_or("");
    let query = params["query"].as_str().unwrap_or("").trim().to_lowercase();
    let offset = params["offset"].as_u64().unwrap_or(0) as usize;
    let limit = (params["limit"].as_u64().unwrap_or(30) as usize).clamp(1, SESSION_PAGE_MAX);
    // The Sessions screen's filters: active since a time, and providers left out.
    let since = params["since"].as_f64().unwrap_or(0.0);
    let hidden: Vec<&str> = params["hiddenHarnesses"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    let matches_filters = |session: &&Value| -> bool {
        session["projectId"] == project
            && (since <= 0.0 || session["updatedAt"].as_f64().unwrap_or(0.0) >= since)
            && !session["harness"]
                .as_str()
                .is_some_and(|harness| hidden.contains(&harness))
            && (query.is_empty()
                || ["title", "model", "branch"].iter().any(|field| {
                    session[*field]
                        .as_str()
                        .is_some_and(|value| value.to_lowercase().contains(&query))
                })
                || session["agentOf"]["name"]
                    .as_str()
                    .is_some_and(|value| value.to_lowercase().contains(&query)))
    };
    let matches: Vec<&Value> = sessions
        .as_array()
        .into_iter()
        .flatten()
        .filter(matches_filters)
        .collect();
    let page: Vec<&Value> = matches.iter().skip(offset).take(limit).copied().collect();
    let mut reply = json!({
        "sessions": page,
        "hasMore": offset + page.len() < matches.len(),
    });
    if let Some(agents) = agent_sessions.and_then(Value::as_array) {
        let lead_ids: HashSet<&str> = page.iter().filter_map(|s| s["id"].as_str()).collect();
        let matched_agents: Vec<&Value> = agents
            .iter()
            .filter(|agent| {
                agent["projectId"] == project
                    && (agent["agentOf"]["sessionId"]
                        .as_str()
                        .is_some_and(|lead| lead_ids.contains(lead))
                        || (!query.is_empty() && matches_filters(agent)))
            })
            .collect();
        reply["agentSessions"] = json!(matched_agents);
    }
    reply
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn the_poll_carries_recent_sessions_and_pages_serve_the_rest() {
        let sessions: Vec<Value> = (0..30)
            .map(|i| json!({"id":format!("s{i}"),"projectId":"p","title":format!("Task {i}"),"busy":i == 25}))
            .chain([json!({"id":"m","projectId":"p","monoId":"mono"})])
            .collect();
        let sessions = json!(sessions);
        let recent = recent_sessions(&sessions);
        assert_eq!(recent.len(), RECENT_SESSIONS + 2);
        assert!(recent.iter().any(|s| s["id"] == "s25"));

        let page = session_page(&sessions, &json!({"projectId":"p","offset":28,"limit":10}));
        assert_eq!(page["sessions"].as_array().unwrap().len(), 3);
        assert_eq!(page["hasMore"], false);
        let page = session_page(&sessions, &json!({"projectId":"p","limit":2}));
        assert_eq!(page["hasMore"], true);
        let found = session_page(&sessions, &json!({"projectId":"p","query":"task 2"}));
        assert_eq!(found["sessions"].as_array().unwrap().len(), 11);
        let filtered: Vec<Value> = [
            json!({"id":"a","projectId":"p","harness":"claude","updatedAt":200}),
            json!({"id":"b","projectId":"p","harness":"codex","updatedAt":300}),
            json!({"id":"c","projectId":"p","harness":"claude","updatedAt":100}),
        ]
        .into();
        let filtered = json!(filtered);
        let ids = |params: Value| -> Vec<String> {
            session_page(&filtered, &params)["sessions"]
                .as_array()
                .unwrap()
                .iter()
                .map(|s| s["id"].as_str().unwrap().to_string())
                .collect()
        };
        assert_eq!(ids(json!({"projectId":"p","since":150})), ["a", "b"]);
        assert_eq!(
            ids(json!({"projectId":"p","hiddenHarnesses":["codex"]})),
            ["a", "c"]
        );
        assert!(
            session_page(&sessions, &json!({"projectId":"q"}))["sessions"]
                .as_array()
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn agent_sessions_stay_separate_and_follow_leads_or_search_matches() {
        let leads = json!([
            {"id":"lead-1","projectId":"p","title":"Refactor API","harness":"claude","updatedAt":200},
            {"id":"lead-2","projectId":"p","title":"Docs","harness":"codex","updatedAt":100}
        ]);
        let agents = json!([
            {"id":"ag-1","projectId":"p","title":"api: routes","harness":"claude","updatedAt":201,"agentOf":{"sessionId":"lead-1","name":"api"}},
            {"id":"ag-2","projectId":"p","title":"ui: banner","harness":"codex","updatedAt":101,"busy":true,"agentOf":{"sessionId":"lead-99","name":"ui"}}
        ]);
        let recent_agents = recent_agent_sessions(leads.as_array().unwrap(), &agents);
        assert_eq!(recent_agents.len(), 2);

        let page = session_page_with_agents(
            &leads,
            Some(&agents),
            &json!({"projectId":"p","limit":1}),
        );
        assert_eq!(page["sessions"].as_array().unwrap().len(), 1);
        assert_eq!(page["sessions"][0]["id"], "lead-1");
        assert_eq!(page["agentSessions"].as_array().unwrap().len(), 1);
        assert_eq!(page["agentSessions"][0]["id"], "ag-1");

        // Searching by agent name finds the agent even when the lead title does not match.
        let search = session_page_with_agents(
            &leads,
            Some(&agents),
            &json!({"projectId":"p","query":"banner"}),
        );
        assert!(search["sessions"].as_array().unwrap().is_empty());
        assert_eq!(search["agentSessions"].as_array().unwrap().len(), 1);
        assert_eq!(search["agentSessions"][0]["id"], "ag-2");
    }
}
