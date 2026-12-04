import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TranscriptTurn } from "@/features/sessions/TranscriptTurn";
import type { Turn } from "@/features/workspace/types";

const env = vi.hoisted(() => ({
  width: 390,
  reducedMotion: false,
  push: vi.fn(),
  keepDiff: vi.fn(() => "diff-1"),
  metricsProps: null as Record<string, unknown> | null,
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios", select: (m: Record<string, string>) => m.ios ?? m.default },
  useWindowDimensions: () => ({ width: env.width, height: 844 }),
  useColorScheme: () => "dark",
  View: ({
    children,
    style,
    testID,
  }: {
    children?: ReactNode;
    style?: object | object[];
    testID?: string;
  }) => {
    const merged = Array.isArray(style)
      ? Object.assign({}, ...style.filter(Boolean))
      : style;
    return (
      <div data-testid={testID} style={merged}>
        {children}
      </div>
    );
  },
  Text: ({ children, style }: { children?: ReactNode; style?: object | object[] }) => {
    const merged = Array.isArray(style)
      ? Object.assign({}, ...style.filter(Boolean))
      : style;
    return <span style={merged}>{children}</span>;
  },
  StyleSheet: { hairlineWidth: 1, create: (s: unknown) => s },
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
    accessibilityState,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityState?: { expanded?: boolean };
  }) => (
    <button
      disabled={disabled}
      aria-label={accessibilityLabel}
      aria-expanded={accessibilityState?.expanded}
      onClick={onPress}
    >
      {children}
    </button>
  ),
}));
vi.mock("react-native-reanimated", () => ({
  default: {
    View: ({ children, style }: { children?: ReactNode; style?: object }) => (
      <div data-animated style={style}>
        {children}
      </div>
    ),
  },
  Easing: { inOut: () => ({}), ease: () => ({}) },
  cancelAnimation: vi.fn(),
  useReducedMotion: () => env.reducedMotion,
  useSharedValue: (v: number) => ({ get: () => v, set: vi.fn() }),
  useAnimatedStyle: () => ({}),
  withRepeat: (v: unknown) => v,
  withTiming: (v: unknown) => v,
}));
vi.mock("expo-router", () => ({
  router: { push: env.push },
}));
vi.mock("@/features/changes/shownDiffs", () => ({
  keepDiff: env.keepDiff,
}));
vi.mock("@/features/changes/diffTheme", () => ({
  formatCount: (n: number) => String(n),
  useDiffTheme: () => ({
    status: { modified: "#FBBF24", added: "#00D492", deleted: "#FF6467", untracked: "#38BDF8" },
    add: { row: "rgba(16, 185, 129, 0.15)", gutter: "rgba(16, 185, 129, 0.25)", fg: "#00D492" },
    del: { row: "rgba(244, 63, 94, 0.15)", gutter: "rgba(244, 63, 94, 0.25)", fg: "#FF6467" },
  }),
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("expo-haptics", () => ({
  selectionAsync: vi.fn(),
  impactAsync: vi.fn(),
  ImpactFeedbackStyle: { Light: "light" },
}));
vi.mock("@/features/mascots/PixelMascot", () => ({ PixelMascot: () => null }));
vi.mock("@/features/settings/toolCalls", () => ({
  useCollapsedToolCalls: () => [false],
}));
vi.mock("@/ui/Collapsible", () => ({
  Collapsible: ({ open, children }: { open: boolean; children?: ReactNode }) =>
    open ? <div data-collapsible-open>{children}</div> : null,
}));
vi.mock("@/ui/Icon", () => ({
  Icon: ({ name }: { name: string }) => <i data-icon={name} />,
}));
vi.mock("@/ui/Shimmer", () => ({
  Shimmer: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("@/ui/theme", () => ({
  radii: { card: 20, row: 12, pill: 999 },
  useColors: () => new Proxy({}, { get: () => "#EBEBEB" }),
  themedStyles: (build: (c: Record<string, string>) => object) => () =>
    build(new Proxy({}, { get: () => "#EBEBEB" })),
  withAlpha: (hex: string, alpha: number) => `${hex}/${alpha}`,
}));
vi.mock("@/features/sessions/LaunchedSessionCard", () => ({
  LaunchedSessions: () => null,
}));
vi.mock("@/features/sessions/MonoCards", () => ({
  DocumentCard: () => null,
  MonoChoices: () => null,
}));
vi.mock("@/features/sessions/Markdown", () => ({
  Markdown: ({ text }: { text: string }) => <span>{text}</span>,
}));
vi.mock("@/features/sessions/ProviderLogo", () => ({
  ProviderLogo: () => null,
}));
vi.mock("@/features/sessions/TurnMetricsSheet", () => ({
  TurnMetricsSheet: (props: Record<string, unknown>) => {
    env.metricsProps = props;
    return props.isPresented ? <div data-testid="metrics-sheet">Metrics open</div> : null;
  },
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe("TranscriptTurn orchestration update marker", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    env.width = 390;
    env.reducedMotion = false;
    env.push.mockClear();
    env.keepDiff.mockClear();
    env.metricsProps = null;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("renders a collapsible Update from agents marker and expands full detail on tap", () => {
    const turn: Turn = {
      id: "t1",
      items: [
        {
          type: "notice",
          id: "n1",
          kind: "orchestration-update",
          text: "api finished implementing RPC endpoints",
          detail: "Branch: feat/api\nAll 12 tests passed.",
        },
      ],
    };
    act(() => root.render(<TranscriptTurn turn={turn} onError={vi.fn()} />));

    expect(host.textContent).toContain("Update from agents");
    expect(host.textContent).toContain("api finished implementing RPC endpoints");
    expect(host.textContent).not.toContain("All 12 tests passed.");
    expect(host.querySelector("[data-icon='share']")).not.toBeNull();
    expect(host.querySelector("[data-icon='layers']")).toBeNull();

    const toggle = host.querySelector(
      "button[aria-label='Update from agents: api finished implementing RPC endpoints']",
    ) as HTMLButtonElement;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    act(() => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(host.textContent).toContain("All 12 tests passed.");
  });

  it("keeps plain notices without kind rendering identically", () => {
    const turn: Turn = {
      id: "t2",
      items: [
        {
          type: "notice",
          id: "n2",
          text: "Session resumed from checkpoint",
        },
      ],
    };
    act(() => root.render(<TranscriptTurn turn={turn} onError={vi.fn()} />));

    expect(host.textContent).toContain("Session resumed from checkpoint");
    expect(host.textContent).not.toContain("Update from agents");
  });

  it("renders the opening user prompt as DelegatedBriefCard on the first turn only", () => {
    const onOpenLead = vi.fn();
    const delegatedFrom = {
      leadTitle: "Auth refactor",
      model: "Opus 4.6",
      branch: "wt/tests-scout",
      statusLabel: "Working",
      onOpenLead,
    };
    const firstTurn: Turn = {
      id: "t-first",
      items: [
        {
          type: "user",
          id: "u-brief",
          text: "Run PKCE auth integration tests in isolated worktree.",
        },
        {
          type: "user",
          id: "u-followup",
          text: "Also check token revocation.",
        },
      ],
    };

    act(() =>
      root.render(
        <TranscriptTurn
          turn={firstTurn}
          delegatedFrom={delegatedFrom}
          isFirstTurn
          onError={vi.fn()}
        />,
      ),
    );

    // First user item becomes DelegatedBriefCard with lead header & metadata pills
    expect(host.textContent).toContain("From Auth refactor");
    expect(host.textContent).toContain("Opus 4.6");
    expect(host.textContent).toContain("wt/tests-scout");
    expect(host.textContent).toContain(
      "Run PKCE auth integration tests in isolated worktree.",
    );
    // Second user item in same turn still renders as normal user message text (only one "From Auth refactor")
    expect(host.querySelectorAll("button[aria-label='From Auth refactor']").length).toBe(1);
    expect(host.textContent).toContain("Also check token revocation.");

    act(() =>
      (
        host.querySelector("button[aria-label='From Auth refactor']") as HTMLButtonElement
      ).click(),
    );
    expect(onOpenLead).toHaveBeenCalledOnce();

    // Subsequent turns (isFirstTurn=false) render standard UserMessage, NOT DelegatedBriefCard
    const secondTurn: Turn = {
      id: "t-second",
      items: [
        {
          type: "user",
          id: "u-steer",
          text: "Focus on refresh-token race conditions.",
        },
      ],
    };
    act(() =>
      root.render(
        <TranscriptTurn
          turn={secondTurn}
          delegatedFrom={delegatedFrom}
          isFirstTurn={false}
          onError={vi.fn()}
        />,
      ),
    );

    expect(host.textContent).toContain("Focus on refresh-token race conditions.");
    expect(host.textContent).not.toContain("From Auth refactor");
  });

  it("renders inline File Diff Card with preview lines and opens /diff on tap", () => {
    const turn: Turn = {
      id: "t-diff",
      items: [
        {
          type: "fileDiff",
          id: "fd-1",
          previewLines: 4,
          file: {
            relative: "src/surfaces/gridArcade.ts",
            status: "modified",
            additions: 100,
            deletions: 217,
            palette: ["#569CD6", "#DCDCAA"],
            lines: [
              { kind: "hunk", text: "@@ -10,4 +10,5 @@", oldNumber: null, newNumber: null },
              { kind: "context", text: "const keep = true;", oldNumber: 10, newNumber: 10 },
              { kind: "del", text: "const oldVal = 1;", oldNumber: 11, newNumber: null },
              {
                kind: "add",
                text: "const nextVal = 2;",
                oldNumber: null,
                newNumber: 11,
                runs: [["const ", 0], ["nextVal = 2;", 1]],
              },
              { kind: "context", text: "export { nextVal };", oldNumber: 12, newNumber: 12 },
              { kind: "context", text: "ignored tail line", oldNumber: 13, newNumber: 13 },
            ],
          },
        },
      ],
    };

    act(() => root.render(<TranscriptTurn turn={turn} onError={vi.fn()} />));

    expect(host.textContent).toContain("TS");
    expect(host.textContent).toContain("src/surfaces/gridArcade.ts");
    expect(host.textContent).toContain("+100");
    expect(host.textContent).toContain("-217");
    expect(host.textContent).toContain("const oldVal = 1;");
    expect(host.textContent).toContain("nextVal = 2;");
    // Hunk headers and lines past previewLines are omitted from the preview.
    expect(host.textContent).not.toContain("@@ -10,4 +10,5 @@");
    expect(host.textContent).not.toContain("ignored tail line");

    const diffBtn = host.querySelector(
      "button[aria-label='Open diff for src/surfaces/gridArcade.ts, +100 -217']",
    ) as HTMLButtonElement;
    expect(diffBtn).not.toBeNull();
    act(() => diffBtn.click());
    expect(env.keepDiff).toHaveBeenCalledOnce();
    expect(env.push).toHaveBeenCalledWith({
      pathname: "/diff",
      params: { id: "diff-1" },
    });
  });

  it("renders quiet tool fold, active LiveSpeed, finished receipt footer, and wide 720px column", () => {
    // 1) Active turn with LiveSpeed (writing)
    const liveTurn: Turn = {
      id: "t-live",
      items: [{ type: "text", id: "txt-1", text: "Streaming reply", streaming: true }],
    };
    act(() =>
      root.render(
        <TranscriptTurn
          turn={liveTurn}
          liveSpeed={{ rate: 84.2, state: "writing" }}
          onError={vi.fn()}
        />,
      ),
    );
    expect(host.querySelector("[data-testid='live-speed-indicator']")).not.toBeNull();
    expect(host.textContent).toContain("84 tok/s");

    // 2) Finished turn with quiet tool fold + receipt footer opening TurnMetricsSheet on tap
    env.width = 1024;
    const settledTurn: Turn = {
      id: "t-done",
      footer: true,
      durationMs: 159_000,
      outputRate: 84.2,
      metrics: { cacheHitPercent: 94, cacheTtlSeconds: 252, outputTokens: 1200 },
      items: [
        {
          type: "header",
          id: "h-1",
          live: false,
          entries: [
            {
              type: "phase",
              id: "p-1",
              kind: "research",
              title: "Searched files",
              steps: [
                { id: "s-1", label: "Read SessionCard.tsx" },
                { id: "s-2", label: "Read SessionsPage.tsx" },
                { id: "s-3", label: "Read theme.ts" },
              ],
            },
          ],
        },
        { type: "text", id: "txt-2", text: "Done." },
      ],
    };
    act(() => root.render(<TranscriptTurn turn={settledTurn} onError={vi.fn()} />));

    // Wide iPad layout constrains turn column to 720px centered.
    const outer = host.firstElementChild as HTMLElement;
    expect(outer.style.maxWidth).toBe("720px");

    // Quiet tool fold summarizes previous tool calls and expands on tap.
    expect(host.textContent).toContain("+3 previous tool calls");
    const foldBtn = host.querySelector(
      "button[aria-label='Show the work']",
    ) as HTMLButtonElement;
    act(() => foldBtn.click());
    expect(host.textContent).toContain("Searched files");

    // Receipt footer shows Worked for 2m 39s + 84 tok/s and opens TurnMetricsSheet.
    expect(host.textContent).toContain("Worked for 2m 39s");
    expect(host.textContent).toContain("84 tok/s");
    expect(host.querySelector("[data-testid='metrics-sheet']")).toBeNull();
    const metricsBtn = host.querySelector(
      "button[aria-label='Turn metrics']",
    ) as HTMLButtonElement;
    act(() => metricsBtn.click());
    expect(host.querySelector("[data-testid='metrics-sheet']")).not.toBeNull();
    expect(env.metricsProps?.outputRate).toBe(84.2);
  });
});
