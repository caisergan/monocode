import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { WorkspacePicker } from "@/features/connection/WorkspacePicker";

const app = vi.hoisted(() => ({
  os: "ios",
  connected: true,
  projects: [] as { id: string; name: string; path: string; isChats?: boolean; color?: string }[],
  monos: [] as { id: string; name: string }[],
  selection: { projectIds: [] as string[], monoIds: [] as string[] },
  select: vi.fn(async () => {}),
}));
vi.mock("expo-haptics", () => ({ selectionAsync: vi.fn() }));
vi.mock("react-native", () => ({
  Platform: { get OS() { return app.os; } },
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  View: ({ children, style }: { children: ReactNode; style?: object }) => <div data-view style={style}>{children}</div>,
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  ScrollView: ({ children, contentContainerStyle, contentInsetAdjustmentBehavior }: {
    children: ReactNode; contentContainerStyle: object; contentInsetAdjustmentBehavior: string;
  }) => <main style={contentContainerStyle} data-insets={contentInsetAdjustmentBehavior}>{children}</main>,
  Pressable: ({ children, onPress, accessibilityLabel }: {
    children: ReactNode; onPress: () => void; accessibilityLabel?: string;
  }) => <button aria-label={accessibilityLabel} onClick={onPress}>{children}</button>,
  ActivityIndicator: () => null,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 24, bottom: 16 }) }));
vi.mock("@/features/connection/ConnectionProvider", () => ({
  useConnection: () => ({
    connected: app.connected,
    selection: app.selection,
    catalog: { projects: app.projects, monos: app.monos },
    select: app.select,
    refresh: vi.fn(),
  }),
  useLinkNoun: () => "desktop",
}));
vi.mock("@/features/connection/PairingScanner", () => ({
  usePairingScanner: () => ({ scan: vi.fn(), paste: vi.fn(), ask: vi.fn(), cameraError: "", elements: null }),
}));
vi.mock("@/features/connection/ConnectScreen", () => ({ connectionStyleSheet: () => ({}) }));
vi.mock("@/features/mascots/PixelMascot", () => ({ MonoMascot: () => null }));
vi.mock("@/features/mascots/ProjectMascot", () => ({ ProjectMascot: () => null }));
vi.mock("@/features/settings/SettingsUI", () => ({ SettingsRow: () => null }));
vi.mock("@/ui/GradualBlur", () => ({ GradualBlur: () => null }));
vi.mock("@/ui/Icon", () => ({ Icon: () => null }));
vi.mock("@/ui/LiquidView", () => ({
  LiquidView: ({
    children,
    onPress,
    accessibilityLabel,
    disabled,
  }: {
    children: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
    disabled?: boolean;
  }) => (
    <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
}));
vi.mock("@/ui/theme", () => ({
  themedStyles: (create: (colors: object) => object) => () => create({}),
  useColors: () => ({ sheet: "black" }), withAlpha: () => "black", radii: { card: 20 },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot>;
afterEach(() => {
  act(() => root.unmount());
  app.os = "ios";
  app.connected = true;
  app.projects = [];
  app.monos = [];
  app.selection = { projectIds: [], monoIds: [] };
  app.select.mockReset().mockResolvedValue(undefined);
});
function render(editing: boolean) {
  const container = document.createElement("div");
  root = createRoot(container);
  act(() => root.render(<WorkspacePicker editing={editing} headerHeight={80} />));
  return container;
}
it("puts the iOS editing scroll view at the screen root, like Settings", () => {
  const container = render(true);
  expect(container.firstElementChild?.tagName).toBe("MAIN");
  expect(container.querySelector("main")?.dataset.insets).toBe("automatic");
  expect(container.querySelector("main")?.style.paddingTop).toBe("4px");
});
it("reserves Android's transparent header height before project rows", () => {
  app.os = "android";
  const container = render(true);
  expect(container.querySelector("main")?.dataset.insets).toBe("never");
  expect(container.querySelector("main")?.style.paddingTop).toBe("92px");
});
it("retains the standalone workspace screen wrapper and safe-area spacing", () => {
  const container = render(false);
  expect(container.firstElementChild?.tagName).toBe("DIV");
  expect(container.querySelector("main")?.style.paddingTop).toBe("72px");
  expect(container.textContent).toContain("Choose later");
  expect(container.textContent).toContain("Open a project or create a mono on your desktop");
});

it("filters Chats out of selectable project cards and lets zero-project hosts continue into Chats", async () => {
  app.projects = [
    { id: "~", name: "Chats", path: "~", isChats: true, color: "#4c9ef5" },
  ];
  const container = render(false);
  expect(container.querySelector('[aria-label="Chats"]')).toBeNull();
  expect(container.textContent).not.toContain("Open a project or create a mono");
  const cta = container.querySelector<HTMLButtonElement>('[aria-label="Save"]')!;
  expect(cta.textContent).toBe("Continue with Chats (~)");
  expect(cta.disabled).toBe(false);

  await act(async () => {
    cta.click();
    await Promise.resolve();
  });
  expect(app.select).toHaveBeenCalledWith({ projectIds: [], monoIds: [] });
});

it("keeps regular projects selectable while hiding Chats from the Projects cards", () => {
  app.projects = [
    { id: "~", name: "Chats", path: "~", isChats: true, color: "#4c9ef5" },
    { id: "repo-1", name: "MonoCode", path: "/work/monocode", color: "#4c9ef5" },
  ];
  const container = render(false);
  expect(container.querySelector('[aria-label="Chats"]')).toBeNull();
  expect(container.querySelector('[aria-label="MonoCode"]')).not.toBeNull();
});
