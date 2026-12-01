import type { Block, Session, RuntimeMode } from "../../sessions/model/session";
import type {
  UserQuestion,
  UserQuestionReply,
} from "../../sessions/model/userQuestion";
import type { AgentModel } from "../../sessions/model/models";
import type { LinkedWorkItem } from "../../sessions/model/session";

export const HOST_PROTOCOL_VERSION = 1;
export const REMOTE_PROVIDERS = [
  "codex",
  "claude",
  "cursor",
  "grok",
  "opencode",
  "pi",
  "omp",
  "fx",
  "hermes",
  "antigravity",
  "devin",
] as const;
export type RemoteProvider = (typeof REMOTE_PROVIDERS)[number];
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
  harness: RemoteProvider;
  model?: string;
  modelName?: string;
  branch?: string;
  status: AgentStatus;
  outcome?: "completed" | "failed" | "stopped";
  waiting?: "approval" | "question";
  updatedAt?: number;
};
export type ApprovalPrompt = {
  requestId: number;
  title: string;
  detail?: string;
  kind?: string;
  canRemember?: boolean;
};
export type QuestionPrompt = {
  requestId: number;
  title?: string;
  questions: UserQuestion[];
  autoResolveAt?: number;
};
export type AgentRequest = {
  sessionId: string;
  name: string;
  title: string;
  /** The agent's provider; missing from older desktops and hosts. */
  harness?: RemoteProvider;
  kind: "approval" | "question";
  approval?: ApprovalPrompt;
  question?: QuestionPrompt;
};
export type OrchestrationInfo = {
  enabled: boolean;
  live: boolean;
  driver?: "host" | "desktop" | "offline";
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
export type HostBlock = Block & {
  origin?: "orchestration";
  interrupted?: boolean;
};
export type HostDescriptor = {
  protocolVersion: number;
  environmentId: string;
  name: string;
  providers: RemoteProvider[];
  capabilities: string[];
  /** Providers whose running turn takes another message (`sessions.steer`). */
  steerProviders?: RemoteProvider[];
  platform?: "win32" | "darwin" | "linux";
  /** The commit the host was built from, `+dirty` with local changes. */
  build?: { commit: string };
};
export type HostProject = { id: string; cwd: string; name: string };
export type HostDirectory = {
  path: string;
  parent: string | null;
  entries: { name: string; path: string }[];
};
export type HostModelCatalog = {
  models: Partial<Record<RemoteProvider, AgentModel[]>>;
  errors: Partial<Record<RemoteProvider, string>>;
};
export type HostWorktree = {
  path: string;
  branch: string | null;
  head: string;
  isMain: boolean;
  missing: boolean;
};
export type HostSession = {
  session: Session;
  projectId: string;
  revision: number;
  runId?: string;
  status: "idle" | "running" | "interrupted";
  /** Missing from snapshots written before creation time was stored. */
  createdAt?: number;
  updatedAt: number;
  archived?: boolean;
  pinned?: boolean;
  /** Temporary branch created by the composer for automatic first-turn naming. */
  autoWorktreeBranch?: string;
  /** The latest turn may reach the desktop app through `monocode-host app`. */
  appAccess?: boolean;
  /** Desktop device that initiated the running turn's app access grant. */
  appAccessDeviceId?: string;
  /** Caller supplied a concrete title on creation; skip first-turn auto-naming. */
  explicitTitle?: boolean;
  /** Lead session that owns this child agent session, if any. */
  agentOf?: AgentParentRef;
  /** Whether this session was created or enabled as an orchestration lead. */
  orchestrator?: boolean;
  /** Live orchestration roster attached by the host on list/sync responses. */
  orchestration?: OrchestrationInfo;
  /** Host-only: the revision at which each block last changed. */
  blockRevisions?: Record<string, number>;
};
export type HostSessionSummary = Omit<
  HostSession,
  "session" | "blockRevisions" | "appAccessDeviceId" | "explicitTitle"
> & {
  id: string;
  title: string;
  harness: RemoteProvider;
  cwd?: string;
  model?: string;
  runtimeMode?: RuntimeMode;
  providerSessionId?: string | null;
  createdAt?: number;
  linkedWorkItem?: LinkedWorkItem;
  /** Every link, newest first, when there is more than one. */
  linkedWorkItems?: LinkedWorkItem[];
  needsInput?: boolean;
  branch?: string;
  worktreeCwd?: string;
  repo?: string;
  draft?: boolean;
};

/** The recap of the chat a new session continues. The host adds it to the
 * agent's prompt and keeps it on the user message, which shows it as a card. */
export type RemoteHandoff = {
  from: RemoteProvider;
  brief: string;
  /** Title of the chat the recap was read from. */
  source?: string;
  sourceId?: string;
  files?: number;
};
/** Hosts without it drop `handoff` from a send, so it must be checked first. */
export const HOST_HANDOFF_CAPABILITY = "sessions.handoff";
/** The host relays a turn's `monocode-host app` calls to the desktop, which
 * polls `app.pending` and answers with `app.reply`. Hosts without it drop
 * `appAccess` and `context` from a send. */
export const HOST_APP_ACCESS_CAPABILITY = "sessions.appAccess";
/** The host runs orchestration autonomously (agent sessions, wake-ups, roster). */
export const HOST_ORCHESTRATION_CAPABILITY = "sessions.orchestration";

export type RemoteAttachment = {
  id: string;
  name: string;
  mimeType: string;
  kind: "image" | "audio" | "file";
  size: number;
};

/** `sessions.sync` sends only the blocks that changed after the client's
 * revision, so a long transcript is not re-downloaded on every poll. */
export type SessionSync =
  | {
      kind: "unchanged";
      revision: number;
      pendingAppRequests?: number;
      orchestration?: OrchestrationInfo;
    }
  | {
      kind: "snapshot";
      value: HostSession;
      pendingAppRequests?: number;
    }
  | {
      kind: "delta";
      base: number;
      value: Omit<HostSession, "session" | "blockRevisions"> & {
        session: Omit<Session, "blocks">;
      };
      blockIds: string[];
      blocks: Block[];
      pendingAppRequests?: number;
    };

/** A sync too large for one response. Its serialized JSON is read in bounded
 * pieces with `sessions.syncChunk`, so every piece describes one revision. */
export type SessionSyncTransfer = {
  kind: "chunked";
  transfer: string;
  /** UTF-16 length of the serialized `SessionSync`. */
  length: number;
};
export type SessionSyncChunk = { data: string };
export type SessionSyncResponse = SessionSync | SessionSyncTransfer;

/** Throws when the delta does not apply to `known`; request a snapshot then. */
export function applySessionSync(
  known: HostSession | undefined,
  sync: SessionSync,
): HostSession {
  if (sync.kind === "snapshot") return sync.value;
  if (
    !known ||
    known.revision !== (sync.kind === "delta" ? sync.base : sync.revision)
  )
    throw new Error("Session sync base does not match");
  if (sync.kind === "unchanged")
    return sync.orchestration !== undefined
      ? { ...known, orchestration: sync.orchestration }
      : known;
  const blocks = new Map(
    known.session.blocks.map((block) => [block.id, block]),
  );
  for (const block of sync.blocks) blocks.set(block.id, block);
  return {
    ...sync.value,
    session: {
      ...sync.value.session,
      blocks: sync.blockIds.map((id) => {
        const block = blocks.get(id);
        if (!block) throw new Error("Session sync is missing a block");
        return block;
      }),
    },
  };
}
export type HostCommand =
  | {
      type: "create";
      commandId: string;
      projectId: string;
      worktreeCwd?: string;
      autoWorktreeBranch?: string;
      harness: RemoteProvider;
      model: string;
      modelSettings?: Record<string, string>;
      runtimeMode: RuntimeMode;
      title?: string;
      agentOf?: { sessionId: string; name: string };
      orchestrator?: boolean;
    }
  | {
      type: "configure";
      commandId: string;
      sessionId: string;
      model: string;
      modelSettings: Record<string, string>;
      runtimeMode: RuntimeMode;
    }
  | { type: "compact"; commandId: string; sessionId: string }
  | {
      type: "send";
      commandId: string;
      sessionId: string;
      text: string;
      attachments?: RemoteAttachment[];
      intent?: "default" | "plan" | "build";
      mode?: "default" | "plan" | "orchestrator";
      draftBlockId?: string;
      planBlockId?: string;
      handoff?: RemoteHandoff;
      /** Instructions for the agent only, ahead of the text; not shown. */
      context?: string;
      appAccess?: boolean;
      internal?: boolean;
      origin?: "orchestration";
    }
  | {
      type: "draft";
      commandId: string;
      sessionId: string;
      text: string;
      attachments?: RemoteAttachment[];
    }
  | {
      type: "removeDraft";
      commandId: string;
      sessionId: string;
      draftBlockId: string;
    }
  | { type: "cancel"; commandId: string; sessionId: string; runId: string }
  /** A message for the running turn, which the agent reads now. */
  | {
      type: "steer";
      commandId: string;
      sessionId: string;
      runId: string;
      text: string;
      attachments?: RemoteAttachment[];
      internal?: boolean;
      origin?: "orchestration";
    }
  | {
      type: "approve";
      commandId: string;
      sessionId: string;
      runId: string;
      requestId: number;
      decision: "allow" | "deny" | "session";
    }
  | {
      type: "answer";
      commandId: string;
      sessionId: string;
      runId: string;
      requestId: number;
      reply: UserQuestionReply;
    };
export type CommandReceipt = {
  commandId: string;
  sessionId: string;
  revision: number;
};

/** Credentials never leave the desktop's native connection store. */
export type RemoteMachine = {
  id: string;
  name: string;
  endpoint: string;
  environmentId: string;
  ssh?: { target: string; port?: number | null; remotePort: number } | null;
};

export type SshSetup = {
  id: string;
  message: string;
  prompt?: { id: string; message: string; confirm: boolean } | null;
  done: boolean;
  error?: string | null;
  machine?: RemoteMachine | null;
};

export function isRemoteProvider(value: unknown): value is RemoteProvider {
  return (
    typeof value === "string" &&
    REMOTE_PROVIDERS.some((provider) => provider === value)
  );
}

export function requireHostDescriptor(value: HostDescriptor): HostDescriptor {
  if (
    value?.protocolVersion !== HOST_PROTOCOL_VERSION ||
    typeof value.environmentId !== "string" ||
    !value.environmentId ||
    !Array.isArray(value.providers) ||
    !value.providers.every(isRemoteProvider)
  ) {
    throw new Error("This machine is running an incompatible MonoCode Host");
  }
  return value;
}
