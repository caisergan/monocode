import { ChoiceMenu } from "@/ui/ChoiceMenu";
import { Button, Host, HStack, Menu, Spacer } from "@expo/ui/swift-ui";
import * as Haptics from "expo-haptics";
import { useNavigation } from "expo-router";
import { accessibilityLabel, contentShape, frame, shapes } from "@expo/ui/swift-ui/modifiers";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ActivityIndicator,
  Alert,
  Image,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import Animated, {
  Easing,
  FadeIn,
  FadeOut,
  interpolate,
  ReduceMotion,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";

import { PulsingDot, useOffline } from "@/features/connection/ConnectionNotice";
import { useLinkNoun } from "@/features/connection/ConnectionProvider";
import type { CacheHitInfo, ContextUsage, Harness, SessionMode } from "@/features/workspace/types";
import { FileTypeIcon } from "@/features/files/FileTypeIcon";
import { Icon, type IconName } from "@/ui/Icon";
import { LiquidView } from "@/ui/LiquidView";
import { contentAlpha, radii, themedStyles, useColors, useScheme, withAlpha } from "@/ui/theme";

import {
  isImage,
  MAX_ATTACHMENTS,
  merge,
  pasteImage,
  pickFiles,
  pickPhotos,
  restore,
  watchClipboardImage,
  type Attachment,
} from "./attachments";
import { ContextMeterPill, contextUsageRatio } from "./ContextMeterPopover";
import { DictationBar } from "./DictationBar";
import { canDictate, insertDictation } from "./dictation";
import { TypingPostureFocus } from "./TypingPostureFocus";
import { ProviderLogo } from "./ProviderLogo";
import { COMPOSER_INPUT_ID } from "./SessionScreen";

export const COMPOSER_PLACEHOLDER = "Ask, build…";
/** Mid-turn the desktop steers with the message or queues it, as its setting says. */
export const BUSY_PLACEHOLDER = "Send a follow-up…";
/** Mid-turn when the backend cannot steer immediately and will queue the message. */
export const QUEUE_PLACEHOLDER = "Queue a follow-up…";
/** Concise resting placeholders on narrow phones when both inline model and context ring share the capsule. */
const COMPACT_COMPOSER_PLACEHOLDER = "Ask…";
const COMPACT_BUSY_PLACEHOLDER = "Follow up…";
const COMPACT_QUEUE_PLACEHOLDER = "Queue…";
/** While the desktop or machine is out of reach. */
const offlinePlaceholder = (noun: "desktop" | "machine") => `Reconnecting to ${noun}…`;

const NEXT_MODE: Record<SessionMode, SessionMode> = {
  default: "orchestrator",
  orchestrator: "plan",
  plan: "default",
};

const BUTTON = 36;
/** Gap between the round buttons and the composer's edge. */
const EDGE = 7;
const COLLAPSED = BUTTON + EDGE * 2;
const RADIUS = COLLAPSED / 2;
/** Compact inline model selector pill height and max width inside the resting capsule. */
const INLINE_MODEL_HEIGHT = 28;
const INLINE_MODEL_MAX_WIDTH = 124;
const INLINE_MODEL_MAX_WIDTH_WITH_CONTEXT = 92;
/** Compact circular context ring trigger inside the resting capsule. */
const INLINE_CONTEXT_SIZE = 28;
const INLINE_CONTEXT_GAP = 4;
/** Expanded layout: context row on top, secondary controls strip and primary action row below. */
const TOP_ROW = 44;
/** The card's top edge above the field when there is no context to show. */
const TOP_BARE = 12;
/** The attachments' strip, under the context row as on the desktop. */
const THUMB = 48;
const STRIP = THUMB + 10;
/** The message being replied to, as an outlined pill above the field. */
const REPLY_ROW = 44;
/** Scrollable secondary controls strip (slash, access, mode/orchestrator) above the primary bottom row. */
const CONTROLS_ROW = 34;
const BOTTOM_ROW = BUTTON + EDGE * 2;
const INPUT_MIN = 58;
/** A compact field's least height once it has its own row: two lines. */
const INPUT_MIN_COMPACT = 60;
const INPUT_MAX = 160;
/** Inset from the screen edges: roomier as a pill, wider as a card. */
const MARGIN_COLLAPSED = 16;
const MARGIN_EXPANDED = 12;
const MORPH_SPRING = {
  duration: 260,
  dampingRatio: 1.0,
  ...(ReduceMotion?.System !== undefined ? { reduceMotion: ReduceMotion.System } : {}),
};
const MORPH_TIMING = { duration: 260, easing: Easing.out(Easing.cubic) };
const MORPH_REDUCED = { duration: 120, easing: Easing.out(Easing.cubic) };
const DICTATION_FADE = { duration: 180, easing: Easing.out(Easing.cubic) };

const useSafeReducedMotion: () => boolean =
  typeof useReducedMotion === "function" ? useReducedMotion : () => false;

const useSafeWindowDimensions: () => { width: number; height: number } =
  typeof useWindowDimensions === "function"
    ? useWindowDimensions
    : () => ({ width: 390, height: 844 });

const safeContentAlpha = (scheme: "light" | "dark", alpha: number): string =>
  typeof contentAlpha === "function"
    ? contentAlpha(scheme, alpha)
    : scheme === "dark"
      ? `rgba(235, 235, 235, ${alpha})`
      : `rgba(14, 16, 21, ${alpha})`;

/**
 * The prompt field. At rest it's a single glass pill: add, the field and the
 * mic. Focused (or holding a draft) it grows into a card with the project and
 * branch on top and the model along the bottom.
 * One progress value drives the morph, and the TextInput stays the same
 * element throughout so focus and the keyboard are never interrupted. A React
 * Native TextInput, so keyboard-controller can track it (it matches `nativeID`).
 * While the desktop can't be reached, or the session's latest error stands,
 * the field gives way to a line saying so and nothing can be sent; a draft
 * waits under it.
 */
export function Composer({
  context,
  branch,
  model,
  effort,
  effortWarm = null,
  fast = false,
  fullAccess = false,
  harness,
  onSend,
  busy = false,
  canSteer,
  mode,
  onModeChange,
  orchestratorActive = false,
  onOrchestratorPress,
  onStop,
  onModelPress,
  onModelLongPress,
  onSlashPress,
  slashOpen = false,
  accessLabel,
  onAccessPress,
  contextUsage,
  cacheHit,
  contextOpen = false,
  onContextPress,
  workspace,
  notice,
  active = true,
  compact = false,
  reply,
  onClearReply,
}: {
  /** Only the visible route may focus its composer in response to folding. */
  active?: boolean;
  /** Where this runs: the project, or the mono. */
  context: string;
  branch: string;
  model: string;
  /** The model's effort, shown dimmer after its name as on desktop. */
  effort?: string;
  /** Thermal tier for intense reasoning efforts (amber max, violet ultra). */
  effortWarm?: "max" | "ultra" | null;
  /** True when fast mode is active on the current model (announced for accessibility only; Fast toggle lives exclusively in ModelPicker). */
  fast?: boolean;
  /** True when the session runs with full-access permissions. */
  fullAccess?: boolean;
  harness?: Harness;
  onSend: (text: string, attachments: Attachment[]) => void | Promise<void>;
  busy?: boolean;
  /** False when mid-turn sends queue instead of steering immediately. */
  canSteer?: boolean;
  /** Draft or session composer mode, gated by capabilities.orchestratorModes. */
  mode?: SessionMode;
  onModeChange?: (mode: SessionMode) => void;
  /** True when the current conversation is already an active orchestrator lead. */
  orchestratorActive?: boolean;
  /** Opens the lead's Agent Roster when tapping the active Orchestrator pill. */
  onOrchestratorPress?: () => void;
  onStop?: () => Promise<void>;
  /** Opens the model sheet. */
  onModelPress?: () => void;
  /** Opens the floating quick model switcher above the composer on long press. */
  onModelLongPress?: () => void;
  /** Optional slash-command trigger (`[/]`) in the expanded composer bottom controls. */
  onSlashPress?: () => void;
  /** Highlights the `[/]` button while the slash command tray is open. */
  slashOpen?: boolean;
  /** Optional explicit access mode label shown as an expanded lock pill (e.g. "Auto-edit", "Full"). */
  accessLabel?: string;
  /** Optional press handler for the expanded access lock pill (defaults to onModelPress). */
  onAccessPress?: () => void;
  /** Context window consumption telemetry; omit on older hosts. */
  contextUsage?: ContextUsage | null;
  /** Prompt cache hit telemetry & optional Claude TTL countdown. */
  cacheHit?: CacheHitInfo | null;
  /** Highlights the context meter trigger while ContextMeterPopover is open. */
  contextOpen?: boolean;
  /** Toggles ContextMeterPopover from the collapsed ring or expanded controls strip. */
  onContextPress?: () => void;
  /** Where it works, shown in place of the context and branch. */
  workspace?: ReactNode;
  /** The session's latest error, in place of the field until tapped away. */
  notice?: { text: string; dismiss: () => void } | null;
  /**
   * One line, as a Mono's chat has it: no model or context, and the pill
   * stays a pill until the draft outgrows it. Then the field takes its own
   * row above add and send.
   */
  compact?: boolean;
  /** A Mono's message being replied to, shown over the field until sent or cleared. */
  reply?: string | null;
  onClearReply?: () => void;
}) {
  const scheme = useScheme();
  const colors = useColors();
  const styles = useStyles();
  const offline = useOffline();
  const noun = useLinkNoun();
  const reducedMotion = useSafeReducedMotion();
  const { width: windowWidth = 390 } = useSafeWindowDimensions() ?? {};
  // Losing the desktop holds back only what needs it, Send and Stop; the
  // person can keep writing. An error waits until it's back.
  const blocked = !offline && !!notice;
  const input = useRef<TextInput>(null);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  // What's held as of now, not as of the last render: picks can overlap (a
  // paste waiting on iOS's prompt, then another), and each must add to the
  // other's result rather than to the list its menu was opened with.
  const held = useRef<Attachment[]>([]);
  const hold = (next: (current: Attachment[]) => Attachment[]) => {
    held.current = next(held.current);
    setAttachments(held.current);
  };
  const [inputHeight, setInputHeight] = useState(INPUT_MIN);
  const [dictating, setDictating] = useState(false);
  // A copied screenshot or photo: the add menu offers to paste it, as
  // React Native's field pastes only text.
  const [clipboardImage, setClipboardImage] = useState(false);
  useEffect(() => watchClipboardImage(setClipboardImage), []);
  // Where dictated words go: the cursor, or the selection they replace.
  const selection = useRef({ start: 0, end: 0 });
  const canSend = (text.trim().length > 0 || attachments.length > 0) && !sending;
  // A draft, in words or files, keeps the card open.
  const hasText = text.length > 0 || attachments.length > 0;
  // A compact draft past the pill's one line, measured at the pill's width so
  // the wider row it moves to can't fold it straight back.
  const [wraps, setWraps] = useState(false);
  const opens = compact ? wraps || attachments.length > 0 || !!reply : hasText || !!reply;

  // Focus lives on the UI thread rather than in React state. The keyboard
  // starts moving as the field focuses, and a React commit in that same frame
  // makes Reanimated skip the KeyboardStickyView animation on iOS (new arch),
  // so the composer jumps up before the keyboard arrives. Typing commits, but
  // by then the keyboard is up. See "Missing animations on iOS" in the
  // keyboard-controller KeyboardStickyView docs.
  const focused = useSharedValue(false);
  const progress = useSharedValue(0);
  const morph = (expand: boolean) => {
    const target = expand ? 1 : 0;
    if (reducedMotion) {
      progress.set(withTiming(target, MORPH_REDUCED));
      return;
    }
    progress.set(
      typeof withSpring === "function"
        ? withSpring(target, MORPH_SPRING)
        : withTiming(target, MORPH_TIMING),
    );
  };
  useEffect(() => {
    const animateTo = (target: number) => {
      if (reducedMotion) {
        progress.set(withTiming(target, MORPH_REDUCED));
      } else {
        progress.set(
          typeof withSpring === "function"
            ? withSpring(target, MORPH_SPRING)
            : withTiming(target, MORPH_TIMING),
        );
      }
    };
    if (opens) animateTo(1);
    else if (compact || !focused.get()) animateTo(0);
  }, [opens, compact, focused, progress, reducedMotion]);

  // Picking a message to reply to is ready to type the reply.
  useEffect(() => {
    if (reply) input.current?.focus();
  }, [reply]);

  // Lets go of the keyboard as the screen starts to leave, or as another
  // covers it. A popped screen is unmounted without ever losing focus, and
  // the native back button pops before JS hears of it, so this goes on the
  // transition's start, while the field is still on screen. Left focused, the
  // keyboard outlives the chat: the list behind rides it up, and the next
  // chat's field can't take focus until it is left and entered again.
  const navigation = useNavigation();
  useEffect(() => {
    const letGo = () => input.current?.blur();
    const offStart = navigation.addListener(
      "transitionStart" as never,
      (event: { data?: { closing?: boolean } }) => {
        if (event.data?.closing) letGo();
      },
    );
    const offBlur = navigation.addListener("blur", letGo);
    return () => {
      offStart();
      offBlur();
    };
  }, [navigation]);

  // Lets go of the keyboard as the field gives way.
  useEffect(() => {
    if (blocked) input.current?.blur();
  }, [blocked]);

  const strip = attachments.length > 0 ? STRIP : 0;
  const replyRow = reply ? REPLY_ROW : 0;
  // A Mono's chat has no project or branch to name; the card closes up.
  const topRow = !compact && (workspace || context || branch) ? TOP_ROW : TOP_BARE;
  const contextPressHandler =
    !compact && contextUsageRatio(contextUsage) !== null ? onContextPress : undefined;
  const showContextMeter = !!contextPressHandler;
  const hasSecondaryControls =
    !compact &&
    (!!onSlashPress ||
      !!(accessLabel || onAccessPress) ||
      orchestratorActive ||
      (mode !== undefined && !!onModeChange) ||
      showContextMeter);
  const controlsRow = hasSecondaryControls ? CONTROLS_ROW : 0;
  // A compact card keeps the pill's inset, so the pill's line measures true.
  const marginExpanded = compact ? MARGIN_COLLAPSED : MARGIN_EXPANDED;
  const expandedHeight = topRow + replyRow + strip + inputHeight + controlsRow + BOTTOM_ROW;

  const showInlineModel = !compact && !!model && !!onModelPress;
  const inlineModelMaxWidth = showContextMeter
    ? INLINE_MODEL_MAX_WIDTH_WITH_CONTEXT
    : INLINE_MODEL_MAX_WIDTH;
  const useCompactPlaceholder =
    showContextMeter && showInlineModel && windowWidth < 410 && !opens;

  const containerStyle = useAnimatedStyle(() => ({
    height: interpolate(progress.get(), [0, 1], [COLLAPSED, expandedHeight]),
    marginHorizontal: interpolate(progress.get(), [0, 1], [MARGIN_COLLAPSED, marginExpanded]),
  }));
  // Dictation takes over the bottom row: its buttons, and the pill's field.
  // Keep `dictation` as the 3rd shared value right after `focused` and `progress`.
  const dictation = useSharedValue(0);
  const modelPressScale = useSharedValue(1);
  const inlineModelPressScale = useSharedValue(1);
  const inlinePillWidth = useSharedValue(92);

  // The field slides from between the pill's buttons to its own band in the card.
  const inputStyle = useAnimatedStyle(() => {
    const p = progress.get();
    const effectivePillWidth = Math.min(inlineModelMaxWidth, inlinePillWidth.get());
    const collapsedRight =
      (showInlineModel
        ? EDGE + BUTTON + 14 + effectivePillWidth
        : EDGE + BUTTON + 8) +
      (showContextMeter ? INLINE_CONTEXT_SIZE + INLINE_CONTEXT_GAP : 0);
    return {
      left: interpolate(p, [0, 1], [EDGE + BUTTON + 8, 16]),
      right: interpolate(p, [0, 1], [collapsedRight, 16]),
      top: interpolate(p, [0, 1], [EDGE - 1, topRow + replyRow + strip]),
      bottom: interpolate(p, [0, 1], [EDGE, BOTTOM_ROW + controlsRow]),
    };
  });
  const inlineContextStyle = useAnimatedStyle(() => {
    const effectivePillWidth = Math.min(inlineModelMaxWidth, inlinePillWidth.get());
    return {
      right: showInlineModel
        ? EDGE + BUTTON + 8 + effectivePillWidth + INLINE_CONTEXT_GAP
        : EDGE + BUTTON + 8,
    };
  });
  const modelPillScaleStyle = useAnimatedStyle(() => ({
    transform: [{ scale: modelPressScale.get() }],
  }));
  const inlineModelScaleStyle = useAnimatedStyle(() => ({
    transform: [{ scale: inlineModelPressScale.get() }],
  }));
  const focusedBorderStyle = useAnimatedStyle(() => ({
    opacity: interpolate(progress.get(), [0, 1], [0, 1], "clamp"),
  }));
  const collapsedOnly = useAnimatedStyle(() => ({
    opacity:
      interpolate(progress.get(), [0, 0.35], [1, 0], "clamp") * (1 - dictation.get()),
    ...(Platform.OS === "android"
      ? {
          pointerEvents:
            progress.get() < 0.05 && dictation.get() < 0.05 && !blocked
              ? ("box-none" as const)
              : ("none" as const),
        }
      : {}),
  }));
  // Android still hit-tests transparent views. These absolute rows overlap the
  // collapsed input, so only their children may receive touches once the card
  // has nearly settled open (spring tail < 5%). Keep this on the UI thread with
  // the morph (no focus state/React commit that would interrupt iOS keyboard animation).
  const expandedOnly = useAnimatedStyle(() => ({
    opacity:
      interpolate(progress.get(), [0.35, 1], [0, 1], "clamp") * (1 - dictation.get()),
    ...(Platform.OS === "android" ? {
      pointerEvents: progress.get() > 0.95 && dictation.get() < 0.05
        ? "box-none" as const
        : "none" as const,
    } : {}),
  }));
  // The secondary controls strip sits above the 50pt collapsed capsule (`bottom: 50`),
  // so it must block pointerEvents on both iOS and Android while collapsed to avoid
  // intercepting touches on LiveSessions above the composer.
  const controlsRowStyle = useAnimatedStyle(() => ({
    opacity:
      interpolate(progress.get(), [0.35, 1], [0, 1], "clamp") * (1 - dictation.get()),
    pointerEvents:
      progress.get() > 0.95 && dictation.get() < 0.05
        ? ("box-none" as const)
        : ("none" as const),
  }));
  useEffect(() => {
    dictation.set(withTiming(dictating ? 1 : 0, DICTATION_FADE));
  }, [dictating, dictation]);
  const undictated = useAnimatedStyle(() => ({
    opacity: 1 - dictation.get(),
    ...(Platform.OS === "android" ? {
      pointerEvents: dictation.get() < 0.05 && !blocked ? "auto" as const : "none" as const,
    } : {}),
  }));
  const fieldShown = useAnimatedStyle(() => ({
    opacity: 1 - dictation.get() * (1 - progress.get()),
  }));

  const dictate = () => {
    if (!canDictate()) {
      Alert.alert("Dictation unavailable", "Dictation needs iOS 26 or later.");
      return;
    }
    // The keyboard makes way; a draft keeps the card open above the recording.
    input.current?.blur();
    setDictating(true);
  };
  const endDictation = (words: string | null) => {
    setDictating(false);
    if (!words) return;
    setText((current) => {
      const next = insertDictation(current, words, selection.current);
      selection.current = { start: next.cursor, end: next.cursor };
      return next.text;
    });
  };

  const attach = async (pick: (room: number) => Promise<Attachment[]>) => {
    const limit = () =>
      Alert.alert("Attachment limit", `A message can carry up to ${MAX_ATTACHMENTS} files.`);
    const room = MAX_ATTACHMENTS - held.current.length;
    if (room <= 0) return limit();
    try {
      const picked = await pick(room);
      if (!picked.length) return;
      // Into what's held now, which another pick may have added to meanwhile;
      // merged outside the update so its size error lands in the catch.
      const current = held.current;
      const next = merge(current, picked);
      hold(() => next);
      if (next.length < current.length + picked.length) limit();
      // Ready to say what they're for.
      input.current?.focus();
    } catch (reason) {
      Alert.alert("Could not attach", reason instanceof Error ? reason.message : String(reason));
    }
  };

  // Clears and folds back to the pill at once; the draft comes back if the
  // desktop never takes it. A Mono's chat keeps the keyboard up for the next
  // message, as a messaging app; a session's card lets go of it.
  const send = async () => {
    // The draft stays put until the desktop can take it.
    if (!canSend || blocked || offline) return;
    const message = text.trim();
    const files = held.current;
    setSending(true);
    setText("");
    hold(() => []);
    morph(false);
    if (!compact) {
      focused.set(false);
      input.current?.blur();
    }
    try {
      await onSend(message, files);
    } catch (reason) {
      setText((current) => current || message);
      // Back with anything pasted or picked while it was sending, not instead of it.
      let dropped: Attachment[] = [];
      hold((current) => {
        const restored = restore(files, current);
        dropped = restored.dropped;
        return restored.kept;
      });
      const why = reason instanceof Error ? reason.message : String(reason);
      Alert.alert(
        "Message not sent",
        dropped.length
          ? `${why}\n\nA message can carry up to ${MAX_ATTACHMENTS} files within its size limit, so ` +
              `${dropped.map((attachment) => attachment.name).join(", ")}, added while it was sending, ` +
              `${dropped.length === 1 ? "was" : "were"} removed.`
          : why,
      );
    } finally {
      setSending(false);
    }
  };

  return (
    <Animated.View style={containerStyle}>
      <TypingPostureFocus
        enabled={active && !blocked && !dictating && !sending}
        onEnterTypingPosture={() => input.current?.focus()}
      />
      <LiquidView fill row={false} borderRadius={RADIUS} style={StyleSheet.absoluteFill}>
        <View
          pointerEvents="none"
          style={[
            styles.obsidianShellTint,
            {
              backgroundColor: colors.inkFill03 ?? safeContentAlpha(scheme, 0.03),
              borderColor: colors.inkFill10 ?? safeContentAlpha(scheme, 0.10),
            },
          ]}
        />
      </LiquidView>
      <Animated.View
        pointerEvents="none"
        style={[
          styles.focusedBorder,
          { borderColor: colors.inkFill20 ?? safeContentAlpha(scheme, 0.20) },
          focusedBorderStyle,
        ]}
      />

      {topRow === TOP_ROW ? (
        <Animated.View style={[styles.contextRow, expandedOnly]}>
          <View style={styles.picker}>
            {workspace ?? (
              <View style={styles.contextDefault}>
                {context ? (
                  <Text style={styles.context} numberOfLines={1}>
                    {context}
                  </Text>
                ) : null}
                {branch ? (
                  <View style={styles.branchGroup}>
                    <Icon name="branch" size={12} color={colors.muted} />
                    <Text style={styles.branch} numberOfLines={1}>
                      {branch}
                    </Text>
                  </View>
                ) : null}
              </View>
            )}
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Collapse composer"
            hitSlop={8}
            onPress={() => {
              focused.set(false);
              input.current?.blur();
              if (!opens) morph(false);
            }}
            style={({ pressed }) => [styles.collapseBtn, pressed && styles.pressed]}
          >
            <Icon name="chevronDown" size={16} color={colors.muted} />
          </Pressable>
        </Animated.View>
      ) : null}

      {reply ? (
        <Animated.View style={[styles.reply, { top: topRow - 2 }, expandedOnly]}>
          <Text style={styles.replyText} numberOfLines={1}>
            {reply.replace(/\s+/g, " ").trim()}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Cancel reply"
            hitSlop={10}
            onPress={onClearReply}
          >
            <Icon name="close" size={16} color={colors.muted} />
          </Pressable>
        </Animated.View>
      ) : null}

      {attachments.length > 0 ? (
        <Animated.View style={[styles.strip, { top: topRow + replyRow }, expandedOnly]}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.stripContent}
          >
            {attachments.map((attachment) => (
              <AttachmentChip
                key={attachment.id}
                attachment={attachment}
                onRemove={() =>
                  hold((current) => current.filter((item) => item.id !== attachment.id))
                }
              />
            ))}
          </ScrollView>
        </Animated.View>
      ) : null}

      <Animated.View style={[styles.inputSlot, inputStyle, fieldShown]}>
        <TextInput
          ref={input}
          nativeID={COMPOSER_INPUT_ID}
          value={text}
          editable={!dictating && !blocked}
          onChangeText={setText}
          onSelectionChange={(event) => {
            selection.current = event.nativeEvent.selection;
          }}
          onFocus={() => {
            focused.set(true);
            if (!compact) morph(true);
          }}
          onBlur={() => {
            focused.set(false);
            if (!opens) morph(false);
          }}
          onContentSizeChange={(event) =>
            setInputHeight(
              Math.min(
                INPUT_MAX,
                Math.max(compact ? INPUT_MIN_COMPACT : INPUT_MIN, event.nativeEvent.contentSize.height + 12),
              ),
            )
          }
          placeholder={
            offline
              ? offlinePlaceholder(noun)
              : useCompactPlaceholder
                ? busy
                  ? canSteer === false
                    ? COMPACT_QUEUE_PLACEHOLDER
                    : COMPACT_BUSY_PLACEHOLDER
                  : COMPACT_COMPOSER_PLACEHOLDER
                : busy
                  ? canSteer === false
                    ? QUEUE_PLACEHOLDER
                    : BUSY_PLACEHOLDER
                  : COMPOSER_PLACEHOLDER
          }
          placeholderTextColor={colors.muted}
          multiline
          keyboardAppearance={scheme}
          cursorColor={colors.accent}
          selectionColor={colors.accent}
          style={[styles.input, blocked && styles.hidden]}
        />
        {blocked && notice ? (
          <Animated.View
            key="error"
            entering={FadeIn.duration(DICTATION_FADE.duration)}
            exiting={FadeOut.duration(DICTATION_FADE.duration)}
            style={StyleSheet.absoluteFill}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Couldn't continue: ${notice.text}`}
              accessibilityHint="Dismisses the error so you can write again"
              onPress={notice.dismiss}
              style={({ pressed }) => [styles.status, pressed && styles.pressed]}
            >
              <Text style={[styles.statusLabel, styles.errorLabel]} numberOfLines={1}>
                {notice.text}
              </Text>
              <Icon name="close" size={14} color={colors.muted} />
            </Pressable>
          </Animated.View>
        ) : null}
      </Animated.View>

      {/* Bottom row, shared by both layouts: the buttons stay put as the card grows. */}
      <Animated.View
        pointerEvents={blocked ? "none" : "auto"}
        style={[styles.button, styles.leading, undictated, blocked && styles.disabled]}
      >
        <AddMenu
          onPaste={clipboardImage ? () => void attach(pasteImage) : undefined}
          onPhotos={() => void attach(pickPhotos)}
          onFiles={() => void attach(pickFiles)}
        />
      </Animated.View>

      {compact ? (
        // Lays the draft out at the pill field's width, unseen, to tell when it wraps.
        <Text
          aria-hidden
          pointerEvents="none"
          style={[styles.input, styles.measure]}
          onTextLayout={(event) => setWraps(event.nativeEvent.lines.length > 1)}
        >
          {text || " "}
        </Text>
      ) : null}

      {/* Compact circular Context Meter ring inside the resting capsule */}
      {contextPressHandler ? (
        <Animated.View
          pointerEvents={blocked ? "none" : "box-none"}
          style={[styles.inlineContextSlot, inlineContextStyle, collapsedOnly]}
        >
          <ContextMeterPill
            iconOnly
            contextUsage={contextUsage}
            cacheHit={cacheHit}
            harness={harness}
            busy={busy}
            open={contextOpen}
            disabled={blocked}
            onPress={contextPressHandler}
          />
        </Animated.View>
      ) : null}

      {/* Inline resting Model Selector pill inside the capsule immediately left of Mic/Send */}
      {showInlineModel ? (
        <Animated.View
          onLayout={(event) => {
            const width = Math.ceil(event.nativeEvent.layout.width);
            if (width > 0) inlinePillWidth.set(Math.min(inlineModelMaxWidth, width));
          }}
          style={[styles.inlineModelSlot, { maxWidth: inlineModelMaxWidth }, collapsedOnly]}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Current model: ${model}${fullAccess ? ", full access" : ""}`}
            accessibilityHint={
              onModelLongPress
                ? "Tap to choose model, or hold for quick switch"
                : "Choose model"
            }
            disabled={blocked}
            hitSlop={{ top: 7, bottom: 7, left: 4, right: 4 }}
            onPress={onModelPress}
            onLongPress={onModelLongPress}
            delayLongPress={320}
            onPressIn={() => {
              if (reducedMotion) return;
              inlineModelPressScale.set(
                withTiming(0.97, {
                  duration: 100,
                  easing: Easing.out(Easing.cubic),
                  ...(ReduceMotion?.System !== undefined ? { reduceMotion: ReduceMotion.System } : {}),
                }),
              );
            }}
            onPressOut={() => {
              if (reducedMotion) {
                inlineModelPressScale.set(1);
                return;
              }
              inlineModelPressScale.set(
                withTiming(1, {
                  duration: 160,
                  easing: Easing.out(Easing.cubic),
                  ...(ReduceMotion?.System !== undefined ? { reduceMotion: ReduceMotion.System } : {}),
                }),
              );
            }}
          >
            <Animated.View
              style={[
                styles.inlineModelPill,
                { maxWidth: inlineModelMaxWidth },
                {
                  backgroundColor: colors.inkFill06 ?? safeContentAlpha(scheme, 0.06),
                  borderColor: fullAccess
                    ? typeof withAlpha === "function" && colors.caution
                      ? withAlpha(colors.caution, 0.45)
                      : colors.caution
                    : (colors.inkFill10 ?? safeContentAlpha(scheme, 0.10)),
                },
                inlineModelScaleStyle,
              ]}
            >
              {harness ? (
                <ProviderLogo harness={harness} size={13.5} color={colors.content} />
              ) : null}
              <Text style={styles.inlineModelText} numberOfLines={1} maxFontSizeMultiplier={1.35}>
                {model}
              </Text>
              {fullAccess ? (
                <View pointerEvents="none" style={styles.inlineFullAccessDot} />
              ) : null}
            </Animated.View>
          </Pressable>
        </Animated.View>
      ) : null}

      {/* Tier 1: Scrollable secondary controls strip (slash, access, mode/orchestrator) */}
      {hasSecondaryControls ? (
        <Animated.View style={[styles.controlsRow, controlsRowStyle]}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            keyboardShouldPersistTaps="always"
            contentContainerStyle={styles.controlsContent}
          >
            {onSlashPress ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Slash commands"
                accessibilityState={{ expanded: slashOpen }}
                hitSlop={{ top: 4, bottom: 4, left: 2, right: 2 }}
                onPress={onSlashPress}
                style={({ pressed }) => [
                  styles.slashBtn,
                  {
                    backgroundColor: slashOpen
                      ? (colors.inkFill10 ?? safeContentAlpha(scheme, 0.10))
                      : (colors.inkFill04 ?? safeContentAlpha(scheme, 0.04)),
                    borderColor: slashOpen
                      ? (colors.inkFill20 ?? safeContentAlpha(scheme, 0.20))
                      : (colors.inkFill10 ?? safeContentAlpha(scheme, 0.10)),
                  },
                  pressed && styles.pressed,
                ]}
              >
                <Text
                  style={[styles.slashText, slashOpen && styles.slashTextActive]}
                  maxFontSizeMultiplier={1.35}
                >
                  /
                </Text>
              </Pressable>
            ) : null}
            {accessLabel || onAccessPress ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Access: ${accessLabel ?? (fullAccess ? "Full access" : "Default")}`}
                hitSlop={{ top: 4, bottom: 4, left: 2, right: 2 }}
                onPress={onAccessPress ?? onModelPress}
                style={({ pressed }) => [
                  styles.accessPill,
                  fullAccess && styles.accessPillFull,
                  pressed && styles.pressed,
                ]}
              >
                <Icon
                  name="lock"
                  size={11.5}
                  color={fullAccess ? colors.caution : colors.muted}
                />
                {accessLabel ? (
                  <Text
                    style={[styles.accessText, fullAccess && styles.accessTextFull]}
                    numberOfLines={1}
                    maxFontSizeMultiplier={1.35}
                  >
                    {accessLabel}
                  </Text>
                ) : null}
              </Pressable>
            ) : null}
            {orchestratorActive ? (
              onOrchestratorPress ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Orchestrator active, open agents"
                  hitSlop={{ top: 4, bottom: 4, left: 2, right: 2 }}
                  onPress={onOrchestratorPress}
                  style={({ pressed }) => [
                    styles.modePill,
                    styles.modePillOrchestrator,
                    pressed && styles.pressed,
                  ]}
                >
                  <Icon name="share" size={12.5} color={colors.orchFg ?? "#F6CFFF"} />
                  <Text
                    style={styles.modeTextOrchestrator}
                    numberOfLines={1}
                    maxFontSizeMultiplier={1.35}
                  >
                    Orchestrator
                  </Text>
                </Pressable>
              ) : (
                <View
                  accessibilityLabel="Orchestrator active"
                  style={[styles.modePill, styles.modePillOrchestrator]}
                >
                  <Icon name="share" size={12.5} color={colors.orchFg ?? "#F6CFFF"} />
                  <Text
                    style={styles.modeTextOrchestrator}
                    numberOfLines={1}
                    maxFontSizeMultiplier={1.35}
                  >
                    Orchestrator
                  </Text>
                </View>
              )
            ) : mode !== undefined && onModeChange ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Composer mode: ${
                  mode === "orchestrator"
                    ? "Orchestrator"
                    : mode === "plan"
                      ? "Plan"
                      : "Default"
                }`}
                accessibilityHint="Switches between Orchestrator and Plan mode"
                accessibilityState={{ selected: mode !== "default" }}
                hitSlop={{ top: 4, bottom: 4, left: 2, right: 2 }}
                onPress={() => onModeChange(NEXT_MODE[mode])}
                style={({ pressed }) => [
                  styles.modePill,
                  mode === "orchestrator" && styles.modePillOrchestrator,
                  mode === "plan" && styles.modePillPlan,
                  pressed && styles.pressed,
                ]}
              >
                <Icon
                  name={mode === "plan" ? "list" : "share"}
                  size={12.5}
                  color={
                    mode === "orchestrator"
                      ? (colors.orchFg ?? "#F6CFFF")
                      : mode === "plan"
                        ? colors.caution
                        : colors.muted
                  }
                />
                <Text
                  style={[
                    styles.modeText,
                    mode === "orchestrator" && styles.modeTextOrchestrator,
                    mode === "plan" && styles.modeTextPlan,
                  ]}
                  numberOfLines={1}
                  maxFontSizeMultiplier={1.35}
                >
                  {mode === "orchestrator"
                    ? "Orchestrator"
                    : mode === "plan"
                      ? "Plan"
                      : "Mode"}
                </Text>
              </Pressable>
            ) : null}
            {contextPressHandler ? (
              <ContextMeterPill
                contextUsage={contextUsage}
                cacheHit={cacheHit}
                harness={harness}
                busy={busy}
                open={contextOpen}
                onPress={contextPressHandler}
              />
            ) : null}
          </ScrollView>
        </Animated.View>
      ) : null}

      {/* Tier 2: Primary bottom row — model selector owns the center band cleanly */}
      {compact ? null : (
        <Animated.View style={[styles.modelChip, expandedOnly]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Model: ${model || "Desktop default"}${effort ? `, ${effort} effort` : ""}${fast ? ", fast mode" : ""}${fullAccess ? ", full access" : ""}`}
            accessibilityHint={
              onModelLongPress
                ? "Tap to choose the model, account, effort and permissions, or hold for quick switch"
                : "Choose the model, account, effort and permissions"
            }
            onPress={onModelPress}
            onLongPress={onModelLongPress}
            delayLongPress={320}
            onPressIn={() => {
              if (reducedMotion) return;
              modelPressScale.set(
                withTiming(0.97, {
                  duration: 100,
                  easing: Easing.out(Easing.cubic),
                  ...(ReduceMotion?.System !== undefined ? { reduceMotion: ReduceMotion.System } : {}),
                }),
              );
            }}
            onPressOut={() => {
              if (reducedMotion) {
                modelPressScale.set(1);
                return;
              }
              modelPressScale.set(
                withTiming(1, {
                  duration: 160,
                  easing: Easing.out(Easing.cubic),
                  ...(ReduceMotion?.System !== undefined ? { reduceMotion: ReduceMotion.System } : {}),
                }),
              );
            }}
            style={styles.modelPillHit}
          >
            <Animated.View
              style={[
                styles.modelPill,
                fullAccess && !accessLabel && !onAccessPress && styles.modelPillFull,
                modelPillScaleStyle,
              ]}
            >
              {harness ? <ProviderLogo harness={harness} size={15} color={colors.content} /> : null}
              <Text style={styles.model} numberOfLines={1} maxFontSizeMultiplier={1.35}>
                {model || "Desktop default"}
                {effort ? (
                  <Text
                    style={[
                      styles.effort,
                      effortWarm === "max" && styles.effortMax,
                      effortWarm === "ultra" && styles.effortUltra,
                    ]}
                  >
                    {" "}
                    {effort}
                  </Text>
                ) : null}
              </Text>
              {fullAccess && !accessLabel && !onAccessPress ? (
                <Icon name="lock" size={11.5} color={colors.caution} />
              ) : null}
              <Icon name="chevronDown" size={13} color={colors.muted} />
            </Animated.View>
          </Pressable>
        </Animated.View>
      )}

      <Animated.View
        pointerEvents={blocked ? "none" : "auto"}
        style={[styles.button, styles.trailing, undictated, blocked && styles.disabled]}
      >
        {/* A draft mid-turn sends; without one the button stops the turn. */}
        {canSend ? (
          <RoundButton
            icon="send"
            label="Send"
            hint={offline ? `Available once your ${noun} reconnects` : undefined}
            onPress={() => void send()}
            primary
            disabled={offline}
          />
        ) : busy && onStop ? (
          <RoundButton
            label="Stop"
            onPress={() => {
              if (typeof Haptics?.impactAsync === "function" && Haptics.ImpactFeedbackStyle) {
                void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
              }
              void onStop().catch((reason) => Alert.alert("Could not stop", String(reason)));
            }}
            primary
            disabled={offline}
          >
            <View style={styles.stop} />
          </RoundButton>
        ) : sending ? (
          <RoundButton label="Sending" disabled>
            <ActivityIndicator size="small" color={colors.muted} />
          </RoundButton>
        ) : (
          <RoundButton icon="mic" label="Dictate" onPress={dictate} />
        )}
        {offline && canSend ? (
          <View pointerEvents="none" style={styles.sendStatus}>
            <PulsingDot />
          </View>
        ) : null}
      </Animated.View>

      {dictating ? (
        <Animated.View
          entering={FadeIn.duration(DICTATION_FADE.duration)}
          exiting={FadeOut.duration(DICTATION_FADE.duration)}
          style={styles.dictation}
        >
          <DictationBar onClose={endDictation} />
        </Animated.View>
      ) : null}
    </Animated.View>
  );
}

/**
 * The add button: a native menu to attach photos or files, or the
 * clipboard's image when it holds one. The menu lies
 * over the button, its label an invisible box of the button's size, as in
 * SessionFilterMenu.
 */
function AddMenu({
  onPaste,
  onPhotos,
  onFiles,
}: {
  onPaste?: () => void;
  onPhotos: () => void;
  onFiles: () => void;
}) {
  const styles = useStyles();
  const colors = useColors();
  if (Platform.OS === "android") return (
    <ChoiceMenu label="Add photos or files" actions={[
      ...(onPaste ? [{ label: "Paste Image", icon: "copy" as const, onPress: onPaste }] : []),
      { label: "Photo Library", icon: "image", onPress: onPhotos },
      { label: "Files", icon: "folder", onPress: onFiles },
    ]}>
      <View style={styles.round}><Icon name="add" size={18} color={colors.content} /></View>
    </ChoiceMenu>
  );
  return (
    <View>
      <View style={styles.round}>
        <Icon name="add" size={18} color={colors.content} />
      </View>
      <Host style={StyleSheet.absoluteFill}>
        <Menu
          modifiers={[accessibilityLabel("Add photos or files")]}
          label={
            <HStack
              modifiers={[
                frame({ width: BUTTON, height: BUTTON }),
                contentShape(shapes.circle()),
              ]}
            >
              <Spacer />
            </HStack>
          }
        >
          {onPaste ? (
            <Button label="Paste Image" systemImage="doc.on.clipboard" onPress={onPaste} />
          ) : null}
          <Button label="Photo Library" systemImage="photo.on.rectangle" onPress={onPhotos} />
          <Button label="Files" systemImage="folder" onPress={onFiles} />
        </Menu>
      </Host>
    </View>
  );
}

/** A held attachment: a photo's thumbnail, or a file's icon and name. */
function AttachmentChip({
  attachment,
  onRemove,
}: {
  attachment: Attachment;
  onRemove: () => void;
}) {
  const styles = useStyles();
  const colors = useColors();
  const image = isImage(attachment);
  return (
    <View style={image ? styles.thumb : styles.fileChip}>
      {image ? (
        <Image source={{ uri: attachment.uri }} style={styles.thumbImage} resizeMode="cover" />
      ) : (
        <>
          <FileTypeIcon name={attachment.name} isDir={false} size={20} />
          <Text style={styles.fileName} numberOfLines={1}>
            {attachment.name}
          </Text>
        </>
      )}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Remove ${attachment.name}`}
        hitSlop={8}
        onPress={onRemove}
        style={({ pressed }) => [styles.remove, pressed && styles.pressed]}
      >
        <Icon name="close" size={10} color={colors.content} />
      </Pressable>
    </View>
  );
}

function RoundButton({
  icon,
  label,
  hint,
  onPress,
  primary = false,
  disabled = false,
  children,
}: {
  icon?: IconName;
  label: string;
  hint?: string;
  onPress?: () => void;
  primary?: boolean;
  disabled?: boolean;
  children?: ReactNode;
}) {
  const colors = useColors();
  const styles = useStyles();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={hint}
      accessibilityState={{ disabled }}
      disabled={disabled}
      hitSlop={4}
      onPress={onPress}
      style={({ pressed }) => [
        styles.round,
        primary && styles.roundPrimary,
        pressed && styles.pressed,
        disabled && styles.disabled,
      ]}
    >
      {children ??
        (icon ? (
          <Icon name={icon} size={18} color={primary ? colors.inverse : colors.content} />
        ) : null)}
    </Pressable>
  );
}

const useStyles = themedStyles((colors) => ({
  obsidianShellTint: {
    ...StyleSheet.absoluteFill,
    borderRadius: RADIUS,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
  },
  focusedBorder: {
    ...StyleSheet.absoluteFill,
    borderRadius: RADIUS,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
  },
  stop: {
    width: 12,
    height: 12,
    borderRadius: 3,
    backgroundColor: colors.inverse,
  },
  contextRow: {
    position: "absolute",
    top: 8,
    left: 14,
    right: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  picker: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    height: 30,
    paddingHorizontal: 6,
  },
  contextDefault: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  context: {
    flexShrink: 1,
    color: colors.content,
    fontSize: 14.5,
    fontWeight: "500",
  },
  branchGroup: {
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  branch: {
    flexShrink: 1,
    color: colors.muted,
    fontSize: 13,
    fontWeight: "400",
  },
  collapseBtn: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  inputSlot: {
    position: "absolute",
  },
  reply: {
    position: "absolute",
    left: 12,
    right: 12,
    height: REPLY_ROW - 8,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingLeft: 16,
    paddingRight: 14,
    borderRadius: (REPLY_ROW - 8) / 2,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth * 2,
    borderColor: colors.stroke,
  },
  replyText: {
    flex: 1,
    color: colors.muted,
    fontSize: 15,
  },
  strip: {
    position: "absolute",
    left: 0,
    right: 0,
    height: STRIP,
  },
  stripContent: {
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 16,
  },
  thumb: {
    width: THUMB,
    height: THUMB,
  },
  thumbImage: {
    width: THUMB,
    height: THUMB,
    borderRadius: 10,
    backgroundColor: colors.fill,
  },
  fileChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    height: THUMB,
    maxWidth: 180,
    paddingLeft: 10,
    paddingRight: 14,
    borderRadius: 10,
    backgroundColor: colors.fill,
  },
  fileName: {
    flexShrink: 1,
    color: colors.content,
    fontSize: 13,
  },
  // Over the chip's top-right corner, as the desktop's.
  remove: {
    position: "absolute",
    top: -5,
    right: -5,
    width: 18,
    height: 18,
    borderRadius: 9,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.surfaceRaised,
  },
  input: {
    flex: 1,
    paddingTop: 8,
    paddingBottom: 8,
    color: colors.content,
    fontSize: 17,
    lineHeight: 22,
    textAlignVertical: "top",
  },
  measure: {
    position: "absolute",
    top: 0,
    left: EDGE + BUTTON + 8,
    right: EDGE + BUTTON + 8,
    flex: 0,
    opacity: 0,
  },
  button: {
    position: "absolute",
    bottom: EDGE,
  },
  leading: {
    left: EDGE,
  },
  trailing: {
    right: EDGE,
  },
  // Over the bottom row, edge to edge between the pill's ends.
  dictation: {
    position: "absolute",
    left: EDGE,
    right: EDGE,
    bottom: EDGE,
    height: BUTTON,
  },
  inlineContextSlot: {
    position: "absolute",
    right: EDGE + BUTTON + 8,
    bottom: (COLLAPSED - INLINE_CONTEXT_SIZE) / 2,
  },
  inlineModelSlot: {
    position: "absolute",
    right: EDGE + BUTTON + 8,
    bottom: (COLLAPSED - INLINE_MODEL_HEIGHT) / 2,
    maxWidth: INLINE_MODEL_MAX_WIDTH,
  },
  inlineModelPill: {
    height: INLINE_MODEL_HEIGHT,
    maxWidth: INLINE_MODEL_MAX_WIDTH,
    paddingHorizontal: 8.5,
    borderRadius: radii?.pill ?? 999,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  inlineModelText: {
    flexShrink: 1,
    color: colors.content,
    fontSize: 12,
    fontWeight: "500",
  },
  inlineFullAccessDot: {
    width: 5,
    height: 5,
    borderRadius: 2.5,
    backgroundColor: colors.caution,
    flexShrink: 0,
  },
  controlsRow: {
    position: "absolute",
    bottom: BOTTOM_ROW,
    left: 12,
    right: 12,
    height: CONTROLS_ROW,
  },
  controlsContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 2,
    minHeight: "100%",
  },
  modelChip: {
    position: "absolute",
    bottom: EDGE,
    left: EDGE + BUTTON + 8,
    right: EDGE + BUTTON + 8,
    height: BUTTON,
    flexDirection: "row",
    alignItems: "center",
  },
  slashBtn: {
    minWidth: 28,
    height: 28,
    paddingHorizontal: 8,
    borderRadius: 14,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  slashText: {
    color: colors.muted,
    fontSize: 13,
    fontWeight: "600",
    fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
  },
  slashTextActive: {
    color: colors.content,
  },
  modelPillHit: {
    flexShrink: 1,
    maxWidth: "100%",
  },
  // Primary model pill along the bottom action row, cleanly owning the center band.
  modelPill: {
    flexShrink: 1,
    maxWidth: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    height: 34,
    paddingHorizontal: 11,
    borderRadius: 17,
    borderCurve: "continuous",
    backgroundColor: colors.inkFill06 ?? colors.fill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.inkFill10 ?? colors.stroke,
  },
  modelPillFull: {
    borderWidth: StyleSheet.hairlineWidth,
    borderColor:
      typeof withAlpha === "function" && colors.caution
        ? withAlpha(colors.caution, 0.45)
        : colors.caution,
  },
  accessPill: {
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 4.5,
    height: 28,
    paddingHorizontal: 9.5,
    borderRadius: 14,
    borderCurve: "continuous",
    backgroundColor: colors.inkFill04 ?? colors.fill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.inkFill10 ?? colors.stroke,
  },
  accessPillFull: {
    borderColor:
      typeof withAlpha === "function" && colors.caution
        ? withAlpha(colors.caution, 0.42)
        : colors.caution,
    backgroundColor:
      typeof withAlpha === "function" && colors.caution
        ? withAlpha(colors.caution, 0.10)
        : colors.selection,
  },
  accessText: {
    color: colors.muted,
    fontSize: 12,
    fontWeight: "500",
  },
  accessTextFull: {
    color: colors.caution,
    fontWeight: "600",
  },
  modePill: {
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 28,
    paddingHorizontal: 10,
    borderRadius: 14,
    borderCurve: "continuous",
    backgroundColor: colors.inkFill04 ?? colors.fill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.inkFill10 ?? colors.stroke,
  },
  modePillOrchestrator: {
    backgroundColor: colors.orchFill ?? colors.selection,
    borderColor: colors.orchBorder ?? colors.accent,
  },
  modePillPlan: {
    backgroundColor:
      typeof withAlpha === "function" && colors.caution
        ? withAlpha(colors.caution, 0.10)
        : colors.selection,
    borderColor:
      typeof withAlpha === "function" && colors.caution
        ? withAlpha(colors.caution, 0.42)
        : colors.caution,
  },
  modeText: {
    color: colors.muted,
    fontSize: 12,
    fontWeight: "500",
  },
  modeTextOrchestrator: {
    color: colors.orchFg ?? colors.accent,
    fontSize: 12,
    fontWeight: "600",
  },
  modeTextPlan: {
    color: colors.caution,
    fontSize: 12,
    fontWeight: "600",
  },
  model: {
    flexShrink: 1,
    color: colors.content,
    fontSize: 13.5,
    fontWeight: "500",
  },
  effort: {
    color: colors.muted,
    fontWeight: "400",
  },
  effortMax: {
    color: colors.caution,
    fontWeight: "500",
  },
  effortUltra: {
    color: colors.thermalUltra ?? colors.fileRef,
    fontWeight: "500",
  },
  round: {
    width: BUTTON,
    height: BUTTON,
    borderRadius: BUTTON / 2,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.fill,
  },
  roundPrimary: {
    backgroundColor: colors.inverseSurface,
  },
  pressed: {
    opacity: 0.6,
  },
  // In the field's place while nothing can be sent.
  status: {
    ...StyleSheet.absoluteFill,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  statusLabel: {
    flexShrink: 1,
    color: colors.muted,
    fontSize: 15,
  },
  errorLabel: {
    flex: 1,
    color: colors.deletions,
  },
  hidden: {
    opacity: 0,
  },
  sendStatus: {
    position: "absolute",
    top: 0,
    right: 0,
  },
  disabled: {
    opacity: 0.4,
  },
}));
