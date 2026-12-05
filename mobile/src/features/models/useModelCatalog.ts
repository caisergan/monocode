import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { useConnection } from "@/features/connection/ConnectionProvider";
import { useWorkspace } from "@/features/workspace/WorkspaceProvider";

import type { ModelCatalog } from "./types";

type CachedCatalog = {
  catalog: ModelCatalog;
  serialized: string;
};

// The last catalog seen per project or session, so a page pushed from another
// that had it shows at once while it refreshes.
const lastCatalog = new Map<string, CachedCatalog>();

/**
 * A project's models from the desktop, with what a new session there, or the
 * given conversation, runs with: the last ones seen until they arrive.
 */
export function useModelCatalog(
  projectId: string | undefined,
  conversationId?: string,
) {
  const { listModels } = useWorkspace();
  const desktop = useConnection().pairing?.desktop.fingerprint;
  const key = `${desktop}\n${projectId}\n${conversationId ?? ""}`;
  const [loaded, setLoaded] = useState<{
    key: string;
    catalog: ModelCatalog;
    serialized: string;
  } | null>(null);
  const [failure, setFailure] = useState<{
    key: string;
    message: string;
  } | null>(null);
  const currentEntry = projectId
    ? loaded?.key === key
      ? loaded
      : (lastCatalog.get(key) ?? null)
    : null;
  const catalog = currentEntry?.catalog ?? null;
  const error = failure?.key === key ? failure.message : null;

  const displayedRef = useRef<{ key: string; serialized: string } | null>(null);
  useLayoutEffect(() => {
    displayedRef.current = currentEntry
      ? { key, serialized: currentEntry.serialized }
      : null;
  });

  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    listModels(projectId, conversationId).then(
      (next) => {
        const serialized = JSON.stringify(next);
        const existing = lastCatalog.get(key);
        const canonical =
          existing && existing.serialized === serialized
            ? existing
            : { catalog: next, serialized };
        if (canonical !== existing) {
          lastCatalog.set(key, canonical);
        }
        if (cancelled) return;
        const displayed = displayedRef.current;
        if (
          !displayed ||
          displayed.key !== key ||
          displayed.serialized !== serialized
        ) {
          setLoaded({
            key,
            catalog: canonical.catalog,
            serialized: canonical.serialized,
          });
        }
        setFailure((previous) => (previous?.key === key ? null : previous));
      },
      (reason) => {
        if (!cancelled)
          setFailure({
            key,
            message: reason instanceof Error ? reason.message : String(reason),
          });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [projectId, conversationId, key, listModels]);

  return { catalog, error };
}
