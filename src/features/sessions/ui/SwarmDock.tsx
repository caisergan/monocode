import { useEffect, useRef, useState } from "react";
import {
  Check,
  CircleAlert,
  MessageMultiple,
  Square,
} from "../../../shared/ui/icons";
import { Popover } from "../../../shared/ui/Popover";
import { contextRatio, formatTokens } from "../model/contextUsage";
import { formatLiveElapsed } from "../model/liveAgents";
import {
  isSwarmActive,
  memberToSubagentState,
  swarmProgress,
  swarmTokenTotals,
  visibleSwarmMembers,
  type OpenSwarmSheet,
  type SwarmMember,
  type SwarmState,
} from "../model/swarm";
import { SubagentFace, useSecondClock } from "./SubagentDock";

/** Same 3-chip budget as SubagentDock so elapsed clocks never wrap or crowd totals. */
const CHIP_LIMIT = 3;
/** Hover delay matching SubagentDock's peek popover. */
const PEEK_DELAY_MS = 280;

/**
 * Dedicated Swarm Mode ledge docked directly on top of the composer, matching
 * SubagentDock's exact geometry (`h-8`, `rounded-t-[10px]`, `border-b-0`) while
 * surfacing swarm crew state, task progress, and shared-board activity.
 */
export function SwarmDock({
  swarm,
  live,
  openState,
  onToggleBoard,
  onInspectMember,
  onStopSwarm,
}: {
  swarm: SwarmState;
  live: boolean;
  openState: OpenSwarmSheet | null;
  onToggleBoard: () => void;
  onInspectMember: (memberName: string) => void;
  onStopSwarm?: (anchor: HTMLElement | null) => void;
}) {
  const working = swarm.members.filter((m) => m.state === "working").length;
  const activeSwarm = isSwarmActive(swarm) || (live && swarm.status === "stalled");
  const now = useSecondClock(working > 0);
  const selectedMember =
    openState?.tab === "member" ? openState.member : undefined;
  const { visible, hidden } = visibleSwarmMembers(
    swarm.members,
    CHIP_LIMIT,
    selectedMember,
  );
  const progress = swarmProgress(swarm);
  const totals = swarmTokenTotals(swarm);
  const attached = openState != null;
  const [seenState, setSeenState] = useState<{ swarmId: string; posts: number }>(() => ({
    swarmId: swarm.id,
    posts: Math.max(0, swarm.posts.length - (swarm.unreadPosts ?? 0)),
  }));
  useEffect(() => {
    setSeenState((prev) => {
      if (prev.swarmId !== swarm.id) {
        return {
          swarmId: swarm.id,
          posts: attached
            ? swarm.posts.length
            : Math.max(0, swarm.posts.length - (swarm.unreadPosts ?? 0)),
        };
      }
      if (attached && prev.posts !== swarm.posts.length) {
        return { swarmId: swarm.id, posts: swarm.posts.length };
      }
      return prev;
    });
  }, [attached, swarm.id, swarm.posts.length, swarm.unreadPosts]);
  const unread =
    !attached &&
    (seenState.swarmId === swarm.id
      ? swarm.posts.length > seenState.posts
      : (swarm.unreadPosts ?? 0) > 0);

  const statusLabel =
    swarm.status === "stopped"
      ? "Swarm stopped"
      : working > 0
        ? `${working} swarming`
        : swarm.status === "stalled"
          ? "Swarm stalled"
          : "Swarm settled";

  return (
    <div
      className="subagent-dock px-2 text-content/55"
      data-open="true"
      data-attached={attached}
      data-subagent-dock
      data-swarm-dock
    >
      <div>
        <section
          aria-label={`Swarm: ${swarm.title}`}
          className="@container relative z-0 flex h-8 min-w-0 items-center gap-1 rounded-t-[10px] border border-b-0 border-content/10 bg-content/5 pr-1.5 pl-2 text-[12px]"
        >
          <span className="sr-only" aria-live="polite">
            {swarm.title}: {statusLabel}, {progress.done} of {progress.total}{" "}
            tasks done, {swarm.posts.length} posts
          </span>

          {/* Swarm toggle trigger */}
          <button
            type="button"
            title="Toggle Swarm board (⌥S)"
            aria-pressed={attached}
            onClick={onToggleBoard}
            className={`flex h-6 shrink-0 items-center gap-1.5 rounded-md px-1.5 transition-colors hover:bg-content/10 hover:text-content ${
              attached ? "bg-content/10 text-content" : "text-content/85"
            }`}
          >
            <span
              aria-hidden
              className={`size-1.5 shrink-0 rounded-full transition-colors duration-300 ${
                swarm.status === "stopped"
                  ? "bg-red-400/80"
                  : working > 0
                    ? "bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.8)] motion-safe:animate-pulse"
                    : swarm.status === "stalled"
                      ? "bg-red-400"
                      : "bg-emerald-400/80"
              }`}
            />
            <span className="hidden shrink-0 font-medium @[44rem]:inline">
              {statusLabel}
            </span>
          </button>

          {/* Prioritized crew chips */}
          <div className="flex min-w-0 flex-1 items-center gap-0.5">
            {visible.map((member) => (
              <SwarmMemberChip
                key={member.name}
                member={member}
                lastPost={findLastPost(swarm, member.name)}
                now={now}
                selected={selectedMember === member.name}
                suppressPeek={attached}
                onOpen={() => onInspectMember(member.name)}
              />
            ))}
            {hidden.length > 0 ? (
              <button
                type="button"
                title={hidden.map((m) => `@${m.name} (${m.state})`).join("\n")}
                aria-label={`${hidden.length} more swarm members`}
                onClick={onToggleBoard}
                className="subagent-chip flex h-6 shrink-0 items-center rounded-md px-1.5 tabular-nums transition-colors hover:bg-content/10 hover:text-content"
              >
                +{hidden.length}
              </button>
            ) : null}
          </div>

          {totals ? <SwarmDockTokens totals={totals} swarm={swarm} /> : null}

          {activeSwarm && onStopSwarm ? (
            <button
              type="button"
              data-swarm-stop-trigger
              title="Stop entire swarm and main agent"
              aria-label="Stop entire swarm and main agent"
              onClick={(event) => onStopSwarm(event.currentTarget)}
              className="flex h-6 shrink-0 items-center gap-1 rounded-md border border-red-400/25 bg-red-500/10 px-1.5 text-[11px] font-medium text-red-600 transition-colors hover:border-red-400/45 hover:bg-red-500/18 dark:text-red-300"
            >
              <Square className="size-2.5 fill-current" strokeWidth={0} />
              <span className="hidden @[40rem]:inline">Stop</span>
            </button>
          ) : null}

          {/* Dedicated Board progress & posts pill */}
          <button
            type="button"
            title="Open Swarm board (⌥S)"
            aria-expanded={attached}
            onClick={onToggleBoard}
            className={`ml-0.5 flex h-6 shrink-0 items-center gap-1.5 rounded-md border px-2 text-[11px] tabular-nums transition-colors ${
              attached
                ? "border-amber-400/35 bg-amber-400/12 text-amber-700 dark:text-amber-200/95"
                : "border-content/10 bg-content/4 text-content/70 hover:border-amber-400/30 hover:bg-amber-400/10 hover:text-amber-700 dark:hover:text-amber-200/95"
            }`}
          >
            <MessageMultiple className="size-3 shrink-0" strokeWidth={1.75} />
            <span>
              {progress.done}/{progress.total}
            </span>
            <span className="text-content/30">·</span>
            <span>{swarm.posts.length} posts</span>
            {unread ? (
              <span
                aria-label="New board posts"
                className="size-1.5 shrink-0 rounded-full bg-amber-400"
              />
            ) : null}
          </button>
        </section>
      </div>
    </div>
  );
}

function SwarmMemberChip({
  member,
  lastPost,
  now,
  selected,
  suppressPeek,
  onOpen,
}: {
  member: SwarmMember;
  lastPost?: { seq: number; body: string };
  now: number;
  selected: boolean;
  suppressPeek: boolean;
  onOpen: () => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const [peek, setPeek] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const subState = memberToSubagentState(member.state);
  const elapsed =
    member.state === "working"
      ? Math.max(0, now - member.startedAt)
      : undefined;

  return (
    <>
      <button
        ref={ref}
        type="button"
        aria-label={`@${member.name}, ${member.state}. Open in Swarm sheet`}
        aria-pressed={selected}
        onClick={() => {
          setPeek(false);
          onOpen();
        }}
        onMouseEnter={() => {
          if (suppressPeek) return;
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setPeek(true), PEEK_DELAY_MS);
        }}
        onMouseLeave={() => {
          window.clearTimeout(timer.current);
          setPeek(false);
        }}
        className={`subagent-chip group flex h-6 shrink-0 items-center gap-1.5 rounded-md px-1.5 transition-colors duration-200 hover:bg-content/10 hover:text-content ${
          selected ? "bg-content/10 text-content" : ""
        }`}
      >
        <SubagentFace name={member.name} state={subState} />
        <span
          className={`max-w-[7.5rem] truncate transition-colors duration-200 ${
            member.state === "working"
              ? "text-content/85"
              : member.state === "retired"
                ? "text-content/40 group-hover:text-content/75"
                : "text-content/60 group-hover:text-content/85"
          }`}
        >
          {member.name}
        </span>
        {member.state === "working" && elapsed != null ? (
          <span className="shrink-0 whitespace-nowrap text-[11px] tabular-nums text-amber-700/80 dark:text-amber-300/80">
            {formatLiveElapsed(0, elapsed)}
          </span>
        ) : member.state === "retired" ? (
          <Check
            aria-hidden
            className="subagent-mark size-3 shrink-0 text-content/35"
            strokeWidth={2}
          />
        ) : member.state === "stopped" ? (
          <CircleAlert
            aria-hidden
            className="subagent-mark size-3 shrink-0 text-red-400"
            strokeWidth={2}
          />
        ) : (
          <span
            aria-hidden
            className="size-1.5 shrink-0 rounded-full border border-content/35"
          />
        )}
      </button>
      {peek && !suppressPeek ? (
        <SwarmMemberPeek anchor={ref} member={member} lastPost={lastPost} />
      ) : null}
    </>
  );
}

function SwarmMemberPeek({
  anchor,
  member,
  lastPost,
}: {
  anchor: React.RefObject<HTMLButtonElement | null>;
  member: SwarmMember;
  lastPost?: { seq: number; body: string };
}) {
  const usage = member.usage ?? member.runBlock.agentRun?.usage;
  const ratio = usage?.contextUsed
    ? contextRatio({ used: usage.contextUsed, window: usage.contextWindow })
    : null;
  const meta = [
    member.model,
    member.workspace !== "inherit" ? `worktree:${member.workspace}` : undefined,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <Popover
      anchor={anchor}
      side="top"
      align="start"
      className="pointer-events-none w-max max-w-[22rem] px-2.5 py-2"
    >
      <div className="flex items-center justify-between gap-3">
        <span className="truncate text-[12px] font-medium leading-4 text-content">
          @{member.name}
        </span>
        <span
          className={`shrink-0 font-mono text-[10.5px] leading-4 ${
            member.state === "working"
              ? "text-amber-600 dark:text-amber-300"
              : "text-content/45"
          }`}
        >
          {member.state}
        </span>
      </div>
      {meta ? (
        <div className="truncate text-[11px] leading-4 text-content/50">
          {meta}
        </div>
      ) : null}
      {member.now ? (
        <div className="mt-1.5 truncate text-[11px] leading-4 text-content/75">
          <span className="text-content/40">Now </span>
          {member.now}
        </div>
      ) : null}
      {lastPost ? (
        <div className="mt-1 truncate text-[11px] leading-4 text-content/55">
          <span className="font-mono text-content/40">#{lastPost.seq} </span>
          {lastPost.body}
        </div>
      ) : null}
      {usage ? (
        <div className="mt-1.5 flex items-center gap-2 text-[11px] leading-4 tabular-nums text-content/50">
          <span>↑{formatTokens(usage.uncached)}</span>
          <span>↓{formatTokens(usage.output)}</span>
          {usage.contextUsed ? (
            <span>
              {ratio != null
                ? `${Math.round(ratio * 100)}% context`
                : `${formatTokens(usage.contextUsed)} in context`}
            </span>
          ) : null}
        </div>
      ) : null}
    </Popover>
  );
}

function SwarmDockTokens({
  totals,
  swarm,
}: {
  totals: { uncached: number; cacheRead: number; output: number };
  swarm: SwarmState;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const [hovered, setHovered] = useState(false);
  const detail = [
    `${formatTokens(totals.uncached)} uncached`,
    `${formatTokens(totals.cacheRead)} cached`,
    `${formatTokens(totals.output)} output`,
  ].join(" · ");

  return (
    <span
      ref={ref}
      role="img"
      aria-label={`Swarm tokens: ${detail}`}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      className="ml-1 hidden shrink-0 items-center gap-1.5 text-[11px] leading-4 tabular-nums text-content/45 @[36rem]:flex"
    >
      <span>↑{formatTokens(totals.uncached)}</span>
      <span>↓{formatTokens(totals.output)}</span>
      {hovered ? (
        <Popover
          anchor={ref}
          side="top"
          align="end"
          className="pointer-events-none w-max max-w-[20rem] px-2.5 py-2"
        >
          <div className="text-[12px] font-medium leading-4 text-content">
            Swarm token spend
          </div>
          <div className="text-[11px] leading-4 text-content/50">{detail}</div>
          <div className="mt-1.5 flex flex-col gap-0.5 border-t border-content/8 pt-1.5 text-[11px] tabular-nums">
            {swarm.members.map((m) => {
              const u = m.usage ?? m.runBlock.agentRun?.usage;
              if (!u) return null;
              return (
                <div
                  key={m.name}
                  className="flex items-center justify-between gap-4 text-content/65"
                >
                  <span>@{m.name}</span>
                  <span className="text-content/45">
                    ↑{formatTokens(u.uncached)} · ↓{formatTokens(u.output)}
                  </span>
                </div>
              );
            })}
          </div>
        </Popover>
      ) : null}
    </span>
  );
}

function findLastPost(
  swarm: SwarmState,
  memberName: string,
): { seq: number; body: string } | undefined {
  for (let i = swarm.posts.length - 1; i >= 0; i--) {
    const p = swarm.posts[i];
    if (p.author === memberName) return { seq: p.seq, body: p.body };
  }
  return undefined;
}
