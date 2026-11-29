import { useEffect, useRef, useState } from "react";

import type { SessionSummary } from "@/features/workspace/types";
import { useWorkspace } from "@/features/workspace/WorkspaceProvider";

import {
  collectAgentSessions,
  filterTopLevelSessions,
  searchSessionsWithAgents,
} from "./agents";

type Pages = {
  key: string;
  sessions: SessionSummary[];
  agentSessions?: SessionSummary[];
  hasMore: boolean;
};

/** The pages last read for each project and search, so the list shows them
 *  at once when the drawer opens again while it reads them anew. */
const lastRead = new Map<string, Pages>();
const remember = (pages: Pages | null) => {
  if (pages) lastRead.set(pages.key, pages);
  return pages;
};

/**
 * A project's sessions from the desktop a page at a time, newest first: the
 * first page when the list opens or the search changes, the next as the list
 * nears its end. Null until the first page for this search lands.
 */
export function useSessionPages(projectId: string, query: string, active: boolean) {
  const { listSessions } = useWorkspace();
  const key = `${projectId}\n${query}`;
  const [pages, setPages] = useState<Pages | null>(() => lastRead.get(key) ?? null);
  const [loadingMore, setLoadingMore] = useState(false);
  const loading = useRef(false);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    // Typing waits for a pause; opening loads at once.
    const timer = setTimeout(
      () => {
        listSessions(projectId, query, 0).then(
          (page) => {
            if (cancelled) return;
            // The same first page leaves the list, and any pages after it, as they are.
            setPages((previous) =>
              previous?.key === key &&
              sameFirstPage(previous.sessions, page.sessions) &&
              sameAgents(previous.agentSessions, page.agentSessions)
                ? previous
                : remember({ key, ...page }),
            );
          },
          () => {
            // An older desktop without paging: the poll's recent sessions stand in.
          },
        );
      },
      query ? 250 : 0,
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [active, key, projectId, query, listSessions]);

  const current = pages?.key === key ? pages : (lastRead.get(key) ?? null);
  if (!current) return null;

  const loadMore = () => {
    if (!current.hasMore || loading.current) return;
    loading.current = true;
    setLoadingMore(true);
    listSessions(projectId, query, current.sessions.length)
      .then(
        (page) =>
          setPages((previous) => {
            if (previous?.key !== key) return previous;
            // New sessions shift the offsets; skip any already listed.
            const seen = new Set(previous.sessions.map((session) => session.id));
            return remember({
              key,
              sessions: [...previous.sessions, ...page.sessions.filter((s) => !seen.has(s.id))],
              agentSessions: collectAgentSessions(
                [],
                [...(previous.agentSessions ?? []), ...(page.agentSessions ?? [])],
              ),
              hasMore: page.hasMore,
            });
          }),
        () => {},
      )
      .finally(() => {
        loading.current = false;
        setLoadingMore(false);
      });
  };

  return {
    sessions: current.sessions,
    agentSessions: current.agentSessions ?? [],
    hasMore: current.hasMore,
    loadMore,
    loadingMore,
  };
}

function sameFirstPage(shown: SessionSummary[], page: SessionSummary[]) {
  return (
    page.length <= shown.length &&
    page.every((session, index) => JSON.stringify(session) === JSON.stringify(shown[index]))
  );
}

function sameAgents(
  previous: SessionSummary[] | undefined,
  next: SessionSummary[] | undefined,
) {
  return JSON.stringify(previous ?? []) === JSON.stringify(next ?? []);
}

/**
 * What a session list shows: the paged sessions, kept fresh by the poll's copy
 * of any it carries and by renames and deletes made here, or, until the first
 * page lands, the poll's recent ones matching the search. Child agents stay
 * out of the default list, but remain searchable with parent lead context.
 */
export function visibleSessions(
  pages: ReturnType<typeof useSessionPages>,
  recent: SessionSummary[],
  query: string,
  edited: (session: SessionSummary) => SessionSummary | null,
  agentSessions: SessionSummary[] = [],
) {
  const live = new Map(recent.map((session) => [session.id, session]));
  const liveAgents = new Map(agentSessions.map((session) => [session.id, session]));
  const fresh = (session: SessionSummary) =>
    live.get(session.id) ?? liveAgents.get(session.id) ?? edited(session);
  const topLevel = pages
    ? filterTopLevelSessions(
        pages.sessions.flatMap((session) => fresh(session) ?? []),
      )
    : filterTopLevelSessions(recent);
  if (!query.trim()) return topLevel;
  const mergedAgents = collectAgentSessions(
    pages ? pages.sessions : recent,
    [...(pages?.agentSessions ?? []), ...agentSessions],
  ).flatMap((session) => fresh(session) ?? []);
  return searchSessionsWithAgents(topLevel, mergedAgents, query);
}
