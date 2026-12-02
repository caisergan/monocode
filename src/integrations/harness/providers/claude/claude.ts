import { TurnNotReadyError } from "../../core/types";
import {
  findModel,
  mergeModelSettings,
  modelsFor,
  nativeModelId,
  resolveModel,
  type AgentModel,
} from "../../../../features/sessions/model/models";
import { sameProviderAccountId } from "../../../../features/providers/model/providerAccounts";
import type {
  RuntimeMode,
  TaskListItem,
  TaskListMeta,
} from "../../../../features/sessions/model/session";
import { loadClaudeHooks } from "../../../../features/settings/model/settings";
import {
  killChild,
  resolveClaudeBinary,
  spawnChild,
  unwatchChild,
  watchChild,
  writeChild,
} from "../../core/child";
import {
  askUserQuestionAllowInput,
  asRecord,
  assistantMessageId,
  assistantTextBlocks,
  assistantThinkingBlocks,
  assistantToolUses,
  contextFromResult,
  contextFromUsageReply,
  contextUsedFromAssistant,
  turnMetricsFromResult,
  buildClaudeSpawnArgs,
  buildClaudeUserMessage,
  buildControlRequest,
  buildControlResponse,
  claudeCommandsFromRecord,
  claudeSettingsKey,
  embeddedClaudeRateLimit,
  extractAskUserQuestionTitle,
  extractExitPlanModePlan,
  agentLaunchFromToolResult,
  inputJsonDeltaFromEvent,
  isAgentTaskType,
  isClaudeReadOnlyTool,
  isClaudeUltracodeEffort,
  isReplayedTaskNotificationResult,
  isSubagentMessage,
  isTerminalAgentTaskStatus,
  isTodoTool,
  isWorkflowTaskType,
  isWorkflowToolName,
  applyClaudeTaskTool,
  isUsageLimitResult,
  mcpServersFromStatus,
  modelWindowsFromResult,
  normalizeClaudeCliEffort,
  parseBackgroundTasks,
  parseControlCancelId,
  parseControlRequest,
  parseControlResponse,
  type ClaudeControlResponse,
  parseJsonLine,
  parseTaskNotification,
  parseTaskProgress,
  parseTaskStarted,
  parseTaskUpdated,
  parseToolProgress,
  taskListFromTodos,
  previewFromTool,
  resolveClaudeApiModelId,
  runtimeModeToPermission,
  sessionIdFromMessage,
  statusTextFromSystem,
  streamDeltaFromEvent,
  stringField,
  summarizeToolRequest,
  toClaudePermissionResult,
  claudeSessionPermissions,
  claudeSessionScope,
  toolKindFromName,
  toolResultsFromUserMessage,
  toolStartFromEvent,
  toolTitle,
  tryParseJsonRecord,
  turnStatusFromResult,
  usageLimitFromAssistantError,
  usageLimitFromRateLimitEvent,
  workflowLaunchFromToolResult,
  type ClaudeAgentTaskNotification,
  type ClaudeAgentTaskProgress,
  type ClaudeCliSettings,
  type ClaudeTaskUsage,
  type ClaudeControlRequest,
  type ClaudeWorkflowAgent,
} from "./claudeProtocol";
import { noteClaudeCommands } from "./claudeCommands";
import {
  claudeSubagentTranscript,
  claudeSubagentUsage,
  mergeRequestUsage,
  readClaudeSubagentTranscript,
  requestUsage,
  takeClaudeTranscriptSteps,
  usageFromRequests,
  type ClaudeSubagentTranscript,
  type RequestUsage,
} from "./claudeSubagentTranscript";
import { MAX_AGENT_STEPS } from "../../core/apply";
import { isAgentToolName } from "../../core/preview";
import { joinStreamText, snapshotRemainder } from "../../core/streamText";
import {
  questionPromptTitle,
  questionsFromUnknown,
  type UserQuestionReply,
} from "../../../../features/sessions/model/userQuestion";
import type {
  AppMcpServerSpec,
  ApprovalReply,
  CompactContextInput,
  HarnessEvent,
  HarnessSessionInput,
  LiveMcpServer,
  SendTurnInput,
  SteerTurnInput,
} from "../../core/types";

/**
 * A PermissionRequest hook can decide before the user touches the prompt; Claude
 * then cancels the control request out from under us. That is not a rejection,
 * so it gets its own outcome instead of being folded into "deny".
 */
type ApprovalOutcome = ApprovalReply | "cancelled";

type PendingApproval = {
  requestId: string;
  input: Record<string, unknown>;
  resolve: (decision: ApprovalOutcome) => void;
};

type PendingQuestion = {
  requestId: string;
  event: Extract<HarnessEvent, { type: "question.asked" }>;
  resolve: (reply: UserQuestionReply | "cancelled") => void;
};

type InFlightTool = {
  id: string;
  name: string;
  input: Record<string, unknown>;
  partialJson: string;
  title: string;
};

type LiveAgentTask = {
  taskId: string;
  toolUseId?: string;
  description: string;
  backgrounded: boolean;
};

/**
 * A Workflow call running in the background. Claude reports it as one task;
 * each agent its script starts gets a row of its own, read from the file
 * Claude keeps for that agent.
 */
type LiveWorkflow = {
  /** The Workflow tool call. */
  callId: string;
  taskId?: string;
  /** Where each agent's transcript is written, from the Workflow result. */
  transcriptDir?: string;
  /** Rows by the agent they show: its id, or `#<index>` if it never started. */
  agents: Map<string, WorkflowAgentRow>;
  /** The row each agent call of the script is on now; a retry moves it. */
  current: Map<number, WorkflowAgentRow>;
};

type WorkflowAgentRow = {
  callId: string;
  agentId?: string;
  settled: boolean;
};

type BackgroundTask = {
  description: string;
  toolUseId?: string;
};

/** What one subagent has spent, gathered from everywhere Claude reports it. */
type SubagentTally = {
  /** The run's own transcript, once Claude has said where it is. */
  transcript?: ClaudeSubagentTranscript;
  /** The transcript has been read; until then the stream's numbers stand. */
  read: boolean;
  /** Reads that found no transcript yet, while the run had never been read. */
  misses: number;
  /**
   * The run's model, brief and steps are read from its transcript too, as last
   * passed on. Set for a workflow's agents, which say nothing on the stream.
   */
  trail?: { model?: string; brief?: string };
  /** Usage mirrored on the parent's stream, until the transcript is found. */
  streamed: Map<string, RequestUsage>;
  lastStreamed?: string;
  model?: string;
  task?: ClaudeTaskUsage;
  running: boolean;
};

type Live = {
  cwd: string;
  claudeSessionId: string;
  providerAccountId?: string;
  runtimeMode: RuntimeMode;
  planning: boolean;
  appMcpName?: string;
  settingsKey: string;
  onEvent: (event: HarnessEvent) => void;
  approvals: Map<number, PendingApproval>;
  questions: Map<number, PendingQuestion>;
  visibleQuestionId: number | null;
  nextApprovalUiId: number;
  nextControlId: number;
  toolsByIndex: Map<number, InFlightTool>;
  toolsById: Map<string, InFlightTool>;
  agentTasks: Map<string, LiveAgentTask>;
  /** Workflow calls still running, by the Workflow call. */
  workflows: Map<string, LiveWorkflow>;
  /** Tokens each subagent has spent, by the Agent call that spawned it. */
  subagents: Map<string, SubagentTally>;
  /** Reads the transcripts of subagents still at work. */
  subagentPoll: ReturnType<typeof setInterval> | null;
  /** The context window Claude last reported for each model. */
  modelWindows: Map<string, number>;
  /**
   * Every task Claude still runs for this session, by id: subagents, shells it
   * backgrounded, monitors. Each one ends in a notification that wakes Claude
   * for another turn, so the MonoCode turn stays open until they are done.
   */
  backgroundTasks: Map<string, BackgroundTask>;
  /** Rows shown for tasks still running when Claude yielded, by task id. */
  backgroundRows: Map<string, string>;
  /** A task finished after Claude yielded; its follow-up turn is on the way. */
  awaitingResume: ReturnType<typeof setTimeout> | null;
  /** Last background list sent to the UI, to skip repeats. */
  backgroundKey: string;
  /** Finished-subagent notes held until Claude picks the thread back up. */
  taskNotes: string[];
  /** TaskCreate/TaskUpdate items, keyed by Claude's task id. */
  claudeTasks: Map<string, TaskListItem>;
  turnResultSeen: boolean;
  /** True once the active turn's initial prompt has been written to stdin. */
  turnPromptSent: boolean;
  /** Latest error reported on a top-level `assistant` frame for the active turn. */
  assistantError: string | null;
  /** True when the latest `assistant` frame carried a usage/rate limit error. */
  assistantUsageLimited: boolean;
  /** Latest `rate_limit_event` refused requests; reported when the turn ends. */
  usageLimit: { resetsAt?: number } | null;
  /**
   * The window Claude last refused, kept across turns: Claude sends
   * `rate_limit_event` only when the status changes, so a later refused turn
   * says nothing but its text and this is still where its reset time lives.
   */
  refusedWindow: { resetsAt?: number } | null;
  cancelled: boolean;
  muteUpdates: boolean;
  turns: Promise<void>;
  turnDone: (() => void) | null;
  turnFailed: ((error: Error) => void) | null;
  turnEndPending: boolean;
  activeTurn: boolean;
  initDone: (() => void) | null;
  initialized: boolean;
  emittedAssistant: string;
  emittedReasoning: string;
  pendingAssistantBoundary: boolean;
  manualCompaction: boolean;
  compactionConfirmed: boolean;
  /**
   * The running turn is `/model` or `/effort`, which change the process only.
   * Holds what MonoCode had selected, to compare with what Claude applied.
   */
  settingsSwitch:
    | (Pick<SendTurnInput, "model" | "modelSettings"> & {
        command: "model" | "effort";
        argument: string;
        /** Results that end an earlier turn, before the command has run. */
        skipResults: number;
      })
    | null;
  /** The turn stays open until Claude has said what it applied. */
  settingsCheck: { requestId: string; settle: () => void } | null;
  /**
   * An unanswered `get_context_usage`. `level` drops to false once a fresher
   * reading arrives, so the late reply only fills in the window.
   */
  contextProbe: { requestId: string; level: boolean } | null;
  /** Control requests awaiting Claude's reply, by request id. */
  controlReplies: Map<string, ControlWaiter>;
};

type ControlWaiter = {
  resolve: (reply: ClaudeControlResponse) => void;
  reject: (error: Error) => void;
};

type Resume = {
  sessionId: string;
  cwd: string;
  providerAccountId?: string;
};

const INIT_TIMEOUT_MS = 8_000;
/**
 * How long a finished background task may take to wake Claude before the turn
 * is let go anyway. The follow-up turn normally starts within a second or two.
 */
const RESUME_GRACE_MS = 15_000;
/** How long a `/model` or `/effort` turn waits to hear what Claude applied. */
const SETTINGS_REPLY_MS = 3_000;

const liveByThread = new Map<string, Live>();
const resumeByThread = new Map<string, Resume>();
/**
 * Claude task lists outlive a Live: a restart that resumes the conversation
 * keeps its task ids, so later TaskUpdate calls must find earlier tasks. Task
 * ids belong to one Claude conversation, so each map records which one.
 */
const tasksByThread = new Map<
  string,
  { providerSessionId: string; tasks: Map<string, TaskListItem> }
>();
/** Task-list block key for TaskCreate/TaskUpdate items. */
const CLAUDE_TASKS_KEY = "claude-tasks";
const cancelledThreads = new Set<string>();

let resolveClaudeBinaryImpl: () => Promise<{ path: string }> =
  resolveClaudeBinary;

/** Test seam. */
export function setClaudeBinaryResolver(
  fn: () => Promise<{ path: string }>,
): void {
  resolveClaudeBinaryImpl = fn;
}

export async function sendClaudeTurn(input: SendTurnInput): Promise<void> {
  let live: Live;
  try {
    live = await ensureLive(input);
  } catch (error) {
    cancelledThreads.delete(input.sessionId);
    throw error;
  }
  if (cancelledThreads.delete(input.sessionId)) return;

  live.onEvent = input.onEvent;
  live.runtimeMode = input.runtimeMode;
  live.turns = live.turns
    .catch(() => undefined)
    .then(async () => {
      live.cancelled = false;
      live.muteUpdates = false;
      try {
        await runTurn(live, input);
      } catch (error) {
        if (live.cancelled) return;
        throw error;
      }
    });
  await live.turns;
}

export async function compactClaudeContext(
  input: CompactContextInput,
): Promise<void> {
  const settingsKey = settingsKeyFor(input);
  let live = liveByThread.get(input.sessionId);
  if (!live || live.cwd !== input.cwd || live.settingsKey !== settingsKey) {
    live = await ensureLive(input);
  }
  if (cancelledThreads.delete(input.sessionId)) return;

  live.onEvent = input.onEvent;
  live.runtimeMode = input.runtimeMode;
  live.turns = live.turns
    .catch(() => undefined)
    .then(async () => {
      live.cancelled = false;
      live.muteUpdates = false;
      live.manualCompaction = true;
      live.compactionConfirmed = false;
      try {
        await runTurn(live, {
          ...input,
          modelSettings: undefined,
          text: "/compact",
          attachments: [],
        });
        if (!live.compactionConfirmed) {
          throw new Error("Claude Code did not confirm context compaction");
        }
      } catch (error) {
        if (live.cancelled) return;
        throw error;
      } finally {
        live.manualCompaction = false;
      }
    });
  await live.turns;
}

function canSteerClaude(live: Live | undefined): live is Live {
  return (
    live != null &&
    live.activeTurn &&
    live.turnPromptSent &&
    !live.turnResultSeen &&
    !live.cancelled &&
    !live.muteUpdates &&
    !live.turnEndPending &&
    !live.settingsCheck &&
    !live.manualCompaction &&
    live.turnDone !== null
  );
}

export async function steerClaudeTurn(input: SteerTurnInput): Promise<void> {
  const live = liveByThread.get(input.sessionId);
  if (!canSteerClaude(live)) {
    throw new TurnNotReadyError("No active turn to steer");
  }

  const message = buildClaudeUserMessage({
    text: input.text,
    attachments: input.attachments,
    effort: input.modelSettings?.effort,
  });
  const content = (message.message as { content: unknown[] }).content;
  if (content.length === 0) return;

  const turnDone = live.turnDone;
  // Claude runs a command sent mid-turn once the turn it interrupted ends.
  const switching = settingsSwitchFor(input, 1);
  if (switching) live.settingsSwitch = switching;
  try {
    await writeJson(input.sessionId, message);
  } catch (error) {
    if (live.settingsSwitch === switching) live.settingsSwitch = null;
    if (
      liveByThread.get(input.sessionId) !== live ||
      !canSteerClaude(live) ||
      live.turnDone !== turnDone
    ) {
      throw new TurnNotReadyError(
        "The Claude turn ended before the follow-up arrived",
      );
    }
    throw error;
  }
  if (
    liveByThread.get(input.sessionId) !== live ||
    !canSteerClaude(live) ||
    live.turnDone !== turnDone
  ) {
    if (live.settingsSwitch === switching) live.settingsSwitch = null;
    throw new TurnNotReadyError(
      "The Claude turn ended before the follow-up arrived",
    );
  }
}

export function respondClaudeApproval(
  sessionId: string,
  requestId: number,
  decision: ApprovalReply,
): void {
  const live = liveByThread.get(sessionId);
  const pending = live?.approvals.get(requestId);
  if (!pending) return;
  pending.resolve(decision);
}

export function respondClaudeQuestion(
  sessionId: string,
  requestId: number,
  reply: UserQuestionReply,
): void {
  const live = liveByThread.get(sessionId);
  const pending = live?.questions.get(requestId);
  if (!pending) return;
  pending.resolve(reply);
}

export async function cancelClaudeTurn(sessionId: string): Promise<void> {
  const live = liveByThread.get(sessionId);
  if (!live) {
    cancelledThreads.add(sessionId);
    return;
  }
  live.cancelled = true;
  live.muteUpdates = true;
  for (const [, pending] of live.approvals) pending.resolve("deny");
  live.approvals.clear();
  for (const [, pending] of live.questions)
    pending.resolve({ kind: "skipped" });
  live.questions.clear();
  // Stop means the whole run, including what Claude left going in the
  // background. Otherwise it finishes later and wakes Claude up again.
  for (const taskId of live.backgroundTasks.keys()) {
    await writeJson(
      sessionId,
      buildControlRequest(nextControlId(live), {
        subtype: "stop_task",
        task_id: taskId,
      }),
    ).catch(() => undefined);
  }
  await writeJson(
    sessionId,
    buildControlRequest(nextControlId(live), { subtype: "interrupt" }),
  ).catch(() => undefined);
  finishActiveTurn(live, [
    { type: "message.completed" },
    { type: "reasoning.completed" },
  ]);
}

export async function stopClaudeSession(sessionId: string): Promise<void> {
  cancelledThreads.delete(sessionId);
  const live = liveByThread.get(sessionId);
  liveByThread.delete(sessionId);
  if (live) {
    live.muteUpdates = true;
    for (const [, pending] of live.approvals) pending.resolve("deny");
    live.approvals.clear();
    for (const [, pending] of live.questions)
      pending.resolve({ kind: "skipped" });
    live.questions.clear();
    live.activeTurn = false;
    live.turnPromptSent = false;
    live.assistantError = null;
    live.assistantUsageLimited = false;
    live.turnDone?.();
    live.turnDone = null;
    live.turnFailed = null;
    live.initDone?.();
    live.initDone = null;
    failControlReplies(live, "Claude Code stopped");
  }
  unwatchChild(sessionId);
  await killChild(sessionId).catch(() => undefined);
}

export async function forgetClaudeSession(sessionId: string): Promise<void> {
  resumeByThread.delete(sessionId);
  tasksByThread.delete(sessionId);
  await stopClaudeSession(sessionId);
}

export function bindClaudeSession(
  threadId: string,
  providerSessionId: string,
  cwd: string,
  providerAccountId?: string,
): void {
  const sessionId = providerSessionId.trim();
  if (!threadId || !sessionId || !cwd.trim()) return;
  resumeByThread.set(threadId, { sessionId, cwd, providerAccountId });
  // Task ids from another conversation mean nothing in this one.
  if (tasksByThread.get(threadId)?.providerSessionId !== sessionId) {
    tasksByThread.delete(threadId);
  }
}

/**
 * Seed the task map from a restored session's persisted panel. After an app
 * restart only the transcript survives, and a resumed conversation still
 * refers to its earlier task ids.
 */
export function restoreClaudeTaskLists(
  threadId: string,
  lists: TaskListMeta[],
): void {
  if (!threadId || tasksByThread.has(threadId)) return;
  // Only a list produced by the conversation bound to this thread applies.
  const providerSessionId = resumeByThread.get(threadId)?.sessionId;
  if (!providerSessionId) return;
  let items: TaskListItem[] = [];
  for (const entry of lists) {
    if (entry.key !== CLAUDE_TASKS_KEY) continue;
    if (entry.providerSessionId !== providerSessionId) continue;
    items = entry.items.filter((item) => item.id);
  }
  if (items.length === 0) return;
  tasksByThread.set(threadId, {
    providerSessionId,
    tasks: new Map(items.map((item) => [item.id!, { ...item }])),
  });
}

async function ensureLive(input: HarnessSessionInput): Promise<Live> {
  const settingsKey = settingsKeyFor(input);
  const planning = input.intent === "plan";
  const appMcpName = input.appMcp
    ? input.appMcp.name.trim() || "monocode_app"
    : undefined;
  const existing = liveByThread.get(input.sessionId);
  if (
    existing &&
    existing.cwd === input.cwd &&
    existing.settingsKey === settingsKey &&
    existing.planning === planning
  ) {
    existing.onEvent = input.onEvent;
    existing.runtimeMode = input.runtimeMode;
    existing.appMcpName = appMcpName;
    return existing;
  }
  if (existing) {
    // Model and launch-setting changes require a fresh Claude process, but
    // they must resume the same provider conversation. Only a cwd change
    // invalidates the stored session because Claude sessions are cwd-bound.
    if (existing.cwd !== input.cwd) resumeByThread.delete(input.sessionId);
    await stopClaudeSession(input.sessionId);
  }

  const resume = resumeByThread.get(input.sessionId);
  const canResume =
    resume != null &&
    resume.cwd === input.cwd &&
    sameProviderAccountId(resume.providerAccountId, input.providerAccountId);
  if (
    resume &&
    (resume.cwd !== input.cwd ||
      !sameProviderAccountId(resume.providerAccountId, input.providerAccountId))
  ) {
    resumeByThread.delete(input.sessionId);
  }
  const { path } = await resolveClaudeBinaryImpl();
  const liveRef: { current: Live | null } = { current: null };
  const claudeSessionId =
    canResume && resume ? resume.sessionId : crypto.randomUUID();
  const retained = tasksByThread.get(input.sessionId);
  const claudeTasks =
    retained?.providerSessionId === claudeSessionId
      ? retained.tasks
      : new Map<string, TaskListItem>();
  tasksByThread.set(input.sessionId, {
    providerSessionId: claudeSessionId,
    tasks: claudeTasks,
  });
  const launch = launchOptions(
    input,
    canResume ? resume?.sessionId : undefined,
    claudeSessionId,
  );

  const live: Live = {
    cwd: input.cwd,
    claudeSessionId,
    providerAccountId: input.providerAccountId,
    runtimeMode: input.runtimeMode,
    planning,
    appMcpName,
    settingsKey,
    onEvent: input.onEvent,
    approvals: new Map(),
    questions: new Map(),
    visibleQuestionId: null,
    nextApprovalUiId: 1,
    nextControlId: 1,
    toolsByIndex: new Map(),
    toolsById: new Map(),
    agentTasks: new Map(),
    workflows: new Map(),
    subagents: new Map(),
    subagentPoll: null,
    modelWindows: new Map(),
    backgroundTasks: new Map(),
    backgroundRows: new Map(),
    awaitingResume: null,
    backgroundKey: "",
    taskNotes: [],
    claudeTasks,
    turnResultSeen: false,
    turnPromptSent: false,
    assistantError: null,
    assistantUsageLimited: false,
    usageLimit: null,
    refusedWindow: null,
    cancelled: false,
    muteUpdates: false,
    turns: Promise.resolve(),
    turnDone: null,
    turnFailed: null,
    turnEndPending: false,
    activeTurn: false,
    initDone: null,
    initialized: false,
    emittedAssistant: "",
    emittedReasoning: "",
    pendingAssistantBoundary: false,
    manualCompaction: false,
    compactionConfirmed: false,
    settingsSwitch: null,
    settingsCheck: null,
    contextProbe: null,
    controlReplies: new Map(),
  };
  liveRef.current = live;

  watchChild(
    input.sessionId,
    (line) => {
      const current = liveRef.current;
      if (!current) return;
      handleLine(input.sessionId, current, line);
    },
    (code) => {
      liveByThread.delete(input.sessionId);
      const current = liveRef.current;
      if (current) stopSubagentPoll(current);
      let emittedUsageLimit = false;
      if (
        current &&
        !current.muteUpdates &&
        !current.cancelled &&
        current.activeTurn &&
        !current.turnResultSeen &&
        current.usageLimit
      ) {
        const limit = current.usageLimit;
        current.usageLimit = null;
        emittedUsageLimit = true;
        current.onEvent({ type: "usage.limited", ...limit });
      }
      if (!current?.muteUpdates) {
        (current?.onEvent ?? input.onEvent)({ type: "session.ended", code });
      }
      const exitError =
        current && !current.turnResultSeen && current.assistantError
          ? emittedUsageLimit
            ? "Claude Code reached its usage limit. Choose another available model or retry when the limit resets."
            : current.assistantError
          : "Claude Code exited";
      current?.turnFailed?.(new Error(exitError));
      if (current) failControlReplies(current, "Claude Code exited");
      current?.initDone?.();
      if (current) {
        current.activeTurn = false;
        current.turnPromptSent = false;
        current.assistantError = null;
        current.assistantUsageLimited = false;
        current.turnDone = null;
        current.turnFailed = null;
        current.initDone = null;
      }
    },
  );

  await spawnChild(
    input.sessionId,
    path,
    buildClaudeSpawnArgs(launch),
    input.cwd,
    { provider: "claude", id: input.providerAccountId ?? "default" },
    "claude",
  );

  liveByThread.set(input.sessionId, live);
  resumeByThread.set(input.sessionId, {
    sessionId: claudeSessionId,
    cwd: input.cwd,
    providerAccountId: input.providerAccountId,
  });

  try {
    await writeJson(
      input.sessionId,
      buildControlRequest(nextControlId(live), { subtype: "initialize" }),
    );
    await waitForInit(live, INIT_TIMEOUT_MS);
    live.onEvent({
      type: "session.providerBound",
      providerSessionId: live.claudeSessionId,
    });
    live.onEvent({ type: "session.started" });
    // A resumed conversation already has a reading from its last turn.
    askContextUsage(input.sessionId, live, !launch.resume);
    return live;
  } catch (error) {
    await stopClaudeSession(input.sessionId);
    throw error;
  }
}

async function runTurn(live: Live, input: SendTurnInput): Promise<void> {
  const effort = input.modelSettings?.effort;
  const message = buildClaudeUserMessage({
    text: input.text,
    attachments: input.attachments,
    effort,
  });
  const content = (message.message as { content: unknown[] }).content;
  if (content.length === 0) return;

  live.emittedAssistant = "";
  live.emittedReasoning = "";
  live.pendingAssistantBoundary = false;
  live.toolsByIndex.clear();
  live.toolsById.clear();
  live.agentTasks.clear();
  live.workflows.clear();
  live.subagents.clear();
  stopSubagentPoll(live);
  live.backgroundTasks.clear();
  live.backgroundRows.clear();
  clearAwaitingResume(live);
  live.backgroundKey = "";
  live.taskNotes = [];
  live.turnResultSeen = false;
  live.turnPromptSent = false;
  live.usageLimit = null;
  live.assistantError = null;
  live.assistantUsageLimited = false;
  live.settingsCheck?.settle();
  live.settingsSwitch = settingsSwitchFor(input, 0);

  const turnPromise = new Promise<void>((resolve, reject) => {
    live.turnDone = resolve;
    live.turnFailed = reject;
  });
  live.activeTurn = true;
  settlePendingTurn(live);

  try {
    await writeJson(input.sessionId, message);
    live.turnPromptSent = true;
    input.onAccepted?.();
    settlePendingTurn(live);
    await turnPromise;
  } catch (error) {
    if (live.cancelled) return;
    live.onEvent({
      type: "session.error",
      message: error instanceof Error ? error.message : String(error),
    });
    throw error;
  } finally {
    live.turnDone = null;
    live.turnFailed = null;
  }
}

function handleLine(sessionId: string, live: Live, line: string): void {
  const rec = parseJsonLine(line);
  if (!rec) return;

  const type = stringField(rec, "type");
  if (type === "keep_alive") return;

  const commands = claudeCommandsFromRecord(rec);
  if (commands) noteClaudeCommands(live.cwd, commands);

  const cancelId = parseControlCancelId(rec);
  if (cancelId) {
    for (const [uiId, pending] of live.approvals) {
      if (pending.requestId === cancelId) {
        pending.resolve("cancelled");
        live.approvals.delete(uiId);
      }
    }
    for (const [uiId, pending] of live.questions) {
      if (pending.requestId === cancelId) {
        pending.resolve("cancelled");
        live.questions.delete(uiId);
      }
    }
    return;
  }

  const control = parseControlRequest(rec);
  if (control) {
    const turn = live.turnDone;
    void handleControlRequest(sessionId, live, control).catch(
      (error: unknown) => {
        if (live.muteUpdates || live.turnDone !== turn) return;
        const failure =
          error instanceof Error ? error : new Error(String(error));
        if (live.turnFailed) {
          live.turnFailed(failure);
        } else {
          live.onEvent({ type: "session.error", message: failure.message });
        }
      },
    );
    return;
  }

  if (type === "control_response" && settleControlReply(live, rec)) return;

  if (live.muteUpdates) return;

  const sessionIdFromLine = sessionIdFromMessage(rec);
  if (sessionIdFromLine && sessionIdFromLine !== live.claudeSessionId) {
    live.claudeSessionId = sessionIdFromLine;
    // A different conversation starts with its own task ids.
    live.claudeTasks = new Map();
    tasksByThread.set(sessionId, {
      providerSessionId: sessionIdFromLine,
      tasks: live.claudeTasks,
    });
    resumeByThread.set(sessionId, {
      sessionId: sessionIdFromLine,
      cwd: live.cwd,
      providerAccountId: live.providerAccountId,
    });
    live.onEvent({
      type: "session.providerBound",
      providerSessionId: sessionIdFromLine,
    });
  }

  if (
    type === "system" &&
    (stringField(rec, "subtype") === "init" ||
      stringField(rec, "subtype") === "initialized")
  ) {
    markInitialized(live);
    if (stringField(rec, "subtype") === "init") noteClaudeTurnStarted(live);
  }

  if (type === "control_response") {
    markInitialized(live);
    noteAppliedSettings(sessionId, live, rec);
    noteContextUsage(live, rec);
    return;
  }

  if (live.manualCompaction && type !== "system" && type !== "result") {
    return;
  }

  if (handleAgentLifecycle(live, rec)) return;
  if (type === "tool_progress") {
    handleToolProgress(live, rec);
    return;
  }
  if (type === "stream_event") {
    if (!isSubagentMessage(rec)) noteClaudeTurnStarted(live);
    handleStreamEvent(live, rec);
    return;
  }
  if (type === "assistant") {
    if (!isSubagentMessage(rec)) noteClaudeTurnStarted(live);
    handleAssistant(live, rec);
    return;
  }
  if (type === "user") {
    handleUser(live, rec);
    return;
  }
  if (type === "result") {
    handleResult(sessionId, live, rec);
    return;
  }
  if (type === "rate_limit_event") {
    if (isSubagentMessage(rec)) return;
    live.usageLimit = usageLimitFromRateLimitEvent(rec);
    live.refusedWindow = live.usageLimit;
    return;
  }
  if (type === "conversation_reset") {
    // `/clear` answers with an empty result, so say what happened.
    live.onEvent({ type: "status", text: "Started a new conversation" });
    return;
  }
  if (type === "system") {
    const text = statusTextFromSystem(rec);
    if (text) {
      if ((stringField(rec, "subtype") ?? "").startsWith("compact")) {
        live.compactionConfirmed = true;
      }
      live.onEvent({ type: "status", text });
    }
  }
}

function handleStreamEvent(live: Live, rec: Record<string, unknown>): void {
  const subagent = isSubagentMessage(rec);
  const delta = streamDeltaFromEvent(rec);
  if (delta) {
    if (subagent) return;
    if (delta.kind === "assistant") {
      closePendingAssistantMessage(live);
      live.emittedAssistant = joinStreamText(live.emittedAssistant, delta.text);
      live.onEvent({ type: "message.delta", text: delta.text });
    } else {
      live.emittedReasoning = joinStreamText(live.emittedReasoning, delta.text);
      live.onEvent({ type: "reasoning.delta", text: delta.text });
    }
    return;
  }

  const started = toolStartFromEvent(rec);
  if (started) {
    if (subagent) {
      noteSubagentTool(live, rec, started.id, started.name, started.input);
      return;
    }
    const tool: InFlightTool = {
      id: started.id,
      name: started.name,
      input: started.input,
      partialJson: "",
      title: toolTitle(started.name, started.input),
    };
    if (started.index >= 0) live.toolsByIndex.set(started.index, tool);
    live.toolsById.set(started.id, tool);
    live.onEvent({
      type: "tool.started",
      callId: tool.id,
      title: tool.title,
      kind: toolKindFromName(tool.name),
      ...(isAgentToolName(tool.name) && stringField(tool.input, "model")
        ? { agentModel: stringField(tool.input, "model") }
        : {}),
      status: isAgentToolName(tool.name) ? "in_progress" : "pending",
      preview: previewFromTool(tool.name, tool.input),
    });
    emitTaskListIfNeeded(live, tool.name, tool.input);
    return;
  }

  const jsonDelta = inputJsonDeltaFromEvent(rec);
  if (jsonDelta) {
    if (subagent) return;
    const tool = live.toolsByIndex.get(jsonDelta.index);
    if (!tool) return;
    tool.partialJson += jsonDelta.partial;
    const parsed = tryParseJsonRecord(tool.partialJson);
    if (!parsed) return;
    tool.input = parsed;
    tool.title = toolTitle(tool.name, parsed);
    live.onEvent({
      type: "tool.updated",
      callId: tool.id,
      title: tool.title,
      kind: toolKindFromName(tool.name),
      ...(isAgentToolName(tool.name) && stringField(tool.input, "model")
        ? { agentModel: stringField(tool.input, "model") }
        : {}),
      status: "pending",
      detail: summarizeToolRequest(tool.name, parsed),
      preview: previewFromTool(tool.name, parsed),
    });
    emitTaskListIfNeeded(live, tool.name, parsed);
    return;
  }
}

function handleAssistant(live: Live, rec: Record<string, unknown>): void {
  if (isSubagentMessage(rec)) {
    noteSubagentStreamUsage(live, rec);
    noteSubagentNarration(live, rec);
    for (const use of assistantToolUses(rec)) {
      noteSubagentTool(live, rec, use.id, use.name, use.input);
    }
    return;
  }

  const assistantError = usageLimitFromAssistantError(rec);
  if (assistantError) {
    live.assistantError = assistantError.error;
    if (assistantError.usageLimit) {
      const limit =
        assistantError.usageLimit.resetsAt != null
          ? assistantError.usageLimit
          : (live.usageLimit ?? refusedWindowReset(live.refusedWindow));
      live.usageLimit = limit;
      if (limit.resetsAt != null) live.refusedWindow = limit;
      live.assistantUsageLimited = true;
    } else {
      live.assistantUsageLimited = false;
    }
  } else {
    live.assistantError = null;
    live.assistantUsageLimited = false;
  }

  const used = contextUsedFromAssistant(rec);
  if (used !== undefined) {
    if (live.contextProbe) live.contextProbe.level = false;
    live.onEvent({ type: "context", used });
  }

  const snapshot = assistantTextBlocks(rec).join("");
  if (snapshot) closePendingAssistantMessage(live);
  const extra = snapshotRemainder(live.emittedAssistant, snapshot);
  if (extra) {
    live.emittedAssistant = joinStreamText(live.emittedAssistant, extra);
    live.onEvent({ type: "message.delta", text: extra });
  }

  for (const use of assistantToolUses(rec)) {
    const streamed = live.toolsById.get(use.id);
    if (streamed) {
      // content_block_start often has an empty input. The input JSON delta may
      // never form a parseable object before the complete assistant snapshot.
      // Reconcile that snapshot instead of leaving the tool labelled "Shell".
      if (JSON.stringify(streamed.input) !== JSON.stringify(use.input)) {
        streamed.input = use.input;
        streamed.title = toolTitle(use.name, use.input);
        live.onEvent({
          type: "tool.updated",
          callId: streamed.id,
          title: streamed.title,
          kind: toolKindFromName(streamed.name),
          ...(isAgentToolName(streamed.name) && stringField(use.input, "model")
            ? { agentModel: stringField(use.input, "model") }
            : {}),
          status: isAgentToolName(streamed.name) ? "in_progress" : "pending",
          preview: previewFromTool(streamed.name, use.input),
        });
        emitTaskListIfNeeded(live, streamed.name, use.input);
      }
      if (use.name === "ExitPlanMode") {
        const plan = extractExitPlanModePlan(use.input);
        if (plan) live.onEvent({ type: "plan", text: plan });
      }
      continue;
    }
    const tool: InFlightTool = {
      id: use.id,
      name: use.name,
      input: use.input,
      partialJson: "",
      title: toolTitle(use.name, use.input),
    };
    live.toolsById.set(use.id, tool);
    live.onEvent({
      type: "tool.started",
      callId: tool.id,
      title: tool.title,
      kind: toolKindFromName(tool.name),
      ...(isAgentToolName(tool.name) && stringField(tool.input, "model")
        ? { agentModel: stringField(tool.input, "model") }
        : {}),
      status: isAgentToolName(tool.name) ? "in_progress" : "pending",
      preview: previewFromTool(tool.name, tool.input),
    });
    if (use.name === "ExitPlanMode") {
      const plan = extractExitPlanModePlan(use.input);
      if (plan) live.onEvent({ type: "plan", text: plan });
    }
    emitTaskListIfNeeded(live, tool.name, tool.input);
  }
  for (const use of assistantToolUses(rec)) {
    if (!isAgentToolName(use.name)) continue;
    const prompt = stringField(use.input, "prompt");
    const agentType = stringField(use.input, "subagent_type");
    if (prompt || agentType) {
      live.onEvent({
        type: "agent.run",
        callId: use.id,
        ...(prompt ? { prompt } : {}),
        ...(agentType ? { agentType } : {}),
      });
    }
  }

  // Each assistant record is one Claude message. Wait until the next message
  // begins to close its UI block, so a backgrounded turn stays visibly live.
  live.pendingAssistantBoundary = !!(snapshot || live.emittedAssistant);
  live.emittedAssistant = "";
  live.emittedReasoning = "";
}

function settingsSwitchFor(
  input: Pick<SendTurnInput, "text" | "model" | "modelSettings">,
  skipResults: number,
): Live["settingsSwitch"] {
  // Without an argument these only print the current value.
  const switched = /^\s*\/(model|effort)\s+(\S+)/.exec(input.text);
  if (!switched) return null;
  return {
    command: switched[1] as "model" | "effort",
    argument: switched[2]!.toLowerCase(),
    model: input.model,
    modelSettings: input.modelSettings,
    skipResults,
  };
}

/**
 * `/model` and `/effort` change the running process only. Ask Claude what it
 * applied, so MonoCode's selector follows and the next launch keeps it.
 */
function askAppliedSettings(sessionId: string, live: Live): void {
  const requestId = nextControlId(live);
  const settle = () => {
    if (live.settingsCheck?.requestId !== requestId) return;
    clearTimeout(timer);
    live.settingsCheck = null;
    live.settingsSwitch = null;
    maybeFinishTurn(live);
  };
  // An older Claude Code may not answer; the turn must still end.
  const timer = setTimeout(settle, SETTINGS_REPLY_MS);
  live.settingsCheck = { requestId, settle };
  void writeJson(
    sessionId,
    buildControlRequest(requestId, { subtype: "get_settings" }),
  ).catch(settle);
}

function noteAppliedSettings(
  sessionId: string,
  live: Live,
  rec: Record<string, unknown>,
): void {
  const check = live.settingsCheck;
  const reply = parseControlResponse(rec);
  if (!check || reply?.requestId !== check.requestId) return;
  const selected = live.settingsSwitch;
  const applied = asRecord(reply.payload?.applied);
  if (selected && applied) {
    const change =
      selected.command === "model"
        ? modelChange(selected, applied)
        : effortChange(selected, applied);
    if (change) live.onEvent({ type: "session.configChanged", ...change });
    // The process keeps running on the new model, so no restart will re-ask.
    if (change && selected.command === "model") {
      askContextUsage(sessionId, live, false);
    }
  }
  check.settle();
}

/**
 * Ask Claude for the context window, which it otherwise only reports when a
 * turn ends. `level` also takes its token count, which is only right before
 * the turn's own readings start arriving. An older Claude Code may refuse or
 * not answer; the gauge then just waits for the turn `result` as before.
 */
function askContextUsage(sessionId: string, live: Live, level: boolean): void {
  const requestId = nextControlId(live);
  live.contextProbe = { requestId, level };
  void writeJson(
    sessionId,
    buildControlRequest(requestId, {
      subtype: "get_context_usage",
      detail: "summary",
    }),
  ).catch(() => {
    if (live.contextProbe?.requestId === requestId) live.contextProbe = null;
  });
}

function noteContextUsage(live: Live, rec: Record<string, unknown>): void {
  const probe = live.contextProbe;
  const reply = parseControlResponse(rec);
  if (!probe || reply?.requestId !== probe.requestId) return;
  live.contextProbe = null;
  const context = reply.ok ? contextFromUsageReply(reply.payload) : undefined;
  if (!context) return;
  live.onEvent({
    type: "context",
    window: context.window,
    ...(probe.level && context.used ? { used: context.used } : {}),
  });
}

/**
 * Claude reports the concrete model: an alias the picker lists (`opus`) is
 * matched by what it resolves to, and some ids carry a date
 * (`claude-haiku-4-5-20251001`).
 */
function runsClaudeModel(model: AgentModel, reported: string): boolean {
  const nativeId = nativeModelId(model);
  return [model.resolvedId, nativeId].some(
    (id) =>
      !!id &&
      (reported === id ||
        (reported.startsWith(`${id}-`) &&
          /^\d{8}$/.test(reported.slice(id.length + 1)))),
  );
}

function modelChange(
  selected: Pick<SendTurnInput, "model" | "modelSettings">,
  applied: Record<string, unknown>,
): { model: string; modelSettings: Record<string, string> } | null {
  const reported = stringField(applied, "model");
  if (!reported) return null;
  const wide = reported.endsWith("[1m]");
  const id = wide ? reported.slice(0, -"[1m]".length) : reported;
  const current = findModel(selected.model) ?? {
    id: selected.model,
    harness: "claude",
    name: selected.model,
  };
  if (runsClaudeModel(current, id)) return null;
  const model = modelsFor("claude").find((item) => runsClaudeModel(item, id));
  if (!model) return null;
  const modelSettings = mergeModelSettings(model, selected.modelSettings);
  if (wide) {
    modelSettings.context = "1m";
  } else if (selected.modelSettings?.context && !modelSettings.context) {
    // Settings are merged, never dropped: a wide window left over from the
    // old model has to be overwritten or the next launch would ask for it.
    modelSettings.context = "200k";
  }
  return { model: model.id, modelSettings };
}

function effortChange(
  selected: Pick<SendTurnInput, "model" | "modelSettings"> & {
    argument: string;
  },
  applied: Record<string, unknown>,
): { modelSettings: Record<string, string> } | null {
  const level = stringField(applied, "effort");
  // A refused level leaves Claude where it was, which need not be where
  // MonoCode's selector is (Ultrathink launches at Claude's default).
  const took =
    selected.argument === level ||
    selected.argument === "auto" ||
    selected.argument === "ultracode";
  if (!took) return null;
  const effort = applied.ultracode === true ? "ultracode" : level;
  if (!effort || effort === selected.modelSettings?.effort) return null;
  // Only a level the picker offers for this model can be shown as selected.
  const offered = resolveModel("claude", selected.model).settings?.find(
    (setting) => setting.id === "effort",
  );
  if (!offered?.options.some((option) => option.value === effort)) return null;
  return { modelSettings: { effort } };
}

function closePendingAssistantMessage(live: Live): void {
  if (!live.pendingAssistantBoundary) return;
  live.pendingAssistantBoundary = false;
  live.onEvent({ type: "message.completed" });
}

function handleUser(live: Live, rec: Record<string, unknown>): void {
  if (isSubagentMessage(rec)) {
    noteSubagentResults(live, rec);
    return;
  }
  const results = toolResultsFromUserMessage(rec);
  // The structured result describes the message's one call; with several in
  // a message there is no telling which it belongs to.
  const launch =
    results.length === 1 ? agentLaunchFromToolResult(rec) : undefined;
  for (const result of results) {
    const tool = live.toolsById.get(result.toolUseId);
    if (!tool) continue;
    if (launch && isAgentToolName(tool.name)) {
      if (launch.agentId) {
        live.onEvent({
          type: "agent.run",
          callId: tool.id,
          taskId: launch.agentId,
          ...(launch.prompt ? { prompt: launch.prompt } : {}),
        });
      }
      if (launch.outputFile) {
        watchSubagentTranscript(live, tool.id, launch.outputFile);
      }
    }
    if (results.length === 1 && isWorkflowToolName(tool.name)) {
      const launched = workflowLaunchFromToolResult(rec);
      if (launched) noteWorkflowLaunch(live, tool.id, launched);
    }
    if (isAgentToolName(tool.name) && isBackgroundedAgentTool(live, tool.id)) {
      continue;
    }
    live.onEvent({
      type: "tool.updated",
      callId: tool.id,
      title: tool.title,
      kind: toolKindFromName(tool.name),
      status: result.isError ? "failed" : "completed",
      detail: result.text || undefined,
      preview: previewFromTool(tool.name, tool.input, result.text),
    });
    if (
      !result.isError &&
      applyClaudeTaskTool(live.claudeTasks, tool.name, tool.input, result.text)
    ) {
      live.onEvent({
        type: "tasks.updated",
        key: CLAUDE_TASKS_KEY,
        // The map is the source of truth, so a TaskUpdate subject is a rename.
        authoritative: true,
        providerSessionId: live.claudeSessionId,
        items: [...live.claudeTasks.values()],
      });
    }
    // What a subagent hands back is the last thing it said, so it closes out
    // that agent's own trail rather than sitting on the parent row as detail.
    if (isAgentToolName(tool.name) && result.text.trim() && !result.isError) {
      live.onEvent({
        type: "agent.step",
        callId: tool.id,
        stepId: `${tool.id}:report`,
        kind: "message",
        text: result.text,
      });
    }
    if (isAgentToolName(tool.name)) settleInlineAgentTask(live, tool.id);
  }
}

/**
 * A subagent that was never backgrounded reports back on the parent's own tool
 * result, and Claude sends no task record for one that ended inline. Without
 * this its task would keep the turn open for good: the reply reads as finished
 * while the composer and the plan's Build button stay disabled until a restart.
 */
function settleInlineAgentTask(live: Live, toolUseId: string): void {
  let settled = false;
  for (const [taskId, task] of [...live.agentTasks]) {
    if (task.toolUseId !== toolUseId || task.backgrounded) continue;
    live.agentTasks.delete(taskId);
    live.backgroundTasks.delete(taskId);
    finishSubagentTally(live, toolUseId);
    settled = true;
  }
  if (!settled) return;
  maybeFinishTurn(live);
  syncBackgroundWait(live);
}

/** A reset already behind us belongs to an earlier window; look it up again. */
function refusedWindowReset(
  window: { resetsAt?: number } | null,
): { resetsAt?: number } {
  return window?.resetsAt != null && window.resetsAt > Date.now()
    ? { resetsAt: window.resetsAt }
    : {};
}

function handleResult(
  sessionId: string,
  live: Live,
  rec: Record<string, unknown>,
): void {
  if (isSubagentMessage(rec)) return;
  if (isReplayedTaskNotificationResult(rec)) {
    // A limit reported for the replay must not carry over to the real turn.
    live.usageLimit = null;
    return;
  }
  // A /compact result reports the summarizer call's usage, not the rebuilt
  // conversation level, so ask Claude for the rebuilt one instead.
  if (!live.manualCompaction) {
    const context = contextFromResult(rec);
    if (context) {
      if (live.contextProbe) live.contextProbe.level = false;
      live.onEvent({ type: "context", ...context });
    }
  } else if (live.compactionConfirmed) {
    askContextUsage(sessionId, live, true);
  }
  const metrics = turnMetricsFromResult(rec);
  if (metrics) live.onEvent({ type: "turn.metrics", ...metrics });
  noteModelWindows(live, rec);

  const result = turnStatusFromResult(rec);
  if (result.status === "failed" && result.error && !live.cancelled) {
    live.onEvent({ type: "session.error", message: result.error });
  }
  // A refused window can still fall back to another model, so only a turn
  // that ended in error was stopped by it.
  const turnErrored =
    rec.is_error === true ||
    result.status === "failed" ||
    live.assistantUsageLimited;
  const embeddedLimit = embeddedClaudeRateLimit(rec);
  const usageLimit =
    embeddedLimit ??
    live.usageLimit ??
    (isUsageLimitResult(rec) ? refusedWindowReset(live.refusedWindow) : null);
  live.usageLimit = null;
  live.assistantError = null;
  live.assistantUsageLimited = false;
  if (usageLimit && turnErrored && !live.cancelled) {
    if (usageLimit.resetsAt != null) live.refusedWindow = usageLimit;
    live.onEvent({ type: "usage.limited", ...usageLimit });
  }
  live.turnResultSeen = true;
  const switching = live.settingsSwitch;
  if (switching && switching.skipResults > 0) {
    switching.skipResults -= 1;
  } else if (switching && !turnErrored && !live.cancelled) {
    askAppliedSettings(sessionId, live);
  } else {
    live.settingsSwitch = null;
  }
  maybeFinishTurn(live);
  showBackgroundRows(live);
  syncBackgroundWait(live);
}

async function handleControlRequest(
  sessionId: string,
  live: Live,
  control: ClaudeControlRequest,
): Promise<void> {
  if (control.subtype !== "can_use_tool" && control.subtype !== "permission") {
    await writeJson(sessionId, buildControlResponse(control.requestId, {}));
    return;
  }

  const toolName = control.toolName ?? "tool";
  const input = control.input ?? {};

  if (live.cancelled || live.muteUpdates) {
    await writeJson(
      sessionId,
      buildControlResponse(
        control.requestId,
        toClaudePermissionResult("deny", input),
      ),
    ).catch(() => undefined);
    return;
  }

  if (toolName === "AskUserQuestion") {
    const questions = questionsFromUnknown(input);
    const uiId = live.nextApprovalUiId++;
    const pending = waitQuestion(live, uiId, control.requestId, {
      type: "question.asked",
      requestId: uiId,
      title:
        questionPromptTitle(questions) || extractAskUserQuestionTitle(input),
      questions,
      callId: control.toolUseId,
    });
    showNextQuestion(live);
    const outcome = await pending;
    const decision =
      outcome === "cancelled"
        ? "cancelled"
        : outcome.kind === "answered"
          ? "answered"
          : "skipped";
    live.onEvent({ type: "question.resolved", requestId: uiId, decision });
    showNextQuestion(live);
    if (outcome === "cancelled") return;
    const response =
      outcome.kind === "answered"
        ? {
            behavior: "allow",
            updatedInput: askUserQuestionAllowInput(input, outcome),
          }
        : {
            behavior: "deny",
            message: "User cancelled tool execution.",
          };
    await writeJson(
      sessionId,
      buildControlResponse(control.requestId, response),
    );
    return;
  }

  if (toolName === "ExitPlanMode") {
    const plan = extractExitPlanModePlan(input);
    if (plan) live.onEvent({ type: "plan", text: plan });
    await writeJson(
      sessionId,
      buildControlResponse(control.requestId, {
        behavior: "deny",
        message:
          "The client captured your proposed plan. Stop here and wait for the user's feedback or implementation request in a later turn.",
      }),
    );
    return;
  }

  applyKnownToolInput(live, toolName, input, control.toolUseId);

  if (live.runtimeMode === "read-only") {
    const decision = isClaudeReadOnlyTool(toolName, input, live.appMcpName)
      ? "allow"
      : "deny";
    await writeJson(
      sessionId,
      buildControlResponse(
        control.requestId,
        toClaudePermissionResult(decision, input),
      ),
    );
    return;
  }

  if (live.planning) {
    const kind = toolKindFromName(toolName);
    const decision =
      kind === "read" ||
      kind === "search" ||
      isClaudeReadOnlyTool(toolName, input, live.appMcpName)
        ? "allow"
        : "deny";
    await writeJson(
      sessionId,
      buildControlResponse(
        control.requestId,
        toClaudePermissionResult(decision, input),
      ),
    );
    return;
  }

  const appMcpPrefix = live.appMcpName
    ? `mcp__${live.appMcpName.trim().toLowerCase()}__`
    : "";
  const isReadOnlyAppMcp =
    Boolean(appMcpPrefix) &&
    toolName.trim().toLowerCase().startsWith(appMcpPrefix) &&
    isClaudeReadOnlyTool(toolName, input, live.appMcpName);
  if (live.runtimeMode === "full-access" || isReadOnlyAppMcp) {
    await writeJson(
      sessionId,
      buildControlResponse(
        control.requestId,
        toClaudePermissionResult("allow", input),
      ),
    );
    return;
  }

  const uiId = live.nextApprovalUiId++;
  const pending = waitApproval(live, uiId, control.requestId, input);
  // Claude can remember only what it suggested; without a suggestion a
  // session decision is a plain allow.
  const sessionPermissions = claudeSessionPermissions(
    control.permissionSuggestions,
  );
  const remembers = sessionPermissions
    ? claudeSessionScope(sessionPermissions)
    : [];
  live.onEvent({
    type: "approval.requested",
    requestId: uiId,
    title: toolTitle(toolName, input),
    kind: toolKindFromName(toolName),
    callId: control.toolUseId,
    preview: previewFromTool(toolName, input),
    ...(sessionPermissions && remembers.length > 0
      ? {
          canRemember: true,
          remembers,
        }
      : {}),
  });
  const decision = await pending;
  live.onEvent({
    type: "approval.resolved",
    requestId: uiId,
    decision: decision === "session" ? "allow" : decision,
  });
  if (decision === "cancelled") return;
  await writeJson(
    sessionId,
    buildControlResponse(
      control.requestId,
      toClaudePermissionResult(decision, input, sessionPermissions),
    ),
  );
}

function applyKnownToolInput(
  live: Live,
  toolName: string,
  input: Record<string, unknown>,
  callId?: string,
): void {
  if (!callId || Object.keys(input).length === 0) return;
  const existing = live.toolsById.get(callId);
  if (existing) {
    existing.input = input;
    existing.title = toolTitle(toolName, input);
  }
  live.onEvent({
    type: "tool.updated",
    callId,
    title: toolTitle(toolName, input),
    kind: toolKindFromName(toolName),
    status: "pending",
    preview: previewFromTool(toolName, input),
  });
}

function waitApproval(
  live: Live,
  uiId: number,
  requestId: string,
  input: Record<string, unknown>,
): Promise<ApprovalOutcome> {
  return new Promise<ApprovalOutcome>((resolve) => {
    live.approvals.set(uiId, { requestId, input, resolve });
  }).finally(() => {
    live.approvals.delete(uiId);
  });
}

function waitQuestion(
  live: Live,
  uiId: number,
  requestId: string,
  event: Extract<HarnessEvent, { type: "question.asked" }>,
): Promise<UserQuestionReply | "cancelled"> {
  return new Promise<UserQuestionReply | "cancelled">((resolve) => {
    live.questions.set(uiId, { requestId, event, resolve });
  }).finally(() => {
    live.questions.delete(uiId);
  });
}

function showNextQuestion(live: Live): void {
  if (live.muteUpdates || live.cancelled) return;
  if (
    live.visibleQuestionId !== null &&
    live.questions.has(live.visibleQuestionId)
  )
    return;
  const next = live.questions.entries().next().value;
  live.visibleQuestionId = next?.[0] ?? null;
  if (next) live.onEvent(next[1].event);
}

function emitTaskListIfNeeded(
  live: Live,
  toolName: string,
  input: Record<string, unknown>,
): void {
  if (!isTodoTool(toolName)) return;
  const items = taskListFromTodos(input);
  if (items) live.onEvent({ type: "tasks.updated", items });
}

function handleAgentLifecycle(
  live: Live,
  rec: Record<string, unknown>,
): boolean {
  const started = parseTaskStarted(rec);
  if (started) {
    if (started.ambient) return true;
    live.backgroundTasks.set(started.taskId, {
      description: started.description,
      toolUseId: started.toolUseId,
    });
    syncBackgroundWait(live);
    if (isWorkflowTaskType(started.taskType)) {
      if (started.toolUseId) {
        liveWorkflow(live, started.toolUseId).taskId = started.taskId;
      }
      return true;
    }
    if (!isAgentTaskType(started.taskType)) return true;
    live.agentTasks.set(started.taskId, {
      taskId: started.taskId,
      toolUseId: started.toolUseId,
      description: started.description,
      backgrounded: started.backgrounded,
    });
    upsertAgentTool(
      live,
      started.toolUseId,
      started.description,
      "in_progress",
    );
    if (started.toolUseId) {
      subagentTally(live, started.toolUseId).running = true;
      live.onEvent({
        type: "agent.run",
        callId: started.toolUseId,
        taskId: started.taskId,
        startedAt: Date.now(),
        ...(started.prompt ? { prompt: started.prompt } : {}),
        ...(started.subagentType ? { agentType: started.subagentType } : {}),
      });
    }
    return true;
  }

  const progress = parseTaskProgress(rec);
  if (progress) {
    // A workflow's progress is named after whichever agent moved last; it
    // must not rename the Workflow row into that agent.
    const workflow = workflowForProgress(live, progress);
    if (workflow) {
      noteWorkflowProgress(live, workflow, progress);
      return true;
    }
    const task = live.agentTasks.get(progress.taskId);
    const title = progress.description || task?.description || "Subagent";
    const detail =
      progress.summary ||
      progress.lastToolName ||
      (progress.subagentType
        ? `${progress.subagentType.replace(/[_-]+/g, " ")} subagent`
        : undefined);
    upsertAgentTool(
      live,
      progress.toolUseId ?? task?.toolUseId,
      title,
      "in_progress",
      detail,
    );
    const callId = progress.toolUseId ?? task?.toolUseId;
    if (callId && progress.usage) {
      subagentTally(live, callId).task = progress.usage;
      emitSubagentUsage(live, callId);
    }
    return true;
  }

  const updated = parseTaskUpdated(rec);
  if (updated) {
    const task = live.agentTasks.get(updated.taskId);
    if (task && updated.backgrounded !== undefined) {
      task.backgrounded = updated.backgrounded;
    }
    if (task && updated.description) task.description = updated.description;
    const background = live.backgroundTasks.get(updated.taskId);
    if (background && updated.description) {
      background.description = updated.description;
    }
    if (isTerminalAgentTaskStatus(updated.status)) {
      settleBackgroundRow(
        live,
        updated.taskId,
        updated.status ?? "completed",
        updated.error,
      );
      const workflow = findWorkflow(live, updated.taskId);
      if (workflow) settleWorkflow(live, workflow, updated.status);
      finishBackgroundTask(live, updated.taskId);
      completeAgentTask(
        live,
        updated.taskId,
        updated.status === "completed" ? "completed" : "failed",
        updated.error,
      );
    }
    return true;
  }

  const notice = parseTaskNotification(rec);
  if (notice) {
    const noticeCall =
      notice.toolUseId ?? live.agentTasks.get(notice.taskId)?.toolUseId;
    // A workflow's output file is its result, not a transcript to read.
    if (
      !notice.ambient &&
      !isWorkflowCall(live, noticeCall) &&
      noticeCall &&
      live.subagents.has(noticeCall)
    ) {
      const tally = subagentTally(live, noticeCall);
      if (notice.usage) tally.task = notice.usage;
      if (notice.outputFile) {
        watchSubagentTranscript(live, noticeCall, notice.outputFile);
      }
    }
    if (!notice.ambient) {
      noteTaskNotification(live, notice);
      const ended = findWorkflow(live, notice.taskId, notice.toolUseId);
      if (ended) settleWorkflow(live, ended, notice.status);
      finishBackgroundTask(live, notice.taskId);
      completeAgentTask(
        live,
        notice.taskId,
        notice.status === "completed" ? "completed" : "failed",
        notice.summary || undefined,
      );
    }
    return true;
  }

  const allTasks = parseBackgroundTasks(rec);
  if (!allTasks) return false;
  const next = new Set(allTasks.map((task) => task.taskId));
  for (const id of [...live.backgroundTasks.keys()]) {
    if (next.has(id)) continue;
    settleBackgroundRow(live, id, "completed");
    // Gone without a word: whatever of its work hadn't ended was cut short.
    const workflow = findWorkflow(live, id);
    if (workflow) settleWorkflow(live, workflow, "stopped");
    finishBackgroundTask(live, id);
  }
  for (const row of allTasks) {
    if (!live.backgroundTasks.has(row.taskId)) {
      live.backgroundTasks.set(row.taskId, { description: row.description });
    }
  }
  const liveTasks = allTasks.filter((task) => isAgentTaskType(task.taskType));
  for (const id of [...live.agentTasks.keys()]) {
    if (!next.has(id)) completeAgentTask(live, id, "completed");
  }
  for (const row of liveTasks) {
    if (live.agentTasks.has(row.taskId)) continue;
    // The list carries no tool_use_id and often lands before task_started, so
    // find the Agent call that spawned it rather than opening a second row.
    const toolUseId = unclaimedAgentCall(live, row.description);
    live.agentTasks.set(row.taskId, {
      taskId: row.taskId,
      toolUseId,
      description: row.description,
      backgrounded: true,
    });
    upsertAgentTool(live, toolUseId, row.description, "in_progress");
    // The task id is what stops the run, so the row can offer to.
    if (toolUseId) {
      live.onEvent({
        type: "agent.run",
        callId: toolUseId,
        taskId: row.taskId,
      });
    }
  }
  maybeFinishTurn(live);
  syncBackgroundWait(live);
  return true;
}

function handleToolProgress(live: Live, rec: Record<string, unknown>): void {
  const progress = parseToolProgress(rec);
  if (!progress) return;
  const tool =
    live.toolsById.get(progress.toolUseId) ??
    (progress.parentToolUseId
      ? live.toolsById.get(progress.parentToolUseId)
      : undefined);
  if (!tool || !isAgentToolName(tool.name)) return;
  live.onEvent({
    type: "tool.updated",
    callId: tool.id,
    title: tool.title,
    kind: "agent",
    status: "in_progress",
  });
  // Progress names the call in flight. That is a step in the run, not the
  // result of it, so it goes to the panel rather than onto the Agent row.
  // Progress named after the Agent tool itself (an API retry notice) is
  // about the whole run, not a step in it, and would show as a stray
  // "Subagent" row.
  if (progress.toolName && !isAgentToolName(progress.toolName)) {
    live.onEvent({
      type: "agent.step",
      callId: tool.id,
      stepId: progress.toolUseId,
      kind: "tool",
      text: progress.toolName,
      status: "in_progress",
      ...(progress.subagentType ? { agentType: progress.subagentType } : {}),
    });
  }
}

/**
 * The Agent call a subagent message belongs to, or nothing when the message
 * came from somewhere the parent transcript has no row for.
 */
function subagentParent(
  live: Live,
  rec: Record<string, unknown>,
): InFlightTool | undefined {
  const parentId = stringField(rec, "parent_tool_use_id");
  if (!parentId) return undefined;
  const parent = live.toolsById.get(parentId);
  if (!parent || !isAgentToolName(parent.name)) return undefined;
  return parent;
}

/**
 * A call a subagent made, mirrored onto the Agent row that spawned it. The
 * parent keeps its own "still running" status; the step is what the panel
 * under that row reads back.
 */
function noteSubagentTool(
  live: Live,
  rec: Record<string, unknown>,
  id: string,
  name: string,
  input: Record<string, unknown>,
): void {
  const parent = subagentParent(live, rec);
  if (!parent) return;
  const title = toolTitle(name, input);
  // No detail: the Agent row's detail is the report the run hands back, and
  // writing the call of the moment there would leave whatever the subagent
  // happened to do last standing in as its result.
  live.onEvent({
    type: "tool.updated",
    callId: parent.id,
    title: parent.title,
    kind: "agent",
    status: "in_progress",
  });
  if (!id) return;
  const preview = previewFromTool(name, input);
  live.onEvent({
    type: "agent.step",
    callId: parent.id,
    stepId: id,
    kind: "tool",
    text: title,
    toolKind: toolKindFromName(name),
    status: "in_progress",
    ...(preview ? { preview } : {}),
  });
}

/**
 * What a subagent said and thought on its way through the work. Its prose
 * never joins the parent transcript — that would read as the main agent
 * talking — but it is the most legible thing in the panel for its own row.
 */
function noteSubagentNarration(live: Live, rec: Record<string, unknown>): void {
  const parent = subagentParent(live, rec);
  if (!parent) return;
  const model = stringField(asRecord(rec.message), "model");
  if (model)
    live.onEvent({
      type: "tool.updated",
      callId: parent.id,
      kind: "agent",
      agentModel: model,
    });
  const messageId = assistantMessageId(rec) ?? crypto.randomUUID();
  const thinking = assistantThinkingBlocks(rec).join("").trim();
  if (thinking) {
    live.onEvent({
      type: "agent.step",
      callId: parent.id,
      stepId: `${messageId}:thinking`,
      kind: "reasoning",
      text: thinking,
    });
  }
  const text = assistantTextBlocks(rec).join("").trim();
  if (text) {
    live.onEvent({
      type: "agent.step",
      callId: parent.id,
      stepId: `${messageId}:text`,
      kind: "message",
      text,
    });
  }
}

/** Settles the subagent's own tool rows once their results come back. */
function noteSubagentResults(live: Live, rec: Record<string, unknown>): void {
  const parent = subagentParent(live, rec);
  if (!parent) return;
  for (const result of toolResultsFromUserMessage(rec)) {
    live.onEvent({
      type: "agent.step",
      callId: parent.id,
      stepId: result.toolUseId,
      kind: "tool",
      text: "",
      status: result.isError ? "failed" : "completed",
      ...(result.isError && result.text ? { detail: result.text } : {}),
    });
  }
}

function isBackgroundedAgentTool(live: Live, toolUseId: string): boolean {
  for (const task of live.agentTasks.values()) {
    if (task.toolUseId === toolUseId && task.backgrounded) return true;
  }
  return false;
}

/** The latest Agent call with this description that no task has claimed yet. */
function unclaimedAgentCall(
  live: Live,
  description: string,
): string | undefined {
  const claimed = new Set(
    [...live.agentTasks.values()].map((task) => task.toolUseId),
  );
  let match: string | undefined;
  for (const tool of live.toolsById.values()) {
    if (!isAgentToolName(tool.name) || claimed.has(tool.id)) continue;
    if (stringField(tool.input, "description") === description) match = tool.id;
  }
  return match;
}

function upsertAgentTool(
  live: Live,
  callId: string | undefined,
  title: string,
  status: string,
  detail?: string,
): void {
  const id = callId ?? `agent:${title}`;
  const existing = live.toolsById.get(id);
  if (!existing) {
    live.toolsById.set(id, {
      id,
      name: "Agent",
      input: {},
      partialJson: "",
      title,
    });
    live.onEvent({
      type: "tool.started",
      callId: id,
      title,
      kind: "agent",
      status,
    });
    if (
      status !== "in_progress" &&
      status !== "pending" &&
      status !== "running"
    ) {
      live.onEvent({
        type: "tool.updated",
        callId: id,
        title,
        kind: "agent",
        status,
        ...(detail ? { detail } : {}),
      });
    }
    return;
  }
  if (title) existing.title = title;
  live.onEvent({
    type: "tool.updated",
    callId: id,
    title: existing.title,
    kind: "agent",
    status,
    ...(detail ? { detail } : {}),
  });
}

/** A workflow Claude has said is running, by its task or its Workflow call. */
function findWorkflow(
  live: Live,
  taskId: string,
  callId?: string,
): LiveWorkflow | undefined {
  const byCall = callId ? live.workflows.get(callId) : undefined;
  if (byCall) return byCall;
  for (const workflow of live.workflows.values()) {
    if (workflow.taskId === taskId) return workflow;
  }
  return undefined;
}

function isWorkflowCall(live: Live, callId: string | undefined): boolean {
  if (!callId) return false;
  if (live.workflows.has(callId)) return true;
  const tool = live.toolsById.get(callId);
  return !!tool && isWorkflowToolName(tool.name);
}

function liveWorkflow(live: Live, callId: string): LiveWorkflow {
  let workflow = live.workflows.get(callId);
  if (!workflow) {
    workflow = { callId, agents: new Map(), current: new Map() };
    live.workflows.set(callId, workflow);
  }
  return workflow;
}

/**
 * The workflow a progress event is about, if it is one. Claude only lists the
 * agents now and then, so the call it names counts too.
 */
function workflowForProgress(
  live: Live,
  progress: ClaudeAgentTaskProgress,
): LiveWorkflow | undefined {
  const known = findWorkflow(live, progress.taskId, progress.toolUseId);
  if (known) return known;
  if (!progress.workflowAgents && !isWorkflowCall(live, progress.toolUseId)) {
    return undefined;
  }
  const callId = progress.toolUseId ?? `workflow:${progress.taskId}`;
  return liveWorkflow(live, callId);
}

function noteWorkflowLaunch(
  live: Live,
  callId: string,
  launch: { taskId?: string; transcriptDir?: string },
): void {
  const workflow = liveWorkflow(live, callId);
  if (launch.taskId) workflow.taskId = launch.taskId;
  if (!launch.transcriptDir || workflow.transcriptDir) return;
  workflow.transcriptDir = launch.transcriptDir;
  // Agents listed before the result named their folder are read from now on.
  for (const agent of workflow.agents.values()) {
    watchWorkflowAgent(live, workflow, agent);
  }
}

function noteWorkflowProgress(
  live: Live,
  workflow: LiveWorkflow,
  progress: ClaudeAgentTaskProgress,
): void {
  workflow.taskId ??= progress.taskId;
  for (const entry of progress.workflowAgents ?? []) {
    noteWorkflowAgent(live, workflow, entry);
  }
}

function noteWorkflowAgent(
  live: Live,
  workflow: LiveWorkflow,
  entry: ClaudeWorkflowAgent,
): void {
  const key = entry.agentId ?? `#${entry.index}`;
  let agent = workflow.agents.get(key);
  if (!agent) {
    // Queued agents have no id yet; one gets a row once it starts, or fails.
    if (!entry.agentId && entry.state !== "error") return;
    // Another attempt at the same call: the one before it is over.
    const before = workflow.current.get(entry.index);
    if (before) settleWorkflowAgent(live, before, "failed");
    agent = openWorkflowAgent(live, workflow, key, entry);
  }
  workflow.current.set(entry.index, agent);
  noteWorkflowAgentCounts(live, agent, entry);
  if (entry.state === "done") {
    settleWorkflowAgent(live, agent, "completed", entry.resultPreview);
  } else if (entry.state === "error") {
    settleWorkflowAgent(
      live,
      agent,
      entry.skipped ? "stopped" : "failed",
      entry.error,
    );
  }
}

function openWorkflowAgent(
  live: Live,
  workflow: LiveWorkflow,
  key: string,
  entry: ClaudeWorkflowAgent,
): WorkflowAgentRow {
  const agent: WorkflowAgentRow = {
    callId: `${workflow.callId}:${key}`,
    ...(entry.agentId ? { agentId: entry.agentId } : {}),
    settled: false,
  };
  workflow.agents.set(key, agent);
  // Named the way Claude names it, after the script's phase and label.
  const title = entry.phase ? `${entry.phase}: ${entry.label}` : entry.label;
  live.onEvent({
    type: "tool.started",
    callId: agent.callId,
    title,
    kind: "agent",
    status: "in_progress",
  });
  live.onEvent({
    type: "agent.run",
    callId: agent.callId,
    startedAt: entry.startedAt ?? Date.now(),
    agentType: entry.agentType ?? "workflow",
    ...(entry.promptPreview ? { prompt: entry.promptPreview } : {}),
  });
  subagentTally(live, agent.callId).trail = {};
  watchWorkflowAgent(live, workflow, agent);
  return agent;
}

function watchWorkflowAgent(
  live: Live,
  workflow: LiveWorkflow,
  agent: WorkflowAgentRow,
): void {
  const dir = workflow.transcriptDir;
  if (!dir || !agent.agentId) return;
  const separator = dir.includes("/") ? "/" : "\\";
  watchSubagentTranscript(
    live,
    agent.callId,
    `${dir.replace(/[\\/]+$/, "")}${separator}agent-${agent.agentId}.jsonl`,
    { trail: true },
  );
}

/**
 * The calls and time the workflow counted for one agent. Its tokens come from
 * its transcript: the workflow's count is a running sum, not a context size.
 */
function noteWorkflowAgentCounts(
  live: Live,
  agent: WorkflowAgentRow,
  entry: ClaudeWorkflowAgent,
): void {
  if (entry.toolCalls === undefined && entry.durationMs === undefined) return;
  const tally = subagentTally(live, agent.callId);
  if (
    tally.task?.toolUses === entry.toolCalls &&
    tally.task?.durationMs === entry.durationMs
  ) {
    return;
  }
  tally.task = {
    ...(entry.toolCalls !== undefined ? { toolUses: entry.toolCalls } : {}),
    ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
  };
  emitSubagentUsage(live, agent.callId);
}

function settleWorkflowAgent(
  live: Live,
  agent: WorkflowAgentRow,
  outcome: "completed" | "failed" | "stopped",
  detail?: string,
): void {
  if (agent.settled) return;
  agent.settled = true;
  if (outcome === "stopped") {
    live.onEvent({ type: "agent.run", callId: agent.callId, stopped: true });
  }
  live.onEvent({
    type: "tool.updated",
    callId: agent.callId,
    kind: "agent",
    status: outcome === "completed" ? "completed" : "failed",
    ...(detail ? { detail } : {}),
  });
  finishSubagentTally(live, agent.callId);
}

/** The workflow ended: its agents that never said so end with it. */
function settleWorkflow(
  live: Live,
  workflow: LiveWorkflow,
  status: string | undefined,
): void {
  live.workflows.delete(workflow.callId);
  const outcome =
    status === "completed"
      ? "completed"
      : status === "failed"
        ? "failed"
        : "stopped";
  for (const agent of workflow.agents.values()) {
    settleWorkflowAgent(live, agent, outcome);
  }
}

function completeAgentTask(
  live: Live,
  taskId: string,
  status: string,
  detail?: string,
): void {
  const task = live.agentTasks.get(taskId);
  live.agentTasks.delete(taskId);
  if (task?.toolUseId) finishSubagentTally(live, task.toolUseId);
  if (task) {
    upsertAgentTool(
      live,
      task.toolUseId,
      task.description,
      status,
      detail ?? (status === "failed" ? "Subagent failed." : undefined),
    );
  }
  maybeFinishTurn(live);
}

/**
 * A task is done. If Claude had already yielded, the notification about it
 * starts a follow-up turn, so hold the MonoCode turn open for that too rather
 * than settling in the gap between the two.
 */
function finishBackgroundTask(live: Live, taskId: string): void {
  if (!live.backgroundTasks.delete(taskId)) return;
  if (live.turnResultSeen && live.activeTurn && !live.awaitingResume) {
    live.awaitingResume = setTimeout(() => {
      live.awaitingResume = null;
      maybeFinishTurn(live);
      syncBackgroundWait(live);
    }, RESUME_GRACE_MS);
  }
  maybeFinishTurn(live);
  syncBackgroundWait(live);
}

/**
 * Claude began another turn inside this MonoCode turn: woken by a finished
 * task, or by a follow-up written in while it waited. Its own result, not the
 * earlier one, decides when the MonoCode turn ends.
 */
function noteClaudeTurnStarted(live: Live): void {
  if (!live.activeTurn || !live.turnResultSeen) return;
  live.turnResultSeen = false;
  // A new message, not more of the last one: its snapshot must not be
  // compared against what the earlier turn streamed.
  live.emittedAssistant = "";
  live.emittedReasoning = "";
  live.pendingAssistantBoundary = false;
  // Close the message Claude left off with, so the reply starts its own and
  // the fold puts the earlier one away, the same as prose between tool calls.
  // A background command's row already sits between the two; a subagent's
  // report is noted in the trail to do the same.
  live.onEvent({ type: "message.completed" });
  live.onEvent({ type: "reasoning.completed" });
  for (const text of live.taskNotes) live.onEvent({ type: "status", text });
  live.taskNotes = [];
  clearAwaitingResume(live);
  syncBackgroundWait(live);
}

/**
 * Claude yielded with commands still running. Each gets a live row under the
 * message it left off with, like any call in flight, until it finishes.
 * Subagents already have a row of their own.
 */
function showBackgroundRows(live: Live): void {
  if (!live.activeTurn || live.cancelled) return;
  for (const [taskId, task] of live.backgroundTasks) {
    if (live.backgroundRows.has(taskId) || live.agentTasks.has(taskId))
      continue;
    const source = task.toolUseId
      ? live.toolsById.get(task.toolUseId)
      : undefined;
    if (source && isAgentToolName(source.name)) continue;
    const callId = `background:${taskId}`;
    live.backgroundRows.set(taskId, callId);
    live.onEvent({
      type: "tool.started",
      callId,
      title: source ? toolTitle(source.name, source.input) : task.description,
      kind: source ? toolKindFromName(source.name) : "execute",
      status: "in_progress",
      background: true,
      ...(source
        ? { preview: previewFromTool(source.name, source.input) }
        : {}),
    });
  }
}

function settleBackgroundRow(
  live: Live,
  taskId: string,
  status: string,
  detail?: string,
): void {
  const callId = live.backgroundRows.get(taskId);
  if (!callId || live.muteUpdates) return;
  live.onEvent({
    type: "tool.updated",
    callId,
    status: status === "completed" ? "completed" : "failed",
    ...(detail ? { detail } : {}),
  });
}

/**
 * What Claude was told when a task finished. A command's row takes the
 * summary; a subagent's is kept for the trail until Claude picks back up.
 */
function noteTaskNotification(
  live: Live,
  notice: ClaudeAgentTaskNotification,
): void {
  if (!live.activeTurn) return;
  if (live.backgroundRows.has(notice.taskId)) {
    settleBackgroundRow(
      live,
      notice.taskId,
      notice.status,
      notice.summary || undefined,
    );
    return;
  }
  const tool = notice.toolUseId ? live.toolsById.get(notice.toolUseId) : null;
  const agent =
    (tool && isAgentToolName(tool.name)) || live.agentTasks.has(notice.taskId);
  if (!agent || !live.turnResultSeen) return;
  live.taskNotes.push(notice.summary || "Subagent finished.");
}

function clearAwaitingResume(live: Live): void {
  if (!live.awaitingResume) return;
  clearTimeout(live.awaitingResume);
  live.awaitingResume = null;
}

/**
 * Tells the UI what the turn is waiting on once Claude has yielded with work
 * still running, and clears it when Claude picks the thread back up.
 */
function syncBackgroundWait(live: Live): void {
  const waiting =
    live.activeTurn && live.turnResultSeen && !live.cancelled
      ? [...live.backgroundTasks.values()].map((task) => task.description)
      : [];
  const key = waiting.join("\n");
  if (key === live.backgroundKey) return;
  live.backgroundKey = key;
  if (live.muteUpdates) return;
  live.onEvent({ type: "background.updated", tasks: waiting });
}

function maybeFinishTurn(live: Live): void {
  if (!live.turnResultSeen) return;
  if (live.agentTasks.size > 0 || live.backgroundTasks.size > 0) return;
  if (live.awaitingResume) return;
  if (live.settingsCheck) return;
  if (!live.activeTurn && !live.turnDone) return;
  finishActiveTurn(live, [
    { type: "message.completed" },
    { type: "reasoning.completed" },
  ]);
}

function finishActiveTurn(live: Live, extraEvents: HarnessEvent[] = []): void {
  clearAwaitingResume(live);
  live.turnEndPending = false;
  live.activeTurn = false;
  live.turnPromptSent = false;
  for (const event of extraEvents) live.onEvent(event);
  const done = live.turnDone;
  const failed = live.turnFailed;
  live.turnDone = null;
  live.turnFailed = null;
  if (done) {
    done();
    return;
  }
  if (!failed) live.turnEndPending = true;
}

function settlePendingTurn(live: Live): void {
  if (!live.turnEndPending || !live.turnDone) return;
  finishActiveTurn(live);
}

function markInitialized(live: Live): void {
  if (live.initialized) return;
  live.initialized = true;
  live.initDone?.();
  live.initDone = null;
}

function waitForInit(live: Live, timeoutMs: number): Promise<void> {
  if (live.initialized) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      live.initDone = null;
      resolve();
    }, timeoutMs);
    live.initDone = () => {
      clearTimeout(timer);
      resolve();
    };
  });
}

function nextControlId(live: Live): string {
  live.nextControlId += 1;
  return `monocode_${live.nextControlId}`;
}

function writeJson(
  sessionId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  return writeChild(sessionId, JSON.stringify(payload));
}

/** Safe in headless Node where `localStorage` may be absent or throw. */
function claudeHooksEnabled(): boolean {
  try {
    return loadClaudeHooks();
  } catch {
    return true;
  }
}

function settingsKeyFor(input: HarnessSessionInput): string {
  return `${input.providerAccountId ?? "default"}:${claudeSettingsKey({
    model: nativeModelId(input.model),
    effort: input.modelSettings?.effort,
    fast: input.modelSettings?.fast,
    thinking: input.modelSettings?.thinking,
    context: input.modelSettings?.context,
    runtimeMode: input.runtimeMode,
    hooks: claudeHooksEnabled(),
    appMcp: input.appMcp,
  })}`;
}

function launchOptions(
  input: HarnessSessionInput,
  resume: string | undefined,
  sessionId: string,
): {
  model?: string;
  effort?: string;
  permissionMode?: ReturnType<typeof runtimeModeToPermission>;
  runtimeMode?: RuntimeMode;
  appMcp?: AppMcpServerSpec;
  resume?: string;
  sessionId?: string;
  settings?: ClaudeCliSettings;
} {
  const native = nativeModelId(input.model);
  const effortRaw = input.modelSettings?.effort;
  const context = input.modelSettings?.context;
  const settings: ClaudeCliSettings = {};
  if (input.modelSettings?.thinking === "true") {
    settings.alwaysThinkingEnabled = true;
  }
  if (input.modelSettings?.fast === "true") {
    settings.fastMode = true;
  }
  if (isClaudeUltracodeEffort(effortRaw)) {
    settings.ultracode = true;
  }
  if (!claudeHooksEnabled()) {
    settings.disableAllHooks = true;
  }
  return {
    model: resolveClaudeApiModelId(native, context),
    effort: normalizeClaudeCliEffort(effortRaw, native),
    permissionMode:
      input.intent === "plan"
        ? "plan"
        : runtimeModeToPermission(input.runtimeMode),
    runtimeMode: input.runtimeMode,
    appMcp: input.appMcp,
    resume,
    sessionId: resume ? undefined : sessionId,
    settings: Object.keys(settings).length > 0 ? settings : undefined,
  };
}

/** Exported for tests. */
export function __claudeTestReset(): void {
  for (const live of liveByThread.values()) stopSubagentPoll(live);
  liveByThread.clear();
  resumeByThread.clear();
  tasksByThread.clear();
  cancelledThreads.clear();
}

/** How often the transcripts of running subagents are read for new usage. */
const SUBAGENT_POLL_MS = 2_000;
/**
 * Polls a transcript may come up missing before it is given up on. Claude
 * names a workflow agent's file as the agent starts, a moment before it
 * writes to it.
 */
const TRANSCRIPT_MISSES = 15;

function subagentTally(live: Live, callId: string): SubagentTally {
  let tally = live.subagents.get(callId);
  if (!tally) {
    tally = { streamed: new Map(), running: true, read: false, misses: 0 };
    live.subagents.set(callId, tally);
  }
  return tally;
}

/**
 * Usage a subagent's message carried on the parent's stream. Its output
 * counts are early snapshots, so it only stands in until the run's own
 * transcript can be read.
 */
function noteSubagentStreamUsage(
  live: Live,
  rec: Record<string, unknown>,
): void {
  const callId = stringField(rec, "parent_tool_use_id");
  // A workflow's agents have rows of their own, counted from their files.
  if (!callId || isWorkflowCall(live, callId)) return;
  const message = asRecord(rec.message);
  const id = stringField(message, "id");
  const usage = requestUsage(asRecord(message?.usage));
  if (!id || !usage) return;
  const tally = subagentTally(live, callId);
  mergeRequestUsage(tally.streamed, id, usage);
  tally.lastStreamed = id;
  const model = stringField(message, "model");
  if (model) tally.model = model;
  if (!tally.transcript || !tally.read) emitSubagentUsage(live, callId);
}

/** Start reading a subagent's transcript, then keep up with it while it runs. */
function watchSubagentTranscript(
  live: Live,
  callId: string,
  path: string,
  options: { trail?: boolean } = {},
): void {
  const tally = subagentTally(live, callId);
  if (tally.transcript) {
    if (!tally.running) void refreshSubagent(live, callId);
    return;
  }
  tally.transcript = claudeSubagentTranscript(path, options);
  tally.read = false;
  tally.misses = 0;
  void refreshSubagent(live, callId);
  if (tally.running && !live.subagentPoll) {
    live.subagentPoll = setInterval(() => {
      let watching = false;
      for (const [id, entry] of live.subagents) {
        if (!entry.transcript || !entry.running) continue;
        watching = true;
        void refreshSubagent(live, id);
      }
      if (!watching) stopSubagentPoll(live);
    }, SUBAGENT_POLL_MS);
  }
}

function stopSubagentPoll(live: Live): void {
  if (!live.subagentPoll) return;
  clearInterval(live.subagentPoll);
  live.subagentPoll = null;
}

async function refreshSubagent(live: Live, callId: string): Promise<void> {
  const tally = live.subagents.get(callId);
  const transcript = tally?.transcript;
  if (!tally || !transcript) return;
  const first = !tally.read;
  try {
    const changed = await readClaudeSubagentTranscript(transcript);
    if (live.subagents.get(callId) !== tally) return;
    tally.read = true;
    if (first) {
      live.onEvent({
        type: "agent.run",
        callId,
        transcriptPath: transcript.path,
      });
    }
    if (changed || first) {
      emitSubagentTrail(live, callId, tally, transcript);
      emitSubagentUsage(live, callId);
    }
  } catch {
    if (live.subagents.get(callId) !== tally) return;
    // A file not written yet is looked for again while the run works.
    if (!tally.read && tally.running && ++tally.misses < TRANSCRIPT_MISSES) {
      return;
    }
    // An unreadable transcript (removed, or on a host without the reader)
    // leaves the stream's own numbers in charge.
    tally.transcript = undefined;
    emitSubagentUsage(live, callId);
  }
}

/**
 * What a workflow's agent did, from its transcript: the model it ran on, the
 * brief it was given, and each step since the last read, under the ids the
 * stream would have used.
 */
function emitSubagentTrail(
  live: Live,
  callId: string,
  tally: SubagentTally,
  transcript: ClaudeSubagentTranscript,
): void {
  const trail = tally.trail;
  if (!trail || live.muteUpdates) return;
  if (transcript.model && transcript.model !== trail.model) {
    trail.model = transcript.model;
    live.onEvent({
      type: "tool.updated",
      callId,
      kind: "agent",
      agentModel: transcript.model,
    });
  }
  if (transcript.brief && transcript.brief !== trail.brief) {
    trail.brief = transcript.brief;
    live.onEvent({ type: "agent.run", callId, prompt: transcript.brief });
  }
  for (const step of takeClaudeTranscriptSteps(transcript, MAX_AGENT_STEPS)) {
    live.onEvent({ type: "agent.step", callId, ...step });
  }
}

/** The run is over: one last read picks up its final request. */
function finishSubagentTally(live: Live, callId: string): void {
  const tally = live.subagents.get(callId);
  if (!tally) return;
  tally.running = false;
  if (tally.transcript) void refreshSubagent(live, callId);
  else emitSubagentUsage(live, callId);
}

function emitSubagentUsage(live: Live, callId: string): void {
  if (live.muteUpdates) return;
  const tally = live.subagents.get(callId);
  if (!tally) return;
  const transcript = tally.read ? tally.transcript : undefined;
  const counted = transcript
    ? claudeSubagentUsage(transcript)
    : usageFromRequests(tally.streamed, tally.lastStreamed);
  const task = tally.task;
  if (!counted && !task) return;
  const model = transcript?.model ?? tally.model;
  const window = model ? live.modelWindows.get(model) : undefined;
  live.onEvent({
    type: "agent.run",
    callId,
    usage: {
      uncached: counted?.uncached ?? 0,
      cacheRead: counted?.cacheRead ?? 0,
      cacheWrite: counted?.cacheWrite ?? 0,
      output: counted?.output ?? 0,
      ...((counted?.contextUsed ?? task?.totalTokens) !== undefined
        ? { contextUsed: counted?.contextUsed ?? task?.totalTokens }
        : {}),
      ...(window ? { contextWindow: window } : {}),
      ...(task?.toolUses !== undefined ? { toolUses: task.toolUses } : {}),
      ...(task?.durationMs !== undefined
        ? { durationMs: task.durationMs }
        : {}),
    },
  });
}

/** Windows arrive on the turn result; subagents on those models learn theirs. */
function noteModelWindows(live: Live, rec: Record<string, unknown>): void {
  const windows = modelWindowsFromResult(rec);
  if (windows.length === 0) return;
  for (const [model, window] of windows) live.modelWindows.set(model, window);
  for (const [callId, tally] of live.subagents) {
    const model = tally.transcript?.model ?? tally.model;
    if (model && live.modelWindows.has(model)) emitSubagentUsage(live, callId);
  }
}

/** How long `mcp_status` may take; it reads state Claude already has. */
const MCP_STATUS_REPLY_MS = 5_000;
/**
 * How long one reconnect may take. Claude gives a server 30 seconds to
 * connect by default (`MCP_TIMEOUT`), and an OAuth refresh can come first.
 */
const MCP_RECONNECT_REPLY_MS = 90_000;

/**
 * Send a control request and wait for the reply that carries its id. Fails
 * when Claude exits, is stopped, or does not answer in `timeoutMs`.
 */
function requestControl(
  sessionId: string,
  live: Live,
  request: Record<string, unknown>,
  timeoutMs: number,
): Promise<ClaudeControlResponse> {
  const requestId = nextControlId(live);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      live.controlReplies.delete(requestId);
      reject(new Error("Claude Code did not answer in time"));
    }, timeoutMs);
    const settle =
      <T>(finish: (value: T) => void) =>
      (value: T) => {
        clearTimeout(timer);
        live.controlReplies.delete(requestId);
        finish(value);
      };
    live.controlReplies.set(requestId, {
      resolve: settle(resolve),
      reject: settle(reject),
    });
    writeJson(sessionId, buildControlRequest(requestId, request)).catch(
      (error: unknown) =>
        live.controlReplies
          .get(requestId)
          ?.reject(error instanceof Error ? error : new Error(String(error))),
    );
  });
}

/** True when the reply answered a `requestControl` call. */
function settleControlReply(live: Live, rec: Record<string, unknown>): boolean {
  const reply = parseControlResponse(rec);
  const waiter = reply && live.controlReplies.get(reply.requestId);
  if (!reply || !waiter) return false;
  waiter.resolve(reply);
  return true;
}

function failControlReplies(live: Live, message: string): void {
  for (const waiter of [...live.controlReplies.values()]) {
    waiter.reject(new Error(message));
  }
  live.controlReplies.clear();
}

/**
 * The MCP servers of the running Claude process, or null when none runs for
 * this session or this Claude Code cannot report them.
 */
export async function claudeMcpStatus(
  sessionId: string,
): Promise<LiveMcpServer[] | null> {
  const live = liveByThread.get(sessionId);
  if (!live) return null;
  const reply = await requestControl(
    sessionId,
    live,
    { subtype: "mcp_status" },
    MCP_STATUS_REPLY_MS,
  ).catch(() => null);
  return reply?.ok ? mcpServersFromStatus(reply.payload) : null;
}

/**
 * Ask the running Claude process to connect one MCP server again. Resolves
 * with every server's status afterwards, or null when no process runs for
 * this session. Rejects with the server's own error when it still fails.
 */
export async function reconnectClaudeMcp(
  sessionId: string,
  serverName: string,
): Promise<LiveMcpServer[] | null> {
  const live = liveByThread.get(sessionId);
  if (!live) return null;
  const reply = await requestControl(
    sessionId,
    live,
    { subtype: "mcp_reconnect", serverName },
    MCP_RECONNECT_REPLY_MS,
  );
  const servers = await claudeMcpStatus(sessionId);
  if (reply.ok) return servers;
  const server = servers?.find((entry) => entry.name === serverName);
  throw new Error(reconnectFailure(server, reply.error));
}

/**
 * Claude's reply to a failed reconnect can be as bare as "Connection failed",
 * while `mcp_status` keeps the server's own error.
 */
function reconnectFailure(
  server: LiveMcpServer | undefined,
  reply: string | undefined,
): string {
  if (server?.status === "needs-auth") {
    return "Needs authentication. Sign in to this server, then reconnect.";
  }
  if (server?.status === "disabled") return "This server is disabled.";
  // Added after this process started; Claude reads its servers at launch.
  if (!server && /not found/i.test(reply ?? "")) {
    return "This session started before the server was added. It connects when the session restarts.";
  }
  return server?.error || reply || "Connection failed";
}

/**
 * Stop one subagent and leave the rest of the turn running. Resolves false
 * when Claude has no task for that call to stop.
 */
export async function stopClaudeSubagent(
  sessionId: string,
  callId: string,
): Promise<boolean> {
  const live = liveByThread.get(sessionId);
  if (!live) return false;
  const task = [...live.agentTasks.values()].find(
    (entry) => entry.toolUseId === callId,
  );
  if (!task) return false;
  live.onEvent({ type: "agent.run", callId, stopped: true });
  await writeJson(
    sessionId,
    buildControlRequest(nextControlId(live), {
      subtype: "stop_task",
      task_id: task.taskId,
    }),
  );
  return true;
}
