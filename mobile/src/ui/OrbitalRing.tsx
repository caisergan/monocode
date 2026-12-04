import { use, useEffect } from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";
import Svg, { Circle } from "react-native-svg";

import { AnimationsPaused } from "@/ui/AnimationsPaused";
import { useColors, useScheme } from "@/ui/theme";

export type OrbitalRingTone = "working" | "caution";

export interface OrbitalRingProps {
  size?: number;
  strokeWidth?: number;
  tone?: OrbitalRingTone;
  active?: boolean;
  style?: StyleProp<ViewStyle>;
}

const DURATION_MS: Record<OrbitalRingTone, number> = {
  working: 2800,
  caution: 3200,
};

const ARC_FRACTION = 0.28;

const BASE_RING_STROKE = {
  dark: {
    working: "rgba(24, 230, 66, 0.22)",
    caution: "rgba(245, 165, 36, 0.26)",
  },
  light: {
    working: "rgba(8, 168, 47, 0.22)",
    caution: "rgba(194, 118, 0, 0.26)",
  },
} as const;

const useSafeReducedMotion: () => boolean =
  typeof useReducedMotion === "function" ? useReducedMotion : () => false;

/**
 * Non-blinking Orbital Specular Arc Sweep ring.
 *
 * Draws a calm, steady hairline base ring and traces an orbital light arc around
 * the perimeter on the UI thread (2.8s emerald for working, 3.2s amber for caution).
 * Renders only the static base ring with zero animation when inactive or under
 * reduced motion.
 */
export function OrbitalRing({
  size = 36,
  strokeWidth = 1.5,
  tone = "working",
  active = true,
  style,
}: OrbitalRingProps) {
  const scheme = useScheme();
  const colors = useColors();
  const reducedMotion = useSafeReducedMotion();
  const paused = use(AnimationsPaused);

  const showSweep = active && !reducedMotion;
  const shouldAnimate = showSweep && !paused;
  const duration = DURATION_MS[tone];

  const rotation = useSharedValue(0);

  useEffect(() => {
    if (!shouldAnimate) {
      if (typeof cancelAnimation === "function") cancelAnimation(rotation);
      return;
    }
    rotation.set(0);
    rotation.set(
      withRepeat(
        withTiming(360, { duration, easing: Easing.linear }),
        -1,
        false,
      ),
    );
    return () => {
      if (typeof cancelAnimation === "function") cancelAnimation(rotation);
    };
  }, [shouldAnimate, duration, rotation]);

  const sweepStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${rotation.get()}deg` }],
  }));

  const center = size / 2;
  const radius = Math.max(0.5, (size - strokeWidth) / 2);
  const circumference = 2 * Math.PI * radius;
  const arcLength = circumference * ARC_FRACTION;

  const baseColor = BASE_RING_STROKE[scheme][tone];
  const sweepColor =
    tone === "working"
      ? (colors.signalGreen ?? (scheme === "dark" ? "#18E642" : "#08A82F"))
      : (colors.caution ?? (scheme === "dark" ? "#F5A524" : "#C27600"));

  return (
    <View
      pointerEvents="none"
      style={[styles.root, { width: size, height: size }, style]}
    >
      <Svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
        <Circle
          cx={center}
          cy={center}
          r={radius}
          fill="none"
          stroke={baseColor}
          strokeWidth={strokeWidth}
        />
      </Svg>
      {showSweep ? (
        <Animated.View
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, sweepStyle]}
        >
          <Svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
            <Circle
              cx={center}
              cy={center}
              r={radius}
              fill="none"
              stroke={sweepColor}
              strokeWidth={strokeWidth}
              strokeDasharray={`${arcLength} ${circumference - arcLength}`}
              strokeLinecap="round"
              rotation={-90}
              origin={`${center}, ${center}`}
            />
          </Svg>
        </Animated.View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    alignItems: "center",
    justifyContent: "center",
  },
});
