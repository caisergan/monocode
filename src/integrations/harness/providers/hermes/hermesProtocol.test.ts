import { describe, expect, it } from "vitest";
import {
  eventsFromHermesAcpUpdate,
  hermesApprovalCard,
  hermesAutoPermissionOption,
  hermesBackgroundDispatch,
  hermesCurrentModelId,
  hermesElicitationRequestFromAcp,
  hermesElicitationResponseFromReply,
  hermesMcpServers,
  hermesModeId,
  hermesPermissionCanRemember,
  hermesPermissionOptionId,
  hermesPermissionRequestFromAcp,
  hermesPromptBlocks,
  hermesReplyRemainder,
  hermesSessionId,
  hermesStartupError,
  hermesStderrAuthError,
  hermesSteerBlocks,
  HermesUpdateParser,
  modelsFromHermesSession,
  readHermesConfigOptions,
  resolveHermesConfigSetting,
} from "./hermesProtocol";

describe("Hermes ACP protocol", () => {
  it("maps access modes onto Hermes edit approval modes", () => {
    expect(hermesModeId("read-only")).toBe("default");
    expect(hermesModeId("supervised")).toBe("default");
    expect(hermesModeId("auto-accept-edits")).toBe("accept_edits");
    expect(hermesModeId("auto")).toBe("dont_ask");
    expect(hermesModeId("full-access")).toBe("dont_ask");
    expect(hermesModeId("full-access", true)).toBe("default");
  });

  it("uses standard ACP text and image prompt blocks", () => {
    expect(
      hermesPromptBlocks("  inspect this  ", [
        {
          id: "image-1",
          name: "screen.png",
          mimeType: "image/png",
          kind: "image",
          size: 4,
          data: "AAAA",
        },
      ]),
    ).toEqual([
      { type: "text", text: "inspect this" },
      { type: "image", mimeType: "image/png", data: "AAAA" },
    ]);
  });

  it("recovers Hermes background delegation handles from ACP tool content", () => {
    expect(
      hermesBackgroundDispatch({
        sessionId: "hermes-session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tool-delegate",
          status: "completed",
          content: [
            {
              type: "content",
              content: {
                type: "text",
                text: JSON.stringify({
                  status: "dispatched",
                  mode: "background",
                  delegation_id: "deleg_1234",
                  live_transcripts: [
                    "/tmp/deleg_1234/task-0.log",
                    "/tmp/deleg_1234/task-1.log",
                  ],
                }),
              },
            },
          ],
        },
      }),
    ).toEqual({
      callId: "tool-delegate",
      delegationId: "deleg_1234",
      transcripts: ["/tmp/deleg_1234/task-0.log", "/tmp/deleg_1234/task-1.log"],
    });
  });

  it("reads Hermes model state and puts its current model first", () => {
    const setup = {
      sessionId: "hermes-session-1",
      models: {
        currentModelId: "nous:hermes-4",
        availableModels: [
          {
            modelId: "openrouter:gpt-5",
            name: "OpenRouter · gpt-5",
            description: "Provider: OpenRouter",
          },
          {
            modelId: "nous:hermes-4",
            name: "Nous Portal · hermes-4",
            description: "Provider: Nous Portal • current",
          },
          { modelId: "nous:hermes-4", name: "duplicate" },
          {
            modelId: "custom:ollama:llama3:8b",
            name: "llama3:8b",
            description: "Provider: Ollama • Local • current",
          },
        ],
      },
    };

    expect(hermesSessionId(setup)).toBe("hermes-session-1");
    expect(hermesCurrentModelId(setup)).toBe("nous:hermes-4");
    expect(modelsFromHermesSession(setup)).toEqual([
      {
        id: "hermes:nous:hermes-4",
        harness: "hermes",
        name: "hermes-4",
        nativeId: "nous:hermes-4",
        provider: { id: "nous", name: "Nous Portal" },
      },
      {
        id: "hermes:openrouter:gpt-5",
        harness: "hermes",
        name: "gpt-5",
        nativeId: "openrouter:gpt-5",
        provider: { id: "openrouter", name: "OpenRouter" },
      },
      {
        id: "hermes:custom:ollama:llama3:8b",
        harness: "hermes",
        name: "llama3:8b",
        nativeId: "custom:ollama:llama3:8b",
        provider: { id: "custom:ollama", name: "Ollama" },
      },
    ]);
  });

  it("accepts snake-case ACP response fields", () => {
    const setup = {
      session_id: "hermes-session-2",
      models: {
        current_model_id: "local:model",
        available_models: [{ model_id: "local:model", name: "Local" }],
      },
    };
    expect(hermesSessionId(setup)).toBe("hermes-session-2");
    expect(modelsFromHermesSession(setup)[0]?.nativeId).toBe("local:model");
  });

  it("adds actionable setup help to credential errors", () => {
    const error = hermesStartupError(new Error("provider is not configured"));
    expect(error.message).toContain("provider is not configured");
    expect(error.message).toContain("hermes model");
    expect(error.message).toContain("hermes acp --check");
  });

  it("does not turn Hermes provider-health warnings into chat errors", () => {
    expect(
      hermesStderrAuthError(
        "2026-09-17 10:24:42 [WARNING] agent.credential_pool: Copilot token exchange degraded to RAW token (exchange unavailable); enterprise-only models may 400 with model_not_available_for_integrator until exchange recovers.",
      ),
    ).toBeNull();
  });

  it("surfaces explicit Hermes authentication failures with setup help", () => {
    const message = hermesStderrAuthError(
      "2026-09-17 10:24:42 [ERROR] agent.provider: No LLM provider configured",
    );
    expect(message).toContain("No LLM provider configured");
    expect(message).toContain("hermes model");
  });

  it("prepends /steer for mid-turn Hermes steers while preserving slash commands and image prompts", () => {
    expect(hermesSteerBlocks("check the tests")).toEqual([
      { type: "text", text: "/steer check the tests" },
    ]);
    expect(hermesSteerBlocks("/etc/hosts is wrong")).toEqual([
      { type: "text", text: "/steer /etc/hosts is wrong" },
    ]);
    expect(hermesSteerBlocks("/compact")).toEqual([
      { type: "text", text: "/compact" },
    ]);
    expect(hermesSteerBlocks("/steer already steered")).toEqual([
      { type: "text", text: "/steer already steered" },
    ]);
    expect(
      hermesSteerBlocks("look", [
        {
          id: "img",
          name: "a.png",
          mimeType: "image/png",
          kind: "image",
          size: 4,
          data: "AAAA",
        },
      ]),
    ).toEqual([
      { type: "text", text: "look" },
      { type: "image", mimeType: "image/png", data: "AAAA" },
    ]);
  });

  it("formats appMcp into ACP mcpServers entries", () => {
    expect(hermesMcpServers(undefined)).toEqual([]);
    expect(
      hermesMcpServers({
        name: "monocode_app",
        command: "/usr/bin/node",
        args: ["host.js", "app-mcp", "thread"],
        env: { MONOCODE_APP_URL: "http://127.0.0.1:4242", MONOCODE_APP_TOKEN: "tok" },
      }),
    ).toEqual([
      {
        name: "monocode_app",
        command: "/usr/bin/node",
        args: ["host.js", "app-mcp", "thread"],
        env: [
          { name: "MONOCODE_APP_URL", value: "http://127.0.0.1:4242" },
          { name: "MONOCODE_APP_TOKEN", value: "tok" },
        ],
      },
    ]);
  });

  it("parses Hermes configOptions onto catalog models and resolves reasoning_effort & service_tier", () => {
    const setup = {
      sessionId: "hermes-cfg-1",
      models: {
        currentModelId: "openrouter:gpt-5",
        availableModels: [
          { modelId: "openrouter:gpt-5", name: "OpenRouter · gpt-5" },
        ],
      },
      configOptions: [
        {
          id: "reasoning_effort",
          category: "thought_level",
          type: "select",
          currentValue: "low",
          options: [
            { value: "low", name: "low" },
            { value: "high", name: "high" },
          ],
        },
        {
          id: "service_tier",
          name: "Service Tier",
          type: "select",
          currentValue: "default",
          options: [
            { value: "default", name: "Standard" },
            { value: "fast", name: "Fast" },
          ],
        },
        {
          id: "fast",
          currentValue: "false",
          options: [{ value: "false" }, { value: "true" }],
        },
      ],
    };

    const models = modelsFromHermesSession(setup);
    expect(models[0]?.settings).toEqual([
      {
        id: "effort",
        label: "Effort",
        kind: "select",
        value: "low",
        options: [
          { value: "default", label: "Default" },
          { value: "low", label: "Low" },
          { value: "high", label: "High" },
        ],
      },
      {
        id: "service_tier",
        label: "Service Tier",
        kind: "select",
        value: "default",
        options: [
          { value: "default", label: "Standard" },
          { value: "fast", label: "Fast" },
        ],
      },
    ]);

    const parsed = readHermesConfigOptions(setup.configOptions);
    expect(resolveHermesConfigSetting(parsed, "effort", "high")).toEqual({
      configId: "reasoning_effort",
      value: "high",
      alreadyApplied: false,
    });
    expect(resolveHermesConfigSetting(parsed, "effort", "xhigh")).toEqual({
      configId: "reasoning_effort",
      value: "high",
      alreadyApplied: false,
    });
    expect(resolveHermesConfigSetting(parsed, "effort", "default")).toEqual({
      configId: "reasoning_effort",
      value: "default",
      alreadyApplied: false,
    });
    expect(resolveHermesConfigSetting(parsed, "effort", "enormous")).toBeNull();
    expect(resolveHermesConfigSetting(parsed, "serviceTier", "fast")).toEqual({
      configId: "service_tier",
      value: "fast",
      alreadyApplied: false,
    });
    expect(resolveHermesConfigSetting(parsed, "fast", "true")).toBeNull();
  });

  it("parses Hermes clarify elicitations and formats accept/decline responses", () => {
    const single = hermesElicitationRequestFromAcp({
      mode: "form",
      message: "Which database?",
      requestedSchema: {
        type: "object",
        properties: {
          answer: { type: "string", enum: ["Postgres", "SQLite"] },
        },
      },
    });
    expect(single).toEqual({
      title: "Which database?",
      questions: [
        {
          id: "answer",
          prompt: "Which database?",
          multiSelect: false,
          allowCustom: true,
          options: [
            { id: "Postgres", label: "Postgres" },
            { id: "SQLite", label: "SQLite" },
          ],
        },
      ],
    });
    expect(
      hermesElicitationResponseFromReply(
        { kind: "answered", answers: { answer: ["Postgres"] } },
        single!.questions[0]!,
      ),
    ).toEqual({ action: "accept", content: { answer: "Postgres" } });
    expect(
      hermesElicitationResponseFromReply(
        { kind: "answered", answers: {}, custom: { answer: "DuckDB" } },
        single!.questions[0]!,
      ),
    ).toEqual({ action: "accept", content: { answer: "DuckDB" } });
    expect(
      hermesElicitationResponseFromReply(
        { kind: "skipped" },
        single!.questions[0]!,
      ),
    ).toEqual({ action: "decline" });

    const multi = hermesElicitationRequestFromAcp({
      mode: "form",
      message: "Targets?",
      requestedSchema: {
        type: "object",
        properties: {
          answer: {
            type: "array",
            items: { type: "string", enum: ["web", "cli", "mobile"] },
          },
        },
      },
    });
    expect(
      hermesElicitationResponseFromReply(
        { kind: "answered", answers: { answer: ["web", "cli"] } },
        multi!.questions[0]!,
      ),
    ).toEqual({ action: "accept", content: { answer: ["web", "cli"] } });

    expect(
      hermesElicitationRequestFromAcp({
        mode: "url",
        message: "Open URL",
      }),
    ).toBeNull();
  });

  it("selects Hermes permission options by semantic option.kind with ID fallbacks", () => {
    const req = hermesPermissionRequestFromAcp({
      toolCall: {
        toolCallId: "patch-1",
        title: "patch: src/api.ts",
        rawInput: {
          tool: "patch",
          arguments: { path: "src/api.ts", old_string: "a", new_string: "b" },
        },
      },
      options: [
        { optionId: "opaque-once", name: "Allow once", kind: "allow_once" },
        { optionId: "opaque-always", name: "Always", kind: "allow_always" },
        { optionId: "opaque-no", name: "Reject", kind: "reject_once" },
      ],
    });
    expect(req.kind).toBe("edit");
    expect(req.preview?.path).toBe("src/api.ts");
    expect(hermesPermissionCanRemember(req.optionIds, req.optionKinds)).toBe(true);
    expect(
      hermesPermissionOptionId("allow", req.optionIds, req.optionKinds),
    ).toBe("opaque-once");
    expect(
      hermesPermissionOptionId("session", req.optionIds, req.optionKinds),
    ).toBe("opaque-always");
    expect(
      hermesPermissionOptionId("deny", req.optionIds, req.optionKinds),
    ).toBe("opaque-no");
    expect(
      hermesAutoPermissionOption("read-only", "edit", req.optionIds, req.optionKinds),
    ).toBeNull();
    expect(
      hermesAutoPermissionOption("full-access", "edit", req.optionIds, req.optionKinds),
    ).toBe("opaque-always");
    // Fallback when kind is omitted
    expect(hermesPermissionOptionId("deny", ["allow_once", "reject-once"])).toBe(
      "reject-once",
    );
  });

  it("parses Hermes tool: preview titles, diffs, todos, approval cards, and deduplicates reasoning replays", () => {
    const parser = new HermesUpdateParser();

    // Terminal opening + result
    const termStart = parser.parse({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "t1",
        kind: "execute",
        title: "terminal: cargo test -p core",
        content: [{ type: "text", text: "$ cargo test -p core" }],
      },
    });
    expect(termStart[0]).toMatchObject({
      type: "tool.updated",
      callId: "t1",
      kind: "execute",
      detail: undefined,
    });
    const termEnd = parser.parse({
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        status: "completed",
        content: [
          {
            type: "text",
            text: "terminal result\n- **output:** running 1 test\nok\n- **exit_code:** 0",
          },
        ],
      },
    });
    expect(termEnd[0]).toMatchObject({
      type: "tool.updated",
      callId: "t1",
      kind: "execute",
      status: "completed",
      detail: "running 1 test\nok",
    });

    // Patch without rawInput populates write preview + diff lines across follow-up frames
    const patchStart = parser.parse({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "e1",
        kind: "edit",
        title: "patch: src/api.ts",
      },
    });
    expect(patchStart[0]).toMatchObject({
      type: "tool.updated",
      callId: "e1",
      kind: "edit",
      preview: { kind: "write", path: "src/api.ts", fileName: "api.ts" },
    });
    const patchDiff = parser.parse({
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "e1",
        status: "completed",
        content: [
          {
            type: "diff",
            path: "src/api.ts",
            oldText: "const a = 1;",
            newText: "const a = 2;\nconst b = 3;",
          },
        ],
      },
    });
    expect(patchDiff[0]).toMatchObject({
      type: "tool.updated",
      callId: "e1",
      kind: "edit",
      status: "completed",
      preview: {
        kind: "write",
        path: "src/api.ts",
        additions: 2,
        deletions: 1,
      },
    });

    // read_file with locations
    const readEv = parser.parse({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "r1",
        kind: "read",
        title: "read_file: lib.rs L10-29",
        locations: [{ path: "src/lib.rs", line: 10 }],
      },
    });
    expect(readEv[0]).toMatchObject({
      type: "tool.updated",
      kind: "read",
      preview: { kind: "read", path: "src/lib.rs", startLine: 10 },
    });

    // todo emits tasks.updated
    const todoEvents = parser.parse({
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "td1",
        title: "todo",
        status: "completed",
        content: [
          {
            type: "text",
            text: "**Todo list**\n- ✅ Read code\n- 🔄 Write fix\n- ⏳ Test",
          },
        ],
      },
    });
    expect(todoEvents).toContainEqual({
      type: "tasks.updated",
      items: [
        { text: "Read code", status: "completed" },
        { text: "Write fix", status: "in_progress" },
        { text: "Test", status: "pending" },
      ],
    });

    // Approval cards are suppressed
    expect(hermesApprovalCard("edit-approval-3")).toBe(true);
    expect(hermesApprovalCard("perm-check-12")).toBe(true);
    expect(hermesApprovalCard("model-confirm-1")).toBe(true);
    expect(hermesApprovalCard("edit-approval-")).toBe(false);
    expect(hermesApprovalCard("call_00_edit")).toBe(false);
    expect(
      eventsFromHermesAcpUpdate({
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "edit-approval-3",
          status: "completed",
        },
      }),
    ).toEqual([]);

    // reply_remainder deduplication & steer receipt suppression
    const again =
      "\n\n💭 **Reasoning:**\n```\nNow search.\n\nThen answer.\n```\n\nDone, all steps.";
    expect(hermesReplyRemainder("", again)).toBe("\nDone, all steps.");
    expect(hermesReplyRemainder("Done,", again).trim()).toBe("all steps.");
    expect(
      hermesReplyRemainder("Done", "💭 thinking out loud\nabout it"),
    ).toBe("💭 thinking out loud\nabout it");
    expect(
      hermesReplyRemainder("Done", "💭 **Reasoning:**\n```\nonly thoughts\n```"),
    ).toBe("");
    expect(
      hermesReplyRemainder(
        "Working on it.",
        "⏩ Steer queued for the active turn: check tests",
      ),
    ).toBe("");
    expect(
      hermesReplyRemainder("", "⏩ Skipping ahead to the tests."),
    ).toBe("⏩ Skipping ahead to the tests.");

    expect(
      parser.parse({
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Done, " },
        },
      }),
    ).toEqual([{ type: "message.delta", text: "Done, " }]);
    expect(
      parser.parse({
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "all steps." },
        },
      }),
    ).toEqual([{ type: "message.delta", text: "all steps." }]);
    expect(
      parser.parse({
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: again },
        },
      }),
    ).toEqual([]);
  });
});
