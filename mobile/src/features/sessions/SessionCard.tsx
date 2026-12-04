import { useRef } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import ReanimatedSwipeable, {
  type SwipeableMethods,
} from "react-native-gesture-handler/ReanimatedSwipeable";
import Animated, {
  interpolate,
  type EntryOrExitLayoutType,
  useAnimatedStyle,
  type SharedValue,
} from "react-native-reanimated";

import { relativeTime } from "@/features/workspace/relativeTime";
import { CHATS_PROJECT_ID, type SessionSummary } from "@/features/workspace/types";
import { Icon, type IconName } from "@/ui/Icon";
import { radii, withAlpha, themedStyles, useColors } from "@/ui/theme";

import {
  isSessionLive,
  leadAgentCountLabel,
  leadBlockedLabel,
  leadRollup,
  waitingLabel,
} from "./agents";
import { ProviderLogo } from "./ProviderLogo";
import { TerminalSpinner } from "./TerminalSpinner";

/** The swipe actions' buttons and the gap around them. */
const ACTION_SIZE = 40;
const ACTION_GAP = 8;

const MONO_FONT = Platform.OS === "ios" ? "Menlo" : "monospace";

type ShimmerComponent = typeof import("@/ui/Shimmer").Shimmer;
let loadedShimmer: ShimmerComponent | null | undefined;

function getShimmer(): ShimmerComponent | null {
  if (loadedShimmer === undefined) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      loadedShimmer = (require("../../ui/Shimmer") as typeof import("@/ui/Shimmer")).Shimmer;
    } catch {
      loadedShimmer = null;
    }
  }
  return loadedShimmer;
}

function WorkingShimmer({ children }: { children: string }) {
  const styles = useStyles();
  const ShimmerView = getShimmer();
  if (ShimmerView) {
    return (
      <ShimmerView style={styles.workingLabel} duration={2.8}>
        {children}
      </ShimmerView>
    );
  }
  return (
    <Text style={styles.workingLabel} numberOfLines={1}>
      {children}
    </Text>
  );
}

function formatDiffCount(n: number): string {
  return String(Math.max(0, Math.round(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * A session as one line, like a chat in the drawer: the provider's mark (or
 * caution dot / terminal spinner while live), then the title, and a trailing
 * orchestration share glyph when orchestrated. Swiping left uncovers rename
 * and delete; a long press offers the same.
 *
 * `detailed` renders MonoCode Native's frameless 3-line scannable session card
 * for the Sessions feed: see SessionDetails.
 */
export function SessionCard({
  session,
  active = false,
  onPress,
  onOpenAgents,
  onLongPress,
  onRename,
  onDelete,
  onSwipeOpen,
  entering,
  exiting,
  detailed = false,
  hideBranch = false,
}: {
  session: SessionSummary;
  active?: boolean;
  onPress: () => void;
  /** Opens the lead's Agent Roster directly when the orchestration pill is tapped. */
  onOpenAgents?: () => void;
  onLongPress?: () => void;
  onRename?: () => void;
  onDelete?: () => void;
  /** Told when this row's actions open, to close another row's. */
  onSwipeOpen?: (row: SwipeableMethods) => void;
  /** How the row comes into the list, when it is new. */
  entering?: EntryOrExitLayoutType;
  /** How the row leaves the list, when it is deleted. */
  exiting?: EntryOrExitLayoutType;
  /** Frameless 3-line MonoCode Native card for the Sessions screen. */
  detailed?: boolean;
  /** Hides git branch metadata (e.g. for project-independent Chats sessions). */
  hideBranch?: boolean;
}) {
  const colors = useColors();
  const styles = useStyles();
  const swipeable = useRef<SwipeableMethods>(null);
  const opened = useRef(false);
  const rollup = leadRollup(session.orchestration);
  const waiting = waitingLabel(session.waiting);
  const blocked = leadBlockedLabel(session.orchestration);
  const workingAgents = rollup.running > 0 ? `${rollup.running} working` : null;
  const agentsLabel = leadAgentCountLabel(session.orchestration);
  const live = isSessionLive(session);
  const accessibilityStatus =
    waiting ??
    blocked ??
    (session.busy ? "working" : workingAgents ?? (live ? "working" : null));
  const accessibilityLabel = [session.title, agentsLabel, accessibilityStatus]
    .filter(Boolean)
    .join(", ");

  const row = (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: active, busy: live }}
      accessibilityLabel={accessibilityLabel}
      // A tap on a row with its actions out puts them away instead.
      onPress={() => (opened.current ? swipeable.current?.close() : onPress())}
      onLongPress={onLongPress}
      accessibilityActions={
        onLongPress ? [{ name: "longpress", label: "Rename or delete" }] : undefined
      }
      onAccessibilityAction={({ nativeEvent }) => {
        if (nativeEvent.actionName === "longpress") onLongPress?.();
      }}
      style={({ pressed }) => [
        detailed ? styles.card : styles.row,
        active && styles.active,
        pressed && !active && styles.pressed,
      ]}
    >
      {detailed ? (
        <SessionDetails
          session={session}
          hideBranch={hideBranch || session.projectId === CHATS_PROJECT_ID}
          onOpenAgents={onOpenAgents}
        />
      ) : (
        <>
          <View style={styles.mark}>
            {waiting || blocked ? (
              <View style={styles.cautionDot} />
            ) : live ? (
              <TerminalSpinner style={styles.working} />
            ) : (
              <ProviderLogo harness={session.harness} size={20} color={colors.content} />
            )}
          </View>
          <Text style={styles.title} numberOfLines={1}>
            {session.title}
          </Text>
          {agentsLabel ? (
            <Icon name="share" size={13} color={colors.orchFg ?? colors.faint} />
          ) : null}
        </>
      )}
    </Pressable>
  );
  if (!onRename || !onDelete) return row;

  // Each action puts the row back first, so it is closed behind the prompt.
  const act = (action: () => void) => () => {
    swipeable.current?.close();
    action();
  };
  return (
    <Animated.View entering={entering} exiting={exiting}>
      <ReanimatedSwipeable
        ref={swipeable}
        friction={1}
        rightThreshold={ACTION_SIZE}
        overshootRight={false}
        dragOffsetFromRightEdge={10}
        // Its actions are on the right, so only a swipe left is its own; one
        // right goes to whatever is around it, such as the page before.
        dragOffsetFromLeftEdge={Number.MAX_SAFE_INTEGER}
        onSwipeableWillOpen={() => {
          opened.current = true;
          if (swipeable.current) onSwipeOpen?.(swipeable.current);
        }}
        onSwipeableWillClose={() => {
          opened.current = false;
        }}
        renderRightActions={(progress) => (
          <RowActions progress={progress} onRename={act(onRename)} onDelete={act(onDelete)} />
        )}
      >
        {row}
      </ReanimatedSwipeable>
    </Animated.View>
  );
}

/**
 * MonoCode Native frameless 3-line scannable SessionCard:
 *   Line 1: Provider emblem + model name | status pill, live shimmer, or tabular age
 *   Line 2: Bold single-line session title
 *   Line 3: Monospace branch (or child agent lineage) | tabular +add -del + orchestration chip
 */
function SessionDetails({
  session,
  hideBranch = false,
  onOpenAgents,
}: {
  session: SessionSummary;
  hideBranch?: boolean;
  onOpenAgents?: () => void;
}) {
  const colors = useColors();
  const styles = useStyles();
  const showBranch = !hideBranch && session.projectId !== CHATS_PROJECT_ID;
  const model = session.modelName || session.model;
  const rollup = leadRollup(session.orchestration);
  const waiting = waitingLabel(session.waiting);
  const blockedLabel = leadBlockedLabel(session.orchestration);
  const workingAgentsLabel = rollup.running > 0 ? `${rollup.running} working` : null;
  const agentsLabel = leadAgentCountLabel(session.orchestration);
  const parentLabel = session.agentOf
    ? session.agentOf.title
      ? `Agent ${session.agentOf.name} · ${session.agentOf.title}`
      : `Agent ${session.agentOf.name}`
    : null;
  const diffTotals = session.sessionDiffTotals;
  const showDiffTotals =
    !!diffTotals && (diffTotals.additions > 0 || diffTotals.deletions > 0);
  const showLine3 = !!parentLabel || showBranch || showDiffTotals || !!agentsLabel;

  return (
    <>
      {/* Line 1: Harness + Model | Status / Age */}
      <View style={styles.line1}>
        <View style={styles.providerMeta}>
          <ProviderLogo harness={session.harness} size={14} color={colors.muted} />
          {model ? (
            <Text style={styles.modelName} numberOfLines={1}>
              {model}
            </Text>
          ) : null}
        </View>
        <View style={styles.line1Right}>
          {waiting ? (
            <View style={styles.cautionPill}>
              <View style={styles.statusDot} />
              <Text style={styles.cautionLabel} numberOfLines={1}>
                {waiting}
              </Text>
            </View>
          ) : blockedLabel ? (
            <View style={styles.cautionPill}>
              <View style={styles.statusDot} />
              <Text style={styles.cautionLabel} numberOfLines={1}>
                {blockedLabel}
              </Text>
            </View>
          ) : session.busy ? (
            <View style={styles.status}>
              <TerminalSpinner style={styles.workingSpinner} />
              <WorkingShimmer>Working...</WorkingShimmer>
            </View>
          ) : workingAgentsLabel ? (
            <View style={styles.status}>
              <TerminalSpinner style={styles.workingSpinner} />
              <WorkingShimmer>{workingAgentsLabel}</WorkingShimmer>
            </View>
          ) : (
            <Text style={styles.time}>{relativeTime(session.updatedAt)}</Text>
          )}
        </View>
      </View>

      {/* Line 2: Bold Headline */}
      <Text style={styles.cardTitle} numberOfLines={1}>
        {session.title}
      </Text>

      {/* Line 3: Branch / Parent Context | Diffstat + Orchestration Chip */}
      {showLine3 ? (
        <View style={styles.line3}>
          <View style={styles.metaLeft}>
            {parentLabel ? (
              <View style={styles.parentContext}>
                <Icon name="share" size={12} color={colors.orchFg ?? colors.muted} />
                <Text style={styles.parentLabel} numberOfLines={1}>
                  {parentLabel}
                </Text>
              </View>
            ) : showBranch ? (
              <View style={styles.branch}>
                <Icon name="branch" size={12.5} color={colors.faint} />
                <Text
                  style={[styles.branchText, !session.branch && styles.noBranch]}
                  numberOfLines={1}
                >
                  {session.branch || "No branch"}
                </Text>
              </View>
            ) : null}
          </View>
          {showDiffTotals || agentsLabel ? (
            <View style={styles.metaRight}>
              {showDiffTotals && diffTotals ? (
                <View style={styles.diffstat}>
                  <Text style={styles.diffAdd}>
                    +{formatDiffCount(diffTotals.additions)}
                  </Text>
                  <Text style={styles.diffDel}>
                    -{formatDiffCount(diffTotals.deletions)}
                  </Text>
                </View>
              ) : null}
              {agentsLabel ? (
                onOpenAgents ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Open agents for ${session.title}, ${agentsLabel}${blockedLabel ? `, ${blockedLabel}` : ""}`}
                    hitSlop={6}
                    onPress={(event) => {
                      event?.stopPropagation?.();
                      onOpenAgents();
                    }}
                    style={({ pressed }) => [
                      styles.orchChip,
                      pressed && styles.actionPressed,
                    ]}
                  >
                    <Icon
                      name="share"
                      size={12}
                      color={colors.orchFg ?? colors.muted}
                    />
                    <Text style={styles.orchChipLabel} numberOfLines={1}>
                      {agentsLabel}
                    </Text>
                  </Pressable>
                ) : (
                  <View style={styles.orchChip}>
                    <Icon
                      name="share"
                      size={12}
                      color={colors.orchFg ?? colors.muted}
                    />
                    <Text style={styles.orchChipLabel} numberOfLines={1}>
                      {agentsLabel}
                    </Text>
                  </View>
                )
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}
    </>
  );
}

/**
 * Rename and delete, uncovered from the right edge: delete, nearest the edge,
 * fades and grows in first, then rename, as the row slides aside.
 */
function RowActions({
  progress,
  onRename,
  onDelete,
}: {
  progress: SharedValue<number>;
  onRename: () => void;
  onDelete: () => void;
}) {
  const colors = useColors();
  const styles = useStyles();
  return (
    <View style={styles.actions}>
      <RowAction
        progress={progress}
        from={0.35}
        icon="edit"
        label="Rename"
        color={colors.content}
        background={colors.surfaceRaised}
        onPress={onRename}
      />
      <RowAction
        progress={progress}
        from={0}
        icon="trash"
        label="Delete"
        color={colors.deletions}
        background={withAlpha(colors.deletions, 0.16)}
        onPress={onDelete}
      />
    </View>
  );
}

function RowAction({
  progress,
  from,
  icon,
  label,
  color,
  background,
  onPress,
}: {
  progress: SharedValue<number>;
  /** How far open the row is when this button starts to appear. */
  from: number;
  icon: IconName;
  label: string;
  color: string;
  background: string;
  onPress: () => void;
}) {
  const styles = useStyles();
  const style = useAnimatedStyle(() => {
    const shown = interpolate(progress.get(), [from, from + 0.65], [0, 1], "clamp");
    return { opacity: shown, transform: [{ scale: 0.7 + 0.3 * shown }] };
  });
  return (
    <Animated.View style={style}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        onPress={onPress}
        style={({ pressed }) => [
          styles.action,
          { backgroundColor: background },
          pressed && styles.actionPressed,
        ]}
      >
        <Icon name={icon} size={18} color={color} />
      </Pressable>
    </Animated.View>
  );
}

const useStyles = themedStyles((colors) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    minHeight: 44,
    paddingHorizontal: 14,
    borderRadius: radii.row,
    borderCurve: "continuous",
  },
  // As wide as the nav rows' icons, so titles start level with their labels.
  mark: {
    width: 22,
    alignItems: "center",
  },
  active: {
    backgroundColor: colors.selection,
  },
  pressed: {
    backgroundColor: colors.inkFill06 ?? withAlpha(colors.content, 0.06),
  },
  title: {
    flex: 1,
    color: colors.content,
    fontSize: 17,
  },
  // About the logo's size, on a fixed line so the frames don't shift the row.
  working: {
    color: colors.inkStrong ?? colors.content,
    fontSize: 18,
    lineHeight: 22,
    textAlign: "center",
  },
  card: {
    gap: 5,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: radii.row,
    borderCurve: "continuous",
  },
  line1: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  providerMeta: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  modelName: {
    flexShrink: 1,
    color: withAlpha(colors.content, 0.55),
    fontSize: 12.5,
    fontWeight: "500",
    lineHeight: 16,
  },
  line1Right: {
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "center",
  },
  cardTitle: {
    color: colors.inkStrong ?? colors.content,
    fontSize: 15,
    fontWeight: "600",
    letterSpacing: -0.15,
    lineHeight: 20,
  },
  time: {
    color: colors.faint,
    fontSize: 12.5,
    fontVariant: ["tabular-nums"],
  },
  status: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  cautionPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: radii.pill,
    backgroundColor: "rgba(245, 165, 36, 0.14)",
    borderWidth: 1,
    borderColor: "rgba(245, 165, 36, 0.32)",
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: colors.caution,
  },
  cautionDot: {
    width: 9,
    height: 9,
    borderRadius: 4.5,
    backgroundColor: colors.caution,
  },
  workingSpinner: {
    color: withAlpha(colors.content, 0.7),
    fontSize: 12.5,
    lineHeight: 16,
  },
  workingLabel: {
    color: withAlpha(colors.content, 0.55),
    fontSize: 12.5,
    fontWeight: "500",
    lineHeight: 16,
  },
  cautionLabel: {
    color: colors.caution,
    fontSize: 11.5,
    fontWeight: "600",
    lineHeight: 15,
  },
  line3: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  metaLeft: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
  },
  metaRight: {
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  branch: {
    flexShrink: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  branchText: {
    flexShrink: 1,
    color: colors.muted,
    fontFamily: MONO_FONT,
    fontSize: 12,
    lineHeight: 16,
  },
  noBranch: {
    color: colors.faint,
  },
  parentContext: {
    flexShrink: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  parentLabel: {
    flexShrink: 1,
    color: colors.muted,
    fontSize: 12.5,
    lineHeight: 16,
  },
  diffstat: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 0,
  },
  diffAdd: {
    color: colors.additions ?? "#00D492",
    fontFamily: MONO_FONT,
    fontSize: 12.5,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  diffDel: {
    color: colors.deletions ?? "#FF6467",
    fontFamily: MONO_FONT,
    fontSize: 12.5,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  orchChip: {
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: radii.pill,
    backgroundColor: colors.orchFill ?? withAlpha(colors.content, 0.06),
    borderWidth: 1,
    borderColor: colors.orchBorder ?? colors.stroke,
  },
  orchChipLabel: {
    color: colors.orchFg ?? colors.muted,
    fontSize: 11.5,
    fontWeight: "600",
    lineHeight: 15,
    fontVariant: ["tabular-nums"],
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    gap: ACTION_GAP,
    paddingLeft: ACTION_GAP,
    paddingRight: 4,
  },
  action: {
    width: ACTION_SIZE,
    height: ACTION_SIZE,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.row,
  },
  actionPressed: {
    opacity: 0.6,
  },
}));
