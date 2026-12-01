import Storage from "expo-sqlite/kv-store";

// Favorite and recent models, kept apart from the hook so the connection's
// forget path can clear them without importing the hook (and its provider).

/** Keyed by the desktop's fingerprint, as everything the phone keeps for it. */
export const modelBookmarksKey = (fingerprint: string) =>
  `modelBookmarks:${fingerprint}`;

/** Where they were kept before: this phone's ID with that desktop. */
export const legacyModelBookmarksKey = (deviceId: string) =>
  `modelBookmarks:${deviceId}`;

/** Drops a forgotten connection's favorites and recents. */
export async function forgetModelBookmarks(desktop: {
  fingerprint: string;
  deviceId?: string;
}) {
  const keys = [modelBookmarksKey(desktop.fingerprint)];
  if (desktop.deviceId && desktop.deviceId !== desktop.fingerprint)
    keys.push(legacyModelBookmarksKey(desktop.deviceId));
  for (const key of keys) {
    try {
      await Storage.removeItem(key);
    } catch {
      // Unavailable storage keeps nothing to clear.
    }
  }
}
