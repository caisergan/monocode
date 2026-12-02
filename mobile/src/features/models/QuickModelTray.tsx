import * as Haptics from "expo-haptics";
import { useEffect, useMemo } from "react";
import { Modal, Pressable, StyleSheet, Text, View } from "react-native";
import Animated, {
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ProviderLogo } from "@/features/sessions/ProviderLogo";
import { projectForRoute } from "@/features/workspace/routing";
import { useWorkspace } from "@/features/workspace/WorkspaceProvider";
import { Icon } from "@/ui/Icon";
import { themedStyles, useColors, withAlpha } from "@/ui/theme";

import {
  effortSetting,
  effortWarmTone,
  settingValue,
  withModel,
} from "./modelChoice";
import { useModelBookmarks } from "./modelFavorites";
import { useSessionChoice } from "./sessionChoice";
import type { CatalogModel, ModelPick } from "./types";
import { useModelCatalog } from "./useModelCatalog";

const EASE_POPOVER = Easing.bezier(0.23, 1, 0.32, 1);

function shortEffortStop(value: string, label: string): string {
  const key = value.toLowerCase();
  if (key === "none") return "Off";
  if (key === "minimal") return "Min";
  if (key === "low") return "Low";
  if (key === "medium") return "Med";
  if (key === "high") return "High";
  if (key === "xhigh") return "XH";
  if (key === "max") return "Max";
  if (key === "ultracode") return "UCode";
  if (key === "ultrathink" || key === "ultra") return "Ultra";
  return label.length > 6 ? label.slice(0, 5) : label;
}

/**
 * Origin-anchored quick model switcher popped up by long-pressing the
 * composer's model pill. Surfaces pinned & recent models plus an inline
 * effort strip without leaving the chat.
 */
export function QuickModelTray({
  visible,
  projectId,
  sessionId,
  onClose,
  onOpenAll,
}: {
  visible: boolean;
  projectId: string;
  sessionId?: string;
  onClose: () => void;
  onOpenAll: () => void;
}) {
  if (!visible) return null;
  return (
    <Modal
      transparent
      visible
      animationType="none"
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <QuickModelTraySheet
        projectId={projectId}
        sessionId={sessionId}
        onClose={onClose}
        onOpenAll={onOpenAll}
      />
    </Modal>
  );
}

function QuickModelTraySheet({
  projectId,
  sessionId,
  onClose,
  onOpenAll,
}: {
  projectId: string;
  sessionId?: string;
  onClose: () => void;
  onOpenAll: () => void;
}) {
  const colors = useColors();
  const styles = useStyles();
  const insets = useSafeAreaInsets();
  const reducedMotion = useReducedMotion();

  const { projects, chats } = useWorkspace();
  const project = projectForRoute(projects, projectId, chats);
  const { catalog } = useModelCatalog(project?.id, sessionId);
  const { chosen, pickModel } = useSessionChoice(project, sessionId);
  const { favorites, recents, isFavorite, recordRecent } = useModelBookmarks();

  const progress = useSharedValue(reducedMotion ? 1 : 0);
  useEffect(() => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  }, []);
  useEffect(() => {
    if (reducedMotion) {
      progress.set(1);
    } else {
      progress.set(
        withTiming(1, {
          duration: 190,
          easing: EASE_POPOVER,
          reduceMotion: ReduceMotion.System,
        }),
      );
    }
  }, [reducedMotion, progress]);

  const scrimStyle = useAnimatedStyle(() => ({
    opacity: progress.get(),
  }));

  const cardStyle = useAnimatedStyle(() => {
    const p = progress.get();
    if (reducedMotion) return { opacity: p };
    return {
      opacity: p,
      transform: [{ translateY: (1 - p) * 14 }, { scale: 0.94 + p * 0.06 }],
    };
  });

  const choice: ModelPick | undefined = chosen?.pick ?? catalog?.current;
  const currentModelId = choice?.model;
  const activeModel = useMemo(
    () => catalog?.models.find((entry) => entry.id === currentModelId),
    [catalog, currentModelId],
  );
  const effort = effortSetting(activeModel);
  const currentEffortValue =
    choice && effort ? settingValue(choice, effort) : undefined;

  const quickModels = useMemo(() => {
    if (!catalog) return [];
    const byId = new Map(catalog.models.map((entry) => [entry.id, entry]));
    const picked: CatalogModel[] = [];
    const seen = new Set<string>();
    const push = (entry: CatalogModel | undefined) => {
      if (!entry || seen.has(entry.id) || picked.length >= 4) return;
      seen.add(entry.id);
      picked.push(entry);
    };
    for (const id of favorites) push(byId.get(id));
    for (const id of recents) push(byId.get(id));
    if (currentModelId) push(byId.get(currentModelId));
    for (const entry of catalog.models) push(entry);
    return picked;
  }, [catalog, favorites, recents, currentModelId]);

  const harnessLabel = (harnessId: string) =>
    catalog?.harnesses.find((h) => h.id === harnessId)?.label ?? harnessId;

  const selectModel = (entry: CatalogModel) => {
    if (!choice) return;
    if (entry.id !== choice.model) {
      void Haptics.selectionAsync();
      pickModel(withModel(choice, entry), entry.name);
      recordRecent(entry.id);
    }
    onClose();
  };

  const selectEffort = (value: string) => {
    if (!choice || !activeModel || !effort || value === currentEffortValue) {
      return;
    }
    const warm = effortWarmTone(value);
    if (warm) {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    } else {
      void Haptics.selectionAsync();
    }
    pickModel(
      {
        ...choice,
        modelSettings: { ...choice.modelSettings, [effort.id]: value },
      },
      activeModel.name,
    );
  };

  return (
    <View style={styles.root}>
      <Animated.View style={[styles.scrim, scrimStyle]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close quick model switcher"
          onPress={onClose}
          style={styles.fill}
        />
      </Animated.View>

      <View
        pointerEvents="box-none"
        style={[
          styles.anchorWrap,
          { paddingBottom: Math.max(insets.bottom, 16) + 74 },
        ]}
      >
        <Animated.View
          accessibilityViewIsModal
          style={[styles.card, cardStyle]}
        >
          <View style={styles.header}>
            <Text style={styles.eyebrow}>Quick switch</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="All models"
              hitSlop={8}
              onPress={() => {
                void Haptics.selectionAsync();
                onOpenAll();
              }}
              style={({ pressed }) => [
                styles.allBtn,
                pressed && styles.pressed,
              ]}
            >
              <Text style={styles.allBtnLabel}>All models</Text>
              <Icon name="chevronRight" size={13} color={colors.accent} />
            </Pressable>
          </View>

          <View style={styles.list}>
            {quickModels.map((entry) => {
              const selected = entry.id === choice?.model;
              const starred = isFavorite(entry.id);
              return (
                <Pressable
                  key={entry.id}
                  accessibilityRole="button"
                  accessibilityLabel={`Quick switch to ${entry.name}`}
                  accessibilityState={{ selected }}
                  onPress={() => selectModel(entry)}
                  style={({ pressed }) => [
                    styles.row,
                    selected && styles.rowSelected,
                    pressed && styles.pressed,
                  ]}
                >
                  <View style={styles.logoBox}>
                    <ProviderLogo harness={entry.harness} size={16} />
                  </View>
                  <View style={styles.rowText}>
                    <View style={styles.rowTitle}>
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.rowName,
                          selected && styles.rowNameSelected,
                        ]}
                      >
                        {entry.name}
                      </Text>
                      {starred ? (
                        <Icon name="star" size={11} color={colors.caution} />
                      ) : null}
                    </View>
                    <Text numberOfLines={1} style={styles.rowSub}>
                      {entry.provider || harnessLabel(entry.harness)}
                    </Text>
                  </View>
                  {selected ? (
                    <Icon name="check" size={16} color={colors.accent} />
                  ) : null}
                </Pressable>
              );
            })}
            {quickModels.length === 0 ? (
              <Text style={styles.empty}>Loading models…</Text>
            ) : null}
          </View>

          {effort ? (
            <View style={styles.effortSection}>
              <Text style={styles.effortLabel}>{effort.label}</Text>
              <View style={styles.effortRow}>
                {effort.options.map((option) => {
                  const selected = option.value === currentEffortValue;
                  const warm = effortWarmTone(option.value);
                  const activeTint =
                    warm === "ultra"
                      ? colors.fileRef
                      : warm === "max"
                        ? colors.caution
                        : colors.accent;
                  return (
                    <Pressable
                      key={option.value}
                      accessibilityRole="button"
                      accessibilityLabel={`${effort.label}: ${option.label}`}
                      accessibilityState={{ selected }}
                      onPress={() => selectEffort(option.value)}
                      style={({ pressed }) => [
                        styles.effortChip,
                        selected && {
                          backgroundColor: withAlpha(activeTint, 0.16),
                          borderColor: withAlpha(activeTint, 0.45),
                        },
                        pressed && styles.pressed,
                      ]}
                    >
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.effortChipText,
                          selected && {
                            color: activeTint,
                            fontWeight: "600",
                          },
                        ]}
                      >
                        {shortEffortStop(option.value, option.label)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}
        </Animated.View>
      </View>
    </View>
  );
}

const useStyles = themedStyles((colors) => ({
  root: {
    flex: 1,
  },
  fill: {
    flex: 1,
  },
  scrim: {
    ...StyleSheet.absoluteFill,
    backgroundColor: "rgba(0, 0, 0, 0.36)",
  },
  anchorWrap: {
    flex: 1,
    justifyContent: "flex-end",
    alignItems: "center",
    paddingHorizontal: 14,
  },
  card: {
    width: "100%",
    maxWidth: 390,
    borderRadius: 24,
    borderCurve: "continuous",
    backgroundColor: colors.sheet,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: withAlpha(colors.content, 0.14),
    padding: 14,
    gap: 10,
    shadowColor: "#000",
    shadowOpacity: 0.28,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 10 },
    elevation: 16,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 4,
  },
  eyebrow: {
    color: colors.muted,
    fontSize: 12,
    fontWeight: "600",
    letterSpacing: 0.4,
    textTransform: "uppercase",
  },
  allBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  allBtnLabel: {
    color: colors.accent,
    fontSize: 13,
    fontWeight: "600",
  },
  list: {
    gap: 4,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minHeight: 46,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 14,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "transparent",
  },
  rowSelected: {
    backgroundColor: withAlpha(colors.accent, 0.12),
    borderColor: withAlpha(colors.accent, 0.3),
  },
  logoBox: {
    width: 30,
    height: 30,
    borderRadius: 9,
    borderCurve: "continuous",
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.stroke,
    alignItems: "center",
    justifyContent: "center",
  },
  rowText: {
    flex: 1,
    gap: 1,
  },
  rowTitle: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  rowName: {
    flexShrink: 1,
    color: colors.content,
    fontSize: 15,
    fontWeight: "500",
  },
  rowNameSelected: {
    fontWeight: "600",
  },
  rowSub: {
    color: colors.muted,
    fontSize: 12,
  },
  empty: {
    color: colors.muted,
    fontSize: 14,
    textAlign: "center",
    paddingVertical: 12,
  },
  effortSection: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.stroke,
    paddingTop: 10,
    gap: 7,
  },
  effortLabel: {
    color: colors.muted,
    fontSize: 12,
    fontWeight: "600",
    paddingHorizontal: 4,
  },
  effortRow: {
    flexDirection: "row",
    gap: 5,
  },
  effortChip: {
    flex: 1,
    height: 30,
    borderRadius: 9,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.stroke,
    backgroundColor: colors.surface,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 4,
  },
  effortChipText: {
    color: colors.muted,
    fontSize: 12,
    fontWeight: "500",
  },
  pressed: {
    opacity: 0.72,
  },
}));
