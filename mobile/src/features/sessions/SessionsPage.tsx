import { router } from "expo-router";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ActivityIndicator, StyleSheet, Text, View } from "react-native";
import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";
import Animated, { FadeIn, FadeOut, LinearTransition } from "react-native-reanimated";

import { FileSearchBar, SEARCH_BAR } from "@/features/files/FileSearchBar";
import { sessionRoute } from "@/features/workspace/routing";
import {
  CHATS_PROJECT_ID,
  type Harness,
  type SessionSummary,
  type Worktree,
} from "@/features/workspace/types";
import { useWorkspace } from "@/features/workspace/WorkspaceProvider";
import { AnimationsPaused } from "@/ui/AnimationsPaused";
import { GradualBlur } from "@/ui/GradualBlur";
import { themedStyles, useColors, withAlpha } from "@/ui/theme";

import { isSessionLive, sameOrchestration, sessionNeedsYou } from "./agents";
import { SessionCard } from "./SessionCard";
import {
  filterSessions,
  NO_FILTER,
  SessionFilterMenu,
  type SessionFilter,
} from "./SessionFilterMenu";
import { useSessionLayout } from "./SessionScreen";
import { ARRIVE_MS, useArrivals } from "./useArrivals";
import { REMOVE_MS, useSessionActions } from "./useSessionActions";
import { useSessionPages, visibleSessions } from "./useSessionPages";

export type SessionAgeGroupLabel =
  | "Active"
  | "Today"
  | "Yesterday"
  | "Last 7 days"
  | "Older";

export type SessionListItem =
  | { kind: "header"; id: string; label: SessionAgeGroupLabel }
  | { kind: "session"; id: string; session: SessionSummary; showDivider: boolean };

const AGE_GROUP_ORDER: readonly SessionAgeGroupLabel[] = [
  "Active",
  "Today",
  "Yesterday",
  "Last 7 days",
  "Older",
];

/**
 * Groups sessions into MonoCode Native's strict age buckets (`Active`, `Today`,
 * `Yesterday`, `Last 7 days`, `Older`), omitting empty groups and marking
 * hairline dividers only between session rows inside a group.
 */
export function groupSessionsByAge(
  sessions: readonly SessionSummary[],
  now = Date.now(),
): SessionListItem[] {
  if (sessions.length === 0) return [];

  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const startOfToday = today.getTime();

  const yesterday = new Date(startOfToday);
  yesterday.setDate(yesterday.getDate() - 1);
  const startOfYesterday = yesterday.getTime();

  const last7Days = new Date(startOfToday);
  last7Days.setDate(last7Days.getDate() - 7);
  const startOfLast7Days = last7Days.getTime();

  const buckets: Record<SessionAgeGroupLabel, SessionSummary[]> = {
    Active: [],
    Today: [],
    Yesterday: [],
    "Last 7 days": [],
    Older: [],
  };

  for (const session of sessions) {
    if (isSessionLive(session) || sessionNeedsYou(session)) {
      buckets.Active.push(session);
    } else if (session.updatedAt >= startOfToday) {
      buckets.Today.push(session);
    } else if (session.updatedAt >= startOfYesterday) {
      buckets.Yesterday.push(session);
    } else if (session.updatedAt >= startOfLast7Days) {
      buckets["Last 7 days"].push(session);
    } else {
      buckets.Older.push(session);
    }
  }

  const entries: SessionListItem[] = [];
  for (const label of AGE_GROUP_ORDER) {
    const group = buckets[label];
    if (group.length === 0) continue;
    entries.push({ kind: "header", id: `header:${label}`, label });
    for (let index = 0; index < group.length; index++) {
      const session = group[index];
      entries.push({
        kind: "session",
        id: session.id,
        session,
        showDivider: index < group.length - 1,
      });
    }
  }
  return entries;
}

/**
 * A project's sessions, age-grouped and paged in as the list scrolls. Each
 * swipes left to rename or delete, as on the desktop sidebar. Searched and
 * filtered from the bar where the composer rests on the chat page, and
 * narrowed to `worktree` when the header's menu picks one, as the desktop's
 * sidebar is. `active` while the page is in view: it reads the list then, and
 * its spinners only run then.
 */
export function SessionsPage({
  projectId,
  active,
  worktree,
  isChats,
  onOpen,
}: {
  projectId: string;
  active: boolean;
  worktree?: Worktree;
  /** True when listing project-independent Chats (~) sessions. */
  isChats?: boolean;
  onOpen: (session: SessionSummary) => void;
}) {
  const colors = useColors();
  const styles = useStyles();
  const chats = isChats ?? projectId === CHATS_PROJECT_ID;
  const activeWorktree = chats ? undefined : worktree;
  const { sessions, agentSessions, edited, rememberSession } = useWorkspace();
  const { pageTop, dockBottom } = useSessionLayout();
  // Room for the search bar where the composer rests, and the blur under it.
  const bottom = dockBottom + SEARCH_BAR + 16;
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<SessionFilter>(NO_FILTER);
  const needle = query.trim().toLowerCase();
  const recent = sessions.filter((session) => session.projectId === projectId);
  const projectAgents = agentSessions.filter(
    (session) => session.projectId === projectId,
  );
  const pages = useSessionPages(projectId, needle, active);
  const listed = visibleSessions(
    pages,
    recent,
    needle,
    edited,
    projectAgents,
  ).filter((session) => inWorktree(session, activeWorktree));
  const visible = filterSessions(listed, filter);
  const scope = JSON.stringify([projectId, needle, filter, activeWorktree?.path, !!pages]);
  const arrivals = useArrivals(visible, scope, active);
  const groupedItems = useMemo(
    () => groupSessionsByAge(arrivals.sessions),
    [arrivals.sessions],
  );
  const stickyHeaderIndices = useMemo(() => {
    const indices: number[] = [];
    for (let i = 0; i < groupedItems.length; i++) {
      if (groupedItems[i].kind === "header") indices.push(i);
    }
    return indices;
  }, [groupedItems]);

  // The agents to filter by: those in the list, in the order first seen.
  const harnesses = [...new Set<Harness>(listed.map((session) => session.harness))];
  if (filter.harness && !harnesses.includes(filter.harness)) harnesses.push(filter.harness);
  const narrowed =
    !!needle || filter.status !== "all" || !!filter.harness || !!activeWorktree;

  const actions = useSessionActions(() => {});
  const { closeOpenRow } = actions;
  useEffect(() => {
    if (!active) closeOpenRow();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  // The rows' handlers keep their identity, reaching the latest render's
  // through a ref, so a row only re-renders when its own session changes.
  const latest = useRef({ onOpen, rememberSession, actions });
  useLayoutEffect(() => {
    latest.current = { onOpen, rememberSession, actions };
  });
  const handlers = useMemo<RowHandlers>(
    () => ({
      open: (session) => {
        latest.current.rememberSession(session);
        latest.current.onOpen(session);
      },
      openAgents: (session) => {
        latest.current.rememberSession(session);
        router.push(
          sessionRoute(session.projectId, session.id, undefined, {
            openAgents: true,
          }),
        );
      },
      showActions: (session) => latest.current.actions.showActions(session),
      rename: (session) => latest.current.actions.rename(session),
      remove: (session) => latest.current.actions.remove(session),
      swipeOpened: (row) => latest.current.actions.swipeOpened(row),
    }),
    [],
  );
  const removingId = actions.removing?.id;
  const { arriving, moving } = arrivals;
  const renderItem = useCallback(
    ({ item }: { item: SessionListItem }) => {
      if (item.kind === "header") {
        return <AgeGroupHeader label={item.label} />;
      }
      return (
        <SessionRow
          session={item.session}
          hideBranch={chats}
          showDivider={item.showDivider}
          removing={removingId === item.session.id}
          arriving={arriving.has(item.session.id)}
          handlers={handlers}
        />
      );
    },
    [chats, removingId, arriving, handlers],
  );

  return (
    <AnimationsPaused value={!active}>
      <View style={styles.page}>
        <Animated.FlatList
          itemLayoutAnimation={
            actions.removing
              ? LinearTransition.duration(REMOVE_MS)
              : moving
                ? LinearTransition.duration(ARRIVE_MS)
                : undefined
          }
          data={groupedItems}
          // Re-renders the rows when they start or stop moving, so each takes up the transition.
          extraData={moving}
          keyExtractor={(item) => item.id}
          stickyHeaderIndices={stickyHeaderIndices}
          renderItem={renderItem}
          ListEmptyComponent={
            pages ? (
              <Text style={styles.empty}>
                {chats
                  ? narrowed
                    ? "No matching chats."
                    : "No chats yet."
                  : narrowed
                    ? "No matching sessions."
                    : "No sessions yet."}
              </Text>
            ) : null
          }
          ListFooterComponent={
            pages?.loadingMore ? <ActivityIndicator style={styles.more} color={colors.muted} /> : null
          }
          onScrollBeginDrag={closeOpenRow}
          onEndReached={pages?.loadMore}
          onEndReachedThreshold={0.5}
          initialNumToRender={12}
          windowSize={7}
          keyboardDismissMode="interactive"
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={[styles.list, { paddingTop: pageTop, paddingBottom: bottom }]}
          scrollIndicatorInsets={{ top: pageTop, bottom }}
          showsVerticalScrollIndicator={false}
        />
        {active ? (
          <GradualBlur edge="bottom" height={bottom} color={colors.background} />
        ) : null}
        <FileSearchBar
          value={query}
          onChange={setQuery}
          placeholder={chats ? "Search chats" : "Search sessions"}
          accessory={
            <SessionFilterMenu
              value={filter}
              onChange={setFilter}
              harnesses={harnesses}
              isChats={chats}
            />
          }
        />
      </View>
    </AnimationsPaused>
  );
}

function AgeGroupHeader({ label }: { label: SessionAgeGroupLabel }) {
  const styles = useStyles();
  return (
    <View style={styles.ageHeader}>
      <Text accessibilityRole="header" style={styles.ageHeaderText}>
        {label}
      </Text>
    </View>
  );
}

/**
 * Whether a session works in `worktree`; any does without one. An older
 * desktop doesn't say where a session works, so it goes by the branch, which
 * only one working copy can have checked out.
 */
function inWorktree(session: SessionSummary, worktree: Worktree | undefined) {
  if (!worktree) return true;
  if (session.worktreePath) return samePath(session.worktreePath, worktree.path);
  return session.branch === worktree.name;
}

function samePath(a: string, b: string) {
  return a.replace(/\/+$/, "") === b.replace(/\/+$/, "");
}

type RowHandlers = {
  open: (session: SessionSummary) => void;
  openAgents: (session: SessionSummary) => void;
  showActions: (session: SessionSummary) => void;
  rename: (session: SessionSummary) => void;
  remove: (session: SessionSummary) => void;
  swipeOpened: (row: SwipeableMethods) => void;
};

/** What a row shows of its session: a fresh list read hands over new objects
 *  for unchanged sessions, which shouldn't re-render their rows. */
export function sameRow(a: SessionSummary, b: SessionSummary) {
  return (
    a === b ||
    (a.id === b.id &&
      a.title === b.title &&
      a.busy === b.busy &&
      a.waiting === b.waiting &&
      a.updatedAt === b.updatedAt &&
      a.branch === b.branch &&
      a.model === b.model &&
      a.modelName === b.modelName &&
      a.harness === b.harness &&
      sameOrchestration(a.orchestration, b.orchestration) &&
      a.agentOf?.sessionId === b.agentOf?.sessionId &&
      a.agentOf?.name === b.agentOf?.name &&
      a.agentOf?.title === b.agentOf?.title &&
      a.sessionDiffTotals?.files === b.sessionDiffTotals?.files &&
      a.sessionDiffTotals?.additions === b.sessionDiffTotals?.additions &&
      a.sessionDiffTotals?.deletions === b.sessionDiffTotals?.deletions)
  );
}

/** A session in the list, re-rendered only when what it shows changes. */
const SessionRow = memo(function SessionRow({
  session,
  hideBranch,
  showDivider,
  removing,
  arriving,
  handlers,
}: {
  session: SessionSummary;
  hideBranch: boolean;
  showDivider: boolean;
  removing: boolean;
  arriving: boolean;
  handlers: RowHandlers;
}) {
  const styles = useStyles();
  return (
    <View>
      <SessionCard
        session={session}
        detailed
        hideBranch={hideBranch}
        onPress={() => handlers.open(session)}
        onOpenAgents={
          session.orchestration
            ? () => handlers.openAgents(session)
            : undefined
        }
        onLongPress={() => handlers.showActions(session)}
        onRename={() => handlers.rename(session)}
        onDelete={() => handlers.remove(session)}
        onSwipeOpen={handlers.swipeOpened}
        entering={arriving ? FadeIn.duration(ARRIVE_MS).delay(ARRIVE_MS * 0.3) : undefined}
        exiting={removing ? FadeOut.duration(REMOVE_MS * 0.6) : undefined}
      />
      {showDivider ? <View style={styles.divider} /> : null}
    </View>
  );
},
(before, after) =>
  before.hideBranch === after.hideBranch &&
  before.showDivider === after.showDivider &&
  before.removing === after.removing &&
  before.arriving === after.arriving &&
  before.handlers === after.handlers &&
  sameRow(before.session, after.session));

const useStyles = themedStyles((colors) => ({
  page: {
    flex: 1,
    backgroundColor: colors.background,
  },
  list: {
    paddingHorizontal: 10,
  },
  ageHeader: {
    backgroundColor: colors.background,
    paddingHorizontal: 14,
    paddingTop: 14,
    paddingBottom: 6,
  },
  ageHeaderText: {
    color: withAlpha(colors.content, 0.45),
    fontSize: 11.5,
    fontWeight: "600",
    letterSpacing: 0.3,
    lineHeight: 15,
    textTransform: "uppercase",
  },
  empty: {
    paddingHorizontal: 14,
    paddingTop: 4,
    color: colors.muted,
    fontSize: 15,
  },
  more: {
    paddingVertical: 16,
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: 14,
    backgroundColor: colors.hairline ?? withAlpha(colors.content, 0.06),
  },
}));
