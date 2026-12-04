import Storage from "expo-sqlite/kv-store";
import { useSyncExternalStore } from "react";
import { Appearance } from "react-native";

/** Light or dark, or whichever the phone is in. */
export type AppearancePreference = "system" | "light" | "dark";

const STORAGE_KEY = "appearance";

function load(): AppearancePreference {
  try {
    const stored = Storage.getItemSync(STORAGE_KEY);
    return stored === "light" || stored === "dark" ? stored : "system";
  } catch {
    return "system";
  }
}

// Held at the window, so native chrome (headers, menus, glass) follows it too,
// and useColorScheme reports it everywhere.
function apply(preference: AppearancePreference) {
  Appearance.setColorScheme(preference === "system" ? "unspecified" : preference);
}

// Held here too, so every screen showing it sees a change made on another.
let current: AppearancePreference = "system";
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Applies the saved preference; called once, before the app first draws. */
export function applySavedAppearance() {
  current = load();
  apply(current);
}

/** The appearance set on this phone, and a setter that saves and applies it. */
export function useAppearancePreference() {
  const preference = useSyncExternalStore(subscribe, () => current);
  const set = (next: AppearancePreference) => {
    current = next;
    apply(next);
    void Storage.setItem(STORAGE_KEY, next);
    listeners.forEach((listener) => listener());
  };
  return [preference, set] as const;
}

const ASCII_MONOCHROME_KEY = "asciiField.monochrome";

function loadAsciiMonochrome(): boolean {
  try {
    return Storage.getItemSync(ASCII_MONOCHROME_KEY) === "true";
  } catch {
    return false;
  }
}

let asciiMonochrome: boolean | null = null;
const asciiMonochromeListeners = new Set<() => void>();
const subscribeAsciiMonochrome = (listener: () => void) => {
  asciiMonochromeListeners.add(listener);
  return () => {
    asciiMonochromeListeners.delete(listener);
  };
};

/** Persists whether the empty-session ASCII wave field renders in monochrome ink. */
export function setAsciiMonochrome(next: boolean) {
  const previous = (asciiMonochrome ??= loadAsciiMonochrome());
  if (next === previous) return;
  asciiMonochrome = next;
  try {
    void Storage.setItem(ASCII_MONOCHROME_KEY, String(next));
  } catch {
    // Ignore storage write errors in restricted/mocked environments.
  }
  asciiMonochromeListeners.forEach((listener) => listener());
}

/** Whether the empty-session ASCII wave field uses monochrome content ink (default false = tinted). */
export function useAsciiMonochrome() {
  const value = useSyncExternalStore(
    subscribeAsciiMonochrome,
    () => (asciiMonochrome ??= loadAsciiMonochrome()),
  );
  return [value, setAsciiMonochrome] as const;
}
