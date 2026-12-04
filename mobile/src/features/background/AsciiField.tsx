import { LinearGradient } from "expo-linear-gradient";
import { use, useEffect, useMemo, useState } from "react";
import { StyleSheet, Text, View, type LayoutChangeEvent } from "react-native";
import { useReducedMotion } from "react-native-reanimated";

import { MONO } from "@/features/changes/diffTheme";
import { AnimationsPaused } from "@/ui/AnimationsPaused";
import { useColors, useScheme, withAlpha, type Scheme } from "@/ui/theme";

/** Characters from empty to dense. */
const RAMP = " .·:-=+*#%@";

const FONT_SIZE = 10;
const LINE_HEIGHT = 12;
/** Menlo's advance at FONT_SIZE. */
const CHAR_WIDTH = FONT_SIZE * 0.602;

/**
 * Obsidian-calibrated cool atmospheric sweep colours, in order and wrapping
 * seamlessly back to the first.
 */
const HUES = ["#8EB8F8", "#B794F6", "#D2A8E8", "#C8D6E8", "#74E2B8"] as const;

/**
 * Alabaster Light-calibrated atmospheric sweep colours deepened for contrast
 * over `#F6F7F9`.
 */
const LIGHT_HUES = ["#3B6EC8", "#6B4EC7", "#9A4EA8", "#4D647D", "#1E8F6B"] as const;

/** Frames a second: enough to drift smoothly, few enough to stay cheap. */
const FPS = 10;

/** How far down the field reaches, as a share of the height, before it's gone. */
const REACH = 0.55;

/** Expressive initial/frozen frame timestamp (matches DESIGN.md Section 3.1). */
const INITIAL_TIME = 1.8;

const useSafeReducedMotion: () => boolean =
  typeof useReducedMotion === "function" ? useReducedMotion : () => false;

const useSafeScheme: () => Scheme =
  typeof useScheme === "function" ? useScheme : () => "dark";

/**
 * Interfering waves drawn in characters, drifting slowly: densest at the top
 * and dissolving smoothly into `colors.background` by 55% height, so the
 * headline and controls at the foot stay effortlessly legible. Pauses cleanly
 * when `still`, under `AnimationsPaused`, or under `useReducedMotion()`.
 */
export function AsciiField({
  opacity = 0.44,
  still = false,
  monochrome = false,
}: {
  opacity?: number;
  /** Drawn once and left frozen (e.g. when off-screen). */
  still?: boolean;
  /** Render in neutral content ink instead of the cool atmospheric sweep. */
  monochrome?: boolean;
}) {
  const colors = useColors();
  const scheme = useSafeScheme();
  const palette = scheme === "light" ? LIGHT_HUES : HUES;
  const reduceMotion = useSafeReducedMotion();
  const paused = use(AnimationsPaused);
  const frozen = reduceMotion || still || paused;

  const [size, setSize] = useState<{ cols: number; rows: number } | null>(null);
  const [time, setTime] = useState(INITIAL_TIME);

  useEffect(() => {
    if (frozen || !size) return;
    const started = Date.now() - time * 1000;
    const interval = setInterval(
      () => setTime((Date.now() - started) / 1000),
      1000 / FPS,
    );
    return () => clearInterval(interval);
    // `time` only seeds the clock, so a restart picks up where it left off.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [frozen, size]);

  const effectiveTime = reduceMotion ? INITIAL_TIME : time;

  // Worked out again only for a new frame, not whenever the parent renders.
  const runs = useMemo(
    () => (size ? frame(size.cols, size.rows, effectiveTime, monochrome) : []),
    [size, effectiveTime, monochrome],
  );

  const onLayout = (event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    if (width <= 0 || height <= 0) return;
    const cols = Math.ceil(width / CHAR_WIDTH);
    const rows = Math.ceil((height * REACH) / LINE_HEIGHT);
    setSize((prev) =>
      prev && prev.cols === cols && prev.rows === rows ? prev : { cols, rows },
    );
  };

  return (
    <View pointerEvents="none" style={styles.root} onLayout={onLayout}>
      {size ? (
        <Text
          // A little wider than the screen, so no line wraps; the rest is clipped.
          style={[
            styles.field,
            { opacity, width: (size.cols + 2) * CHAR_WIDTH },
          ]}
          accessible={false}
          allowFontScaling={false}
        >
          {runs.map((run, index) => (
            <Text
              key={index}
              style={{ color: monochrome ? colors.content : palette[run.hue] }}
            >
              {run.text}
            </Text>
          ))}
        </Text>
      ) : null}
      <LinearGradient
        pointerEvents="none"
        colors={[
          withAlpha(colors.background, 0),
          withAlpha(colors.background, 0.12),
          withAlpha(colors.background, 0.66),
          colors.background,
          colors.background,
        ]}
        locations={[0, 0.23, 0.41, REACH, 1]}
        start={{ x: 0.5, y: 0 }}
        end={{ x: 0.5, y: 1 }}
        style={StyleSheet.absoluteFill}
      />
    </View>
  );
}

/** A stretch of characters in one colour, as an index into HUES. */
type Run = { hue: number; text: string };

/**
 * One frame, as runs of a colour each, so the text is a few hundred spans
 * rather than one per character.
 */
function frame(cols: number, rows: number, t: number, monochrome: boolean) {
  const runs: Run[] = [];
  const add = (hue: number, char: string) => {
    const last = runs[runs.length - 1];
    // Blanks take any colour, so they join the run before them.
    if (last && (last.hue === hue || char === " " || char === "\n"))
      last.text += char;
    else runs.push({ hue, text: char });
  };
  // Ripples spread from just above the mark, at the top centre.
  const cx = cols / 2;
  const cy = -rows * 0.1;
  for (let y = 0; y < rows; y++) {
    // Fades out down the field, eased so it lingers near the top.
    const fade = (1 - y / Math.max(1, rows)) ** 1.5;
    if (y > 0) add(0, "\n");
    for (let x = 0; x < cols; x++) {
      // Cells are about twice as tall as wide, so y counts double.
      const dx = x - cx;
      const dy = (y - cy) * 2;
      const wave =
        Math.sin(x * 0.11 + t * 0.65) +
        Math.sin(y * 0.23 - t * 0.48) +
        Math.sin((x + y * 2) * 0.07 + t * 0.34) +
        Math.sin(Math.sqrt(dx * dx + dy * dy) * 0.16 - t * 0.92) +
        // A finer ripple, for grain.
        Math.sin(x * 0.42 - y * 0.6 + t * 1.32) * 0.6;
      // From -4.6..4.6 to 0..1, then shaped and faded.
      const level = Math.max(0, (wave + 4.6) / 9.2) ** 1.32 * fade;
      const char =
        RAMP[Math.min(RAMP.length - 1, Math.floor(level * RAMP.length))];
      if (monochrome) {
        add(0, char);
      } else {
        // Bands running diagonally, nudged by the waves and drifting with time.
        const sweep = (x * 0.012 + y * 0.025 + wave * 0.055 - t * 0.05) % 1;
        add(Math.floor(((sweep + 1) % 1) * HUES.length), char);
      }
    }
  }
  return runs;
}

const styles = StyleSheet.create({
  root: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    overflow: "hidden",
  },
  field: {
    fontFamily: MONO,
    fontSize: FONT_SIZE,
    lineHeight: LINE_HEIGHT,
  },
});
