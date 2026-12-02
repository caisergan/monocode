import { formatResetDuration } from "../../providers/model/rateLimits";
import { loadResumeAfterUsageLimit } from "../../settings/model/settings";
import type { Session, UsageLimit } from "./session";

const USAGE_LIMIT_PATTERNS: readonly RegExp[] = [
  // Exhausted subscription / billing quota / credit balance errors.
  /(?:usage|spending|monthly|weekly|daily)[ _]limit[ _](?:reached|exceeded)|(?:quota|credits?)[ _](?:exceeded|exhausted|depleted)|insufficient[_ ](?:quota|credits)|hit your (?:(?:usage|session) )?limit|reached (?:its|your) usage limit|credit balance is too low/i,
  // Structured rate-limit / resource-exhaustion error codes (Anthropic, OpenAI, Google/Antigravity, Pi, Hermes).
  /^\s*rate_limit\s*$/i,
  /\b(?:rate_limit_(?:error|exceeded|reached)|resource_exhausted)\b/i,
  /"(?:type|code|error)"\s*:\s*"rate_limit"/i,
  // Scoped HTTP 429 error formats (avoids matching line numbers, ports, or test assertions).
  /(?:^\s*(?:\[429\]|429)(?:\s*[:\-]|$)|\bhttp(?:\/\d(?:\.\d)?)?\s+429\b|\b(?:http[\s_]?)?status(?:\s+code|_?code)?\s*[:=\s]\s*429\b|"(?:status|status_?code|http_?status|code)"\s*:\s*429\b|\b(?:api\s+|http\s+)?error(?:\s+code)?(?:\s*[:=]\s*|\s+|\s*\(\s*)429\b)/i,
  // Scoped rate-limit & throttling error phrases (avoids ordinary prose/filenames).
  /\btoo many requests\b|\bresource(?:s)?\s+(?:has|have)\s+been\s+exhausted\b|\brate[- ]limited\b|\brate[- ]limit\s+(?:exceeded|reached|hit|error|exhausted)\b|\b(?:exceeded|reached|hit|triggered)\s+(?:the\s+|your\s+|a\s+)?rate[- ]limit\b|(?:^|:\s*)(?:(?:api|provider|model)\s+)?rate[- ]limit(?:\s*[:!.]|\s*$)/i,
];

/** A fallback for adapters that report exhausted accounts or rate limits as plain errors. */
export function usageLimitFromError(message: string): UsageLimit | undefined {
  return USAGE_LIMIT_PATTERNS.some((pattern) => pattern.test(message))
    ? {}
    : undefined;
}

/** Release the stopped outbox only when the user chooses to recover. */
export function resumeUsageLimitedSession(session: Session): Session {
  if (!session.usageLimit || session.busy) return session;
  return {
    ...session,
    usageLimit: undefined,
    queueStatus: session.queuedMessages?.length ? "active" : undefined,
    queuedMessages: session.queuedMessages?.map((message) => ({
      ...message,
      error: undefined,
    })),
  };
}

/**
 * Point a usage-limited session at another account of its provider. When its
 * native transcript was carried to that account, the same provider session
 * resumes there. Otherwise the next turn starts a new provider thread from a
 * handoff brief; the limited account cannot be asked for a recap.
 */
export function withUsageLimitAccount(
  session: Session,
  accountId: string,
  carried: boolean,
): Session {
  if (carried) return { ...session, providerAccountId: accountId };
  return {
    ...session,
    providerAccountId: accountId,
    providerSessionId: undefined,
    pendingSwitch: {
      ...(session.pendingSwitch ?? {
        from: session.harness,
        fromModel: session.model,
        fromSettings: session.modelSettings,
        fromProviderSessionId: session.providerSessionId,
        fromProviderAccountId: session.providerAccountId,
      }),
      skipOutgoingRecap: true,
    },
  };
}

/** Providers can still refuse right at the reset; give them a moment. */
export const USAGE_LIMIT_RESUME_GRACE_MS = 30_000;

/** "3:16 AM · in 4h 42m" today, "Sep 26, 3:16 AM · in 1d 4h" later. */
export function formatUsageLimitReset(resetsAt: number, now: number): string {
  const reset = new Date(resetsAt);
  const sameDay = reset.toDateString() === new Date(now).toDateString();
  const when = reset.toLocaleString(undefined, {
    ...(sameDay ? {} : { month: "short", day: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  });
  return `${when} · in ${formatResetDuration(resetsAt - now)}`;
}

/** Idle, armed, and past its reset: time to send the continue turn. */
export function usageLimitResumeDue(session: Session, now: number): boolean {
  const limit = session.usageLimit;
  if (!limit?.resumeAtReset || limit.resetsAt == null || session.busy) {
    return false;
  }
  return now >= limit.resetsAt + USAGE_LIMIT_RESUME_GRACE_MS;
}

/**
 * The limit a turn just hit. With "Resume after usage limit" on it starts
 * armed, unless its reset is already behind us: continuing then would hit the
 * same limit again and loop.
 */
export function reportedUsageLimit(
  resetsAt: number | undefined,
  now = Date.now(),
  armed = loadResumeAfterUsageLimit(),
): UsageLimit {
  if (resetsAt == null) return armed ? { resumeAtReset: true } : {};
  return armed && resetsAt > now
    ? { resetsAt, resumeAtReset: true }
    : { resetsAt };
}

/** The reset time looked up after the fact; a past one cannot be waited for. */
export function withUsageLimitReset(
  limit: UsageLimit,
  resetsAt: number,
  now: number,
): UsageLimit {
  return resetsAt > now ? { ...limit, resetsAt } : { resetsAt };
}

/** Desktop-owned contract for the paired phone. Never infer reset windows on the phone. */
export type MobileUsageLimit = {
  token: string;
  resetsAt?: number;
  resumeAtReset: boolean;
  canResume: boolean;
  canAutoResume: boolean;
  resetLabel: string;
  limitation: string;
};

export function usageLimitWaiting(limit: UsageLimit, now: number): boolean {
  return limit.resetsAt != null && limit.resetsAt > now;
}

export function mobileUsageLimit(
  session: Session,
  now = Date.now(),
): MobileUsageLimit | null {
  const limit = session.usageLimit;
  if (!limit) return null;
  const supported =
    !session.cwd.startsWith("remote://") && !session.worktreeRemoved;
  const waiting = usageLimitWaiting(limit, now);
  return {
    token: JSON.stringify([
      session.id,
      session.harness,
      session.model,
      session.providerAccountId,
      session.providerSessionId,
      session.blocks.length,
      session.blocks[session.blocks.length - 1]?.id,
      limit,
    ]),
    resetsAt: limit.resetsAt,
    resumeAtReset: !!limit.resumeAtReset,
    canResume: supported && !session.busy && !waiting,
    canAutoResume: supported && !session.busy && waiting,
    resetLabel:
      limit.resetsAt == null
        ? "Reset time unknown"
        : waiting
          ? `Resets ${formatUsageLimitReset(limit.resetsAt, now)}`
          : "Limit has reset",
    limitation: supported
      ? "Automatic continuation requires Monocode running with this session loaded. This preference is kept only until the session closes or the app restarts."
      : session.worktreeRemoved
        ? "This session’s working copy was removed. Open it on desktop to recover."
        : "Continue this session on its remote desktop. Mobile usage-limit recovery is unavailable for this session.",
  };
}

export function validateMobileUsageLimit(
  session: Session,
  token: unknown,
  automatic: boolean,
): MobileUsageLimit {
  const state = mobileUsageLimit(session);
  if (!state)
    throw new Error("This session is no longer paused by a usage limit");
  if (state.token !== token)
    throw new Error(
      "This session changed. Wait for it to refresh and try again.",
    );
  if (!(automatic ? state.canAutoResume : state.canResume))
    throw new Error(
      state.resetsAt != null && state.resetsAt > Date.now() && !automatic
        ? `${state.resetLabel}. Enable Resume at reset or try again after the allowance resets.`
        : "This session cannot continue right now. Check it on desktop and try again.",
    );
  return state;
}
