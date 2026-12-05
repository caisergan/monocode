import * as Haptics from "expo-haptics";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { useKeyboardState } from "react-native-keyboard-controller";
import Animated, {
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import Svg, { Circle } from "react-native-svg";
import { scheduleOnRN } from "react-native-worklets";

import { useConnection } from "@/features/connection/ConnectionProvider";
import {
  useShowRemainingUsage,
  useShowUsageBar,
} from "@/features/settings/usageBar";
import type { Harness } from "@/features/workspace/types";
import { Icon } from "@/ui/Icon";
import { LiquidView } from "@/ui/LiquidView";
import { OrbitalRing } from "@/ui/OrbitalRing";
import {
  contentAlpha,
  radii,
  TABULAR_NUMS,
  themedStyles,
  useColors,
  useScheme,
  withAlpha,
  type Palette,
  type Scheme,
} from "@/ui/theme";

import {
  reportsProviderUsage,
  useMultiProviderUsage,
  type AccountUsageMeter,
  type AccountUsageSnapshot,
  type ProviderUsageState,
} from "./useAccountUsage";
import { compactResetLabel, resolveMeterDisplay } from "./UsageDeck";

export type BlockedTelemetryItem = {
  id: string;
  name: string;
  kind?: "approval" | "question";
  sessionId?: string;
  leadId?: string;
};

export type TelemetryUsageSlide = {
  providerId: Harness;
  /** Short provider display name (e.g. "Codex", "Claude", "Antigravity"). */
  label: string;
  /** Displayed quota percentage (0..100), or null when unavailable. */
  percent: number | null;
  /** Optional raw used percentage (0..100) so settings changes can recompute remaining %. */
  usedPercent?: number;
  /** Semantic health tone. */
  tone: "ready" | "low" | "exhausted" | "checking" | "unknown";
  /** Compact reset label (e.g. "6d left", "4h left", "2h"). */
  resetLabel?: string | null;
  /** Whether `percent` reflects remaining or used quota. */
  mode?: "remaining" | "used";
};

export type FloatingTelemetryPillProps = {
  /** Project scope when loading usage internally via `useMultiProviderUsage`. */
  projectId?: string;
  /** Active workspace/session provider (`usage_follows_tab` default slot). */
  activeProvider?: Harness;
  /** Usage-capable providers to probe when `slides` prop is not passed directly. */
  providers?: readonly Harness[];
  /** Selected model per provider (for Pi/Hermes billing scope). */
  providerModels?: Partial<Record<Harness, string>>;
  /** Selected account ID per provider so multi-account usage resolves to the active account. */
  selectedAccounts?: Partial<Record<Harness, string>>;
  /** False on older hosts without mobile usage support (`catalog.accounts === undefined && catalog.usage !== true`). Defaults to true. */
  usageSupported?: boolean;
  /** Pre-resolved usage slides (skips internal RPC probing when provided). */
  slides?: readonly TelemetryUsageSlide[];
  /** Optional override for Remaining % vs Used % display; defaults to settings store. */
  showRemaining?: boolean;
  /** Optional override for showing usage bar; defaults to settings store. */
  showUsageBar?: boolean;
  /** Priority 1: Blocked sessions or child agents requiring user input (shown even if usage bar is off). */
  blockedItems?: readonly BlockedTelemetryItem[];
  onPressBlocked?: (item: BlockedTelemetryItem) => void;
  /** Priority 2: Active unblocked runs summary slide (swipeable alongside provider usage). */
  activeRunsCount?: number;
  showActiveRunSlide?: boolean;
  activeRunLabel?: string;
  onPressActiveRuns?: () => void;
  /** Priority 3: 1-tap portal into ModelPicker with UsageDeck pre-expanded on `providerId`. */
  onOpenUsageDeck?: (providerId: Harness) => void;
  /** Offline / Reconnecting host override. */
  offline?: boolean;
  hostName?: string;
  onPressOffline?: () => void;
  /** Additional tuck control (e.g. expanded composer). */
  hidden?: boolean;
  /** Coordinated with `ScenePagerHost` so horizontal pill swipes block parent page/drawer pans. */
  pagerBlocked?: SharedValue<boolean>;
  /** Reports whether the pill is currently visible so host layouts avoid reserving empty clearance. */
  onVisibleChange?: (visible: boolean) => void;
  style?: StyleProp<ViewStyle>;
};

const HARNESS_SHORT_LABELS: Partial<Record<Harness, string>> = {
  claude: "Claude",
  antigravity: "Antigravity",
  codex: "Codex",
  pi: "Pi",
  opencode: "OpenCode",
  cursor: "Cursor",
  grok: "Grok",
  omp: "OMP",
  fx: "FX",
  hermes: "Hermes",
  devin: "Devin",
};

const EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1);

const REDUCE_MOTION_OPT =
  ReduceMotion?.System !== undefined
    ? { reduceMotion: ReduceMotion.System }
    : {};

const TABULAR: Pick<TextStyle, "fontVariant"> = TABULAR_NUMS ?? {
  fontVariant: ["tabular-nums"],
};

const useSafeReducedMotion: () => boolean =
  typeof useReducedMotion === "function" ? useReducedMotion : () => false;

const useSafeKeyboardState: typeof useKeyboardState =
  typeof useKeyboardState === "function"
    ? useKeyboardState
    : ((() => false) as unknown as typeof useKeyboardState);

const useSafeShowUsageBar: () => readonly [boolean, (next: boolean) => void] =
  typeof useShowUsageBar === "function"
    ? useShowUsageBar
    : () => [true, () => {}] as const;

const useSafeShowRemainingUsage: () => readonly [
  boolean,
  (next: boolean) => void,
] =
  typeof useShowRemainingUsage === "function"
    ? useShowRemainingUsage
    : () => [false, () => {}] as const;

const safeContentAlpha = (scheme: Scheme, alpha: number): string =>
  typeof contentAlpha === "function"
    ? contentAlpha(scheme, alpha)
    : scheme === "dark"
      ? `rgba(235, 235, 235, ${alpha})`
      : `rgba(14, 16, 21, ${alpha})`;

/** Exponential momentum projection (worklet-safe) for horizontal pill swipes. */
export function projectVelocity(
  velocityPxPerSec: number,
  decelerationRate = 0.994,
) {
  "worklet";
  return ((velocityPxPerSec / 1000) * decelerationRate) / (1 - decelerationRate);
}

/** Soft boundary rubber-banding for horizontal pill swipes (worklet-safe). */
function rubberbandDrag(offset: number, limit = 44) {
  "worklet";
  const sign = offset < 0 ? -1 : 1;
  const abs = Math.abs(offset);
  return sign * ((abs * limit) / (abs + limit));
}

function shortHarnessLabel(id: Harness | undefined): string {
  if (!id) return "Agent";
  return HARNESS_SHORT_LABELS[id] ?? id;
}

function formatStripReset(resetLabel: string | null | undefined): string | null {
  if (!resetLabel) return null;
  const trimmed = resetLabel.trim();
  if (!trimmed) return null;
  if (/\bleft\b|\bdue\b/i.test(trimmed)) return trimmed;
  return `${trimmed} left`;
}

function signalColors(colors: Palette, scheme: Scheme) {
  return {
    green: colors.signalGreen ?? (scheme === "dark" ? "#18E642" : "#08A82F"),
    amber: colors.caution ?? (scheme === "dark" ? "#F5A524" : "#C27600"),
    crimson:
      colors.signalCrimson ??
      colors.deletions ??
      (scheme === "dark" ? "#FF5454" : "#D92638"),
  };
}

function ringToneColor(
  tone: TelemetryUsageSlide["tone"],
  colors: Palette,
  scheme: Scheme,
): string {
  const sig = signalColors(colors, scheme);
  if (tone === "exhausted") return sig.crimson;
  if (tone === "low") return sig.amber;
  if (tone === "ready") return sig.green;
  return colors.muted;
}

type CarouselSlide =
  | {
      kind: "activeRuns";
      key: "active-runs";
      count: number;
      label: string;
    }
  | {
      kind: "usage";
      key: string;
      slide: TelemetryUsageSlide;
    };

function fireStepHaptic() {
  void Haptics.selectionAsync();
}

function resolveSelectedSnapshot(
  state: ProviderUsageState | undefined,
  preferredId: string | undefined,
): AccountUsageSnapshot | undefined {
  if (!state) return undefined;
  return (
    (preferredId ? state.accounts[preferredId] : undefined) ??
    state.accounts.default ??
    Object.values(state.accounts)[0]
  );
}

function resolvePrimaryMeter(
  snapshot: AccountUsageSnapshot | undefined,
): AccountUsageMeter | undefined {
  if (!snapshot) return undefined;
  const primaryMeters = snapshot.meters.length
    ? snapshot.meters
    : (snapshot.groups?.[0]?.meters ?? []);
  return primaryMeters[0];
}

const EMPTY_PROVIDERS: readonly Harness[] = [];

/**
 * Layer 4 Detached Floating Multi-Provider Telemetry / Triage Pill.
 *
 * Centered 36pt Obsidian LiquidView glass capsule floating above the home
 * indicator on non-keyboard screens, auto-tucking smoothly when the keyboard rises.
 *
 * Strict 3-tier priority (plus offline override & graceful hide):
 * - Offline: amber-rimmed `Reconnecting to <hostName>...`
 * - Priority 1 (Amber Triage): blocked sessions/agents (`N Needs You · <name> · Review ↗`),
 *   shown even when the usage bar setting is disabled.
 * - Priority 2 (Active Run Summary): swipeable `N running · <provider> · Tap to inspect`
 *   slide alongside provider usage when `showActiveRunSlide` and `activeRunsCount > 0`.
 * - Priority 3 (Multi-Provider UsageStrip): swipeable live quota capsule following
 *   `activeProvider` (`usage_follows_tab`) with 1-tap portal into ModelPicker's UsageDeck.
 */
export function FloatingTelemetryPill({
  projectId,
  activeProvider,
  providers,
  providerModels,
  selectedAccounts,
  usageSupported = true,
  slides: externalSlides,
  showRemaining: showRemainingProp,
  showUsageBar: showUsageBarProp,
  blockedItems,
  onPressBlocked,
  activeRunsCount = 0,
  showActiveRunSlide = false,
  activeRunLabel,
  onPressActiveRuns,
  onOpenUsageDeck,
  offline = false,
  hostName,
  onPressOffline,
  hidden = false,
  pagerBlocked,
  onVisibleChange,
  style,
}: FloatingTelemetryPillProps) {
  const colors = useColors();
  const scheme = useScheme();
  const styles = useStyles();
  const reducedMotion = useSafeReducedMotion();
  const keyboardVisible = useSafeKeyboardState((state) =>
    Boolean(state?.isVisible),
  );
  const [storedShowUsageBar] = useSafeShowUsageBar();
  const [storedShowRemaining] = useSafeShowRemainingUsage();
  const connection = useConnection();

  const showUsageBar = showUsageBarProp ?? storedShowUsageBar;
  const showRemaining = showRemainingProp ?? storedShowRemaining;
  const machine = !!connection?.pairing?.desktop?.machine;

  const probeProviders = useMemo<readonly Harness[]>(() => {
    if (externalSlides !== undefined || !usageSupported) return EMPTY_PROVIDERS;
    const base = providers?.length
      ? providers
      : activeProvider && reportsProviderUsage(activeProvider)
        ? [activeProvider]
        : EMPTY_PROVIDERS;
    return base.filter((id) => reportsProviderUsage(id));
  }, [externalSlides, usageSupported, providers, activeProvider]);

  // Manual swipe selection persists until `activeProvider` or `projectId` changes (`usage_follows_tab`).
  const projectScope = projectId ?? "";
  const [swipedSelection, setSwipedSelection] = useState<{
    forProject: string;
    forProvider: Harness | undefined;
    slideKey: string;
  } | null>(null);

  // Defer secondary-provider usage RPCs until the user cycles/swipes the pill
  // (or only one usage-capable provider exists), resetting automatically if the
  // project changes so switching projects never fires a multi-provider mount burst.
  const [expandedProjectScope, setExpandedProjectScope] = useState<string | null>(
    null,
  );
  const expandedProviders =
    expandedProjectScope === projectScope || probeProviders.length <= 1;

  const activeSwipedSelection =
    swipedSelection &&
    swipedSelection.forProject === projectScope &&
    swipedSelection.forProvider === activeProvider
      ? swipedSelection
      : null;

  const swipedProvider =
    activeSwipedSelection &&
    activeSwipedSelection.slideKey.startsWith("usage:")
      ? (activeSwipedSelection.slideKey.slice("usage:".length) as Harness)
      : undefined;

  const usageActiveProvider =
    swipedProvider && probeProviders.includes(swipedProvider)
      ? swipedProvider
      : activeProvider && reportsProviderUsage(activeProvider) && probeProviders.includes(activeProvider)
        ? activeProvider
        : probeProviders[0];

  const usageEnabled =
    externalSlides === undefined &&
    usageSupported &&
    showUsageBar &&
    !offline &&
    probeProviders.length > 0;

  const multiUsage = useMultiProviderUsage(projectId, probeProviders, {
    enabled: usageEnabled,
    models: providerModels,
    showRemaining: machine && showRemaining,
    activeProvider: usageActiveProvider,
    deckOpen: expandedProviders,
  });

  const activeUsageState = usageActiveProvider
    ? multiUsage.byProvider[usageActiveProvider]
    : undefined;
  const activePrimaryMeter = resolvePrimaryMeter(
    resolveSelectedSnapshot(
      activeUsageState,
      usageActiveProvider ? selectedAccounts?.[usageActiveProvider] : undefined,
    ),
  );
  const primarySettledEmpty = Boolean(
    activeUsageState &&
      !activeUsageState.refreshing &&
      (!activePrimaryMeter || activeUsageState.error != null),
  );

  const resolvedUsageSlides = useMemo<TelemetryUsageSlide[]>(() => {
    if (!showUsageBar) return [];
    if (externalSlides !== undefined) {
      return externalSlides.map((item) => {
        if (
          showRemaining &&
          item.usedPercent !== undefined &&
          item.mode !== "remaining"
        ) {
          const remaining = Math.max(
            0,
            Math.min(100, Math.round(100 - item.usedPercent)),
          );
          return { ...item, percent: remaining, mode: "remaining" as const };
        }
        return item;
      });
    }
    const built: TelemetryUsageSlide[] = [];
    const pending: TelemetryUsageSlide[] = [];
    let hasResolvedSlide = false;
    for (const providerId of probeProviders) {
      const state = multiUsage.byProvider[providerId];
      if (!state) continue;
      const snapshot = resolveSelectedSnapshot(
        state,
        selectedAccounts?.[providerId],
      );
      if (!snapshot) {
        // Keep deferred secondary providers selectable in the carousel before
        // their lazy RPC runs (and while loading after the user cycles to them),
        // dropping any provider that settles without a snapshot or errors out.
        if (
          ((!expandedProviders && providerId !== usageActiveProvider) ||
            state.refreshing) &&
          !state.error
        ) {
          pending.push({
            providerId,
            label: shortHarnessLabel(providerId),
            percent: null,
            tone: "checking",
            resetLabel: null,
          });
        }
        continue;
      }
      const primaryMeter = resolvePrimaryMeter(snapshot);
      if (!primaryMeter) continue;
      const display = resolveMeterDisplay(primaryMeter, showRemaining);
      const tone = snapshot.status.tone ?? display.tone;
      hasResolvedSlide = true;
      built.push({
        providerId,
        label: shortHarnessLabel(providerId),
        percent: display.percent,
        usedPercent: primaryMeter.usedPercent,
        tone,
        resetLabel: compactResetLabel(primaryMeter.reset),
        mode: display.mode,
      });
    }
    if (!hasResolvedSlide) return [];
    if (pending.length === 0) return built;
    const byId = new Map<Harness, TelemetryUsageSlide>();
    for (const item of built) byId.set(item.providerId, item);
    for (const item of pending) byId.set(item.providerId, item);
    return probeProviders
      .map((id) => byId.get(id))
      .filter((item): item is TelemetryUsageSlide => item !== undefined);
  }, [
    showUsageBar,
    externalSlides,
    probeProviders,
    multiUsage.byProvider,
    selectedAccounts,
    showRemaining,
    expandedProviders,
    usageActiveProvider,
  ]);

  // If the primary provider settles without a usable meter (empty accounts, no
  // meters, or RPC error) and no cached slide is visible, automatically expand
  // to probe secondary providers so valid secondary usage is never hidden.
  if (
    usageEnabled &&
    probeProviders.length > 1 &&
    !expandedProviders &&
    primarySettledEmpty &&
    resolvedUsageSlides.length === 0
  ) {
    setExpandedProjectScope(projectScope);
  }

  const carouselSlides = useMemo<CarouselSlide[]>(() => {
    const list: CarouselSlide[] = [];
    if (showActiveRunSlide && activeRunsCount > 0) {
      list.push({
        kind: "activeRuns",
        key: "active-runs",
        count: activeRunsCount,
        label: activeRunLabel || shortHarnessLabel(activeProvider),
      });
    }
    for (const slide of resolvedUsageSlides) {
      list.push({
        kind: "usage",
        key: `usage:${slide.providerId}`,
        slide,
      });
    }
    return list;
  }, [
    showActiveRunSlide,
    activeRunsCount,
    activeRunLabel,
    activeProvider,
    resolvedUsageSlides,
  ]);

  const activeSlideIndex = useMemo(() => {
    if (carouselSlides.length === 0) return 0;
    if (activeSwipedSelection) {
      const matched = carouselSlides.findIndex(
        (item) => item.key === activeSwipedSelection.slideKey,
      );
      if (matched >= 0) return matched;
    }
    if (showActiveRunSlide && activeRunsCount > 0) {
      const runIdx = carouselSlides.findIndex(
        (item) => item.kind === "activeRuns",
      );
      if (runIdx >= 0) return runIdx;
    }
    if (activeProvider) {
      const followIdx = carouselSlides.findIndex(
        (item) =>
          item.kind === "usage" && item.slide.providerId === activeProvider,
      );
      if (followIdx >= 0) return followIdx;
    }
    return 0;
  }, [
    carouselSlides,
    activeSwipedSelection,
    activeProvider,
    showActiveRunSlide,
    activeRunsCount,
  ]);

  const activeSlide = carouselSlides[activeSlideIndex];
  const carouselCount = carouselSlides.length;

  // Report dynamic pill visibility so host layouts (e.g. SessionScreen) never
  // reserve empty bottom clearance when the pill is hidden or returns null.
  const hasBlocked = Boolean(blockedItems?.length);
  const isVisible =
    !hidden && (offline || hasBlocked || carouselSlides.length > 0);
  const onVisibleChangeRef = useRef(onVisibleChange);

  useEffect(() => {
    onVisibleChangeRef.current = onVisibleChange;
  }, [onVisibleChange]);

  useEffect(() => {
    onVisibleChangeRef.current?.(isVisible);
  }, [isVisible]);

  useEffect(() => {
    return () => {
      onVisibleChangeRef.current?.(false);
    };
  }, []);

  // Keyboard & explicit hide tuck animation (UI thread).
  const isTucked = keyboardVisible || hidden;
  const tuckProgress = useSharedValue(isTucked ? 1 : 0);

  useEffect(() => {
    if (reducedMotion) {
      tuckProgress.set(withTiming(isTucked ? 1 : 0, { duration: 120 }));
    } else {
      tuckProgress.set(
        withTiming(isTucked ? 1 : 0, {
          duration: 200,
          easing: EASE_OUT,
          ...REDUCE_MOTION_OPT,
        }),
      );
    }
  }, [isTucked, reducedMotion, tuckProgress]);

  const tuckAnimStyle = useAnimatedStyle(() => {
    const t = tuckProgress.get();
    if (reducedMotion) {
      return { opacity: 1 - t };
    }
    return {
      opacity: 1 - t,
      transform: [{ translateY: t * 20 }],
    };
  });

  // Horizontal swipe gesture isolation with 1:1 drag feedback & velocity projection.
  const dragOffsetX = useSharedValue(0);
  const carouselCountSV = useSharedValue(carouselCount);

  useEffect(() => {
    carouselCountSV.set(carouselCount);
  }, [carouselCount, carouselCountSV]);

  useEffect(() => {
    if (carouselCount <= 1) {
      pagerBlocked?.set(false);
    }
  }, [carouselCount, pagerBlocked]);

  useEffect(() => {
    return () => {
      pagerBlocked?.set(false);
    };
  }, [pagerBlocked]);

  const stepSlide = useCallback(
    (delta: number) => {
      if (carouselSlides.length <= 1) return;
      const nextIndex =
        (activeSlideIndex + delta + carouselSlides.length) %
        carouselSlides.length;
      const target = carouselSlides[nextIndex];
      if (!target) return;
      if (probeProviders.length > 1) {
        setExpandedProjectScope(projectScope);
      }
      setSwipedSelection({
        forProject: projectScope,
        forProvider: activeProvider,
        slideKey: target.key,
      });
    },
    [
      carouselSlides,
      activeSlideIndex,
      activeProvider,
      probeProviders.length,
      projectScope,
    ],
  );

  const swipePan = useMemo(
    () =>
      Gesture.Pan()
        .enabled(carouselCount > 1)
        .activeOffsetX([-4, 4])
        .failOffsetY([-12, 12])
        .onTouchesDown(() => {
          if (carouselCountSV.get() > 1 && pagerBlocked) {
            pagerBlocked.set(true);
          }
        })
        .onStart(() => {
          dragOffsetX.set(0);
        })
        .onUpdate((event) => {
          dragOffsetX.set(rubberbandDrag(event.translationX, 42));
        })
        .onEnd((event) => {
          const total = carouselCountSV.get();
          const projected =
            event.translationX + projectVelocity(event.velocityX, 0.994) * 0.25;
          if (total > 1 && Math.abs(projected) >= 28) {
            const delta = projected < 0 ? 1 : -1;
            scheduleOnRN(fireStepHaptic);
            scheduleOnRN(stepSlide, delta);
          }
          dragOffsetX.set(
            withSpring(0, {
              duration: 240,
              dampingRatio: 0.96,
              ...REDUCE_MOTION_OPT,
            }),
          );
        })
        .onFinalize((_event, success) => {
          if (pagerBlocked) {
            pagerBlocked.set(false);
          }
          if (!success && dragOffsetX.get() !== 0) {
            dragOffsetX.set(
              withSpring(0, {
                duration: 220,
                dampingRatio: 1.0,
                ...REDUCE_MOTION_OPT,
              }),
            );
          }
        }),
    [carouselCount, carouselCountSV, dragOffsetX, pagerBlocked, stepSlide],
  );

  const dragContentStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: dragOffsetX.get() }],
  }));

  const sig = signalColors(colors, scheme);
  const firstBlocked = blockedItems?.[0];

  // Graceful hide when no offline banner, no blocked triage, and no active/usage slides exist.
  if (!offline && !firstBlocked && carouselSlides.length === 0) {
    return null;
  }

  const amberBorder =
    scheme === "dark"
      ? "rgba(245, 165, 36, 0.45)"
      : withAlpha(sig.amber, 0.45);
  const amberTint =
    scheme === "dark"
      ? "rgba(24, 18, 10, 0.86)"
      : "rgba(255, 250, 240, 0.92)";

  // Offline / Reconnecting state
  if (offline) {
    const label = `Reconnecting to ${hostName?.trim() || "host"}...`;
    return (
      <Animated.View
        pointerEvents={isTucked ? "none" : "box-none"}
        accessibilityElementsHidden={isTucked}
        importantForAccessibility={isTucked ? "no-hide-descendants" : "auto"}
        style={[styles.wrap, tuckAnimStyle, style]}
      >
        <LiquidView
          borderRadius={radii?.pill ?? 999}
          tintColor={amberTint}
          onPress={
            onPressOffline
              ? () => {
                  onPressOffline();
                }
              : undefined
          }
          accessibilityLabel={label}
          innerStyle={[
            styles.capsule,
            styles.capsuleAlert,
            { borderColor: amberBorder },
          ]}
        >
          <OrbitalRing size={16} strokeWidth={1.6} tone="caution" />
          <Text
            style={[styles.alertText, { color: sig.amber }]}
            numberOfLines={1}
            maxFontSizeMultiplier={1.35}
          >
            {label}
          </Text>
        </LiquidView>
      </Animated.View>
    );
  }

  // Priority 1: Amber Triage (shown even if showUsageBar is false)
  if (firstBlocked) {
    const blockedCount = blockedItems?.length ?? 1;
    const triageLabel = `${blockedCount} Needs You · ${firstBlocked.name} · Review ↗`;
    return (
      <Animated.View
        pointerEvents={isTucked ? "none" : "box-none"}
        accessibilityElementsHidden={isTucked}
        importantForAccessibility={isTucked ? "no-hide-descendants" : "auto"}
        style={[styles.wrap, tuckAnimStyle, style]}
      >
        <LiquidView
          borderRadius={radii?.pill ?? 999}
          tintColor={amberTint}
          haptics={false}
          onPress={() => {
            void Haptics.notificationAsync(
              Haptics.NotificationFeedbackType.Warning,
            );
            onPressBlocked?.(firstBlocked);
          }}
          accessibilityLabel={triageLabel}
          innerStyle={[
            styles.capsule,
            styles.capsuleAlert,
            { borderColor: amberBorder },
          ]}
        >
          <OrbitalRing size={16} strokeWidth={1.6} tone="caution" />
          <Text
            style={[styles.alertText, TABULAR, { color: sig.amber }]}
            numberOfLines={1}
            maxFontSizeMultiplier={1.35}
          >
            {triageLabel}
          </Text>
        </LiquidView>
      </Animated.View>
    );
  }

  // Priority 2 (Active Run Summary) & Priority 3 (Multi-Provider UsageStrip)
  if (!activeSlide) return null;

  const isLowUsage =
    activeSlide.kind === "usage" && activeSlide.slide.tone === "low";
  const isExhaustedUsage =
    activeSlide.kind === "usage" && activeSlide.slide.tone === "exhausted";

  const capsuleBorder = isExhaustedUsage
    ? withAlpha(sig.crimson, 0.45)
    : isLowUsage
      ? amberBorder
      : safeContentAlpha(scheme, 0.13);

  const primaryPress = () => {
    void Haptics.selectionAsync();
    if (activeSlide.kind === "activeRuns") {
      onPressActiveRuns?.();
    } else {
      onOpenUsageDeck?.(activeSlide.slide.providerId);
    }
  };

  const resetFormatted =
    activeSlide.kind === "usage"
      ? formatStripReset(activeSlide.slide.resetLabel)
      : null;

  const mainA11yLabel =
    activeSlide.kind === "activeRuns"
      ? `${activeSlide.count} running · ${activeSlide.label} · Tap to inspect`
      : [
          activeSlide.slide.label,
          activeSlide.slide.percent !== null
            ? `${activeSlide.slide.percent}%`
            : null,
          resetFormatted,
        ]
          .filter(Boolean)
          .join(" · ");

  return (
    <Animated.View
      pointerEvents={isTucked ? "none" : "box-none"}
      accessibilityElementsHidden={isTucked}
      importantForAccessibility={isTucked ? "no-hide-descendants" : "auto"}
      style={[styles.wrap, tuckAnimStyle, style]}
    >
      <GestureDetector gesture={swipePan}>
        <View
          onStartShouldSetResponder={() => true}
          style={styles.gestureHost}
        >
          <LiquidView
            borderRadius={radii?.pill ?? 999}
            innerStyle={[
              styles.capsule,
              carouselCount > 1 && styles.capsuleWithCycle,
              { borderColor: capsuleBorder },
            ]}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={mainA11yLabel}
              hitSlop={{ top: 6, bottom: 6, left: 6, right: 4 }}
              onPress={primaryPress}
              style={({ pressed }) => [
                styles.mainTrigger,
                carouselCount === 1 && styles.mainTriggerSolo,
                pressed && styles.pressed,
              ]}
            >
              <Animated.View style={[styles.slideContent, dragContentStyle]}>
                {activeSlide.kind === "activeRuns" ? (
                  <>
                    <OrbitalRing size={16} strokeWidth={1.6} tone="working" />
                    <Text
                      style={[styles.primaryText, TABULAR]}
                      numberOfLines={1}
                      maxFontSizeMultiplier={1.35}
                    >
                      {`${activeSlide.count} running · ${activeSlide.label} · Tap to inspect`}
                    </Text>
                  </>
                ) : (
                  <>
                    <QuotaRing
                      percent={activeSlide.slide.percent}
                      tone={activeSlide.slide.tone}
                    />
                    <Text
                      style={styles.providerName}
                      numberOfLines={1}
                      maxFontSizeMultiplier={1.35}
                    >
                      {activeSlide.slide.label}
                    </Text>
                    {activeSlide.slide.percent !== null ? (
                      <Text
                        style={[
                          styles.pctText,
                          TABULAR,
                          isLowUsage && { color: sig.amber },
                          isExhaustedUsage && { color: sig.crimson },
                        ]}
                        numberOfLines={1}
                        maxFontSizeMultiplier={1.35}
                      >
                        {activeSlide.slide.percent}%
                      </Text>
                    ) : null}
                    {resetFormatted ? (
                      <Text
                        style={[styles.resetText, TABULAR]}
                        numberOfLines={1}
                        maxFontSizeMultiplier={1.35}
                      >
                        {`· ${resetFormatted}`}
                      </Text>
                    ) : null}
                  </>
                )}
              </Animated.View>
              <Text
                style={styles.portalArrow}
                maxFontSizeMultiplier={1.35}
                accessible={false}
              >
                ↗
              </Text>
            </Pressable>

            {carouselCount > 1 ? (
              <>
                <View
                  style={[
                    styles.divider,
                    { backgroundColor: safeContentAlpha(scheme, 0.12) },
                  ]}
                />
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Next telemetry provider"
                  hitSlop={{ top: 8, bottom: 8, left: 4, right: 8 }}
                  onPress={() => {
                    fireStepHaptic();
                    stepSlide(1);
                  }}
                  style={({ pressed }) => [
                    styles.cycleBtn,
                    pressed && styles.pressed,
                  ]}
                >
                  <View style={styles.dots}>
                    {carouselSlides.map((item, idx) => {
                      const active = idx === activeSlideIndex;
                      const dotTone =
                        item.kind === "activeRuns"
                          ? sig.green
                          : ringToneColor(item.slide.tone, colors, scheme);
                      return (
                        <View
                          key={item.key}
                          style={[
                            styles.dot,
                            {
                              backgroundColor: active
                                ? item.kind === "usage" &&
                                  (item.slide.tone === "low" ||
                                    item.slide.tone === "exhausted")
                                  ? dotTone
                                  : (colors.inkStrong ?? colors.content)
                                : safeContentAlpha(scheme, 0.24),
                            },
                            active && styles.dotActive,
                          ]}
                        />
                      );
                    })}
                  </View>
                  <Icon name="chevronRight" size={12} color={colors.muted} />
                </Pressable>
              </>
            ) : null}
          </LiquidView>
        </View>
      </GestureDetector>
    </Animated.View>
  );
}

function QuotaRing({
  percent,
  tone,
}: {
  percent: number | null;
  tone: TelemetryUsageSlide["tone"];
}) {
  const colors = useColors();
  const scheme = useScheme();
  const r = 6.2;
  const circumference = 2 * Math.PI * r;
  const clamped = Math.max(0, Math.min(100, percent ?? 0));
  const dashOffset = circumference * (1 - clamped / 100);
  const stroke = ringToneColor(tone, colors, scheme);

  return (
    <View style={stylesRing.wrap}>
      <Svg width={16} height={16} viewBox="0 0 16 16">
        <Circle
          cx={8}
          cy={8}
          r={r}
          fill="none"
          stroke={safeContentAlpha(scheme, 0.16)}
          strokeWidth={2}
        />
        {percent !== null ? (
          <Circle
            cx={8}
            cy={8}
            r={r}
            fill="none"
            stroke={stroke}
            strokeWidth={2}
            strokeLinecap="round"
            strokeDasharray={`${circumference}`}
            strokeDashoffset={dashOffset}
            rotation={-90}
            origin="8, 8"
          />
        ) : null}
      </Svg>
    </View>
  );
}

const stylesRing = StyleSheet.create({
  wrap: {
    width: 16,
    height: 16,
    alignItems: "center",
    justifyContent: "center",
  },
});

const useStyles = themedStyles((colors) => ({
  wrap: {
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 14,
  },
  gestureHost: {
    maxWidth: "100%",
  },
  capsule: {
    height: 36,
    paddingLeft: 12,
    paddingRight: 11,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    maxWidth: "100%",
  },
  capsuleWithCycle: {
    paddingRight: 6,
    gap: 0,
  },
  capsuleAlert: {
    borderWidth: 1,
    paddingHorizontal: 12,
    gap: 8,
  },
  mainTrigger: {
    height: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
    paddingRight: 8,
  },
  mainTriggerSolo: {
    paddingRight: 0,
  },
  slideContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
  },
  providerName: {
    color: colors.muted,
    fontSize: 12.5,
    fontWeight: "500",
    flexShrink: 1,
  },
  pctText: {
    color: colors.inkStrong ?? colors.content,
    fontSize: 12.5,
    fontWeight: "700",
  },
  resetText: {
    color: colors.muted,
    fontSize: 11.5,
    fontWeight: "500",
  },
  primaryText: {
    color: colors.inkStrong ?? colors.content,
    fontSize: 12.5,
    fontWeight: "600",
    flexShrink: 1,
  },
  alertText: {
    fontSize: 12.5,
    fontWeight: "600",
    flexShrink: 1,
  },
  divider: {
    width: StyleSheet.hairlineWidth,
    height: 14,
  },
  cycleBtn: {
    height: 28,
    paddingLeft: 8,
    paddingRight: 6,
    borderRadius: 999,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  dots: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3.5,
  },
  dot: {
    width: 4,
    height: 4,
    borderRadius: 2,
  },
  dotActive: {
    transform: [{ scale: 1.2 }],
  },
  portalArrow: {
    color: colors.muted,
    fontSize: 11.5,
    fontWeight: "600",
  },
  pressed: {
    opacity: 0.72,
  },
}));
