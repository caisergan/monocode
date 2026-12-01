import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DelegatedBriefCard } from "@/features/sessions/DelegatedBriefCard";

const haptics = vi.hoisted(() => ({
  selectionAsync: vi.fn(),
}));

vi.mock("expo-haptics", () => haptics);
// The lead's brief reads as Markdown; its parsing has tests of its own.
vi.mock("@/features/sessions/Markdown", () => ({
  Markdown: ({ text }: { text: string }) => <p data-markdown>{text}</p>,
}));
vi.mock("@/ui/Icon", () => ({
  Icon: ({ name, color }: { name: string; color?: string }) => (
    <i data-icon={name} data-color={color} />
  ),
}));
vi.mock("@/ui/theme", () => {
  const colors = {
    content: "#ebebeb",
    muted: "#8c8c8c",
    faint: "#5c5c5c",
    accent: "#4c9ef5",
    fill: "rgba(255, 255, 255, 0.08)",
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
  View: ({
    children,
    style,
    testID,
  }: {
    children?: ReactNode;
    style?: object;
    testID?: string;
  }) => (
    <div data-testid={testID} data-folded={style ? "1" : ""}>
      {children}
    </div>
  ),
  Text: ({
    children,
    numberOfLines,
    style,
  }: {
    children?: ReactNode;
    numberOfLines?: number;
    style?: object;
  }) => (
    <span data-lines={numberOfLines ?? ""} style={style}>
      {children}
    </span>
  ),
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
      type="button"
      disabled={disabled}
      aria-label={accessibilityLabel}
      aria-expanded={accessibilityState?.expanded}
      onClick={onPress}
    >
      {children}
    </button>
  ),
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe("DelegatedBriefCard", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  const findButton = (match: string) =>
    [...host.querySelectorAll("button")].find(
      (btn) =>
        btn.getAttribute("aria-label") === match || btn.textContent === match,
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

  it("renders lead link, timestamp, metadata pills, and navigates back to lead on tap", () => {
    const onOpenLead = vi.fn();
    act(() =>
      root.render(
        <DelegatedBriefCard
          text="Verify OAuth PKCE callback signatures."
          at={new Date("2026-11-30T09:40:00").getTime()}
          context={{
            leadTitle: "Auth refactor",
            model: "Opus 4.6",
            branch: "wt/tests-scout",
            statusLabel: "Working",
            onOpenLead,
          }}
        />,
      ),
    );

    expect(host.textContent).toContain("From Auth refactor");
    expect(host.textContent).toContain("Opus 4.6");
    expect(host.textContent).toContain("wt/tests-scout");
    expect(host.textContent).toContain("Working");
    expect(host.querySelector("[data-icon='share']")).not.toBeNull();
    expect(host.querySelector("[data-icon='chevronRight']")).not.toBeNull();
    expect(host.querySelector("[data-icon='branch']")).not.toBeNull();
    // Short brief shows no Show more toggle
    expect(findButton("Show more")).toBeUndefined();

    act(() => findButton("From Auth refactor")!.click());
    expect(haptics.selectionAsync).toHaveBeenCalledOnce();
    expect(onOpenLead).toHaveBeenCalledOnce();
  });

  it("collapses briefs longer than 140 chars to 3 lines and toggles Show more / Show less", () => {
    const longBrief =
      "Audit the PKCE code-verifier flow across mobile and host callbacks. Run the full auth test suite in your isolated worktree, verify refresh-token rotation under concurrent retries, and report any regressions.";
    act(() =>
      root.render(
        <DelegatedBriefCard
          text={longBrief}
          context={{ leadTitle: "Auth refactor" }}
        />,
      ),
    );

    const body = () =>
      host.querySelector<HTMLElement>("[data-testid='brief-body']")!;
    expect(body().querySelector("[data-markdown]")!.textContent).toBe(longBrief);
    expect(body().dataset.folded).toBe("1");
    // No onOpenLead => disabled link and no chevronRight
    expect(findButton("From Auth refactor")!.disabled).toBe(true);
    expect(host.querySelector("[data-icon='chevronRight']")).toBeNull();

    const moreBtn = findButton("Show more")!;
    expect(moreBtn).toBeDefined();
    expect(moreBtn.getAttribute("aria-expanded")).toBe("false");

    act(() => moreBtn.click());
    expect(body().dataset.folded).toBe("");
    const lessBtn = findButton("Show less")!;
    expect(lessBtn).toBeDefined();
    expect(lessBtn.getAttribute("aria-expanded")).toBe("true");

    act(() => lessBtn.click());
    expect(body().dataset.folded).toBe("1");
    expect(findButton("Show more")).toBeDefined();
  });

  it("collapses short multi-line briefs exceeding 3 lines", () => {
    const multiLine = "Line 1\nLine 2\nLine 3\nLine 4";
    act(() =>
      root.render(
        <DelegatedBriefCard
          text={multiLine}
          context={{ leadTitle: "Release checks" }}
        />,
      ),
    );

    const body = host.querySelector<HTMLElement>("[data-testid='brief-body']")!;
    expect(body.dataset.folded).toBe("1");
    expect(findButton("Show more")).toBeDefined();
  });
});
