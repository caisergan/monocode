import type { AgentRunUsage, Block } from "./session";
import type { SubagentRunState } from "./subagentRuns";

export type SwarmMemberRole = "coordinator" | "worker" | "monitor";
export type SwarmMemberState = "working" | "waiting" | "stopped" | "retired";
export type SwarmWorkspaceMode = "inherit" | "share" | "branch";
export type SwarmWorkstreamStatus = "working" | "review" | "blocked" | "done";
export type SwarmStatus = "working" | "done" | "stalled" | "stopped";

export type SwarmWorkstream = {
  id: string;
  title: string;
  done: number;
  total: number;
  status: SwarmWorkstreamStatus;
  owners: string[];
};

export type SwarmMember = {
  name: string;
  role: SwarmMemberRole;
  state: SwarmMemberState;
  model: string;
  workspace: SwarmWorkspaceMode;
  startedAt: number;
  endedAt?: number;
  now?: string;
  lastPostAt?: number;
  usage?: AgentRunUsage;
  /** Backed by a real MonoCode subagent Block so SubagentTrail & AgentMarkdown render natively. */
  runBlock: Block;
};

export type SwarmPost = {
  seq: number;
  timestamp: number;
  timeLabel: string;
  author: string;
  mentions: string[];
  workstreamId?: string;
  body: string;
};

export type SwarmState = {
  id: string;
  title: string;
  goal: string;
  status: SwarmStatus;
  modelSummary: string;
  workstreams: SwarmWorkstream[];
  members: SwarmMember[];
  posts: SwarmPost[];
  /** Unread post count accumulated while the Swarm sheet is folded. */
  unreadPosts?: number;
};

export type SwarmSheetTab = "board" | "topology" | "member";

export type OpenSwarmSheet = {
  tab: SwarmSheetTab;
  member?: string;
};

export function memberToSubagentState(state: SwarmMemberState): SubagentRunState {
  if (state === "working") return "running";
  if (state === "stopped") return "stopped";
  return "done";
}

export function isSwarmActive(swarm: SwarmState): boolean {
  return (
    swarm.status === "working" ||
    swarm.members.some((member) => member.state === "working")
  );
}

export function swarmProgress(swarm: SwarmState): {
  done: number;
  total: number;
  percent: number;
} {
  let done = 0;
  let total = 0;
  for (const ws of swarm.workstreams) {
    done += ws.done;
    total += ws.total;
  }
  const percent =
    total > 0
      ? Math.round((done / total) * 100)
      : swarm.status === "done"
        ? 100
        : 0;
  return { done, total, percent };
}

export function swarmTokenTotals(
  swarm: SwarmState,
): { uncached: number; cacheRead: number; output: number } | null {
  let uncached = 0;
  let cacheRead = 0;
  let output = 0;
  let seen = false;
  for (const member of swarm.members) {
    const usage = member.usage ?? member.runBlock.agentRun?.usage;
    if (!usage) continue;
    seen = true;
    uncached += usage.uncached;
    cacheRead += usage.cacheRead;
    output += usage.output;
  }
  return seen ? { uncached, cacheRead, output } : null;
}

export function swarmMentionCount(swarm: SwarmState): number {
  let count = 0;
  for (const post of swarm.posts) count += post.mentions.length;
  return count;
}

/** Mark the entire swarm, coordinator, and all non-retired workers stopped. */
export function stopSwarmState(swarm: SwarmState, at = Date.now()): SwarmState {
  if (swarm.status === "stopped" || swarm.status === "done") return swarm;
  const stamp = new Date(at);
  const timeLabel = `${String(stamp.getHours()).padStart(2, "0")}:${String(stamp.getMinutes()).padStart(2, "0")}:${String(stamp.getSeconds()).padStart(2, "0")}`;
  const stoppedNames: string[] = [];
  const members = swarm.members.map((member) => {
    if (member.state === "retired") return member;
    if (member.state === "working") stoppedNames.push(`@${member.name}`);
    return {
      ...member,
      state: "stopped" as const,
      endedAt: member.endedAt ?? at,
      now: "Stopped by user",
      runBlock: {
        ...member.runBlock,
        tool: member.runBlock.tool
          ? {
              ...member.runBlock.tool,
              status:
                member.runBlock.tool.status === "pending"
                  ? "completed"
                  : member.runBlock.tool.status,
            }
          : undefined,
        agentRun: member.runBlock.agentRun
          ? {
              ...member.runBlock.agentRun,
              endedAt: member.runBlock.agentRun.endedAt ?? at,
              stopped: true,
              steps: member.runBlock.agentRun.steps.map((step) =>
                step.status === "pending" ? { ...step, status: "cancelled" } : step,
              ),
            }
          : undefined,
      },
    };
  });
  const detail = stoppedNames.length
    ? `Halted coordinator and active workers (${stoppedNames.join(", ")}).`
    : "Halted coordinator and swarm crew.";
  return {
    ...swarm,
    status: "stopped",
    members,
    posts: [
      ...swarm.posts,
      {
        seq: swarm.posts.length + 1,
        timestamp: at,
        timeLabel,
        author: "coordinator",
        mentions: [],
        body: `[stopped] Stopped by user. ${detail}`,
      },
    ],
  };
}

export function visibleSwarmMembers(
  members: readonly SwarmMember[],
  limit: number,
  selectedName?: string,
): { visible: SwarmMember[]; hidden: SwarmMember[] } {
  const rank = (m: SwarmMember) =>
    m.state === "working" ? 0 : m.state === "waiting" ? 1 : m.state === "stopped" ? 2 : 3;
  const ordered = [...members].sort((a, b) => rank(a) - rank(b));
  const picked = ordered.slice(0, limit);
  if (
    selectedName &&
    !picked.some((m) => m.name === selectedName) &&
    ordered.some((m) => m.name === selectedName)
  ) {
    const chosen = ordered.find((m) => m.name === selectedName)!;
    if (picked.length > 0) picked[picked.length - 1] = chosen;
    else picked.push(chosen);
  }
  const pickedSet = new Set(picked.map((m) => m.name));
  return {
    visible: picked,
    hidden: ordered.filter((m) => !pickedSet.has(m.name)),
  };
}

/**
 * Per-session SwarmSheet open state, mirroring `subagentSheets.ts` so the
 * dock, transcript summary card, sidebar, and `Alt+S` shortcut stay in sync.
 */
const openSheets = new Map<string, OpenSwarmSheet>();
const holders = new Map<string, number>();
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

export function openSwarmSheet(
  sessionId: string,
  tab: SwarmSheetTab = "board",
  member?: string,
): void {
  const current = openSheets.get(sessionId);
  const next: OpenSwarmSheet = {
    tab,
    member: member ?? current?.member,
  };
  if (current && current.tab === next.tab && current.member === next.member) {
    return;
  }
  openSheets.set(sessionId, next);
  emit();
}

export function closeSwarmSheet(sessionId: string): void {
  if (!openSheets.delete(sessionId)) return;
  emit();
}

export function toggleSwarmSheet(
  sessionId: string,
  tab: SwarmSheetTab = "board",
  member?: string,
): void {
  const current = openSheets.get(sessionId);
  if (current && (!member || (current.tab === "member" && current.member === member))) {
    closeSwarmSheet(sessionId);
  } else {
    openSwarmSheet(sessionId, tab, member);
  }
}

export function peekSwarmSheet(sessionId: string): OpenSwarmSheet | null {
  return openSheets.get(sessionId) ?? null;
}

export function shownSwarmSheet(sessionId: string): OpenSwarmSheet | null {
  return holders.has(sessionId) ? peekSwarmSheet(sessionId) : null;
}

export function holdSwarmSheet(sessionId: string): () => void {
  const count = holders.get(sessionId);
  holders.set(sessionId, (count ?? 0) + 1);
  if (count === undefined) emit();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (holders.get(sessionId) ?? 1) - 1;
    holders.set(sessionId, left);
    if (left > 0) return;
    queueMicrotask(() => {
      if (holders.get(sessionId) !== 0) return;
      holders.delete(sessionId);
      openSheets.delete(sessionId);
      emit();
    });
  };
}

export function subscribeSwarmSheets(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
