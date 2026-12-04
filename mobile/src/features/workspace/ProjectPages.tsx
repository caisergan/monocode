import { useState, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import Animated, { useAnimatedStyle } from "react-native-reanimated";

import { useScenePager } from "@/ui/ScenePager";
import { useContentWidth } from "@/ui/ContentPane";
import { SegmentedSwitch } from "@/ui/SegmentedSwitch";

import {
  projectSegments,
  projectViews,
  type ProjectView,
} from "./projectHeader";

/**
 * A project screen's swipeable pages: New, Sessions, and (for git projects)
 * Changes, reached by the icon-only header switch or a horizontal swipe.
 * `key` is the project; switching to another project starts back on `"chat"`,
 * and switching to `Chats (~)` clamps cleanly to the 2 available pages.
 */
export function useProjectPages(key: string, active = true, isChats = false) {
  const views = projectViews(isChats);
  const [viewFor, setViewFor] = useState<{ key: string; view: ProjectView } | null>(null);
  const rawView: ProjectView = viewFor?.key === key ? viewFor.view : "chat";
  const view: ProjectView = views.includes(rawView) ? rawView : "chat";
  const setView = (next: ProjectView) =>
    setViewFor({ key, view: views.includes(next) ? next : "chat" });

  const width = useContentWidth();
  const pageIndex = Math.max(0, views.indexOf(view));
  const progress = useScenePager(
    pageIndex,
    (page) => setView(views[page] ?? "chat"),
    views.length,
    active,
  );
  const slide = useAnimatedStyle(() => ({
    transform: [{ translateX: -progress.get() * width }],
  }));
  return { view, setView, progress, slide };
}

export type ProjectPagesState = ReturnType<typeof useProjectPages>;

/** The header's icon-only Obsidian Liquid Glass switch between a project screen's pages. */
export function ProjectSwitch({
  pages,
  isChats = false,
  sessionsBadge,
  sessionsUrgent,
  changesCount,
}: {
  pages: ProjectPagesState;
  isChats?: boolean;
  /** Compact count badge on the Sessions / Chats segment (e.g. needs-you count). */
  sessionsBadge?: number;
  /** Highlights the Sessions badge in amber when approvals or questions await attention. */
  sessionsUrgent?: boolean;
  /** Uncommitted changed files count on the Changes segment. */
  changesCount?: number;
}) {
  return (
    <SegmentedSwitch<ProjectView>
      iconOnly
      value={pages.view}
      onChange={pages.setView}
      progress={pages.progress}
      segments={projectSegments(isChats, {
        sessionsBadge,
        sessionsUrgent,
        changesCount,
      })}
    />
  );
}

/**
 * The pages themselves, side by side, sliding with the switch.
 * Uses `flexDirection: "row-reverse"` so the scrolling list (`changes` or
 * `sessions`) is the first DOM child (enabling iOS scroll-under-header blur)
 * while laying out visually left-to-right as:
 * - 2 pages (`isChats || !changes`): `[chat (x=0), sessions (x=W)]`
 * - 3 pages (`!isChats && changes`): `[chat (x=0), sessions (x=W), changes (x=2W)]`
 */
export function ProjectPages({
  pages,
  chat,
  sessions,
  changes,
  isChats = false,
}: {
  pages: ProjectPagesState;
  /** Page 0: Workspace Command Home / new session. */
  chat: ReactNode;
  /** Page 1: Sessions (or Chats) feed. */
  sessions: ReactNode;
  /** Page 2 (optional, git projects only): Git Changes & Unified Diff. */
  changes?: ReactNode;
  isChats?: boolean;
}) {
  const width = useContentWidth();
  const showChanges = !isChats && changes != null;
  const pageCount = showChanges ? 3 : 2;
  return (
    <Animated.View
      testID="project-pages"
      style={[styles.pages, { width: width * pageCount }, pages.slide]}
    >
      {/* In row-reverse, DOM order [changes, sessions, chat] lays out
          left-to-right as chat (0), sessions (W), changes (2W), keeping a
          scrollable page first in view order for iOS header scroll-under. */}
      {showChanges ? (
        <View testID="project-page-changes" style={{ width }}>
          {changes}
        </View>
      ) : null}
      <View testID="project-page-sessions" style={{ width }}>
        {sessions}
      </View>
      <View testID="project-page-chat" style={{ width }}>
        {chat}
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  pages: {
    flex: 1,
    flexDirection: "row-reverse",
    alignSelf: "flex-start",
  },
});
