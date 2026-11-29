import type {
  AgentEntry,
  OrchestrationDriver,
  OrchestrationInfo,
  SessionSummary,
} from "@/features/workspace/types";

export type AgentRollup = {
  open: number;
  running: number;
  blocked: number;
  failed: number;
  past: number;
  total: number;
  openAgents: AgentEntry[];
  pastAgents: AgentEntry[];
};

/** True when a session is a child agent owned by an orchestrator lead. */
export function isChildAgent(session: Pick<SessionSummary, "agentOf">): boolean {
  return !!session.agentOf;
}

/**
 * Defensively keeps child agents out of top-level lists, decks, and Recents,
 * even when talking to an older or mixed backend payload.
 */
export function filterTopLevelSessions(
  sessions: readonly SessionSummary[],
): SessionSummary[] {
  return sessions.filter((session) => !isChildAgent(session));
}

/**
 * Merges and deduplicates child agent sessions from the dedicated `agentSessions`
 * field plus any child agents defensively extracted from `sessions`.
 */
export function collectAgentSessions(
  sessions: readonly SessionSummary[],
  agentSessions?: readonly SessionSummary[],
): SessionSummary[] {
  const byId = new Map<string, SessionSummary>();
  for (const session of sessions) {
    if (isChildAgent(session)) byId.set(session.id, session);
  }
  for (const agent of agentSessions ?? []) {
    const existing = byId.get(agent.id);
    if (!existing || agent.updatedAt >= existing.updatedAt) {
      byId.set(agent.id, agent);
    }
  }
  return [...byId.values()];
}

/** Computes open, running, blocked, failed, and past agent counts for a lead. */
export function leadRollup(
  orchestration?: OrchestrationInfo | null,
): AgentRollup {
  if (!orchestration) {
    return {
      open: 0,
      running: 0,
      blocked: 0,
      failed: 0,
      past: 0,
      total: 0,
      openAgents: [],
      pastAgents: [],
    };
  }
  const openAgents: AgentEntry[] = [];
  const pastAgents: AgentEntry[] = [];
  let runningEntries = 0;
  let blockedEntries = 0;
  let failedEntries = 0;
  for (const agent of orchestration.agents) {
    if (agent.status === "closed") {
      pastAgents.push(agent);
    } else {
      openAgents.push(agent);
      if (agent.status === "running") runningEntries++;
      if (agent.status === "blocked" || !!agent.waiting) blockedEntries++;
      if (agent.status === "failed") failedEntries++;
    }
  }
  const running = Math.max(orchestration.runningCount || 0, runningEntries);
  const blocked = Math.max(orchestration.blockedCount || 0, blockedEntries);
  const failed = Math.max(orchestration.failedCount || 0, failedEntries);
  return {
    open: openAgents.length,
    running,
    blocked,
    failed,
    past: pastAgents.length,
    total: orchestration.agents.length,
    openAgents,
    pastAgents,
  };
}

/**
 * True while a session itself or any of its orchestrated child agents are live
 * (working or waiting on the user). Keeps leads on the Live deck instead of
 * prematurely finishing them while child agents are still active.
 */
export function isSessionLive(session: SessionSummary): boolean {
  if (session.busy || session.waiting) return true;
  const orch = session.orchestration;
  if (!orch) return false;
  if (orch.live || orch.runningCount > 0 || orch.blockedCount > 0) return true;
  const rollup = leadRollup(orch);
  return rollup.running > 0 || rollup.blocked > 0;
}

/**
 * True when a session directly awaits user input OR is a lead with one or more
 * blocked child agents.
 */
export function sessionNeedsYou(session: SessionSummary): boolean {
  if (session.waiting) return true;
  const orch = session.orchestration;
  if (!orch) return false;
  return leadRollup(orch).blocked > 0;
}

/**
 * Resolves metadata for any conversation ID — top-level session or child agent —
 * enriching missing parent lead titles from the top-level list when possible.
 */
export function resolveSession(
  id: string | undefined,
  sessions: readonly SessionSummary[],
  agentSessions: readonly SessionSummary[] = [],
): SessionSummary | undefined {
  if (!id) return undefined;
  const direct = sessions.find((session) => session.id === id);
  if (direct) return enrichParentTitle(direct, sessions);
  const child = agentSessions.find((session) => session.id === id);
  return child ? enrichParentTitle(child, sessions) : undefined;
}

function enrichParentTitle(
  session: SessionSummary,
  topLevel: readonly SessionSummary[],
): SessionSummary {
  if (!session.agentOf || session.agentOf.title) return session;
  const parent = topLevel.find((entry) => entry.id === session.agentOf!.sessionId);
  if (!parent?.title) return session;
  return {
    ...session,
    agentOf: { ...session.agentOf, title: parent.title },
  };
}

/**
 * Searches top-level sessions and child agents when `query` is non-empty,
 * preserving parent lead context on matching child agents.
 */
export function searchSessionsWithAgents(
  topLevel: readonly SessionSummary[],
  agentSessions: readonly SessionSummary[],
  query: string,
  edited?: (session: SessionSummary) => SessionSummary | null,
): SessionSummary[] {
  const needle = query.trim().toLowerCase();
  const cleanTop = filterTopLevelSessions(topLevel);
  if (!needle) return cleanTop;

  const seen = new Set<string>();
  const matches: SessionSummary[] = [];
  const consider = (raw: SessionSummary) => {
    const resolved = edited ? edited(raw) : raw;
    if (!resolved || seen.has(resolved.id)) return;
    const enriched = enrichParentTitle(resolved, cleanTop);
    const fields = [
      enriched.title,
      enriched.model,
      enriched.modelName ?? "",
      enriched.branch,
      enriched.agentOf?.name ?? "",
      enriched.agentOf?.title ?? "",
    ];
    if (fields.some((field) => field.toLowerCase().includes(needle))) {
      seen.add(enriched.id);
      matches.push(enriched);
    }
  };
  for (const session of cleanTop) consider(session);
  for (const agent of agentSessions) consider(agent);
  return matches;
}

/** Human-readable status text for an agent entry in the roster. */
export function agentStatusLabel(agent: AgentEntry): string {
  if (agent.status === "closed") {
    if (agent.outcome === "completed") return "Done";
    if (agent.outcome === "failed") return "Failed";
    if (agent.outcome === "stopped") return "Stopped";
    return "Closed";
  }
  if (agent.waiting === "approval") return "Needs approval";
  if (agent.waiting === "question") return "Needs answer";
  switch (agent.status) {
    case "blocked":
      return "Needs input";
    case "running":
      return "Working";
    case "queued":
      return "Queued";
    case "completed":
      return "Done";
    case "failed":
      return "Failed";
    case "stopped":
      return "Stopped";
  }
}

/** Human-readable label for a session's waiting state. */
export function waitingLabel(waiting: SessionSummary["waiting"]): string | null {
  if (waiting === "approval") return "Needs approval";
  if (waiting === "question") return "Needs answer";
  return null;
}

/** Human-readable label for who is driving an orchestrated lead. */
export function orchestrationDriverLabel(
  driver?: OrchestrationDriver,
): string | null {
  switch (driver) {
    case "host":
      return "Autonomous on host";
    case "desktop":
      return "Driven by desktop";
    case "offline":
      return "Desktop offline";
    default:
      return null;
  }
}

/** Compact agent count pill label for lead cards and sidebar rows. */
export function leadAgentCountLabel(
  orchestration?: OrchestrationInfo | null,
): string | null {
  if (!orchestration) return null;
  const rollup = leadRollup(orchestration);
  const count = rollup.open > 0 ? rollup.open : rollup.total;
  if (count === 0) return orchestration.enabled ? "Orchestrator" : null;
  return `${count} ${count === 1 ? "agent" : "agents"}`;
}

/** Compact blocked-agent caution pill label for lead cards and toolbars. */
export function leadBlockedLabel(
  orchestration?: OrchestrationInfo | null,
): string | null {
  const blocked = leadRollup(orchestration).blocked;
  if (blocked <= 0) return null;
  return blocked === 1 ? "1 needs you" : `${blocked} need you`;
}

/** Checks if a lead's orchestration display state changed between two summaries. */
export function sameOrchestration(
  a?: OrchestrationInfo,
  b?: OrchestrationInfo,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.enabled === b.enabled &&
    a.live === b.live &&
    a.driver === b.driver &&
    a.runningCount === b.runningCount &&
    a.blockedCount === b.blockedCount &&
    a.failedCount === b.failedCount &&
    a.agents.length === b.agents.length &&
    a.agents.every(
      (agent, index) =>
        agent.sessionId === b.agents[index].sessionId &&
        agent.name === b.agents[index].name &&
        agent.status === b.agents[index].status &&
        agent.outcome === b.agents[index].outcome &&
        agent.waiting === b.agents[index].waiting,
    )
  );
}
