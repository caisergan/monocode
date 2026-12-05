import { describe, expect, it, vi } from "vitest";
import {
  agentsRoute,
  notificationRoute,
  projectForRoute,
  sessionRoute,
  sessionSheetRoute,
} from "@/features/workspace/routing";
import { CHATS_PROJECT_ID, isChatsProject } from "@/features/workspace/types";
import { isModalRoute } from "@/ui/SceneFade";

vi.mock("expo-router", () => ({
  useGlobalSearchParams: () => ({}),
  usePathname: () => "/",
}));

vi.mock("react-native-reanimated", () => ({
  Easing: {
    inOut: (fn: unknown) => fn,
    cubic: (t: number) => t,
  },
  useAnimatedStyle: (fn: () => object) => fn(),
}));

describe("desktop project routes", () => {
  it.each([
    "/Users/test/code/project",
    "/Users/test/My Projects/日本語",
    "/Users/test/code/100% done",
    "/Users/test/code/literal%2Fname",
    "C:\\Users\\test\\My Projects",
  ])("finds %s using either its canonical ID or decoded route param", (path) => {
    const project = { id: encodeURIComponent(path), path };
    expect(projectForRoute([project], project.id)).toBe(project);
    expect(projectForRoute([project], path)).toBe(project);
    // RPCs must continue using the desktop's canonical ID after route lookup.
    expect(projectForRoute([project], path)?.id).toBe(encodeURIComponent(path));
  });

  it("rejects unavailable routes and prefers an exact catalog ID", () => {
    const projects = [{ id: "a", path: "b" }, { id: "b", path: "c" }];
    expect(projectForRoute(projects, "b")).toBe(projects[1]);
    expect(projectForRoute(projects, "missing")).toBeUndefined();
    expect(projectForRoute(projects, undefined)).toBeUndefined();
  });

  it("builds lead, child-agent, roster, and notification deep-link routes", () => {
    expect(sessionRoute("p1", "s1")).toEqual({
      pathname: "/project/[projectId]/session/[sessionId]",
      params: { projectId: "p1", sessionId: "s1" },
    });
    expect(sessionRoute("p1", "agent-1", "lead-1")).toEqual({
      pathname: "/project/[projectId]/session/[sessionId]",
      params: { projectId: "p1", sessionId: "agent-1", leadId: "lead-1" },
    });
    expect(sessionRoute("p1", "lead-1", undefined, { openAgents: true })).toEqual({
      pathname: "/project/[projectId]/session/[sessionId]",
      params: { projectId: "p1", sessionId: "lead-1", openAgents: "1" },
    });
    expect(sessionRoute("p1", "lead-1", undefined, { openAgents: false })).toEqual({
      pathname: "/project/[projectId]/session/[sessionId]",
      params: { projectId: "p1", sessionId: "lead-1" },
    });
    expect(agentsRoute("p1", "lead-1")).toEqual({
      pathname: "/project/[projectId]/session/[sessionId]",
      params: { projectId: "p1", sessionId: "lead-1", openAgents: "1" },
    });
    expect(sessionSheetRoute("p1", "s1")).toEqual({
      pathname: "/session",
      params: { projectId: "p1", sessionId: "s1" },
    });
    expect(
      sessionSheetRoute("p1", "agent-1", {
        leadId: "lead-1",
        title: "builder",
      }),
    ).toEqual({
      pathname: "/session",
      params: {
        projectId: "p1",
        sessionId: "agent-1",
        leadId: "lead-1",
        title: "builder",
      },
    });
    expect(
      sessionSheetRoute("p1", "agent-2", { leadId: "lead-1" }),
    ).toEqual({
      pathname: "/session",
      params: {
        projectId: "p1",
        sessionId: "agent-2",
        leadId: "lead-1",
      },
    });
    expect(
      sessionSheetRoute("p1", "s2", { title: "Mono run" }),
    ).toEqual({
      pathname: "/session",
      params: {
        projectId: "p1",
        sessionId: "s2",
        title: "Mono run",
      },
    });
    expect(
      notificationRoute({
        projectId: "p1",
        sessionId: "agent-1",
        leadId: "lead-1",
      }),
    ).toEqual({
      pathname: "/project/[projectId]/session/[sessionId]",
      params: { projectId: "p1", sessionId: "agent-1", leadId: "lead-1" },
    });
    expect(notificationRoute({ monoId: "m1" })).toEqual({
      pathname: "/mono/[monoId]",
      params: { monoId: "m1" },
    });
    expect(notificationRoute(undefined)).toBeNull();
  });

  it("resolves Chats (~) via projectForRoute when advertised and identifies Chats entries", () => {
    const projects = [{ id: "a", path: "/work/a" }];
    const chats = { id: CHATS_PROJECT_ID, path: CHATS_PROJECT_ID, isChats: true };
    expect(projectForRoute(projects, "~", chats)).toBe(chats);
    expect(projectForRoute(projects, "a", chats)).toBe(projects[0]);
    expect(projectForRoute(projects, "~", null)).toBeUndefined();
    expect(projectForRoute(projects, "~")).toBeUndefined();

    expect(isChatsProject(chats)).toBe(true);
    expect(isChatsProject({ id: "~" })).toBe(true);
    expect(isChatsProject({ id: "custom", isChats: true })).toBe(true);
    expect(isChatsProject({ id: "a" })).toBe(false);
    expect(isChatsProject(null)).toBe(false);
    expect(isChatsProject(undefined)).toBe(false);
  });

  it("recognizes /session modal sheet routes in SceneFade isModalRoute", () => {
    expect(isModalRoute("/session")).toBe(true);
    expect(isModalRoute("/session/child")).toBe(true);
    expect(isModalRoute("/project/p1")).toBe(false);
    expect(isModalRoute("/project/p1/session/s1")).toBe(false);
  });
});
