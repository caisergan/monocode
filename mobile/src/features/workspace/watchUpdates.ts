import type {
  AgentParentRef,
  AgentRequest,
  ApprovalPrompt,
  CacheHitInfo,
  ContextUsage,
  LiveSpeedInfo,
  OrchestrationInfo,
  QuestionPrompt,
  SessionMode,
  SessionReview,
  Turn,
  UsageLimitState,
} from "./types";

/** A frame of a watched conversation, from the desktop's watchUpdate. */
export type WatchFrame = {
  busy?: boolean;
  /** Whether the conversation has turns before the ones the watch carries. */
  older?: boolean;
  order?: string[];
  turns?: Turn[];
  patches?: { id: string; edits: WatchEdit[] }[];
  /** The pending question when it changes; null once it is answered. */
  question?: QuestionPrompt | null;
  usageLimit?: UsageLimitState | null;
  /** Pending approval when it changes; null once answered. */
  approval?: ApprovalPrompt | null;
  /** Orchestration lead status & agent roster when it changes. */
  orchestration?: OrchestrationInfo | null;
  /** Parent lead reference when this conversation is a child agent. */
  agentOf?: AgentParentRef | null;
  /** Pending requests from blocked child agents. */
  agentRequests?: AgentRequest[] | null;
  /** Whether mid-turn messages steer immediately (false = queued). */
  canSteer?: boolean | null;
  /** Active composer mode reported by the backend. */
  mode?: SessionMode | null;
  /** Context window consumption telemetry when it changes; null clears. */
  contextUsage?: ContextUsage | null;
  /** Prompt cache hit telemetry when it changes; null clears. */
  cacheHit?: CacheHitInfo | null;
  /** Live streaming throughput telemetry when it changes; null clears. */
  liveSpeed?: LiveSpeedInfo | null;
  /** Turn-scoped file review summary when it changes; null clears. */
  sessionReview?: SessionReview | null;
  error?: string;
};

type WatchEdit = {
  path: (string | number)[];
  value?: unknown;
  append?: string;
  from?: number;
  remove?: true;
};

/** Copy only the edited branch, preserving untouched item identities. */
function editValue(value: unknown, edit: WatchEdit, depth = 0): unknown {
  if (depth === edit.path.length) {
    if (edit.append !== undefined) {
      if (typeof value !== "string" || value.length !== edit.from)
        throw new Error("Transcript append needs a fresh snapshot");
      return value + edit.append;
    }
    return edit.value;
  }
  const key = edit.path[depth];
  const last = depth === edit.path.length - 1;
  if (
    Array.isArray(value) &&
    typeof key === "number" &&
    Number.isInteger(key) &&
    key >= 0 &&
    (key < value.length || (key === value.length && last && "value" in edit))
  ) {
    const next = value.slice();
    if (last && edit.remove) next.splice(key, 1);
    else next[key] = editValue(value[key], edit, depth + 1);
    return next;
  }
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof key === "string"
  ) {
    const record = value as Record<string, unknown>;
    if (
      !Object.prototype.hasOwnProperty.call(record, key) &&
      !(last && "value" in edit)
    )
      throw new Error("Transcript path needs a fresh snapshot");
    if (last && edit.remove) {
      const next = { ...record };
      delete next[key];
      return next;
    }
    return { ...record, [key]: editValue(record[key], edit, depth + 1) };
  }
  throw new Error("Transcript path needs a fresh snapshot");
}

/**
 * Applies frames to the turns the phone has: the order says which turns there
 * are, and only the ones that changed come with it. Unchanged turns keep their
 * identity, so their rows skip rendering. Null when a frame names a turn the
 * phone never got, which needs a fresh watch.
 */
export function applyFrames(
  previous: Turn[],
  frames: WatchFrame[],
): {
  turns: Turn[];
  usageLimit?: UsageLimitState | null;
  approval?: ApprovalPrompt | null;
  orchestration?: OrchestrationInfo | null;
  agentOf?: AgentParentRef | null;
  agentRequests?: AgentRequest[] | null;
  canSteer?: boolean | null;
  mode?: SessionMode | null;
  contextUsage?: ContextUsage | null;
  cacheHit?: CacheHitInfo | null;
  liveSpeed?: LiveSpeedInfo | null;
  sessionReview?: SessionReview | null;
  busy?: boolean;
  older?: boolean;
  /** Ordered transitions: a clear allows a later question to reuse its ID. */
  questions: (QuestionPrompt | null)[];
  error?: string;
} | null {
  let turns = previous;
  let busy: boolean | undefined;
  let usageLimit: UsageLimitState | null | undefined;
  let approval: ApprovalPrompt | null | undefined;
  let orchestration: OrchestrationInfo | null | undefined;
  let agentOf: AgentParentRef | null | undefined;
  let agentRequests: AgentRequest[] | null | undefined;
  let canSteer: boolean | null | undefined;
  let mode: SessionMode | null | undefined;
  let contextUsage: ContextUsage | null | undefined;
  let cacheHit: CacheHitInfo | null | undefined;
  let liveSpeed: LiveSpeedInfo | null | undefined;
  let sessionReview: SessionReview | null | undefined;
  const questions: (QuestionPrompt | null)[] = [];
  let older: boolean | undefined;
  let error: string | undefined;
  for (const frame of frames) {
    if (frame.error) {
      error = frame.error;
      continue;
    }
    error = undefined;
    if (frame.usageLimit !== undefined) usageLimit = frame.usageLimit;
    if (frame.approval !== undefined) approval = frame.approval;
    if (frame.orchestration !== undefined) orchestration = frame.orchestration;
    if (frame.agentOf !== undefined) agentOf = frame.agentOf;
    if (frame.agentRequests !== undefined) agentRequests = frame.agentRequests;
    if (frame.canSteer !== undefined) canSteer = frame.canSteer;
    if (frame.mode !== undefined) mode = frame.mode;
    if (frame.contextUsage !== undefined) contextUsage = frame.contextUsage;
    if (frame.cacheHit !== undefined) cacheHit = frame.cacheHit;
    if (frame.liveSpeed !== undefined) liveSpeed = frame.liveSpeed;
    if (frame.sessionReview !== undefined) sessionReview = frame.sessionReview;
    if (frame.busy !== undefined) busy = frame.busy;
    if (frame.older !== undefined) older = frame.older;
    if (frame.question !== undefined) questions.push(frame.question);
    if (!frame.order) continue;
    const known = new Map(turns.map((turn) => [turn.id, turn]));
    for (const turn of frame.turns ?? []) known.set(turn.id, turn);
    try {
      for (const patch of frame.patches ?? []) {
        let turn = known.get(patch.id);
        if (!turn) return null;
        for (const edit of patch.edits) turn = editValue(turn, edit) as Turn;
        if (turn.id !== patch.id) return null;
        known.set(patch.id, turn);
      }
    } catch {
      return null;
    }
    const next: Turn[] = [];
    for (const id of frame.order) {
      const turn = known.get(id);
      if (!turn) return null;
      next.push(turn);
    }
    turns =
      next.length === turns.length &&
      next.every((turn, index) => turn === turns[index])
        ? turns
        : next;
  }
  return {
    turns,
    busy,
    older,
    questions,
    error,
    ...(usageLimit !== undefined ? { usageLimit } : {}),
    ...(approval !== undefined ? { approval } : {}),
    ...(orchestration !== undefined ? { orchestration } : {}),
    ...(agentOf !== undefined ? { agentOf } : {}),
    ...(agentRequests !== undefined ? { agentRequests } : {}),
    ...(canSteer !== undefined ? { canSteer } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(contextUsage !== undefined ? { contextUsage } : {}),
    ...(cacheHit !== undefined ? { cacheHit } : {}),
    ...(liveSpeed !== undefined ? { liveSpeed } : {}),
    ...(sessionReview !== undefined ? { sessionReview } : {}),
  };
}
