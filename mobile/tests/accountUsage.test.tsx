import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetModelBookmarks } from "@/features/models/modelBookmarksStore";
import { useModelBookmarks } from "@/features/models/modelFavorites";
import {
  clearAccountUsageCacheForTests,
  reportsProviderUsage,
  USAGE_CAPABLE_PROVIDERS,
  useAccountUsage,
  useMultiProviderUsage,
  type AccountUsageSnapshot,
} from "@/features/models/useAccountUsage";
import type { Harness } from "@/features/workspace/types";

const desktop = vi.hoisted(() => ({
  command: vi.fn(),
  fingerprint: "desktop",
  deviceId: "desktop-id",
}));
const storage = vi.hoisted(() => ({
  map: new Map<string, string>(),
  fail: false,
}));
vi.mock("@/features/connection/ConnectionProvider", () => ({
  useConnection: () => ({
    command: desktop.command,
    pairing: {
      desktop: {
        fingerprint: desktop.fingerprint,
        deviceId: desktop.deviceId,
      },
    },
  }),
}));
vi.mock("expo-sqlite/kv-store", () => ({
  default: {
    getItemSync: (key: string) => {
      if (storage.fail) throw new Error("sqlite unavailable");
      return storage.map.get(key) ?? null;
    },
    setItem: (key: string, value: string) => {
      if (storage.fail) return Promise.reject(new Error("sqlite unavailable"));
      storage.map.set(key, value);
      return Promise.resolve();
    },
    removeItem: (key: string) => {
      storage.map.delete(key);
      return Promise.resolve();
    },
  },
}));
(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const response = (
  label: string,
  extra?: Partial<AccountUsageSnapshot>,
) => ({
  accounts: {
    default: {
      status: { tone: "ready" as const, label, detail: null },
      updatedAt: 1,
      stale: false,
      meters: [],
      ...extra,
    },
  },
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe("mobile usage refresh", () => {
  let root: ReturnType<typeof createRoot>;
  let usage: ReturnType<typeof useAccountUsage>;
  function Probe({ provider }: { provider: string }) {
    usage = useAccountUsage("project", provider);
    return null;
  }
  const render = (provider = "codex") =>
    act(async () => {
      root.render(<Probe provider={provider} />);
      await Promise.resolve();
    });
  beforeEach(() => {
    vi.clearAllMocks();
    desktop.fingerprint = "desktop";
    desktop.deviceId = "desktop-id";
    desktop.command.mockResolvedValue(response("Ready"));
    root = createRoot(document.createElement("div"));
  });
  afterEach(() => act(() => root.unmount()));

  it("keeps the last snapshot visible during a forced refresh and avoids duplicate probes", async () => {
    await render();
    expect(desktop.command).toHaveBeenCalledWith("accounts.usage", {
      projectId: "project",
      provider: "codex",
    });
    const fresh = deferred<ReturnType<typeof response>>();
    desktop.command.mockReturnValue(fresh.promise);
    act(() => {
      usage.refresh();
      usage.refresh();
    });
    expect(desktop.command).toHaveBeenCalledTimes(2);
    expect(desktop.command).toHaveBeenLastCalledWith("accounts.usage", {
      projectId: "project",
      provider: "codex",
      refresh: true,
    });
    expect(usage.accounts.default.status.label).toBe("Ready");
    expect(usage.refreshing).toBe(true);
    await act(async () => {
      fresh.resolve(response("Updated"));
    });
    expect(usage.accounts.default.status.label).toBe("Updated");
    expect(usage.refreshing).toBe(false);
  });

  it("retains usage and exposes retry when the desktop cannot be reached", async () => {
    await render();
    desktop.command.mockRejectedValue(new Error("Connection lost"));
    await act(async () => usage.refresh());
    expect(usage.accounts.default.status.label).toBe("Ready");
    expect(usage.error).toBe("Could not refresh usage. Try again.");
    expect(usage.refreshing).toBe(false);
    desktop.command.mockResolvedValue(response("Recovered"));
    await act(async () => usage.refresh());
    expect(usage.error).toBeNull();
    expect(usage.accounts.default.status.label).toBe("Recovered");
  });

  it("forces a fresh probe after a manual refresh during the first load", async () => {
    const first = deferred<ReturnType<typeof response>>();
    desktop.command.mockReturnValueOnce(first.promise);
    await render();
    act(() => usage.refresh());
    expect(desktop.command).toHaveBeenCalledTimes(1);
    await act(async () => {
      first.resolve(response("First"));
    });
    expect(desktop.command).toHaveBeenCalledTimes(2);
    expect(desktop.command).toHaveBeenLastCalledWith("accounts.usage", {
      projectId: "project",
      provider: "codex",
      refresh: true,
    });
    expect(usage.refreshing).toBe(false);
  });

  it("ignores late replies after changing provider or paired desktop", async () => {
    const old = deferred<ReturnType<typeof response>>();
    desktop.command.mockReturnValueOnce(old.promise);
    await render();
    await render("claude");
    expect(usage.accounts.default.status.label).toBe("Ready");
    await act(async () => old.resolve(response("Old Codex account")));
    expect(usage.accounts.default.status.label).toBe("Ready");
    desktop.fingerprint = "different-desktop";
    desktop.command.mockReturnValue(new Promise(() => {}));
    await render("claude");
    expect(usage.accounts).toEqual({});
  });

  it("explains an older desktop's missing support and skips providers without accounts", async () => {
    desktop.command.mockRejectedValue(
      new Error("Unsupported mobile operation"),
    );
    await render();
    expect(usage.error).toBe("Update the desktop app to show account usage.");
    desktop.command.mockClear();
    await render("pi");
    expect(desktop.command).not.toHaveBeenCalled();
    expect(usage.refreshing).toBe(false);
  });
});

describe("multi-provider usage", () => {
  let root: ReturnType<typeof createRoot>;
  let multi: ReturnType<typeof useMultiProviderUsage>;
  function MultiProbe({
    projectId = "project",
    providers,
  }: {
    projectId?: string;
    providers: readonly Harness[];
  }) {
    multi = useMultiProviderUsage(projectId, providers);
    return null;
  }
  const renderMulti = (
    providers: readonly Harness[],
    projectId: string | undefined = "project",
  ) =>
    act(async () => {
      root.render(<MultiProbe projectId={projectId} providers={providers} />);
      await Promise.resolve();
    });

  beforeEach(() => {
    vi.clearAllMocks();
    clearAccountUsageCacheForTests();
    desktop.fingerprint = "desktop";
    desktop.deviceId = "desktop-id";
    root = createRoot(document.createElement("div"));
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
  });

  it("reports all usage-capable providers and skips non-usage harnesses", async () => {
    expect(USAGE_CAPABLE_PROVIDERS).toEqual([
      "claude",
      "antigravity",
      "codex",
      "pi",
      "opencode",
      "devin",
      "hermes",
    ]);
    expect(reportsProviderUsage("antigravity")).toBe(true);
    expect(reportsProviderUsage("cursor")).toBe(false);
    expect(reportsProviderUsage(undefined)).toBe(false);

    desktop.command.mockImplementation((_method: string, params: { provider: string }) => {
      if (params.provider === "antigravity") {
        return Promise.resolve(
          response("Antigravity Ready", {
            groups: [
              {
                name: "Gemini",
                models: "Gemini 4 Carbon",
                meters: [
                  {
                    title: "5h",
                    usedPercent: 20,
                    percent: 20,
                    label: "20% used",
                    reset: "Resets in 2h",
                  },
                ],
              },
            ],
          }),
        );
      }
      return Promise.resolve(response(`${params.provider} Ready`));
    });

    await renderMulti(["claude", "antigravity", "codex", "cursor"]);
    expect(desktop.command).toHaveBeenCalledTimes(3);
    expect(multi.byProvider.claude?.accounts.default.status.label).toBe(
      "claude Ready",
    );
    expect(multi.byProvider.antigravity?.accounts.default.status.label).toBe(
      "Antigravity Ready",
    );
    expect(
      multi.byProvider.antigravity?.accounts.default.groups?.[0]?.name,
    ).toBe("Gemini");
    expect(multi.byProvider.codex?.accounts.default.status.label).toBe(
      "codex Ready",
    );
    expect(multi.byProvider.cursor).toBeUndefined();
  });

  it("isolates older-desktop rejections on antigravity without affecting claude or codex", async () => {
    desktop.command.mockImplementation((_method: string, params: { provider: string }) => {
      if (params.provider === "antigravity") {
        return Promise.reject(
          new Error(
            "Usage is only available for Claude Code and Codex accounts",
          ),
        );
      }
      return Promise.resolve(response(`${params.provider} OK`));
    });

    await renderMulti(["claude", "antigravity", "codex"]);

    expect(multi.byProvider.claude?.error).toBeNull();
    expect(multi.byProvider.claude?.accounts.default.status.label).toBe(
      "claude OK",
    );
    expect(multi.byProvider.codex?.error).toBeNull();
    expect(multi.byProvider.codex?.accounts.default.status.label).toBe(
      "codex OK",
    );
    expect(multi.byProvider.antigravity?.accounts).toEqual({});
    expect(multi.byProvider.antigravity?.error).toBe(
      "Update the desktop app to show usage for this provider.",
    );
    expect(multi.byProvider.antigravity?.refreshing).toBe(false);
  });

  it("explains when an older machine host does not yet serve accounts.usage", async () => {
    desktop.command.mockRejectedValue(
      new Error("Account usage shows on your desktop"),
    );
    await renderMulti(["antigravity"]);
    expect(multi.byProvider.antigravity?.error).toBe(
      "Update the machine host to show usage here.",
    );
    expect(multi.byProvider.antigravity?.refreshing).toBe(false);
  });

  it("refreshes a single provider without clobbering other providers", async () => {
    desktop.command.mockImplementation((_method: string, params: { provider: string }) =>
      Promise.resolve(response(`${params.provider} v1`)),
    );
    await renderMulti(["claude", "antigravity", "codex"]);

    const freshClaude = deferred<ReturnType<typeof response>>();
    desktop.command.mockImplementation((_method: string, params: { provider: string }) => {
      if (params.provider === "claude") return freshClaude.promise;
      return Promise.resolve(response(`${params.provider} v2`));
    });

    act(() => {
      multi.refresh("claude");
    });

    expect(desktop.command).toHaveBeenCalledTimes(4);
    expect(desktop.command).toHaveBeenLastCalledWith("accounts.usage", {
      projectId: "project",
      provider: "claude",
      refresh: true,
    });
    expect(multi.byProvider.claude?.refreshing).toBe(true);
    expect(multi.byProvider.claude?.accounts.default.status.label).toBe(
      "claude v1",
    );
    expect(multi.byProvider.codex?.refreshing).toBe(false);
    expect(multi.byProvider.codex?.accounts.default.status.label).toBe(
      "codex v1",
    );
    expect(multi.byProvider.antigravity?.accounts.default.status.label).toBe(
      "antigravity v1",
    );

    await act(async () => {
      freshClaude.resolve(response("claude v2"));
    });
    expect(multi.byProvider.claude?.refreshing).toBe(false);
    expect(multi.byProvider.claude?.accounts.default.status.label).toBe(
      "claude v2",
    );
    expect(multi.byProvider.codex?.accounts.default.status.label).toBe(
      "codex v1",
    );
    expect(multi.byProvider.antigravity?.accounts.default.status.label).toBe(
      "antigravity v1",
    );
  });

  it("scopes Pi and Hermes by the chosen model, loads a Mono's chat, and asks a machine for usage left", async () => {
    desktop.command.mockImplementation(
      async (_method: string, params: { provider: string }) =>
        response(`${params.provider} ready`),
    );
    let options: Parameters<typeof useMultiProviderUsage>[2] = {
      models: { pi: "pi:anthropic/claude-sonnet", claude: "claude-opus" },
    };
    function OptionsProbe({ projectId }: { projectId?: string }) {
      multi = useMultiProviderUsage(projectId, ["pi", "claude"], options);
      return null;
    }
    await act(async () => {
      root.render(<OptionsProbe projectId="project" />);
      await Promise.resolve();
    });
    expect(desktop.command).toHaveBeenCalledWith("accounts.usage", {
      projectId: "project",
      provider: "pi",
      model: "pi:anthropic/claude-sonnet",
    });
    // Claude's usage is the account's, whatever the model.
    expect(desktop.command).toHaveBeenCalledWith("accounts.usage", {
      projectId: "project",
      provider: "claude",
    });

    // Another Pi provider is another bill: loaded again; Claude stays put.
    desktop.command.mockClear();
    options = { models: { pi: "pi:openai-codex/gpt-5", claude: "claude-sonnet" } };
    await act(async () => {
      root.render(<OptionsProbe projectId="project" />);
      await Promise.resolve();
    });
    expect(desktop.command).toHaveBeenCalledTimes(1);
    expect(desktop.command).toHaveBeenCalledWith("accounts.usage", {
      projectId: "project",
      provider: "pi",
      model: "pi:openai-codex/gpt-5",
    });

    // A Mono's chat has no project: it loads without one, never a session ID.
    desktop.command.mockClear();
    options = { enabled: true, showRemaining: true };
    await act(async () => {
      root.render(<OptionsProbe />);
      await Promise.resolve();
    });
    expect(desktop.command).toHaveBeenCalledWith("accounts.usage", {
      provider: "claude",
      showRemaining: true,
    });
    expect(multi.byProvider.claude?.accounts.default?.status.label).toBe(
      "claude ready",
    );
  });

  it("resets cleanly and ignores late replies when the desktop fingerprint changes", async () => {
    const slowClaude = deferred<ReturnType<typeof response>>();
    desktop.command.mockImplementation((_method: string, params: { provider: string }) => {
      if (params.provider === "claude") return slowClaude.promise;
      return Promise.resolve(response("codex desktop-1"));
    });

    await renderMulti(["claude", "codex"]);
    expect(multi.byProvider.codex?.accounts.default.status.label).toBe(
      "codex desktop-1",
    );

    desktop.fingerprint = "desktop-2";
    const nextClaude = deferred<ReturnType<typeof response>>();
    const nextCodex = deferred<ReturnType<typeof response>>();
    desktop.command.mockImplementation((_method: string, params: { provider: string }) =>
      params.provider === "claude" ? nextClaude.promise : nextCodex.promise,
    );

    await renderMulti(["claude", "codex"]);
    expect(multi.byProvider.codex?.accounts).toEqual({});
    expect(multi.byProvider.codex?.refreshing).toBe(true);
    expect(multi.byProvider.claude?.accounts).toEqual({});
    expect(multi.byProvider.claude?.refreshing).toBe(true);

    // Late response from desktop-1 must be ignored.
    await act(async () => {
      slowClaude.resolve(response("stale desktop-1"));
    });
    expect(multi.byProvider.claude?.accounts).toEqual({});
    expect(multi.byProvider.claude?.refreshing).toBe(true);

    await act(async () => {
      nextClaude.resolve(response("claude desktop-2"));
      nextCodex.resolve(response("codex desktop-2"));
    });
    expect(multi.byProvider.claude?.accounts.default.status.label).toBe(
      "claude desktop-2",
    );
    expect(multi.byProvider.codex?.accounts.default.status.label).toBe(
      "codex desktop-2",
    );
  });

  it("reuses fresh module-level cached usage immediately across unmount and remount, and quietly revalidates when stale", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    desktop.command.mockResolvedValueOnce(response("Cached 30%"));

    function DeckProbe({
      activeProvider = "codex",
      deckOpen = false,
    }: {
      activeProvider?: Harness;
      deckOpen?: boolean;
    }) {
      multi = useMultiProviderUsage("project", ["codex", "claude"], {
        activeProvider,
        deckOpen,
      });
      return null;
    }

    await act(async () => {
      root.render(<DeckProbe />);
      await Promise.resolve();
    });
    expect(desktop.command).toHaveBeenCalledTimes(1);
    expect(multi.byProvider.codex?.accounts.default.status.label).toBe(
      "Cached 30%",
    );

    // Unmount and remount within the 60s freshness window: instant cache hit, zero RPCs.
    act(() => root.unmount());
    desktop.command.mockClear();
    root = createRoot(document.createElement("div"));
    await act(async () => {
      root.render(<DeckProbe />);
      await Promise.resolve();
    });
    expect(desktop.command).not.toHaveBeenCalled();
    expect(multi.byProvider.codex?.accounts.default.status.label).toBe(
      "Cached 30%",
    );
    expect(multi.byProvider.codex?.refreshing).toBe(false);

    // Advance past 60s freshness window, unmount and remount: cached data shows
    // immediately with refreshing: false while quietly revalidating in background.
    act(() => root.unmount());
    vi.advanceTimersByTime(61_000);
    const reval = deferred<ReturnType<typeof response>>();
    desktop.command.mockReturnValueOnce(reval.promise);
    root = createRoot(document.createElement("div"));
    await act(async () => {
      root.render(<DeckProbe />);
      await Promise.resolve();
    });
    expect(desktop.command).toHaveBeenCalledTimes(1);
    expect(multi.byProvider.codex?.accounts.default.status.label).toBe(
      "Cached 30%",
    );
    expect(multi.byProvider.codex?.refreshing).toBe(false);

    await act(async () => {
      reval.resolve(response("Fresh 35%"));
    });
    expect(multi.byProvider.codex?.accounts.default.status.label).toBe(
      "Fresh 35%",
    );
    expect(multi.byProvider.codex?.refreshing).toBe(false);
  });

  it("fetches only the active provider when deckOpen is false and lazily fetches others with bounded concurrency when opened", async () => {
    const pending = new Map<
      Harness,
      ReturnType<typeof deferred<ReturnType<typeof response>>>
    >();
    const requested: Harness[] = [];
    desktop.command.mockImplementation(
      (_method: string, params: { provider: Harness }) => {
        requested.push(params.provider);
        const slot = deferred<ReturnType<typeof response>>();
        pending.set(params.provider, slot);
        return slot.promise;
      },
    );

    function LazyProbe({
      activeProvider,
      deckOpen,
    }: {
      activeProvider: Harness;
      deckOpen: boolean;
    }) {
      multi = useMultiProviderUsage("project", USAGE_CAPABLE_PROVIDERS, {
        activeProvider,
        deckOpen,
      });
      return null;
    }

    // 1. Mount closed on codex (index 2): ONLY 1 RPC fired (no 7-way burst!).
    await act(async () => {
      root.render(<LazyProbe activeProvider="codex" deckOpen={false} />);
      await Promise.resolve();
    });
    expect(requested).toEqual(["codex"]);
    expect(multi.byProvider.codex?.refreshing).toBe(true);
    expect(multi.byProvider.claude?.refreshing).toBe(false);
    expect(multi.byProvider.hermes?.refreshing).toBe(false);

    await act(async () => {
      pending.get("codex")!.resolve(response("codex ready"));
    });
    expect(multi.byProvider.codex?.accounts.default.status.label).toBe(
      "codex ready",
    );

    // 2. Open Usage Deck: codex is fresh (not re-fetched); only nearest 2 neighbors
    //    start concurrently (pi @ index 3 and antigravity @ index 1).
    await act(async () => {
      root.render(<LazyProbe activeProvider="codex" deckOpen />);
      await Promise.resolve();
    });
    expect(requested).toEqual(["codex", "pi", "antigravity"]);
    expect(multi.byProvider.hermes?.refreshing).toBe(true);

    // 3. Switch active tab to hermes while pi and antigravity are still pending:
    //    hermes is immediately prioritized without waiting on slow probes.
    await act(async () => {
      root.render(<LazyProbe activeProvider="hermes" deckOpen />);
      await Promise.resolve();
    });
    expect(requested).toEqual(["codex", "pi", "antigravity", "hermes"]);

    // 4. Resolving in-flight slots drains the remaining queue nearest to hermes
    //    (devin -> opencode -> claude) while keeping background concurrency <= 2.
    await act(async () => {
      pending.get("pi")!.resolve(response("pi ready"));
      await Promise.resolve();
    });
    // Still 2 in flight (antigravity + hermes), so nothing extra dispatched yet.
    expect(requested).toEqual(["codex", "pi", "antigravity", "hermes"]);

    await act(async () => {
      pending.get("antigravity")!.resolve(response("antigravity ready"));
      await Promise.resolve();
    });
    expect(requested).toEqual([
      "codex",
      "pi",
      "antigravity",
      "hermes",
      "devin",
    ]);

    await act(async () => {
      pending.get("hermes")!.resolve(response("hermes ready"));
      pending.get("devin")!.resolve(response("devin ready"));
      await Promise.resolve();
    });
    expect(requested).toEqual([
      "codex",
      "pi",
      "antigravity",
      "hermes",
      "devin",
      "opencode",
      "claude",
    ]);

    await act(async () => {
      pending.get("opencode")!.resolve(response("opencode ready"));
      pending.get("claude")!.resolve(response("claude ready"));
      await Promise.resolve();
    });
    expect(multi.byProvider.claude?.accounts.default.status.label).toBe(
      "claude ready",
    );
    expect(multi.byProvider.hermes?.accounts.default.status.label).toBe(
      "hermes ready",
    );
  });

  it("automatically re-polls checking responses without refresh:true until settled, caps retries, and cleans up on unmount", async () => {
    vi.useFakeTimers();
    const checking = () =>
      response("Checking…", {
        status: { tone: "checking", label: "Checking…", detail: null },
      });

    // Case A: checking -> checking -> settled
    desktop.command
      .mockResolvedValueOnce(checking())
      .mockResolvedValueOnce(checking())
      .mockResolvedValueOnce(response("Codex 25%"));

    await renderMulti(["codex"]);
    expect(desktop.command).toHaveBeenCalledTimes(1);
    expect(multi.byProvider.codex?.refreshing).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_500);
    });
    expect(desktop.command).toHaveBeenCalledTimes(2);
    expect(desktop.command).toHaveBeenLastCalledWith("accounts.usage", {
      projectId: "project",
      provider: "codex",
    });
    expect(multi.byProvider.codex?.refreshing).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_500);
    });
    expect(desktop.command).toHaveBeenCalledTimes(3);
    expect(multi.byProvider.codex?.refreshing).toBe(false);
    expect(multi.byProvider.codex?.accounts.default.status.label).toBe(
      "Codex 25%",
    );

    // No further polling once settled.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(desktop.command).toHaveBeenCalledTimes(3);

    // Case B: bounded retry cap (initial + 3 automatic retries = 4 calls max).
    act(() => root.unmount());
    clearAccountUsageCacheForTests();
    desktop.command.mockReset();
    desktop.command.mockResolvedValue(checking());
    root = createRoot(document.createElement("div"));

    await renderMulti(["devin"]);
    expect(desktop.command).toHaveBeenCalledTimes(1);
    expect(multi.byProvider.devin?.refreshing).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_500);
    });
    expect(desktop.command).toHaveBeenCalledTimes(2);
    expect(multi.byProvider.devin?.refreshing).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_500);
    });
    expect(desktop.command).toHaveBeenCalledTimes(3);
    expect(multi.byProvider.devin?.refreshing).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_500);
    });
    expect(desktop.command).toHaveBeenCalledTimes(4);
    expect(multi.byProvider.devin?.refreshing).toBe(false);

    // Retry cap reached: advancing further triggers zero additional polls.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(desktop.command).toHaveBeenCalledTimes(4);

    // Case C: unmount cancels pending poll timer.
    act(() => root.unmount());
    clearAccountUsageCacheForTests();
    desktop.command.mockReset();
    desktop.command.mockResolvedValue(checking());
    root = createRoot(document.createElement("div"));

    await renderMulti(["codex"]);
    expect(desktop.command).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(desktop.command).toHaveBeenCalledTimes(1);
  });

  it("renders stale backend snapshots immediately on reopen without flashing and quietly revalidates in background", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));

    desktop.command.mockImplementation(
      (_method: string, params: { provider: Harness }) => {
        if (params.provider === "codex") {
          return Promise.resolve(
            response("Stale 30%", {
              stale: true,
              meters: [
                {
                  title: "5h",
                  usedPercent: 30,
                  percent: 30,
                  label: "30% used",
                  reset: "Resets in 2h",
                },
              ],
            }),
          );
        }
        return Promise.resolve(response(`${params.provider} ready`));
      },
    );

    function StaleDeckProbe({
      activeProvider = "codex",
      deckOpen = false,
    }: {
      activeProvider?: Harness;
      deckOpen?: boolean;
    }) {
      multi = useMultiProviderUsage("project", ["codex", "claude"], {
        activeProvider,
        deckOpen,
      });
      return null;
    }

    await act(async () => {
      root.render(<StaleDeckProbe activeProvider="codex" deckOpen={false} />);
      await Promise.resolve();
    });
    expect(desktop.command).toHaveBeenCalledTimes(1);
    expect(multi.byProvider.codex?.accounts.default.status.label).toBe(
      "Stale 30%",
    );
    expect(multi.byProvider.codex?.accounts.default.stale).toBe(true);
    expect(multi.byProvider.codex?.refreshing).toBe(false);

    // Same-mount tab switch away and back should not spam RPCs for codex.
    await act(async () => {
      root.render(<StaleDeckProbe activeProvider="claude" deckOpen />);
      await Promise.resolve();
    });
    await act(async () => {
      root.render(<StaleDeckProbe activeProvider="codex" deckOpen />);
      await Promise.resolve();
    });
    expect(
      desktop.command.mock.calls.filter(
        ([, params]) => (params as { provider: Harness }).provider === "codex",
      ),
    ).toHaveLength(1);

    // Unmount and immediately remount (0ms elapsed): stale snapshot renders
    // immediately with refreshing: false (no "Checking usage…" flash) AND
    // triggers a quiet background revalidation RPC.
    act(() => root.unmount());
    desktop.command.mockClear();
    const reval = deferred<ReturnType<typeof response>>();
    desktop.command.mockReturnValueOnce(reval.promise);
    root = createRoot(document.createElement("div"));

    await act(async () => {
      root.render(<StaleDeckProbe activeProvider="codex" deckOpen={false} />);
      await Promise.resolve();
    });
    expect(desktop.command).toHaveBeenCalledTimes(1);
    expect(desktop.command).toHaveBeenCalledWith("accounts.usage", {
      projectId: "project",
      provider: "codex",
    });
    expect(multi.byProvider.codex?.accounts.default.status.label).toBe(
      "Stale 30%",
    );
    expect(multi.byProvider.codex?.accounts.default.meters[0]?.usedPercent).toBe(
      30,
    );
    expect(multi.byProvider.codex?.refreshing).toBe(false);

    await act(async () => {
      reval.resolve(response("Fresh 42%", { stale: false }));
    });
    expect(multi.byProvider.codex?.accounts.default.status.label).toBe(
      "Fresh 42%",
    );
    expect(multi.byProvider.codex?.accounts.default.stale).toBe(false);
    expect(multi.byProvider.codex?.refreshing).toBe(false);

    // Subsequent reopen within 60s now sees fresh cache: zero RPCs.
    act(() => root.unmount());
    desktop.command.mockClear();
    root = createRoot(document.createElement("div"));
    await act(async () => {
      root.render(<StaleDeckProbe activeProvider="codex" deckOpen={false} />);
      await Promise.resolve();
    });
    expect(desktop.command).not.toHaveBeenCalled();
    expect(multi.byProvider.codex?.accounts.default.status.label).toBe(
      "Fresh 42%",
    );
  });

  it("does not schedule background re-poll timers when a non-primary checking RPC resolves after deckOpen closes", async () => {
    vi.useFakeTimers();
    const codexDeferred = deferred<ReturnType<typeof response>>();
    const claudeDeferred = deferred<ReturnType<typeof response>>();

    desktop.command.mockImplementation(
      (_method: string, params: { provider: Harness }) => {
        if (params.provider === "codex") return codexDeferred.promise;
        if (params.provider === "claude") return claudeDeferred.promise;
        return Promise.resolve(response(`${params.provider} ready`));
      },
    );

    function CloseDeckProbe({ deckOpen }: { deckOpen: boolean }) {
      multi = useMultiProviderUsage("project", ["codex", "claude"], {
        activeProvider: "codex",
        deckOpen,
      });
      return null;
    }

    await act(async () => {
      root.render(<CloseDeckProbe deckOpen />);
      await Promise.resolve();
    });
    expect(desktop.command).toHaveBeenCalledTimes(2);

    await act(async () => {
      codexDeferred.resolve(response("Codex ready"));
      await Promise.resolve();
    });

    // Close deck while non-primary `claude` is still in flight.
    await act(async () => {
      root.render(<CloseDeckProbe deckOpen={false} />);
      await Promise.resolve();
    });

    // `claude` resolves with tone: "checking" after deck closed.
    await act(async () => {
      claudeDeferred.resolve(
        response("Checking…", {
          status: { tone: "checking", label: "Checking…", detail: null },
        }),
      );
      await Promise.resolve();
    });
    expect(multi.byProvider.claude?.refreshing).toBe(false);

    // Advancing well past CHECKING_POLL_DELAY_MS must not fire any background poll.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(desktop.command).toHaveBeenCalledTimes(2);

    // Reopening the deck later picks up the un-settled checking provider immediately.
    desktop.command.mockResolvedValueOnce(response("Claude settled"));
    await act(async () => {
      root.render(<CloseDeckProbe deckOpen />);
      await Promise.resolve();
    });
    expect(desktop.command).toHaveBeenCalledTimes(3);
    expect(desktop.command).toHaveBeenLastCalledWith("accounts.usage", {
      projectId: "project",
      provider: "claude",
    });
    expect(multi.byProvider.claude?.accounts.default.status.label).toBe(
      "Claude settled",
    );
  });

  it("queues non-primary checking re-polls so background concurrency never exceeds MAX_CONCURRENT_USAGE_FETCHES", async () => {
    vi.useFakeTimers();
    const pending = new Map<
      Harness,
      ReturnType<typeof deferred<ReturnType<typeof response>>>
    >();
    const requested: Harness[] = [];
    let inFlightCount = 0;
    let maxBackgroundInFlight = 0;

    desktop.command.mockImplementation(
      (_method: string, params: { provider: Harness }) => {
        requested.push(params.provider);
        inFlightCount += 1;
        if (params.provider !== "codex") {
          maxBackgroundInFlight = Math.max(
            maxBackgroundInFlight,
            inFlightCount,
          );
        }
        const slot = deferred<ReturnType<typeof response>>();
        pending.set(params.provider, slot);
        return slot.promise.finally(() => {
          inFlightCount -= 1;
        });
      },
    );

    function ConcurrencyProbe() {
      multi = useMultiProviderUsage(
        "project",
        ["codex", "claude", "antigravity", "pi", "opencode"],
        {
          activeProvider: "codex",
          deckOpen: true,
        },
      );
      return null;
    }

    await act(async () => {
      root.render(<ConcurrencyProbe />);
      await Promise.resolve();
    });
    // codex (primary) + claude (1st background slot) started; total inFlight === 2.
    expect(requested).toEqual(["codex", "claude"]);

    // Resolve primary `codex`: releases slot -> `antigravity` starts (inFlight: claude + antigravity = 2).
    await act(async () => {
      pending.get("codex")!.resolve(response("Codex ready"));
      await Promise.resolve();
    });
    expect(requested).toEqual(["codex", "claude", "antigravity"]);
    expect(inFlightCount).toBe(2);

    // `claude` resolves with "checking": schedules 3.5s retry and releases slot -> `pi` starts.
    // Now `antigravity` and `pi` are BOTH in flight (2 concurrent background requests).
    await act(async () => {
      pending.get("claude")!.resolve(
        response("Checking…", {
          status: { tone: "checking", label: "Checking…", detail: null },
        }),
      );
      await Promise.resolve();
    });
    expect(requested).toEqual(["codex", "claude", "antigravity", "pi"]);
    expect(inFlightCount).toBe(2);

    // Advance 3.5s so `claude`'s retry timer fires while `antigravity` and `pi` are still in flight.
    // Concurrency cap (2) must prevent `claude` from starting a 3rd concurrent request.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_500);
    });
    expect(requested).toEqual(["codex", "claude", "antigravity", "pi"]);
    expect(inFlightCount).toBe(2);

    // Completing `antigravity` frees a slot and drains `claude`'s queued checking re-poll first.
    await act(async () => {
      pending.get("antigravity")!.resolve(response("Antigravity ready"));
      await Promise.resolve();
    });
    expect(requested).toEqual([
      "codex",
      "claude",
      "antigravity",
      "pi",
      "claude",
    ]);
    expect(inFlightCount).toBe(2);
    expect(maxBackgroundInFlight).toBeLessThanOrEqual(2);
    expect(desktop.command).toHaveBeenLastCalledWith("accounts.usage", {
      projectId: "project",
      provider: "claude",
    });

    // Finish remaining requests cleanly.
    await act(async () => {
      pending.get("claude")!.resolve(response("Claude settled"));
      pending.get("pi")!.resolve(response("Pi ready"));
      await Promise.resolve();
    });
    expect(requested).toEqual([
      "codex",
      "claude",
      "antigravity",
      "pi",
      "claude",
      "opencode",
    ]);
    await act(async () => {
      pending.get("opencode")!.resolve(response("OpenCode ready"));
      await Promise.resolve();
    });
    expect(multi.byProvider.claude?.accounts.default.status.label).toBe(
      "Claude settled",
    );
    expect(maxBackgroundInFlight).toBeLessThanOrEqual(2);
  });
});

describe("model bookmarks", () => {
  let root: ReturnType<typeof createRoot>;
  let bookmarks: ReturnType<typeof useModelBookmarks>;
  function BookmarksProbe() {
    bookmarks = useModelBookmarks();
    return null;
  }
  const renderBookmarks = () =>
    act(async () => {
      root.render(<BookmarksProbe />);
      await Promise.resolve();
    });

  beforeEach(() => {
    storage.map.clear();
    storage.fail = false;
    desktop.fingerprint = "bookmarks-desktop-a";
    desktop.deviceId = "phone-on-a";
    root = createRoot(document.createElement("div"));
  });
  afterEach(() => act(() => root.unmount()));

  it("toggles favorites, caps deduplicated recents at 6, and isolates by desktop", async () => {
    await renderBookmarks();
    expect(bookmarks.favorites).toEqual([]);
    expect(bookmarks.recents).toEqual([]);

    act(() => {
      bookmarks.toggleFavorite("claude:opus");
      bookmarks.toggleFavorite("codex:gpt-5");
    });
    expect(bookmarks.isFavorite("claude:opus")).toBe(true);
    expect(bookmarks.favorites).toEqual(["codex:gpt-5", "claude:opus"]);

    act(() => {
      bookmarks.toggleFavorite("claude:opus");
    });
    expect(bookmarks.isFavorite("claude:opus")).toBe(false);
    expect(bookmarks.favorites).toEqual(["codex:gpt-5"]);

    act(() => {
      for (let i = 1; i <= 8; i += 1) {
        bookmarks.recordRecent(`m:${i}`);
      }
      bookmarks.recordRecent("m:5");
    });
    expect(bookmarks.recents).toEqual([
      "m:5",
      "m:8",
      "m:7",
      "m:6",
      "m:4",
      "m:3",
    ]);

    desktop.fingerprint = "bookmarks-desktop-b";
    desktop.deviceId = "phone-on-b";
    storage.fail = true;
    await renderBookmarks();
    expect(bookmarks.favorites).toEqual([]);
    expect(bookmarks.recents).toEqual([]);
    act(() => {
      bookmarks.toggleFavorite("antigravity:neon");
    });
    expect(bookmarks.isFavorite("antigravity:neon")).toBe(true);
  });

  it("keeps them by the desktop's fingerprint, reading ones saved by device ID", async () => {
    desktop.fingerprint = "bookmarks-desktop-legacy";
    desktop.deviceId = "phone-on-legacy";
    storage.map.set(
      "modelBookmarks:phone-on-legacy",
      JSON.stringify({ favorites: ["pi:anthropic/claude"], recents: [] }),
    );
    await renderBookmarks();
    expect(bookmarks.favorites).toEqual(["pi:anthropic/claude"]);

    act(() => bookmarks.recordRecent("codex:gpt-5"));
    expect(
      JSON.parse(storage.map.get("modelBookmarks:bookmarks-desktop-legacy")!),
    ).toEqual({ favorites: ["pi:anthropic/claude"], recents: ["codex:gpt-5"] });
  });

  it("forgets a connection's favorites under both keys", async () => {
    storage.map.set("modelBookmarks:fp-gone", "{}");
    storage.map.set("modelBookmarks:phone-gone", "{}");
    storage.map.set("modelBookmarks:fp-kept", "{}");
    await forgetModelBookmarks({ fingerprint: "fp-gone", deviceId: "phone-gone" });
    expect([...storage.map.keys()]).toEqual(["modelBookmarks:fp-kept"]);
  });
});
