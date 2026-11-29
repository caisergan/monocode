import * as Haptics from "expo-haptics";
import { router } from "expo-router";
import { useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useConnection } from "@/features/connection/ConnectionProvider";
import { sessionRoute } from "@/features/workspace/routing";
import type { AgentEntry, OrchestrationInfo } from "@/features/workspace/types";
import {
  useConversation,
  useWorkspace,
} from "@/features/workspace/WorkspaceProvider";
import { Icon, type IconName } from "@/ui/Icon";
import { radii, themedStyles, useColors, withAlpha } from "@/ui/theme";

import {
  agentStatusLabel,
  leadRollup,
  orchestrationDriverLabel,
} from "./agents";
import { ProviderLogo } from "./ProviderLogo";
import { useSessionLayout } from "./SessionScreen";

const failed = (title: string) => (reason: unknown) =>
  Alert.alert(title, reason instanceof Error ? reason.message : String(reason));

/**
 * Full-roster sheet for an orchestrator lead: shows driver badge, live counts,
 * open agents with Stop/Close quick actions, a collapsible past-agents section
 * with outcome badges, and a destructive "Stop lead & all agents" action.
 */
export function AgentRoster({
  projectId,
  sessionId,
  orchestration: givenOrchestration,
  onOpenAgent,
}: {
  projectId: string;
  sessionId: string;
  /** Optional override for tests or previews; defaults to live workspace state. */
  orchestration?: OrchestrationInfo | null;
  /** Optional handler when tapping an agent row; defaults to closing sheet & opening chat. */
  onOpenAgent?: (agent: AgentEntry) => void;
}) {
  const styles = useStyles();
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { pageTop } = useSessionLayout();
  const { connected } = useConnection();
  const {
    findSession,
    stopAgent,
    closeAgent,
    stopLeadAndAgents,
  } = useWorkspace();
  const conversation = useConversation(sessionId, !givenOrchestration);
  const lead = findSession(sessionId);
  const orchestration =
    givenOrchestration !== undefined
      ? givenOrchestration
      : (conversation.orchestration ?? lead?.orchestration ?? null);
  const rollup = leadRollup(orchestration);
  const driverLabel = orchestrationDriverLabel(orchestration?.driver);
  const driverIcon: IconName =
    orchestration?.driver === "host"
      ? "globe"
      : orchestration?.driver === "offline"
        ? "computerOff"
        : "computer";
  const isLive =
    !!lead?.busy ||
    conversation.busy ||
    !!orchestration?.live ||
    rollup.running > 0 ||
    rollup.blocked > 0;

  const [pastOpen, setPastOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [stoppingAll, setStoppingAll] = useState(false);

  const openAgent = (agent: AgentEntry) => {
    if (!agent.sessionId) return;
    if (onOpenAgent) {
      onOpenAgent(agent);
      return;
    }
    router.back();
    router.push(sessionRoute(projectId, agent.sessionId, sessionId));
  };

  const handleStopAgent = async (agent: AgentEntry) => {
    const key = `stop:${agent.name}`;
    setBusyAction(key);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    try {
      await stopAgent(sessionId, agent.name);
    } catch (reason) {
      failed(`Could not stop ${agent.name}`)(reason);
    } finally {
      setBusyAction(null);
    }
  };

  const handleCloseAgent = async (agent: AgentEntry) => {
    const key = `close:${agent.name}`;
    setBusyAction(key);
    void Haptics.selectionAsync();
    try {
      await closeAgent(sessionId, agent.name);
    } catch (reason) {
      failed(`Could not close ${agent.name}`)(reason);
    } finally {
      setBusyAction(null);
    }
  };

  const confirmStopAll = () => {
    Alert.alert(
      "Stop lead & all agents?",
      "This stops the orchestrator lead and every running agent.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Stop all",
          style: "destructive",
          onPress: () => {
            setStoppingAll(true);
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);
            void stopLeadAndAgents(sessionId)
              .catch(failed("Could not stop lead and agents"))
              .finally(() => setStoppingAll(false));
          },
        },
      ],
    );
  };

  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={[
        styles.content,
        {
          paddingTop: pageTop + 8,
          paddingBottom: Math.max(insets.bottom, 20) + 24,
        },
      ]}
      showsVerticalScrollIndicator={false}
    >
      {/* Header summary: lead title, driver badge, and live counts */}
      <View style={styles.summary}>
        <Text style={styles.leadTitle} numberOfLines={2}>
          {lead?.title || "Orchestrator"}
        </Text>
        <View style={styles.pillRow}>
          {driverLabel ? (
            <View
              style={[
                styles.pill,
                orchestration?.driver === "offline" && styles.pillCaution,
                orchestration?.driver === "host" && styles.pillAccent,
              ]}
            >
              <Icon
                name={driverIcon}
                size={13}
                color={
                  orchestration?.driver === "offline"
                    ? colors.caution
                    : orchestration?.driver === "host"
                      ? colors.accent
                      : colors.muted
                }
              />
              <Text
                style={[
                  styles.pillText,
                  orchestration?.driver === "offline" && styles.pillTextCaution,
                  orchestration?.driver === "host" && styles.pillTextAccent,
                ]}
              >
                {driverLabel}
              </Text>
            </View>
          ) : null}
          {rollup.running > 0 ? (
            <View style={[styles.pill, styles.pillAccent]}>
              <View style={[styles.dot, { backgroundColor: colors.accent }]} />
              <Text style={styles.pillTextAccent}>
                {rollup.running} working
              </Text>
            </View>
          ) : null}
          {rollup.blocked > 0 ? (
            <View style={[styles.pill, styles.pillCaution]}>
              <View style={[styles.dot, { backgroundColor: colors.caution }]} />
              <Text style={styles.pillTextCaution}>
                {rollup.blocked === 1
                  ? "1 needs you"
                  : `${rollup.blocked} need you`}
              </Text>
            </View>
          ) : null}
          {rollup.failed > 0 ? (
            <View style={[styles.pill, styles.pillDanger]}>
              <View style={[styles.dot, { backgroundColor: colors.deletions }]} />
              <Text style={styles.pillTextDanger}>
                {rollup.failed} failed
              </Text>
            </View>
          ) : null}
        </View>
      </View>

      {/* Open agents */}
      <View style={styles.section}>
        <Text accessibilityRole="header" style={styles.sectionHeading}>
          {rollup.open > 0 ? `Active agents (${rollup.open})` : "Active agents"}
        </Text>
        {rollup.openAgents.length > 0 ? (
          <View style={styles.card}>
            {rollup.openAgents.map((agent, index) => (
              <View key={`${agent.sessionId ?? agent.name}:${index}`}>
                {index > 0 ? <View style={styles.divider} /> : null}
                <AgentRow
                  agent={agent}
                  connected={connected}
                  busyAction={busyAction}
                  onPress={() => openAgent(agent)}
                  onStop={
                    agent.status === "running"
                      ? () => void handleStopAgent(agent)
                      : undefined
                  }
                  onClose={() => void handleCloseAgent(agent)}
                />
              </View>
            ))}
          </View>
        ) : (
          <View style={styles.emptyCard}>
            <Text style={styles.emptyText}>No active agents.</Text>
          </View>
        )}
      </View>

      {/* Collapsible past agents */}
      {rollup.pastAgents.length > 0 ? (
        <View style={styles.section}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: pastOpen }}
            accessibilityLabel={`${rollup.pastAgents.length} past ${
              rollup.pastAgents.length === 1 ? "agent" : "agents"
            }`}
            onPress={() => {
              void Haptics.selectionAsync();
              setPastOpen((was) => !was);
            }}
            style={({ pressed }) => [styles.pastToggle, pressed && styles.pressed]}
          >
            <Icon
              name={pastOpen ? "chevronDown" : "chevronRight"}
              size={16}
              color={colors.muted}
            />
            <Text style={styles.pastToggleLabel}>
              {`${rollup.pastAgents.length} past ${
                rollup.pastAgents.length === 1 ? "agent" : "agents"
              }`}
            </Text>
          </Pressable>
          {pastOpen ? (
            <View style={styles.card}>
              {rollup.pastAgents.map((agent, index) => (
                <View key={`${agent.sessionId ?? agent.name}:past:${index}`}>
                  {index > 0 ? <View style={styles.divider} /> : null}
                  <AgentRow
                    agent={agent}
                    past
                    connected={connected}
                    busyAction={busyAction}
                    onPress={() => openAgent(agent)}
                  />
                </View>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}

      {/* Destructive stop-all control when lead or any agent is live */}
      {isLive ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Stop lead and all agents"
          accessibilityState={{ disabled: !connected || stoppingAll }}
          disabled={!connected || stoppingAll}
          onPress={confirmStopAll}
          style={({ pressed }) => [
            styles.stopAllButton,
            (!connected || stoppingAll) && styles.disabled,
            pressed && styles.pressed,
          ]}
        >
          {stoppingAll ? (
            <ActivityIndicator size="small" color={colors.deletions} />
          ) : (
            <Text style={styles.stopAllLabel}>Stop lead & all agents</Text>
          )}
        </Pressable>
      ) : null}
    </ScrollView>
  );
}

function AgentRow({
  agent,
  past = false,
  connected,
  busyAction,
  onPress,
  onStop,
  onClose,
}: {
  agent: AgentEntry;
  past?: boolean;
  connected: boolean;
  busyAction: string | null;
  onPress: () => void;
  onStop?: () => void;
  onClose?: () => void;
}) {
  const styles = useStyles();
  const colors = useColors();
  const statusText = agentStatusLabel(agent);
  const dotColor = statusColor(agent, colors);
  const model = agent.modelName || agent.model;
  const stopping = busyAction === `stop:${agent.name}`;
  const closing = busyAction === `close:${agent.name}`;
  const actionDisabled = !connected || busyAction !== null;

  return (
    <View style={styles.row}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${agent.name}, ${statusText}${agent.title ? `, ${agent.title}` : ""}`}
        disabled={!agent.sessionId}
        onPress={onPress}
        style={({ pressed }) => [styles.rowMain, pressed && styles.pressed]}
      >
        <View style={styles.rowTop}>
          <View style={[styles.statusDot, { backgroundColor: dotColor }]} />
          <Text style={styles.agentName} numberOfLines={1}>
            {agent.name}
          </Text>
          <View
            style={[
              styles.statusPill,
              { backgroundColor: withAlpha(dotColor, 0.14) },
            ]}
          >
            <Text style={[styles.statusPillText, { color: dotColor }]}>
              {statusText}
            </Text>
          </View>
          {agent.sessionId ? (
            <Icon name="chevronRight" size={16} color={colors.faint} />
          ) : null}
        </View>
        {agent.title ? (
          <Text style={styles.agentTitle} numberOfLines={2}>
            {agent.title}
          </Text>
        ) : null}
        <View style={styles.metaRow}>
          <ProviderLogo harness={agent.harness} size={13} color={colors.muted} />
          {model ? (
            <Text style={styles.metaText} numberOfLines={1}>
              {model}
            </Text>
          ) : null}
          {agent.branch ? (
            <View style={styles.branch}>
              <Icon name="branch" size={12} color={colors.faint} />
              <Text style={styles.metaText} numberOfLines={1}>
                {agent.branch}
              </Text>
            </View>
          ) : null}
        </View>
      </Pressable>

      {!past && (onStop || onClose) ? (
        <View style={styles.rowActions}>
          {onStop ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Stop ${agent.name}`}
              accessibilityState={{ disabled: actionDisabled }}
              disabled={actionDisabled}
              onPress={onStop}
              style={({ pressed }) => [
                styles.actionButton,
                styles.stopButton,
                actionDisabled && styles.disabled,
                pressed && styles.pressed,
              ]}
            >
              <Text style={styles.stopButtonText}>
                {stopping ? "Stopping…" : "Stop"}
              </Text>
            </Pressable>
          ) : null}
          {onClose ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Close ${agent.name}`}
              accessibilityState={{ disabled: actionDisabled }}
              disabled={actionDisabled}
              onPress={onClose}
              style={({ pressed }) => [
                styles.actionButton,
                actionDisabled && styles.disabled,
                pressed && styles.pressed,
              ]}
            >
              <Text style={styles.actionButtonText}>
                {closing ? "Closing…" : "Close"}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function statusColor(
  agent: AgentEntry,
  colors: ReturnType<typeof useColors>,
): string {
  if (agent.status === "closed") {
    if (agent.outcome === "completed") return colors.additions;
    if (agent.outcome === "failed") return colors.deletions;
    return colors.faint;
  }
  if (agent.status === "blocked" || agent.waiting) return colors.caution;
  if (agent.status === "running") return colors.accent;
  if (agent.status === "completed") return colors.additions;
  if (agent.status === "failed") return colors.deletions;
  return colors.muted;
}

const useStyles = themedStyles((colors) => ({
  screen: {
    flex: 1,
    backgroundColor: colors.sheet,
  },
  content: {
    paddingHorizontal: 16,
    gap: 20,
  },
  summary: {
    gap: 10,
    paddingHorizontal: 4,
  },
  leadTitle: {
    color: colors.content,
    fontSize: 20,
    fontWeight: "700",
    lineHeight: 26,
  },
  pillRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radii.pill,
    backgroundColor: colors.fill,
  },
  pillAccent: {
    backgroundColor: withAlpha(colors.accent, 0.14),
  },
  pillCaution: {
    backgroundColor: withAlpha(colors.caution, 0.16),
  },
  pillDanger: {
    backgroundColor: withAlpha(colors.deletions, 0.14),
  },
  pillText: {
    color: colors.muted,
    fontSize: 12.5,
    fontWeight: "600",
  },
  pillTextAccent: {
    color: colors.accent,
    fontSize: 12.5,
    fontWeight: "600",
  },
  pillTextCaution: {
    color: colors.caution,
    fontSize: 12.5,
    fontWeight: "600",
  },
  pillTextDanger: {
    color: colors.deletions,
    fontSize: 12.5,
    fontWeight: "600",
  },
  dot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  section: {
    gap: 8,
  },
  sectionHeading: {
    paddingHorizontal: 4,
    color: colors.muted,
    fontSize: 13,
    fontWeight: "600",
  },
  card: {
    borderRadius: radii.card,
    borderCurve: "continuous",
    backgroundColor: colors.listCard,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.stroke,
    overflow: "hidden",
  },
  emptyCard: {
    borderRadius: radii.card,
    borderCurve: "continuous",
    backgroundColor: colors.listCard,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.stroke,
    paddingHorizontal: 16,
    paddingVertical: 20,
    alignItems: "center",
  },
  emptyText: {
    color: colors.muted,
    fontSize: 14,
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: 16,
    backgroundColor: colors.listDivider,
  },
  row: {
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 10,
  },
  rowMain: {
    gap: 6,
  },
  rowTop: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  agentName: {
    flex: 1,
    color: colors.content,
    fontSize: 16,
    fontWeight: "600",
  },
  statusPill: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: radii.pill,
  },
  statusPillText: {
    fontSize: 12,
    fontWeight: "600",
  },
  agentTitle: {
    color: colors.muted,
    fontSize: 14,
    lineHeight: 19,
  },
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    marginTop: 2,
  },
  branch: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 1,
  },
  metaText: {
    flexShrink: 1,
    color: colors.muted,
    fontSize: 12.5,
  },
  rowActions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 8,
  },
  actionButton: {
    minHeight: 34,
    paddingHorizontal: 14,
    borderRadius: radii.pill,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.fill,
  },
  actionButtonText: {
    color: colors.content,
    fontSize: 13.5,
    fontWeight: "600",
  },
  stopButton: {
    backgroundColor: withAlpha(colors.deletions, 0.14),
  },
  stopButtonText: {
    color: colors.deletions,
    fontSize: 13.5,
    fontWeight: "600",
  },
  pastToggle: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 4,
    paddingVertical: 6,
  },
  pastToggleLabel: {
    color: colors.muted,
    fontSize: 14,
    fontWeight: "600",
  },
  stopAllButton: {
    minHeight: 48,
    borderRadius: radii.pill,
    borderCurve: "continuous",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: withAlpha(colors.deletions, 0.14),
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: withAlpha(colors.deletions, 0.3),
    marginTop: 4,
  },
  stopAllLabel: {
    color: colors.deletions,
    fontSize: 15,
    fontWeight: "600",
  },
  disabled: {
    opacity: 0.4,
  },
  pressed: {
    opacity: 0.65,
  },
}));
