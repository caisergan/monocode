import { BottomSheet, RNHostView } from "@expo/ui";
import { Divider, HStack, Spacer, Text, VStack } from "@expo/ui/swift-ui";
import {
  background,
  font,
  foregroundStyle,
  monospacedDigit,
  padding,
  shapes,
} from "@expo/ui/swift-ui/modifiers";
import { Fragment } from "react";
import { Platform, StyleSheet, Text as RNText, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import type { TurnMetrics } from "@/features/workspace/types";
import { radii, themedStyles, withAlpha, useColors } from "@/ui/theme";

import {
  formatClockTime,
  turnMetricsSheet,
  type MetricStat,
} from "./transcriptFormat";

const CARD_SHAPE = shapes.roundedRectangle({
  cornerRadius: radii.card,
  roundedCornerStyle: "continuous",
});
const SECONDARY = foregroundStyle({ type: "hierarchical", style: "secondary" });

/**
 * Native bottom sheet with one turn's token metrics, sized to fit them: its
 * rates (including cache hit, cache TTL, output speed, duration, list cost),
 * then each token count in full, styled as an Obsidian `#121318` inset with
 * `content(0.06)` hairlines and strict tabular numerals.
 */
export function TurnMetricsSheet({
  isPresented,
  onDismiss,
  metrics,
  elapsedMs,
  outputRate,
  completedAt,
}: {
  isPresented: boolean;
  onDismiss: () => void;
  metrics?: TurnMetrics;
  elapsedMs: number | null;
  outputRate?: number;
  completedAt?: number;
}) {
  const { highlights, tokens } = turnMetricsSheet(metrics, elapsedMs, outputRate);
  // SwiftUI stacks have no Android view, so Android builds the same sheet
  // from React Native views.
  if (Platform.OS === "android") {
    return (
      <AndroidSheet
        isPresented={isPresented}
        onDismiss={onDismiss}
        highlights={highlights}
        tokens={tokens}
        completedAt={completedAt}
      />
    );
  }
  return (
    <BottomSheet
      isPresented={isPresented}
      onDismiss={onDismiss}
      contentPadding={{ top: 28, left: 20, right: 20, bottom: 12 }}
    >
      <VStack alignment="leading" spacing={20}>
        <VStack alignment="leading" spacing={2}>
          <Text modifiers={[font({ textStyle: "title3", weight: "semibold" })]}>
            Turn metrics
          </Text>
          {completedAt != null ? (
            <Text modifiers={[font({ textStyle: "subheadline" }), SECONDARY, monospacedDigit()]}>
              {`Finished at ${formatClockTime(completedAt)}`}
            </Text>
          ) : null}
        </VStack>

        {highlights.length > 0 ? <StatGroup stats={highlights} /> : null}
        {tokens.length > 0 ? <StatGroup title="Tokens" stats={tokens} /> : null}
      </VStack>
    </BottomSheet>
  );
}

/** Stats as rows in one rounded Obsidian inset card, under an optional heading. */
function StatGroup({ title, stats }: { title?: string; stats: MetricStat[] }) {
  const colors = useColors();
  return (
    <VStack alignment="leading" spacing={8}>
      {title ? (
        <Text
          modifiers={[
            font({ textStyle: "footnote", weight: "semibold" }),
            SECONDARY,
            padding({ leading: 4 }),
          ]}
        >
          {title}
        </Text>
      ) : null}
      <VStack
        spacing={0}
        modifiers={[
          background(colors.inkFill04 ?? withAlpha(colors.content, 0.04), CARD_SHAPE),
        ]}
      >
        {stats.map((stat, index) => (
          <Fragment key={stat.label}>
            {index > 0 ? (
              <Divider modifiers={[padding({ leading: 16 })]} />
            ) : null}
            <HStack modifiers={[padding({ horizontal: 16, vertical: 13 })]}>
              <Text modifiers={[SECONDARY]}>{stat.label}</Text>
              <Spacer />
              <Text modifiers={[font({ weight: "medium" }), monospacedDigit()]}>
                {statValue(stat)}
              </Text>
            </HStack>
          </Fragment>
        ))}
      </VStack>
    </VStack>
  );
}

const statValue = (stat: MetricStat) =>
  stat.unit === "%" ? `${stat.value}%` : stat.unit ? `${stat.value} ${stat.unit}` : stat.value;

function AndroidSheet({
  isPresented,
  onDismiss,
  highlights,
  tokens,
  completedAt,
}: {
  isPresented: boolean;
  onDismiss: () => void;
  highlights: MetricStat[];
  tokens: MetricStat[];
  completedAt?: number;
}) {
  const colors = useColors();
  const styles = useStyles();
  const { width } = useWindowDimensions();
  const { bottom } = useSafeAreaInsets();
  return (
    <BottomSheet
      isPresented={isPresented}
      onDismiss={onDismiss}
      contentPadding={0}
      containerColor={colors.sheet}
    >
      <RNHostView matchContents={{ vertical: true }}>
        <View style={[styles.sheet, { width, paddingBottom: Math.max(bottom, 12) + 12 }]}>
          <View style={styles.header}>
            <RNText accessibilityRole="header" style={styles.title}>
              Turn metrics
            </RNText>
            {completedAt != null ? (
              <RNText style={styles.subtitle}>
                {`Finished at ${formatClockTime(completedAt)}`}
              </RNText>
            ) : null}
          </View>
          {highlights.length > 0 ? <AndroidStatGroup stats={highlights} /> : null}
          {tokens.length > 0 ? <AndroidStatGroup title="Tokens" stats={tokens} /> : null}
        </View>
      </RNHostView>
    </BottomSheet>
  );
}

function AndroidStatGroup({ title, stats }: { title?: string; stats: MetricStat[] }) {
  const styles = useStyles();
  return (
    <View style={styles.group}>
      {title ? <RNText style={styles.groupTitle}>{title}</RNText> : null}
      <View style={styles.card}>
        {stats.map((stat, index) => (
          <Fragment key={stat.label}>
            {index > 0 ? <View style={styles.divider} /> : null}
            <View style={styles.row}>
              <RNText style={styles.label}>{stat.label}</RNText>
              <RNText style={styles.value}>{statValue(stat)}</RNText>
            </View>
          </Fragment>
        ))}
      </View>
    </View>
  );
}

const useStyles = themedStyles((colors) => ({
  sheet: {
    paddingTop: 28,
    paddingHorizontal: 20,
    gap: 20,
    backgroundColor: colors.sheet,
  },
  header: { gap: 2 },
  title: {
    color: colors.inkStrong ?? colors.content,
    fontSize: 20,
    fontWeight: "600",
    letterSpacing: -0.3,
  },
  subtitle: {
    color: colors.muted,
    fontSize: 14,
    fontVariant: ["tabular-nums"],
  },
  group: { gap: 8 },
  groupTitle: {
    color: withAlpha(colors.content, 0.45),
    fontSize: 11.5,
    fontWeight: "600",
    letterSpacing: 0.3,
    textTransform: "uppercase",
    paddingLeft: 4,
  },
  card: {
    backgroundColor: colors.inkFill03 ?? withAlpha(colors.content, 0.03),
    borderRadius: radii.card,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.stroke,
    overflow: "hidden",
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    marginLeft: 16,
    backgroundColor: colors.hairline ?? withAlpha(colors.content, 0.06),
  },
  row: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingVertical: 13,
  },
  label: { color: colors.muted, fontSize: 15 },
  value: {
    color: colors.inkStrong ?? colors.content,
    fontSize: 15,
    fontWeight: "500",
    fontVariant: ["tabular-nums"],
  },
}));
