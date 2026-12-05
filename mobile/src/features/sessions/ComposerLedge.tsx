import * as Haptics from "expo-haptics";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";

import type {
  AgentEntry,
  AgentRequest,
  CacheHitInfo,
  ChangedFile,
  ContextUsage,
  Harness,
  OrchestrationInfo,
  SessionReview,
} from "@/features/workspace/types";
import { Icon } from "@/ui/Icon";
import { LiquidView } from "@/ui/LiquidView";
import {
  contentAlpha,
  TABULAR_NUMS,
  themedStyles,
  useColors,
  useScheme,
  withAlpha,
} from "@/ui/theme";

import { agentIsWorking, agentNeedsYou } from "./agents";
import { mergeAgentsWithRequests } from "./AgentsDock";
import { ChangesShelfCard, ChangesShelfPill } from "./ChangesShelf";
import {
  ContextMeterPill,
  ContextMeterPopover,
  contextUsageRatio,
} from "./ContextMeterPopover";
import { TerminalSpinner } from "./TerminalSpinner";

export type ActiveLedge =
  | "none"
  | "changes"
  | "agents"
  | "context"
  | "slash"
  | "quickModels";

const DONE_LINGER_MS = 2000;
const WIDE_BREAKPOINT_WIDTH = 400;
const EMPTY_REQUESTS: readonly AgentRequest[] = [];
const EMPTY_FILES: readonly ChangedFile[] = [];

/** Frosted Obsidian / Alabaster glass tint that attenuates scrolling transcript text behind the ledge. */
const LEDGE_TINT = {
  dark: "rgba(12, 13, 18, 0.84)",
  light: "rgba(246, 247, 249, 0.88)",
} as const;

const agentChipKey = (agent: AgentEntry) =>
  agent.sessionId ?? `name:${agent.name}`;

/** Formats elapsed seconds as `42s` or `1m 14s` for SubagentDock chips. */
export function formatElapsedClock(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  if (safe < 60) return `${safe}s`;
  const minutes = Math.floor(safe / 60);
  const seconds = safe % 60;
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

export type ComposerLedgeProps = {
  /** Turn-scoped review changes (or fallback read-only project changes). */
  review?: SessionReview | null;
  /** True while the active session turn is streaming. */
  busy?: boolean;
  /** Lead orchestration roster for SubagentDock chips. */
  orchestration?: OrchestrationInfo | null;
  /** Pending child-agent approval/question requests. */
  agentRequests?: readonly AgentRequest[];
  /** Context window consumption telemetry; omit on older hosts. */
  contextUsage?: ContextUsage | null;
  /** Prompt cache hit telemetry & optional Claude TTL countdown. */
  cacheHit?: CacheHitInfo | null;
  /** Active session harness (gates Claude idle TTL countdown). */
  harness?: Harness;
  /** True when ApprovalCard or QuestionCard is visible above the composer. */
  hasBlockingCard?: boolean;
  /** Controlled active ledge; omit to manage internally. */
  activeLedge?: ActiveLedge;
  /** Called whenever the active ledge opens or folds ("One Open Ledge at a Time"). */
  onActiveLedgeChange?: (next: ActiveLedge) => void;
  /** ChangesShelf actions. */
  busyReviewAction?: "keep" | "undo" | null;
  onReviewChanges?: () => void;
  onKeepAllChanges?: () => void | Promise<void>;
  onUndoAllChanges?: () => void | Promise<void>;
  onOpenChangedFile?: (file: ChangedFile) => void;
  /** Opens floating AgentsPanelModal from any SubagentDock chip or +N overflow. */
  onOpenAgents?: (agent?: AgentEntry) => void;
  /** Hides the duplicate right-side ContextMeterPill when Composer renders it directly, while still hosting ContextMeterPopover when activeLedge === "context". */
  hideContextTrigger?: boolean;
  /** Opens an individual subagent's chat sheet when tapping a SubagentChip with a sessionId. */
  onOpenAgentSheet?: (agent: AgentEntry) => void;
};

/**
 * Single 36pt frosted horizontal Composer Ledge Trigger Row hosting MonoCode Native's
 * 3 balanced session instruments:
 *   1. Left:   ChangesShelfPill (hidden while busy or when no changed files)
 *   2. Center: SubagentDock chips (2 chips <400pt / 3 chips >=400pt + `+N`, 1Hz clocks, 2s Done linger)
 *   3. Right:  ContextMeterPill (single location across the entire app)
 *
 * Enforces "One Open Ledge at a Time": opening any peer folds the previous one,
 * and blocking Approval/Question cards preempt non-blocking ledges while
 * folding SubagentDock into a compact 36pt coexistence strip.
 */
export function ComposerLedge({
  review,
  busy = false,
  orchestration,
  agentRequests = EMPTY_REQUESTS,
  contextUsage,
  cacheHit,
  harness,
  hasBlockingCard = false,
  activeLedge: controlledLedge,
  onActiveLedgeChange,
  busyReviewAction = null,
  onReviewChanges,
  onKeepAllChanges,
  onUndoAllChanges,
  onOpenChangedFile,
  onOpenAgents,
  hideContextTrigger = false,
  onOpenAgentSheet,
}: ComposerLedgeProps) {
  const colors = useColors();
  const scheme = useScheme();
  const styles = useStyles();
  const { width } = useWindowDimensions();
  const ledgeTint = LEDGE_TINT[scheme];
  const ledgeShadowOpacity = scheme === "dark" ? 0.34 : 0.1;

  const [internalLedge, setInternalLedge] = useState<ActiveLedge>("none");
  const isControlled = controlledLedge !== undefined;
  const activeLedge = isControlled ? controlledLedge : internalLedge;

  const prevNotifiedRef = useRef<ActiveLedge>(activeLedge);

  const setActiveLedge = useCallback(
    (next: ActiveLedge) => {
      prevNotifiedRef.current = next;
      if (!isControlled) {
        setInternalLedge(next);
      }
      onActiveLedgeChange?.(next);
    },
    [isControlled, onActiveLedgeChange],
  );

  // Merge orchestration roster with pending requests so blocked agents always surface first.
  const sortedAgents = useMemo(
    () =>
      orchestration
        ? mergeAgentsWithRequests(orchestration.agents, agentRequests)
        : agentRequests.length > 0
          ? mergeAgentsWithRequests([], agentRequests)
          : [],
    [orchestration, agentRequests],
  );

  // 2-second Done linger after a running/blocked agent completes before folding away cleanly.
  // Track live -> completed transitions in render-phase state so effects only manage timers.
  const [prevSortedAgents, setPrevSortedAgents] = useState(sortedAgents);
  const [prevLiveKeys, setPrevLiveKeys] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    for (const agent of sortedAgents) {
      if (agentNeedsYou(agent) || agentIsWorking(agent)) {
        initial.add(agentChipKey(agent));
      }
    }
    return initial;
  });
  const [lingering, setLingering] = useState<Record<string, number>>({});
  const [lingerVersion, setLingerVersion] = useState(0);

  if (prevSortedAgents !== sortedAgents) {
    setPrevSortedAgents(sortedAgents);
    const nextLive = new Set<string>();
    const newlyCompleted: string[] = [];
    const clearKeys = new Set<string>();

    for (const agent of sortedAgents) {
      const key = agentChipKey(agent);
      if (agentNeedsYou(agent) || agentIsWorking(agent)) {
        nextLive.add(key);
        clearKeys.add(key);
      } else if (agent.status === "closed") {
        clearKeys.add(key);
      } else if (agent.status === "completed" && prevLiveKeys.has(key)) {
        newlyCompleted.push(key);
      }
    }

    setPrevLiveKeys(nextLive);

    if (newlyCompleted.length > 0 || clearKeys.size > 0) {
      let changed = false;
      const nextLingering: Record<string, number> = { ...lingering };
      for (const key of clearKeys) {
        if (key in nextLingering) {
          delete nextLingering[key];
          changed = true;
        }
      }
      const nextBatch = lingerVersion + 1;
      for (const key of newlyCompleted) {
        nextLingering[key] = nextBatch;
        changed = true;
      }
      if (changed) {
        setLingering(nextLingering);
        if (newlyCompleted.length > 0) {
          setLingerVersion(nextBatch);
        }
      }
    }
  }

  // Schedule per-key expiry timers independently so snapshot re-renders never cancel Done linger.
  const lingerTimersRef = useRef<
    Map<string, { batch: number; timer: ReturnType<typeof setTimeout> }>
  >(new Map());

  useEffect(() => {
    const timers = lingerTimersRef.current;

    // Clear timers for keys removed from lingering (e.g. restarted or closed).
    for (const [key, entry] of timers.entries()) {
      if (!(key in lingering)) {
        clearTimeout(entry.timer);
        timers.delete(key);
      }
    }

    // Schedule timers for newly lingering keys (or refreshed batches).
    for (const [key, batch] of Object.entries(lingering)) {
      const existing = timers.get(key);
      if (existing && existing.batch === batch) continue;
      if (existing) {
        clearTimeout(existing.timer);
      }
      const timer = setTimeout(() => {
        timers.delete(key);
        setLingering((prev) => {
          if (prev[key] !== batch) return prev;
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }, DONE_LINGER_MS);
      timers.set(key, { batch, timer });
    }
  }, [lingering]);

  useEffect(() => {
    const timers = lingerTimersRef.current;
    return () => {
      for (const entry of timers.values()) {
        clearTimeout(entry.timer);
      }
      timers.clear();
    };
  }, []);

  // Select agents visible in SubagentDock chips: blocked, working, failed, and 2s-lingering Done.
  const visibleAgents = useMemo(() => {
    const out: AgentEntry[] = [];
    for (const agent of sortedAgents) {
      if (agent.status === "closed") continue;
      if (
        agentNeedsYou(agent) ||
        agentIsWorking(agent) ||
        agent.status === "failed"
      ) {
        out.push(agent);
        continue;
      }
      if (agent.status === "completed" && agentChipKey(agent) in lingering) {
        out.push(agent);
      }
    }
    return out;
  }, [sortedAgents, lingering]);

  // Single 1Hz clock strictly when at least one running chip reports startedAt.
  const [nowMs, setNowMs] = useState(() => Date.now());
  const hasClockedRunningAgent = useMemo(
    () =>
      !hasBlockingCard &&
      visibleAgents.some(
        (agent) => agent.status === "running" && agent.startedAt != null,
      ),
    [hasBlockingCard, visibleAgents],
  );

  useEffect(() => {
    if (!hasClockedRunningAgent) return;
    const interval = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(interval);
  }, [hasClockedRunningAgent]);

  const reviewFiles = review?.files ?? EMPTY_FILES;
  const hasChanges = reviewFiles.length > 0 && !busy;
  const hasAgents = visibleAgents.length > 0;
  const hasContext = contextUsageRatio(contextUsage) !== null;

  // Automatically fold non-blocking ledges when a blocking card preempts or data disappears.
  const shouldFoldLedge =
    (hasBlockingCard &&
      (activeLedge === "changes" || activeLedge === "context")) ||
    (!hasChanges && activeLedge === "changes") ||
    (!hasContext && activeLedge === "context");

  if (!isControlled && shouldFoldLedge && internalLedge !== "none") {
    setInternalLedge("none");
  }

  const effectiveLedge: ActiveLedge = shouldFoldLedge ? "none" : activeLedge;

  useEffect(() => {
    if (isControlled && shouldFoldLedge) {
      onActiveLedgeChange?.("none");
    } else if (
      !isControlled &&
      prevNotifiedRef.current !== effectiveLedge &&
      effectiveLedge === "none"
    ) {
      onActiveLedgeChange?.("none");
    }
    prevNotifiedRef.current = effectiveLedge;
  }, [isControlled, shouldFoldLedge, effectiveLedge, onActiveLedgeChange]);

  const totals = useMemo(() => {
    const additions =
      review?.additions ??
      reviewFiles.reduce((sum, file) => sum + Math.max(0, file.additions), 0);
    const deletions =
      review?.deletions ??
      reviewFiles.reduce((sum, file) => sum + Math.max(0, file.deletions), 0);
    return { additions, deletions };
  }, [review?.additions, review?.deletions, reviewFiles]);

  // Blocking ApprovalCard / QuestionCard preempts non-blocking ledges and collapses
  // SubagentDock into a compact 36pt coexistence strip.
  if (hasBlockingCard) {
    if (!hasAgents) return null;
    const blockedCount = visibleAgents.filter(agentNeedsYou).length;
    const workingCount = visibleAgents.filter(agentIsWorking).length;
    const failedCount = visibleAgents.filter(
      (agent) => agent.status === "failed",
    ).length;

    const parts: string[] = [];
    if (blockedCount > 0) {
      parts.push(
        blockedCount === 1
          ? "1 agent needs you"
          : `${blockedCount} agents need you`,
      );
    }
    if (workingCount > 0) {
      parts.push(
        blockedCount > 0
          ? `${workingCount} working`
          : workingCount === 1
            ? "1 agent working"
            : `${workingCount} agents working`,
      );
    }
    if (parts.length === 0 && failedCount > 0) {
      parts.push(
        failedCount === 1 ? "1 agent failed" : `${failedCount} agents failed`,
      );
    }
    if (parts.length === 0) {
      parts.push(
        visibleAgents.length === 1
          ? "1 agent done"
          : `${visibleAgents.length} agents done`,
      );
    }
    const summary = parts.join(" · ");

    return (
      <View style={styles.coexistWrap}>
        <LiquidView
          borderRadius={18}
          tintColor={ledgeTint}
          accessibilityLabel={`${summary}. Open agents panel`}
          onPress={() => {
            setActiveLedge("agents");
            onOpenAgents?.();
          }}
          style={[styles.ledgeShadow, { shadowOpacity: ledgeShadowOpacity }]}
          innerStyle={[
            styles.coexistStrip,
            {
              borderColor:
                blockedCount > 0
                  ? withAlpha(colors.caution, 0.38)
                  : contentAlpha(scheme, 0.12),
            },
          ]}
        >
          <Icon
            name="share"
            size={14}
            color={blockedCount > 0 ? colors.caution : colors.orchFg}
          />
          <Text
            maxFontSizeMultiplier={1.35}
            style={[
              styles.coexistText,
              blockedCount > 0 && { color: colors.caution },
            ]}
            numberOfLines={1}
          >
            {summary}
          </Text>
          <View style={styles.coexistRight}>
            <Text maxFontSizeMultiplier={1.35} style={styles.coexistCta}>Agents</Text>
            <Icon name="chevronUp" size={13} color={colors.muted} />
          </View>
        </LiquidView>
      </View>
    );
  }

  const showContextTrigger = hasContext && !hideContextTrigger;
  const hasVisibleTrigger = hasChanges || hasAgents || showContextTrigger;
  const changesOpen = effectiveLedge === "changes" && hasChanges;
  const contextOpen = effectiveLedge === "context" && hasContext;

  // Hide completely when no trigger is visible and the context popover is closed.
  if (!hasVisibleTrigger && !contextOpen) {
    return null;
  }

  // When Composer renders the context trigger and no other ledge triggers are present,
  // host ContextMeterPopover directly without rendering an empty frosted ledgeRow bar.
  if (!hasVisibleTrigger && contextOpen) {
    return (
      <ContextMeterPopover
        open={contextOpen}
        contextUsage={contextUsage}
        cacheHit={cacheHit}
        harness={harness}
        busy={busy}
        onDismiss={() => setActiveLedge("none")}
      />
    );
  }

  const maxChips = width < WIDE_BREAKPOINT_WIDTH ? 2 : 3;
  const shownChips = visibleAgents.slice(0, maxChips);
  const overflowCount = Math.max(0, visibleAgents.length - maxChips);
  const overflowHasBlocked = visibleAgents
    .slice(maxChips)
    .some((agent) => agentNeedsYou(agent));

  const toggleChanges = () => {
    setActiveLedge(changesOpen ? "none" : "changes");
  };

  const toggleContext = () => {
    setActiveLedge(contextOpen ? "none" : "context");
  };

  const openAgents = (agent?: AgentEntry) => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setActiveLedge("agents");
    onOpenAgents?.(agent);
  };

  const handleAgentChipPress = (agent: AgentEntry) => {
    if (onOpenAgentSheet && agent.sessionId) {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      setActiveLedge("none");
      onOpenAgentSheet(agent);
      return;
    }
    openAgents(agent);
  };

  return (
    <View style={styles.root} pointerEvents="box-none">
      {/* Docked ChangesShelf Card growing upward directly above the trigger row */}
      <ChangesShelfCard
        open={changesOpen}
        files={reviewFiles}
        canKeepAll={review?.canKeepAll}
        canUndoAll={review?.canUndoAll}
        busyAction={busyReviewAction}
        onClose={() => setActiveLedge("none")}
        onReview={onReviewChanges}
        onKeepAll={onKeepAllChanges}
        onUndoAll={onUndoAllChanges}
        onOpenFile={onOpenChangedFile}
      />

      {/* Anchored ContextMeter + CacheHit Popover above the right ring */}
      <ContextMeterPopover
        open={contextOpen}
        contextUsage={contextUsage}
        cacheHit={cacheHit}
        harness={harness}
        busy={busy}
        onDismiss={() => setActiveLedge("none")}
      />

      {/* Single frosted 36pt horizontal Ledge Trigger Row */}
      <LiquidView
        borderRadius={18}
        tintColor={ledgeTint}
        style={[styles.ledgeShadow, { shadowOpacity: ledgeShadowOpacity }]}
        innerStyle={[
          styles.ledgeRow,
          { borderColor: contentAlpha(scheme, 0.12) },
        ]}
      >
        {/* Slot 1 (Left): ChangesShelfPill */}
        {hasChanges ? (
          <ChangesShelfPill
            fileCount={reviewFiles.length}
            additions={totals.additions}
            deletions={totals.deletions}
            open={changesOpen}
            onPress={toggleChanges}
          />
        ) : null}

        {/* Slot 2 (Center): SubagentDock Chips */}
        <View style={styles.centerSlot}>
          {shownChips.map((agent) => (
            <SubagentChip
              key={agentChipKey(agent)}
              agent={agent}
              nowMs={nowMs}
              opensSheet={Boolean(onOpenAgentSheet && agent.sessionId)}
              onPress={() => handleAgentChipPress(agent)}
            />
          ))}
          {overflowCount > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${overflowCount} more ${overflowCount === 1 ? "agent" : "agents"}. Open agents panel`}
              hitSlop={8}
              onPress={() => openAgents()}
              style={({ pressed }) => [
                styles.overflowChip,
                {
                  backgroundColor: overflowHasBlocked
                    ? withAlpha(colors.caution, scheme === "dark" ? 0.16 : 0.14)
                    : contentAlpha(scheme, 0.08),
                  borderColor: overflowHasBlocked
                    ? withAlpha(colors.caution, 0.38)
                    : contentAlpha(scheme, 0.12),
                },
                pressed && styles.pressed,
              ]}
            >
              <Text
                maxFontSizeMultiplier={1.35}
                style={[
                  styles.overflowText,
                  overflowHasBlocked && { color: colors.caution },
                ]}
              >
                {`+${overflowCount}`}
              </Text>
            </Pressable>
          ) : null}
        </View>

        {/* Slot 3 (Right): Single ContextMeterPill across the entire app */}
        {showContextTrigger ? (
          <ContextMeterPill
            contextUsage={contextUsage}
            cacheHit={cacheHit}
            harness={harness}
            busy={busy}
            open={contextOpen}
            onPress={toggleContext}
          />
        ) : null}
      </LiquidView>
    </View>
  );
}

function SubagentChip({
  agent,
  nowMs,
  opensSheet,
  onPress,
}: {
  agent: AgentEntry;
  nowMs: number;
  opensSheet: boolean;
  onPress: () => void;
}) {
  const colors = useColors();
  const scheme = useScheme();
  const styles = useStyles();

  const isBlocked = agentNeedsYou(agent);
  const isRunning = agent.status === "running";
  const isQueued = agent.status === "queued";
  const isFailed = agent.status === "failed";
  const isDone = agent.status === "completed";

  const elapsedLabel =
    isRunning && agent.startedAt != null
      ? formatElapsedClock((nowMs - agent.startedAt) / 1000)
      : null;

  const stateA11y = isBlocked
    ? "Needs you"
    : isFailed
      ? "Failed"
      : isDone
        ? "Done"
        : elapsedLabel
          ? `Working ${elapsedLabel}`
          : isQueued
            ? "Queued"
            : "Working";

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Agent ${agent.name}, ${stateA11y}. ${opensSheet ? "Open agent chat" : "Open agents panel"}`}
      hitSlop={8}
      onPress={onPress}
      style={({ pressed }) => [
        styles.agentChip,
        {
          backgroundColor: isBlocked
            ? withAlpha(colors.caution, scheme === "dark" ? 0.16 : 0.14)
            : isFailed
              ? withAlpha(colors.signalCrimson, scheme === "dark" ? 0.16 : 0.14)
              : isRunning || isQueued
                ? colors.orchFill
                : contentAlpha(scheme, 0.07),
          borderColor: isBlocked
            ? withAlpha(colors.caution, 0.38)
            : isFailed
              ? withAlpha(colors.signalCrimson, 0.38)
              : isRunning || isQueued
                ? colors.orchBorder
                : contentAlpha(scheme, 0.12),
        },
        pressed && styles.pressed,
      ]}
    >
      <Icon
        name="share"
        size={12}
        color={
          isBlocked
            ? colors.caution
            : isFailed
              ? colors.signalCrimson
              : isDone
                ? contentAlpha(scheme, 0.55)
                : colors.orchFg
        }
      />

      <Text
        maxFontSizeMultiplier={1.35}
        style={[
          styles.agentName,
          isDone && { color: contentAlpha(scheme, 0.65) },
        ]}
        numberOfLines={1}
      >
        {agent.name}
      </Text>

      {isBlocked ? (
        <Text
          maxFontSizeMultiplier={1.35}
          style={styles.blockedMark}
          accessibilityElementsHidden
        >
          ⚠
        </Text>
      ) : isFailed ? (
        <Text
          maxFontSizeMultiplier={1.35}
          style={styles.failedMark}
          accessibilityElementsHidden
        >
          !
        </Text>
      ) : isDone ? (
        <Icon name="check" size={11} color={contentAlpha(scheme, 0.55)} />
      ) : isRunning ? (
        elapsedLabel ? (
          <Text maxFontSizeMultiplier={1.35} style={styles.elapsedClock}>
            {elapsedLabel}
          </Text>
        ) : (
          <TerminalSpinner style={styles.spinner} />
        )
      ) : isQueued ? (
        <TerminalSpinner style={styles.spinner} />
      ) : null}
    </Pressable>
  );
}

const useStyles = themedStyles((colors) => ({
  root: {
    marginHorizontal: 14,
    marginBottom: 6,
  },
  ledgeShadow: {
    borderRadius: 18,
    shadowColor: "#000",
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
    elevation: 6,
  },
  ledgeRow: {
    height: 36,
    paddingHorizontal: 5,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-start",
    gap: 6,
  },
  centerSlot: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  agentChip: {
    height: 28,
    maxWidth: 136,
    flexShrink: 1,
    paddingHorizontal: 8,
    borderRadius: 14,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  agentName: {
    flexShrink: 1,
    minWidth: 0,
    color: colors.content,
    fontSize: 11.5,
    fontWeight: "600",
  },
  elapsedClock: {
    color: colors.muted,
    fontSize: 10.5,
    fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
    flexShrink: 0,
    ...TABULAR_NUMS,
  },
  spinner: {
    width: 11,
    flexShrink: 0,
    color: colors.orchFg,
    fontSize: 11,
    lineHeight: 14,
    textAlign: "center",
  },
  blockedMark: {
    color: colors.caution,
    fontSize: 11,
    fontWeight: "700",
    flexShrink: 0,
  },
  failedMark: {
    color: colors.signalCrimson,
    fontSize: 11.5,
    fontWeight: "800",
    flexShrink: 0,
  },
  overflowChip: {
    height: 28,
    paddingHorizontal: 8,
    borderRadius: 14,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  overflowText: {
    color: colors.muted,
    fontSize: 11,
    fontWeight: "600",
    ...TABULAR_NUMS,
  },
  coexistWrap: {
    marginHorizontal: 14,
    marginBottom: 6,
  },
  coexistStrip: {
    height: 36,
    paddingHorizontal: 12,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-start",
    gap: 8,
  },
  coexistText: {
    flex: 1,
    color: colors.content,
    fontSize: 12.5,
    fontWeight: "600",
    ...TABULAR_NUMS,
  },
  coexistRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    flexShrink: 0,
  },
  coexistCta: {
    color: colors.muted,
    fontSize: 12,
    fontWeight: "500",
  },
  pressed: {
    opacity: 0.65,
  },
}));
