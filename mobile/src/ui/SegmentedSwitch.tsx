import * as Haptics from "expo-haptics";
import { useEffect, useState, type ReactNode } from "react";
import { Platform, Pressable, Text, View, type LayoutChangeEvent } from "react-native";
import Animated, {
  interpolate,
  ReduceMotion,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";

import { LiquidView } from "./LiquidView";
import {
  contentAlpha,
  TABULAR_NUMS,
  themedStyles,
  useColors,
  useScheme,
  withAlpha,
  type Scheme,
} from "./theme";

export type SegmentedSwitchItem<T extends string> = {
  value: T;
  label: string;
  icon: ReactNode;
  /** Optional compact tabular badge count shown when > 0. */
  badge?: number;
  /** Renders the badge with amber caution tint instead of neutral translucent ink. */
  badgeUrgent?: boolean;
  /** Full accessibility label override (defaults to label + badge count when present). */
  accessibilityLabel?: string;
};

const HEIGHT = 44;
const INSET = 4;
const ICON_ONLY_HEIGHT = 38;
const ICON_ONLY_INSET = 3;
const ICON_ONLY_THUMB = ICON_ONLY_HEIGHT - ICON_ONLY_INSET * 2; // 32pt
const ICON_ONLY_SEGMENT_WIDTH = 54;
const PAD_COLLAPSED = 12;
const PAD_EXPANDED = 16;
const GAP = 8;
/** Unselected icons dim back so the selected segment reads first. */
const ICON_DIMMED = 0.5;
/** Long project names cut off with an ellipsis rather than stretching the switch. */
const LABEL_MAX = 120;
const REDUCED_MOTION_MS = 120;
const SPRING_CONFIG = {
  duration: 240,
  dampingRatio: 1.0,
  ...(ReduceMotion?.System !== undefined ? { reduceMotion: ReduceMotion.System } : {}),
};

const useSafeReducedMotion: () => boolean =
  typeof useReducedMotion === "function" ? useReducedMotion : () => false;

const useSafeScheme: () => Scheme =
  typeof useScheme === "function" ? useScheme : () => "dark";

/**
 * Widths measured by any switch, by what was measured, so one that mounts
 * again (each time its screen opens) is its full size from the first frame
 * rather than growing into it as it measures, mid fade in.
 */
const measured = new Map<string, number>();
const iconKey = (value: string) => `icon:${value}`;
const labelKey = (label: string) => `label:${label}`;

/** How selected segment `index` is at `progress`: 1 on it, 0 a segment or more away. */
function activeness(progress: number, index: number) {
  "worklet";
  return Math.max(0, 1 - Math.abs(progress - index));
}

function segmentAccessibilityLabel<T extends string>(segment: SegmentedSwitchItem<T>): string {
  if (segment.accessibilityLabel) return segment.accessibilityLabel;
  if (segment.badge && segment.badge > 0) {
    return segment.badgeUrgent
      ? `${segment.label}, ${segment.badge} needs attention`
      : `${segment.label}, ${segment.badge}`;
  }
  return segment.label;
}

function formatBadge(count: number): string {
  return count > 99 ? "99+" : String(count);
}

/**
 * Glass segmented control: a lighter thumb slides behind the selected segment.
 * Supports two modes:
 * - Default (`iconOnly = false`): unselected segments show only their icon; the
 *   selected one reveals its label.
 * - Icon-only (`iconOnly = true`): compact 38pt Obsidian Liquid Glass capsule with
 *   32pt symmetric inner thumb, icons only, and optional compact tabular badges.
 * Everything follows one continuous `progress` (the selected index), so a parent
 * that pages its content by swipe can pass its own and the thumb moves 1:1 with
 * the finger. Without one, a tap animates with a critically damped spring.
 */
export function SegmentedSwitch<T extends string>({
  segments,
  value,
  onChange,
  progress: external,
  iconOnly = false,
}: {
  segments: SegmentedSwitchItem<T>[];
  value: T;
  onChange: (value: T) => void;
  progress?: SharedValue<number>;
  iconOnly?: boolean;
}) {
  const styles = useStyles();
  const reducedMotion = useSafeReducedMotion();
  const selectedIndex = Math.max(
    0,
    segments.findIndex((segment) => segment.value === value),
  );
  const own = useSharedValue(selectedIndex);
  useEffect(() => {
    if (external) return;
    if (reducedMotion || typeof withSpring !== "function") {
      own.set(withTiming(selectedIndex, { duration: REDUCED_MOTION_MS }));
    } else {
      own.set(withSpring(selectedIndex, SPRING_CONFIG));
    }
  }, [external, own, selectedIndex, reducedMotion]);
  const progress = external ?? own;

  // Natural widths for label-expanding mode, so each segment's width is a function of progress alone.
  const [iconWidths, setIconWidths] = useState<number[]>(() =>
    known(segments.map((segment) => iconKey(segment.value))),
  );
  const [labelWidths, setLabelWidths] = useState<number[]>(() =>
    known(segments.map((segment) => labelKey(segment.label))),
  );
  const measure = (set: typeof setIconWidths, index: number, key: string) => (event: LayoutChangeEvent) => {
    const width = Math.ceil(event.nativeEvent.layout.width);
    measured.set(key, width);
    set((prev) => {
      if (prev[index] === width) return prev;
      const next = [...prev];
      next[index] = width;
      return next;
    });
  };

  const count = segments.length;
  const thumbStyle = useAnimatedStyle(() => {
    const maxIndex = Math.max(0, count - 1);
    const p = Math.min(maxIndex, Math.max(0, progress.get()));
    if (iconOnly) {
      return {
        opacity: count > 0 ? 1 : 0,
        transform: [{ translateX: p * ICON_ONLY_SEGMENT_WIDTH }],
        width: ICON_ONLY_SEGMENT_WIDTH,
      };
    }
    const widths: number[] = [];
    for (let i = 0; i < count; i++) {
      const a = activeness(p, i);
      const pad = PAD_COLLAPSED + (PAD_EXPANDED - PAD_COLLAPSED) * a;
      widths.push(pad * 2 + (iconWidths[i] ?? 0) + ((labelWidths[i] ?? 0) + GAP) * a);
    }
    const from = Math.min(maxIndex, Math.floor(p));
    const to = Math.min(maxIndex, from + 1);
    const t = p - from;
    let left = 0;
    for (let i = 0; i < from; i++) left += widths[i] ?? 0;
    const fromW = widths[from] ?? 0;
    const toW = widths[to] ?? fromW;
    return {
      opacity: iconWidths.length === count ? 1 : 0,
      transform: [{ translateX: left + fromW * t }],
      width: fromW * (1 - t) + toW * t,
    };
  });

  return (
    <LiquidView
      // Android's native title container fills the available header width.
      // Keep the glass at the segments' natural width inside that container.
      style={Platform.OS === "android" ? styles.compact : undefined}
      innerStyle={iconOnly ? styles.trackIconOnly : styles.track}
    >
      <View style={iconOnly ? styles.rowIconOnly : styles.row}>
        <Animated.View
          pointerEvents="none"
          style={[iconOnly ? styles.thumbIconOnly : styles.thumb, thumbStyle]}
        />
        {segments.map((segment, index) => (
          <Segment
            key={segment.value}
            index={index}
            progress={progress}
            segment={segment}
            iconOnly={iconOnly}
            labelWidth={labelWidths[index] ?? 0}
            selected={index === selectedIndex}
            onIconLayout={measure(setIconWidths, index, iconKey(segment.value))}
            onLabelLayout={measure(setLabelWidths, index, labelKey(segment.label))}
            onPress={() => {
              if (index === selectedIndex) return;
              void Haptics.selectionAsync();
              onChange(segment.value);
            }}
          />
        ))}
      </View>
    </LiquidView>
  );
}

/** The widths already measured for `keys`; empty unless all of them are. */
function known(keys: string[]) {
  const widths = keys.map((key) => measured.get(key));
  return widths.every((width) => width !== undefined) ? (widths as number[]) : [];
}

function SegmentBadge({
  count,
  urgent,
  selected,
}: {
  count: number;
  urgent: boolean;
  selected: boolean;
}) {
  const colors = useColors();
  const scheme = useSafeScheme();
  const styles = useStyles();
  const neutralBg =
    typeof contentAlpha === "function"
      ? contentAlpha(scheme, selected ? 0.2 : 0.14)
      : "rgba(235, 235, 235, 0.14)";
  const urgentBg =
    typeof withAlpha === "function" && colors.caution
      ? withAlpha(colors.caution, 0.18)
      : "rgba(245, 165, 36, 0.18)";
  return (
    <View
      testID={urgent ? "segment-badge-urgent" : "segment-badge"}
      style={[
        styles.badge,
        { backgroundColor: urgent ? urgentBg : neutralBg },
      ]}
    >
      <Text
        style={[
          styles.badgeText,
          { color: urgent ? (colors.caution ?? "#F5A524") : colors.content },
        ]}
        numberOfLines={1}
        maxFontSizeMultiplier={1.35}
      >
        {formatBadge(count)}
      </Text>
    </View>
  );
}

function Segment<T extends string>({
  index,
  progress,
  segment,
  iconOnly,
  labelWidth,
  selected,
  onIconLayout,
  onLabelLayout,
  onPress,
}: {
  index: number;
  progress: SharedValue<number>;
  segment: SegmentedSwitchItem<T>;
  iconOnly: boolean;
  labelWidth: number;
  selected: boolean;
  onIconLayout: (event: LayoutChangeEvent) => void;
  onLabelLayout: (event: LayoutChangeEvent) => void;
  onPress: () => void;
}) {
  const styles = useStyles();
  const segmentStyle = useAnimatedStyle(() => {
    if (iconOnly) return {};
    return {
      paddingHorizontal:
        PAD_COLLAPSED + (PAD_EXPANDED - PAD_COLLAPSED) * activeness(progress.get(), index),
    };
  });
  const iconStyle = useAnimatedStyle(() => ({
    opacity: interpolate(activeness(progress.get(), index), [0, 1], [ICON_DIMMED, 1]),
  }));
  // The label sits at its natural width inside a window that opens with the
  // segment, so it's uncovered rather than squeezed. It fades in over the back
  // half of the opening, once there's room for it, and out over the front half.
  const labelStyle = useAnimatedStyle(() => {
    if (iconOnly) return {};
    const a = activeness(progress.get(), index);
    return {
      width: (labelWidth + GAP) * a,
      opacity: interpolate(a, [0.4, 1], [0, 1], "clamp"),
    };
  });

  const hasBadge = typeof segment.badge === "number" && segment.badge > 0;
  const a11yLabel = segmentAccessibilityLabel(segment);

  if (iconOnly) {
    return (
      <Pressable
        accessibilityRole="tab"
        accessibilityLabel={a11yLabel}
        accessibilityState={{ selected }}
        hitSlop={{ top: 6, bottom: 6 }}
        onPress={onPress}
      >
        <View style={styles.segmentIconOnly}>
          <Animated.View style={iconStyle}>{segment.icon}</Animated.View>
          {hasBadge ? (
            <SegmentBadge
              count={segment.badge!}
              urgent={Boolean(segment.badgeUrgent)}
              selected={selected}
            />
          ) : null}
        </View>
      </Pressable>
    );
  }

  return (
    <Pressable
      accessibilityRole="tab"
      accessibilityLabel={a11yLabel}
      accessibilityState={{ selected }}
      onPress={onPress}
    >
      <Animated.View style={[styles.segment, segmentStyle]}>
        <Animated.View onLayout={onIconLayout} style={iconStyle}>
          {segment.icon}
        </Animated.View>
        <Animated.View style={[styles.labelWindow, labelStyle]}>
          <View style={styles.labelMeasure}>
            <Animated.Text
              onLayout={onLabelLayout}
              numberOfLines={1}
              ellipsizeMode="tail"
              style={styles.label}
            >
              {segment.label}
            </Animated.Text>
          </View>
        </Animated.View>
        {hasBadge ? (
          <SegmentBadge
            count={segment.badge!}
            urgent={Boolean(segment.badgeUrgent)}
            selected={selected}
          />
        ) : null}
      </Animated.View>
    </Pressable>
  );
}

const useStyles = themedStyles((colors) => ({
  compact: {
    alignSelf: "center",
  },
  track: {
    height: HEIGHT,
    padding: INSET,
  },
  trackIconOnly: {
    height: ICON_ONLY_HEIGHT,
    padding: ICON_ONLY_INSET,
  },
  row: {
    flexDirection: "row",
    height: HEIGHT - INSET * 2,
  },
  rowIconOnly: {
    flexDirection: "row",
    height: ICON_ONLY_THUMB,
  },
  thumb: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: 0,
    borderRadius: (HEIGHT - INSET * 2) / 2,
    borderCurve: "continuous",
    backgroundColor: colors.thumb,
  },
  thumbIconOnly: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: 0,
    borderRadius: ICON_ONLY_THUMB / 2,
    borderCurve: "continuous",
    backgroundColor: colors.thumb,
  },
  segment: {
    height: HEIGHT - INSET * 2,
    flexDirection: "row",
    alignItems: "center",
  },
  segmentIconOnly: {
    width: ICON_ONLY_SEGMENT_WIDTH,
    height: ICON_ONLY_THUMB,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
  },
  labelWindow: {
    height: "100%",
    overflow: "hidden",
  },
  // Wide enough for any label, so the text lays out at its natural width
  // whatever the window around it is doing.
  labelMeasure: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: GAP,
    width: LABEL_MAX + 1,
    flexDirection: "row",
    alignItems: "center",
  },
  label: {
    maxWidth: LABEL_MAX,
    color: colors.content,
    fontSize: 15,
    fontWeight: "600",
  },
  badge: {
    minWidth: 16,
    height: 16,
    paddingHorizontal: 4,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
  },
  badgeText: {
    fontSize: 10,
    fontWeight: "700",
    ...(TABULAR_NUMS ?? ({ fontVariant: ["tabular-nums"] } as typeof TABULAR_NUMS)),
  },
}));
