import * as Haptics from "expo-haptics";
import { LinearGradient } from "expo-linear-gradient";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
  type TextStyle,
} from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  Easing,
  ReduceMotion,
  interpolate,
  useAnimatedReaction,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withSpring,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import Svg, { Circle } from "react-native-svg";
import { scheduleOnRN } from "react-native-worklets";

import { ProviderLogo } from "@/features/sessions/ProviderLogo";
import { useShowRemainingUsage } from "@/features/settings/usageBar";
import type { Harness } from "@/features/workspace/types";
import { Icon } from "@/ui/Icon";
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

import type { ModelAccount } from "./types";
import type {
  AccountUsageMeter,
  AccountUsageSnapshot,
  ProviderUsageState,
} from "./useAccountUsage";

export type UsageProviderSlide = {
  id: Harness;
  label: string;
  shortLabel: string;
  accounts: ModelAccount[];
  selectedAccountId: string;
  usage: ProviderUsageState;
};

export type UsageSummary = {
  providerId: Harness;
  /** Short pill label shown visually inside the compact header capsule. */
  label: string;
  /** Full account (or provider) label used for accessibility announcements. */
  accountLabel: string;
  percent: number | null;
  /** Whether `percent` reflects remaining or used quota. */
  mode?: "remaining" | "used";
  /** Compact reset countdown string when reported (e.g. "2h", "6d"). */
  resetLabel?: string | null;
  tone: "ready" | "low" | "exhausted" | "checking" | "unknown";
};

const EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1);
const TAB_PAD_INACTIVE = 10;
const TAB_PAD_ACTIVE = 13;
const TAB_LABEL_GAP = 6;
const TAB_LABEL_MAX = 96;

const REDUCE_MOTION_OPT =
  ReduceMotion?.System !== undefined
    ? { reduceMotion: ReduceMotion.System }
    : {};

const TABULAR: Pick<TextStyle, "fontVariant"> = TABULAR_NUMS ?? {
  fontVariant: ["tabular-nums"],
};

const DEFAULT_SILVER_PLATE: readonly [string, string, string, string, string] = [
  "#F7F8FA",
  "#D9DDE3",
  "#B8BFC9",
  "#E5E8EE",
  "#C4CBD5",
];

const useSafeReducedMotion: () => boolean =
  typeof useReducedMotion === "function" ? useReducedMotion : () => false;

const safeCancelAnimation: typeof cancelAnimation =
  typeof cancelAnimation === "function" ? cancelAnimation : () => {};

const safeContentAlpha = (scheme: Scheme, alpha: number): string =>
  typeof contentAlpha === "function"
    ? contentAlpha(scheme, alpha)
    : scheme === "dark"
      ? `rgba(235, 235, 235, ${alpha})`
      : `rgba(14, 16, 21, ${alpha})`;

const useSafeShowRemainingUsage: () => readonly [
  boolean,
  (next: boolean) => void,
] =
  typeof useShowRemainingUsage === "function"
    ? useShowRemainingUsage
    : () => [false, () => {}] as const;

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

function colorForTone(
  tone: UsageSummary["tone"],
  colors: Palette,
  scheme: Scheme,
): string {
  const sig = signalColors(colors, scheme);
  if (tone === "exhausted") return sig.crimson;
  if (tone === "low") return sig.amber;
  if (tone === "ready") return sig.green;
  return colors.muted;
}

function fireDetentHaptic() {
  void Haptics.selectionAsync();
}

function fireSnapHaptic() {
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
}

/** Apple WWDC exponential momentum projection (worklet-safe). */
function project(velocityPxPerSec: number, decelerationRate = 0.994) {
  "worklet";
  return ((velocityPxPerSec / 1000) * decelerationRate) / (1 - decelerationRate);
}

/** Progressive soft-boundary resistance (worklet-safe). */
function rubberband(overshoot: number, dimension: number, constant = 0.48) {
  "worklet";
  if (dimension <= 0 || overshoot === 0) return 0;
  return (overshoot * dimension * constant) / (dimension + constant * Math.abs(overshoot));
}

function activeness(progress: number, index: number) {
  "worklet";
  return Math.max(0, 1 - Math.abs(progress - index));
}

/**
 * Smoothly interpolates deck viewport height across measured slides, scanning
 * outward to the nearest measured neighbors when jumping over unmounted slides.
 */
export function interpolateMeasuredHeight(
  heights: readonly (number | undefined)[],
  progressValue: number,
  total: number,
): number | null {
  "worklet";
  if (!heights.length) return null;
  const maxIdx = Math.max(0, total - 1);
  const clamped = Math.max(0, Math.min(maxIdx, progressValue));
  const lo = Math.floor(clamped);
  const hi = Math.min(maxIdx, lo + 1);

  let leftIdx = -1;
  for (let i = lo; i >= 0; i -= 1) {
    const val = heights[i];
    if (val !== undefined && val > 20) {
      leftIdx = i;
      break;
    }
  }

  let rightIdx = -1;
  for (let i = hi; i <= maxIdx; i += 1) {
    const val = heights[i];
    if (val !== undefined && val > 20) {
      rightIdx = i;
      break;
    }
  }

  if (leftIdx === -1 && rightIdx === -1) return null;
  if (leftIdx === -1) return heights[rightIdx] ?? null;
  if (rightIdx === -1) return heights[leftIdx] ?? null;

  const hLeft = heights[leftIdx]!;
  const hRight = heights[rightIdx]!;
  if (leftIdx === rightIdx) return hLeft;

  const t = (clamped - leftIdx) / (rightIdx - leftIdx);
  const h = hLeft * (1 - t) + hRight * t;
  return h > 20 ? h : null;
}

/**
 * Rates usage when a snapshot carries no explicit status tone, matching
 * `resolveMeterDisplay` (`<=20%` left = low, `<=10%` left = exhausted).
 */
function toneFromMeters(
  meters: readonly AccountUsageMeter[],
): UsageSummary["tone"] | null {
  if (meters.length === 0) return null;
  const used = Math.max(...meters.map((meter) => meter.usedPercent));
  return used >= 90 ? "exhausted" : used >= 80 ? "low" : "ready";
}

/** Resolves a meter's displayed percentage, label, and semantic health tone. */
export function resolveMeterDisplay(
  meter: AccountUsageMeter,
  preferRemaining: boolean,
): {
  percent: number;
  label: string;
  mode: "remaining" | "used";
  tone: "ready" | "low" | "exhausted";
} {
  const used = Math.max(0, Math.min(100, meter.usedPercent));
  const tone: "ready" | "low" | "exhausted" =
    used >= 90 ? "exhausted" : used >= 80 ? "low" : "ready";
  const labelIsRemaining = /\bleft\b|\bremaining\b/i.test(meter.label);
  if (preferRemaining) {
    const remaining = Math.max(0, Math.min(100, Math.round(100 - used)));
    return {
      percent: labelIsRemaining ? Math.round(meter.percent) : remaining,
      label: labelIsRemaining ? meter.label : `${remaining}% left`,
      mode: "remaining",
      tone,
    };
  }
  return {
    percent: Math.round(meter.percent),
    label: meter.label,
    mode: labelIsRemaining ? "remaining" : "used",
    tone,
  };
}

/** Compact reset label extracted from `meter.reset` (e.g. "Resets in 2h" -> "2h"). */
export function compactResetLabel(reset: string | undefined): string | null {
  if (!reset) return null;
  if (/^Resets in /i.test(reset)) {
    const cleaned = reset.replace(/^Resets in /i, "").trim();
    return cleaned || null;
  }
  if (/^reset due/i.test(reset)) return "reset due";
  return null;
}

/** Formats `updatedAt` into `HH:MM` when it carries a real epoch timestamp. */
function formatStaleClock(updatedAt: number | undefined): string | null {
  if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt)) return null;
  // Ignore small mock placeholders (e.g. `updatedAt: 1`).
  if (updatedAt < 1_000_000_000) return null;
  const ms = updatedAt < 10_000_000_000 ? updatedAt * 1000 : updatedAt;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

type OptionalTierMeta = {
  plan?: string | null;
  tier?: string | null;
  planLabel?: string | null;
};

const TIER_LABEL_PATTERN =
  /\b(Max(?:\s+\d+x)?|Pro(?:\s+\d+x)?|Plus|Team|Enterprise|Ultra|Free)\b/i;

/**
 * Extracts a compact plan/tier badge label (e.g. "Pro 5x", "Max 20x", "Team", "Plus")
 * from optional account/snapshot metadata or an account label when present.
 */
export function resolveAccountTierBadge(
  account?: ModelAccount,
  snapshot?: AccountUsageSnapshot,
): string | null {
  const accMeta = account as (ModelAccount & OptionalTierMeta) | undefined;
  const snapMeta = snapshot as (AccountUsageSnapshot & OptionalTierMeta) | undefined;
  for (const candidate of [
    accMeta?.planLabel,
    accMeta?.plan,
    accMeta?.tier,
    snapMeta?.planLabel,
    snapMeta?.plan,
    snapMeta?.tier,
  ]) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  if (account?.label) {
    const match = account.label.match(TIER_LABEL_PATTERN);
    if (match?.[1]) {
      const raw = match[1].trim();
      return raw.charAt(0).toUpperCase() + raw.slice(1);
    }
  }
  return null;
}

/** Summarizes a provider's live usage for the compact header radial-ring pill and status dots. */
export function summarizeProviderUsage(
  slide: UsageProviderSlide,
  options?: { showRemaining?: boolean },
): UsageSummary {
  const activeAccount =
    slide.accounts.find((account) => account.id === slide.selectedAccountId) ??
    slide.accounts[0];
  const snapshot =
    (activeAccount ? slide.usage.accounts[activeAccount.id] : undefined) ??
    slide.usage.accounts.default ??
    Object.values(slide.usage.accounts)[0];

  // The provider's own limits: its windows, or for Antigravity the Gemini
  // group's. Other model groups have limits of their own and don't colour it.
  const primaryMeters = snapshot?.meters.length
    ? snapshot.meters
    : (snapshot?.groups?.[0]?.meters ?? []);
  const primaryMeter = primaryMeters[0];
  const tone: UsageSummary["tone"] =
    snapshot?.status.tone ??
    toneFromMeters(primaryMeters) ??
    (slide.usage.refreshing ? "checking" : "unknown");

  const label = activeAccount
    ? activeAccount.label.split(/\s+/)[0] || slide.shortLabel
    : slide.shortLabel;

  const display = primaryMeter
    ? resolveMeterDisplay(primaryMeter, options?.showRemaining === true)
    : null;

  return {
    providerId: slide.id,
    label,
    accountLabel: activeAccount?.label ?? slide.label,
    percent: display ? display.percent : null,
    mode: display?.mode,
    resetLabel: compactResetLabel(primaryMeter?.reset),
    tone,
  };
}

/** Compact header radial-ring quota button that toggles the multi-provider Usage Deck. */
export const UsageHeaderPill = memo(function UsageHeaderPill({
  summary,
  open,
  onPress,
}: {
  summary: UsageSummary;
  open: boolean;
  onPress: () => void;
}) {
  const colors = useColors();
  const scheme = useScheme();
  const styles = useStyles();
  const reducedMotion = useSafeReducedMotion();

  const pressScale = useSharedValue(1);
  const chevronDeg = useSharedValue(open ? 180 : 0);

  useEffect(() => {
    chevronDeg.set(
      reducedMotion
        ? open
          ? 180
          : 0
        : withTiming(open ? 180 : 0, {
            duration: 200,
            easing: EASE_OUT,
            ...REDUCE_MOTION_OPT,
          }),
    );
  }, [open, reducedMotion, chevronDeg]);

  const pillAnim = useAnimatedStyle(() => ({
    transform: [{ scale: pressScale.get() }],
  }));
  const chevronAnim = useAnimatedStyle(() => ({
    transform: [{ rotate: `${chevronDeg.get()}deg` }],
  }));

  const pct = summary.percent ?? 0;
  const r = 6.2;
  const circumference = 2 * Math.PI * r;
  const dashOffset = circumference * (1 - Math.max(0, Math.min(100, pct)) / 100);
  const sig = signalColors(colors, scheme);
  const ringColor = colorForTone(summary.tone, colors, scheme);
  const pctColor =
    summary.tone === "exhausted"
      ? sig.crimson
      : summary.tone === "low"
        ? sig.amber
        : summary.tone === "ready"
          ? colors.inkStrong ?? colors.content
          : colors.muted;
  const hintUnit = summary.mode === "remaining" ? "remaining" : "used";

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Account: ${summary.accountLabel}`}
      accessibilityHint={
        summary.percent !== null
          ? `${summary.percent}% ${hintUnit}. Opens usage and accounts across providers`
          : "Opens usage and accounts across providers"
      }
      accessibilityState={{ expanded: open }}
      hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
      onPressIn={() => {
        pressScale.set(
          withTiming(0.97, {
            duration: 100,
            easing: EASE_OUT,
            ...REDUCE_MOTION_OPT,
          }),
        );
      }}
      onPressOut={() => {
        pressScale.set(
          withTiming(1, {
            duration: 140,
            easing: EASE_OUT,
            ...REDUCE_MOTION_OPT,
          }),
        );
      }}
      onPress={() => {
        void Haptics.selectionAsync();
        onPress();
      }}
    >
      <Animated.View
        style={[
          styles.headerPill,
          {
            backgroundColor: safeContentAlpha(scheme, open ? 0.1 : 0.06),
            borderColor: safeContentAlpha(scheme, open ? 0.18 : 0.1),
          },
          summary.tone === "low" && {
            borderColor: withAlpha(sig.amber, 0.36),
            backgroundColor: withAlpha(sig.amber, 0.12),
          },
          summary.tone === "exhausted" && {
            borderColor: withAlpha(sig.crimson, 0.4),
            backgroundColor: withAlpha(sig.crimson, 0.12),
          },
          pillAnim,
        ]}
      >
        <View style={styles.ringWrap}>
          <Svg width={16} height={16} viewBox="0 0 16 16">
            <Circle
              cx={8}
              cy={8}
              r={r}
              fill="none"
              stroke={safeContentAlpha(scheme, 0.16)}
              strokeWidth={2.2}
            />
            {summary.percent !== null ? (
              <Circle
                cx={8}
                cy={8}
                r={r}
                fill="none"
                stroke={ringColor}
                strokeWidth={2.2}
                strokeLinecap="round"
                strokeDasharray={`${circumference}`}
                strokeDashoffset={dashOffset}
                rotation={-90}
                origin="8, 8"
              />
            ) : null}
          </Svg>
        </View>
        <Text style={styles.headerPillLabel} numberOfLines={1}>
          {summary.label}
        </Text>
        {summary.percent !== null ? (
          <Text
            style={[
              styles.headerPillPct,
              TABULAR,
              { color: pctColor },
              (summary.tone === "low" || summary.tone === "exhausted") &&
                styles.headerPillPctAlert,
            ]}
          >
            {summary.percent}%
          </Text>
        ) : null}
        <Animated.View style={chevronAnim}>
          <Icon name="chevronDown" size={12} color={colors.muted} />
        </Animated.View>
      </Animated.View>
    </Pressable>
  );
});

/**
 * Slidable multi-provider Account & Usage Deck (Obsidian Instrument).
 * Swipe horizontally across providers with 1:1 finger tracking, edge rubber-banding,
 * momentum projection, expanding active provider tabs, semantic signal bars
 * (`#18E642` healthy / `#F5A524` low / `#FF5454` exhausted), tabular telemetry,
 * and compact brushed-silver metallic tier badges (`--silver-plate`).
 */
export function UsageDeck({
  slides,
  activeProviderId,
  initialProvider,
  activeModelHarness,
  existingSession,
  showRemaining: showRemainingProp,
  onChangeProvider,
  onPickAccount,
  onRefreshProvider,
  onBrowseProviderModels,
}: {
  slides: UsageProviderSlide[];
  activeProviderId?: Harness;
  /** Optional initial provider focus (e.g. opened from Layer 4 UsageStrip). */
  initialProvider?: Harness;
  activeModelHarness: Harness;
  existingSession: boolean;
  /** Optional override for Remaining % vs Used % display; defaults to settings store. */
  showRemaining?: boolean;
  onChangeProvider: (provider: Harness) => void;
  onPickAccount: (provider: Harness, accountId: string) => void;
  onRefreshProvider: (provider: Harness) => void;
  onBrowseProviderModels: (provider: Harness) => void;
}) {
  const colors = useColors();
  const scheme = useScheme();
  const styles = useStyles();
  const reducedMotion = useSafeReducedMotion();
  const [storedShowRemaining] = useSafeShowRemainingUsage();
  const showRemaining = showRemainingProp ?? storedShowRemaining;

  const [uncontrolledProvider, setUncontrolledProvider] = useState<
    Harness | undefined
  >(initialProvider);
  const [trackedInitial, setTrackedInitial] = useState<Harness | undefined>(
    initialProvider,
  );
  if (trackedInitial !== initialProvider) {
    setTrackedInitial(initialProvider);
    if (initialProvider) setUncontrolledProvider(initialProvider);
  }

  const resolvedProviderId =
    activeProviderId ?? uncontrolledProvider ?? initialProvider ?? slides[0]?.id;

  const count = Math.max(1, slides.length);
  const activeIndex = Math.max(
    0,
    slides.findIndex((slide) => slide.id === resolvedProviderId),
  );

  const progress = useSharedValue(activeIndex);
  const startProgress = useSharedValue(activeIndex);
  const viewportWidth = useSharedValue(0);
  const countSV = useSharedValue(count);
  const measuredWidthRef = useRef(0);
  const [measuredWidth, setMeasuredWidth] = useState(0);
  const pageHeightsByIdRef = useRef<Map<Harness, number>>(new Map());
  const heightsSV = useSharedValue<(number | undefined)[]>([]);

  // Tab measurements for SegmentedSwitch-style expanding active label + sliding thumb.
  // Stored in ID-keyed Maps + SharedValues directly so layout passes never trigger cascading
  // React re-renders and surviving slides keep their measurements when `slidesSignature` changes.
  const tabLayoutsByIdRef = useRef<Map<Harness, { x: number; width: number }>>(
    new Map(),
  );
  const tabLayoutsSV = useSharedValue<
    ({ x: number; width: number } | undefined)[]
  >([]);

  // Lazily mount full UsageSlidePage subtrees only for the active slide, its
  // immediate neighbors (|idx - activeIndex| <= 1), and slides already visited.
  const [visitedSlideIds, setVisitedSlideIds] = useState<ReadonlySet<Harness>>(
    () => {
      const initial = new Set<Harness>();
      for (let idx = 0; idx < slides.length; idx += 1) {
        if (Math.abs(idx - activeIndex) <= 1) {
          initial.add(slides[idx].id);
        }
      }
      return initial;
    },
  );

  const slidesSignature = useMemo(
    () => slides.map((slide) => slide.id).join(","),
    [slides],
  );

  const slideIds = useMemo<Harness[]>(
    () => (slidesSignature ? (slidesSignature.split(",") as Harness[]) : []),
    [slidesSignature],
  );

  // Record newly active/adjacent slides during render so they stay mounted once visited.
  let nextVisited: Set<Harness> | null = null;
  for (let idx = 0; idx < slides.length; idx += 1) {
    if (
      Math.abs(idx - activeIndex) <= 1 &&
      !visitedSlideIds.has(slides[idx].id)
    ) {
      if (!nextVisited) nextVisited = new Set(visitedSlideIds);
      nextVisited.add(slides[idx].id);
    }
  }
  if (nextVisited) {
    setVisitedSlideIds(nextVisited);
  }

  const syncMeasurements = useCallback(
    (ids: readonly Harness[]) => {
      const idSet = new Set<Harness>(ids);
      for (const existingId of Array.from(pageHeightsByIdRef.current.keys())) {
        if (!idSet.has(existingId)) {
          pageHeightsByIdRef.current.delete(existingId);
        }
      }
      for (const existingId of Array.from(tabLayoutsByIdRef.current.keys())) {
        if (!idSet.has(existingId)) {
          tabLayoutsByIdRef.current.delete(existingId);
        }
      }
      heightsSV.set(ids.map((id) => pageHeightsByIdRef.current.get(id)));
      tabLayoutsSV.set(ids.map((id) => tabLayoutsByIdRef.current.get(id)));
    },
    [heightsSV, tabLayoutsSV],
  );

  const prevSlidesSignatureRef = useRef(slidesSignature);
  useEffect(() => {
    if (prevSlidesSignatureRef.current === slidesSignature) return;
    prevSlidesSignatureRef.current = slidesSignature;
    syncMeasurements(slideIds);
  }, [slidesSignature, slideIds, syncMeasurements]);

  useEffect(() => {
    countSV.set(count);
  }, [count, countSV]);

  useEffect(() => {
    if (reducedMotion) {
      progress.set(activeIndex);
    } else {
      progress.set(
        withSpring(activeIndex, {
          duration: 280,
          dampingRatio: 0.96,
          ...REDUCE_MOTION_OPT,
        }),
      );
    }
  }, [activeIndex, reducedMotion, progress]);

  const activeSlide = slides[activeIndex];
  const isRefreshing = !!activeSlide?.usage.refreshing;

  // Spinning refresh icon animation (UI thread; paused under reduced motion).
  const spinDeg = useSharedValue(0);
  useEffect(() => {
    if (isRefreshing && !reducedMotion) {
      spinDeg.set(0);
      spinDeg.set(
        withRepeat(
          withTiming(360, { duration: 720, easing: Easing.linear }),
          -1,
          false,
        ),
      );
    } else {
      safeCancelAnimation(spinDeg);
      spinDeg.set(0);
    }
    return () => {
      safeCancelAnimation(spinDeg);
    };
  }, [isRefreshing, reducedMotion, spinDeg]);

  const spinStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${spinDeg.get()}deg` }],
  }));

  const selectProvider = useCallback(
    (provider: Harness) => {
      if (activeProviderId === undefined) {
        setUncontrolledProvider(provider);
      }
      onChangeProvider(provider);
    },
    [activeProviderId, onChangeProvider],
  );

  const commitSlideIndex = useCallback(
    (nextIdx: number) => {
      const targetId = slideIds[nextIdx];
      if (!targetId) return;
      selectProvider(targetId);
    },
    [slideIds, selectProvider],
  );

  const lastRounded = useSharedValue(activeIndex);
  useAnimatedReaction(
    () => {
      const total = Math.max(1, countSV.get());
      return Math.max(0, Math.min(total - 1, Math.round(progress.get())));
    },
    (current, prev) => {
      if (prev !== null && current !== prev && current !== lastRounded.get()) {
        lastRounded.set(current);
        scheduleOnRN(fireDetentHaptic);
      }
    },
    [countSV, progress, lastRounded],
  );

  const pan = useMemo(
    () =>
      Gesture.Pan()
        .enabled(count > 1)
        .activeOffsetX([-10, 10])
        .failOffsetY([-12, 12])
        .onStart(() => {
          startProgress.set(progress.get());
        })
        .onUpdate((event) => {
          const width = viewportWidth.get();
          const total = Math.max(1, countSV.get());
          if (width <= 0) return;
          let next = startProgress.get() - event.translationX / width;
          if (next < 0) {
            next = rubberband(next * width, width) / width;
          } else if (next > total - 1) {
            next =
              total -
              1 +
              rubberband((next - (total - 1)) * width, width) / width;
          }
          progress.set(next);
        })
        .onEnd((event) => {
          const width = viewportWidth.get();
          const total = Math.max(1, countSV.get());
          if (width <= 0) return;
          const current = progress.get();
          const projectedPx = current * width - project(event.velocityX, 0.994);
          const projectedPage = projectedPx / width;
          const minTarget = Math.max(0, Math.floor(startProgress.get()) - 1);
          const maxTarget = Math.min(
            total - 1,
            Math.ceil(startProgress.get()) + 1,
          );
          const target = Math.max(
            minTarget,
            Math.min(maxTarget, Math.round(projectedPage)),
          );
          const velPages =
            -(event.velocityX / width) *
            (current < 0 || current > total - 1 ? 0.3 : 1);
          lastRounded.set(target);
          scheduleOnRN(fireSnapHaptic);
          scheduleOnRN(commitSlideIndex, target);
          progress.set(
            withSpring(target, {
              duration: 280,
              dampingRatio: Math.abs(velPages) > 0.6 ? 0.86 : 0.96,
              velocity: velPages,
              ...REDUCE_MOTION_OPT,
            }),
          );
        }),
    [
      commitSlideIndex,
      count,
      countSV,
      lastRounded,
      progress,
      startProgress,
      viewportWidth,
    ],
  );

  const trackStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: -progress.get() * viewportWidth.get() }],
  }));

  const viewportStyle = useAnimatedStyle(() => {
    const h = interpolateMeasuredHeight(
      heightsSV.get(),
      progress.get(),
      Math.max(1, countSV.get()),
    );
    return h !== null ? { height: h } : {};
  });

  const indicatorStyle = useAnimatedStyle(() => {
    const layouts = tabLayoutsSV.get();
    const total = Math.max(1, countSV.get());
    if (layouts.length < total) return { opacity: 0 };
    const clamped = Math.max(0, Math.min(total - 1, progress.get()));
    const lo = Math.floor(clamped);
    const hi = Math.min(total - 1, lo + 1);
    const frac = clamped - lo;
    const a = layouts[lo];
    const b = layouts[hi] ?? a;
    if (!a || !b || a.width <= 0) return { opacity: 0 };
    return {
      opacity: 1,
      transform: [{ translateX: a.x * (1 - frac) + b.x * frac }],
      width: a.width * (1 - frac) + b.width * frac,
    };
  });

  const summaries = useMemo(
    () => slides.map((slide) => summarizeProviderUsage(slide, { showRemaining })),
    [slides, showRemaining],
  );

  const goToIndex = useCallback(
    (nextIndex: number) => {
      const clamped = Math.max(0, Math.min(slideIds.length - 1, nextIndex));
      if (clamped === activeIndex) return;
      const targetId = slideIds[clamped];
      if (!targetId) return;
      void Haptics.selectionAsync();
      selectProvider(targetId);
    },
    [slideIds, activeIndex, selectProvider],
  );

  const handleViewportLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const w = Math.round(event.nativeEvent.layout.width);
      if (w <= 0 || Math.abs(w - measuredWidthRef.current) < 0.5) return;
      measuredWidthRef.current = w;
      viewportWidth.set(w);
      setMeasuredWidth(w);
    },
    [viewportWidth],
  );

  const handleTabLayout = useCallback(
    (id: Harness, idx: number, x: number, width: number) => {
      if (slideIds[idx] !== id) return;
      const rx = Math.round(x * 2) / 2;
      const rw = Math.round(width * 2) / 2;
      const cur = tabLayoutsByIdRef.current.get(id);
      if (cur && Math.abs(cur.x - rx) < 0.5 && Math.abs(cur.width - rw) < 0.5) {
        return;
      }
      const idSet = new Set<Harness>(slideIds);
      for (const existingId of Array.from(tabLayoutsByIdRef.current.keys())) {
        if (!idSet.has(existingId)) {
          tabLayoutsByIdRef.current.delete(existingId);
        }
      }
      tabLayoutsByIdRef.current.set(id, { x: rx, width: rw });
      tabLayoutsSV.set(
        slideIds.map((slideId) => tabLayoutsByIdRef.current.get(slideId)),
      );
    },
    [slideIds, tabLayoutsSV],
  );

  const handleMeasureHeight = useCallback(
    (id: Harness, idx: number, height: number) => {
      if (slideIds[idx] !== id) return;
      const h = Math.ceil(height);
      if (h <= 20) return;
      const prev = pageHeightsByIdRef.current.get(id);
      if (prev !== undefined && Math.abs(prev - h) < 0.5) return;
      const idSet = new Set<Harness>(slideIds);
      for (const existingId of Array.from(pageHeightsByIdRef.current.keys())) {
        if (!idSet.has(existingId)) {
          pageHeightsByIdRef.current.delete(existingId);
        }
      }
      pageHeightsByIdRef.current.set(id, h);
      heightsSV.set(
        slideIds.map((slideId) => pageHeightsByIdRef.current.get(slideId)),
      );
    },
    [slideIds, heightsSV],
  );

  return (
    <View
      style={[
        styles.card,
        {
          borderColor: safeContentAlpha(scheme, 0.1),
        },
      ]}
    >
      {/* Top Multi-Provider Switcher Bar + Refresh */}
      <View style={styles.topBar}>
        <View
          style={[
            styles.tabsShell,
            {
              backgroundColor:
                scheme === "dark" ? "#0A0C10" : colors.surfaceRaised,
              borderColor: safeContentAlpha(scheme, 0.1),
            },
          ]}
        >
          <Animated.View
            pointerEvents="none"
            style={[
              styles.tabIndicator,
              {
                backgroundColor:
                  scheme === "dark"
                    ? "rgba(255, 255, 255, 0.12)"
                    : colors.surface,
                borderColor: safeContentAlpha(scheme, 0.16),
              },
              indicatorStyle,
            ]}
          />
          {slides.map((slide, idx) => (
            <UsageProviderTab
              key={slide.id}
              slide={slide}
              summary={summaries[idx]}
              index={idx}
              progress={progress}
              selected={idx === activeIndex}
              onTabLayout={handleTabLayout}
              onPressIndex={goToIndex}
            />
          ))}
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Refresh account usage"
          accessibilityState={{
            disabled: isRefreshing,
            busy: isRefreshing,
          }}
          disabled={isRefreshing}
          hitSlop={6}
          onPress={() => {
            if (!activeSlide) return;
            void Haptics.selectionAsync();
            onRefreshProvider(activeSlide.id);
          }}
          style={({ pressed }) => [
            styles.refreshBtn,
            {
              backgroundColor: safeContentAlpha(scheme, 0.06),
              borderColor: safeContentAlpha(scheme, 0.1),
            },
            pressed && styles.pressedScale,
          ]}
        >
          {isRefreshing && reducedMotion ? (
            <ActivityIndicator size="small" color={colors.muted} />
          ) : (
            <Animated.View style={spinStyle}>
              <Icon name="refresh" size={15} color={colors.muted} />
            </Animated.View>
          )}
        </Pressable>
      </View>

      {/* 1:1 Horizontal Swipe Pager */}
      <GestureDetector gesture={pan}>
        <Animated.View
          onLayout={handleViewportLayout}
          style={[styles.pagerViewport, viewportStyle]}
        >
          <Animated.View style={[styles.pagerTrack, trackStyle]}>
            {slides.map((slide, idx) => {
              const shouldRender =
                Math.abs(idx - activeIndex) <= 1 || visitedSlideIds.has(slide.id);
              if (!shouldRender) {
                return (
                  <View
                    key={slide.id}
                    accessibilityElementsHidden
                    importantForAccessibility="no-hide-descendants"
                    style={[
                      styles.page,
                      measuredWidth > 0
                        ? { width: measuredWidth }
                        : styles.pageFullWidth,
                    ]}
                  />
                );
              }
              return (
                <UsageSlidePage
                  key={slide.id}
                  slide={slide}
                  summary={summaries[idx]}
                  index={idx}
                  isCurrentSlide={idx === activeIndex}
                  progress={progress}
                  width={measuredWidth}
                  reducedMotion={reducedMotion}
                  showRemaining={showRemaining}
                  isActiveModelProvider={slide.id === activeModelHarness}
                  existingSession={existingSession}
                  onMeasureHeight={handleMeasureHeight}
                  onPickAccount={onPickAccount}
                  onBrowseModels={onBrowseProviderModels}
                />
              );
            })}
          </Animated.View>
        </Animated.View>
      </GestureDetector>

      {/* Bottom Pagination Dots + Nudge Controls (only when multiple providers exist) */}
      {count > 1 ? (
        <View style={styles.footer}>
          <View style={styles.dots}>
            {slides.map((slide, idx) => (
              <UsageDot
                key={slide.id}
                index={idx}
                progress={progress}
                tone={summaries[idx]?.tone ?? "unknown"}
                label={`${slide.label} usage`}
                onPressIndex={goToIndex}
              />
            ))}
          </View>
          <View style={styles.footerRight}>
            <Text style={styles.swipeHint}>Swipe providers</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Previous provider usage"
              disabled={activeIndex <= 0}
              hitSlop={10}
              onPress={() => goToIndex(activeIndex - 1)}
              style={({ pressed }) => [
                styles.nudgeBtn,
                {
                  backgroundColor: safeContentAlpha(scheme, 0.06),
                  borderColor: safeContentAlpha(scheme, 0.1),
                },
                activeIndex <= 0 && styles.nudgeDisabled,
                pressed && styles.pressedScale,
              ]}
            >
              <Icon name="chevronLeft" size={12} color={colors.muted} />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Next provider usage"
              disabled={activeIndex >= count - 1}
              hitSlop={10}
              onPress={() => goToIndex(activeIndex + 1)}
              style={({ pressed }) => [
                styles.nudgeBtn,
                {
                  backgroundColor: safeContentAlpha(scheme, 0.06),
                  borderColor: safeContentAlpha(scheme, 0.1),
                },
                activeIndex >= count - 1 && styles.nudgeDisabled,
                pressed && styles.pressedScale,
              ]}
            >
              <Icon name="chevronRight" size={12} color={colors.muted} />
            </Pressable>
          </View>
        </View>
      ) : null}
    </View>
  );
}

/** Brushed-silver metallic tier badge (`--silver-plate`) with dark engraved ink. */
const SilverTierBadge = memo(function SilverTierBadge({
  label,
  active,
}: {
  label: string;
  active: boolean;
}) {
  const colors = useColors();
  const scheme = useScheme();
  const styles = useStyles();

  if (!active) {
    return (
      <View
        style={[
          styles.silverBadgeMuted,
          {
            backgroundColor: safeContentAlpha(scheme, 0.07),
            borderColor: safeContentAlpha(scheme, 0.11),
          },
        ]}
      >
        <Text
          style={[styles.silverBadgeMutedText, TABULAR]}
          numberOfLines={1}
          maxFontSizeMultiplier={1.35}
        >
          {label}
        </Text>
      </View>
    );
  }

  const plateColors = colors.silverPlate ?? DEFAULT_SILVER_PLATE;

  return (
    <LinearGradient
      colors={plateColors}
      start={{ x: 0, y: 0 }}
      end={{ x: 1, y: 1 }}
      style={[
        styles.silverBadge,
        scheme === "light" && styles.silverBadgeLightBorder,
      ]}
    >
      <Text
        style={[styles.silverBadgeText, TABULAR]}
        numberOfLines={1}
        maxFontSizeMultiplier={1.35}
      >
        {label}
      </Text>
    </LinearGradient>
  );
});

const UsageProviderTab = memo(function UsageProviderTab({
  slide,
  summary,
  index,
  progress,
  selected,
  onTabLayout,
  onPressIndex,
}: {
  slide: UsageProviderSlide;
  summary: UsageSummary;
  index: number;
  progress: SharedValue<number>;
  selected: boolean;
  onTabLayout: (id: Harness, index: number, x: number, width: number) => void;
  onPressIndex: (index: number) => void;
}) {
  const colors = useColors();
  const scheme = useScheme();
  const styles = useStyles();
  const labelWidthRef = useRef(0);
  const labelWidthSV = useSharedValue(0);

  const tabStyle = useAnimatedStyle(() => {
    const a = activeness(progress.get(), index);
    return {
      paddingHorizontal:
        TAB_PAD_INACTIVE + (TAB_PAD_ACTIVE - TAB_PAD_INACTIVE) * a,
    };
  });

  const logoStyle = useAnimatedStyle(() => ({
    opacity: interpolate(activeness(progress.get(), index), [0, 1], [0.58, 1]),
  }));

  const labelWindowStyle = useAnimatedStyle(() => {
    const a = activeness(progress.get(), index);
    return {
      width: (labelWidthSV.get() + TAB_LABEL_GAP) * a,
      opacity: interpolate(a, [0.35, 1], [0, 1], "clamp"),
    };
  });

  const dotColor = colorForTone(summary.tone, colors, scheme);

  return (
    <Pressable
      accessibilityRole="tab"
      accessibilityLabel={`${slide.label} usage`}
      accessibilityState={{ selected }}
      onPress={() => onPressIndex(index)}
      onLayout={(event) =>
        onTabLayout(
          slide.id,
          index,
          event.nativeEvent.layout.x,
          event.nativeEvent.layout.width,
        )
      }
    >
      <Animated.View style={[styles.tabBtn, tabStyle]}>
        <Animated.View style={[styles.tabLogoWrap, logoStyle]}>
          <ProviderLogo harness={slide.id} size={15} />
          <View
            style={[
              styles.tabDot,
              {
                backgroundColor: dotColor,
                borderColor:
                  scheme === "dark" ? "#0A0C10" : colors.surfaceRaised,
              },
            ]}
          />
        </Animated.View>
        <Animated.View style={[styles.tabLabelWindow, labelWindowStyle]}>
          <View style={styles.tabLabelMeasure}>
            <Text
              numberOfLines={1}
              onLayout={(event) => {
                const w = Math.ceil(event.nativeEvent.layout.width);
                if (w > 0 && Math.abs(labelWidthRef.current - w) >= 0.5) {
                  labelWidthRef.current = w;
                  labelWidthSV.set(w);
                }
              }}
              style={styles.tabLabel}
            >
              {slide.shortLabel}
            </Text>
          </View>
        </Animated.View>
      </Animated.View>
    </Pressable>
  );
});

const UsageDot = memo(function UsageDot({
  index,
  progress,
  tone,
  label,
  onPressIndex,
}: {
  index: number;
  progress: SharedValue<number>;
  tone: UsageSummary["tone"];
  label: string;
  onPressIndex: (index: number) => void;
}) {
  const colors = useColors();
  const scheme = useScheme();
  const styles = useStyles();
  const activeColor = colorForTone(tone, colors, scheme);
  const dotStyle = useAnimatedStyle(() => {
    const a = activeness(progress.get(), index);
    return {
      width: 5 + 11 * a,
      opacity: 0.4 + 0.6 * a,
      backgroundColor: a > 0.5 ? activeColor : colors.faint,
    };
  });
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={6}
      onPress={() => onPressIndex(index)}
    >
      <Animated.View style={[styles.dot, dotStyle]} />
    </Pressable>
  );
});

const UsageSlidePage = memo(function UsageSlidePage({
  slide,
  summary,
  index,
  isCurrentSlide,
  progress,
  width,
  reducedMotion,
  showRemaining,
  isActiveModelProvider,
  existingSession,
  onMeasureHeight,
  onPickAccount,
  onBrowseModels,
}: {
  slide: UsageProviderSlide;
  summary: UsageSummary;
  index: number;
  isCurrentSlide: boolean;
  progress: SharedValue<number>;
  width: number;
  reducedMotion: boolean;
  showRemaining: boolean;
  isActiveModelProvider: boolean;
  existingSession: boolean;
  onMeasureHeight: (id: Harness, index: number, height: number) => void;
  onPickAccount: (provider: Harness, accountId: string) => void;
  onBrowseModels: (provider: Harness) => void;
}) {
  const colors = useColors();
  const scheme = useScheme();
  const styles = useStyles();
  const sig = signalColors(colors, scheme);

  const pageAnim = useAnimatedStyle(() => {
    const dist = Math.min(1, Math.abs(progress.get() - index));
    if (reducedMotion) {
      return { opacity: dist < 0.5 ? 1 : 0.4 };
    }
    return {
      opacity: 1 - dist * 0.42,
      transform: [{ scale: 1 - dist * 0.032 }],
    };
  });

  const hasAccounts = slide.accounts.length > 0;
  const defaultSnapshot =
    slide.usage.accounts.default ?? Object.values(slide.usage.accounts)[0];
  const groups = defaultSnapshot?.groups ?? [];
  const defaultTier = resolveAccountTierBadge(undefined, defaultSnapshot);
  const heroColor = colorForTone(summary.tone, colors, scheme);

  return (
    <Animated.View
      accessibilityElementsHidden={!isCurrentSlide}
      importantForAccessibility={
        isCurrentSlide ? "auto" : "no-hide-descendants"
      }
      style={[
        styles.page,
        width > 0 ? { width } : styles.pageFullWidth,
        pageAnim,
      ]}
      onLayout={(event) => {
        const h = Math.ceil(event.nativeEvent.layout.height);
        if (h > 20) onMeasureHeight(slide.id, index, h);
      }}
    >
      <View style={styles.pageSubhead}>
        <View style={styles.pageSubheadLeftRow}>
          <Text style={[styles.pageSubheadLeft, TABULAR]} numberOfLines={1}>
            <Text style={styles.pageSubheadStrong}>{slide.label}</Text>
            {hasAccounts
              ? ` · ${slide.accounts.length} ${slide.accounts.length === 1 ? "account" : "accounts"}`
              : ""}
          </Text>
          {!hasAccounts && defaultTier ? (
            <SilverTierBadge label={defaultTier} active />
          ) : null}
        </View>
        <View style={styles.pageSubheadRightRow}>
          {summary.percent !== null ? (
            <Text
              style={[styles.metricKpi, TABULAR, { color: heroColor }]}
              numberOfLines={1}
            >
              {summary.percent}%
            </Text>
          ) : null}
          <Text style={styles.pageSubheadRight} numberOfLines={1}>
            {isActiveModelProvider
              ? "Active provider"
              : hasAccounts
                ? "Tap account to set"
                : (defaultSnapshot?.status.label ?? "")}
          </Text>
        </View>
      </View>

      {slide.usage.error ? (
        <Text style={styles.errorNote}>{slide.usage.error}</Text>
      ) : null}

      {hasAccounts ? (
        <View style={styles.rowsStack}>
          {slide.accounts.map((account) => {
            const checked = account.id === slide.selectedAccountId;
            const snapshot = slide.usage.accounts[account.id];
            const tone = snapshot?.status.tone ?? "unknown";
            const tierLabel = resolveAccountTierBadge(account, snapshot);
            const checkColor =
              tone === "exhausted"
                ? sig.crimson
                : tone === "low"
                  ? sig.amber
                  : sig.green;
            return (
              <Pressable
                key={account.id}
                accessibilityRole="radio"
                accessibilityState={{ checked }}
                accessibilityLabel={account.label}
                onPress={() => {
                  if (checked) return;
                  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
                  onPickAccount(slide.id, account.id);
                }}
                style={({ pressed }) => [
                  styles.accountRow,
                  {
                    backgroundColor: safeContentAlpha(
                      scheme,
                      checked ? 0.06 : 0.03,
                    ),
                    borderColor: safeContentAlpha(
                      scheme,
                      checked ? 0.16 : 0.08,
                    ),
                  },
                  checked &&
                    tone === "low" && {
                      borderColor: withAlpha(sig.amber, 0.36),
                    },
                  checked &&
                    tone === "exhausted" && {
                      borderColor: withAlpha(sig.crimson, 0.4),
                    },
                  pressed && styles.pressedScale,
                ]}
              >
                <View style={styles.accountRowHead}>
                  <View style={styles.accountIdentity}>
                    <Text
                      style={[
                        styles.accountName,
                        checked && styles.accountNameSelected,
                      ]}
                      numberOfLines={1}
                    >
                      {account.label}
                    </Text>
                    {tierLabel ? (
                      <SilverTierBadge label={tierLabel} active={checked} />
                    ) : null}
                  </View>
                  {tone === "low" || tone === "exhausted" ? (
                    <View
                      style={[
                        styles.statusBadge,
                        {
                          backgroundColor: withAlpha(
                            tone === "low" ? sig.amber : sig.crimson,
                            0.15,
                          ),
                          borderColor: withAlpha(
                            tone === "low" ? sig.amber : sig.crimson,
                            0.32,
                          ),
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.statusBadgeText,
                          {
                            color: tone === "low" ? sig.amber : sig.crimson,
                          },
                        ]}
                      >
                        {snapshot?.status.label}
                      </Text>
                    </View>
                  ) : null}
                  {checked ? (
                    <Icon name="check" size={16} color={checkColor} />
                  ) : null}
                </View>
                <MeterGrid
                  snapshot={snapshot}
                  loading={slide.usage.refreshing}
                  failed={!!slide.usage.error}
                  showRemaining={showRemaining}
                />
              </Pressable>
            );
          })}
        </View>
      ) : groups.length > 0 ? (
        <View style={styles.rowsStack}>
          {groups.map((group) => (
            <View
              key={group.name}
              style={[
                styles.groupCard,
                {
                  backgroundColor: safeContentAlpha(scheme, 0.03),
                  borderColor: safeContentAlpha(scheme, 0.08),
                },
              ]}
            >
              <View style={styles.groupHead}>
                <Text style={styles.groupName} numberOfLines={1}>
                  {group.name}
                </Text>
                {group.models ? (
                  <Text style={styles.groupModels} numberOfLines={1}>
                    {group.models}
                  </Text>
                ) : null}
              </View>
              <MetersRow meters={group.meters} showRemaining={showRemaining} />
            </View>
          ))}
        </View>
      ) : (
        <View
          style={[
            styles.groupCard,
            {
              backgroundColor: safeContentAlpha(scheme, 0.03),
              borderColor: safeContentAlpha(scheme, 0.08),
            },
          ]}
        >
          <MeterGrid
            snapshot={defaultSnapshot}
            loading={slide.usage.refreshing}
            failed={!!slide.usage.error}
            showRemaining={showRemaining}
          />
        </View>
      )}

      {hasAccounts && isActiveModelProvider && existingSession ? (
        <View
          style={[
            styles.sessionGuard,
            {
              backgroundColor: withAlpha(sig.amber, 0.08),
              borderColor: withAlpha(sig.amber, 0.24),
            },
          ]}
        >
          <Text style={[styles.sessionGuardText, { color: sig.amber }]}>
            Switching accounts opens a new chat. Your current model and
            permissions carry over.
          </Text>
        </View>
      ) : !isActiveModelProvider ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Browse ${slide.shortLabel} models`}
          onPress={() => {
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            onBrowseModels(slide.id);
          }}
          style={({ pressed }) => [
            styles.browseBtn,
            {
              backgroundColor: safeContentAlpha(scheme, 0.06),
              borderColor: safeContentAlpha(scheme, 0.1),
            },
            pressed && styles.pressedScale,
          ]}
        >
          <Text style={styles.browseBtnText}>
            Browse {slide.shortLabel} models
          </Text>
          <Icon
            name="chevronRight"
            size={13}
            color={colors.inkStrong ?? colors.content}
          />
        </Pressable>
      ) : hasAccounts && slide.accounts.length < 2 ? (
        <Text style={styles.hintFooter}>
          Add accounts in desktop Settings → Accounts.
        </Text>
      ) : null}
    </Animated.View>
  );
});

function MeterGrid({
  snapshot,
  loading,
  failed,
  showRemaining,
}: {
  snapshot: AccountUsageSnapshot | undefined;
  loading: boolean;
  failed: boolean;
  showRemaining: boolean;
}) {
  const styles = useStyles();
  if (!snapshot || snapshot.meters.length === 0) {
    return (
      <Text style={styles.emptyMeta}>
        {snapshot?.status.label ??
          (loading
            ? "Checking usage…"
            : failed
              ? "Usage unavailable"
              : "No usage data")}
      </Text>
    );
  }
  const staleClock = snapshot.stale
    ? formatStaleClock(snapshot.updatedAt)
    : null;
  return (
    <View style={styles.meterGridWrap}>
      <MetersRow meters={snapshot.meters} showRemaining={showRemaining} />
      {snapshot.stale && !failed ? (
        <Text style={[styles.emptyMeta, TABULAR]}>
          {staleClock ? `Last known · ${staleClock}` : "Last known usage"}
        </Text>
      ) : null}
    </View>
  );
}

function MetersRow({
  meters,
  showRemaining,
}: {
  meters: AccountUsageMeter[];
  showRemaining: boolean;
}) {
  const colors = useColors();
  const scheme = useScheme();
  const styles = useStyles();
  const sig = signalColors(colors, scheme);
  return (
    <View style={styles.metersRow}>
      {meters.map((meter) => {
        const display = resolveMeterDisplay(meter, showRemaining);
        const barColor =
          display.tone === "exhausted"
            ? sig.crimson
            : display.tone === "low"
              ? sig.amber
              : sig.green;
        const resetShort = compactResetLabel(meter.reset);
        const reset = resetShort ? ` · ${resetShort}` : "";
        return (
          <View key={meter.title} style={styles.meterCol}>
            <View style={styles.meterTop}>
              <Text
                style={[styles.meterTitle, TABULAR]}
                numberOfLines={1}
                accessibilityLabel={`${meter.title}, ${meter.reset}`}
              >
                {meter.title}
                {reset}
              </Text>
              <Text style={[styles.meterPct, TABULAR, { color: barColor }]}>
                {display.label}
              </Text>
            </View>
            <View
              accessibilityRole="progressbar"
              accessibilityLabel={`${meter.title} usage`}
              accessibilityValue={{
                min: 0,
                max: 100,
                now: display.percent,
                text: display.label,
              }}
              style={[
                styles.meterTrack,
                { backgroundColor: safeContentAlpha(scheme, 0.1) },
              ]}
            >
              <View
                style={[
                  styles.meterFill,
                  {
                    width: `${Math.max(0, Math.min(100, display.percent))}%`,
                    backgroundColor: barColor,
                  },
                ]}
              />
            </View>
          </View>
        );
      })}
    </View>
  );
}

const useStyles = themedStyles((colors) => ({
  headerPill: {
    height: 32,
    paddingLeft: 7,
    paddingRight: 9,
    borderRadius: radii?.pill ?? 999,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  ringWrap: {
    width: 16,
    height: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  headerPillLabel: {
    color: colors.content,
    fontSize: 12,
    fontWeight: "500",
    maxWidth: 82,
  },
  headerPillPct: {
    fontSize: 11.5,
    fontWeight: "600",
  },
  headerPillPctAlert: {
    fontWeight: "700",
  },
  card: {
    borderRadius: radii?.card ?? 20,
    borderCurve: "continuous",
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 10,
    gap: 8,
    overflow: "hidden",
  },
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  tabsShell: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    padding: 2.5,
    borderRadius: radii?.row ?? 12,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  tabIndicator: {
    position: "absolute",
    top: 2.5,
    bottom: 2.5,
    left: 0,
    borderRadius: 9,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
  },
  tabBtn: {
    height: 28,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
  },
  tabLogoWrap: {
    width: 16,
    height: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  tabDot: {
    position: "absolute",
    top: -2,
    right: -3,
    width: 5.5,
    height: 5.5,
    borderRadius: 3,
    borderWidth: 1,
  },
  tabLabelWindow: {
    height: "100%",
    overflow: "hidden",
  },
  tabLabelMeasure: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: TAB_LABEL_GAP,
    width: TAB_LABEL_MAX + 1,
    justifyContent: "center",
  },
  tabLabel: {
    maxWidth: TAB_LABEL_MAX,
    color: colors.inkStrong ?? colors.content,
    fontSize: 12,
    fontWeight: "600",
  },
  refreshBtn: {
    width: 32,
    height: 32,
    borderRadius: 10,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  pagerViewport: {
    width: "100%",
    overflow: "hidden",
  },
  pagerTrack: {
    flexDirection: "row",
    alignItems: "flex-start",
  },
  page: {
    gap: 6,
  },
  pageFullWidth: {
    width: "100%",
  },
  pageSubhead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 3,
    paddingBottom: 2,
  },
  pageSubheadLeftRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
  },
  pageSubheadLeft: {
    color: colors.muted,
    fontSize: 11.5,
    flexShrink: 1,
  },
  pageSubheadStrong: {
    color: colors.inkStrong ?? colors.content,
    fontWeight: "600",
  },
  pageSubheadRightRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  metricKpi: {
    fontSize: 32,
    lineHeight: 36,
    fontWeight: "700",
    letterSpacing: -0.8,
  },
  pageSubheadRight: {
    color: colors.muted,
    fontSize: 11,
    flexShrink: 1,
  },
  rowsStack: {
    gap: 6,
  },
  accountRow: {
    paddingHorizontal: 11,
    paddingVertical: 9,
    borderRadius: radii?.row ?? 12,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    gap: 7,
  },
  accountRowHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  accountIdentity: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    minWidth: 0,
  },
  accountName: {
    color: colors.content,
    fontSize: 14,
    fontWeight: "500",
    flexShrink: 1,
  },
  accountNameSelected: {
    color: colors.inkStrong ?? colors.content,
    fontWeight: "600",
  },
  silverBadge: {
    height: 19,
    paddingHorizontal: 7,
    borderRadius: 5.5,
    borderCurve: "continuous",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  silverBadgeLightBorder: {
    borderWidth: 1,
    borderColor: "rgba(14, 16, 21, 0.12)",
  },
  silverBadgeText: {
    color: "#181A20",
    fontSize: 10,
    fontWeight: "700",
    letterSpacing: -0.1,
  },
  silverBadgeMuted: {
    height: 19,
    paddingHorizontal: 7,
    borderRadius: 5.5,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  silverBadgeMutedText: {
    color: colors.muted,
    fontSize: 10,
    fontWeight: "600",
  },
  statusBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  statusBadgeText: {
    fontSize: 10,
    fontWeight: "600",
  },
  groupCard: {
    paddingHorizontal: 11,
    paddingVertical: 9,
    borderRadius: radii?.row ?? 12,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    gap: 6,
  },
  groupHead: {
    flexDirection: "row",
    alignItems: "baseline",
    justifyContent: "space-between",
    gap: 8,
  },
  groupName: {
    color: colors.inkStrong ?? colors.content,
    fontSize: 13,
    fontWeight: "600",
    flexShrink: 1,
  },
  groupModels: {
    color: colors.muted,
    fontSize: 11,
    flexShrink: 1,
  },
  meterGridWrap: {
    gap: 6,
  },
  metersRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 10,
  },
  meterCol: {
    flexGrow: 1,
    flexBasis: "45%",
    minWidth: 110,
    gap: 4,
  },
  meterTop: {
    flexDirection: "row",
    alignItems: "baseline",
    justifyContent: "space-between",
    gap: 6,
  },
  meterTitle: {
    flex: 1,
    color: colors.muted,
    fontSize: 11,
    fontWeight: "500",
  },
  meterPct: {
    fontSize: 11.5,
    fontWeight: "700",
  },
  meterTrack: {
    height: 5,
    borderRadius: 999,
    overflow: "hidden",
  },
  meterFill: {
    height: 5,
    borderRadius: 999,
  },
  emptyMeta: {
    color: colors.muted,
    fontSize: 11.5,
    lineHeight: 16,
  },
  errorNote: {
    color: colors.muted,
    fontSize: 12,
    lineHeight: 16,
    paddingHorizontal: 3,
  },
  sessionGuard: {
    borderRadius: 10,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  sessionGuardText: {
    fontSize: 11.5,
    lineHeight: 16,
  },
  browseBtn: {
    height: 33,
    borderRadius: 10,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    marginTop: 2,
  },
  browseBtnText: {
    color: colors.inkStrong ?? colors.content,
    fontSize: 12.5,
    fontWeight: "600",
  },
  hintFooter: {
    color: colors.muted,
    fontSize: 11.5,
    paddingHorizontal: 3,
  },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingTop: 2,
    paddingHorizontal: 2,
  },
  dots: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  dot: {
    height: 5,
    borderRadius: 3,
  },
  footerRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  swipeHint: {
    color: colors.muted,
    fontSize: 10.5,
    marginRight: 2,
  },
  nudgeBtn: {
    width: 24,
    height: 24,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  nudgeDisabled: {
    opacity: 0.32,
  },
  pressedScale: {
    opacity: 0.72,
    transform: [{ scale: 0.97 }],
  },
}));
