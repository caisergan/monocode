import { describe, expect, it, vi } from "vitest";
import {
  antigravityProbeFailure,
  fetchDevinUsage,
  HostUsageCache,
  parseAntigravityUsage,
  parseDevinUserStatus,
  parseEnvValue,
  parseHermesConfiguredProvider,
  serializeHostUsage,
  type UsageFetchResult,
} from "./usage";

describe("host usage parsers", () => {
  it("parses Antigravity groups with Gemini first and epoch resets cleared", () => {
    const output = JSON.stringify({
      conversation_id: "",
      status: "SUCCESS",
      response: "…",
      num_turns: 0,
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Claude and GPT models",
              description: "Models within this group: Claude Opus 5.5, GPT-OSS 120B",
              buckets: [
                {
                  id: "3p-weekly",
                  window: "weekly",
                  remaining_fraction: 0.1,
                  reset_time: "2026-12-01T00:00:00Z",
                },
                {
                  id: "3p-5h",
                  window: "5h",
                  remaining_fraction: 1,
                  reset_time: "1970-01-01T00:00:00Z",
                },
              ],
            },
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  window: "weekly",
                  remaining_fraction: 0.85,
                  reset_time: "2026-12-04T15:04:49Z",
                },
                {
                  id: "gemini-5h",
                  window: "5h",
                  remaining_fraction: 1,
                  reset_time: "1970-01-01T00:00:00Z",
                },
              ],
            },
          ],
        },
      },
    });
    const parsed = parseAntigravityUsage(output, 1_700_000_000_000);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.snapshot.windows).toHaveLength(2);
    expect(parsed.snapshot.windows[0]).toEqual({
      minutes: 300,
      usedPercent: 0,
      resetsAt: null,
    });
    expect(parsed.snapshot.windows[1].minutes).toBe(10_080);
    expect(parsed.snapshot.windows[1].usedPercent).toBeCloseTo(15, 5);
    expect(parsed.snapshot.windows[1].resetsAt).toBe(1_796_396_689_000);
    expect(parsed.snapshot.groups.map((g) => g.name)).toEqual([
      "Gemini Models",
      "Claude and GPT models",
    ]);
    expect(parsed.snapshot.groups[1].models).toBe(
      "Claude Opus 5.5, GPT-OSS 120B",
    );
    expect(parsed.snapshot.groups[1].windows[0].minutes).toBe(300);
    expect(parsed.snapshot.groups[1].windows[1].usedPercent).toBeCloseTo(90, 5);
  });

  it("treats plain-text Antigravity output and empty groups as unavailable", () => {
    const plain = parseAntigravityUsage(
      "/usage is not available with a Gemini API key.\nSee AI Studio.",
    );
    expect(plain).toEqual({
      ok: false,
      unavailable: true,
      message: "/usage is not available with a Gemini API key.",
    });

    const emptyGroups = parseAntigravityUsage(
      JSON.stringify({ response: "", command: { data: { groups: [] } } }),
    );
    expect(emptyGroups.ok).toBe(false);
    if (!emptyGroups.ok) expect(emptyGroups.unavailable).toBe(true);

    const blank = parseAntigravityUsage("   ");
    expect(blank.ok).toBe(false);
    if (!blank.ok) expect(blank.unavailable).toBe(false);
  });

  it("parses Devin proto3 status windows and drops hidden quotas", () => {
    const parsed = parseDevinUserStatus(
      {
        userStatus: {
          planStatus: {
            planInfo: { hideDailyQuota: false },
            dailyQuotaResetAtUnix: "1791273600",
            weeklyQuotaRemainingPercent: 42,
            weeklyQuotaResetAtUnix: "1791705600",
          },
        },
      },
      1_700_000_000_000,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.snapshot.windows).toEqual([
      { usedPercent: 100, minutes: 1_440, resetsAt: 1_791_273_600_000 },
      { usedPercent: 58, minutes: 10_080, resetsAt: 1_791_705_600_000 },
    ]);

    const hidden = parseDevinUserStatus({
      userStatus: {
        planStatus: {
          planInfo: { hideDailyQuota: true },
          dailyQuotaRemainingPercent: 80,
          dailyQuotaResetAtUnix: "1791273600",
        },
      },
    });
    expect(hidden.ok).toBe(true);
    if (hidden.ok) expect(hidden.snapshot.windows).toEqual([]);
  });

  it("parses Hermes config provider and .env key precedence", () => {
    expect(
      parseHermesConfiguredProvider(
        "# top\nmodel:\n  default: foo\n  provider: opencode-go # go\nauxiliary:\n  provider: other\n",
      ),
    ).toBe("opencode-go");
    expect(
      parseEnvValue(
        'OPENCODE_GO_API_KEY=old\nexport OPENCODE_GO_API_KEY="oc_new" # note\n',
        "OPENCODE_GO_API_KEY",
      ),
    ).toBe("oc_new");
  });
});

describe("HostUsageCache", () => {
  it("caches probes within TTL, honors refresh, preserves stale snapshots, and serializes groups", async () => {
    let clock = 1_700_000_000_000;
    const fetcher = vi.fn<
      (provider: string, model?: string) => Promise<UsageFetchResult>
    >(async () => ({
      ok: true,
      snapshot: {
        updatedAt: clock,
        windows: [
          { usedPercent: 25, minutes: 300, resetsAt: clock + 2 * 3_600_000 },
        ],
        groups: [
          {
            name: "Gemini Models",
            models: "Gemini 4 Neon",
            windows: [
              {
                usedPercent: 25,
                minutes: 300,
                resetsAt: clock + 2 * 3_600_000,
              },
            ],
          },
        ],
      },
    }));

    const cache = new HostUsageCache(fetcher, () => clock);

    const first = await cache.read("antigravity");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(first.accounts.default.status).toEqual({
      tone: "ready",
      label: "Ready",
      detail: null,
    });
    expect(first.accounts.default.stale).toBe(false);
    expect(first.accounts.default.meters[0]).toEqual({
      title: "5h",
      usedPercent: 25,
      percent: 25,
      label: "25% used",
      reset: "Resets in 2h",
    });
    expect(first.accounts.default.groups?.[0].name).toBe("Gemini Models");

    // Within 15m TTL: cached without re-probing.
    clock += 60_000;
    await cache.read("antigravity");
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Transient failure on forced refresh keeps the last snapshot as stale.
    fetcher.mockResolvedValueOnce({
      ok: false,
      unavailable: false,
      message: "Temporary timeout",
    });
    const stale = await cache.read("antigravity", { refresh: true });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(stale.accounts.default.stale).toBe(true);
    expect(stale.accounts.default.meters[0].title).toBe("5h");

    // Unavailable clears snapshot and surfaces the message.
    fetcher.mockResolvedValueOnce({
      ok: false,
      unavailable: true,
      message: "Antigravity CLI not found",
    });
    const cleared = await cache.read("antigravity", { refresh: true });
    expect(cleared.accounts.default.meters).toEqual([]);
    expect(cleared.accounts.default.groups).toBeUndefined();
    expect(cleared.accounts.default.status).toEqual({
      tone: "unknown",
      label: "Antigravity CLI not found",
      detail: null,
    });
  });

  it("serializes exhausted and low headroom tones", () => {
    const now = 1_700_000_000_000;
    const low = serializeHostUsage(
      {
        snapshot: {
          updatedAt: now,
          windows: [{ usedPercent: 85, minutes: 300, resetsAt: null }],
          groups: [],
        },
        error: null,
        fetching: false,
      },
      now,
    );
    expect(low.status).toEqual({
      tone: "low",
      label: "Running low",
      detail: "15% left",
    });

    const exhausted = serializeHostUsage(
      {
        snapshot: {
          updatedAt: now,
          windows: [
            { usedPercent: 100, minutes: 300, resetsAt: now + 31 * 60_000 },
          ],
          groups: [],
        },
        error: null,
        fetching: false,
      },
      now,
    );
    expect(exhausted.status).toEqual({
      tone: "exhausted",
      label: "Exhausted",
      detail: "back in 31m",
    });
  });

  it("coalesces concurrent non-refresh reads onto an in-flight cold probe instead of returning Checking", async () => {
    let clock = 1_700_000_000_000;
    let resolveProbe!: (result: UsageFetchResult) => void;
    const fetcher = vi.fn<
      (provider: string, model?: string) => Promise<UsageFetchResult>
    >(
      () =>
        new Promise<UsageFetchResult>((resolve) => {
          resolveProbe = resolve;
        }),
    );

    const cache = new HostUsageCache(fetcher, () => clock);

    const firstPromise = cache.read("claude");
    const secondPromise = cache.read("claude");
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Ensure the second request does NOT resolve prematurely while probe is running.
    let secondSettled = false;
    void secondPromise.then(() => {
      secondSettled = true;
    });
    await Promise.resolve();
    expect(secondSettled).toBe(false);

    clock += 2_000;
    resolveProbe({
      ok: true,
      snapshot: {
        updatedAt: clock,
        windows: [{ usedPercent: 40, minutes: 300, resetsAt: null }],
        groups: [],
      },
    });

    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(first.accounts.default.status.tone).toBe("ready");
    expect(second.accounts.default.status.tone).toBe("ready");
    expect(second.accounts.default.stale).toBe(false);
    expect(second.accounts.default.meters[0].label).toBe("40% used");
  });

  it("serves expired snapshots immediately via stale-while-revalidate and still awaits explicit refresh", async () => {
    let clock = 1_700_000_000_000;
    let resolveBg!: (result: UsageFetchResult) => void;
    const fetcher = vi
      .fn<(provider: string, model?: string) => Promise<UsageFetchResult>>()
      .mockResolvedValueOnce({
        ok: true,
        snapshot: {
          updatedAt: clock,
          windows: [{ usedPercent: 20, minutes: 300, resetsAt: null }],
          groups: [],
        },
      })
      .mockImplementationOnce(
        () =>
          new Promise<UsageFetchResult>((resolve) => {
            resolveBg = resolve;
          }),
      )
      .mockResolvedValueOnce({
        ok: true,
        snapshot: {
          updatedAt: clock + 20 * 60_000,
          windows: [{ usedPercent: 80, minutes: 300, resetsAt: null }],
          groups: [],
        },
      });

    const cache = new HostUsageCache(fetcher, () => clock);
    const initial = await cache.read("codex");
    expect(initial.accounts.default.stale).toBe(false);
    expect(initial.accounts.default.meters[0].usedPercent).toBe(20);
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Expire the 15-minute TTL.
    clock += 16 * 60_000;

    // Non-refresh immediately returns cached snapshot marked stale while refreshing in background.
    const swr = await cache.read("codex");
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(swr.accounts.default.stale).toBe(true);
    expect(swr.accounts.default.updatedAt).toBe(1_700_000_000_000);
    expect(swr.accounts.default.meters[0].usedPercent).toBe(20);

    // Another non-refresh while background refresh is in-flight still returns stale without double-probing.
    const swrDuringBg = await cache.read("codex");
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(swrDuringBg.accounts.default.stale).toBe(true);
    expect(swrDuringBg.accounts.default.meters[0].usedPercent).toBe(20);

    // Background refresh settles; subsequent read returns fresh updated snapshot.
    clock += 1_000;
    resolveBg({
      ok: true,
      snapshot: {
        updatedAt: clock,
        windows: [{ usedPercent: 55, minutes: 300, resetsAt: null }],
        groups: [],
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    const updated = await cache.read("codex");
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(updated.accounts.default.stale).toBe(false);
    expect(updated.accounts.default.updatedAt).toBe(clock);
    expect(updated.accounts.default.meters[0].usedPercent).toBe(55);

    // Explicit refresh: true awaits a fresh probe immediately.
    const forced = await cache.read("codex", { refresh: true });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(forced.accounts.default.stale).toBe(false);
    expect(forced.accounts.default.meters[0].usedPercent).toBe(80);
  });

  it("preserves negative caching within TTL after an unavailable probe settles", async () => {
    let clock = 1_700_000_000_000;
    const fetcher = vi.fn<
      (provider: string, model?: string) => Promise<UsageFetchResult>
    >(async () => ({
      ok: false,
      unavailable: true,
      message: "Devin not signed in",
    }));

    const cache = new HostUsageCache(fetcher, () => clock);
    const first = await cache.read("devin");
    expect(first.accounts.default.status).toEqual({
      tone: "unknown",
      label: "Devin not signed in",
      detail: null,
    });
    expect(fetcher).toHaveBeenCalledTimes(1);

    clock += 60_000;
    const second = await cache.read("devin");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(second.accounts.default.status.label).toBe("Devin not signed in");
  });
});

describe("host usage probe failures", () => {
  // execFile's errors: Node's own message names the binary and its args.
  const execError = (extra: Record<string, unknown>) =>
    Object.assign(
      new Error("Command failed: /home/me/.local/bin/agy -p /usage --output-format json"),
      extra,
    );

  it("reads what agy printed even when it exits with an error", () => {
    const result = antigravityProbeFailure(
      execError({ code: 1, stdout: "This account uses a Gemini API key.\n" }),
    );
    expect(result).toEqual({
      ok: false,
      unavailable: true,
      message: "This account uses a Gemini API key.",
    });
  });

  it("keeps the last reading on a timeout and never shows Node's message", () => {
    const timedOut = antigravityProbeFailure(
      execError({ killed: true, signal: "SIGTERM", code: null, stdout: "" }),
    );
    expect(timedOut).toEqual({
      ok: false,
      unavailable: false,
      message: "Antigravity usage timed out. Try refreshing.",
    });
    const silent = antigravityProbeFailure(execError({ code: 2, stdout: "" }));
    expect(silent.ok === false && silent.message).toBe(
      "Antigravity usage came back empty.",
    );
    const spawn = antigravityProbeFailure(
      Object.assign(new Error("spawn agy EACCES"), { code: "EACCES" }),
    );
    expect(spawn).toEqual({
      ok: false,
      unavailable: true,
      message: "Antigravity CLI could not start.",
    });
  });

  it("serializes usage left when a machine's phone asks for it", async () => {
    const cache = new HostUsageCache(
      async () => ({
        ok: true,
        snapshot: {
          windows: [{ usedPercent: 30, minutes: 300, resetsAt: null }],
          groups: [],
          updatedAt: 1,
        },
      }),
      () => 1_000,
    );
    const left = await cache.read("claude", { showRemaining: true });
    expect(left.accounts.default.meters[0]).toMatchObject({
      usedPercent: 30,
      percent: 70,
      label: "70% left",
    });
    const used = await cache.read("claude");
    expect(used.accounts.default.meters[0].label).toBe("30% used");
  });
});

describe("fetchDevinUsage", () => {
  it("fails fast without spawning devin --version when local credentials are missing", async () => {
    const resolveBinary = vi.fn(async () => "/usr/local/bin/devin");
    const readCredentials = vi.fn(async () => null);
    const readVersion = vi.fn(async () => "1.2.3");
    const fetchImpl = vi.fn<typeof fetch>();

    const result = await fetchDevinUsage({
      resolveBinary,
      readCredentials,
      readVersion,
      fetchImpl,
    });

    expect(result).toEqual({
      ok: false,
      unavailable: true,
      message: "Devin not signed in",
    });
    expect(resolveBinary).toHaveBeenCalledTimes(1);
    expect(readCredentials).toHaveBeenCalledTimes(1);
    expect(readVersion).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reports missing binary before checking credentials or version", async () => {
    const resolveBinary = vi.fn(async () => {
      throw new Error("not found");
    });
    const readCredentials = vi.fn(async () => null);
    const readVersion = vi.fn(async () => "1.2.3");

    const result = await fetchDevinUsage({
      resolveBinary,
      readCredentials,
      readVersion,
    });

    expect(result).toEqual({
      ok: false,
      unavailable: true,
      message: "Devin CLI not found",
    });
    expect(readCredentials).not.toHaveBeenCalled();
    expect(readVersion).not.toHaveBeenCalled();
  });

  it("checks CLI version and fetches usage when binary and credentials are present", async () => {
    const resolveBinary = vi.fn(async () => "/usr/local/bin/devin");
    const readCredentials = vi.fn(async () => ({
      apiKey: "test-key",
      apiServer: "https://server.codeium.com",
    }));
    const readVersion = vi.fn(async () => "2.4.1");
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            userStatus: {
              planStatus: {
                dailyQuotaRemainingPercent: 70,
                dailyQuotaResetAtUnix: "1791273600",
              },
            },
          }),
          { status: 200 },
        ),
    );

    const result = await fetchDevinUsage({
      resolveBinary,
      readCredentials,
      readVersion,
      fetchImpl,
    });

    expect(readVersion).toHaveBeenCalledWith("/usr/local/bin/devin");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.snapshot.windows[0].usedPercent).toBe(30);
    }
  });
});
