import {
  act,
  forwardRef,
  useRef,
  type ComponentProps,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Alert } from "react-native";
import { Composer } from "@/features/sessions/Composer";

const runtime = vi.hoisted(() => ({
  os: "android",
  windowWidth: 390,
  offline: false,
  noun: "desktop" as "desktop" | "machine",
  values: [] as { get: () => unknown; set: (value: unknown) => void }[],
  photos: vi.fn(async () => []),
  files: vi.fn(async () => []),
  paste: vi.fn(async () => [] as object[]),
  clipboard: null as ((hasImage: boolean) => void) | null,
  impactAsync: vi.fn(async () => {}),
}));
vi.mock("expo-haptics", () => ({
  impactAsync: runtime.impactAsync,
  ImpactFeedbackStyle: { Light: "light", Medium: "medium", Heavy: "heavy" },
}));
vi.mock("react-native", () => {
  const View = ({
    children,
    style,
  }: {
    children?: ReactNode;
    style?: object;
  }) => <div style={style}>{children}</div>;
  return {
    Platform: {
      get OS() {
        return runtime.os;
      },
    },
    useWindowDimensions: () => ({ width: runtime.windowWidth, height: 844 }),
    View,
    ScrollView: ({
      children,
      style,
      contentContainerStyle,
    }: {
      children?: ReactNode;
      style: object;
      contentContainerStyle: object;
    }) => (
      <div data-scroll style={style}>
        <div style={contentContainerStyle}>{children}</div>
      </div>
    ),
    Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
    ActivityIndicator: ({ color }: { color?: string }) => (
      <span data-testid="activity-indicator" data-color={color} />
    ),
    Image: () => null,
    Alert: { alert: vi.fn() },
    StyleSheet: { absoluteFill: {}, hairlineWidth: 1 },
    Modal: ({
      visible,
      children,
    }: {
      visible: boolean;
      children?: ReactNode;
    }) => (visible ? <section>{children}</section> : null),
    Pressable: ({
      children,
      onPress,
      onLongPress,
      accessibilityLabel,
      accessibilityHint,
      accessibilityState,
      disabled,
      hitSlop,
    }: {
      children?: ReactNode;
      onPress?: () => void;
      onLongPress?: () => void;
      accessibilityLabel?: string;
      accessibilityHint?: string;
      accessibilityState?: { expanded?: boolean; disabled?: boolean; selected?: boolean };
      disabled?: boolean;
      hitSlop?: unknown;
    }) => (
      <button
        aria-label={accessibilityLabel}
        aria-expanded={accessibilityState?.expanded}
        data-hint={accessibilityHint}
        data-hitslop={hitSlop ? JSON.stringify(hitSlop) : undefined}
        onClick={onPress}
        onContextMenu={(event) => {
          event.preventDefault();
          onLongPress?.();
        }}
        disabled={disabled}
      >
        {children}
      </button>
    ),
    TextInput: forwardRef<
      HTMLTextAreaElement,
      {
        value: string;
        placeholder: string;
        editable: boolean;
        onChangeText: (text: string) => void;
        onFocus: () => void;
        onBlur: () => void;
      }
    >((props, ref) => (
      <textarea
        ref={ref}
        value={props.value}
        placeholder={props.placeholder}
        disabled={!props.editable}
        onFocus={props.onFocus}
        onBlur={props.onBlur}
        onInput={(event) => props.onChangeText(event.currentTarget.value)}
      />
    )),
  };
});
vi.mock("@/features/sessions/TypingPostureFocus", () => ({
  TypingPostureFocus: ({ enabled, onEnterTypingPosture }: {
    enabled: boolean; onEnterTypingPosture: () => void;
  }) => <button aria-label="Enter typing posture" disabled={!enabled} onClick={onEnterTypingPosture} />,
}));
vi.mock("react-native-reanimated", () => {
  const transition = { duration: () => ({}) };
  return {
    default: {
      View: ({
        children,
        style,
        pointerEvents,
      }: {
        children?: ReactNode;
        style: object | object[];
        pointerEvents?: string;
      }) => {
        const styles = (Array.isArray(style) ? style : [style]).map((item) =>
          typeof item === "function" ? item() : item,
        );
        return (
          <div
            data-pointer-events={pointerEvents}
            style={Object.assign({}, ...styles)}
          >
            {children}
          </div>
        );
      },
    },
    Easing: { out: () => null, cubic: null },
    FadeIn: transition,
    FadeOut: transition,
    ReduceMotion: { System: "system" },
    useReducedMotion: () => false,
    interpolate: (
      value: number,
      [a, b]: number[],
      [c, d]: number[],
      clamp?: string,
    ) => {
      const fraction = (value - a) / (b - a);
      return (
        c + (d - c) * (clamp ? Math.min(1, Math.max(0, fraction)) : fraction)
      );
    },
    useAnimatedStyle: (fn: () => object) => fn,
    useSharedValue: (initial: unknown) => {
      const ref = useRef<{
        get: () => unknown;
        set: (value: unknown) => void;
      } | null>(null);
      if (!ref.current) {
        let value = initial;
        ref.current = {
          get: () => value,
          set: (next) => {
            value = next;
          },
        };
        runtime.values.push(ref.current);
      }
      return ref.current;
    },
    withSpring: (value: unknown) => value,
    withTiming: (value: unknown) => value,
  };
});
vi.mock("@expo/ui/swift-ui", () => ({
  Button: () => null,
  Host: () => null,
  HStack: () => null,
  Menu: () => null,
  Spacer: () => null,
}));
vi.mock("@expo/ui/swift-ui/modifiers", () => ({
  accessibilityLabel: vi.fn(),
  contentShape: vi.fn(),
  frame: vi.fn(),
  shapes: { circle: vi.fn() },
}));
vi.mock("expo-router", () => ({
  useNavigation: () => ({ addListener: () => () => {} }),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ bottom: 24 }),
}));
vi.mock("react-native-keyboard-controller", () => ({
  useKeyboardState: () => 0,
}));
vi.mock("react-native-svg", () => ({
  default: ({
    children,
    width,
  }: {
    children?: ReactNode;
    width?: number;
  }) => (
    <svg data-context-svg data-size={width !== undefined ? String(width) : undefined}>
      {children}
    </svg>
  ),
  Circle: ({ stroke }: { stroke?: string }) => <circle data-stroke={stroke} />,
}));
vi.mock("@/features/connection/ConnectionNotice", () => ({
  useOffline: () => runtime.offline,
  PulsingDot: () => <i data-testid="pulsing-dot" />,
}));
vi.mock("@/features/connection/ConnectionProvider", () => ({
  useLinkNoun: () => runtime.noun,
}));
vi.mock("@/features/files/FileTypeIcon", () => ({ FileTypeIcon: () => null }));
vi.mock("@/features/sessions/SessionScreen", () => ({
  COMPOSER_INPUT_ID: "composer",
}));
vi.mock("@/features/sessions/ProviderLogo", () => ({
  ProviderLogo: () => null,
}));
vi.mock("@/features/sessions/DictationBar", () => ({
  DictationBar: () => null,
}));
vi.mock("@/features/sessions/dictation", () => ({
  canDictate: () => false,
  insertDictation: vi.fn(),
}));
// The real merge, restore and limits; only what reaches native code is stood in for.
vi.mock("expo-clipboard", () => ({}));
vi.mock("expo-file-system", () => ({}));
vi.mock("expo-image-manipulator", () => ({}));
vi.mock("expo-image-picker", () => ({}));
vi.mock("@/features/sessions/attachments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/sessions/attachments")>();
  return {
    ...actual,
    pickPhotos: runtime.photos,
    pickFiles: runtime.files,
    pasteImage: runtime.paste,
    watchClipboardImage: (onChange: (hasImage: boolean) => void) => {
      runtime.clipboard = onChange;
      return () => {
        runtime.clipboard = null;
      };
    },
  };
});
vi.mock("@/ui/Icon", () => ({
  Icon: ({ name, color }: { name: string; color?: string }) => (
    <span data-icon={name} data-color={color} />
  ),
}));
vi.mock("@/ui/LiquidView", () => ({ LiquidView: () => null }));
vi.mock("@/ui/theme", () => {
  const colors = {
    content: "#EBEBEB",
    muted: "#A1A6B2",
    faint: "#737782",
    sheet: "#121318",
    surfaceRaised: "#1A1C22",
    accent: "#F4F5F7",
    caution: "#F5A524",
    signalCrimson: "#FF5454",
    thermalUltra: "#B78BFA",
    orchFg: "rgba(246, 207, 255, 0.92)",
    orchFill: "rgba(246, 207, 255, 0.11)",
    orchBorder: "rgba(246, 207, 255, 0.28)",
    inkFill03: "rgba(235, 235, 235, 0.03)",
    inkFill04: "rgba(235, 235, 235, 0.04)",
    inkFill06: "rgba(235, 235, 235, 0.06)",
    inkFill10: "rgba(235, 235, 235, 0.10)",
    inkFill20: "rgba(235, 235, 235, 0.20)",
    fill: "rgba(235, 235, 235, 0.06)",
    stroke: "rgba(235, 235, 235, 0.08)",
    selection: "rgba(235, 235, 235, 0.10)",
    inverse: "#07080A",
    inverseSurface: "#F4F5F7",
    deletions: "#FF6467",
  };
  return {
    useColors: () => colors,
    useScheme: () => "dark",
    radii: { pill: 999, card: 20, ledge: 14, row: 12, chip: 8, sheet: 28, panel: 30 },
    TABULAR_NUMS: { fontVariant: ["tabular-nums"] },
    contentAlpha: (scheme: string, alpha: number) =>
      scheme === "dark" ? `rgba(235, 235, 235, ${alpha})` : `rgba(14, 16, 21, ${alpha})`,
    withAlpha: (hex: string, alpha: number) => `${hex}/${alpha}`,
    themedStyles: (fn: (c: typeof colors) => object) => () => fn(colors),
  };
});

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const model = vi.fn();
const send = vi.fn();
const stop = vi.fn(async () => {});
const render = (
  active = true,
  props: Partial<ComponentProps<typeof Composer>> = {},
) =>
  act(() =>
    root.render(
      <Composer
        active={active}
        context="Project"
        branch="main"
        model="GPT"
        onModelPress={model}
        onSend={send}
        busy
        onStop={stop}
        {...props}
      />,
    ),
  );
const button = (label: string) =>
  container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
const type = (text: string) => {
  const input = container.querySelector("textarea")!;
  act(() => {
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return input;
};
const modelTouches = () =>
  button("Model: GPT").parentElement!.style.pointerEvents;
beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  runtime.os = "android";
  runtime.windowWidth = 390;
  runtime.offline = false;
  runtime.noun = "desktop";
  runtime.values = [];
  vi.clearAllMocks();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("excludes the hidden model from Android touches, then permits only its control after expansion", async () => {
  render();
  expect(modelTouches()).toBe("none");
  const input = container.querySelector("textarea")!;
  act(() => input.focus());
  expect(document.activeElement).toBe(input);
  render();
  expect(modelTouches()).toBe("box-none");
  act(() => input.blur());
  render();
  expect(modelTouches()).toBe("none");
  act(() => input.focus());
  act(() => {
    input.value = "Hello";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(input.value).toBe("Hello");
  expect(model).not.toHaveBeenCalled();
  act(() => input.blur());
  render();
  expect(modelTouches()).toBe("box-none");
  act(() => button("Model: GPT").click());
  expect(model).toHaveBeenCalledOnce();
  await act(async () => button("Send").click());
  expect(send).toHaveBeenCalledWith("Hello", []);
  expect(modelTouches()).toBe("none");
});

it("blocks model hits throughout a morph and dictation, settles on spring tail, and fires Medium haptic on Stop", () => {
  render();
  // Shared values: focused, morph progress, dictation progress.
  for (const progress of [0, 0.2, 0.8, 0.94]) {
    runtime.values[1].set(progress);
    render();
    expect(modelTouches()).toBe("none");
  }
  // Asymptotic spring tail (> 0.95) permits touches immediately so early taps aren't swallowed.
  runtime.values[1].set(0.96);
  render();
  expect(modelTouches()).toBe("box-none");

  runtime.values[1].set(1);
  runtime.values[2].set(0.2);
  render();
  expect(modelTouches()).toBe("none");
  runtime.values[2].set(0);
  render();
  act(() => button("Stop").click());
  expect(runtime.impactAsync).toHaveBeenCalledWith("medium");
  expect(stop).toHaveBeenCalledOnce();
});

it("keeps the iOS hit-testing styles unchanged", () => {
  runtime.os = "ios";
  render();
  expect(modelTouches()).toBe("");
});

it("opens a content-sized attachment menu with safe-area padding and retains both actions", async () => {
  render();
  await act(async () => button("Add photos or files").click());
  const scroll = container.querySelector<HTMLElement>("[data-scroll]")!;
  expect(scroll.style.flexGrow).toBe("0");
  expect(scroll.parentElement!.style.maxHeight).toBe("80%");
  expect((scroll.firstElementChild as HTMLElement).style.paddingBottom).toBe(
    "40px",
  );
  await act(async () =>
    [...container.querySelectorAll("button")]
      .find((item) => item.textContent === "Photo Library")!
      .click(),
  );
  expect(runtime.photos).toHaveBeenCalledWith(10);
  expect(container.querySelector("section")).toBeNull();
  await act(async () => button("Add photos or files").click());
  await act(async () =>
    [...container.querySelectorAll("button")]
      .find((item) => item.textContent === "Files")!
      .click(),
  );
  expect(runtime.files).toHaveBeenCalledWith(10);
});

// The native observer handles posture transitions; the composer focuses its
// existing input, preserving its draft and leaving inactive routes alone.
it("focuses the existing draft on typing posture only for the active route", () => {
  render();
  const input = container.querySelector("textarea")!;
  act(() => {
    input.value = "Unsent draft";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => button("Enter typing posture").click());
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe("Unsent draft");
  act(() => input.blur());
  render(false);
  act(() => button("Enter typing posture").click());
  expect(document.activeElement).not.toBe(input);
  expect(input.value).toBe("Unsent draft");
});

it("keeps the field open while the desktop is away and holds the message until it is back", async () => {
  runtime.offline = true;
  render();
  const input = container.querySelector("textarea")!;
  expect(input.disabled).toBe(false);
  expect(input.placeholder).toBe("Reconnecting to desktop…");
  expect(container.querySelector('[data-testid="pulsing-dot"]')).toBeNull();

  type("Written on the train");
  expect(input.value).toBe("Written on the train");
  expect(button("Send").disabled).toBe(true);
  expect(container.querySelector('[data-testid="pulsing-dot"]')).not.toBeNull();
  act(() => button("Send").click());
  expect(send).not.toHaveBeenCalled();
  expect(input.value).toBe("Written on the train");

  runtime.offline = false;
  render();
  expect(button("Send").disabled).toBe(false);
  expect(container.querySelector('[data-testid="pulsing-dot"]')).toBeNull();
  await act(async () => button("Send").click());
  expect(send).toHaveBeenCalledWith("Written on the train", []);
});

it("names the machine it waits for on a machine connection", () => {
  runtime.offline = true;
  runtime.noun = "machine";
  render();
  expect(container.querySelector("textarea")!.placeholder).toBe("Reconnecting to machine…");
});

it("can't stop a turn while the desktop is away, but dictation still works", () => {
  runtime.offline = true;
  render();
  expect(button("Stop").disabled).toBe(true);
  act(() => button("Stop").click());
  expect(stop).not.toHaveBeenCalled();

  render(true, { busy: false });
  expect(button("Dictate").disabled).toBe(false);
});

it("leaves a session's error for when the desktop is back, so it can't lock the field", () => {
  runtime.offline = true;
  const notice = { text: "Turn failed", dismiss: vi.fn() };
  render(true, { notice });
  expect(container.querySelector("textarea")!.disabled).toBe(false);
  expect(container.textContent).not.toContain("Turn failed");

  runtime.offline = false;
  render(true, { notice });
  expect(container.querySelector("textarea")!.disabled).toBe(true);
  expect(container.textContent).toContain("Turn failed");
});

it("offers to paste a copied image and holds it as a picked photo", async () => {
  const pasted = { id: "p", name: "Pasted image.png", mimeType: "image/png", size: 3, uri: "file:///p.png", data: "AAA" };
  runtime.paste.mockResolvedValueOnce([pasted]);
  render();
  const menuItems = () => [...container.querySelectorAll("button")].map((item) => item.textContent);
  await act(async () => button("Add photos or files").click());
  expect(menuItems()).not.toContain("Paste Image");
  await act(async () => button("Add photos or files").click());

  act(() => runtime.clipboard!(true));
  await act(async () => button("Add photos or files").click());
  expect(menuItems()).toContain("Paste Image");
  await act(async () =>
    [...container.querySelectorAll("button")].find((item) => item.textContent === "Paste Image")!.click(),
  );
  expect(runtime.paste).toHaveBeenCalledWith(10);
  // The same strip as a picked photo, and sent with the message.
  expect(button("Remove Pasted image.png")).toBeTruthy();
  await act(async () => button("Send").click());
  expect(send).toHaveBeenCalledWith("", [pasted]);

  act(() => runtime.clipboard!(false));
  await act(async () => button("Add photos or files").click());
  expect(menuItems()).not.toContain("Paste Image");
});

it("keeps every image when a second pick lands while the first paste is pending", async () => {
  let releaseFirst!: (picked: object[]) => void;
  runtime.paste
    .mockReturnValueOnce(new Promise<object[]>((resolve) => (releaseFirst = resolve)))
    .mockResolvedValueOnce([chip("B.png")]);
  runtime.photos.mockResolvedValueOnce([chip("C.jpg")] as never);
  render();
  act(() => runtime.clipboard!(true));
  // The first waits, as on iOS's "Allow Paste" prompt; a second paste and a photo land meanwhile.
  await choose("Paste Image");
  await choose("Paste Image");
  await choose("Photo Library");
  await act(async () => releaseFirst([chip("A.png")]));
  expect(button("Remove A.png")).toBeTruthy();
  expect(button("Remove B.png")).toBeTruthy();
  expect(button("Remove C.jpg")).toBeTruthy();
});

const chip = (name: string, data = "AAA") => ({
  id: name,
  name,
  mimeType: "image/png",
  size: 3,
  uri: `file:///${name}`,
  data,
});
const choose = async (label: string) => {
  await act(async () => button("Add photos or files").click());
  await act(async () =>
    [...container.querySelectorAll("button")].find((item) => item.textContent === label)!.click(),
  );
};
const held = () =>
  [...container.querySelectorAll("button")]
    .map((item) => item.getAttribute("aria-label") ?? "")
    .filter((label) => label.startsWith("Remove "))
    .map((label) => label.slice("Remove ".length));
/** A send the desktop hasn't answered yet; `fail` is its answer. */
const pendingSend = () => {
  let fail!: (reason: Error) => void;
  send.mockReturnValueOnce(new Promise<void>((_, reject) => (fail = reject)));
  return (reason: Error) => fail(reason);
};

it("removes a pasted image from the strip", async () => {
  runtime.paste.mockResolvedValueOnce([chip("A.png")]);
  render();
  act(() => runtime.clipboard!(true));
  await choose("Paste Image");
  expect(held()).toEqual(["A.png"]);
  act(() => button("Remove A.png").click());
  expect(held()).toEqual([]);
});

it("keeps a failed send's images alongside one pasted while it was sending", async () => {
  runtime.paste.mockResolvedValueOnce([chip("A.png")]).mockResolvedValueOnce([chip("B.png")]);
  render(true, { busy: false });
  act(() => runtime.clipboard!(true));
  await choose("Paste Image");
  type("Look at this");
  const fail = pendingSend();
  await act(async () => button("Send").click());
  expect(send).toHaveBeenCalledWith("Look at this", [chip("A.png")]);
  expect(held()).toEqual([]);
  await choose("Paste Image");
  expect(held()).toEqual(["B.png"]);
  await act(async () => fail(new Error("Desktop went away")));
  // The text's image first, then the new one, each once.
  expect(held()).toEqual(["A.png", "B.png"]);
  expect(container.querySelector("textarea")!.value).toBe("Look at this");
  expect(Alert.alert).toHaveBeenCalledWith("Message not sent", "Desktop went away");
  // Both go with the retry.
  send.mockResolvedValueOnce(undefined);
  await act(async () => button("Send").click());
  expect(send).toHaveBeenLastCalledWith("Look at this", [chip("A.png"), chip("B.png")]);
});

it("keeps a failed send's full set and says which image pasted meanwhile didn't fit", async () => {
  const ten = Array.from({ length: 10 }, (_, i) => chip(`${i}.png`));
  runtime.photos.mockResolvedValueOnce(ten as never);
  runtime.paste.mockResolvedValueOnce([chip("Late.png")]);
  render(true, { busy: false });
  await choose("Photo Library");
  expect(held()).toHaveLength(10);
  const fail = pendingSend();
  await act(async () => button("Send").click());
  act(() => runtime.clipboard!(true));
  await choose("Paste Image");
  await act(async () => fail(new Error("Desktop went away")));
  expect(held()).toEqual(ten.map((item) => item.name));
  expect(Alert.alert).toHaveBeenCalledWith(
    "Message not sent",
    expect.stringMatching(/^Desktop went away\n\nA message can carry up to 10 files.*Late\.png.*was removed\.$/s),
  );
});

it("drops an image pasted meanwhile that would take the restored message past the size limit", async () => {
  const big = (name: string) => chip(name, "A".repeat(10 * 1024 * 1024));
  runtime.photos.mockResolvedValueOnce([big("One.png"), big("Two.png")] as never);
  runtime.paste.mockResolvedValueOnce([big("Three.png")]);
  render(true, { busy: false });
  await choose("Photo Library");
  const fail = pendingSend();
  await act(async () => button("Send").click());
  act(() => runtime.clipboard!(true));
  await choose("Paste Image");
  expect(held()).toEqual(["Three.png"]);
  await act(async () => fail(new Error("Desktop went away")));
  expect(held()).toEqual(["One.png", "Two.png"]);
  expect(Alert.alert).toHaveBeenCalledWith("Message not sent", expect.stringContaining("Three.png"));
});

it("uses useLinkNoun in the offline Send hint and shows queue placeholder when canSteer is false", () => {
  runtime.offline = true;
  runtime.noun = "machine";
  render(true, { busy: false });
  type("Draft while offline");
  expect(button("Send").dataset.hint).toBe("Available once your machine reconnects");

  runtime.offline = false;
  render(true, { busy: true, canSteer: false });
  expect(container.querySelector("textarea")!.placeholder).toBe("Queue a follow-up…");

  render(true, { busy: true, canSteer: true });
  expect(container.querySelector("textarea")!.placeholder).toBe("Send a follow-up…");
});

it("cycles composer modes via the mode chip and shows active Orchestrator pill on leads", () => {
  const onModeChange = vi.fn();
  render(true, { mode: "default", onModeChange });
  act(() => button("Composer mode: Default").click());
  expect(onModeChange).toHaveBeenCalledWith("orchestrator");

  render(true, { mode: "orchestrator", onModeChange });
  act(() => button("Composer mode: Orchestrator").click());
  expect(onModeChange).toHaveBeenCalledWith("plan");

  render(true, { mode: "plan", onModeChange });
  act(() => button("Composer mode: Plan").click());
  expect(onModeChange).toHaveBeenCalledWith("default");

  const onOrchestratorPress = vi.fn();
  render(true, { orchestratorActive: true, onOrchestratorPress });
  act(() => button("Orchestrator active, open agents").click());
  expect(onOrchestratorPress).toHaveBeenCalledOnce();
});

it("announces fast mode and full access on the model pill and fires long-press quick switch", () => {
  const onModelLongPress = vi.fn();
  render(true, {
    effort: "Max",
    effortWarm: "max",
    fast: true,
    fullAccess: true,
    onModelLongPress,
  });
  const pill = button("Model: GPT, Max effort, fast mode, full access");
  expect(pill).toBeTruthy();
  act(() => {
    pill.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  });
  expect(onModelLongPress).toHaveBeenCalledOnce();
  // Negative constraints: ZERO Fast toggle control and ZERO automation flash icon inside Composer.
  expect(container.querySelector('[data-icon="automation"]')).toBeNull();
  expect(container.textContent).not.toContain("/btw");
});

it("shows the inline resting Model Selector pill left of Mic/Send, supports tap and long-press, and hides in compact mode", () => {
  const onModelLongPress = vi.fn();
  render(true, { busy: false, model: "Opus 5.5", onModelLongPress });

  const inlinePill = button("Current model: Opus 5.5");
  expect(inlinePill).toBeTruthy();
  expect(inlinePill.dataset.hitslop).toBe(
    JSON.stringify({ top: 7, bottom: 7, left: 4, right: 4 }),
  );
  // Resting capsule (progress < 0.05) permits touches on Android.
  expect(inlinePill.parentElement!.style.pointerEvents).toBe("box-none");

  act(() => inlinePill.click());
  expect(model).toHaveBeenCalledOnce();

  act(() => {
    inlinePill.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  });
  expect(onModelLongPress).toHaveBeenCalledOnce();

  // Focusing expands Composer and blocks touches on the faded inline resting pill on Android.
  const input = container.querySelector("textarea")!;
  act(() => input.focus());
  render(true, { busy: false, model: "Opus 5.5", onModelLongPress });
  expect(button("Current model: Opus 5.5").parentElement!.style.pointerEvents).toBe("none");

  // Compact mode omits the inline model pill completely.
  render(true, { busy: false, model: "Opus 5.5", compact: true });
  expect(container.querySelector('[aria-label^="Current model:"]')).toBeNull();
});

it("renders expanded top collapse chevron, optional slash trigger, access lock pill, and fuchsia-tinted Orchestrator share icon with zero duplicate ContextMeter", () => {
  const onSlashPress = vi.fn();
  const onAccessPress = vi.fn();
  const onOrchestratorPress = vi.fn();
  render(true, {
    busy: false,
    onSlashPress,
    slashOpen: true,
    accessLabel: "Auto-edit",
    onAccessPress,
    fullAccess: false,
    orchestratorActive: true,
    onOrchestratorPress,
  });

  // Top context strip has Git branch icon and collapse chevron only (no duplicate ContextMeter).
  expect(button("Collapse composer")).toBeTruthy();
  expect(container.querySelector('[data-icon="branch"]')).not.toBeNull();
  expect(container.textContent).not.toContain("context");

  // Optional [/] slash trigger fires onSlashPress.
  act(() => button("Slash commands").click());
  expect(onSlashPress).toHaveBeenCalledOnce();

  // Access pill renders lock icon and fires onAccessPress.
  expect(container.querySelector('[data-icon="lock"]')).not.toBeNull();
  act(() => button("Access: Auto-edit").click());
  expect(onAccessPress).toHaveBeenCalledOnce();

  // Orchestrator active badge uses exact `share` icon tinted in #F6CFFF orchFg.
  const shareIcon = container.querySelector('[data-icon="share"]');
  expect(shareIcon).not.toBeNull();
  expect(shareIcon!.getAttribute("data-color")).toBe("rgba(246, 207, 255, 0.92)");
});

it("renders secondary selector controls in a dedicated scrollable strip separate from modelPill and blocks pointerEvents while collapsed on both iOS and Android", () => {
  const props = {
    busy: false,
    onSlashPress: vi.fn(),
    accessLabel: "Supervised",
    onAccessPress: vi.fn(),
    mode: "orchestrator" as const,
    onModeChange: vi.fn(),
  };

  for (const os of ["ios", "android"] as const) {
    runtime.os = os;
    render(true, props);

    const modelContainer = button("Model: GPT").parentElement!;
    const slashBtn = button("Slash commands");
    const accessBtn = button("Access: Supervised");
    const modeBtn = button("Composer mode: Orchestrator");

    // Model pill owns the primary bottom center band without secondary controls.
    expect(modelContainer.contains(slashBtn)).toBe(false);
    expect(modelContainer.contains(accessBtn)).toBe(false);
    expect(modelContainer.contains(modeBtn)).toBe(false);

    // Secondary controls live inside their own horizontal ScrollView strip.
    const stripScroll = slashBtn.closest<HTMLElement>("[data-scroll]")!;
    expect(stripScroll).not.toBeNull();
    expect(stripScroll.contains(accessBtn)).toBe(true);
    expect(stripScroll.contains(modeBtn)).toBe(true);
    expect(stripScroll.contains(button("Model: GPT"))).toBe(false);

    const stripOuter = stripScroll.parentElement!;
    // Collapsed: blocks touches on both iOS and Android so LiveSessions above isn't shadowed.
    expect(stripOuter.style.pointerEvents).toBe("none");

    // Expanding permits touches on the secondary strip controls.
    const input = container.querySelector("textarea")!;
    act(() => input.focus());
    render(true, props);
    expect(stripOuter.style.pointerEvents).toBe("box-none");

    // During dictation, the secondary strip blocks touches again.
    runtime.values[2].set(0.5);
    render(true, props);
    expect(stripOuter.style.pointerEvents).toBe("none");
    runtime.values[2].set(0);

    // Blurring folds back and blocks touches again.
    act(() => input.blur());
    render(true, props);
    expect(stripOuter.style.pointerEvents).toBe("none");
  }
});

it("shows a calm disabled Sending button while onSend is in flight and restores Dictate once settled", async () => {
  let finishSend!: () => void;
  send.mockReturnValueOnce(new Promise<void>((resolve) => (finishSend = resolve)));

  render(true, { busy: false });
  expect(button("Dictate")).toBeTruthy();

  type("Start a new session");
  expect(button("Send")).toBeTruthy();

  await act(async () => button("Send").click());
  expect(send).toHaveBeenCalledWith("Start a new session", []);

  // While onSend is pending, trailing action stays on disabled Sending instead of flashing Dictate.
  expect(button("Dictate")).toBeNull();
  const sendingBtn = button("Sending");
  expect(sendingBtn).toBeTruthy();
  expect(sendingBtn.disabled).toBe(true);
  expect(sendingBtn.querySelector('[data-testid="activity-indicator"]')).not.toBeNull();

  await act(async () => finishSend());
  expect(button("Sending")).toBeNull();
  expect(button("Dictate")).toBeTruthy();
});

it("renders collapsed iconOnly context ring and expanded controls-strip pill, respects pointerEvents, and omits when absent or compact", () => {
  const onContextPress = vi.fn();
  const contextUsage = { used: 420_000, window: 1_000_000 };

  // Baseline without contextUsage renders no context buttons and measures baseline input right inset.
  render(true, { busy: false });
  expect(container.querySelector('[aria-label^="Context window"]')).toBeNull();
  const baseInputRight = Number.parseFloat(
    container.querySelector("textarea")!.parentElement!.style.right,
  );

  // With contextUsage + onContextPress: both collapsed iconOnly ring and expanded 42% pill render.
  render(true, {
    busy: false,
    contextUsage,
    contextOpen: true,
    onContextPress,
  });

  const contextButtons = [
    ...container.querySelectorAll<HTMLButtonElement>(
      '[aria-label="Context window 42% used"]',
    ),
  ];
  expect(contextButtons).toHaveLength(2);

  const collapsedRingBtn = contextButtons.find((btn) => !btn.closest("[data-scroll]"))!;
  const expandedPillBtn = contextButtons.find((btn) => !!btn.closest("[data-scroll]"))!;
  expect(collapsedRingBtn).toBeTruthy();
  expect(expandedPillBtn).toBeTruthy();

  // Collapsed ring is icon-only (15pt SVG ring, no % text); expanded pill shows "42%" (14pt SVG ring).
  expect(collapsedRingBtn.textContent).toBe("");
  expect(collapsedRingBtn.querySelector("[data-context-svg]")?.getAttribute("data-size")).toBe("15");
  expect(expandedPillBtn.textContent).toBe("42%");
  expect(expandedPillBtn.querySelector("[data-context-svg]")?.getAttribute("data-size")).toBe("14");
  expect(collapsedRingBtn.getAttribute("aria-expanded")).toBe("true");
  expect(expandedPillBtn.getAttribute("aria-expanded")).toBe("true");

  // Collapsed input reserves extra 32pt (28pt ring + 4pt gap) so placeholder never collides with the ring.
  const inputWithContextRight = Number.parseFloat(
    container.querySelector("textarea")!.parentElement!.style.right,
  );
  expect(inputWithContextRight).toBe(baseInputRight + 32);

  // Collapsed state: iconOnly ring accepts touches on Android; expanded strip blocks touches.
  const stripOuter = expandedPillBtn.closest<HTMLElement>("[data-scroll]")!.parentElement!;
  expect(collapsedRingBtn.parentElement!.style.pointerEvents).toBe("box-none");
  expect(stripOuter.style.pointerEvents).toBe("none");

  act(() => collapsedRingBtn.click());
  expect(onContextPress).toHaveBeenCalledTimes(1);

  // Expanded state: iconOnly ring blocks touches; expanded strip accepts touches.
  const input = container.querySelector("textarea")!;
  act(() => input.focus());
  render(true, {
    busy: false,
    contextUsage,
    contextOpen: false,
    onContextPress,
  });
  const expandedButtons = [
    ...container.querySelectorAll<HTMLButtonElement>(
      '[aria-label="Context window 42% used"]',
    ),
  ];
  const collapsedAfterFocus = expandedButtons.find((btn) => !btn.closest("[data-scroll]"))!;
  const expandedAfterFocus = expandedButtons.find((btn) => !!btn.closest("[data-scroll]"))!;
  expect(collapsedAfterFocus.parentElement!.style.pointerEvents).toBe("none");
  expect(
    expandedAfterFocus.closest<HTMLElement>("[data-scroll]")!.parentElement!.style.pointerEvents,
  ).toBe("box-none");

  act(() => expandedAfterFocus.click());
  expect(onContextPress).toHaveBeenCalledTimes(2);

  // Absent when contextUsage is null or compact is true.
  render(true, { busy: false, contextUsage: null, onContextPress });
  expect(container.querySelector('[aria-label^="Context window"]')).toBeNull();

  render(true, { busy: false, contextUsage, onContextPress, compact: true });
  expect(container.querySelector('[aria-label^="Context window"]')).toBeNull();
});

it("keeps >=110pt TextInput width and concise non-clipping placeholders on 375pt phones when model and context ring coexist", () => {
  const onContextPress = vi.fn();
  const contextUsage = { used: 250_000, window: 1_000_000 };
  runtime.windowWidth = 375;

  render(true, { busy: false, contextUsage, onContextPress });
  const outer = container.firstElementChild as HTMLElement;
  const inputSlot = container.querySelector("textarea")!.parentElement!;
  const marginHorizontal = Number.parseFloat(outer.style.marginLeft || outer.style.margin || "0");
  const left = Number.parseFloat(inputSlot.style.left);
  const right = Number.parseFloat(inputSlot.style.right);
  const availableInputWidth = runtime.windowWidth - marginHorizontal * 2 - left - right;
  expect(availableInputWidth).toBeGreaterThanOrEqual(110);
  expect(container.querySelector("textarea")!.placeholder).toBe("Ask…");

  render(true, { busy: true, canSteer: true, contextUsage, onContextPress });
  expect(container.querySelector("textarea")!.placeholder).toBe("Follow up…");

  render(true, { busy: true, canSteer: false, contextUsage, onContextPress });
  expect(container.querySelector("textarea")!.placeholder).toBe("Queue…");

  // Wider phones (>= 410pt) keep the full placeholders.
  runtime.windowWidth = 430;
  render(true, { busy: false, contextUsage, onContextPress });
  expect(container.querySelector("textarea")!.placeholder).toBe("Ask, build…");

  render(true, { busy: true, canSteer: true, contextUsage, onContextPress });
  expect(container.querySelector("textarea")!.placeholder).toBe("Send a follow-up…");

  render(true, { busy: true, canSteer: false, contextUsage, onContextPress });
  expect(container.querySelector("textarea")!.placeholder).toBe("Queue a follow-up…");
});

it("disables the resting context ring when blocked on both iOS and Android and aligns controlsRow cleanly below the expanded input", () => {
  const onContextPress = vi.fn();
  const contextUsage = { used: 420_000, window: 1_000_000 };
  const notice = { text: "Turn failed", dismiss: vi.fn() };

  for (const os of ["ios", "android"] as const) {
    runtime.os = os;
    onContextPress.mockClear();

    render(true, {
      busy: false,
      contextUsage,
      onContextPress,
      notice,
    });
    const collapsedRing = [
      ...container.querySelectorAll<HTMLButtonElement>(
        '[aria-label="Context window 42% used"]',
      ),
    ].find((btn) => !btn.closest("[data-scroll]"))!;
    expect(collapsedRing).toBeTruthy();
    expect(collapsedRing.disabled).toBe(true);
    expect(collapsedRing.parentElement!.getAttribute("data-pointer-events")).toBe("none");
    act(() => collapsedRing.click());
    expect(onContextPress).not.toHaveBeenCalled();
  }

  // Expanded controlsRow sits at bottom: 50 (top 84), matching expanded inputStyle bottom: 84 with minHeight 100% content centering.
  render(true, {
    busy: false,
    contextUsage,
    onContextPress,
    notice: null,
  });
  const input = container.querySelector("textarea")!;
  act(() => input.focus());
  render(true, {
    busy: false,
    contextUsage,
    onContextPress,
    notice: null,
  });
  const expandedRing = [
    ...container.querySelectorAll<HTMLButtonElement>(
      '[aria-label="Context window 42% used"]',
    ),
  ].find((btn) => !!btn.closest("[data-scroll]"))!;
  const stripScroll = expandedRing.closest<HTMLElement>("[data-scroll]")!;
  const stripOuter = stripScroll.parentElement!;
  const stripContent = stripScroll.firstElementChild as HTMLElement;
  expect(stripOuter.style.bottom).toBe("50px");
  expect(stripOuter.style.height).toBe("34px");
  expect(stripContent.style.minHeight).toBe("100%");
  expect(container.querySelector("textarea")!.parentElement!.style.bottom).toBe("84px");
});
