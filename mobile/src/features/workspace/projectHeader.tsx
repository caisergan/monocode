import { Icon } from "@/ui/Icon";
import type { SegmentedSwitchItem } from "@/ui/SegmentedSwitch";

/** A git project screen's pages, left to right: New, Sessions, and Changes. */
export const PROJECT_VIEWS = ["chat", "sessions", "changes"] as const;

/** Chats (~) pages, left to right: New and Chats (no git Changes tab). */
export const CHATS_VIEWS = ["chat", "sessions"] as const;

export type ProjectView = (typeof PROJECT_VIEWS)[number];

export type ProjectHeaderBadges = {
  /** Compact count badge on the Sessions / Chats segment (e.g. needs-you or active count). */
  sessionsBadge?: number;
  /** Promotes the Sessions badge to amber caution tint when approvals/questions need attention. */
  sessionsUrgent?: boolean;
  /** Uncommitted changed file count on the Changes segment. */
  changesCount?: number;
};

/** Available swipeable views for a workspace screen (2 for Chats (~), 3 for git projects). */
export function projectViews(isChats = false): readonly ProjectView[] {
  return isChats ? CHATS_VIEWS : PROJECT_VIEWS;
}

/** The project screen's top switcher segments, with optional compact badges and full a11y labels. */
export function projectSegments(
  isChats = false,
  badges?: ProjectHeaderBadges,
): SegmentedSwitchItem<ProjectView>[] {
  const sessionsLabel = isChats ? "Chats" : "Sessions";
  const sessionsBadge = badges?.sessionsBadge;
  const sessionsUrgent = Boolean(badges?.sessionsUrgent);
  const changesCount = badges?.changesCount;

  const segments: SegmentedSwitchItem<ProjectView>[] = [
    {
      value: "chat",
      label: "New",
      icon: <Icon name="compose" size={18} />,
    },
    {
      value: "sessions",
      label: sessionsLabel,
      icon: <Icon name="list" size={18} />,
      badge: sessionsBadge,
      badgeUrgent: sessionsUrgent,
      accessibilityLabel:
        sessionsBadge && sessionsBadge > 0
          ? sessionsUrgent
            ? `${sessionsLabel}, ${sessionsBadge} needs attention`
            : `${sessionsLabel}, ${sessionsBadge}`
          : sessionsLabel,
    },
  ];

  if (!isChats) {
    segments.push({
      value: "changes",
      label: "Changes",
      icon: <Icon name="fileDiff" size={18} />,
      badge: changesCount,
      accessibilityLabel:
        changesCount && changesCount > 0
          ? `Changes, ${changesCount} ${changesCount === 1 ? "file" : "files"}`
          : "Changes",
    });
  }

  return segments;
}
