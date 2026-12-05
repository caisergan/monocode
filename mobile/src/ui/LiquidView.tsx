import { BlurView } from "expo-blur";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import * as Haptics from "expo-haptics";
import { LinearGradient } from "expo-linear-gradient";
import {
  createContext,
  use,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import {
  AccessibilityInfo,
  Platform,
  Pressable,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import Animated, {
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";

import { themedStyles, useScheme, withAlpha } from "./theme";

// Critically damped press-in spring (no overshoot bounce).
const PRESS_SPRING = {
  duration: 140,
  dampingRatio: 1.0,
  ...(ReduceMotion?.System !== undefined ? { reduceMotion: ReduceMotion.System } : {}),
};

const REDUCED_MOTION_FADE_MS = 120;

const useSafeReducedMotion: () => boolean =
  typeof useReducedMotion === "function" ? useReducedMotion : () => false;

// Specular rim border gradients (--rim-specular): catches light on top-left and bottom-right.
const BORDER_GRADIENT_DARK = [
  "rgba(255, 255, 255, 0.16)",
  "rgba(255, 255, 255, 0.03)",
  "rgba(255, 255, 255, 0.02)",
  "rgba(255, 255, 255, 0.10)",
] as const;

const BORDER_LOCATIONS_DARK = [0, 0.45, 0.7, 1] as const;

const OPAQUE_HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

function isOpaqueHexColor(color?: string): color is string {
  return typeof color === "string" && OPAQUE_HEX_COLOR.test(color.trim());
}

const BORDER_GRADIENT_LIGHT = [
  "rgba(255, 255, 255, 0.9)",
  "rgba(14, 16, 21, 0.06)",
  "rgba(14, 16, 21, 0.12)",
] as const;

const DEFAULT_GLASS_TINT = {
  dark: "rgba(12, 13, 18, 0.52)",
  light: "rgba(255, 255, 255, 0.68)",
} as const;

const FALLBACK_GLASS_TINT = {
  dark: "rgba(18, 19, 24, 0.74)",
  light: "rgba(255, 255, 255, 0.82)",
} as const;

const REDUCED_TRANSPARENCY_SURFACE = {
  dark: {
    backgroundColor: "#121318",
    borderColor: "rgba(235, 235, 235, 0.12)",
    borderWidth: 1,
  },
  light: {
    backgroundColor: "#FFFFFF",
    borderColor: "rgba(14, 16, 21, 0.12)",
    borderWidth: 1,
  },
} as const;

let reduceTransparencyEnabled = false;
let reduceTransparencySub: { remove(): void } | null = null;
let reduceTransparencyGeneration = 0;
const reduceTransparencyListeners = new Set<() => void>();

function notifyReduceTransparency(next: boolean) {
  if (reduceTransparencyEnabled === next) return;
  reduceTransparencyEnabled = next;
  for (const listener of reduceTransparencyListeners) {
    listener();
  }
}

function subscribeReduceTransparency(listener: () => void): () => void {
  const wasEmpty = reduceTransparencyListeners.size === 0;
  reduceTransparencyListeners.add(listener);

  if (wasEmpty && typeof AccessibilityInfo?.isReduceTransparencyEnabled === "function") {
    const generation = ++reduceTransparencyGeneration;
    let receivedEvent = false;
    void AccessibilityInfo.isReduceTransparencyEnabled()
      .then((value) => {
        if (!receivedEvent && reduceTransparencyGeneration === generation) {
          notifyReduceTransparency(Boolean(value));
        }
      })
      .catch(() => {});
    reduceTransparencySub =
      typeof AccessibilityInfo.addEventListener === "function"
        ? AccessibilityInfo.addEventListener("reduceTransparencyChanged", (value) => {
            if (reduceTransparencyGeneration === generation) {
              receivedEvent = true;
              notifyReduceTransparency(Boolean(value));
            }
          })
        : null;
  }

  return () => {
    reduceTransparencyListeners.delete(listener);
    if (reduceTransparencyListeners.size === 0) {
      reduceTransparencyGeneration += 1;
      reduceTransparencySub?.remove();
      reduceTransparencySub = null;
      reduceTransparencyEnabled = false;
    }
  };
}

function getReduceTransparencySnapshot(): boolean {
  return reduceTransparencyEnabled;
}

function useReduceTransparency(): boolean {
  return useSyncExternalStore(
    subscribeReduceTransparency,
    getReduceTransparencySnapshot,
    getReduceTransparencySnapshot,
  );
}

/**
 * Set where glass should come and go with the screen, say the header's: true
 * forms it, false clears it, both animated natively. Opacity can't do this, as
 * the glass keeps showing through a faded view.
 */
export const GlassPresence = createContext<{
  shown: boolean;
  /** Seconds. */
  duration: number;
} | null>(null);

/** Android surfaces explicitly sample this content, excluding their own UI. */
export const GlassBlurTarget = createContext<
  RefObject<View | null> | undefined
>(undefined);

/** A spring with some bounce, for glass popping up into place. */
export const POP_SPRING = { damping: 14, stiffness: 190, mass: 0.9 };
/** How far below its place popping glass starts, and how small. */
export const POP_FROM = 40;
export const POP_SCALE = 0.85;

/**
 * Pops a view up from below into place while `visible`, overshooting a
 * little, and drops it back as it goes. Never quite clear, or its glass comes
 * up without its effect (see GLASS_MIN_OPACITY in SceneFade). Under reduced
 * motion, degrades to a 120ms cross-fade with zero travel or scale bounce.
 */
export function usePopStyle(
  visible: boolean,
  duration: number,
  { shrinkOnExit = true }: { shrinkOnExit?: boolean } = {},
) {
  const reducedMotion = useSafeReducedMotion();
  const pop = useSharedValue(0);
  useEffect(() => {
    if (reducedMotion) {
      pop.set(withTiming(visible ? 1 : 0, { duration: REDUCED_MOTION_FADE_MS }));
      return;
    }
    pop.set(
      visible
        ? withSpring(1, POP_SPRING)
        : withTiming(0, { duration, easing: Easing.in(Easing.cubic) }),
    );
  }, [visible, duration, pop, reducedMotion]);
  return useAnimatedStyle(() => {
    const t = pop.get();
    if (reducedMotion) {
      return {
        opacity: Math.max(0.03, Math.min(1, t)),
        transform: [],
      };
    }
    return {
      opacity: Math.max(0.03, Math.min(1, t / 0.4)),
      transform: [
        { translateY: (1 - t) * POP_FROM },
        { scale: visible || shrinkOnExit ? POP_SCALE + (1 - POP_SCALE) * t : 1 },
      ],
    };
  });
}

/**
 * For glass that comes and goes with `shown`: whether to render it, whether
 * it's in (for the content's own fade), and the GlassPresence to wrap it in.
 * It renders cleared and forms a couple of frames later, as glass that's
 * made already formed just appears; going, it clears and is let go once
 * `duration` (ms) is up.
 */
export function useGlassEntrance(shown: boolean, duration: number) {
  const [mounted, setMounted] = useState(shown);
  const [formed, setFormed] = useState(false);
  if (shown && !mounted) setMounted(true);
  if (!mounted && formed) setFormed(false);
  useEffect(() => {
    if (!shown) {
      const timer = setTimeout(() => setMounted(false), duration);
      return () => clearTimeout(timer);
    }
    if (formed) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => setFormed(true));
    });
    return () => cancelAnimationFrame(frame);
  }, [shown, formed, duration]);
  const visible = shown && formed;
  const presence = useMemo(
    () => ({ shown: visible, duration: duration / 1000 }),
    [visible, duration],
  );
  return { mounted, visible, presence };
}

/**
 * Liquid Glass surface for buttons, inputs and pills. Uses the native glass
 * effect on iOS 26+, and a blurred surface with a specular gradient hairline
 * border everywhere else. Interactive when `onPress` is set: depresses with a
 * critically damped spring and gives light haptic feedback.
 */
export function LiquidView({
  children,
  onPress,
  onPressIn,
  accessibilityLabel,
  pressedScale = 0.97,
  haptics = true,
  borderRadius = 999,
  row = true,
  tintColor,
  disabled = false,
  style,
  innerStyle,
  fill = false,
}: {
  children: ReactNode;
  onPress?: () => void;
  /** Fires on touch down, e.g. to keep the keyboard open by refocusing an input. */
  onPressIn?: () => void;
  accessibilityLabel?: string;
  /** Scale while pressed. */
  pressedScale?: number;
  haptics?: boolean;
  borderRadius?: number;
  /** Lays children out in a row; set false for inputs and stacked content. */
  row?: boolean;
  /** Glass tint, or the solid fill of the fallback surface. */
  tintColor?: string;
  disabled?: boolean;
  /** Outer, animated container. */
  style?: StyleProp<ViewStyle>;
  /** The glass surface itself: padding, size, alignment. */
  innerStyle?: StyleProp<ViewStyle>;
  /** Stretch the glass to the outer container's size, e.g. one whose height animates. */
  fill?: boolean;
}) {
  const styles = useStyles();
  const reducedMotion = useSafeReducedMotion();
  const reduceTransparency = useReduceTransparency();
  const scale = useSharedValue(1);
  const pressOpacity = useSharedValue(1);
  const animatedStyle = useAnimatedStyle(() => ({
    opacity: pressOpacity.get(),
    transform: [{ scale: scale.get() }],
  }));
  const interactive = !!onPress && !disabled;
  const presence = use(GlassPresence);
  const scheme = useScheme();
  const blurTarget = use(GlassBlurTarget);
  const androidBlur = Platform.OS === "android" && !!blurTarget;

  const surface: StyleProp<ViewStyle> = [
    styles.surface,
    { borderRadius, flexDirection: row ? "row" : "column" },
    fill && styles.fill,
    innerStyle,
  ];

  const resolvedGlassTint = tintColor ?? DEFAULT_GLASS_TINT[scheme];
  const opaqueReducedTint = isOpaqueHexColor(tintColor) ? tintColor.trim() : null;
  const borderColors = scheme === "dark" ? BORDER_GRADIENT_DARK : BORDER_GRADIENT_LIGHT;

  const content = reduceTransparency ? (
    <View
      style={[
        surface,
        REDUCED_TRANSPARENCY_SURFACE[scheme],
        opaqueReducedTint ? { backgroundColor: opaqueReducedTint } : null,
      ]}
    >
      {children}
    </View>
  ) : isLiquidGlassAvailable() ? (
    <GlassView
      glassEffectStyle={
        presence
          ? {
              style: presence.shown ? "regular" : "none",
              animate: true,
              animationDuration: presence.duration,
            }
          : "regular"
      }
      isInteractive={interactive}
      tintColor={resolvedGlassTint}
      style={surface}
    >
      {children}
    </GlassView>
  ) : (
    <LinearGradient
      colors={borderColors}
      locations={scheme === "dark" ? BORDER_LOCATIONS_DARK : undefined}
      start={{ x: 0, y: 0 }}
      end={{ x: 1, y: 1 }}
      style={[styles.border, { borderRadius }, fill && styles.fill]}
    >
      <BlurView
        blurTarget={androidBlur ? blurTarget : undefined}
        blurMethod={androidBlur ? "dimezisBlurViewSdk31Plus" : undefined}
        intensity={34}
        tint={scheme}
        style={[
          surface,
          { backgroundColor: FALLBACK_GLASS_TINT[scheme] },
          androidBlur && styles.androidBlur,
          tintColor ? { backgroundColor: tintColor } : null,
        ]}
      >
        {children}
      </BlurView>
    </LinearGradient>
  );

  if (!onPress) {
    return <Animated.View style={style}>{content}</Animated.View>;
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled }}
      disabled={disabled}
      hitSlop={4}
      onPressIn={() => {
        onPressIn?.();
        if (reducedMotion) {
          pressOpacity.set(withTiming(0.78, { duration: REDUCED_MOTION_FADE_MS }));
        } else {
          scale.set(withSpring(pressedScale, PRESS_SPRING));
        }
        if (haptics)
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      }}
      onPressOut={() => {
        if (reducedMotion) {
          pressOpacity.set(withTiming(1, { duration: REDUCED_MOTION_FADE_MS }));
        } else {
          scale.set(withSpring(1, PRESS_SPRING));
        }
      }}
      onPress={onPress}
    >
      <Animated.View style={[animatedStyle, style]}>{content}</Animated.View>
    </Pressable>
  );
}

const useStyles = themedStyles((colors) => ({
  surface: {
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
    borderCurve: "continuous",
  },
  fill: {
    flex: 1,
  },
  border: {
    padding: StyleSheet.hairlineWidth * 2,
  },
  androidBlur: {
    backgroundColor: withAlpha(colors.surface, 0.45),
  },
}));
