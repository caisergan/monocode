import * as Haptics from "expo-haptics";
import { LinearGradient } from "expo-linear-gradient";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
} from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  Easing,
  interpolate,
  ReduceMotion,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";

import {
  contentAlpha,
  themedStyles,
  useColors,
  useScheme,
  withAlpha,
} from "@/ui/theme";

import { effortWarmTone, type EffortWarmTone } from "./modelChoice";

export { effortWarmTone, type EffortWarmTone };

/** Short stop labels so 4–7 discrete effort tiers stay legible on a phone width. */
function shortEffortLabel(value: string, label: string, count: number): string {
  const key = value.toLowerCase();
  if (count <= 4) {
    if (key === "medium") return "Med";
    return label;
  }
  switch (key) {
    case "minimal":
      return "Min";
    case "medium":
      return "Med";
    case "xhigh":
      return "XH";
    case "ultracode":
      return "UCode";
    case "ultrathink":
      return "Ultra";
    default:
      return label.length > 5 ? label.slice(0, 5) : label;
  }
}

const TRACK_INSET = 3;
const STOP_HIT_SLOP = { top: 9, bottom: 9, left: 2, right: 2 } as const;
const COOLDOWN_MS = 280;
const IGNITION_MS = 620;
const STOP_STAGGER_MS = 35;
const WAVE_MAX_MS = 3200;
const WAVE_ULTRA_MS = 2800;
const DOT_DRIFT_MAX_MS = 4800;
const DOT_DRIFT_ULTRA_MS = 4000;

const EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1);
const EASE_IGNITE = Easing.bezier(0.22, 1, 0.36, 1);

const REDUCE_MOTION_OPT =
  ReduceMotion?.System !== undefined
    ? { reduceMotion: ReduceMotion.System }
    : {};

const THUMB_SPRING = {
  duration: 260,
  dampingRatio: 0.96,
  ...REDUCE_MOTION_OPT,
};

const safeContentAlpha = (scheme: "light" | "dark", alpha: number): string =>
  typeof contentAlpha === "function"
    ? contentAlpha(scheme, alpha)
    : scheme === "dark"
      ? `rgba(235, 235, 235, ${alpha})`
      : `rgba(14, 16, 21, ${alpha})`;

const useSafeReducedMotion: () => boolean =
  typeof useReducedMotion === "function" ? useReducedMotion : () => false;

const safeCancelAnimation: typeof cancelAnimation =
  typeof cancelAnimation === "function" ? cancelAnimation : () => {};

const safeWithDelay = <T,>(delayMs: number, animation: T): T =>
  typeof withDelay === "function"
    ? (withDelay(delayMs, animation as never) as T)
    : animation;

type GradientColors = readonly [string, string, ...string[]];

const FLOOR_GRADIENT: Record<"max" | "ultra", GradientColors> = {
  max: [
    "rgba(245, 165, 36, 0.02)",
    "rgba(245, 165, 36, 0.07)",
    "rgba(245, 165, 36, 0.15)",
    "rgba(245, 165, 36, 0.09)",
  ],
  ultra: [
    "rgba(183, 139, 250, 0.03)",
    "rgba(183, 139, 250, 0.09)",
    "rgba(183, 139, 250, 0.17)",
    "rgba(218, 200, 255, 0.21)",
  ],
};

const RIM_GRADIENT: Record<"max" | "ultra", GradientColors> = {
  max: [
    "rgba(245, 165, 36, 0)",
    "rgba(245, 165, 36, 0.24)",
    "rgba(255, 216, 140, 0.52)",
    "rgba(245, 165, 36, 0.2)",
    "rgba(245, 165, 36, 0)",
  ],
  ultra: [
    "rgba(183, 139, 250, 0)",
    "rgba(183, 139, 250, 0.28)",
    "rgba(238, 228, 255, 0.58)",
    "rgba(183, 139, 250, 0.28)",
    "rgba(183, 139, 250, 0)",
  ],
};

const WAVE_GRADIENT: Record<"max" | "ultra", GradientColors> = {
  max: [
    "rgba(245, 165, 36, 0)",
    "rgba(245, 165, 36, 0.05)",
    "rgba(245, 185, 76, 0.22)",
    "rgba(255, 224, 158, 0.30)",
    "rgba(245, 165, 36, 0.08)",
    "rgba(245, 165, 36, 0)",
  ],
  ultra: [
    "rgba(183, 139, 250, 0)",
    "rgba(183, 139, 250, 0.06)",
    "rgba(183, 139, 250, 0.25)",
    "rgba(235, 226, 255, 0.36)",
    "rgba(183, 139, 250, 0.10)",
    "rgba(183, 139, 250, 0)",
  ],
};

const IGNITE_GRADIENT: Record<"max" | "ultra", GradientColors> = {
  max: [
    "rgba(245, 165, 36, 0)",
    "rgba(245, 165, 36, 0.24)",
    "rgba(255, 224, 152, 0.56)",
    "rgba(245, 165, 36, 0.24)",
    "rgba(245, 165, 36, 0)",
  ],
  ultra: [
    "rgba(183, 139, 250, 0)",
    "rgba(183, 139, 250, 0.28)",
    "rgba(244, 238, 255, 0.62)",
    "rgba(183, 139, 250, 0.28)",
    "rgba(183, 139, 250, 0)",
  ],
};

const THUMB_SHEEN_GRADIENT: Record<"max" | "ultra", GradientColors> = {
  max: ["rgba(255, 234, 186, 0.18)", "rgba(255, 234, 186, 0)"],
  ultra: [
    "rgba(240, 232, 255, 0.24)",
    "rgba(183, 139, 250, 0.04)",
    "rgba(183, 139, 250, 0)",
  ],
};

/**
 * Tactile segmented effort scrubber with 1:1 horizontal finger tracking,
 * discrete detent stops, critically near-damped spring velocity handoff,
 * causal haptic ticks, non-dismissing touch guards, and whole-row thermal
 * propagation on Max (amber) and Ultra (violet) tiers.
 */
export function EffortScrubber({
  label,
  options,
  value,
  whisper,
  compact = false,
  onChange,
}: {
  label: string;
  options: { value: string; label: string }[];
  value: string;
  /** Optional ephemeral adaptation notice (e.g. "Adapted to XHigh"). */
  whisper?: string | null;
  /** Slightly tighter height for inline popovers such as QuickModelTray. */
  compact?: boolean;
  onChange: (value: string) => void;
}) {
  const colors = useColors();
  const scheme = useScheme();
  const styles = useStyles();
  const reducedMotion = useSafeReducedMotion();

  const count = Math.max(1, options.length);
  const selectedIndex = Math.max(
    0,
    options.findIndex((option) => option.value === value),
  );
  const activeOption = options[selectedIndex];
  const warm = effortWarmTone(activeOption?.value);
  const ultraColor =
    colors.thermalUltra ?? (scheme === "dark" ? "#B78BFA" : "#7C3AED");
  const maxColor = colors.caution ?? (scheme === "dark" ? "#F5A524" : "#C27600");
  const neutralStrong = colors.inkStrong ?? colors.content;
  const toneColor =
    warm === "ultra" ? ultraColor : warm === "max" ? maxColor : neutralStrong;

  // Retain the last active thermal tier during the 280ms cool-down fade back to neutral,
  // and track thermal ignition transitions cleanly without synchronous setState in effects.
  const [tracked, setTracked] = useState<{
    value: string;
    warm: EffortWarmTone;
    renderedWarm: "max" | "ultra" | null;
    ignitionSeq: number;
    originIndex: number;
  }>({
    value,
    warm,
    renderedWarm: warm,
    ignitionSeq: 0,
    originIndex: selectedIndex,
  });

  if (tracked.value !== value || tracked.warm !== warm) {
    const enteringThermal =
      warm !== null && tracked.value !== value && tracked.warm !== warm;
    setTracked({
      value,
      warm,
      renderedWarm: warm ?? tracked.renderedWarm,
      ignitionSeq: enteringThermal
        ? tracked.ignitionSeq + 1
        : tracked.ignitionSeq,
      originIndex: enteringThermal ? selectedIndex : tracked.originIndex,
    });
  }

  const [trackWidth, setTrackWidth] = useState(0);
  const trackWidthSV = useSharedValue(0);
  const thumbX = useSharedValue(0);
  const dragging = useSharedValue(false);
  const lastIndexSV = useSharedValue(selectedIndex);
  const countSV = useSharedValue(count);

  // Whole-row thermal animation shared values (all on UI thread).
  const thermalIntensity = useSharedValue(warm ? 1 : 0);
  const waveProgress = useSharedValue(0);
  const igniteScale = useSharedValue(0.06);
  const igniteOpacity = useSharedValue(0);
  const igniteCenterX = useSharedValue(0);
  const shimmerOpacity = useSharedValue(warm ? 0.34 : 0);
  const dotDrift = useSharedValue(0);

  useEffect(() => {
    countSV.set(count);
  }, [count, countSV]);

  const innerWidth = Math.max(0, trackWidth - TRACK_INSET * 2);
  const segWidth = innerWidth > 0 ? innerWidth / count : 0;

  useEffect(() => {
    lastIndexSV.set(selectedIndex);
    if (segWidth <= 0 || dragging.get()) return;
    const target = selectedIndex * segWidth;
    if (reducedMotion) {
      thumbX.set(target);
    } else {
      thumbX.set(withSpring(target, THUMB_SPRING));
    }
  }, [selectedIndex, segWidth, reducedMotion, thumbX, dragging, lastIndexSV]);

  // 620ms outward ignition wash when transitioning into Max or Ultra.
  useEffect(() => {
    if (tracked.ignitionSeq <= 0 || !warm || reducedMotion) {
      safeCancelAnimation(igniteScale);
      safeCancelAnimation(igniteOpacity);
      igniteOpacity.set(0);
      return;
    }
    const width = trackWidthSV.get();
    const origin =
      width > 0
        ? TRACK_INSET +
          ((tracked.originIndex + 0.5) / count) * (width - TRACK_INSET * 2)
        : 0;
    igniteCenterX.set(origin);
    safeCancelAnimation(igniteScale);
    safeCancelAnimation(igniteOpacity);
    igniteScale.set(0.06);
    igniteOpacity.set(0.92);
    igniteScale.set(
      withTiming(1.14, {
        duration: IGNITION_MS,
        easing: EASE_IGNITE,
        ...REDUCE_MOTION_OPT,
      }),
    );
    igniteOpacity.set(
      withSequence(
        withTiming(0.85, {
          duration: Math.round(IGNITION_MS * 0.3),
          easing: EASE_IGNITE,
          ...REDUCE_MOTION_OPT,
        }),
        withTiming(0, {
          duration: Math.round(IGNITION_MS * 0.7),
          easing: EASE_IGNITE,
          ...REDUCE_MOTION_OPT,
        }),
      ),
    );
  }, [
    tracked.ignitionSeq,
    tracked.originIndex,
    warm,
    count,
    reducedMotion,
    igniteScale,
    igniteOpacity,
    igniteCenterX,
    trackWidthSV,
  ]);

  // Whole-row ambient light wave + drifting thumb shimmer + 280ms cool-down.
  useEffect(() => {
    let coolDownTimer: ReturnType<typeof setTimeout> | null = null;

    if (warm) {
      if (reducedMotion) {
        safeCancelAnimation(thermalIntensity);
        safeCancelAnimation(waveProgress);
        safeCancelAnimation(shimmerOpacity);
        safeCancelAnimation(dotDrift);
        thermalIntensity.set(1);
        waveProgress.set(0);
        shimmerOpacity.set(0.34);
        dotDrift.set(0);
        return;
      }

      thermalIntensity.set(
        withTiming(1, {
          duration: COOLDOWN_MS,
          easing: EASE_OUT,
          ...REDUCE_MOTION_OPT,
        }),
      );

      // Continuous whole-row ambient wave sweep (3200ms amber / 2800ms ultra).
      safeCancelAnimation(waveProgress);
      waveProgress.set(0);
      waveProgress.set(
        withRepeat(
          withTiming(1, {
            duration: warm === "ultra" ? WAVE_ULTRA_MS : WAVE_MAX_MS,
            easing: Easing.linear,
          }),
          -1,
          false,
        ),
      );

      // Subtle thumb shimmer + drifting micro-dot lattice.
      safeCancelAnimation(shimmerOpacity);
      shimmerOpacity.set(
        withRepeat(
          withSequence(
            withTiming(0.62, {
              duration: warm === "ultra" ? 950 : 1250,
              easing: Easing.inOut(Easing.ease),
            }),
            withTiming(0.26, {
              duration: warm === "ultra" ? 950 : 1250,
              easing: Easing.inOut(Easing.ease),
            }),
          ),
          -1,
          false,
        ),
      );

      safeCancelAnimation(dotDrift);
      dotDrift.set(0);
      dotDrift.set(
        withRepeat(
          withTiming(1, {
            duration: warm === "ultra" ? DOT_DRIFT_ULTRA_MS : DOT_DRIFT_MAX_MS,
            easing: Easing.linear,
          }),
          -1,
          false,
        ),
      );
    } else {
      if (reducedMotion) {
        safeCancelAnimation(thermalIntensity);
        safeCancelAnimation(waveProgress);
        safeCancelAnimation(shimmerOpacity);
        safeCancelAnimation(dotDrift);
        thermalIntensity.set(0);
        shimmerOpacity.set(0);
        return;
      }

      thermalIntensity.set(
        withTiming(0, {
          duration: COOLDOWN_MS,
          easing: EASE_OUT,
          ...REDUCE_MOTION_OPT,
        }),
      );
      shimmerOpacity.set(
        withTiming(0, {
          duration: COOLDOWN_MS,
          easing: EASE_OUT,
          ...REDUCE_MOTION_OPT,
        }),
      );
      coolDownTimer = setTimeout(() => {
        safeCancelAnimation(waveProgress);
        safeCancelAnimation(dotDrift);
        waveProgress.set(0);
        dotDrift.set(0);
        setTracked((current) =>
          current.warm === null ? { ...current, renderedWarm: null } : current,
        );
      }, COOLDOWN_MS + 20);
    }

    return () => {
      if (coolDownTimer) clearTimeout(coolDownTimer);
    };
  }, [
    warm,
    reducedMotion,
    thermalIntensity,
    waveProgress,
    shimmerOpacity,
    dotDrift,
  ]);

  useEffect(() => {
    return () => {
      safeCancelAnimation(waveProgress);
      safeCancelAnimation(shimmerOpacity);
      safeCancelAnimation(dotDrift);
      safeCancelAnimation(igniteScale);
      safeCancelAnimation(igniteOpacity);
      safeCancelAnimation(thermalIntensity);
    };
  }, [
    waveProgress,
    shimmerOpacity,
    dotDrift,
    igniteScale,
    igniteOpacity,
    thermalIntensity,
  ]);

  const commitIndex = useCallback(
    (nextIndex: number) => {
      const nextOption = options[nextIndex];
      if (!nextOption) return;
      const nextWarm = effortWarmTone(nextOption.value);
      if (nextWarm) {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      } else {
        void Haptics.selectionAsync();
      }
      onChange(nextOption.value);
    },
    [options, onChange],
  );

  const pan = useMemo(
    () =>
      Gesture.Pan()
        .activeOffsetX([-6, 6])
        .failOffsetY([-14, 14])
        .onStart((event) => {
          const width = trackWidthSV.get() - TRACK_INSET * 2;
          const total = Math.max(1, countSV.get());
          if (width <= 0) return;
          dragging.set(true);
          const sw = width / total;
          const rel = Math.max(0, Math.min(width - 0.01, event.x - TRACK_INSET));
          const idx = Math.max(0, Math.min(total - 1, Math.floor(rel / sw)));
          thumbX.set(Math.max(0, Math.min(width - sw, rel - sw / 2)));
          if (idx !== lastIndexSV.get()) {
            lastIndexSV.set(idx);
            scheduleOnRN(commitIndex, idx);
          }
        })
        .onUpdate((event) => {
          const width = trackWidthSV.get() - TRACK_INSET * 2;
          const total = Math.max(1, countSV.get());
          if (width <= 0) return;
          if (!dragging.get()) dragging.set(true);
          const sw = width / total;
          const rel = Math.max(0, Math.min(width - 0.01, event.x - TRACK_INSET));
          const idx = Math.max(0, Math.min(total - 1, Math.floor(rel / sw)));
          thumbX.set(Math.max(0, Math.min(width - sw, rel - sw / 2)));
          if (idx !== lastIndexSV.get()) {
            lastIndexSV.set(idx);
            scheduleOnRN(commitIndex, idx);
          }
        })
        .onEnd((event) => {
          const width = trackWidthSV.get() - TRACK_INSET * 2;
          const total = Math.max(1, countSV.get());
          dragging.set(false);
          if (width <= 0) return;
          const sw = width / total;
          const idx = Math.max(0, Math.min(total - 1, lastIndexSV.get()));
          const target = idx * sw;
          thumbX.set(
            withSpring(target, {
              ...THUMB_SPRING,
              velocity: Math.max(-700, Math.min(700, event.velocityX * 0.35)),
            }),
          );
        })
        .onFinalize(() => {
          if (!dragging.get()) return;
          dragging.set(false);
          const width = trackWidthSV.get() - TRACK_INSET * 2;
          const total = Math.max(1, countSV.get());
          if (width <= 0) return;
          const sw = width / total;
          const idx = Math.max(0, Math.min(total - 1, lastIndexSV.get()));
          thumbX.set(withSpring(idx * sw, THUMB_SPRING));
        }),
    [commitIndex, countSV, dragging, lastIndexSV, thumbX, trackWidthSV],
  );

  const thumbStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: thumbX.get() }],
    opacity: trackWidthSV.get() > 0 ? 1 : 0,
  }));

  const flowWrapStyle = useAnimatedStyle(() => ({
    opacity: thermalIntensity.get(),
  }));

  const waveSweepStyle = useAnimatedStyle(() => {
    const w = trackWidthSV.get();
    if (w <= 0) return { opacity: 0 };
    const waveW = w * 0.65;
    const p = waveProgress.get();
    const tx = interpolate(p, [0, 1], [-waveW * 1.15, w + waveW * 0.55]);
    const op = interpolate(p, [0, 0.18, 0.82, 1], [0.25, 1, 1, 0.25]);
    return {
      width: waveW,
      opacity: op * thermalIntensity.get(),
      transform: [{ translateX: tx }],
    };
  });

  const ignitionStyle = useAnimatedStyle(() => {
    const w = trackWidthSV.get();
    if (w <= 0) return { opacity: 0 };
    const rippleW = w * 1.9;
    const cx = igniteCenterX.get() || w * 0.75;
    return {
      width: rippleW,
      left: cx - rippleW / 2,
      opacity: igniteOpacity.get(),
      transform: [{ scaleX: igniteScale.get() }],
    };
  });

  const shimmerStyle = useAnimatedStyle(() => {
    const d = dotDrift.get();
    return {
      opacity: shimmerOpacity.get(),
      transform: [
        { translateX: d * 14 },
        { translateY: -d * 7 },
      ],
    };
  });

  const onTrackLayout = (event: LayoutChangeEvent) => {
    const width = event.nativeEvent.layout.width;
    if (width <= 0 || Math.abs(width - trackWidth) < 0.5) return;
    setTrackWidth(width);
    trackWidthSV.set(width);
    const sw = (width - TRACK_INSET * 2) / count;
    thumbX.set(selectedIndex * sw);
  };

  const trackWarmStyle =
    warm === "max"
      ? {
          borderColor:
            scheme === "dark"
              ? "rgba(245, 165, 36, 0.36)"
              : withAlpha(maxColor, 0.38),
          backgroundColor:
            scheme === "dark" ? "#100D08" : withAlpha(maxColor, 0.08),
        }
      : warm === "ultra"
        ? {
            borderColor:
              scheme === "dark"
                ? "rgba(183, 139, 250, 0.44)"
                : withAlpha(ultraColor, 0.38),
            backgroundColor:
              scheme === "dark" ? "#0E0B14" : withAlpha(ultraColor, 0.08),
          }
        : null;

  const inactiveStopColor =
    warm === "max"
      ? scheme === "dark"
        ? "rgba(245, 198, 120, 0.62)"
        : withAlpha(maxColor, 0.72)
      : warm === "ultra"
        ? scheme === "dark"
          ? "rgba(206, 184, 255, 0.64)"
          : withAlpha(ultraColor, 0.72)
        : colors.muted;

  const activeLayerWarm = warm ?? (reducedMotion ? null : tracked.renderedWarm);

  return (
    <View
      style={styles.root}
      onStartShouldSetResponder={() => true}
    >
      <View style={styles.header}>
        <Text style={styles.label}>{label}</Text>
        <View style={styles.valueRow}>
          {whisper ? (
            <View style={styles.whisperBadge}>
              <Text style={styles.whisperText} numberOfLines={1}>
                {whisper}
              </Text>
            </View>
          ) : null}
          <Text style={[styles.liveValue, { color: toneColor }]}>
            {activeOption?.label ?? value}
          </Text>
        </View>
      </View>

      <GestureDetector gesture={pan}>
        <View
          accessibilityRole="adjustable"
          accessibilityLabel={label}
          accessibilityValue={{
            min: 0,
            max: count - 1,
            now: selectedIndex,
            text: activeOption?.label ?? value,
          }}
          onStartShouldSetResponder={() => true}
          onLayout={onTrackLayout}
          style={[
            styles.track,
            compact && styles.trackCompact,
            {
              backgroundColor:
                scheme === "dark" ? "#0A0C10" : colors.surfaceRaised,
              borderColor: safeContentAlpha(scheme, 0.1),
            },
            trackWarmStyle,
          ]}
        >
          {/* Layer 1: Whole-Row Thermal Floor, Top Specular Rim & Sweeping Light Wave */}
          {activeLayerWarm ? (
            <Animated.View
              pointerEvents="none"
              style={[styles.thermalLayer, flowWrapStyle]}
            >
              <LinearGradient
                colors={FLOOR_GRADIENT[activeLayerWarm]}
                start={{ x: 0, y: 0.5 }}
                end={{ x: 1, y: 0.5 }}
                style={StyleSheet.absoluteFill}
              />
              <LinearGradient
                colors={RIM_GRADIENT[activeLayerWarm]}
                start={{ x: 0, y: 0.5 }}
                end={{ x: 1, y: 0.5 }}
                style={styles.thermalTopRim}
              />
              {!reducedMotion ? (
                <Animated.View
                  pointerEvents="none"
                  style={[styles.waveBand, waveSweepStyle]}
                >
                  <LinearGradient
                    colors={WAVE_GRADIENT[activeLayerWarm]}
                    start={{ x: 0, y: 0.5 }}
                    end={{ x: 1, y: 0.5 }}
                    style={StyleSheet.absoluteFill}
                  />
                </Animated.View>
              ) : null}
            </Animated.View>
          ) : null}

          {/* Layer 1b: 620ms Outward Ignition Wash on Max / Ultra Entry */}
          {activeLayerWarm && !reducedMotion ? (
            <Animated.View
              pointerEvents="none"
              style={[styles.ignitionRipple, ignitionStyle]}
            >
              <LinearGradient
                colors={IGNITE_GRADIENT[activeLayerWarm]}
                start={{ x: 0, y: 0.5 }}
                end={{ x: 1, y: 0.5 }}
                style={StyleSheet.absoluteFill}
              />
            </Animated.View>
          ) : null}

          {/* Layer 2: Critically Near-Damped Spring Thumb + Drifting Micro-Dot Lattice */}
          {segWidth > 0 ? (
            <Animated.View
              pointerEvents="none"
              style={[
                styles.thumb,
                {
                  width: segWidth,
                  backgroundColor:
                    scheme === "dark"
                      ? "rgba(255, 255, 255, 0.14)"
                      : colors.surface,
                  borderColor:
                    scheme === "dark"
                      ? "rgba(255, 255, 255, 0.22)"
                      : safeContentAlpha(scheme, 0.14),
                },
                warm === "max" && {
                  backgroundColor: withAlpha(maxColor, 0.22),
                  borderColor: withAlpha(maxColor, 0.56),
                },
                warm === "ultra" && {
                  backgroundColor: withAlpha(ultraColor, 0.24),
                  borderColor: withAlpha(ultraColor, 0.6),
                },
                thumbStyle,
              ]}
            >
              {warm ? (
                <>
                  <LinearGradient
                    colors={THUMB_SHEEN_GRADIENT[warm]}
                    start={{ x: 0, y: 0 }}
                    end={{ x: 0, y: 1 }}
                    style={StyleSheet.absoluteFill}
                  />
                  <Animated.View
                    pointerEvents="none"
                    style={[styles.shimmerGrid, shimmerStyle]}
                  >
                    {SHIMMER_DOTS.map((dot) => (
                      <View
                        key={dot.key}
                        style={[
                          styles.shimmerDot,
                          {
                            left: `${dot.left}%`,
                            top: `${dot.top}%`,
                            backgroundColor:
                              warm === "ultra"
                                ? scheme === "dark"
                                  ? "rgba(222, 204, 255, 0.85)"
                                  : ultraColor
                                : scheme === "dark"
                                  ? "rgba(255, 214, 130, 0.82)"
                                  : maxColor,
                          },
                        ]}
                      />
                    ))}
                  </Animated.View>
                </>
              ) : null}
            </Animated.View>
          ) : null}

          {/* Layer 3: Interactive Effort Stops with 35ms-Staggered Pulse */}
          {options.map((option, idx) => {
            const active = idx === selectedIndex;
            const optWarm = effortWarmTone(option.value);
            const activeTint =
              optWarm === "ultra"
                ? scheme === "dark"
                  ? "#DFC8FF"
                  : ultraColor
                : optWarm === "max"
                  ? scheme === "dark"
                    ? "#FFD07A"
                    : maxColor
                  : neutralStrong;
            const pulseDelay =
              warm !== null && tracked.ignitionSeq > 0
                ? Math.abs(idx - tracked.originIndex) * STOP_STAGGER_MS
                : 0;
            return (
              <ScrubberStop
                key={option.value}
                accessibilityLabel={`${label}: ${option.label}`}
                shortLabel={shortEffortLabel(option.value, option.label, count)}
                active={active}
                activeColor={activeTint}
                inactiveColor={inactiveStopColor}
                ignitionSeq={warm !== null ? tracked.ignitionSeq : 0}
                pulseDelayMs={pulseDelay}
                reducedMotion={reducedMotion}
                onSelect={() => {
                  if (idx === selectedIndex) return;
                  lastIndexSV.set(idx);
                  if (segWidth > 0) {
                    thumbX.set(
                      reducedMotion
                        ? idx * segWidth
                        : withSpring(idx * segWidth, THUMB_SPRING),
                    );
                  }
                  commitIndex(idx);
                }}
              />
            );
          })}
        </View>
      </GestureDetector>
    </View>
  );
}

function ScrubberStop({
  accessibilityLabel,
  shortLabel,
  active,
  activeColor,
  inactiveColor,
  ignitionSeq,
  pulseDelayMs,
  reducedMotion,
  onSelect,
}: {
  accessibilityLabel: string;
  shortLabel: string;
  active: boolean;
  activeColor: string;
  inactiveColor: string;
  ignitionSeq: number;
  pulseDelayMs: number;
  reducedMotion: boolean;
  onSelect: () => void;
}) {
  const styles = useStyles();
  const pulseScale = useSharedValue(1);

  useEffect(() => {
    if (ignitionSeq <= 0 || reducedMotion) {
      safeCancelAnimation(pulseScale);
      pulseScale.set(1);
      return;
    }
    safeCancelAnimation(pulseScale);
    pulseScale.set(1);
    pulseScale.set(
      safeWithDelay(
        pulseDelayMs,
        withSequence(
          withTiming(1.085, {
            duration: 165,
            easing: EASE_OUT,
            ...REDUCE_MOTION_OPT,
          }),
          withTiming(1, {
            duration: 275,
            easing: EASE_OUT,
            ...REDUCE_MOTION_OPT,
          }),
        ),
      ),
    );
    return () => {
      safeCancelAnimation(pulseScale);
    };
  }, [ignitionSeq, pulseDelayMs, reducedMotion, pulseScale]);

  const labelAnim = useAnimatedStyle(() => ({
    transform: [{ scale: pulseScale.get() }],
  }));

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected: active }}
      hitSlop={STOP_HIT_SLOP}
      onPressIn={(event) => {
        event?.stopPropagation?.();
      }}
      onPress={(event) => {
        event?.stopPropagation?.();
        onSelect();
      }}
      style={styles.stop}
    >
      <Animated.View style={labelAnim}>
        <Text
          numberOfLines={1}
          style={[
            styles.stopText,
            { color: active ? activeColor : inactiveColor },
            active && styles.stopTextActive,
          ]}
        >
          {shortLabel}
        </Text>
      </Animated.View>
    </Pressable>
  );
}

// Deterministic micro-grid echoes desktop's EffortTileShimmer inside the hot thumb.
const SHIMMER_DOTS = Array.from({ length: 18 }, (_, i) => ({
  key: i,
  left: 8 + (i % 6) * 16,
  top: 20 + Math.floor(i / 6) * 28,
})).filter((_, i) => (i * 7 + 3) % 10 < 7);

const useStyles = themedStyles((colors) => ({
  root: {
    gap: 7,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 2,
  },
  label: {
    color: colors.muted,
    fontSize: 12,
    fontWeight: "600",
    letterSpacing: 0.1,
  },
  valueRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    flexShrink: 1,
  },
  whisperBadge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
    backgroundColor: colors.fill,
    maxWidth: 160,
  },
  whisperText: {
    color: colors.muted,
    fontSize: 11,
    fontWeight: "500",
  },
  liveValue: {
    fontSize: 12.5,
    fontWeight: "600",
  },
  track: {
    position: "relative",
    height: 38,
    borderRadius: 12,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    padding: TRACK_INSET,
    overflow: "hidden",
  },
  trackCompact: {
    height: 32,
    borderRadius: 10,
  },
  thermalLayer: {
    ...StyleSheet.absoluteFill,
    zIndex: 1,
    overflow: "hidden",
  },
  thermalTopRim: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    height: 1,
  },
  waveBand: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: 0,
  },
  ignitionRipple: {
    position: "absolute",
    top: -10,
    bottom: -10,
    zIndex: 1,
  },
  thumb: {
    position: "absolute",
    top: TRACK_INSET,
    bottom: TRACK_INSET,
    left: TRACK_INSET,
    zIndex: 2,
    borderRadius: 9,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
    ...(Platform.OS === "ios"
      ? {
          shadowColor: "#000",
          shadowOffset: { width: 0, height: 1 },
          shadowOpacity: 0.24,
          shadowRadius: 3,
        }
      : {}),
  },
  shimmerGrid: {
    position: "absolute",
    top: -8,
    bottom: -8,
    left: -14,
    right: -14,
  },
  shimmerDot: {
    position: "absolute",
    width: 2.5,
    height: 2.5,
    borderRadius: 1.25,
  },
  stop: {
    flex: 1,
    height: "100%",
    alignItems: "center",
    justifyContent: "center",
    zIndex: 3,
  },
  stopText: {
    fontSize: 11.5,
    fontWeight: "500",
  },
  stopTextActive: {
    fontWeight: "600",
  },
}));
