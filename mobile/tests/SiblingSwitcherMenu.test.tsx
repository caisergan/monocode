import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SiblingSwitcherMenu } from "@/features/sessions/SiblingSwitcherMenu";
import type { AgentEntry } from "@/features/workspace/types";

const haptics = vi.hoisted(() => ({
  selectionAsync: vi.fn(),
}));

vi.mock("expo-haptics", () => haptics);
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 44, right: 0, bottom: 34, left: 0 }),
}));
vi.mock("@/ui/LiquidView", () => ({
  LiquidView: ({
    children,
    innerStyle,
  }: {
    children?: ReactNode;
    innerStyle?: object;
  }) => (
    <div data-liquid-popover style={innerStyle}>
      {children}
    </div>
  ),
}));
vi.mock("@/ui/Icon", () => ({
  Icon: ({ name, color }: { name: string; color?: string }) => (
    <i data-icon={name} data-color={color} />
  ),
}));
vi.mock("@/features/sessions/ProviderLogo", () => ({
  ProviderLogo: ({ harness }: { harness: string }) => (
    <span data-provider={harness} />
  ),
}));
vi.mock("@/features/sessions/TerminalSpinner", () => ({
  TerminalSpinner: () => <span data-spinner>⠋</span>,
}));
vi.mock("@/ui/theme", () => {
  const colors = {
    content: "#ebebeb",
    muted: "#8c8c8c",
    faint: "#5c5c5c",
    accent: "#4c9ef5",
    caution: "#fbbf24",
    deletions: "#f87171",
    fill: "rgba(255, 255, 255, 0.08)",
    selection: "rgba(235, 235, 235, 0.10)",
    stroke: "rgba(235, 235, 235, 0.08)",
  };
  return {
    useColors: () => colors,
    themedStyles: (build: (c: typeof colors) => object) => () => build(colors),
    withAlpha: (hex: string, alpha: number) => `${hex}/${alpha}`,
  };
});
vi.mock("react-native", () => ({
  StyleSheet: {
    hairlineWidth: 1,
    create: (styles: unknown) => styles,
  },
  useWindowDimensions: () => ({ width: 390, height: 844 }),
  Modal: ({ visible, children }: { visible: boolean; children?: ReactNode }) =>
    visible ? <section role="dialog">{children}</section> : null,
  View: ({
    children,
    style,
    testID,
  }: {
    children?: ReactNode;
    style?: object;
    testID?: string;
  }) => (
    <div data-testid={testID} style={style}>
      {children}
    </div>
  ),
  ScrollView: ({ children, style }: { children?: ReactNode; style?: object }) => (
    <div data-scroll style={style}>
      {children}
    </div>
  ),
  Text: ({
    children,
    style,
  }: {
    children?: ReactNode;
    style?: object | object[];
  }) => {
    const merged = Array.isArray(style)
      ? Object.assign({}, ...style.filter(Boolean))
      : style;
    return <span style={merged}>{children}</span>;
  },
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
    accessibilityState,
    style,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityState?: { selected?: boolean; disabled?: boolean };
    style?: object | ((state: { pressed: boolean }) => object);
  }) => {
    const resolved = typeof style === "function" ? style({ pressed: false }) : style;
    const merged = Array.isArray(resolved)
      ? Object.assign({}, ...resolved.filter(Boolean))
      : resolved;
    return (
      <button
        type="button"
        disabled={disabled}
        aria-label={accessibilityLabel}
        aria-selected={accessibilityState?.selected}
        onClick={onPress}
        style={merged}
      >
        {children}
      </button>
    );
  },
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const sampleSiblings: AgentEntry[] = [
  {
    sessionId: "ag-tests",
    name: "tests-scout",
    title: "Run PKCE tests",
    harness: "claude",
    status: "blocked",
    waiting: "approval",
  },
  {
    sessionId: "ag-readme",
    name: "readme-scout",
    title: "Update docs",
    harness: "codex",
    status: "running",
  },
  {
    sessionId: "ag-types",
    name: "types-sync",
    title: "Sync types",
    harness: "opencode",
    status: "completed",
    outcome: "completed",
  },
  {
    name: "queued-agent",
    title: "Starting soon",
    harness: "cursor",
    status: "queued",
  },
];

describe("SiblingSwitcherMenu", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  const findButton = (label: string) =>
    [...host.querySelectorAll("button")].find(
      (btn) => btn.getAttribute("aria-label") === label,
    );

  beforeEach(() => {
    vi.clearAllMocks();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("renders nothing when visible is false", () => {
    act(() =>
      root.render(
        <SiblingSwitcherMenu
          visible={false}
          onClose={vi.fn()}
          leadTitle="Auth refactor"
          currentAgentId="ag-readme"
          siblings={sampleSiblings}
          onBackToLead={vi.fn()}
          onSelectSibling={vi.fn()}
        />,
      ),
    );
    expect(host.querySelector("[role='dialog']")).toBeNull();
  });

  it("triggers Back to Lead, closes popover, and fires selection haptic", () => {
    const onClose = vi.fn();
    const onBackToLead = vi.fn();
    act(() =>
      root.render(
        <SiblingSwitcherMenu
          visible
          onClose={onClose}
          leadTitle="Auth refactor"
          currentAgentId="ag-readme"
          siblings={sampleSiblings}
          onBackToLead={onBackToLead}
          onSelectSibling={vi.fn()}
        />,
      ),
    );

    expect(host.textContent).toContain("Back to Lead");
    expect(host.textContent).toContain("Auth refactor");
    expect(host.textContent).toContain("SIBLING AGENTS (4)");

    const backBtn = findButton("Back to Lead, Auth refactor")!;
    expect(backBtn).toBeDefined();
    act(() => backBtn.click());
    expect(haptics.selectionAsync).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
    expect(onBackToLead).toHaveBeenCalledOnce();
  });

  it("highlights the active sibling with a checkmark, shows blocked dot & spinner, and switches siblings", () => {
    const onClose = vi.fn();
    const onSelectSibling = vi.fn();
    act(() =>
      root.render(
        <SiblingSwitcherMenu
          visible
          onClose={onClose}
          leadTitle="Auth refactor"
          currentAgentId="ag-readme"
          siblings={sampleSiblings}
          onBackToLead={vi.fn()}
          onSelectSibling={onSelectSibling}
        />,
      ),
    );

    // Active sibling has check icon & selected state; clicking it just closes
    const activeBtn = findButton("readme-scout, Working, current")!;
    expect(activeBtn).toBeDefined();
    expect(activeBtn.getAttribute("aria-selected")).toBe("true");
    expect(activeBtn.querySelector("[data-icon='check']")).not.toBeNull();
    act(() => activeBtn.click());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSelectSibling).not.toHaveBeenCalled();

    // Blocked non-current sibling has amber dot and selects cleanly
    const blockedBtn = findButton("tests-scout, Needs approval")!;
    expect(blockedBtn).toBeDefined();
    expect(
      blockedBtn.querySelector("[data-testid='sibling-blocked-dot-ag-tests']"),
    ).not.toBeNull();
    act(() => blockedBtn.click());
    expect(haptics.selectionAsync).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(onSelectSibling).toHaveBeenCalledWith("ag-tests");

    // Sibling without sessionId is disabled
    const pendingBtn = findButton("queued-agent, Queued")!;
    expect(pendingBtn.disabled).toBe(true);
    expect(pendingBtn.querySelector("[data-spinner]")).not.toBeNull();
  });

  it("renders a spinner for a running non-current sibling and handles empty sibling lists", () => {
    const onClose = vi.fn();
    act(() =>
      root.render(
        <SiblingSwitcherMenu
          visible
          onClose={onClose}
          leadTitle="Auth refactor"
          currentAgentId="ag-types"
          siblings={sampleSiblings}
          onBackToLead={vi.fn()}
          onSelectSibling={vi.fn()}
        />,
      ),
    );
    const runningBtn = findButton("readme-scout, Working")!;
    expect(runningBtn.querySelector("[data-spinner]")).not.toBeNull();

    // Dismiss on backdrop press
    act(() => findButton("Close agent switcher")!.click());
    expect(onClose).toHaveBeenCalledOnce();

    // Empty siblings list
    act(() =>
      root.render(
        <SiblingSwitcherMenu
          visible
          onClose={onClose}
          leadTitle="Auth refactor"
          currentAgentId="ag-only"
          siblings={[]}
          onBackToLead={vi.fn()}
          onSelectSibling={vi.fn()}
        />,
      ),
    );
    expect(host.textContent).toContain("SIBLING AGENTS (0)");
    expect(host.textContent).toContain("No sibling agents");
  });
});
