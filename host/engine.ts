import { createHash, randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { renameHostWorktreeBranch, resolveHostWorktree } from "./git-worktrees";
import {
  applyHarnessEvent,
  stopStreaming,
} from "../src/integrations/harness/core/apply";
import { TurnSpeedTracker } from "../src/integrations/harness/core/streamSpeed";
import { resolveModel } from "../src/features/sessions/model/models";
import {
  isVisionImage,
  sniffImageMime,
} from "../src/features/sessions/model/attachments";
import {
  TurnNotReadyError,
  type AppMcpServerSpec,
  type HarnessEvent,
  type HarnessSessionInput,
  type SteerTurnInput,
} from "../src/integrations/harness/core/types";
import {
  HARNESS_LABEL,
  RUNTIME_MODES,
  canReplaceSessionTitle,
  formatSessionTitle,
  titleFromPrompt,
  type Session,
} from "../src/features/sessions/model/session";
import { namedWorktreeBranch } from "../src/features/source-control/model/worktrees";
import {
  isRemoteProvider,
  type HostBlock,
  type HostCommand,
  type HostSession,
  type CommandReceipt,
  type RemoteHandoff,
  type RemoteProvider,
} from "../src/features/connections/model/protocol";
import {
  continuationTitle,
  handoffTurnCard,
  wrapHandoffPrompt,
} from "../src/features/sessions/model/handoff";
import { CONTINUE_PROMPT } from "../src/features/sessions/model/inFlight";
import type { HostProvider } from "./providers";
import { CHATS_PROJECT_ID, HostStore, isChatsProjectId } from "./store";
import { parseRemoteAttachments, resolveAttachments } from "./attachments";

// Streamed output is written in batches. Anything a user may need to act on
// (approvals, questions, errors, completion) is written immediately.
const FLUSH_MS = 120;
const BATCHED = new Set<string>([
  "message.delta",
  "reasoning.delta",
  "tool.updated",
  "agent.step",
  "status",
]);

const text = (value: unknown, label: string, max = 128): string => {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > max ||
    value.includes("\0")
  )
    throw new Error(`Invalid ${label}`);
  return value;
};

function modelSettings(value: unknown): Record<string, string> {
  if (value == null) return {};
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid model settings");
  const entries = Object.entries(value);
  if (
    entries.length > 20 ||
    entries.some(
      ([key, setting]) =>
        !/^[a-zA-Z][a-zA-Z0-9]{0,63}$/.test(key) ||
        typeof setting !== "string" ||
        setting.length > 128 ||
        setting.includes("\0"),
    )
  )
    throw new Error("Invalid model settings");
  return Object.fromEntries(entries) as Record<string, string>;
}

function parseHandoff(value: unknown): RemoteHandoff {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid handoff");
  const v = value as Record<string, unknown>;
  if (!isRemoteProvider(v.from)) throw new Error("Invalid handoff provider");
  if (
    typeof v.brief !== "string" ||
    v.brief.length > 64_000 ||
    v.brief.includes("\0")
  )
    throw new Error("Invalid handoff");
  if (
    v.files !== undefined &&
    (typeof v.files !== "number" ||
      !Number.isInteger(v.files) ||
      v.files < 0 ||
      v.files > 100_000)
  )
    throw new Error("Invalid handoff");
  return {
    from: v.from,
    brief: v.brief,
    ...(v.source !== undefined
      ? { source: text(v.source, "handoff source", 500) }
      : {}),
    ...(v.sourceId !== undefined
      ? { sourceId: text(v.sourceId, "handoff source ID") }
      : {}),
    ...(v.files ? { files: v.files as number } : {}),
  };
}

export function parseCommand(input: unknown): HostCommand {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("Invalid command");
  const v = input as Record<string, unknown>;
  const commandId = text(v.commandId, "command ID");
  if (v.type === "create") {
    if (
      !isRemoteProvider(v.harness) ||
      !RUNTIME_MODES.includes(v.runtimeMode as never)
    )
      throw new Error("Invalid provider or permission mode");
    if (
      v.autoWorktreeBranch !== undefined &&
      (v.worktreeCwd === undefined ||
        typeof v.autoWorktreeBranch !== "string" ||
        !/^mc\/[a-z0-9]{8}$/.test(v.autoWorktreeBranch))
    )
      throw new Error("Invalid automatically created worktree branch");
    let title: string | undefined;
    if (v.title !== undefined) {
      title = text(v.title, "session title", 200).trim();
    }
    let agentOf: { sessionId: string; name: string } | undefined;
    if (v.agentOf !== undefined) {
      if (
        !v.agentOf ||
        typeof v.agentOf !== "object" ||
        Array.isArray(v.agentOf)
      )
        throw new Error("Invalid agent parent reference");
      const ref = v.agentOf as Record<string, unknown>;
      const parentId = text(ref.sessionId, "lead session ID");
      const agentName = text(ref.name, "agent name", 32);
      if (!/^[a-z][a-z0-9_-]{0,31}$/.test(agentName))
        throw new Error("Invalid agent name");
      agentOf = { sessionId: parentId, name: agentName };
    }
    if (v.orchestrator !== undefined && typeof v.orchestrator !== "boolean")
      throw new Error("Invalid orchestrator flag");
    return {
      type: "create",
      commandId,
      projectId: text(v.projectId, "project ID"),
      ...(v.worktreeCwd !== undefined
        ? { worktreeCwd: text(v.worktreeCwd, "working copy", 4096) }
        : {}),
      ...(v.autoWorktreeBranch !== undefined
        ? { autoWorktreeBranch: v.autoWorktreeBranch as string }
        : {}),
      harness: v.harness,
      model: text(v.model, "model", 200),
      ...(v.modelSettings !== undefined
        ? { modelSettings: modelSettings(v.modelSettings) }
        : {}),
      runtimeMode: v.runtimeMode as Session["runtimeMode"],
      ...(title !== undefined ? { title } : {}),
      ...(agentOf ? { agentOf } : {}),
      ...(v.orchestrator === true ? { orchestrator: true } : {}),
    };
  }
  const sessionId = text(v.sessionId, "session ID");
  if (v.type === "configure") {
    if (!RUNTIME_MODES.includes(v.runtimeMode as never))
      throw new Error("Invalid permission mode");
    return {
      type: "configure",
      commandId,
      sessionId,
      model: text(v.model, "model", 200),
      modelSettings: modelSettings(v.modelSettings),
      runtimeMode: v.runtimeMode as Session["runtimeMode"],
    };
  }
  if (v.type === "compact") return { type: "compact", commandId, sessionId };
  if (v.type === "send" || v.type === "draft") {
    const attachments = parseRemoteAttachments(v.attachments);
    if (v.handoff !== undefined && v.type !== "send")
      throw new Error("Invalid handoff");
    const handoff =
      v.handoff !== undefined ? parseHandoff(v.handoff) : undefined;
    if (
      typeof v.text !== "string" ||
      v.text.length > 256_000 ||
      v.text.includes("\0") ||
      (!v.text.trim() &&
        attachments.length === 0 &&
        !handoff &&
        !(v.type === "send" && v.draftBlockId !== undefined))
    )
      throw new Error("Invalid prompt");
    if (
      v.type === "send" &&
      v.intent !== undefined &&
      !["default", "plan", "build"].includes(String(v.intent))
    )
      throw new Error("Invalid turn intent");
    if (
      v.mode !== undefined &&
      (v.type !== "send" ||
        !["default", "plan", "orchestrator"].includes(String(v.mode)))
    )
      throw new Error("Invalid turn mode");
    if (
      v.planBlockId !== undefined &&
      (v.type !== "send" || v.intent !== "build")
    )
      throw new Error("Invalid plan build");
    if (
      v.context !== undefined &&
      (v.type !== "send" ||
        typeof v.context !== "string" ||
        v.context.length > 64_000 ||
        v.context.includes("\0"))
    )
      throw new Error("Invalid turn context");
    if (
      v.appAccess !== undefined &&
      (v.type !== "send" || typeof v.appAccess !== "boolean")
    )
      throw new Error("Invalid app access");
    if (
      v.internal !== undefined &&
      (v.type !== "send" || typeof v.internal !== "boolean")
    )
      throw new Error("Invalid internal flag");
    if (
      v.origin !== undefined &&
      (v.type !== "send" || v.origin !== "orchestration")
    )
      throw new Error("Invalid turn origin");
    return {
      type: v.type,
      commandId,
      sessionId,
      text: v.text,
      ...(attachments.length ? { attachments } : {}),
      ...(v.type === "send" && v.intent
        ? { intent: v.intent as "default" | "plan" | "build" }
        : {}),
      ...(v.type === "send" && v.mode
        ? { mode: v.mode as "default" | "plan" | "orchestrator" }
        : {}),
      ...(v.type === "send" && v.draftBlockId !== undefined
        ? { draftBlockId: text(v.draftBlockId, "draft block ID") }
        : {}),
      ...(v.type === "send" && v.planBlockId !== undefined
        ? { planBlockId: text(v.planBlockId, "plan block ID") }
        : {}),
      ...(handoff ? { handoff } : {}),
      ...(v.type === "send" && typeof v.context === "string" && v.context.trim()
        ? { context: v.context }
        : {}),
      ...(v.type === "send" && v.appAccess !== undefined
        ? { appAccess: v.appAccess }
        : {}),
      ...(v.type === "send" && v.internal === true ? { internal: true } : {}),
      ...(v.type === "send" && v.origin === "orchestration"
        ? { origin: "orchestration" as const }
        : {}),
    };
  }
  if (v.type === "removeDraft")
    return {
      type: "removeDraft",
      commandId,
      sessionId,
      draftBlockId: text(v.draftBlockId, "draft block ID"),
    };
  const runId = text(v.runId, "run ID");
  if (v.type === "cancel")
    return { type: "cancel", commandId, sessionId, runId };
  if (v.type === "steer") {
    const attachments = parseRemoteAttachments(v.attachments);
    if (
      typeof v.text !== "string" ||
      v.text.length > 256_000 ||
      v.text.includes("\0") ||
      (!v.text.trim() && attachments.length === 0)
    )
      throw new Error("Invalid prompt");
    if (v.internal !== undefined && typeof v.internal !== "boolean")
      throw new Error("Invalid internal flag");
    if (v.origin !== undefined && v.origin !== "orchestration")
      throw new Error("Invalid turn origin");
    return {
      type: "steer",
      commandId,
      sessionId,
      runId,
      text: v.text,
      ...(attachments.length ? { attachments } : {}),
      ...(v.internal === true ? { internal: true } : {}),
      ...(v.origin === "orchestration"
        ? { origin: "orchestration" as const }
        : {}),
    };
  }
  if (!Number.isSafeInteger(v.requestId) || Number(v.requestId) < 0)
    throw new Error("Invalid request ID");
  const requestId = Number(v.requestId);
  if (
    v.type === "approve" &&
    (v.decision === "allow" ||
      v.decision === "deny" ||
      v.decision === "session")
  )
    return {
      type: "approve",
      commandId,
      sessionId,
      runId,
      requestId,
      decision: v.decision,
    };
  if (v.type === "answer") {
    const reply = v.reply as
      { kind?: string; answers?: unknown; custom?: unknown } | undefined;
    if (reply?.kind === "skipped")
      return {
        type: "answer",
        commandId,
        sessionId,
        runId,
        requestId,
        reply: { kind: "skipped" },
      };
    if (
      reply?.kind === "answered" &&
      reply.answers &&
      typeof reply.answers === "object" &&
      !Array.isArray(reply.answers)
    ) {
      const entries = Object.entries(reply.answers);
      if (
        entries.length > 50 ||
        entries.some(
          ([key, value]) =>
            key.length > 200 ||
            !Array.isArray(value) ||
            value.length > 50 ||
            value.some((x) => typeof x !== "string" || x.length > 10_000),
        )
      )
        throw new Error("Invalid question answers");
      if (
        reply.custom != null &&
        (typeof reply.custom !== "object" ||
          Array.isArray(reply.custom) ||
          Object.values(reply.custom).some(
            (x) => typeof x !== "string" || x.length > 10_000,
          ))
      )
        throw new Error("Invalid custom answers");
      return {
        type: "answer",
        commandId,
        sessionId,
        runId,
        requestId,
        reply: {
          kind: "answered",
          answers: Object.fromEntries(entries),
          ...(reply.custom
            ? { custom: reply.custom as Record<string, string> }
            : {}),
        },
      };
    }
  }
  throw new Error("Unsupported command");
}

/** Desktop instructions go to the agent ahead of the user's text. The
 * transcript keeps only what the user wrote. */
function withContext(context: string | undefined, text: string): string {
  return context ? `${context}\n\n${text}` : text;
}

/** The model a user message was written to, for its transcript label. */
function turnModel(
  session: Session,
): NonNullable<Session["blocks"][number]["turnModel"]> {
  const model = resolveModel(session.harness, session.model);
  return {
    harness: session.harness,
    id: session.model,
    name:
      model.id === session.model
        ? model.name
        : session.model.replace(/^[^:]+:/, ""),
  };
}

/** Inlines images a provider can see; other files go by path. */
function providerAttachments(
  attachments: Session["blocks"][number]["attachments"] = [],
): Session["blocks"][number]["attachments"] {
  return attachments.map((file) => {
    if (
      !(isVisionImage(file.mimeType) && file.path && file.size <= 20 * 1024 * 1024)
    ) {
      return file;
    }
    const bytes = readFileSync(file.path);
    return {
      ...file,
      mimeType: sniffImageMime(bytes) ?? file.mimeType,
      data: bytes.toString("base64"),
    };
  });
}

export type PrepareSendResult = {
  context?: string;
  appAccess?: boolean;
  intent?: "default" | "plan" | "build";
  appMcp?: AppMcpServerSpec;
};

export type HostEngineOptions = {
  /** How long a clean idle provider stays warm before stopping (ms). 0 disables pooling. */
  idleProviderTtlMs?: number;
  /** Maximum number of warm idle provider sessions kept alive concurrently. */
  maxIdleProviders?: number;
};

export type HostEngineHooks = {
  onCreate?: (
    saved: HostSession,
    command: Extract<HostCommand, { type: "create" }>,
  ) => void;
  prepareSend?: (
    session: HostSession,
    command: Extract<HostCommand, { type: "send" }>,
  ) => PrepareSendResult;
  onUserMessage?: (sessionId: string) => void;
  /** Whether this session drives agents through the app CLI, which reaches
   *  the host over loopback; sandboxes that deny network need to allow it. */
  controlsAgents?: (sessionId: string) => boolean;
  /** Whether this session is locked to read-only mode (e.g. a read-only agent). */
  isReadOnlySession?: (sessionId: string) => boolean;
  /** What became of a mid-turn message: the agent took it (or it ran as the
   *  next turn), or it never reached the agent because the turn was stopped
   *  or ended badly. */
  onSteerOutcome?: (
    sessionId: string,
    commandId: string,
    outcome: SteerOutcome,
  ) => void;
};

export type SteerOutcome = "delivered" | "stopped" | "failed";

/** A mid-turn message the agent has not taken yet. */
type HeldSteer = {
  commandId: string;
  /** Sent by MonoCode (an orchestration update), not typed by the user. */
  internal: boolean;
  input: SteerTurnInput;
  text: string;
  attachments: Session["blocks"][number]["attachments"];
};

type ActiveRun = {
  runId: string;
  done: Promise<void>;
  cancelled: boolean;
  persistenceFailed: boolean;
  evictAfterRun: boolean;
  /** First non-empty `session.error` emitted by the provider during this run. */
  providerError?: string;
  provider: HostProvider;
  /** The agent finished its turn; the run is only stopping its process. */
  ended: boolean;
  /** Messages the agent could not take yet, oldest first. */
  held: HeldSteer[];
  delivering: boolean;
  retry?: ReturnType<typeof setTimeout>;
  /** The turn's app grant and launch options, which a continuation of held messages keeps. */
  appAccess: boolean;
  appAccessDeviceId?: string;
  intent?: "default" | "plan" | "build";
  controlsAgents: boolean;
  appMcp?: AppMcpServerSpec;
};

type IdleProviderEntry = {
  harness: RemoteProvider;
  key: string;
  timer: ReturnType<typeof setTimeout>;
  lastUsedAt: number;
};

const DEFAULT_IDLE_PROVIDER_TTL_MS = 5 * 60_000;
const DEFAULT_MAX_IDLE_PROVIDERS = 16;

function canonicalRecord(
  record: Record<string, string> | undefined,
): Array<[string, string]> {
  return Object.entries(record ?? {}).sort(([a], [b]) => a.localeCompare(b));
}

function appMcpFingerprint(appMcp?: AppMcpServerSpec): unknown {
  if (!appMcp) return null;
  return {
    name: appMcp.name,
    command: appMcp.command,
    args: appMcp.args,
    env: canonicalRecord(appMcp.env),
    autoApprove: appMcp.autoApprove === true,
  };
}

function launchFingerprint(input: {
  harness: string;
  cwd: string;
  runtimeMode: string;
  model: string;
  modelSettings?: Record<string, string>;
  intent?: "default" | "plan" | "build";
  controlsAgents: boolean;
  appMcp?: AppMcpServerSpec;
}): string {
  return JSON.stringify({
    harness: input.harness,
    cwd: input.cwd,
    runtimeMode: input.runtimeMode,
    model: input.model,
    modelSettings: canonicalRecord(input.modelSettings),
    intent: input.intent ?? "default",
    controlsAgents: input.controlsAgents,
    appMcp: appMcpFingerprint(input.appMcp),
  });
}

/** A steer for a turn whose agent has finished. Clients send it as the next
 *  turn instead; the agent would never read it. */
export const TURN_FINISHED_ERROR =
  "This turn has finished. Send the message as a new turn.";
const STEER_RETRY_MS = 400;

/** How long streamed output waits before it is written. A large session costs
 *  more to serialize on each write, so it is written less often. */
export function flushDelay(savedBytes: number): number {
  const scaled = FLUSH_MS + Math.floor(savedBytes / 8192);
  return Math.min(600, Math.max(FLUSH_MS, scaled));
}

export class HostEngine {
  private switchingProjects = new Set<string>();
  private projectQueues = new Map<string, Promise<unknown>>();
  private hooks?: HostEngineHooks;
  private running = new Map<string, ActiveRun>();
  private readonly idleProviderTtlMs: number;
  private readonly maxIdleProviders: number;
  private idleProviders = new Map<string, IdleProviderEntry>();
  private evictingProviders = new Map<string, Promise<void>>();
  private resolvedModels = new Map<string, string>();
  private stopSessionListener?: () => void;
  /** Running sessions, including streamed events not yet written to disk. */
  private live = new Map<
    string,
    {
      value: HostSession;
      events: HarnessEvent[];
      timer?: ReturnType<typeof setTimeout>;
      speed: TurnSpeedTracker;
    }
  >();
  private retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private closing = false;

  constructor(
    readonly store: HostStore,
    private readonly providers: Partial<Record<RemoteProvider, HostProvider>>,
    options?: HostEngineOptions,
  ) {
    this.idleProviderTtlMs = Math.max(
      0,
      options?.idleProviderTtlMs ?? DEFAULT_IDLE_PROVIDER_TTL_MS,
    );
    this.maxIdleProviders = Math.max(
      0,
      options?.maxIdleProviders ?? DEFAULT_MAX_IDLE_PROVIDERS,
    );
    // Provider dispatch is not transactional with SQLite. Never replay a send
    // automatically after a crash; its external effects may already exist.
    for (const value of store.sessions()) {
      if (value.status === "running") {
        this.save(
          this.settled(
            value,
            "interrupted",
            "Host restarted. This turn was interrupted; inspect its work before continuing.",
            value.updatedAt,
            "interrupt",
          ),
          { type: "interrupted" },
        );
      }
      if (value.session.providerSessionId)
        this.provider(value.session.harness).bind(
          value.session.id,
          value.session.providerSessionId,
          value.session.cwd,
        );
    }
    this.stopSessionListener = store.onSessionChange((id) => {
      if (!this.idleProviders.has(id) && !this.resolvedModels.has(id)) return;
      try {
        this.store.session(id);
      } catch {
        this.resolvedModels.delete(id);
        if (this.idleProviders.has(id)) {
          void this.evictProvider(id, { forget: true });
        }
      }
    });
  }

  /** Stops and evicts a session's warm idle provider process, if any. */
  async evictProvider(
    sessionId: string,
    options?: { forget?: boolean },
  ): Promise<void> {
    const active = this.running.get(sessionId);
    if (active) active.evictAfterRun = true;
    const entry = this.takeIdleProvider(sessionId);
    if (entry) {
      await this.evictIdleEntry(sessionId, entry, options?.forget === true);
      return;
    }
    await this.waitForEviction(sessionId);
  }

  /** Latest resolved model reported by the provider via `session.configChanged`, if any. */
  resolvedModel(sessionId: string): string | undefined {
    return this.resolvedModels.get(sessionId);
  }

  private takeIdleProvider(sessionId: string): IdleProviderEntry | undefined {
    const entry = this.idleProviders.get(sessionId);
    if (!entry) return undefined;
    this.idleProviders.delete(sessionId);
    clearTimeout(entry.timer);
    return entry;
  }

  private async stopProviderAndRebind(
    sessionId: string,
    harness: RemoteProvider,
    forget = false,
  ): Promise<void> {
    const provider = this.providers[harness];
    if (!provider) return;
    await provider.stop(sessionId).catch(() => undefined);
    if (forget || this.closing) return;
    try {
      const persisted = this.store.session(sessionId).session;
      if (persisted.providerSessionId) {
        provider.bind(sessionId, persisted.providerSessionId, persisted.cwd);
      }
    } catch {
      // Session was deleted; skip re-binding.
    }
  }

  private evictIdleEntry(
    sessionId: string,
    entry: IdleProviderEntry,
    forget = false,
  ): Promise<void> {
    clearTimeout(entry.timer);
    const previous = this.evictingProviders.get(sessionId);
    const eviction = (previous ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.stopProviderAndRebind(sessionId, entry.harness, forget))
      .finally(() => {
        if (this.evictingProviders.get(sessionId) === eviction) {
          this.evictingProviders.delete(sessionId);
        }
      });
    this.evictingProviders.set(sessionId, eviction);
    return eviction;
  }

  private async waitForEviction(sessionId: string): Promise<void> {
    while (this.evictingProviders.has(sessionId)) {
      await this.evictingProviders.get(sessionId);
    }
  }

  private parkIdleProvider(
    sessionId: string,
    harness: RemoteProvider,
    key: string,
  ): void {
    if (
      this.closing ||
      this.idleProviderTtlMs <= 0 ||
      this.maxIdleProviders <= 0
    ) {
      return;
    }
    const existing = this.takeIdleProvider(sessionId);
    if (existing && existing.harness !== harness) {
      void this.evictIdleEntry(sessionId, existing);
    }
    const timer = setTimeout(() => {
      void this.evictProvider(sessionId);
    }, this.idleProviderTtlMs);
    timer.unref?.();
    this.idleProviders.set(sessionId, {
      harness,
      key,
      timer,
      lastUsedAt: Date.now(),
    });
    while (this.idleProviders.size > this.maxIdleProviders) {
      const oldest = this.idleProviders.entries().next().value as
        | [string, IdleProviderEntry]
        | undefined;
      if (!oldest) break;
      const [oldestId, oldestEntry] = oldest;
      this.idleProviders.delete(oldestId);
      void this.evictIdleEntry(oldestId, oldestEntry);
    }
  }

  setHooks(hooks?: HostEngineHooks): void {
    this.hooks = hooks;
  }

  async openProject(path: string) {
    if (!isAbsolute(path) || path.includes("\0"))
      throw new Error("Choose an absolute directory path on the host");
    const cwd = await realpath(path);
    if (!(await stat(cwd)).isDirectory())
      throw new Error("Project path is not a directory");
    return this.store.addProject(cwd, basename(cwd));
  }

  /**
   * Unified per-project lock queue shared by `withIdleProject` and
   * `withUnswitchedProject`, so concurrent worktree creations and branch
   * switches strictly serialize without racing.
   */
  private enqueueProject<T>(
    projectId: string,
    task: () => Promise<T>,
  ): Promise<T> {
    const previous = this.projectQueues.get(projectId);
    const next = previous ? previous.then(task) : task();
    const settled = next.catch(() => undefined);
    this.projectQueues.set(projectId, settled);
    void settled.then(() => {
      if (this.projectQueues.get(projectId) === settled)
        this.projectQueues.delete(projectId);
    });
    return next;
  }

  async withIdleProject<T>(
    projectId: string,
    action: () => Promise<T>,
  ): Promise<T> {
    if (this.switchingProjects.has(projectId))
      throw new Error("A branch switch is already in progress");
    return this.enqueueProject(projectId, async () => {
      if (this.switchingProjects.has(projectId))
        throw new Error("A branch switch is already in progress");
      if (
        this.store
          .summaries(projectId)
          .some((session) => session.status === "running")
      )
        throw new Error(
          "Wait for running host sessions before switching branches",
        );
      this.switchingProjects.add(projectId);
      try {
        return await action();
      } finally {
        this.switchingProjects.delete(projectId);
      }
    });
  }

  /**
   * Agents' worktrees are made while their lead's turn runs, so this waits
   * only for a branch switch or other queued project lock, not for idle
   * sessions. Operations in one project run one at a time.
   */
  async withUnswitchedProject<T>(
    projectId: string,
    action: () => Promise<T>,
  ): Promise<T> {
    return this.enqueueProject(projectId, async () => {
      if (this.switchingProjects.has(projectId))
        throw new Error("A branch switch is in progress; retry after it");
      return action();
    });
  }

  /** Whether this session's running turn was granted app access. */
  appAccess(sessionId: string): boolean {
    const live = this.live.get(sessionId)?.value;
    if (live)
      return (
        live.status === "running" &&
        live.appAccess === true &&
        !live.agentOf
      );
    try {
      const saved = this.store.session(sessionId);
      return (
        saved.status === "running" &&
        saved.appAccess === true &&
        !saved.agentOf
      );
    } catch {
      return false;
    }
  }

  /** Desktop device ID bound to this session's running turn's app access, if any. */
  appAccessDeviceId(sessionId: string): string | undefined {
    const live = this.live.get(sessionId)?.value;
    if (live)
      return live.status === "running" && live.appAccess === true
        ? live.appAccessDeviceId
        : undefined;
    try {
      const saved = this.store.session(sessionId);
      return saved.status === "running" && saved.appAccess === true
        ? saved.appAccessDeviceId
        : undefined;
    } catch {
      return undefined;
    }
  }

  /** Whether a running turn of this provider can take another message. */
  /** Resolves once the session's current run, if any, has settled. */
  afterRun(id: string): Promise<void> {
    return this.running.get(id)?.done ?? Promise.resolve();
  }

  canSteer(id: RemoteProvider): boolean {
    return !!this.providers[id]?.steer;
  }

  private provider(id: string): HostProvider {
    const provider = this.providers[id as RemoteProvider];
    if (!provider) throw new Error(`${id} is not available on this host`);
    return provider;
  }

  private save(value: HostSession, event: unknown): HostSession {
    return this.store.transaction(() =>
      this.store.save(
        { ...value, revision: value.revision + 1, updatedAt: Date.now() },
        event,
      ),
    );
  }

  updateSession(id: string, patch: Parameters<HostStore["updateSession"]>[1]) {
    this.flush(id);
    const summary = this.store.updateSession(id, patch);
    const live = this.live.get(id);
    if (live) live.value = this.store.session(id);
    return summary;
  }

  /** Host sessions holding one of `harness`'s conversations, keyed by the
   * agent's session id. */
  providerSessions(
    harness: RemoteProvider,
  ): Map<string, { sessionId: string; projectId: string }> {
    const known = new Map<string, { sessionId: string; projectId: string }>();
    for (const projectId of [
      ...this.store.projects().map((project) => project.id),
      CHATS_PROJECT_ID,
    ])
      for (const session of this.store.summaries(projectId))
        if (session.harness === harness && session.providerSessionId)
          known.set(session.providerSessionId, {
            sessionId: session.id,
            projectId,
          });
    return known;
  }

  /**
   * Save a conversation started in this host's terminal as an idle host
   * session. It keeps the agent's session id, so the next turn resumes that
   * conversation. A conversation already held by a session opens that one.
   */
  adoptSession(
    projectId: string,
    session: Session,
  ): { sessionId: string; existing: boolean } {
    const providerSessionId = session.providerSessionId;
    if (!providerSessionId) throw new Error("Nothing to resume in that session");
    const provider = this.provider(session.harness);
    const project = this.store.project(projectId);
    if (this.switchingProjects.has(project.id))
      throw new Error("Wait for the branch switch to finish");
    const result = this.store.transaction(() => {
      const existing = this.providerSessions(
        session.harness as RemoteProvider,
      ).get(providerSessionId);
      if (existing) return { sessionId: existing.sessionId, existing: true };
      const now = Date.now();
      const saved = this.store.save(
        {
          projectId: project.id,
          revision: 1,
          status: "idle",
          createdAt:
            session.blocks.find((block) => block.startedAt)?.startedAt ?? now,
          updatedAt: now,
          session,
        },
        { type: "imported" },
      );
      return { sessionId: saved.session.id, existing: false };
    });
    if (!result.existing)
      provider.bind(result.sessionId, providerSessionId, session.cwd);
    return result;
  }

  private flush(id: string): void {
    const live = this.live.get(id);
    if (!live) return;
    clearTimeout(live.timer);
    live.timer = undefined;
    if (!live.events.length) return;
    const events = live.events;
    live.value = this.save(live.value, { type: "events", events });
    live.events = [];
  }

  private scheduledFlush(id: string, provider: HostProvider): void {
    try {
      this.flush(id);
    } catch (error) {
      const active = this.running.get(id);
      if (active) active.persistenceFailed = true;
      console.error(
        "Session persistence failed; stopping its provider:",
        error instanceof Error ? error.message : "unknown error",
      );
      void provider.stop(id);
    }
  }

  private retrySettlement(
    id: string,
    runId: string,
    provider: HostProvider,
  ): void {
    if (this.closing || this.retryTimers.has(id)) return;
    const timer = setTimeout(() => {
      this.retryTimers.delete(id);
      void (async () => {
        try {
          await provider.stop(id);
          this.flush(id);
          const latest = this.store.session(id);
          const outputRate = this.live.get(id)?.speed.finish(Date.now());
          if (latest.runId === runId && latest.status === "running")
            this.save(
              this.settled(
                latest,
                "interrupted",
                "Session storage failed during this turn. Inspect its work before continuing.",
                latest.updatedAt,
                undefined,
                outputRate,
              ),
              { type: "interrupted", reason: "persistence failure" },
            );
          this.live.delete(id);
          this.running.delete(id);
          if (latest.session.providerSessionId)
            provider.bind(
              id,
              latest.session.providerSessionId,
              latest.session.cwd,
            );
        } catch (error) {
          console.error(
            "Retrying session persistence:",
            error instanceof Error ? error.message : "unknown error",
          );
          this.retrySettlement(id, runId, provider);
        }
      })();
    }, 1_000);
    timer.unref?.();
    this.retryTimers.set(id, timer);
  }

  command(raw: unknown, options?: { deviceId?: string }): CommandReceipt {
    if (this.closing) throw new Error("Host is stopping");
    const command = parseCommand(raw);
    const signature = createHash("sha256")
      .update(JSON.stringify(command))
      .digest("hex");
    const previous = this.store.receipt(command.commandId, signature);
    if (previous) return previous;
    // Commands apply to the latest state, including batched stream output.
    if (command.type !== "create") this.flush(command.sessionId);
    let effect: ((saved: HostSession) => void) | undefined;
    const { receipt, saved } = this.store.transaction(() => {
      let value: HostSession;
      if (command.type === "create") {
        const project = this.store.project(command.projectId);
        if (this.switchingProjects.has(project.id))
          throw new Error("Wait for the branch switch to finish");
        this.provider(command.harness);
        if (
          isChatsProjectId(project.id) &&
          (command.worktreeCwd !== undefined ||
            command.autoWorktreeBranch !== undefined)
        )
          throw new Error("Chats do not support git worktrees");
        const cwd = isChatsProjectId(project.id)
          ? project.cwd
          : resolveHostWorktree(project.cwd, command.worktreeCwd);
        const now = Date.now();
        value = {
          projectId: project.id,
          autoWorktreeBranch: command.autoWorktreeBranch,
          ...(command.title ? { explicitTitle: true } : {}),
          ...(command.agentOf
            ? {
                agentOf: {
                  sessionId: command.agentOf.sessionId,
                  name: command.agentOf.name,
                },
              }
            : {}),
          ...(command.orchestrator && !command.agentOf
            ? { orchestrator: true }
            : {}),
          revision: 0,
          status: "idle",
          createdAt: now,
          updatedAt: now,
          session: {
            id: randomUUID(),
            cwd,
            harness: command.harness,
            model: command.model,
            runtimeMode: command.runtimeMode,
            modelSettings: command.modelSettings ?? {},
            title: command.title ?? "New remote session",
            ...(command.autoWorktreeBranch
              ? { branch: command.autoWorktreeBranch, worktreeCwd: cwd }
              : {}),
            blocks: [],
          },
        };
      } else {
        value = this.store.session(command.sessionId);
        if (
          (command.type === "send" || command.type === "compact") &&
          this.switchingProjects.has(value.projectId)
        )
          throw new Error("Wait for the branch switch to finish");
        const provider = this.provider(value.session.harness);
        if (command.type === "configure") {
          if (value.status === "running")
            throw new Error(
              "Wait for the current turn before changing settings",
            );
          const lockedReadOnly =
            (Boolean(value.agentOf) &&
              value.session.runtimeMode === "read-only") ||
            this.hooks?.isReadOnlySession?.(value.session.id) === true;
          if (lockedReadOnly && command.runtimeMode !== "read-only") {
            throw new Error(
              "Cannot change permission mode of a read-only agent",
            );
          }
          const modelChanged = value.session.model !== command.model;
          const configChanged =
            modelChanged ||
            value.session.runtimeMode !== command.runtimeMode ||
            JSON.stringify(canonicalRecord(value.session.modelSettings)) !==
              JSON.stringify(canonicalRecord(command.modelSettings));
          value = {
            ...value,
            session: {
              ...value.session,
              model: command.model,
              modelSettings: command.modelSettings,
              runtimeMode: command.runtimeMode,
            },
          };
          const sessionId = value.session.id;
          const shouldEvict = configChanged && this.idleProviders.has(sessionId);
          if (modelChanged || shouldEvict) {
            effect = () => {
              if (modelChanged) this.resolvedModels.delete(sessionId);
              if (shouldEvict) void this.evictProvider(sessionId);
            };
          }
        } else if (command.type === "draft") {
          if (
            value.status === "running" ||
            value.session.blocks.some((block) => block.draft)
          )
            throw new Error("This session cannot save another draft right now");
          const attachments = resolveAttachments(
            this.store,
            command.attachments ?? [],
          );
          value = {
            ...value,
            session: {
              ...value.session,
              title: value.session.blocks.length
                ? value.session.title
                : titleFromPrompt(
                    command.text,
                    value.session.harness,
                    attachments,
                  ),
              blocks: [
                ...value.session.blocks,
                {
                  id: command.commandId,
                  role: "user",
                  text: command.text,
                  ...(attachments.length ? { attachments } : {}),
                  draft: true,
                },
              ],
            },
          };
        } else if (command.type === "removeDraft") {
          const draft = value.session.blocks.find(
            (block) => block.id === command.draftBlockId && block.draft,
          );
          if (!draft) throw new Error("Draft not found");
          value = {
            ...value,
            session: {
              ...value.session,
              blocks: value.session.blocks.filter(
                (block) => block.id !== draft.id,
              ),
            },
          };
        } else if (command.type === "send" || command.type === "compact") {
          if (value.status === "running")
            throw new Error("This session is already running");
          if (command.type === "compact" && !provider.compact)
            throw new Error(
              "Context compaction is unavailable for this provider",
            );
          const draft =
            command.type === "send" && command.draftBlockId
              ? value.session.blocks.find(
                  (block) => block.id === command.draftBlockId && block.draft,
                )
              : undefined;
          if (command.type === "send" && command.draftBlockId && !draft)
            throw new Error("Draft not found");
          const plan =
            command.type === "send" && command.planBlockId
              ? value.session.blocks.find(
                  (block) =>
                    block.id === command.planBlockId && block.role === "plan",
                )
              : undefined;
          if (
            command.type === "send" &&
            command.planBlockId &&
            (!plan ||
              !plan.text.trim() ||
              plan.streaming ||
              plan.plan?.status === "building" ||
              plan.plan?.status === "built")
          )
            throw new Error("Plan is not ready to build");
          const attachments =
            command.type === "send"
              ? (draft?.attachments ??
                resolveAttachments(this.store, command.attachments ?? []))
              : [];
          const runId = randomUUID();
          const isInternal =
            command.type === "send" &&
            (command.internal === true || command.origin === "orchestration");
          if (command.type === "send" && !isInternal) {
            this.hooks?.onUserMessage?.(value.session.id);
          }
          const prepared =
            command.type === "send"
              ? this.hooks?.prepareSend?.(value, command)
              : undefined;
          const effectiveContext =
            command.type === "send"
              ? (command.context ?? prepared?.context)
              : undefined;
          const effectiveAppAccess =
            command.type === "send" &&
            !value.agentOf &&
            (command.appAccess ?? prepared?.appAccess ?? false) === true;
          const effectiveIntent =
            command.type === "send"
              ? (prepared?.intent ??
                command.intent ??
                (command.mode === "plan" ? "plan" : undefined))
              : undefined;
          const effectiveAppMcp =
            command.type === "send" && !value.agentOf
              ? prepared?.appMcp
              : undefined;
          const firstTurn =
            command.type === "send" &&
            !isInternal &&
            !value.session.blocks.some((block) => !block.draft);
          const handoff =
            command.type === "send" ? command.handoff : undefined;
          const placeholderTitle =
            !isInternal &&
            !value.explicitTitle &&
            (value.session.title === "New remote session" ||
              canReplaceSessionTitle(
                value.session.title,
                value.session.harness,
                HARNESS_LABEL[value.session.harness],
              ));
          const userBlock: HostBlock = {
            id: command.commandId,
            role: "user",
            text: command.type === "compact" ? "/compact" : command.text,
            ...(attachments.length ? { attachments } : {}),
            ...(handoff
              ? {
                  secondOpinion: handoffTurnCard({
                    ...handoff,
                    to: value.session.harness,
                  }),
                }
              : {}),
            ...(isInternal ? { internal: true } : {}),
            ...(command.type === "send" && command.origin
              ? { origin: command.origin }
              : {}),
            ...(command.type === "send" &&
            (effectiveIntent === "plan" || command.mode === "plan")
              ? { intent: "plan" as const }
              : command.type === "send" && command.mode === "orchestrator"
                ? { intent: "orchestrate" as const }
                : {}),
            startedAt: Date.now(),
            turnModel: turnModel(value.session),
          };
          value = {
            ...value,
            status: "running",
            runId,
            // Each turn carries its own grant; child agents and compactions keep none.
            appAccess: effectiveAppAccess,
            appAccessDeviceId:
              effectiveAppAccess && options?.deviceId
                ? options.deviceId
                : undefined,
            ...(command.type === "send" &&
            command.mode === "orchestrator" &&
            !value.agentOf
              ? { orchestrator: true }
              : {}),
            session: {
              ...value.session,
              busy: true,
              pendingQuestion: undefined,
              usageLimit: undefined,
              title:
                firstTurn && placeholderTitle
                  ? handoff
                    ? continuationTitle(value.session.harness, handoff.source)
                    : titleFromPrompt(
                        command.text,
                        value.session.harness,
                        attachments,
                      )
                  : value.session.title,
              blocks: [
                ...value.session.blocks
                  .filter((block) => isInternal || !block.draft)
                  .map((block) =>
                    block === plan
                      ? {
                          ...block,
                          plan: {
                            ...(block.plan ?? { status: "ready" as const }),
                            status: "building" as const,
                            approvedText: block.text,
                          },
                        }
                      : block,
                  ),
                userBlock,
              ],
            },
          };
          effect = (saved) => {
            this.run(
              saved,
              command.type === "compact"
                ? null
                : withContext(
                    effectiveContext,
                    handoff
                      ? wrapHandoffPrompt(
                          handoff.brief,
                          handoff.from,
                          command.text.trim() || CONTINUE_PROMPT,
                        )
                      : command.text,
                  ),
              effectiveIntent,
              attachments,
              { appMcp: effectiveAppMcp },
            );
            if (firstTurn && command.type === "send") {
              // A continued chat keeps its source's title, as it does locally.
              this.generateFirstTurnNames(
                saved,
                command.text.trim() || handoff?.source || CONTINUE_PROMPT,
                placeholderTitle && !handoff,
              );
            }
          };
        } else {
          if (value.runId !== command.runId || value.status !== "running")
            throw new Error(
              "This request belongs to a finished or replaced turn",
            );
          if (command.type === "cancel") {
            effect = () => {
              const active = this.running.get(command.sessionId);
              if (active) active.cancelled = true;
              void provider
                .cancel(command.sessionId)
                .catch(() => provider.stop(command.sessionId));
            };
          } else if (command.type === "steer") {
            if (!provider.steer)
              throw new Error(
                `${HARNESS_LABEL[value.session.harness]} cannot take a message mid-turn`,
              );
            // The agent already finished; the run is only stopping its
            // process. Recording the message now would show it as sent
            // while the agent never reads it.
            if (this.running.get(command.sessionId)?.ended)
              throw new Error(TURN_FINISHED_ERROR);
            const isInternal =
              command.internal === true || command.origin === "orchestration";
            if (!isInternal) {
              this.hooks?.onUserMessage?.(value.session.id);
            }
            const attachments = resolveAttachments(
              this.store,
              command.attachments ?? [],
            );
            const steerBlock: HostBlock = {
              id: command.commandId,
              role: "user",
              text: command.text,
              ...(attachments.length ? { attachments } : {}),
              ...(isInternal ? { internal: true } : {}),
              ...(command.origin ? { origin: command.origin } : {}),
              sentAt: Date.now(),
              turnModel: turnModel(value.session),
            };
            value = {
              ...value,
              session: {
                ...value.session,
                blocks: [...value.session.blocks, steerBlock],
              },
            };
            const { id, cwd, model, modelSettings } = value.session;
            this.live.get(id)?.speed.pause();
            effect = () =>
              this.deliverSteer(id, command.runId, {
                commandId: command.commandId,
                internal: isInternal,
                input: {
                  sessionId: id,
                  cwd,
                  model,
                  modelSettings,
                  text: command.text,
                  attachments: providerAttachments(attachments),
                },
                text: command.text,
                attachments,
              });
          } else if (command.type === "approve") {
            const pending = value.session.blocks.some(
              (block) =>
                block.approval?.requestId === command.requestId &&
                !block.approval.decided,
            );
            if (!pending) throw new Error("Approval is already resolved");
            // "Allow for this session" reaches agents that offered it; for any
            // other request it is a plain allow.
            const remembers = value.session.blocks.some(
              (block) =>
                block.approval?.requestId === command.requestId &&
                !block.approval.decided &&
                block.approval.canRemember === true,
            );
            const providerDecision =
              command.decision === "deny"
                ? "deny"
                : command.decision === "session" && remembers
                  ? "session"
                  : "allow";
            value = {
              ...value,
              session: applyHarnessEvent(value.session, {
                type: "approval.resolved",
                requestId: command.requestId,
                decision: providerDecision === "deny" ? "deny" : "allow",
              }),
            };
            effect = () =>
              provider.approve(
                command.sessionId,
                command.requestId,
                providerDecision,
              );
          } else {
            if (value.session.pendingQuestion?.requestId !== command.requestId)
              throw new Error("Question is already resolved");
            value = {
              ...value,
              session: { ...value.session, pendingQuestion: undefined },
            };
            effect = () =>
              provider.answer(
                command.sessionId,
                command.requestId,
                command.reply,
              );
          }
        }
      }
      const saved = this.store.save(
        {
          ...value,
          revision: value.revision + 1,
          // Creation already initialized both timestamps from the same clock read.
          updatedAt: command.type === "create" ? value.updatedAt : Date.now(),
        },
        { type: "command", command },
      );
      if (command.type === "create") this.hooks?.onCreate?.(saved, command);
      const result = {
        commandId: command.commandId,
        sessionId: saved.session.id,
        revision: saved.revision,
      };
      this.store.recordReceipt(signature, result);
      return { receipt: result, saved };
    });
    const live = this.live.get(saved.session.id);
    if (live) live.value = saved;
    // A receipt means durable host acceptance, not provider completion.
    effect?.(saved);
    return receipt;
  }

  private generateFirstTurnNames(
    value: HostSession,
    message: string,
    generateTitle: boolean,
  ): void {
    const provider = this.provider(value.session.harness);
    const { id, cwd, harness, title } = value.session;
    if (generateTitle && provider.generateTitle) {
      void provider
        .generateTitle({ sessionId: id, cwd, message })
        .then((generated) => {
          if (!generated) return;
          this.flush(id);
          const current = this.store.session(id);
          if (current.session.title !== title) return;
          const saved = this.save(
            {
              ...current,
              session: {
                ...current.session,
                title: formatSessionTitle(harness, generated.title),
              },
            },
            { type: "session.generatedTitle" },
          );
          const live = this.live.get(id);
          if (live) live.value = saved;
        })
        .catch((error) =>
          console.debug("[monocode] remote session title", error),
        );
    }
    const temporary = value.autoWorktreeBranch;
    if (temporary && provider.generateBranchName) {
      void provider
        .generateBranchName(cwd, message)
        .then(async (fragment) => {
          const branch = fragment ? namedWorktreeBranch(fragment) : null;
          if (!branch) return;
          // A title/branch request may finish after the conversation was deleted.
          const currentBeforeRename = this.store.session(id);
          if (currentBeforeRename.autoWorktreeBranch !== temporary) return;
          const project = this.store.project(value.projectId);
          await renameHostWorktreeBranch(project.cwd, cwd, temporary, branch,
            () => this.store.session(id).autoWorktreeBranch === temporary);
          this.flush(id);
          const current = this.store.session(id);
          const saved = this.save(
            {
              ...current,
              autoWorktreeBranch: undefined,
              session: { ...current.session, branch },
            },
            { type: "session.generatedBranch", branch },
          );
          const live = this.live.get(id);
          if (live) live.value = saved;
        })
        .catch((error) =>
          console.debug("[monocode] remote worktree branch", error),
        );
    }
  }

  private run(
    value: HostSession,
    prompt: string | null,
    intent?: "default" | "plan" | "build",
    attachments: Session["blocks"][number]["attachments"] = [],
    runOptions?: { appMcp?: AppMcpServerSpec; controlsAgents?: boolean },
  ): void {
    const { session, runId } = value;
    const harness = session.harness as RemoteProvider;
    const provider = this.provider(harness);
    const appAccess = value.appAccess === true;
    const controlsAgents =
      runOptions?.controlsAgents ??
      (appAccess &&
        !value.agentOf &&
        this.hooks?.controlsAgents?.(session.id) === true);
    const appMcp = !value.agentOf ? runOptions?.appMcp : undefined;
    const warm = this.takeIdleProvider(session.id);
    const active: ActiveRun = {
      runId: runId!,
      done: Promise.resolve(),
      cancelled: false,
      persistenceFailed: false,
      evictAfterRun: false,
      provider,
      ended: false,
      held: [],
      delivering: false,
      appAccess,
      appAccessDeviceId: value.appAccessDeviceId,
      intent,
      controlsAgents,
      appMcp,
    };
    this.running.set(session.id, active);
    this.live.set(session.id, {
      value,
      events: [],
      speed: new TurnSpeedTracker(),
    });
    active.done = Promise.resolve()
      .then(async () => {
        let error: string | undefined;
        const initialKey = launchFingerprint({
          harness,
          cwd: session.cwd,
          runtimeMode: session.runtimeMode,
          model: session.model,
          modelSettings: session.modelSettings,
          intent,
          controlsAgents,
          appMcp,
        });
        try {
          await this.waitForEviction(session.id);
          if (warm && warm.key !== initialKey) {
            await this.stopProviderAndRebind(session.id, warm.harness);
          }
          if (!this.closing && !active.cancelled) {
            const input: HarnessSessionInput = {
              sessionId: session.id,
              cwd: session.cwd,
              model: session.model,
              modelSettings: session.modelSettings,
              runtimeMode: session.runtimeMode,
              intent,
              // A lead's app CLI connects to the host's loopback relay.
              controlsAgents,
              ...(appMcp ? { appMcp } : {}),
              onEvent: (event) => {
                if (event.type === "session.error" && event.message.trim()) {
                  active.providerError = event.message.trim();
                }
                this.event(session.id, runId!, event);
              },
            };
            if (prompt === null) await provider.compact!(input);
            else
              await provider.send({
                ...input,
                text: prompt,
                attachments: providerAttachments(attachments),
                // From here the agent can take a message mid-turn.
                onAccepted: () => {
                  this.event(session.id, runId!, { type: "turn.ready" });
                  this.drainSteers(session.id, runId!);
                },
              });
          }
        } catch (reason) {
          error = reason instanceof Error ? reason.message : String(reason);
        }
        // New steers are refused from here; held ones run as the next turn.
        active.ended = true;
        clearTimeout(active.retry);
        const liveUsageLimited = Boolean(
          this.live.get(session.id)?.value.session.usageLimit,
        );
        const clean =
          !this.closing &&
          !active.persistenceFailed &&
          !active.cancelled &&
          !active.evictAfterRun &&
          !error &&
          !active.providerError &&
          !liveUsageLimited;
        const keepWarm =
          clean && this.idleProviderTtlMs > 0 && this.maxIdleProviders > 0;
        if (!keepWarm) {
          // Keep the session running until the old process has stopped. Otherwise
          // a follow-up can race cleanup and have its newly spawned child killed.
          await provider.stop(session.id);
        }
        this.flush(session.id);
        const outputRate = this.live.get(session.id)?.speed.finish(Date.now());
        this.live.delete(session.id);
        const latest = this.store.session(session.id);
        let continues = false;
        let finalUsageLimited = Boolean(latest.session.usageLimit);
        if (latest.runId === runId) {
          const message = this.closing
            ? "Host stopped. This turn was interrupted."
            : active.persistenceFailed
              ? "Session storage failed during this turn. Inspect its work before continuing."
              : active.cancelled
                ? "Stopped by you."
                : error;
          const status =
            this.closing || active.persistenceFailed ? "interrupted" : "idle";
          const noticeKind: "interrupt" | "error" | undefined =
            status === "interrupted" || active.cancelled
              ? "interrupt"
              : error
                ? "error"
                : undefined;
          const skipDuplicateErrorNotice =
            !this.closing &&
            !active.persistenceFailed &&
            !active.cancelled &&
            Boolean(error) &&
            Boolean(active.providerError);
          const failed = Boolean(error) || Boolean(active.providerError);
          const saved = this.save(
            this.settled(
              latest,
              status,
              message,
              Date.now(),
              noticeKind,
              outputRate,
              {
                failed,
                skipNoticeBlock: skipDuplicateErrorNotice,
              },
            ),
            { type: "settled", error, cancelled: active.cancelled },
          );
          finalUsageLimited = Boolean(saved.session.usageLimit);
          continues =
            !message && !failed && status === "idle" && !finalUsageLimited;
        }
        this.running.delete(session.id);
        const persisted = this.store.session(session.id).session;
        if (
          keepWarm &&
          !this.closing &&
          !active.evictAfterRun &&
          !finalUsageLimited
        ) {
          const settledKey = launchFingerprint({
            harness: persisted.harness,
            cwd: persisted.cwd,
            runtimeMode: persisted.runtimeMode,
            model: persisted.model,
            modelSettings: persisted.modelSettings,
            intent,
            controlsAgents,
            appMcp,
          });
          this.parkIdleProvider(session.id, harness, settledKey);
        } else if (keepWarm) {
          await provider.stop(session.id).catch(() => undefined);
        }
        // stop/forget releases callbacks and native resources; bind only retained
        // provider conversation identity for an explicit future follow-up.
        if (persisted.providerSessionId)
          provider.bind(session.id, persisted.providerSessionId, persisted.cwd);
        // Messages sent while the agent was starting or finishing never reached
        // it. They are in the transcript already, so they run as the next turn.
        const undelivered = active.held.splice(0);
        if (undelivered.length && latest.runId === runId)
          this.continueUndelivered(session.id, undelivered, active, continues);
        else
          for (let i = undelivered.length - 1; i >= 0; i--)
            this.steerOutcome(session.id, undelivered[i], "failed");
      })
      .catch((error) => {
        active.ended = true;
        clearTimeout(active.retry);
        clearTimeout(this.live.get(session.id)?.timer);
        const undelivered = active.held.splice(0);
        for (let i = undelivered.length - 1; i >= 0; i--)
          this.steerOutcome(session.id, undelivered[i], "failed");
        console.error(
          "Session persistence failed; stopping its provider:",
          error instanceof Error ? error.message : "unknown error",
        );
        void provider.stop(session.id);
        this.retrySettlement(session.id, runId!, provider);
      });
  }

  /** Hands a mid-turn message to the agent after any it is still holding. */
  private deliverSteer(id: string, runId: string, message: HeldSteer): void {
    const active = this.running.get(id);
    if (!active || active.runId !== runId) return;
    active.held.push(message);
    this.drainSteers(id, runId);
  }

  /** Delivers held messages in order. An agent that is still starting (or
   *  between steps) refuses with TurnNotReadyError; it is asked again shortly
   *  and when it reports the turn ready, until the turn ends. */
  private drainSteers(id: string, runId: string): void {
    const active = this.running.get(id);
    if (!active || active.runId !== runId || active.delivering) return;
    clearTimeout(active.retry);
    active.retry = undefined;
    const next = active.held[0];
    if (!next || active.ended || active.cancelled) return;
    const steer = active.provider.steer;
    if (!steer) return;
    active.delivering = true;
    void Promise.resolve()
      .then(() => steer(next.input))
      .then(
        () => {
          active.delivering = false;
          if (active.held[0] === next) active.held.shift();
          this.steerOutcome(id, next, "delivered");
          this.drainSteers(id, runId);
        },
        (reason) => {
          active.delivering = false;
          if (reason instanceof TurnNotReadyError) {
            // Kept for the next turn if this one ends first.
            if (active.ended || active.cancelled) return;
            active.retry = setTimeout(
              () => this.drainSteers(id, runId),
              STEER_RETRY_MS,
            );
            active.retry.unref?.();
            return;
          }
          if (active.held[0] === next) active.held.shift();
          this.steerOutcome(id, next, "failed");
          if (!next.internal) {
            const harness = this.live.get(id)?.value.session.harness;
            this.event(id, runId, {
              type: "session.error",
              message:
                reason instanceof Error
                  ? reason.message
                  : `${harness ? HARNESS_LABEL[harness] : "The agent"} could not take the message`,
            });
          }
          this.drainSteers(id, runId);
        },
      );
  }

  /** Runs messages a finished turn never delivered as the next turn. When the
   *  turn was stopped or failed, says they were not sent instead. */
  private continueUndelivered(
    id: string,
    held: HeldSteer[],
    grant: ActiveRun,
    proceed: boolean,
  ): void {
    // MonoCode's own updates are not the user's to resend; their sender hears
    // they were not read and sends them again.
    const typed = held.filter((message) => !message.internal);
    let delivered = false;
    try {
      const saved = this.store.transaction(() => {
        const value = this.store.session(id);
        // Another client started a turn first; it reads the transcript.
        if (value.status === "running") return undefined;
        if (!proceed) {
          if (typed.length === 0) return undefined;
          const notice: HostBlock = {
            id: randomUUID(),
            role: "system",
            text:
              typed.length === 1
                ? "Your last message arrived as the turn ended, so the agent did not read it. Send it again to continue."
                : `${typed.length} messages arrived as the turn ended, so the agent did not read them. Send them again to continue.`,
            streaming: false,
            notice: "interrupt",
          };
          this.store.save(
            {
              ...value,
              revision: value.revision + 1,
              updatedAt: Date.now(),
              session: {
                ...value.session,
                blocks: [...value.session.blocks, notice],
              },
            },
            { type: "undelivered", messages: typed.length },
          );
          return undefined;
        }
        return this.store.save(
          {
            ...value,
            revision: value.revision + 1,
            updatedAt: Date.now(),
            status: "running",
            runId: randomUUID(),
            appAccess: grant.appAccess,
            appAccessDeviceId: grant.appAccess
              ? grant.appAccessDeviceId
              : undefined,
            session: {
              ...value.session,
              busy: true,
              pendingQuestion: undefined,
              usageLimit: undefined,
            },
          },
          { type: "continued", messages: held.length },
        );
      });
      if (saved) {
        delivered = true;
        const nextControlsAgents =
          grant.controlsAgents ||
          (saved.appAccess === true &&
            !saved.agentOf &&
            this.hooks?.controlsAgents?.(id) === true);
        this.run(
          saved,
          held.map((message) => message.text).join("\n\n"),
          grant.intent,
          held.flatMap((message) => message.attachments ?? []),
          {
            appMcp: grant.appMcp,
            controlsAgents: nextControlsAgents,
          },
        );
      }
    } catch (error) {
      console.error(
        "Could not continue undelivered messages:",
        error instanceof Error ? error.message : "unknown error",
      );
    }
    const outcome: SteerOutcome = delivered
      ? "delivered"
      : grant.cancelled
        ? "stopped"
        : "failed";
    if (outcome === "delivered") {
      for (const message of held) this.steerOutcome(id, message, outcome);
    } else {
      for (let i = held.length - 1; i >= 0; i--)
        this.steerOutcome(id, held[i], outcome);
    }
  }

  private steerOutcome(
    id: string,
    message: HeldSteer,
    outcome: SteerOutcome,
  ): void {
    try {
      this.hooks?.onSteerOutcome?.(id, message.commandId, outcome);
    } catch (error) {
      console.error(
        "Steer outcome hook failed:",
        error instanceof Error ? error.message : "unknown error",
      );
    }
  }

  private event(id: string, runId: string, event: HarnessEvent): void {
    const live = this.live.get(id);
    if (!live || live.value.runId !== runId || live.value.status !== "running")
      return;
    if (event.type === "session.configChanged" && event.model?.trim()) {
      this.resolvedModels.set(id, event.model.trim());
    }
    live.speed.observe(event, Date.now());
    const session = applyHarnessEvent(live.value.session, event);
    if (session === live.value.session) return;
    live.value = { ...live.value, session };
    live.events.push(event);
    if (!BATCHED.has(event.type))
      this.scheduledFlush(id, this.provider(session.harness));
    else
      live.timer ??= setTimeout(
        () => this.scheduledFlush(id, this.provider(session.harness)),
        flushDelay(this.store.savedBytes(id)),
      );
  }

  private settled(
    value: HostSession,
    status: "idle" | "interrupted",
    message?: string,
    endedAt = Date.now(),
    noticeKind?: "interrupt" | "error",
    outputRate?: number,
    options?: { failed?: boolean; skipNoticeBlock?: boolean },
  ): HostSession {
    const stopped = stopStreaming(value.session, endedAt, outputRate);
    const failed = Boolean(message) || options?.failed === true;
    const session = {
      ...stopped,
      blocks: stopped.blocks.map((block) =>
        block.role === "plan" && block.plan?.status === "building"
          ? {
              ...block,
              plan: {
                ...block.plan,
                status:
                  status === "idle" && !failed
                    ? ("built" as const)
                    : ("ready" as const),
              },
            }
          : block,
      ),
    };
    if (message && !options?.skipNoticeBlock) {
      const noticeBlock: HostBlock = {
        id: randomUUID(),
        role: "system",
        text: message,
        streaming: false,
        ...(noticeKind
          ? { notice: noticeKind }
          : status === "interrupted"
            ? { notice: "interrupt" as const }
            : {}),
        ...(status === "interrupted" ? { interrupted: true } : {}),
      };
      session.blocks.push(noticeBlock);
    }
    return {
      ...value,
      status,
      appAccess: false,
      appAccessDeviceId: undefined,
      session,
    };
  }

  async close(): Promise<void> {
    this.closing = true;
    this.stopSessionListener?.();
    this.stopSessionListener = undefined;
    this.resolvedModels.clear();
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    const idleToStop = [...this.idleProviders.entries()];
    this.idleProviders.clear();
    for (const [, entry] of idleToStop) clearTimeout(entry.timer);
    await Promise.all([
      ...[...this.running.keys()].map((id) =>
        this.provider(this.store.session(id).session.harness).stop(id),
      ),
      ...idleToStop.map(([id, entry]) =>
        this.providers[entry.harness]?.stop(id).catch(() => undefined),
      ),
      ...this.evictingProviders.values(),
    ]);
    await Promise.all([...this.running.values()].map((active) => active.done));
    const remainingIdle = [...this.idleProviders.entries()];
    this.idleProviders.clear();
    for (const [, entry] of remainingIdle) clearTimeout(entry.timer);
    await Promise.all([
      ...remainingIdle.map(([id, entry]) =>
        this.providers[entry.harness]?.stop(id).catch(() => undefined),
      ),
      ...this.evictingProviders.values(),
    ]);
  }
}
