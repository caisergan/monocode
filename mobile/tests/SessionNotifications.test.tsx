import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  SessionNotifications,
  useNotificationsBlocked,
} from "@/features/notifications/SessionNotifications";

const state = vi.hoisted(() => ({
  os: "android",
  appState: "active",
  paired: true,
  enabled: true,
  push: false,
  sessions: [] as {
    id: string;
    projectId: string;
    busy: boolean;
    waiting: string | null;
    orchestration?: object;
    agentOf?: { sessionId: string; name: string; title?: string };
  }[],
  agentSessions: [] as {
    id: string;
    projectId: string;
    busy: boolean;
    waiting: string | null;
    agentOf?: { sessionId: string; name: string; title?: string };
  }[],
  lastResponse: null as {
    actionIdentifier: string;
    notification: {
      request: {
        identifier: string;
        content: { data?: Record<string, unknown> };
      };
    };
  } | null,
  routerPush: vi.fn(),
  clearLastResponse: vi.fn(),
  settings: { status: "undetermined", canAskAgain: true } as {
    status: string;
    canAskAgain: boolean;
    granted?: boolean;
    ios?: { status: number };
  },
  onAppState: undefined as ((next: string) => void) | undefined,
  getPermissions: vi.fn(),
  requestPermissions: vi.fn(),
  setChannel: vi.fn(),
  schedule: vi.fn(),
  pushToken: vi.fn(),
  command: vi.fn(),
}));

vi.mock("react-native", () => ({
  Platform: { get OS() { return state.os; } },
  AppState: {
    get currentState() { return state.appState; },
    addEventListener: (_event: string, listener: (next: string) => void) => {
      state.onAppState = listener;
      return { remove: vi.fn() };
    },
  },
}));
vi.mock("expo-notifications", () => ({
  setNotificationHandler: vi.fn(),
  getPermissionsAsync: state.getPermissions,
  requestPermissionsAsync: state.requestPermissions,
  setNotificationChannelAsync: state.setChannel,
  scheduleNotificationAsync: state.schedule,
  getExpoPushTokenAsync: state.pushToken,
  useLastNotificationResponse: () => state.lastResponse,
  clearLastNotificationResponseAsync: state.clearLastResponse,
  DEFAULT_ACTION_IDENTIFIER: "default",
  AndroidImportance: { DEFAULT: 3 },
  IosAuthorizationStatus: { NOT_DETERMINED: 0 },
}));
vi.mock("expo-router", () => ({ router: { push: state.routerPush } }));
vi.mock("expo-constants", () => ({
  default: { expoConfig: { extra: { eas: { projectId: "project-id" } } } },
}));
vi.mock("@/features/connection/ConnectionProvider", () => ({
  useConnection: () => ({
    pairing: state.paired ? "desktop" : null,
    connected: state.paired,
    catalog: {
      sessions: state.sessions,
      agentSessions: state.agentSessions,
      projects: [],
      push: state.push,
    },
    command: state.command,
  }),
}));
vi.mock("@/features/settings/notifications", () => ({
  NOTIFICATION_CATEGORIES: [{ id: "agentFinished" }, { id: "monoMessages" }],
  useNotificationPreferences: () => ({ enabled: () => state.enabled }),
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: ReturnType<typeof createRoot>;
const render = () => act(async () => root.render(<SessionNotifications />));

beforeEach(() => {
  vi.clearAllMocks();
  state.os = "android";
  state.appState = "active";
  state.paired = true;
  state.enabled = true;
  state.push = false;
  state.sessions = [];
  state.agentSessions = [];
  state.lastResponse = null;
  state.settings = { status: "undetermined", canAskAgain: true };
  state.getPermissions.mockImplementation(async () => state.settings);
  state.requestPermissions.mockResolvedValue({ status: "granted" });
  state.setChannel.mockResolvedValue(null);
  state.schedule.mockResolvedValue("notification");
  state.pushToken.mockResolvedValue({ data: "ExponentPushToken[phone]" });
  state.command.mockResolvedValue(null);
  root = createRoot(document.createElement("div"));
});
afterEach(() => act(() => root.unmount()));

it("creates the Android channel before requesting notification permission", async () => {
  // Expo may report denied before the first Android prompt, with canAskAgain true.
  state.settings.status = "denied";
  await render();
  expect(state.setChannel).toHaveBeenCalledWith("sessions", {
    name: "Session alerts", importance: 3,
  });
  expect(state.requestPermissions).toHaveBeenCalledOnce();
  expect(state.setChannel.mock.invocationCallOrder[0]).toBeLessThan(
    state.requestPermissions.mock.invocationCallOrder[0],
  );
});

it.each([
  ["unpaired", false, true],
  ["alerts disabled", true, false],
])("does not prompt when %s", async (_name, paired, enabled) => {
  state.paired = paired;
  state.enabled = enabled;
  await render();
  expect(state.setChannel).not.toHaveBeenCalled();
  expect(state.requestPermissions).not.toHaveBeenCalled();
});

it.each([
  ["granted", true],
  ["denied", false],
])("does not prompt when permission is %s and canAskAgain is %s", async (status, canAskAgain) => {
  state.settings = { status, canAskAgain };
  await render();
  expect(state.requestPermissions).not.toHaveBeenCalled();
});

it("keeps the iOS permission request without creating an Android channel", async () => {
  state.os = "ios";
  state.settings.ios = { status: 0 };
  await render();
  expect(state.requestPermissions).toHaveBeenCalledOnce();
  expect(state.setChannel).not.toHaveBeenCalled();
});

it("does not prompt again for provisional iOS authorization", async () => {
  state.os = "ios";
  state.settings.ios = { status: 3 };
  await render();
  expect(state.requestPermissions).not.toHaveBeenCalled();
});

it.each(["android", "ios"])("routes immediate session alerts on %s", async (os) => {
  state.os = os;
  state.sessions = [{ id: "session", projectId: "project", busy: true, waiting: null }];
  await render();
  state.appState = "background";
  state.sessions = [{ ...state.sessions[0], busy: false }];
  await render();
  expect(state.schedule).toHaveBeenCalledWith(expect.objectContaining({
    content: expect.objectContaining({ body: "Finished" }),
    trigger: os === "android" ? { channelId: "sessions" } : null,
  }));
});

it.each([true, false])("reflects Android notification denial with canAskAgain %s and updates after returning from Settings", async (canAskAgain) => {
  let blocked = false;
  function Probe() {
    blocked = useNotificationsBlocked();
    return null;
  }
  state.settings = { status: "denied", canAskAgain };
  await act(async () => root.render(<Probe />));
  expect(blocked).toBe(!canAskAgain);
  state.settings.status = "granted";
  await act(async () => state.onAppState?.("active"));
  expect(blocked).toBe(false);
});

it("registers its push token and turned-off categories with a desktop that pushes", async () => {
  state.push = true;
  state.os = "ios";
  state.enabled = false;
  state.settings = { status: "granted", canAskAgain: true, granted: true };
  await render();
  expect(state.pushToken).toHaveBeenCalledWith({ projectId: "project-id" });
  expect(state.command).toHaveBeenCalledWith("device.push", {
    token: "ExponentPushToken[phone]",
    disabled: ["agentFinished", "monoMessages"],
  });
});

it("tells a pushing desktop it can't notify without permission", async () => {
  state.push = true;
  state.os = "ios";
  state.settings = { status: "denied", canAskAgain: false, granted: false };
  state.sessions = [{ id: "session", projectId: "project", busy: true, waiting: null }];
  await render();
  state.appState = "background";
  state.sessions = [{ ...state.sessions[0], busy: false }];
  await render();
  expect(state.pushToken).not.toHaveBeenCalled();
  expect(state.command).toHaveBeenCalledWith("device.push", { token: null, disabled: [] });
});

it("keeps local alerts on Android, which has no push credentials yet", async () => {
  state.push = true;
  state.settings = { status: "granted", canAskAgain: true, granted: true };
  state.sessions = [{ id: "session", projectId: "project", busy: true, waiting: null }];
  await render();
  state.appState = "background";
  state.sessions = [{ ...state.sessions[0], busy: false }];
  await render();
  expect(state.command).not.toHaveBeenCalled();
  expect(state.schedule).toHaveBeenCalledOnce();
});

it("retries a push token that failed to come, and posts its own alerts meanwhile", async () => {
  vi.useFakeTimers();
  try {
    state.os = "ios";
    state.push = true;
    state.settings = { status: "granted", canAskAgain: true, granted: true };
    let offline = true;
    state.pushToken.mockImplementation(async () => {
      if (offline) throw new Error("offline");
      return { data: "ExponentPushToken[phone]" };
    });
    state.sessions = [{ id: "session", projectId: "project", busy: true, waiting: null }];
    await render();
    expect(state.command).not.toHaveBeenCalled();
    state.appState = "background";
    state.sessions = [{ ...state.sessions[0], busy: false }];
    await render();
    expect(state.schedule).toHaveBeenCalledOnce();
    offline = false;
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(state.command).toHaveBeenCalledWith("device.push", {
      token: "ExponentPushToken[phone]",
      disabled: [],
    });
  } finally {
    vi.useRealTimers();
  }
});

it("deep-links directly to a blocked child agent with leadId and avoids duplicate navigation", async () => {
  state.lastResponse = {
    actionIdentifier: "default",
    notification: {
      request: {
        identifier: "notif-1",
        content: {
          data: {
            projectId: "proj-1",
            sessionId: "agent-api",
            leadId: "lead-1",
          },
        },
      },
    },
  };
  await render();
  expect(state.routerPush).toHaveBeenCalledTimes(1);
  expect(state.routerPush).toHaveBeenCalledWith({
    pathname: "/project/[projectId]/session/[sessionId]",
    params: { projectId: "proj-1", sessionId: "agent-api", leadId: "lead-1" },
  });
  // Re-rendering with the same response identifier does not push twice.
  await render();
  expect(state.routerPush).toHaveBeenCalledTimes(1);
});

it("notifies once for a blocked child agent with leadId and does not finish a lead with live agents", async () => {
  state.os = "android";
  state.sessions = [
    {
      id: "lead-1",
      projectId: "proj-1",
      busy: true,
      waiting: null,
      orchestration: {
        enabled: true,
        live: true,
        agents: [],
        runningCount: 1,
        blockedCount: 0,
        failedCount: 0,
      },
    },
  ];
  state.agentSessions = [
    {
      id: "agent-api",
      projectId: "proj-1",
      busy: true,
      waiting: null,
      agentOf: { sessionId: "lead-1", name: "api", title: "Ship feature" },
    },
  ];
  await render();

  state.appState = "background";
  state.sessions = [
    {
      ...state.sessions[0],
      busy: false,
      orchestration: {
        enabled: true,
        live: true,
        agents: [],
        runningCount: 0,
        blockedCount: 1,
        failedCount: 0,
      },
    },
  ];
  state.agentSessions = [
    {
      ...state.agentSessions[0],
      busy: false,
      waiting: "approval",
    },
  ];
  await render();

  expect(state.schedule).toHaveBeenCalledTimes(1);
  expect(state.schedule).toHaveBeenCalledWith(
    expect.objectContaining({
      content: expect.objectContaining({
        title: "Agent api",
        body: "Needs your approval",
        data: {
          projectId: "proj-1",
          sessionId: "agent-api",
          leadId: "lead-1",
        },
      }),
    }),
  );
});
