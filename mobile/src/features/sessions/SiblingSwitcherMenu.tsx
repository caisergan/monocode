import * as Haptics from "expo-haptics";
import type { ReactNode } from "react";
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import type { AgentEntry } from "@/features/workspace/types";
import { Icon } from "@/ui/Icon";
import { LiquidView } from "@/ui/LiquidView";
import { themedStyles, useColors, withAlpha } from "@/ui/theme";

import { agentIsWorking, agentNeedsYou, agentStatusLabel } from "./agents";
import { ProviderLogo } from "./ProviderLogo";
import { TerminalSpinner } from "./TerminalSpinner";

export type SiblingSwitcherMenuProps = {
  visible: boolean;
  onClose: () => void;
  leadTitle: string;
  currentAgentId: string;
  siblings: readonly AgentEntry[];
  onBackToLead: () => void;
  onSelectSibling: (sessionId: string) => void;
};

/**
 * Floating Liquid Glass popover anchored under the child agent's lineage pill:
 * returns to the parent orchestrator lead or switches directly to any sibling
 * agent without nesting the navigation stack.
 */
export function SiblingSwitcherMenu({
  visible,
  onClose,
  leadTitle,
  currentAgentId,
  siblings,
  onBackToLead,
  onSelectSibling,
}: SiblingSwitcherMenuProps): ReactNode {
  const styles = useStyles();
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { width: screenWidth } = useWindowDimensions();
  const popoverWidth = Math.min(286, Math.max(220, screenWidth - 28));

  return (
    <Modal
      transparent
      visible={visible}
      animationType="fade"
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <View style={styles.overlay}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close agent switcher"
          onPress={onClose}
          style={styles.backdrop}
        />
        <View
          accessibilityViewIsModal
          style={[
            styles.popoverAnchor,
            { top: (insets.top ?? 0) + 52, left: 14, width: popoverWidth },
          ]}
        >
          <LiquidView
            row={false}
            borderRadius={22}
            innerStyle={styles.popoverInner}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Back to Lead, ${leadTitle}`}
              onPress={() => {
                void Haptics.selectionAsync();
                onClose();
                onBackToLead();
              }}
              style={({ pressed }) => [
                styles.row,
                pressed && styles.rowPressed,
              ]}
            >
              <View style={styles.leadDisk}>
                <Icon name="share" size={16} color={colors.orchFg ?? colors.accent} />
              </View>
              <View style={styles.rowText}>
                <Text style={styles.rowTitle} numberOfLines={1}>
                  Back to Lead
                </Text>
                <Text style={styles.rowSubtitle} numberOfLines={1}>
                  {leadTitle}
                </Text>
              </View>
              <Icon name="chevronLeft" size={14} color={colors.faint} />
            </Pressable>

            <View style={styles.separator} />

            {/* Every agent of the lead, this one included and ticked. */}
            <Text style={styles.kicker}>
              {`AGENTS (${siblings.length})`}
            </Text>

            {siblings.length === 0 ? (
              <Text style={styles.empty}>No agents</Text>
            ) : (
              <ScrollView
                style={styles.list}
                showsVerticalScrollIndicator={false}
                bounces={siblings.length > 5}
              >
                {siblings.map((agent, index) => {
                  const isCurrent =
                    !!agent.sessionId && agent.sessionId === currentAgentId;
                  // A closed agent keeps its last `waiting`; it no longer asks.
                  const isBlocked = agentNeedsYou(agent);
                  const isRunning = agentIsWorking(agent);
                  const isFailed =
                    agent.status === "failed" ||
                    (agent.status === "closed" && agent.outcome === "failed");
                  const disabled = !agent.sessionId;
                  const statusText = agentStatusLabel(agent);
                  const statusColor = isBlocked
                    ? colors.caution
                    : isRunning
                      ? colors.accent
                      : isFailed
                        ? colors.deletions
                        : colors.muted;

                  return (
                    <Pressable
                      key={agent.sessionId ?? `${agent.name}-${index}`}
                      accessibilityRole="button"
                      accessibilityLabel={`${agent.name}, ${statusText}${isCurrent ? ", current" : ""}`}
                      accessibilityState={{ selected: isCurrent, disabled }}
                      disabled={disabled}
                      onPress={() => {
                        if (!agent.sessionId) return;
                        if (isCurrent) {
                          onClose();
                          return;
                        }
                        void Haptics.selectionAsync();
                        onClose();
                        onSelectSibling(agent.sessionId);
                      }}
                      style={({ pressed }) => [
                        styles.row,
                        isCurrent && styles.rowCurrent,
                        disabled && styles.rowDisabled,
                        pressed && !disabled && styles.rowPressed,
                      ]}
                    >
                      <View style={styles.agentDisk}>
                        <ProviderLogo
                          harness={agent.harness}
                          size={16}
                          color={colors.content}
                        />
                      </View>
                      <View style={styles.rowText}>
                        <Text style={styles.rowTitle} numberOfLines={1}>
                          {agent.name}
                        </Text>
                        <Text
                          style={[
                            styles.rowSubtitle,
                            { color: statusColor },
                            isBlocked && styles.statusStrong,
                          ]}
                          numberOfLines={1}
                        >
                          {statusText}
                        </Text>
                      </View>
                      {isCurrent ? (
                        <Icon name="check" size={16} color={colors.accent} />
                      ) : isBlocked ? (
                        <View
                          testID={`sibling-blocked-dot-${agent.sessionId ?? agent.name}`}
                          accessibilityElementsHidden
                          style={styles.blockedDot}
                        />
                      ) : isRunning ? (
                        <TerminalSpinner style={styles.spinner} />
                      ) : null}
                    </Pressable>
                  );
                })}
              </ScrollView>
            )}
          </LiquidView>
        </View>
      </View>
    </Modal>
  );
}

const useStyles = themedStyles((colors) => ({
  overlay: {
    flex: 1,
  },
  backdrop: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: "rgba(0, 0, 0, 0.22)",
  },
  popoverAnchor: {
    position: "absolute",
    shadowColor: "#000000",
    shadowOpacity: 0.28,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 12 },
    elevation: 12,
  },
  popoverInner: {
    padding: 6,
    alignItems: "stretch",
    justifyContent: "flex-start",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.stroke,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minHeight: 44,
    paddingHorizontal: 10,
    paddingVertical: 9,
    borderRadius: 15,
    borderCurve: "continuous",
  },
  rowCurrent: {
    backgroundColor: colors.selection,
  },
  rowPressed: {
    backgroundColor: colors.fill,
  },
  rowDisabled: {
    opacity: 0.45,
  },
  leadDisk: {
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: colors.accent?.startsWith("#")
      ? withAlpha(colors.accent, 0.14)
      : colors.fill,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  agentDisk: {
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: colors.fill,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  rowText: {
    flex: 1,
    minWidth: 0,
    gap: 1,
  },
  rowTitle: {
    color: colors.content,
    fontSize: 15,
    fontWeight: "600",
    lineHeight: 19,
  },
  rowSubtitle: {
    color: colors.muted,
    fontSize: 12.5,
    lineHeight: 16,
  },
  statusStrong: {
    fontWeight: "600",
  },
  separator: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: 10,
    marginVertical: 4,
    backgroundColor: colors.stroke,
  },
  kicker: {
    color: colors.faint,
    fontSize: 11,
    fontWeight: "600",
    letterSpacing: 0.6,
    textTransform: "uppercase",
    paddingHorizontal: 10,
    paddingTop: 4,
    paddingBottom: 4,
  },
  list: {
    maxHeight: 280,
  },
  empty: {
    color: colors.muted,
    fontSize: 13,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  blockedDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
    backgroundColor: colors.caution,
    flexShrink: 0,
  },
  spinner: {
    color: colors.accent,
    fontSize: 13,
    lineHeight: 16,
    flexShrink: 0,
  },
}));
