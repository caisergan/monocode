import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TranscriptTurn } from "@/features/sessions/TranscriptTurn";
import type { Turn } from "@/features/workspace/types";

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  StyleSheet: { hairlineWidth: 1 },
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
  useColors: () => new Proxy({}, { get: () => "#fff" }),
  themedStyles: (build: (c: Record<string, string>) => object) => () =>
    build(new Proxy({}, { get: () => "#fff" })),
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
  TurnMetricsSheet: () => null,
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe("TranscriptTurn orchestration update marker", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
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
});
