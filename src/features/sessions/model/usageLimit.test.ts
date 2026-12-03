import { describe, expect, it } from "vitest";
import { newSession, type Session } from "./session";
import {
  formatUsageLimitReset,
  reportedUsageLimit,
  USAGE_LIMIT_RESUME_GRACE_MS,
  usageLimitResumeDue,
  withUsageLimitReset,
  usageLimitFromError,
  resumeUsageLimitedSession,
  withUsageLimitAccount,
} from "./usageLimit";

function limited(patch: Partial<Session> = {}): Session {
  return {
    ...newSession("codex", "/tmp/project"),
    usageLimit: { resetsAt: 10_000, resumeAtReset: true },
    ...patch,
  };
}

describe("usageLimitResumeDue", () => {
  it("waits for the reset plus a grace period", () => {
    expect(usageLimitResumeDue(limited(), 10_000)).toBe(false);
    expect(
      usageLimitResumeDue(limited(), 10_000 + USAGE_LIMIT_RESUME_GRACE_MS),
    ).toBe(true);
  });

  it("only resumes idle sessions the user armed", () => {
    const later = 10_000 + USAGE_LIMIT_RESUME_GRACE_MS;
    expect(usageLimitResumeDue(limited({ busy: true }), later)).toBe(false);
    expect(
      usageLimitResumeDue(limited({ usageLimit: { resetsAt: 10_000 } }), later),
    ).toBe(false);
    expect(
      usageLimitResumeDue(
        limited({ usageLimit: { resumeAtReset: true } }),
        later,
      ),
    ).toBe(false);
  });
});

describe("reportedUsageLimit", () => {
  it("stays unarmed unless Settings arms it", () => {
    expect(reportedUsageLimit(10_000, 0, false)).toEqual({ resetsAt: 10_000 });
    expect(reportedUsageLimit(undefined, 0, false)).toEqual({});
  });

  it("arms a limit whose reset is ahead, or not yet known", () => {
    expect(reportedUsageLimit(10_000, 0, true)).toEqual({
      resetsAt: 10_000,
      resumeAtReset: true,
    });
    expect(reportedUsageLimit(undefined, 0, true)).toEqual({
      resumeAtReset: true,
    });
  });

  it("does not arm a reset already behind us", () => {
    expect(reportedUsageLimit(10_000, 10_000, true)).toEqual({
      resetsAt: 10_000,
    });
  });
});

describe("withUsageLimitReset", () => {
  it("keeps the arming for a reset still ahead", () => {
    expect(withUsageLimitReset({ resumeAtReset: true }, 10_000, 0)).toEqual({
      resetsAt: 10_000,
      resumeAtReset: true,
    });
  });

  it("disarms a reset already behind us", () => {
    expect(
      withUsageLimitReset({ resumeAtReset: true }, 10_000, 20_000),
    ).toEqual({ resetsAt: 10_000 });
  });
});

describe("provider error fallback", () => {
  it.each([
    "You've hit your usage limit.",
    "You've hit your session limit · resets 5:30pm",
    "Quota exceeded for this account",
    "insufficient_quota",
    "Credit balance is too low",
    "Monthly limit exceeded",
    "usage_limit_reached",
    "rate_limit",
    "rate_limit_error",
    "Error: rate_limit_exceeded for model",
    "RESOURCE_EXHAUSTED",
    "gRPC error 8 RESOURCE_EXHAUSTED: Quota exceeded",
    "Resource has been exhausted (e.g. check quota).",
    "429: rate limit exceeded, retry in 3 seconds",
    "HTTP 429 Too Many Requests",
    "HTTP/2 429",
    "Request failed with status 429",
    "API error: status code 429",
    "API error (429): slow down",
    '{"error":{"type":"rate_limit_error","message":"Rate limit exceeded"}}',
    '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}',
    "Too many requests, please try again later",
    "Rate limit reached for requests",
    "You are being rate limited",
    "Request was rate-limited by upstream",
    "Provider error: rate limit",
  ])("recognizes exhausted account and rate-limit errors: %s", (message) => {
    expect(usageLimitFromError(message)).toEqual({});
  });

  it.each([
    "Server overloaded",
    "Context window exceeded",
    "Invalid API key",
    "Network timeout",
    "TypeError: Cannot read properties of undefined (reading 'rateLimit')",
    "SyntaxError in src/rate_limit.ts:429",
    "Line 429: unexpected token",
    "Test failed: expected 429 to equal 200",
    "Updated rate limit documentation in README.md",
    "const rateLimit = 429;",
    "Port 4290 already in use",
    "Exit code 429",
    "File not found: rate_limit_config.json",
  ])("keeps other failures and ordinary text out of usage recovery: %s", (message) => {
    expect(usageLimitFromError(message)).toBeUndefined();
  });
});

it("only releases the outbox of an idle usage-limited session", () => {
  const session = limited({
    queueStatus: "paused",
    queuedMessages: [
      {
        id: "head",
        text: "Check tests",
        attachments: [],
        error: "Quota exceeded",
      },
    ],
  });
  const resumed = resumeUsageLimitedSession(session);
  expect(resumed.usageLimit).toBeUndefined();
  expect(resumed.queueStatus).toBe("active");
  expect(resumed.queuedMessages).toEqual([
    { id: "head", text: "Check tests", attachments: [], error: undefined },
  ]);
  expect(resumeUsageLimitedSession({ ...session, busy: true }).usageLimit).toBe(
    session.usageLimit,
  );
  const ordinary = { ...session, usageLimit: undefined };
  expect(resumeUsageLimitedSession(ordinary)).toBe(ordinary);
});

describe("formatUsageLimitReset", () => {
  it("shows the time and what is left", () => {
    const now = new Date(2026, 8, 25, 22, 34).getTime();
    const today = new Date(2026, 8, 25, 23, 50).getTime();
    expect(formatUsageLimitReset(today, now)).toMatch(/ · in 1h 16m$/);
    const tomorrow = new Date(2026, 8, 26, 3, 16).getTime();
    expect(formatUsageLimitReset(tomorrow, now)).toMatch(/26.* · in 4h 42m$/);
  });
});

describe("withUsageLimitAccount", () => {
  it("keeps the provider session when the transcript was carried over", () => {
    const original = limited({
      providerSessionId: "thread-1",
      providerAccountId: "personal",
    });
    const next = withUsageLimitAccount(original, "work", true);
    expect(next.providerAccountId).toBe("work");
    expect(next.providerSessionId).toBe("thread-1");
    expect(next.pendingSwitch).toBeUndefined();
  });

  it("hands off to a new provider session without asking the limited account", () => {
    const original = limited({
      providerSessionId: "thread-1",
      providerAccountId: "personal",
    });
    const next = withUsageLimitAccount(original, "work", false);
    expect(next.providerAccountId).toBe("work");
    expect(next.providerSessionId).toBeUndefined();
    expect(next.pendingSwitch).toMatchObject({
      from: "codex",
      fromProviderSessionId: "thread-1",
      fromProviderAccountId: "personal",
      skipOutgoingRecap: true,
    });
  });
});
