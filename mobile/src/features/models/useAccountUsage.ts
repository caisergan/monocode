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
  // Each provider's request and its place in the store: the model counts only
  // where it changes whose usage it is.
  const scopeFor = useCallback(
    (provider: Harness) => {
      const model =
        provider === "pi" ? piModel : provider === "hermes" ? hermesModel : undefined;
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

  const [store, setStore] = useState<{
    desktop: string | undefined;
    entries: Record<string, ProviderUsageState>;
  }>({ desktop, entries: {} });

  const activeKeysRef = useRef<Set<string>>(new Set());
  const generationsRef = useRef<Map<string, number>>(new Map());
  const pendingRef = useRef<
    Map<string, { refresh: boolean; result: Promise<void> }>
  >(new Map());
  const lastDesktopRef = useRef<string | undefined>(desktop);
  const lastCommandRef = useRef(command);

  const loadProvider = useCallback(
    function fetchProvider(
      provider: Harness,
      refresh: boolean,
    ): Promise<void> {
      if (!enabled || !reportsProviderUsage(provider)) {
        return Promise.resolve();
      }
      const { key, params } = scopeFor(provider);
      if (!activeKeysRef.current.has(key)) {
        return Promise.resolve();
      }
      const running = pendingRef.current.get(key);
      if (running) {
        if (refresh && !running.refresh) {
          return running.result.then(() => fetchProvider(provider, true));
        }
        return running.result;
      }
      const version = (generationsRef.current.get(key) ?? 0) + 1;
      generationsRef.current.set(key, version);
      setStore((previous) => {
        const base = previous.desktop === desktop ? previous.entries : {};
        const existing = base[key];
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
      const result = command<UsageResponse>("accounts.usage", {
        ...params,
        ...(refresh ? { refresh: true } : {}),
      })
        .then(
          (response) => {
            if (
              !activeKeysRef.current.has(key) ||
              generationsRef.current.get(key) !== version
            ) {
              return;
            }
            setStore((previous) => {
              const base =
                previous.desktop === desktop ? previous.entries : {};
              return {
                desktop,
                entries: {
                  ...base,
                  [key]: {
                    accounts: response.accounts,
                    error: null,
                    refreshing: false,
                  },
                },
              };
            });
          },
          (reason) => {
            if (
              !activeKeysRef.current.has(key) ||
              generationsRef.current.get(key) !== version
            ) {
              return;
            }
            const error = multiProviderError(reason);
            setStore((previous) => {
              const base =
                previous.desktop === desktop ? previous.entries : {};
              const existing = base[key];
              return {
                desktop,
                entries: {
                  ...base,
                  [key]: {
                    accounts: existing?.accounts ?? {},
                    error,
                    refreshing: false,
                  },
                },
              };
            });
          },
        )
        .finally(() => {
          if (pendingRef.current.get(key)?.result === result) {
            pendingRef.current.delete(key);
          }
        });
      pendingRef.current.set(key, { refresh, result });
      return result;
    },
    [command, desktop, enabled, scopeFor],
  );

  useEffect(() => {
    const desktopChanged = lastDesktopRef.current !== desktop;
    const commandChanged = lastCommandRef.current !== command;
    lastDesktopRef.current = desktop;
    lastCommandRef.current = command;

    if (desktopChanged) {
      setStore({ desktop, entries: {} });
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
        pendingRef.current.delete(existingKey);
      }
    }

    if (!enabled) return;

    for (const provider of eligibleProviders) {
      const { key } = scopeFor(provider);
      if (!activeKeysRef.current.has(key)) {
        activeKeysRef.current.add(key);
        void loadProvider(provider, false);
      }
    }
  }, [command, desktop, eligibleProviders, loadProvider, enabled, scopeFor]);

  useEffect(() => {
    const activeKeys = activeKeysRef.current;
    const generations = generationsRef.current;
    const pending = pendingRef.current;
    return () => {
      for (const key of activeKeys) {
        generations.set(key, (generations.get(key) ?? 0) + 1);
      }
      activeKeys.clear();
      pending.clear();
    };
  }, []);

  const byProvider = useMemo(() => {
    const entries = store.desktop === desktop ? store.entries : {};
    const result: Partial<Record<Harness, ProviderUsageState>> = {};
    for (const provider of eligibleProviders) {
      result[provider] = entries[scopeFor(provider).key] ?? {
        accounts: {},
        error: null,
        refreshing: enabled,
      };
    }
    return result;
  }, [desktop, eligibleProviders, enabled, scopeFor, store]);

  const refresh = useCallback(
    (provider: Harness) => {
      void loadProvider(provider, true);
    },
    [loadProvider],
  );

  const refreshAll = useCallback(() => {
    for (const provider of eligibleProviders) {
      void loadProvider(provider, true);
    }
  }, [eligibleProviders, loadProvider]);

  return { byProvider, refresh, refreshAll };
}
