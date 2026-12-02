import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AgentEntry,
  AgentParentRef,
  AgentRequest,
  AgentStatus,
  ApprovalPrompt,
  HostBlock,
  HostModelCatalog,
  HostSession,
  OrchestrationInfo,
  QuestionPrompt,
  RemoteProvider,
} from "../src/features/connections/model/protocol";
import {
  isRemoteProvider,
} from "../src/features/connections/model/protocol";
import {
  HARNESS_TITLE,
  RUNTIME_MODES,
  linkedWorkItemsOf,
  sameLinkedWorkItem,
  sessionDisplayTitle,
  type Block,
  type RuntimeMode,
  type Session,
} from "../src/features/sessions/model/session";
import {
  isEffortSettingId,
  modelEffortSetting,
  modelsFor,
  resolveModel,
  type AgentModel,
} from "../src/features/sessions/model/models";
import {
  CUSTOM_OPTION_ID,
  buildQuestionReply,
  type UserQuestionPrompt,
  type UserQuestionReply,
} from "../src/features/sessions/model/userQuestion";
import {
  toolCallLabel,
  toolCallState,
  isToolBlock,
} from "../src/features/sessions/model/transcriptActivity";
import {
  isEditTool,
  isExecuteTool,
} from "../src/integrations/harness/core/preview";
import { READ_ONLY_APP_ACTIONS } from "../src/integrations/harness/core/appMcpPolicy";
import type { AppMcpServerSpec } from "../src/integrations/harness/core/types";
import type { AppRelay, AppResponse } from "./app-relay";
import type { HostEngine, PrepareSendResult, SteerOutcome } from "./engine";
import {
  isChatsProjectId,
  type OrchestrationAgentRecord,
  type OrchestrationLeadRecord,
} from "./store";
import { createHostWorktree, hostWorktrees } from "./git-worktrees";
import { hostBranches } from "./git-branches";

const exec = promisify(execFile);

export const MAX_AGENTS = 12;
export const MAX_WAKEUPS = 60;
export const MAX_WAIT_SECONDS = 45;
export const ORCHESTRATION_UPDATE_TAG = "[Orchestration update]";

export const BECAME_LEAD =
  "This thread now leads its agents. MonoCode sends you an [Orchestration update] turn when one finishes a turn, stops, fails or needs input: tell the user what you started, then end your turn instead of polling. Never push, open PRs or deploy without the user's OK.";

export type AgentState =
  | "starting"
  | "working"
  | "blocked"
  | "idle"
  | "stopped"
  | "failed"
  | "usageLimited";

const ALL_STATES: readonly AgentState[] = [
  "starting",
  "working",
  "blocked",
  "idle",
  "stopped",
  "failed",
  "usageLimited",
];

const SETTLED_STATES = new Set<AgentState>([
  "idle",
  "stopped",
  "failed",
  "usageLimited",
]);

/** Providers that consume `appMcp` natively to expose the `monocode_app` `app` tool. */
const APP_MCP_PROVIDERS = new Set<string>([
  "claude",
  "codex",
  "cursor",
  "grok",
  "fx",
  "hermes",
  "antigravity",
  "devin",
]);

/** Mutating host app actions guarded by canonical durable `--request-id` receipts. */
const MUTATING_APP_ACTIONS = new Set<string>([
  "agents.start",
  "agents.prompt",
  "agents.approve",
  "agents.answer",
  "agents.stop",
  "agents.close",
  "worktrees.create",
]);

const HOST_STOPPED_NOTICE = "Host stopped. This turn was interrupted.";

const CLAUDE_EFFORTS = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultrathink",
  "ultracode",
] as const;

const CODEX_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
] as const;

const RUNTIME_MODE_DESCRIPTIONS = [
  {
    id: "read-only",
    label: "Read-only",
    description: "Inspect without changing files",
  },
  {
    id: "supervised",
    label: "Supervised",
    description: "Ask before changes requiring approval",
  },
  {
    id: "auto-accept-edits",
    label: "Auto-accept edits",
    description: "Allow file edits with approval for other actions",
  },
  {
    id: "auto",
    label: "Auto",
    description: "Review approvals automatically",
  },
  {
    id: "full-access",
    label: "Full access",
    description: "Allow actions with full access",
  },
];

export function validAgentName(name: string): boolean {
  return /^[a-z][a-z0-9_-]{0,31}$/.test(name);
}

export function remoteAppHelp(cli: string): string {
  return `MonoCode app access on this machine
Usage: ${cli} app ACTION --json '{...}' [--request-id ID] (or call the \`app\` tool on MCP server \`monocode_app\` when available)
Pass --input FILE or --input - to read a JSON object instead (easier from PowerShell than --json).
Actions:
agents.* — run, brief and supervise agents (run ${cli} app help agents)
models.list {} — the harnesses on this machine, each with its models
projects.list {}; sessions.list {project?,allProjects?,query?,limit?,offset?}; sessions.search {query,project?,limit?}; sessions.read {sessionId,project?,view?,before?,limit?,maxChars?,charOffset?}
worktrees.list {project?}; worktrees.create {branch,base?,existing?,project?}
Paths are this machine's paths. Agents run directly on this host and continue even if the desktop app is closed.
The CLI returns {ok,result,requestId}. Retry uncertain mutations with the same request ID and identical input.`;
}

export function remoteAgentsHelp(cli: string): string {
  return `MonoCode agents
Usage: ${cli} app ACTION --json '{...}'
Every agent is a separate MonoCode chat session on this host that the user can open from desktop or mobile. Names: a lowercase letter, then up to 31 lowercase letters, digits, '-' or '_'.
Any eligible thread on this host can start agents when the user asks it to delegate; its first agents.start makes it their lead, as if it were sent with Orchestrator selected. An agent cannot start agents of its own.
Each agent sees only its prompt, none of your conversation: say what to do, what to read, which files it owns, how to test, and how to report. A worktree agent starts from your HEAD (or base), so commit what it needs first, or use workspace "shared". When it reports, review its commit and bring it into your checkout (git cherry-pick) if the user wants it.

agents.start {name, prompt, title?, harness?, model?, effort?, modelSettings?, runtimeMode?, workspace?, base?, checkout?, reveal?}
  Start an agent on prompt. workspace "worktree" (default) gives it its own git worktree, in the <repo>-worktrees folder beside the repository, on branch mc/agent-<name>-<id> from base (a branch or commit; default: your checkout's HEAD); "shared" runs it in your checkout; checkout reuses an existing worktree path (worktrees.list). The result names its checkout and branch.
  model: an alias or ID from models.list, or for claude and codex any model ID their CLI takes, such as claude-haiku-4-5 or claude-opus-4-6[1m]. effort: claude takes low, medium, high, xhigh, max, ultrathink or ultracode; codex takes none, minimal, low, medium, high or xhigh.
  runtimeMode: read-only, supervised (asks before changes), auto-accept-edits, auto or full-access. The agent inherits your model, settings, and access policy unless you set them.
agents.list {}
  Every open agent: name, sessionId, state, since, checkout, branch, harness, model, resolvedModel, effort, runtimeMode, needsInput, error, queuedMessages or heldMessages. Also closedAgents, closedAgentNames, and unreportedEvents.
agents.read {name, view?, maxChars?, before?, limit?}
  view "activity": what it is doing in its latest turn (prompt, tool steps, latest text, last tool output). "last": its final message and the files it edited. "history": earlier exchanges (before/limit page back). "auto" (default): activity while working or blocked, otherwise last. Closed agents stay readable with state "closed" and outcome.
agents.prompt {name, prompt, mode?}
  Idle, stopped or failed agent: starts its next turn. Working agent: mode "steer" (default when the provider supports it) adds the message to the running turn; "queue" runs it after the turn. Blocked agents refuse; decide the request first.
agents.wait {names?, until?, timeoutSeconds?}
  Returns unreported events (finished, stopped, failed, usageLimited, blocked), waiting up to timeoutSeconds (default 30, max 45) for the first one. until filters by resulting state: idle, blocked, stopped, failed, usageLimited. Returned events are not sent again as a wake-up. matched:false means it timed out.
agents.approve {name, requestId?, decision}
  decision: allow (this request only), session or deny. session also allows, for the rest of the agent's session, what the request's sessionAllows lists (for claude usually that exact command or its prefix, so a different command asks again); a request whose decisions do not list session takes it as allow. requestId defaults to the agent's only pending approval.
agents.answer {name, requestId?, answers | skip:true}
  answers: one array of chosen option labels or free text per question item.
agents.stop {name}
  Stop its running turn and hold its queued messages.
agents.open {name}
  Select its tab on the desktop that follows this session, if one does (opened:false with a note otherwise). agents.start with reveal:true does the same once the agent starts.
agents.close {name}
  Stop it and archive its session. agents.read can still read it; the other actions cannot reach it. Its worktree and branch stay; remove them with git when merged.

States: starting, working, blocked (needsInput), idle, stopped, failed (error), usageLimited.
Wake-ups: when an agent finishes a turn, stops, fails, hits a usage limit or needs input, MonoCode sends you an [Orchestration update] turn automatically. You do not need to wait or poll.
Also available: models.list, worktrees.list, worktrees.create.
The CLI returns {ok,result,requestId}. Retry an uncertain mutation with the same --request-id and identical input.`;
}

export function delegationHint(cli: string, mcp = false): string {
  if (mcp) {
    return `<monocode_agents>
MonoCode adds this, not the user. When the user asks you to delegate or hand work to other MonoCode sessions or agents, start each one as a MonoCode chat session using your \`app\` tool (MCP server \`monocode_app\`) with action \`agents.start\` (read action \`help\` with input \`{"topic":"agents"}\` first). Prefer the \`app\` tool over shell commands; if it is unavailable, use \`${cli} app agents.start --json JSON\` (\`${cli} app help agents\`). They appear under this thread in the sidebar, where the user can open them. Your first agents.start makes this thread their lead: MonoCode sends you an [Orchestration update] turn when one finishes or needs input, so never poll.
</monocode_agents>`;
  }
  return `<monocode_agents>
MonoCode adds this, not the user. When the user asks you to delegate or hand work to other MonoCode sessions or agents, start each one as a MonoCode chat session with \`${cli} app agents.start --json JSON\` (read \`${cli} app help agents\` first). They appear under this thread in the sidebar, where the user can open them. Your first agents.start makes this thread their lead: MonoCode sends you an [Orchestration update] turn when one finishes or needs input, so never poll.
</monocode_agents>`;
}

export function leadContext(cli: string, full: boolean, mcp = false): string {
  if (!full) {
    if (mcp) {
      return `<monocode_orchestration>
You are this thread's orchestrator. Drive your agents with your \`app\` tool (MCP server \`monocode_app\`, passing \`action\` and \`input\`; reference: action \`help\` with \`{"topic":"agents"}\`). Prefer the \`app\` tool over shell commands; if it is unavailable, use \`${cli} app ACTION --json JSON\` (\`${cli} app help agents\`). MonoCode sends [Orchestration update] turns when they finish, stop, fail or need input; never poll. Never push, open PRs or deploy without the user's explicit OK.
</monocode_orchestration>`;
    }
    return `<monocode_orchestration>
You are this thread's orchestrator. Drive your agents with \`${cli} app ACTION --json JSON\` (reference: \`${cli} app help agents\`). MonoCode sends [Orchestration update] turns when they finish, stop, fail or need input; never poll. Never push, open PRs or deploy without the user's explicit OK.
</monocode_orchestration>`;
  }
  const drive = mcp
    ? `Drive them with your \`app\` tool (MCP server \`monocode_app\`, passing \`action\` and \`input\`; full reference: action \`help\` with \`{"topic":"agents"}\`). Prefer the \`app\` tool over shell commands; if it is unavailable, use \`${cli} app ACTION --json JSON\` (\`${cli} app help agents\`).`
    : `Drive them with \`${cli} app ACTION --json JSON\` (full reference: \`${cli} app help agents\`).`;
  return `<monocode_orchestration>
MonoCode adds this context, not the user. You are this thread's orchestrator. You plan the work, start agents, brief them, watch them, review and integrate what they produce, run the tests, and keep the user informed. You do not write feature code yourself, except small integration fixes or when the user asks. The user can talk to you at any time, also while agents work.

Each agent is a separate MonoCode chat session. ${drive} App credentials are in your environment; never print them.
- agents.start {name, prompt, title?, harness?, model?, effort?, runtimeMode?, workspace?, base?}: own git worktree and branch from your HEAD by default (base names another branch or commit), so commit what it needs first; inherits your model and access policy unless you set them. model and effort go to the agent's CLI as given: an alias from models.list or a full model ID such as claude-haiku-4-5, and a level such as high.
- agents.list {} and agents.read {name, view?}: states, and what an agent is doing right now (view activity) or its final report (view last).
- agents.prompt {name, prompt, mode?}: next task for an idle agent; steer or queue a note to a working one.
- agents.approve / agents.answer: decide an agent's approval or question. agents.stop / agents.close. agents.open shows an agent's chat to the user.
- agents.wait {names?, timeoutSeconds?}: block up to 45 s for the next event; use it only when you have nothing else to do and expect news within a minute.

How to run the work:
1. Agree on scope with the user, and on how many agents run at once (default 3). Integrate on a branch made for this work. If your checkout is on the user's own branch (main, dev or the one they work on), create an integration worktree with worktrees.create, work there, and start agents from it with base. Make extra worktrees only that way: one inside a checkout's folder can make tools such as package managers and git hooks act on the outer project.
2. Split the work into small tasks (10 to 40 minutes each). Run tasks that edit the same files one after another; shared files get small additive edits only. Put backend work before the client that needs it.
3. Brief each agent so it never has to ask: the goal and why, what to read first, numbered deliverables with exact behaviour and edge cases, what is out of scope, the folders other agents own ("do not touch"), the tests to write and the full test commands. A new worktree has no installed dependencies and no ignored files such as \`.env\`; say how to set it up. Tell it to commit on its branch and to end with a report whose first line is \`STATUS: DONE\` or \`STATUS: BLOCKED\`, followed by the commit SHA, tests run with results, decisions made and follow-ups.
4. After starting agents, tell the user in a few lines what started and why, then end your turn. MonoCode wakes you with an [Orchestration update] when an agent finishes a turn, stops, fails, hits a usage limit or needs input. Do not poll or sleep.
5. On every completion: read the report, review the risky parts of its commit (\`git -C <checkout> show <sha>\`), cherry-pick it onto your checkout (the integration branch; resolve conflicts by reading both sides), run the full tests, and fix integration breaks with a small commit. Tell running agents about breaks that affect them (agents.prompt). Then give the free agent its next task in the same checkout (rebase or reset its branch onto your new HEAD first if it needs your latest work) or close it, and start the next task so the agreed number stays busy. Never stack several unreviewed commits.
6. Blocked agents: approve routine requests within the user's access policy; deny destructive or out-of-scope ones; ask the user when unsure. A failed or usage-limited agent: read it, then retry, reassign or report.
7. Keep the user informed after each completion: what landed, test results, decisions they need to make, what is running. Report only what you checked: run git status in a checkout before calling it clean. Record their decisions in the briefs so they are never reopened.
8. Never push, open PRs, deploy, or remove branches and worktrees you did not create, without the user's explicit OK. When the user says stop: start nothing new, let running agents finish, integrate and test, then report the final state.
</monocode_orchestration>`;
}

export function workerContext(
  name: string,
  checkout: string,
  branch: string | null | undefined,
  readOnly = false,
): string {
  const place = branch ? `${checkout} (branch ${branch})` : checkout;
  const modeNote = readOnly
    ? " Work in read-only mode: inspect without modifying files. MonoCode denies every approval you ask for."
    : "";
  return `You are agent \`${name}\`, started by an orchestrator session in MonoCode. Your checkout is ${place}. Other agents may work in parallel in their own checkouts; touch only what your task needs.${modeNote} Do not push, open pull requests or deploy. The orchestrator reads your final message as your report.`;
}

type PendingRequest = {
  id: string;
  requestId: number;
  kind: "approval" | "question";
  title: string;
  detail: string;
  toolKind?: string;
  canRemember?: boolean;
  /** What "session" allows for the rest of the agent's session. */
  remembers?: string[];
  items?: unknown[];
  questionPrompt?: QuestionPrompt;
};

type Observation = {
  busy: boolean;
  requests: PendingRequest[];
  usageLimited: boolean;
  stopped: boolean;
  error?: string;
  held: boolean;
  hasCompletedTurn: boolean;
};

type AgentEventKind =
  | { type: "finished" }
  | { type: "stopped" }
  | { type: "failed"; error: string }
  | { type: "usageLimited" }
  | { type: "blocked"; request: PendingRequest };

type AgentEvent = {
  sessionId: string;
  name: string;
  kind: AgentEventKind;
  at: number;
  report: string;
  elapsed?: number;
  /** Why it happened, when MonoCode knows (the host restarted). */
  note?: string;
};

/** How much of an agent's report a saved event keeps. */
const SAVED_REPORT_CHARS = 8_000;
export const HOST_RESTARTED = "MonoCode Host restarted";

type Watch = {
  leadSessionId: string;
  state: AgentState;
  announced: string[];
  since: number;
  quietStop: boolean;
};

type Waiter = {
  id: number;
  names: string[];
  until: AgentState[];
  timer?: ReturnType<typeof setTimeout>;
  cleanup?: () => void;
  resolve: (value: AppResponse) => void;
};

type LeadRuntime = {
  mailbox: AgentEvent[];
  waits: Waiter[];
  heldWakeups: boolean;
  delivering: boolean;
  retryTimer?: ReturnType<typeof setTimeout>;
  /** Updates steered into a running lead turn that the agent has not taken
   *  yet, by steer command ID. They go back to the mailbox if it never does. */
  inFlight: Map<string, AgentEvent[]>;
  /** A run whose agent refused a steered update: later updates wait for the
   *  turn to end and go out as a new turn. */
  noSteerRunId?: string;
  /** The lead's answered turns at the last wake-up. More since then means it
   *  is responding to its updates, so the wake-up budget starts over. */
  seenTurns: number;
};

type FollowUpQueue = {
  messages: string[];
  held: boolean;
};

function stateOfEvent(kind: AgentEventKind): AgentState {
  switch (kind.type) {
    case "finished":
      return "idle";
    case "stopped":
      return "stopped";
    case "failed":
      return "failed";
    case "usageLimited":
      return "usageLimited";
    case "blocked":
      return "blocked";
  }
}

export function toAgentStatus(state: AgentState): AgentStatus {
  switch (state) {
    case "starting":
      return "queued";
    case "working":
      return "running";
    case "blocked":
      return "blocked";
    case "idle":
      return "completed";
    case "stopped":
      return "stopped";
    case "failed":
    case "usageLimited":
      return "failed";
  }
}

function toOutcome(state: AgentState): "completed" | "failed" | "stopped" {
  switch (state) {
    case "idle":
      return "completed";
    case "failed":
    case "usageLimited":
      return "failed";
    default:
      return "stopped";
  }
}

function classify(obs: Observation): AgentState {
  if (obs.requests.length > 0) return "blocked";
  if (obs.busy) return "working";
  if (obs.usageLimited) return "usageLimited";
  if (obs.error) return "failed";
  if (obs.stopped) return "stopped";
  return "idle";
}

function observeWatch(
  watch: Watch,
  obs: Observation,
  at: number,
): AgentEventKind[] {
  let state = classify(obs);
  const events: AgentEventKind[] = [];
  if (watch.state === "starting" && state === "idle" && !obs.hasCompletedTurn) {
    state = obs.held ? "stopped" : "starting";
  }
  const pendingIds = new Set(obs.requests.map((r) => r.id));
  watch.announced = watch.announced.filter((id) => pendingIds.has(id));
  for (const request of obs.requests) {
    if (!watch.announced.includes(request.id)) {
      watch.announced.push(request.id);
      events.push({ type: "blocked", request });
    }
  }
  if (state !== watch.state) {
    const wasRunning =
      watch.state === "starting" ||
      watch.state === "working" ||
      watch.state === "blocked";
    if (SETTLED_STATES.has(state) && (wasRunning || state !== "idle")) {
      const quiet = watch.quietStop;
      watch.quietStop = false;
      if (state === "idle") events.push({ type: "finished" });
      else if (state === "stopped" && !quiet) events.push({ type: "stopped" });
      else if (state === "failed" && !quiet)
        events.push({ type: "failed", error: obs.error ?? "" });
      else if (state === "usageLimited") events.push({ type: "usageLimited" });
    }
    watch.state = state;
    watch.since = at;
  }
  return events;
}

function limitText(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}…`;
}

function tailText(value: string, max: number): string {
  const chars = [...value];
  if (chars.length <= max) return value;
  return `…${chars.slice(chars.length - max).join("")}`;
}

function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1_000);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3_600)}h ${Math.floor((seconds % 3_600) / 60)}m`;
}

function formatRequestJson(request: PendingRequest): Record<string, unknown> {
  const out: Record<string, unknown> = {
    requestId: request.id,
    kind: request.kind,
    title: request.title,
  };
  if (request.detail) out.detail = limitText(request.detail, 2_000);
  if (request.kind === "question") {
    out.items = request.items ?? [];
  } else {
    out.decisions = request.canRemember
      ? ["allow", "session", "deny"]
      : ["allow", "deny"];
    if (request.canRemember && request.remembers?.length)
      out.sessionAllows = request.remembers;
  }
  return out;
}

function formatEventJson(
  event: AgentEvent,
  reportChars: number,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    name: event.name,
    sessionId: event.sessionId,
    event: event.kind.type,
    state: stateOfEvent(event.kind),
    at: event.at,
  };
  if (event.elapsed !== undefined)
    out.elapsedSeconds = Math.floor(event.elapsed / 1_000);
  if (event.kind.type === "failed")
    out.error = limitText(event.kind.error, 2_000);
  if (event.note) out.note = event.note;
  if (event.kind.type === "blocked")
    out.needsInput = formatRequestJson(event.kind.request);
  if (event.report) {
    out.finalMessage = tailText(event.report, reportChars);
    out.finalMessageTruncated = [...event.report].length > reportChars;
  }
  return out;
}

export function wakeMessage(
  events: AgentEvent[],
  roster: Array<[string, AgentState]>,
  last: boolean,
): string {
  const clauses: string[] = [];
  for (const event of events) {
    const label =
      event.kind.type === "finished"
        ? "finished"
        : event.kind.type === "stopped"
          ? "stopped"
          : event.kind.type === "failed"
            ? "failed"
            : event.kind.type === "usageLimited"
              ? "hit a usage limit"
              : "needs input";
    const clause = `${event.name} ${label}`;
    if (!clauses.includes(clause)) clauses.push(clause);
  }
  let out = `${ORCHESTRATION_UPDATE_TAG} ${clauses.join(" · ")}\n`;
  for (const event of events) {
    const elapsed =
      event.elapsed !== undefined ? `, ${formatDuration(event.elapsed)}` : "";
    let line: string;
    switch (event.kind.type) {
      case "finished":
        line = `${event.name} finished its turn${elapsed}.`;
        break;
      case "stopped":
        line = `${event.name} was stopped${elapsed}${event.note ? ` (${event.note})` : ""}.`;
        break;
      case "failed":
        line = `${event.name} failed${elapsed}: ${limitText(event.kind.error.trim(), 600)}`;
        break;
      case "usageLimited":
        line = `${event.name} stopped at a provider usage limit${elapsed}.`;
        break;
      case "blocked": {
        const req = event.kind.request;
        line = `${event.name} needs input: ${req.kind} "${req.title}" (requestId ${req.id}).`;
        if (req.detail)
          line += `\n  ${limitText(req.detail.trim(), 600).replaceAll("\n", "\n  ")}`;
        if (req.kind === "question") {
          line += `\n  Items: ${JSON.stringify(req.items ?? [])}`;
          line += `\n  Answer with agents.answer, or ask the user.`;
        } else {
          line += `\n  Decide with agents.approve, or ask the user.`;
        }
        break;
      }
    }
    out += `- ${line}\n`;
    if (event.report) {
      const shown = tailText(event.report, 3_000);
      const truncated = shown.length < event.report.length;
      out += `  Final message${
        truncated
          ? ' (end; agents.read {"name":"…","view":"last"} has all of it)'
          : ""
      }:\n  ${shown.trim().replaceAll("\n", "\n  ")}\n`;
    }
  }
  if (roster.length) {
    out += `\nAgents: ${roster.map(([name, state]) => `${name} ${state}`).join(", ")}\n`;
  }
  out +=
    "\nHandle this as the orchestrator: review and integrate finished work, decide blocked requests, give idle agents their next task or close them, and tell the user what changed. Use agents.read for more detail. Do not poll; the next update arrives on its own.";
  if (last) {
    out +=
      "\n\nThis is the last automatic update until the user writes to you. Tell the user that agent updates are paused until they reply; agents.list and agents.wait still work meanwhile.";
  }
  return out;
}

function latestTurnStartIndex(blocks: Block[]): number {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block.role === "user" && !block.draft && block.sentAt == null) return i;
  }
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (blocks[i].role === "user" && !blocks[i].draft) return i;
  }
  return 0;
}

function extractPendingRequests(session: Session): PendingRequest[] {
  const requests: PendingRequest[] = [];
  for (const block of session.blocks) {
    if (block.approval && !block.approval.decided) {
      const title =
        block.tool?.title?.trim() || block.text?.trim() || "Approval required";
      const detail = (
        block.tool?.preview?.title ??
        block.tool?.detail ??
        ""
      ).trim();
      requests.push({
        id: String(block.approval.requestId),
        requestId: block.approval.requestId,
        kind: "approval",
        title: title.slice(0, 500),
        detail: detail && detail !== title ? detail.slice(0, 4_000) : "",
        toolKind: block.tool?.kind,
        canRemember: block.approval.canRemember === true,
        remembers: block.approval.remembers ?? [],
      });
    }
  }
  if (session.pendingQuestion) {
    const q = session.pendingQuestion;
    const questionPrompt: QuestionPrompt = {
      requestId: q.requestId,
      ...(q.title ? { title: q.title } : {}),
      questions: q.questions,
      ...(q.autoResolveAt !== undefined
        ? { autoResolveAt: q.autoResolveAt }
        : {}),
    };
    requests.push({
      id: String(q.requestId),
      requestId: q.requestId,
      kind: "question",
      title: q.title?.trim() || q.questions[0]?.prompt || "Question",
      detail: "",
      items: q.questions.map((item) => ({
        prompt: item.prompt,
        multiple: item.multiSelect,
        allowCustom: item.allowCustom,
        options: item.options.map((opt) => opt.label),
      })),
      questionPrompt,
    });
  }
  return requests;
}

function observeHostSession(
  value: HostSession,
  queuedMessages: number,
  held: boolean,
): Observation {
  const session = value.session;
  const requests = extractPendingRequests(session);
  const start = latestTurnStartIndex(session.blocks);
  const tail = session.blocks.slice(start);
  let error: string | undefined;
  let stopped = value.status === "interrupted";
  for (const block of tail) {
    const ext = block as HostBlock;
    if (ext.interrupted) stopped = true;
    if (block.role === "system") {
      if (block.notice === "error") error = block.text;
      else if (
        block.notice === "interrupt" ||
        block.text === "Stopped by you."
      ) {
        stopped = true;
      }
    }
  }
  const busy = value.status === "running" || (queuedMessages > 0 && !held);
  const hasCompletedTurn = session.blocks.some(
    (block) => block.role === "user" && !block.draft && block.durationMs != null,
  );
  return {
    busy,
    requests,
    usageLimited: !!session.usageLimit,
    stopped,
    error,
    held,
    hasCompletedTurn,
  };
}

/** Turns the agent answered with text or tool calls (including steered turns). */
export function answeredTurns(session: Session): number {
  let answered = 0;
  let open = false;
  let counted = false;
  for (const block of session.blocks) {
    if (block.role === "user" && !block.draft) {
      open = true;
      counted = false;
    } else if (
      open &&
      !counted &&
      ((block.role === "assistant" && !!block.text.trim()) ||
        block.role === "tool" ||
        !!block.tool)
    ) {
      answered += 1;
      counted = true;
    }
  }
  return answered;
}

function isRunningPlanTurn(session: Session): boolean {
  const start = latestTurnStartIndex(session.blocks);
  return session.blocks[start]?.intent === "plan";
}

function hasHostStopNotice(session: Session): boolean {
  const start = latestTurnStartIndex(session.blocks);
  return session.blocks
    .slice(start)
    .some(
      (block) =>
        block.role === "system" && block.text === HOST_STOPPED_NOTICE,
    );
}

const VALID_EVENT_TYPES = new Set<string>([
  "finished",
  "stopped",
  "failed",
  "usageLimited",
  "blocked",
]);

function isValidAgentEvent(value: unknown): value is AgentEvent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.sessionId !== "string" || !v.sessionId) return false;
  if (typeof v.name !== "string") return false;
  if (typeof v.at !== "number" || !Number.isFinite(v.at)) return false;
  if (typeof v.report !== "string") return false;
  if (!v.kind || typeof v.kind !== "object" || Array.isArray(v.kind))
    return false;
  const kind = v.kind as Record<string, unknown>;
  if (typeof kind.type !== "string" || !VALID_EVENT_TYPES.has(kind.type))
    return false;
  if (kind.type === "failed" && typeof kind.error !== "string") return false;
  if (kind.type === "blocked") {
    const req = kind.request as Record<string, unknown> | undefined;
    if (
      !req ||
      typeof req !== "object" ||
      Array.isArray(req) ||
      typeof req.id !== "string" ||
      (req.kind !== "approval" && req.kind !== "question") ||
      typeof req.title !== "string"
    ) {
      return false;
    }
  }
  return true;
}

function finalMessageOf(session: Session): string {
  const start = latestTurnStartIndex(session.blocks);
  const turn = session.blocks.slice(start);
  let afterTools = 0;
  for (let i = turn.length - 1; i >= 0; i--) {
    if (isToolBlock(turn[i])) {
      afterTools = i + 1;
      break;
    }
  }
  const after = turn
    .slice(afterTools)
    .filter(
      (b) =>
        (b.role === "assistant" ||
          (b.role === "system" && b.notice === "error")) &&
        b.text.trim(),
    )
    .map((b) => b.text.trim())
    .join("\n\n");
  if (after) return after;
  const lastAssistant = [...turn]
    .reverse()
    .find((b) => b.role === "assistant" && b.text.trim());
  return lastAssistant?.text.trim() ?? "";
}

function turnStartedAtOf(session: Session): number | undefined {
  const start = latestTurnStartIndex(session.blocks);
  return session.blocks[start]?.startedAt;
}

function activityOf(session: Session, maxChars: number) {
  const start = latestTurnStartIndex(session.blocks);
  const turn = session.blocks.slice(start);
  const prompt =
    turn[0]?.role === "user" ? limitText(turn[0].text.trim(), 600) : "";
  const steps: Array<{ action: string; target: string; state: string }> = [];
  const editedFiles: string[] = [];
  let lastToolOutput: string | undefined;

  for (let i = 0; i < turn.length; i++) {
    const block = turn[i];
    if (i > 0 && block.role === "user" && block.sentAt != null) {
      steps.push({
        action: "Steer",
        target: limitText(block.text.trim(), 400),
        state: "done",
      });
      continue;
    }
    if (!isToolBlock(block)) continue;
    const label = toolCallLabel(block, session.cwd);
    const kind = block.tool?.kind;
    const preview = block.tool?.preview;
    const stateRaw = toolCallState(block);
    const statusLower = block.tool?.status?.toLowerCase() ?? "";
    const state =
      statusLower === "cancelled" || statusLower === "canceled"
        ? "cancelled"
        : stateRaw === "rejected"
          ? "failed"
          : stateRaw === "accepted"
            ? "done"
            : "running";
    const isEdit = isEditTool(kind, block.text || block.tool?.title, preview);
    if (isEdit) {
      const editPath = preview?.path ?? preview?.fileName;
      if (editPath && !editedFiles.includes(editPath)) {
        editedFiles.push(editPath);
      }
      if (block.tool?.paths) {
        for (const path of block.tool.paths) {
          if (path && !editedFiles.includes(path)) editedFiles.push(path);
        }
      }
    }
    const output = (block.tool?.preview?.output ?? block.tool?.detail ?? "").trim();
    if (output) lastToolOutput = tailText(output, 600);
    const space = label.indexOf(" ");
    let action = space > 0 ? label.slice(0, space) : kind || "Tool";
    let target = space > 0 ? label.slice(space + 1) : label;
    const shellCandidates = [preview?.title, block.tool?.title, block.text]
      .map((s) => s?.trim() ?? "")
      .filter(Boolean);
    const multilineCmd = shellCandidates.find((s) => /\r?\n/.test(s));
    const rawShell = multilineCmd ?? shellCandidates[0] ?? "";
    const isShell = preview?.kind === "shell" || isExecuteTool(kind, rawShell);
    if (isShell) {
      const fullCommand = rawShell
        .replace(/^(?:bash|shell|execute)\s*[:\-]\s+/i, "")
        .replace(/^run\s+/i, "")
        .trim();
      if (multilineCmd && fullCommand) {
        action = "Run";
        target = fullCommand;
      } else if (
        fullCommand &&
        !/^(Run|Read|Find|List|Edit|Write|Skill|Delete|Move|Create)$/.test(
          action,
        )
      ) {
        action = "Run";
        target = fullCommand;
      }
    }
    steps.push({
      action,
      target: limitText(target, 400),
      state,
    });
  }

  const earlierSteps = Math.max(0, steps.length - 25);
  const latestAssistant =
    [...turn]
      .reverse()
      .find((b) => b.role === "assistant" && b.text.trim())
      ?.text.trim() ?? "";

  return {
    prompt,
    steps: steps.slice(earlierSteps),
    latestText: tailText(latestAssistant, maxChars),
    latestTextTruncated: [...latestAssistant].length > maxChars,
    editedFiles,
    ...(earlierSteps > 0 ? { earlierSteps } : {}),
    ...(turn[0]?.startedAt !== undefined
      ? { turnStartedAt: turn[0].startedAt }
      : {}),
    ...(lastToolOutput ? { lastToolOutput } : {}),
  };
}

function historyOf(
  session: Session,
  input: Record<string, unknown>,
  busy: boolean,
) {
  const maxChars = Math.min(
    20_000,
    Math.max(200, Number(input.maxChars) || 1_200),
  );
  const limit = Math.min(20, Math.max(1, Number(input.limit) || 3));
  const turns: Array<{ user: Block; answers: Block[] }> = [];
  for (const block of session.blocks) {
    if (
      block.role === "user" &&
      !block.draft &&
      !block.internal &&
      (block.sentAt == null || turns.length === 0)
    ) {
      turns.push({ user: block, answers: [] });
    } else if (
      (block.role === "assistant" ||
        block.role === "plan" ||
        block.role === "tasks") &&
      !block.internal &&
      block.text.trim()
    ) {
      turns.at(-1)?.answers.push(block);
    }
  }
  let end = turns.length;
  if (typeof input.before === "string") {
    const idx = turns.findIndex((t) => t.user.id === input.before);
    if (idx < 0) throw new Error("before is not a turn ID in this session");
    end = idx;
  } else if (typeof input.before === "number" && Number.isInteger(input.before)) {
    end = Math.min(Math.max(0, input.before), turns.length);
  }
  const start = Math.max(0, end - limit);
  const selected = turns.slice(start, end);
  const charOffset =
    typeof input.charOffset === "number" &&
    Number.isInteger(input.charOffset) &&
    input.charOffset > 0
      ? input.charOffset
      : 0;
  const cap = (value: string) => {
    const chars = [...value];
    const sliced = chars.slice(charOffset, charOffset + maxChars).join("");
    return {
      text: sliced,
      truncated: charOffset + maxChars < chars.length,
    };
  };
  return {
    title: session.title,
    busy,
    hasDraft: session.blocks.some((b) => b.draft),
    turns: selected.map(({ user, answers }) => ({
      turnId: user.id,
      user: cap(user.text),
      assistant: answers.length ? cap(answers[answers.length - 1].text) : null,
      earlierAssistantMessages: Math.max(0, answers.length - 1),
    })),
    nextBefore: start > 0 ? (selected[0]?.user.id ?? null) : null,
  };
}

function normalizePath(value: string): string {
  try {
    return realpathSync.native(value).replaceAll("\\", "/").replace(/\/+$/, "");
  } catch {
    return value.replaceAll("\\", "/").replace(/\/+$/, "");
  }
}

function samePath(a: string, b: string): boolean {
  const left = normalizePath(a);
  const right = normalizePath(b);
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value
      .map((item) => (item === undefined ? "null" : canonicalJson(item)))
      .join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

function fingerprint(action: string, input: Record<string, unknown>): string {
  return createHash("sha256")
    .update(`${action}:${canonicalJson(input)}`)
    .digest("hex");
}

function effortFromSettings(
  settings: Record<string, string> | undefined,
): string | undefined {
  if (!settings) return undefined;
  for (const [key, value] of Object.entries(settings)) {
    if (isEffortSettingId(key) && value) return value;
  }
  return undefined;
}

function validateAgentsInput(
  action: string,
  input: Record<string, unknown>,
): void {
  const allowedByAction: Record<string, string[]> = {
    "agents.list": [],
    "agents.start": [
      "name",
      "prompt",
      "title",
      "harness",
      "model",
      "modelSettings",
      "effort",
      "runtimeMode",
      "workspace",
      "base",
      "checkout",
      "reveal",
    ],
    "agents.read": ["name", "view", "maxChars", "before", "limit"],
    "agents.prompt": ["name", "prompt", "mode"],
    "agents.wait": ["names", "until", "timeoutSeconds"],
    "agents.approve": ["name", "requestId", "decision"],
    "agents.answer": ["name", "requestId", "answers", "skip"],
    "agents.stop": ["name"],
    "agents.close": ["name"],
    "agents.open": ["name"],
  };
  const fields = allowedByAction[action];
  if (!fields)
    throw new Error("Unknown agents action. Run app help agents");
  for (const [key, value] of Object.entries(input)) {
    if (!fields.includes(key))
      throw new Error(`${action} does not take ${key}`);
    let ok = false;
    if (key === "reveal" || key === "skip") ok = typeof value === "boolean";
    else if (
      key === "maxChars" ||
      key === "limit" ||
      key === "timeoutSeconds"
    )
      ok = typeof value === "number" && Number.isInteger(value) && value >= 0;
    else if (key === "before")
      ok =
        typeof value === "string" ||
        (typeof value === "number" && Number.isInteger(value) && value >= 0);
    else if (key === "modelSettings")
      ok =
        !!value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        Object.values(value).every((v) => typeof v === "string");
    else if (key === "names" || key === "until")
      ok =
        Array.isArray(value) &&
        value.length <= 32 &&
        value.every((v) => typeof v === "string");
    else if (key === "answers")
      ok =
        Array.isArray(value) &&
        value.length <= 16 &&
        value.every(
          (item) =>
            Array.isArray(item) &&
            item.length <= 16 &&
            item.every((v) => typeof v === "string"),
        );
    else ok = typeof value === "string";
    if (!ok)
      throw new Error(`${key} has the wrong type; run app help agents`);
  }
  if (fields.includes("name")) {
    const name = input.name;
    if (typeof name !== "string" || !validAgentName(name))
      throw new Error(
        "name must be a lowercase letter, then up to 31 lowercase letters, digits, '-' or '_'",
      );
  }
  if (Array.isArray(input.names)) {
    if (input.names.some((n) => typeof n !== "string" || !validAgentName(n)))
      throw new Error("names must be agent names");
  }
  if (Array.isArray(input.until)) {
    if (
      input.until.some(
        (s) =>
          typeof s !== "string" ||
          !ALL_STATES.includes(s as AgentState),
      )
    )
      throw new Error(
        "until takes blocked, idle, stopped, failed or usageLimited",
      );
  }
  const oneOf = (key: string, allowed: readonly string[]) => {
    if (input[key] !== undefined && !allowed.includes(String(input[key])))
      throw new Error(`${key} must be one of: ${allowed.join(", ")}`);
  };
  oneOf("view", ["auto", "activity", "last", "history"]);
  oneOf("mode", ["auto", "steer", "queue"]);
  oneOf("workspace", ["worktree", "shared"]);
  oneOf("decision", ["allow", "session", "deny"]);
  oneOf("runtimeMode", [
    "read-only",
    "supervised",
    "auto-accept-edits",
    "auto",
    "full-access",
  ]);
  if (action === "agents.start" || action === "agents.prompt") {
    const prompt = input.prompt;
    if (
      typeof prompt !== "string" ||
      !prompt.trim() ||
      Buffer.byteLength(prompt, "utf8") > 240_000
    )
      throw new Error("Provide prompt (up to 240,000 bytes)");
  }
  if (action === "agents.approve" && input.decision === undefined)
    throw new Error("Provide decision: allow, session or deny");
  if (
    action === "agents.answer" &&
    (input.answers !== undefined) === (input.skip === true)
  )
    throw new Error("Provide answers, or skip: true");
  if (
    typeof input.timeoutSeconds === "number" &&
    input.timeoutSeconds > MAX_WAIT_SECONDS
  )
    throw new Error(`timeoutSeconds must be at most ${MAX_WAIT_SECONDS}`);
  if (
    typeof input.maxChars === "number" &&
    (input.maxChars < 200 || input.maxChars > 20_000)
  )
    throw new Error("maxChars must be 200 to 20,000");
  if (input.base !== undefined && input.workspace === "shared")
    throw new Error("base needs workspace worktree");
  if (
    input.checkout !== undefined &&
    (input.base !== undefined || input.workspace === "shared")
  )
    throw new Error("checkout cannot be combined with base or workspace shared");
}

function modelDescription(model: AgentModel) {
  return {
    id: model.id,
    name: model.name,
    ...(model.aliasTarget || model.resolvedId
      ? { resolvesTo: model.aliasTarget ?? model.resolvedId }
      : {}),
    settings: (model.settings ?? []).map((setting) => ({
      id: setting.id,
      label: setting.label,
      defaultValue: setting.value,
      options: setting.options.map((opt) => ({
        value: opt.value,
        label: opt.label,
      })),
    })),
  };
}

function mapQuestionAnswers(
  prompt: UserQuestionPrompt,
  rawAnswers: string[][],
): UserQuestionReply {
  if (rawAnswers.length !== prompt.questions.length) {
    throw new Error(
      `Provide one answer list per question item (${prompt.questions.length} items)`,
    );
  }
  const answers: Record<string, string[]> = {};
  const custom: Record<string, string> = {};
  prompt.questions.forEach((question, index) => {
    const chosen = rawAnswers[index] ?? [];
    if (!question.multiSelect && chosen.length > 1) {
      throw new Error(`"${question.prompt}" takes one answer`);
    }
    const selected: string[] = [];
    const customValues: string[] = [];
    for (const value of chosen) {
      const option =
        question.options.find((opt) => opt.id === value) ??
        question.options.find((opt) => opt.label === value);
      if (option) {
        if (!selected.includes(option.id)) selected.push(option.id);
      } else if (!question.allowCustom) {
        throw new Error(
          `"${question.prompt}" takes one of its option labels`,
        );
      } else {
        const trimmed = value.trim();
        if (trimmed) {
          if (!selected.includes(CUSTOM_OPTION_ID)) {
            selected.push(CUSTOM_OPTION_ID);
          }
          customValues.push(trimmed);
        }
      }
    }
    if (customValues.length) custom[question.id] = customValues.join(", ");
    if (selected.length) answers[question.id] = selected;
  });
  const reply = buildQuestionReply(prompt.questions, answers, custom);
  if (reply.kind !== "answered")
    throw new Error("Choose an answer or skip the question");
  return reply;
}

function validateHostAppInput(
  action: string,
  input: Record<string, unknown>,
): void {
  const allowedByAction: Record<string, readonly string[]> = {
    "projects.list": [],
    "sessions.list": ["project", "allProjects", "query", "limit", "offset"],
    "sessions.search": ["query", "project", "limit"],
    "sessions.read": [
      "sessionId",
      "project",
      "view",
      "before",
      "limit",
      "maxChars",
      "charOffset",
    ],
    "worktrees.list": ["project"],
    "worktrees.create": ["branch", "base", "existing", "project"],
  };
  const fields = allowedByAction[action];
  if (!fields) return;
  for (const [key, value] of Object.entries(input)) {
    if (!fields.includes(key)) {
      throw new Error(`${action} does not take ${key}`);
    }
    if (key === "allProjects" || key === "existing") {
      if (typeof value !== "boolean")
        throw new Error(`${key} must be true or false`);
    } else if (
      key === "limit" ||
      key === "offset" ||
      key === "maxChars" ||
      key === "charOffset"
    ) {
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0)
        throw new Error(`${key} must be a non-negative integer`);
    } else if (key === "before") {
      if (
        typeof value !== "string" &&
        !(typeof value === "number" && Number.isInteger(value) && value >= 0)
      )
        throw new Error("before must be a turn ID");
    } else if (typeof value !== "string") {
      throw new Error(`${key} must be text`);
    }
  }
  if (action === "sessions.search") {
    const query = input.query;
    if (
      typeof query !== "string" ||
      !query.trim() ||
      Buffer.byteLength(query, "utf8") > 400
    ) {
      throw new Error("Provide query (up to 400 bytes).");
    }
  }
  if (action === "sessions.read") {
    if (typeof input.sessionId !== "string" || !input.sessionId.trim()) {
      throw new Error("Provide sessionId");
    }
    if (
      input.view !== undefined &&
      !["auto", "activity", "last", "history"].includes(String(input.view))
    ) {
      throw new Error("view must be auto, activity, last or history");
    }
    if (
      typeof input.maxChars === "number" &&
      (input.maxChars < 200 || input.maxChars > 20_000)
    ) {
      throw new Error("maxChars must be 200 to 20,000");
    }
  }
  if (action === "worktrees.create") {
    const branch = input.branch;
    if (
      typeof branch !== "string" ||
      !branch.trim() ||
      Buffer.byteLength(branch, "utf8") > 400
    ) {
      throw new Error("Provide branch (up to 400 bytes).");
    }
    if (input.existing === true && input.base !== undefined) {
      throw new Error("base cannot be set for an existing branch");
    }
  }
}

export type HostOrchestrationOptions = {
  engine: HostEngine;
  providers: RemoteProvider[];
  catalogs: (projectId?: unknown) => Promise<HostModelCatalog>;
  appCli: () => string;
  /** Optional command + args for launching `monocode-host app-mcp thread`. */
  appMcpCommand?: () => { command: string; args: string[] };
  relay?: AppRelay;
  onWorktreeChanged?: () => void;
  /** How long after start-up a lead hears about agents the restart stopped. */
  restartWakeDelayMs?: number;
};

/**
 * Durable autonomous orchestration engine running directly inside MonoCode Host.
 * Handles `monocode-host app` calls natively, drives child sessions, observes
 * transitions, delivers consolidated `[Orchestration update]` wake-ups, and
 * exposes synchronized roster state to Desktop `/rpc` and Mobile `/mobile`.
 */
export class HostOrchestration {
  private readonly leads = new Map<string, LeadRuntime>();
  private readonly watches = new Map<string, Watch>();
  private readonly queues = new Map<string, FollowUpQueue>();
  private readonly starting = new Map<
    string,
    { leadId: string; name: string; checkout?: string }
  >();
  /** Sessions whose currently running turn is `/plan` or `read-only` (read-only app allowlist). */
  private readonly readOnlyAppAccess = new Set<string>();
  /** In-flight mutating app calls keyed by `${sessionId}:${requestId}` to reject concurrent duplicates. */
  private readonly pendingReceipts = new Set<string>();
  private readonly listeners = new Set<(leadSessionId: string) => void>();
  private readonly stopListening: () => void;
  private nextWaitId = 1;
  private closed = false;
  /** What was last written for each lead's mailbox and each agent's queue. */
  private savedMailboxes = new Map<string, string | null>();
  private savedQueues = new Map<string, string | null>();
  private restartTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly options: HostOrchestrationOptions) {
    this.reconcileAfterRestart();
    this.options.engine.setHooks({
      onCreate: (saved, command) => {
        if (
          command.orchestrator &&
          !command.agentOf &&
          saved.session.runtimeMode !== "read-only"
        ) {
          this.options.engine.store.upsertOrchestrationLead(saved.session.id, {
            enabled: true,
            wakeups: 0,
            fullContextSent: false,
          });
        }
      },
      onUserMessage: (sessionId) => {
        const lead = this.options.engine.store.orchestrationLead(sessionId);
        if (lead) {
          this.options.engine.store.upsertOrchestrationLead(sessionId, {
            wakeups: 0,
          });
        }
        const rt = this.leads.get(sessionId);
        if (rt) rt.heldWakeups = false;
      },
      prepareSend: (session, command) => this.prepareSend(session, command),
      onSteerOutcome: (sessionId, commandId, outcome) =>
        this.onSteerOutcome(sessionId, commandId, outcome),
      // Only leads get the network allowance, as on the desktop: an ordinary
      // thread's first agents.start may still need the user's approval.
      controlsAgents: (sessionId) =>
        !!this.options.engine.store.orchestrationLead(sessionId)?.enabled,
      isReadOnlySession: (sessionId) => this.isReadOnlySession(sessionId),
    });
    this.options.relay?.setHandler((call) => this.handleAppCall(call));
    this.stopListening = this.options.engine.store.onSessionChange((id) =>
      this.onSessionChange(id),
    );
  }

  /** Whether `sessionId` is a child agent locked to read-only mode. */
  isReadOnlySession(sessionId: string): boolean {
    const agent =
      this.options.engine.store.orchestrationAgentBySession(sessionId);
    if (agent?.readOnly) return true;
    try {
      const value = this.options.engine.store.session(sessionId);
      return Boolean(value.agentOf) && value.session.runtimeMode === "read-only";
    } catch {
      return false;
    }
  }

  close(): void {
    this.persist();
    this.closed = true;
    clearTimeout(this.restartTimer);
    this.stopListening();
    this.options.relay?.setHandler(undefined);
    this.options.engine.setHooks(undefined);
    this.readOnlyAppAccess.clear();
    this.pendingReceipts.clear();
    for (const rt of this.leads.values()) {
      clearTimeout(rt.retryTimer);
      for (const wait of rt.waits.splice(0)) {
        clearTimeout(wait.timer);
        wait.cleanup?.();
        wait.resolve({ ok: false, error: "MonoCode Host is stopping" });
      }
    }
    this.leads.clear();
  }

  onChange(listener: (leadSessionId: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notifyChange(leadSessionId: string): void {
    this.persist();
    for (const listener of this.listeners) {
      try {
        listener(leadSessionId);
      } catch (error) {
        console.error("Orchestration listener failed:", error);
      }
    }
  }

  private leadRuntime(leadId: string): LeadRuntime {
    let rt = this.leads.get(leadId);
    if (!rt) {
      const store = this.options.engine.store;
      const leadRecord = store.orchestrationLead(leadId);
      let sessionAnswered = 0;
      try {
        sessionAnswered = answeredTurns(store.session(leadId).session);
      } catch {
        /* session deleted */
      }
      rt = {
        mailbox: [],
        waits: [],
        heldWakeups: false,
        delivering: false,
        inFlight: new Map(),
        seenTurns: Math.max(leadRecord?.seenTurns ?? 0, sessionAnswered),
      };
      this.leads.set(leadId, rt);
    }
    return rt;
  }

  /** Filter both queued mailbox events and steered in-flight events so read,
   *  closed, deleted, or answered events can never resurrect on steer rollback. */
  private pruneLeadEvents(
    rt: LeadRuntime,
    keep: (event: AgentEvent) => boolean,
  ): void {
    rt.mailbox = rt.mailbox.filter(keep);
    for (const [commandId, events] of rt.inFlight) {
      const remaining = events.filter(keep);
      if (remaining.length !== events.length) {
        rt.inFlight.set(commandId, remaining);
      }
    }
  }

  /** Reconcile persisted open agents after a host restart. Undelivered
   * events, held wake-ups and queued follow-ups come back; agents whose turn
   * the restart stopped are reported to their lead, which can resume them. */
  private reconcileAfterRestart(): void {
    const store = this.options.engine.store;
    const now = Date.now();
    for (const lead of store.orchestrationLeads()) {
      let sessionAnswered = 0;
      try {
        sessionAnswered = answeredTurns(store.session(lead.sessionId).session);
      } catch {
        /* session deleted */
      }
      const seededSeenTurns = Math.max(lead.seenTurns ?? 0, sessionAnswered);
      if (seededSeenTurns > (lead.seenTurns ?? 0)) {
        store.upsertOrchestrationLead(lead.sessionId, {
          seenTurns: seededSeenTurns,
        });
      }
      const saved = store.orchestrationRuntime(lead.sessionId);
      if (!saved) continue;
      let rawMailbox: unknown = [];
      try {
        rawMailbox = saved.mailbox ? JSON.parse(saved.mailbox) : [];
      } catch {
        rawMailbox = [];
      }
      const validMailbox = Array.isArray(rawMailbox)
        ? rawMailbox.filter(isValidAgentEvent)
        : [];
      const hadCorrupt =
        saved.mailbox != null &&
        (!Array.isArray(rawMailbox) || validMailbox.length !== rawMailbox.length);
      if (validMailbox.length || saved.heldWakeups || hadCorrupt) {
        const rt = this.leadRuntime(lead.sessionId);
        rt.mailbox = validMailbox;
        rt.heldWakeups = saved.heldWakeups;
        rt.seenTurns = Math.max(rt.seenTurns, seededSeenTurns);
      }
    }
    for (const record of store.orchestrationAgents()) {
      if (record.status === "closed") continue;
      if (record.queue) {
        try {
          const queue = JSON.parse(record.queue) as { messages?: unknown };
          const messages = Array.isArray(queue.messages)
            ? queue.messages.filter((m): m is string => typeof m === "string")
            : [];
          // Held: the turn they waited behind is gone; the lead resumes it.
          if (messages.length)
            this.queues.set(record.agentSessionId, { messages, held: true });
        } catch {
          /* unreadable queue */
        }
      }
      let session: HostSession | undefined;
      try {
        session = store.session(record.agentSessionId);
      } catch {
        // Underlying session was deleted; close roster entry cleanly.
        store.upsertOrchestrationAgent({
          ...record,
          status: "closed",
          outcome: record.outcome ?? "stopped",
          updatedAt: now,
        });
        continue;
      }
      const obs = observeHostSession(session, 0, false);
      let state = classify(obs);
      const interrupted =
        (record.status === "running" ||
          record.status === "queued" ||
          record.status === "blocked") &&
        session.status !== "running";
      if (interrupted && state !== "failed" && state !== "usageLimited")
        state = "stopped";
      if (interrupted && store.orchestrationLead(record.leadSessionId)?.enabled) {
        const rt = this.leadRuntime(record.leadSessionId);
        // Its requests ended with the turn; what it reported before stays.
        rt.mailbox = rt.mailbox.filter(
          (event) =>
            event.sessionId !== record.agentSessionId ||
            event.kind.type !== "blocked",
        );
        rt.mailbox.push({
          sessionId: record.agentSessionId,
          name: record.name,
          kind:
            state === "failed"
              ? { type: "failed", error: obs.error ?? HOST_RESTARTED }
              : state === "usageLimited"
                ? { type: "usageLimited" }
                : { type: "stopped" },
          at: now,
          report: tailText(finalMessageOf(session.session), SAVED_REPORT_CHARS),
          ...(state === "stopped" ? { note: HOST_RESTARTED } : {}),
        });
      }
      const status = toAgentStatus(state);
      if (status !== record.status) {
        store.upsertOrchestrationAgent({
          ...record,
          status,
          updatedAt: now,
        });
      }
      this.watches.set(record.agentSessionId, {
        leadSessionId: record.leadSessionId,
        state,
        announced: obs.requests.map((r) => r.id),
        since: record.updatedAt || now,
        quietStop: false,
      });
    }
    // Persist reconciled mailboxes and held queues immediately so a second
    // restart before restartTimer fires cannot lose restart notifications.
    this.persist();
    // Leads hear what they missed once the host is serving again.
    if ([...this.leads.values()].some((rt) => rt.mailbox.length)) {
      this.restartTimer = setTimeout(() => {
        for (const leadId of [...this.leads.keys()])
          this.deliverAgentEvents(leadId);
      }, this.options.restartWakeDelayMs ?? 2_000);
      this.restartTimer.unref?.();
    }
  }

  /** Writes each lead's undelivered events and wake-up hold, and each agent's
   * queued follow-ups, when they changed, so a host restart keeps them. */
  private persist(): void {
    if (this.closed) return;
    const store = this.options.engine.store;
    for (const [leadId, rt] of this.leads) {
      // An update in flight may not have reached the agent; a duplicate
      // after a restart is better than a lost one.
      const events = [...[...rt.inFlight.values()].flat(), ...rt.mailbox];
      const mailbox = events.length ? JSON.stringify(events) : null;
      const key = `${rt.heldWakeups}:${mailbox ?? ""}`;
      if (this.savedMailboxes.get(leadId) === key) continue;
      try {
        store.saveOrchestrationRuntime(leadId, mailbox, rt.heldWakeups);
        this.savedMailboxes.set(leadId, key);
      } catch {
        /* lead deleted */
      }
    }
    for (const [agentId, queue] of this.queues) {
      const saved = queue.messages.length
        ? JSON.stringify({ messages: queue.messages, held: queue.held })
        : null;
      if (this.savedQueues.get(agentId) === saved) continue;
      try {
        store.saveOrchestrationQueue(agentId, saved);
        this.savedQueues.set(agentId, saved);
      } catch {
        /* agent deleted */
      }
    }
    for (const [agentId, saved] of this.savedQueues) {
      if (this.queues.has(agentId) || saved === null) continue;
      try {
        store.saveOrchestrationQueue(agentId, null);
      } catch {
        /* agent deleted */
      }
      this.savedQueues.set(agentId, null);
    }
  }

  private buildAppMcp(
    sessionId: string,
    intent: "default" | "plan" | "build" | undefined,
    runtimeMode: RuntimeMode,
  ): AppMcpServerSpec | undefined {
    if (!this.options.relay?.available) return undefined;
    const env = this.options.relay.environment(sessionId);
    if (Object.keys(env).length === 0) return undefined;
    const resolved = this.options.appMcpCommand
      ? this.options.appMcpCommand()
      : {
          command: process.execPath,
          args: [
            resolve(dirname(fileURLToPath(import.meta.url)), "cli.ts"),
            "app-mcp",
            "thread",
          ],
        };
    const autoApprove =
      intent === "plan" ||
      runtimeMode === "read-only" ||
      runtimeMode === "auto" ||
      runtimeMode === "full-access";
    return {
      name: "monocode_app",
      command: resolved.command,
      args: [...resolved.args],
      env,
      autoApprove,
    };
  }

  /** Hook executed inside `HostEngine.command` for every `send` command. */
  private prepareSend(
    value: HostSession,
    command: {
      text: string;
      intent?: "default" | "plan" | "build";
      mode?: "default" | "plan" | "orchestrator";
      context?: string;
      appAccess?: boolean;
      internal?: boolean;
      origin?: "orchestration";
    },
  ): PrepareSendResult {
    // Child agents NEVER get app access, appMcp, or orchestration context.
    if (value.agentOf) {
      return { appAccess: false };
    }
    const store = this.options.engine.store;
    const isPlan = command.intent === "plan" || command.mode === "plan";
    const isReadOnly = value.session.runtimeMode === "read-only";
    const isSlash = command.text.trimStart().startsWith("/");

    if (command.mode === "orchestrator" && !isPlan && !isReadOnly) {
      const existing = store.orchestrationLead(value.session.id);
      if (!existing || !existing.enabled) {
        store.upsertOrchestrationLead(value.session.id, {
          enabled: true,
          fullContextSent: existing?.fullContextSent ?? false,
        });
      }
    }

    if (isSlash) {
      this.readOnlyAppAccess.delete(value.session.id);
      return {
        appAccess: false,
        ...(isPlan ? { intent: "plan" as const } : {}),
      };
    }

    const lead = store.orchestrationLead(value.session.id);
    const isLead =
      !!lead?.enabled ||
      (command.mode === "orchestrator" && !isPlan && !isReadOnly);

    if (isPlan || isReadOnly) {
      if (command.appAccess === false) {
        this.readOnlyAppAccess.delete(value.session.id);
        return {
          appAccess: false,
          ...(isPlan ? { intent: "plan" as const } : {}),
        };
      }
      this.readOnlyAppAccess.add(value.session.id);
      const effectiveIntent = isPlan ? ("plan" as const) : command.intent;
      const grantAppAccess = isLead || Boolean(this.options.relay?.available);
      const appMcp = grantAppAccess
        ? this.buildAppMcp(
            value.session.id,
            effectiveIntent,
            value.session.runtimeMode,
          )
        : undefined;
      return {
        ...(grantAppAccess ? { appAccess: true } : {}),
        ...(isPlan ? { intent: "plan" as const } : {}),
        ...(appMcp ? { appMcp } : {}),
      };
    }

    this.readOnlyAppAccess.delete(value.session.id);
    const cli = this.options.appCli();

    if (isLead) {
      const isInternal =
        command.internal === true || command.origin === "orchestration";
      const full = !isInternal && !lead?.fullContextSent;
      if (full && !command.context) {
        store.upsertOrchestrationLead(value.session.id, {
          enabled: true,
          fullContextSent: true,
        });
      }
      const grantAppAccess = command.appAccess !== false;
      const appMcp = grantAppAccess
        ? this.buildAppMcp(
            value.session.id,
            command.intent,
            value.session.runtimeMode,
          )
        : undefined;
      const hasMcp =
        Boolean(appMcp) && APP_MCP_PROVIDERS.has(value.session.harness);
      return {
        appAccess: grantAppAccess,
        ...(appMcp ? { appMcp } : {}),
        ...(command.context ? {} : { context: leadContext(cli, full, hasMcp) }),
      };
    }

    if (this.options.relay?.available && command.appAccess !== false) {
      const appMcp = this.buildAppMcp(
        value.session.id,
        command.intent,
        value.session.runtimeMode,
      );
      const hasMcp =
        Boolean(appMcp) && APP_MCP_PROVIDERS.has(value.session.harness);
      return {
        appAccess: true,
        ...(appMcp ? { appMcp } : {}),
        ...(command.context ? {} : { context: delegationHint(cli, hasMcp) }),
      };
    }

    return {};
  }

  // MARK: roster & inspection

  leadOf(sessionId: string): string | undefined {
    try {
      const session = this.options.engine.store.session(sessionId);
      if (session.agentOf?.sessionId) return session.agentOf.sessionId;
    } catch {
      /* deleted */
    }
    const record =
      this.options.engine.store.orchestrationAgentBySession(sessionId);
    return record && record.status !== "closed"
      ? record.leadSessionId
      : undefined;
  }

  agentParentRef(sessionId: string): AgentParentRef | undefined {
    let ref: AgentParentRef | undefined;
    try {
      ref = this.options.engine.store.session(sessionId).agentOf;
    } catch {
      return undefined;
    }
    if (!ref) return undefined;
    let title = ref.title;
    if (!title) {
      try {
        const parent = this.options.engine.store.session(ref.sessionId);
        title = sessionDisplayTitle(
          parent.session.title,
          parent.session.harness,
        );
      } catch {
        /* parent deleted */
      }
    }
    return {
      sessionId: ref.sessionId,
      name: ref.name,
      ...(title ? { title } : {}),
    };
  }

  hasLiveAgents(leadSessionId: string): boolean {
    const info = this.info(leadSessionId);
    return !!info?.live;
  }

  /** Returns `OrchestrationInfo` when `sessionId` is a lead or has agents, else `undefined`. */
  info(leadSessionId: string): OrchestrationInfo | undefined {
    const store = this.options.engine.store;
    const lead = store.orchestrationLead(leadSessionId);
    const activeRows = store.orchestrationAgents(leadSessionId);
    const closedRows = store.closedOrchestrationAgents(leadSessionId);
    if (!lead && activeRows.length === 0 && closedRows.length === 0)
      return undefined;
    return this.buildInfo(leadSessionId, !!lead?.enabled, activeRows, closedRows);
  }

  /** Always returns an `OrchestrationInfo` object for a session (for RPC `orchestration.roster`). */
  roster(leadSessionId: string): OrchestrationInfo {
    const store = this.options.engine.store;
    store.session(leadSessionId);
    const lead = store.orchestrationLead(leadSessionId);
    const activeRows = store.orchestrationAgents(leadSessionId);
    const closedRows = store.closedOrchestrationAgents(leadSessionId);
    return this.buildInfo(leadSessionId, !!lead?.enabled, activeRows, closedRows);
  }

  private buildInfo(
    leadSessionId: string,
    enabled: boolean,
    activeRows: OrchestrationAgentRecord[],
    closedRows: OrchestrationAgentRecord[],
  ): OrchestrationInfo {
    const store = this.options.engine.store;
    let isChats = false;
    try {
      isChats = isChatsProjectId(store.session(leadSessionId).projectId);
    } catch {
      /* lead session deleted */
    }
    const openEntries: AgentEntry[] = [];
    const seenClosedSessionIds = new Set<string>();
    let runningCount = 0;
    let blockedCount = 0;
    let failedCount = 0;

    for (const row of activeRows) {
      if (row.status === "closed") continue;
      let session: HostSession | undefined;
      try {
        session = store.session(row.agentSessionId);
      } catch {
        /* deleted */
      }
      const queue = this.queues.get(row.agentSessionId);
      const obs = session
        ? observeHostSession(
            session,
            queue?.messages.length ?? 0,
            queue?.held ?? false,
          )
        : undefined;
      const state = this.agentState(row.agentSessionId, obs).state;
      const status = toAgentStatus(state);
      const waiting =
        obs?.requests[0]?.kind === "approval"
          ? ("approval" as const)
          : obs?.requests[0]?.kind === "question"
            ? ("question" as const)
            : undefined;
      if (status === "running" || status === "queued") runningCount += 1;
      else if (status === "blocked") blockedCount += 1;
      else if (status === "failed") failedCount += 1;

      const modelId = session?.session.model ?? row.model;
      const queuedCount = queue?.messages.length ?? 0;
      const entry: AgentEntry & {
        queuedMessages?: number;
        heldMessages?: number;
      } = {
        sessionId: row.agentSessionId,
        name: row.name,
        title: session
          ? sessionDisplayTitle(session.session.title, session.session.harness)
          : row.title,
        harness: (session?.session.harness as RemoteProvider) ?? row.harness,
        ...(modelId ? { model: modelId } : {}),
        ...(modelId
          ? { modelName: resolveModel(row.harness, modelId).name }
          : {}),
        ...(!isChats && (session?.session.branch ?? row.branch)
          ? { branch: session?.session.branch ?? row.branch }
          : {}),
        status,
        ...(waiting ? { waiting } : {}),
        ...(queuedCount > 0
          ? queue?.held
            ? { heldMessages: queuedCount }
            : { queuedMessages: queuedCount }
          : {}),
        updatedAt: session?.updatedAt ?? row.updatedAt,
      };
      openEntries.push(entry);
    }

    const closedEntries: AgentEntry[] = [];
    for (const row of closedRows) {
      if (seenClosedSessionIds.has(row.agentSessionId)) continue;
      seenClosedSessionIds.add(row.agentSessionId);
      const modelId = row.model;
      closedEntries.push({
        sessionId: row.agentSessionId,
        name: row.name,
        title: row.title,
        harness: row.harness,
        ...(modelId ? { model: modelId } : {}),
        ...(modelId
          ? { modelName: resolveModel(row.harness, modelId).name }
          : {}),
        ...(!isChats && row.branch ? { branch: row.branch } : {}),
        status: "closed",
        ...(row.outcome ? { outcome: row.outcome } : {}),
        updatedAt: row.updatedAt,
      });
    }

    return {
      enabled,
      live: runningCount > 0 || blockedCount > 0,
      driver: "host",
      agents: [...openEntries, ...closedEntries],
      runningCount,
      blockedCount,
      failedCount,
    };
  }

  /** All pending approvals and questions across open child agents of `leadSessionId`. */
  agentRequests(leadSessionId: string): AgentRequest[] {
    const store = this.options.engine.store;
    const out: AgentRequest[] = [];
    for (const row of store.orchestrationAgents(leadSessionId)) {
      if (row.status === "closed") continue;
      let session: HostSession;
      try {
        session = store.session(row.agentSessionId);
      } catch {
        continue;
      }
      const title = sessionDisplayTitle(
        session.session.title,
        session.session.harness,
      );
      for (const req of extractPendingRequests(session.session)) {
        if (req.kind === "approval") {
          const approval: ApprovalPrompt = {
            requestId: req.requestId,
            title: req.title,
            ...(req.detail ? { detail: req.detail } : {}),
            ...(req.toolKind ? { kind: req.toolKind } : {}),
            canRemember: Boolean(req.canRemember),
          };
          out.push({
            sessionId: row.agentSessionId,
            name: row.name,
            title,
            harness: session.session.harness,
            kind: "approval",
            approval,
          });
        } else if (req.questionPrompt) {
          out.push({
            sessionId: row.agentSessionId,
            name: row.name,
            title,
            harness: session.session.harness,
            kind: "question",
            question: req.questionPrompt,
          });
        }
      }
    }
    return out;
  }

  // MARK: control methods (Desktop /rpc & Mobile /mobile)

  setEnabled(leadSessionId: string, enabled: boolean): OrchestrationInfo {
    const store = this.options.engine.store;
    const session = store.session(leadSessionId);
    if (session.agentOf)
      throw new Error("An agent session cannot become an orchestrator lead");
    store.upsertOrchestrationLead(leadSessionId, { enabled });
    this.notifyChange(leadSessionId);
    return this.roster(leadSessionId);
  }

  stopAgent(
    leadSessionId: string,
    name: string,
    quiet = false,
  ): OrchestrationInfo {
    const agent = this.openAgentNamed(leadSessionId, name);
    const watch = this.watches.get(agent.agentSessionId);
    if (watch && !SETTLED_STATES.has(watch.state) && quiet) {
      watch.quietStop = true;
    }
    const queue = this.queues.get(agent.agentSessionId);
    if (queue) queue.held = true;
    try {
      const value = this.options.engine.store.session(agent.agentSessionId);
      if (value.status === "running" && value.runId) {
        this.options.engine.command({
          type: "cancel",
          commandId: `orch:stop:${randomUUID()}`,
          sessionId: agent.agentSessionId,
          runId: value.runId,
        });
      }
    } catch {
      /* already idle or deleted */
    }
    this.notifyChange(leadSessionId);
    return this.roster(leadSessionId);
  }

  closeAgent(
    leadSessionId: string,
    name: string,
  ): { info: OrchestrationInfo; outcome: "completed" | "failed" | "stopped"; sessionId: string } {
    const agent = this.openAgentNamed(leadSessionId, name);
    const store = this.options.engine.store;
    let session: HostSession | undefined;
    try {
      session = store.session(agent.agentSessionId);
    } catch {
      /* deleted */
    }
    const queue = this.queues.get(agent.agentSessionId);
    const obs = session
      ? observeHostSession(
          session,
          queue?.messages.length ?? 0,
          queue?.held ?? false,
        )
      : undefined;
    const state = this.agentState(agent.agentSessionId, obs).state;
    const outcome = toOutcome(state);

    const watch = this.watches.get(agent.agentSessionId);
    if (watch) watch.quietStop = true;
    this.queues.delete(agent.agentSessionId);

    if (session && session.status === "running" && session.runId) {
      try {
        this.options.engine.command({
          type: "cancel",
          commandId: `orch:close:${randomUUID()}`,
          sessionId: agent.agentSessionId,
          runId: session.runId,
        });
      } catch {
        /* settled concurrently */
      }
    }

    store.upsertOrchestrationAgent({
      ...agent,
      status: "closed",
      outcome,
      updatedAt: Date.now(),
    });
    this.watches.delete(agent.agentSessionId);
    const rt = this.leads.get(leadSessionId);
    if (rt) {
      this.pruneLeadEvents(
        rt,
        (event) => event.sessionId !== agent.agentSessionId,
      );
    }
    void this.options.engine.evictProvider(agent.agentSessionId, {
      forget: true,
    });
    if (session) {
      try {
        this.options.engine.updateSession(agent.agentSessionId, {
          archived: true,
        });
      } catch {
        /* already deleted */
      }
    }
    this.notifyChange(leadSessionId);
    return {
      info: this.roster(leadSessionId),
      outcome,
      sessionId: agent.agentSessionId,
    };
  }

  stopAll(leadSessionId: string): OrchestrationInfo {
    const store = this.options.engine.store;
    const lead = store.session(leadSessionId);
    const rt = this.leadRuntime(leadSessionId);
    rt.heldWakeups = true;
    rt.mailbox = [];
    rt.inFlight.clear();
    clearTimeout(rt.retryTimer);
    rt.retryTimer = undefined;

    // Stop the lead's own running turn.
    if (lead.status === "running" && lead.runId) {
      try {
        this.options.engine.command({
          type: "cancel",
          commandId: `orch:stopall:${randomUUID()}`,
          sessionId: leadSessionId,
          runId: lead.runId,
        });
      } catch {
        /* settled concurrently */
      }
    }

    // Stop every open child agent cleanly without waking the lead.
    for (const agent of store.orchestrationAgents(leadSessionId)) {
      if (agent.status === "closed") continue;
      const watch = this.watches.get(agent.agentSessionId);
      if (watch) watch.quietStop = true;
      const queue = this.queues.get(agent.agentSessionId);
      if (queue) queue.held = true;
      try {
        const child = store.session(agent.agentSessionId);
        if (child.status === "running" && child.runId) {
          this.options.engine.command({
            type: "cancel",
            commandId: `orch:stopall:${randomUUID()}`,
            sessionId: agent.agentSessionId,
            runId: child.runId,
          });
        }
      } catch {
        /* already idle or deleted */
      }
    }

    this.notifyChange(leadSessionId);
    return this.roster(leadSessionId);
  }

  onSessionDeleted(sessionId: string): void {
    const store = this.options.engine.store;
    this.readOnlyAppAccess.delete(sessionId);
    // If a child agent was deleted, close it on its lead's roster.
    const record = store.orchestrationAgentBySession(sessionId);
    if (record && record.status !== "closed") {
      const watch = this.watches.get(sessionId);
      const outcome = watch ? toOutcome(watch.state) : "stopped";
      store.upsertOrchestrationAgent({
        ...record,
        status: "closed",
        outcome,
        updatedAt: Date.now(),
      });
      this.watches.delete(sessionId);
      this.queues.delete(sessionId);
      const rt = this.leads.get(record.leadSessionId);
      if (rt) {
        this.pruneLeadEvents(rt, (e) => e.sessionId !== sessionId);
      }
      this.notifyChange(record.leadSessionId);
    } else {
      this.watches.delete(sessionId);
      this.queues.delete(sessionId);
    }
    // If a lead was deleted, clean up its child watches/queues and in-memory waiters/timers.
    for (const [agentSessionId, watch] of [...this.watches.entries()]) {
      if (watch.leadSessionId === sessionId) {
        this.watches.delete(agentSessionId);
        this.queues.delete(agentSessionId);
      }
    }
    for (const child of store.orchestrationAgents(sessionId)) {
      this.watches.delete(child.agentSessionId);
      this.queues.delete(child.agentSessionId);
    }
    const rt = this.leads.get(sessionId);
    if (rt) {
      clearTimeout(rt.retryTimer);
      for (const wait of rt.waits.splice(0)) {
        clearTimeout(wait.timer);
        wait.cleanup?.();
        wait.resolve({ ok: false, error: "Lead session was deleted" });
      }
      this.leads.delete(sessionId);
    }
  }

  // MARK: native `monocode-host app` call dispatch

  async handleAppCall(call: {
    sessionId: string;
    requestId: string;
    action: string;
    input: Record<string, unknown>;
    signal?: AbortSignal;
  }): Promise<AppResponse | null | { forward: Record<string, unknown> }> {
    try {
      return await this.dispatchAppCall(call);
    } finally {
      this.persist();
    }
  }

  private isCallerReadOnlyTurn(caller: HostSession): boolean {
    return (
      this.readOnlyAppAccess.has(caller.session.id) ||
      caller.session.runtimeMode === "read-only" ||
      (caller.status === "running" && isRunningPlanTurn(caller.session))
    );
  }

  private resolveHostProject(
    given: string | undefined,
    callerProjectId: string,
  ) {
    const store = this.options.engine.store;
    if (given === undefined) return store.project(callerProjectId);
    const trimmed = given.trim();
    if (!trimmed) throw new Error("project cannot be empty");
    const projects = store.projects();
    const byIdOrPath = projects.find(
      (p) => p.id === trimmed || samePath(p.cwd, trimmed),
    );
    if (byIdOrPath) return byIdOrPath;
    if (!isChatsProjectId(callerProjectId)) {
      const current = store.project(callerProjectId);
      if (current.id === trimmed || samePath(current.cwd, trimmed))
        return current;
    }
    const named = projects.filter((p) => p.name === trimmed);
    if (named.length === 1) return named[0];
    if (named.length > 1)
      throw new Error(`Several projects are named ${trimmed}; pass its path`);
    throw new Error(
      `${trimmed} is not a project on this machine; run projects.list`,
    );
  }

  private handleProjectsList(caller: HostSession) {
    const store = this.options.engine.store;
    const callerProject = store.project(caller.projectId);
    const projects = store.projects();
    return {
      cwd: callerProject.cwd,
      projects: projects.map((project) => ({
        id: project.id,
        project: project.cwd,
        name: project.name,
        current: project.id === caller.projectId,
        sessions: store
          .summaries(project.id)
          .filter((summary) => !summary.agentOf).length,
      })),
    };
  }

  private handleSessionsList(
    caller: HostSession,
    input: Record<string, unknown>,
  ) {
    const store = this.options.engine.store;
    const callerProject = store.project(caller.projectId);
    const allProjects = input.allProjects === true;
    const targetProject =
      typeof input.project === "string"
        ? this.resolveHostProject(input.project, caller.projectId)
        : allProjects
          ? undefined
          : callerProject;
    const projects = targetProject ? [targetProject] : store.projects();
    const query =
      typeof input.query === "string" && input.query.trim()
        ? input.query.trim().toLowerCase()
        : undefined;
    const rows: Array<{ updatedAt: number; item: Record<string, unknown> }> =
      [];
    for (const project of projects) {
      for (const s of store.summaries(project.id)) {
        if (s.agentOf) continue;
        if (query) {
          const matched =
            s.title.toLowerCase().includes(query) ||
            project.cwd.toLowerCase().includes(query) ||
            s.id.toLowerCase().includes(query) ||
            (s.providerSessionId?.toLowerCase().includes(query) ?? false);
          if (!matched) continue;
        }
        const item: Record<string, unknown> = {
          id: s.id,
          sessionId: s.id,
          project: project.cwd,
          title: s.title,
          harness: s.harness,
          ...(s.model ? { model: s.model } : {}),
          busy: s.status === "running",
          hasDraft: Boolean(s.draft),
          archived: Boolean(s.archived),
          updatedAt: s.updatedAt,
          ...(s.providerSessionId
            ? { providerSessionId: s.providerSessionId }
            : {}),
          ...(s.cwd && !samePath(s.cwd, project.cwd)
            ? { worktree: s.cwd }
            : {}),
        };
        rows.push({ updatedAt: s.updatedAt, item });
      }
    }
    rows.sort((a, b) => b.updatedAt - a.updatedAt);
    const total = rows.length;
    const offset =
      typeof input.offset === "number" ? Math.max(0, input.offset) : 0;
    const limit =
      typeof input.limit === "number"
        ? Math.min(200, Math.max(1, input.limit))
        : targetProject
          ? undefined
          : 50;
    const sliced =
      limit !== undefined
        ? rows.slice(offset, offset + limit)
        : rows.slice(offset);
    return {
      cwd: targetProject?.cwd ?? callerProject.cwd,
      allProjects: !targetProject,
      total,
      sessions: sliced.map((row) => row.item),
    };
  }

  private handleSessionsSearch(
    caller: HostSession,
    input: Record<string, unknown>,
  ) {
    const store = this.options.engine.store;
    const rawQuery = String(input.query).trim();
    const needle = rawQuery.toLowerCase();
    const filterProject =
      typeof input.project === "string"
        ? this.resolveHostProject(input.project, caller.projectId)
        : undefined;
    const limit =
      typeof input.limit === "number"
        ? Math.min(100, Math.max(1, input.limit))
        : 20;
    const projects = filterProject ? [filterProject] : store.projects();
    const projectMap = new Map(projects.map((p) => [p.id, p]));
    if (!filterProject && isChatsProjectId(caller.projectId)) {
      const chats = store.project(caller.projectId);
      projectMap.set(chats.id, chats);
    }
    const candidates = filterProject
      ? store.sessions(filterProject.id)
      : store.sessions().filter((s) => projectMap.has(s.projectId));

    const results: Array<Record<string, unknown>> = [];
    let truncated = false;
    for (const value of candidates) {
      if (value.agentOf) continue;
      const project = projectMap.get(value.projectId);
      if (!project) continue;
      let matchText: string | undefined;
      if (value.session.title.toLowerCase().includes(needle)) {
        matchText = limitText(value.session.title, 300);
      } else {
        for (const block of value.session.blocks) {
          if (block.internal || block.draft || !block.text) continue;
          const idx = block.text.toLowerCase().indexOf(needle);
          if (idx >= 0) {
            const start = Math.max(0, idx - 60);
            const snippet = block.text.slice(start, start + 300).trim();
            matchText = limitText(start > 0 ? `…${snippet}` : snippet, 300);
            break;
          }
        }
      }
      if (!matchText) continue;
      if (results.length >= limit) {
        truncated = true;
        break;
      }
      results.push({
        sessionId: value.session.id,
        project: project.cwd,
        title: value.session.title,
        match: matchText,
        updatedAt: value.updatedAt,
        ...(value.session.providerSessionId
          ? { providerSessionId: value.session.providerSessionId }
          : {}),
      });
    }
    return { results, truncated };
  }

  private handleSessionsRead(
    caller: HostSession,
    input: Record<string, unknown>,
  ) {
    const store = this.options.engine.store;
    const explicitProject =
      typeof input.project === "string"
        ? this.resolveHostProject(input.project, caller.projectId)
        : undefined;
    const rawId = String(input.sessionId).trim();
    let target: HostSession | undefined;
    try {
      target = store.session(rawId);
    } catch {
      const preferredProjectId = explicitProject?.id ?? caller.projectId;
      const matches = store
        .sessions()
        .filter(
          (s) => !s.agentOf && s.session.providerSessionId === rawId,
        )
        .sort((a, b) => {
          const aPref = a.projectId === preferredProjectId ? 1 : 0;
          const bPref = b.projectId === preferredProjectId ? 1 : 0;
          return bPref - aPref || b.updatedAt - a.updatedAt;
        });
      target = matches[0];
    }
    if (!target || target.agentOf) {
      throw new Error("Session was not found");
    }
    if (explicitProject && target.projectId !== explicitProject.id) {
      throw new Error("Session is outside the requested project.");
    }
    const targetProject = store.project(target.projectId);
    const providerMeta = target.session.providerSessionId
      ? { providerSessionId: target.session.providerSessionId }
      : {};

    if (typeof input.view === "string") {
      const obs = observeHostSession(target, 0, false);
      const state = classify(obs);
      const view =
        input.view === "auto"
          ? state === "working" || state === "blocked" || state === "starting"
            ? "activity"
            : "last"
          : input.view;
      const head: Record<string, unknown> = {
        sessionId: target.session.id,
        project: targetProject.cwd,
        title: target.session.title,
        state,
        view,
        ...providerMeta,
        ...(obs.requests.length > 0
          ? { needsInput: obs.requests.map(formatRequestJson) }
          : {}),
        ...(obs.error ? { error: limitText(obs.error, 2_000) } : {}),
      };
      const maxChars =
        typeof input.maxChars === "number" ? input.maxChars : undefined;
      if (view === "history") {
        return {
          ...historyOf(target.session, input, obs.busy),
          ...head,
        };
      }
      if (view === "activity") {
        return {
          ...head,
          activity: activityOf(target.session, maxChars ?? 4_000),
        };
      }
      const report = finalMessageOf(target.session);
      const limit = maxChars ?? 12_000;
      const act = activityOf(target.session, 0);
      const startedAt = turnStartedAtOf(target.session);
      return {
        ...head,
        finalMessage: tailText(report, limit),
        finalMessageTruncated: [...report].length > limit,
        editedFiles: act.editedFiles,
        ...(startedAt !== undefined ? { turnStartedAt: startedAt } : {}),
      };
    }

    return {
      ...historyOf(target.session, input, target.status === "running"),
      sessionId: target.session.id,
      project: targetProject.cwd,
      ...providerMeta,
    };
  }

  private async dispatchAppCall(call: {
    sessionId: string;
    requestId: string;
    action: string;
    input: Record<string, unknown>;
    signal?: AbortSignal;
  }): Promise<AppResponse | null | { forward: Record<string, unknown> }> {
    const { sessionId, requestId, input, signal } = call;
    const action =
      call.action === "help agents" || call.action === "agents.help"
        ? "help"
        : call.action;
    const effectiveInput =
      call.action === "help agents" || call.action === "agents.help"
        ? { topic: "agents" }
        : input;
    const store = this.options.engine.store;
    let caller: HostSession;
    try {
      caller = store.session(sessionId);
    } catch {
      return { ok: false, error: "Session not found on this machine" };
    }
    if (caller.agentOf || this.leadOf(sessionId)) {
      return {
        ok: false,
        error: "An agent session cannot use MonoCode app access",
      };
    }

    if (
      this.isCallerReadOnlyTurn(caller) &&
      !READ_ONLY_APP_ACTIONS.has(action)
    ) {
      return {
        ok: false,
        error:
          "This thread's access policy allows read-only app actions only.",
      };
    }

    if (action === "help") {
      const cli = this.options.appCli();
      const topic =
        typeof effectiveInput.topic === "string" ? effectiveInput.topic : "";
      return {
        ok: true,
        result: {
          help:
            topic === "agents" ? remoteAgentsHelp(cli) : remoteAppHelp(cli),
        },
      };
    }

    if (action === "models.list") {
      const catalog = await this.options.catalogs(caller.projectId);
      const harnesses = this.options.providers.map((provider) => ({
        id: provider,
        available: true,
        models: (catalog.models[provider] ?? modelsFor(provider)).map(
          modelDescription,
        ),
        error: catalog.errors[provider] ?? null,
      }));
      return {
        ok: true,
        result: { harnesses, runtimeModes: RUNTIME_MODE_DESCRIPTIONS },
      };
    }

    if (action === "projects.list") {
      validateHostAppInput(action, effectiveInput);
      return { ok: true, result: this.handleProjectsList(caller) };
    }

    if (action === "sessions.list") {
      validateHostAppInput(action, effectiveInput);
      return {
        ok: true,
        result: this.handleSessionsList(caller, effectiveInput),
      };
    }

    if (action === "sessions.search") {
      validateHostAppInput(action, effectiveInput);
      return {
        ok: true,
        result: this.handleSessionsSearch(caller, effectiveInput),
      };
    }

    if (action === "sessions.read") {
      validateHostAppInput(action, effectiveInput);
      return {
        ok: true,
        result: this.handleSessionsRead(caller, effectiveInput),
      };
    }

    if (action === "worktrees.list") {
      validateHostAppInput(action, effectiveInput);
      const project = this.resolveHostProject(
        typeof effectiveInput.project === "string"
          ? effectiveInput.project
          : undefined,
        caller.projectId,
      );
      if (isChatsProjectId(project.id)) {
        return { ok: true, result: { worktrees: [] } };
      }
      const [listed, branchState] = await Promise.all([
        hostWorktrees(project.cwd),
        hostBranches(project.cwd).catch(() => ({
          current: null,
          branches: [] as string[],
          remotes: [] as { remote: string; name: string }[],
        })),
      ]);
      const branches = [
        ...branchState.branches.map((name) => ({ name, remote: false })),
        ...branchState.remotes.map((r) => ({
          name: `${r.remote}/${r.name}`,
          remote: true,
        })),
      ];
      return {
        ok: true,
        result: {
          project: project.cwd,
          defaultRoot: listed.defaultRoot,
          worktrees: listed.worktrees.map((w) => ({
            ...w,
            main: w.isMain,
          })),
          branches,
        },
      };
    }

    if (action === "worktrees.create") {
      validateHostAppInput(action, effectiveInput);
    } else if (action.startsWith("agents.")) {
      validateAgentsInput(action, effectiveInput);
    } else {
      // Fall through to desktop relay (`app.pending`/`app.reply`) if attached.
      return null;
    }

    const isMutating = MUTATING_APP_ACTIONS.has(action);
    const fp = isMutating ? fingerprint(action, effectiveInput) : "";
    const pendingKey = `${caller.session.id}:${requestId}`;
    if (isMutating) {
      const existingReceipt = store.orchestrationReceipt(
        caller.session.id,
        requestId,
        fp,
      );
      if (existingReceipt !== undefined) {
        return { ok: true, result: existingReceipt };
      }
      if (this.pendingReceipts.has(pendingKey)) {
        throw new Error(
          "Request is still running; retry with the same request ID.",
        );
      }
      this.pendingReceipts.add(pendingKey);
    }

    try {
      let response: AppResponse | { forward: Record<string, unknown> };
      switch (action) {
        case "worktrees.create": {
          const project = this.resolveHostProject(
            typeof effectiveInput.project === "string"
              ? effectiveInput.project
              : undefined,
            caller.projectId,
          );
          if (isChatsProjectId(project.id)) {
            throw new Error("Chats do not support git worktrees");
          }
          const branch = effectiveInput.branch;
          const base = effectiveInput.base ?? "HEAD";
          const existing = effectiveInput.existing ?? false;
          const sourceCwd =
            project.id === caller.projectId ? caller.session.cwd : project.cwd;
          const created = await this.options.engine.withUnswitchedProject(
            project.id,
            () =>
              createHostWorktree(
                project.cwd,
                branch,
                base,
                existing,
                sourceCwd,
              ),
          );
          this.options.onWorktreeChanged?.();
          response = {
            ok: true,
            result: { ...created, main: created.isMain },
          };
          break;
        }
        case "agents.start":
          response = await this.handleStart(caller, requestId, effectiveInput);
          break;
        case "agents.list":
          response = { ok: true, result: this.handleList(caller.session.id) };
          break;
        case "agents.read":
          response = {
            ok: true,
            result: this.handleRead(caller.session.id, effectiveInput),
          };
          break;
        case "agents.prompt":
          response = {
            ok: true,
            result: this.handlePrompt(
              caller.session.id,
              requestId,
              effectiveInput,
            ),
          };
          break;
        case "agents.wait":
          response = await this.handleWait(
            caller.session.id,
            effectiveInput,
            signal,
          );
          break;
        case "agents.approve":
          response = {
            ok: true,
            result: this.handleApprove(
              caller.session.id,
              requestId,
              effectiveInput,
            ),
          };
          break;
        case "agents.answer":
          response = {
            ok: true,
            result: this.handleAnswer(
              caller.session.id,
              requestId,
              effectiveInput,
            ),
          };
          break;
        case "agents.stop": {
          const name = String(effectiveInput.name);
          const agent = this.openAgentNamed(caller.session.id, name);
          this.stopAgent(caller.session.id, name, true);
          response = {
            ok: true,
            result: { name, sessionId: agent.agentSessionId, stopped: true },
          };
          break;
        }
        case "agents.close": {
          const name = String(effectiveInput.name);
          const closed = this.closeAgent(caller.session.id, name);
          await this.options.engine.evictProvider(closed.sessionId, {
            forget: true,
          });
          response = {
            ok: true,
            result: {
              name,
              sessionId: closed.sessionId,
              closed: true,
              outcome: closed.outcome,
            },
          };
          break;
        }
        case "agents.open": {
          const name = String(effectiveInput.name);
          const agent = this.openAgentNamed(caller.session.id, name);
          const ownerDeviceId = this.options.engine.appAccessDeviceId(
            caller.session.id,
          );
          if (
            this.options.relay?.hasActivePoller(
              caller.session.id,
              ownerDeviceId,
            )
          ) {
            // The following desktop reveals the tab; the host session ID finds
            // the agent there before its roster has caught up.
            return { forward: { name, sessionId: agent.agentSessionId } };
          }
          response = {
            ok: true,
            result: {
              name,
              sessionId: agent.agentSessionId,
              opened: false,
              note: "No desktop attached",
            },
          };
          break;
        }
        default:
          return {
            ok: false,
            error: "Unknown agents action. Run app help agents",
          };
      }
      if (isMutating && "ok" in response && response.ok) {
        store.recordOrchestrationReceipt(
          caller.session.id,
          requestId,
          fp,
          response.result,
        );
      }
      return response;
    } finally {
      if (isMutating) this.pendingReceipts.delete(pendingKey);
    }
  }

  private async handleStart(
    lead: HostSession,
    requestId: string,
    input: Record<string, unknown>,
  ): Promise<AppResponse> {
    const store = this.options.engine.store;
    const leadId = lead.session.id;
    const name = String(input.name);
    const prompt = String(input.prompt);

    const openAgents = store
      .orchestrationAgents(leadId)
      .filter((a) => a.status !== "closed");
    const startingForLead = [...this.starting.values()].filter(
      (s) => s.leadId === leadId,
    );

    if (
      openAgents.some((a) => a.name === name) ||
      startingForLead.some((s) => s.name === name)
    ) {
      throw new Error(
        `An open agent is already named ${name}; pick another name or close it`,
      );
    }
    if (openAgents.length + startingForLead.length >= MAX_AGENTS) {
      throw new Error(
        `A lead can have ${MAX_AGENTS} open agents; close finished ones first`,
      );
    }

    const project = store.project(lead.projectId);
    const isChats = isChatsProjectId(project.id);
    const requestedCheckout =
      typeof input.checkout === "string" ? input.checkout : undefined;
    if (isChats) {
      if (
        input.workspace === "worktree" ||
        input.base !== undefined ||
        (requestedCheckout !== undefined &&
          !samePath(requestedCheckout, project.cwd))
      ) {
        throw new Error("Chats do not support git worktrees");
      }
    }
    if (requestedCheckout && !isChats) {
      const conflictOpen = openAgents.find(
        (a) => a.checkout && samePath(a.checkout, requestedCheckout),
      );
      if (conflictOpen) {
        throw new Error(
          `Agent ${conflictOpen.name} already works in ${requestedCheckout}; two agents must not share a worktree. Close it first, or prompt it instead`,
        );
      }
      const conflictStarting = startingForLead.find(
        (s) => s.checkout && samePath(s.checkout, requestedCheckout),
      );
      if (conflictStarting) {
        throw new Error(
          `Agent ${conflictStarting.name} already works in ${requestedCheckout}; two agents must not share a worktree. Close it first, or prompt it instead`,
        );
      }
    }

    const reservationKey = `${leadId}:${name}`;
    this.starting.set(reservationKey, {
      leadId,
      name,
      checkout: isChats ? undefined : requestedCheckout,
    });

    let createdWorktreePath: string | undefined;
    let createdBranch: string | undefined;
    let createdSessionId: string | undefined;
    let becameLead = false;
    let previousLead: OrchestrationLeadRecord | undefined;

    try {
      // Resolve harness
      const requestedHarness =
        typeof input.harness === "string" ? input.harness : undefined;
      let harness: RemoteProvider;
      if (requestedHarness) {
        if (!isRemoteProvider(requestedHarness))
          throw new Error("Unknown harness; run models.list");
        if (!this.options.providers.includes(requestedHarness))
          throw new Error(
            `${HARNESS_TITLE[requestedHarness]} is not installed on this machine; run models.list`,
          );
        harness = requestedHarness;
      } else {
        harness = lead.session.harness as RemoteProvider;
        if (!this.options.providers.includes(harness))
          throw new Error(
            `${HARNESS_TITLE[harness]} is not installed on this machine; run models.list`,
          );
      }

      // Resolve model, effort, modelSettings
      const catalog = await this.options.catalogs(lead.projectId);
      const catalogModels = catalog.models[harness] ?? modelsFor(harness);
      const { modelId, modelSettings, effort } = this.resolveAgentLaunch(
        lead.session,
        harness,
        catalogModels,
        input,
      );

      // Resolve runtimeMode (first-class "read-only" across all 11 providers)
      const requestedRuntimeMode =
        typeof input.runtimeMode === "string" ? input.runtimeMode : undefined;
      const effectiveRuntimeMode: RuntimeMode = RUNTIME_MODES.includes(
        requestedRuntimeMode as RuntimeMode,
      )
        ? (requestedRuntimeMode as RuntimeMode)
        : lead.session.runtimeMode;
      const readOnly = effectiveRuntimeMode === "read-only";

      // Resolve checkout / worktree
      let checkout = lead.session.cwd;
      let branch: string | null = null;
      if (isChats) {
        checkout = project.cwd;
        branch = null;
      } else if (requestedCheckout) {
        const listed = await hostWorktrees(project.cwd);
        const tree = listed.worktrees.find(
          (w) => !w.missing && samePath(w.path, requestedCheckout),
        );
        if (!tree)
          throw new Error(
            `${requestedCheckout} is not a worktree of this project; run worktrees.list`,
          );
        const conflictAfterResolve = store
          .orchestrationAgents(leadId)
          .filter((a) => a.status !== "closed")
          .find((a) => a.checkout && samePath(a.checkout, tree.path));
        if (conflictAfterResolve) {
          throw new Error(
            `Agent ${conflictAfterResolve.name} already works in ${tree.path}; two agents must not share a worktree. Close it first, or prompt it instead`,
          );
        }
        checkout = tree.path;
        branch = tree.branch;
      } else if (input.workspace === "shared") {
        checkout = lead.session.cwd;
        branch = await gitCurrentBranch(checkout);
      } else {
        const suffix = randomBytes(4).toString("hex");
        const branchName = `mc/agent-${name}-${suffix}`;
        const base = typeof input.base === "string" ? input.base : "HEAD";
        let tree;
        try {
          tree = await this.options.engine.withUnswitchedProject(
            project.id,
            () =>
              createHostWorktree(
                project.cwd,
                branchName,
                base,
                false,
                lead.session.cwd,
              ),
          );
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          throw new Error(
            `Could not create the agent's worktree: ${msg}. Use workspace "shared" to run it in your checkout.`,
          );
        }
        checkout = tree.path;
        branch = tree.branch;
        createdWorktreePath = tree.path;
        createdBranch = branchName;
        this.options.onWorktreeChanged?.();
      }

      const rawTitle =
        typeof input.title === "string" && input.title.trim()
          ? input.title.trim().slice(0, 160)
          : (prompt
              .split(/\r?\n/)
              .find((line) => line.trim().length > 0)
              ?.trim()
              .slice(0, 120) ?? name);
      const title = `${name}: ${rawTitle}`;

      // Create child HostSession
      const created = this.options.engine.command({
        type: "create",
        commandId: `orch:create:${leadId}:${requestId}`,
        projectId: lead.projectId,
        ...(!isChats && !samePath(checkout, project.cwd)
          ? { worktreeCwd: checkout }
          : {}),
        harness,
        model: modelId,
        modelSettings,
        runtimeMode: effectiveRuntimeMode,
        title,
        agentOf: { sessionId: leadId, name },
      });
      createdSessionId = created.sessionId;

      // Mark lead enabled on first delegation (gets reminder only on later turns)
      const existingLead = store.orchestrationLead(leadId);
      previousLead = existingLead;
      becameLead = !existingLead?.enabled;
      if (becameLead) {
        store.upsertOrchestrationLead(leadId, {
          enabled: true,
          fullContextSent: true,
        });
      }

      const now = Date.now();
      store.upsertOrchestrationAgent({
        leadSessionId: leadId,
        name,
        agentSessionId: createdSessionId,
        title,
        harness,
        model: modelId,
        status: "queued",
        checkout,
        branch: branch ?? undefined,
        ...(readOnly ? { readOnly: true } : {}),
        createdAt: now,
        updatedAt: now,
      });
      this.watches.set(createdSessionId, {
        leadSessionId: leadId,
        state: "starting",
        announced: [],
        since: now,
        quietStop: false,
      });

      // Start child's first turn with worker wrapper in `context` so transcript stays clean
      this.options.engine.command({
        type: "send",
        commandId: `orch:send:${leadId}:${requestId}`,
        sessionId: createdSessionId,
        text: prompt,
        context: workerContext(name, checkout, branch, readOnly),
        appAccess: false,
      });

      const result: Record<string, unknown> = {
        name,
        sessionId: createdSessionId,
        checkout,
        branch,
        harness,
        model: modelId,
        ...(effort ? { effort } : {}),
        runtimeMode: effectiveRuntimeMode,
        state: "starting",
        ...(becameLead ? { lead: BECAME_LEAD } : {}),
      };
      this.notifyChange(leadId);
      const ownerDeviceId = this.options.engine.appAccessDeviceId(leadId);
      if (
        input.reveal === true &&
        this.options.relay?.hasActivePoller(leadId, ownerDeviceId)
      )
        this.options.relay.forward(
          leadId,
          `${requestId.slice(0, 100)}-reveal`,
          "agents.open",
          { name, sessionId: createdSessionId },
        );
      return { ok: true, result };
    } catch (error) {
      // Rollback any newly created child session, lead promotion, or worktree on failure.
      if (createdSessionId) {
        this.watches.delete(createdSessionId);
        try {
          store.deleteSession(createdSessionId);
        } catch {
          /* ignore */
        }
        store.db
          .prepare(
            "DELETE FROM orchestration_agents WHERE lead_session_id=? AND name=? AND agent_session_id=?",
          )
          .run(leadId, name, createdSessionId);
      }
      if (becameLead) {
        try {
          if (previousLead) {
            store.upsertOrchestrationLead(leadId, {
              enabled: previousLead.enabled,
              wakeups: previousLead.wakeups,
              fullContextSent: previousLead.fullContextSent,
              seenTurns: previousLead.seenTurns,
            });
          } else {
            store.db
              .prepare("DELETE FROM orchestration_leads WHERE session_id=?")
              .run(leadId);
          }
        } catch {
          /* ignore */
        }
      }
      if (createdWorktreePath) {
        await rollbackWorktree(project.cwd, createdWorktreePath, createdBranch);
        this.options.onWorktreeChanged?.();
      }
      throw error;
    } finally {
      this.starting.delete(reservationKey);
    }
  }

  private resolveAgentLaunch(
    leadSession: Session,
    harness: RemoteProvider,
    catalogModels: AgentModel[],
    input: Record<string, unknown>,
  ): {
    modelId: string;
    modelSettings: Record<string, string>;
    effort?: string;
  } {
    const direct = harness === "claude" || harness === "codex";
    const strip1m = direct && harness === "claude";
    const stripWide = (value: string) =>
      strip1m ? value.replace(/\[1m\]$/i, "") : value;
    const prefix = `${harness}:`;
    const rawModel =
      typeof input.model === "string" && input.model.trim()
        ? input.model.trim()
        : undefined;
    const sameHarness = harness === leadSession.harness;

    const sameModelId = (a: string, b: string) =>
      a === b ||
      (a.startsWith(prefix) ? a.slice(prefix.length) : a) ===
        (b.startsWith(prefix) ? b.slice(prefix.length) : b);

    // Match model against catalog (bare, qualified, nativeId, or alias target)
    const findInCatalog = (candidate: string): AgentModel | undefined => {
      const stripped = stripWide(candidate);
      const bare = stripped.startsWith(prefix)
        ? stripped.slice(prefix.length)
        : stripped;
      const qualified = `${prefix}${bare}`;
      return catalogModels.find(
        (m) =>
          m.id === stripped ||
          m.id === qualified ||
          m.nativeId === bare ||
          m.aliasTarget === bare ||
          m.resolvedId === bare,
      );
    };

    const wide =
      strip1m && rawModel !== undefined && /\[1m\]$/i.test(rawModel);

    const isExplicitDefault =
      rawModel !== undefined &&
      (() => {
        const stripped = stripWide(rawModel);
        const bare = stripped.startsWith(prefix)
          ? stripped.slice(prefix.length)
          : stripped;
        return bare === "" || bare.toLowerCase() === "default";
      })();

    let modelId: string;
    let listed: AgentModel | undefined;
    let settings: Record<string, string>;

    if (rawModel && !isExplicitDefault) {
      listed = findInCatalog(rawModel);
      if (listed) {
        // Keep pinned concrete ID when the caller named an alias's concrete target
        const cleaned = stripWide(rawModel);
        const bare = cleaned.startsWith(prefix)
          ? cleaned.slice(prefix.length)
          : cleaned;
        const pinnedAliasTarget =
          direct &&
          (listed.aliasTarget === bare || listed.resolvedId === bare) &&
          listed.id !== `${prefix}${bare}` &&
          listed.id !== rawModel;
        modelId = pinnedAliasTarget ? `${prefix}${bare}` : listed.id;
      } else if (
        direct &&
        /^[A-Za-z0-9._:/@-]{1,200}$/i.test(stripWide(rawModel))
      ) {
        const clean = stripWide(rawModel);
        modelId = clean.startsWith(prefix) ? clean : `${prefix}${clean}`;
      } else {
        throw new Error(
          direct
            ? "model takes an alias or ID from models.list, or a full model ID such as claude-haiku-4-5"
            : "Unknown model; run models.list for exact model IDs",
        );
      }
      if (sameHarness && sameModelId(leadSession.model, modelId)) {
        settings = { ...leadSession.modelSettings };
      } else {
        settings = {};
        if (listed) {
          for (const setting of listed.settings ?? []) {
            settings[setting.id] = setting.value;
          }
        }
      }
    } else if (isExplicitDefault) {
      listed = catalogModels[0] ?? resolveModel(harness);
      modelId = listed.id;
      settings = {};
      for (const setting of listed.settings ?? []) {
        settings[setting.id] = setting.value;
      }
    } else if (sameHarness) {
      modelId = leadSession.model;
      listed = findInCatalog(modelId);
      settings = { ...leadSession.modelSettings };
    } else {
      listed = catalogModels[0] ?? resolveModel(harness);
      modelId = listed.id;
      settings = {};
      for (const setting of listed.settings ?? []) {
        settings[setting.id] = setting.value;
      }
    }

    const incomingSettings: Record<string, string> =
      input.modelSettings && typeof input.modelSettings === "object"
        ? { ...(input.modelSettings as Record<string, string>) }
        : {};
    let requestedEffort =
      typeof input.effort === "string" && input.effort.trim()
        ? input.effort.trim()
        : undefined;

    for (const key of Object.keys(incomingSettings)) {
      if (isEffortSettingId(key)) {
        if (!requestedEffort) requestedEffort = incomingSettings[key];
        delete incomingSettings[key];
      }
    }

    if (wide) settings.context = "1m";

    const unlisted = direct && !listed;
    if (requestedEffort) {
      if (direct) {
        const allowed: readonly string[] =
          harness === "claude" ? CLAUDE_EFFORTS : CODEX_EFFORTS;
        if (!allowed.includes(requestedEffort)) {
          throw new Error(`effort must be one of: ${allowed.join(", ")}`);
        }
        for (const key of Object.keys(settings)) {
          if (isEffortSettingId(key)) delete settings[key];
        }
        const key =
          (listed && modelEffortSetting(listed)?.id) ??
          (harness === "codex" ? "reasoningEffort" : "effort");
        settings[key] = requestedEffort;
      } else {
        const effortSetting = listed ? modelEffortSetting(listed) : undefined;
        if (!effortSetting) {
          throw new Error("This model does not expose an effort setting");
        }
        if (
          !effortSetting.options.some((opt) => opt.value === requestedEffort)
        ) {
          throw new Error(
            `Invalid effort ${requestedEffort}; run models.list for allowed values`,
          );
        }
        settings[effortSetting.id] = requestedEffort;
      }
    }

    if (Object.keys(incomingSettings).length > 0) {
      if (unlisted) {
        for (const [key, value] of Object.entries(incomingSettings)) {
          if (key !== "context") {
            throw new Error(
              "modelSettings needs a model listed in models.list; pass effort on its own",
            );
          }
          if (
            harness !== "claude" ||
            (value !== "200k" && value !== "1m")
          ) {
            throw new Error(
              "Invalid model setting context; run models.list for allowed values",
            );
          }
          settings[key] = value;
        }
      } else {
        for (const [key, value] of Object.entries(incomingSettings)) {
          const def = listed?.settings?.find((s) => s.id === key);
          const valid = def
            ? def.options.some((opt) => opt.value === value)
            : key === "context" &&
              harness === "claude" &&
              (value === "200k" || value === "1m");
          if (!valid) {
            throw new Error(
              `Invalid model setting ${key}; run models.list for allowed values`,
            );
          }
          settings[key] = value;
        }
      }
    }

    return {
      modelId,
      modelSettings: settings,
      effort: effortFromSettings(settings),
    };
  }

  private handleList(leadId: string) {
    this.dropAnswered(leadId);
    const store = this.options.engine.store;
    let isChats = false;
    try {
      isChats = isChatsProjectId(store.session(leadId).projectId);
    } catch {
      /* lead session deleted */
    }
    const rows = store.orchestrationAgents(leadId);
    const openRows = rows.filter((r) => r.status !== "closed");
    const closedRows = store.closedOrchestrationAgents(leadId);
    const unreportedEvents = this.leads.get(leadId)?.mailbox.length ?? 0;

    const agents = openRows.map((row) => {
      let value: HostSession | undefined;
      try {
        value = store.session(row.agentSessionId);
      } catch {
        /* deleted */
      }
      const queue = this.queues.get(row.agentSessionId);
      const obs = value
        ? observeHostSession(
            value,
            queue?.messages.length ?? 0,
            queue?.held ?? false,
          )
        : undefined;
      const { state, since } = this.agentState(row.agentSessionId, obs);
      const liveResolved = this.options.engine.resolvedModel(
        row.agentSessionId,
      );
      const modelId = liveResolved
        ? (row.model ?? value?.session.model)
        : (value?.session.model ?? row.model);
      const resolved = modelId
        ? resolveModel(row.harness, modelId)
        : undefined;
      const bareModelId = modelId?.replace(/^[^:]+:/, "");
      const resolvedModel =
        liveResolved ?? resolved?.aliasTarget ?? resolved?.resolvedId;
      const showResolvedModel =
        !!resolvedModel &&
        resolvedModel !== modelId &&
        resolvedModel !== bareModelId;
      const effort = effortFromSettings(value?.session.modelSettings);
      const entry: Record<string, unknown> = {
        name: row.name,
        sessionId: row.agentSessionId,
        title: value?.session.title ?? row.title,
        harness: value?.session.harness ?? row.harness,
        ...(modelId ? { model: modelId } : {}),
        ...(showResolvedModel ? { resolvedModel } : {}),
        ...(effort ? { effort } : {}),
        ...(row.readOnly
          ? { runtimeMode: "read-only" }
          : value?.session.runtimeMode
            ? { runtimeMode: value.session.runtimeMode }
            : {}),
        state,
        ...(since > 0 ? { since } : {}),
        checkout: value?.session.cwd ?? row.checkout,
        ...(!isChats && (value?.session.branch ?? row.branch)
          ? { branch: value?.session.branch ?? row.branch }
          : {}),
      };
      if (obs && obs.requests.length > 0) {
        entry.needsInput = obs.requests.map(formatRequestJson);
      }
      if (obs?.error) {
        entry.error = limitText(obs.error, 1_000);
      }
      const queuedCount = queue?.messages.length ?? 0;
      if (queuedCount > 0) {
        entry[queue?.held ? "heldMessages" : "queuedMessages"] = queuedCount;
      }
      return entry;
    });

    const closedAgentNames: string[] = [];
    for (const row of closedRows) {
      if (closedAgentNames.includes(row.name)) continue;
      try {
        store.session(row.agentSessionId);
        closedAgentNames.push(row.name);
      } catch {
        /* deleted session not readable */
      }
    }

    return {
      agents,
      closedAgents: closedRows.length,
      closedAgentNames,
      unreportedEvents,
    };
  }

  private handleRead(leadId: string, input: Record<string, unknown>) {
    const store = this.options.engine.store;
    const name = String(input.name);
    let record: OrchestrationAgentRecord | undefined;
    let isClosed = false;
    try {
      record = this.openAgentNamed(leadId, name);
    } catch {
      const closed = store
        .closedOrchestrationAgents(leadId)
        .filter((r) => r.name === name);
      if (closed.length === 0)
        throw new Error(
          `No open or closed agent is named ${name}; run agents.list`,
        );
      record = closed.find((r) => {
        try {
          store.session(r.agentSessionId);
          return true;
        } catch {
          return false;
        }
      });
      if (!record)
        throw new Error(`The session of closed agent ${name} was deleted`);
      isClosed = true;
    }

    const value = store.session(record.agentSessionId);
    const queue = this.queues.get(record.agentSessionId);
    const obs = observeHostSession(
      value,
      queue?.messages.length ?? 0,
      queue?.held ?? false,
    );
    const { state, since } = this.agentState(record.agentSessionId, obs);
    const requestedView =
      typeof input.view === "string" ? input.view : "auto";
    const view =
      requestedView === "auto"
        ? state === "working" || state === "blocked" || state === "starting"
          ? "activity"
          : "last"
        : requestedView;

    this.dropAnswered(leadId);
    if (!isClosed && view === "last" && SETTLED_STATES.has(state)) {
      const rt = this.leads.get(leadId);
      if (rt) {
        this.pruneLeadEvents(
          rt,
          (event) =>
            event.sessionId !== record.agentSessionId ||
            event.kind.type === "blocked",
        );
      }
    }

    const head: Record<string, unknown> = {
      name,
      sessionId: record.agentSessionId,
      state: isClosed ? "closed" : state,
      ...(isClosed && record.outcome ? { outcome: record.outcome } : {}),
      view,
      ...(since > 0 ? { since } : {}),
      ...(!isClosed && obs.requests.length > 0
        ? { needsInput: obs.requests.map(formatRequestJson) }
        : {}),
      ...(obs.error ? { error: limitText(obs.error, 2_000) } : {}),
    };

    const maxChars =
      typeof input.maxChars === "number" ? input.maxChars : undefined;

    if (view === "history") {
      return {
        ...historyOf(value.session, input, obs.busy),
        ...head,
      };
    }

    if (view === "activity") {
      return {
        ...head,
        activity: activityOf(value.session, maxChars ?? 4_000),
      };
    }

    const report = finalMessageOf(value.session);
    const limit = maxChars ?? 12_000;
    const act = activityOf(value.session, 0);
    const startedAt = turnStartedAtOf(value.session);
    return {
      ...head,
      finalMessage: tailText(report, limit),
      finalMessageTruncated: [...report].length > limit,
      editedFiles: act.editedFiles,
      ...(startedAt !== undefined ? { turnStartedAt: startedAt } : {}),
    };
  }

  private handlePrompt(
    leadId: string,
    requestId: string,
    input: Record<string, unknown>,
  ) {
    const store = this.options.engine.store;
    const name = String(input.name);
    const prompt = String(input.prompt);
    const mode = typeof input.mode === "string" ? input.mode : "auto";
    const agent = this.openAgentNamed(leadId, name);
    const value = store.session(agent.agentSessionId);
    const queue = this.queues.get(agent.agentSessionId);
    const obs = observeHostSession(
      value,
      queue?.messages.length ?? 0,
      queue?.held ?? false,
    );

    if (obs.requests.length > 0) {
      throw new Error(
        `Agent ${name} is blocked waiting on input; decide its approval or question first`,
      );
    }
    if (obs.usageLimited) {
      throw new Error(
        "The agent stopped at a provider usage limit; wait for the reset or start another agent.",
      );
    }
    const checkoutPath = value.session.cwd || agent.checkout;
    if (checkoutPath && !existsSync(checkoutPath)) {
      throw new Error(
        "The agent's checkout was removed; close it and start a new agent.",
      );
    }

    if (value.status !== "running") {
      const watch = this.watches.get(agent.agentSessionId);
      if (watch) watch.quietStop = false;
      this.options.engine.command({
        type: "send",
        commandId: `orch:prompt:${leadId}:${requestId}`,
        sessionId: agent.agentSessionId,
        text: prompt,
        appAccess: false,
      });
      return { name, sessionId: agent.agentSessionId, delivered: "turn" };
    }

    const harness = value.session.harness as RemoteProvider;
    if (
      mode !== "queue" &&
      this.options.engine.canSteer(harness) &&
      value.runId
    ) {
      this.options.engine.command({
        type: "steer",
        commandId: `orch:steer:${leadId}:${requestId}`,
        sessionId: agent.agentSessionId,
        runId: value.runId,
        text: prompt,
      });
      return { name, sessionId: agent.agentSessionId, delivered: "steer" };
    }

    let q = this.queues.get(agent.agentSessionId);
    if (!q) {
      q = { messages: [], held: false };
      this.queues.set(agent.agentSessionId, q);
    }
    q.held = false;
    q.messages.push(prompt);
    return {
      name,
      sessionId: agent.agentSessionId,
      delivered: "queued",
      queuedMessages: q.messages.length,
    };
  }

  private handleWait(
    leadId: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<AppResponse> {
    const names = Array.isArray(input.names)
      ? (input.names as string[])
      : [];
    for (const name of names) {
      this.openAgentNamed(leadId, name);
    }
    const until: AgentState[] = Array.isArray(input.until)
      ? (input.until as AgentState[])
      : ["idle", "blocked", "stopped", "failed", "usageLimited"];
    const timeoutSeconds =
      typeof input.timeoutSeconds === "number" ? input.timeoutSeconds : 30;

    if (signal?.aborted) {
      this.deliverAgentEvents(leadId);
      return Promise.resolve({
        ok: false,
        error: "The agent closed the request",
      });
    }

    return new Promise<AppResponse>((resolve) => {
      const rt = this.leadRuntime(leadId);
      const id = this.nextWaitId++;
      const waiter: Waiter = { id, names, until, resolve };
      if (signal) {
        const onAbort = () => {
          const idx = rt.waits.findIndex((w) => w.id === id);
          if (idx < 0) return;
          const [removed] = rt.waits.splice(idx, 1);
          clearTimeout(removed.timer);
          removed.cleanup?.();
          removed.resolve({
            ok: false,
            error: "The agent closed the request",
          });
          this.deliverAgentEvents(leadId);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener("abort", onAbort);
      }
      rt.waits.push(waiter);
      this.answerWaits(leadId);
      if (!rt.waits.includes(waiter)) return;
      if (timeoutSeconds === 0) {
        this.expireWait(leadId, id);
        return;
      }
      waiter.timer = setTimeout(
        () => this.expireWait(leadId, id),
        timeoutSeconds * 1_000,
      );
      waiter.timer.unref?.();
    });
  }

  private handleApprove(
    leadId: string,
    requestId: string,
    input: Record<string, unknown>,
  ) {
    const store = this.options.engine.store;
    const name = String(input.name);
    const decision = String(input.decision) as "allow" | "session" | "deny";
    const agent = this.openAgentNamed(leadId, name);
    const value = store.session(agent.agentSessionId);
    if (!value.runId || value.status !== "running")
      throw new Error("This agent has no running turn");
    const pending = extractPendingRequests(value.session).filter(
      (r) => r.kind === "approval",
    );
    if (pending.length === 0)
      throw new Error(`Agent ${name} has no pending approval`);
    let target: PendingRequest | undefined;
    if (typeof input.requestId === "string" && input.requestId) {
      target = pending.find((r) => r.id === input.requestId);
      if (!target)
        throw new Error(`Approval ${input.requestId} is no longer pending`);
    } else if (pending.length === 1) {
      target = pending[0];
    } else {
      throw new Error(
        `Agent ${name} has multiple pending approvals; provide requestId`,
      );
    }
    this.options.engine.command({
      type: "approve",
      commandId: `orch:approve:${leadId}:${requestId}`,
      sessionId: agent.agentSessionId,
      runId: value.runId,
      requestId: target.requestId,
      decision,
    });
    this.dropAnswered(leadId);
    return {
      name,
      sessionId: agent.agentSessionId,
      requestId: target.id,
      // An agent that cannot remember a request takes "session" as allow.
      decided: decision === "session" && !target.canRemember ? "allow" : decision,
    };
  }

  private handleAnswer(
    leadId: string,
    requestId: string,
    input: Record<string, unknown>,
  ) {
    const store = this.options.engine.store;
    const name = String(input.name);
    const agent = this.openAgentNamed(leadId, name);
    const value = store.session(agent.agentSessionId);
    const question = value.session.pendingQuestion;
    if (!question || !value.runId || value.status !== "running")
      throw new Error(`Agent ${name} has no pending question`);
    if (
      typeof input.requestId === "string" &&
      input.requestId &&
      String(question.requestId) !== input.requestId
    ) {
      throw new Error(`Question ${input.requestId} is no longer pending`);
    }
    const skip = input.skip === true;
    const reply: UserQuestionReply = skip
      ? { kind: "skipped" }
      : mapQuestionAnswers(question, input.answers as string[][]);
    this.options.engine.command({
      type: "answer",
      commandId: `orch:answer:${leadId}:${requestId}`,
      sessionId: agent.agentSessionId,
      runId: value.runId,
      requestId: question.requestId,
      reply,
    });
    this.dropAnswered(leadId);
    return {
      name,
      sessionId: agent.agentSessionId,
      requestId: String(question.requestId),
      answered: !skip,
    };
  }

  // MARK: observation & wake-up loop

  private onSessionChange(sessionId: string): void {
    if (this.closed) return;
    const store = this.options.engine.store;

    if (this.readOnlyAppAccess.has(sessionId)) {
      try {
        if (store.session(sessionId).status !== "running") {
          this.readOnlyAppAccess.delete(sessionId);
        }
      } catch {
        this.readOnlyAppAccess.delete(sessionId);
      }
    }

    // 1. If this session is an open child agent, observe transitions.
    const record = store.orchestrationAgentBySession(sessionId);
    if (record && record.status !== "closed") {
      this.observeAgent(record);
    }

    // 2. If this session is a lead with queued wake-up events, try delivery.
    const rt = this.leads.get(sessionId);
    if (rt && rt.mailbox.length > 0) {
      this.deliverAgentEvents(sessionId);
    }
    this.persist();
  }

  private observeAgent(record: OrchestrationAgentRecord): void {
    if (this.closed) return;
    const store = this.options.engine.store;
    let value: HostSession;
    try {
      value = store.session(record.agentSessionId);
    } catch {
      this.onSessionDeleted(record.agentSessionId);
      return;
    }

    // Defense-in-depth against shutdown races: never overwrite persisted active
    // status when HostEngine.close() interrupts a turn during host shutdown.
    if (
      value.status === "interrupted" &&
      hasHostStopNotice(value.session) &&
      (record.status === "running" ||
        record.status === "queued" ||
        record.status === "blocked")
    ) {
      return;
    }

    // Propagate any newly linked PRs from the worker onto its lead session.
    const childPrs = linkedWorkItemsOf(value.session).filter(
      (item) => item.kind === "pr",
    );
    if (childPrs.length > 0) {
      try {
        const leadSession = store.session(record.leadSessionId);
        const existing = linkedWorkItemsOf(leadSession.session);
        const missing = childPrs.filter(
          (pr) => !existing.some((item) => sameLinkedWorkItem(item, pr)),
        );
        if (missing.length > 0) {
          this.options.engine.updateSession(record.leadSessionId, {
            linkedWorkItems: [...missing, ...existing].slice(0, 50),
          });
        }
      } catch {
        /* lead session deleted */
      }
    }

    // A read-only agent changes nothing: defense-in-depth denies any unexpected
    // approval at once, without waking its lead.
    if (
      (record.readOnly || value.session.runtimeMode === "read-only") &&
      this.denyApprovals(value)
    ) {
      return;
    }

    const queue = this.queues.get(record.agentSessionId);
    let obs = observeHostSession(
      value,
      queue?.messages.length ?? 0,
      queue?.held ?? false,
    );
    // If the turn was stopped (e.g. by the user directly) while follow-ups were
    // queued, hold the queue so queued messages do not auto-run after a stop.
    if (
      obs.stopped &&
      value.status !== "running" &&
      queue &&
      queue.messages.length > 0 &&
      !queue.held
    ) {
      queue.held = true;
      obs = observeHostSession(value, queue.messages.length, true);
    }

    // If a running turn just settled cleanly and unpaused follow-ups wait,
    // immediately drain the next queued prompt before reporting completion.
    if (
      value.status === "idle" &&
      obs.requests.length === 0 &&
      !obs.error &&
      !obs.stopped &&
      !obs.usageLimited &&
      queue &&
      !queue.held &&
      queue.messages.length > 0
    ) {
      const nextPrompt = queue.messages.shift()!;
      if (queue.messages.length === 0) this.queues.delete(record.agentSessionId);
      try {
        this.options.engine.command({
          type: "send",
          commandId: `orch:queued:${randomUUID()}`,
          sessionId: record.agentSessionId,
          text: nextPrompt,
          appAccess: false,
        });
        return;
      } catch {
        // Put back if send failed (e.g., closing).
        queue.messages.unshift(nextPrompt);
        queue.held = true;
      }
    }

    const now = Date.now();
    let watch = this.watches.get(record.agentSessionId);
    if (!watch) {
      watch = {
        leadSessionId: record.leadSessionId,
        state: classify(obs),
        announced: obs.requests.map((r) => r.id),
        since: now,
        quietStop: false,
      };
      this.watches.set(record.agentSessionId, watch);
    }

    const kinds = observeWatch(watch, obs, now);
    const nextStatus = toAgentStatus(watch.state);
    const branch = value.session.branch ?? record.branch;
    const title = value.session.title || record.title;
    if (
      nextStatus !== record.status ||
      branch !== record.branch ||
      title !== record.title
    ) {
      store.upsertOrchestrationAgent({
        ...record,
        status: nextStatus,
        branch,
        title,
        updatedAt: now,
      });
    }

    // Drop any previously buffered blocked events that were resolved directly.
    this.dropAnswered(record.leadSessionId);

    if (kinds.length > 0) {
      const report = finalMessageOf(value.session);
      const startedAt = turnStartedAtOf(value.session);
      const elapsed =
        startedAt !== undefined ? Math.max(0, now - startedAt) : undefined;
      const rt = this.leadRuntime(record.leadSessionId);
      for (const kind of kinds) {
        const settled = kind.type !== "blocked";
        rt.mailbox.push({
          sessionId: record.agentSessionId,
          name: record.name,
          kind,
          at: now,
          // As much as any update or agents.wait shows; agents.read has all.
          report: settled ? tailText(report, SAVED_REPORT_CHARS) : "",
          elapsed: settled ? elapsed : undefined,
        });
      }
      if (rt.mailbox.length > 64) {
        rt.mailbox.splice(0, rt.mailbox.length - 64);
      }
      this.answerWaits(record.leadSessionId);
      this.deliverAgentEvents(record.leadSessionId);
    }

    this.notifyChange(record.leadSessionId);
  }

  /** Denies a read-only agent's pending approvals; true when there were any. */
  private denyApprovals(value: HostSession): boolean {
    const runId = value.runId;
    if (value.status !== "running" || !runId) return false;
    const approvals = extractPendingRequests(value.session).filter(
      (request) => request.kind === "approval",
    );
    if (approvals.length === 0) return false;
    const sessionId = value.session.id;
    queueMicrotask(() => {
      for (const request of approvals) {
        try {
          this.options.engine.command({
            type: "approve",
            commandId: `orch:read-only:${sessionId}:${runId}:${request.id}`,
            sessionId,
            runId,
            requestId: request.requestId,
            decision: "deny",
          });
        } catch {
          /* decided or settled meanwhile */
        }
      }
    });
    return true;
  }

  private dropAnswered(leadId: string): void {
    const rt = this.leads.get(leadId);
    if (!rt || (rt.mailbox.length === 0 && rt.inFlight.size === 0)) return;
    const store = this.options.engine.store;
    this.pruneLeadEvents(rt, (event) => {
      if (event.kind.type !== "blocked") return true;
      const reqId = event.kind.request.id;
      try {
        const session = store.session(event.sessionId).session;
        return extractPendingRequests(session).some((r) => r.id === reqId);
      } catch {
        return false;
      }
    });
  }

  private answerWaits(leadId: string): void {
    this.dropAnswered(leadId);
    const rt = this.leads.get(leadId);
    if (!rt || rt.waits.length === 0) return;
    const kept: Waiter[] = [];
    const done: Array<{ waiter: Waiter; events: AgentEvent[] }> = [];

    for (const waiter of rt.waits) {
      const matches = (event: AgentEvent) =>
        (waiter.names.length === 0 || waiter.names.includes(event.name)) &&
        waiter.until.includes(stateOfEvent(event.kind));
      if (rt.mailbox.some(matches)) {
        const taken: AgentEvent[] = [];
        const rest: AgentEvent[] = [];
        for (const event of rt.mailbox) {
          if (matches(event)) taken.push(event);
          else rest.push(event);
        }
        rt.mailbox = rest;
        done.push({ waiter, events: taken });
      } else {
        kept.push(waiter);
      }
    }
    rt.waits = kept;
    for (const { waiter, events } of done) {
      clearTimeout(waiter.timer);
      waiter.cleanup?.();
      waiter.resolve({
        ok: true,
        result: {
          matched: true,
          events: events.map((e) => formatEventJson(e, 8_000)),
          agents: this.agentStatesJson(leadId, waiter.names),
        },
      });
    }
  }

  private expireWait(leadId: string, waitId: number): void {
    const rt = this.leads.get(leadId);
    if (!rt) return;
    const idx = rt.waits.findIndex((w) => w.id === waitId);
    if (idx < 0) return;
    const [waiter] = rt.waits.splice(idx, 1);
    clearTimeout(waiter.timer);
    waiter.cleanup?.();
    waiter.resolve({
      ok: true,
      result: {
        matched: false,
        events: [],
        agents: this.agentStatesJson(leadId, waiter.names),
      },
    });
    this.deliverAgentEvents(leadId);
  }

  private deliverAgentEvents(leadId: string): void {
    this.deliverAgentEventsNow(leadId);
    this.persist();
  }

  private deliverAgentEventsNow(leadId: string): void {
    if (this.closed) return;
    this.dropAnswered(leadId);
    const rt = this.leads.get(leadId);
    if (!rt || rt.mailbox.length === 0 || rt.waits.length > 0 || rt.delivering)
      return;
    if (rt.heldWakeups) return;

    const store = this.options.engine.store;
    const leadRecord = store.orchestrationLead(leadId);
    if (!leadRecord?.enabled) return;

    let lead: HostSession;
    try {
      lead = store.session(leadId);
    } catch {
      return;
    }
    if (lead.archived || lead.session.usageLimit) return;
    // Never overwrite or disturb a user's saved draft with an automatic wake-up;
    // onSessionChange retries once the draft is cleared or sent.
    if (lead.session.blocks.some((block) => block.draft)) return;
    // As on the desktop, the budget caps a lead that is woken but never
    // answers; one that keeps answering its updates is not cut off mid-run.
    const answered = answeredTurns(lead.session);
    if (answered > rt.seenTurns) {
      if (leadRecord.wakeups > 0) {
        store.upsertOrchestrationLead(leadId, {
          wakeups: 0,
          seenTurns: answered,
        });
        leadRecord.wakeups = 0;
      } else {
        store.upsertOrchestrationLead(leadId, { seenTurns: answered });
      }
      rt.seenTurns = answered;
    } else if (answered < rt.seenTurns) {
      rt.seenTurns = answered;
    }
    if (leadRecord.wakeups >= MAX_WAKEUPS) return;

    const harness = lead.session.harness as RemoteProvider;
    const running = lead.status === "running";
    const runningReadOnlyOrPlan =
      running && this.isCallerReadOnlyTurn(lead);
    const canSteerRunning =
      running &&
      !runningReadOnlyOrPlan &&
      !!lead.runId &&
      lead.runId !== rt.noSteerRunId &&
      this.options.engine.canSteer(harness);

    if (running && !canSteerRunning) {
      // Wait for the lead's current turn to finish; onSessionChange retries.
      return;
    }

    const events = rt.mailbox.splice(0);
    const nextWakeups = leadRecord.wakeups + 1;
    const isLast = nextWakeups >= MAX_WAKEUPS;
    const text = wakeMessage(events, this.rosterStates(leadId), isLast);
    const cli = this.options.appCli();
    const hasMcp =
      Boolean(this.options.relay?.available) && APP_MCP_PROVIDERS.has(harness);

    rt.delivering = true;
    try {
      store.upsertOrchestrationLead(leadId, {
        wakeups: nextWakeups,
        seenTurns: rt.seenTurns,
      });
      if (canSteerRunning && lead.runId) {
        const commandId = `orch:wake:${leadId}:${randomUUID()}`;
        rt.inFlight.set(commandId, events);
        try {
          this.options.engine.command({
            type: "steer",
            commandId,
            sessionId: leadId,
            runId: lead.runId,
            text,
            internal: true,
            origin: "orchestration",
          });
        } catch (error) {
          rt.inFlight.delete(commandId);
          throw error;
        }
      } else {
        this.options.engine.command({
          type: "send",
          commandId: `orch:wake:${leadId}:${randomUUID()}`,
          sessionId: leadId,
          text,
          context: leadContext(cli, false, hasMcp),
          appAccess: true,
          internal: true,
          origin: "orchestration",
        });
      }
    } catch {
      // Restore mailbox & wakeup count if delivery raced with turn/branch state.
      rt.mailbox.unshift(...events);
      rt.mailbox.sort((a, b) => a.at - b.at);
      store.upsertOrchestrationLead(leadId, { wakeups: leadRecord.wakeups });
      if (!rt.retryTimer && !this.closed) {
        rt.retryTimer = setTimeout(() => {
          rt.retryTimer = undefined;
          this.deliverAgentEvents(leadId);
        }, 1_000);
        rt.retryTimer.unref?.();
      }
    } finally {
      rt.delivering = false;
    }
  }

  /** A steered update the lead's agent never took goes back to the mailbox:
   * after a stop it waits for the user, otherwise it goes out again (as a new
   * turn once the current one ends). */
  private onSteerOutcome(
    leadId: string,
    commandId: string,
    outcome: SteerOutcome,
  ): void {
    const rt = this.leads.get(leadId);
    const events = rt?.inFlight.get(commandId);
    if (!rt || !events) return;
    rt.inFlight.delete(commandId);
    if (outcome === "delivered") {
      if (!this.closed) this.persist();
      return;
    }
    if (this.closed) return;
    // Roll back the wake-up charge for the failed/stopped steer so retry send
    // does not double-count against MAX_WAKEUPS.
    try {
      const leadRecord = this.options.engine.store.orchestrationLead(leadId);
      if (leadRecord && leadRecord.wakeups > 0) {
        this.options.engine.store.upsertOrchestrationLead(leadId, {
          wakeups: Math.max(0, leadRecord.wakeups - 1),
        });
      }
    } catch {
      /* lead deleted */
    }
    if (events.length > 0) {
      const settled = new Set(
        events.map((event) => `${event.sessionId}:${event.kind.type}:${event.at}`),
      );
      rt.mailbox = [
        ...events,
        ...rt.mailbox.filter(
          (event) =>
            !settled.has(`${event.sessionId}:${event.kind.type}:${event.at}`),
        ),
      ].sort((a, b) => a.at - b.at);
    }
    if (outcome === "stopped") {
      if (events.length > 0 || rt.mailbox.length > 0) {
        rt.heldWakeups = true;
      }
      this.persist();
      return;
    }
    try {
      const lead = this.options.engine.store.session(leadId);
      if (lead.status === "running" && lead.runId) rt.noSteerRunId = lead.runId;
    } catch {
      return;
    }
    this.persist();
    if (rt.mailbox.length > 0) {
      queueMicrotask(() => this.deliverAgentEvents(leadId));
    }
  }

  private openAgentNamed(
    leadId: string,
    name: string,
  ): OrchestrationAgentRecord {
    const found = this.options.engine.store
      .orchestrationAgents(leadId)
      .find((a) => a.status !== "closed" && a.name === name);
    if (!found)
      throw new Error(`No open agent is named ${name}; run agents.list`);
    return found;
  }

  private agentState(
    sessionId: string,
    obs?: Observation,
  ): { state: AgentState; since: number } {
    const watch = this.watches.get(sessionId);
    if (watch) return { state: watch.state, since: watch.since };
    if (obs) return { state: classify(obs), since: 0 };
    try {
      const session = this.options.engine.store.session(sessionId);
      const queue = this.queues.get(sessionId);
      return {
        state: classify(
          observeHostSession(
            session,
            queue?.messages.length ?? 0,
            queue?.held ?? false,
          ),
        ),
        since: 0,
      };
    } catch {
      return { state: "stopped", since: 0 };
    }
  }

  private rosterStates(leadId: string): Array<[string, AgentState]> {
    return this.options.engine.store
      .orchestrationAgents(leadId)
      .filter((a) => a.status !== "closed")
      .map((a) => [a.name, this.agentState(a.agentSessionId).state]);
  }

  private agentStatesJson(leadId: string, names: string[]) {
    return this.rosterStates(leadId)
      .filter(([name]) => names.length === 0 || names.includes(name))
      .map(([name, state]) => ({ name, state }));
  }
}

async function gitCurrentBranch(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await exec(
      "git",
      ["symbolic-ref", "--quiet", "--short", "HEAD"],
      { cwd, timeout: 2_000 },
    );
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

async function rollbackWorktree(
  projectCwd: string,
  worktreePath: string,
  branch?: string,
): Promise<void> {
  try {
    await exec("git", ["worktree", "remove", "--force", worktreePath], {
      cwd: projectCwd,
      timeout: 10_000,
    });
  } catch {
    /* best effort */
  }
  if (branch) {
    try {
      await exec("git", ["branch", "-D", branch], {
        cwd: projectCwd,
        timeout: 10_000,
      });
    } catch {
      /* best effort */
    }
  }
}
