//! LiveAgentsPreview.tsx: the sidebar's card of working sessions across every
//! project, with a folded 24-hour Done section and Orchestrator tree grouping.
use super::*;

/// LiveAgentsPreview shows for a single chat in flight, too.
const LIVE_AGENT_MIN: usize = 1;
const ONE_HOUR_MS: u64 = 60 * 60 * 1_000;
const SIX_HOURS_MS: u64 = 6 * ONE_HOUR_MS;
// Tailwind amber-400, emerald-400, rose-400 and violet-400 (orchestrator lead tint).
const AMBER: u32 = 0xfbbf24;
const EMERALD: u32 = 0x34d399;
const ROSE: u32 = 0xf87171;
const LEAD_TINT: u32 = 0xa78bfa;

// Icon sizing and alignment grid shared across all Activity card row variants
// (Match Dock 12px scale: matches the 12px project mascots in the bottom dock).
const TITLE_ICON_SIZE: f32 = 12.;
const TITLE_ICON_GAP: f32 = 7.;
const TITLE_CONTENT_INDENT: f32 = TITLE_ICON_SIZE + TITLE_ICON_GAP;
const META_ICON_SIZE: f32 = 12.;
const SECONDARY_LINE_HEIGHT: f32 = 14.;
const STATUS_ICON_SIZE: f32 = 12.;
const ORCHESTRATOR_ICON_SIZE: f32 = 12.;
const DONE_CHECK_ICON_SIZE: f32 = 11.;
const SUB_PROVIDER_ICON_SIZE: f32 = 12.;
const SUB_STATUS_ICON_SIZE: f32 = 11.;
const SUB_ROW_LINE_HEIGHT: f32 = 16.;
const PILL_ALERT_ICON_SIZE: f32 = 11.;
const PILL_CHEVRON_ICON_SIZE: f32 = 9.5;
const CARD_PADDING_Y: f32 = 5.5;
const ROW_META_GAP: f32 = 3.;
/// Aligns `rail_branch_at`'s 6px vertical spine under the 12px title icon center
/// (`px_2()` = 8px + 12/2 = 14px; `8 + 6 = 14px`).
const TREE_RAIL_OFFSET_X: f32 = 8.;
/// `rail_branch_at`'s horizontal arm sits at `y = 6 + offset + 8 = 14 + offset`
/// (`tool-branch.svg` terminates at `y = 8`). Sub-agent rows render `24px` tall
/// (`py(3.5)` rounded to 4px + `16px` line height), so `14 + (-2) = 12` centers
/// the curve on the 14px provider mark (matching `rails.rs`: `2 + 28/2 = 16 = 14 + 2`).
const TREE_RAIL_BRANCH_OFFSET_Y: f32 = -2.;

#[derive(Clone, Copy, PartialEq, Eq, Default)]
pub(super) enum ActivityTab {
    #[default]
    Working,
    Done,
}

pub(super) struct LiveAgent {
    pub(super) id: i64,
    pub(super) cwd: String,
    pub(super) provider: String,
    pub(super) title: String,
    pub(super) activity: String,
    pub(super) started_at: Option<u64>,
    pub(super) needs_approval: bool,
}

/// A finished turn within the 24-hour window in the card's Done section.
pub(super) struct DoneAgent {
    pub(super) id: i64,
    pub(super) cwd: String,
    pub(super) provider: String,
    pub(super) title: String,
    pub(super) finished_at: u64,
    pub(super) duration_ms: Option<u64>,
    pub(super) unseen: bool,
    pub(super) backfilled: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum WorkingSubStatus {
    Running { started_at: Option<u64> },
    Approval,
    Done,
    Failed,
    Stopped,
    Queued,
}

struct WorkingSubagent {
    session: Option<i64>,
    handle: String,
    title: String,
    provider: String,
    status: WorkingSubStatus,
}

enum WorkingItem {
    Orchestrator {
        lead: LiveAgent,
        lead_is_working: bool,
        subagents: Vec<WorkingSubagent>,
        active_subagents: usize,
        has_approval: bool,
    },
    Direct(LiveAgent),
    OrphanSubagent {
        agent: LiveAgent,
        handle: String,
        lead_title: Option<String>,
    },
}

impl WorkingItem {
    fn needs_approval(&self) -> bool {
        match self {
            Self::Orchestrator {
                lead, has_approval, ..
            } => lead.needs_approval || *has_approval,
            Self::Direct(a) | Self::OrphanSubagent { agent: a, .. } => a.needs_approval,
        }
    }
    fn started_at(&self) -> Option<u64> {
        match self {
            Self::Orchestrator { lead, .. } => lead.started_at,
            Self::Direct(a) | Self::OrphanSubagent { agent: a, .. } => a.started_at,
        }
    }
    fn nested_active_count(&self) -> usize {
        match self {
            Self::Orchestrator {
                active_subagents, ..
            } => *active_subagents,
            Self::Direct(_) | Self::OrphanSubagent { .. } => 0,
        }
    }
}

struct DoneSubagent {
    session: Option<i64>,
    openable: bool,
    handle: String,
    title: String,
    provider: String,
    archived: bool,
    failed: bool,
    stopped: bool,
    duration_ms: Option<u64>,
    unseen: bool,
}

enum DoneItem {
    Orchestrator {
        lead: DoneAgent,
        subagents: Vec<DoneSubagent>,
        failed_count: usize,
        any_unseen: bool,
    },
    Direct(DoneAgent),
    OrphanSubagent {
        agent: DoneAgent,
        handle: String,
        lead_title: Option<String>,
    },
}

impl DoneItem {
    fn finished_at(&self) -> u64 {
        match self {
            Self::Orchestrator { lead, .. } => lead.finished_at,
            Self::Direct(a) | Self::OrphanSubagent { agent: a, .. } => a.finished_at,
        }
    }
    fn unseen(&self) -> bool {
        match self {
            Self::Orchestrator { any_unseen, .. } => *any_unseen,
            Self::Direct(a) | Self::OrphanSubagent { agent: a, .. } => a.unseen,
        }
    }
    fn session_ids(&self, out: &mut Vec<i64>) {
        match self {
            Self::Orchestrator {
                lead, subagents, ..
            } => {
                out.push(lead.id);
                for sub in subagents {
                    if let Some(id) = sub.session {
                        out.push(id);
                    }
                }
            }
            Self::Direct(a) | Self::OrphanSubagent { agent: a, .. } => out.push(a.id),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DoneBucket {
    LastHour,
    EarlierToday,
    Overnight,
}

impl DoneBucket {
    fn from_age(age_ms: u64) -> Self {
        if age_ms <= ONE_HOUR_MS {
            Self::LastHour
        } else if age_ms <= SIX_HOURS_MS {
            Self::EarlierToday
        } else {
            Self::Overnight
        }
    }
    fn label(self) -> &'static str {
        match self {
            Self::LastHour => "Last hour",
            Self::EarlierToday => "Earlier today",
            Self::Overnight => "Overnight · 24h",
        }
    }
}

fn format_local_clock(ts_ms: u64) -> Option<String> {
    if ts_ms == 0 {
        return None;
    }
    i64::try_from(ts_ms)
        .ok()
        .and_then(chrono::DateTime::from_timestamp_millis)
        .map(|dt| dt.with_timezone(&chrono::Local).format("%H:%M").to_string())
}

fn task_handle(task: &monocode_core::orchestration::SummaryTask) -> String {
    if !task.name.is_empty() {
        task.name.clone()
    } else if !task.title.is_empty() {
        task.title.clone()
    } else {
        "agent".to_owned()
    }
}

/// liveAgents.ts's formatLiveElapsed.
pub(crate) fn live_elapsed(ms: u64) -> String {
    let seconds = ((ms + 500) / 1000).max(1);
    if seconds < 60 {
        return format!("{seconds}s");
    }
    let (minutes, rest) = (seconds / 60, seconds % 60);
    if minutes < 60 {
        return if rest > 0 {
            format!("{minutes}m {rest}s")
        } else {
            format!("{minutes}m")
        };
    }
    let (hours, rest) = (minutes / 60, minutes % 60);
    if rest > 0 {
        format!("{hours}h {rest}m")
    } else {
        format!("{hours}h")
    }
}

/// Milliseconds until `live_elapsed` shows something else for a run this old:
/// labels count seconds for the first hour and minutes after that.
fn next_label_change(ms: u64) -> u64 {
    // live_elapsed rounds to the nearest second.
    let shown = ms + 500;
    let step = if shown >= 3_600_000 { 60_000 } else { 1_000 };
    step - shown % step
}

/// Milliseconds until `time::relative` moves on to the next minute.
fn next_age_change(ms: u64) -> u64 {
    60_000 - (ms + 500) % 60_000
}

impl Shell {
    /// Returns `(lead_id, task_index)` for any orchestrated sub-agent,
    /// including closed/archived ones, preferring an open entry when present.
    fn orchestration_parent(&self, session: i64) -> Option<(i64, usize)> {
        let mut closed_match = None;
        for (&lead, summary) in &self.orchestration_summaries {
            for (ix, task) in summary.tasks.iter().enumerate() {
                if task.session == Some(session) {
                    if task.open() {
                        return Some((lead, ix));
                    }
                    closed_match = Some((lead, ix));
                }
            }
        }
        closed_match
    }

    fn session_exists_active(&self, id: i64, cx: &App) -> bool {
        if self.deleting.contains(&id)
            || (!self.sessions.contains_key(&id) && !self.session_summaries.contains_key(&id))
        {
            return false;
        }
        !self.session_metadata(id, cx).summary.archived
    }

    fn session_openable(&self, id: i64) -> bool {
        !self.deleting.contains(&id)
            && (self.sessions.contains_key(&id) || self.session_summaries.contains_key(&id))
    }

    fn is_orchestrator_with_tasks(&self, id: i64) -> bool {
        self.orchestration_summaries
            .get(&id)
            .is_some_and(|summary| !summary.tasks.is_empty())
    }

    /// A chat without a project is working, wants an approval or has a reply
    /// nobody has read. Nothing else shows this from inside a project.
    pub(super) fn chats_need_attention(&self, cx: &App) -> bool {
        self.live_agents(cx).iter().any(|agent| agent.cwd == "~")
            || self.unseen_finished.iter().any(|id| {
                (self.sessions.contains_key(id) || self.session_summaries.contains_key(id))
                    && !self.deleting.contains(id)
                    && {
                        let summary = self.session_metadata(*id, cx).summary;
                        summary.cwd == "~" && !summary.archived
                    }
            })
    }

    pub(super) fn live_agents(&self, cx: &App) -> Vec<LiveAgent> {
        let mut seen = HashSet::new();
        let mut agents: Vec<_> = self
            .order
            .iter()
            .copied()
            .chain(self.remote_marks.keys().copied())
            .filter(|id| seen.insert(*id))
            .filter_map(|id| {
                if self.deleting.contains(&id) {
                    return None;
                }
                if let Some(view) = self.sessions.get(&id) {
                    let view = view.read(cx);
                    if view.summary.archived {
                        return None;
                    }
                    if view.responding() {
                        let (tool, started_at, _) =
                            view.transcript.read(cx).live_turn(&view.summary.cwd);
                        let needs_approval = view.needs_approval();
                        return Some(LiveAgent {
                            id,
                            cwd: view.summary.cwd.clone(),
                            provider: view.summary.provider.clone(),
                            title: view.display_title(),
                            activity: if needs_approval {
                                "Need approval".into()
                            } else {
                                tool.unwrap_or_else(|| "Working".into())
                            },
                            started_at,
                            needs_approval,
                        });
                    }
                    // Loaded live sessions stay authoritative over stale remote_marks,
                    // except when their history was evicted or never loaded yet.
                    if view.history_loaded() {
                        return None;
                    }
                }
                let &(running, waiting) = self.remote_marks.get(&id)?;
                if !running && !waiting {
                    return None;
                }
                let summary = self.session_summaries.get(&id)?;
                if summary.archived {
                    return None;
                }
                let title =
                    monocode_core::session_title::display_title(&summary.title, &summary.provider)
                        .replace('\n', " ");
                Some(LiveAgent {
                    id,
                    cwd: summary.cwd.clone(),
                    provider: summary.provider.clone(),
                    title,
                    activity: if waiting {
                        "Need approval".into()
                    } else {
                        "Working".into()
                    },
                    started_at: self.remote_working_since.get(&id).copied(),
                    needs_approval: waiting,
                })
            })
            .collect();
        // compareLiveAgents: approvals first, then oldest first.
        agents.sort_by_key(|a| (!a.needs_approval, a.started_at.unwrap_or(u64::MAX)));
        agents
    }

    /// Finished turns in the last 24 hours, newest first. Merges live-recorded
    /// completions (`workspace.recent_done`, carrying duration) with SQLite
    /// session history (`updated_at` within 24h) so overnight, sleep, and
    /// remote-host completions are never missed.
    pub(super) fn done_agents(&self, cx: &App) -> Vec<DoneAgent> {
        let now = monocode_core::time::now_ms();
        let window_cutoff = now.saturating_sub(crate::workspace::DONE_WINDOW_MS);
        let cleared_at = self.workspace.done_cleared_at;
        let mut seen = HashSet::new();
        let mut done = Vec::new();

        let is_active = |id: i64, session: &session_loading::Metadata<'_>| {
            let unloaded_remote_active = !session.live.is_some_and(Conversation::history_loaded)
                && self
                    .remote_marks
                    .get(&id)
                    .is_some_and(|(running, waiting)| *running || *waiting);
            session.summary.archived
                || session.busy
                || session.responding()
                || unloaded_remote_active
        };

        // Pass 1: live-recorded turns (exact duration_ms, newest insertion order first).
        for turn in &self.workspace.recent_done {
            if turn.finished_at < window_cutoff {
                continue;
            }
            if !self.session_openable(turn.id) || !seen.insert(turn.id) {
                continue;
            }
            let session = self.session_metadata(turn.id, cx);
            if is_active(turn.id, &session) {
                continue;
            }
            done.push(DoneAgent {
                id: turn.id,
                cwd: session.summary.cwd.clone(),
                provider: session.summary.provider.clone(),
                title: session.display_title(),
                finished_at: turn.finished_at,
                duration_ms: turn.duration_ms,
                unseen: self.unseen_finished.contains(&turn.id),
                backfilled: false,
            });
        }

        // Pass 2: 24-hour SQLite backfill for overnight / sleep / remote completions.
        for &id in self
            .order
            .iter()
            .chain(self.session_summaries.keys())
            .chain(self.sessions.keys())
        {
            if !self.session_openable(id) || !seen.insert(id) {
                continue;
            }
            let session = self.session_metadata(id, cx);
            if !session.summary.has_messages || is_active(id, &session) {
                continue;
            }
            let updated_at = session.summary.updated_at;
            if updated_at == 0 || updated_at < window_cutoff || updated_at <= cleared_at {
                continue;
            }
            done.push(DoneAgent {
                id,
                cwd: session.summary.cwd.clone(),
                provider: session.summary.provider.clone(),
                title: session.display_title(),
                finished_at: updated_at,
                duration_ms: None,
                unseen: self.unseen_finished.contains(&id),
                backfilled: true,
            });
        }

        // Stable descending sort keeps recent_done tie order when two turns
        // finish within the same millisecond.
        done.sort_by_key(|a| std::cmp::Reverse(a.finished_at));
        done
    }

    fn group_working_agents(
        &self,
        agents: Vec<LiveAgent>,
        cx: &App,
    ) -> (Vec<WorkingItem>, HashSet<i64>) {
        let mut live_by_id: HashMap<i64, LiveAgent> =
            agents.into_iter().map(|a| (a.id, a)).collect();
        let mut lead_ids = Vec::new();
        let mut lead_set = HashSet::new();
        let mut orphans = Vec::new();
        let mut directs = Vec::new();

        // Classify active sessions into leads, sub-agents (pulling their lead in),
        // orphan sub-agents (lead gone/archived), and standalone direct tasks.
        let active_ids: Vec<i64> = live_by_id.keys().copied().collect();
        for id in active_ids {
            if let Some((lead_id, task_ix)) = self.orchestration_parent(id) {
                if self.session_exists_active(lead_id, cx) {
                    if lead_set.insert(lead_id) {
                        lead_ids.push(lead_id);
                    }
                } else if let Some(agent) = live_by_id.remove(&id) {
                    let handle = self
                        .orchestration_summaries
                        .get(&lead_id)
                        .and_then(|s| s.tasks.get(task_ix))
                        .map(task_handle)
                        .unwrap_or_else(|| agent.title.clone());
                    let lead_title = self
                        .session_openable(lead_id)
                        .then(|| self.session_metadata(lead_id, cx).display_title());
                    orphans.push(WorkingItem::OrphanSubagent {
                        agent,
                        handle,
                        lead_title,
                    });
                }
            } else if self.is_orchestrator_with_tasks(id) {
                if lead_set.insert(id) {
                    lead_ids.push(id);
                }
            } else if let Some(agent) = live_by_id.remove(&id) {
                directs.push(WorkingItem::Direct(agent));
            }
        }

        let mut items = Vec::new();
        for lead_id in lead_ids {
            let summary = &self.orchestration_summaries[&lead_id];
            let mut subagents = Vec::new();
            let mut active_subagents = 0usize;
            let mut has_approval = false;
            let mut earliest_sub_start: Option<u64> = None;

            for task in &summary.tasks {
                let live_sub = task.session.and_then(|sid| live_by_id.remove(&sid));
                // Include open tasks and any task currently live; skip old closed tasks in Working.
                if !task.open() && live_sub.is_none() {
                    continue;
                }
                let status = if let Some(live) = live_sub {
                    active_subagents += 1;
                    if let Some(at) = live.started_at {
                        earliest_sub_start = Some(earliest_sub_start.map_or(at, |cur| cur.min(at)));
                    }
                    if live.needs_approval {
                        has_approval = true;
                        WorkingSubStatus::Approval
                    } else {
                        WorkingSubStatus::Running {
                            started_at: live.started_at,
                        }
                    }
                } else if task.status == "blocked" {
                    active_subagents += 1;
                    has_approval = true;
                    WorkingSubStatus::Approval
                } else if task.status == "completed" || task.outcome.as_deref() == Some("completed")
                {
                    WorkingSubStatus::Done
                } else if task.status == "failed" || task.outcome.as_deref() == Some("failed") {
                    WorkingSubStatus::Failed
                } else if task.status == "stopped" || task.outcome.as_deref() == Some("stopped") {
                    WorkingSubStatus::Stopped
                } else if task.status == "running" {
                    active_subagents += 1;
                    WorkingSubStatus::Running { started_at: None }
                } else {
                    WorkingSubStatus::Queued
                };

                subagents.push(WorkingSubagent {
                    session: task.session.filter(|sid| self.session_openable(*sid)),
                    handle: task_handle(task),
                    title: task.title.clone(),
                    provider: task.provider.clone(),
                    status,
                });
            }

            let (lead, lead_is_working) = if let Some(live_lead) = live_by_id.remove(&lead_id) {
                (live_lead, true)
            } else {
                let meta = self.session_metadata(lead_id, cx);
                let activity = if has_approval {
                    "Waiting on approval".to_owned()
                } else if active_subagents > 0 {
                    format!(
                        "Waiting on {active_subagents} sub-agent{}",
                        if active_subagents == 1 { "" } else { "s" }
                    )
                } else {
                    "Orchestrating".to_owned()
                };
                (
                    LiveAgent {
                        id: lead_id,
                        cwd: meta.summary.cwd.clone(),
                        provider: meta.summary.provider.clone(),
                        title: meta.display_title(),
                        activity,
                        started_at: earliest_sub_start,
                        needs_approval: has_approval,
                    },
                    false,
                )
            };

            items.push(WorkingItem::Orchestrator {
                lead,
                lead_is_working,
                subagents,
                active_subagents,
                has_approval,
            });
        }

        items.extend(directs);
        items.extend(orphans);
        // Any remaining live session (defensive fallback).
        for (_, agent) in live_by_id {
            items.push(WorkingItem::Direct(agent));
        }

        items.sort_by_key(|item| {
            (
                !item.needs_approval(),
                item.started_at().unwrap_or(u64::MAX),
            )
        });
        (items, lead_set)
    }

    fn group_done_agents(
        &self,
        done: Vec<DoneAgent>,
        working_leads: &HashSet<i64>,
        cx: &App,
    ) -> Vec<DoneItem> {
        let mut done_by_id: HashMap<i64, DoneAgent> = HashMap::new();
        let mut order = Vec::with_capacity(done.len());
        for agent in done {
            order.push(agent.id);
            done_by_id.insert(agent.id, agent);
        }

        let recent_durations: HashMap<i64, Option<u64>> = self
            .workspace
            .recent_done
            .iter()
            .map(|t| (t.id, t.duration_ms))
            .collect();

        let mut lead_order = Vec::new();
        let mut lead_set = HashSet::new();
        let mut direct_ids = Vec::new();
        let mut orphan_subs = Vec::new();

        for id in order {
            if let Some((lead_id, task_ix)) = self.orchestration_parent(id) {
                if working_leads.contains(&lead_id) {
                    // Already represented inside the active lead's Working tree.
                    continue;
                }
                if self.session_exists_active(lead_id, cx) {
                    if lead_set.insert(lead_id) {
                        lead_order.push(lead_id);
                    }
                } else {
                    let handle = self
                        .orchestration_summaries
                        .get(&lead_id)
                        .and_then(|s| s.tasks.get(task_ix))
                        .map(task_handle);
                    orphan_subs.push((id, lead_id, handle));
                }
            } else if self.is_orchestrator_with_tasks(id) {
                if !working_leads.contains(&id) && lead_set.insert(id) {
                    lead_order.push(id);
                }
            } else {
                direct_ids.push(id);
            }
        }

        let mut items = Vec::new();

        for lead_id in lead_order {
            let summary = &self.orchestration_summaries[&lead_id];
            let mut subagents = Vec::new();
            let mut latest_sub_finished = 0u64;
            let mut any_sub_unseen = false;
            let mut failed_count = 0usize;

            // Open tasks first, then closed/past tasks (matching rails.rs).
            let (open_ixs, closed_ixs): (Vec<usize>, Vec<usize>) =
                (0..summary.tasks.len()).partition(|&ix| summary.tasks[ix].open());
            for ix in open_ixs.into_iter().chain(closed_ixs) {
                let task = &summary.tasks[ix];
                let sub_done = task.session.and_then(|sid| done_by_id.remove(&sid));
                if let Some(ref sd) = sub_done {
                    latest_sub_finished = latest_sub_finished.max(sd.finished_at);
                }
                let archived = !task.open();
                let failed = task.status == "failed" || task.outcome.as_deref() == Some("failed");
                let stopped =
                    task.status == "stopped" || task.outcome.as_deref() == Some("stopped");
                if failed {
                    failed_count += 1;
                }
                let unseen = sub_done.as_ref().is_some_and(|sd| sd.unseen)
                    || task
                        .session
                        .is_some_and(|sid| self.unseen_finished.contains(&sid));
                if unseen {
                    any_sub_unseen = true;
                }
                let duration_ms = sub_done.as_ref().and_then(|sd| sd.duration_ms).or_else(|| {
                    task.session
                        .and_then(|sid| recent_durations.get(&sid).copied().flatten())
                });
                let openable = task.session.is_some_and(|sid| self.session_openable(sid));
                subagents.push(DoneSubagent {
                    session: task.session,
                    openable,
                    handle: task_handle(task),
                    title: task.title.clone(),
                    provider: task.provider.clone(),
                    archived,
                    failed,
                    stopped,
                    duration_ms,
                    unseen,
                });
            }

            let mut lead = if let Some(done_lead) = done_by_id.remove(&lead_id) {
                done_lead
            } else {
                let meta = self.session_metadata(lead_id, cx);
                DoneAgent {
                    id: lead_id,
                    cwd: meta.summary.cwd.clone(),
                    provider: meta.summary.provider.clone(),
                    title: meta.display_title(),
                    finished_at: meta.summary.updated_at.max(latest_sub_finished),
                    duration_ms: recent_durations.get(&lead_id).copied().flatten(),
                    unseen: self.unseen_finished.contains(&lead_id),
                    backfilled: true,
                }
            };
            lead.finished_at = lead.finished_at.max(latest_sub_finished);
            let any_unseen = lead.unseen || any_sub_unseen;
            items.push(DoneItem::Orchestrator {
                lead,
                subagents,
                failed_count,
                any_unseen,
            });
        }

        for id in direct_ids {
            if let Some(agent) = done_by_id.remove(&id) {
                items.push(DoneItem::Direct(agent));
            }
        }

        for (id, lead_id, handle) in orphan_subs {
            if let Some(agent) = done_by_id.remove(&id) {
                let handle = handle.unwrap_or_else(|| agent.title.clone());
                let lead_title = self
                    .session_openable(lead_id)
                    .then(|| self.session_metadata(lead_id, cx).display_title());
                items.push(DoneItem::OrphanSubagent {
                    agent,
                    handle,
                    lead_title,
                });
            }
        }

        items.sort_by_key(|a| std::cmp::Reverse(a.finished_at()));
        items
    }

    pub(super) fn live_agents_preview(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let visible =
            self.workspace.preferences.working_agents && self.workspace.sidebar_activity_visible;
        let (agents, done) = if visible {
            (self.live_agents(cx), self.done_agents(cx))
        } else {
            (Vec::new(), Vec::new())
        };
        let (working_items, working_leads) = self.group_working_agents(agents, cx);
        let done_items = self.group_done_agents(done, &working_leads, cx);

        let working = working_items.len() >= LIVE_AGENT_MIN;
        let finished = done_items.len();
        let shown = working || finished > 0;
        let both = working && finished > 0;
        if !both {
            self.activity_tab = ActivityTab::Working;
        }
        let showing_working = working && (!both || self.activity_tab == ActivityTab::Working);
        let showing_done = finished > 0
            && if both {
                self.activity_tab == ActivityTab::Done
            } else {
                self.workspace.sidebar_done_open
            };

        // Keep live_marks only for currently live top-level sessions.
        let mut live_ids = HashSet::new();
        for item in &working_items {
            match item {
                WorkingItem::Orchestrator {
                    lead,
                    lead_is_working,
                    ..
                } if *lead_is_working => {
                    live_ids.insert(lead.id);
                }
                WorkingItem::Direct(a) | WorkingItem::OrphanSubagent { agent: a, .. } => {
                    live_ids.insert(a.id);
                }
                _ => {}
            }
        }
        self.live_marks.retain(|id, _| live_ids.contains(id));

        let now = monocode_core::time::now_ms();
        let working_starts: Vec<u64> = working_items
            .iter()
            .flat_map(|item| {
                let mut starts = Vec::new();
                if let Some(at) = item.started_at() {
                    starts.push(at);
                }
                if let WorkingItem::Orchestrator { subagents, .. } = item {
                    for sub in subagents {
                        if let WorkingSubStatus::Running {
                            started_at: Some(at),
                        } = sub.status
                        {
                            starts.push(at);
                        }
                    }
                }
                starts
            })
            .collect();
        let ticking = (showing_working && !working_starts.is_empty()) || showing_done;
        let done_ages = done_items
            .iter()
            .filter(|_| showing_done)
            .map(|d| next_age_change(now.saturating_sub(d.finished_at())));
        self.live_next_change = working_starts
            .into_iter()
            .filter(|_| showing_working)
            .map(|at| next_label_change(now.saturating_sub(at)))
            .chain(done_ages)
            .min()
            .unwrap_or(1000);
        if !ticking {
            self.live_tick = None;
        } else if self.live_tick.is_none() {
            self.live_tick = Some(cx.spawn(async move |this, cx| {
                loop {
                    let Ok(wait) = this.update(cx, |this, _| this.live_next_change) else {
                        break;
                    };
                    cx.background_executor()
                        .timer(std::time::Duration::from_millis(wait.max(50)))
                        .await;
                    // The card only matters while someone is looking at the app.
                    let result = this.update(cx, |this, cx| {
                        if crate::pulse::app_active(cx) {
                            this.notify_activity_chrome(cx);
                        }
                    });
                    if result.is_err() {
                        break;
                    }
                }
            }));
        }
        if !shown {
            return None;
        }

        let nested_subs: usize = working_items
            .iter()
            .map(WorkingItem::nested_active_count)
            .sum();
        let working_total = working_items.len() + nested_subs;
        let has_working_approval = working_items.iter().any(WorkingItem::needs_approval);
        let unseen = done_items.iter().filter(|d| d.unseen()).count();
        let dock_height = self.workspace.activity_dock_height.clamp(
            crate::workspace::ACTIVITY_DOCK_HEIGHT_MIN,
            crate::workspace::ACTIVITY_DOCK_HEIGHT_MAX,
        );

        let mut label = vec![];
        if working {
            label.push(format!(
                "{working_total} working agent{}",
                if working_total == 1 { "" } else { "s" }
            ));
        }
        if finished > 0 {
            label.push(format!("{finished} done"));
        }

        let header = if both {
            self.segmented_activity_header(
                working_total,
                has_working_approval,
                finished,
                unseen,
                showing_done,
                cx,
            )
        } else if working {
            self.working_only_header(working_total, has_working_approval)
        } else {
            self.done_only_header(finished, unseen, showing_done, cx)
        };

        let body: Option<AnyElement> = if showing_working {
            Some(self.working_scroll_body(working_items, dock_height, now, cx))
        } else if showing_done {
            Some(self.done_scroll_body(done_items, dock_height, now, cx))
        } else {
            None
        };

        let resizable = showing_working || showing_done;
        Some(
            div()
                .id("live-agents")
                .debug_selector(|| "sidebar-activity-card".into())
                .role(Role::Group)
                .aria_label(label.join(", "))
                .flex_shrink_0()
                .px_2()
                .when(self.workspace.boxy_layout(), |d| d.pb_2())
                .child(
                    div()
                        .overflow_hidden()
                        .rounded_lg()
                        .border_1()
                        .border_color(content(0.07))
                        .bg(content(0.05))
                        .when(resizable, |d| d.child(self.activity_resize_handle(cx)))
                        .child(header)
                        .children(body),
                )
                .into_any(),
        )
    }

    fn activity_resize_handle(&self, cx: &mut Context<Self>) -> AnyElement {
        let dragging = self.activity_resize.is_some();
        div()
            .id("activity-dock-resize")
            .debug_selector(|| "activity-dock-resize".into())
            .group("activity-dock-resize")
            .role(Role::Splitter)
            .aria_label("Resize activity panel")
            .cursor(CursorStyle::ResizeUpDown)
            .w_full()
            .h(px(10.))
            .flex()
            .items_center()
            .justify_center()
            .child(
                div()
                    .h(px(3.))
                    .w(px(32.))
                    .rounded_full()
                    .bg(if dragging {
                        accent_color()
                    } else {
                        content(0.15)
                    })
                    .when(!dragging, |d| {
                        d.group_hover("activity-dock-resize", |s| s.w(px(48.)).bg(content(0.35)))
                    }),
            )
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, event: &MouseDownEvent, _, cx| {
                    cx.stop_propagation();
                    if event.click_count == 2 {
                        this.activity_resize = None;
                        this.workspace.activity_dock_height =
                            crate::workspace::ACTIVITY_DOCK_HEIGHT_DEFAULT;
                        this.save_state(cx);
                    } else {
                        this.activity_resize =
                            Some((event.position.y, this.workspace.activity_dock_height));
                    }
                    this.notify_activity_chrome(cx);
                }),
            )
            .into_any()
    }

    fn segmented_activity_header(
        &self,
        working_total: usize,
        has_working_approval: bool,
        finished: usize,
        unseen: usize,
        showing_done: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let showing_working = !showing_done;
        let working_dot = if has_working_approval {
            rgb(AMBER).into()
        } else {
            accent_color()
        };
        let mut done_label = format!("Done, {finished} finished");
        if unseen > 0 {
            done_label.push_str(&format!(", {unseen} new"));
        }

        div()
            .px_2()
            .pb_1p5()
            .child(
                div()
                    .id("sidebar-activity-tabs")
                    .role(Role::TabList)
                    .w_full()
                    .flex()
                    .items_center()
                    .gap(px(2.))
                    .p(px(2.))
                    .rounded_md()
                    .bg(content(0.06))
                    .child(
                        div()
                            .id("sidebar-working-tab")
                            .debug_selector(|| "sidebar-working-tab".into())
                            .role(Role::Tab)
                            .aria_selected(showing_working)
                            .aria_label(format!(
                                "Working, {working_total} agent{}",
                                if working_total == 1 { "" } else { "s" }
                            ))
                            .cursor_pointer()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .items_center()
                            .justify_center()
                            .gap_1p5()
                            .rounded(px(5.))
                            .px_2()
                            .py_1()
                            .text_size(px(11.5))
                            .font_weight(FontWeight::MEDIUM)
                            .when(showing_working, |d| {
                                d.bg(content(0.12)).text_color(content(1.))
                            })
                            .when(!showing_working, |d| {
                                d.text_color(content(0.5))
                                    .hover(|s| s.text_color(content(0.8)))
                            })
                            .child(
                                div()
                                    .size(px(6.))
                                    .flex_shrink_0()
                                    .rounded_full()
                                    .bg(working_dot)
                                    .shadow(vec![
                                        BoxShadow::new(px(0.), px(0.), working_dot)
                                            .blur_radius(px(6.)),
                                    ]),
                            )
                            .child(div().truncate().child("Working"))
                            .child(
                                div()
                                    .debug_selector(|| "sidebar-working-count".into())
                                    .flex_shrink_0()
                                    .text_size(px(10.5))
                                    .font_features(crate::right_panel::tabular())
                                    .text_color(content(if showing_working { 0.65 } else { 0.45 }))
                                    .child(working_total.to_string()),
                            )
                            .on_click(cx.listener(|this, _, _, cx| {
                                if this.activity_tab != ActivityTab::Working {
                                    this.activity_tab = ActivityTab::Working;
                                    this.notify_activity_chrome(cx);
                                }
                            })),
                    )
                    .child(
                        div()
                            .id("sidebar-done-toggle")
                            .debug_selector(|| "sidebar-done-toggle".into())
                            .role(Role::Tab)
                            .aria_selected(showing_done)
                            .aria_label(done_label)
                            .cursor_pointer()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .items_center()
                            .justify_center()
                            .gap_1p5()
                            .rounded(px(5.))
                            .px_2()
                            .py_1()
                            .text_size(px(11.5))
                            .font_weight(FontWeight::MEDIUM)
                            .when(showing_done, |d| {
                                d.bg(content(0.12)).text_color(content(1.))
                            })
                            .when(!showing_done, |d| {
                                d.text_color(content(0.5))
                                    .hover(|s| s.text_color(content(0.8)))
                            })
                            .child(div().size(px(6.)).flex_shrink_0().rounded_full().bg(
                                if unseen > 0 {
                                    rgb(EMERALD).into()
                                } else {
                                    content(0.25)
                                },
                            ))
                            .child(div().truncate().child("Done"))
                            .map(|d| {
                                if unseen > 0 && !showing_done {
                                    d.child(
                                        div()
                                            .flex_shrink_0()
                                            .px(px(5.))
                                            .rounded_full()
                                            .bg(rgba((EMERALD << 8) | 0x2d))
                                            .text_size(px(9.5))
                                            .line_height(px(14.))
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .font_features(crate::right_panel::tabular())
                                            .text_color(rgb(EMERALD))
                                            .child(unseen.to_string()),
                                    )
                                } else {
                                    d.child(
                                        div()
                                            .flex_shrink_0()
                                            .text_size(px(10.5))
                                            .font_features(crate::right_panel::tabular())
                                            .text_color(content(if showing_done {
                                                0.65
                                            } else {
                                                0.45
                                            }))
                                            .child(finished.to_string()),
                                    )
                                }
                            })
                            .on_click(cx.listener(|this, _, _, cx| {
                                if this.activity_tab != ActivityTab::Done {
                                    this.activity_tab = ActivityTab::Done;
                                    this.notify_activity_chrome(cx);
                                }
                            })),
                    ),
            )
            .into_any()
    }

    fn working_only_header(&self, working_total: usize, has_working_approval: bool) -> AnyElement {
        let dot = if has_working_approval {
            rgb(AMBER).into()
        } else {
            accent_color()
        };
        div()
            .flex()
            .items_center()
            .gap_2()
            .px(px(14.))
            .pb_1p5()
            .child(
                div()
                    .size(px(6.))
                    .flex_shrink_0()
                    .rounded_full()
                    .bg(dot)
                    .shadow(vec![
                        BoxShadow::new(px(0.), px(0.), dot).blur_radius(px(8.)),
                    ]),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_size(px(12.))
                    .text_color(content(0.55))
                    .child("Working"),
            )
            .child(
                div()
                    .debug_selector(|| "sidebar-working-count".into())
                    .flex_shrink_0()
                    .text_size(px(11.))
                    .font_features(crate::right_panel::tabular())
                    .text_color(content(0.45))
                    .child(working_total.to_string()),
            )
            .into_any()
    }

    fn done_only_header(
        &self,
        finished: usize,
        unseen: usize,
        open: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut label = format!("Done, {finished} finished");
        if unseen > 0 {
            label.push_str(&format!(", {unseen} new"));
        }
        div()
            .id("sidebar-done-toggle")
            .debug_selector(|| "sidebar-done-toggle".into())
            .group("sidebar-done-toggle")
            .role(Role::Button)
            .aria_label(label)
            .aria_expanded(open)
            .cursor_pointer()
            .flex()
            .items_center()
            .gap_2()
            .px(px(14.))
            .when(open, |d| d.pb_1p5())
            .when(!open, |d| d.py_1p5())
            .hover(|s| s.bg(content(0.04)))
            .child(
                div()
                    .size(px(6.))
                    .flex_shrink_0()
                    .rounded_full()
                    .bg(if unseen > 0 {
                        rgb(EMERALD).into()
                    } else {
                        content(0.25)
                    }),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_size(px(12.))
                    .text_color(content(0.55))
                    .group_hover("sidebar-done-toggle", |s| s.text_color(content(0.85)))
                    .child("Done"),
            )
            .when(unseen > 0 && !open, |d| {
                d.child(
                    div()
                        .flex_shrink_0()
                        .px_1p5()
                        .rounded_full()
                        .bg(rgba((EMERALD << 8) | 0x24))
                        .text_size(px(10.))
                        .line_height(px(16.))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(rgb(EMERALD))
                        .child(format!("{unseen} new")),
                )
            })
            .child(
                div()
                    .text_size(px(11.))
                    .font_features(crate::right_panel::tabular())
                    .text_color(content(0.4))
                    .child(finished.to_string()),
            )
            .child(
                icon(if open { "chevron-up" } else { "chevron-down" }, 12.)
                    .flex_shrink_0()
                    .text_color(content(0.4))
                    .group_hover("sidebar-done-toggle", |s| s.text_color(content(1.))),
            )
            .on_click(cx.listener(|this, _, _, cx| {
                this.workspace.sidebar_done_open = !this.workspace.sidebar_done_open;
                this.save_state(cx);
                this.notify_sidebar(cx);
            }))
            .into_any()
    }

    fn working_scroll_body(
        &mut self,
        items: Vec<WorkingItem>,
        dock_height: f32,
        now: u64,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let cards: Vec<_> = items
            .into_iter()
            .map(|item| self.working_item_card(item, now, cx))
            .collect();
        div()
            .id("live-agents-list")
            .debug_selector(|| "live-agents-list".into())
            .flex()
            .flex_col()
            .gap_px()
            .px_1()
            .pb_1()
            .max_h(px(dock_height))
            .overflow_y_scroll()
            .track_scroll(&self.activity_working_scroll)
            .children(cards)
            .into_any()
    }

    fn working_item_card(
        &mut self,
        item: WorkingItem,
        now: u64,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        match item {
            WorkingItem::Direct(agent) => self.live_agent_card(agent, None, now, cx),
            WorkingItem::OrphanSubagent {
                agent,
                handle,
                lead_title,
            } => self.live_agent_card(agent, Some((handle, lead_title)), now, cx),
            WorkingItem::Orchestrator {
                lead,
                lead_is_working,
                subagents,
                active_subagents,
                has_approval,
            } => self.working_orchestrator_card(
                lead,
                lead_is_working,
                subagents,
                active_subagents,
                has_approval,
                now,
                cx,
            ),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn working_orchestrator_card(
        &mut self,
        lead: LiveAgent,
        lead_is_working: bool,
        subagents: Vec<WorkingSubagent>,
        active_subagents: usize,
        has_approval: bool,
        now: u64,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = lead.id;
        let project = self.project_label(&lead.cwd);
        let elapsed = lead
            .started_at
            .map(|at| live_elapsed(now.saturating_sub(at)));
        let selected = self.selected_sessions.contains(&id)
            || (self.workspace.active == Some(id) && !self.mono_active(cx));
        let expanded = !self.activity_collapsed_working_leads.contains(&id);
        let total_subs = subagents.len();
        let show_approval_line = lead.needs_approval || (has_approval && !expanded);

        let status: AnyElement = if show_approval_line {
            icon("alert-circle", STATUS_ICON_SIZE)
                .text_color(rgb(AMBER))
                .into_any_element()
        } else if lead_is_working {
            let provider = lead.provider.clone();
            let mark = self
                .live_marks
                .entry(id)
                .or_insert_with(|| {
                    cx.new(|cx| {
                        let mut mark = SessionMark::tab(provider.clone());
                        mark.set(&provider, MarkState::Working, cx);
                        mark
                    })
                })
                .clone();
            div()
                .size(px(STATUS_ICON_SIZE))
                .flex_shrink_0()
                .flex()
                .items_center()
                .justify_center()
                .child(mark)
                .into_any_element()
        } else {
            div()
                .size(px(STATUS_ICON_SIZE))
                .flex_shrink_0()
                .flex()
                .items_center()
                .justify_center()
                .text_color(content(0.5))
                .child(crate::pulse::looping(
                    SharedString::from(format!("live-lead-spinner-{id}")),
                    crate::session_mark::SPINNER_PERIOD,
                    crate::pulse::Rate::Half,
                    crate::session_mark::spinner_at,
                ))
                .into_any_element()
        };

        let activity_text = if has_approval && !expanded {
            "Sub-agent needs approval".to_owned()
        } else {
            lead.activity.clone()
        };

        let pill = (!subagents.is_empty()).then(|| {
            let (bg, border, fg) = if has_approval {
                (
                    rgba((AMBER << 8) | 0x24),
                    rgba((AMBER << 8) | 0x4d),
                    rgb(AMBER),
                )
            } else {
                (
                    rgba((LEAD_TINT << 8) | 0x22),
                    rgba((LEAD_TINT << 8) | 0x44),
                    rgb(LEAD_TINT),
                )
            };
            div()
                .id(("working-lead-toggle", id as usize))
                .debug_selector(move || format!("working-lead-toggle-{id}"))
                .role(Role::Button)
                .aria_expanded(expanded)
                .aria_label(format!(
                    "{active_subagents} of {total_subs} sub-agents active"
                ))
                .cursor_pointer()
                .flex_shrink_0()
                .flex()
                .items_center()
                .gap(px(3.))
                .h(px(17.))
                .px(px(5.))
                .rounded(px(4.))
                .bg(bg)
                .border_1()
                .border_color(border)
                .text_size(px(10.))
                .font_weight(FontWeight::MEDIUM)
                .text_color(fg)
                .when(has_approval, |d| {
                    d.child(icon("alert-circle", PILL_ALERT_ICON_SIZE).text_color(fg))
                })
                .child(format!("{active_subagents}/{total_subs}"))
                .child(
                    icon(
                        if expanded {
                            "chevron-up"
                        } else {
                            "chevron-down"
                        },
                        PILL_CHEVRON_ICON_SIZE,
                    )
                    .text_color(fg),
                )
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .on_click(cx.listener(move |this, _, _, cx| {
                    cx.stop_propagation();
                    if !this.activity_collapsed_working_leads.remove(&id) {
                        this.activity_collapsed_working_leads.insert(id);
                    }
                    this.notify_activity_chrome(cx);
                }))
        });

        let sub_rows: Vec<_> = if expanded {
            let len = subagents.len();
            subagents
                .into_iter()
                .enumerate()
                .map(|(ix, sub)| self.working_subagent_row(id, ix, ix + 1 == len, sub, now, cx))
                .collect()
        } else {
            Vec::new()
        };

        let header = div()
            .id(("live-agent", id as usize))
            .debug_selector(move || format!("live-agent-{id}"))
            .role(Role::Button)
            .aria_label(format!("Orchestrator {}, {}", lead.title, activity_text))
            .cursor_pointer()
            .flex_shrink_0()
            .w_full()
            .flex()
            .flex_col()
            .rounded_md()
            .px_2()
            .py(px(CARD_PADDING_Y))
            .when(selected, |d| d.bg(content(0.1)))
            .when(!selected, |d| d.hover(|s| s.bg(content(0.08))))
            .child(
                div()
                    .min_w_0()
                    .flex()
                    .items_center()
                    .gap(px(TITLE_ICON_GAP))
                    .child(
                        div()
                            .debug_selector(move || format!("live-agent-title-mark-{id}"))
                            .flex_shrink_0()
                            .child(self.project_mark_active(
                                &lead.cwd,
                                TITLE_ICON_SIZE,
                                !show_approval_line,
                            )),
                    )
                    .child(
                        div()
                            .debug_selector(move || format!("live-agent-title-{id}"))
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .text_size(px(13.))
                            .line_height(px(18.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(content(1.))
                            .child(lead.title),
                    )
                    .children(pill),
            )
            .child(
                div()
                    .mt(px(ROW_META_GAP))
                    .pl(px(TITLE_CONTENT_INDENT))
                    .min_w_0()
                    .flex()
                    .items_center()
                    .gap_1p5()
                    .text_size(px(11.))
                    .line_height(px(SECONDARY_LINE_HEIGHT))
                    .text_color(if show_approval_line {
                        rgb(AMBER).into()
                    } else {
                        content(0.5)
                    })
                    .child(
                        div()
                            .debug_selector(move || format!("live-agent-status-mark-{id}"))
                            .flex_shrink_0()
                            .flex()
                            .items_center()
                            .child(status),
                    )
                    .child(div().min_w_0().truncate().child(activity_text)),
            )
            .child(
                div()
                    .mt(px(ROW_META_GAP))
                    .pl(px(TITLE_CONTENT_INDENT))
                    .min_w_0()
                    .flex()
                    .items_center()
                    .gap_1p5()
                    .text_size(px(11.))
                    .line_height(px(SECONDARY_LINE_HEIGHT))
                    .text_color(content(0.45))
                    .child(
                        div()
                            .debug_selector(move || format!("live-agent-meta-mark-{id}"))
                            .flex_shrink_0()
                            .child(provider_icon(&lead.provider, META_ICON_SIZE)),
                    )
                    .child(div().flex_1().min_w_0().truncate().child(project))
                    .child(
                        div()
                            .flex_shrink_0()
                            .flex()
                            .items_center()
                            .gap_1()
                            .child(
                                div()
                                    .debug_selector(move || format!("live-agent-orch-mark-{id}"))
                                    .flex_shrink_0()
                                    .flex()
                                    .items_center()
                                    .child(
                                        icon("share", ORCHESTRATOR_ICON_SIZE)
                                            .text_color(rgb(LEAD_TINT)),
                                    ),
                            )
                            .children(elapsed.map(|elapsed| {
                                div()
                                    .debug_selector(move || format!("live-agent-elapsed-{id}"))
                                    .flex_shrink_0()
                                    .font_features(crate::right_panel::tabular())
                                    .child(elapsed)
                            })),
                    ),
            )
            .on_click(cx.listener(move |this, _, window, cx| {
                this.open_from_activity(id, window, cx);
            }));

        div()
            .flex_shrink_0()
            .flex()
            .flex_col()
            .child(header)
            .when(!sub_rows.is_empty(), |d| {
                d.child(
                    div()
                        .flex_shrink_0()
                        .ml(px(TREE_RAIL_OFFSET_X))
                        .pb(px(3.))
                        .flex()
                        .flex_col()
                        .children(sub_rows),
                )
            })
            .into_any()
    }

    fn working_subagent_row(
        &self,
        lead_id: i64,
        ix: usize,
        last: bool,
        sub: WorkingSubagent,
        now: u64,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let selected = sub.session.is_some_and(|sid| {
            self.selected_sessions.contains(&sid)
                || (self.workspace.active == Some(sid) && !self.mono_active(cx))
        });
        let status_el: AnyElement = match sub.status {
            WorkingSubStatus::Approval => div()
                .flex_shrink_0()
                .flex()
                .items_center()
                .gap(px(3.))
                .text_size(px(10.5))
                .font_weight(FontWeight::MEDIUM)
                .text_color(rgb(AMBER))
                .child(icon("alert-circle", SUB_STATUS_ICON_SIZE).text_color(rgb(AMBER)))
                .child("Approval")
                .into_any_element(),
            WorkingSubStatus::Running { started_at } => {
                let elapsed = started_at
                    .map(|at| live_elapsed(now.saturating_sub(at)))
                    .unwrap_or_else(|| "Working".to_owned());
                div()
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .gap(px(3.))
                    .text_size(px(10.5))
                    .font_features(crate::right_panel::tabular())
                    .text_color(accent_color())
                    .child(crate::pulse::looping(
                        SharedString::from(format!("live-sub-spinner-{lead_id}-{ix}")),
                        crate::session_mark::SPINNER_PERIOD,
                        crate::pulse::Rate::Half,
                        crate::session_mark::spinner_at,
                    ))
                    .child(elapsed)
                    .into_any_element()
            }
            WorkingSubStatus::Done => div()
                .flex_shrink_0()
                .flex()
                .items_center()
                .gap(px(3.))
                .text_size(px(10.5))
                .text_color(rgb(EMERALD))
                .child(icon("check", SUB_STATUS_ICON_SIZE).text_color(rgb(EMERALD)))
                .child("Done")
                .into_any_element(),
            WorkingSubStatus::Failed => div()
                .flex_shrink_0()
                .flex()
                .items_center()
                .gap(px(3.))
                .text_size(px(10.5))
                .text_color(rgb(ROSE))
                .child(icon("circle-x", SUB_STATUS_ICON_SIZE).text_color(rgb(ROSE)))
                .child("Failed")
                .into_any_element(),
            WorkingSubStatus::Stopped => div()
                .flex_shrink_0()
                .text_size(px(10.5))
                .text_color(content(0.45))
                .child("Stopped")
                .into_any_element(),
            WorkingSubStatus::Queued => div()
                .flex_shrink_0()
                .text_size(px(10.5))
                .text_color(content(0.45))
                .child("Queued")
                .into_any_element(),
        };

        let sid = sub.session;
        let row = div()
            .id(("live-subagent", (lead_id as usize) << 8 | ix))
            .debug_selector(move || match sid {
                Some(id) => format!("live-subagent-{id}"),
                None => format!("live-subagent-{lead_id}-{ix}"),
            })
            .role(Role::Button)
            .aria_label(format!("Sub-agent @{}, {}", sub.handle, sub.title))
            .when(sid.is_some(), |d| d.cursor_pointer())
            .w_full()
            .min_w_0()
            .flex()
            .items_center()
            .gap(px(6.))
            .rounded(px(5.))
            .px(px(6.))
            .py(px(3.5))
            .when(selected, |d| d.bg(content(0.1)))
            .when(!selected && sid.is_some(), |d| {
                d.hover(|s| s.bg(content(0.08)))
            })
            .child(provider_icon(&sub.provider, SUB_PROVIDER_ICON_SIZE))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .font_family(crate::fonts::mono())
                    .text_size(px(11.))
                    .line_height(px(SUB_ROW_LINE_HEIGHT))
                    .text_color(content(0.85))
                    .child(format!("@{}", sub.handle)),
            )
            .child(status_el)
            .when_some(sid, |d, id| {
                d.on_click(cx.listener(move |this, _, window, cx| {
                    this.open_from_activity(id, window, cx);
                }))
            });

        div()
            .flex_shrink_0()
            .relative()
            .pl(px(18.))
            .child(crate::activity::rail_branch_at(
                last,
                true,
                TREE_RAIL_BRANCH_OFFSET_Y,
            ))
            .child(row)
            .into_any()
    }

    /// The Done scrollable viewport: subtle time-bucket headers, two-row task
    /// cards (with inline expandable orchestrator trees), and a minimal bottom
    /// hairline footer for Mark read / Clear.
    fn done_scroll_body(
        &mut self,
        done: Vec<DoneItem>,
        dock_height: f32,
        now: u64,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let count = done.len();
        let unseen = done.iter().filter(|d| d.unseen()).count();
        let mut mark_read_ids = Vec::new();
        for item in &done {
            item.session_ids(&mut mark_read_ids);
        }

        let show_buckets = count > 1
            || done
                .first()
                .is_some_and(|d| now.saturating_sub(d.finished_at()) > ONE_HOUR_MS);
        let overnight_unseen = done
            .iter()
            .filter(|d| {
                DoneBucket::from_age(now.saturating_sub(d.finished_at())) == DoneBucket::Overnight
                    && d.unseen()
            })
            .count();
        let mut rows = Vec::with_capacity(done.len() + 3);
        let mut last_bucket: Option<DoneBucket> = None;
        for item in done {
            if show_buckets {
                let bucket = DoneBucket::from_age(now.saturating_sub(item.finished_at()));
                if last_bucket != Some(bucket) {
                    let hint = (bucket == DoneBucket::Overnight && overnight_unseen > 0)
                        .then(|| format!("{overnight_unseen} unseen"));
                    rows.push(
                        div()
                            .flex_shrink_0()
                            .px_2()
                            .pt(px(if last_bucket.is_none() { 4. } else { 8. }))
                            .pb(px(3.))
                            .flex()
                            .items_center()
                            .justify_between()
                            .text_size(px(10.5))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(content(0.4))
                            .child(bucket.label())
                            .children(hint.map(|h| {
                                div()
                                    .text_size(px(10.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(rgb(EMERALD))
                                    .child(h)
                            }))
                            .into_any(),
                    );
                    last_bucket = Some(bucket);
                }
            }
            rows.push(self.done_item_row(item, now, cx));
        }

        // Reserve room for the 26px hairline footer inside the same dock height budget.
        let list_max_h = (dock_height - 26.).max(110.);
        div()
            .flex()
            .flex_col()
            .child(
                div()
                    .id("sidebar-done-list")
                    .debug_selector(|| "sidebar-done-list".into())
                    .flex()
                    .flex_col()
                    .gap_px()
                    .px_1()
                    .pb_1()
                    .max_h(px(list_max_h))
                    .overflow_y_scroll()
                    .track_scroll(&self.activity_done_scroll)
                    .children(rows),
            )
            .child(
                div()
                    .border_t_1()
                    .border_color(content(0.06))
                    .flex()
                    .items_center()
                    .when(unseen > 0, |d| {
                        let ids = mark_read_ids.clone();
                        d.child(
                            div()
                                .id("sidebar-done-mark-read")
                                .debug_selector(|| "sidebar-done-mark-read".into())
                                .role(Role::Button)
                                .aria_label("Mark all done sessions as read")
                                .cursor_pointer()
                                .flex_1()
                                .flex()
                                .items_center()
                                .justify_center()
                                .px_2()
                                .py_1()
                                .text_size(px(11.))
                                .text_color(content(0.45))
                                .hover(|s| s.bg(content(0.08)).text_color(content(1.)))
                                .child("Mark read")
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    for &id in &ids {
                                        if this.unseen_finished.remove(&id) {
                                            this.refresh_session_mark(id, cx);
                                        }
                                    }
                                    this.invalidate_chrome(cx);
                                    this.notify_activity_chrome(cx);
                                })),
                        )
                        .child(div().w_px().h(px(12.)).bg(content(0.08)))
                    })
                    .child(
                        div()
                            .id("sidebar-done-clear")
                            .debug_selector(|| "sidebar-done-clear".into())
                            .role(Role::Button)
                            .aria_label("Clear done list")
                            .cursor_pointer()
                            .flex_1()
                            .flex()
                            .items_center()
                            .justify_center()
                            .px_2()
                            .py_1()
                            .text_size(px(11.))
                            .text_color(content(0.4))
                            .hover(|s| s.bg(content(0.08)).text_color(content(1.)))
                            .child("Clear")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.workspace.recent_done.clear();
                                this.workspace.done_cleared_at = monocode_core::time::now_ms();
                                this.save_state(cx);
                                this.notify_activity_chrome(cx);
                            })),
                    ),
            )
            .into_any()
    }

    fn done_item_row(&mut self, item: DoneItem, now: u64, cx: &mut Context<Self>) -> AnyElement {
        match item {
            DoneItem::Direct(agent) => self.done_agent_row(agent, None, now, cx),
            DoneItem::OrphanSubagent {
                agent,
                handle,
                lead_title,
            } => self.done_agent_row(agent, Some((handle, lead_title)), now, cx),
            DoneItem::Orchestrator {
                lead,
                subagents,
                failed_count,
                any_unseen,
            } => self.done_orchestrator_row(lead, subagents, failed_count, any_unseen, now, cx),
        }
    }

    fn done_orchestrator_row(
        &mut self,
        lead: DoneAgent,
        subagents: Vec<DoneSubagent>,
        failed_count: usize,
        any_unseen: bool,
        now: u64,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = lead.id;
        let project = self.project_label(&lead.cwd);
        let age = monocode_core::time::relative(lead.finished_at, now);
        let selected = self.selected_sessions.contains(&id)
            || (self.workspace.active == Some(id) && !self.mono_active(cx));
        let expanded = self.activity_expanded_done_leads.contains(&id);
        let total = subagents.len();
        let ok = total.saturating_sub(failed_count);

        let pill = (!subagents.is_empty()).then(|| {
            let (bg, border, fg, text) = if failed_count > 0 {
                (
                    rgba((AMBER << 8) | 0x24),
                    rgba((AMBER << 8) | 0x4d),
                    rgb(AMBER),
                    format!("{ok}/{total} · {failed_count}!"),
                )
            } else {
                (
                    rgba((LEAD_TINT << 8) | 0x22),
                    rgba((LEAD_TINT << 8) | 0x44),
                    rgb(LEAD_TINT),
                    format!("{total} sub"),
                )
            };
            div()
                .id(("done-lead-toggle", id as usize))
                .debug_selector(move || format!("done-lead-toggle-{id}"))
                .role(Role::Button)
                .aria_expanded(expanded)
                .aria_label(format!("{total} sub-agents"))
                .cursor_pointer()
                .flex_shrink_0()
                .flex()
                .items_center()
                .gap(px(3.))
                .h(px(17.))
                .px(px(5.))
                .rounded(px(4.))
                .bg(bg)
                .border_1()
                .border_color(border)
                .text_size(px(10.))
                .font_weight(FontWeight::MEDIUM)
                .text_color(fg)
                .child(text)
                .child(
                    icon(
                        if expanded {
                            "chevron-up"
                        } else {
                            "chevron-down"
                        },
                        PILL_CHEVRON_ICON_SIZE,
                    )
                    .text_color(fg),
                )
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .on_click(cx.listener(move |this, _, _, cx| {
                    cx.stop_propagation();
                    if !this.activity_expanded_done_leads.remove(&id) {
                        this.activity_expanded_done_leads.insert(id);
                    }
                    this.notify_activity_chrome(cx);
                }))
        });

        let sub_rows: Vec<_> = if expanded {
            let len = subagents.len();
            subagents
                .into_iter()
                .enumerate()
                .map(|(ix, sub)| self.done_subagent_row(id, ix, ix + 1 == len, sub, cx))
                .collect()
        } else {
            Vec::new()
        };

        let header = div()
            .id(("done-agent", id as usize))
            .debug_selector(move || format!("done-agent-{id}"))
            .role(Role::Button)
            .aria_label(format!(
                "Orchestrator {}, {}, {} sub-agents",
                lead.title, project, total
            ))
            .cursor_pointer()
            .flex_shrink_0()
            .w_full()
            .flex()
            .flex_col()
            .rounded_md()
            .px_2()
            .py(px(CARD_PADDING_Y))
            .when(selected, |d| d.bg(content(0.1)))
            .when(!selected, |d| d.hover(|s| s.bg(content(0.08))))
            .child(
                div()
                    .min_w_0()
                    .flex()
                    .items_center()
                    .gap(px(TITLE_ICON_GAP))
                    .child(
                        div()
                            .debug_selector(move || format!("done-agent-title-mark-{id}"))
                            .flex_shrink_0()
                            .child(self.project_mark(&lead.cwd, TITLE_ICON_SIZE)),
                    )
                    .child(
                        div()
                            .debug_selector(move || format!("done-agent-title-{id}"))
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .text_size(px(13.))
                            .line_height(px(18.))
                            .font_weight(if any_unseen {
                                FontWeight::SEMIBOLD
                            } else {
                                FontWeight::MEDIUM
                            })
                            .text_color(content(if any_unseen { 1. } else { 0.75 }))
                            .child(lead.title),
                    )
                    .when(any_unseen, |d| {
                        d.child(
                            div()
                                .size(px(6.))
                                .flex_shrink_0()
                                .rounded_full()
                                .bg(rgb(EMERALD)),
                        )
                    })
                    .child(
                        div()
                            .flex_shrink_0()
                            .flex()
                            .items_center()
                            .gap_1()
                            .child(
                                div()
                                    .debug_selector(move || format!("done-agent-orch-mark-{id}"))
                                    .flex_shrink_0()
                                    .flex()
                                    .items_center()
                                    .child(
                                        icon("share", ORCHESTRATOR_ICON_SIZE)
                                            .text_color(rgb(LEAD_TINT)),
                                    ),
                            )
                            .child(
                                div()
                                    .debug_selector(move || format!("done-agent-age-{id}"))
                                    .flex_shrink_0()
                                    .text_size(px(11.))
                                    .font_features(crate::right_panel::tabular())
                                    .text_color(content(0.4))
                                    .child(age),
                            ),
                    ),
            )
            .child(
                div()
                    .mt(px(ROW_META_GAP))
                    .pl(px(TITLE_CONTENT_INDENT))
                    .min_w_0()
                    .flex()
                    .items_center()
                    .gap_1p5()
                    .text_size(px(11.))
                    .line_height(px(SECONDARY_LINE_HEIGHT))
                    .text_color(content(0.45))
                    .child(
                        div()
                            .debug_selector(move || format!("done-agent-meta-mark-{id}"))
                            .flex_shrink_0()
                            .child(provider_icon(&lead.provider, META_ICON_SIZE)),
                    )
                    .child(div().flex_1().min_w_0().truncate().child(project))
                    .children(pill),
            )
            .on_click(cx.listener(move |this, _, window, cx| {
                this.open_from_activity(id, window, cx);
            }));

        div()
            .flex_shrink_0()
            .flex()
            .flex_col()
            .child(header)
            .when(!sub_rows.is_empty(), |d| {
                d.child(
                    div()
                        .flex_shrink_0()
                        .ml(px(TREE_RAIL_OFFSET_X))
                        .pb(px(3.))
                        .flex()
                        .flex_col()
                        .children(sub_rows),
                )
            })
            .into_any()
    }

    fn done_subagent_row(
        &self,
        lead_id: i64,
        ix: usize,
        last: bool,
        sub: DoneSubagent,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let open_id = sub.openable.then_some(sub.session).flatten();
        let selected = open_id.is_some_and(|sid| {
            self.selected_sessions.contains(&sid)
                || (self.workspace.active == Some(sid) && !self.mono_active(cx))
        });
        let status_el: AnyElement = if sub.failed {
            div()
                .flex_shrink_0()
                .flex()
                .items_center()
                .gap(px(3.))
                .text_size(px(10.5))
                .text_color(rgb(ROSE))
                .child(icon("circle-x", SUB_STATUS_ICON_SIZE).text_color(rgb(ROSE)))
                .child("Failed")
                .into_any_element()
        } else if sub.stopped {
            div()
                .flex_shrink_0()
                .text_size(px(10.5))
                .text_color(content(0.45))
                .child("Stopped")
                .into_any_element()
        } else {
            let text = sub
                .duration_ms
                .map(live_elapsed)
                .unwrap_or_else(|| "Done".to_owned());
            div()
                .flex_shrink_0()
                .flex()
                .items_center()
                .gap(px(3.))
                .text_size(px(10.5))
                .text_color(rgb(EMERALD))
                .child(icon("check", SUB_STATUS_ICON_SIZE).text_color(rgb(EMERALD)))
                .child(text)
                .into_any_element()
        };

        let row = div()
            .id(("done-subagent", (lead_id as usize) << 8 | ix))
            .debug_selector(move || match open_id {
                Some(id) => format!("done-subagent-{id}"),
                None => format!("done-subagent-{lead_id}-{ix}"),
            })
            .role(Role::Button)
            .aria_label(format!("Sub-agent @{}, {}", sub.handle, sub.title))
            .when(open_id.is_some(), |d| d.cursor_pointer())
            .w_full()
            .min_w_0()
            .flex()
            .items_center()
            .gap(px(6.))
            .rounded(px(5.))
            .px(px(6.))
            .py(px(3.5))
            .when(sub.archived && !selected, |d| d.opacity(0.72))
            .when(selected, |d| d.bg(content(0.1)))
            .when(!selected && open_id.is_some(), |d| {
                let archived = sub.archived;
                d.hover(move |s| {
                    let s = s.bg(content(0.08));
                    if archived { s.opacity(1.) } else { s }
                })
            })
            .child(provider_icon(&sub.provider, SUB_PROVIDER_ICON_SIZE))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .font_family(crate::fonts::mono())
                    .text_size(px(11.))
                    .line_height(px(SUB_ROW_LINE_HEIGHT))
                    .font_weight(if sub.unseen {
                        FontWeight::SEMIBOLD
                    } else {
                        FontWeight::NORMAL
                    })
                    .text_color(content(if sub.unseen { 1. } else { 0.8 }))
                    .child(format!("@{}", sub.handle)),
            )
            .when(sub.unseen, |d| {
                d.child(
                    div()
                        .size(px(6.))
                        .flex_shrink_0()
                        .rounded_full()
                        .bg(rgb(EMERALD)),
                )
            })
            .child(status_el)
            .when_some(open_id, |d, id| {
                d.on_click(cx.listener(move |this, _, window, cx| {
                    this.open_from_activity(id, window, cx);
                }))
            });

        div()
            .flex_shrink_0()
            .relative()
            .pl(px(18.))
            .child(crate::activity::rail_branch_at(
                last,
                true,
                TREE_RAIL_BRANCH_OFFSET_Y,
            ))
            .child(row)
            .into_any()
    }

    fn done_agent_row(
        &mut self,
        agent: DoneAgent,
        orphan: Option<(String, Option<String>)>,
        now: u64,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = agent.id;
        let project = self.project_label(&agent.cwd);
        let age = monocode_core::time::relative(agent.finished_at, now);
        let duration = agent.duration_ms.map(live_elapsed);
        let clock_pill = (duration.is_none() && agent.backfilled)
            .then(|| format_local_clock(agent.finished_at))
            .flatten();
        let selected = self.selected_sessions.contains(&id)
            || (self.workspace.active == Some(id) && !self.mono_active(cx));
        let display_title = match &orphan {
            Some((handle, _)) => format!("@{handle}"),
            None => agent.title.clone(),
        };
        let subtitle = match &orphan {
            Some((_, Some(lead_title))) => format!("{project} · {lead_title}"),
            _ => project.clone(),
        };
        let label = [
            Some(display_title.clone()),
            Some(project),
            agent.unseen.then(|| "New reply".to_owned()),
            Some(if age == "now" {
                "Finished just now".to_owned()
            } else {
                format!("Finished {age} ago")
            }),
            duration.as_ref().map(|d| format!("ran {d}")),
        ]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(", ");
        div()
            .id(("done-agent", id as usize))
            .debug_selector(move || format!("done-agent-{id}"))
            .role(Role::Button)
            .aria_label(label)
            .cursor_pointer()
            .flex_shrink_0()
            .w_full()
            .flex()
            .flex_col()
            .rounded_md()
            .px_2()
            .py(px(CARD_PADDING_Y))
            .when(selected, |d| d.bg(content(0.1)))
            .when(!selected, |d| d.hover(|s| s.bg(content(0.08))))
            .child(
                div()
                    .min_w_0()
                    .flex()
                    .items_center()
                    .gap(px(TITLE_ICON_GAP))
                    .child(
                        div()
                            .debug_selector(move || format!("done-agent-title-mark-{id}"))
                            .flex_shrink_0()
                            .child(self.project_mark(&agent.cwd, TITLE_ICON_SIZE)),
                    )
                    .child(
                        div()
                            .debug_selector(move || format!("done-agent-title-{id}"))
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .when(orphan.is_some(), |d| d.font_family(crate::fonts::mono()))
                            .text_size(px(if orphan.is_some() { 12. } else { 13. }))
                            .line_height(px(18.))
                            .font_weight(if agent.unseen {
                                FontWeight::SEMIBOLD
                            } else {
                                FontWeight::MEDIUM
                            })
                            .text_color(content(if agent.unseen { 1. } else { 0.75 }))
                            .child(display_title),
                    )
                    .when(orphan.is_some(), |d| {
                        d.child(
                            div()
                                .flex_shrink_0()
                                .px(px(4.))
                                .rounded(px(4.))
                                .bg(content(0.06))
                                .text_size(px(9.5))
                                .text_color(content(0.5))
                                .child("Sub"),
                        )
                    })
                    .when(agent.unseen, |d| {
                        d.child(
                            div()
                                .size(px(6.))
                                .flex_shrink_0()
                                .rounded_full()
                                .bg(rgb(EMERALD)),
                        )
                    })
                    .child(
                        div()
                            .flex_shrink_0()
                            .text_size(px(11.))
                            .font_features(crate::right_panel::tabular())
                            .text_color(content(0.4))
                            .child(age),
                    ),
            )
            .child(
                div()
                    .mt(px(ROW_META_GAP))
                    .pl(px(TITLE_CONTENT_INDENT))
                    .min_w_0()
                    .flex()
                    .items_center()
                    .gap_1p5()
                    .text_size(px(11.))
                    .line_height(px(SECONDARY_LINE_HEIGHT))
                    .text_color(content(0.45))
                    .child(
                        div()
                            .debug_selector(move || format!("done-agent-meta-mark-{id}"))
                            .flex_shrink_0()
                            .child(provider_icon(&agent.provider, META_ICON_SIZE)),
                    )
                    .child(div().flex_1().min_w_0().truncate().child(subtitle))
                    .children(clock_pill.map(|clock| {
                        div()
                            .flex_shrink_0()
                            .px(px(5.))
                            .rounded(px(4.))
                            .bg(content(0.06))
                            .text_size(px(10.))
                            .font_features(crate::right_panel::tabular())
                            .text_color(content(0.45))
                            .child(clock)
                    }))
                    .children(duration.map(|duration| {
                        div()
                            .flex_shrink_0()
                            .flex()
                            .items_center()
                            .gap_1()
                            .font_features(crate::right_panel::tabular())
                            .child(icon("check", DONE_CHECK_ICON_SIZE).text_color(rgb(EMERALD)))
                            .child(duration)
                    })),
            )
            .on_click(cx.listener(move |this, _, window, cx| {
                this.open_from_activity(id, window, cx);
            }))
            .into_any()
    }

    fn open_from_activity(&mut self, id: i64, window: &mut Window, cx: &mut Context<Self>) {
        self.selected_sessions.clear();
        self.selection_anchor = Some(id);
        self.open(id, window, cx);
        self.invalidate_chrome(cx);
        cx.notify();
    }

    fn live_agent_card(
        &mut self,
        agent: LiveAgent,
        orphan: Option<(String, Option<String>)>,
        now: u64,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = agent.id;
        let project = self.project_label(&agent.cwd);
        let elapsed = agent
            .started_at
            .map(|at| live_elapsed(now.saturating_sub(at)));
        let selected = self.selected_sessions.contains(&id)
            || (self.workspace.active == Some(id) && !self.mono_active(cx));
        let status: AnyElement = if agent.needs_approval {
            icon("alert-circle", STATUS_ICON_SIZE)
                .text_color(rgb(AMBER))
                .into_any_element()
        } else {
            let provider = agent.provider.clone();
            let mark = self
                .live_marks
                .entry(id)
                .or_insert_with(|| {
                    cx.new(|cx| {
                        let mut mark = SessionMark::tab(provider.clone());
                        mark.set(&provider, MarkState::Working, cx);
                        mark
                    })
                })
                .clone();
            div()
                .size(px(STATUS_ICON_SIZE))
                .flex_shrink_0()
                .flex()
                .items_center()
                .justify_center()
                .child(mark)
                .into_any_element()
        };
        let display_title = match &orphan {
            Some((handle, _)) => format!("@{handle}"),
            None => agent.title.clone(),
        };
        let subtitle = match &orphan {
            Some((_, Some(lead_title))) => format!("{project} · {lead_title}"),
            _ => project.clone(),
        };
        let label = [
            Some(display_title.clone()),
            Some(project.clone()),
            Some(agent.activity.clone()),
            elapsed.clone(),
        ]
        .into_iter()
        .flatten()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(", ");
        div()
            .id(("live-agent", id as usize))
            .debug_selector(move || format!("live-agent-{id}"))
            .role(Role::Button)
            .aria_label(label)
            .cursor_pointer()
            .flex_shrink_0()
            .w_full()
            .flex()
            .flex_col()
            .rounded_md()
            .px_2()
            .py(px(CARD_PADDING_Y))
            .when(selected, |d| d.bg(content(0.1)))
            .when(!selected, |d| d.hover(|s| s.bg(content(0.08))))
            .child(
                div()
                    .min_w_0()
                    .flex()
                    .items_center()
                    .gap(px(TITLE_ICON_GAP))
                    .child(
                        div()
                            .debug_selector(move || format!("live-agent-title-mark-{id}"))
                            .flex_shrink_0()
                            .child(self.project_mark_active(
                                &agent.cwd,
                                TITLE_ICON_SIZE,
                                !agent.needs_approval,
                            )),
                    )
                    .child(
                        div()
                            .debug_selector(move || format!("live-agent-title-{id}"))
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .when(orphan.is_some(), |d| d.font_family(crate::fonts::mono()))
                            .text_size(px(if orphan.is_some() { 12. } else { 13. }))
                            .line_height(px(18.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(content(1.))
                            .child(display_title),
                    )
                    .when(orphan.is_some(), |d| {
                        d.child(
                            div()
                                .flex_shrink_0()
                                .px(px(4.))
                                .rounded(px(4.))
                                .bg(content(0.06))
                                .text_size(px(9.5))
                                .text_color(content(0.5))
                                .child("Sub"),
                        )
                    }),
            )
            .child(
                div()
                    .mt(px(ROW_META_GAP))
                    .pl(px(TITLE_CONTENT_INDENT))
                    .min_w_0()
                    .flex()
                    .items_center()
                    .gap_1p5()
                    .text_size(px(11.))
                    .line_height(px(SECONDARY_LINE_HEIGHT))
                    .text_color(if agent.needs_approval {
                        rgb(AMBER).into()
                    } else {
                        content(0.5)
                    })
                    .child(
                        div()
                            .debug_selector(move || format!("live-agent-status-mark-{id}"))
                            .flex_shrink_0()
                            .flex()
                            .items_center()
                            .child(status),
                    )
                    .child(div().min_w_0().truncate().child(agent.activity)),
            )
            .child(
                div()
                    .mt(px(ROW_META_GAP))
                    .pl(px(TITLE_CONTENT_INDENT))
                    .min_w_0()
                    .flex()
                    .items_center()
                    .gap_1p5()
                    .text_size(px(11.))
                    .line_height(px(SECONDARY_LINE_HEIGHT))
                    .text_color(content(0.45))
                    .child(
                        div()
                            .debug_selector(move || format!("live-agent-meta-mark-{id}"))
                            .flex_shrink_0()
                            .child(provider_icon(&agent.provider, META_ICON_SIZE)),
                    )
                    .child(div().flex_1().min_w_0().truncate().child(subtitle))
                    .children(elapsed.map(|elapsed| {
                        div()
                            .flex_shrink_0()
                            .font_features(crate::right_panel::tabular())
                            .child(elapsed)
                    })),
            )
            .on_click(cx.listener(move |this, _, window, cx| {
                this.open_from_activity(id, window, cx);
            }))
            .into_any()
    }
}

#[cfg(test)]
mod tests {
    use super::super::*;
    use super::ONE_HOUR_MS;
    use gpui::{TestAppContext, WindowHandle};
    use monocode_core::orchestration::{Summary, SummaryTask};

    fn selector(name: String) -> &'static str {
        Box::leak(name.into_boxed_str())
    }

    fn set_busy(
        window: WindowHandle<Shell>,
        id: i64,
        busy: bool,
        visual: &mut gpui::VisualTestContext,
    ) {
        window
            .update(visual, |shell, _, cx| {
                shell.sessions[&id].update(cx, |session, cx| {
                    session.busy = busy;
                    cx.emit(SessionChanged);
                });
            })
            .unwrap();
        visual.run_until_parked();
    }

    fn set_updated_at(
        window: WindowHandle<Shell>,
        id: i64,
        updated_at: u64,
        has_messages: bool,
        visual: &mut gpui::VisualTestContext,
    ) {
        window
            .update(visual, |shell, _, cx| {
                if let Some(summary) = shell.session_summaries.get_mut(&id) {
                    summary.updated_at = updated_at;
                    summary.has_messages = has_messages;
                }
                if let Some(view) = shell.sessions.get(&id) {
                    view.update(cx, |session, _| {
                        session.summary.updated_at = updated_at;
                        session.summary.has_messages = has_messages;
                    });
                }
                shell.notify_sidebar(cx);
            })
            .unwrap();
        visual.run_until_parked();
    }

    #[gpui::test]
    fn done_section_starts_folded_lists_newest_first_and_survives_restart(cx: &mut TestAppContext) {
        let (window, a, b) = super::super::tests::window(cx);
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        // Age the fixture's pre-existing chat past 24h so we start from an empty card.
        let old =
            monocode_core::time::now_ms().saturating_sub(crate::workspace::DONE_WINDOW_MS + 60_000);
        set_updated_at(window, a, old, true, visual);
        assert!(visual.debug_bounds("sidebar-activity-card").is_none());
        for id in [a, b] {
            set_busy(window, id, true, visual);
            set_busy(window, id, false, visual);
        }
        window
            .update(visual, |shell, _, _| {
                let order: Vec<_> = shell.workspace.recent_done.iter().map(|t| t.id).collect();
                assert_eq!(order, vec![b, a], "the latest finish comes first");
                assert!(!shell.workspace.sidebar_done_open);
            })
            .unwrap();
        assert!(
            visual.debug_bounds("sidebar-activity-card").is_some(),
            "finished chats keep the card on screen"
        );
        assert!(visual.debug_bounds("sidebar-done-toggle").is_some());
        assert!(
            visual
                .debug_bounds(selector(format!("done-agent-{a}")))
                .is_none(),
            "the Done list is folded by default"
        );

        let toggle = visual.debug_bounds("sidebar-done-toggle").unwrap();
        visual.simulate_click(toggle.center(), Default::default());
        visual.run_until_parked();
        let first = visual
            .debug_bounds(selector(format!("done-agent-{b}")))
            .unwrap();
        let second = visual
            .debug_bounds(selector(format!("done-agent-{a}")))
            .unwrap();
        assert!(first.top() < second.top());
        window
            .update(visual, |shell, _, _| {
                assert!(shell.workspace.sidebar_done_open);
                let saved = shell.latest_state.lock().unwrap().clone();
                let known = [(a, String::new()), (b, String::new())];
                let restored = Workspace::restore(Some(&saved), &known, "/work/monocode");
                assert!(restored.sidebar_done_open);
                assert_eq!(restored.recent_done, shell.workspace.recent_done);
                let restored = Workspace::restore(Some(&saved), &known[..1], "/work/monocode");
                assert_eq!(
                    restored
                        .recent_done
                        .iter()
                        .map(|t| t.id)
                        .collect::<Vec<_>>(),
                    vec![a],
                    "deleted chats drop out on restore"
                );
            })
            .unwrap();

        set_busy(window, a, true, visual);
        assert!(
            visual
                .debug_bounds(selector(format!("done-agent-{a}")))
                .is_none(),
            "a chat working again moves back under Working"
        );
        assert!(
            visual
                .debug_bounds(selector(format!("live-agent-{a}")))
                .is_some()
        );
        set_busy(window, a, false, visual);
        let first = visual
            .debug_bounds(selector(format!("done-agent-{a}")))
            .unwrap();
        let second = visual
            .debug_bounds(selector(format!("done-agent-{b}")))
            .unwrap();
        assert!(first.top() < second.top(), "its new finish is the latest");

        let clear = visual.debug_bounds("sidebar-done-clear").unwrap();
        visual.simulate_click(clear.center(), Default::default());
        visual.run_until_parked();
        window
            .update(visual, |shell, _, _| {
                assert!(shell.workspace.recent_done.is_empty());
                assert!(shell.workspace.done_cleared_at > 0);
            })
            .unwrap();
        assert!(visual.debug_bounds("sidebar-activity-card").is_none());
    }

    #[gpui::test]
    fn done_backfills_overnight_sessions_within_24h_and_excludes_older_ones(
        cx: &mut TestAppContext,
    ) {
        let (window, a, b) = super::super::tests::window(cx);
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        let now = monocode_core::time::now_ms();
        // `a` finished 8 hours ago (overnight); `b` finished 30 hours ago (outside 24h).
        set_updated_at(window, a, now - 8 * ONE_HOUR_MS, true, visual);
        set_updated_at(window, b, now - 30 * ONE_HOUR_MS, true, visual);

        window
            .update(visual, |shell, _, cx| {
                let done = shell.done_agents(cx);
                let ids: Vec<i64> = done.iter().map(|d| d.id).collect();
                assert_eq!(ids, vec![a], "only the session within 24h is backfilled");
                assert!(done[0].backfilled);
            })
            .unwrap();

        let toggle = visual.debug_bounds("sidebar-done-toggle").unwrap();
        visual.simulate_click(toggle.center(), Default::default());
        visual.run_until_parked();
        assert!(
            visual
                .debug_bounds(selector(format!("done-agent-{a}")))
                .is_some(),
            "overnight backfilled session renders in Done"
        );
        assert!(
            visual
                .debug_bounds(selector(format!("done-agent-{b}")))
                .is_none(),
            "session older than 24h stays out of Done"
        );
    }

    #[gpui::test]
    fn orchestrator_groups_subagents_in_working_and_done_including_closed_workers(
        cx: &mut TestAppContext,
    ) {
        let (window, worker, lead) = super::super::tests::window(cx);
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        let now = monocode_core::time::now_ms();
        set_updated_at(window, lead, now - 2 * ONE_HOUR_MS, true, visual);
        set_updated_at(window, worker, now - 2 * ONE_HOUR_MS, true, visual);

        window
            .update(visual, |shell, _, cx| {
                shell.orchestration_summaries.insert(
                    lead,
                    Summary {
                        live: true,
                        tasks: vec![SummaryTask {
                            session: Some(worker),
                            name: "trace-ipc".into(),
                            title: "Trace mobile RPC latency".into(),
                            provider: "codex".into(),
                            model: None,
                            status: "running".into(),
                            outcome: None,
                        }],
                    },
                );
                shell.notify_sidebar(cx);
            })
            .unwrap();
        visual.run_until_parked();

        // Worker is running while lead itself is idle waiting for it: lead appears in Working
        // with the worker nested underneath, and does NOT duplicate into Done.
        set_busy(window, worker, true, visual);
        assert!(
            visual
                .debug_bounds(selector(format!("live-agent-{lead}")))
                .is_some(),
            "lead with active sub-agent appears in Working"
        );
        assert!(
            visual
                .debug_bounds(selector(format!("live-subagent-{worker}")))
                .is_some(),
            "working lead unfolds its sub-agent tree by default"
        );
        assert!(
            visual
                .debug_bounds(selector(format!("done-agent-{lead}")))
                .is_none(),
            "active lead does not duplicate in Done"
        );

        // Collapse the working lead tree via its pill.
        let work_toggle = visual
            .debug_bounds(selector(format!("working-lead-toggle-{lead}")))
            .unwrap();
        visual.simulate_click(work_toggle.center(), Default::default());
        visual.run_until_parked();
        assert!(
            visual
                .debug_bounds(selector(format!("live-subagent-{worker}")))
                .is_none(),
            "clicking the lead pill folds its working sub-agents"
        );

        // Worker finishes and gets closed (archived): lead moves into Done and still
        // exposes the closed sub-agent when expanded.
        set_busy(window, worker, false, visual);
        window
            .update(visual, |shell, _, cx| {
                if let Some(summary) = shell.orchestration_summaries.get_mut(&lead) {
                    summary.live = false;
                    summary.tasks[0].status = "closed".into();
                    summary.tasks[0].outcome = Some("completed".into());
                }
                if let Some(s) = shell.session_summaries.get_mut(&worker) {
                    s.archived = true;
                }
                if let Some(v) = shell.sessions.get(&worker) {
                    v.update(cx, |v, _| v.summary.archived = true);
                }
                shell.unseen_finished.insert(lead);
                shell.notify_sidebar(cx);
            })
            .unwrap();
        visual.run_until_parked();

        let done_toggle = visual.debug_bounds("sidebar-done-toggle").unwrap();
        visual.simulate_click(done_toggle.center(), Default::default());
        visual.run_until_parked();
        assert!(
            visual
                .debug_bounds(selector(format!("done-agent-{lead}")))
                .is_some(),
            "orchestrator lead appears in Done"
        );
        assert!(
            visual
                .debug_bounds(selector(format!("done-subagent-{worker}")))
                .is_none(),
            "done lead starts folded to keep the 24h list clean"
        );

        // Unfold the done lead's sub-agent tree: even the closed/archived worker is visible.
        let lead_toggle = visual
            .debug_bounds(selector(format!("done-lead-toggle-{lead}")))
            .unwrap();
        visual.simulate_click(lead_toggle.center(), Default::default());
        visual.run_until_parked();
        assert!(
            visual
                .debug_bounds(selector(format!("done-subagent-{worker}")))
                .is_some(),
            "closed/archived sub-agent remains accessible under its lead in Done"
        );

        // Mark read clears unseen badges without deleting the 24h Done items.
        let mark_read = visual.debug_bounds("sidebar-done-mark-read").unwrap();
        visual.simulate_click(mark_read.center(), Default::default());
        visual.run_until_parked();
        window
            .update(visual, |shell, _, _| {
                assert!(!shell.unseen_finished.contains(&lead));
            })
            .unwrap();
        assert!(
            visual
                .debug_bounds(selector(format!("done-agent-{lead}")))
                .is_some(),
            "Mark read keeps the 24h Done list intact"
        );
    }

    #[gpui::test]
    fn activity_card_icon_sizes_and_alignment_grid(cx: &mut TestAppContext) {
        let (window, worker, lead) = super::super::tests::window(cx);
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        let now = monocode_core::time::now_ms();
        let direct = window
            .update(visual, |shell, _, cx| {
                let summary = locked(&shell.store)
                    .unwrap()
                    .create("claude", &shell.workspace.project)
                    .unwrap();
                let id = summary.id;
                shell.add(summary, cx);
                shell.orchestration_summaries.insert(
                    lead,
                    Summary {
                        live: true,
                        tasks: vec![SummaryTask {
                            session: Some(worker),
                            name: "align-worker".into(),
                            title: "Verify alignment".into(),
                            provider: "codex".into(),
                            model: None,
                            status: "running".into(),
                            outcome: None,
                        }],
                    },
                );
                shell.notify_sidebar(cx);
                id
            })
            .unwrap();
        set_updated_at(window, lead, now - 60_000, true, visual);
        set_updated_at(window, worker, now - 60_000, true, visual);
        set_updated_at(window, direct, now - 60_000, true, visual);

        // Both a direct card and an orchestrator card are live in Working.
        set_busy(window, direct, true, visual);
        set_busy(window, worker, true, visual);

        let direct_card = visual
            .debug_bounds(selector(format!("live-agent-{direct}")))
            .unwrap();
        let lead_card = visual
            .debug_bounds(selector(format!("live-agent-{lead}")))
            .unwrap();
        let direct_title_mark = visual
            .debug_bounds(selector(format!("live-agent-title-mark-{direct}")))
            .unwrap();
        let lead_title_mark = visual
            .debug_bounds(selector(format!("live-agent-title-mark-{lead}")))
            .unwrap();
        let direct_title = visual
            .debug_bounds(selector(format!("live-agent-title-{direct}")))
            .unwrap();
        let lead_title = visual
            .debug_bounds(selector(format!("live-agent-title-{lead}")))
            .unwrap();
        let direct_status_mark = visual
            .debug_bounds(selector(format!("live-agent-status-mark-{direct}")))
            .unwrap();
        let lead_status_mark = visual
            .debug_bounds(selector(format!("live-agent-status-mark-{lead}")))
            .unwrap();
        let direct_meta_mark = visual
            .debug_bounds(selector(format!("live-agent-meta-mark-{direct}")))
            .unwrap();
        let lead_meta_mark = visual
            .debug_bounds(selector(format!("live-agent-meta-mark-{lead}")))
            .unwrap();
        let lead_orch_mark = visual
            .debug_bounds(selector(format!("live-agent-orch-mark-{lead}")))
            .unwrap();
        let working_sub = visual
            .debug_bounds(selector(format!("live-subagent-{worker}")))
            .unwrap();

        assert_eq!(
            direct_title_mark.size,
            gpui::size(px(super::TITLE_ICON_SIZE), px(super::TITLE_ICON_SIZE)),
            "direct working card title project mark renders at 12x12"
        );
        assert_eq!(
            lead_title_mark.size,
            gpui::size(px(super::TITLE_ICON_SIZE), px(super::TITLE_ICON_SIZE)),
            "orchestrator working card title project mark renders at 12x12"
        );
        assert_eq!(
            lead_title_mark.left(),
            direct_title_mark.left(),
            "direct and orchestrator working project icons share the same leading position"
        );
        assert_eq!(
            direct_status_mark.size,
            gpui::size(px(super::STATUS_ICON_SIZE), px(super::STATUS_ICON_SIZE)),
            "direct working card status icon renders at 12x12"
        );
        assert_eq!(
            lead_status_mark.size,
            gpui::size(px(super::STATUS_ICON_SIZE), px(super::STATUS_ICON_SIZE)),
            "orchestrator working card status icon renders at 12x12"
        );
        assert_eq!(
            direct_meta_mark.size,
            gpui::size(px(super::META_ICON_SIZE), px(super::META_ICON_SIZE)),
            "direct working card provider icon renders at 12x12"
        );
        assert_eq!(
            lead_meta_mark.size,
            gpui::size(px(super::META_ICON_SIZE), px(super::META_ICON_SIZE)),
            "orchestrator working card provider icon renders at 12x12"
        );
        assert_eq!(
            lead_orch_mark.size,
            gpui::size(
                px(super::ORCHESTRATOR_ICON_SIZE),
                px(super::ORCHESTRATOR_ICON_SIZE)
            ),
            "orchestrator working card share icon renders at 12x12 next to elapsed time"
        );
        assert!(
            lead_orch_mark.top() >= lead_meta_mark.top()
                && lead_orch_mark.bottom() <= lead_meta_mark.bottom()
                && lead_orch_mark.left() > lead_meta_mark.right(),
            "orchestrator working share icon sits on the right side of the meta/time row"
        );
        if let Some(lead_elapsed) =
            visual.debug_bounds(selector(format!("live-agent-elapsed-{lead}")))
        {
            assert!(
                lead_orch_mark.right() < lead_elapsed.left(),
                "orchestrator working share icon sits to the left of the elapsed timer"
            );
        }
        assert_eq!(
            direct_title.left(),
            lead_title.left(),
            "direct and orchestrator Working titles share the 19px alignment axis"
        );
        assert_eq!(
            direct_title.left() - direct_card.left(),
            px(8. + super::TITLE_CONTENT_INDENT),
            "title starts at card px_2 (8px) + 12px icon + 7px gap"
        );
        assert_eq!(
            direct_status_mark.left(),
            direct_title.left(),
            "direct working status row stays flush under the title"
        );
        assert_eq!(
            lead_status_mark.left(),
            lead_title.left(),
            "orchestrator working status row stays flush under the title"
        );
        assert_eq!(
            direct_meta_mark.left(),
            direct_title.left(),
            "direct working meta row stays flush under the title"
        );
        assert_eq!(
            lead_meta_mark.left(),
            lead_title.left(),
            "orchestrator working meta row stays flush under the title"
        );
        assert!(
            direct_meta_mark.top() > direct_status_mark.bottom(),
            "direct working card keeps a dedicated third row for provider, project, and elapsed"
        );
        assert!(
            lead_meta_mark.top() > lead_status_mark.bottom(),
            "orchestrator working card keeps a dedicated third row for provider, project, orchestrator badge, and elapsed"
        );
        assert_eq!(
            working_sub.left() - lead_card.left(),
            px(super::TREE_RAIL_OFFSET_X + 18.),
            "working sub-agent rail spine sits centered under the 12px project icon"
        );
        assert_eq!(
            working_sub.size.height,
            px(24.),
            "working sub-agent row height matches rounded py(3.5) + 16px line height"
        );
        assert_eq!(
            px(14. + super::TREE_RAIL_BRANCH_OFFSET_Y),
            working_sub.size.height / 2.,
            "rail branch arm meets the vertical midpoint of the working sub-agent row"
        );

        // Move both into Done and expand Done + orchestrator tree.
        set_busy(window, direct, false, visual);
        set_busy(window, worker, false, visual);
        let done_toggle = visual.debug_bounds("sidebar-done-toggle").unwrap();
        visual.simulate_click(done_toggle.center(), Default::default());
        visual.run_until_parked();
        let lead_toggle = visual
            .debug_bounds(selector(format!("done-lead-toggle-{lead}")))
            .unwrap();
        visual.simulate_click(lead_toggle.center(), Default::default());
        visual.run_until_parked();

        let direct_done_card = visual
            .debug_bounds(selector(format!("done-agent-{direct}")))
            .unwrap();
        let lead_done_card = visual
            .debug_bounds(selector(format!("done-agent-{lead}")))
            .unwrap();
        let direct_done_title_mark = visual
            .debug_bounds(selector(format!("done-agent-title-mark-{direct}")))
            .unwrap();
        let lead_done_title_mark = visual
            .debug_bounds(selector(format!("done-agent-title-mark-{lead}")))
            .unwrap();
        let direct_done_title = visual
            .debug_bounds(selector(format!("done-agent-title-{direct}")))
            .unwrap();
        let lead_done_title = visual
            .debug_bounds(selector(format!("done-agent-title-{lead}")))
            .unwrap();
        let direct_done_meta_mark = visual
            .debug_bounds(selector(format!("done-agent-meta-mark-{direct}")))
            .unwrap();
        let lead_done_meta_mark = visual
            .debug_bounds(selector(format!("done-agent-meta-mark-{lead}")))
            .unwrap();
        let lead_done_orch_mark = visual
            .debug_bounds(selector(format!("done-agent-orch-mark-{lead}")))
            .unwrap();
        let lead_done_age = visual
            .debug_bounds(selector(format!("done-agent-age-{lead}")))
            .unwrap();
        let done_sub = visual
            .debug_bounds(selector(format!("done-subagent-{worker}")))
            .unwrap();

        assert_eq!(
            direct_done_title_mark.size,
            gpui::size(px(super::TITLE_ICON_SIZE), px(super::TITLE_ICON_SIZE)),
            "direct done card title project mark renders at 12x12"
        );
        assert_eq!(
            lead_done_title_mark.size,
            gpui::size(px(super::TITLE_ICON_SIZE), px(super::TITLE_ICON_SIZE)),
            "orchestrator done card title project mark renders at 12x12"
        );
        assert_eq!(
            lead_done_title_mark.left(),
            direct_done_title_mark.left(),
            "direct and orchestrator done project icons share the same leading position"
        );
        assert_eq!(
            direct_done_meta_mark.size,
            gpui::size(px(super::META_ICON_SIZE), px(super::META_ICON_SIZE)),
            "direct done card provider icon renders at 12x12"
        );
        assert_eq!(
            lead_done_meta_mark.size,
            gpui::size(px(super::META_ICON_SIZE), px(super::META_ICON_SIZE)),
            "orchestrator done card provider icon renders at 12x12"
        );
        assert_eq!(
            lead_done_orch_mark.size,
            gpui::size(
                px(super::ORCHESTRATOR_ICON_SIZE),
                px(super::ORCHESTRATOR_ICON_SIZE)
            ),
            "orchestrator done card share icon renders at 12x12 next to age"
        );
        assert!(
            lead_done_orch_mark.right() < lead_done_age.left()
                && lead_done_orch_mark.top() >= lead_done_title.top()
                && lead_done_orch_mark.bottom() <= lead_done_title.bottom(),
            "orchestrator done share icon sits immediately left of the age on the title row"
        );
        assert_eq!(
            direct_done_title.left(),
            lead_done_title.left(),
            "direct and orchestrator Done titles share the 19px alignment axis"
        );
        assert_eq!(
            direct_done_title.left() - direct_done_card.left(),
            px(8. + super::TITLE_CONTENT_INDENT),
            "done title starts at card px_2 (8px) + 12px icon + 7px gap"
        );
        assert_eq!(
            direct_done_meta_mark.left(),
            direct_done_title.left(),
            "direct done secondary row stays flush under the title"
        );
        assert_eq!(
            lead_done_meta_mark.left(),
            lead_done_title.left(),
            "orchestrator done secondary row stays flush under the title"
        );
        assert!(
            direct_done_meta_mark.top() > direct_done_title.bottom(),
            "direct done card keeps a dedicated second row for provider, project, and duration/clock"
        );
        assert!(
            lead_done_meta_mark.top() > lead_done_title.bottom(),
            "orchestrator done card keeps a dedicated second row for provider, project, and sub-agent pill"
        );
        assert_eq!(
            done_sub.left() - lead_done_card.left(),
            px(super::TREE_RAIL_OFFSET_X + 18.),
            "done sub-agent rail spine sits centered under the 12px project icon"
        );
        assert_eq!(
            done_sub.size.height,
            px(24.),
            "done sub-agent row height matches rounded py(3.5) + 16px line height"
        );
        assert_eq!(
            px(14. + super::TREE_RAIL_BRANCH_OFFSET_Y),
            done_sub.size.height / 2.,
            "rail branch arm meets the vertical midpoint of the done sub-agent row"
        );
    }

    #[gpui::test]
    fn done_rows_never_squish_when_list_overflows_viewport(cx: &mut TestAppContext) {
        let (window, fixture_a, fixture_b) = super::super::tests::window(cx);
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        let now = monocode_core::time::now_ms();
        // Age the fixture sessions out of the 24h window so the Done list contains
        // only the deterministic mix created below.
        let old = now.saturating_sub(crate::workspace::DONE_WINDOW_MS + 60_000);
        set_updated_at(window, fixture_a, old, true, visual);
        set_updated_at(window, fixture_b, old, true, visual);

        let (direct_project_ids, direct_chat_ids, lead_ids): (Vec<i64>, Vec<i64>, Vec<i64>) =
            window
                .update(visual, |shell, _, cx| {
                    let mut direct_projects = Vec::new();
                    let mut direct_chats = Vec::new();
                    let mut leads = Vec::new();
                    // 16 top-level Done rows (guaranteed to overflow ACTIVITY_DOCK_HEIGHT_DEFAULT):
                    // 0..10 in Last hour (mix of direct project, Chats `~`, and orchestrators),
                    // 10..16 in Earlier today (direct project + Chats `~`).
                    for i in 0..16u64 {
                        let age_ms = if i < 10 {
                            (i + 1) * 60_000
                        } else {
                            2 * ONE_HOUR_MS + (i - 10) * 60_000
                        };
                        let finished_at = now.saturating_sub(age_ms);
                        if i == 2 || i == 7 {
                            let lead_summary = locked(&shell.store)
                                .unwrap()
                                .create("claude", "/work/monocode")
                                .unwrap();
                            let sub_summary = locked(&shell.store)
                                .unwrap()
                                .create("codex", "/work/monocode")
                                .unwrap();
                            let lead_id = lead_summary.id;
                            let sub_id = sub_summary.id;
                            shell.add(lead_summary, cx);
                            shell.add(sub_summary, cx);
                            if let Some(s) = shell.session_summaries.get_mut(&lead_id) {
                                s.updated_at = finished_at;
                                s.has_messages = true;
                            }
                            if let Some(v) = shell.sessions.get(&lead_id) {
                                v.update(cx, |v, _| {
                                    v.summary.updated_at = finished_at;
                                    v.summary.has_messages = true;
                                });
                            }
                            if let Some(s) = shell.session_summaries.get_mut(&sub_id) {
                                s.updated_at = finished_at;
                                s.has_messages = true;
                            }
                            if let Some(v) = shell.sessions.get(&sub_id) {
                                v.update(cx, |v, _| {
                                    v.summary.updated_at = finished_at;
                                    v.summary.has_messages = true;
                                });
                            }
                            shell.orchestration_summaries.insert(
                                lead_id,
                                Summary {
                                    live: false,
                                    tasks: vec![SummaryTask {
                                        session: Some(sub_id),
                                        name: format!("worker-{i}"),
                                        title: "Completed worker".into(),
                                        provider: "codex".into(),
                                        model: None,
                                        status: "closed".into(),
                                        outcome: Some("completed".into()),
                                    }],
                                },
                            );
                            leads.push(lead_id);
                        } else {
                            let is_chat = i % 3 == 1;
                            let cwd = if is_chat { "~" } else { "/work/monocode" };
                            let summary =
                                locked(&shell.store).unwrap().create("claude", cwd).unwrap();
                            let id = summary.id;
                            shell.add(summary, cx);
                            if let Some(s) = shell.session_summaries.get_mut(&id) {
                                s.updated_at = finished_at;
                                s.has_messages = true;
                            }
                            if let Some(v) = shell.sessions.get(&id) {
                                v.update(cx, |v, _| {
                                    v.summary.updated_at = finished_at;
                                    v.summary.has_messages = true;
                                });
                            }
                            if is_chat {
                                direct_chats.push(id);
                            } else {
                                direct_projects.push(id);
                            }
                        }
                    }
                    shell.workspace.activity_dock_height =
                        crate::workspace::ACTIVITY_DOCK_HEIGHT_DEFAULT;
                    shell.workspace.sidebar_done_open = true;
                    shell.notify_sidebar(cx);
                    (direct_projects, direct_chats, leads)
                })
                .unwrap();
        visual.run_until_parked();

        // Confirm the scrollable viewport is clamped by ACTIVITY_DOCK_HEIGHT_DEFAULT
        // while its 16 rows overflow well past the visible max height.
        let list_bounds = visual.debug_bounds("sidebar-done-list").unwrap();
        let expected_max_h = (crate::workspace::ACTIVITY_DOCK_HEIGHT_DEFAULT - 26.).max(110.);
        assert!(
            list_bounds.size.height <= px(expected_max_h + 1.),
            "done list stays bounded by default dock height"
        );

        // Direct 2-row Done cards: py(5.5) (11px) + title row (18px) + mt(3) (3px) + meta row (14px) = 46px.
        // Orchestrator 2-row Done cards with the 17px sub-agent pill render 49px tall.
        for &id in direct_project_ids.iter().chain(direct_chat_ids.iter()) {
            let row = visual
                .debug_bounds(selector(format!("done-agent-{id}")))
                .unwrap_or_else(|| panic!("expected done card for session {id}"));
            assert_eq!(
                row.size.height,
                px(46.),
                "direct done card {id} must never flex-shrink below 46px when overflowing"
            );
        }
        for &id in &lead_ids {
            let row = visual
                .debug_bounds(selector(format!("done-agent-{id}")))
                .unwrap_or_else(|| panic!("expected done orchestrator card for session {id}"));
            assert_eq!(
                row.size.height,
                px(49.),
                "orchestrator done card {id} must never flex-shrink below 49px when overflowing"
            );
        }

        // First two items (i = 0: project, i = 1: Chats `~`) are consecutive direct cards
        // in the Last hour bucket and must keep an exact 47px pitch (46px card + 1px gap).
        let first_project = direct_project_ids[0];
        let first_chat = direct_chat_ids[0];
        let row1 = visual
            .debug_bounds(selector(format!("done-agent-{first_project}")))
            .unwrap();
        let row2 = visual
            .debug_bounds(selector(format!("done-agent-{first_chat}")))
            .unwrap();
        assert_eq!(
            row2.top() - row1.top(),
            px(47.),
            "consecutive direct done cards keep exact 46px + 1px = 47px vertical pitch"
        );

        // Both project mascots and Chats (`~`) icons render at uniform 12x12 on Row 1 and Row 2.
        let project_mark = visual
            .debug_bounds(selector(format!("done-agent-title-mark-{first_project}")))
            .unwrap();
        let project_meta = visual
            .debug_bounds(selector(format!("done-agent-meta-mark-{first_project}")))
            .unwrap();
        assert_eq!(
            project_mark.size,
            gpui::size(px(super::TITLE_ICON_SIZE), px(super::TITLE_ICON_SIZE)),
            "project done card leading icon renders at 12x12"
        );
        assert_eq!(
            project_meta.size,
            gpui::size(px(super::META_ICON_SIZE), px(super::META_ICON_SIZE)),
            "project done card provider icon renders at 12x12"
        );

        let chat_mark = visual
            .debug_bounds(selector(format!("done-agent-title-mark-{first_chat}")))
            .unwrap();
        let chat_meta = visual
            .debug_bounds(selector(format!("done-agent-meta-mark-{first_chat}")))
            .unwrap();
        assert_eq!(
            chat_mark.size,
            gpui::size(px(super::TITLE_ICON_SIZE), px(super::TITLE_ICON_SIZE)),
            "Chats (~) done card leading icon renders at 12x12"
        );
        assert_eq!(
            chat_meta.size,
            gpui::size(px(super::META_ICON_SIZE), px(super::META_ICON_SIZE)),
            "Chats (~) done card provider icon renders at 12x12"
        );
    }

    #[gpui::test]
    fn segmented_dock_shares_slot_scrolls_past_four_without_more_and_resets_height(
        cx: &mut TestAppContext,
    ) {
        let (window, done_session, working_a) = super::super::tests::window(cx);
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        let now = monocode_core::time::now_ms();

        // Create 4 additional working sessions (5 total live) so we exceed the old cap of 4.
        let extra_ids: Vec<i64> = window
            .update(visual, |shell, _, cx| {
                (0..4)
                    .map(|_| {
                        let summary = locked(&shell.store)
                            .unwrap()
                            .create("claude", &shell.workspace.project)
                            .unwrap();
                        let id = summary.id;
                        shell.add(summary, cx);
                        id
                    })
                    .collect()
            })
            .unwrap();

        set_updated_at(window, done_session, now - 60_000, true, visual);
        set_busy(window, done_session, true, visual);
        set_busy(window, done_session, false, visual);

        set_busy(window, working_a, true, visual);
        for &id in &extra_ids {
            set_busy(window, id, true, visual);
        }

        // Segmented header appears when both Working and Done have items, showing Working first.
        assert!(visual.debug_bounds("sidebar-working-tab").is_some());
        assert!(visual.debug_bounds("sidebar-done-toggle").is_some());
        assert!(
            visual.debug_bounds("live-agents-list").is_some(),
            "Working viewport is visible by default"
        );
        assert!(
            visual.debug_bounds("sidebar-done-list").is_none(),
            "Done does not stack underneath Working in the segmented dock"
        );
        // All 5 working sessions mount directly for continuous scrolling (no 4-item cap)
        // and keep their full 3-row 63px height (py 5.5 + 18 + 3 + 14 + 3 + 14 + py 5.5)
        // without flex-shrink squishing.
        let first_working = visual
            .debug_bounds(selector(format!("live-agent-{working_a}")))
            .unwrap();
        let fifth_working = visual
            .debug_bounds(selector(format!("live-agent-{}", extra_ids[3])))
            .unwrap();
        assert_eq!(
            first_working.size.height,
            px(63.),
            "working card keeps its full 3-row 63px height when overflowing"
        );
        assert_eq!(
            fifth_working.size.height,
            px(63.),
            "fifth working agent renders at full 63px height in the scrollable list without a more button"
        );

        // Switch to Done segment inside the same slot.
        let done_tab = visual.debug_bounds("sidebar-done-toggle").unwrap();
        visual.simulate_click(done_tab.center(), Default::default());
        visual.run_until_parked();
        assert!(
            visual.debug_bounds("live-agents-list").is_none(),
            "Working hides when Done segment is active"
        );
        assert!(
            visual
                .debug_bounds(selector(format!("done-agent-{done_session}")))
                .is_some(),
            "Done row renders inside the shared slot"
        );

        // Switch back to Working segment.
        let working_tab = visual.debug_bounds("sidebar-working-tab").unwrap();
        visual.simulate_click(working_tab.center(), Default::default());
        visual.run_until_parked();
        assert!(visual.debug_bounds("live-agents-list").is_some());
        assert!(visual.debug_bounds("sidebar-done-list").is_none());

        // Top resize handle drags the dock height up, resets on double-click, and clamps on restore.
        let handle = visual.debug_bounds("activity-dock-resize").unwrap();
        let drag_start = handle.center();
        visual.simulate_event(gpui::MouseDownEvent {
            position: drag_start,
            button: MouseButton::Left,
            modifiers: Default::default(),
            click_count: 1,
            first_mouse: false,
        });
        visual.simulate_event(gpui::MouseMoveEvent {
            position: drag_start - gpui::point(px(0.), px(60.)),
            pressed_button: Some(MouseButton::Left),
            modifiers: Default::default(),
        });
        visual.simulate_mouse_up(
            drag_start - gpui::point(px(0.), px(60.)),
            MouseButton::Left,
            Default::default(),
        );
        visual.run_until_parked();
        window
            .update(visual, |shell, _, _| {
                assert_eq!(
                    shell.workspace.activity_dock_height,
                    crate::workspace::ACTIVITY_DOCK_HEIGHT_DEFAULT + 60.
                );
            })
            .unwrap();

        let handle = visual.debug_bounds("activity-dock-resize").unwrap();
        visual.simulate_event(gpui::MouseDownEvent {
            position: handle.center(),
            button: MouseButton::Left,
            modifiers: Default::default(),
            click_count: 2,
            first_mouse: false,
        });
        visual.simulate_mouse_up(handle.center(), MouseButton::Left, Default::default());
        visual.run_until_parked();
        window
            .update(visual, |shell, _, _| {
                assert_eq!(
                    shell.workspace.activity_dock_height,
                    crate::workspace::ACTIVITY_DOCK_HEIGHT_DEFAULT
                );
                let restored = Workspace::restore(
                    Some(r#"{"activity_dock_height": 999}"#),
                    &[(working_a, String::new())],
                    "/work/monocode",
                );
                assert_eq!(
                    restored.activity_dock_height,
                    crate::workspace::ACTIVITY_DOCK_HEIGHT_MAX
                );
            })
            .unwrap();
    }

    #[gpui::test]
    fn working_cards_animate_mascots_while_approval_and_done_stay_static(cx: &mut TestAppContext) {
        cx.update(|cx| cx.set_reduce_motion(false));
        let (window, _, _) = super::super::tests::window(cx);
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        let now = monocode_core::time::now_ms();

        // Create a direct session and an orchestrator lead in another project so
        // the current project's sidebar/tabs render no unrelated working spinners.
        let (sidebar_frame, direct_id, lead_id, sub_id) = window
            .update(visual, |shell, _, cx| {
                shell.workspace.projects.push("/work/other".into());
                let direct = locked(&shell.store)
                    .unwrap()
                    .create("claude", "/work/other")
                    .unwrap();
                let direct_id = direct.id;
                shell.add(direct, cx);
                let lead = locked(&shell.store)
                    .unwrap()
                    .create("claude", "/work/other")
                    .unwrap();
                let lead_id = lead.id;
                shell.add(lead, cx);
                let sub = locked(&shell.store)
                    .unwrap()
                    .create("codex", "/work/other")
                    .unwrap();
                let sub_id = sub.id;
                shell.add(sub, cx);
                shell.workspace.project_appearance.insert(
                    "/work/other".into(),
                    monocode_core::project_appearance::ProjectAppearance {
                        mascot: Some("invader".into()),
                        ..Default::default()
                    },
                );
                shell.invalidate_chrome(cx);
                (shell.sidebar_frame.entity_id(), direct_id, lead_id, sub_id)
            })
            .unwrap();
        visual.run_until_parked();
        visual.refresh().unwrap();

        let mark_quad_top = |sel: &'static str, visual: &mut gpui::VisualTestContext| -> Option<f32> {
            let bounds = visual.debug_bounds(sel)?;
            window
                .update(visual, |_, window, _| {
                    let scale = window.scale_factor();
                    let left = bounds.left().as_f32() * scale - 2.;
                    let right = bounds.right().as_f32() * scale + 2.;
                    let top = bounds.top().as_f32() * scale - 4.;
                    let bottom = bounds.bottom().as_f32() * scale + 2.;
                    window
                        .painted_quads()
                        .iter()
                        .filter(|q| {
                            q.bounds.left().0 >= left
                                && q.bounds.right().0 <= right
                                && q.bounds.top().0 >= top
                                && q.bounds.bottom().0 <= bottom
                        })
                        .map(|q| q.bounds.top().0)
                        .reduce(f32::min)
                })
                .unwrap()
        };

        // 1) Working direct card: 12x12 layout bounds, leases pulse, hops -1px on half-beat.
        set_busy(window, direct_id, true, visual);
        visual.refresh().unwrap();
        let direct_sel = selector(format!("live-agent-title-mark-{direct_id}"));
        assert_eq!(
            visual.debug_bounds(direct_sel).unwrap().size,
            gpui::size(px(super::TITLE_ICON_SIZE), px(super::TITLE_ICON_SIZE)),
            "working direct card mascot preserves 12x12 bounds"
        );
        visual.update(|_, cx| assert!(crate::pulse::leased(sidebar_frame, cx)));
        let rest_top = mark_quad_top(direct_sel, visual).expect("working direct mascot paints");
        visual
            .executor()
            .advance_clock(crate::project_settings::MASCOT_BEAT / 2);
        visual.run_until_parked();
        visual.refresh().unwrap();
        let talk_top = mark_quad_top(direct_sel, visual).expect("working direct mascot hops");
        assert!(
            (rest_top - talk_top).abs() >= 0.5,
            "working direct mascot shifts vertically on TALK frame (rest={rest_top}, talk={talk_top})"
        );

        // 2) Approval-blocked direct card holds still and releases sidebar pulse lease.
        window
            .update(visual, |shell, _, cx| {
                shell.sessions[&direct_id].update(cx, |session, cx| {
                    let _ = session.test_wait_for_approval(
                        monocode_core::agent::Approval {
                            id: "approve-1".into(),
                            title: "Run test".into(),
                            detail: String::new(),
                            can_remember: false,
                            remembers: Vec::new(),
                        },
                        cx,
                    );
                });
            })
            .unwrap();
        visual.run_until_parked();
        visual
            .executor()
            .advance_clock(std::time::Duration::from_secs(2));
        visual.run_until_parked();
        visual.refresh().unwrap();
        visual.update(|_, cx| {
            assert!(
                !crate::pulse::leased(sidebar_frame, cx),
                "approval-blocked direct card must not keep sidebar pulse leased"
            );
        });

        // Finish direct session -> moves to Done; Done cards stay static.
        window
            .update(visual, |shell, _, cx| {
                shell.sessions[&direct_id].update(cx, |session, cx| {
                    session.summary.has_messages = true;
                    session.summary.updated_at = now;
                    session.test_end_turn(cx);
                });
                shell.workspace.sidebar_done_open = true;
                shell.activity_tab = super::ActivityTab::Done;
                shell.invalidate_chrome(cx);
            })
            .unwrap();
        visual.run_until_parked();
        visual
            .executor()
            .advance_clock(std::time::Duration::from_secs(2));
        visual.run_until_parked();
        visual.refresh().unwrap();
        let done_sel = selector(format!("done-agent-title-mark-{direct_id}"));
        assert_eq!(
            visual.debug_bounds(done_sel).unwrap().size,
            gpui::size(px(super::TITLE_ICON_SIZE), px(super::TITLE_ICON_SIZE))
        );
        visual.update(|_, cx| {
            assert!(
                !crate::pulse::leased(sidebar_frame, cx),
                "Done tab card mascots must remain static"
            );
        });

        // 3) Working orchestrator card animates while active and pauses when approval-blocked.
        window
            .update(visual, |shell, _, cx| {
                shell.activity_tab = super::ActivityTab::Working;
                shell.orchestration_summaries.insert(
                    lead_id,
                    Summary {
                        live: true,
                        tasks: vec![SummaryTask {
                            session: Some(sub_id),
                            name: "worker".into(),
                            title: "Worker".into(),
                            provider: "codex".into(),
                            model: None,
                            status: "running".into(),
                            outcome: None,
                        }],
                    },
                );
                shell.sessions[&lead_id].update(cx, |session, cx| {
                    session.busy = true;
                    cx.emit(SessionChanged);
                });
            })
            .unwrap();
        visual.run_until_parked();
        visual.refresh().unwrap();
        let lead_sel = selector(format!("live-agent-title-mark-{lead_id}"));
        assert_eq!(
            visual.debug_bounds(lead_sel).unwrap().size,
            gpui::size(px(super::TITLE_ICON_SIZE), px(super::TITLE_ICON_SIZE)),
            "working orchestrator card mascot preserves 12x12 bounds"
        );
        visual.update(|_, cx| assert!(crate::pulse::leased(sidebar_frame, cx)));

        // Blocking the orchestrator lead (and its sub-agent) on approval stops its mascot animation.
        window
            .update(visual, |shell, _, cx| {
                if let Some(summary) = shell.orchestration_summaries.get_mut(&lead_id) {
                    summary.tasks[0].status = "blocked".into();
                }
                shell.sessions[&lead_id].update(cx, |session, cx| {
                    let _ = session.test_wait_for_approval(
                        monocode_core::agent::Approval {
                            id: "lead-approve".into(),
                            title: "Approve lead".into(),
                            detail: String::new(),
                            can_remember: false,
                            remembers: Vec::new(),
                        },
                        cx,
                    );
                });
            })
            .unwrap();
        visual.run_until_parked();
        visual
            .executor()
            .advance_clock(std::time::Duration::from_secs(2));
        visual.run_until_parked();
        visual.refresh().unwrap();
        visual.update(|_, cx| {
            assert!(
                !crate::pulse::leased(sidebar_frame, cx),
                "approval-blocked orchestrator lead must not keep sidebar pulse leased"
            );
        });
    }
}
