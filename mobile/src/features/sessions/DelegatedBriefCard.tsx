import * as Haptics from "expo-haptics";
import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { Icon } from "@/ui/Icon";
import { themedStyles, useColors, withAlpha } from "@/ui/theme";

import { formatClockTime } from "./transcriptFormat";

export type DelegatedBriefContext = {
  leadTitle: string;
  model?: string;
  branch?: string;
  statusLabel?: string;
  onOpenLead?: () => void;
};

const COLLAPSE_CHARS = 140;
const COLLAPSE_LINES = 3;

function exceedsPreview(text: string): boolean {
  if (text.length > COLLAPSE_CHARS) return true;
  return text.split("\n").length > COLLAPSE_LINES;
}

/**
 * Stripe-free hairline card framing a child agent's opening delegated prompt
 * from its parent orchestrator lead, replacing the right-aligned user bubble
 * on the first turn while leaving subsequent user steering turns as bubbles.
 */
export function DelegatedBriefCard({
  text,
  at,
  context,
}: {
  text: string;
  at?: number;
  context: DelegatedBriefContext;
}) {
  const styles = useStyles();
  const colors = useColors();
  const [expanded, setExpanded] = useState(false);
  const [measuredOverflow, setMeasuredOverflow] = useState(false);

  const trimmed = text.trim();
  const collapsible = exceedsPreview(trimmed) || measuredOverflow;
  const hasMeta = !!(context.model || context.branch || context.statusLabel);

  return (
    <View style={styles.card}>
      <View style={styles.header}>
        <Pressable
          accessibilityRole={context.onOpenLead ? "button" : undefined}
          accessibilityLabel={`From ${context.leadTitle}`}
          disabled={!context.onOpenLead}
          hitSlop={6}
          onPress={() => {
            if (!context.onOpenLead) return;
            void Haptics.selectionAsync();
            context.onOpenLead();
          }}
          style={({ pressed }) => [
            styles.leadLink,
            pressed && context.onOpenLead && styles.pressed,
          ]}
        >
          <View style={styles.mark}>
            <Icon name="share" size={12} color={colors.accent} />
          </View>
          <Text numberOfLines={1} style={styles.fromText}>
            {"From "}
            <Text style={styles.leadTitle}>{context.leadTitle}</Text>
          </Text>
          {context.onOpenLead ? (
            <Icon name="chevronRight" size={13} color={colors.accent} />
          ) : null}
        </Pressable>
        {at != null ? (
          <Text style={styles.time}>{formatClockTime(at)}</Text>
        ) : null}
      </View>

      {hasMeta ? (
        <View style={styles.metaRow}>
          {context.model ? (
            <View style={styles.metaPill}>
              <Text numberOfLines={1} style={styles.metaText}>
                {context.model}
              </Text>
            </View>
          ) : null}
          {context.branch ? (
            <View style={styles.metaPill}>
              <Icon name="branch" size={11} color={colors.muted} />
              <Text numberOfLines={1} style={styles.metaText}>
                {context.branch}
              </Text>
            </View>
          ) : null}
          {context.statusLabel ? (
            <View style={styles.metaPill}>
              <Text numberOfLines={1} style={styles.metaText}>
                {context.statusLabel}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}

      {trimmed ? (
        <Text
          selectable
          style={styles.body}
          numberOfLines={collapsible && !expanded ? COLLAPSE_LINES : undefined}
          onTextLayout={(event) => {
            if (expanded) return;
            const lines = event.nativeEvent.lines;
            const renderedChars = lines.map((line) => line.text).join("").length;
            const rawChars = trimmed.replace(/\n/g, "").length;
            if (
              lines.length > COLLAPSE_LINES ||
              (lines.length >= COLLAPSE_LINES && renderedChars < rawChars)
            ) {
              setMeasuredOverflow(true);
            }
          }}
        >
          {trimmed}
        </Text>
      ) : null}

      {collapsible ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          hitSlop={8}
          onPress={() => {
            void Haptics.selectionAsync();
            setExpanded((was) => !was);
          }}
          style={({ pressed }) => [styles.toggle, pressed && styles.pressed]}
        >
          <Text style={styles.toggleText}>
            {expanded ? "Show less" : "Show more"}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const useStyles = themedStyles((colors) => ({
  card: {
    borderRadius: 18,
    borderCurve: "continuous",
    backgroundColor: colors.fill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.stroke,
    marginHorizontal: 16,
    marginVertical: 8,
    padding: 14,
    gap: 8,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  leadLink: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
    minWidth: 0,
  },
  mark: {
    width: 20,
    height: 20,
    borderRadius: 10,
    backgroundColor: colors.accent?.startsWith("#")
      ? withAlpha(colors.accent, 0.16)
      : colors.fill,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  fromText: {
    color: colors.muted,
    fontSize: 13,
    fontWeight: "500",
    lineHeight: 18,
    flexShrink: 1,
  },
  leadTitle: {
    color: colors.content,
    fontWeight: "600",
  },
  time: {
    color: colors.faint,
    fontSize: 12,
    fontVariant: ["tabular-nums"],
    flexShrink: 0,
  },
  metaRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  metaPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    backgroundColor: colors.fill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.stroke,
    maxWidth: "100%",
  },
  metaText: {
    color: colors.muted,
    fontSize: 11.5,
    fontWeight: "500",
    lineHeight: 15,
    flexShrink: 1,
  },
  body: {
    color: colors.content,
    fontSize: 14.5,
    lineHeight: 20,
  },
  toggle: {
    alignSelf: "flex-start",
  },
  toggleText: {
    color: colors.accent,
    fontSize: 13,
    fontWeight: "600",
    lineHeight: 18,
  },
  pressed: {
    opacity: 0.65,
  },
}));
