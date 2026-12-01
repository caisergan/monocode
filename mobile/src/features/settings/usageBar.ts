import Storage from "expo-sqlite/kv-store";
import { useSyncExternalStore } from "react";

/** A switch kept on this phone, read where it's shown and where it's used. */
function toggleSetting(key: string, fallback: boolean) {
  function load(): boolean {
    try {
      const stored = Storage.getItemSync(key);
      return stored == null ? fallback : stored === "true";
    } catch {
      return fallback;
    }
  }

  // Held here so the model sheet reflects a change made in settings right away.
  let value: boolean | null = null;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  function set(next: boolean) {
    value = next;
    void Storage.setItem(key, String(next)).catch(() => undefined);
    listeners.forEach((listener) => listener());
  }

  function use() {
    const current = useSyncExternalStore(subscribe, () => (value ??= load()));
    return [current, set] as const;
  }

  return { set, use };
}

const usageBar = toggleSetting("models.showUsageBar", true);
const remainingUsage = toggleSetting("models.showRemainingUsage", false);

/** Sets whether the model sheet's bar shows provider usage. */
export const setShowUsageBar = usageBar.set;

/**
 * Whether the model sheet's bar shows the quota pill and expandable usage deck.
 * On by default; turn off in Settings → Providers to hide usage from that bar.
 */
export function useShowUsageBar() {
  return usageBar.use();
}

/** Sets whether usage from a machine's host reads as what is left. */
export const setShowRemainingUsage = remainingUsage.set;

/**
 * Whether usage from a machine's host reads as what is left rather than what
 * is used. A desktop has its own setting for this, which it applies itself.
 */
export function useShowRemainingUsage() {
  return remainingUsage.use();
}
