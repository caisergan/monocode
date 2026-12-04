import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  SessionTitle,
  SessionToolbar,
} from "@/features/sessions/SessionToolbar";
import type {
  OrchestrationInfo,
  SessionSummary,
} from "@/features/workspace/types";

const app = vi.hoisted(() => ({
  os: "android" as "android" | "ios",
  push: vi.fn(),
  back: vi.fn(),
  copy: vi.fn(),
  alert: vi.fn(),
  archive: vi.fn(async () => {}),
  remove: vi.fn(async () => {}),
  rename: vi.fn(async () => {}),
}));
vi.mock("@/ui/LiquidView", () => ({
  LiquidView: ({
    children,
    innerStyle,
  }: {
    children: ReactNode;
    innerStyle: object;
  }) => (
    <div data-glass style={innerStyle}>
      {children}
    </div>
  ),
}));
vi.mock("expo-router", () => {
  const Toolbar = Object.assign(
    ({ placement, children }: { placement?: string; children?: ReactNode }) => {
      if (app.os === "android") {
        throw new Error("Android must not render native iOS toolbar items");
      }
      return <div data-ios-toolbar={placement}>{children}</div>;
    },
    {
      View: ({ children }: { children?: ReactNode }) => (
        <div data-ios-toolbar-view>{children}</div>
      ),
      Button: ({
        children,
        icon,
        iconRenderingMode,
        tintColor,
        selected,
        accessibilityLabel,
        onPress,
      }: {
        children?: ReactNode;
        icon?: unknown;
        iconRenderingMode?: string;
        tintColor?: string;
        selected?: boolean;
        accessibilityLabel?: string;
        onPress?: () => void;
      }) => (
        <button
          type="button"
          data-ios-toolbar-button
          data-icon-prop={typeof icon === "string" ? icon : "asset"}
          data-rendering-mode={iconRenderingMode ?? ""}
          data-tint={tintColor ?? ""}
          aria-pressed={selected}
          aria-label={accessibilityLabel}
          onClick={onPress}
        >
          {children}
        </button>
      ),
      Badge: ({
        children,
        style,
      }: {
        children?: ReactNode;
        style?: { backgroundColor?: string; color?: string };
      }) => (
        <span
          data-ios-badge
          data-bg={style?.backgroundColor ?? ""}
          data-color={style?.color ?? ""}
        >
          {children}
        </span>
      ),
      Menu: ({
        children,
        inline,
        accessibilityLabel,
      }: {
        children?: ReactNode;
        inline?: boolean;
        accessibilityLabel?: string;
      }) => (
        <div
          data-ios-menu={inline ? "inline" : "root"}
          aria-label={accessibilityLabel}
        >
          {children}
        </div>
      ),
      MenuAction: ({
        children,
        icon,
        subtitle,
        destructive,
        disabled,
        onPress,
      }: {
        children?: ReactNode;
        icon?: string;
        subtitle?: string;
        destructive?: boolean;
        disabled?: boolean;
        onPress?: () => void;
      }) => (
        <button
          type="button"
          data-ios-menu-action
          data-icon-prop={icon ?? ""}
          data-subtitle={subtitle ?? ""}
          data-destructive={destructive ? "true" : "false"}
          disabled={disabled}
          onClick={onPress}
        >
          {children}
        </button>
      ),
    },
  );
  return {
    router: { push: app.push, back: app.back },
    Stack: { Toolbar },
  };
});
vi.mock("expo-clipboard", () => ({ setStringAsync: app.copy }));
vi.mock("expo-haptics", () => ({
  notificationAsync: vi.fn(),
  NotificationFeedbackType: { Success: "success" },
}));
vi.mock("@/features/workspace/WorkspaceProvider", () => ({
  useWorkspace: () => ({
    archiveSession: app.archive,
    deleteSession: app.remove,
    renameSession: app.rename,
  }),
}));
vi.mock("@/features/sessions/useSessionActions", () => ({
  useSessionActions: () => ({ rename: vi.fn() }),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock("@/ui/Icon", () => ({
  Icon: ({ name, color }: { name: string; color?: string }) => (
    <i data-icon={name} data-color={color} />
  ),
}));
vi.mock("react-native-svg", () => ({
  default: () => <svg />,
  Circle: () => null,
  Path: () => null,
}));
vi.mock("react-native", () => ({
  StyleSheet: {
    hairlineWidth: 1,
    create: (styles: unknown) => styles,
  },
  Platform: {
    get OS() {
      return app.os;
    },
  },
  useWindowDimensions: () => ({ width: 390 }),
  Alert: { alert: app.alert },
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
  Text: ({
    children,
    style,
    numberOfLines,
    ellipsizeMode,
  }: {
    children?: ReactNode;
    style?: object | object[];
    numberOfLines?: number;
    ellipsizeMode?: string;
  }) => {
    const merged = Array.isArray(style)
      ? Object.assign({}, ...style.filter(Boolean))
      : style;
    return (
      <span
        style={merged}
        data-lines={numberOfLines}
        data-ellipsis={ellipsizeMode}
      >
        {children}
      </span>
    );
  },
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
    accessibilityState?: { expanded?: boolean; disabled?: boolean };
  }) => (
    <button
      type="button"
      onClick={onPress}
      disabled={disabled}
      aria-label={accessibilityLabel}
      aria-expanded={accessibilityState?.expanded}
    >
      {children}
    </button>
  ),
  Modal: ({ visible, children }: { visible: boolean; children?: ReactNode }) =>
    visible ? <section role="dialog">{children}</section> : null,
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  TextInput: ({
    value,
    onChangeText,
    accessibilityLabel,
  }: {
    value: string;
    onChangeText: (value: string) => void;
    accessibilityLabel: string;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value}
      onInput={(e) => onChangeText(e.currentTarget.value)}
    />
  ),
}));
vi.mock("@/ui/theme", () => {
  const colors = {
    content: "#EBEBEB",
    inkStrong: "#F4F5F7",
    muted: "#A1A6B2",
    faint: "#737782",
    accent: "#4c9ef5",
    caution: "#F5A524",
    additions: "#00D492",
    deletions: "#FF6467",
    signalCrimson: "#FF5454",
    orchFg: "rgba(246, 207, 255, 0.92)",
    orchFill: "rgba(246, 207, 255, 0.11)",
    orchBorder: "rgba(246, 207, 255, 0.28)",
    fill: "rgba(235, 235, 235, 0.06)",
    selection: "rgba(235, 235, 235, 0.10)",
    stroke: "rgba(235, 235, 235, 0.08)",
    sheet: "#121318",
    surfaceRaised: "#1A1C22",
  };
  return {
    useColors: () => colors,
    themedStyles: (fn: (c: typeof colors) => object) => () => fn(colors),
    withAlpha: (hex: string, alpha: number) => `${hex}/${alpha}`,
  };
});

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const settings = vi.fn();
const session = {
  id: "session",
  title: "Prepare Mobile Upstream",
  branch: "android-fixes",
} as SessionSummary;

const blockedOrch: OrchestrationInfo = {
  enabled: true,
  live: true,
  agents: [
    {
      sessionId: "a1",
      name: "api",
      title: "API",
      harness: "codex",
      status: "blocked",
      waiting: "approval",
    },
    {
      sessionId: "a2",
      name: "ui",
      title: "UI",
      harness: "claude",
      status: "running",
    },
  ],
  runningCount: 1,
  blockedCount: 1,
  failedCount: 0,
};

const workingOrch: OrchestrationInfo = {
  enabled: true,
  live: true,
  agents: [
    {
      sessionId: "a1",
      name: "api",
      title: "API",
      harness: "codex",
      status: "running",
    },
    {
      sessionId: "a2",
      name: "ui",
      title: "UI",
      harness: "claude",
      status: "running",
    },
  ],
  runningCount: 2,
  blockedCount: 0,
  failedCount: 0,
};

const settledOrch: OrchestrationInfo = {
  enabled: true,
  live: false,
  agents: [
    {
      sessionId: "a1",
      name: "api",
      title: "API",
      harness: "codex",
      status: "completed",
      outcome: "completed",
    },
  ],
  runningCount: 0,
  blockedCount: 0,
  failedCount: 0,
};

const render = (changed = 14, target: SessionSummary | undefined = session) =>
  act(() =>
    root.render(
      <>
        <SessionTitle
          title={session.title}
          subtitle="monocode · android-fixes"
        />
        <SessionToolbar
          projectId="project"
          sessionId="session"
          session={target}
          changed={changed}
          worktreePath="/repo/worktree"
          harness="codex"
          onSettings={settings}
        />
      </>,
    ),
  );
const button = (label: string) =>
  [...container.querySelectorAll("button")].find(
    (item) =>
      item.getAttribute("aria-label") === label || item.textContent === label,
  );
const click = async (label: string) => act(async () => button(label)!.click());

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  app.os = "android";
  vi.clearAllMocks();
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => act(() => root.unmount()));

it("keeps the title start visible with end truncation and no iOS negative margin/fixed width", () => {
  render();
  const title = [...container.querySelectorAll("span")].find(
    (item) => item.textContent === session.title,
  )!;
  expect(title.dataset.lines).toBe("1");
  expect(title.dataset.ellipsis).toBe("tail");
  expect(title.parentElement!.style.marginLeft).toBe("");
  expect(title.parentElement!.style.width).toBe("");
  expect(title.parentElement!.style.minWidth).toBe("0");
  const subtitle = [...container.querySelectorAll("span")].find(
    (item) => item.textContent === "monocode · android-fixes",
  )!;
  expect(subtitle.dataset.ellipsis).toBe("middle");
});

it("shows changes/count and opens the correct working copy", async () => {
  render();
  const badgeText = [...container.querySelectorAll("span")].find(
    (item) => item.textContent === "14",
  )!;
  const badge = badgeText.parentElement!;
  expect(badge.style.top).toBe("0px");
  // The badge sits above the pill but stays within the measured header wrapper.
  const changesBtn = button("Changes, 14 files")!;
  const toolbar = changesBtn.parentElement!.parentElement!;
  expect(badge.parentElement).toBe(toolbar);
  expect(changesBtn.parentElement!.contains(badge)).toBe(false);
  expect(toolbar.style.paddingTop).toBe("6px");
  expect(changesBtn.parentElement!.hasAttribute("data-glass")).toBe(true);
  await click("Changes, 14 files");
  expect(app.push).toHaveBeenCalledWith({
    pathname: "/changes",
    params: {
      projectId: "project",
      worktreePath: "/repo/worktree",
      harness: "codex",
    },
  });
  render(0);
  expect(button("Changes, 0 files")!.textContent).toBe("");
});

it("opens the ellipsis menu and retains copy and settings", async () => {
  render();
  await click("Session actions");
  for (const label of [
    "Rename",
    "Copy Session ID",
    "Settings",
    "Archive",
    "Delete",
  ])
    expect(button(label)).toBeDefined();
  await click("Copy Session ID");
  expect(app.copy).toHaveBeenCalledWith("session");
  await click("Session actions");
  await click("Settings");
  expect(settings).toHaveBeenCalledOnce();
});

it("renames on Android without the iOS-only Alert.prompt", async () => {
  render();
  await click("Session actions");
  await click("Rename");
  const input = container.querySelector("input")!;
  act(() => {
    input.value = "New name";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("Rename");
  expect(app.rename).toHaveBeenCalledWith(session, "New name");
});

it("keeps archive/delete confirmations and returns before removing the session", async () => {
  render();
  for (const action of ["Archive", "Delete"]) {
    await click("Session actions");
    await click(action);
    const buttons = app.alert.mock.lastCall![2] as {
      text: string;
      onPress?: () => void;
    }[];
    expect(app.archive).not.toHaveBeenCalled();
    expect(app.remove).not.toHaveBeenCalled();
    await act(async () =>
      buttons.find((item) => item.text === action)!.onPress!(),
    );
    expect(app.back).toHaveBeenCalled();
    expect(
      action === "Archive" ? app.archive : app.remove,
    ).toHaveBeenCalledWith("session");
    vi.clearAllMocks();
  }
});

it("swaps Changes in place on Android lead chats (strictly 2 buttons) with semantic badges and menu actions", async () => {
  const onOpenAgents = vi.fn();
  const onStopLeadAndAgents = vi.fn();
  const renderLead = (
    orchestration: OrchestrationInfo,
    opts?: { diffSummary?: string; agentsPanelOpen?: boolean; changed?: number },
  ) =>
    act(() =>
      root.render(
        <SessionToolbar
          projectId="project"
          sessionId="lead-1"
          session={session}
          changed={opts?.changed ?? 3}
          diffSummary={opts?.diffSummary}
          orchestration={orchestration}
          agentsPanelOpen={opts?.agentsPanelOpen}
          onOpenAgents={onOpenAgents}
          onStopLeadAndAgents={onStopLeadAndAgents}
          onSettings={settings}
        />,
      ),
    );

  // 1. Blocked state: amber badge with dark text, strictly 2 buttons in glass pill (no Changes toolbar button)
  renderLead(blockedOrch, {
    diffSummary: "3 files · +42 -11",
    agentsPanelOpen: true,
  });
  const glassPill = container.querySelector("[data-glass]")!;
  expect(glassPill.querySelectorAll("button").length).toBe(2);
  expect(button("Changes, 3 files")).toBeUndefined();

  const agentsBtn = button("Agents, 2 agents, 1 needs you")!;
  expect(agentsBtn).toBeDefined();
  expect(agentsBtn.getAttribute("aria-expanded")).toBe("true");
  expect(agentsBtn.querySelector("[data-icon='share']")).not.toBeNull();
  expect(
    agentsBtn.querySelector("[data-icon='share']")?.getAttribute("data-color"),
  ).toBe("rgba(246, 207, 255, 0.92)");
  const blockedBadgeSpan = [...container.querySelectorAll("span")].find(
    (el) => el.textContent === "1",
  )!;
  expect(blockedBadgeSpan.style.color).toBe("#000000");
  expect(blockedBadgeSpan.parentElement!.style.backgroundColor).toBe("#F5A524");

  await act(async () => agentsBtn.click());
  expect(onOpenAgents).toHaveBeenCalledOnce();

  // Open ••• menu: Changes is first with diffSummary subtitle; Stop Lead & All Agents confirms
  await click("Session actions");
  const dialog = container.querySelector("[role='dialog']")!;
  const menuButtons = [...dialog.querySelectorAll("button")].filter(
    (b) => b.getAttribute("aria-label") !== "Close menu",
  );
  expect(menuButtons[0].getAttribute("aria-label")).toBe("Changes");
  expect(menuButtons[0].textContent).toContain("3 files · +42 -11");
  await act(async () => menuButtons[0].click());
  expect(app.push).toHaveBeenCalledWith({
    pathname: "/changes",
    params: { projectId: "project" },
  });

  await click("Session actions");
  await click("Stop Lead & All Agents");
  expect(app.alert).toHaveBeenCalledWith(
    "Stop lead and all agents?",
    "This stops the lead and any running child agents.",
    expect.any(Array),
  );
  const stopButtons = app.alert.mock.lastCall![2] as {
    text: string;
    onPress?: () => void;
  }[];
  await act(async () =>
    stopButtons.find((item) => item.text === "Stop")!.onPress!(),
  );
  expect(onStopLeadAndAgents).toHaveBeenCalledOnce();

  // 2. Working state (no blocked): accent badge with white text
  renderLead(workingOrch, { agentsPanelOpen: false });
  const workingBadgeSpan = [...container.querySelectorAll("span")].find(
    (el) => el.textContent === "2",
  )!;
  expect(workingBadgeSpan.style.color).toBe("#ffffff");
  expect(workingBadgeSpan.parentElement!.style.backgroundColor).toBe("#4c9ef5");

  // 3. Settled state: sticky Orchestrator button remains, NO badge, Stop Lead & All Agents hidden, fallback Changes subtitle
  renderLead(settledOrch, { changed: 0 });
  expect(button("Agents, 1 agent")).toBeDefined();
  expect(button("Changes, 0 files")).toBeUndefined();
  expect(
    [...container.querySelectorAll("span")].find(
      (el) => el.textContent === "1" || el.textContent === "0",
    ),
  ).toBeUndefined();

  await click("Session actions");
  expect(button("Changes")!.textContent).toContain("No changes");
  expect(button("Stop Lead & All Agents")).toBeUndefined();
});

it("renders Android child agent lineage pill with blocked sibling dot and child ••• menu actions", async () => {
  const onLineagePress = vi.fn();
  const onBackToLead = vi.fn();
  const onStop = vi.fn();
  const onClose = vi.fn();

  const renderChild = (busy: boolean, offline = false, hasOtherBlocked = true) =>
    act(() =>
      root.render(
        <>
          <SessionTitle
            title="tests-scout"
            subtitle="monocode · wt/tests-scout"
            lineage={{
              leadTitle: "Auth refactor",
              hasOtherBlocked,
              onPress: onLineagePress,
            }}
          />
          <SessionToolbar
            projectId="project"
            sessionId="ag-tests"
            session={session}
            changed={2}
            orchestration={blockedOrch}
            onOpenAgents={vi.fn()}
            childAgent={{
              name: "tests-scout",
              leadTitle: "Auth refactor",
              busy,
              offline,
              onBackToLead,
              onStop,
              onClose,
            }}
            onSettings={settings}
          />
        </>,
      ),
    );

  renderChild(true, false, true);
  // Child title + lineage pill with amber dot
  expect(container.textContent).toContain("tests-scout");
  const lineageBtn = button("Switch agent or return to Auth refactor")!;
  expect(lineageBtn).toBeDefined();
  expect(lineageBtn.querySelector("[data-icon='share']")).not.toBeNull();
  expect(
    lineageBtn.querySelector("[data-icon='share']")?.getAttribute("data-color"),
  ).toBe("rgba(246, 207, 255, 0.92)");
  expect(lineageBtn.querySelector("[data-icon='chevronDown']")).not.toBeNull();
  expect(
    lineageBtn.querySelector("[data-testid='lineage-blocked-dot']"),
  ).not.toBeNull();
  await act(async () => lineageBtn.click());
  expect(onLineagePress).toHaveBeenCalledOnce();

  // Child toolbar keeps Changes button (NOT swapped to Orchestrator)
  expect(button("Changes, 2 files")).toBeDefined();

  // Child ••• menu has Back to Lead, Stop Agent, Close Agent at top + standard actions below
  await click("Session actions");
  const backBtn = button("Back to Lead")!;
  expect(backBtn.textContent).toContain("Auth refactor");
  expect(button("Stop Agent")).toBeDefined();
  expect(button("Close Agent")).toBeDefined();
  expect(button("Rename")).toBeDefined();
  expect(button("Delete")).toBeDefined();

  await act(async () => backBtn.click());
  expect(onBackToLead).toHaveBeenCalledOnce();

  await click("Session actions");
  await click("Stop Agent");
  expect(onStop).toHaveBeenCalledOnce();

  // Busy Close Agent asks confirmation first
  await click("Session actions");
  await click("Close Agent");
  expect(onClose).not.toHaveBeenCalled();
  expect(app.alert).toHaveBeenCalledWith(
    "Close running agent?",
    "“tests-scout” is still working. Stopping and closing it removes it from the active roster.",
    expect.any(Array),
  );
  const closeButtons = app.alert.mock.lastCall![2] as {
    text: string;
    onPress?: () => void;
  }[];
  await act(async () =>
    closeButtons.find((item) => item.text === "Close Agent")!.onPress!(),
  );
  expect(onClose).toHaveBeenCalledOnce();

  // Offline disables Stop & Close
  renderChild(true, true, false);
  expect(
    container.querySelector("[data-testid='lineage-blocked-dot']"),
  ).toBeNull();
  await click("Session actions");
  expect(button("Stop Agent")!.disabled).toBe(true);
  expect(button("Close Agent")!.disabled).toBe(true);

  // Settled child hides Stop Agent and closes directly without busy prompt
  vi.clearAllMocks();
  renderChild(false, false, false);
  await click("Session actions");
  expect(button("Stop Agent")).toBeUndefined();
  await click("Close Agent");
  expect(app.alert).not.toHaveBeenCalled();
  expect(onClose).toHaveBeenCalledOnce();
});

it("swaps Changes in place on iOS lead chats (strictly 2 right-side items), badges, and menu", async () => {
  app.os = "ios";
  const onOpenAgents = vi.fn();
  const onStopLeadAndAgents = vi.fn();

  const renderIosLead = (
    orchestration: OrchestrationInfo,
    opts?: { diffSummary?: string; agentsPanelOpen?: boolean; changed?: number },
  ) =>
    act(() =>
      root.render(
        <SessionToolbar
          projectId="project"
          sessionId="lead-1"
          session={session}
          changed={opts?.changed ?? 4}
          diffSummary={opts?.diffSummary}
          orchestration={orchestration}
          agentsPanelOpen={opts?.agentsPanelOpen}
          onOpenAgents={onOpenAgents}
          onStopLeadAndAgents={onStopLeadAndAgents}
          onSettings={settings}
        />,
      ),
    );

  // Blocked lead on iOS
  renderIosLead(blockedOrch, {
    diffSummary: "4 files · +142 -38",
    agentsPanelOpen: true,
  });
  const rightBar = container.querySelector("[data-ios-toolbar='right']")!;
  // Strictly 1 button + 1 root menu = 2 right-side items (NEVER 3!)
  expect(rightBar.querySelectorAll("[data-ios-toolbar-button]").length).toBe(1);
  expect(rightBar.querySelectorAll("[data-ios-menu='root']").length).toBe(1);

  const orchBtn = rightBar.querySelector(
    "[data-ios-toolbar-button]",
  ) as HTMLButtonElement;
  expect(orchBtn.dataset.iconProp).toContain("orchestrator-mark.png");
  expect(orchBtn.dataset.renderingMode).toBe("template");
  expect(orchBtn.dataset.tint).toBe("rgba(246, 207, 255, 0.92)");
  expect(orchBtn.getAttribute("aria-pressed")).toBe("true");

  const badge = orchBtn.querySelector("[data-ios-badge]") as HTMLElement;
  expect(badge.textContent).toBe("1");
  expect(badge.dataset.bg).toBe("#F5A524");
  expect(badge.dataset.color).toBe("#000000");

  await act(async () => orchBtn.click());
  expect(onOpenAgents).toHaveBeenCalledOnce();

  // First menu action is Changes with subtitle, and destructive Stop Lead & All Agents is present
  const actions = [
    ...rightBar.querySelectorAll("[data-ios-menu-action]"),
  ] as HTMLButtonElement[];
  expect(actions[0].textContent).toBe("Changes");
  expect(actions[0].dataset.iconProp).toBe("plus.forwardslash.minus");
  expect(actions[0].dataset.subtitle).toBe("4 files · +142 -38");

  const stopAll = actions.find((a) => a.textContent === "Stop Lead & All Agents")!;
  expect(stopAll.dataset.iconProp).toBe("stop.circle");
  expect(stopAll.dataset.destructive).toBe("true");
  await act(async () => stopAll.click());
  expect(app.alert).toHaveBeenCalledWith(
    "Stop lead and all agents?",
    "This stops the lead and any running child agents.",
    expect.any(Array),
  );

  // Working lead on iOS -> accent badge with white text
  renderIosLead(workingOrch, { agentsPanelOpen: false });
  const workingBadge = container.querySelector("[data-ios-badge]") as HTMLElement;
  expect(workingBadge.textContent).toBe("2");
  expect(workingBadge.dataset.bg).toBe("#4c9ef5");
  expect(workingBadge.dataset.color).toBe("#ffffff");

  // Settled lead on iOS -> sticky Orchestrator button with NO badge
  renderIosLead(settledOrch, { changed: 2 });
  expect(container.querySelector("[data-ios-badge]")).toBeNull();
  expect(
    (container.querySelector("[data-ios-toolbar-button]") as HTMLElement)
      .dataset.iconProp,
  ).toContain("orchestrator-mark.png");
});

it("renders iOS child agent lineage header and child ••• actions while keeping Changes button", async () => {
  app.os = "ios";
  const onLineagePress = vi.fn();
  const onBackToLead = vi.fn();
  const onStop = vi.fn();
  const onClose = vi.fn();

  act(() =>
    root.render(
      <>
        <SessionTitle
          title="readme-scout"
          subtitle="monocode · wt/readme-scout"
          lineage={{
            leadTitle: "Auth refactor",
            hasOtherBlocked: true,
            onPress: onLineagePress,
          }}
        />
        <SessionToolbar
          projectId="project"
          sessionId="ag-readme"
          session={session}
          changed={1}
          childAgent={{
            name: "readme-scout",
            leadTitle: "Auth refactor",
            busy: true,
            offline: false,
            onBackToLead,
            onStop,
            onClose,
          }}
          onSettings={settings}
        />
      </>,
    ),
  );

  const leftBar = container.querySelector("[data-ios-toolbar='left']")!;
  const lineageBtn = leftBar.querySelector(
    "button[aria-label='Switch agent or return to Auth refactor']",
  ) as HTMLButtonElement;
  expect(lineageBtn).not.toBeNull();
  expect(
    lineageBtn.querySelector("[data-testid='lineage-blocked-dot']"),
  ).not.toBeNull();
  await act(async () => lineageBtn.click());
  expect(onLineagePress).toHaveBeenCalledOnce();

  const rightBar = container.querySelector("[data-ios-toolbar='right']")!;
  const changesBtn = rightBar.querySelector(
    "[data-ios-toolbar-button]",
  ) as HTMLButtonElement;
  expect(changesBtn.dataset.iconProp).toBe("plus.forwardslash.minus");

  const actions = [
    ...rightBar.querySelectorAll("[data-ios-menu-action]"),
  ] as HTMLButtonElement[];
  expect(actions[0].textContent).toBe("Back to Lead");
  expect(actions[0].dataset.iconProp).toBe("arrow.uturn.backward");
  expect(actions[0].dataset.subtitle).toBe("Auth refactor");
  expect(actions[1].textContent).toBe("Stop Agent");
  expect(actions[1].dataset.iconProp).toBe("stop.circle");
  expect(actions[2].textContent).toBe("Close Agent");
  expect(actions[2].dataset.iconProp).toBe("xmark.circle");
  expect(actions[2].dataset.destructive).toBe("true");
});

it("hides Changes button, badge, and menu item when hideChanges is true on iOS and Android", () => {
  const leadOrch: OrchestrationInfo = {
    enabled: true,
    live: true,
    agents: [
      { sessionId: "a1", name: "api", title: "API", harness: "claude", status: "running" },
    ],
    runningCount: 1,
    blockedCount: 0,
    failedCount: 0,
  };

  // Android non-orchestrated Chats: no Changes button or badge, keeps menu actions.
  app.os = "android";
  act(() =>
    root.render(
      <SessionToolbar
        projectId="~"
        sessionId="chat-1"
        session={session}
        changed={3}
        hideChanges
        onSettings={settings}
      />,
    ),
  );
  expect(container.querySelector('[aria-label^="Changes"]')).toBeNull();
  const androidTrigger = container.querySelector<HTMLButtonElement>(
    '[aria-label="Session actions"]',
  )!;
  act(() => androidTrigger.click());
  expect(container.textContent).not.toContain("Changes");
  expect(container.textContent).toContain("Rename");
  expect(container.textContent).toContain("Settings");
  expect(container.textContent).toContain("Archive");
  expect(container.textContent).toContain("Delete");

  // Android orchestrated Chats: keeps Agents button, still omits Changes from menu.
  act(() =>
    root.render(
      <SessionToolbar
        projectId="~"
        sessionId="chat-2"
        session={session}
        changed={3}
        hideChanges
        orchestration={leadOrch}
        onOpenAgents={vi.fn()}
        onSettings={settings}
      />,
    ),
  );
  expect(container.querySelector('[aria-label^="Agents"]')).not.toBeNull();
  act(() =>
    container
      .querySelector<HTMLButtonElement>('[aria-label="Session actions"]')!
      .click(),
  );
  expect(container.textContent).not.toContain("Changes");

  // iOS non-orchestrated Chats: no Changes toolbar button, keeps menu actions.
  app.os = "ios";
  act(() =>
    root.render(
      <SessionToolbar
        projectId="~"
        sessionId="chat-1"
        session={session}
        changed={3}
        hideChanges
        onSettings={settings}
      />,
    ),
  );
  const rightBar = container.querySelector("[data-ios-toolbar='right']")!;
  expect(rightBar.querySelector("[data-ios-toolbar-button]")).toBeNull();
  const iosActions = [...rightBar.querySelectorAll("[data-ios-menu-action]")].map(
    (node) => node.textContent,
  );
  expect(iosActions).not.toContain("Changes");
  expect(iosActions).toContain("Rename");
  expect(iosActions).toContain("Archive");
  expect(iosActions).toContain("Delete");

  // iOS orchestrated Chats: keeps Orchestrator button & badge, omits Changes menu action.
  act(() =>
    root.render(
      <SessionToolbar
        projectId="~"
        sessionId="chat-2"
        session={session}
        changed={3}
        hideChanges
        orchestration={leadOrch}
        onOpenAgents={vi.fn()}
        onSettings={settings}
      />,
    ),
  );
  expect(container.querySelector("[data-ios-toolbar-button]")).not.toBeNull();
  expect(container.querySelector("[data-ios-badge]")?.textContent).toBe("1");
  const iosLeadActions = [
    ...container.querySelectorAll("[data-ios-menu-action]"),
  ].map((node) => node.textContent);
  expect(iosLeadActions).not.toContain("Changes");
});

it("renders tabular #00D492 / #FF6467 diff counters on SessionTitle when diffTotals are provided", () => {
  app.os = "android";
  act(() =>
    root.render(
      <SessionTitle
        title="Refactor transcript"
        subtitle="monocode · main"
        diffTotals={{ additions: 100, deletions: 217 }}
      />,
    ),
  );
  const addSpan = [...container.querySelectorAll("span")].find(
    (item) => item.textContent === "+100",
  )!;
  const delSpan = [...container.querySelectorAll("span")].find(
    (item) => item.textContent === "-217",
  )!;
  expect(addSpan.style.color).toBe("#00D492");
  expect(delSpan.style.color).toBe("#FF6467");
});
