import { useEffect, useState, type ReactNode } from "react";
import { Image, ScrollView, StyleSheet, Text, View } from "react-native";
import { useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import Animated, {
  Easing,
  FadeIn,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";

import { AsciiField } from "@/features/background/AsciiField";
import { FadingBackground } from "@/features/background/FadingBackground";
import type { EmptyBackground } from "@/features/background/useEmptyBackground";
import { PixelMascot } from "@/features/mascots/PixelMascot";
import { useAsciiMonochrome } from "@/features/settings/appearance";
import { isChatsProject, type Project } from "@/features/workspace/types";
import { MONOCODE_MARK } from "@/ui/brand";
import { Icon } from "@/ui/Icon";
import { OrbitalRing } from "@/ui/OrbitalRing";
import { Shimmer } from "@/ui/Shimmer";
import { themedStyles, useColors } from "@/ui/theme";

import { COMPOSER_FADE, useSessionLayout } from "./SessionScreen";
import type { TranscriptAgent } from "./TranscriptTurn";

export const EMPTY_HEADLINE = "What should we work on?";
export const CHATS_EMPTY_HEADLINE = "Ask anything";

export type StartingSessionPreview = {
  text: string;
  attachmentsCount: number;
  label: string;
};

const MARK_SIZE = 84;
/** Dimmed, so it reads as part of the screen, including over a photo. */
const MARK_OPACITY = 0.3;

/** Space between the composer and what rests on it. */
const ACCESSORY_GAP = 10;

/** The photo is drawn a moment after the screen opens, so it eases in slower. */
const BACKGROUND_ENTER = FadeIn.duration(520).easing(Easing.out(Easing.quad));

const startingEasing = () =>
  typeof Easing.bezier === "function"
    ? Easing.bezier(0.23, 1, 0.32, 1)
    : Easing.out(Easing.cubic);

const useSafeReducedMotion: () => boolean =
  typeof useReducedMotion === "function" ? useReducedMotion : () => false;

const useSafeAsciiMonochrome: () => readonly [boolean, (next: boolean) => void] =
  typeof useAsciiMonochrome === "function"
    ? useAsciiMonochrome
    : () => [false, () => {}] as const;

// Empty conversation: a dimmed Monocode logo above the prompt, and the
// project's name under it, over the background set for it on this phone, or
// a static top-fading ASCII field where no photo is set.
// A Mono's chat greets with its own mascot instead, on a plain background.
export function EmptySession({
  project,
  mono,
  background,
  hasPhoto = false,
  accessory,
  inView: _inView = true,
  starting = null,
}: {
  project?: Project;
  /** A Mono's chat that has nothing in it yet. */
  mono?: TranscriptAgent;
  /** From useEmptyBackground; none until a photo is picked and drawn. */
  background?: EmptyBackground | null;
  /** Whether a photo is set, drawn yet or not; without one, the ASCII field. */
  hasPhoto?: boolean;
  /** Rests on top of the composer, as the working sessions' pill. */
  accessory?: ReactNode;
  /**
   * Whether Home is currently visible. Kept in the prop contract for callers,
   * while `AsciiField` stays frozen (`still`) so the home backdrop never runs
   * a 10 FPS JS wave loop behind composer typing, sheets, or transitions.
   */
  inView?: boolean;
  /** Optimistic first-message preview while a newly sent session is launching. */
  starting?: StartingSessionPreview | null;
}) {
  const colors = useColors();
  const styles = useStyles();
  const [asciiMonochrome] = useSafeAsciiMonochrome();
  const reducedMotion = useSafeReducedMotion();
  const isChats = isChatsProject(project);
  const isStarting = starting != null;
  // Held hidden until the insets it centres between are final, so it doesn't
  // jump up as the composer is first measured.
  const { top, bottom, settled, extraContentPadding } = useSessionLayout();
  // The logo and headline fade out as the keyboard opens, so the raised composer
  // doesn't sit on top of them, and back as it closes or is dragged away.
  // They also dissolve cleanly when the first message is sent while keeping the
  // ambient background canvas intact.
  const keyboard = useReanimatedKeyboardAnimation();
  const heroDissolve = useSharedValue(isStarting ? 1 : 0);
  useEffect(() => {
    heroDissolve.set(
      withTiming(isStarting ? 1 : 0, {
        duration: reducedMotion ? 120 : 180,
        easing: startingEasing(),
      }),
    );
  }, [isStarting, reducedMotion, heroDissolve]);

  const fade = useAnimatedStyle(() => {
    const dissolve = heroDissolve.get();
    return {
      opacity: (1 - keyboard.progress.get()) * (1 - dissolve),
      transform: [{ translateY: reducedMotion ? 0 : -8 * dissolve }],
    };
  });
  // Rides the composer's top edge as it grows past one line, and dissolves out
  // alongside the empty hero while a new session starts.
  const lift = useAnimatedStyle(() => {
    const dissolve = heroDissolve.get();
    return {
      opacity: settled ? 1 - dissolve : 0,
      transform: [
        {
          translateY:
            -(extraContentPadding?.get() ?? 0) +
            (reducedMotion ? 0 : -8 * dissolve),
        },
      ],
    };
  });
  return (
    <View style={styles.root}>
      {background ? (
        <Animated.View
          pointerEvents="none"
          style={StyleSheet.absoluteFill}
          entering={BACKGROUND_ENTER}
        >
          <FadingBackground {...background} />
        </Animated.View>
      ) : hasPhoto || mono ? null : (
        <Animated.View
          pointerEvents="none"
          style={StyleSheet.absoluteFill}
          entering={BACKGROUND_ENTER}
        >
          <AsciiField monochrome={asciiMonochrome} still />
        </Animated.View>
      )}
      {/* A scroll view with nothing to scroll, as in the transcript: it bounces,
          so dragging down takes the keyboard with it, and a tap dismisses it. */}
      <ScrollView
        alwaysBounceVertical
        keyboardDismissMode="interactive"
        showsVerticalScrollIndicator={false}
        style={!settled && styles.unsettled}
        contentContainerStyle={[
          styles.container,
          { paddingTop: top, paddingBottom: bottom },
        ]}
      >
        <Animated.View
          pointerEvents={isStarting ? "none" : "auto"}
          style={[styles.intro, fade]}
        >
          {mono ? (
            <>
              <PixelMascot name={mono.mascot} color={mono.color} size={MARK_SIZE} />
              <Text style={styles.headline}>Say hi to {mono.name}</Text>
            </>
          ) : isChats ? (
            <>
              <View style={styles.chatsMark}>
                <Icon name="chat" size={56} color={colors.content} />
              </View>
              <Text style={styles.headline}>{CHATS_EMPTY_HEADLINE}</Text>
            </>
          ) : (
            <>
              <Image
                source={MONOCODE_MARK}
                style={styles.mark}
                accessibilityIgnoresInvertColors
              />
              <Text style={styles.headline}>{EMPTY_HEADLINE}</Text>
            </>
          )}
          {project && !mono ? (
            <Text
              style={styles.projectName}
              numberOfLines={1}
              ellipsizeMode={isChats ? "middle" : "tail"}
            >
              {isChats ? `Chats · ${project.homePath || "~"}` : project.name}
            </Text>
          ) : null}
        </Animated.View>
      </ScrollView>
      {starting ? (
        <StartingPreview
          starting={starting}
          top={top}
          bottom={bottom}
          settled={settled}
          reducedMotion={reducedMotion}
        />
      ) : null}
      {accessory ? (
        <Animated.View
          pointerEvents={isStarting ? "none" : "box-none"}
          style={[
            styles.accessory,
            // `bottom` reaches past the composer by its fade.
            { bottom: bottom - COMPOSER_FADE + ACCESSORY_GAP },
            !settled && styles.unsettled,
            lift,
          ]}
        >
          {accessory}
        </Animated.View>
      ) : null}
    </View>
  );
}

function StartingPreview({
  starting,
  top,
  bottom,
  settled,
  reducedMotion,
}: {
  starting: StartingSessionPreview;
  top: number;
  bottom: number;
  settled: boolean;
  reducedMotion: boolean;
}) {
  const styles = useStyles();
  const [singleLine, setSingleLine] = useState(
    () =>
      starting.attachmentsCount === 0 &&
      !starting.text.includes("\n") &&
      starting.text.length <= 36,
  );
  const enter = useSharedValue(0);

  useEffect(() => {
    enter.set(
      withTiming(1, {
        duration: reducedMotion ? 120 : 200,
        easing: startingEasing(),
      }),
    );
  }, [enter, reducedMotion]);

  const previewStyle = useAnimatedStyle(() => {
    const progress = enter.get();
    return {
      opacity: settled ? progress : 0,
      transform: [{ translateY: reducedMotion ? 0 : 10 * (1 - progress) }],
    };
  });

  return (
    <Animated.View
      testID="empty-starting-preview"
      pointerEvents="none"
      style={[
        StyleSheet.absoluteFill,
        styles.startingLayer,
        { paddingTop: top, paddingBottom: bottom },
        !settled && styles.unsettled,
        previewStyle,
      ]}
    >
      <View style={styles.startingUserRow}>
        <View
          style={[
            styles.startingBubble,
            singleLine
              ? styles.startingBubbleRound
              : styles.startingBubbleSquare,
          ]}
        >
          {starting.attachmentsCount > 0 ? (
            <Text
              style={[
                styles.startingAttachments,
                !starting.text && styles.startingAttachmentsOnly,
              ]}
            >
              {starting.attachmentsCount === 1
                ? "1 attachment"
                : `${starting.attachmentsCount} attachments`}
            </Text>
          ) : null}
          {starting.text ? (
            <Text
              style={styles.startingUserText}
              numberOfLines={4}
              onTextLayout={(event) => {
                setSingleLine(
                  event.nativeEvent.lines.length === 1 &&
                    starting.attachmentsCount === 0,
                );
              }}
            >
              {starting.text}
            </Text>
          ) : null}
        </View>
      </View>
      <View style={styles.startingStatusRow}>
        <OrbitalRing size={16} strokeWidth={1.6} tone="working" />
        <Shimmer style={styles.startingLabel} duration={2.4}>
          {starting.label}
        </Shimmer>
      </View>
    </Animated.View>
  );
}

const useStyles = themedStyles((colors) => ({
  root: {
    flex: 1,
  },
  container: {
    flexGrow: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 32,
  },
  intro: {
    alignItems: "center",
    gap: 18,
    // Lifts the group so it sits closer to the true centre.
    paddingBottom: 110,
  },
  startingLayer: {
    justifyContent: "flex-start",
  },
  startingUserRow: {
    alignItems: "flex-end",
    paddingLeft: 56,
    paddingRight: 20,
    paddingTop: 6,
  },
  startingBubble: {
    maxWidth: "100%",
    paddingHorizontal: 14,
    paddingVertical: 9,
    backgroundColor: colors.bubble,
    borderCurve: "continuous",
  },
  startingBubbleRound: {
    borderRadius: 21,
  },
  startingBubbleSquare: {
    borderRadius: 14,
  },
  startingAttachments: {
    color: colors.muted,
    fontSize: 13,
    marginBottom: 4,
  },
  startingAttachmentsOnly: {
    marginBottom: 0,
  },
  startingUserText: {
    color: colors.content,
    fontSize: 16,
    lineHeight: 23,
  },
  startingStatusRow: {
    paddingHorizontal: 20,
    marginTop: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  startingLabel: {
    color: colors.muted,
    fontSize: 14,
  },
  accessory: {
    position: "absolute",
    left: 0,
    right: 0,
  },
  unsettled: {
    opacity: 0,
  },
  mark: {
    width: MARK_SIZE,
    height: MARK_SIZE,
    opacity: MARK_OPACITY,
    tintColor: colors.mark,
  },
  chatsMark: {
    width: MARK_SIZE,
    height: MARK_SIZE,
    alignItems: "center",
    justifyContent: "center",
    opacity: MARK_OPACITY,
  },
  headline: {
    color: colors.content,
    fontSize: 22,
    fontWeight: "600",
    textAlign: "center",
    lineHeight: 28,
  },
  // Close under the headline, as its caption.
  projectName: {
    maxWidth: "100%",
    marginTop: -8,
    color: colors.muted,
    fontSize: 15,
    fontWeight: "500",
  },
}));
