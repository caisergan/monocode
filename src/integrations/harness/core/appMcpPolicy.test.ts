import { describe, expect, it } from "vitest";
import {
  isAppMcpToolName,
  isReadOnlyAcpAppPermission,
  isReadOnlyAppAction,
  oneTimeAcpAllowOptionId,
  READ_ONLY_APP_ACTIONS,
} from "./appMcpPolicy";

describe("appMcpPolicy", () => {
  it("recognizes all read-only app actions including folders and notes", () => {
    for (const action of [
      "help",
      "help agents",
      "agents.help",
      "projects.list",
      "models.list",
      "sessions.list",
      "sessions.search",
      "sessions.read",
      "folders.list",
      "notes.list",
      "notes.read",
      "worktrees.list",
      "agents.list",
      "agents.read",
      "agents.wait",
      "artifacts.list",
      "artifacts.read",
      "memory.read",
      "memory.search",
      "soul.read",
      "habits.list",
    ]) {
      expect(READ_ONLY_APP_ACTIONS.has(action)).toBe(true);
      expect(isReadOnlyAppAction(action)).toBe(true);
      expect(isReadOnlyAppAction(`  ${action}  `)).toBe(true);
    }

    for (const action of [
      "agents.start",
      "agents.prompt",
      "worktrees.create",
      "notes.write",
      "sessions.delete",
      "",
      null,
      undefined,
      42,
    ]) {
      expect(isReadOnlyAppAction(action)).toBe(false);
    }
  });

  it("matches monocode_app tool names across ACP naming variants", () => {
    for (const name of [
      "mcp__monocode_app__app",
      "mcp_monocode_app_app",
      "Run mcp_monocode_app_app",
      "monocode_app/app",
      "monocode_app:app",
      "monocode_app: app",
      "monocode_app__app",
      "monocode_app.app",
      "monocode_app (app)",
      "Run monocode_app/app",
    ]) {
      expect(isAppMcpToolName(name, "monocode_app")).toBe(true);
    }

    for (const name of [
      "Bash",
      "Edit",
      "mcp__other__app",
      "monocode_app/other",
      "Run echo monocode_app",
      "",
    ]) {
      expect(isAppMcpToolName(name, "monocode_app")).toBe(false);
    }
    expect(isAppMcpToolName("mcp__monocode_app__app", undefined)).toBe(false);
  });

  it("identifies read-only ACP permission payloads and rejects mutating actions", () => {
    expect(
      isReadOnlyAcpAppPermission(
        {
          toolCall: {
            kind: "other",
            title: "monocode_app/app",
            rawInput: { action: "folders.list", input: {} },
          },
        },
        "monocode_app",
      ),
    ).toBe(true);

    expect(
      isReadOnlyAcpAppPermission(
        {
          toolCall: {
            kind: "other",
            name: "mcp__monocode_app__app",
            raw_input: JSON.stringify({ action: "notes.read", input: { id: "n1" } }),
          },
        },
        "monocode_app",
      ),
    ).toBe(true);

    expect(
      isReadOnlyAcpAppPermission(
        {
          toolCall: {
            kind: "other",
            title: "monocode_app:app",
            rawInput: { action: "agents.start", input: { name: "w1" } },
          },
        },
        "monocode_app",
      ),
    ).toBe(false);

    expect(
      isReadOnlyAcpAppPermission(
        { toolCall: { toolCallId: "c1" } },
        "monocode_app",
        { toolName: "monocode_app/app", rawInput: { action: "projects.list" } },
      ),
    ).toBe(true);
  });

  it("picks only one-time allow options and never allow_always", () => {
    expect(
      oneTimeAcpAllowOptionId(
        ["always", "once", "reject"],
        { always: "allow_always", once: "allow_once", reject: "reject_once" },
      ),
    ).toBe("once");

    expect(
      oneTimeAcpAllowOptionId(
        ["allow_always", "reject_once"],
        { allow_always: "allow_always", reject_once: "reject_once" },
      ),
    ).toBeNull();

    expect(
      oneTimeAcpAllowOptionId(["allow-always", "allow-once", "reject-once"]),
    ).toBe("allow-once");

    expect(oneTimeAcpAllowOptionId(["allow-always", "reject-once"])).toBeNull();
    expect(oneTimeAcpAllowOptionId(["allow", "deny"])).toBe("allow");
  });
});
