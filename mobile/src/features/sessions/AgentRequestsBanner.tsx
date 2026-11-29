import { useState } from "react";
import { Alert, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";

import { useConnection } from "@/features/connection/ConnectionProvider";
import type { AgentRequest, ApprovalDecision } from "@/features/workspace/types";
import { useWorkspace } from "@/features/workspace/WorkspaceProvider";
import { Icon } from "@/ui/Icon";
import { LiquidView } from "@/ui/LiquidView";
import { themedStyles, useColors } from "@/ui/theme";

const MARGIN = 12;
const CARD_RADIUS = 22;
const ROW_RADIUS = 12;
const PILL_RADIUS = 999;

/**
 * Attention card rendered above the composer on an orchestrator lead when one
 * or more child agents are blocked on an approval or question. Supports direct
 * inline Allow / Allow for session / Deny for approvals (targeting the child
 * agent's sessionId) and a one-tap "Open agent" action for full context or
 * answering questions.
 */
export function AgentRequestsBanner({
  requests,
  onOpenAgent,
}: {
  requests: AgentRequest[];
  onOpenAgent: (sessionId: string) => void;
}) {
  const styles = useStyles();
  const colors = useColors();
  const { approve } = useWorkspace();
  const { connected } = useConnection();
  const [index, setIndex] = useState(0);
  const [sending, setSending] = useState<ApprovalDecision | null>(null);

  if (requests.length === 0) return null;
  const currentIndex = Math.min(index, requests.length - 1);
  const request = requests[currentIndex];
  const approval = request.kind === "approval" ? request.approval : undefined;
  const question = request.kind === "question" ? request.question : undefined;
  const disabled = sending !== null || !connected;

  const decide = async (decision: ApprovalDecision) => {
    if (!approval) return;
    setSending(decision);
    try {
      await approve(request.sessionId, approval.requestId, decision);
    } catch (reason) {
      Alert.alert(
        decision === "deny" ? "Not denied" : "Not allowed",
        reason instanceof Error ? reason.message : String(reason),
      );
    } finally {
      setSending(null);
    }
  };

  const headline =
    request.kind === "approval"
      ? `Agent ${request.name} needs approval`
      : `Agent ${request.name} has a question`;
  const promptTitle =
    request.kind === "approval"
      ? (approval?.title ?? request.title)
      : (question?.questions[0]?.prompt ?? question?.title ?? request.title);

  return (
    <Animated.View
      entering={FadeIn.duration(180)}
      exiting={FadeOut.duration(180)}
      style={styles.card}
      accessibilityLiveRegion="polite"
    >
      <LiquidView
        fill
        row={false}
        borderRadius={CARD_RADIUS}
        style={StyleSheet.absoluteFill}
      >
        <View />
      </LiquidView>

      <View style={styles.header}>
        <View style={styles.dot} />
        <Text style={styles.headline} numberOfLines={1}>
          {headline}
        </Text>
        {requests.length > 1 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Next blocked agent, ${currentIndex + 1} of ${requests.length}`}
            hitSlop={8}
            onPress={() => setIndex((currentIndex + 1) % requests.length)}
            style={({ pressed }) => [styles.counter, pressed && styles.pressed]}
          >
            <Text style={styles.counterText}>
              {`${currentIndex + 1}/${requests.length}`}
            </Text>
            <Icon name="chevronRight" size={12} color={colors.caution} />
          </Pressable>
        ) : null}
      </View>

      {promptTitle ? (
        <Text style={styles.title} numberOfLines={3}>
          {promptTitle}
        </Text>
      ) : null}

      {approval?.detail ? (
        <View style={styles.detailBox}>
          <Text style={styles.detailText} numberOfLines={3}>
            {approval.detail}
          </Text>
        </View>
      ) : null}

      <View style={styles.footer}>
        {!connected && request.kind === "approval" ? (
          <Text style={styles.offline} numberOfLines={1}>
            Reconnect to answer
          </Text>
        ) : null}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Open agent ${request.name}`}
          onPress={() => onOpenAgent(request.sessionId)}
          hitSlop={6}
          style={({ pressed }) => [
            request.kind === "question" ? styles.allow : styles.openSecondary,
            pressed && styles.pressed,
          ]}
        >
          <Text
            style={
              request.kind === "question"
                ? styles.allowLabel
                : styles.openSecondaryLabel
            }
          >
            Open agent
          </Text>
        </Pressable>

        {approval ? (
          <>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled }}
              disabled={disabled}
              onPress={() => void decide("deny")}
              hitSlop={6}
              style={({ pressed }) => [
                styles.deny,
                (pressed || disabled) && styles.pressed,
              ]}
            >
              <Text style={styles.denyLabel}>
                {sending === "deny" ? "Denying…" : "Deny"}
              </Text>
            </Pressable>
            {approval.canRemember ? (
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ disabled }}
                disabled={disabled}
                onPress={() => void decide("session")}
                style={({ pressed }) => [
                  styles.remember,
                  disabled && styles.disabled,
                  pressed && styles.pressed,
                ]}
              >
                <Text style={styles.rememberLabel}>
                  {sending === "session" ? "Allowing…" : "Allow for session"}
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled }}
              disabled={disabled}
              onPress={() => void decide("allow")}
              style={({ pressed }) => [
                styles.allow,
                disabled && styles.disabled,
                pressed && styles.pressed,
              ]}
            >
              <Text style={styles.allowLabel}>
                {sending === "allow" ? "Allowing…" : "Allow"}
              </Text>
            </Pressable>
          </>
        ) : null}
      </View>
    </Animated.View>
  );
}

const useStyles = themedStyles((colors) => ({
  card: {
    marginHorizontal: MARGIN,
    marginBottom: 8,
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 12,
    gap: 6,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: colors.caution,
  },
  headline: {
    flex: 1,
    color: colors.caution,
    fontSize: 13,
    fontWeight: "600",
  },
  counter: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: PILL_RADIUS,
    backgroundColor: colors.fill,
  },
  counterText: {
    color: colors.caution,
    fontSize: 12,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  title: {
    color: colors.content,
    fontSize: 15,
    fontWeight: "500",
    lineHeight: 20,
  },
  detailBox: {
    borderRadius: ROW_RADIUS,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.stroke,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  detailText: {
    color: colors.muted,
    fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
    fontSize: 12,
    lineHeight: 17,
  },
  footer: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 8,
    marginTop: 6,
  },
  offline: {
    flex: 1,
    color: colors.muted,
    fontSize: 12,
  },
  openSecondary: {
    marginRight: "auto",
    paddingVertical: 6,
    paddingHorizontal: 2,
  },
  openSecondaryLabel: {
    color: colors.accent,
    fontSize: 14,
    fontWeight: "600",
  },
  deny: {
    paddingVertical: 6,
    paddingHorizontal: 6,
  },
  denyLabel: {
    color: colors.muted,
    fontSize: 14,
  },
  remember: {
    height: 34,
    paddingHorizontal: 12,
    borderRadius: PILL_RADIUS,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.fill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.stroke,
  },
  rememberLabel: {
    color: colors.content,
    fontSize: 13,
    fontWeight: "600",
  },
  allow: {
    height: 34,
    paddingHorizontal: 15,
    borderRadius: PILL_RADIUS,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.content,
  },
  allowLabel: {
    color: colors.inverse,
    fontSize: 14,
    fontWeight: "600",
  },
  disabled: {
    opacity: 0.4,
  },
  pressed: {
    opacity: 0.6,
  },
}));
