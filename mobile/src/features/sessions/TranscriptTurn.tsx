import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { createContext, memo, use, useEffect, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";

import { PixelMascot } from "@/features/mascots/PixelMascot";
import { useCollapsedToolCalls } from "@/features/settings/toolCalls";
import type {
  FoldEntry,
  LiveSpeedInfo,
  Turn,
  TurnItem,
  WorkKind,
  WorkPhase,
} from "@/features/workspace/types";
import { Collapsible } from "@/ui/Collapsible";
import { Icon, type IconName } from "@/ui/Icon";
import { Shimmer } from "@/ui/Shimmer";
import { withAlpha, themedStyles, useColors } from "@/ui/theme";

import {
  DelegatedBriefCard,
  type DelegatedBriefContext,
} from "./DelegatedBriefCard";
import { InlineFileDiffCard } from "./InlineFileDiffCard";
import { LaunchedSessions } from "./LaunchedSessionCard";
import { DocumentCard, MonoChoices } from "./MonoCards";
import { Markdown } from "./Markdown";
import { ProviderLogo } from "./ProviderLogo";
import { sessionErrorContent, type SessionErrorNotice } from "./sessionError";
import {
  dayStamp,
  formatClockTime,
  formatLiveSpeed,
  formatWorkingDuration,
  hasTurnMetrics,
  validTokenRate,
} from "./transcriptFormat";
import { TurnMetricsSheet } from "./TurnMetricsSheet";

/** Who a Mono's turns are by, in place of the model and provider mark. */
export type TranscriptAgent = { name: string; mascot: string; color: string };

type HeaderItem = Extract<TurnItem, { type: "header" }>;

const GUTTER = 20;
/** Quiet fold disclosure line typography. */
const FOLD_TEXT = 13;
const FOLD_LINE = 18;
/** Work phase & step text sizing. */
const WORK_TEXT = 14;
const WORK_LINE = 20;
/** The fold line's mark, sized to its label. */
const FOLD_MARK = 14;
/** A phase's icon, sized so its steps' rail runs under its centre. */
const PHASE_ICON = 15;
/** Where a rail's branch starts, landing on the centre of a row's first line. */
const BRANCH_TOP = 4 + WORK_LINE / 2 - 8;
/** Where the fold's rail runs: the centre of the mark on the fold line. */
const RAIL_X = GUTTER + FOLD_MARK / 2;
/** Where a row's content starts, level with the fold line's label. */
const CONTENT_X = GUTTER + FOLD_MARK + 6;
/** Wide / iPad viewport breakpoint matching WorkspaceLayout (260 + 480). */
const WIDE_VIEWPORT_BREAKPOINT = 740;
const MONO_FONT = Platform.OS === "ios" ? "Menlo" : "monospace";

const useSafeReducedMotion: () => boolean =
  typeof useReducedMotion === "function" ? useReducedMotion : () => false;

function countFoldToolCalls(entries: readonly FoldEntry[]): number {
  let total = 0;
  for (const entry of entries) {
    if (entry.type === "phase") {
      total += Math.max(1, entry.steps.length);
    }
  }
  return total;
}

/**
 * One turn, laid out in MonoCode Native's transcript grammar: prompt in an
 * obsidian content(0.10) bubble, quiet tool fold with opaque content(0.14)
 * tree rails, inline File Diff Cards, full-width Markdown replies, live
 * streaming `LiveSpeed` telemetry, and a tappable `✓ Worked for ...` receipt
 * footer opening TurnMetricsSheet.
 */
export const TranscriptTurn = memo(function TranscriptTurn({
  turn,
  agent,
  delegatedFrom,
  isFirstTurn = false,
  liveSpeed,
  onError,
}: {
  turn: Turn;
  agent?: TranscriptAgent;
  delegatedFrom?: DelegatedBriefContext;
  isFirstTurn?: boolean;
  /** Optional live streaming throughput telemetry for active turns. */
  liveSpeed?: LiveSpeedInfo | null;
  onError: (notice: SessionErrorNotice) => void;
}) {
  const styles = useStyles();
  const { width } = useWindowDimensions();
  const isWide = width >= WIDE_VIEWPORT_BREAKPOINT;
  const firstUserIndex =
    delegatedFrom && isFirstTurn
      ? turn.items.findIndex((entry) => entry.type === "user")
      : -1;
  const activeSpeedText =
    !turn.footer && liveSpeed && liveSpeed.state !== "finished"
      ? formatLiveSpeed(liveSpeed)
      : undefined;

  return (
    <View style={isWide ? styles.wideColumn : undefined}>
      {turn.stampAt != null ? <DaySeparator at={turn.stampAt} /> : null}
      {turn.items.map((item, index) => {
        const previous = turn.items[index - 1];
        switch (item.type) {
          case "user":
            if (delegatedFrom && index === firstUserIndex) {
              return (
                <DelegatedBriefCard
                  key={item.id}
                  text={item.text}
                  at={item.at}
                  context={delegatedFrom}
                />
              );
            }
            return <UserMessage key={item.id} item={item} mono={!!agent} />;
          case "header":
            return agent ? (
              <MonoHeader key={item.id} item={item} agent={agent} />
            ) : (
              <FoldLine key={item.id} item={item} />
            );
          case "work":
            return (
              <View key={item.id} style={styles.work}>
                <WorkPhases phases={item.phases} live={item.live} />
              </View>
            );
          case "text":
            return (
              <View
                key={item.id}
                style={[
                  styles.reply,
                  previous && previous.type !== "user" && previous.type !== "text"
                    ? styles.replyUnderLine
                    : null,
                ]}
              >
                <Reply text={item.text} streaming={!!item.streaming} />
              </View>
            );
          case "fileDiff":
            return (
              <View key={item.id} style={styles.fileDiffWrap}>
                <InlineFileDiffCard
                  file={item.file}
                  previewLines={item.previewLines}
                />
              </View>
            );
          case "sessions":
            return <LaunchedSessions key={item.id} sessions={item.sessions} />;
          case "choices":
            return <MonoChoices key={item.id} options={item.options} chosen={item.chosen} />;
          case "document":
            return <DocumentCard key={item.id} document={item} />;
          case "notice":
            return item.error ? (
              <ErrorNotice key={item.id} item={item} onPress={() => onError(item)} />
            ) : item.kind === "orchestration-update" ? (
              <OrchestrationUpdateNotice key={item.id} item={item} />
            ) : (
              <Text key={item.id} style={styles.notice}>
                {item.text}
              </Text>
            );
        }
      })}
      {activeSpeedText && liveSpeed ? (
        <LiveSpeedIndicator info={liveSpeed} label={activeSpeedText} />
      ) : null}
      {turn.footer ? <TurnFooter turn={turn} liveSpeed={liveSpeed} /> : null}
    </View>
  );
});

/**
 * Compact active-turn `LiveSpeed` badge: writing state uses content(0.75) with
 * a subtle pulsing cursor dot (static under reduced motion); paused state dims
 * to content(0.45).
 */
function LiveSpeedIndicator({
  info,
  label,
}: {
  info: LiveSpeedInfo;
  label: string;
}) {
  const styles = useStyles();
  const reducedMotion = useSafeReducedMotion();
  const writing = info.state === "writing";
  const hasReanimated =
    typeof useSharedValue === "function" &&
    typeof useAnimatedStyle === "function" &&
    typeof withRepeat === "function" &&
    typeof withTiming === "function";

  return (
    <View
      testID="live-speed-indicator"
      accessibilityLabel={`Streaming speed ${label}`}
      style={styles.liveSpeedRow}
    >
      {writing ? (
        hasReanimated && !reducedMotion ? (
          <PulsingDot />
        ) : (
          <View style={styles.liveSpeedDotStatic} />
        )
      ) : null}
      <Text
        style={[
          styles.liveSpeedText,
          writing ? styles.liveSpeedWriting : styles.liveSpeedPaused,
        ]}
      >
        {label}
      </Text>
    </View>
  );
}

function PulsingDot() {
  const styles = useStyles();
  const opacity = useSharedValue(0.35);

  useEffect(() => {
    opacity.set(
      withRepeat(
        withTiming(1, {
          duration: 700,
          easing: Easing?.inOut ? Easing.inOut(Easing.ease) : undefined,
        }),
        -1,
        true,
      ),
    );
    return () => {
      if (typeof cancelAnimation === "function") cancelAnimation(opacity);
    };
  }, [opacity]);

  const animatedStyle = useAnimatedStyle(() => ({
    opacity: opacity.get(),
  }));

  return <Animated.View style={[styles.liveSpeedDot, animatedStyle]} />;
}

function OrchestrationUpdateNotice({
  item,
}: {
  item: Extract<TurnItem, { type: "notice" }>;
}) {
  const colors = useColors();
  const styles = useStyles();
  const [open, setOpen] = useState(false);
  const expandable = !!item.detail?.trim();

  return (
    <View style={styles.orchNotice}>
      <Pressable
        disabled={!expandable}
        onPress={() => {
          void Haptics.selectionAsync();
          setOpen((was) => !was);
        }}
        accessibilityRole={expandable ? "button" : undefined}
        accessibilityState={expandable ? { expanded: open } : undefined}
        accessibilityLabel={`Update from agents: ${item.text}`}
        style={({ pressed }) => [styles.orchNoticeHeader, pressed && styles.pressed]}
      >
        <Icon name="share" size={15} color={colors.orchFg ?? colors.accent} />
        <View style={styles.orchNoticeText}>
          <Text style={styles.orchNoticeKicker}>Update from agents</Text>
          <Text style={styles.orchNoticeSummary} numberOfLines={open ? undefined : 2}>
            {item.text}
          </Text>
        </View>
        {expandable ? (
          <Icon
            name={open ? "chevronDown" : "chevronRight"}
            size={15}
            color={colors.faint}
          />
        ) : null}
      </Pressable>
      {expandable ? (
        <Collapsible open={open}>
          <View style={styles.orchNoticeBody}>
            <Text style={styles.orchNoticeDetail} selectable>
              {item.detail}
            </Text>
          </View>
        </Collapsible>
      ) : null}
    </View>
  );
}

function ErrorNotice({ item, onPress }: { item: SessionErrorNotice; onPress: () => void }) {
  const colors = useColors();
  const styles = useStyles();
  const { title, recovery } = sessionErrorContent(item.text);
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`${title}. View details`}
      style={({ pressed }) => [styles.errorNotice, pressed && styles.pressed]}
    >
      <Icon name={recovery ? "lock" : "chat"} size={18} color={colors.muted} />
      <View style={styles.errorNoticeText}>
        <Text style={styles.errorNoticeTitle}>{title}</Text>
        <Text style={styles.errorNoticeHint}>View details</Text>
      </View>
      <Icon name="chevronRight" size={16} color={colors.faint} />
    </Pressable>
  );
}

/**
 * MonoCode Native finished turn footer: `✓ Worked for 2m 39s · 84 tok/s`
 * tappable to open TurnMetricsSheet, paired with copy and completion clock.
 */
function TurnFooter({
  turn,
  liveSpeed,
}: {
  turn: Turn;
  liveSpeed?: LiveSpeedInfo | null;
}) {
  const colors = useColors();
  const styles = useStyles();
  const [showMetrics, setShowMetrics] = useState(false);
  // Mounted on first open and kept, so the sheet can animate closed.
  const [metricsOpened, setMetricsOpened] = useState(false);
  const settledRate =
    validTokenRate(turn.outputRate) ??
    validTokenRate(liveSpeed?.average) ??
    validTokenRate(liveSpeed?.rate);
  const settledRateText =
    settledRate != null
      ? formatLiveSpeed({
          rate: settledRate,
          average: settledRate,
          state: "finished",
        })
      : undefined;
  const workedLabel =
    turn.durationMs != null
      ? formatWorkingDuration(turn.durationMs, undefined, true)
      : null;
  const showMetricsButton = hasTurnMetrics(turn.metrics, settledRate);
  const openMetrics = () => {
    void Haptics.selectionAsync();
    setMetricsOpened(true);
    setShowMetrics(true);
  };
  const hasReceipt = !!workedLabel || !!settledRateText;

  return (
    <View style={styles.footer}>
      {metricsOpened && showMetricsButton ? (
        <TurnMetricsSheet
          isPresented={showMetrics}
          onDismiss={() => setShowMetrics(false)}
          metrics={turn.metrics}
          elapsedMs={turn.durationMs ?? null}
          outputRate={settledRate}
          completedAt={turn.completedAt}
        />
      ) : null}

      {hasReceipt ? (
        showMetricsButton ? (
          <Pressable
            onPress={openMetrics}
            accessibilityRole="button"
            accessibilityLabel="Turn metrics"
            hitSlop={6}
            style={({ pressed }) => [
              styles.receiptButton,
              (pressed || showMetrics) && styles.footerButtonActive,
            ]}
          >
            {workedLabel ? (
              <>
                <Icon
                  name="check"
                  size={13}
                  color={withAlpha(colors.content, 0.45)}
                />
                <Text style={styles.receiptLabel}>{workedLabel}</Text>
              </>
            ) : null}
            {workedLabel && settledRateText ? (
              <Text style={styles.receiptDot}>·</Text>
            ) : null}
            {settledRateText ? (
              <Text style={styles.receiptRate}>{settledRateText}</Text>
            ) : null}
          </Pressable>
        ) : (
          <View style={styles.receiptButton}>
            {workedLabel ? (
              <>
                <Icon
                  name="check"
                  size={13}
                  color={withAlpha(colors.content, 0.45)}
                />
                <Text style={styles.receiptLabel}>{workedLabel}</Text>
              </>
            ) : null}
            {workedLabel && settledRateText ? (
              <Text style={styles.receiptDot}>·</Text>
            ) : null}
            {settledRateText ? (
              <Text style={styles.receiptRate}>{settledRateText}</Text>
            ) : null}
          </View>
        )
      ) : null}

      <View style={styles.footerActions}>
        {turn.copyText ? <CopyButton text={turn.copyText} /> : null}
        {showMetricsButton && !hasReceipt ? (
          <Pressable
            onPress={openMetrics}
            accessibilityRole="button"
            accessibilityLabel="Turn metrics"
            hitSlop={6}
            style={({ pressed }) => [
              styles.footerButton,
              (pressed || showMetrics) && styles.footerButtonActive,
            ]}
          >
            <Icon name="metrics" size={16} color={withAlpha(colors.content, 0.4)} />
          </Pressable>
        ) : null}
      </View>

      {turn.completedAt != null ? (
        <>
          {hasReceipt || turn.copyText || showMetricsButton ? (
            <View style={styles.footerDot} />
          ) : null}
          <Text style={styles.footerTime}>{formatClockTime(turn.completedAt)}</Text>
        </>
      ) : null}
    </View>
  );
}

function CopyButton({ text }: { text: string }) {
  const colors = useColors();
  const styles = useStyles();
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <Pressable
      onPress={async () => {
        try {
          await Clipboard.setStringAsync(text);
        } catch {
          return;
        }
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        setCopied(true);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), 2000);
      }}
      accessibilityRole="button"
      accessibilityLabel={copied ? "Copied" : "Copy response"}
      hitSlop={6}
      style={({ pressed }) => [styles.footerButton, pressed && styles.footerButtonActive]}
    >
      <Icon name={copied ? "check" : "copy"} size={16} color={withAlpha(colors.content, 0.4)} />
    </Pressable>
  );
}

/**
 * True once the transcript has shown what was there when it opened. A reply
 * that mounts after that is new and fades in, as the desktop's revealOnMount.
 */
export const TranscriptOpened = createContext(false);

function Reply({ text, streaming }: { text: string; streaming: boolean }) {
  const opened = use(TranscriptOpened);
  const [animate] = useState(opened);
  return <Markdown text={text} streaming={streaming} animate={animate} />;
}

function DaySeparator({ at }: { at: number }) {
  const styles = useStyles();
  const [day, time] = dayStamp(at);
  return (
    <View style={styles.daySeparator} accessibilityLabel={`${day} ${time}`}>
      <View style={styles.dayPill}>
        <Text style={styles.dayText}>
          <Text style={styles.dayName}>{day}</Text> {time}
        </Text>
      </View>
    </View>
  );
}

function UserMessage({
  item,
  mono,
}: {
  item: Extract<TurnItem, { type: "user" }>;
  mono: boolean;
}) {
  const styles = useStyles();
  const [singleLine, setSingleLine] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const [expanded, setExpanded] = useState(false);

  // In a Mono's chat a few emoji stand alone, like a reaction: no bubble.
  if (mono && item.emojiOnly) {
    return (
      <View style={[styles.userRow, item.compact && styles.userRowCompact]}>
        <View>
          <Text style={styles.emoji}>{item.text.trim()}</Text>
          {item.reaction ? <Reaction emoji={item.reaction} /> : null}
        </View>
      </View>
    );
  }

  return (
    <View style={[styles.userRow, item.compact && styles.userRowCompact]}>
      <View
        style={[
          styles.bubble,
          singleLine ? styles.bubbleRound : styles.bubbleSquare,
        ]}
      >
        {item.attachments ? (
          <Text style={styles.attachments}>
            {item.attachments === 1 ? "1 attachment" : `${item.attachments} attachments`}
          </Text>
        ) : null}
        {item.text ? (
          <Text
            style={styles.userText}
            selectable
            numberOfLines={expanded ? undefined : 4}
            onTextLayout={(event) => {
              const lines = event.nativeEvent.lines.length;
              setSingleLine(lines === 1 && !item.attachments);
              if (!expanded) setOverflows(lines >= 4 && isClamped(event.nativeEvent.lines, item.text));
            }}
          >
            {item.text}
          </Text>
        ) : null}
        {overflows ? (
          <Pressable onPress={() => setExpanded((value) => !value)} hitSlop={8}>
            <Text style={styles.showMore}>{expanded ? "Show less" : "Show more"}</Text>
          </Pressable>
        ) : null}
        {item.reaction ? <Reaction emoji={item.reaction} /> : null}
      </View>
      {!item.compact && item.at != null ? (
        <Text style={styles.userTime}>{formatClockTime(item.at)}</Text>
      ) : null}
    </View>
  );
}

/** Whether a 4-line clamp cut the message short. */
function isClamped(lines: { text: string }[], text: string) {
  return lines.map((line) => line.text).join("").length < text.replace(/\n/g, "").length;
}

/** A Mono's emoji answer, on the corner of the message it answers. */
function Reaction({ emoji }: { emoji: string }) {
  const styles = useStyles();
  return (
    <View style={styles.reaction} accessibilityLabel={`Reacted ${emoji}`}>
      <Text style={styles.reactionText}>{emoji}</Text>
    </View>
  );
}

/**
 * Quiet MonoCode Native tool fold: single muted 13pt disclosure line
 * (`⌄ +N previous tool calls` or live working label), expanding structured
 * research / edit / run phases connected by opaque content(0.14) tree rails.
 */
function FoldLine({ item }: { item: HeaderItem }) {
  const colors = useColors();
  const styles = useStyles();
  const [open, setOpen] = useState(false);
  const elapsed = useElapsed(item.live ? item.startedAt : undefined);
  const toolCalls = countFoldToolCalls(item.entries);
  const label =
    item.label ??
    (item.live
      ? (item.waiting ?? formatWorkingDuration(elapsed, item.model))
      : toolCalls > 0
        ? `+${toolCalls} previous tool ${toolCalls === 1 ? "call" : "calls"}`
        : formatWorkingDuration(item.durationMs ?? null, item.model, true));
  const expandable = item.entries.length > 0;
  const shown = open && expandable;
  const mark = shown ? (
    <Icon name="chevronDown" size={FOLD_MARK} color={withAlpha(colors.content, 0.45)} />
  ) : expandable && !item.live ? (
    <Icon name="chevronRight" size={FOLD_MARK} color={withAlpha(colors.content, 0.45)} />
  ) : item.harness ? (
    <ProviderLogo harness={item.harness} size={FOLD_MARK} color={withAlpha(colors.content, 0.45)} />
  ) : null;

  return (
    <View>
      <Pressable
        disabled={!expandable}
        onPress={() => {
          void Haptics.selectionAsync();
          setOpen((value) => !value);
        }}
        accessibilityRole={expandable ? "button" : undefined}
        accessibilityState={expandable ? { expanded: shown } : undefined}
        accessibilityLabel={expandable ? (shown ? "Hide the work" : "Show the work") : label}
        style={styles.foldLine}
      >
        {mark}
        {item.live ? (
          <Shimmer style={styles.foldLabel} duration={2.8}>
            {label}
          </Shimmer>
        ) : (
          <Text style={styles.foldLabel} numberOfLines={1}>
            {label}
          </Text>
        )}
        {/* Out of the chevron, down to the first thing the fold holds. */}
        {shown ? <View style={styles.drop} /> : null}
      </Pressable>
      <Collapsible open={shown}>
        <View style={styles.foldBody}>
          {item.entries.map((entry, index) => (
            <View key={entry.id} style={styles.railRow}>
              <View
                style={[styles.spine, index === item.entries.length - 1 && styles.spineTail]}
              />
              <View style={styles.branch} />
              {entry.type === "prose" ? (
                <View style={styles.foldProse}>
                  <Markdown text={entry.text} muted />
                </View>
              ) : (
                <Phase phase={entry} active={false} />
              )}
            </View>
          ))}
        </View>
      </Collapsible>
    </View>
  );
}

/** A Mono signs its turns with its mascot and name; live, its status runs beside. */
function MonoHeader({ item, agent }: { item: HeaderItem; agent: TranscriptAgent }) {
  const styles = useStyles();
  const signature = (name: string) => (
    <View style={styles.signature}>
      <PixelMascot name={agent.mascot} color={agent.color} size={14} />
      <Text style={styles.signatureName} numberOfLines={1}>
        {name}
      </Text>
    </View>
  );
  if (!item.live) return <View style={styles.monoHeader}>{signature(item.label ?? agent.name)}</View>;
  return (
    <View style={styles.monoHeader}>
      <View style={styles.signatureLive}>{signature(agent.name)}</View>
      <Text style={styles.dot}>·</Text>
      <Shimmer style={styles.monoStatus}>{item.label ?? "Thinking…"}</Shimmer>
    </View>
  );
}

/**
 * The turn's work as phases, each the agent's own line or what its calls add
 * up to, under the icon for what it did most. Live, the phase in progress
 * stays open on its latest steps; tapping any phase lists them.
 */
function WorkPhases({ phases, live }: { phases: WorkPhase[]; live: boolean }) {
  const styles = useStyles();
  return (
    <View style={styles.phases}>
      {phases.map((phase, index) => (
        <Phase key={phase.id} phase={phase} active={live && index === phases.length - 1} />
      ))}
    </View>
  );
}

const KIND_ICONS: Partial<Record<WorkKind, IconName>> = {
  edit: "edit",
  research: "search",
  run: "terminal",
  agent: "robot",
  other: "wrench",
  note: "minus",
};

function Phase({ phase, active }: { phase: WorkPhase; active: boolean }) {
  const colors = useColors();
  const styles = useStyles();
  const [collapsed] = useCollapsedToolCalls();
  const [override, setOverride] = useState<boolean | null>(null);
  const expandable = phase.steps.length > 0;
  const open = expandable && (override ?? (active && !collapsed));
  const icon = KIND_ICONS[phase.kind];
  const steps = active && override === null ? phase.steps.slice(-4) : phase.steps;
  return (
    <View>
      <Pressable
        onPress={() => {
          void Haptics.selectionAsync();
          setOverride(!open);
        }}
        disabled={!expandable}
        accessibilityRole={expandable ? "button" : undefined}
        accessibilityState={expandable ? { expanded: open } : undefined}
        style={styles.phaseRow}
      >
        {icon ? <Icon name={icon} size={PHASE_ICON} color={withAlpha(colors.content, 0.45)} /> : null}
        {active ? (
          <Shimmer style={styles.phaseTitle}>{phase.title}</Shimmer>
        ) : (
          <Text style={styles.phaseTitle} numberOfLines={1}>
            {phase.title}
          </Text>
        )}
      </Pressable>
      <Collapsible open={open}>
        <View style={styles.steps}>
          {steps.map((step, index) => (
            // Each step branches off the phase's rail, as on desktop.
            <View key={step.id} style={styles.stepRow}>
              <View
                style={[styles.stepSpine, index === steps.length - 1 && styles.stepSpineTail]}
              />
              <View style={styles.stepBranch} />
              <Text style={[styles.step, step.failed && styles.stepFailed]} numberOfLines={2}>
                {step.label}
              </Text>
            </View>
          ))}
        </View>
      </Collapsible>
    </View>
  );
}

/** Milliseconds since `startedAt`, ticking each second; null without a start. */
function useElapsed(startedAt: number | undefined) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt == null) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt]);
  return startedAt == null ? null : Math.max(0, now - startedAt);
}

const useStyles = themedStyles((colors) => ({
  wideColumn: {
    maxWidth: 720,
    alignSelf: "center",
    width: "100%",
  },
  daySeparator: {
    alignItems: "center",
    paddingTop: 24,
    paddingBottom: 12,
  },
  dayPill: {
    borderRadius: 999,
    backgroundColor: withAlpha(colors.content, 0.07),
    paddingHorizontal: 12,
    paddingVertical: 4,
  },
  dayText: {
    color: withAlpha(colors.content, 0.45),
    fontSize: 12,
    lineHeight: 16,
  },
  dayName: {
    color: withAlpha(colors.content, 0.75),
    fontWeight: "600",
  },
  userRow: {
    alignItems: "flex-end",
    paddingLeft: 56,
    paddingRight: GUTTER,
    paddingTop: 6,
    paddingBottom: 16,
  },
  userRowCompact: {
    paddingTop: 4,
    paddingBottom: 0,
  },
  bubble: {
    maxWidth: "100%",
    paddingHorizontal: 14,
    paddingVertical: 9,
    backgroundColor: colors.bubble,
    borderCurve: "continuous",
  },
  bubbleRound: {
    borderRadius: 21,
  },
  bubbleSquare: {
    borderRadius: 14,
  },
  userText: {
    color: colors.content,
    fontSize: 16,
    lineHeight: 23,
  },
  attachments: {
    color: colors.muted,
    fontSize: 13,
    marginBottom: 4,
  },
  showMore: {
    marginTop: 4,
    color: withAlpha(colors.content, 0.6),
    fontSize: 13,
  },
  userTime: {
    marginTop: 4,
    paddingHorizontal: 12,
    color: withAlpha(colors.content, 0.4),
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  emoji: {
    fontSize: 56,
    lineHeight: 64,
  },
  reaction: {
    position: "absolute",
    top: -10,
    left: -10,
    height: 22,
    paddingHorizontal: 7,
    borderRadius: 8,
    borderCurve: "continuous",
    justifyContent: "center",
    backgroundColor: colors.surfaceRaised,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.stroke,
  },
  reactionText: {
    fontSize: 11,
    lineHeight: 14,
  },
  foldLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: GUTTER,
    paddingVertical: 4,
  },
  foldLabel: {
    flexShrink: 1,
    color: withAlpha(colors.content, 0.5),
    fontSize: FOLD_TEXT,
    lineHeight: FOLD_LINE,
    fontWeight: "500",
  },
  drop: {
    position: "absolute",
    left: RAIL_X,
    top: 4 + (FOLD_LINE + FOLD_MARK) / 2,
    bottom: 0,
    width: 1,
    backgroundColor: colors.rail,
  },
  foldBody: {
    paddingBottom: 4,
  },
  railRow: {
    paddingLeft: CONTENT_X,
    paddingRight: GUTTER,
    paddingBottom: 4,
  },
  spine: {
    position: "absolute",
    left: RAIL_X,
    top: 0,
    bottom: 0,
    width: 1,
    backgroundColor: colors.rail,
  },
  spineTail: {
    bottom: undefined,
    height: BRANCH_TOP + 1,
  },
  branch: {
    position: "absolute",
    left: RAIL_X,
    top: BRANCH_TOP,
    width: 8,
    height: 8,
    borderLeftWidth: 1,
    borderBottomWidth: 1,
    borderColor: colors.rail,
    borderBottomLeftRadius: 8,
  },
  foldProse: {
    paddingVertical: 4,
  },
  pressed: {
    opacity: 0.6,
  },
  monoHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: GUTTER,
    paddingVertical: 4,
  },
  signature: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    alignSelf: "flex-start",
    maxWidth: "100%",
    borderRadius: 999,
    backgroundColor: withAlpha(colors.content, 0.07),
    paddingVertical: 2,
    paddingLeft: 8,
    paddingRight: 12,
  },
  signatureLive: {
    flexShrink: 0,
    maxWidth: "45%",
  },
  signatureName: {
    flexShrink: 1,
    color: withAlpha(colors.content, 0.8),
    fontSize: 14,
    lineHeight: 20,
    fontWeight: "500",
  },
  dot: {
    color: withAlpha(colors.content, 0.25),
    fontSize: 14,
  },
  monoStatus: {
    flex: 1,
    color: withAlpha(colors.content, 0.5),
    fontSize: 14,
    lineHeight: 20,
  },
  work: {
    paddingHorizontal: GUTTER,
  },
  phases: {
    gap: 2,
    paddingVertical: 2,
  },
  phaseRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 4,
  },
  phaseTitle: {
    flexShrink: 1,
    color: withAlpha(colors.content, 0.5),
    fontSize: WORK_TEXT,
    lineHeight: WORK_LINE,
  },
  steps: {
    marginBottom: 4,
  },
  // The desktop's .zen-phase-step: the rail under the phase icon's centre, and
  // a quarter-circle branch into each step's first line.
  stepRow: {
    paddingLeft: PHASE_ICON + 6,
    paddingVertical: 4,
  },
  stepSpine: {
    position: "absolute",
    left: PHASE_ICON / 2 - 1,
    top: 0,
    bottom: 0,
    width: 1,
    backgroundColor: colors.rail,
  },
  stepSpineTail: {
    bottom: undefined,
    height: BRANCH_TOP + 1,
  },
  stepBranch: {
    position: "absolute",
    left: PHASE_ICON / 2 - 1,
    top: BRANCH_TOP,
    width: 8,
    height: 8,
    borderLeftWidth: 1,
    borderBottomWidth: 1,
    borderColor: colors.rail,
    borderBottomLeftRadius: 8,
  },
  step: {
    color: withAlpha(colors.content, 0.45),
    fontSize: WORK_TEXT,
    lineHeight: WORK_LINE,
  },
  stepFailed: {
    color: withAlpha(colors.deletions, 0.8),
  },
  reply: {
    paddingHorizontal: GUTTER,
    paddingTop: 12,
    paddingBottom: 4,
  },
  replyUnderLine: {
    paddingTop: 4,
  },
  fileDiffWrap: {
    paddingHorizontal: GUTTER,
    paddingVertical: 6,
  },
  notice: {
    paddingHorizontal: GUTTER,
    paddingVertical: 8,
    color: withAlpha(colors.content, 0.5),
    fontSize: 14,
    lineHeight: 20,
  },
  orchNotice: {
    marginHorizontal: GUTTER,
    marginVertical: 8,
    borderRadius: 14,
    borderCurve: "continuous",
    backgroundColor: colors.inkFill03 ?? withAlpha(colors.content, 0.03),
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.stroke,
    overflow: "hidden",
  },
  orchNoticeHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 11,
  },
  orchNoticeText: {
    flex: 1,
    gap: 2,
  },
  orchNoticeKicker: {
    color: colors.muted,
    fontSize: 12,
    fontWeight: "600",
    lineHeight: 16,
  },
  orchNoticeSummary: {
    color: colors.content,
    fontSize: 14,
    lineHeight: 19,
  },
  orchNoticeBody: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.hairline ?? colors.stroke,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  orchNoticeDetail: {
    color: colors.muted,
    fontSize: 13.5,
    lineHeight: 19,
  },
  errorNotice: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    marginHorizontal: GUTTER,
    marginVertical: 8,
    padding: 14,
    minHeight: 64,
    borderRadius: 16,
    borderCurve: "continuous",
    backgroundColor: colors.inkFill04 ?? withAlpha(colors.content, 0.04),
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.stroke,
  },
  errorNoticeText: {
    flex: 1,
    gap: 2,
  },
  errorNoticeTitle: {
    color: colors.muted,
    fontSize: 14,
    fontWeight: "500",
    lineHeight: 20,
  },
  errorNoticeHint: {
    color: colors.faint,
    fontSize: 12,
    lineHeight: 17,
  },
  liveSpeedRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: GUTTER,
    paddingTop: 4,
    paddingBottom: 8,
  },
  liveSpeedDot: {
    width: 5,
    height: 5,
    borderRadius: 2.5,
    backgroundColor: withAlpha(colors.content, 0.75),
  },
  liveSpeedDotStatic: {
    width: 5,
    height: 5,
    borderRadius: 2.5,
    backgroundColor: withAlpha(colors.content, 0.75),
  },
  liveSpeedText: {
    fontFamily: MONO_FONT,
    fontSize: 12,
    lineHeight: 16,
    fontVariant: ["tabular-nums"],
  },
  liveSpeedWriting: {
    color: withAlpha(colors.content, 0.75),
  },
  liveSpeedPaused: {
    color: withAlpha(colors.content, 0.45),
  },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    paddingLeft: GUTTER - 4,
    paddingRight: GUTTER,
    paddingTop: 4,
    paddingBottom: 12,
  },
  receiptButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 4,
    paddingVertical: 3,
    borderRadius: 6,
  },
  receiptLabel: {
    color: withAlpha(colors.content, 0.5),
    fontSize: 13,
    fontWeight: "500",
    lineHeight: 18,
    fontVariant: ["tabular-nums"],
  },
  receiptDot: {
    color: withAlpha(colors.content, 0.3),
    fontSize: 12,
  },
  receiptRate: {
    color: withAlpha(colors.content, 0.45),
    fontFamily: MONO_FONT,
    fontSize: 12,
    lineHeight: 16,
    fontVariant: ["tabular-nums"],
  },
  footerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  footerButton: {
    padding: 4,
    borderRadius: 6,
  },
  footerButtonActive: {
    backgroundColor: withAlpha(colors.content, 0.08),
  },
  footerDot: {
    width: 3,
    height: 3,
    borderRadius: 2,
    backgroundColor: withAlpha(colors.content, 0.25),
  },
  footerTime: {
    color: withAlpha(colors.content, 0.35),
    fontSize: 13,
    fontVariant: ["tabular-nums"],
  },
}));
