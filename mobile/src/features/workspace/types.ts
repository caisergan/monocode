// Trimmed-down versions of the desktop shapes (RecentProject, Mono, SessionSummary).
// These will be filled from the paired desktop once sync exists.

import type { MascotStatus } from "@/features/mascots/PixelMascot";

// The desktop's HarnessId (src/features/sessions/model/session.ts).
export type Harness =
  | "claude"
  | "codex"
  | "cursor"
  | "grok"
  | "opencode"
  | "pi"
  | "omp"
  | "fx"
  | "hermes"
  | "antigravity"
  | "devin";

export const CHATS_PROJECT_ID = "~";

export type Project = {
  id: string;
  name: string;
  path: string;
  /** Resolved home directory path on the connected host, when this entry is Chats (~). */
  homePath?: string;
  machine: string;
  branch: string;
  /** Group color, as on the desktop rail. */
  color: string;
  /** Explicit mascot pick; otherwise hashed from the path. */
  mascot?: string;
  /** True for the built-in project-independent Chats (~) workspace entry. */
  isChats?: boolean;
  /** Uncommitted changes in the working tree. */
  changes?: ChangedFile[];
  additions: number;
  deletions: number;
  busy?: boolean;
  defaultHarness?: Harness;
  defaultModel?: string;
  /** The default model as the desktop names it. */
  defaultModelName?: string;
  /** The permission mode a new desktop tab would start with. */
  defaultRuntimeMode?: RuntimeMode;
};

export function isChatsProject(
  project?: Pick<Project, "id" | "isChats"> | null,
): boolean {
  return Boolean(project && (project.isChats || project.id === CHATS_PROJECT_ID));
}

// Trimmed from the desktop's GitChangedFile (src/platform/tauri/fs.ts) and
// UnifiedLine (src/features/source-control/model/unifiedDiff.ts).
export type ChangeStatus = "modified" | "added" | "deleted" | "untracked";

export type DiffLine = {
  kind: "add" | "del" | "context" | "hunk";
  text: string;
  oldNumber: number | null;
  newNumber: number | null;
  /** Its syntax colours as runs of [text, index into the file's palette]. */
  runs?: [string, number][];
};

export type ChangedFile = {
  /** Path relative to the project root. */
  relative: string;
  status: ChangeStatus;
  additions: number;
  deletions: number;
  /** Whether some or all of it is staged, and whether some is not; absent from an older desktop. */
  staged?: boolean;
  unstaged?: boolean;
  /** Unified diff, hunk headers included. */
  lines: DiffLine[];
  /** The colours its lines' runs index, when the desktop could highlight it. */
  palette?: string[];
};

/** An entry in one of a project's folders, as the Files page lists it. */
export type FileEntry = { name: string; isDir: boolean; ignored: boolean };

/**
 * A file as the desktop sends it for reading. With `highlighted`, each line
 * comes as runs of [text, index into `palette`] in the desktop's syntax colours.
 */
export type FileContents = {
  /** Where the desktop found the file, relative to the root; unset from an
   *  older desktop. */
  path?: string;
  text: string;
  truncated: boolean;
  highlighted?: { palette: string[]; lines: [string, number][][] };
  /** For a file too large to highlight at once: the desktop's background
   *  highlight, whose colours come in a chunk at a time. */
  highlightJob?: string;
};

/** One of a project's other working copies, named by its branch. */
export type Worktree = { path: string; name: string };

export type Mono = {
  id: string;
  name: string;
  mascot: string;
  color: string;
  projectIds: string[];
  unread: number;
  status: MascotStatus;
  /** Latest line in the mono's conversation, for its drawer row. */
  lastMessage: string;
  lastActiveAt: number;
  harness?: Harness;
  model?: string;
  /** What sessions it starts run on when it names no model; unset parts
   *  are its own. Missing on desktops that predate it. */
  subsessions?: MonoSubsessions | null;
};

export type MonoSubsessions = {
  harness?: Harness;
  model?: string;
  effort?: string;
};

// The desktop's RuntimeMode (src/features/sessions/model/session.ts).
export type RuntimeMode = "supervised" | "auto-accept-edits" | "auto" | "full-access";

export type SessionMode = "default" | "plan" | "orchestrator";

export type ApprovalDecision = "allow" | "deny" | "session";

export type AgentStatus =
  | "queued"
  | "running"
  | "blocked"
  | "completed"
  | "failed"
  | "stopped"
  | "closed";

export type AgentEntry = {
  sessionId?: string;
  name: string;
  title: string;
  harness: Harness;
  model?: string;
  modelName?: string;
  branch?: string;
  status: AgentStatus;
  outcome?: "completed" | "failed" | "stopped";
  waiting?: "approval" | "question";
  /** Epoch ms when the agent began running, for live 1Hz elapsed timers; absent from older hosts. */
  startedAt?: number;
  updatedAt?: number;
};

export type AgentRequest = {
  sessionId: string;
  name: string;
  title: string;
  /** The agent's provider; missing from older desktops and hosts. */
  harness?: Harness;
  kind: "approval" | "question";
  approval?: ApprovalPrompt;
  question?: QuestionPrompt;
};

export type OrchestrationDriver = "host" | "desktop" | "offline";

export type OrchestrationInfo = {
  enabled: boolean;
  live: boolean;
  driver?: OrchestrationDriver;
  agents: AgentEntry[];
  runningCount: number;
  blockedCount: number;
  failedCount: number;
};

export type AgentParentRef = {
  sessionId: string;
  name: string;
  title?: string;
};

export type SessionDiffTotals = {
  files: number;
  additions: number;
  deletions: number;
};

export type SessionSummary = {
  id: string;
  projectId: string;
  monoId?: string;
  title: string;
  harness: Harness;
  model: string;
  /** The model as the desktop names it, e.g. "Opus 4.1" for "claude:opus". */
  modelName?: string;
  branch: string;
  /** The worktree it works in, when not the project's checkout; absent from an older desktop. */
  worktreePath?: string;
  /** Its permission mode, as the desktop's access picker sets it. */
  runtimeMode?: RuntimeMode;
  updatedAt: number;
  busy?: boolean;
  /** What it waits on the user for; absent from an older desktop. */
  waiting?: "approval" | "question";
  /** Orchestration roster and live rollup when this session is a lead. */
  orchestration?: OrchestrationInfo;
  /** Set when this session is a child agent spawned by an orchestrator lead. */
  agentOf?: AgentParentRef;
  /** Per-session diff totals for SessionCard diffstats; absent from older hosts. */
  sessionDiffTotals?: SessionDiffTotals;
};

// The desktop's UserQuestionPrompt (src/features/sessions/model/userQuestion.ts):
// what an agent asks the user, answered from the composer's question card.
export type QuestionOption = { id: string; label: string; description?: string };
export type Question = {
  id: string;
  header?: string;
  prompt: string;
  multiSelect: boolean;
  allowCustom: boolean;
  options: QuestionOption[];
};
export type QuestionPrompt = {
  requestId: number;
  title?: string;
  questions: Question[];
  /** When the agent carries on without an answer, if it would. */
  autoResolveAt?: number;
};
export type QuestionReply =
  | { kind: "answered"; answers: Record<string, string[]>; custom?: Record<string, string> }
  | { kind: "skipped" };

/** What an agent waits on the user to allow: a command to run, say. */
export type ApprovalPrompt = {
  requestId: number;
  title: string;
  detail?: string;
  /** The tool's kind, such as "shell" or "edit". */
  kind?: string;
  /** True when the backend supports remembering this approval for the session. */
  canRemember?: boolean;
};

/** Phone-local identity for one showing, even when the desktop reuses an ID. */
export type DisplayedQuestionPrompt = QuestionPrompt & { displayId: number };

export type Message = {
  id: string;
  role: "user" | "assistant";
  text: string;
};

// The desktop's MobileTurn (src/features/mobile/model/mobileTranscript.ts): a
// transcript the desktop has already grouped and folded as AgentTranscript does.
export type WorkKind = "research" | "edit" | "run" | "agent" | "other" | "think" | "note";

export type WorkStep = { id: string; label: string; failed?: boolean };

export type WorkPhase = { id: string; kind: WorkKind; title: string; steps: WorkStep[] };

/** What an opened fold holds, in order: the agent's notes between its work. */
export type FoldEntry =
  | { type: "prose"; id: string; text: string }
  | ({ type: "phase" } & WorkPhase);

export type TurnItem =
  | {
      type: "user";
      id: string;
      text: string;
      at?: number;
      reaction?: string;
      emojiOnly?: boolean;
      attachments?: number;
      compact?: boolean;
    }
  | { type: "text"; id: string; text: string; streaming?: boolean }
  | {
      type: "header";
      id: string;
      live: boolean;
      label?: string;
      waiting?: string;
      startedAt?: number;
      durationMs?: number;
      model?: string;
      harness?: Harness;
      entries: FoldEntry[];
    }
  | { type: "work"; id: string; live: boolean; phases: WorkPhase[] }
  | { type: "notice"; id: string; text: string; error?: boolean; kind?: string; detail?: string }
  /** Sessions a Mono started, as cards under the reply after the launch. */
  | { type: "sessions"; id: string; sessions: LaunchedSession[] }
  /** A Mono's suggested replies; `chosen` is the reply sent after them. */
  | { type: "choices"; id: string; options: string[]; chosen?: string }
  /** A document a Mono wrote, opened in the reader. */
  | { type: "document"; id: string; documentId: string; title: string; kind: string }
  /** An inline file diff card embedded in the transcript; absent from older hosts. */
  | {
      type: "fileDiff";
      id: string;
      file: ChangedFile;
      previewLines?: number;
    };

// The desktop's LaunchedSessionState (src/features/monos/model/monoSpawnedSessions.ts).
export type LaunchedSessionState = "working" | "input" | "draft" | "failed" | "stopped" | "done";

/** A session a Mono started, as its card in the Mono's chat. */
export type LaunchedSession = {
  id: string;
  projectId: string;
  /** The project's name, for the card's pill. */
  project: string;
  title: string;
  harness: Harness;
  state: LaunchedSessionState;
};

export type Turn = {
  id: string;
  stampAt?: number;
  items: TurnItem[];
  completedAt?: number;
  footer?: boolean;
  /** What the footer's copy button copies: the turn's replies, as on desktop. */
  copyText?: string;
  /** Token accounting for the footer's metrics button; Monos leave it out. */
  metrics?: TurnMetrics;
  /** Measured active-writing speed for this turn, in tokens per second. */
  outputRate?: number;
  durationMs?: number;
};

// The desktop's TurnMetrics (src/features/sessions/model/session.ts).
export type TurnMetrics = {
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheHitPercent?: number;
  /** Prompt cache TTL in seconds, when reported by the backend. */
  cacheTtlSeconds?: number;
  costUsd?: number;
};

/** Context window consumption for the active conversation; absent from older hosts. */
export type ContextUsage = {
  used: number;
  window?: number;
};

/** Prompt cache hit telemetry and optional TTL countdown; absent from older hosts. */
export type CacheHitInfo = {
  latestPct: number;
  sessionPct?: number;
  ttlSeconds?: number;
  expiresAt?: number;
};

export type LiveSpeedState = "writing" | "paused" | "finished";

/** Live streaming throughput telemetry for the active turn; absent from older hosts. */
export type LiveSpeedInfo = {
  rate: number;
  average?: number;
  state: LiveSpeedState;
};

/** Turn-scoped file review summary for the Composer Ledge ChangesShelf; absent from older hosts. */
export type SessionReview = {
  files: ChangedFile[];
  additions?: number;
  deletions?: number;
  canKeepAll?: boolean;
  canUndoAll?: boolean;
};

/** Desktop-owned usage recovery state; mobile only renders these capabilities. */
export type UsageLimitState = {
  token: string;
  resetsAt?: number | null;
  resumeAtReset: boolean;
  canResume: boolean;
  canAutoResume: boolean;
  resetLabel: string;
  limitation: string;
};
