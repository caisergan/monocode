import { Host, HStack, Label, Menu, Picker, Spacer } from "@expo/ui/swift-ui";
import {
  accessibilityLabel,
  contentShape,
  frame,
  pickerStyle,
  shapes,
  tag,
} from "@expo/ui/swift-ui/modifiers";
import { Platform, StyleSheet, View } from "react-native";

import { SEARCH_BAR } from "@/features/files/FileSearchBar";
import type { Harness, SessionSummary } from "@/features/workspace/types";
import { ChoiceMenu } from "@/ui/ChoiceMenu";
import { Icon } from "@/ui/Icon";
import { LiquidView } from "@/ui/LiquidView";
import { useColors } from "@/ui/theme";

import { isSessionLive, sessionNeedsYou } from "./agents";

export type SessionStatusFilter = "all" | "working" | "needsYou";

export type SessionFilter = {
  /** Status filter: all sessions, working/live now, or needing user input. */
  status: SessionStatusFilter;
  /** Only one agent's sessions. */
  harness: Harness | null;
};

export const NO_FILTER: SessionFilter = { status: "all", harness: null };

const HARNESS_NAMES: Record<Harness, string> = {
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  grok: "Grok",
  opencode: "OpenCode",
  pi: "Pi",
  omp: "OMP",
  fx: "FX",
  hermes: "Hermes",
  antigravity: "Antigravity",
  devin: "Devin",
};

export function filterSessions(sessions: SessionSummary[], filter: SessionFilter) {
  if (filter.status === "all" && !filter.harness) return sessions;
  return sessions.filter(
    (session) =>
      (filter.status === "all" ||
        (filter.status === "working"
          ? isSessionLive(session)
          : sessionNeedsYou(session))) &&
      (!filter.harness || session.harness === filter.harness),
  );
}

/**
 * The round button beside the Sessions page's search: a native menu to show
 * only the sessions working now, needing you, or one agent's, from those in the
 * list. Lit while a filter is on.
 */
export function SessionFilterMenu({
  value,
  onChange,
  harnesses,
  isChats = false,
}: {
  value: SessionFilter;
  onChange: (value: SessionFilter) => void;
  /** The agents the list has sessions from. */
  harnesses: Harness[];
  /** True when filtering project-independent Chats (~) sessions. */
  isChats?: boolean;
}) {
  const colors = useColors();
  const on = value.status !== "all" || !!value.harness;
  const allLabel = isChats ? "All chats" : "All sessions";
  const menuLabel = isChats
    ? on
      ? "Filter chats, on"
      : "Filter chats"
    : on
      ? "Filter sessions, on"
      : "Filter sessions";
  // The SwiftUI menu has no Android view, so Android lists both groups in a sheet.
  if (Platform.OS === "android") return (
    <ChoiceMenu label={menuLabel} title="Filter" sections={[
      [
        { label: allLabel, icon: "inbox", selected: value.status === "all", onPress: () => onChange({ ...value, status: "all" }) },
        { label: "Working now", icon: "automation", selected: value.status === "working", onPress: () => onChange({ ...value, status: "working" }) },
        { label: "Needs you", icon: "notifications", selected: value.status === "needsYou", onPress: () => onChange({ ...value, status: "needsYou" }) },
      ],
      harnesses.length > 1 || value.harness ? [
        { label: "Any agent", selected: !value.harness, onPress: () => onChange({ ...value, harness: null }) },
        ...harnesses.map((harness) => ({
          label: HARNESS_NAMES[harness],
          selected: value.harness === harness,
          onPress: () => onChange({ ...value, harness }),
        })),
      ] : [],
    ]}>
      <LiquidView borderRadius={SEARCH_BAR / 2} innerStyle={styles.round}>
        <Icon name="filter" size={20} color={on ? colors.accent : colors.content} />
      </LiquidView>
    </ChoiceMenu>
  );
  return (
    <View>
      <LiquidView borderRadius={SEARCH_BAR / 2} innerStyle={styles.round}>
        <Icon name="filter" size={20} color={on ? colors.accent : colors.content} />
      </LiquidView>
      {/* The native menu lies over the glass, its label an invisible box of
          the button's size, as in WorkspaceMenu. */}
      <Host style={StyleSheet.absoluteFill}>
        <Menu
          modifiers={[accessibilityLabel(menuLabel)]}
          label={
            <HStack
              modifiers={[
                frame({ width: SEARCH_BAR, height: SEARCH_BAR }),
                contentShape(shapes.circle()),
              ]}
            >
              <Spacer />
            </HStack>
          }
        >
          <Picker
            selection={value.status}
            onSelectionChange={(status) =>
              onChange({ ...value, status: status as SessionStatusFilter })
            }
            modifiers={[pickerStyle("inline")]}
          >
            <Label title={allLabel} systemImage="tray.full" modifiers={[tag("all")]} />
            <Label title="Working now" systemImage="bolt" modifiers={[tag("working")]} />
            <Label title="Needs you" systemImage="exclamationmark.circle" modifiers={[tag("needsYou")]} />
          </Picker>
          {harnesses.length > 1 || value.harness ? (
            <Picker
              selection={value.harness ?? "any"}
              onSelectionChange={(harness) =>
                onChange({
                  ...value,
                  harness: harness === "any" ? null : (harness as Harness),
                })
              }
              modifiers={[pickerStyle("inline")]}
            >
              <Label title="Any agent" modifiers={[tag("any")]} />
              {harnesses.map((harness) => (
                <Label key={harness} title={HARNESS_NAMES[harness]} modifiers={[tag(harness)]} />
              ))}
            </Picker>
          ) : null}
        </Menu>
      </Host>
    </View>
  );
}

const styles = StyleSheet.create({
  round: {
    width: SEARCH_BAR,
    height: SEARCH_BAR,
  },
});
