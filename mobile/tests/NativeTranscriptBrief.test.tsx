import { act, createContext } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DelegatedBriefContext } from "@/features/sessions/DelegatedBriefCard";

// What the native view was handed: the iOS transcript draws the brief card
// itself, from `appearance`, and reports taps on it through `onAction`.
type NativeProps = {
  appearance: string;
  onAction: (event: { nativeEvent: Record<string, unknown> }) => void;
};
const native = vi.hoisted(() => ({ props: null as NativeProps | null }));
const haptics = vi.hoisted(() => ({
  selectionAsync: vi.fn(async () => {}),
  impactAsync: vi.fn(async () => {}),
  ImpactFeedbackStyle: { Light: "light" },
}));

vi.mock("expo", () => ({
  requireNativeView: () => (props: NativeProps) => {
    native.props = props;
    return null;
  },
}));
vi.mock("@/features/connection/nativeLink", () => ({
  hasNativeTranscript: true,
  linkFor: () => ({}),
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("expo-haptics", () => haptics);
vi.mock("expo-sqlite/kv-store", () => ({
  default: { getItemSync: () => null, setItem: vi.fn(async () => {}) },
}));
vi.mock("expo-router", () => ({ useIsFocused: () => true }));
vi.mock("react-native", () => ({
  Keyboard: { dismiss: vi.fn() },
  Linking: { openURL: vi.fn() },
  StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {} },
  View: ({ children }: { children?: unknown }) => <div>{children as never}</div>,
  useWindowDimensions: () => ({ fontScale: 1, scale: 3 }),
}));
vi.mock("react-native-reanimated", () => ({ withTiming: (value: number) => value }));
vi.mock("@/features/connection/ConnectionProvider", () => ({
  useConnection: () => ({ pairing: { desktop: { fingerprint: "desktop" } } }),
}));
vi.mock("@/features/settings/toolCalls", () => ({
  useCollapsedToolCalls: () => [false],
}));
vi.mock("@/features/workspace/WorkspaceProvider", () => ({
  useNativeTranscript: () => ({ pending: [], onStatus: vi.fn() }),
}));
vi.mock("@/features/mascots/pixelMascots", () => ({
  pixelLayers: () => ({ body: [], open: [] }),
}));
vi.mock("@/ui/theme", () => ({
  AccentOverride: createContext(null),
  mix: (a: string) => a,
  useAccent: () => "theme",
  useColors: () => ({ accent: "#4c9ef5", content: "#ebebeb", bubble: "#252525" }),
  useScheme: () => "dark",
  useTheme: () => "classic",
}));
vi.mock("@/ui/usePushedIn", () => ({ usePushStarted: () => true }));
vi.mock("@/features/sessions/EmptySession", () => ({ EmptySession: () => null }));
vi.mock("@/features/sessions/LaunchedSessionCard", () => ({
  useOpenLaunchedSession: () => vi.fn(),
}));
vi.mock("@/features/sessions/MonoCards", () => ({
  MonoMessageActions: createContext(null),
  openDocument: vi.fn(),
  useMonoChoose: () => undefined,
}));
vi.mock("@/features/sessions/Markdown", () => ({
  FileOpener: createContext(undefined),
}));
vi.mock("@/features/sessions/SessionErrorSheet", () => ({
  SessionErrorSheet: () => null,
}));
vi.mock("@/features/sessions/SessionScreen", () => ({
  useJumpToEnd: () => null,
  useSessionLayout: () => ({
    top: 0,
    bottom: 0,
    composerGrowth: 0,
    keyboardOffset: 0,
  }),
}));
vi.mock("@/features/sessions/MessageActionsSheet", () => ({
  MessageActionsSheet: () => null,
}));
vi.mock("@/features/sessions/TurnMetricsSheet", () => ({
  TurnMetricsSheet: () => null,
}));
vi.mock("@/features/sessions/sessionError", () => ({
  useReportSessionError: () => {},
}));
vi.mock("@/features/sessions/transcriptFormat", () => ({
  hasTurnMetrics: () => false,
}));

const { NativeTranscript } = await import("@/features/sessions/NativeTranscript");

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe("native transcript brief", () => {
  let root: ReturnType<typeof createRoot>;
  beforeEach(() => {
    native.props = null;
    vi.clearAllMocks();
    root = createRoot(document.createElement("div"));
  });
  afterEach(() => act(() => root.unmount()));

  const appearance = () => JSON.parse(native.props!.appearance);

  it("hands the native view the lead's brief and opens the lead from its card", () => {
    const onOpenLead = vi.fn();
    const brief: DelegatedBriefContext = {
      leadTitle: "Auth refactor",
      model: "Opus 4.6",
      branch: "wt/tests-scout",
      statusLabel: "Working",
      onOpenLead,
    };
    act(() =>
      root.render(
        <NativeTranscript conversationId="agent-1" delegatedFrom={brief} />,
      ),
    );
    expect(appearance().brief).toEqual({
      lead: "Auth refactor",
      meta: "Opus 4.6 · wt/tests-scout · Working",
      opensLead: true,
    });

    act(() => native.props!.onAction({ nativeEvent: { type: "lead" } }));
    expect(onOpenLead).toHaveBeenCalledOnce();
    expect(haptics.selectionAsync).toHaveBeenCalledOnce();
  });

  it("sends no brief for a chat that isn't an agent's", () => {
    act(() => root.render(<NativeTranscript conversationId="session-1" />));
    expect(appearance().brief).toBeNull();
  });
});
