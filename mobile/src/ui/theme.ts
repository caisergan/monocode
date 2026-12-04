import Storage from "expo-sqlite/kv-store";
import { createContext, use, useSyncExternalStore } from "react";
import { StyleSheet, useColorScheme, type TextStyle } from "react-native";

export type Scheme = "light" | "dark";

/** `#rrggbb` blended `amount` of the way towards `to`, as `#rrggbb`. */
export function mix(hex: string, to: string, amount: number) {
  const a = parseInt(hex.slice(1), 16);
  const b = parseInt(to.slice(1), 16);
  const channel = (shift: number) => {
    const from = (a >> shift) & 255;
    return Math.round(from + (((b >> shift) & 255) - from) * amount)
      .toString(16)
      .padStart(2, "0");
  };
  return `#${channel(16)}${channel(8)}${channel(0)}`;
}

/** `#rrggbb` to `rgba()` at the given alpha. */
export function withAlpha(hex: string, alpha: number) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

/** Translucent content-ink helper (`rgba(235,235,235,a)` dark, `rgba(14,16,21,a)` light). */
export function contentAlpha(scheme: Scheme, alpha: number): string {
  return scheme === "dark"
    ? `rgba(235, 235, 235, ${alpha})`
    : `rgba(14, 16, 21, ${alpha})`;
}

/** Tabular numerals style fragment so live telemetry ticks never jitter horizontally. */
export const TABULAR_NUMS: { readonly fontVariant: NonNullable<TextStyle["fontVariant"]> } = {
  fontVariant: ["tabular-nums"],
};

const SILVER_PLATE: readonly [string, string, string, string, string] = [
  "#F7F8FA",
  "#D9DDE3",
  "#B8BFC9",
  "#E5E8EE",
  "#C4CBD5",
];

// Obsidian Instrument dark palette: deep OLED canvas (#07080A), elevated drawer
// (#0C0D10), selective inset modules (#121318), MonoCode Native parity code plane
// (#141414), translucent #EBEBEB content-ink layers, and strictly scoped signals.
const DARK_RAIL = mix("#07080A", "#EBEBEB", 0.14);

const dark = {
  background: "#07080A",
  drawer: "#0C0D10",
  sheet: "#121318",
  surface: "#121318",
  surfaceRaised: "#1A1C22",
  nativePlane: "#141414",
  stroke: "rgba(235, 235, 235, 0.08)",
  hairline: "rgba(235, 235, 235, 0.06)",
  selection: "rgba(235, 235, 235, 0.10)",
  content: "#EBEBEB",
  inkStrong: "#F4F5F7",
  muted: "#A1A6B2",
  faint: "#737782",
  /** Neutral interactive focus on default Obsidian so live signals stay unmistakable. */
  accent: "#F4F5F7",
  additions: "#00D492",
  deletions: "#FF6467",
  /** Amber, for warnings, blocked approvals, low quota, and full access. */
  caution: "#F5A524",
  /** A file named in a transcript, apart from prose, code and links. */
  fileRef: "#c4b5fd",
  inverse: "#07080A",
  inverseSurface: "#F4F5F7",
  /** Round buttons and pills over glass, as the composer's. */
  fill: "rgba(235, 235, 235, 0.06)",
  /** A segmented switch's thumb, inside the glass. */
  thumb: "rgba(255, 255, 255, 0.12)",
  /** Laid over the Monocode mark, which is drawn white. */
  mark: "#ffffff",
  /** Opaque mixed 14% rail so transcript spine joints never double-brighten. */
  rail: DARK_RAIL,
  /** The user's message bubble. */
  bubble: "rgba(235, 235, 235, 0.10)",
  /** The file list's card, and the lines between its rows. */
  listCard: "#121318",
  listDivider: "rgba(235, 235, 235, 0.06)",
  /** Live telemetry healthy signal (quota bars, Layer 4 live ring, orbital sweep). */
  signalGreen: "#18E642",
  signalGreenGlow: "rgba(24, 230, 66, 0.28)",
  /** Exhausted / destructive signal. */
  signalCrimson: "#FF5454",
  /** Ultra reasoning effort accent. */
  thermalUltra: "#B78BFA",
  /** Orchestrator mode tint tokens (matches GPUI input/command.rs). */
  orchTint: "#F6CFFF",
  orchFg: "rgba(246, 207, 255, 0.92)",
  orchFill: "rgba(246, 207, 255, 0.11)",
  orchBorder: "rgba(246, 207, 255, 0.28)",
  /** Translucent content-ink ramp. */
  inkFill03: "rgba(235, 235, 235, 0.03)",
  inkFill04: "rgba(235, 235, 235, 0.04)",
  inkFill06: "rgba(235, 235, 235, 0.06)",
  inkFill10: "rgba(235, 235, 235, 0.10)",
  inkFill14: DARK_RAIL,
  inkFill20: "rgba(235, 235, 235, 0.20)",
  /** Brushed-silver metallic tier badge gradient stops. */
  silverPlate: SILVER_PLATE,
};

export type Palette = typeof dark;

// Alabaster Light counterpart: crisp pale canvas under deep ink, with pure white
// inset modules and deepened signal/diff hues for high contrast.
const LIGHT_RAIL = mix("#F6F7F9", "#0E1015", 0.14);

const light: Palette = {
  background: "#F6F7F9",
  drawer: "#EFF1F5",
  sheet: "#FFFFFF",
  surface: "#FFFFFF",
  surfaceRaised: "#EAECEF",
  nativePlane: "#FAFAFB",
  stroke: "rgba(14, 16, 21, 0.10)",
  hairline: "rgba(14, 16, 21, 0.06)",
  selection: "rgba(14, 16, 21, 0.08)",
  content: "#0E1015",
  inkStrong: "#0E1015",
  muted: "#4B515E",
  faint: "#767D8C",
  accent: "#0E1015",
  additions: "#047857",
  deletions: "#BE123C",
  caution: "#C27600",
  fileRef: "#6d28d9",
  inverse: "#FAFAFC",
  inverseSurface: "#0E1015",
  fill: "rgba(14, 16, 21, 0.06)",
  thumb: "rgba(14, 16, 21, 0.10)",
  mark: "#0E1015",
  rail: LIGHT_RAIL,
  bubble: "rgba(14, 16, 21, 0.10)",
  listCard: "#FFFFFF",
  listDivider: "rgba(14, 16, 21, 0.06)",
  signalGreen: "#08A82F",
  signalGreenGlow: "rgba(8, 168, 47, 0.18)",
  signalCrimson: "#D92638",
  thermalUltra: "#7C3AED",
  orchTint: "#9333EA",
  orchFg: "#9333EA",
  orchFill: "rgba(147, 51, 234, 0.10)",
  orchBorder: "rgba(147, 51, 234, 0.25)",
  inkFill03: "#FFFFFF",
  inkFill04: "rgba(14, 16, 21, 0.04)",
  inkFill06: "rgba(14, 16, 21, 0.06)",
  inkFill10: "rgba(14, 16, 21, 0.10)",
  inkFill14: LIGHT_RAIL,
  inkFill20: "rgba(14, 16, 21, 0.20)",
  silverPlate: SILVER_PLATE,
};

export const palettes: Record<Scheme, Palette> = { dark, light };

/** `hsl()` as `#rrggbb`, so tinted colours still take `withAlpha`. */
function hsl(hue: number, saturation: number, lightness: number) {
  const s = saturation / 100;
  const l = lightness / 100;
  const k = (n: number) => (n + hue / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const channel = (n: number) =>
    Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))))
      .toString(16)
      .padStart(2, "0");
  return `#${channel(0)}${channel(8)}${channel(4)}`;
}

/** The neutral palette's surfaces, washed in a hue: dark's barely, so text
 *  keeps its contrast, and light's fainter still. */
function tinted(hue: number, accent: Record<Scheme, string>): Record<Scheme, Palette> {
  const darkBg = hsl(hue, 22, 7);
  const darkRail = mix(darkBg, dark.content, 0.14);
  const lightBg = hsl(hue, 30, 96.5);
  const lightRail = mix(lightBg, light.content, 0.14);
  return {
    dark: {
      ...dark,
      background: darkBg,
      drawer: hsl(hue, 22, 8.5),
      sheet: hsl(hue, 20, 10),
      surface: hsl(hue, 16, 12.5),
      surfaceRaised: hsl(hue, 14, 16.5),
      rail: darkRail,
      inkFill14: darkRail,
      bubble: hsl(hue, 16, 16),
      listCard: hsl(hue, 18, 11),
      listDivider: hsl(hue, 14, 18),
      accent: accent.dark,
    },
    light: {
      ...light,
      background: lightBg,
      drawer: hsl(hue, 30, 95),
      surface: hsl(hue, 22, 92.5),
      surfaceRaised: hsl(hue, 18, 88.5),
      rail: lightRail,
      inkFill14: lightRail,
      bubble: hsl(hue, 22, 91),
      listDivider: hsl(hue, 16, 89.5),
      accent: accent.light,
    },
  };
}

/**
 * The themes the app can be drawn in, each in both schemes: Obsidian (`mono`),
 * the neutral dark/alabaster instrument palette, and the rest washing its
 * surfaces in a hue with an accent to match. `orb` gives each scheme's swatch
 * in the picker, its highlight and its body.
 */
export const THEMES = {
  mono: {
    label: "Obsidian",
    palettes,
    orb: { light: ["#ffffff", "#d0d5df"], dark: ["#3a3d4f", "#07080A"] },
  },
  ocean: {
    label: "Cobalt",
    palettes: tinted(212, { dark: "#5aa9f7", light: "#1f6fc4" }),
    orb: { light: ["#ffffff", "#5c9be0"], dark: ["#6fb4ee", "#14283a"] },
  },
  grove: {
    label: "Jade",
    palettes: tinted(150, { dark: "#4cc38a", light: "#13804f" }),
    orb: { light: ["#f6f1e2", "#4f9d6e"], dark: ["#7ad9a0", "#1a2b20"] },
  },
  ember: {
    label: "Copper",
    palettes: tinted(22, { dark: "#f0884a", light: "#c2531a" }),
    orb: { light: ["#fbefe8", "#cf7a45"], dark: ["#e79a62", "#2e1a12"] },
  },
  iris: {
    label: "Violet",
    palettes: tinted(262, { dark: "#9d87f5", light: "#6a4fd6" }),
    orb: { light: ["#f6effc", "#9a7ee0"], dark: ["#9b7cf0", "#1d1730"] },
  },
  rose: {
    label: "Blush",
    palettes: tinted(338, { dark: "#ec6fa3", light: "#c42a6c" }),
    orb: { light: ["#fdf0f5", "#de6b9a"], dark: ["#c94b7e", "#2b1220"] },
  },
} satisfies Record<
  string,
  { label: string; palettes: Record<Scheme, Palette>; orb: Record<Scheme, [string, string]> }
>;

export type ThemeName = keyof typeof THEMES;

const THEME_KEY = "theme";

function loadTheme(): ThemeName {
  try {
    const stored = Storage.getItemSync(THEME_KEY);
    return stored && stored in THEMES ? (stored as ThemeName) : "mono";
  } catch {
    return "mono";
  }
}

// The theme in use, held here so every screen redraws in it together.
let theme = loadTheme();
const themeListeners = new Set<() => void>();
const subscribeTheme = (listener: () => void) => {
  themeListeners.add(listener);
  return () => {
    themeListeners.delete(listener);
  };
};

/** Draws the app in `next`, and remembers it on this phone. */
export function setTheme(next: ThemeName) {
  if (next === theme) return;
  theme = next;
  void Storage.setItem(THEME_KEY, next);
  themeListeners.forEach((listener) => listener());
}

/** The theme the app is drawn in. */
export function useTheme(): ThemeName {
  return useSyncExternalStore(subscribeTheme, () => theme);
}

/**
 * Accents the app can be drawn in over any theme, each in both schemes:
 * light's deeper, so it holds its contrast on a pale background. "theme"
 * keeps the theme's own.
 */
export const ACCENTS = {
  blue: { label: "Blue", dark: "#4c9ef5", light: "#1f7ae0" },
  teal: { label: "Teal", dark: "#3cc4c4", light: "#0f7f86" },
  green: { label: "Green", dark: "#4cc38a", light: "#13804f" },
  orange: { label: "Orange", dark: "#f0884a", light: "#c2531a" },
  red: { label: "Red", dark: "#f06a6a", light: "#c9302c" },
  pink: { label: "Pink", dark: "#ec6fa3", light: "#c42a6c" },
  violet: { label: "Violet", dark: "#9d87f5", light: "#6a4fd6" },
} satisfies Record<string, { label: string } & Record<Scheme, string>>;

export type AccentName = keyof typeof ACCENTS | "theme";

const ACCENT_KEY = "accent";

function loadAccent(): AccentName {
  try {
    const stored = Storage.getItemSync(ACCENT_KEY);
    return stored && stored in ACCENTS ? (stored as AccentName) : "theme";
  } catch {
    return "theme";
  }
}

let accent = loadAccent();

/** Draws the app's accent in `next` whatever the theme, and remembers it. */
export function setAccent(next: AccentName) {
  if (next === accent) return;
  accent = next;
  void Storage.setItem(ACCENT_KEY, next);
  themeListeners.forEach((listener) => listener());
}

/** The accent picked over the theme's, or "theme" for its own. */
export function useAccent(): AccentName {
  return useSyncExternalStore(subscribeTheme, () => accent);
}

// One object per scheme, theme and accent, so memos keyed on a palette hold.
const accented = new Map<string, Palette>();

/** A theme's palette in a scheme, with the accent picked over its own. */
export function paletteFor(
  scheme: Scheme,
  name: ThemeName = theme,
  over: AccentName = accent,
): Palette {
  const base = THEMES[name].palettes[scheme];
  if (over === "theme") return base;
  const key = `${name}.${scheme}.${over}`;
  let palette = accented.get(key);
  if (!palette) {
    palette = { ...base, accent: ACCENTS[over][scheme] };
    accented.set(key, palette);
  }
  return palette;
}

export const radii = {
  pill: 999,
  card: 20,
  ledge: 14,
  row: 12,
  chip: 8,
  sheet: 28,
  panel: 30,
} as const;

/** The scheme the app is drawn in: the phone's, unless overridden in settings. */
export function useScheme(): Scheme {
  return useColorScheme() === "light" ? "light" : "dark";
}

/** The palette of the scheme, theme and accent the app is drawn in. */
export function useColors() {
  const palette = paletteFor(useScheme(), useTheme(), useAccent());
  const over = use(AccentOverride);
  if (!over || over === palette.accent) return palette;
  // One object per palette and accent, so memos keyed on it hold.
  let byAccent = overridden.get(palette);
  if (!byAccent) overridden.set(palette, (byAccent = new Map()));
  let shown = byAccent.get(over);
  if (!shown) byAccent.set(over, (shown = { ...palette, accent: over }));
  return shown;
}

/**
 * An accent for everything inside, over the app's: a Mono's chat drawn in
 * the colour picked for it. `#rrggbb`, or null for the app's own.
 */
export const AccentOverride = createContext<string | null>(null);
const overridden = new WeakMap<Palette, Map<string, Palette>>();

/**
 * A style sheet for each scheme and theme, built from its palette, as a hook
 * returning the one in use. Each is built the first time it is drawn and
 * kept, so switching back costs nothing.
 */
export function themedStyles<T extends StyleSheet.NamedStyles<T>>(
  build: (colors: Palette) => T,
) {
  const sheets = new Map<string, T>();
  return function useStyles() {
    const scheme = useScheme();
    const name = useTheme();
    const over = useAccent();
    const key = `${name}.${scheme}.${over}`;
    let sheet = sheets.get(key);
    if (!sheet) {
      sheet = StyleSheet.create(build(paletteFor(scheme, name, over)));
      sheets.set(key, sheet);
    }
    return sheet;
  };
}
