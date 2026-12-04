import * as Haptics from "expo-haptics";
import { useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import {
  useAnimatedReaction,
  useReducedMotion,
  type SharedValue,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";

import { LiquidView } from "./LiquidView";
import {
  contentAlpha,
  TABULAR_NUMS,
  themedStyles,
  useColors,
  useScheme,
  withAlpha,
  type Palette,
  type Scheme,
} from "./theme";

export type SegmentedSwitchItem<T extends string> = {
  value: T;
  label: string;
  icon: ReactNode;
  badge?: number;
  badgeUrgent?: boolean;
  accessibilityLabel?: string;
};

const ICON_ONLY_HEIGHT = 38;
const ICON_ONLY_INSET = 3;
const ICON_ONLY_THUMB = ICON_ONLY_HEIGHT - ICON_ONLY_INSET * 2; // 32pt
const ICON_ONLY_SEGMENT_WIDTH = 54;

const useSafeReducedMotion: () => boolean =
  typeof useReducedMotion === "function" ? useReducedMotion : () => false;

const useSafeScheme: () => Scheme =
  typeof useScheme === "function" ? useScheme : () => "dark";

const useSafeColors: () => Palette | undefined =
  typeof useColors === "function" ? useColors : () => undefined;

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
 * Android's native header can miss layout events for children inside clipped
 * animated label windows. Render the selected label at its natural size (or
 * symmetric icon-only capsules in `iconOnly` mode) so neither it nor its
 * highlight depends on measurements or cached widths.
 * Subscribe to rounded pager progress so selection follows a swipe as it moves.
 */
export function SegmentedSwitch<T extends string>({
  segments,
  value,
  onChange,
  progress,
  iconOnly = false,
}: {
  segments: SegmentedSwitchItem<T>[];
  value: T;
  onChange: (value: T) => void;
  progress?: SharedValue<number>;
  iconOnly?: boolean;
}) {
  const styles = useStyles();
  const colors = useSafeColors();
  const scheme = useSafeScheme();
  // Read safely to ensure reduced-motion callers can observe or customize later.
  useSafeReducedMotion();

  const valueIndex = Math.max(0, segments.findIndex((segment) => segment.value === value));
  const [swipeIndex, setSwipeIndex] = useState<number | null>(null);
  const [reportSwipe] = useState(() => (index: number | null) => setSwipeIndex(index));
  // Capture a number, never the segments array containing React icon elements.
  const segmentCount = segments.length;
  useAnimatedReaction(
    () =>
      progress
        ? Math.max(0, Math.min(Math.max(0, segmentCount - 1), Math.round(progress.get())))
        : null,
    (next, previous) => {
      if (next !== previous) scheduleOnRN(reportSwipe, next);
    },
    [progress, segmentCount, reportSwipe],
  );
  const selectedIndex = progress
    ? Math.min(Math.max(0, segmentCount - 1), swipeIndex ?? valueIndex)
    : valueIndex;

  return (
    <LiquidView
      style={styles.compact}
      innerStyle={iconOnly ? styles.trackIconOnly : styles.track}
    >
      {segments.map((segment, index) => {
        const selected = index === selectedIndex;
        const hasBadge = typeof segment.badge === "number" && segment.badge > 0;
        const urgent = Boolean(segment.badgeUrgent);
        const neutralBg =
          typeof contentAlpha === "function"
            ? contentAlpha(scheme, selected ? 0.2 : 0.14)
            : "rgba(235, 235, 235, 0.14)";
        const urgentBg =
          typeof withAlpha === "function" && colors?.caution
            ? withAlpha(colors.caution, 0.18)
            : "rgba(245, 165, 36, 0.18)";
        const badgeColor = urgent
          ? (colors?.caution ?? "#F5A524")
          : (colors?.content ?? "#EBEBEB");

        return (
          <Pressable
            key={segment.value}
            accessibilityRole="tab"
            accessibilityLabel={segmentAccessibilityLabel(segment)}
            accessibilityState={{ selected }}
            hitSlop={iconOnly ? { top: 6, bottom: 6 } : undefined}
            onPress={() => {
              if (selected) return;
              void Haptics.selectionAsync();
              onChange(segment.value);
            }}
            style={
              iconOnly
                ? [styles.segmentIconOnly, selected && styles.selectedIconOnly]
                : [styles.segment, selected && styles.selected]
            }
          >
            <View style={{ opacity: selected ? 1 : 0.5 }}>{segment.icon}</View>
            {!iconOnly && selected ? (
              <Text numberOfLines={1} style={styles.label}>
                {segment.label}
              </Text>
            ) : null}
            {hasBadge ? (
              <View
                testID={urgent ? "segment-badge-urgent" : "segment-badge"}
                style={[styles.badge, { backgroundColor: urgent ? urgentBg : neutralBg }]}
              >
                <Text
                  style={[styles.badgeText, { color: badgeColor }]}
                  numberOfLines={1}
                  maxFontSizeMultiplier={1.35}
                >
                  {formatBadge(segment.badge!)}
                </Text>
              </View>
            ) : null}
          </Pressable>
        );
      })}
    </LiquidView>
  );
}

const useStyles = themedStyles((colors) => ({
  compact: { alignSelf: "center" },
  track: { height: 44, padding: 4 },
  trackIconOnly: { height: ICON_ONLY_HEIGHT, padding: ICON_ONLY_INSET },
  segment: {
    height: 36,
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 12,
    gap: 8,
    borderRadius: 18,
  },
  selected: { paddingHorizontal: 16, backgroundColor: colors.thumb },
  segmentIconOnly: {
    width: ICON_ONLY_SEGMENT_WIDTH,
    height: ICON_ONLY_THUMB,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    borderRadius: ICON_ONLY_THUMB / 2,
  },
  selectedIconOnly: {
    backgroundColor: colors.thumb,
  },
  label: {
    maxWidth: 120,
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
