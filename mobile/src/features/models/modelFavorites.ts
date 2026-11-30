import Storage from "expo-sqlite/kv-store";
import { useCallback, useSyncExternalStore } from "react";

import { useConnection } from "@/features/connection/ConnectionProvider";

type ModelBookmarks = {
  favorites: string[];
  recents: string[];
};

const MAX_RECENTS = 6;
const EMPTY: ModelBookmarks = { favorites: [], recents: [] };

// Per paired desktop, since each desktop has its own provider catalog.
const storageKey = (desktop: string) => `modelBookmarks:${desktop}`;

const cache = new Map<string, ModelBookmarks>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

function normalizeIds(value: unknown, limit?: number): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item || seen.has(item)) continue;
    seen.add(item);
    result.push(item);
    if (limit !== undefined && result.length >= limit) break;
  }
  return result;
}

function load(desktop: string): ModelBookmarks {
  const cached = cache.get(desktop);
  if (cached) return cached;
  let loaded = EMPTY;
  try {
    const raw = Storage.getItemSync(storageKey(desktop));
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<ModelBookmarks> | null;
      loaded = {
        favorites: normalizeIds(parsed?.favorites),
        recents: normalizeIds(parsed?.recents, MAX_RECENTS),
      };
    }
  } catch {
    // Unreadable or unavailable storage (e.g. test environment): start empty.
  }
  cache.set(desktop, loaded);
  return loaded;
}

function save(desktop: string, next: ModelBookmarks) {
  cache.set(desktop, next);
  try {
    void Promise.resolve(
      Storage.setItem(storageKey(desktop), JSON.stringify(next)),
    ).catch(() => {});
  } catch {
    // Storage unavailable: keep in-memory state only.
  }
  listeners.forEach((listener) => listener());
}

/** Favorite and recently picked models, persisted per paired desktop. */
export function useModelBookmarks(): {
  favorites: string[];
  recents: string[];
  isFavorite: (modelId: string) => boolean;
  toggleFavorite: (modelId: string) => void;
  recordRecent: (modelId: string) => void;
} {
  const desktop = useConnection().pairing?.desktop.deviceId ?? "";
  const bookmarks = useSyncExternalStore(
    subscribe,
    () => load(desktop),
    () => EMPTY,
  );

  const isFavorite = useCallback(
    (modelId: string) => bookmarks.favorites.includes(modelId),
    [bookmarks.favorites],
  );

  const toggleFavorite = useCallback(
    (modelId: string) => {
      if (!modelId) return;
      const current = load(desktop);
      const favorites = current.favorites.includes(modelId)
        ? current.favorites.filter((id) => id !== modelId)
        : [modelId, ...current.favorites];
      save(desktop, { ...current, favorites });
    },
    [desktop],
  );

  const recordRecent = useCallback(
    (modelId: string) => {
      if (!modelId) return;
      const current = load(desktop);
      if (current.recents[0] === modelId) return;
      const recents = [
        modelId,
        ...current.recents.filter((id) => id !== modelId),
      ].slice(0, MAX_RECENTS);
      save(desktop, { ...current, recents });
    },
    [desktop],
  );

  return {
    favorites: bookmarks.favorites,
    recents: bookmarks.recents,
    isFavorite,
    toggleFavorite,
    recordRecent,
  };
}
