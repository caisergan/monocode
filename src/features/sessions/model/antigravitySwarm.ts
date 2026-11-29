import { invoke } from "@tauri-apps/api/core";
import type { AgentStep, AgentRunUsage, Block } from "./session";
import type {
  SwarmMember,
  SwarmMemberRole,
  SwarmMemberState,
  SwarmPost,
  SwarmState,
  SwarmStatus,
  SwarmWorkspaceMode,
  SwarmWorkstream,
  SwarmWorkstreamStatus,
} from "./swarm";

export type RawAntigravitySwarm = {
  swarmJson?: string | null;
  planJson?: string | null;
  membersJson?: string | null;
  boardJsonl: string;
  subagentStates: Record<string, string>;
  memberTranscripts: Record<string, string>;
};

export async function fetchAntigravitySwarm(
  providerSessionId: string,
  live: boolean,
): Promise<SwarmState | null> {
  try {
    const raw = await invoke<RawAntigravitySwarm | null>(
      "read_antigravity_swarm",
      { sessionId: providerSessionId },
    );
    if (!raw) return null;
    return parseAntigravitySwarm(raw, providerSessionId, live);
  } catch {
    return null;
  }
}

export function parseAntigravitySwarm(
  raw: RawAntigravitySwarm,
  fallbackId: string,
  live: boolean,
): SwarmState | null {
  const swarmMeta = safeJson(raw.swarmJson);
  const planRaw = safeJson(raw.planJson);
  const membersRaw = safeJson(raw.membersJson);
  const rawMembersMap = asRecord(membersRaw?.members) ?? {};
  const knownNames = new Set(Object.keys(rawMembersMap));

  const id = asString(swarmMeta?.swarm_id) || fallbackId;
  const createdAt = parseTimestamp(asString(swarmMeta?.created_at)) ?? Date.now();
  const title =
    asString(membersRaw?.title) ||
    asString(asRecord(planRaw?.goal)?.title) ||
    "Swarm";
  const goal =
    asString(asRecord(planRaw?.goal)?.line) ||
    asString(planRaw?.goal) ||
    asString(asRecord(planRaw?.goal)?.title) ||
    "";

  const posts: SwarmPost[] = [];
  const briefsFromBoard = new Map<string, string>();
  const lastPostByMember = new Map<string, number>();

  for (const line of raw.boardJsonl.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const item = safeJson(line);
    if (!item) continue;
    const seq = typeof item.seq === "number" ? item.seq : posts.length + 1;
    const author = asString(item.agent) || asString(item.author) || "coordinator";
    const body = asString(item.text) || asString(item.body) || "";
    const rawTime = asString(item.time) || "";
    const timestamp = parseTimestamp(rawTime) ?? createdAt;
    const timeLabel = extractTimeLabel(rawTime);
    const mentions = extractMentions(body, knownNames);
    if (asString(item.kind) === "brief" && mentions[0] && !briefsFromBoard.has(mentions[0])) {
      briefsFromBoard.set(mentions[0], body);
    }
    lastPostByMember.set(author, timestamp);
    posts.push({ seq, timestamp, timeLabel, author, mentions, body });
  }
  posts.sort((a, b) => a.seq - b.seq);

  const members: SwarmMember[] = [];
  for (const [name, entry] of Object.entries(rawMembersMap)) {
    const rec = asRecord(entry) ?? {};
    const role: SwarmMemberRole =
      name === "coordinator" || rec.role === "coordinator"
        ? "coordinator"
        : name === "monitor" || name.startsWith("monitor-")
          ? "monitor"
          : "worker";
    const state = deriveMemberState(rec, raw.subagentStates[name], live);
    const transcript = parseMemberTranscript(raw.memberTranscripts[name] ?? "");
    const rawModel =
      asString(rec.applied_model) ||
      asString(rec.model) ||
      asString(rec.desired_model) ||
      transcript.model ||
      "";
    const model = formatModelLabel(rawModel);
    const workspace = parseWorkspaceMode(asString(rec.workspace_mode));
    const startedAt = transcript.startedAt ?? createdAt;
    const endedAt =
      state === "retired" || state === "stopped"
        ? (lastPostByMember.get(name) ?? startedAt)
        : undefined;
    const brief = transcript.brief ?? briefsFromBoard.get(name);
    const steps: AgentStep[] = transcript.steps.map((step) =>
      state !== "working" && step.status === "pending"
        ? { ...step, status: state === "stopped" ? "cancelled" : "completed" }
        : step,
    );
    const runBlock: Block = {
      id: `swarm-${id}-${name}`,
      role: "tool",
      text: brief ?? "",
      tool: {
        title: `@${name}`,
        kind: "agent",
        status: state === "working" ? "pending" : "completed",
      },
      agentRun: {
        name: `@${name}`,
        model: model || undefined,
        agentType: role,
        prompt: brief,
        startedAt,
        endedAt,
        stopped: state === "stopped",
        usage: transcript.usage,
        steps,
      },
    };
    members.push({
      name,
      role,
      state,
      model,
      workspace,
      startedAt,
      endedAt,
      now: state === "working" ? transcript.lastTool : undefined,
      lastPostAt: lastPostByMember.get(name),
      usage: transcript.usage,
      runBlock,
    });
  }
  members.sort((a, b) => {
    const rank = (role: SwarmMemberRole) =>
      role === "coordinator" ? 0 : role === "worker" ? 1 : 2;
    return rank(a.role) - rank(b.role) || a.name.localeCompare(b.name);
  });

  const workstreams = buildWorkstreams(planRaw, members, posts);
  for (const post of posts) {
    const ws = workstreams.find((stream) =>
      stream.owners.some(
        (owner) => owner === post.author || post.mentions.includes(owner),
      ),
    );
    if (ws) post.workstreamId = ws.id;
  }

  const uniqueModels: string[] = [];
  for (const m of members) {
    if (m.model && !uniqueModels.includes(m.model)) uniqueModels.push(m.model);
  }
  const modelSummary =
    uniqueModels.length === 0
      ? ""
      : uniqueModels.length === 1
        ? `all on ${uniqueModels[0]}`
        : uniqueModels.join(" · ");

  const anyWorking = members.some((m) => m.state === "working");
  const coordinatorDone = posts.some(
    (p) => p.author === "coordinator" && /\[done\]|✓\s*done/i.test(p.body),
  );
  const lastBody = posts[posts.length - 1]?.body ?? "";
  const allStopped =
    members.length > 0 &&
    members.every((m) => m.state === "stopped" || m.state === "retired") &&
    members.some((m) => m.state === "stopped");

  const status: SwarmStatus =
    /\[stopped\]/i.test(lastBody) || allStopped
      ? "stopped"
      : /\[stall\]/i.test(lastBody)
        ? "stalled"
        : anyWorking || (live && !coordinatorDone)
          ? "working"
          : "done";

  if (members.length === 0 && posts.length === 0 && !swarmMeta) return null;

  return {
    id,
    title,
    goal,
    status,
    modelSummary,
    workstreams,
    members,
    posts,
  };
}

function safeJson(raw?: string | null): Record<string, unknown> | null {
  if (!raw?.trim()) return null;
  try {
    return asRecord(JSON.parse(raw)) ?? null;
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function parseWorkspaceMode(raw?: string): SwarmWorkspaceMode {
  const lower = raw?.toLowerCase();
  if (lower === "share") return "share";
  if (lower === "branch") return "branch";
  return "inherit";
}

function deriveMemberState(
  raw: Record<string, unknown>,
  subagentState: string | undefined,
  live: boolean,
): SwarmMemberState {
  const phase = String(raw.phase ?? "").toUpperCase();
  const desired = String(raw.desired_state ?? "").toUpperCase();
  const wake = String(raw.wake_mode ?? "").toLowerCase();
  if (
    raw.killed === true ||
    phase === "KILLED" ||
    desired === "KILLED" ||
    subagentState === "SUBAGENT_STATE_KILLED"
  ) {
    return "retired";
  }
  if (
    phase === "STOPPED" ||
    desired === "STOPPED" ||
    subagentState === "SUBAGENT_STATE_STOPPED"
  ) {
    return "stopped";
  }
  if (live && (wake === "working" || phase === "WORKING")) {
    return "working";
  }
  return "waiting";
}

function buildWorkstreams(
  plan: Record<string, unknown> | null,
  members: SwarmMember[],
  posts: SwarmPost[],
): SwarmWorkstream[] {
  if (!plan || !Array.isArray(plan.threads)) return [];
  const tasksMap = asRecord(plan.tasks) ?? {};
  const doneAuthors = new Set(
    posts
      .filter((p) => /\[done\]|✓\s*done/i.test(p.body))
      .map((p) => p.author),
  );
  const reviewAuthors = new Set(
    posts.filter((p) => /\[review\]/i.test(p.body)).map((p) => p.author),
  );
  const coordinatorDone = doneAuthors.has("coordinator");
  const memberByName = new Map(members.map((m) => [m.name, m]));

  return plan.threads.map((rawThread, ix) => {
    const thread = asRecord(rawThread) ?? {};
    const id = asString(thread.id) ?? `thread-${ix + 1}`;
    const title = asString(thread.title) ?? "Workstream";
    const taskIds = Array.isArray(thread.tasks)
      ? thread.tasks.filter((t): t is string => typeof t === "string")
      : [];
    const total = Math.max(taskIds.length, 1);
    let done = 0;
    let anyWorking = false;
    let anyReview = false;
    const owners: string[] = [];

    for (const taskId of taskIds) {
      if (memberByName.has(taskId) && !owners.includes(taskId)) owners.push(taskId);
      const taskMeta = asRecord(tasksMap[taskId]);
      const explicit = asString(taskMeta?.status)?.toLowerCase();
      const isDone =
        explicit === "done" ||
        explicit === "completed" ||
        explicit === "complete" ||
        (!explicit &&
          (doneAuthors.has(taskId) ||
            coordinatorDone ||
            memberByName.get(taskId)?.state === "retired"));
      if (isDone) {
        done += 1;
      } else {
        if (memberByName.get(taskId)?.state === "working") anyWorking = true;
        if (reviewAuthors.has(taskId)) anyReview = true;
      }
    }

    const status: SwarmWorkstreamStatus =
      done >= total
        ? "done"
        : anyReview && !anyWorking
          ? "review"
          : "working";
    return { id, title, done: Math.min(done, total), total, status, owners };
  });
}

function parseMemberTranscript(jsonl: string): {
  startedAt?: number;
  brief?: string;
  model?: string;
  lastTool?: string;
  usage?: AgentRunUsage;
  steps: AgentStep[];
} {
  let startedAt: number | undefined;
  let brief: string | undefined;
  let model: string | undefined;
  let lastTool: string | undefined;
  let uncached = 0;
  let cacheRead = 0;
  let output = 0;
  let contextUsed: number | undefined;
  let toolUses = 0;
  let hasUsage = false;
  const steps: AgentStep[] = [];
  const pendingTools: number[] = [];

  for (const line of jsonl.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const rec = safeJson(line);
    if (!rec) continue;
    if (!startedAt) {
      startedAt = parseTimestamp(asString(rec.created_at));
    }
    const kind = asString(rec.type);
    if (kind === "SYSTEM_MESSAGE" && !brief) {
      const content = asString(rec.content);
      if (content) brief = extractAssignmentBrief(content);
    } else if (kind === "PLANNER_RESPONSE") {
      model = asString(rec.model) ?? model;
      const inp = typeof rec.input_tokens === "number" ? rec.input_tokens : 0;
      const cr = typeof rec.cache_read_tokens === "number" ? rec.cache_read_tokens : 0;
      const out = typeof rec.output_tokens === "number" ? rec.output_tokens : 0;
      if (inp > 0 || cr > 0 || out > 0) {
        hasUsage = true;
        uncached += inp;
        cacheRead += cr;
        output += out;
        contextUsed = inp + cr + out;
      }
      const stepIdx = typeof rec.step_index === "number" ? rec.step_index : steps.length;
      if (Array.isArray(rec.tool_calls)) {
        rec.tool_calls.forEach((rawCall, ix) => {
          const call = asRecord(rawCall);
          if (!call) return;
          const name = asString(call.name) ?? "tool";
          const args = asRecord(call.args) ?? {};
          const summary = summarizeToolCall(name, args);
          if (name !== "swarm_wait") lastTool = summary;
          toolUses += 1;
          steps.push({
            id: `step-${stepIdx}-${ix}`,
            kind: "tool",
            text: summary,
            status: name === "swarm_wait" ? "completed" : "pending",
          });
          if (name !== "swarm_wait") pendingTools.push(steps.length - 1);
        });
      }
    } else if (kind === "GENERIC" && pendingTools.length > 0) {
      const pos = pendingTools.shift()!;
      const step = steps[pos];
      if (step) {
        const status = String(rec.status ?? "DONE").toUpperCase();
        step.status =
          status === "ERROR" || status === "FAILED"
            ? "failed"
            : status === "CANCELLED" || status === "CANCELED"
              ? "cancelled"
              : "completed";
      }
    }
  }

  const usage: AgentRunUsage | undefined = hasUsage
    ? {
        uncached,
        cacheRead,
        cacheWrite: 0,
        output,
        contextUsed,
        contextWindow: model?.toLowerCase().includes("gemini") ? 1_048_576 : 200_000,
        toolUses: toolUses || undefined,
      }
    : undefined;

  return {
    startedAt,
    brief,
    model,
    lastTool,
    usage,
    steps: steps.slice(-60),
  };
}

function extractAssignmentBrief(content: string): string | undefined {
  const idx = content.indexOf("Your assignment");
  if (idx < 0) return undefined;
  const rest = content.slice(idx);
  const sep = rest.indexOf(":\n\n");
  const body = sep >= 0 ? rest.slice(sep + 3) : rest;
  const end = body.indexOf("\n</SYSTEM_MESSAGE>");
  const cleaned = (end >= 0 ? body.slice(0, end) : body).trim();
  return cleaned || undefined;
}

function summarizeToolCall(name: string, args: Record<string, unknown>): string {
  const arg = (key: string) =>
    typeof args[key] === "string"
      ? String(args[key]).replace(/^"|"$/g, "").trim()
      : "";
  if (name === "post_message") {
    const txt = arg("text");
    return txt ? `Post to board · ${txt.slice(0, 68)}` : "Post to board";
  }
  if (name === "swarm_wait") return "Wait on board";
  if (name === "swarm") {
    const action = arg("action") || "status";
    const target = arg("name");
    return target ? `Swarm ${action} @${target}` : `Swarm ${action}`;
  }
  if (name === "read_file" || name === "view_file") {
    const p = arg("Path") || arg("path");
    return p ? `Read ${p.split("/").pop()}` : "Read file";
  }
  if (name === "edit_file" || name === "write_file") {
    const p = arg("Path") || arg("path");
    return p ? `Edit ${p.split("/").pop()}` : "Edit file";
  }
  if (name === "run_command") {
    const cmd = arg("CommandLine") || arg("command");
    return cmd ? `Run ${cmd.slice(0, 60)}` : "Run command";
  }
  return name.replace(/_/g, " ");
}

function extractMentions(body: string, known: Set<string>): string[] {
  const found: string[] = [];
  for (const match of body.matchAll(/(?:^|[^a-zA-Z0-9])@([a-zA-Z0-9_-]+)/g)) {
    const name = match[1];
    if (
      (known.size === 0 || known.has(name) || name === "all") &&
      !found.includes(name)
    ) {
      found.push(name);
    }
  }
  return found;
}

function parseTimestamp(raw?: string): number | undefined {
  if (!raw) return undefined;
  const normalized = raw.includes("T") ? raw : raw.replace(" ", "T");
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : undefined;
}

function extractTimeLabel(raw: string): string {
  const tIdx = raw.indexOf("T");
  if (tIdx >= 0 && raw.length >= tIdx + 9) return raw.slice(tIdx + 1, tIdx + 9);
  const parts = raw.split(" ");
  if (parts.length > 1 && parts[1].length >= 5) return parts[1].slice(0, 8);
  return raw;
}

export function formatModelLabel(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase();
  const suffixes: [string, string][] = [
    ["-xhigh", " (Extra High)"],
    ["-high", " (High)"],
    ["-medium", " (Medium)"],
    ["-low", " (Low)"],
    ["-minimal", " (Minimal)"],
  ];
  let base = lower;
  let suffix = "";
  for (const [s, label] of suffixes) {
    if (lower.endsWith(s)) {
      base = lower.slice(0, -s.length);
      suffix = label;
      break;
    }
  }
  const map: Record<string, string> = {
    "gemini-4-neon": "Gemini 4 Neon",
    "gemini-3.8-flash": "Gemini 3.8 Flash",
    "gemini-3-flash": "Gemini 3 Flash",
    "gemini-3.1-pro": "Gemini 3.1 Pro",
    "claude-opus-5-5": "Opus 5.5",
    "claude-opus-5.5": "Opus 5.5",
    "claude-sonnet-4-6": "Sonnet 4.6",
  };
  const pretty =
    map[base] ??
    base
      .split(/[-_]/)
      .filter(Boolean)
      .map((p) => p[0].toUpperCase() + p.slice(1))
      .join(" ");
  return `${pretty}${suffix}`;
}
