import { nativeModelId } from "../../../../features/sessions/model/models";
import { fetchAntigravitySwarm } from "../../../../features/sessions/model/antigravitySwarm";
import { AcpSubagents } from "../../core/acpSubagents";
import {
  isReadOnlyAcpAppPermission,
  oneTimeAcpAllowOptionId,
} from "../../core/appMcpPolicy";
import type {
  RuntimeMode,
  TurnMetrics,
} from "../../../../features/sessions/model/session";
import type { UserQuestionReply } from "../../../../features/sessions/model/userQuestion";
import {
  JsonRpcClient,
  type JsonRpcHandlers,
  type JsonRpcId,
} from "../../core/jsonRpc";
import {
  killChild,
  resolveAntigravityBinary,
  spawnChild,
  unwatchChild,
  watchChild,
} from "../../core/child";
import {
  accumulateTurnMetrics,
  acpMcpServers,
  antigravityFullAccessFallbackMode,
  appMcpKey,
  autoPermissionOption,
  asRecord,
  elicitationRequestFromAcp,
  elicitationResponseFromReply,
  eventsFromAcpUpdate,
  extractModelConfigId,
  antigravityModeId,
  antigravityModelChoice,
  antigravityPromptBlocks,
  isAntigravityEffortKey,
  nearestAntigravityEffort,
  permissionOptionId,
  permissionCanRemember,
  permissionRequestFromAcp,
  readAvailableModes,
  readConfigOptions,
  resolveSettingConfigId,
  sessionIdFromResult,
  turnMetricsFromPromptResult,
  type SessionConfigOption,
} from "./antigravityProtocol";
import {
  TurnNotReadyError,
  type ApprovalReply,
  type HarnessEvent,
  type SendTurnInput,
  type SteerTurnInput,
} from "../../core/types";

type SessionSetupResult = {
  sessionId?: string;
  session_id?: string;
  configOptions?: unknown;
  modes?: unknown;
};

type TrailingSteer = {
  /** In-flight `session/prompt` RPC for a mid-turn follow-up. */
  response: Promise<unknown>;
  settled: boolean;
  promoted: boolean;
  accept: () => void;
  reject: (error: Error) => void;
};

type PendingQuestion = {
  event: Extract<HarnessEvent, { type: "question.asked" }>;
  shown: boolean;
  suppressWire: boolean;
  resolve: (reply: UserQuestionReply, suppressWire?: boolean) => void;
};

type Live = {
  threadId: string;
  /** Generation-scoped child id (`thread#n`): a recycled process can never
   *  deliver stdout to or take writes from a different generation. */
  childKey: string;
  subagents: AcpSubagents;
  acp: JsonRpcClient;
  acpSessionId: string;
  cwd: string;
  appMcpKey: string;
  appMcpName?: string;
  modelConfigId: string;
  configOptions: SessionConfigOption[];
  availableModes?: string[];
  autoModeUnavailable: boolean;
  muteUpdates: boolean;
  cancelled: boolean;
  /** Server state is unknowable after a mid-prompt cancel; recycle before reuse. */
  stale: boolean;
  runtimeMode: RuntimeMode;
  planning: boolean;
  onEvent: (event: HarnessEvent) => void;
  approvals: Map<number, (decision: ApprovalReply) => void>;
  questions: Map<number, PendingQuestion>;
  visibleQuestionId: number | null;
  usedRequestIds: Set<number>;
  nextRequestId: number;
  /** Steered follow-up prompts waiting for the prior prompt's early `end_turn`. */
  trailingPrompts: TrailingSteer[];
  promptInFlight: boolean;
  /** True while the owning turn may have state-changing requests in flight —
   *  a cancel here makes the transport indeterminate even mid-config. */
  turnActive: boolean;
  stallNotified: boolean;
  watchdog?: ReturnType<typeof setTimeout>;
};

type Resume = {
  acpSessionId: string;
  cwd: string;
};

// Bound startup and control requests; active prompts have no wall-clock timeout.
const INIT_TIMEOUT_MS = 12_000;
const SESSION_TIMEOUT_MS = 45_000;
const CONTROL_TIMEOUT_MS = 15_000;
// Antigravity answers session/prompt only after its post-turn work (trajectory
// idle + external hooks) finishes, so a wedged server never resolves it. Silence
// is ambiguous — a long quiet tool call is legitimate — so past this point we
// surface a status note instead of killing the turn.
const STALL_NOTIFY_MS = 120_000;

const AUTH_HELP = "Run `agy` once in Terminal to sign in.";

function antigravityError(error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error);
  if (detail.includes(AUTH_HELP)) return new Error(detail);
  return new Error(/auth|login|sign.in|credential|api.key/i.test(detail)
    ? `${detail.trim()}\n\n${AUTH_HELP}` : detail);
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.message.endsWith("timed out");
}

function isTransportFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\b(timed out|not running|exited|closed|pipe|cancelled)\b/i.test(
    message,
  );
}

const CLIENT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
  // Advertise config-option support — a compliant agent may omit
  // session.configOptions entirely for clients that never claim it, which
  // would silently drop model selection.
  session: { configOptions: { boolean: {} } },
  elicitation: { form: {} },
};

const liveByThread = new Map<string, Live>();
const resumeByThread = new Map<string, Resume>();
// Every user-intent cancel/stop/forget bumps the epoch: sends already pending
// at that moment are suppressed, while a send that arrives later captures the
// new epoch and proceeds normally.
const cancelEpoch = new Map<string, number>();
// Bumped by user-intent invalidation (cancel/stop/forget) — never by internal
// recycles. Lifecycle work validates the epoch captured at submission so
// queued steps cannot resurrect a session the user already abandoned.
const sessionEpoch = new Map<string, number>();
// Startup, teardown, and replacement serialize through this chain per thread:
// concurrent first sends share one startup, and a failed start lets the next
// waiter retry exactly once ownership is rechecked.
const lifecycleByThread = new Map<string, Promise<void>>();
// A startup that has spawned but not yet published its Live owns no entry in
// liveByThread, so cancel/stop would otherwise find nothing to unwind and the
// next send would queue behind the 45s session-request timeout. Registering
// the in-flight setup lets user intent reject its wire calls and kill its
// child immediately.
const pendingSetupByThread = new Map<
  string,
  { acp: JsonRpcClient; childKey: string }
>();
// Turns serialize per thread, not per Live: a recycled transport must not let
// a queued send run concurrently on the replacement.
const turnsByThread = new Map<string, Promise<void>>();
let childSeq = 0;

/** Live Antigravity adapter. Spawns `agy acp`, the CLI's ACP server. */
export async function sendAntigravityTurn(input: SendTurnInput): Promise<void> {
  const epoch = cancelEpoch.get(input.sessionId) ?? 0;
  const cancelled = () => (cancelEpoch.get(input.sessionId) ?? 0) !== epoch;
  try {
    // Eager prewarm only starts a child when none exists — it never tears down
    // a parked transport, so a queued send can never interrupt a running turn.
    await ensureLive(input, false);
  } catch (error) {
    if (cancelled()) return;
    throw error;
  }
  if (cancelled()) return;

  const run = (turnsByThread.get(input.sessionId) ?? Promise.resolve())
    .catch(() => undefined)
    .then(async () => {
      if (cancelled()) return;
      let live: Live;
      try {
        // This send owns the turn: it may recycle a stale or wrong-cwd
        // transport. A superseded step (cancel/stop/forget while queued) is a
        // quiet no-op, not an error.
        live = await ensureLive(input, true);
      } catch (error) {
        if (cancelled()) return;
        throw error;
      }
      if (cancelled()) return;
      // Bind the listener and policy only when this turn actually starts, so a
      // queued send cannot redirect or repolicy the turn still running.
      live.onEvent = input.onEvent;
      live.runtimeMode = input.runtimeMode;
      live.planning = input.intent === "plan" || input.runtimeMode === "read-only";
      live.cancelled = false;
      live.muteUpdates = false;
      // From here until the prompt settles, a cancel can interrupt an
      // in-flight state-changing request whose server-side effect is
      // unknowable — mark the transport stale so the next send recycles.
      live.turnActive = true;
      try {
        await applyModelSelection(live, input);
        if (live.cancelled || cancelled()) return;
        await applyRuntimeMode(
          live,
          input.runtimeMode,
          live.planning,
        );
        if (live.cancelled || cancelled()) return;
        await prompt(live, input);
      } catch (error) {
        if (live.cancelled) return;
        // A timed-out or failed turn leaves the process state unknowable. Keep
        // its provider session id, but recycle this generation's child so the
        // next turn resumes on a fresh transport. Skip if a newer live already
        // replaced it — the teardown below is generation-checked.
        if (liveByThread.get(input.sessionId) === live) {
          await teardownLive(live);
        }
        throw error;
      } finally {
        live.turnActive = false;
      }
    });
  turnsByThread.set(input.sessionId, run);
  try {
    await run;
  } finally {
    if (turnsByThread.get(input.sessionId) === run) {
      turnsByThread.delete(input.sessionId);
    }
  }
}

export async function steerAntigravityTurn(
  input: SteerTurnInput,
): Promise<void> {
  const live = liveByThread.get(input.sessionId);
  if (!live || !live.promptInFlight || live.cancelled) {
    throw new TurnNotReadyError("No active Antigravity turn to steer");
  }
  const blocks = antigravityPromptBlocks(input.text, input.attachments);
  if (blocks.length === 0) return;

  const response = live.acp.request("session/prompt", {
    sessionId: live.acpSessionId,
    prompt: blocks,
  });
  // Observe the raw RPC promise immediately so bulk cancellation/teardown
  // never leaves an unhandled rejection behind while queued for handoff.
  response.catch(() => undefined);

  let acceptHandoff!: () => void;
  let rejectHandoff!: (error: Error) => void;
  const handoff = new Promise<void>((resolve, reject) => {
    acceptHandoff = resolve;
    rejectHandoff = reject;
  });

  const entry: TrailingSteer = {
    response,
    settled: false,
    promoted: false,
    accept: () => {
      if (entry.settled) return;
      entry.settled = true;
      acceptHandoff();
    },
    reject: (error) => {
      if (entry.settled) return;
      entry.settled = true;
      rejectHandoff(error);
    },
  };
  live.trailingPrompts.push(entry);
  noteActivity(live);

  void response.then(
    (result) => {
      if (entry.promoted) return;
      const stopReason = asRecord(result)?.stopReason;
      if (live.cancelled || stopReason === "cancelled") {
        removeTrailingPrompt(live, entry);
        entry.reject(new Error("Antigravity turn cancelled"));
        return;
      }
      if (stopReason != null && stopReason !== "end_turn") {
        removeTrailingPrompt(live, entry);
        entry.reject(
          new Error(`Antigravity ended the turn (${String(stopReason)}).`),
        );
        return;
      }
      // Defensive fallback if a server acknowledges the steer request directly
      // without first resolving the prior prompt: confirm delivery now while
      // leaving `entry` queued so `prompt()` still folds in any usage.
      entry.accept();
    },
    (error) => {
      if (entry.promoted) return;
      removeTrailingPrompt(live, entry);
      entry.reject(
        live.cancelled
          ? new Error("Antigravity turn cancelled")
          : antigravityError(error),
      );
    },
  );

  await handoff;
}

export function respondAntigravityApproval(
  sessionId: string,
  requestId: number,
  decision: ApprovalReply,
) {
  liveByThread.get(sessionId)?.approvals.get(requestId)?.(decision);
}

export function respondAntigravityQuestion(
  sessionId: string,
  requestId: number,
  reply: UserQuestionReply,
) {
  liveByThread.get(sessionId)?.questions.get(requestId)?.resolve(reply);
}

export async function cancelAntigravityTurn(sessionId: string): Promise<void> {
  cancelEpoch.set(sessionId, (cancelEpoch.get(sessionId) ?? 0) + 1);
  // Also retire queued/in-flight lifecycle work: a cancel before the child
  // exists must not leave a process spawning in the background.
  sessionEpoch.set(sessionId, (sessionEpoch.get(sessionId) ?? 0) + 1);
  abortPendingSetup(sessionId);
  const live = liveByThread.get(sessionId);
  if (!live) return;
  live.cancelled = true;
  live.muteUpdates = true;
  // A prompt cancelled on the wire may still be running server-side, and any
  // control request in flight may already have taken effect — either way this
  // transport's state is indeterminate, so the next send must not reuse it.
  if (live.turnActive) live.stale = true;
  for (const resolve of live.approvals.values()) resolve("deny");
  live.approvals.clear();
  settlePendingQuestions(live, { sendWireCancel: true });
  rejectTrailingPrompts(live, new Error("Antigravity turn cancelled"));
  // Unwind the local turn first: a blocked stdin must not keep the UI's send
  // promise (or this cancel) wedged. The wire notify is best-effort.
  live.acp.rejectPending(new Error("cancelled"));
  void live.acp
    .notify("session/cancel", { sessionId: live.acpSessionId })
    .catch(() => undefined);
}

/**
 * Tear down exactly this generation: settle its approvals, close its client,
 * and kill only its child. Internal recycles go through here — they must NOT
 * bump the user-intent epochs or they would suppress unrelated queued sends.
 */
async function teardownLive(live: Live): Promise<void> {
  if (liveByThread.get(live.threadId) === live) {
    liveByThread.delete(live.threadId);
  }
  settleLive(live);
  live.acp.close();
  unwatchChild(live.childKey);
  await killChild(live.childKey).catch(() => undefined);
}

export async function stopAntigravitySession(sessionId: string): Promise<void> {
  // Stopping the session invalidates work already queued for it, not just the
  // registered live — a send waiting its turn must not resurrect it.
  cancelEpoch.set(sessionId, (cancelEpoch.get(sessionId) ?? 0) + 1);
  sessionEpoch.set(sessionId, (sessionEpoch.get(sessionId) ?? 0) + 1);
  abortPendingSetup(sessionId);
  const live = liveByThread.get(sessionId);
  if (live) await teardownLive(live);
}

/**
 * A setup still inside initialize/session requests owns no Live yet — reject
 * its pending wire calls and kill its child so a cancel or stop lands
 * immediately instead of surfacing after the session-request timeout.
 */
function abortPendingSetup(sessionId: string): void {
  const pending = pendingSetupByThread.get(sessionId);
  if (!pending) return;
  // close() both rejects in-flight requests and makes any further request on
  // this client fail immediately — a cancelled setup cannot fall through the
  // resume/load/new ladder into another 45s wait.
  pending.acp.close(new Error("cancelled"));
  void killChild(pending.childKey).catch(() => undefined);
}

export async function forgetAntigravitySession(sessionId: string): Promise<void> {
  resumeByThread.delete(sessionId);
  await stopAntigravitySession(sessionId);
}

export function bindAntigravitySession(
  threadId: string,
  acpSessionId: string,
  cwd: string,
): void {
  const sessionId = acpSessionId.trim();
  if (!threadId || !sessionId || !cwd.trim()) return;
  resumeByThread.set(threadId, { acpSessionId: sessionId, cwd });
}

function rejectTrailingPrompts(live: Live, error: Error): void {
  const pending = live.trailingPrompts.splice(0);
  for (const entry of pending) {
    entry.reject(error);
  }
}

function removeTrailingPrompt(live: Live, entry: TrailingSteer): void {
  const index = live.trailingPrompts.indexOf(entry);
  if (index >= 0) live.trailingPrompts.splice(index, 1);
}

function showNextQuestion(live: Live): void {
  if (live.cancelled || live.muteUpdates || !live.promptInFlight) return;
  if (
    live.visibleQuestionId !== null &&
    live.questions.has(live.visibleQuestionId)
  ) {
    return;
  }
  const next = live.questions.entries().next().value;
  if (!next) {
    live.visibleQuestionId = null;
    return;
  }
  const [requestId, entry] = next;
  live.visibleQuestionId = requestId;
  entry.shown = true;
  live.onEvent(entry.event);
}

function settlePendingQuestions(
  live: Live,
  options: { sendWireCancel: boolean },
): void {
  if (live.questions.size === 0 && live.visibleQuestionId === null) return;
  const pending = [...live.questions.values()];
  live.questions.clear();
  live.visibleQuestionId = null;
  for (const entry of pending) {
    entry.resolve({ kind: "skipped" }, !options.sendWireCancel);
  }
}

/** Terminal settle for a retired transport: stop the clock and release waits. */
function settleLive(live: Live, reason = "Antigravity session stopped"): void {
  live.cancelled = true;
  live.muteUpdates = true;
  live.promptInFlight = false;
  if (live.watchdog) {
    clearTimeout(live.watchdog);
    live.watchdog = undefined;
  }
  for (const resolve of live.approvals.values()) resolve("deny");
  live.approvals.clear();
  settlePendingQuestions(live, { sendWireCancel: true });
  rejectTrailingPrompts(live, new Error(reason));
}

/**
 * Server silence is ambiguous — a quiet tool call and a wedged post-turn hook
 * look identical on the wire. Past STALL_NOTIFY_MS we only surface a status so
 * the user knows a stop-and-resend is the recovery path; nothing is killed.
 * Re-armed by any inbound traffic and after an approval or question resolves.
 */
function noteActivity(live: Live): void {
  live.stallNotified = false;
  if (!live.promptInFlight) return;
  if (live.watchdog) clearTimeout(live.watchdog);
  live.watchdog = setTimeout(() => {
    live.watchdog = undefined;
    if (liveByThread.get(live.threadId) !== live) return;
    if (!live.promptInFlight || live.approvals.size > 0 || live.questions.size > 0) return;
    if (live.stallNotified) return;
    live.stallNotified = true;
    live.onEvent({
      type: "status",
      text: "Antigravity has been quiet for two minutes — its post-turn work may be stuck. Stop and resend to recover.",
    });
  }, STALL_NOTIFY_MS);
}

async function ensureLive(input: SendTurnInput, recycle: boolean): Promise<Live> {
  const existing = liveByThread.get(input.sessionId);
  const mcpKey = appMcpKey(input.appMcp);
  if (existing) {
    if (!recycle) return existing;
    if (
      !existing.stale &&
      existing.cwd === input.cwd &&
      existing.appMcpKey === mcpKey
    ) {
      return existing;
    }
  }
  return queueLifecycle(input, recycle);
}

/**
 * One lifecycle operation at a time per thread: teardown of a stale or
 * wrong-cwd live and the next startup run inside the same chain, so a queued
 * send can never overlap a recycle or a failed attempt's cleanup. The session
 * epoch captured at submission bounds the whole step — a cancel, stop, or
 * forget landing mid-step retires it instead of letting it publish a session
 * the user already abandoned.
 */
function queueLifecycle(input: SendTurnInput, recycle: boolean): Promise<Live> {
  const life = sessionEpoch.get(input.sessionId) ?? 0;
  const mcpKey = appMcpKey(input.appMcp);
  const prev = lifecycleByThread.get(input.sessionId) ?? Promise.resolve();
  const next = prev.then(async () => {
    if ((sessionEpoch.get(input.sessionId) ?? 0) !== life) {
      throw new Error("Antigravity session superseded");
    }
    let live = liveByThread.get(input.sessionId);
    if (live) {
      if (!recycle) return live;
      if (
        !live.stale &&
        live.cwd === input.cwd &&
        live.appMcpKey === mcpKey
      ) {
        return live;
      }
      if (live.cwd !== input.cwd) resumeByThread.delete(input.sessionId);
      await teardownLive(live);
      live = undefined;
    }
    return startLive(input, life);
  });
  lifecycleByThread.set(
    input.sessionId,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next;
}

async function startLive(input: SendTurnInput, life: number): Promise<Live> {
  const resume = resumeByThread.get(input.sessionId);
  const canLoad = resume != null && resume.cwd === input.cwd;
  if (resume && resume.cwd !== input.cwd) {
    resumeByThread.delete(input.sessionId);
  }

  const retired = () => (sessionEpoch.get(input.sessionId) ?? 0) !== life;
  if (retired()) throw new Error("Antigravity session stopped during startup");
  const childKey = `${input.sessionId}#${childSeq++}`;

  const { path, args } = await resolveAntigravityBinary();
  const handlers: JsonRpcHandlers = {};
  const acp = new JsonRpcClient(childKey, handlers, {
    includeJsonrpc: true,
    label: "acp",
  });
  const pendingSetup = { acp, childKey };
  pendingSetupByThread.set(input.sessionId, pendingSetup);
  const clearPending = () => {
    if (pendingSetupByThread.get(input.sessionId) === pendingSetup) {
      pendingSetupByThread.delete(input.sessionId);
    }
  };
  const liveRef: { current: Live | null } = { current: null };

  handlers.onNotification = (method, params) => {
    const live = liveRef.current;
    if (!live) return;
    noteActivity(live);
    handleNotification(live, method, params);
  };
  handlers.onRequest = (id, method, params) => {
    const live = liveRef.current;
    if (live) noteActivity(live);
    if (!live) {
      void acp
        .respondError(id, {
          code: -32601,
          message: `Method not found: ${method}`,
        })
        .catch(() => undefined);
      return;
    }
    void handleRequest(live, id, method, params).catch((error) => {
      // A reply that could not be written is a transport failure: the provider
      // is still waiting for an answer that will never arrive. Fail the
      // generation so the owning turn unwinds instead of hanging indefinitely.
      // Already-retired or cancelled generations stay quiet.
      if (liveByThread.get(live.threadId) !== live || live.cancelled) return;
      live.stale = true;
      acp.close(error instanceof Error ? error : new Error(String(error)));
    });
  };

  // startLive runs once per session, so these handlers outlive the turn that
  // created them. Routing through the live record keeps them on the *current*
  // turn's listener — capturing `input.onEvent` meant every exit and stderr
  // error after turn 1 was addressed to a finished turn and silently dropped,
  // leaving the session spinning on "Working…" forever.
  const emit = (event: HarnessEvent) => {
    (liveRef.current?.onEvent ?? input.onEvent)(event);
  };

  watchChild(
    childKey,
    (line) => acp.pushLine(line),
    (code) => {
      unwatchChild(childKey);
      const live = liveRef.current;
      if (liveByThread.get(input.sessionId) === live) {
        liveByThread.delete(input.sessionId);
      }
      // Settle before closing so in-flight requests unwind as cancelled rather
      // than surfacing a transport error for a dead process.
      if (live) settleLive(live, "Antigravity exited");
      acp.close(new Error("Antigravity exited"));
      // A generation retired by user intent settles quietly — no session.ended
      // for a setup the user already cancelled or stopped.
      if (live || !retired()) emit({ type: "session.ended", code });
    },
    (line) => {
      console.debug("[monocode] antigravity stderr", line);
    },
  );

  try {
    // Binary resolution awaited above may have raced a stop/forget — re-check
    // before the child is ever spawned, not just after.
    if (retired()) throw new Error("Antigravity session stopped during startup");
    await spawnChild(
      childKey,
      path,
      args,
      input.cwd,
      undefined,
      "antigravity",
    );
    if (retired()) throw new Error("Antigravity session stopped during startup");
    try {
      await acp.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: CLIENT_CAPABILITIES,
          clientInfo: { name: "monocode", version: "0.1.0" },
        },
        INIT_TIMEOUT_MS,
      );
    } catch (error) {
      throw antigravityError(error);
    }

    let setup: SessionSetupResult | undefined;
    let acpSessionId: string | undefined;
    let didLoad = false;
    const mcpServers = acpMcpServers(input.appMcp);

    if (canLoad && resume) {
      try {
        setup = await acp.request<SessionSetupResult>(
          "session/resume",
          { sessionId: resume.acpSessionId, cwd: input.cwd, mcpServers },
          SESSION_TIMEOUT_MS,
        );
        acpSessionId = sessionIdFromResult(setup) ?? resume.acpSessionId;
        didLoad = true;
      } catch (error) {
        // User intent wins over the fallback ladder — a retired setup must not
        // continue into session/load and wait out another timeout.
        if (retired()) throw new Error("Antigravity session stopped during startup");
        // A resume that timed out may still be executing server-side; never
        // stack session/load or a fresh session on top of it — fail the send
        // and let the next turn retry on a recycled transport.
        if (isTimeout(error)) throw error;
        try {
          setup = await acp.request<SessionSetupResult>(
            "session/load",
            {
              sessionId: resume.acpSessionId,
              cwd: input.cwd,
              mcpServers,
            },
            SESSION_TIMEOUT_MS,
          );
          acpSessionId = sessionIdFromResult(setup) ?? resume.acpSessionId;
          didLoad = true;
        } catch (loadError) {
          if (retired()) throw new Error("Antigravity session stopped during startup");
          if (isTimeout(loadError)) throw loadError;
          setup = undefined;
          acpSessionId = undefined;
          didLoad = false;
        }
      }
    }

    if (!acpSessionId) {
      if (retired()) throw new Error("Antigravity session stopped during startup");
      const droppedBinding = canLoad && resume != null;
      setup = await acp.request<SessionSetupResult>(
        "session/new",
        { cwd: input.cwd, mcpServers },
        SESSION_TIMEOUT_MS,
      );
      acpSessionId = sessionIdFromResult(setup);
      if (acpSessionId && droppedBinding) {
        emit({
          type: "status",
          text: "Antigravity could not restore the previous conversation — starting a new session.",
        });
      }
    }
    if (!acpSessionId) throw new Error("Antigravity did not return a session id");
    if (retired()) throw new Error("Antigravity session stopped during startup");

    const configOptions = readConfigOptions(setup?.configOptions);
    const availableModes = readAvailableModes(setup?.modes);
    const live: Live = {
      threadId: input.sessionId,
      childKey,
      subagents: new AcpSubagents(),
      acp,
      acpSessionId,
      cwd: input.cwd,
      appMcpKey: appMcpKey(input.appMcp),
      appMcpName: input.appMcp?.name.trim() || undefined,
      modelConfigId: extractModelConfigId(configOptions),
      configOptions,
      availableModes,
      autoModeUnavailable: false,
      muteUpdates: didLoad,
      cancelled: false,
      stale: false,
      runtimeMode: input.runtimeMode,
      planning: input.intent === "plan" || input.runtimeMode === "read-only",
      onEvent: input.onEvent,
      approvals: new Map(),
      questions: new Map(),
      visibleQuestionId: null,
      usedRequestIds: new Set(),
      nextRequestId: 1,
      trailingPrompts: [],
      promptInFlight: false,
      turnActive: false,
      stallNotified: false,
    };
    liveRef.current = live;
    liveByThread.set(input.sessionId, live);
    resumeByThread.set(input.sessionId, {
      acpSessionId,
      cwd: input.cwd,
    });
    // Registration ends before the first listener callback: a cancel reentered
    // from onEvent must take the live path, never abortPendingSetup — closing
    // this client now would orphan the just-published transport.
    clearPending();
    live.onEvent({
      type: "session.providerBound",
      providerSessionId: acpSessionId,
    });
    live.onEvent({ type: "session.started" });
    return live;
  } catch (error) {
    // Clean up only this generation's child — a successor may already own the
    // thread slot, so nothing here may touch the thread-keyed maps. A listener
    // that threw post-publish is the exception: drop the dead transport this
    // generation registered so the next send cannot reuse it.
    acp.close(error instanceof Error ? error : new Error(String(error)));
    unwatchChild(childKey);
    await killChild(childKey).catch(() => undefined);
    if (
      liveRef.current != null &&
      liveByThread.get(input.sessionId) === liveRef.current
    ) {
      liveByThread.delete(input.sessionId);
    }
    throw antigravityError(error);
  } finally {
    clearPending();
  }
}

async function applyModelSelection(
  live: Live,
  input: SendTurnInput,
): Promise<void> {
  const settings = input.modelSettings ?? {};
  const modelConfigId =
    live.modelConfigId === "provider" ? "model" : live.modelConfigId;
  const base = antigravityModelChoice(
    nativeModelId(input.model),
    live.configOptions.find((option) => option.id === modelConfigId),
  );
  if (base) {
    await setConfigOption(live, modelConfigId, base);
  }

  // Order canonical `effort` ahead of legacy aliases and apply each target
  // configId at most once so stale aliases cannot overwrite explicit effort or
  // touch `model` / `mode` / `provider`.
  const applied = new Set<string>([
    modelConfigId,
    live.modelConfigId,
    "provider",
    "model",
    "mode",
  ]);
  const entries = Object.entries(settings).sort(([a], [b]) => {
    const aCanonical = a.trim().toLowerCase() === "effort" ? 0 : 1;
    const bCanonical = b.trim().toLowerCase() === "effort" ? 0 : 1;
    return aCanonical - bCanonical;
  });
  for (const [settingId, value] of entries) {
    const configId = resolveSettingConfigId(live.configOptions, settingId);
    if (!configId || applied.has(configId)) continue;
    applied.add(configId);
    await setConfigOption(live, configId, value);
  }
}

async function applyRuntimeMode(
  live: Live,
  runtimeMode: RuntimeMode,
  planning = false,
): Promise<void> {
  const modeId =
    !planning && runtimeMode === "full-access" && live.autoModeUnavailable
      ? antigravityFullAccessFallbackMode(live.availableModes)
      : antigravityModeId(runtimeMode, planning, live.availableModes);
  // Fail closed: a rejected downgrade must not leave a prior auto mode active.
  try {
    await live.acp.request(
      "session/set_mode",
      {
        sessionId: live.acpSessionId,
        modeId,
      },
      CONTROL_TIMEOUT_MS,
    );
  } catch (error) {
    if (
      planning ||
      runtimeMode !== "full-access" ||
      modeId !== "auto" ||
      live.cancelled ||
      isTimeout(error) ||
      isTransportFailure(error)
    ) {
      throw error;
    }
    const fallbackMode = antigravityFullAccessFallbackMode(live.availableModes);
    await live.acp.request(
      "session/set_mode",
      {
        sessionId: live.acpSessionId,
        modeId: fallbackMode,
      },
      CONTROL_TIMEOUT_MS,
    );
    live.autoModeUnavailable = true;
  }
}

async function setConfigOption(
  live: Live,
  configId: string,
  value: string | boolean,
): Promise<void> {
  const current = live.configOptions.find((option) => option.id === configId);
  // session/set_config_option is only valid for options the session itself
  // advertised via configOptions — sending an unadvertised id is a protocol
  // violation the provider may reject or ignore unpredictably.
  if (!current) return;
  // Boolean options take the typed {type:"boolean", value:boolean} variant;
  // everything else is a value-id string (the wire default when type absent).
  const isBool = current.type === "boolean";
  if (
    isBool &&
    typeof value !== "boolean" &&
    value !== "true" &&
    value !== "false"
  ) {
    // A boolean option can only carry a boolean — a stray string (e.g. a model
    // id that resolved here by accident) must not be coerced into `false`.
    return;
  }
  const boolValue = value === true || value === "true";
  let resolvedValue: string | boolean = isBool ? boolValue : String(value);
  // A level this model lacks (agy rejects xhigh on Carbon with -32602) runs at
  // the nearest one it offers. Other values go as asked, so agy reports them.
  const isEffort =
    current.category === "thought_level" || isAntigravityEffortKey(configId);
  if (
    !isBool &&
    isEffort &&
    current.choices?.length &&
    !current.choices.includes(String(resolvedValue))
  ) {
    const nearest = nearestAntigravityEffort(String(resolvedValue), current.choices);
    if (!nearest) return;
    resolvedValue = nearest;
  }
  const already = isBool
    ? current.currentValue === resolvedValue
    : String(current.currentValue ?? "") === String(resolvedValue);
  if (already) return;

  const params: Record<string, unknown> = {
    sessionId: live.acpSessionId,
    configId,
    value: resolvedValue,
  };
  if (isBool) params.type = "boolean";
  const result = await live.acp.request<SessionSetupResult>(
    "session/set_config_option",
    params,
    CONTROL_TIMEOUT_MS,
  );
  if (Array.isArray(result?.configOptions)) {
    live.configOptions = readConfigOptions(result.configOptions);
    live.modelConfigId = extractModelConfigId(live.configOptions);
  }
}

function canPollAntigravitySwarm(): boolean {
  return (
    typeof window !== "undefined" &&
    "__TAURI_INTERNALS__" in window &&
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ != null
  );
}

async function prompt(live: Live, input: SendTurnInput): Promise<void> {
  let accumulatedMetrics: TurnMetrics | null = null;
  let lastSwarmFingerprint = "";
  let swarmPollInFlight = false;
  let swarmSettled = false;
  const swarmEnabled = canPollAntigravitySwarm();
  const emitSwarm = (
    swarm: Awaited<ReturnType<typeof fetchAntigravitySwarm>>,
  ) => {
    if (!swarm) return;
    const fingerprint = JSON.stringify(swarm);
    if (fingerprint === lastSwarmFingerprint) return;
    lastSwarmFingerprint = fingerprint;
    live.onEvent({ type: "swarm.updated", swarm });
  };
  const pollSwarm = () => {
    if (swarmPollInFlight || swarmSettled || !live.acpSessionId) return;
    swarmPollInFlight = true;
    const sessionId = live.acpSessionId;
    void fetchAntigravitySwarm(sessionId, true)
      .then((swarm) => {
        if (swarmSettled || live.cancelled) return;
        emitSwarm(swarm);
      })
      .finally(() => {
        swarmPollInFlight = false;
      });
  };
  const swarmTimer = swarmEnabled ? setInterval(pollSwarm, 800) : undefined;
  try {
    const blocks = antigravityPromptBlocks(input.text, input.attachments);
    if (blocks.length === 0) return;
    live.promptInFlight = true;
    noteActivity(live);
    let currentPrompt: Promise<unknown> = live.acp.request("session/prompt", {
      sessionId: live.acpSessionId,
      prompt: blocks,
    });
    currentPrompt.catch(() => undefined);
    input.onAccepted?.();

    for (;;) {
      const result = await currentPrompt;
      const stopReason = asRecord(result)?.stopReason;
      if (live.cancelled || stopReason === "cancelled") {
        if (live.trailingPrompts.length > 0) live.stale = true;
        rejectTrailingPrompts(live, new Error("Antigravity turn cancelled"));
        return;
      }
      // A fulfilled request is not necessarily a normal end: refusals,
      // truncations, and provider-specific reasons all surface as errors.
      if (stopReason != null && stopReason !== "end_turn") {
        const message = `Antigravity ended the turn (${String(stopReason)}).`;
        if (live.trailingPrompts.length > 0) live.stale = true;
        rejectTrailingPrompts(live, new Error(message));
        live.onEvent({
          type: "session.error",
          message,
        });
        return;
      }
      const segmentMetrics = turnMetricsFromPromptResult(result);
      if (segmentMetrics) {
        accumulatedMetrics = accumulateTurnMetrics(
          accumulatedMetrics,
          segmentMetrics,
        );
        if (accumulatedMetrics) {
          live.onEvent({ type: "turn.metrics", ...accumulatedMetrics });
        }
      }
      if (live.cancelled) return;
      // When a mid-turn steer arrives, agy resolves the prior session/prompt
      // immediately with `end_turn` and streams the steered continuation under
      // the new request id. Promote the queued steer to keep this turn open.
      // An open `ask_question` stays open: the continuation is the same agent
      // run, still waiting on that elicitation, and closing the card without a
      // reply would leave agy blocked with nothing for the user to answer.
      const next = live.trailingPrompts.shift();
      if (!next) break;
      next.promoted = true;
      next.accept();
      live.promptInFlight = true;
      noteActivity(live);
      currentPrompt = next.response;
    }

    live.onEvent({ type: "message.completed" });
    live.onEvent({ type: "reasoning.completed" });
  } catch (error) {
    if (live.cancelled) {
      rejectTrailingPrompts(live, new Error("Antigravity turn cancelled"));
      return;
    }
    const failure = antigravityError(error);
    rejectTrailingPrompts(live, failure);
    live.onEvent({
      type: "session.error",
      message: failure.message,
    });
    throw failure;
  } finally {
    if (swarmTimer) clearInterval(swarmTimer);
    swarmSettled = true;
    if (swarmEnabled && !live.cancelled && live.acpSessionId) {
      const sessionId = live.acpSessionId;
      void fetchAntigravitySwarm(sessionId, false).then((swarm) => {
        if (!live.cancelled) emitSwarm(swarm);
      });
    }
    live.promptInFlight = false;
    settlePendingQuestions(live, { sendWireCancel: false });
    rejectTrailingPrompts(
      live,
      new TurnNotReadyError("No active Antigravity turn to steer"),
    );
    if (live.watchdog) {
      clearTimeout(live.watchdog);
      live.watchdog = undefined;
    }
  }
}

function handleNotification(live: Live, method: string, params: unknown) {
  if (method !== "session/update") return;
  const rec = asRecord(params);
  const update = asRecord(rec?.update) ?? rec;
  // Config state stays fresh even while the transcript is muted — a stale
  // currentValue would resend set_config_option for a value already applied.
  if (
    update?.sessionUpdate === "config_option_update" &&
    Array.isArray(update.configOptions)
  ) {
    live.configOptions = readConfigOptions(update.configOptions);
    live.modelConfigId = extractModelConfigId(live.configOptions);
  }
  if (live.muteUpdates) return;
  for (const event of live.subagents.route(params, eventsFromAcpUpdate(params))) {
    live.onEvent(event);
  }
}

function allocateRequestId(live: Live, wireId: JsonRpcId): number {
  if (
    typeof wireId === "number" &&
    Number.isSafeInteger(wireId) &&
    wireId >= 0 &&
    !live.usedRequestIds.has(wireId)
  ) {
    live.usedRequestIds.add(wireId);
    return wireId;
  }
  while (live.usedRequestIds.has(live.nextRequestId)) {
    live.nextRequestId += 1;
  }
  const requestId = live.nextRequestId;
  live.nextRequestId += 1;
  live.usedRequestIds.add(requestId);
  return requestId;
}

async function handleRequest(
  live: Live,
  wireId: JsonRpcId,
  method: string,
  params: unknown,
) {
  if (method === "session/request_permission") {
    await handlePermission(live, wireId, params);
    return;
  }
  if (method === "elicitation/create") {
    await handleElicitation(live, wireId, params);
    return;
  }
  // Propagate: the caller turns a failed response write into a transport
  // failure for the active generation, so the provider cannot wedge waiting
  // for a reply that never left the pipe.
  await live.acp.respondError(wireId, {
    code: -32601,
    message: `Method not found: ${method}`,
  });
}

async function handleElicitation(
  live: Live,
  wireId: JsonRpcId,
  params: unknown,
) {
  if (!live.promptInFlight || live.cancelled || live.muteUpdates) {
    if (live.cancelled) {
      if (!live.acp.isClosed) {
        await live.acp
          .respond(wireId, { action: "cancel" })
          .catch(() => undefined);
      }
    } else {
      await live.acp.respond(wireId, { action: "cancel" });
    }
    return;
  }
  const request = elicitationRequestFromAcp(params);
  if (!request) {
    await live.acp.respond(wireId, { action: "decline" });
    return;
  }
  const requestId = allocateRequestId(live, wireId);
  let resolved = false;
  let resolvePending!: (reply: UserQuestionReply) => void;
  const pending = new Promise<UserQuestionReply>((resolve) => {
    resolvePending = resolve;
  });
  const entry: PendingQuestion = {
    event: {
      type: "question.asked",
      requestId,
      title: request.title,
      questions: request.questions,
      ...(request.callId ? { callId: request.callId } : {}),
    },
    shown: false,
    suppressWire: false,
    resolve: (value, suppressWire = false) => {
      if (resolved) return;
      resolved = true;
      entry.suppressWire = suppressWire;
      resolvePending(value);
    },
  };
  let reply: UserQuestionReply;
  try {
    live.questions.set(requestId, entry);
    showNextQuestion(live);
    reply = await pending;
  } finally {
    live.questions.delete(requestId);
    if (live.visibleQuestionId === requestId) {
      live.visibleQuestionId = null;
    }
  }
  // The question wait itself was user time; restart the stall clock.
  noteActivity(live);
  // Close the prompt if it was shown — even a cancelled/exited turn must not
  // leave a pending question rendered as actionable.
  if (entry.shown) {
    live.onEvent({
      type: "question.resolved",
      requestId,
      decision: reply.kind,
    });
  }
  if (!live.cancelled && live.promptInFlight) {
    showNextQuestion(live);
  }
  if (entry.suppressWire) return;
  const response = live.cancelled
    ? { action: "cancel" as const }
    : elicitationResponseFromReply(reply, request.questions, request.otherKeys);
  if (live.cancelled) {
    if (!live.acp.isClosed) {
      await live.acp.respond(wireId, response).catch(() => undefined);
    }
  } else {
    await live.acp.respond(wireId, response);
  }
}

async function handlePermission(
  live: Live,
  wireId: JsonRpcId,
  params: unknown,
) {
  const request = permissionRequestFromAcp(params);
  // Protocol replies always flow; UI events are gated on the turn still being
  // live so a cancelled run cannot leave approval cards behind.
  if (
    request.callId &&
    live.promptInFlight &&
    !live.cancelled &&
    !live.muteUpdates
  ) {
    live.onEvent({
      type: "tool.updated",
      callId: request.callId,
      title: request.title,
      kind: request.kind,
      preview: request.preview,
    });
  }
  const readOnlyApp = isReadOnlyAcpAppPermission(params, live.appMcpName);
  let optionId: string | null;
  if (
    !live.promptInFlight ||
    live.cancelled ||
    live.muteUpdates ||
    request.optionIds.length === 0
  ) {
    optionId = null;
  } else if (live.planning || live.runtimeMode === "read-only") {
    const kind = (request.kind ?? "").toLowerCase();
    if (readOnlyApp) {
      optionId =
        oneTimeAcpAllowOptionId(request.optionIds, request.optionKinds) ??
        permissionOptionId("deny", request.optionIds, request.optionKinds);
    } else {
      const allow =
        kind === "read" ||
        kind === "search" ||
        (live.runtimeMode === "read-only" && kind === "fetch");
      optionId = permissionOptionId(
        allow ? "allow" : "deny",
        request.optionIds,
        request.optionKinds,
      );
    }
  } else {
    optionId =
      (readOnlyApp
        ? oneTimeAcpAllowOptionId(request.optionIds, request.optionKinds)
        : null) ??
      autoPermissionOption(
        live.runtimeMode,
        request.kind,
        request.optionIds,
        request.optionKinds,
      );
    if (!optionId) {
      const requestId = allocateRequestId(live, wireId);
      const pending = new Promise<ApprovalReply>((resolve) => {
        live.approvals.set(requestId, resolve);
      });
      live.onEvent({
        type: "approval.requested",
        requestId,
        title: request.title,
        kind: request.kind,
        callId: request.callId,
        preview: request.preview,
        ...(permissionCanRemember(request.optionIds, request.optionKinds)
          ? { canRemember: true }
          : {}),
      });
      const decision = await pending;
      live.approvals.delete(requestId);
      // The approval wait itself was the silence; restart the stall clock.
      noteActivity(live);
      // Always close the card — even a cancelled/exited turn must not leave a
      // pending approval rendered as actionable.
      live.onEvent({
        type: "approval.resolved",
        requestId,
        decision: decision === "session" ? "allow" : decision,
      });
      optionId = live.cancelled ? null : permissionOptionId(
        decision, request.optionIds, request.optionKinds,
      );
    }
  }
  await live.acp.respond(wireId, {
    outcome: optionId
      ? { outcome: "selected", optionId }
      : { outcome: "cancelled" },
  });
}
