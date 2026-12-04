import * as Haptics from "expo-haptics";
import { router } from "expo-router";
import { Platform, Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native";

import { formatCount, useDiffTheme } from "@/features/changes/diffTheme";
import { keepDiff } from "@/features/changes/shownDiffs";
import type { ChangedFile, DiffLine } from "@/features/workspace/types";
import { radii, themedStyles, useColors, withAlpha } from "@/ui/theme";

const MONO_FONT = Platform.OS === "ios" ? "Menlo" : "monospace";

const BADGE_COLORS: Record<string, string> = {
  TS: "#3178C6",
  TSX: "#2D79C7",
  JS: "#B59410",
  JSX: "#B59410",
  RS: "#CE6A36",
  PY: "#3572A5",
  GO: "#00ADD8",
  SWIFT: "#F05138",
  MD: "#525B6B",
  JSON: "#6B7280",
  CSS: "#264DE4",
  HTML: "#E34F26",
  SH: "#4EAA25",
  SQL: "#336791",
  YAML: "#6B7280",
  YML: "#6B7280",
  TOML: "#6B7280",
};

/** Derives a compact uppercase file-type badge label (e.g. "TS", "RS", "MD") from a path. */
export function fileExtensionBadge(relative: string): string {
  const base = relative.split("/").pop() ?? relative;
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "FILE";
  const ext = base.slice(dot + 1).toUpperCase();
  return ext.length <= 5 ? ext : ext.slice(0, 4);
}

/**
 * Selects up to `maxLines` non-hunk diff lines for the inline preview,
 * anchoring near the first added/deleted line so meaningful changes show first.
 */
export function selectPreviewLines(
  lines: readonly DiffLine[],
  maxLines: number,
): DiffLine[] {
  const limit = Math.max(0, maxLines);
  if (limit === 0) return [];
  const codeLines = lines.filter((line) => line.kind !== "hunk");
  if (codeLines.length <= limit) return codeLines;
  const firstChange = codeLines.findIndex(
    (line) => line.kind === "add" || line.kind === "del",
  );
  const start =
    firstChange > 1 ? Math.min(firstChange - 1, codeLines.length - limit) : 0;
  return codeLines.slice(start, start + limit);
}

/**
 * Compact MonoCode Native inline File Diff Card embedded in transcript turns
 * (e.g. `TS src/surfaces/gridArcade.ts +100 -217` over a 4-6 line unified diff
 * preview). Tapping pushes the full Unified Diff view.
 */
export function InlineFileDiffCard({
  file,
  previewLines = 6,
  onPress,
  style,
}: {
  file: ChangedFile;
  /** Number of unified diff code lines to preview (defaults to 6). */
  previewLines?: number;
  /** Custom press handler; defaults to pushing `/diff` via `keepDiff`. */
  onPress?: () => void;
  style?: StyleProp<ViewStyle>;
}) {
  const colors = useColors();
  const styles = useStyles();
  const diff = useDiffTheme();
  const badge = fileExtensionBadge(file.relative);
  const badgeColor = BADGE_COLORS[badge];
  const preview = selectPreviewLines(file.lines, previewLines);
  const hasStats = file.additions > 0 || file.deletions > 0;

  const handlePress = () => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    if (onPress) {
      onPress();
      return;
    }
    const id = keepDiff(file);
    router.push({ pathname: "/diff", params: { id } });
  };

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        hasStats
          ? `Open diff for ${file.relative}, +${file.additions} -${file.deletions}`
          : `Open diff for ${file.relative}`
      }
      onPress={handlePress}
      style={({ pressed }) => [
        styles.card,
        pressed && styles.cardPressed,
        style,
      ]}
    >
      <View style={styles.header}>
        <View style={styles.headerLeft}>
          <View
            style={[
              styles.badge,
              badgeColor ? { backgroundColor: badgeColor } : styles.badgeNeutral,
            ]}
          >
            <Text
              style={[
                styles.badgeText,
                { color: badgeColor ? "#FFFFFF" : colors.content },
              ]}
              numberOfLines={1}
            >
              {badge}
            </Text>
          </View>
          <Text
            style={styles.path}
            numberOfLines={1}
            ellipsizeMode="middle"
          >
            {file.relative}
          </Text>
        </View>
        {hasStats ? (
          <View style={styles.stats}>
            <Text style={[styles.statText, { color: diff.add.fg }]}>
              +{formatCount(file.additions)}
            </Text>
            <Text style={[styles.statText, { color: diff.del.fg }]}>
              -{formatCount(file.deletions)}
            </Text>
          </View>
        ) : null}
      </View>

      {preview.length > 0 ? (
        <View style={styles.body}>
          {preview.map((line, index) => {
            const lineNumber =
              line.kind === "del" ? line.oldNumber : line.newNumber;
            const sign =
              line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
            const rowBg =
              line.kind === "add"
                ? diff.add.row
                : line.kind === "del"
                  ? diff.del.row
                  : undefined;
            const signColor =
              line.kind === "add"
                ? diff.add.fg
                : line.kind === "del"
                  ? diff.del.fg
                  : "transparent";
            const defaultCodeColor =
              line.kind === "context"
                ? withAlpha(colors.content, 0.72)
                : colors.content;

            return (
              <View
                key={`${line.kind}:${lineNumber ?? index}:${index}`}
                style={[styles.diffRow, rowBg ? { backgroundColor: rowBg } : null]}
              >
                <Text style={styles.lineNumber}>
                  {lineNumber != null ? String(lineNumber) : ""}
                </Text>
                <Text style={[styles.sign, { color: signColor }]}>{sign}</Text>
                <Text
                  style={[styles.code, { color: defaultCodeColor }]}
                  numberOfLines={1}
                >
                  {line.runs && file.palette ? (
                    line.runs.map(([tokenText, colorIndex], runIndex) => (
                      <Text
                        key={runIndex}
                        style={{
                          color: file.palette?.[colorIndex] ?? defaultCodeColor,
                        }}
                      >
                        {tokenText}
                      </Text>
                    ))
                  ) : (
                    line.text
                  )}
                </Text>
              </View>
            );
          })}
        </View>
      ) : null}
    </Pressable>
  );
}

const useStyles = themedStyles((colors) => ({
  card: {
    borderRadius: radii.row,
    borderCurve: "continuous",
    backgroundColor: colors.inkFill03 ?? withAlpha(colors.content, 0.03),
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.stroke,
    overflow: "hidden",
  },
  cardPressed: {
    transform: [{ scale: 0.985 }],
    opacity: 0.92,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    backgroundColor: colors.inkFill03 ?? withAlpha(colors.content, 0.03),
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.hairline ?? withAlpha(colors.content, 0.06),
  },
  headerLeft: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
  },
  badge: {
    minWidth: 20,
    height: 17,
    paddingHorizontal: 4,
    borderRadius: 4,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  badgeNeutral: {
    backgroundColor: colors.inkFill10 ?? withAlpha(colors.content, 0.14),
  },
  badgeText: {
    color: colors.content,
    fontSize: 9,
    fontWeight: "800",
    letterSpacing: -0.2,
  },
  path: {
    flex: 1,
    minWidth: 0,
    color: colors.inkStrong ?? colors.content,
    fontFamily: MONO_FONT,
    fontSize: 12,
    fontWeight: "500",
    lineHeight: 16,
  },
  stats: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flexShrink: 0,
  },
  statText: {
    fontFamily: MONO_FONT,
    fontSize: 12.5,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  body: {
    paddingVertical: 4,
  },
  diffRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingRight: 10,
    paddingLeft: 6,
    minHeight: 19,
  },
  lineNumber: {
    width: 28,
    textAlign: "right",
    paddingRight: 7,
    color: withAlpha(colors.content, 0.3),
    fontFamily: MONO_FONT,
    fontSize: 11.5,
    lineHeight: 18,
    fontVariant: ["tabular-nums"],
    flexShrink: 0,
  },
  sign: {
    width: 12,
    fontFamily: MONO_FONT,
    fontSize: 12.5,
    fontWeight: "600",
    lineHeight: 18,
    flexShrink: 0,
  },
  code: {
    flex: 1,
    fontFamily: MONO_FONT,
    fontSize: 12.5,
    lineHeight: 18,
  },
}));
