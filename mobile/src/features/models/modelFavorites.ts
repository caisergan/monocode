import Storage from "expo-sqlite/kv-store";
import { useCallback, useSyncExternalStore } from "react";

import { useConnection } from "@/features/connection/ConnectionProvider";

import { legacyModelBookmarksKey, modelBookmarksKey } from "./modelBookmarksStore";

type ModelBookmarks = {
  favorites: string[];
  recents: string[];
};

const MAX_RECENTS = 6;
const EMPTY: ModelBookmarks = { favorites: [], recents: [] };

// Per paired desktop, since each desktop has its own provider catalog.
type Scope = { fingerprint: string; deviceId: string };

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

function load({ fingerprint, deviceId }: Scope): ModelBookmarks {
  const cached = cache.get(fingerprint);
  if (cached) return cached;
  let loaded = EMPTY;
  try {
    // Kept under this phone's device ID before; read once from there.
    const raw =
      Storage.getItemSync(modelBookmarksKey(fingerprint)) ??
      (deviceId ? Storage.getItemSync(legacyModelBookmarksKey(deviceId)) : null);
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
  cache.set(fingerprint, loaded);
  return loaded;
}

function save({ fingerprint }: Scope, next: ModelBookmarks) {
  cache.set(fingerprint, next);
  try {
    void Promise.resolve(
      Storage.setItem(modelBookmarksKey(fingerprint), JSON.stringify(next)),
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
  const paired = useConnection().pairing?.desktop;
  const fingerprint = paired?.fingerprint ?? "";
  const deviceId = paired?.deviceId ?? "";
  const bookmarks = useSyncExternalStore(
    subscribe,
    () => load({ fingerprint, deviceId }),
    () => EMPTY,
  );

  const isFavorite = useCallback(
    (modelId: string) => bookmarks.favorites.includes(modelId),
    [bookmarks.favorites],
  );

  const toggleFavorite = useCallback(
    (modelId: string) => {
      if (!modelId) return;
      const current = load({ fingerprint, deviceId });
      const favorites = current.favorites.includes(modelId)
        ? current.favorites.filter((id) => id !== modelId)
        : [modelId, ...current.favorites];
      save({ fingerprint, deviceId }, { ...current, favorites });
    },
    [fingerprint, deviceId],
  );

  const recordRecent = useCallback(
    (modelId: string) => {
      if (!modelId) return;
      const current = load({ fingerprint, deviceId });
      if (current.recents[0] === modelId) return;
      const recents = [
        modelId,
        ...current.recents.filter((id) => id !== modelId),
      ].slice(0, MAX_RECENTS);
      save({ fingerprint, deviceId }, { ...current, recents });
    },
    [fingerprint, deviceId],
  );

  return {
    favorites: bookmarks.favorites,
    recents: bookmarks.recents,
    isFavorite,
    toggleFavorite,
    recordRecent,
  };
}
