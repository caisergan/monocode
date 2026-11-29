import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { GlassBackdrop } from "../../../app/shell/GlassBackdrop";
import { Popover, type PopoverAnchor } from "../../../shared/ui/Popover";
import {
  ArrowDownCircle,
  ExternalLink,
  Maximize2,
  Square,
  Star,
  X,
} from "../../../shared/ui/icons";
import { contextRatio, formatTokens } from "../model/contextUsage";
import { formatLiveElapsed } from "../model/liveAgents";
import {
  isSwarmActive,
  memberToSubagentState,
  swarmMentionCount,
  swarmProgress,
  swarmTokenTotals,
  type OpenSwarmSheet,
  type SwarmMember,
  type SwarmPost,
  type SwarmSheetTab,
  type SwarmState,
} from "../model/swarm";
import { AgentMarkdown } from "./AgentMarkdown";
import { SubagentTrail } from "./AgentTranscript";
import { MeterRing } from "./ContextMeter";
import { SubagentFace, useSecondClock } from "./SubagentDock";

const OPEN_MOTION = {
  duration: 320,
  easing: "cubic-bezier(0.22, 1, 0.36, 1)",
};
const CLOSE_MOTION = {
  duration: 200,
  easing: "cubic-bezier(0.4, 0, 0.2, 1)",
  fill: "forwards" as const,
};
const FOLDED = "inset(100% 0px 0px 0px round 10px 10px 0px 0px)";
const UNFOLDED = "inset(0px 0px 0px 0px round 10px 10px 0px 0px)";

function reducedMotion() {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Dedicated Swarm Mode control plane rising directly out of `SwarmDock`.
 * Uses the exact same popover-sheet surface (`GlassBackdrop`, `.subagent-sheet`,
 * WAAPI fold motion, `border-content/8` hairline rhythm, `AgentMarkdown`,
 * `SubagentTrail`, `MeterRing`, `SubagentFace`) while giving Swarm its own
 * Board, Peer Topology, and Member inspection views.
 */
export function SwarmSheet({
  swarm,
  live,
  openState,
  cwd,
  visible = true,
  onChangeState,
  onClose,
  onStopSwarm,
  onSteerMember,
  onOpenFile,
  onOpenDiff,
}: {
  swarm: SwarmState;
  live: boolean;
  openState: OpenSwarmSheet | null;
  cwd?: string;
  visible?: boolean;
  onChangeState: (tab: SwarmSheetTab, member?: string) => void;
  onClose: () => void;
  onStopSwarm?: (anchor: HTMLElement | null) => void;
  onSteerMember: (memberName: string) => void;
  onOpenFile?: (path: string) => void;
  onOpenDiff?: (path: string) => void;
}) {
  const open = openState != null;
  const [shown, setShown] = useState<OpenSwarmSheet | null>(openState);
  const [follow, setFollow] = useState(true);
  const [expanded, setExpanded] = useState(false);
  const [filterMember, setFilterMember] = useState<string | null>(null);
  const [filterWorkstream, setFilterWorkstream] = useState<string | null>(null);
  const [selectedSeq, setSelectedSeq] = useState<number>(
    () => swarm.posts[swarm.posts.length - 1]?.seq ?? 1,
  );

  const overlayRef = useRef<HTMLDivElement>(null);
  const glassRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const motionRef = useRef<Animation[] | null>(null);

  if (openState && openState !== shown) setShown(openState);

  // Auto-follow newest board post when Follow is active.
  const newestSeq = swarm.posts[swarm.posts.length - 1]?.seq;
  useEffect(() => {
    if (follow && newestSeq != null) {
      setSelectedSeq(newestSeq);
    }
  }, [follow, newestSeq]);

  // Reset filters when switching swarms.
  useEffect(() => {
    setFilterMember(null);
    setFilterWorkstream(null);
    const last = swarm.posts[swarm.posts.length - 1]?.seq;
    if (last != null) setSelectedSeq(last);
  }, [swarm.id]);

  // Identical WAAPI unfold/fold animation to SubagentSheet.
  useLayoutEffect(() => {
    const layers = [glassRef.current, contentRef.current].filter(
      (layer): layer is HTMLDivElement => layer != null,
    );
    if (!shown || layers.length === 0) return;
    const running = motionRef.current;
    if (reducedMotion() || typeof layers[0].animate !== "function") {
      running?.forEach((motion) => motion.cancel());
      motionRef.current = null;
      if (!open) setShown(null);
      return;
    }
    const style = running ? getComputedStyle(layers[0]) : null;
    const from =
      style?.clipPath && style.clipPath !== "none"
        ? style.clipPath
        : open
          ? FOLDED
          : UNFOLDED;
    running?.forEach((motion) => motion.cancel());
    const motions = layers.map((layer) =>
      layer.animate(
        open
          ? [
              { clipPath: from, opacity: running ? 1 : 0.4 },
              { clipPath: UNFOLDED, opacity: 1 },
            ]
          : [
              { clipPath: from, opacity: 1 },
              { clipPath: FOLDED, opacity: 0.4 },
            ],
        open ? OPEN_MOTION : CLOSE_MOTION,
      ),
    );
    motionRef.current = motions;
    motions[0].onfinish = () => {
      if (motionRef.current !== motions) return;
      motionRef.current = null;
      if (!open) setShown(null);
    };
  }, [open, shown == null]);

  const filteredPosts = useMemo(() => {
    return swarm.posts.filter((post) => {
      if (filterMember) {
        if (
          post.author !== filterMember &&
          !post.mentions.includes(filterMember)
        ) {
          return false;
        }
      }
      if (filterWorkstream) {
        const wsOwners =
          swarm.workstreams.find((w) => w.id === filterWorkstream)?.owners ?? [];
        const matchesWs =
          post.workstreamId === filterWorkstream ||
          wsOwners.some(
            (owner) => owner === post.author || post.mentions.includes(owner),
          );
        if (!matchesWs) return false;
      }
      return true;
    });
  }, [swarm.posts, swarm.workstreams, filterMember, filterWorkstream]);

  const activePost =
    filteredPosts.find((p) => p.seq === selectedSeq) ??
    filteredPosts[filteredPosts.length - 1] ??
    null;

  // Keyboard navigation inside SwarmSheet: Esc closes, ↑/↓ or [/] steps posts, F follow, Z expand.
  useEffect(() => {
    const overlay = overlayRef.current;
    if (!open || !visible || !overlay) return;
    const pane =
      overlay.closest("[data-session-drop]") ?? overlay.parentElement;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target !== document.body && !(target && pane?.contains(target))) {
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      const inEditable =
        target &&
        (target.tagName === "TEXTAREA" ||
          target.tagName === "INPUT" ||
          target.isContentEditable);
      if (inEditable) return;

      if (event.key === "ArrowUp" || event.key === "[") {
        event.preventDefault();
        const idx = filteredPosts.findIndex((p) => p.seq === activePost?.seq);
        if (idx > 0) {
          setFollow(false);
          setSelectedSeq(filteredPosts[idx - 1].seq);
        }
      } else if (event.key === "ArrowDown" || event.key === "]") {
        event.preventDefault();
        const idx = filteredPosts.findIndex((p) => p.seq === activePost?.seq);
        if (idx >= 0 && idx < filteredPosts.length - 1) {
          setSelectedSeq(filteredPosts[idx + 1].seq);
        }
      } else if (event.key.toLowerCase() === "f" && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        setFollow((v) => !v);
      } else if (event.key.toLowerCase() === "z" && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        setExpanded((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, visible, onClose, filteredPosts, activePost?.seq]);

  if (!shown) return null;
  const current = openState ?? shown;
  const workingCount = swarm.members.filter((m) => m.state === "working").length;
  const waitingCount = swarm.members.filter((m) => m.state === "waiting").length;
  const stoppedCount = swarm.members.filter((m) => m.state === "stopped").length;
  const retiredCount = swarm.members.filter((m) => m.state === "retired").length;
  const activeSwarm = isSwarmActive(swarm) || (live && swarm.status === "stalled");
  const progress = swarmProgress(swarm);
  const totals = swarmTokenTotals(swarm);
  const mentions = swarmMentionCount(swarm);
  const activeMemberName =
    current.member && swarm.members.some((m) => m.name === current.member)
      ? current.member
      : (swarm.members.find((m) => m.state === "working")?.name ??
        swarm.members[0]?.name ??
        "coordinator");

  return (
    <div
      ref={overlayRef}
      data-subagent-sheet
      data-swarm-sheet
      data-state={open ? "open" : "closed"}
      inert={!open}
      className="absolute inset-0 z-30"
    >
      <div
        aria-hidden
        className="absolute inset-0 bg-black/25 transition-opacity dark:bg-black/35"
        onMouseDown={() => {
          if (document.querySelector("[data-swarm-stop-popover]")) return;
          onClose();
        }}
      />
      <div
        className={`subagent-sheet absolute inset-x-0 bottom-0 mx-auto w-full max-w-4xl px-3.5 transition-[top] duration-250 ease-out ${
          expanded ? "swarm-sheet-expanded" : ""
        }`}
      >
        <section
          role="dialog"
          aria-label={`Swarm: ${swarm.title}`}
          className="relative isolate h-full"
        >
          <GlassBackdrop
            ref={glassRef}
            className="subagent-sheet-glass swarm-sheet-glass popover-backdrop"
          />
          <div
            ref={contentRef}
            className="relative z-[1] flex h-full min-h-0 flex-col font-sans text-sm text-content"
          >
            {/* Header */}
            <header className="flex shrink-0 items-center gap-2.5 border-b border-content/8 px-4 pt-3 pb-2.5">
              <div className="grid size-7 shrink-0 place-items-center rounded-lg border border-amber-400/30 bg-amber-400/12 text-amber-600 dark:text-amber-300">
                <SwarmHexGlyph className="size-4" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <h2 className="truncate text-[14px] font-medium leading-5 text-content">
                    {swarm.title}
                  </h2>
                  <span
                    className={`inline-flex h-[18px] shrink-0 items-center gap-1.5 rounded-full px-2 text-[11px] font-medium ${
                      swarm.status === "stopped"
                        ? "bg-red-500/12 text-red-600 dark:text-red-300"
                        : workingCount > 0
                          ? "bg-amber-400/15 text-amber-700 dark:text-amber-200"
                          : "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                    }`}
                  >
                    <span
                      className={`size-1.5 rounded-full ${
                        swarm.status === "stopped"
                          ? "bg-red-400"
                          : workingCount > 0
                            ? "bg-amber-400 motion-safe:animate-pulse"
                            : "bg-emerald-400"
                      }`}
                    />
                    {swarm.status === "stopped"
                      ? "Stopped"
                      : workingCount > 0
                        ? `${workingCount} active`
                        : "Settled"}
                  </span>
                </div>
                <p className="truncate text-[12px] leading-4 tabular-nums text-content/45">
                  {[
                    `${swarm.members.length} members`,
                    swarm.status === "stopped"
                      ? `${stoppedCount} stopped${retiredCount > 0 ? `, ${retiredCount} retired` : ""}`
                      : workingCount > 0
                        ? `${workingCount} working, ${waitingCount} waiting`
                        : `${waitingCount} waiting, ${retiredCount} retired`,
                    swarm.modelSummary,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              </div>

              <div className="flex shrink-0 items-center gap-1">
                {activeSwarm && onStopSwarm ? (
                  <button
                    type="button"
                    data-swarm-stop-trigger
                    title="Stop the entire swarm, all active workers, and the main coordinator agent"
                    aria-label="Stop entire swarm and main agent"
                    onClick={(event) => onStopSwarm(event.currentTarget)}
                    className="mr-0.5 flex h-6 items-center gap-1.5 rounded-md border border-red-400/30 bg-red-500/10 px-2 text-[11.5px] font-medium text-red-600 transition-colors hover:border-red-400/50 hover:bg-red-500/18 dark:text-red-300"
                  >
                    <Square className="size-2.5 fill-current" strokeWidth={0} />
                    <span>Stop swarm</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  title="Auto-follow new board posts (F)"
                  aria-pressed={follow}
                  onClick={() => setFollow((v) => !v)}
                  className={`flex h-6 items-center gap-1 rounded-md border px-2 text-[11.5px] transition-colors ${
                    follow
                      ? "border-amber-400/30 bg-amber-400/12 text-amber-700 dark:text-amber-200"
                      : "border-transparent text-content/55 hover:bg-content/10 hover:text-content"
                  }`}
                >
                  <ArrowDownCircle className="size-3.5" strokeWidth={1.75} />
                  <span>{follow ? "Follow" : "Paused"}</span>
                </button>
                <button
                  type="button"
                  aria-label={expanded ? "Restore height" : "Expand height"}
                  title="Expand height (Z)"
                  aria-pressed={expanded}
                  onClick={() => setExpanded((v) => !v)}
                  className={`grid size-6 place-items-center rounded-md transition-colors ${
                    expanded
                      ? "bg-content/10 text-content"
                      : "text-content/45 hover:bg-content/10 hover:text-content"
                  }`}
                >
                  <Maximize2 className="size-3.5" strokeWidth={1.75} />
                </button>
                <button
                  type="button"
                  aria-label="Close"
                  title="Fold to dock (Esc)"
                  onClick={onClose}
                  className="grid size-6 place-items-center rounded-md text-content/45 transition-colors hover:bg-content/10 hover:text-content"
                >
                  <X className="size-3.5" strokeWidth={1.75} />
                </button>
              </div>
            </header>

            {/* Telemetry Strip (mirrors SubagentSheet RunStats 4-column grid) */}
            <dl className="grid shrink-0 grid-cols-4 gap-3 border-b border-content/8 px-4 py-2">
              <div className="min-w-0">
                <dt className="text-[11px] leading-4 text-content/40">
                  Overview
                </dt>
                <dd className="flex items-center gap-2 text-[12.5px] leading-5 tabular-nums text-content/85">
                  <span className="h-1.5 w-14 shrink-0 overflow-hidden rounded-full bg-content/10">
                    <span
                      className={`block h-full rounded-full transition-[width] duration-300 ${
                        (progress.total > 0 && progress.done >= progress.total) ||
                        (progress.total === 0 && swarm.status === "done")
                          ? "bg-emerald-400"
                          : "bg-amber-400"
                      }`}
                      style={{ width: `${progress.percent}%` }}
                    />
                  </span>
                  <span className="truncate">
                    {progress.done}/{progress.total}
                    <span className="text-content/45">
                      {" "}
                      · {progress.percent}%
                    </span>
                  </span>
                </dd>
              </div>

              <div className="min-w-0">
                <dt className="text-[11px] leading-4 text-content/40">Crew</dt>
                <dd className="truncate text-[12.5px] leading-5 tabular-nums text-content/85">
                  {swarm.status === "stopped" ? (
                    <span className="text-red-500 dark:text-red-400">
                      {stoppedCount} stopped
                    </span>
                  ) : (
                    <>
                      {workingCount > 0 ? (
                        <span className="text-amber-700 dark:text-amber-300">
                          {workingCount} active
                        </span>
                      ) : null}
                      {workingCount > 0 ? (
                        <span className="text-content/30"> · </span>
                      ) : null}
                      <span>{waitingCount} waiting</span>
                    </>
                  )}
                  {retiredCount > 0 ? (
                    <span className="text-content/45">
                      {" "}
                      · {retiredCount} retired
                    </span>
                  ) : null}
                </dd>
              </div>

              <div className="min-w-0">
                <dt className="text-[11px] leading-4 text-content/40">Board</dt>
                <dd className="truncate text-[12.5px] leading-5 tabular-nums text-content/85">
                  {swarm.posts.length} posts
                  <span className="text-content/45"> · {mentions} @</span>
                </dd>
              </div>

              <div className="min-w-0">
                <dt className="text-[11px] leading-4 text-content/40">
                  Combined tokens
                </dt>
                <dd className="truncate text-[12.5px] leading-5 tabular-nums text-content/85">
                  {totals ? (
                    <>
                      ↑ {formatTokens(totals.uncached)}
                      <span className="text-content/45">
                        {" "}
                        ↓ {formatTokens(totals.output)}
                      </span>
                    </>
                  ) : (
                    <span className="text-content/40">–</span>
                  )}
                </dd>
              </div>
            </dl>

            {/* Navigation Tabs + Active Filter Pills */}
            <div className="flex shrink-0 items-center justify-between gap-2 px-4 pt-2 pb-1.5">
              <div
                role="tablist"
                aria-label="Swarm views"
                className="flex items-center gap-1"
              >
                <SheetTab
                  selected={current.tab === "board"}
                  onClick={() => onChangeState("board", activeMemberName)}
                >
                  Board
                  <span className="ml-1.5 tabular-nums text-content/45">
                    {swarm.posts.length}
                  </span>
                </SheetTab>
                <SheetTab
                  selected={current.tab === "topology"}
                  onClick={() => onChangeState("topology", activeMemberName)}
                >
                  Topology
                  <span className="ml-1.5 tabular-nums text-content/45">
                    {swarm.members.length}
                  </span>
                </SheetTab>
                <SheetTab
                  selected={current.tab === "member"}
                  onClick={() => onChangeState("member", activeMemberName)}
                >
                  Member
                  <span className="ml-1.5 text-content/50">
                    @{activeMemberName}
                  </span>
                </SheetTab>
              </div>

              <div className="flex items-center gap-1.5">
                {filterMember ? (
                  <button
                    type="button"
                    onClick={() => setFilterMember(null)}
                    className="flex h-6 items-center gap-1 rounded-md border border-amber-400/30 bg-amber-400/12 px-2 text-[11px] text-amber-700 dark:text-amber-200"
                  >
                    <span>@{filterMember}</span>
                    <X className="size-3" />
                  </button>
                ) : null}
                {filterWorkstream ? (
                  <button
                    type="button"
                    onClick={() => setFilterWorkstream(null)}
                    className="flex h-6 items-center gap-1 rounded-md border border-amber-400/30 bg-amber-400/12 px-2 text-[11px] text-amber-700 dark:text-amber-200"
                  >
                    <span>
                      {swarm.workstreams.find((w) => w.id === filterWorkstream)
                        ?.title ?? "Stream"}
                    </span>
                    <X className="size-3" />
                  </button>
                ) : null}
              </div>
            </div>

            {/* Active View Body */}
            <div
              key={`${swarm.id}:${current.tab}`}
              className="subagent-sheet-body flex min-h-0 flex-1 flex-col"
            >
              {current.tab === "board" ? (
                <BoardView
                  swarm={swarm}
                  posts={filteredPosts}
                  activePost={activePost}
                  filterMember={filterMember}
                  filterWorkstream={filterWorkstream}
                  follow={follow}
                  cwd={cwd}
                  onToggleMemberFilter={(name) =>
                    setFilterMember((prev) => (prev === name ? null : name))
                  }
                  onToggleWorkstreamFilter={(id) =>
                    setFilterWorkstream((prev) => (prev === id ? null : id))
                  }
                  onSelectPost={(seq) => {
                    setFollow(seq === newestSeq);
                    setSelectedSeq(seq);
                  }}
                  onInspectMember={(name) => onChangeState("member", name)}
                  onSteerMember={onSteerMember}
                  onOpenFile={onOpenFile}
                />
              ) : current.tab === "topology" ? (
                <TopologyView
                  swarm={swarm}
                  onInspectMember={(name) => onChangeState("member", name)}
                  onJumpToPost={(seq) => {
                    setFilterMember(null);
                    setFilterWorkstream(null);
                    setFollow(false);
                    setSelectedSeq(seq);
                    onChangeState("board", activeMemberName);
                  }}
                />
              ) : (
                <MemberView
                  swarm={swarm}
                  memberName={activeMemberName}
                  cwd={cwd}
                  onSelectMember={(name) => onChangeState("member", name)}
                  onFilterBoard={(name) => {
                    setFilterMember(name);
                    setFilterWorkstream(null);
                    onChangeState("board", name);
                  }}
                  onSteerMember={onSteerMember}
                  onOpenFile={onOpenFile}
                  onOpenDiff={onOpenDiff}
                />
              )}
            </div>

            {/* Keyboard hint strip */}
            <footer className="flex h-6 shrink-0 items-center justify-between border-t border-content/8 px-4 text-[11px] text-content/40">
              <div className="flex items-center gap-3">
                <span>↑↓ posts</span>
                <span>F follow</span>
                <span>Z expand</span>
                <span>⌥S toggle</span>
                <span>Esc fold</span>
              </div>
              <span className="truncate tabular-nums">
                {activePost
                  ? `Post ${filteredPosts.findIndex((p) => p.seq === activePost.seq) + 1}/${filteredPosts.length} (seq #${activePost.seq})`
                  : "0 posts matching filter"}
              </span>
            </footer>
          </div>
        </section>
      </div>
    </div>
  );
}

function SheetTab({
  selected,
  onClick,
  children,
}: {
  selected: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      onClick={onClick}
      className={`flex h-7 items-center rounded-md px-2.5 text-xs transition-colors ${
        selected
          ? "bg-content/10 text-content"
          : "text-content/50 hover:bg-content/5 hover:text-content/80"
      }`}
    >
      {children}
    </button>
  );
}

function BoardView({
  swarm,
  posts,
  activePost,
  filterMember,
  filterWorkstream,
  follow,
  cwd,
  onToggleMemberFilter,
  onToggleWorkstreamFilter,
  onSelectPost,
  onInspectMember,
  onSteerMember,
  onOpenFile,
}: {
  swarm: SwarmState;
  posts: SwarmPost[];
  activePost: SwarmPost | null;
  filterMember: string | null;
  filterWorkstream: string | null;
  follow: boolean;
  cwd?: string;
  onToggleMemberFilter: (name: string) => void;
  onToggleWorkstreamFilter: (id: string) => void;
  onSelectPost: (seq: number) => void;
  onInspectMember: (name: string) => void;
  onSteerMember: (name: string) => void;
  onOpenFile?: (path: string) => void;
}) {
  const feedRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = feedRef.current;
    if (!el) return;
    if (follow) {
      el.scrollTop = el.scrollHeight;
      return;
    }
    const selectedEl = el.querySelector<HTMLElement>("[data-selected-post='true']");
    selectedEl?.scrollIntoView({ block: "nearest" });
  }, [posts.length, follow, activePost?.seq]);

  const activeMembers = swarm.members.filter((m) => m.state !== "retired");
  const retiredMembers = swarm.members.filter((m) => m.state === "retired");

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Workstreams Rail (plan.json) */}
      <div className="flex shrink-0 flex-col gap-1.5 border-b border-content/8 px-4 pt-1 pb-2">
        <div className="flex items-center justify-between gap-2 text-[11px] text-content/45">
          <span className="truncate text-content/65">{swarm.goal}</span>
          <span className="shrink-0 text-content/35">Click stream to filter</span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {swarm.workstreams.map((ws) => {
            const active = filterWorkstream === ws.id;
            return (
              <button
                key={ws.id}
                type="button"
                onClick={() => onToggleWorkstreamFilter(ws.id)}
                className={`flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11.5px] transition-colors ${
                  active
                    ? "border-amber-400/35 bg-amber-400/12 text-content"
                    : "border-content/8 bg-content/[0.025] text-content/75 hover:bg-content/6 hover:text-content"
                }`}
              >
                <span
                  className={`size-1.5 shrink-0 rounded-full ${
                    ws.status === "done"
                      ? "bg-emerald-400"
                      : ws.status === "working"
                        ? "bg-amber-400 shadow-[0_0_6px_rgba(251,191,36,0.7)]"
                        : ws.status === "blocked"
                          ? "bg-red-400"
                          : "bg-sky-400"
                  }`}
                />
                <span>{ws.title}</span>
                <span className="inline-flex gap-0.5">
                  {Array.from({ length: ws.total }, (_, idx) => (
                    <span
                      key={idx}
                      className={`size-1.5 rounded-[1.5px] ${
                        idx < ws.done
                          ? "bg-emerald-400"
                          : ws.status === "working" && idx === ws.done
                            ? "bg-amber-400"
                            : "bg-content/15"
                      }`}
                    />
                  ))}
                </span>
                <span className="text-[10.5px] tabular-nums text-content/45">
                  {ws.done}/{ws.total}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Interactive Roster Strip */}
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-content/8 px-4 py-1.5">
        {activeMembers.map((member) => (
          <RosterPill
            key={member.name}
            member={member}
            filtered={filterMember === member.name}
            onFilter={() => onToggleMemberFilter(member.name)}
            onInspect={() => onInspectMember(member.name)}
          />
        ))}
        {retiredMembers.length > 0 ? (
          <>
            <span className="mx-0.5 h-4 w-px bg-content/10" />
            {retiredMembers.map((member) => (
              <RosterPill
                key={member.name}
                member={member}
                filtered={filterMember === member.name}
                onFilter={() => onToggleMemberFilter(member.name)}
                onInspect={() => onInspectMember(member.name)}
              />
            ))}
          </>
        ) : null}
      </div>

      {/* Chronological Board Feed */}
      <div
        ref={feedRef}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2.5 py-1.5"
      >
        {posts.length === 0 ? (
          <p className="px-2 py-4 text-[12px] text-content/40">
            No posts match this filter.
          </p>
        ) : (
          posts.map((post) => {
            const authorMember = swarm.members.find(
              (m) => m.name === post.author,
            );
            const selected = activePost?.seq === post.seq;
            return (
              <button
                key={post.seq}
                type="button"
                data-selected-post={selected ? "true" : undefined}
                onClick={() => onSelectPost(post.seq)}
                className={`grid w-full grid-cols-[2rem_2.75rem_6.25rem_1fr] items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] leading-4 transition-colors ${
                  selected
                    ? "bg-content/10 text-content"
                    : "text-content/75 hover:bg-content/5"
                }`}
              >
                <span className="text-right font-mono text-[11px] tabular-nums text-content/35">
                  #{post.seq}
                </span>
                <span className="font-mono text-[11px] tabular-nums text-content/40">
                  {post.timeLabel.slice(0, 5)}
                </span>
                <span className="flex min-w-0 items-center gap-1.5">
                  <SubagentFace
                    name={post.author}
                    state={memberToSubagentState(
                      authorMember?.state ?? "waiting",
                    )}
                    className="size-3"
                  />
                  <span
                    className={`truncate font-medium ${
                      authorMember?.role === "coordinator"
                        ? "text-amber-700 dark:text-amber-300"
                        : authorMember?.role === "monitor"
                          ? "text-violet-600 dark:text-violet-300"
                          : "text-content/90"
                    }`}
                  >
                    {post.author}
                  </span>
                </span>
                <span className="min-w-0 truncate text-content/75">
                  <HighlightedInlinePost text={post.body} />
                </span>
              </button>
            );
          })
        )}
      </div>

      {/* Selected Post Markdown Reader (actual MonoCode AgentMarkdown) */}
      {activePost ? (
        <div className="flex max-h-[11.5rem] shrink-0 flex-col gap-1.5 border-t border-content/10 bg-content/[0.025] px-4 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-[11.5px] tabular-nums text-content/50">
              <span className="font-mono font-semibold text-content/85">
                #{activePost.seq}
              </span>
              <span>·</span>
              <span className="font-medium text-content/90">
                @{activePost.author}
              </span>
              <span>·</span>
              <span className="font-mono">{activePost.timeLabel}</span>
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => onSteerMember(activePost.author)}
                className="flex h-6 items-center rounded-md px-2 text-[11.5px] text-content/65 transition-colors hover:bg-content/10 hover:text-content"
              >
                Reply @{activePost.author}
              </button>
              <button
                type="button"
                onClick={() => onInspectMember(activePost.author)}
                className="flex h-6 items-center gap-1 rounded-md px-2 text-[11.5px] text-content/65 transition-colors hover:bg-content/10 hover:text-content"
              >
                <span>Inspect</span>
                <ExternalLink className="size-3" strokeWidth={1.75} />
              </button>
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain text-[12.5px] leading-5">
            <AgentMarkdown
              text={activePost.body}
              cwd={cwd}
              onOpenFile={onOpenFile}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}

function RosterPill({
  member,
  filtered,
  onFilter,
  onInspect,
}: {
  member: SwarmMember;
  filtered: boolean;
  onFilter: () => void;
  onInspect: () => void;
}) {
  return (
    <div
      className={`flex h-6.5 shrink-0 items-center rounded-md border text-[11.5px] transition-colors ${
        filtered
          ? "border-amber-400/35 bg-amber-400/12 text-content"
          : "border-content/8 bg-content/[0.025] text-content/80 hover:border-content/15 hover:bg-content/6"
      } ${member.state === "retired" ? "opacity-55" : ""}`}
    >
      <button
        type="button"
        onClick={onFilter}
        title={`Filter board posts for @${member.name}`}
        className="flex h-full items-center gap-1 pr-0.5 pl-1.5"
      >
        <SubagentFace
          name={member.name}
          state={memberToSubagentState(member.state)}
          className="size-3"
        />
        <span className="font-medium">{member.name}</span>
        {member.role === "coordinator" ? (
          <Star
            className="size-2.5 text-amber-500 dark:text-amber-300"
            strokeWidth={2}
          />
        ) : null}
        {member.workspace !== "inherit" ? (
          <span className="rounded bg-content/8 px-1 py-0.5 font-mono text-[9.5px] leading-none text-content/50">
            {member.workspace}
          </span>
        ) : null}
        <span
          className={`text-[10.5px] ${
            member.state === "working"
              ? "text-amber-700 dark:text-amber-300"
              : "text-content/45"
          }`}
        >
          {member.state}
        </span>
      </button>
      <button
        type="button"
        onClick={onInspect}
        aria-label={`Inspect @${member.name}`}
        title={`Inspect @${member.name}'s activity & brief`}
        className="mr-0.5 grid size-5 place-items-center rounded text-content/40 transition-colors hover:bg-content/12 hover:text-content"
      >
        <ExternalLink className="size-2.5" strokeWidth={1.75} />
      </button>
    </div>
  );
}

function HighlightedInlinePost({ text }: { text: string }) {
  const parts = text.split(
    /(@[a-zA-Z0-9_-]+|✓ done|\[done\]|\[review\]|\[blocked\]|\[stopped\])/g,
  );
  return (
    <>
      {parts.map((part, idx) => {
        if (part.startsWith("@")) {
          return (
            <span
              key={idx}
              className="font-mono text-[11.5px] font-medium text-accent"
            >
              {part}
            </span>
          );
        }
        if (part === "✓ done" || part === "[done]") {
          return (
            <span
              key={idx}
              className="font-medium text-emerald-600 dark:text-emerald-400"
            >
              {part}
            </span>
          );
        }
        if (part === "[stopped]") {
          return (
            <span
              key={idx}
              className="font-medium text-red-600 dark:text-red-400"
            >
              {part}
            </span>
          );
        }
        if (part === "[review]" || part === "[blocked]") {
          return (
            <span
              key={idx}
              className="font-medium text-amber-700 dark:text-amber-300"
            >
              {part}
            </span>
          );
        }
        return <span key={idx}>{part}</span>;
      })}
    </>
  );
}

function TopologyView({
  swarm,
  onInspectMember,
  onJumpToPost,
}: {
  swarm: SwarmState;
  onInspectMember: (name: string) => void;
  onJumpToPost: (seq: number) => void;
}) {
  const [hoveredNode, setHoveredNode] = useState<string | null>(null);
  const [hoveredEdge, setHoveredEdge] = useState<string | null>(null);

  const W = 540;
  const H = 360;
  const cx = W / 2;
  const cy = H / 2 + 4;
  const rx = 178;
  const ry = 114;
  const NODE_W = 122;
  const NODE_H = 42;

  // Arrange all members on a convex ellipse with coordinator at the top apex.
  // A convex ring guarantees no chord between two peers ever cuts behind another node.
  const ordered = useMemo(() => {
    const coord = swarm.members.find((m) => m.role === "coordinator");
    const rest = swarm.members.filter((m) => m !== coord);
    return coord ? [coord, ...rest] : [...swarm.members];
  }, [swarm.members]);

  const positions = useMemo(() => {
    const map = new Map<string, { x: number; y: number }>();
    const count = Math.max(ordered.length, 1);
    ordered.forEach((member, idx) => {
      if (count === 1) {
        map.set(member.name, { x: cx, y: cy });
        return;
      }
      const angle = -Math.PI / 2 + (idx * 2 * Math.PI) / count;
      map.set(member.name, {
        x: cx + rx * Math.cos(angle),
        y: cy + ry * Math.sin(angle),
      });
    });
    return map;
  }, [ordered]);

  const edges = useMemo(() => {
    const map = new Map<
      string,
      { from: string; to: string; count: number; lastSeq: number; lastBody: string }
    >();
    for (const post of swarm.posts) {
      for (const target of post.mentions) {
        if (post.author === target) continue;
        if (!positions.has(post.author) || !positions.has(target)) continue;
        const key = `${post.author}->${target}`;
        const existing = map.get(key);
        if (existing) {
          existing.count += 1;
          existing.lastSeq = post.seq;
          existing.lastBody = post.body;
        } else {
          map.set(key, {
            from: post.author,
            to: target,
            count: 1,
            lastSeq: post.seq,
            lastBody: post.body,
          });
        }
      }
    }
    return [...map.values()];
  }, [swarm.posts, positions]);

  const edgeKeySet = useMemo(
    () => new Set(edges.map((e) => `${e.from}->${e.to}`)),
    [edges],
  );
  const peerEdges = edges.filter(
    (e) => e.from !== "coordinator" && e.to !== "coordinator",
  );
  const sideEdges = peerEdges.length > 0 ? peerEdges : edges;

  // Ray intersection with a rounded node box (+ margin) so arrowheads land cleanly at the border.
  const clipToNode = (
    origin: { x: number; y: number },
    toward: { x: number; y: number },
    pad: number,
  ) => {
    const dx = toward.x - origin.x;
    const dy = toward.y - origin.y;
    const hw = NODE_W / 2 + pad;
    const hh = NODE_H / 2 + pad;
    const tx = Math.abs(dx) > 0.001 ? hw / Math.abs(dx) : Infinity;
    const ty = Math.abs(dy) > 0.001 ? hh / Math.abs(dy) : Infinity;
    const t = Math.min(tx, ty, 0.45);
    return { x: origin.x + dx * t, y: origin.y + dy * t };
  };

  return (
    <div className="grid min-h-0 flex-1 grid-cols-[1fr_15.5rem] border-t border-content/8">
      <div className="relative flex items-center justify-center p-2">
        <svg viewBox={`0 0 ${W} ${H}`} className="h-full max-h-[23rem] w-full">
          <defs>
            <marker
              id="swarm-arrow-peer"
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="5.5"
              markerHeight="5.5"
              orient="auto-start-reverse"
            >
              <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="#f59e0b" />
            </marker>
            <marker
              id="swarm-arrow-coord"
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="5.5"
              markerHeight="5.5"
              orient="auto-start-reverse"
            >
              <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--color-accent)" />
            </marker>
          </defs>

          {/* Subtle orbital guide ring connecting the crew */}
          <ellipse
            cx={cx}
            cy={cy}
            rx={rx}
            ry={ry}
            fill="none"
            stroke="currentColor"
            strokeOpacity={0.05}
            strokeWidth={1}
            strokeDasharray="3 5"
          />

          {/* Directed message edges */}
          {edges.map((edge) => {
            const key = `${edge.from}->${edge.to}`;
            const reverseExists = edgeKeySet.has(`${edge.to}->${edge.from}`);
            const aCenter = positions.get(edge.from)!;
            const bCenter = positions.get(edge.to)!;
            const dx = bCenter.x - aCenter.x;
            const dy = bCenter.y - aCenter.y;
            const dist = Math.hypot(dx, dy) || 1;
            const nx = -dy / dist;
            const ny = dx / dist;
            // Separate bidirectional arcs cleanly; keep single edges gently bowed.
            const curve = reverseExists ? 26 : 10;
            const ctrlX = (aCenter.x + bCenter.x) / 2 + nx * curve;
            const ctrlY = (aCenter.y + bCenter.y) / 2 + ny * curve;

            const start = clipToNode(aCenter, { x: ctrlX, y: ctrlY }, 4);
            const end = clipToNode(bCenter, { x: ctrlX, y: ctrlY }, 7);
            // Exact midpoint of quadratic Bezier at t = 0.5: 0.25*P0 + 0.5*P1 + 0.25*P2
            const midX = 0.25 * start.x + 0.5 * ctrlX + 0.25 * end.x;
            const midY = 0.25 * start.y + 0.5 * ctrlY + 0.25 * end.y;

            const isPeer =
              edge.from !== "coordinator" && edge.to !== "coordinator";
            const focused =
              hoveredEdge === key ||
              hoveredNode === edge.from ||
              hoveredNode === edge.to;
            const dimmed =
              (hoveredNode != null || hoveredEdge != null) && !focused;
            const stroke = isPeer ? "#f59e0b" : "var(--color-accent)";

            return (
              <g
                key={key}
                className="cursor-pointer transition-opacity duration-150"
                opacity={dimmed ? 0.16 : 1}
                onMouseEnter={() => setHoveredEdge(key)}
                onMouseLeave={() => setHoveredEdge(null)}
                onClick={() => onJumpToPost(edge.lastSeq)}
              >
                <path
                  d={`M ${start.x.toFixed(1)} ${start.y.toFixed(1)} Q ${ctrlX.toFixed(1)} ${ctrlY.toFixed(1)} ${end.x.toFixed(1)} ${end.y.toFixed(1)}`}
                  fill="none"
                  stroke={stroke}
                  strokeOpacity={focused ? 0.95 : isPeer ? 0.75 : 0.45}
                  strokeWidth={focused ? 2.2 : isPeer ? 1.65 : 1.25}
                  strokeDasharray={isPeer ? "5 3" : undefined}
                  markerEnd={
                    isPeer ? "url(#swarm-arrow-peer)" : "url(#swarm-arrow-coord)"
                  }
                />
                <circle
                  cx={midX}
                  cy={midY}
                  r={8.5}
                  fill="var(--color-background-base)"
                  stroke={stroke}
                  strokeOpacity={focused ? 1 : 0.7}
                  strokeWidth={1.1}
                />
                <text
                  x={midX}
                  y={midY + 3.2}
                  textAnchor="middle"
                  fontSize="9.5"
                  fontWeight={600}
                  fill="currentColor"
                  className="font-mono"
                >
                  {edge.count}
                </text>
              </g>
            );
          })}

          {/* Crisp rounded pill nodes sized cleanly for @name + state */}
          {ordered.map((member) => {
            const p = positions.get(member.name)!;
            const isCoord = member.role === "coordinator";
            const working = member.state === "working";
            const retired = member.state === "retired";
            const isHovered = hoveredNode === member.name;
            const x = p.x - NODE_W / 2;
            const y = p.y - NODE_H / 2;
            const dotColor = working
              ? "#f59e0b"
              : member.state === "stopped"
                ? "#f87171"
                : retired
                  ? "rgba(156,163,175,0.45)"
                  : "#4ade80";

            return (
              <g
                key={member.name}
                transform={`translate(${x.toFixed(1)}, ${y.toFixed(1)})`}
                className="cursor-pointer transition-opacity duration-150"
                opacity={retired && !isHovered ? 0.58 : 1}
                onMouseEnter={() => setHoveredNode(member.name)}
                onMouseLeave={() => setHoveredNode(null)}
                onClick={() => onInspectMember(member.name)}
              >
                {working ? (
                  <rect
                    x={-3.5}
                    y={-3.5}
                    width={NODE_W + 7}
                    height={NODE_H + 7}
                    rx={13}
                    fill="none"
                    stroke="#f59e0b"
                    strokeOpacity={0.3}
                    strokeWidth={1.5}
                  />
                ) : null}
                <rect
                  x={0}
                  y={0}
                  width={NODE_W}
                  height={NODE_H}
                  rx={10}
                  fill="var(--color-background-base)"
                  stroke={
                    working || isHovered
                      ? "#f59e0b"
                      : isCoord
                        ? "rgba(245, 158, 11, 0.45)"
                        : "color-mix(in srgb, var(--color-content) 18%, transparent)"
                  }
                  strokeWidth={working || isHovered ? 1.6 : 1}
                />
                {isCoord ? (
                  <rect
                    x={0}
                    y={0}
                    width={NODE_W}
                    height={NODE_H}
                    rx={10}
                    fill="rgba(245, 158, 11, 0.08)"
                  />
                ) : null}
                <circle cx={14} cy={NODE_H / 2} r={3.5} fill={dotColor} />
                <text
                  x={24}
                  y={17.5}
                  fontSize="11.5"
                  fontWeight={600}
                  fill="currentColor"
                >
                  @{member.name}
                  {isCoord ? " ★" : ""}
                </text>
                <text
                  x={24}
                  y={31.5}
                  fontSize="9.5"
                  fill={working ? "#f59e0b" : "currentColor"}
                  fillOpacity={working ? 0.95 : 0.48}
                  className="font-mono"
                >
                  {member.state}
                  {member.workspace !== "inherit" ? ` · ${member.workspace}` : ""}
                </text>
              </g>
            );
          })}
        </svg>

        <div className="pointer-events-none absolute bottom-2 left-4 flex items-center gap-3 text-[11px] text-content/45">
          <span className="flex items-center gap-1.5">
            <span className="inline-block h-0.5 w-3.5 border-t border-dashed border-amber-400" />
            Peer handoff
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block h-0.5 w-3.5 bg-accent/60" />
            Coordinator dispatch
          </span>
        </div>
      </div>

      <aside className="flex min-h-0 flex-col gap-2 overflow-y-auto border-l border-content/8 bg-content/[0.015] p-3">
        <div className="text-[10.5px] font-semibold tracking-wider text-content/40 uppercase">
          Peer Exchanges
        </div>
        {sideEdges.map((edge) => {
          const key = `${edge.from}->${edge.to}`;
          return (
            <button
              key={key}
              type="button"
              onMouseEnter={() => setHoveredEdge(key)}
              onMouseLeave={() => setHoveredEdge(null)}
              onClick={() => onJumpToPost(edge.lastSeq)}
              className={`rounded-lg border p-2 text-left transition-colors ${
                hoveredEdge === key
                  ? "border-amber-400/45 bg-amber-400/10"
                  : "border-content/8 bg-content/[0.025] hover:border-amber-400/35 hover:bg-content/5"
              }`}
            >
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="font-mono text-amber-700 dark:text-amber-300">
                  @{edge.from} → @{edge.to}
                </span>
                <span className="tabular-nums text-content/45">
                  {edge.count} post{edge.count === 1 ? "" : "s"}
                </span>
              </div>
              <p className="mt-1 line-clamp-2 text-[11px] leading-4 text-content/65">
                #{edge.lastSeq}: {edge.lastBody}
              </p>
            </button>
          );
        })}
      </aside>
    </div>
  );
}

function MemberView({
  swarm,
  memberName,
  cwd,
  onSelectMember,
  onFilterBoard,
  onSteerMember,
  onOpenFile,
  onOpenDiff,
}: {
  swarm: SwarmState;
  memberName: string;
  cwd?: string;
  onSelectMember: (name: string) => void;
  onFilterBoard: (name: string) => void;
  onSteerMember: (name: string) => void;
  onOpenFile?: (path: string) => void;
  onOpenDiff?: (path: string) => void;
}) {
  const [subTab, setSubTab] = useState<"activity" | "brief">("activity");
  const member =
    swarm.members.find((m) => m.name === memberName) ?? swarm.members[0];
  const now = useSecondClock(member?.state === "working");
  if (!member) return null;

  const usage = member.usage ?? member.runBlock.agentRun?.usage;
  const ratio = usage?.contextUsed
    ? contextRatio({ used: usage.contextUsed, window: usage.contextWindow })
    : null;
  const elapsed =
    member.state === "working"
      ? Math.max(0, now - member.startedAt)
      : member.endedAt != null
        ? Math.max(0, member.endedAt - member.startedAt)
        : undefined;
  const memberPostsCount = swarm.posts.filter(
    (p) => p.author === member.name,
  ).length;

  return (
    <div className="flex min-h-0 flex-1 flex-col border-t border-content/8">
      {/* Member Switcher Bar */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-content/8 px-4 py-1.5">
        <div className="flex items-center gap-1 overflow-x-auto">
          {swarm.members.map((m) => (
            <button
              key={m.name}
              type="button"
              onClick={() => onSelectMember(m.name)}
              className={`flex h-6 shrink-0 items-center gap-1.5 rounded-md px-2 text-[11.5px] transition-colors ${
                m.name === member.name
                  ? "bg-content/10 text-content"
                  : "text-content/55 hover:bg-content/5 hover:text-content/85"
              }`}
            >
              <SubagentFace
                name={m.name}
                state={memberToSubagentState(m.state)}
                className="size-3"
              />
              <span>@{m.name}</span>
            </button>
          ))}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => onSteerMember(member.name)}
            className="h-6 rounded-md px-2 text-[11.5px] text-content/65 transition-colors hover:bg-content/10 hover:text-content"
          >
            Steer @{member.name}
          </button>
          <button
            type="button"
            onClick={() => onFilterBoard(member.name)}
            className="h-6 rounded-md px-2 text-[11.5px] text-content/65 transition-colors hover:bg-content/10 hover:text-content"
          >
            Board ({memberPostsCount})
          </button>
        </div>
      </div>

      {/* Member Identity + Context Meter + Sub-tabs */}
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-content/8 px-4 py-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <SubagentFace
            name={member.name}
            state={memberToSubagentState(member.state)}
            className="size-4"
          />
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-[13px] font-medium text-content">
              <span>@{member.name}</span>
              {member.workspace !== "inherit" ? (
                <span className="rounded bg-content/8 px-1.5 py-0.5 font-mono text-[10px] text-content/55">
                  worktree:{member.workspace}
                </span>
              ) : null}
            </div>
            <div className="truncate text-[11.5px] tabular-nums text-content/45">
              {[
                member.model,
                member.state,
                elapsed != null ? formatLiveElapsed(0, elapsed) : undefined,
                usage
                  ? `↑${formatTokens(usage.uncached)} ↓${formatTokens(usage.output)}`
                  : undefined,
              ]
                .filter(Boolean)
                .join(" · ")}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2.5">
          {ratio != null ? (
            <span className="flex items-center gap-1.5 text-[11.5px] tabular-nums text-content/60">
              <MeterRing ratio={ratio} />
              <span>{Math.round(ratio * 100)}%</span>
            </span>
          ) : null}
          <div className="flex items-center gap-1">
            <SheetTab
              selected={subTab === "activity"}
              onClick={() => setSubTab("activity")}
            >
              Activity
            </SheetTab>
            <SheetTab
              selected={subTab === "brief"}
              onClick={() => setSubTab("brief")}
            >
              Brief
            </SheetTab>
          </div>
        </div>
      </div>

      {/* Real MonoCode SubagentTrail / AgentMarkdown */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-2.5">
        {subTab === "activity" ? (
          <SubagentTrail
            block={member.runBlock}
            cwd={cwd}
            live={member.state === "working"}
            onOpenFile={onOpenFile}
            onOpenDiff={onOpenDiff}
          />
        ) : member.runBlock.agentRun?.prompt ? (
          <div className="rounded-lg border border-content/8 bg-content/[0.03] px-3 py-2.5">
            <AgentMarkdown
              text={member.runBlock.agentRun.prompt}
              cwd={cwd}
              onOpenFile={onOpenFile}
            />
          </div>
        ) : (
          <p className="text-[12px] text-content/45">No brief recorded.</p>
        )}
      </div>
    </div>
  );
}

/**
 * Anchored confirmation popover above whichever Stop button was clicked,
 * matching MonoCode's `PromptCacheSendConfirm` pattern (`Popover` side="top").
 */
export function StopSwarmConfirm({
  anchor,
  swarm,
  onCancel,
  onConfirm,
}: {
  anchor: PopoverAnchor;
  swarm: SwarmState;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const confirmRef = useRef<HTMLButtonElement>(null);
  const affected = swarm.members.filter((m) => m.state !== "retired");
  const workingCount = affected.filter(
    (m) => m.role !== "coordinator" && m.state === "working",
  ).length;

  useEffect(() => {
    const frame = requestAnimationFrame(() =>
      confirmRef.current?.focus({ preventScroll: true }),
    );
    return () => cancelAnimationFrame(frame);
  }, []);

  return (
    <Popover
      anchor={anchor}
      side="top"
      align="end"
      width={316}
      onDismiss={onCancel}
      role="alertdialog"
      aria-label="Stop entire swarm"
      data-swarm-stop-popover
      className="flex flex-col gap-2.5 p-3 text-[12px]"
    >
      <div>
        <div className="font-medium text-content">Stop entire swarm?</div>
        <p className="mt-1 text-[11px] leading-4 text-content/55">
          Halts the coordinator agent and{" "}
          {workingCount > 0
            ? `${workingCount} active ${workingCount === 1 ? "worker" : "workers"} (${affected.length} members total)`
            : `all ${affected.length} swarm members`}
          . In-progress edits will be cancelled.
        </p>
      </div>
      {affected.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {affected.map((member) => (
            <span
              key={member.name}
              className="inline-flex items-center gap-1 rounded-md border border-content/8 bg-content/[0.04] px-1.5 py-0.5 text-[11px] text-content/80"
            >
              <SubagentFace
                name={member.name}
                state={memberToSubagentState(member.state)}
                className="size-3"
              />
              <span>@{member.name}</span>
              {member.state === "working" ? (
                <span className="size-1.5 rounded-full bg-amber-400" />
              ) : null}
            </span>
          ))}
        </div>
      ) : null}
      <div className="flex justify-end gap-1.5 pt-0.5">
        <button
          type="button"
          onClick={onCancel}
          className="rounded-md px-2.5 py-1 text-content/70 transition-colors hover:bg-content/8 hover:text-content active:scale-[0.97]"
        >
          Cancel
        </button>
        <button
          ref={confirmRef}
          type="button"
          onClick={onConfirm}
          className="flex items-center gap-1.5 rounded-md bg-red-500/20 px-2.5 py-1 font-medium text-red-600 outline-none transition-colors hover:bg-red-500/30 focus-visible:ring-1 focus-visible:ring-red-400 active:scale-[0.97] dark:text-red-400"
        >
          <Square className="size-2.5 fill-current" strokeWidth={0} />
          Stop swarm &amp; agent
        </button>
      </div>
    </Popover>
  );
}

function SwarmHexGlyph({ className = "size-4" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinejoin="round"
      aria-hidden
      className={className}
    >
      <polygon points="12 2.5 19.5 6.8 19.5 15.2 12 19.5 4.5 15.2 4.5 6.8" />
      <circle cx="12" cy="11" r="2.2" fill="currentColor" stroke="none" />
      <line x1="12" y1="2.5" x2="12" y2="8.8" />
      <line x1="19.5" y1="15.2" x2="13.9" y2="12.1" />
      <line x1="4.5" y1="15.2" x2="10.1" y2="12.1" />
    </svg>
  );
}
