import * as Haptics from "expo-haptics";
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
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withSequence,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";

import { themedStyles, useColors, useScheme, withAlpha } from "@/ui/theme";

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
const EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1);

/**
 * Tactile segmented effort scrubber with 1:1 horizontal finger tracking,
 * discrete detent stops, spring velocity handoff, causal haptic ticks, and
 * subtle thermal shimmer on Max (amber) and Ultra (violet) tiers.
 */
export function EffortScrubber({
  label,
  options,
  value,
  whisper,
  onChange,
}: {
  label: string;
  options: { value: string; label: string }[];
  value: string;
  /** Optional ephemeral adaptation notice (e.g. "Adapted to XHigh"). */
  whisper?: string | null;
  onChange: (value: string) => void;
}) {
  const colors = useColors();
  const scheme = useScheme();
  const styles = useStyles();
  const reducedMotion = useReducedMotion();

  const count = Math.max(1, options.length);
  const selectedIndex = Math.max(
    0,
    options.findIndex((option) => option.value === value),
  );
  const activeOption = options[selectedIndex];
  const warm = effortWarmTone(activeOption?.value);
  const ultraColor = scheme === "dark" ? "#b78bfa" : "#7c3aed";
  const toneColor =
    warm === "ultra"
      ? ultraColor
      : warm === "max"
        ? colors.caution
        : colors.accent;

  const [trackWidth, setTrackWidth] = useState(0);
  const trackWidthSV = useSharedValue(0);
  const thumbX = useSharedValue(0);
  const dragging = useSharedValue(false);
  const lastIndexSV = useSharedValue(selectedIndex);
  const countSV = useSharedValue(count);
  const shimmerOpacity = useSharedValue(0.28);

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
      thumbX.set(
        withSpring(target, {
          duration: 260,
          dampingRatio: 0.88,
          reduceMotion: ReduceMotion.System,
        }),
      );
    }
  }, [selectedIndex, segWidth, reducedMotion, thumbX, dragging, lastIndexSV]);

  // Subtle thermal pulse inside hot (Max / Ultra) thumb; static when reduced motion is on.
  useEffect(() => {
    if (!warm || reducedMotion) {
      shimmerOpacity.set(warm ? 0.34 : 0);
      return;
    }
    shimmerOpacity.set(
      withRepeat(
        withSequence(
          withTiming(0.56, {
            duration: warm === "ultra" ? 950 : 1250,
            easing: Easing.inOut(Easing.ease),
          }),
          withTiming(0.22, {
            duration: warm === "ultra" ? 950 : 1250,
            easing: Easing.inOut(Easing.ease),
          }),
        ),
        -1,
        false,
      ),
    );
  }, [warm, reducedMotion, shimmerOpacity]);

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
        .onBegin((event) => {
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
              duration: 240,
              dampingRatio: 0.84,
              velocity: Math.max(-700, Math.min(700, event.velocityX * 0.35)),
              reduceMotion: ReduceMotion.System,
            }),
          );
        })
        .onFinalize(() => {
          dragging.set(false);
        }),
    [commitIndex, countSV, dragging, lastIndexSV, thumbX, trackWidthSV],
  );

  const thumbStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: thumbX.get() }],
    opacity: trackWidthSV.get() > 0 ? 1 : 0,
  }));

  const shimmerStyle = useAnimatedStyle(() => ({
    opacity: shimmerOpacity.get(),
  }));

  const onTrackLayout = (event: LayoutChangeEvent) => {
    const width = event.nativeEvent.layout.width;
    if (width <= 0 || Math.abs(width - trackWidth) < 0.5) return;
    setTrackWidth(width);
    trackWidthSV.set(width);
    const sw = (width - TRACK_INSET * 2) / count;
    thumbX.set(selectedIndex * sw);
  };

  return (
    <View style={styles.root}>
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
          onLayout={onTrackLayout}
          style={styles.track}
        >
          {segWidth > 0 ? (
            <Animated.View
              pointerEvents="none"
              style={[
                styles.thumb,
                { width: segWidth },
                warm === "max" && {
                  backgroundColor: withAlpha(colors.caution, 0.2),
                  borderColor: withAlpha(colors.caution, 0.45),
                },
                warm === "ultra" && {
                  backgroundColor: withAlpha(ultraColor, 0.22),
                  borderColor: withAlpha(ultraColor, 0.48),
                },
                thumbStyle,
              ]}
            >
              {warm ? (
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
                          backgroundColor: toneColor,
                        },
                      ]}
                    />
                  ))}
                </Animated.View>
              ) : null}
            </Animated.View>
          ) : null}

          {options.map((option, idx) => {
            const active = idx === selectedIndex;
            const optWarm = effortWarmTone(option.value);
            const activeTint =
              optWarm === "ultra"
                ? ultraColor
                : optWarm === "max"
                  ? colors.caution
                  : colors.content;
            return (
              <Pressable
                key={option.value}
                accessibilityRole="button"
                accessibilityLabel={`${label}: ${option.label}`}
                accessibilityState={{ selected: active }}
                onPress={() => {
                  if (idx === selectedIndex) return;
                  lastIndexSV.set(idx);
                  if (segWidth > 0) {
                    thumbX.set(
                      withTiming(idx * segWidth, {
                        duration: 200,
                        easing: EASE_OUT,
                        reduceMotion: ReduceMotion.System,
                      }),
                    );
                  }
                  commitIndex(idx);
                }}
                style={styles.stop}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    styles.stopText,
                    active && [styles.stopTextActive, { color: activeTint }],
                  ]}
                >
                  {shortEffortLabel(option.value, option.label, count)}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </GestureDetector>
    </View>
  );
}

// Deterministic micro-grid echoes desktop's EffortTileShimmer inside the hot thumb.
const SHIMMER_DOTS = Array.from({ length: 18 }, (_, i) => ({
  key: i,
  left: 10 + (i % 6) * 15.5,
  top: 22 + Math.floor(i / 6) * 28,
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
    fontSize: 13,
    fontWeight: "600",
  },
  track: {
    position: "relative",
    height: 38,
    borderRadius: 12,
    borderCurve: "continuous",
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.stroke,
    flexDirection: "row",
    alignItems: "center",
    padding: TRACK_INSET,
    overflow: "hidden",
  },
  thumb: {
    position: "absolute",
    top: TRACK_INSET,
    bottom: TRACK_INSET,
    left: TRACK_INSET,
    borderRadius: 9,
    borderCurve: "continuous",
    backgroundColor: colors.surfaceRaised,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: withAlpha(colors.content, 0.14),
    overflow: "hidden",
    ...(Platform.OS === "ios"
      ? {
          shadowColor: "#000",
          shadowOffset: { width: 0, height: 1 },
          shadowOpacity: 0.2,
          shadowRadius: 3,
        }
      : {}),
  },
  shimmerGrid: {
    ...StyleSheet.absoluteFill,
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
    zIndex: 2,
  },
  stopText: {
    color: colors.muted,
    fontSize: 11.5,
    fontWeight: "500",
  },
  stopTextActive: {
    fontWeight: "600",
  },
}));
