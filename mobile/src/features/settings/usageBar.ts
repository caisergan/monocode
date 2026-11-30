import Storage from "expo-sqlite/kv-store";
import { useSyncExternalStore } from "react";

const STORAGE_KEY = "models.showUsageBar";

function load(): boolean {
  try {
    return Storage.getItemSync(STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
}

// Held here so the model sheet reflects a change made in settings right away.
let visible: boolean | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Sets whether the model sheet's bar shows provider usage. */
export function setShowUsageBar(next: boolean) {
  visible = next;
  void Storage.setItem(STORAGE_KEY, String(next)).catch(() => undefined);
  listeners.forEach((listener) => listener());
}

/**
 * Whether the model sheet's bar shows the quota pill and expandable usage deck.
 * On by default; turn off in Settings → Providers to hide usage from that bar.
 */
export function useShowUsageBar() {
  const value = useSyncExternalStore(subscribe, () => (visible ??= load()));
  return [value, setShowUsageBar] as const;
}
