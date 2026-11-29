import { useState } from "react";
import { Alert, Pressable, StyleSheet, Text, View } from "react-native";

import type { AgentParentRef } from "@/features/workspace/types";
import { themedStyles } from "@/ui/theme";

/**
 * Compact breadcrumb banner shown under the header when viewing a child agent
 * chat: jumps directly back to the parent orchestrator lead and provides quick
 * Stop / Close controls.
 */
export function ChildAgentBanner({
  parent,
  busy,
  offline,
  onOpenLead,
  onStop,
  onClose,
}: {
  parent: AgentParentRef;
  busy: boolean;
  offline: boolean;
  onOpenLead: () => void;
  onStop?: () => Promise<void>;
  onClose?: () => Promise<void>;
}) {
  const styles = useStyles();
  const [acting, setActing] = useState<"stop" | "close" | null>(null);
  const leadLabel = parent.title ? `← ${parent.title}` : "← Lead";
  const crumb = `${leadLabel} · ${parent.name}`;

  const run = async (kind: "stop" | "close", action: () => Promise<void>) => {
    setActing(kind);
    try {
      await action();
    } catch (reason) {
      Alert?.alert?.(
        kind === "stop" ? `Could not stop ${parent.name}` : `Could not close ${parent.name}`,
        reason instanceof Error ? reason.message : String(reason),
      );
    } finally {
      setActing(null);
    }
  };

  return (
    <View style={styles.bar}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Back to lead${parent.title ? ` ${parent.title}` : ""}, agent ${parent.name}`}
        onPress={onOpenLead}
        hitSlop={6}
        style={({ pressed }) => [styles.crumb, pressed && styles.pressed]}
      >
        <Text style={styles.crumbText} numberOfLines={1}>
          {crumb}
        </Text>
      </Pressable>
      <View style={styles.actions}>
        {busy && onStop ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Stop agent ${parent.name}`}
            accessibilityState={{ disabled: offline || acting !== null }}
            disabled={offline || acting !== null}
            onPress={() => void run("stop", onStop)}
            hitSlop={6}
            style={({ pressed }) => [
              styles.actionChip,
              styles.stopChip,
              (offline || acting !== null) && styles.disabled,
              pressed && styles.pressed,
            ]}
          >
            <Text style={styles.stopText}>
              {acting === "stop" ? "Stopping…" : "Stop"}
            </Text>
          </Pressable>
        ) : null}
        {onClose ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Close agent ${parent.name}`}
            accessibilityState={{ disabled: offline || acting !== null }}
            disabled={offline || acting !== null}
            onPress={() => void run("close", onClose)}
            hitSlop={6}
            style={({ pressed }) => [
              styles.actionChip,
              (offline || acting !== null) && styles.disabled,
              pressed && styles.pressed,
            ]}
          >
            <Text style={styles.closeText}>
              {acting === "close" ? "Closing…" : "Close"}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

const useStyles = themedStyles((colors) => ({
  bar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 14,
    maxWidth: "100%",
  },
  crumb: {
    flexShrink: 1,
    paddingHorizontal: 10,
    paddingVertical: 3,
    borderRadius: 999,
    backgroundColor: colors.fill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.stroke,
  },
  crumbText: {
    color: colors.content,
    fontSize: 12.5,
    fontWeight: "600",
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  actionChip: {
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 999,
    backgroundColor: colors.fill,
  },
  stopChip: {
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.deletions,
  },
  stopText: {
    color: colors.deletions,
    fontSize: 12,
    fontWeight: "600",
  },
  closeText: {
    color: colors.muted,
    fontSize: 12,
    fontWeight: "600",
  },
  disabled: {
    opacity: 0.4,
  },
  pressed: {
    opacity: 0.65,
  },
}));
