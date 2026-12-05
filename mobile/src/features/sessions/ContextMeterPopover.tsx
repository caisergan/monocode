import * as Haptics from "expo-haptics";
import { useEffect, useState } from "react";
import {
  Modal,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Circle } from "react-native-svg";

import type {
  CacheHitInfo,
  ContextUsage,
  Harness,
} from "@/features/workspace/types";
import {
  contentAlpha,
  radii,
  TABULAR_NUMS,
  themedStyles,
  useColors,
  useScheme,
  withAlpha,
} from "@/ui/theme";

export type ContextMeterTone = "neutral" | "caution" | "danger";

const RING_SIZE = 14;
const RING_STROKE = 2;
const COMPOSER_CLEARANCE = 104;
const EXPANDED_COMPOSER_CLEARANCE = 196;

const useSafeInsets: () => { bottom: number } =
  typeof useSafeAreaInsets === "function"
    ? useSafeAreaInsets
    : () => ({ bottom: 0 });

const useSafeWindowDimensions: () => { width: number; height: number } =
  typeof useWindowDimensions === "function"
    ? useWindowDimensions
    : () => ({ width: 390, height: 844 });

const useSafeKeyboardState: typeof useKeyboardState =
  typeof useKeyboardState === "function"
    ? useKeyboardState
    : ((() => 0) as unknown as typeof useKeyboardState);

/** Formats token counts compactly (e.g., `292000` -> `292k`, `1000000` -> `1M`). */
export function formatCompactTokens(tokens: number): string {
  const safe = Math.max(0, Number.isFinite(tokens) ? tokens : 0);
  if (safe >= 1_000_000) {
    const millions = safe / 1_000_000;
    const rounded = Number(millions.toFixed(1));
    return `${rounded}M`;
  }
  if (safe >= 1_000) {
    const thousands = safe / 1_000;
    const formatted =
      thousands >= 10
        ? String(Math.round(thousands))
        : String(Number(thousands.toFixed(1)));
    return `${formatted}k`;
  }
  return String(Math.round(safe));
}

/** Clamped context fill ratio in `[0, 1]`, or `null` when window telemetry is absent. */
export function contextUsageRatio(
  usage?: ContextUsage | null,
): number | null {
  if (!usage || !usage.window || usage.window <= 0) return null;
  const used = Math.max(0, Number.isFinite(usage.used) ? usage.used : 0);
  return Math.max(0, Math.min(1, used / usage.window));
}

/** Threshold mapping matching `context_meter.rs` & DESIGN.md Section 3.2C. */
export function contextMeterTone(ratio: number): ContextMeterTone {
  if (ratio >= 0.9) return "danger";
  if (ratio >= 0.75) return "caution";
  return "neutral";
}

/** Formats remaining prompt cache seconds into MonoCode Native's exact TTL copy. */
export function formatCacheExpiry(remainingSeconds: number): string {
  if (remainingSeconds <= 0) return "Cache expired";
  if (remainingSeconds < 60) return "Cache expires in under a minute";
  const minutes = Math.floor(remainingSeconds / 60);
  const seconds = remainingSeconds % 60;
  return `Cache expires in ${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

function resolveDeadlineMs(
  cacheHit: CacheHitInfo | null | undefined,
  fallbackBaseMs: number,
): number | null {
  if (!cacheHit) return null;
  if (cacheHit.expiresAt != null && Number.isFinite(cacheHit.expiresAt)) {
    return cacheHit.expiresAt;
  }
  if (cacheHit.ttlSeconds != null && Number.isFinite(cacheHit.ttlSeconds)) {
    return fallbackBaseMs + Math.max(0, cacheHit.ttlSeconds) * 1000;
  }
  return null;
}

function resolveRingPalette(
  tone: ContextMeterTone,
  scheme: "dark" | "light",
  colors: ReturnType<typeof useColors>,
): { stroke: string; track: string } {
  if (tone === "danger") {
    const stroke = colors.signalCrimson ?? "#FF5454";
    return { stroke, track: withAlpha(stroke, 0.25) };
  }
  if (tone === "caution") {
    const stroke = colors.caution ?? "#F5A524";
    return { stroke, track: withAlpha(stroke, 0.25) };
  }
  return {
    stroke: contentAlpha(scheme, 0.45),
    track: contentAlpha(scheme, 0.25),
  };
}

function ContextRing({
  ratio,
  size = RING_SIZE,
  strokeWidth = RING_STROKE,
}: {
  ratio: number;
  size?: number;
  strokeWidth?: number;
}) {
  const scheme = useScheme();
  const colors = useColors();
  const tone = contextMeterTone(ratio);
  const { stroke, track } = resolveRingPalette(tone, scheme, colors);

  const center = size / 2;
  const radius = Math.max(1, (size - strokeWidth) / 2);
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - Math.max(0, Math.min(1, ratio)));

  return (
    <Svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
      <Circle
        cx={center}
        cy={center}
        r={radius}
        fill="none"
        stroke={track}
        strokeWidth={strokeWidth}
      />
      <Circle
        cx={center}
        cy={center}
        r={radius}
        fill="none"
        stroke={stroke}
        strokeWidth={strokeWidth}
        strokeDasharray={`${circumference} ${circumference}`}
        strokeDashoffset={dashOffset}
        strokeLinecap="round"
        rotation={-90}
        origin={`${center}, ${center}`}
      />
    </Svg>
  );
}

export type ContextMeterPillProps = {
  contextUsage?: ContextUsage | null;
  cacheHit?: CacheHitInfo | null;
  harness?: Harness;
  busy?: boolean;
  open: boolean;
  onPress: () => void;
  /** Render a compact 28×28 circular ring-only trigger (omitting the `%` text). */
  iconOnly?: boolean;
  /** Disables interaction while the host composer is blocked. */
  disabled?: boolean;
};

/**
 * ContextMeter trigger pill (full `[ring] N%` chip or compact `iconOnly` ring button).
 * Renders a clockwise SVG ring (2pt stroke, 25% track) + optional tabular fill %,
 * plus an optional subtle muted amber dot when a Claude idle turn's prompt
 * cache has expired. Returns null cleanly when window telemetry is absent.
 */
export function ContextMeterPill(props: ContextMeterPillProps) {
  const ttlKey = `${props.cacheHit?.expiresAt ?? ""}:${props.cacheHit?.ttlSeconds ?? ""}`;
  return <ContextMeterPillInner key={ttlKey} {...props} />;
}

function ContextMeterPillInner({
  contextUsage,
  cacheHit,
  harness,
  busy = false,
  open,
  onPress,
  iconOnly = false,
  disabled = false,
}: ContextMeterPillProps) {
  const scheme = useScheme();
  const colors = useColors();
  const styles = useStyles();

  const isClaudeIdle = harness === "claude" && !busy;
  const [anchorMs] = useState(() => Date.now());
  const [nowMs, setNowMs] = useState(() => Date.now());

  const deadlineMs = isClaudeIdle ? resolveDeadlineMs(cacheHit, anchorMs) : null;

  // Schedule a single wake-up when a Claude idle prompt cache hits expiry while closed.
  useEffect(() => {
    if (!isClaudeIdle || deadlineMs === null) return;
    const remainingMs = deadlineMs - Date.now();
    const delay = remainingMs <= 0 ? 0 : remainingMs + 50;
    const timer = setTimeout(() => {
      setNowMs(Date.now());
    }, delay);
    return () => clearTimeout(timer);
  }, [isClaudeIdle, deadlineMs]);

  const ratio = contextUsageRatio(contextUsage);
  if (ratio === null) return null;

  const pct = Math.round(ratio * 100);
  const tone = contextMeterTone(ratio);
  const cacheExpired =
    isClaudeIdle && deadlineMs !== null && deadlineMs - nowMs <= 0;

  const pctColor =
    tone === "danger"
      ? colors.signalCrimson
      : tone === "caution"
        ? colors.caution
        : open
          ? colors.content
          : colors.muted;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Context window ${pct}% used${cacheExpired ? ", prompt cache expired" : ""}`}
      accessibilityState={{ expanded: open, disabled }}
      disabled={disabled}
      hitSlop={10}
      onPress={() => {
        if (disabled) return;
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        onPress();
      }}
      style={({ pressed }) => [
        styles.pill,
        iconOnly && styles.pillIconOnly,
        {
          borderColor: contentAlpha(scheme, open ? 0.20 : 0.12),
          backgroundColor: open
            ? contentAlpha(scheme, 0.10)
            : contentAlpha(scheme, 0.05),
        },
        pressed && styles.pressed,
      ]}
    >
      <ContextRing
        ratio={ratio}
        size={iconOnly ? 15 : RING_SIZE}
        strokeWidth={RING_STROKE}
      />
      {cacheExpired ? (
        <View
          accessibilityLabel="Prompt cache expired"
          style={[
            styles.expiredDot,
            iconOnly && styles.expiredDotCorner,
            { backgroundColor: withAlpha(colors.caution, 0.85) },
          ]}
        />
      ) : null}
      {iconOnly ? null : (
        <Text
          maxFontSizeMultiplier={1.35}
          style={[styles.pctText, { color: pctColor }]}
        >
          {`${pct}%`}
        </Text>
      )}
    </Pressable>
  );
}

export type ContextMeterPopoverProps = {
  open: boolean;
  contextUsage?: ContextUsage | null;
  cacheHit?: CacheHitInfo | null;
  harness?: Harness;
  busy?: boolean;
  onDismiss: () => void;
};

/**
 * Compact obsidian popover anchored above ContextMeterPill showing token fill,
 * cache hit telemetry, and a live 1Hz Claude idle cache TTL countdown.
 */
export function ContextMeterPopover(props: ContextMeterPopoverProps) {
  const ttlKey = `${props.cacheHit?.expiresAt ?? ""}:${props.cacheHit?.ttlSeconds ?? ""}`;
  return <ContextMeterPopoverAnchor key={ttlKey} {...props} />;
}

function ContextMeterPopoverAnchor({
  open,
  contextUsage,
  cacheHit,
  harness,
  busy = false,
  onDismiss,
}: ContextMeterPopoverProps) {
  const isClaudeIdle = harness === "claude" && !busy;
  const [anchorMs] = useState(() => Date.now());
  const deadlineMs = isClaudeIdle ? resolveDeadlineMs(cacheHit, anchorMs) : null;

  const ratio = contextUsageRatio(contextUsage);
  if (!open || ratio === null || !contextUsage?.window) return null;

  return (
    <ContextMeterPopoverCard
      key={isClaudeIdle ? "idle" : "active"}
      open={open}
      used={contextUsage.used}
      window={contextUsage.window}
      ratio={ratio}
      cacheHit={cacheHit}
      deadlineMs={deadlineMs}
      onDismiss={onDismiss}
    />
  );
}

function ContextMeterPopoverCard({
  open,
  used,
  window,
  ratio,
  cacheHit,
  deadlineMs,
  onDismiss,
}: {
  open: boolean;
  used: number;
  window: number;
  ratio: number;
  cacheHit?: CacheHitInfo | null;
  deadlineMs: number | null;
  onDismiss: () => void;
}) {
  const scheme = useScheme();
  const colors = useColors();
  const styles = useStyles();
  const insets = useSafeInsets();
  const { height: windowHeight = 844 } = useSafeWindowDimensions() ?? {};
  const rawKeyboardHeight = useSafeKeyboardState((state) =>
    state?.isVisible ? Math.max(0, state.height ?? 0) : 0,
  );
  const keyboardHeight =
    typeof rawKeyboardHeight === "number" && Number.isFinite(rawKeyboardHeight)
      ? Math.max(0, rawKeyboardHeight)
      : 0;
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Live 1Hz countdown strictly while the popover is open on an idle Claude turn.
  useEffect(() => {
    if (deadlineMs === null || Date.now() >= deadlineMs) return;
    const interval = setInterval(() => {
      const tick = Date.now();
      setNowMs(tick);
      if (tick >= deadlineMs) {
        clearInterval(interval);
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [deadlineMs]);

  const pct = Math.round(ratio * 100);
  const tone = contextMeterTone(ratio);
  const { stroke } = resolveRingPalette(tone, scheme, colors);
  const usedLabel = formatCompactTokens(used);
  const windowLabel = formatCompactTokens(window);

  const remainingSeconds =
    deadlineMs !== null
      ? Math.max(0, Math.floor((deadlineMs - nowMs) / 1000))
      : null;
  const ttlWarn = remainingSeconds !== null && remainingSeconds < 60;

  const restingBottom = (insets?.bottom ?? 0) + COMPOSER_CLEARANCE;
  const expandedBottom = keyboardHeight + EXPANDED_COMPOSER_CLEARANCE;
  const bottomOffset =
    keyboardHeight > 0
      ? Math.min(Math.max(120, windowHeight - 220), expandedBottom)
      : restingBottom;

  const content = (
    <View style={styles.modalOverlay} pointerEvents="box-none">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Dismiss context details"
        onPress={onDismiss}
        style={StyleSheet.absoluteFill}
      />
      <View
        accessibilityViewIsModal
        accessibilityRole="summary"
        style={[
          styles.popoverCard,
          {
            bottom: bottomOffset,
            right: 16,
            backgroundColor: colors.sheet,
            borderColor: contentAlpha(scheme, 0.10),
          },
        ]}
      >
        {/* Line 1: Primary tabular context ratio */}
        <View style={styles.line1Row}>
          <ContextRing ratio={ratio} size={15} strokeWidth={2} />
          <Text style={styles.primaryLine}>
            {`${usedLabel} / ${windowLabel} · ${pct}% context`}
          </Text>
        </View>

        <View
          style={[
            styles.progressTrack,
            { backgroundColor: contentAlpha(scheme, 0.10) },
          ]}
        >
          <View
            style={[
              styles.progressFill,
              {
                width: `${Math.min(100, pct)}%`,
                backgroundColor:
                  tone === "neutral" ? contentAlpha(scheme, 0.65) : stroke,
              },
            ]}
          />
        </View>

        {/* Lines 2–4: Cache hit telemetry & Claude idle TTL countdown */}
        {cacheHit ? (
          <View
            style={[
              styles.cacheBlock,
              { borderTopColor: contentAlpha(scheme, 0.08) },
            ]}
          >
            <Text style={styles.cacheHeadline}>
              {`${Math.round(cacheHit.latestPct)}% cache hit`}
            </Text>
            {cacheHit.sessionPct != null ? (
              <Text style={styles.cacheSecondary}>
                {`Latest turn · ${Math.round(cacheHit.sessionPct)}% this session`}
              </Text>
            ) : null}
            {remainingSeconds !== null ? (
              <Text
                style={[
                  styles.cacheTtl,
                  { color: ttlWarn ? colors.caution : colors.additions },
                ]}
              >
                {formatCacheExpiry(remainingSeconds)}
              </Text>
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );

  if (Modal) {
    return (
      <Modal
        visible={open}
        transparent
        animationType="none"
        statusBarTranslucent
        onRequestClose={onDismiss}
      >
        {content}
      </Modal>
    );
  }

  return content;
}

const useStyles = themedStyles((colors) => ({
  pill: {
    height: 28,
    paddingHorizontal: 8,
    borderRadius: 14,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flexShrink: 0,
  },
  pillIconOnly: {
    width: 28,
    height: 28,
    borderRadius: 14,
    paddingHorizontal: 0,
    justifyContent: "center",
    gap: 0,
  },
  expiredDot: {
    width: 5,
    height: 5,
    borderRadius: 2.5,
  },
  expiredDotCorner: {
    position: "absolute",
    top: 3,
    right: 3,
  },
  pctText: {
    fontSize: 11.5,
    fontWeight: "600",
    ...TABULAR_NUMS,
  },
  modalOverlay: {
    flex: 1,
  },
  popoverCard: {
    position: "absolute",
    width: 256,
    maxWidth: "90%",
    borderRadius: radii.ledge,
    borderCurve: "continuous",
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 11,
    gap: 8,
    shadowColor: "#000",
    shadowOpacity: 0.42,
    shadowRadius: 20,
    shadowOffset: { width: 0, height: 8 },
    elevation: 12,
  },
  line1Row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
  },
  primaryLine: {
    flex: 1,
    color: colors.content,
    fontSize: 12.5,
    fontWeight: "600",
    ...TABULAR_NUMS,
  },
  progressTrack: {
    height: 4,
    borderRadius: radii.pill,
    overflow: "hidden",
  },
  progressFill: {
    height: "100%",
    borderRadius: radii.pill,
  },
  cacheBlock: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 8,
    gap: 2,
  },
  cacheHeadline: {
    color: colors.content,
    fontSize: 12.5,
    fontWeight: "600",
    ...TABULAR_NUMS,
  },
  cacheSecondary: {
    color: colors.muted,
    fontSize: 11.5,
    ...TABULAR_NUMS,
  },
  cacheTtl: {
    fontSize: 11.5,
    fontWeight: "500",
    marginTop: 1,
    ...TABULAR_NUMS,
  },
  pressed: {
    opacity: 0.65,
  },
}));
