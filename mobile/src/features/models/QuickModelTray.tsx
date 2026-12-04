import * as Haptics from "expo-haptics";
import { Fragment, useEffect, useMemo, useRef } from "react";
import { Modal, Pressable, StyleSheet, Text, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import Animated, {
  ReduceMotion,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ProviderLogo } from "@/features/sessions/ProviderLogo";
import { projectForRoute } from "@/features/workspace/routing";
import { useWorkspace } from "@/features/workspace/WorkspaceProvider";
import { Icon } from "@/ui/Icon";
import { LiquidView } from "@/ui/LiquidView";
import {
  contentAlpha,
  radii,
  themedStyles,
  useColors,
  useScheme,
  type Scheme,
} from "@/ui/theme";

import { EffortScrubber } from "./EffortScrubber";
import { effortSetting, settingValue, withModel } from "./modelChoice";
import { useModelBookmarks } from "./modelFavorites";
import { useSessionChoice } from "./sessionChoice";
import type { CatalogModel, ModelPick } from "./types";
import { useModelCatalog } from "./useModelCatalog";

const REDUCE_MOTION_OPT =
  ReduceMotion?.System !== undefined
    ? { reduceMotion: ReduceMotion.System }
    : {};

const ENTRANCE_SPRING = {
  duration: 240,
  dampingRatio: 1.0,
  ...REDUCE_MOTION_OPT,
};

const REDUCED_MOTION_FADE_MS = 120;

const useSafeReducedMotion: () => boolean =
  typeof useReducedMotion === "function" ? useReducedMotion : () => false;

const safeContentAlpha = (scheme: Scheme, alpha: number): string =>
  typeof contentAlpha === "function"
    ? contentAlpha(scheme, alpha)
    : scheme === "dark"
      ? `rgba(235, 235, 235, ${alpha})`
      : `rgba(14, 16, 21, ${alpha})`;

/**
 * Origin-anchored quick model switcher popped up by long-pressing the
 * composer's model pill. Surfaces pinned & recent models plus an inline
 * non-dismissing thermal EffortScrubber without leaving the chat.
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
  const scheme = useScheme();
  const styles = useStyles();
  const insets = useSafeAreaInsets();
  const reducedMotion = useSafeReducedMotion();
  const backdropPressedRef = useRef(false);

  const { projects, chats } = useWorkspace();
  const project = projectForRoute(projects, projectId, chats);
  const { catalog } = useModelCatalog(project?.id, sessionId);
  const { chosen, pickModel } = useSessionChoice(project, sessionId);
  const { favorites, recents, isFavorite, recordRecent } = useModelBookmarks();

  const progress = useSharedValue(0);
  useEffect(() => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  }, []);
  useEffect(() => {
    if (reducedMotion) {
      progress.set(withTiming(1, { duration: REDUCED_MOTION_FADE_MS }));
    } else {
      progress.set(withSpring(1, ENTRANCE_SPRING));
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
      transform: [{ translateY: (1 - p) * 14 }, { scale: 0.95 + p * 0.05 }],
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

  // Selecting a DIFFERENT model commits and closes the tray; tapping the active
  // model stays open so the user can adjust effort without accidental dismissal.
  const selectModel = (entry: CatalogModel) => {
    if (!choice || entry.id === choice.model) return;
    void Haptics.selectionAsync();
    pickModel(withModel(choice, entry), entry.name);
    recordRecent(entry.id);
    onClose();
  };

  // Effort updates strictly in-place and never dismisses the tray.
  const selectEffort = (value: string) => {
    if (!choice || !activeModel || !effort || value === currentEffortValue) {
      return;
    }
    pickModel(
      {
        ...choice,
        modelSettings: { ...choice.modelSettings, [effort.id]: value },
      },
      activeModel.name,
    );
  };

  const strongInk = colors.inkStrong ?? colors.content;
  const glassTint =
    scheme === "dark"
      ? "rgba(18, 19, 24, 0.92)"
      : "rgba(255, 255, 255, 0.94)";

  return (
    <GestureHandlerRootView style={styles.modalRoot}>
      <Animated.View style={[styles.scrim, scrimStyle]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close quick model switcher"
          onPressIn={() => {
            backdropPressedRef.current = true;
          }}
          onPressOut={() => {
            // Keep flag alive strictly until onPress fires for a genuine backdrop tap.
          }}
          onPress={() => {
            if (!backdropPressedRef.current) return;
            backdropPressedRef.current = false;
            onClose();
          }}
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
          onStartShouldSetResponder={() => true}
          onTouchStart={() => {
            backdropPressedRef.current = false;
          }}
          style={[styles.cardWrap, cardStyle]}
        >
          <LiquidView
            borderRadius={radii?.card ?? 24}
            row={false}
            tintColor={glassTint}
            style={styles.cardGlass}
            innerStyle={[
              styles.cardInner,
              {
                borderColor: safeContentAlpha(scheme, 0.12),
              },
            ]}
          >
            <View style={styles.header}>
              <Text style={styles.eyebrow}>Quick switch</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="All models"
                hitSlop={8}
                onPress={(event) => {
                  event?.stopPropagation?.();
                  void Haptics.selectionAsync();
                  onOpenAll();
                }}
                style={({ pressed }) => [
                  styles.allBtn,
                  pressed && styles.pressed,
                ]}
              >
                <Text style={[styles.allBtnLabel, { color: strongInk }]}>
                  All models
                </Text>
                <Icon name="chevronRight" size={13} color={strongInk} />
              </Pressable>
            </View>

            <View style={styles.list}>
              {quickModels.map((entry, idx) => {
                const selected = entry.id === choice?.model;
                const starred = isFavorite(entry.id);
                return (
                  <Fragment key={entry.id}>
                    {idx > 0 ? (
                      <View
                        style={[
                          styles.divider,
                          { backgroundColor: safeContentAlpha(scheme, 0.06) },
                        ]}
                      />
                    ) : null}
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Quick switch to ${entry.name}`}
                      accessibilityState={{ selected }}
                      onPress={(event) => {
                        event?.stopPropagation?.();
                        selectModel(entry);
                      }}
                      style={({ pressed }) => [
                        styles.row,
                        selected && {
                          backgroundColor: safeContentAlpha(scheme, 0.08),
                          borderColor: safeContentAlpha(scheme, 0.14),
                        },
                        pressed && styles.pressed,
                      ]}
                    >
                      <View
                        style={[
                          styles.logoBox,
                          {
                            backgroundColor: safeContentAlpha(scheme, 0.06),
                            borderColor: safeContentAlpha(scheme, 0.1),
                          },
                        ]}
                      >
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
                        <Icon name="check" size={16} color={strongInk} />
                      ) : null}
                    </Pressable>
                  </Fragment>
                );
              })}
              {quickModels.length === 0 ? (
                <Text style={styles.empty}>Loading models…</Text>
              ) : null}
            </View>

            {effort ? (
              <View
                style={[
                  styles.effortSection,
                  { borderTopColor: safeContentAlpha(scheme, 0.08) },
                ]}
              >
                <EffortScrubber
                  compact
                  label={effort.label}
                  options={effort.options}
                  value={currentEffortValue ?? effort.value}
                  onChange={selectEffort}
                />
              </View>
            ) : null}
          </LiquidView>
        </Animated.View>
      </View>
    </GestureHandlerRootView>
  );
}

const useStyles = themedStyles((colors) => ({
  modalRoot: {
    flex: 1,
  },
  fill: {
    flex: 1,
  },
  scrim: {
    ...StyleSheet.absoluteFill,
    backgroundColor: "rgba(0, 0, 0, 0.44)",
  },
  anchorWrap: {
    flex: 1,
    justifyContent: "flex-end",
    alignItems: "center",
    paddingHorizontal: 14,
  },
  cardWrap: {
    width: "100%",
    maxWidth: 400,
  },
  cardGlass: {
    width: "100%",
    shadowColor: "#000",
    shadowOpacity: 0.36,
    shadowRadius: 28,
    shadowOffset: { width: 0, height: 12 },
    elevation: 16,
  },
  cardInner: {
    width: "100%",
    alignItems: "stretch",
    justifyContent: "flex-start",
    padding: 13,
    gap: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 3,
  },
  eyebrow: {
    color: colors.muted,
    fontSize: 11.5,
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
    fontSize: 12.5,
    fontWeight: "600",
  },
  list: {
    gap: 2,
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: 8,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minHeight: 46,
    paddingHorizontal: 9,
    paddingVertical: 7,
    borderRadius: radii?.row ?? 12,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "transparent",
  },
  logoBox: {
    width: 30,
    height: 30,
    borderRadius: 9,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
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
    fontSize: 14.5,
    fontWeight: "500",
  },
  rowNameSelected: {
    color: colors.inkStrong ?? colors.content,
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
    paddingTop: 10,
  },
  pressed: {
    opacity: 0.72,
  },
}));
