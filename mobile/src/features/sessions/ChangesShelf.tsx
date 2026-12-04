import * as Haptics from "expo-haptics";
import { router } from "expo-router";
import { useEffect, useState } from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";

import { keepDiff } from "@/features/changes/shownDiffs";
import { FileTypeIcon } from "@/features/files/FileTypeIcon";
import type { ChangedFile } from "@/features/workspace/types";
import { Icon } from "@/ui/Icon";
import {
  contentAlpha,
  radii,
  TABULAR_NUMS,
  themedStyles,
  useColors,
  useScheme,
  withAlpha,
} from "@/ui/theme";

export type DiffSquare = "add" | "del" | "empty";

const DIFF_SQUARES_COUNT = 5;
const REVEAL_DURATION_MS = 240;
const REDUCED_FADE_MS = 120;
const HEADER_ACTION_HIT_SLOP = { top: 9, bottom: 9, left: 6, right: 6 } as const;

const useSafeReducedMotion: () => boolean =
  typeof useReducedMotion === "function" ? useReducedMotion : () => false;

/**
 * GitHub / MonoCode Native 5-square proportional diffstat bar
 * (`crates/monocode-gpui/src/conversation/changes_shelf.rs`).
 * Always returns exactly 5 slots, keeping at least 1 square for any non-zero
 * side when both additions and deletions are present.
 */
export function computeDiffSquares(
  additions: number,
  deletions: number,
): DiffSquare[] {
  const addInput = Math.max(0, Number.isFinite(additions) ? additions : 0);
  const delInput = Math.max(0, Number.isFinite(deletions) ? deletions : 0);
  const total = addInput + delInput;
  const out: DiffSquare[] = Array<DiffSquare>(DIFF_SQUARES_COUNT).fill("empty");
  if (total === 0) return out;

  let add = Math.max(
    addInput > 0 ? 1 : 0,
    Math.round((addInput / total) * DIFF_SQUARES_COUNT),
  );
  let del = Math.max(
    delInput > 0 ? 1 : 0,
    Math.round((delInput / total) * DIFF_SQUARES_COUNT),
  );
  while (add + del > DIFF_SQUARES_COUNT) {
    if (add >= del) add -= 1;
    else del -= 1;
  }

  for (let i = 0; i < DIFF_SQUARES_COUNT; i += 1) {
    out[i] = i < add ? "add" : i < add + del ? "del" : "empty";
  }
  return out;
}

function fileBasename(relative: string): string {
  const slash = relative.lastIndexOf("/");
  return slash >= 0 ? relative.slice(slash + 1) : relative;
}

export type ChangesShelfPillProps = {
  fileCount: number;
  additions: number;
  deletions: number;
  open: boolean;
  onPress: () => void;
};

/**
 * Compact 30pt ChangesShelf trigger pill for the left slot of ComposerLedge:
 * displays tabular `+N` / `-M`, the 5-square diffstat bar, and a toggle chevron.
 */
export function ChangesShelfPill({
  fileCount,
  additions,
  deletions,
  open,
  onPress,
}: ChangesShelfPillProps) {
  const colors = useColors();
  const scheme = useScheme();
  const styles = useStyles();
  const addCount = Math.max(0, Math.round(additions));
  const delCount = Math.max(0, Math.round(deletions));
  const squares = computeDiffSquares(addCount, delCount);
  const emptySquareColor = contentAlpha(scheme, 0.12);
  const label = `${fileCount} changed ${fileCount === 1 ? "file" : "files"}: +${addCount} -${delCount}`;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ expanded: open }}
      hitSlop={8}
      onPress={() => {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        onPress();
      }}
      style={({ pressed }) => [
        styles.pill,
        {
          borderColor: contentAlpha(scheme, open ? 0.18 : 0.10),
          backgroundColor: open
            ? contentAlpha(scheme, 0.06)
            : contentAlpha(scheme, 0.03),
        },
        pressed && styles.pressed,
      ]}
    >
      <View style={styles.countsRow}>
        <Text maxFontSizeMultiplier={1.35} style={styles.addText}>{`+${addCount}`}</Text>
        <Text maxFontSizeMultiplier={1.35} style={styles.delText}>{`-${delCount}`}</Text>
      </View>
      <View style={styles.squaresRow} accessibilityElementsHidden>
        {squares.map((square, index) => (
          <View
            key={index}
            style={[
              styles.square,
              {
                backgroundColor:
                  square === "add"
                    ? colors.additions
                    : square === "del"
                      ? colors.deletions
                      : emptySquareColor,
              },
            ]}
          />
        ))}
      </View>
      <Icon
        name={open ? "chevronUp" : "chevronDown"}
        size={14}
        color={open ? colors.content : colors.muted}
      />
    </Pressable>
  );
}

export type ChangesShelfCardProps = {
  open: boolean;
  files: readonly ChangedFile[];
  canKeepAll?: boolean;
  canUndoAll?: boolean;
  busyAction?: "keep" | "undo" | null;
  onClose?: () => void;
  onReview?: () => void;
  onKeepAll?: () => void | Promise<void>;
  onUndoAll?: () => void | Promise<void>;
  onOpenFile?: (file: ChangedFile) => void;
};

/**
 * Docked upward-growing review shelf card directly above ComposerLedge.
 * Uses a critically damped 240ms clipped height reveal (without scaling inner
 * content) and degrades to a 120ms opacity fade under reduced motion.
 */
export function ChangesShelfCard({
  open,
  files,
  canKeepAll = false,
  canUndoAll = false,
  busyAction = null,
  onClose,
  onReview,
  onKeepAll,
  onUndoAll,
  onOpenFile,
}: ChangesShelfCardProps) {
  const colors = useColors();
  const scheme = useScheme();
  const styles = useStyles();
  const reducedMotion = useSafeReducedMotion();
  const { height: windowHeight } = useWindowDimensions();

  const [mounted, setMounted] = useState(open);
  const [confirmingUndo, setConfirmingUndo] = useState(false);
  const [prevFileCount, setPrevFileCount] = useState(files.length);

  if (open && !mounted) {
    setMounted(true);
  }
  if (!open && confirmingUndo) {
    setConfirmingUndo(false);
  }
  if (prevFileCount !== files.length) {
    setPrevFileCount(files.length);
    if (confirmingUndo) {
      setConfirmingUndo(false);
    }
  }

  const progress = useSharedValue(open ? 1 : 0);
  const measuredHeight = useSharedValue(0);
  const isOpenRef = useSharedValue(open);

  useEffect(() => {
    isOpenRef.set(open);
    const finishUnmount = () => {
      setMounted(false);
    };

    if (reducedMotion) {
      progress.set(
        withTiming(
          open ? 1 : 0,
          { duration: REDUCED_FADE_MS, easing: Easing.out(Easing.cubic) },
          (finished) => {
            if (finished && !isOpenRef.get()) {
              scheduleOnRN(finishUnmount);
            }
          },
        ),
      );
      return;
    }

    if (open) {
      progress.set(
        typeof withSpring === "function"
          ? withSpring(1, {
              duration: REVEAL_DURATION_MS,
              dampingRatio: 1.0,
              ...(ReduceMotion?.System !== undefined
                ? { reduceMotion: ReduceMotion.System }
                : {}),
            })
          : withTiming(1, {
              duration: REVEAL_DURATION_MS,
              easing: Easing.out(Easing.cubic),
            }),
      );
    } else {
      progress.set(
        typeof withSpring === "function"
          ? withSpring(
              0,
              {
                duration: REVEAL_DURATION_MS,
                dampingRatio: 1.0,
                overshootClamping: true,
                ...(ReduceMotion?.System !== undefined
                  ? { reduceMotion: ReduceMotion.System }
                  : {}),
              },
              (finished) => {
                if (finished && !isOpenRef.get()) {
                  scheduleOnRN(finishUnmount);
                }
              },
            )
          : withTiming(
              0,
              { duration: REVEAL_DURATION_MS, easing: Easing.in(Easing.cubic) },
              (finished) => {
                if (finished && !isOpenRef.get()) {
                  scheduleOnRN(finishUnmount);
                }
              },
            ),
      );
    }
  }, [open, reducedMotion, progress, isOpenRef]);

  useEffect(() => {
    return () => {
      if (typeof cancelAnimation === "function") {
        cancelAnimation(progress);
      }
    };
  }, [progress]);

  const containerAnimatedStyle = useAnimatedStyle(() => {
    const p = progress.get();
    const h = measuredHeight.get();
    if (reducedMotion || h <= 0) {
      return {
        opacity: Math.max(0, Math.min(1, p)),
      };
    }
    return {
      height: h * p,
      opacity: Math.max(0, Math.min(1, p / 0.35)),
    };
  });

  if (!mounted || files.length === 0) return null;

  const listMaxHeight = Math.max(120, Math.round(windowHeight * 0.38));
  const filesTitle = `${files.length} ${files.length === 1 ? "File" : "Files"}`;
  const actionsDisabled = busyAction !== null;

  const openFile = (file: ChangedFile) => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    if (onOpenFile) {
      onOpenFile(file);
      return;
    }
    const id = keepDiff(file);
    router.push({ pathname: "/diff", params: { id } });
  };

  const handleReview = () => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    if (onReview) {
      onReview();
    } else if (files[0]) {
      openFile(files[0]);
    }
  };

  const handleKeepAll = () => {
    if (!onKeepAll || actionsDisabled) return;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    void onKeepAll();
  };

  const handleRequestUndoAll = () => {
    if (!onUndoAll || actionsDisabled) return;
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    setConfirmingUndo(true);
  };

  const handleConfirmUndoAll = () => {
    if (!onUndoAll || actionsDisabled) return;
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    setConfirmingUndo(false);
    void onUndoAll();
  };

  return (
    <Animated.View
      style={[styles.revealClip, containerAnimatedStyle]}
      pointerEvents={open ? "auto" : "none"}
      accessibilityElementsHidden={!open}
    >
      <View
        onLayout={(event) => {
          const nextHeight = event.nativeEvent.layout.height;
          if (nextHeight > 0) measuredHeight.set(nextHeight);
        }}
        style={[
          styles.card,
          {
            borderColor: contentAlpha(scheme, 0.08),
          },
        ]}
      >
        {/* Header Row */}
        <View
          style={[
            styles.cardHeader,
            {
              backgroundColor: contentAlpha(scheme, 0.03),
              borderBottomColor: contentAlpha(scheme, 0.08),
            },
          ]}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${filesTitle}. Collapse changes shelf`}
            hitSlop={HEADER_ACTION_HIT_SLOP}
            onPress={() => {
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              onClose?.();
            }}
            style={({ pressed }) => [styles.titleBtn, pressed && styles.pressed]}
          >
            <Icon name="chevronDown" size={14} color={colors.muted} />
            <Text style={styles.titleText}>{filesTitle}</Text>
          </Pressable>

          <View style={styles.actionsRow}>
            {confirmingUndo ? (
              <>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Cancel undo all"
                  hitSlop={HEADER_ACTION_HIT_SLOP}
                  onPress={() => setConfirmingUndo(false)}
                  style={({ pressed }) => [
                    styles.ghostBtn,
                    pressed && styles.pressed,
                  ]}
                >
                  <Text style={styles.ghostBtnLabel}>Cancel</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Confirm undo all"
                  disabled={actionsDisabled}
                  hitSlop={HEADER_ACTION_HIT_SLOP}
                  onPress={handleConfirmUndoAll}
                  style={({ pressed }) => [
                    styles.confirmUndoBtn,
                    actionsDisabled && styles.disabled,
                    pressed && styles.pressed,
                  ]}
                >
                  <Text style={styles.confirmUndoLabel}>Confirm Undo</Text>
                </Pressable>
              </>
            ) : (
              <>
                {canUndoAll && onUndoAll ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Undo All"
                    disabled={actionsDisabled}
                    hitSlop={HEADER_ACTION_HIT_SLOP}
                    onPress={handleRequestUndoAll}
                    style={({ pressed }) => [
                      styles.ghostBtn,
                      actionsDisabled && styles.disabled,
                      pressed && styles.pressed,
                    ]}
                  >
                    <Text style={styles.undoLabel}>
                      {busyAction === "undo" ? "Undoing…" : "Undo All"}
                    </Text>
                  </Pressable>
                ) : null}

                {canKeepAll && onKeepAll ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Keep All"
                    disabled={actionsDisabled}
                    hitSlop={HEADER_ACTION_HIT_SLOP}
                    onPress={handleKeepAll}
                    style={({ pressed }) => [
                      styles.ghostBtn,
                      actionsDisabled && styles.disabled,
                      pressed && styles.pressed,
                    ]}
                  >
                    <Text style={styles.ghostBtnLabel}>
                      {busyAction === "keep" ? "Keeping…" : "Keep All"}
                    </Text>
                  </Pressable>
                ) : null}

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Review changes"
                  hitSlop={HEADER_ACTION_HIT_SLOP}
                  onPress={handleReview}
                  style={({ pressed }) => [
                    styles.reviewBtn,
                    {
                      backgroundColor: contentAlpha(scheme, 0.10),
                      borderColor: contentAlpha(scheme, 0.14),
                    },
                    pressed && styles.pressed,
                  ]}
                >
                  <Text style={styles.reviewBtnLabel}>Review</Text>
                </Pressable>
              </>
            )}
          </View>
        </View>

        {/* Scrollable File List (capped at 38% viewport height) */}
        <ScrollView
          style={{ maxHeight: listMaxHeight }}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          nestedScrollEnabled
        >
          {files.map((file, index) => (
            <Pressable
              key={file.relative}
              accessibilityRole="button"
              accessibilityLabel={`${file.relative}, +${file.additions} -${file.deletions}`}
              onPress={() => openFile(file)}
              style={({ pressed }) => [
                styles.fileRow,
                index > 0 && {
                  borderTopWidth: StyleSheet.hairlineWidth,
                  borderTopColor: contentAlpha(scheme, 0.06),
                },
                pressed && { backgroundColor: contentAlpha(scheme, 0.06) },
              ]}
            >
              <View style={styles.fileLeft}>
                <FileTypeIcon
                  name={fileBasename(file.relative)}
                  isDir={false}
                  size={17}
                />
                <Text
                  style={styles.filePath}
                  numberOfLines={1}
                  ellipsizeMode="middle"
                >
                  {file.relative}
                </Text>
              </View>
              <View style={styles.fileStats}>
                {file.additions > 0 ? (
                  <Text style={styles.addText}>{`+${file.additions}`}</Text>
                ) : null}
                {file.deletions > 0 ? (
                  <Text style={styles.delText}>{`-${file.deletions}`}</Text>
                ) : null}
              </View>
            </Pressable>
          ))}
        </ScrollView>
      </View>
    </Animated.View>
  );
}

const useStyles = themedStyles((colors) => ({
  pill: {
    height: 30,
    paddingHorizontal: 8,
    borderRadius: radii.pill,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flexShrink: 0,
  },
  countsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
  },
  addText: {
    color: colors.additions,
    fontSize: 12,
    fontWeight: "600",
    fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
    ...TABULAR_NUMS,
  },
  delText: {
    color: colors.deletions,
    fontSize: 12,
    fontWeight: "600",
    fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
    ...TABULAR_NUMS,
  },
  squaresRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 1.5,
  },
  square: {
    width: 6,
    height: 6,
    borderRadius: 1.5,
  },
  revealClip: {
    overflow: "hidden",
  },
  card: {
    backgroundColor: colors.sheet,
    borderTopLeftRadius: radii.ledge,
    borderTopRightRadius: radii.ledge,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: 0,
    overflow: "hidden",
  },
  cardHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  titleBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    minHeight: 26,
    flexShrink: 1,
  },
  titleText: {
    color: colors.content,
    fontSize: 12.5,
    fontWeight: "600",
    ...TABULAR_NUMS,
  },
  actionsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flexShrink: 0,
  },
  ghostBtn: {
    height: 26,
    paddingHorizontal: 8,
    borderRadius: 7,
    alignItems: "center",
    justifyContent: "center",
  },
  ghostBtnLabel: {
    color: colors.muted,
    fontSize: 11.5,
    fontWeight: "600",
  },
  undoLabel: {
    color: colors.muted,
    fontSize: 11.5,
    fontWeight: "600",
  },
  confirmUndoBtn: {
    height: 26,
    paddingHorizontal: 9,
    borderRadius: 7,
    backgroundColor: withAlpha(colors.signalCrimson, 0.16),
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: withAlpha(colors.signalCrimson, 0.42),
    alignItems: "center",
    justifyContent: "center",
  },
  confirmUndoLabel: {
    color: colors.signalCrimson,
    fontSize: 11.5,
    fontWeight: "700",
  },
  reviewBtn: {
    height: 26,
    paddingHorizontal: 10,
    borderRadius: 7,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  reviewBtnLabel: {
    color: colors.content,
    fontSize: 11.5,
    fontWeight: "600",
  },
  fileRow: {
    minHeight: 38,
    paddingHorizontal: 10,
    paddingVertical: 7,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  fileLeft: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  filePath: {
    flex: 1,
    minWidth: 0,
    color: colors.content,
    fontSize: 12.5,
    fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
  },
  fileStats: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flexShrink: 0,
  },
  pressed: {
    opacity: 0.65,
  },
  disabled: {
    opacity: 0.4,
  },
}));
