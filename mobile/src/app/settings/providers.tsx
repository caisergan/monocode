import * as Haptics from "expo-haptics";
import { router, useLocalSearchParams } from "expo-router";
import { Fragment } from "react";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Switch,
  Text,
  View,
} from "react-native";

import { useConnection, useLinkNoun } from "@/features/connection/ConnectionProvider";
import { useModelCatalog } from "@/features/models/useModelCatalog";
import { ProviderLogo } from "@/features/sessions/ProviderLogo";
import { useDefaultModels } from "@/features/settings/defaultModel";
import { SettingsPage, SettingsRow } from "@/features/settings/SettingsUI";
import { useShowRemainingUsage, useShowUsageBar } from "@/features/settings/usageBar";
import { projectForRoute } from "@/features/workspace/routing";
import type { Harness } from "@/features/workspace/types";
import { useWorkspace } from "@/features/workspace/WorkspaceProvider";
import { Icon } from "@/ui/Icon";
import { radii, themedStyles, useColors } from "@/ui/theme";

// Providers, after the desktop's: which provider new sessions from this phone
// start with, and its model, picked on the provider's own page. Left to the
// desktop, they start as a session started there would.
export default function ProvidersScreen() {
  const colors = useColors();
  const noun = useLinkNoun();
  const styles = useStyles();
  const { projectId } = useLocalSearchParams<{ projectId?: string }>();
  const { projects, chats } = useWorkspace();
  // The desktop lists models for a project: the open one, or the first.
  const project = projectForRoute(projects, projectId, chats) ?? projects[0] ?? chats;
  const { catalog, error } = useModelCatalog(project?.id);
  const { defaults, setProvider } = useDefaultModels();
  const [showUsageBar, setShowUsageBar] = useShowUsageBar();
  const [showRemaining, setShowRemaining] = useShowRemainingUsage();
  // A machine's host has no settings of its own for how usage reads.
  const machine = !!useConnection().pairing?.desktop.machine;

  const countFor = (harness: Harness) =>
    catalog?.models.filter((model) => model.harness === harness).length ?? 0;
  const useDesktop = () => {
    if (!defaults.harness) return;
    void Haptics.selectionAsync();
    setProvider(null);
  };
  const desktopModel = project?.defaultModelName ?? project?.defaultModel;
  const openModels = (harness: Harness) =>
    router.push({
      pathname: "/settings/models",
      params: { harness, ...(project ? { projectId: project.id } : {}) },
    });

  return (
    <SettingsPage>
      <Text style={styles.heading}>New sessions start with</Text>
      <View style={styles.list}>
        {catalog?.harnesses.map((harness, index) => {
          const selected = harness.id === defaults.harness;
          const count = countFor(harness.id);
          return (
            <Fragment key={harness.id}>
              {index > 0 ? <View style={styles.divider} /> : null}
              <SettingsRow
                icon={<ProviderLogo harness={harness.id} size={20} />}
                label={harness.label}
                value={
                  selected
                    ? defaults.models[harness.id]?.name
                    : `${count} ${count === 1 ? "model" : "models"}`
                }
                accessory={
                  selected ? (
                    <View style={styles.selected}>
                      <Icon name="check" size={18} color={colors.accent} />
                      <Icon
                        name="chevronRight"
                        size={18}
                        color={colors.faint}
                      />
                    </View>
                  ) : undefined
                }
                onPress={() => openModels(harness.id)}
              />
            </Fragment>
          );
        })}
        {!catalog && !error ? (
          <ActivityIndicator style={styles.loading} color={colors.muted} />
        ) : null}
      </View>

      <Text style={styles.note}>
        {defaults.harness
          ? "A model keeps its effort and other settings. Sessions you have already started keep their own."
          : `New sessions use the provider and model set on the ${noun}${desktopModel ? `, ${desktopModel}` : ""}.`}
      </Text>

      {/* Only once a provider is picked: until then the desktop's is in use. */}
      {defaults.harness ? (
        <Pressable
          accessibilityRole="button"
          onPress={useDesktop}
          style={({ pressed }) => [styles.button, pressed && styles.pressed]}
        >
          <Icon name="computer" size={18} color={colors.content} />
          <Text style={styles.buttonLabel}>Use {noun} default</Text>
        </Pressable>
      ) : null}

      <Text style={styles.heading}>Usage</Text>
      <View style={styles.card}>
        <SettingsRow
          icon="metrics"
          label="Show usage in model bar"
          onPress={() => {
            void Haptics.selectionAsync();
            setShowUsageBar(!showUsageBar);
          }}
          accessory={
            <Switch
              accessibilityLabel="Show usage in model bar"
              value={showUsageBar}
              onValueChange={setShowUsageBar}
              trackColor={{ true: colors.accent }}
            />
          }
        />
        {machine ? (
          <>
            <View style={styles.divider} />
            <SettingsRow
              icon="metrics"
              label="Show usage left"
              onPress={() => {
                void Haptics.selectionAsync();
                setShowRemaining(!showRemaining);
              }}
              accessory={
                <Switch
                  accessibilityLabel="Show usage left"
                  value={showRemaining}
                  onValueChange={setShowRemaining}
                  trackColor={{ true: colors.accent }}
                />
              }
            />
          </>
        ) : null}
      </View>
      <Text style={styles.note}>
        Turn off to hide the quota pill and usage deck from the model picker bar.
        {machine
          ? " Usage left counts down from 100% instead of up; a desktop sets this in its own settings."
          : ""}
      </Text>

      {error ? <Text style={styles.error}>{error}</Text> : null}
    </SettingsPage>
  );
}

const useStyles = themedStyles((colors) => ({
  heading: {
    color: colors.muted,
    fontSize: 15,
    marginTop: 20,
    marginBottom: 8,
    marginLeft: 4,
  },
  // Logos in line with the heading over them: their 36pt slot centres a
  // 20pt logo 8pt in, so the list starts 4pt left of the page.
  list: {
    marginLeft: -4,
    paddingRight: 4,
  },
  card: {
    backgroundColor: colors.surface,
    borderRadius: radii.card,
    borderCurve: "continuous",
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.stroke,
  },
  button: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    height: 50,
    marginTop: 24,
    borderRadius: 25,
    borderCurve: "continuous",
    backgroundColor: colors.surface,
  },
  pressed: {
    opacity: 0.6,
  },
  buttonLabel: {
    color: colors.content,
    fontSize: 17,
    fontWeight: "500",
  },
  selected: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  loading: {
    paddingVertical: 14,
  },
  note: {
    color: colors.muted,
    fontSize: 13,
    lineHeight: 18,
    marginTop: 8,
    marginHorizontal: 4,
  },
  error: {
    color: colors.deletions,
    fontSize: 14,
    lineHeight: 21,
    marginTop: 16,
  },
}));
