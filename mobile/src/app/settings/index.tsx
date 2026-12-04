import { router, useLocalSearchParams, useNavigationContainerRef } from "expo-router";
import { Fragment, useState } from "react";
import { Alert, Linking, StyleSheet, Switch, Text, View } from "react-native";

import { useConnection, useLinkNoun } from "@/features/connection/ConnectionProvider";
import { usePairingScanner } from "@/features/connection/PairingScanner";
import { MONOS_ENABLED } from "@/features/connection/selection";
import { useNotificationsBlocked } from "@/features/notifications/SessionNotifications";
import { useAppearancePreference } from "@/features/settings/appearance";
import { accessMode } from "@/features/models/access";
import {
  useDefaultModel,
  useDefaultRuntimeMode,
} from "@/features/settings/defaultModel";
import {
  NOTIFICATION_CATEGORIES,
  useNotificationPreferences,
  type NotificationCategory,
} from "@/features/settings/notifications";
import { useOpenSessionAfterStarting } from "@/features/settings/newSessions";
import { useChangeLayout, useMonoOnlyLayout } from "@/features/settings/monoOnly";
import { SettingsPage, SettingsRow } from "@/features/settings/SettingsUI";
import { projectForRoute } from "@/features/workspace/routing";
import { useWorkspace } from "@/features/workspace/WorkspaceProvider";
import { Icon, type IconName } from "@/ui/Icon";
import {
  contentAlpha,
  radii,
  themedStyles,
  THEMES,
  useColors,
  useScheme,
  useTheme,
} from "@/ui/theme";

const CATEGORY_ICONS: Record<NotificationCategory, IconName> = {
  agentInput: "lock",
  agentFinished: "check",
  monoMessages: "chat",
};

export default function SettingsScreen() {
  const colors = useColors();
  const scheme = useScheme();
  const styles = useStyles();
  const rim =
    typeof contentAlpha === "function"
      ? contentAlpha(scheme, 0.1)
      : (colors.inkFill10 ?? colors.stroke);
  const hairline =
    typeof contentAlpha === "function"
      ? contentAlpha(scheme, 0.06)
      : (colors.hairline ?? colors.stroke);
  // The project open under settings, whose chat background it sets.
  const { projectId } = useLocalSearchParams<{ projectId?: string }>();
  const { projects, chats } = useWorkspace();
  const project = projectForRoute(projects, projectId, chats);
  const [appearance] = useAppearancePreference();
  const theme = THEMES[useTheme()].label;
  const defaultModel = useDefaultModel();
  const defaultAccess = useDefaultRuntimeMode();
  const notifications = useNotificationPreferences();
  const [openAfterStarting, setOpenAfterStarting] = useOpenSessionAfterStarting();
  const blocked = useNotificationsBlocked();
  const [monoOnly] = useMonoOnlyLayout();
  const navigation = useNavigationContainerRef();
  const switchLayout = useChangeLayout();
  // The layouts go about the app differently, so settings closes, and the
  // app starts again from the top in the new one under the loading cover:
  // the list of Monos, or back where the user last was.
  // The switch shows the pick at once, as the sheet slides away with it.
  const [picked, setPicked] = useState<boolean | null>(null);
  const changeLayout = (next: boolean) => {
    setPicked(next);
    switchLayout(next, {
      close: () => router.back(),
      reset: () => navigation.reset({ index: 0, routes: [{ name: "index" }] }),
    });
  };
  // Both pages act on the project open under settings.
  const params = project ? { projectId: project.id } : {};
  const connection = useConnection();
  const selected = connection.selection;
  const noun = useLinkNoun();
  const machine = noun === "machine";
  const others = connection.connections.filter(
    (entry) => entry.fingerprint !== connection.pairing?.desktop.fingerprint,
  );
  // Another desktop or machine, paired from here: ConnectionProvider resets
  // the workspace stack (or WorkspaceGate opens WorkspacePicker) atomically.
  const scanner = usePairingScanner((link) => {
    void connection.pair(link);
  });
  const switchTo = (fingerprint: string) =>
    void connection
      .switchTo(fingerprint)
      .catch((reason) => Alert.alert("Could not switch", String(reason)));
  const disconnect = () =>
    Alert.alert(
      machine ? "Disconnect machine?" : "Disconnect desktop?",
      machine
        ? "This phone stops working with the machine. Pair it again from desktop Settings → Connections."
        : "You can pair again by scanning a new code. Your workspace choices will be remembered.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Disconnect",
          style: "destructive",
          onPress: () => {
            void connection
              .disconnect()
              .catch((reason) =>
                Alert.alert("Could not disconnect", String(reason)),
              );
          },
        },
      ],
    );
  return (
    <SettingsPage>
      <View style={[styles.desktop, { borderColor: rim }]}>
        <Icon
          name={machine ? "globe" : connection.connected ? "computer" : "computerOff"}
          size={22}
          color={connection.connected ? colors.content : colors.muted}
        />
        <View style={styles.desktopText}>
          <View style={styles.desktopNameRow}>
            <View
              testID="settings-host-status-dot"
              style={[
                styles.statusDot,
                {
                  backgroundColor: connection.connected
                    ? (colors.signalGreen ?? colors.additions)
                    : colors.caution,
                },
              ]}
            />
            <Text style={styles.desktopName} numberOfLines={1}>
              {connection.pairing?.desktop.name}
            </Text>
          </View>
          <Text style={styles.desktopStatus}>
            {machine
              ? connection.connected
                ? "Connected through Tailscale"
                : "Machine unavailable. Check Tailscale on this phone. Your saved workspace stays here."
              : connection.connected
                ? "Connected to desktop"
                : "Desktop unavailable. Your saved workspace stays here."}
          </Text>
        </View>
      </View>

      <Text style={styles.heading}>Connections</Text>
      <View style={[styles.card, { borderColor: rim }]}>
        {others.map((entry) => (
          <Fragment key={entry.fingerprint}>
            <SettingsRow
              icon={entry.machine ? "globe" : "computer"}
              label={entry.name}
              value={entry.machine ? "Machine" : "Desktop"}
              showChevron={false}
              onPress={() => switchTo(entry.fingerprint)}
            />
            <View style={[styles.divider, { backgroundColor: hairline }]} />
          </Fragment>
        ))}
        <SettingsRow
          icon="add"
          label="Pair a desktop or machine"
          showChevron={false}
          onPress={scanner.ask}
        />
      </View>
      {others.length ? (
        <Text style={styles.note}>Tap one to switch. Each keeps its own projects and chats.</Text>
      ) : null}
      {scanner.elements}

      <Text style={styles.heading}>Notifications</Text>
      <View style={[styles.card, { borderColor: rim }]}>
        {/* A machine has no Monos to hear from. */}
        {NOTIFICATION_CATEGORIES.filter(({ id }) => !machine || id !== "monoMessages").map((category, index) => {
          const on = notifications.enabled(category.id);
          return (
            <Fragment key={category.id}>
              {index > 0 ? <View style={[styles.divider, { backgroundColor: hairline }]} /> : null}
              <SettingsRow
                icon={CATEGORY_ICONS[category.id]}
                label={category.label}
                onPress={() => notifications.setEnabled(category.id, !on)}
                accessory={
                  <Switch
                    value={on}
                    onValueChange={(next) => notifications.setEnabled(category.id, next)}
                    trackColor={{ false: colors.inkFill10, true: colors.accent }}
                    thumbColor={on ? colors.inverse : undefined}
                  />
                }
              />
            </Fragment>
          );
        })}
      </View>
      {blocked ? (
        <Text style={styles.note} onPress={() => void Linking.openSettings()}>
          Notifications are off for this app in system settings.{" "}
          <Text style={{ color: colors.accent }}>Open Settings</Text>
        </Text>
      ) : null}

      <Text style={styles.heading}>Preferences</Text>
      <View style={[styles.card, { borderColor: rim }]}>
        <SettingsRow
          icon="appearance"
          label="Appearance"
          value={appearance === "system" ? theme : `${theme}, ${appearance}`}
          onPress={() =>
            router.push({ pathname: "/settings/appearance", params })
          }
        />
        <View style={[styles.divider, { backgroundColor: hairline }]} />
        <SettingsRow
          icon="robot"
          label="Providers"
          value={defaultModel?.name ?? (machine ? "Machine default" : "Desktop default")}
          onPress={() =>
            router.push({ pathname: "/settings/providers", params })
          }
        />
        <View style={[styles.divider, { backgroundColor: hairline }]} />
        <SettingsRow
          icon="lock"
          label="Permissions"
          value={
            defaultAccess
              ? accessMode(defaultAccess).label
              : machine
                ? "Machine default"
                : "Desktop default"
          }
          onPress={() =>
            router.push({ pathname: "/settings/permissions", params })
          }
        />
      </View>

      <Text style={styles.heading}>New sessions</Text>
      <View style={[styles.card, { borderColor: rim }]}>
        <SettingsRow
          icon="chat"
          label="Open after starting"
          onPress={() => setOpenAfterStarting(!openAfterStarting)}
          accessory={
            <Switch
              accessibilityLabel="Open sessions after starting"
              value={openAfterStarting}
              onValueChange={setOpenAfterStarting}
              trackColor={{ false: colors.inkFill10, true: colors.accent }}
              thumbColor={openAfterStarting ? colors.inverse : undefined}
            />
          }
        />
      </View>
      <Text style={styles.note}>
        Turn off to stay on the new session screen and start more sessions.
      </Text>

      {MONOS_ENABLED && !machine ? (
        <>
          <Text style={styles.heading}>Layout</Text>
          <View style={[styles.card, { borderColor: rim }]}>
            <SettingsRow
              icon="chat"
              label="Monos only"
              onPress={() => changeLayout(!(picked ?? monoOnly))}
              accessory={
                <Switch
                  accessibilityLabel="Monos only"
                  value={picked ?? monoOnly}
                  onValueChange={changeLayout}
                  trackColor={{ false: colors.inkFill10, true: colors.accent }}
                  thumbColor={picked ?? monoOnly ? colors.inverse : undefined}
                />
              }
            />
          </View>
          <Text style={styles.note}>
            A list of your Monos and their chats, with no sidebar or projects.
          </Text>
        </>
      ) : null}

      <Text style={styles.heading}>Workspace</Text>
      <View style={[styles.card, { borderColor: rim }]}>
        <SettingsRow
          icon="folder"
          label={MONOS_ENABLED && !machine ? "Projects and monos" : "Projects"}
          value={String(
            (selected?.projectIds.length ?? 0) +
              (MONOS_ENABLED && !machine ? (selected?.monoIds.length ?? 0) : 0),
          )}
          onPress={() => router.push("/settings/workspace")}
        />
        <View style={[styles.divider, { backgroundColor: hairline }]} />
        <SettingsRow
          icon="computer"
          label="Reconnect"
          showChevron={false}
          onPress={() => void connection.refresh()}
        />
      </View>

      <View style={[styles.card, styles.lastCard, { borderColor: rim }]}>
        <SettingsRow
          icon="computerOff"
          label={machine ? "Disconnect machine" : "Disconnect desktop"}
          showChevron={false}
          destructive
          onPress={disconnect}
        />
      </View>

      {connection.error ? (
        <Text style={styles.error}>{connection.error}</Text>
      ) : null}
    </SettingsPage>
  );
}

const useStyles = themedStyles((colors) => ({
  desktop: {
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    padding: 16,
    borderRadius: radii.card,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.inkFill10 ?? colors.stroke,
    backgroundColor: colors.listCard,
  },
  desktopText: {
    flex: 1,
    gap: 3,
  },
  desktopNameRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    flexShrink: 0,
  },
  desktopName: {
    flex: 1,
    color: colors.content,
    fontSize: 17,
    fontWeight: "600",
  },
  desktopStatus: {
    color: colors.muted,
    fontSize: 13.5,
    lineHeight: 19,
  },
  // Grouped Obsidian section label over a rounded inset module.
  heading: {
    color: colors.muted,
    fontSize: 11.5,
    fontWeight: "600",
    letterSpacing: 0.4,
    textTransform: "uppercase",
    marginTop: 24,
    marginBottom: 8,
    marginLeft: 14,
  },
  card: {
    backgroundColor: colors.listCard,
    borderRadius: radii.card,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.inkFill10 ?? colors.stroke,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  // Inset to the rows' labels, past their icons.
  divider: {
    height: StyleSheet.hairlineWidth,
    marginLeft: 44,
    backgroundColor: colors.hairline ?? colors.stroke,
  },
  note: {
    color: colors.muted,
    fontSize: 13,
    lineHeight: 18,
    marginTop: 8,
    marginHorizontal: 14,
  },
  lastCard: {
    marginTop: 24,
  },
  error: {
    color: colors.signalCrimson ?? colors.deletions,
    fontSize: 14,
    lineHeight: 21,
    marginTop: 16,
  },
}));
