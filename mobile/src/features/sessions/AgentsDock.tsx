import * as Haptics from "expo-haptics";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ActivityIndicator,
  Alert,
  Keyboard,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import {
  Gesture,
  GestureDetector,
  GestureHandlerRootView,
} from "react-native-gesture-handler";
import { useKeyboardState } from "react-native-keyboard-controller";
import Animated, {
  cancelAnimation,
  Easing,
  Extrapolation,
  interpolate,
  ReduceMotion,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";

import { useConnection } from "@/features/connection/ConnectionProvider";
import { relativeTime } from "@/features/workspace/relativeTime";
import type {
  AgentEntry,
  AgentRequest,
  ApprovalDecision,
  ApprovalPrompt,
  OrchestrationDriver,
  OrchestrationInfo,
  QuestionPrompt,
  QuestionReply,
} from "@/features/workspace/types";
import { useWorkspace } from "@/features/workspace/WorkspaceProvider";
import { Collapsible } from "@/ui/Collapsible";
import { Icon, type IconName } from "@/ui/Icon";
import {
  GlassPresence,
  LiquidView,
  useGlassEntrance,
  usePopStyle,
} from "@/ui/LiquidView";
import { OrbitalRing } from "@/ui/OrbitalRing";
import { GLASS_MIN_OPACITY } from "@/ui/SceneFade";
import {
  radii,
  TABULAR_NUMS,
  themedStyles,
  useColors,
  withAlpha,
} from "@/ui/theme";

import {
  agentCanStop,
  agentIsWorking,
  agentNeedsYou,
  agentStatusLabel,
  orchestrationDriverLabel,
  sortAgentsByPriority,
} from "./agents";
import { ProviderLogo } from "./ProviderLogo";
import { TerminalSpinner } from "./TerminalSpinner";

export type AgentsDockProps = {
  /** Lead conversation ID. */
  leadId: string;
  orchestration: OrchestrationInfo;
  requests: readonly AgentRequest[];
  /** True while the lead itself shows an ApprovalCard or QuestionCard. */
  hasLeadBlockingCard?: boolean;
  /**
   * When true, suppresses the folded peeking deck, coexistence strip, and
   * keyboard-up urgent pill (used when ComposerLedge renders the SubagentDock
   * trigger chips) while keeping AgentsPanelModal and settled handoff active.
   */
  hideDeckTrigger?: boolean;
  /** Controlled expanded Half-Screen Panel state (toggled by deck tap or header button). */
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Open a child agent's chat thread. */
  onOpenAgent: (agentSessionId: string) => void;
};

// Geometry constants matching MonoCode Composer (50pt pill, 20pt horizontal margin)
// and FinishedSessions peeking deck (PEEK = 7, scale decay 0.05, up to 2 peeking cards).
const DECK_CARD_HEIGHT = 52;
const DECK_RADIUS = 24;
const PEEK = 7;
const MAX_PEEKING = 2;
const PEEK_OPACITIES = [1, 0.65, 0.38] as const;

const COMPOSER_PILL_HEIGHT = 50;
const PANEL_GAP_ABOVE_COMPOSER = 10;
const PANEL_RADIUS = 30;
const OPEN_TRAVEL = 240;

const DECK_PRESENCE_MS = 220;
const DECK_PRESENCE_REDUCED_MS = 100;
const SETTLED_HOLD_MS = 1800;
const SETTLED_HOLD_REDUCED_MS = 900;
const SETTLED_EXIT_MS = 260;
const SETTLED_EXIT_REDUCED_MS = 120;

const EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1);

const TOOL_ICONS: Record<string, IconName> = {
  shell: "terminal",
  execute: "terminal",
  edit: "edit",
  write: "edit",
  read: "file",
  fetch: "globe",
};

type SettledBannerState = {
  id: number;
  count: number;
  failed: number;
  stopped: number;
};

/** Apple WWDC 2018 exponential deceleration projection (velocity in px/s). */
function projectVelocity(velocity: number, decelerationRate = 0.998): number {
  "worklet";
  return ((velocity / 1000) * decelerationRate) / (1 - decelerationRate);
}

/** Asymptotic rubber-banding at soft panel edges. */
function rubberbandOffset(
  overshoot: number,
  dimension: number,
  constant = 0.55,
): number {
  "worklet";
  return (
    (overshoot * dimension * constant) /
    (dimension + constant * Math.abs(overshoot))
  );
}

function findRequestForAgent(
  agent: AgentEntry,
  requests: readonly AgentRequest[],
): AgentRequest | undefined {
  if (agent.sessionId) {
    const byId = requests.find((request) => request.sessionId === agent.sessionId);
    if (byId) return byId;
  }
  return requests.find((request) => request.name === agent.name);
}

/**
 * Merges `orchestration.agents` with any pending `requests` so blocked requests
 * always surface in priority order even if the roster snapshot lags by a frame.
 */
export function mergeAgentsWithRequests(
  agents: readonly AgentEntry[],
  requests: readonly AgentRequest[],
): AgentEntry[] {
  const merged = agents.map((agent) => {
    if (agent.status === "closed") return agent;
    const request = findRequestForAgent(agent, requests);
    if (!request || agent.waiting === request.kind) return agent;
    return {
      ...agent,
      status: "blocked" as const,
      waiting: request.kind,
    };
  });

  for (const request of requests) {
    const present = merged.some(
      (agent) =>
        (agent.sessionId && agent.sessionId === request.sessionId) ||
        agent.name === request.name,
    );
    if (!present) {
      merged.push({
        sessionId: request.sessionId,
        name: request.name,
        title: request.title,
        // Older desktops and hosts leave a request's provider out.
        harness: request.harness ?? "claude",
        status: "blocked",
        waiting: request.kind,
      });
    }
  }

  return sortAgentsByPriority(merged);
}

const agentKey = (agent: AgentEntry) => agent.sessionId ?? `name:${agent.name}`;

/** How a round's agents ended, read from the roster now. */
export function settledOutcomes(
  round: readonly AgentEntry[],
  agents: readonly AgentEntry[],
): Omit<SettledBannerState, "id"> {
  const now = new Map(agents.map((agent) => [agentKey(agent), agent]));
  let failed = 0;
  let stopped = 0;
  for (const agent of round) {
    const current = now.get(agentKey(agent));
    const outcome =
      current?.status === "closed" ? current.outcome : current?.status;
    if (outcome === "failed") failed += 1;
    else if (outcome === "stopped") stopped += 1;
  }
  return { count: round.length, failed, stopped };
}

function settledSummaryTitle(summary: SettledBannerState): string {
  const { count, failed, stopped } = summary;
  const noun = count === 1 ? "agent" : "agents";
  if (failed > 0) {
    return `${count} ${noun} settled · ${failed} failed`;
  }
  if (stopped > 0 && stopped === count) {
    return `${count} ${noun} settled`;
  }
  return count === 1 ? "1 agent done" : `All ${count} agents done`;
}

function needsYouSubtitleText(
  agent: AgentEntry,
  request?: AgentRequest,
): { prefix: string; detail: string | null } {
  const kind = request?.kind ?? agent.waiting;
  if (kind === "approval") {
    const tool = request?.approval?.title || request?.approval?.kind || null;
    return { prefix: "Needs approval", detail: tool };
  }
  if (kind === "question") {
    const detail = request?.question?.title || agent.title || null;
    return { prefix: "Needs answer", detail };
  }
  return { prefix: "Needs input", detail: agent.title || null };
}

function workingSubtitleText(agent: AgentEntry): string {
  if (agent.status === "queued") {
    return agent.title ? `Queued · ${agent.title}` : "Queued";
  }
  return agent.title || agentStatusLabel(agent);
}

function driverDotColor(
  driver: OrchestrationDriver | undefined,
  colors: ReturnType<typeof useColors>,
): string {
  if (driver === "host") return colors.signalGreen ?? colors.additions;
  if (driver === "desktop") return colors.accent;
  return colors.caution;
}

function formatAgentElapsed(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  if (safe < 60) return `${safe}s`;
  const minutes = Math.floor(safe / 60);
  const seconds = safe % 60;
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

/**
 * Dual-surface composer-anchored orchestration dock:
 * 1) Folded Liquid Glass peeking deck (plus keyboard-up urgent pill, coexistence
 *    strip when the lead shows its own blocking card, and 2-beat settled handoff).
 * 2) Half-Screen floating Liquid Glass Agents Panel in a transparent Modal with
 *    UI-thread Reanimated 4 springs, velocity-projected drag dismiss, scroll-at-top
 *    handoff, inline approval/question triage, and per-row agent controls.
 */
export function AgentsDock({
  leadId,
  orchestration,
  requests,
  hasLeadBlockingCard = false,
  hideDeckTrigger = false,
  open,
  onOpenChange,
  onOpenAgent,
}: AgentsDockProps): ReactNode {
  const keyboardUp = useKeyboardState((state) => state.isVisible);
  const reducedMotion = useReducedMotion();

  const sortedAgents = useMemo(
    () => mergeAgentsWithRequests(orchestration.agents, requests),
    [orchestration.agents, requests],
  );

  const { needsYou, working, done, past, liveAgents } = useMemo(() => {
    const needsYouList: AgentEntry[] = [];
    const workingList: AgentEntry[] = [];
    const doneList: AgentEntry[] = [];
    const pastList: AgentEntry[] = [];
    for (const agent of sortedAgents) {
      if (agent.status === "closed") {
        pastList.push(agent);
      } else if (agentNeedsYou(agent)) {
        needsYouList.push(agent);
      } else if (agentIsWorking(agent)) {
        workingList.push(agent);
      } else {
        doneList.push(agent);
      }
    }
    return {
      needsYou: needsYouList,
      working: workingList,
      done: doneList,
      past: pastList,
      liveAgents: [...needsYouList, ...workingList],
    };
  }, [sortedAgents]);

  // 2-beat settled handoff when live agents transition > 0 -> 0 while folded.
  const [prevLiveCount, setPrevLiveCount] = useState(liveAgents.length);
  const [settled, setSettled] = useState<SettledBannerState | null>(null);
  const [settledVisible, setSettledVisible] = useState(false);
  // Every agent live since the deck last emptied: the round the handoff sums
  // up, including ones that finished while others still worked.
  const [round, setRound] = useState<AgentEntry[]>(liveAgents);
  if (liveAgents.length > 0) {
    const base = prevLiveCount === 0 ? [] : round;
    const known = new Set(base.map(agentKey));
    const added = liveAgents.filter((agent) => !known.has(agentKey(agent)));
    if (added.length > 0 || base !== round) setRound([...base, ...added]);
  }

  if (liveAgents.length !== prevLiveCount) {
    const wasLive = prevLiveCount > 0;
    setPrevLiveCount(liveAgents.length);
    if (liveAgents.length > 0) {
      if (settled !== null) setSettled(null);
      if (settledVisible) setSettledVisible(false);
    } else if (wasLive && !open && !keyboardUp && !hasLeadBlockingCard) {
      // Only this round's agents: ones settled in earlier rounds and still
      // open aren't part of this handoff.
      const outcomes = settledOutcomes(round, sortedAgents);
      setSettled({ id: (settled?.id ?? 0) + 1, ...outcomes });
      setSettledVisible(true);
    }
  }
  if (
    (open || keyboardUp || hasLeadBlockingCard) &&
    (settled !== null || settledVisible)
  ) {
    setSettled(null);
    setSettledVisible(false);
  }

  useEffect(() => {
    if (!settled) return;
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    const holdMs = reducedMotion ? SETTLED_HOLD_REDUCED_MS : SETTLED_HOLD_MS;
    const exitMs = reducedMotion ? SETTLED_EXIT_REDUCED_MS : SETTLED_EXIT_MS;
    const holdTimer = setTimeout(() => {
      setSettledVisible(false);
    }, holdMs);
    const clearTimer = setTimeout(() => {
      setSettled((current) => (current?.id === settled.id ? null : current));
    }, holdMs + exitMs);
    return () => {
      clearTimeout(holdTimer);
      clearTimeout(clearTimer);
    };
  }, [settled, reducedMotion]);

  // Keep last live deck snapshot while glass exits cleanly (e.g. keyboard rising).
  const [lastLiveAgents, setLastLiveAgents] = useState<AgentEntry[]>(liveAgents);
  if (liveAgents.length > 0 && lastLiveAgents !== liveAgents) {
    setLastLiveAgents(liveAgents);
  }

  const showUrgentPill =
    !hideDeckTrigger && !open && keyboardUp && needsYou.length > 0;
  const showCoexistStrip =
    !hideDeckTrigger &&
    !open &&
    !keyboardUp &&
    hasLeadBlockingCard &&
    liveAgents.length > 0;
  const showFullDeck =
    !hideDeckTrigger &&
    !open &&
    !keyboardUp &&
    !hasLeadBlockingCard &&
    liveAgents.length > 0;
  const showSettledPill =
    !open && !keyboardUp && !hasLeadBlockingCard && liveAgents.length === 0 && !!settled;

  const deckPresenceMs = reducedMotion ? DECK_PRESENCE_REDUCED_MS : DECK_PRESENCE_MS;
  const deckEntrance = useGlassEntrance(showFullDeck, deckPresenceMs);
  const settledExitMs = reducedMotion ? SETTLED_EXIT_REDUCED_MS : SETTLED_EXIT_MS;
  const settledEntrance = useGlassEntrance(
    showSettledPill && settledVisible,
    settledExitMs,
  );

  const openPanel = useCallback(() => {
    Keyboard.dismiss();
    onOpenChange(true);
  }, [onOpenChange]);

  const deckAgents = liveAgents.length > 0 ? liveAgents : lastLiveAgents;
  const renderDeck =
    !open &&
    !showUrgentPill &&
    !showCoexistStrip &&
    !showSettledPill &&
    deckEntrance.mounted &&
    deckAgents.length > 0;
  const renderSettled = showSettledPill && !!settled && settledEntrance.mounted;

  // Keep resting composer completely clean when folded with no live/settled UI.
  const hasFoldedSurface =
    showUrgentPill || showCoexistStrip || renderDeck || renderSettled;

  // Panel mounting lifecycle stays alive during close animation.
  const [mountedOpenInitially, setMountedOpenInitially] = useState(open);
  if (!open && mountedOpenInitially) {
    setMountedOpenInitially(false);
  }
  const [panelMounted, setPanelMounted] = useState(open);
  if (open && !panelMounted) setPanelMounted(true);
  const handlePanelUnmounted = useCallback(() => {
    setPanelMounted(false);
  }, []);

  if (!hasFoldedSurface && !panelMounted) {
    return null;
  }

  return (
    <>
      {showUrgentPill ? (
        <KeyboardUrgentPill needsYou={needsYou} onPress={openPanel} />
      ) : null}

      {showCoexistStrip ? (
        <CoexistenceStrip
          needsYouCount={needsYou.length}
          workingCount={working.length}
          onPress={openPanel}
        />
      ) : null}

      {renderDeck ? (
        <FoldedDeck
          agents={deckAgents}
          requests={requests}
          entrance={deckEntrance}
          presenceMs={deckPresenceMs}
          reducedMotion={reducedMotion}
          onOpenPanel={openPanel}
        />
      ) : null}

      {renderSettled && settled ? (
        <SettledHandoffPill
          summary={settled}
          entrance={settledEntrance}
          exitMs={settledExitMs}
          reducedMotion={reducedMotion}
          onPress={openPanel}
        />
      ) : null}

      {panelMounted ? (
        <AgentsPanelModal
          leadId={leadId}
          orchestration={orchestration}
          requests={requests}
          needsYou={needsYou}
          working={working}
          done={done}
          past={past}
          open={open}
          animateOnMount={!mountedOpenInitially}
          reducedMotion={reducedMotion}
          onOpenChange={onOpenChange}
          onUnmounted={handlePanelUnmounted}
          onOpenAgent={onOpenAgent}
        />
      ) : null}
    </>
  );
}

/** Slim 32pt urgent pill shown above the composer when the keyboard is up and agents need you. */
function KeyboardUrgentPill({
  needsYou,
  onPress,
}: {
  needsYou: readonly AgentEntry[];
  onPress: () => void;
}) {
  const styles = useStyles();
  const colors = useColors();
  const top = needsYou[0];
  if (!top) return null;
  const countLabel =
    needsYou.length === 1 ? "1 needs you" : `${needsYou.length} need you`;
  const text = `${countLabel} · ${top.name}`;

  return (
    <View style={styles.urgentWrap}>
      <LiquidView
        borderRadius={radii.pill}
        pressedScale={0.97}
        haptics={false}
        onPress={onPress}
        accessibilityLabel={`${text}. Tap to review agents`}
        innerStyle={styles.urgentPill}
      >
        <View style={styles.urgentDot} />
        <Text style={styles.urgentText} numberOfLines={1}>
          {text}
        </Text>
        <View style={styles.urgentCta}>
          <Text style={styles.urgentCtaLabel}>Review</Text>
          <Icon name="chevronRight" size={12} color={colors.caution} />
        </View>
      </LiquidView>
    </View>
  );
}

/** Compact 36pt coexistence strip shown when the lead itself displays an ApprovalCard or QuestionCard. */
function CoexistenceStrip({
  needsYouCount,
  workingCount,
  onPress,
}: {
  needsYouCount: number;
  workingCount: number;
  onPress: () => void;
}) {
  const styles = useStyles();
  const colors = useColors();
  const hasUrgent = needsYouCount > 0;

  const needsPart =
    needsYouCount > 0
      ? `${needsYouCount} ${needsYouCount === 1 ? "agent needs you" : "agents need you"}`
      : null;
  const workingPart =
    workingCount > 0
      ? needsYouCount > 0
        ? `${workingCount} working`
        : `${workingCount} ${workingCount === 1 ? "agent" : "agents"} working`
      : null;
  const summaryLabel = [needsPart, workingPart].filter(Boolean).join(" · ");

  return (
    <View style={styles.coexistWrap}>
      <LiquidView
        borderRadius={18}
        pressedScale={0.97}
        haptics={false}
        onPress={onPress}
        accessibilityLabel={`${summaryLabel}. Open agents panel`}
        innerStyle={styles.coexistStrip}
      >
        <Icon
          name="share"
          size={14}
          color={hasUrgent ? colors.caution : (colors.orchFg ?? colors.accent)}
        />
        <Text style={styles.coexistText} numberOfLines={1}>
          {needsPart ? (
            <>
              <Text style={styles.cautionText}>{needsPart}</Text>
              {workingPart ? ` · ${workingPart}` : ""}
            </>
          ) : (
            workingPart
          )}
        </Text>
        <View style={styles.coexistCta}>
          <Text style={styles.coexistCtaLabel}>Agents</Text>
          <Icon name="chevronUp" size={13} color={colors.muted} />
        </View>
      </LiquidView>
    </View>
  );
}

/** 52pt Liquid Glass folded deck with up to 2 peeking cards behind the top-priority agent. */
function FoldedDeck({
  agents,
  requests,
  entrance,
  presenceMs,
  reducedMotion,
  onOpenPanel,
}: {
  agents: readonly AgentEntry[];
  requests: readonly AgentRequest[];
  entrance: ReturnType<typeof useGlassEntrance>;
  presenceMs: number;
  reducedMotion: boolean;
  onOpenPanel: () => void;
}) {
  const styles = useStyles();
  const colors = useColors();
  const popStyle = usePopStyle(entrance.visible, presenceMs, {
    shrinkOnExit: false,
  });

  const reducedStyle = {
    opacity: entrance.visible ? 1 : GLASS_MIN_OPACITY,
  };

  const deckPan = useMemo(
    () =>
      Gesture.Pan()
        .activeOffsetY([-10, 10])
        .onEnd((event) => {
          if (event.translationY < -36 || event.velocityY < -420) {
            scheduleOnRN(onOpenPanel);
          }
        }),
    [onOpenPanel],
  );

  const top = agents[0];
  if (!top) return null;

  const peekCount = Math.min(agents.length - 1, MAX_PEEKING);
  const totalHeight = DECK_CARD_HEIGHT + peekCount * PEEK;
  const topNeedsYou = agentNeedsYou(top);
  const topRequest = findRequestForAgent(top, requests);
  const restCount = agents.length - 1;
  const deeperNeedsYou = agents.slice(1).some((agent) => agentNeedsYou(agent));
  const model = top.modelName || top.model;

  const needsSub = topNeedsYou
    ? needsYouSubtitleText(top, topRequest)
    : null;
  const needsLine = needsSub
    ? needsSub.detail
      ? `${needsSub.prefix} · ${needsSub.detail}`
      : needsSub.prefix
    : null;
  const workingLine = !topNeedsYou ? workingSubtitleText(top) : null;

  const deckA11y = `${top.name}, ${needsLine ?? workingLine}${
    restCount > 0 ? `, plus ${restCount} more` : ""
  }. Open agents panel`;

  const peekSlots = Array.from({ length: peekCount }, (_, i) => peekCount - i);

  return (
    <GlassPresence value={entrance.presence}>
      <GestureDetector gesture={deckPan}>
        <Animated.View
          style={[
            styles.deckWrap,
            { height: totalHeight },
            reducedMotion ? reducedStyle : popStyle,
          ]}
          pointerEvents={entrance.visible ? "box-none" : "none"}
        >
          {peekSlots.map((slot) => (
            <View
              key={`peek:${slot}`}
              pointerEvents="none"
              style={[
                styles.deckCardSlot,
                {
                  zIndex: MAX_PEEKING + 1 - slot,
                  opacity: PEEK_OPACITIES[slot] ?? 0.38,
                  transform: [
                    { translateY: -slot * PEEK },
                    { scale: 1 - slot * 0.05 },
                  ],
                },
              ]}
            >
              <LiquidView
                borderRadius={DECK_RADIUS}
                innerStyle={styles.deckPeekInner}
              >
                <View />
              </LiquidView>
            </View>
          ))}

          <View style={[styles.deckCardSlot, styles.deckTopSlot]}>
            <LiquidView
              borderRadius={DECK_RADIUS}
              pressedScale={0.97}
              haptics={false}
              onPress={onOpenPanel}
              accessibilityLabel={deckA11y}
              innerStyle={styles.deckCardInner}
            >
              <AgentAvatar
                harness={top.harness}
                mode={topNeedsYou ? "caution" : "working"}
                reducedMotion={reducedMotion}
              />
              <View style={styles.deckCopy}>
                <View style={styles.deckTopRow}>
                  <Text style={styles.deckHandle} numberOfLines={1}>
                    {top.name}
                  </Text>
                  {model ? (
                    <Text style={styles.deckModel} numberOfLines={1}>
                      {model}
                    </Text>
                  ) : null}
                </View>
                <View style={styles.deckSubRow}>
                  {topNeedsYou ? (
                    <Text style={styles.deckSubCaution} numberOfLines={1}>
                      {needsLine}
                    </Text>
                  ) : (
                    <>
                      <TerminalSpinner style={styles.spinner} />
                      <Text style={styles.deckSubMuted} numberOfLines={1}>
                        {workingLine}
                      </Text>
                    </>
                  )}
                </View>
              </View>
              <View style={styles.deckRight}>
                {restCount > 0 ? (
                  <View
                    style={[
                      styles.deckCountBadge,
                      deeperNeedsYou && styles.deckCountBadgeCaution,
                    ]}
                  >
                    <Text
                      style={[
                        styles.deckCountText,
                        deeperNeedsYou && styles.deckCountTextCaution,
                      ]}
                    >
                      {`+${restCount}`}
                    </Text>
                  </View>
                ) : null}
                <Icon name="chevronUp" size={16} color={colors.muted} />
              </View>
            </LiquidView>
          </View>
        </Animated.View>
      </GestureDetector>
    </GlassPresence>
  );
}

/** Calm 2-beat settled confirmation pill shown briefly when live agents finish while folded. */
function SettledHandoffPill({
  summary,
  entrance,
  exitMs,
  reducedMotion,
  onPress,
}: {
  summary: SettledBannerState;
  entrance: ReturnType<typeof useGlassEntrance>;
  exitMs: number;
  reducedMotion: boolean;
  onPress: () => void;
}) {
  const styles = useStyles();
  const colors = useColors();
  const popStyle = usePopStyle(entrance.visible, exitMs, {
    shrinkOnExit: false,
  });
  const reducedStyle = {
    opacity: entrance.visible ? 1 : GLASS_MIN_OPACITY,
  };
  const title = settledSummaryTitle(summary);
  const hasFailures = summary.failed > 0;

  return (
    <GlassPresence value={entrance.presence}>
      <Animated.View
        style={[
          styles.deckWrap,
          styles.settledWrap,
          reducedMotion ? reducedStyle : popStyle,
        ]}
        pointerEvents={entrance.visible ? "box-none" : "none"}
      >
        <LiquidView
          borderRadius={DECK_RADIUS}
          pressedScale={0.97}
          haptics={false}
          onPress={onPress}
          accessibilityLabel={`${title}. Open agents panel`}
          innerStyle={styles.deckCardInner}
        >
          <View
            style={[
              styles.settledIconCircle,
              hasFailures
                ? styles.settledIconCaution
                : styles.settledIconDone,
            ]}
          >
            <Icon
              name="share"
              size={17}
              color={hasFailures ? colors.caution : colors.additions}
            />
            {!hasFailures ? (
              <View style={styles.settledCheckBadge}>
                <Icon
                  name="check"
                  size={8}
                  color={colors.inverse}
                  strokeWidth={3}
                />
              </View>
            ) : null}
          </View>
          <View style={styles.deckCopy}>
            <Text style={styles.deckHandle} numberOfLines={1}>
              {title}
            </Text>
            <Text style={styles.deckSubMuted} numberOfLines={1}>
              Tap to review
            </Text>
          </View>
          <View style={styles.deckRight}>
            <Icon name="chevronUp" size={16} color={colors.muted} />
          </View>
        </LiquidView>
      </Animated.View>
    </GlassPresence>
  );
}

/** Half-Screen Liquid Glass floating Agents Panel mounted inside a transparent Modal. */
function AgentsPanelModal({
  leadId,
  orchestration,
  requests,
  needsYou,
  working,
  done,
  past,
  open,
  animateOnMount,
  reducedMotion,
  onOpenChange,
  onUnmounted,
  onOpenAgent,
}: {
  leadId: string;
  orchestration: OrchestrationInfo;
  requests: readonly AgentRequest[];
  needsYou: readonly AgentEntry[];
  working: readonly AgentEntry[];
  done: readonly AgentEntry[];
  past: readonly AgentEntry[];
  open: boolean;
  animateOnMount: boolean;
  reducedMotion: boolean;
  onOpenChange: (open: boolean) => void;
  onUnmounted: () => void;
  onOpenAgent: (agentSessionId: string) => void;
}) {
  const styles = useStyles();
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const { connected } = useConnection();
  const { approve, answerQuestion, stopAgent, closeAgent } = useWorkspace();

  const panelHeight = Math.min(
    Math.max(Math.round(height * 0.52), 340),
    Math.max(300, height - insets.top - 140),
  );
  const panelBottom =
    Math.max(insets.bottom, 12) + COMPOSER_PILL_HEIGHT + PANEL_GAP_ABOVE_COMPOSER;
  const closeTravel = panelHeight + 40;

  const [pastOpen, setPastOpen] = useState(false);
  const [stoppingIds, setStoppingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [closingIds, setClosingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const stoppingRef = useRef(new Set<string>());
  const closingRef = useRef(new Set<string>());
  const [actingApprovals, setActingApprovals] = useState<
    Record<string, ApprovalDecision>
  >({});
  const [actingQuestions, setActingQuestions] = useState<
    Record<string, "answering" | "skipping">
  >({});

  // Single 1Hz clock for running agent rows that report `startedAt`.
  const hasClockedWorking = useMemo(
    () =>
      open &&
      working.some(
        (agent) => agent.status === "running" && agent.startedAt != null,
      ),
    [open, working],
  );
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!hasClockedWorking) return;
    setNowMs(Date.now());
    const interval = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [hasClockedWorking]);

  // Reanimated 4 UI-thread animation & gesture state.
  const prevOpenRef = useRef<boolean>(!animateOnMount && open);
  const panelIsOpen = useSharedValue(open);
  const dismissingByGesture = useSharedValue(false);

  const progress = useSharedValue(open && !animateOnMount ? 1 : 0);
  const dragY = useSharedValue(0);
  const dragContext = useSharedValue(0);
  const scrollY = useSharedValue(0);
  const handoffActive = useSharedValue(false);
  const handoffStartY = useSharedValue(0);

  const fireLightHaptic = useCallback(() => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  }, []);

  const commitGestureDismiss = useCallback(() => {
    void Haptics.selectionAsync();
    onOpenChange(false);
  }, [onOpenChange]);

  const dismissPanel = useCallback(() => {
    void Haptics.selectionAsync();
    onOpenChange(false);
  }, [onOpenChange]);

  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    panelIsOpen.set(open);

    if (open) {
      dismissingByGesture.set(false);
      Keyboard.dismiss();
      cancelAnimation(dragY);
      dragY.set(0);
      if (!wasOpen) {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      }
      if (reducedMotion) {
        progress.set(
          withTiming(1, {
            duration: 160,
            easing: EASE_OUT,
            reduceMotion: ReduceMotion.System,
          }),
        );
      } else {
        progress.set(
          withSpring(1, {
            duration: 340,
            dampingRatio: 0.84,
            reduceMotion: ReduceMotion.System,
          }),
        );
      }
      return;
    }

    if (dismissingByGesture.get()) {
      return;
    }

    if (reducedMotion) {
      progress.set(
        withTiming(
          0,
          {
            duration: 130,
            easing: EASE_OUT,
            reduceMotion: ReduceMotion.System,
          },
          (finished) => {
            if (finished && !panelIsOpen.get()) scheduleOnRN(onUnmounted);
          },
        ),
      );
    } else {
      progress.set(
        withSpring(
          0,
          {
            duration: 230,
            dampingRatio: 1.0,
            overshootClamping: true,
            reduceMotion: ReduceMotion.System,
          },
          (finished) => {
            if (finished && !panelIsOpen.get()) scheduleOnRN(onUnmounted);
          },
        ),
      );
    }
  }, [
    open,
    reducedMotion,
    progress,
    dragY,
    panelIsOpen,
    dismissingByGesture,
    onUnmounted,
  ]);

  const headerPan = useMemo(
    () =>
      Gesture.Pan()
        .activeOffsetY([-8, 8])
        .onStart(() => {
          cancelAnimation(dragY);
          dragContext.set(dragY.get());
        })
        .onUpdate((event) => {
          const raw = dragContext.get() + event.translationY;
          dragY.set(
            raw >= 0 ? raw : rubberbandOffset(raw, panelHeight, 0.55),
          );
        })
        .onEnd((event) => {
          const currentY = dragY.get();
          const projected = currentY + projectVelocity(event.velocityY);
          if (projected > 110 || currentY > 96) {
            dismissingByGesture.set(true);
            panelIsOpen.set(false);
            scheduleOnRN(commitGestureDismiss);
            dragY.set(
              withSpring(
                closeTravel,
                {
                  duration: 230,
                  dampingRatio: 1.0,
                  velocity: event.velocityY,
                  overshootClamping: true,
                  reduceMotion: ReduceMotion.System,
                },
                (finished) => {
                  if (finished && !panelIsOpen.get()) {
                    dismissingByGesture.set(false);
                    scheduleOnRN(onUnmounted);
                  }
                },
              ),
            );
          } else {
            dragY.set(
              withSpring(0, {
                duration: 340,
                dampingRatio: 0.84,
                velocity: event.velocityY,
                reduceMotion: ReduceMotion.System,
              }),
            );
            scheduleOnRN(fireLightHaptic);
          }
        }),
    [
      dragY,
      dragContext,
      panelHeight,
      closeTravel,
      dismissingByGesture,
      panelIsOpen,
      commitGestureDismiss,
      onUnmounted,
      fireLightHaptic,
    ],
  );

  const nativeScroll = useMemo(() => Gesture.Native(), []);
  const scrollPan = useMemo(
    () =>
      Gesture.Pan()
        .activeOffsetY(10)
        .onStart(() => {
          handoffActive.set(false);
          handoffStartY.set(0);
          if (scrollY.get() <= 0) {
            cancelAnimation(dragY);
            dragContext.set(dragY.get());
          }
        })
        .onUpdate((event) => {
          if (!handoffActive.get()) {
            if (scrollY.get() <= 0 && event.translationY > 10) {
              handoffActive.set(true);
              handoffStartY.set(event.translationY);
              dragContext.set(dragY.get());
            } else {
              return;
            }
          }
          const delta = event.translationY - handoffStartY.get();
          if (delta >= 0) {
            dragY.set(dragContext.get() + delta);
          } else {
            dragY.set(0);
          }
        })
        .onEnd((event) => {
          if (!handoffActive.get()) return;
          handoffActive.set(false);
          const currentY = dragY.get();
          const projected = currentY + projectVelocity(event.velocityY);
          if (projected > 110 || currentY > 96) {
            dismissingByGesture.set(true);
            panelIsOpen.set(false);
            scheduleOnRN(commitGestureDismiss);
            dragY.set(
              withSpring(
                closeTravel,
                {
                  duration: 230,
                  dampingRatio: 1.0,
                  velocity: event.velocityY,
                  overshootClamping: true,
                  reduceMotion: ReduceMotion.System,
                },
                (finished) => {
                  if (finished && !panelIsOpen.get()) {
                    dismissingByGesture.set(false);
                    scheduleOnRN(onUnmounted);
                  }
                },
              ),
            );
          } else {
            dragY.set(
              withSpring(0, {
                duration: 340,
                dampingRatio: 0.84,
                velocity: event.velocityY,
                reduceMotion: ReduceMotion.System,
              }),
            );
          }
        }),
    [
      handoffActive,
      handoffStartY,
      scrollY,
      dragY,
      dragContext,
      closeTravel,
      dismissingByGesture,
      panelIsOpen,
      commitGestureDismiss,
      onUnmounted,
    ],
  );
  const bodyGesture = useMemo(
    () => Gesture.Simultaneous(scrollPan, nativeScroll),
    [scrollPan, nativeScroll],
  );

  const onScroll = useAnimatedScrollHandler({
    onScroll: (event) => {
      scrollY.set(event.contentOffset.y);
    },
  });

  const scrimStyle = useAnimatedStyle(() => {
    const p = progress.get();
    const dy = dragY.get();
    const dragAlpha = interpolate(
      dy,
      [0, closeTravel],
      [1, 0],
      Extrapolation.CLAMP,
    );
    return {
      opacity: Math.max(0, Math.min(1, p * dragAlpha)),
    };
  });

  const panelStyle = useAnimatedStyle(() => {
    const p = progress.get();
    const dy = dragY.get();
    const dragFade = interpolate(
      dy,
      [0, closeTravel],
      [1, GLASS_MIN_OPACITY],
      Extrapolation.CLAMP,
    );
    if (reducedMotion) {
      return {
        opacity: Math.max(GLASS_MIN_OPACITY, p * dragFade),
        transform: [{ translateY: Math.max(0, dy) }],
      };
    }
    const baseY = (1 - p) * OPEN_TRAVEL;
    const totalY = baseY + dy;
    const baseOpacity = Math.max(GLASS_MIN_OPACITY, Math.min(1, p / 0.25));
    const scale =
      interpolate(p, [0, 1], [0.94, 1], Extrapolation.CLAMP) *
      interpolate(
        dy,
        [-80, 0, closeTravel],
        [1.01, 1, 0.94],
        Extrapolation.CLAMP,
      );
    return {
      opacity: Math.max(GLASS_MIN_OPACITY, baseOpacity * dragFade),
      transform: [{ translateY: totalY }, { scale }],
    };
  });

  const openAgentThread = useCallback(
    (sessionId: string | undefined) => {
      if (!sessionId) return;
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      onOpenChange(false);
      onOpenAgent(sessionId);
    },
    [onOpenChange, onOpenAgent],
  );

  const handleApprove = useCallback(
    async (
      sessionId: string,
      approval: ApprovalPrompt,
      decision: ApprovalDecision,
    ) => {
      const key = `${sessionId}:${approval.requestId}`;
      setActingApprovals((prev) => ({ ...prev, [key]: decision }));
      try {
        await approve(sessionId, approval.requestId, decision);
        if (decision === "deny") {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
        } else {
          void Haptics.notificationAsync(
            Haptics.NotificationFeedbackType.Success,
          );
        }
      } catch (reason) {
        Alert.alert(
          decision === "deny" ? "Not denied" : "Not allowed",
          reason instanceof Error ? reason.message : String(reason),
        );
      } finally {
        setActingApprovals((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }
    },
    [approve],
  );

  const handleAnswerQuestion = useCallback(
    async (
      sessionId: string,
      questionPrompt: QuestionPrompt,
      reply: QuestionReply,
    ) => {
      const key = `${sessionId}:q:${questionPrompt.requestId}`;
      setActingQuestions((prev) => ({
        ...prev,
        [key]: reply.kind === "skipped" ? "skipping" : "answering",
      }));
      try {
        await answerQuestion(sessionId, questionPrompt.requestId, reply);
        if (reply.kind === "skipped") {
          void Haptics.selectionAsync();
        } else {
          void Haptics.notificationAsync(
            Haptics.NotificationFeedbackType.Success,
          );
        }
      } catch (reason) {
        Alert.alert(
          "Answer not sent",
          reason instanceof Error ? reason.message : String(reason),
        );
      } finally {
        setActingQuestions((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }
    },
    [answerQuestion],
  );

  const handleStopAgent = useCallback(
    async (agent: AgentEntry) => {
      if (stoppingRef.current.has(agent.name)) return;
      stoppingRef.current.add(agent.name);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      setStoppingIds(new Set(stoppingRef.current));
      try {
        await stopAgent(leadId, agent.name);
      } catch (reason) {
        Alert.alert(
          `Could not stop ${agent.name}`,
          reason instanceof Error ? reason.message : String(reason),
        );
      } finally {
        stoppingRef.current.delete(agent.name);
        setStoppingIds(new Set(stoppingRef.current));
      }
    },
    [leadId, stopAgent],
  );

  const runCloseAgent = useCallback(
    async (agent: AgentEntry) => {
      if (closingRef.current.has(agent.name)) return;
      closingRef.current.add(agent.name);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      setClosingIds(new Set(closingRef.current));
      try {
        await closeAgent(leadId, agent.name);
      } catch (reason) {
        Alert.alert(
          `Could not close ${agent.name}`,
          reason instanceof Error ? reason.message : String(reason),
        );
      } finally {
        closingRef.current.delete(agent.name);
        setClosingIds(new Set(closingRef.current));
      }
    },
    [leadId, closeAgent],
  );

  const handleCloseAgent = useCallback(
    (agent: AgentEntry) => {
      if (agentCanStop(agent)) {
        Alert.alert(
          `Close ${agent.name}?`,
          "This agent is still active. Closing it will archive it from the roster.",
          [
            { text: "Cancel", style: "cancel" },
            {
              text: "Close",
              style: "destructive",
              onPress: () => void runCloseAgent(agent),
            },
          ],
        );
        return;
      }
      void runCloseAgent(agent);
    },
    [runCloseAgent],
  );

  const driverLabel = orchestrationDriverLabel(orchestration.driver);
  const totalVisibleAgents =
    needsYou.length + working.length + done.length + past.length;
  const isEmptyOrchestrator =
    orchestration.enabled && totalVisibleAgents === 0;

  return (
    <Modal
      transparent
      visible
      animationType="none"
      statusBarTranslucent
      onRequestClose={dismissPanel}
    >
      <GestureHandlerRootView style={styles.modalRoot}>
        <Animated.View style={[styles.scrim, scrimStyle]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close agents panel"
            onPress={dismissPanel}
            style={StyleSheet.absoluteFill}
          />
        </Animated.View>

        <Animated.View
          accessibilityViewIsModal
          style={[
            styles.panel,
            {
              height: panelHeight,
              bottom: panelBottom,
            },
            panelStyle,
          ]}
        >
          <LiquidView
            fill
            row={false}
            borderRadius={PANEL_RADIUS}
            style={StyleSheet.absoluteFill}
          >
            <View />
          </LiquidView>
          <View pointerEvents="none" style={styles.panelTopHighlight} />

          {/* Grabber & Header (draggable to dismiss) */}
          <GestureDetector gesture={headerPan}>
            <View style={styles.panelHeaderZone}>
              <View style={styles.grabber} />
              <View style={styles.panelHeaderRow}>
                <View style={styles.panelHeaderLeft}>
                  <View style={styles.panelOrchMark}>
                    <Icon name="share" size={18} color={colors.orchFg ?? colors.accent} />
                  </View>
                  <View style={styles.panelTitleStack}>
                    <Text style={styles.panelTitle}>Agents</Text>
                    <PanelSummaryLine
                      needsYouCount={needsYou.length}
                      workingCount={working.length}
                      doneCount={done.length}
                    />
                  </View>
                </View>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Collapse agents panel"
                  onPress={dismissPanel}
                  hitSlop={4}
                  style={({ pressed }) => [
                    styles.collapseHit,
                    pressed && styles.pressed,
                  ]}
                >
                  <View style={styles.collapseCircle}>
                    <Icon name="chevronDown" size={18} color={colors.muted} />
                  </View>
                </Pressable>
              </View>
            </View>
          </GestureDetector>

          {/* Open-Glass Scrollable Body */}
          <GestureDetector gesture={bodyGesture}>
            <Animated.ScrollView
              style={styles.panelScroll}
              contentContainerStyle={styles.panelScrollContent}
              onScroll={onScroll}
              scrollEventThrottle={16}
              bounces={false}
              showsVerticalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
            >
              {/* 1. NEEDS YOU */}
              {needsYou.length > 0 ? (
                <View style={styles.section}>
                  <View style={styles.sectionHeader}>
                    <Text
                      accessibilityRole="header"
                      style={[styles.sectionTitle, styles.sectionTitleCaution]}
                    >
                      NEEDS YOU
                    </Text>
                    <Text style={styles.sectionCount}>{needsYou.length}</Text>
                  </View>
                  {needsYou.map((agent, index) => {
                    const request = findRequestForAgent(agent, requests);
                    const approval =
                      request?.kind === "approval"
                        ? request.approval
                        : undefined;
                    const question =
                      request?.kind === "question"
                        ? request.question
                        : undefined;
                    const approvalKey =
                      request && approval
                        ? `${request.sessionId}:${approval.requestId}`
                        : null;
                    const questionKey =
                      request && question
                        ? `${request.sessionId}:q:${question.requestId}`
                        : null;
                    return (
                      <View key={`needs:${agent.sessionId ?? agent.name}:${index}`}>
                        {index > 0 ? <View style={styles.rowDivider} /> : null}
                        <NeedsYouRow
                          agent={agent}
                          request={request}
                          driver={orchestration.driver}
                          connected={connected}
                          reducedMotion={reducedMotion}
                          stopping={stoppingIds.has(agent.name)}
                          actingApproval={
                            approvalKey ? actingApprovals[approvalKey] : undefined
                          }
                          actingQuestion={
                            questionKey ? actingQuestions[questionKey] : undefined
                          }
                          onOpen={() => openAgentThread(agent.sessionId)}
                          onStop={
                            agentCanStop(agent)
                              ? () => void handleStopAgent(agent)
                              : undefined
                          }
                          onApprove={
                            request && approval
                              ? (decision) =>
                                  void handleApprove(
                                    request.sessionId,
                                    approval,
                                    decision,
                                  )
                              : undefined
                          }
                          onAnswerQuestion={
                            request && question
                              ? (reply) =>
                                  void handleAnswerQuestion(
                                    request.sessionId,
                                    question,
                                    reply,
                                  )
                              : undefined
                          }
                        />
                      </View>
                    );
                  })}
                </View>
              ) : null}

              {/* 2. WORKING */}
              {working.length > 0 ? (
                <View style={styles.section}>
                  <View style={styles.sectionHeader}>
                    <Text accessibilityRole="header" style={styles.sectionTitle}>
                      WORKING
                    </Text>
                    <Text style={styles.sectionCount}>{working.length}</Text>
                  </View>
                  {working.map((agent, index) => (
                    <View
                      key={`working:${agent.sessionId ?? agent.name}:${index}`}
                    >
                      {index > 0 ? <View style={styles.rowDivider} /> : null}
                      <WorkingRow
                        agent={agent}
                        nowMs={nowMs}
                        connected={connected}
                        stopping={stoppingIds.has(agent.name)}
                        reducedMotion={reducedMotion}
                        onOpen={() => openAgentThread(agent.sessionId)}
                        onStop={() => void handleStopAgent(agent)}
                      />
                    </View>
                  ))}
                </View>
              ) : null}

              {/* 3. DONE */}
              {done.length > 0 ? (
                <View style={styles.section}>
                  <View style={styles.sectionHeader}>
                    <Text accessibilityRole="header" style={styles.sectionTitle}>
                      DONE
                    </Text>
                    <Text style={styles.sectionCount}>{done.length}</Text>
                  </View>
                  {done.map((agent, index) => (
                    <View key={`done:${agent.sessionId ?? agent.name}:${index}`}>
                      {index > 0 ? <View style={styles.rowDivider} /> : null}
                      <DoneRow
                        agent={agent}
                        connected={connected}
                        closing={closingIds.has(agent.name)}
                        onOpen={() => openAgentThread(agent.sessionId)}
                        onClose={() => handleCloseAgent(agent)}
                      />
                    </View>
                  ))}
                </View>
              ) : null}

              {/* 4. Collapsible Past Agents */}
              {past.length > 0 ? (
                <View style={styles.pastSection}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: pastOpen }}
                    accessibilityLabel={`${past.length} past ${
                      past.length === 1 ? "agent" : "agents"
                    }`}
                    onPress={() => {
                      void Haptics.selectionAsync();
                      setPastOpen((was) => !was);
                    }}
                    style={({ pressed }) => [
                      styles.pastToggleRow,
                      pressed && styles.pressed,
                    ]}
                  >
                    <Text style={styles.pastToggleLabel}>
                      {`${past.length} past ${
                        past.length === 1 ? "agent" : "agents"
                      }`}
                    </Text>
                    <Icon
                      name={pastOpen ? "chevronDown" : "chevronRight"}
                      size={15}
                      color={colors.faint}
                    />
                  </Pressable>
                  <Collapsible open={pastOpen}>
                    <View style={styles.pastList}>
                      {past.map((agent, index) => (
                        <View
                          key={`past:${agent.sessionId ?? agent.name}:${index}`}
                        >
                          {index > 0 ? (
                            <View style={styles.rowDivider} />
                          ) : null}
                          <PastRow
                            agent={agent}
                            onOpen={
                              agent.sessionId
                                ? () => openAgentThread(agent.sessionId)
                                : undefined
                            }
                          />
                        </View>
                      ))}
                    </View>
                  </Collapsible>
                </View>
              ) : null}

              {/* 5. Empty State */}
              {isEmptyOrchestrator ? (
                <View style={styles.emptyState}>
                  <Icon name="share" size={22} color={colors.orchFg ?? colors.accent} />
                  <Text style={styles.emptyText}>
                    Orchestrator active — no agents spawned yet.
                  </Text>
                </View>
              ) : null}
            </Animated.ScrollView>
          </GestureDetector>

          {/* Quiet Driver Footer */}
          {driverLabel ? (
            <View style={styles.panelFooter}>
              <View
                style={[
                  styles.driverDot,
                  { backgroundColor: driverDotColor(orchestration.driver, colors) },
                ]}
              />
              <Text
                style={[
                  styles.driverLabel,
                  orchestration.driver === "offline" && styles.driverOffline,
                ]}
                numberOfLines={1}
              >
                {driverLabel}
              </Text>
            </View>
          ) : null}
        </Animated.View>
      </GestureHandlerRootView>
    </Modal>
  );
}

function PanelSummaryLine({
  needsYouCount,
  workingCount,
  doneCount,
}: {
  needsYouCount: number;
  workingCount: number;
  doneCount: number;
}) {
  const styles = useStyles();
  const segments: { key: string; text: string; caution?: boolean }[] = [];
  if (needsYouCount > 0) {
    segments.push({
      key: "needs",
      text:
        needsYouCount === 1 ? "1 needs you" : `${needsYouCount} need you`,
      caution: true,
    });
  }
  if (workingCount > 0) {
    segments.push({ key: "working", text: `${workingCount} working` });
  }
  if (doneCount > 0) {
    segments.push({ key: "done", text: `${doneCount} done` });
  }
  if (segments.length === 0) {
    return <Text style={styles.panelSummary}>All quiet</Text>;
  }
  return (
    <Text style={styles.panelSummary} numberOfLines={1}>
      {segments.map((segment, index) => (
        <Text key={segment.key}>
          {index > 0 ? " · " : ""}
          <Text style={segment.caution ? styles.cautionText : undefined}>
            {segment.text}
          </Text>
        </Text>
      ))}
    </Text>
  );
}

function AgentAvatar({
  harness,
  mode,
  reducedMotion,
  outcome,
}: {
  harness: AgentEntry["harness"];
  mode: "working" | "caution" | "settled" | "past";
  reducedMotion: boolean;
  outcome?: "completed" | "failed" | "stopped";
}) {
  const styles = useStyles();
  const colors = useColors();

  return (
    <View style={[styles.avatar, mode === "past" && styles.avatarDimmed]}>
      {mode === "working" ? (
        <OrbitalRing
          size={36}
          strokeWidth={1.5}
          tone="working"
          active={!reducedMotion}
          style={styles.orbitalOverlay}
        />
      ) : null}
      <ProviderLogo harness={harness} size={19} color={colors.content} />
      {mode === "caution" ? (
        <View pointerEvents="none" style={styles.cautionBeaconOuter}>
          <View style={styles.cautionBeacon} />
        </View>
      ) : null}
      {(mode === "settled" || mode === "past") && outcome ? (
        <View
          pointerEvents="none"
          style={[
            styles.outcomeBadge,
            outcome === "completed" && styles.outcomeBadgeDone,
            outcome === "failed" && styles.outcomeBadgeFailed,
            outcome === "stopped" && styles.outcomeBadgeStopped,
          ]}
        >
          <Icon
            name={
              outcome === "completed"
                ? "check"
                : outcome === "failed"
                  ? "close"
                  : "minus"
            }
            size={8}
            color={outcome === "failed" ? "#ffffff" : colors.inverse}
            strokeWidth={3}
          />
        </View>
      ) : null}
    </View>
  );
}

function NeedsYouRow({
  agent,
  request,
  driver,
  connected,
  reducedMotion,
  stopping,
  actingApproval,
  actingQuestion,
  onOpen,
  onStop,
  onApprove,
  onAnswerQuestion,
}: {
  agent: AgentEntry;
  request?: AgentRequest;
  driver?: OrchestrationDriver;
  connected: boolean;
  reducedMotion: boolean;
  stopping: boolean;
  actingApproval?: ApprovalDecision;
  actingQuestion?: "answering" | "skipping";
  onOpen: () => void;
  onStop?: () => void;
  onApprove?: (decision: ApprovalDecision) => void;
  onAnswerQuestion?: (reply: QuestionReply) => void;
}) {
  const styles = useStyles();
  const colors = useColors();
  const model = agent.modelName || agent.model;
  const sub = needsYouSubtitleText(agent, request);
  const approval = request?.kind === "approval" ? request.approval : undefined;
  const question = request?.kind === "question" ? request.question : undefined;
  const firstQuestion = question?.questions[0];

  const canQuickSelect =
    !!question &&
    question.questions.length === 1 &&
    !!firstQuestion &&
    !firstQuestion.multiSelect &&
    firstQuestion.options.length > 0 &&
    firstQuestion.options.length <= 4;

  const approvalDisabled = !connected || actingApproval !== undefined;
  const questionDisabled = !connected || actingQuestion !== undefined;
  const stopDisabled = !connected || stopping;

  return (
    <View style={styles.needsBlock}>
      <View style={styles.rowContainer}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${agent.name}, ${sub.prefix}${
            sub.detail ? `, ${sub.detail}` : ""
          }`}
          disabled={!agent.sessionId}
          onPress={onOpen}
          style={({ pressed }) => [
            styles.rowMain,
            pressed && styles.rowPressed,
          ]}
        >
          <AgentAvatar
            harness={agent.harness}
            mode="caution"
            reducedMotion={reducedMotion}
          />
          <View style={styles.rowInfo}>
            <View style={styles.rowTop}>
              <Text style={styles.rowName} numberOfLines={1}>
                {agent.name}
              </Text>
              {model ? (
                <Text style={styles.rowModel} numberOfLines={1}>
                  {model}
                </Text>
              ) : null}
            </View>
            <Text style={styles.rowSubText} numberOfLines={1}>
              <Text style={styles.cautionText}>{sub.prefix}</Text>
              {sub.detail ? ` · ${sub.detail}` : ""}
            </Text>
          </View>
          {agent.sessionId ? (
            <Icon name="chevronRight" size={14} color={colors.faint} />
          ) : null}
        </Pressable>

        {onStop ? (
          <StopSquareButton
            agentName={agent.name}
            stopping={stopping}
            disabled={stopDisabled}
            onPress={onStop}
          />
        ) : null}
      </View>

      {/* Indented Resolution Cluster aligned strictly to 62px text spine */}
      <View style={styles.resolutionCluster}>
        {approval && onApprove ? (
          <>
            {approval.detail ? (
              <ScrollView
                style={styles.detailPill}
                contentContainerStyle={styles.detailPillContent}
                nestedScrollEnabled
              >
                <View style={styles.detailPillInner}>
                  <Icon
                    name={TOOL_ICONS[approval.kind ?? ""] ?? "shield"}
                    size={13}
                    color={colors.faint}
                  />
                  <Text style={styles.detailCode} selectable>
                    {approval.detail}
                  </Text>
                </View>
              </ScrollView>
            ) : null}
            <View style={styles.actionRow}>
              {!connected ? (
                <Text style={styles.offlineHint} numberOfLines={1}>
                  Reconnect to answer
                </Text>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ disabled: approvalDisabled }}
                disabled={approvalDisabled}
                onPress={() => onApprove("deny")}
                hitSlop={8}
                style={({ pressed }) => [
                  styles.denyBtn,
                  (pressed || approvalDisabled) && styles.pressed,
                ]}
              >
                <Text style={styles.denyLabel}>
                  {actingApproval === "deny" ? "Denying…" : "Deny"}
                </Text>
              </Pressable>
              {approval.canRemember ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ disabled: approvalDisabled }}
                  disabled={approvalDisabled}
                  onPress={() => onApprove("session")}
                  style={({ pressed }) => [
                    styles.rememberPill,
                    approvalDisabled && styles.disabled,
                    pressed && styles.pressed,
                  ]}
                >
                  <Text style={styles.rememberLabel}>
                    {actingApproval === "session"
                      ? "Allowing…"
                      : "Allow for session"}
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ disabled: approvalDisabled }}
                disabled={approvalDisabled}
                onPress={() => onApprove("allow")}
                style={({ pressed }) => [
                  styles.primaryPill,
                  approvalDisabled && styles.disabled,
                  pressed && styles.pressed,
                ]}
              >
                <Text style={styles.primaryPillLabel}>
                  {actingApproval === "allow" ? "Allowing…" : "Allow"}
                </Text>
              </Pressable>
            </View>
          </>
        ) : question && onAnswerQuestion ? (
          <>
            <Text style={styles.questionPrompt} numberOfLines={3}>
              {firstQuestion?.prompt || question.title || request?.title}
            </Text>
            {canQuickSelect && firstQuestion ? (
              <View style={styles.optionChipsRow}>
                {firstQuestion.options.map((option) => (
                  <Pressable
                    key={option.id}
                    accessibilityRole="button"
                    accessibilityState={{ disabled: questionDisabled }}
                    disabled={questionDisabled}
                    onPress={() =>
                      onAnswerQuestion({
                        kind: "answered",
                        answers: { [firstQuestion.id]: [option.id] },
                      })
                    }
                    style={({ pressed }) => [
                      styles.optionChip,
                      questionDisabled && styles.disabled,
                      pressed && styles.pressed,
                    ]}
                  >
                    <Text style={styles.optionChipLabel} numberOfLines={1}>
                      {option.label}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ) : firstQuestion && firstQuestion.options.length > 0 ? (
              <View style={styles.optionChipsRow}>
                {firstQuestion.options.slice(0, 2).map((option) => (
                  <View key={option.id} style={styles.optionPreviewChip}>
                    <Text style={styles.optionPreviewLabel} numberOfLines={1}>
                      {option.label}
                    </Text>
                  </View>
                ))}
                {firstQuestion.options.length > 2 ? (
                  <View style={styles.optionPreviewChip}>
                    <Text style={styles.optionPreviewLabel}>
                      {`+${firstQuestion.options.length - 2}`}
                    </Text>
                  </View>
                ) : null}
              </View>
            ) : null}
            <View style={styles.actionRow}>
              {!connected ? (
                <Text style={styles.offlineHint} numberOfLines={1}>
                  Reconnect to answer
                </Text>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ disabled: questionDisabled }}
                disabled={questionDisabled}
                onPress={() => onAnswerQuestion({ kind: "skipped" })}
                hitSlop={8}
                style={({ pressed }) => [
                  styles.denyBtn,
                  (pressed || questionDisabled) && styles.pressed,
                ]}
              >
                <Text style={styles.denyLabel}>
                  {actingQuestion === "skipping" ? "Skipping…" : "Skip"}
                </Text>
              </Pressable>
              {agent.sessionId ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={onOpen}
                  style={({ pressed }) => [
                    styles.primaryPill,
                    pressed && styles.pressed,
                  ]}
                >
                  <Text style={styles.primaryPillLabel}>Answer</Text>
                </Pressable>
              ) : null}
            </View>
          </>
        ) : !connected ? (
          <View style={styles.fallbackBar}>
            <Text style={styles.offlineHint} numberOfLines={1}>
              Reconnect to answer
            </Text>
          </View>
        ) : (
          <View style={styles.fallbackBar}>
            <View style={styles.fallbackCopy}>
              <Icon name="computer" size={14} color={colors.muted} />
              <Text style={styles.fallbackLabel} numberOfLines={1}>
                {driver === "desktop"
                  ? "Waiting on desktop"
                  : "Open chat to respond"}
              </Text>
            </View>
            {agent.sessionId ? (
              <Pressable
                accessibilityRole="button"
                onPress={onOpen}
                style={({ pressed }) => [
                  styles.rememberPill,
                  pressed && styles.pressed,
                ]}
              >
                <Text style={styles.rememberLabel}>Open chat</Text>
              </Pressable>
            ) : null}
          </View>
        )}
      </View>
    </View>
  );
}

function WorkingRow({
  agent,
  nowMs,
  connected,
  stopping,
  reducedMotion,
  onOpen,
  onStop,
}: {
  agent: AgentEntry;
  nowMs: number;
  connected: boolean;
  stopping: boolean;
  reducedMotion: boolean;
  onOpen: () => void;
  onStop: () => void;
}) {
  const styles = useStyles();
  const model = agent.modelName || agent.model;
  const sub = workingSubtitleText(agent);
  const stopDisabled = !connected || stopping;
  const elapsed =
    agent.status === "running" && agent.startedAt != null
      ? formatAgentElapsed((nowMs - agent.startedAt) / 1000)
      : null;

  return (
    <View style={styles.rowContainer}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${agent.name}, ${sub}${elapsed ? `, ${elapsed}` : ""}`}
        disabled={!agent.sessionId}
        onPress={onOpen}
        style={({ pressed }) => [styles.rowMain, pressed && styles.rowPressed]}
      >
        <AgentAvatar
          harness={agent.harness}
          mode="working"
          reducedMotion={reducedMotion}
        />
        <View style={styles.rowInfo}>
          <View style={styles.rowTop}>
            <Text style={styles.rowName} numberOfLines={1}>
              {agent.name}
            </Text>
            {model ? (
              <Text style={styles.rowModel} numberOfLines={1}>
                {model}
              </Text>
            ) : null}
            {elapsed ? <Text style={styles.rowTime}>{elapsed}</Text> : null}
          </View>
          <View style={styles.rowSubRow}>
            <TerminalSpinner style={styles.spinner} />
            <Text style={styles.rowSubText} numberOfLines={1}>
              {sub}
            </Text>
          </View>
        </View>
      </Pressable>
      <StopSquareButton
        agentName={agent.name}
        stopping={stopping}
        disabled={stopDisabled}
        onPress={onStop}
      />
    </View>
  );
}

function StopSquareButton({
  agentName,
  stopping,
  disabled,
  onPress,
}: {
  agentName: string;
  stopping: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  const styles = useStyles();
  const colors = useColors();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Stop ${agentName}`}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.stopHit,
        disabled && styles.disabled,
        pressed && styles.pressed,
      ]}
    >
      {stopping ? (
        <ActivityIndicator size="small" color={colors.muted} />
      ) : (
        <View style={styles.stopSquare} />
      )}
    </Pressable>
  );
}

function DoneRow({
  agent,
  connected,
  closing,
  onOpen,
  onClose,
}: {
  agent: AgentEntry;
  connected: boolean;
  closing: boolean;
  onOpen: () => void;
  onClose: () => void;
}) {
  const styles = useStyles();
  const colors = useColors();
  const model = agent.modelName || agent.model;
  const statusText = agentStatusLabel(agent);
  const outcome: "completed" | "failed" | "stopped" =
    agent.status === "failed"
      ? "failed"
      : agent.status === "stopped"
        ? "stopped"
        : "completed";
  const closeDisabled = !connected || closing;

  return (
    <View style={styles.rowContainer}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${agent.name}, ${statusText}${
          agent.title ? `, ${agent.title}` : ""
        }`}
        disabled={!agent.sessionId}
        onPress={onOpen}
        style={({ pressed }) => [styles.rowMain, pressed && styles.rowPressed]}
      >
        <AgentAvatar
          harness={agent.harness}
          mode="settled"
          outcome={outcome}
          reducedMotion
        />
        <View style={styles.rowInfo}>
          <View style={styles.rowTop}>
            <Text style={styles.rowName} numberOfLines={1}>
              {agent.name}
            </Text>
            {model ? (
              <Text style={styles.rowModel} numberOfLines={1}>
                {model}
              </Text>
            ) : null}
            {agent.updatedAt != null ? (
              <Text style={styles.rowTime}>
                {relativeTime(agent.updatedAt)}
              </Text>
            ) : null}
          </View>
          <Text style={styles.rowSubText} numberOfLines={1}>
            <Text
              style={
                agent.status === "failed" ? styles.failedText : undefined
              }
            >
              {statusText}
            </Text>
            {agent.title ? ` · ${agent.title}` : ""}
          </Text>
        </View>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Close ${agent.name}`}
        accessibilityState={{ disabled: closeDisabled }}
        disabled={closeDisabled}
        onPress={onClose}
        style={({ pressed }) => [
          styles.closeRowHit,
          closeDisabled && styles.disabled,
          pressed && styles.pressed,
        ]}
      >
        {closing ? (
          <ActivityIndicator size="small" color={colors.muted} />
        ) : (
          <View style={styles.closeRowPill}>
            <Text style={styles.closeRowLabel}>Close</Text>
          </View>
        )}
      </Pressable>
    </View>
  );
}

function PastRow({
  agent,
  onOpen,
}: {
  agent: AgentEntry;
  onOpen?: () => void;
}) {
  const styles = useStyles();
  const statusText = agentStatusLabel(agent);
  const model = agent.modelName || agent.model;

  return (
    <Pressable
      accessibilityRole={onOpen ? "button" : undefined}
      accessibilityLabel={`${agent.name}, ${statusText}${
        agent.title ? `, ${agent.title}` : ""
      }`}
      disabled={!onOpen}
      onPress={onOpen}
      style={({ pressed }) => [
        styles.rowMain,
        styles.pastRow,
        pressed && onOpen && styles.rowPressed,
      ]}
    >
      <AgentAvatar
        harness={agent.harness}
        mode="past"
        outcome={agent.outcome}
        reducedMotion
      />
      <View style={styles.rowInfo}>
        <View style={styles.rowTop}>
          <Text style={styles.rowName} numberOfLines={1}>
            {agent.name}
          </Text>
          {model ? (
            <Text style={styles.rowModel} numberOfLines={1}>
              {model}
            </Text>
          ) : null}
          {agent.updatedAt != null ? (
            <Text style={styles.rowTime}>{relativeTime(agent.updatedAt)}</Text>
          ) : null}
        </View>
        <Text style={styles.rowSubText} numberOfLines={1}>
          <Text
            style={
              agent.outcome === "failed" ? styles.failedText : undefined
            }
          >
            {statusText}
          </Text>
          {agent.title ? ` · ${agent.title}` : ""}
        </Text>
      </View>
    </Pressable>
  );
}

const useStyles = themedStyles((colors) => ({
  // Keyboard-up slim urgent pill
  urgentWrap: {
    marginHorizontal: 20,
    marginBottom: 8,
  },
  urgentPill: {
    minHeight: 32,
    paddingLeft: 12,
    paddingRight: 10,
    paddingVertical: 5,
    gap: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: withAlpha(colors.caution, 0.45),
  },
  urgentDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: colors.caution,
  },
  urgentText: {
    flex: 1,
    color: colors.content,
    fontSize: 12.5,
    fontWeight: "600",
    ...TABULAR_NUMS,
  },
  urgentCta: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  urgentCtaLabel: {
    color: colors.caution,
    fontSize: 12,
    fontWeight: "700",
  },

  // Coexistence compact 36pt strip
  coexistWrap: {
    marginHorizontal: 12,
    marginBottom: 6,
  },
  coexistStrip: {
    height: 36,
    paddingHorizontal: 12,
    gap: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.stroke,
  },
  coexistText: {
    flex: 1,
    color: colors.content,
    fontSize: 12.5,
    fontWeight: "600",
    ...TABULAR_NUMS,
  },
  coexistCta: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
  },
  coexistCtaLabel: {
    color: colors.muted,
    fontSize: 12,
    fontWeight: "500",
  },

  // Folded peeking deck
  deckWrap: {
    marginHorizontal: 20,
    marginBottom: 8,
    position: "relative",
  },
  settledWrap: {
    height: DECK_CARD_HEIGHT,
  },
  deckCardSlot: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    height: DECK_CARD_HEIGHT,
  },
  deckTopSlot: {
    zIndex: MAX_PEEKING + 2,
  },
  deckPeekInner: {
    height: DECK_CARD_HEIGHT,
  },
  deckCardInner: {
    height: DECK_CARD_HEIGHT,
    paddingLeft: 8,
    paddingRight: 10,
    gap: 10,
    justifyContent: "flex-start",
  },
  deckCopy: {
    flex: 1,
    minWidth: 0,
    gap: 1,
  },
  deckTopRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  deckHandle: {
    flexShrink: 1,
    color: colors.content,
    fontSize: 15,
    fontWeight: "600",
    lineHeight: 19,
  },
  deckModel: {
    flexShrink: 1,
    color: colors.faint,
    fontSize: 12,
  },
  deckSubRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  deckSubCaution: {
    flex: 1,
    color: colors.caution,
    fontSize: 12.5,
    fontWeight: "500",
    lineHeight: 16,
  },
  deckSubMuted: {
    flex: 1,
    color: colors.muted,
    fontSize: 12.5,
    lineHeight: 16,
  },
  deckRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 0,
  },
  deckCountBadge: {
    minWidth: 28,
    height: 24,
    paddingHorizontal: 8,
    borderRadius: 12,
    backgroundColor: colors.fill,
    alignItems: "center",
    justifyContent: "center",
  },
  deckCountBadgeCaution: {
    backgroundColor: withAlpha(colors.caution, 0.16),
  },
  deckCountText: {
    color: colors.muted,
    fontSize: 12,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  deckCountTextCaution: {
    color: colors.caution,
  },
  settledIconCircle: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
    position: "relative",
  },
  settledIconDone: {
    backgroundColor: withAlpha(colors.additions, 0.16),
  },
  settledIconCaution: {
    backgroundColor: withAlpha(colors.caution, 0.16),
  },
  settledCheckBadge: {
    position: "absolute",
    right: -2,
    bottom: -2,
    width: 14,
    height: 14,
    borderRadius: 7,
    backgroundColor: colors.additions,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 2,
    borderColor: colors.surface,
  },

  // Half-screen floating Liquid Glass panel
  modalRoot: {
    flex: 1,
  },
  scrim: {
    ...StyleSheet.absoluteFill,
    backgroundColor: "rgba(0, 0, 0, 0.34)",
  },
  panel: {
    position: "absolute",
    left: 12,
    right: 12,
    borderRadius: PANEL_RADIUS,
    borderCurve: "continuous",
    overflow: "hidden",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.stroke,
    shadowColor: "#000",
    shadowOpacity: 0.28,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 10 },
    elevation: 16,
  },
  panelTopHighlight: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    height: 1,
    backgroundColor: withAlpha(colors.content, 0.12),
    zIndex: 2,
  },
  panelHeaderZone: {
    paddingTop: 7,
    paddingBottom: 10,
    paddingLeft: 14,
    paddingRight: 14,
  },
  grabber: {
    alignSelf: "center",
    width: 36,
    height: 4,
    borderRadius: 2,
    backgroundColor: withAlpha(colors.faint, 0.45),
    marginBottom: 8,
  },
  panelHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  panelHeaderLeft: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  panelOrchMark: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: colors.orchFill ?? withAlpha(colors.accent, 0.14),
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.orchBorder ?? colors.stroke,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  panelTitleStack: {
    flex: 1,
    minWidth: 0,
  },
  panelTitle: {
    color: colors.content,
    fontSize: 17,
    fontWeight: "700",
    lineHeight: 21,
  },
  panelSummary: {
    color: colors.muted,
    fontSize: 13,
    lineHeight: 17,
    marginTop: 1,
    ...TABULAR_NUMS,
  },
  collapseHit: {
    width: 44,
    height: 44,
    marginRight: -6,
    alignItems: "center",
    justifyContent: "center",
  },
  collapseCircle: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: colors.fill,
    alignItems: "center",
    justifyContent: "center",
  },

  // Scroll body & open-glass sections
  panelScroll: {
    flex: 1,
  },
  panelScrollContent: {
    paddingBottom: 10,
  },
  section: {
    paddingTop: 4,
    paddingBottom: 4,
  },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "baseline",
    gap: 6,
    paddingLeft: 14,
    paddingRight: 16,
    paddingTop: 6,
    paddingBottom: 4,
  },
  sectionTitle: {
    color: colors.muted,
    fontSize: 11,
    fontWeight: "600",
    letterSpacing: 0.6,
    textTransform: "uppercase",
  },
  sectionTitleCaution: {
    color: colors.caution,
  },
  sectionCount: {
    color: colors.faint,
    fontSize: 11,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  rowDivider: {
    height: StyleSheet.hairlineWidth,
    marginLeft: 62,
    marginRight: 16,
    backgroundColor: colors.hairline ?? colors.stroke,
  },

  // Rows aligned to 14px left avatar spine & 62px text spine
  needsBlock: {
    paddingBottom: 4,
  },
  rowContainer: {
    flexDirection: "row",
    alignItems: "center",
    paddingRight: 8,
  },
  rowMain: {
    flex: 1,
    minWidth: 0,
    minHeight: 52,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingLeft: 14,
    paddingRight: 8,
    paddingVertical: 7,
  },
  rowPressed: {
    backgroundColor: colors.selection,
    borderRadius: 14,
  },
  rowInfo: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  rowTop: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  rowName: {
    flexShrink: 1,
    color: colors.content,
    fontSize: 15,
    fontWeight: "600",
    lineHeight: 19,
  },
  rowModel: {
    flexShrink: 1,
    color: colors.faint,
    fontSize: 12,
  },
  rowTime: {
    marginLeft: "auto",
    color: colors.faint,
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  rowSubRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  rowSubText: {
    flex: 1,
    color: colors.muted,
    fontSize: 13,
    lineHeight: 17,
  },
  cautionText: {
    color: colors.caution,
    fontWeight: "600",
  },
  failedText: {
    color: colors.deletions,
    fontWeight: "500",
  },
  spinner: {
    width: 12,
    flexShrink: 0,
    color: colors.accent,
    fontSize: 13,
    lineHeight: 16,
    textAlign: "center",
  },

  // 36x36 Avatar disk + orbital ring / amber beacon / outcome badge
  avatar: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: colors.fill,
    alignItems: "center",
    justifyContent: "center",
    position: "relative",
    flexShrink: 0,
  },
  avatarDimmed: {
    opacity: 0.65,
  },
  orbitalOverlay: {
    position: "absolute",
    top: 0,
    left: 0,
  },
  cautionBeaconOuter: {
    position: "absolute",
    right: -3,
    bottom: -3,
    width: 14,
    height: 14,
    borderRadius: 7,
    backgroundColor: withAlpha(colors.caution, 0.28),
    alignItems: "center",
    justifyContent: "center",
  },
  cautionBeacon: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: colors.caution,
    borderWidth: 2,
    borderColor: colors.surface,
  },
  outcomeBadge: {
    position: "absolute",
    right: -2,
    bottom: -2,
    width: 15,
    height: 15,
    borderRadius: 7.5,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 2,
    borderColor: colors.surface,
  },
  outcomeBadgeDone: {
    backgroundColor: colors.additions,
  },
  outcomeBadgeFailed: {
    backgroundColor: colors.deletions,
  },
  outcomeBadgeStopped: {
    backgroundColor: colors.muted,
  },

  // Indented resolution cluster (62px text spine)
  resolutionCluster: {
    paddingLeft: 62,
    paddingRight: 16,
    paddingTop: 2,
    paddingBottom: 8,
    gap: 8,
  },
  detailPill: {
    maxHeight: 88,
    borderRadius: radii.row,
    backgroundColor: colors.fill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.stroke,
  },
  detailPillContent: {
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  detailPillInner: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 7,
  },
  detailCode: {
    flex: 1,
    color: colors.content,
    fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
    fontSize: 12.5,
    lineHeight: 17,
  },
  actionRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 10,
  },
  offlineHint: {
    flex: 1,
    color: colors.muted,
    fontSize: 12,
  },
  denyBtn: {
    minHeight: 32,
    paddingHorizontal: 6,
    paddingVertical: 4,
    justifyContent: "center",
  },
  denyLabel: {
    color: colors.muted,
    fontSize: 14,
  },
  rememberPill: {
    height: 32,
    paddingHorizontal: 12,
    borderRadius: radii.pill,
    backgroundColor: colors.fill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.stroke,
    alignItems: "center",
    justifyContent: "center",
  },
  rememberLabel: {
    color: colors.content,
    fontSize: 13,
    fontWeight: "600",
  },
  primaryPill: {
    height: 32,
    paddingHorizontal: 15,
    borderRadius: radii.pill,
    backgroundColor: colors.content,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryPillLabel: {
    color: colors.inverse,
    fontSize: 13.5,
    fontWeight: "700",
  },

  // Inline question triage
  questionPrompt: {
    color: colors.content,
    fontSize: 13.5,
    lineHeight: 19,
  },
  optionChipsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  optionChip: {
    maxWidth: "100%",
    minHeight: 30,
    paddingHorizontal: 11,
    paddingVertical: 5,
    borderRadius: radii.pill,
    backgroundColor: colors.fill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.stroke,
    justifyContent: "center",
  },
  optionChipLabel: {
    color: colors.content,
    fontSize: 12.5,
    fontWeight: "500",
  },
  optionPreviewChip: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: radii.pill,
    backgroundColor: colors.fill,
  },
  optionPreviewLabel: {
    color: colors.muted,
    fontSize: 12,
  },

  // Desktop / offline fallback bar
  fallbackBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    minHeight: 36,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: radii.row,
    backgroundColor: colors.fill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.stroke,
  },
  fallbackCopy: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  fallbackLabel: {
    flex: 1,
    color: colors.muted,
    fontSize: 12.5,
  },

  // Bare 15x15 stop square inside 44x44 hit target
  stopHit: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  stopSquare: {
    width: 15,
    height: 15,
    borderRadius: 3.5,
    backgroundColor: colors.content,
  },

  // Done row Close control
  closeRowHit: {
    minWidth: 44,
    height: 44,
    paddingHorizontal: 4,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  closeRowPill: {
    height: 28,
    paddingHorizontal: 10,
    borderRadius: radii.pill,
    backgroundColor: colors.fill,
    alignItems: "center",
    justifyContent: "center",
  },
  closeRowLabel: {
    color: colors.muted,
    fontSize: 12.5,
    fontWeight: "600",
  },

  // Past agents accordion
  pastSection: {
    marginTop: 4,
  },
  pastToggleRow: {
    marginLeft: 14,
    marginRight: 16,
    minHeight: 42,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.hairline ?? colors.stroke,
  },
  pastToggleLabel: {
    color: colors.muted,
    fontSize: 13.5,
    fontWeight: "500",
  },
  pastList: {
    paddingBottom: 4,
  },
  pastRow: {
    opacity: 0.72,
    paddingRight: 16,
  },

  // Empty orchestrator state
  emptyState: {
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
    paddingHorizontal: 24,
    paddingVertical: 36,
  },
  emptyText: {
    color: colors.muted,
    fontSize: 14,
    textAlign: "center",
    lineHeight: 20,
  },

  // Quiet driver footer
  panelFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.hairline ?? colors.stroke,
  },
  driverDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  driverLabel: {
    color: colors.muted,
    fontSize: 12,
  },
  driverOffline: {
    color: colors.caution,
  },

  disabled: {
    opacity: 0.4,
  },
  pressed: {
    opacity: 0.6,
  },
}));
