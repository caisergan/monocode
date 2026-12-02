import { Button, Host, HStack, Label, Menu, Picker, Spacer } from "@expo/ui/swift-ui";
import {
  accessibilityLabel,
  contentShape,
  frame,
  pickerStyle,
  shapes,
  tag,
} from "@expo/ui/swift-ui/modifiers";
import { useRef, useState } from "react";
import { Alert, Platform, StyleSheet, Text, View } from "react-native";

import { useConnection } from "@/features/connection/ConnectionProvider";
import { HEADER_HEIGHT } from "@/features/sessions/SessionScreen";
import { ChoiceMenu } from "@/ui/ChoiceMenu";
import { Icon } from "@/ui/Icon";
import { LiquidView } from "@/ui/LiquidView";
import { themedStyles, useColors } from "@/ui/theme";

/**
 * Compact Liquid Glass host switcher pill for the drawer and sidebar headers.
 * Shows live connection status and the active desktop or remote machine name,
 * and opens a native menu (SwiftUI Menu on iOS, ChoiceMenu sheet on Android)
 * listing all paired hosts plus a shortcut to Settings to manage connections.
 */
export function DrawerHostSelector({
  fallbackName,
  onManageConnections,
  onSwitchHost,
  height = HEADER_HEIGHT,
}: {
  /** Fallback host name when pairing has no desktop name (e.g. chats.machine). */
  fallbackName?: string;
  /** Opens Settings so the user can inspect or pair additional hosts. */
  onManageConnections: () => void;
  /** Called when the user switches to a different host (e.g. close drawer). */
  onSwitchHost?: () => void;
  /** Pill height in points; defaults to HEADER_HEIGHT to match adjacent glass buttons. */
  height?: number;
}) {
  const colors = useColors();
  const styles = useStyles();
  const connection = useConnection();
  const pairing = connection?.pairing ?? null;
  const connections = connection?.connections ?? [];
  const connected = connection?.connected ?? false;
  const switchTo = connection?.switchTo;

  const [pillWidth, setPillWidth] = useState(0);
  const switchingRef = useRef(false);

  const hosts =
    connections.length > 0
      ? connections
      : pairing?.desktop
        ? [pairing.desktop]
        : [];
  const activeFingerprint = pairing?.desktop.fingerprint ?? hosts[0]?.fingerprint ?? "";
  const hostName =
    pairing?.desktop.name ||
    fallbackName ||
    hosts.find((entry) => Boolean(entry.name))?.name ||
    "";

  if (!hostName) return null;

  const statusColor = connected
    ? (colors.additions ?? colors.accent)
    : (colors.caution ?? colors.muted);
  const triggerLabel = `Host: ${hostName}`;

  const handleSelect = (fingerprint: string) => {
    if (!fingerprint || fingerprint === activeFingerprint || switchingRef.current) return;
    switchingRef.current = true;
    void (async () => {
      try {
        await switchTo?.(fingerprint);
        onSwitchHost?.();
      } catch (reason) {
        Alert?.alert?.("Could not switch", String(reason));
      } finally {
        switchingRef.current = false;
      }
    })();
  };

  const pill = (
    <LiquidView
      borderRadius={height / 2}
      style={styles.pillFrame}
      innerStyle={[styles.pill, { height }]}
    >
      <View
        testID="drawer-host-status-dot"
        style={[styles.dot, { backgroundColor: statusColor }]}
      />
      <Text style={styles.label} numberOfLines={1} ellipsizeMode="tail">
        {hostName}
      </Text>
      <Icon name="chevronDown" size={14} color={colors.muted} />
    </LiquidView>
  );

  if (Platform.OS === "android") {
    return (
      <ChoiceMenu
        label={triggerLabel}
        title="Connections"
        style={styles.trigger}
        sections={[
          hosts.map((entry) => ({
            label: entry.name,
            subtitle: entry.machine ? "Machine" : "Desktop",
            icon: entry.machine ? "globe" : "computer",
            selected: entry.fingerprint === activeFingerprint,
            onPress: () => handleSelect(entry.fingerprint),
          })),
          [
            {
              label: "Manage connections…",
              icon: "settings",
              onPress: onManageConnections,
            },
          ],
        ]}
      >
        {pill}
      </ChoiceMenu>
    );
  }

  return (
    <View
      testID="drawer-host-selector"
      style={styles.trigger}
      onLayout={(event) => {
        const width = event.nativeEvent.layout.width;
        if (width > 0 && width !== pillWidth) setPillWidth(width);
      }}
    >
      {pill}
      <Host style={StyleSheet.absoluteFill}>
        <Menu
          modifiers={[accessibilityLabel(triggerLabel)]}
          label={
            <HStack
              modifiers={[
                frame(
                  pillWidth > 0
                    ? { width: pillWidth, height }
                    : { maxWidth: Infinity, minHeight: height, maxHeight: height },
                ),
                contentShape(shapes.capsule()),
              ]}
            >
              <Spacer />
            </HStack>
          }
        >
          {hosts.length ? (
            <Picker
              selection={activeFingerprint}
              onSelectionChange={(next) => handleSelect(String(next))}
              modifiers={[pickerStyle("inline")]}
            >
              {hosts.map((entry) => (
                <Label
                  key={entry.fingerprint}
                  title={entry.name}
                  systemImage={entry.machine ? "server.rack" : "desktopcomputer"}
                  modifiers={[tag(entry.fingerprint)]}
                />
              ))}
            </Picker>
          ) : null}
          <Button
            label="Manage connections…"
            systemImage="gearshape"
            onPress={onManageConnections}
          />
        </Menu>
      </Host>
    </View>
  );
}

const useStyles = themedStyles((colors) => ({
  trigger: {
    alignSelf: "flex-start",
    maxWidth: "100%",
  },
  pillFrame: {
    alignSelf: "flex-start",
    maxWidth: "100%",
  },
  pill: {
    paddingHorizontal: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    maxWidth: "100%",
  },
  dot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
    flexShrink: 0,
  },
  label: {
    fontSize: 14,
    fontWeight: "600",
    color: colors.content,
    flexShrink: 1,
  },
}));
