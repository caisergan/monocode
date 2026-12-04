import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useConnection } from "@/features/connection/ConnectionProvider";
import type { Harness } from "@/features/workspace/types";

export type AccountUsageMeter = {
  title: string;
  usedPercent: number;
  percent: number;
  label: string;
  reset: string;
};

export type AccountUsageGroup = {
  name: string;
  models?: string | null;
  meters: AccountUsageMeter[];
};

export type AccountUsageSnapshot = {
  status: {
    tone: "ready" | "low" | "exhausted" | "checking" | "unknown";
    label: string;
    detail: string | null;
  };
  updatedAt: number;
  stale: boolean;
  meters: AccountUsageMeter[];
  groups?: AccountUsageGroup[];
};

export type ProviderUsageState = {
  accounts: Record<string, AccountUsageSnapshot>;
  error: string | null;
  refreshing: boolean;
};

export const USAGE_CAPABLE_PROVIDERS: readonly Harness[] = [
  "claude",
  "antigravity",
  "codex",
  "pi",
  "opencode",
  "devin",
  "hermes",
];

export function reportsProviderUsage(provider: string | undefined): boolean {
  return (
    typeof provider === "string" &&
    (USAGE_CAPABLE_PROVIDERS as readonly string[]).includes(provider)
  );
}

type UsageResponse = { accounts: Record<string, AccountUsageSnapshot> };

const UNSUPPORTED_PROVIDER_PREFIX =
  "Usage is only available for Claude Code and Codex";
const MACHINE_HOST_UNSUPPORTED = "Account usage shows on your desktop";

/** Cached usage snapshots remain fresh for 60s before quiet background revalidation. */
const USAGE_CACHE_FRESH_MS = 60_000;
const MAX_CACHE_ENTRIES = 200;
/** Bounded background concurrency so opening Usage doesn't saturate the QUIC pool. */
const MAX_CONCURRENT_USAGE_FETCHES = 2;
/** Automatic re-poll interval and retry cap when backend returns `status.tone === "checking"`. */
const CHECKING_POLL_DELAY_MS = 3_500;
const MAX_CHECKING_POLLS = 3;

type CachedProviderUsage = {
  accounts: Record<string, AccountUsageSnapshot>;
  error: string | null;
  /** Timestamp (ms) when settled non-checking usage was cached; 0 if stale, error, or checking. */
  cachedAt: number;
};

// Module-level cache keyed by `${desktop}\n${projectId}\n${provider}\n${model}\n${mode}`
// so reopening /models shows the last known usage immediately at 0ms.
const usageCache = new Map<string, CachedProviderUsage>();

/** Clears the in-memory usage cache (for unit tests). */
export function clearAccountUsageCacheForTests(): void {
  usageCache.clear();
}

function setUsageCache(key: string, entry: CachedProviderUsage): void {
  // Refresh insertion order so oldest entries are evicted first when over cap.
  usageCache.delete(key);
  usageCache.set(key, entry);
  if (usageCache.size > MAX_CACHE_ENTRIES) {
    const oldest = usageCache.keys().next().value;
    if (oldest !== undefined) usageCache.delete(oldest);
  }
}

function hasCheckingSnapshot(
  accounts: Record<string, AccountUsageSnapshot>,
): boolean {
  return Object.values(accounts).some(
    (snapshot) => snapshot?.status?.tone === "checking",
  );
}

function hasStaleSnapshot(
  accounts: Record<string, AccountUsageSnapshot>,
): boolean {
  return Object.values(accounts).some((snapshot) => snapshot?.stale === true);
}

function hasAnyAccounts(
  accounts: Record<string, AccountUsageSnapshot>,
): boolean {
  return Object.keys(accounts).length > 0;
}

function isCacheFresh(entry: CachedProviderUsage | undefined): boolean {
  if (!entry) return false;
  if (entry.error !== null) return false;
  if (entry.cachedAt <= 0) return false;
  if (hasCheckingSnapshot(entry.accounts)) return false;
  if (hasStaleSnapshot(entry.accounts)) return false;
  return Date.now() - entry.cachedAt < USAGE_CACHE_FRESH_MS;
}

function orderProvidersByProximity(
  providers: readonly Harness[],
  activeProvider: Harness | undefined,
): Harness[] {
  if (providers.length <= 1) return [...providers];
  const activeIdx = activeProvider ? providers.indexOf(activeProvider) : 0;
  const center = activeIdx >= 0 ? activeIdx : 0;
  const ordered: Harness[] = [providers[center]];
  for (let offset = 1; ordered.length < providers.length; offset += 1) {
    if (center + offset < providers.length) {
      ordered.push(providers[center + offset]);
    }
    if (center - offset >= 0) {
      ordered.push(providers[center - offset]);
    }
  }
  return ordered;
}

function multiProviderError(reason: unknown): string {
  const message = reason instanceof Error ? reason.message : String(reason);
  if (message === MACHINE_HOST_UNSUPPORTED) {
    return "Update the machine host to show usage here.";
  }
  if (
    message === "Unsupported mobile operation" ||
    message.startsWith(UNSUPPORTED_PROVIDER_PREFIX)
  ) {
    return "Update the desktop app to show usage for this provider.";
  }
  if (message === "Usage is not available for this provider") {
    return "Usage is not available for this provider.";
  }
  return "Could not refresh usage. Try again.";
}

/** Usage loads independently so the model picker and account choices stay available. */
export function useAccountUsage(
  projectId: string | undefined,
  provider: string | undefined,
) {
  const { command, pairing } = useConnection();
  const desktop = pairing?.desktop.fingerprint;
  const enabled =
    !!projectId && (provider === "claude" || provider === "codex");
  const key = `${desktop}\n${projectId}\n${provider}`;
  const [state, setState] = useState<{
    key: string;
    accounts: UsageResponse["accounts"];
    error: string | null;
    refreshing: boolean;
  } | null>(null);
  const generation = useRef(0);
  const active = useRef<string | null>(null);
  const pending = useRef<{
    key: string;
    refresh: boolean;
    result: Promise<void>;
  } | null>(null);

  const load = useCallback(
    function fetchUsage(refresh: boolean): Promise<void> {
      if (!enabled || active.current !== key) return Promise.resolve();
      const running = pending.current;
      if (running?.key === key) {
        // A manual refresh during first load must still force a fresh probe.
        if (refresh && !running.refresh)
          return running.result.then(() => fetchUsage(true));
        return running.result;
      }
      const version = generation.current + 1;
      generation.current = version;
      setState((previous) => ({
        key,
        accounts: previous?.key === key ? previous.accounts : {},
        error: null,
        refreshing: true,
      }));
      const result = command<UsageResponse>("accounts.usage", {
        projectId,
        provider,
        ...(refresh ? { refresh: true } : {}),
      })
        .then(
          (response) => {
            if (generation.current !== version) return;
            setState({
              key,
              accounts: response.accounts,
              error: null,
              refreshing: false,
            });
          },
          (reason) => {
            if (generation.current !== version) return;
            const message =
              reason instanceof Error ? reason.message : String(reason);
            setState((previous) => ({
              key,
              accounts: previous?.key === key ? previous.accounts : {},
              error:
                message === "Unsupported mobile operation"
                  ? "Update the desktop app to show account usage."
                  : "Could not refresh usage. Try again.",
              refreshing: false,
            }));
          },
        )
        .finally(() => {
          if (pending.current?.result === result) pending.current = null;
        });
      pending.current = { key, refresh, result };
      return result;
    },
    [command, enabled, key, projectId, provider],
  );

  useEffect(() => {
    active.current = key;
    void load(false);
    return () => {
      active.current = null;
      pending.current = null;
      generation.current += 1;
    };
  }, [key, load]);

  const current = state?.key === key ? state : null;
  return {
    accounts: current?.accounts ?? {},
    error: current?.error ?? null,
    refreshing: current?.refreshing ?? enabled,
    refresh: useCallback(() => {
      void load(true);
    }, [load]),
  };
}

type QueuedFetch = {
  provider: Harness;
  key: string;
  refresh: boolean;
  isPollRetry: boolean;
};

/** Loads and refreshes usage independently across every usage-capable provider. */
export function useMultiProviderUsage(
  projectId: string | undefined,
  providers: readonly Harness[],
  options: {
    /** Loads without a project too, as a Mono's chat does; else needs one. */
    enabled?: boolean;
    /** The chosen model per provider; Pi and Hermes bill by it. */
    models?: Partial<Record<Harness, string>>;
    /** Ask for meters as what is left; only machine hosts read it. */
    showRemaining?: boolean;
    /** Provider currently shown in the header pill or active deck slide. */
    activeProvider?: Harness;
    /**
     * When `false`, fetches only `activeProvider` (or the first eligible provider)
     * to avoid a multi-provider mount burst. When `true` or omitted, lazily fetches
     * remaining providers with bounded concurrency ordered nearest to `activeProvider`.
     */
    deckOpen?: boolean;
  } = {},
): {
  byProvider: Partial<Record<Harness, ProviderUsageState>>;
  refresh: (provider: Harness) => void;
  refreshAll: () => void;
} {
  const { command, pairing } = useConnection();
  const desktop = pairing?.desktop.fingerprint;
  const enabled = options.enabled ?? !!projectId;
  const showRemaining = options.showRemaining === true;
  const piModel = options.models?.pi;
  const hermesModel = options.models?.hermes;
  const activeProvider = options.activeProvider;
  const deckOpen = options.deckOpen;

  // Each provider's request and its place in the store: the model counts only
  // where it changes whose usage it is.
  const scopeFor = useCallback(
    (provider: Harness) => {
      const model =
        provider === "pi"
          ? piModel
          : provider === "hermes"
            ? hermesModel
            : undefined;
      return {
        key: `${desktop}\n${projectId ?? ""}\n${provider}\n${model ?? ""}\n${showRemaining ? "left" : "used"}`,
        params: {
          ...(projectId ? { projectId } : {}),
          provider,
          ...(model ? { model } : {}),
          ...(showRemaining ? { showRemaining: true } : {}),
        },
      };
    },
    [desktop, projectId, piModel, hermesModel, showRemaining],
  );

  const eligibleSignature = useMemo(() => {
    const seen = new Set<Harness>();
    const list: Harness[] = [];
    for (const provider of providers) {
      if (reportsProviderUsage(provider) && !seen.has(provider)) {
        seen.add(provider);
        list.push(provider);
      }
    }
    return list.join(",");
  }, [providers]);

  const eligibleProviders = useMemo<Harness[]>(
    () =>
      eligibleSignature ? (eligibleSignature.split(",") as Harness[]) : [],
    [eligibleSignature],
  );

  const primaryProvider: Harness | undefined =
    activeProvider && eligibleProviders.includes(activeProvider)
      ? activeProvider
      : eligibleProviders[0];

  const [store, setStore] = useState<{
    desktop: string | undefined;
    entries: Record<string, ProviderUsageState>;
  }>(() => {
    const entries: Record<string, ProviderUsageState> = {};
    for (const provider of eligibleProviders) {
      const { key } = scopeFor(provider);
      const cached = usageCache.get(key);
      if (cached) {
        entries[key] = {
          accounts: cached.accounts,
          error: cached.error,
          refreshing: false,
        };
      }
    }
    return { desktop, entries };
  });

  const activeKeysRef = useRef<Set<string>>(new Set());
  const generationsRef = useRef<Map<string, number>>(new Map());
  const inFlightRef = useRef<
    Map<string, { refresh: boolean; result: Promise<void> }>
  >(new Map());
  const queueRef = useRef<QueuedFetch[]>([]);
  const pollTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(
    new Map(),
  );
  const checkingRetriesRef = useRef<Map<string, number>>(new Map());
  const settledAtRef = useRef<Map<string, number>>(new Map());
  const lastDesktopRef = useRef<string | undefined>(desktop);
  const lastCommandRef = useRef(command);
  const deckOpenRef = useRef(deckOpen);
  const primaryProviderRef = useRef(primaryProvider);

  useEffect(() => {
    deckOpenRef.current = deckOpen;
    primaryProviderRef.current = primaryProvider;
  }, [deckOpen, primaryProvider]);

  const clearPollTimer = useCallback((key: string) => {
    const timer = pollTimersRef.current.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      pollTimersRef.current.delete(key);
    }
  }, []);

  const drainQueueRef = useRef<() => void>(() => {});

  const startFetch = useCallback(
    function fetchProvider(
      provider: Harness,
      refresh: boolean,
      isPollRetry = false,
    ): Promise<void> {
      if (!enabled || !reportsProviderUsage(provider)) {
        return Promise.resolve();
      }
      const { key, params } = scopeFor(provider);
      if (!activeKeysRef.current.has(key)) {
        return Promise.resolve();
      }

      // Remove any queued duplicate for this key since we're running it now.
      if (queueRef.current.length > 0) {
        queueRef.current = queueRef.current.filter((item) => item.key !== key);
      }

      const running = inFlightRef.current.get(key);
      if (running) {
        if (refresh && !running.refresh) {
          clearPollTimer(key);
          checkingRetriesRef.current.delete(key);
          // Show immediate refreshing feedback when upgrading a background load to manual refresh.
          setStore((previous) => {
            const base = previous.desktop === desktop ? previous.entries : {};
            const existing = base[key] ?? usageCache.get(key);
            return {
              desktop,
              entries: {
                ...base,
                [key]: {
                  accounts: existing?.accounts ?? {},
                  error: null,
                  refreshing: true,
                },
              },
            };
          });
          return running.result.then(() => fetchProvider(provider, true, false));
        }
        return running.result;
      }

      clearPollTimer(key);
      if (!isPollRetry) {
        checkingRetriesRef.current.delete(key);
      }

      const version = (generationsRef.current.get(key) ?? 0) + 1;
      generationsRef.current.set(key, version);

      const cached = usageCache.get(key);
      const hasWarmSettledData =
        !refresh &&
        !isPollRetry &&
        !!cached &&
        hasAnyAccounts(cached.accounts) &&
        !hasCheckingSnapshot(cached.accounts);

      // Quietly revalidate stale cached data without flashing a blocking loading state.
      if (!hasWarmSettledData) {
        setStore((previous) => {
          const base = previous.desktop === desktop ? previous.entries : {};
          const existing = base[key] ?? cached;
          return {
            desktop,
            entries: {
              ...base,
              [key]: {
                accounts: existing?.accounts ?? {},
                error: null,
                refreshing: true,
              },
            },
          };
        });
      }

      let settledPromise!: Promise<void>;
      const releaseSlot = () => {
        if (inFlightRef.current.get(key)?.result === settledPromise) {
          inFlightRef.current.delete(key);
        }
        drainQueueRef.current();
      };

      settledPromise = command<UsageResponse>("accounts.usage", {
        ...params,
        ...(refresh ? { refresh: true } : {}),
      }).then(
        (response) => {
          if (
            !activeKeysRef.current.has(key) ||
            generationsRef.current.get(key) !== version
          ) {
            releaseSlot();
            return;
          }

          const stillChecking = hasCheckingSnapshot(response.accounts);
          const stale = hasStaleSnapshot(response.accounts);
          const isHiddenBackground =
            deckOpenRef.current === false &&
            provider !== primaryProviderRef.current;
          const attempt = checkingRetriesRef.current.get(key) ?? 0;
          const willRetry =
            stillChecking && !isHiddenBackground && attempt < MAX_CHECKING_POLLS;

          if (stillChecking) {
            // Do not mark checking snapshots as fresh so reopening re-checks immediately.
            setUsageCache(key, {
              accounts: response.accounts,
              error: null,
              cachedAt: 0,
            });
            if (isHiddenBackground) {
              checkingRetriesRef.current.delete(key);
            } else if (!willRetry) {
              settledAtRef.current.set(key, Date.now());
            }
          } else {
            const now = Date.now();
            checkingRetriesRef.current.delete(key);
            settledAtRef.current.set(key, now);
            setUsageCache(key, {
              accounts: response.accounts,
              error: null,
              cachedAt: stale ? 0 : now,
            });
          }

          setStore((previous) => {
            const base = previous.desktop === desktop ? previous.entries : {};
            return {
              desktop,
              entries: {
                ...base,
                [key]: {
                  accounts: response.accounts,
                  error: null,
                  refreshing: willRetry,
                },
              },
            };
          });

          if (willRetry) {
            checkingRetriesRef.current.set(key, attempt + 1);
            const timer = setTimeout(() => {
              pollTimersRef.current.delete(key);
              if (
                !activeKeysRef.current.has(key) ||
                generationsRef.current.get(key) !== version
              ) {
                return;
              }
              if (
                deckOpenRef.current === false &&
                provider !== primaryProviderRef.current
              ) {
                checkingRetriesRef.current.delete(key);
                setStore((previous) => {
                  if (previous.desktop !== desktop) return previous;
                  const existing = previous.entries[key];
                  if (!existing?.refreshing) return previous;
                  return {
                    desktop,
                    entries: {
                      ...previous.entries,
                      [key]: { ...existing, refreshing: false },
                    },
                  };
                });
                return;
              }
              // Poll without `refresh: true` so we pick up the finished backend probe cache.
              if (provider === primaryProviderRef.current) {
                void fetchProvider(provider, false, true);
              } else {
                queueRef.current = [
                  { provider, key, refresh: false, isPollRetry: true },
                  ...queueRef.current.filter((item) => item.key !== key),
                ];
                drainQueueRef.current();
              }
            }, CHECKING_POLL_DELAY_MS);
            pollTimersRef.current.set(key, timer);
          }

          releaseSlot();
        },
        (reason) => {
          if (
            !activeKeysRef.current.has(key) ||
            generationsRef.current.get(key) !== version
          ) {
            releaseSlot();
            return;
          }
          checkingRetriesRef.current.delete(key);
          settledAtRef.current.set(key, Date.now());
          const error = multiProviderError(reason);
          setStore((previous) => {
            const base = previous.desktop === desktop ? previous.entries : {};
            const existing = base[key] ?? usageCache.get(key);
            const accounts = existing?.accounts ?? {};
            // Preserve previously known accounts in cache, but mark stale so next open retries.
            if (hasAnyAccounts(accounts)) {
              setUsageCache(key, { accounts, error: null, cachedAt: 0 });
            }
            return {
              desktop,
              entries: {
                ...base,
                [key]: {
                  accounts,
                  error,
                  refreshing: false,
                },
              },
            };
          });
          releaseSlot();
        },
      );

      inFlightRef.current.set(key, { refresh, result: settledPromise });
      return settledPromise;
    },
    [clearPollTimer, command, desktop, enabled, scopeFor],
  );

  const drainQueue = useCallback(() => {
    while (
      inFlightRef.current.size < MAX_CONCURRENT_USAGE_FETCHES &&
      queueRef.current.length > 0
    ) {
      const next = queueRef.current.shift();
      if (!next) break;
      if (!activeKeysRef.current.has(next.key)) continue;
      if (inFlightRef.current.has(next.key)) continue;
      void startFetch(next.provider, next.refresh, next.isPollRetry);
    }
  }, [startFetch]);

  useEffect(() => {
    drainQueueRef.current = drainQueue;
  }, [drainQueue]);

  useEffect(() => {
    const desktopChanged = lastDesktopRef.current !== desktop;
    const commandChanged = lastCommandRef.current !== command;
    lastDesktopRef.current = desktop;
    lastCommandRef.current = command;

    if (desktopChanged) {
      const hydrated: Record<string, ProviderUsageState> = {};
      for (const provider of eligibleProviders) {
        const { key } = scopeFor(provider);
        const cached = usageCache.get(key);
        if (cached) {
          hydrated[key] = {
            accounts: cached.accounts,
            error: cached.error,
            refreshing: false,
          };
        }
      }
      setStore({ desktop, entries: hydrated });
    }

    const desired = new Set<string>();
    if (enabled) {
      for (const provider of eligibleProviders) {
        desired.add(scopeFor(provider).key);
      }
    }

    for (const existingKey of Array.from(activeKeysRef.current)) {
      if (desktopChanged || commandChanged || !desired.has(existingKey)) {
        generationsRef.current.set(
          existingKey,
          (generationsRef.current.get(existingKey) ?? 0) + 1,
        );
        activeKeysRef.current.delete(existingKey);
        inFlightRef.current.delete(existingKey);
        clearPollTimer(existingKey);
        checkingRetriesRef.current.delete(existingKey);
        settledAtRef.current.delete(existingKey);
      }
    }

    // Drop any queued items whose scope is no longer active.
    queueRef.current = queueRef.current.filter(
      (item) => !desktopChanged && !commandChanged && desired.has(item.key),
    );

    if (!enabled || eligibleProviders.length === 0) return;

    for (const provider of eligibleProviders) {
      activeKeysRef.current.add(scopeFor(provider).key);
    }

    const loadAll = deckOpen !== false;
    const orderedProviders = loadAll
      ? orderProvidersByProximity(eligibleProviders, primaryProvider)
      : primaryProvider
        ? [primaryProvider]
        : [];

    if (!loadAll && primaryProvider) {
      // Deck closed: cancel unstarted background queue items and non-active checking polls.
      const primaryKey = scopeFor(primaryProvider).key;
      const cancelledPollKeys: string[] = [];
      for (const item of queueRef.current) {
        if (item.key !== primaryKey && item.isPollRetry) {
          checkingRetriesRef.current.delete(item.key);
          cancelledPollKeys.push(item.key);
        }
      }
      queueRef.current = queueRef.current.filter(
        (item) => item.key === primaryKey,
      );
      for (const key of Array.from(pollTimersRef.current.keys())) {
        if (key !== primaryKey) {
          clearPollTimer(key);
          checkingRetriesRef.current.delete(key);
          cancelledPollKeys.push(key);
        }
      }
      if (cancelledPollKeys.length > 0) {
        setStore((previous) => {
          if (previous.desktop !== desktop) return previous;
          let changed = false;
          const nextEntries = { ...previous.entries };
          for (const key of cancelledPollKeys) {
            const existing = nextEntries[key];
            if (existing?.refreshing) {
              nextEntries[key] = { ...existing, refreshing: false };
              changed = true;
            }
          }
          return changed ? { desktop, entries: nextEntries } : previous;
        });
      }
    }

    const needFetch = (provider: Harness, isPrimary: boolean): boolean => {
      const { key } = scopeFor(provider);
      if (inFlightRef.current.has(key)) return false;
      if (pollTimersRef.current.has(key)) return false;
      if (isCacheFresh(usageCache.get(key))) return false;
      const settledAt = settledAtRef.current.get(key);
      if (settledAt !== undefined) {
        // Avoid re-triggering already-settled or errored background slides on
        // unrelated tab switches until the freshness window elapses.
        if (!isPrimary) return false;
        if (Date.now() - settledAt < USAGE_CACHE_FRESH_MS) return false;
      }
      return true;
    };

    // Prioritize the active/primary provider immediately so tapping a tab never
    // waits behind slow background probes.
    if (primaryProvider && needFetch(primaryProvider, true)) {
      void startFetch(primaryProvider, false, false);
    }

    if (loadAll) {
      // Rebuild the pending background queue ordered nearest to the active provider.
      const existingPollRetryKeys = new Set(
        queueRef.current
          .filter((item) => item.isPollRetry)
          .map((item) => item.key),
      );
      const nextQueue: QueuedFetch[] = [];
      for (const provider of orderedProviders) {
        if (provider === primaryProvider) continue;
        if (!needFetch(provider, false)) continue;
        const { key } = scopeFor(provider);
        nextQueue.push({
          provider,
          key,
          refresh: false,
          isPollRetry: existingPollRetryKeys.has(key),
        });
      }
      queueRef.current = nextQueue;
      drainQueue();
    }
  }, [
    clearPollTimer,
    command,
    deckOpen,
    desktop,
    drainQueue,
    eligibleProviders,
    enabled,
    primaryProvider,
    scopeFor,
    startFetch,
  ]);

  useEffect(() => {
    const activeKeys = activeKeysRef.current;
    const generations = generationsRef.current;
    const inFlight = inFlightRef.current;
    const pollTimers = pollTimersRef.current;
    const checkingRetries = checkingRetriesRef.current;
    const settledAt = settledAtRef.current;
    return () => {
      for (const key of activeKeys) {
        generations.set(key, (generations.get(key) ?? 0) + 1);
      }
      for (const timer of pollTimers.values()) {
        clearTimeout(timer);
      }
      pollTimers.clear();
      checkingRetries.clear();
      settledAt.clear();
      queueRef.current = [];
      activeKeys.clear();
      inFlight.clear();
    };
  }, []);

  const byProvider = useMemo(() => {
    const entries = store.desktop === desktop ? store.entries : {};
    const result: Partial<Record<Harness, ProviderUsageState>> = {};
    const loadAll = deckOpen !== false;

    for (const provider of eligibleProviders) {
      const { key } = scopeFor(provider);
      const live = entries[key];
      if (live) {
        result[provider] = live;
        continue;
      }
      const cached = usageCache.get(key);
      if (cached) {
        result[provider] = {
          accounts: cached.accounts,
          error: cached.error,
          refreshing:
            enabled &&
            (loadAll || provider === primaryProvider) &&
            hasCheckingSnapshot(cached.accounts),
        };
        continue;
      }
      result[provider] = {
        accounts: {},
        error: null,
        refreshing: enabled && (loadAll || provider === primaryProvider),
      };
    }
    return result;
  }, [
    deckOpen,
    desktop,
    eligibleProviders,
    enabled,
    primaryProvider,
    scopeFor,
    store,
  ]);

  const refresh = useCallback(
    (provider: Harness) => {
      void startFetch(provider, true, false);
    },
    [startFetch],
  );

  const refreshAll = useCallback(() => {
    for (const provider of eligibleProviders) {
      void startFetch(provider, true, false);
    }
  }, [eligibleProviders, startFetch]);

  return { byProvider, refresh, refreshAll };
}
