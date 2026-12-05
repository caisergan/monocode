import MaskedView from "@react-native-masked-view/masked-view";
import { LinearGradient } from "expo-linear-gradient";
import { use, useEffect, useState } from "react";
import {
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type TextStyle,
} from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";

import { AnimationsPaused } from "@/ui/AnimationsPaused";
import { withAlpha, useColors } from "@/ui/theme";

/** Each character widens the light, as the desktop's `--spread` does. */
const SPREAD_PER_CHAR = 2;

/** Minimum base ink opacity so working labels remain continuously visible between sweeps. */
const BASE_INK_OPACITY = 0.54;

const useSafeReducedMotion: () => boolean =
  typeof useReducedMotion === "function" ? useReducedMotion : () => false;

/**
 * Live text with the desktop's shimmer (`.shimmer-text`): a band of light
 * sweeping left to right through the text over continuously visible base ink.
 * One line, cut short as needed. Renders static text under reduced motion or
 * when animations are paused offscreen.
 */
export function Shimmer({
  children,
  style,
  duration = 2.8,
}: {
  children: string;
  style: StyleProp<TextStyle>;
  /** Seconds per sweep. */
  duration?: number;
}) {
  const colors = useColors();
  const reducedMotion = useSafeReducedMotion();
  const paused = use(AnimationsPaused);
  const staticMode = reducedMotion || paused;
  // The slot is the label's; the text inside sizes to its words.
  const { flex, flexShrink, flexGrow, alignSelf, ...text } =
    StyleSheet.flatten(style) ?? {};
  const [width, setWidth] = useState(0);
  const spread = children.length * SPREAD_PER_CHAR;

  const baseInk =
    text.color && text.color !== "transparent"
      ? text.color
      : withAlpha(colors.content, BASE_INK_OPACITY);
  const highlightInk = colors.inkStrong ?? colors.content;

  const progress = useSharedValue(0);
  useEffect(() => {
    if (staticMode) {
      if (typeof cancelAnimation === "function") cancelAnimation(progress);
      return;
    }
    progress.set(0);
    progress.set(
      withRepeat(
        withTiming(1, { duration: duration * 1000, easing: Easing.linear }),
        -1,
        false,
      ),
    );
    return () => {
      if (typeof cancelAnimation === "function") cancelAnimation(progress);
    };
  }, [progress, duration, staticMode]);

  const band = useAnimatedStyle(() => ({
    transform: [
      { translateX: width * (-0.25 + 1.5 * progress.get()) - spread },
    ],
  }));

  if (staticMode) {
    return (
      <View style={[styles.slot, { flex, flexShrink, flexGrow, alignSelf }]}>
        <Text style={[text, { color: baseInk }]} numberOfLines={1}>
          {children}
        </Text>
      </View>
    );
  }

  const line = (
    <Text style={text} numberOfLines={1}>
      {children}
    </Text>
  );
  return (
    <View style={[styles.slot, { flex, flexShrink, flexGrow, alignSelf }]}>
      <MaskedView
        style={styles.mask}
        maskElement={line}
        accessible
        accessibilityLabel={children}
      >
        {/* Lays the mask out and stays unseen; the fill and light show through it. */}
        <Text
          style={[text, styles.hidden]}
          numberOfLines={1}
          onTextLayout={(event) =>
            setWidth(Math.ceil(event.nativeEvent.lines[0]?.width ?? 0))
          }
        >
          {children}
        </Text>
        <View style={[StyleSheet.absoluteFill, { backgroundColor: baseInk }]} />
        <Animated.View
          style={[styles.band, { width: spread * 2 }, band]}
          pointerEvents="none"
        >
          <LinearGradient
            // Its edges are its own colour gone clear, as "transparent"
            // fades through black.
            colors={[
              withAlpha(highlightInk, 0),
              highlightInk,
              withAlpha(highlightInk, 0),
            ]}
            start={{ x: 0, y: 0.5 }}
            end={{ x: 1, y: 0.5 }}
            style={StyleSheet.absoluteFill}
          />
        </Animated.View>
      </MaskedView>
    </View>
  );
}

const styles = StyleSheet.create({
  slot: {
    minWidth: 0,
    flexDirection: "row",
  },
  mask: {
    flexShrink: 1,
  },
  hidden: {
    opacity: 0,
  },
  band: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: 0,
  },
});
