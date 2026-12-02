import { describe, expect, it } from "vitest";
import { harnessSupportsAttachments, RUNTIME_MODES } from "../../../../features/sessions/model/session";
import { ATTACHMENT_ONLY_PROMPT } from "../../../../features/sessions/model/attachments";
import { CUSTOM_OPTION_ID } from "../../../../features/sessions/model/userQuestion";
import * as antigravity from "./antigravityProtocol";

const providers = [
  { id: "antigravity", protocol: antigravity, mode: antigravity.antigravityModeId,
    blocks: antigravity.antigravityPromptBlocks,
    modes: ["plan", "default", "accept-edits", "auto", "auto"], plan: "plan" },
] as const;

describe.each(providers)("$id ACP protocol", ({ id, protocol, mode, blocks, modes, plan }) => {
  it("maps every runtime mode and overrides full access for planning", () => {
    expect(RUNTIME_MODES.map((runtimeMode) => mode(runtimeMode))).toEqual(modes);
    for (const runtimeMode of RUNTIME_MODES) expect(mode(runtimeMode, true)).toBe(plan);
  });

  it("falls back full access to accept-edits or default when auto mode is not advertised", () => {
    expect(protocol.readAvailableModes({
      availableModes: [{ id: "default" }, { id: "accept-edits" }, { id: "plan" }],
    })).toEqual(["default", "accept-edits", "plan"]);
    expect(protocol.readAvailableModes({ availableModes: [] })).toBeUndefined();
    expect(protocol.readAvailableModes(null)).toBeUndefined();

    // When auto is advertised, behavior is unchanged.
    expect(mode("full-access", false, ["default", "accept-edits", "auto", "plan"])).toBe("auto");
    // When auto is omitted, only full-access falls back; auto and plan stay strict.
    expect(mode("full-access", false, ["default", "accept-edits", "plan"])).toBe("accept-edits");
    expect(mode("full-access", false, ["default", "plan"])).toBe("default");
    expect(mode("auto", false, ["default", "accept-edits", "plan"])).toBe("auto");
    expect(mode("full-access", true, ["default", "accept-edits", "plan"])).toBe("plan");
    expect(mode("read-only", false, ["default", "accept-edits", "plan"])).toBe("plan");
  });

  it("converts appMcp specs into ACP stdio mcpServers entries", () => {
    expect(protocol.acpMcpServers(undefined)).toEqual([]);
    expect(
      protocol.acpMcpServers({
        name: "monocode_app",
        command: "/usr/local/bin/monocode-host",
        args: ["app-mcp", "thread"],
        env: {
          MONOCODE_APP_ENDPOINT: "127.0.0.1:4321",
          MONOCODE_APP_TOKEN: "secret",
        },
      }),
    ).toEqual([
      {
        name: "monocode_app",
        command: "/usr/local/bin/monocode-host",
        args: ["app-mcp", "thread"],
        env: [
          { name: "MONOCODE_APP_ENDPOINT", value: "127.0.0.1:4321" },
          { name: "MONOCODE_APP_TOKEN", value: "secret" },
        ],
      },
    ]);
  });

  it("delivers image-only prompts and leaves attachments enabled", () => {
    const image = {
      id: "image", name: "image.png", kind: "image", mimeType: "image/png",
      size: 4, data: "aGV5",
    } as const;
    expect(harnessSupportsAttachments(id)).toBe(true);
    expect(blocks("", [image])).toEqual([
      { type: "text", text: ATTACHMENT_ONLY_PROMPT },
      { type: "image", mimeType: "image/png", data: "aGV5" },
    ]);
    expect(blocks(" hi ")).toEqual([{ type: "text", text: "hi" }]);
    expect(blocks("  ")).toEqual([]);
  });

  it("extracts session IDs and rejects malformed IDs", () => {
    for (const key of ["sessionId", "session_id", "id"]) {
      expect(protocol.sessionIdFromResult({ [key]: " S1 " })).toBe("S1");
    }
    for (const raw of [null, {}, { sessionId: " " }, { sessionId: 42 }]) {
      expect(protocol.sessionIdFromResult(raw)).toBeUndefined();
    }
  });

  it("resolves config IDs by category without selecting the provider", () => {
    const options = protocol.readConfigOptions([
      null, {}, { id: "provider", category: "model" },
      { id: "model_picker", category: "model", currentValue: "gemini-m1" },
      { id: "thinking", category: "thought_level", currentValue: "high" },
    ]);
    expect(options).toHaveLength(3);
    expect(protocol.extractModelConfigId(options)).toBe("model_picker");
    expect(protocol.extractModelConfigId([])).toBe("model");
    expect(protocol.resolveSettingConfigId(options, "effort")).toBe("thinking");
    expect(protocol.resolveSettingConfigId(options, "reasoning")).toBe("thinking");
    expect(protocol.resolveSettingConfigId(options, "reasoningEffort")).toBe("thinking");
    expect(protocol.resolveSettingConfigId(options, "thought_level")).toBe("thinking");
    expect(protocol.resolveSettingConfigId(options, "thinking_level")).toBe("thinking");
    expect(protocol.resolveSettingConfigId(options, "THINKING")).toBe("thinking");
    expect(protocol.resolveSettingConfigId(options, "missing")).toBeUndefined();
  });

  it("discovers live models and thinking levels, including grouped choices", () => {
    const models = protocol.modelsFromSessionNew({ configOptions: [
      { id: "model", category: "model", options: [
        { group: "provider", options: [
          { value: "gemini-m1", name: "Model One" }, { value: "gemini-m2", name: "Model Two" },
        ] },
      ] },
      { id: "thinking", category: "thought_level", currentValue: "high", options: [
        { value: "low", name: "Low" }, { value: "high", name: "High" },
        { value: "max", name: "Max" },
      ] },
    ] });
    expect(models.map((model) => model.id)).toEqual([`${id}:gemini-m1`, `${id}:gemini-m2`]);
    expect(models[0]).toMatchObject({ harness: id, name: "Model One", nativeId: "gemini-m1",
      settings: [{ id: "effort", value: "high", options: [
        { value: "low", label: "Low" }, { value: "high", label: "High" },
        { value: "max", label: "Max" },
      ] }],
    });
    expect(protocol.modelsFromSessionNew(null)).toEqual([]);
  });

  it("falls back to top-level ACP models without inventing reasoning controls", () => {
    expect(protocol.modelsFromSessionNew({ models: { availableModels: [
      { modelId: "gemini-pro-agent", name: "Gemini 3.1 Pro (High)" },
    ] } })).toEqual([{
      id: `${id}:gemini-pro-agent`, harness: id, nativeId: "gemini-pro-agent",
      name: "Gemini 3.1 Pro (High)",
    }]);
  });

  it("uses opaque permission IDs by semantic kind and never fabricates an ID", () => {
    const request = protocol.permissionRequestFromAcp({
      toolCall: { toolCallId: "t1", title: "Write file", kind: "edit" },
      options: [
        { optionId: "yes-7", kind: "allow_once" },
        { optionId: "no-9", kind: "reject_once" },
      ],
    });
    expect(request).toMatchObject({ callId: "t1", kind: "edit" });
    expect(protocol.permissionOptionId("allow", request.optionIds, request.optionKinds)).toBe("yes-7");
    expect(protocol.permissionOptionId("deny", request.optionIds, request.optionKinds)).toBe("no-9");
    expect(protocol.permissionOptionId("deny", ["allow_once"])).toBeNull();
    // No "always" option: nothing to remember, session falls back to once.
    expect(protocol.permissionCanRemember(request.optionIds, request.optionKinds)).toBe(false);
    expect(protocol.permissionOptionId("session", request.optionIds, request.optionKinds)).toBe("yes-7");
    const always = protocol.permissionRequestFromAcp({
      toolCall: { toolCallId: "t2", title: "Run", kind: "execute" },
      options: [
        { optionId: "once-1", kind: "allow_once" },
        { optionId: "always-2", kind: "allow_always" },
        { optionId: "no-3", kind: "reject_once" },
      ],
    });
    expect(protocol.permissionCanRemember(always.optionIds, always.optionKinds)).toBe(true);
    expect(protocol.permissionOptionId("session", always.optionIds, always.optionKinds)).toBe("always-2");
    expect(protocol.permissionOptionId("allow", always.optionIds, always.optionKinds)).toBe("once-1");
    expect(protocol.permissionOptionId("allow", [])).toBeNull();
    expect(protocol.autoPermissionOption("supervised", "edit", request.optionIds, request.optionKinds)).toBeNull();
    expect(protocol.autoPermissionOption("auto", "execute", request.optionIds, request.optionKinds)).toBeNull();
    expect(protocol.autoPermissionOption("auto-accept-edits", "execute", request.optionIds, request.optionKinds)).toBeNull();
    expect(protocol.autoPermissionOption("auto-accept-edits", "edit", request.optionIds, request.optionKinds)).toBe("yes-7");
    expect(protocol.autoPermissionOption("full-access", "execute", request.optionIds, request.optionKinds)).toBe("yes-7");
  });

  it("maps text, reasoning, tools and plans without fx-specific result decoding", () => {
    const parse = (update: unknown) => protocol.eventsFromAcpUpdate({ update });
    expect(parse({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } }))
      .toEqual([{ type: "message.delta", text: "hi" }]);
    expect(parse({ sessionUpdate: "agent_thought_chunk", content: { text: "think" } }))
      .toEqual([{ type: "reasoning.delta", text: "think" }]);
    expect(parse({ sessionUpdate: "tool_call", toolCallId: "t", title: "Read file", kind: "read", status: "completed" }))
      .toMatchObject([{ type: "tool.updated", callId: "t", kind: "read", status: "completed" }]);
    expect(
      parse({
        sessionUpdate: "tool_call",
        toolCallId: "t-pr",
        name: "run_command",
        title: "Create PR",
        kind: "other",
        status: "completed",
        rawInput: { CommandLine: "gh pr create --fill", Cwd: "/repo" },
        rawOutput: "https://github.com/acme/app/pull/55\n",
      }),
    ).toMatchObject([
      {
        type: "tool.updated",
        callId: "t-pr",
        kind: "execute",
        title: "gh pr create --fill",
        status: "completed",
        detail: "https://github.com/acme/app/pull/55",
      },
    ]);
    expect(parse({ sessionUpdate: "plan", entries: [{ content: "Check code", status: "pending" }] }))
      .toMatchObject([{ type: "tasks.updated", items: [{ text: "Check code" }] }]);
    expect(parse({ sessionUpdate: "available_commands_update", availableCommands: [] })).toEqual([]);
  });
});

describe("antigravity model selection", () => {
  it("keeps Gemini, Claude, and GPT-OSS models in the catalog and the turn", () => {
    const models = antigravity.modelsFromSessionNew({
      configOptions: [{ id: "model", category: "model", currentValue: "claude-opus-5-5", options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
        { value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
        { value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
      ] }],
    });
    expect(models.map((model) => model.nativeId)).toEqual([
      "gemini-4-neon",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "gpt-oss-120b-medium",
    ]);
    const option = antigravity.readConfigOptions([{ id: "model", currentValue: "claude-opus-5-5",
      options: [{ value: "claude-opus-5-5" }, { value: "gemini-4-carbon" }, { value: "gpt-oss-120b-medium" }] }])[0];
    expect(antigravity.antigravityModelChoice("gemini-4-neon", option)).toBe("gemini-4-neon");
    expect(antigravity.antigravityModelChoice("claude-opus-5-5", option)).toBe("claude-opus-5-5");
    expect(antigravity.antigravityModelChoice("gpt-oss-120b-medium", option)).toBe("gpt-oss-120b-medium");
    expect(antigravity.antigravityModelChoice("", option)).toBe("claude-opus-5-5");
    expect(antigravity.antigravityModelChoice("", { id: "model", currentValue: "gemini-4-argon" }))
      .toBe("gemini-4-argon");
    expect(antigravity.antigravityModelChoice("", { id: "model" })).toBeUndefined();
  });

  it("narrows per-model effort levels from availableModels for Gemini, Claude, GPT-OSS and orchestrators", () => {
    const models = antigravity.modelsFromSessionNew({
      models: {
        currentModelId: "gemini-4-neon-high",
        availableModels: [
          { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
          { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
          { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
          { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
          { modelId: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
          { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
          { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
          { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
          { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
          { modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
          { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
          { modelId: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
          { modelId: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)" },
          { modelId: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
          { modelId: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
        ],
      },
      configOptions: [
        {
          id: "model",
          category: "model",
          currentValue: "gemini-4-neon",
          options: [
            { value: "gemini-4-neon", name: "Gemini 4 Neon" },
            { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
            { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
            { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
            { value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
            { value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
          ],
        },
        {
          id: "thought_level",
          category: "thought_level",
          currentValue: "xhigh",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
            { value: "xhigh", name: "Extra" },
          ],
        },
      ],
    });
    expect(models.map((m) => m.nativeId)).toEqual([
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-pro-orchestrator-neon",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "gpt-oss-120b-medium",
    ]);
    expect(models[0].settings?.[0]).toEqual({
      id: "effort",
      label: "Effort",
      kind: "select",
      value: "xhigh",
      options: [
        { value: "low", label: "Low" },
        { value: "medium", label: "Medium" },
        { value: "high", label: "High" },
        { value: "xhigh", label: "Extra High" },
      ],
    });
    expect(models[1].settings?.[0]).toEqual({
      id: "effort",
      label: "Effort",
      kind: "select",
      value: "high",
      options: [
        { value: "low", label: "Low" },
        { value: "medium", label: "Medium" },
        { value: "high", label: "High" },
      ],
    });
    expect(models[2].settings).toBeUndefined();
    expect(models[3].settings?.[0]).toEqual({
      id: "effort",
      label: "Effort",
      kind: "select",
      value: "high",
      options: [
        { value: "low", label: "Low" },
        { value: "medium", label: "Medium" },
        { value: "high", label: "High" },
      ],
    });
    expect(models[4].settings?.[0]).toEqual({
      id: "effort",
      label: "Effort",
      kind: "select",
      value: "high",
      options: [
        { value: "low", label: "Low" },
        { value: "medium", label: "Medium" },
        { value: "high", label: "High" },
      ],
    });
    expect(models[5].settings).toBeUndefined();
    expect(antigravity.nearestAntigravityEffort("xhigh", ["low", "medium", "high"])).toBe("high");
    expect(antigravity.nearestAntigravityEffort("max", ["low", "medium", "high", "xhigh"])).toBe("xhigh");

    // Distinct base model ending in an effort word must not collide with shorter prefix.
    const collided = antigravity.modelsFromSessionNew({
      models: {
        availableModels: [
          { modelId: "gemini-5-pro-low", name: "Gemini 5 Pro (Low)" },
          { modelId: "gemini-5-pro-high", name: "Gemini 5 Pro (High)" },
          { modelId: "gemini-5-pro-max", name: "Gemini 5 Pro Max" },
        ],
      },
      configOptions: [
        {
          id: "model",
          category: "model",
          currentValue: "gemini-5-pro",
          options: [
            { value: "gemini-5-pro", name: "Gemini 5 Pro" },
            { value: "gemini-5-pro-max", name: "Gemini 5 Pro Max" },
          ],
        },
      ],
    });
    expect(collided[0].settings?.[0].options.map((o) => o.value)).toEqual(["low", "high"]);
    expect(collided[1].settings).toBeUndefined();
  });
});

describe("antigravity usage metrics and accumulation", () => {
  it("parses ACP cachedReadTokens, cachedWriteTokens, and thoughtTokens from prompt results and updates", () => {
    expect(
      antigravity.turnMetricsFromPromptResult({
        stopReason: "end_turn",
        usage: {
          inputTokens: 100,
          cachedReadTokens: 400,
          cachedWriteTokens: 0,
          outputTokens: 50,
          thoughtTokens: 20,
          totalTokens: 550,
        },
      }),
    ).toEqual({
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 400,
      cacheWriteTokens: 0,
      cacheHitPercent: 80,
    });

    // Falls back to thoughtTokens only when outputTokens is omitted.
    expect(
      antigravity.turnMetricsFromPromptResult({
        stopReason: "end_turn",
        usage: {
          input_tokens: 60,
          thought_tokens: 15,
          cached_read_tokens: 40,
        },
      }),
    ).toEqual({
      inputTokens: 60,
      outputTokens: 15,
      cacheReadTokens: 40,
      cacheHitPercent: 40,
    });

    // Still recognizes legacy cacheReadTokens / cache_creation_input_tokens aliases.
    expect(
      antigravity.usageMetricsFromRecord({
        inputTokens: 50,
        outputTokens: 10,
        cacheReadTokens: 100,
        cache_creation_input_tokens: 50,
      }),
    ).toEqual({
      inputTokens: 50,
      outputTokens: 10,
      cacheReadTokens: 100,
      cacheWriteTokens: 50,
      cacheHitPercent: 50,
    });

    expect(
      antigravity.turnMetricsFromPromptResult({ stopReason: "end_turn" }),
    ).toBeNull();

    // Update notifications emit both context usage and turn.metrics with ACP cache fields.
    expect(
      antigravity.eventsFromAcpUpdate({
        update: {
          sessionUpdate: "turn_completed",
          usage: {
            inputTokens: 100,
            cachedReadTokens: 300,
            cachedWriteTokens: 100,
            outputTokens: 40,
            thoughtTokens: 12,
            totalTokens: 540,
          },
        },
      }),
    ).toEqual([
      { type: "context", used: 540 },
      {
        type: "turn.metrics",
        inputTokens: 100,
        outputTokens: 40,
        cacheReadTokens: 300,
        cacheWriteTokens: 100,
        cacheHitPercent: 60,
      },
    ]);
  });

  it("accumulates disjoint prompt segments and recomputes cacheHitPercent from summed totals", () => {
    const seg1 = antigravity.turnMetricsFromPromptResult({
      stopReason: "end_turn",
      usage: {
        inputTokens: 100,
        cachedReadTokens: 0,
        cachedWriteTokens: 100,
        outputTokens: 20,
      },
    });
    const seg2 = antigravity.turnMetricsFromPromptResult({
      stopReason: "end_turn",
      usage: {
        inputTokens: 50,
        cachedReadTokens: 250,
        cachedWriteTokens: 0,
        outputTokens: 30,
      },
    });
    const seg3 = antigravity.turnMetricsFromPromptResult({
      stopReason: "end_turn",
      usage: {
        inputTokens: 50,
        cachedReadTokens: 450,
        cachedWriteTokens: 0,
        outputTokens: 25,
      },
    });

    const after1 = antigravity.accumulateTurnMetrics(null, seg1);
    expect(after1).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 0,
      cacheWriteTokens: 100,
      cacheHitPercent: 0,
    });

    const after2 = antigravity.accumulateTurnMetrics(after1, seg2);
    expect(after2).toEqual({
      inputTokens: 150,
      outputTokens: 50,
      cacheReadTokens: 250,
      cacheWriteTokens: 100,
      cacheHitPercent: 50,
    });

    const after3 = antigravity.accumulateTurnMetrics(after2, seg3);
    expect(after3).toEqual({
      inputTokens: 200,
      outputTokens: 75,
      cacheReadTokens: 700,
      cacheWriteTokens: 100,
      cacheHitPercent: 70,
    });

    // Omitted usage on the first segment leaves null until a later segment reports usage.
    expect(antigravity.accumulateTurnMetrics(null, null)).toBeNull();
    expect(antigravity.accumulateTurnMetrics(null, seg2)).toEqual({
      inputTokens: 50,
      outputTokens: 30,
      cacheReadTokens: 250,
      cacheWriteTokens: 0,
      cacheHitPercent: (250 / 300) * 100,
    });

    // Recomputes cacheHitPercent even when only a later segment reports cache fields.
    const mixed = antigravity.accumulateTurnMetrics(
      { inputTokens: 100, outputTokens: 10 },
      { inputTokens: 50, outputTokens: 20, cacheReadTokens: 150 },
    );
    expect(mixed).toEqual({
      inputTokens: 150,
      outputTokens: 30,
      cacheReadTokens: 150,
      cacheHitPercent: 50,
    });

    // Omits cacheHitPercent when denominator is zero or no cache fields were reported.
    expect(
      antigravity.accumulateTurnMetrics(
        { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      ),
    ).toEqual({
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    expect(
      antigravity.accumulateTurnMetrics(
        { inputTokens: 40, outputTokens: 10 },
        { inputTokens: 60, outputTokens: 20 },
      ),
    ).toEqual({
      inputTokens: 100,
      outputTokens: 30,
    });
  });
});

describe("antigravity elicitation (ask_question)", () => {
  const sampleWireParams = {
    sessionId: "sess-1",
    toolCallId: "call_ask_1",
    mode: "form",
    message: "The agent has 2 questions.",
    requestedSchema: {
      type: "object",
      properties: {
        q1: {
          type: "string",
          title: "Favorite color?",
          oneOf: [
            { const: "1", title: "(Recommended) Blue" },
            { const: "2", title: "Green" },
          ],
        },
        q1_other: {
          type: "string",
          title: "Other",
          description: "Optional free-form answer to: Favorite color?",
        },
        q2: {
          type: "array",
          title: "Pick fruits",
          items: {
            anyOf: [
              { const: "1", title: "Apple" },
              { const: "2", title: "Banana" },
              { const: "3", title: "Cherry" },
            ],
          },
        },
        q2_other: {
          type: "string",
          title: "Other",
          description: "Optional free-form answer to: Pick fruits",
        },
      },
    },
  };

  it("parses single-select and multi-select elicitation forms and pairs q{n}_other siblings", () => {
    const parsed = antigravity.elicitationRequestFromAcp(sampleWireParams);
    expect(parsed).toEqual({
      title: "The agent has 2 questions.",
      callId: "call_ask_1",
      otherKeys: { q1: "q1_other", q2: "q2_other" },
      questions: [
        {
          id: "q1",
          prompt: "Favorite color?",
          multiSelect: false,
          allowCustom: true,
          options: [
            { id: "1", label: "(Recommended) Blue" },
            { id: "2", label: "Green" },
          ],
        },
        {
          id: "q2",
          prompt: "Pick fruits",
          multiSelect: true,
          allowCustom: true,
          options: [
            { id: "1", label: "Apple" },
            { id: "2", label: "Banana" },
            { id: "3", label: "Cherry" },
          ],
        },
      ],
    });
  });

  it("sorts q{n} numerically (q1..q10) and appends non-q{n} non-*_other properties deterministically", () => {
    const parsed = antigravity.elicitationRequestFromAcp({
      mode: "form",
      tool_call_id: "call_snake",
      requestedSchema: {
        type: "object",
        properties: {
          q10: { type: "string", title: "Tenth", oneOf: [{ const: "1", title: "Ten" }] },
          zebra: { type: "string", title: "Zebra", enum: ["Z1", "Z2"] },
          q2: { type: "string", title: "Second", anyOf: [{ const: "a", title: "Alpha" }] },
          q2_other: { type: "string", title: "Other" },
          alpha: { type: "array", title: "Alpha list", items: { oneOf: [{ const: "x", title: "X" }] } },
          alpha_other: { type: "string", title: "Other" },
          ignored_bool: { type: "boolean", title: "Flag" },
          orphan_other: { type: "string", title: "Orphan Other" },
          q1: { type: "string", description: "First description", oneOf: [{ const: "1" }] },
        },
      },
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.callId).toBe("call_snake");
    expect(parsed!.title).toBe("First description");
    expect(parsed!.questions.map((q) => q.id)).toEqual([
      "q1",
      "q2",
      "q10",
      "alpha",
      "orphan_other",
      "zebra",
    ]);
    expect(parsed!.questions[0]).toEqual({
      id: "q1",
      prompt: "First description",
      multiSelect: false,
      allowCustom: false,
      options: [{ id: "1", label: "1" }],
    });
    expect(parsed!.questions[1].allowCustom).toBe(true);
    expect(parsed!.questions[2].allowCustom).toBe(false);
    expect(parsed!.questions[3]).toEqual({
      id: "alpha",
      prompt: "Alpha list",
      multiSelect: true,
      allowCustom: true,
      options: [{ id: "x", label: "X" }],
    });
    expect(parsed!.questions[4]).toEqual({
      id: "orphan_other",
      prompt: "Orphan Other",
      multiSelect: false,
      allowCustom: true,
      options: [],
    });
    expect(parsed!.questions[5]).toEqual({
      id: "zebra",
      prompt: "Zebra",
      multiSelect: false,
      allowCustom: false,
      options: [
        { id: "Z1", label: "Z1" },
        { id: "Z2", label: "Z2" },
      ],
    });
    expect(parsed!.otherKeys).toEqual({ q2: "q2_other", alpha: "alpha_other" });
  });

  it("supports pure free-form questions, array items.enum, and prompt fallbacks", () => {
    const singleFreeForm = antigravity.elicitationRequestFromAcp({
      mode: "form",
      message: "  What branch name?  ",
      requestedSchema: {
        type: "object",
        properties: {
          q1: { type: "string" },
        },
      },
    });
    expect(singleFreeForm).toEqual({
      title: "What branch name?",
      otherKeys: {},
      questions: [
        {
          id: "q1",
          prompt: "What branch name?",
          multiSelect: false,
          allowCustom: true,
          options: [],
        },
      ],
    });

    const multiPromptFallback = antigravity.elicitationRequestFromAcp({
      mode: "form",
      message: "Answer both",
      requestedSchema: {
        type: "object",
        properties: {
          q1: { type: "string" },
          q2: { type: "array", items: { enum: ["A", "B"] } },
        },
      },
    });
    expect(multiPromptFallback?.questions).toEqual([
      {
        id: "q1",
        prompt: "q1",
        multiSelect: false,
        allowCustom: true,
        options: [],
      },
      {
        id: "q2",
        prompt: "q2",
        multiSelect: true,
        allowCustom: false,
        options: [
          { id: "A", label: "A" },
          { id: "B", label: "B" },
        ],
      },
    ]);
  });

  it("returns null for non-form modes or empty/unsupported schemas", () => {
    expect(antigravity.elicitationRequestFromAcp(null)).toBeNull();
    expect(antigravity.elicitationRequestFromAcp({})).toBeNull();
    expect(
      antigravity.elicitationRequestFromAcp({
        mode: "url",
        requestedSchema: { properties: { q1: { type: "string" } } },
      }),
    ).toBeNull();
    expect(
      antigravity.elicitationRequestFromAcp({
        mode: "form",
        requestedSchema: { type: "object", properties: {} },
      }),
    ).toBeNull();
    expect(
      antigravity.elicitationRequestFromAcp({
        mode: "form",
        requestedSchema: {
          type: "object",
          properties: {
            enabled: { type: "boolean" },
            count: { type: "number" },
          },
        },
      }),
    ).toBeNull();
  });

  it("treats orphan *_other properties as standalone questions and trims whitespace const fallback labels", () => {
    const parsed = antigravity.elicitationRequestFromAcp({
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: {
          q1: {
            type: "string",
            title: "Pick one",
            oneOf: [
              { const: "  spaced  " },
              { const: "  blank-title  ", title: "   " },
            ],
          },
          foo_other: { type: "string", title: "Standalone Foo Other" },
          flag: { type: "boolean", title: "Flag" },
          flag_other: { type: "string", title: "Non-question Base Other" },
          _other: { type: "string", title: "Empty Base Other" },
          q1_other: {
            type: "array",
            title: "Array Other",
            items: { enum: ["A"] },
          },
        },
      },
    });
    expect(parsed).toEqual({
      title: "Pick one",
      otherKeys: {},
      questions: [
        {
          id: "q1",
          prompt: "Pick one",
          multiSelect: false,
          allowCustom: false,
          options: [
            { id: "  spaced  ", label: "spaced" },
            { id: "  blank-title  ", label: "blank-title" },
          ],
        },
        {
          id: "_other",
          prompt: "Empty Base Other",
          multiSelect: false,
          allowCustom: true,
          options: [],
        },
        {
          id: "flag_other",
          prompt: "Non-question Base Other",
          multiSelect: false,
          allowCustom: true,
          options: [],
        },
        {
          id: "foo_other",
          prompt: "Standalone Foo Other",
          multiSelect: false,
          allowCustom: true,
          options: [],
        },
        {
          id: "q1_other",
          prompt: "Array Other",
          multiSelect: true,
          allowCustom: false,
          options: [{ id: "A", label: "A" }],
        },
      ],
    });
  });

  it("preserves a real schema option titled Other unless custom text is submitted when allowCustom is enabled", () => {
    const withoutOtherKey = antigravity.elicitationRequestFromAcp({
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: {
          q1: {
            type: "string",
            title: "Category?",
            oneOf: [
              { const: "1", title: "Bug" },
              { const: "2", title: "Feature" },
              { const: "3", title: "Other" },
            ],
          },
        },
      },
    })!;
    expect(withoutOtherKey.questions[0].allowCustom).toBe(false);
    expect(
      antigravity.elicitationResponseFromReply(
        { kind: "answered", answers: { q1: ["3"] } },
        withoutOtherKey.questions,
        withoutOtherKey.otherKeys,
      ),
    ).toEqual({
      action: "accept",
      content: { q1: "3" },
    });

    const withOtherKey = antigravity.elicitationRequestFromAcp({
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: {
          q1: {
            type: "string",
            title: "Category?",
            oneOf: [
              { const: "1", title: "Bug" },
              { const: "3", title: "Other" },
            ],
          },
          q1_other: { type: "string", title: "Other" },
        },
      },
    })!;
    expect(withOtherKey.questions[0].allowCustom).toBe(true);

    // Real "Other" option without custom text sends "3".
    expect(
      antigravity.elicitationResponseFromReply(
        { kind: "answered", answers: { q1: ["3"] } },
        withOtherKey.questions,
        withOtherKey.otherKeys,
      ),
    ).toEqual({
      action: "accept",
      content: { q1: "3" },
    });

    // Real "Other" option with custom text sends q1_other instead of "3".
    expect(
      antigravity.elicitationResponseFromReply(
        { kind: "answered", answers: { q1: ["3"] }, custom: { q1: "Custom" } },
        withOtherKey.questions,
        withOtherKey.otherKeys,
      ),
    ).toEqual({
      action: "accept",
      content: { q1_other: "Custom" },
    });
  });

  it("encodes option-only, write-in-only, combined, multi-select, partial skip, free-form, and skipped replies", () => {
    const parsed = antigravity.elicitationRequestFromAcp(sampleWireParams)!;

    // Option-only (deduplicates & ignores unknown option IDs).
    expect(
      antigravity.elicitationResponseFromReply(
        {
          kind: "answered",
          answers: { q1: ["1", "unknown"], q2: ["1", "2", "1", "99"] },
        },
        parsed.questions,
        parsed.otherKeys,
      ),
    ).toEqual({
      action: "accept",
      content: { q1: "1", q2: ["1", "2"] },
    });

    // Write-in-only (both via CUSTOM_OPTION_ID and empty answers).
    expect(
      antigravity.elicitationResponseFromReply(
        {
          kind: "answered",
          answers: { q1: [CUSTOM_OPTION_ID] },
          custom: { q1: "  Purple  " },
        },
        parsed.questions,
        parsed.otherKeys,
      ),
    ).toEqual({
      action: "accept",
      content: { q1_other: "Purple" },
    });

    expect(
      antigravity.elicitationResponseFromReply(
        {
          kind: "answered",
          answers: {},
          custom: { q1: "Purple" },
        },
        parsed.questions,
        parsed.otherKeys,
      ),
    ).toEqual({
      action: "accept",
      content: { q1_other: "Purple" },
    });

    // Option + write-in on single-select and multi-select.
    expect(
      antigravity.elicitationResponseFromReply(
        {
          kind: "answered",
          answers: { q1: ["1"], q2: ["1", "3", CUSTOM_OPTION_ID] },
          custom: { q1: "Custom", q2: "Mango" },
        },
        parsed.questions,
        parsed.otherKeys,
      ),
    ).toEqual({
      action: "accept",
      content: {
        q1: "1",
        q1_other: "Custom",
        q2: ["1", "3"],
        q2_other: "Mango",
      },
    });

    // Partial skip omits the unanswered question.
    expect(
      antigravity.elicitationResponseFromReply(
        {
          kind: "answered",
          answers: { q2: ["2"] },
        },
        parsed.questions,
        parsed.otherKeys,
      ),
    ).toEqual({
      action: "accept",
      content: { q2: ["2"] },
    });

    // Pure free-form string and array questions write directly to q.id.
    const freeForm = antigravity.elicitationRequestFromAcp({
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: {
          q1: { type: "string", title: "Name" },
          q2: { type: "array", title: "Tags" },
        },
      },
    })!;
    expect(
      antigravity.elicitationResponseFromReply(
        {
          kind: "answered",
          answers: {},
          custom: { q1: "  Alpha  ", q2: "  tag-1  " },
        },
        freeForm.questions,
        freeForm.otherKeys,
      ),
    ).toEqual({
      action: "accept",
      content: { q1: "Alpha", q2: ["tag-1"] },
    });

    // Skipped or empty effective answers decline.
    expect(
      antigravity.elicitationResponseFromReply(
        { kind: "skipped" },
        parsed.questions,
        parsed.otherKeys,
      ),
    ).toEqual({ action: "decline" });
    expect(
      antigravity.elicitationResponseFromReply(
        { kind: "answered", answers: { q1: [CUSTOM_OPTION_ID] }, custom: { q1: "   " } },
        parsed.questions,
        parsed.otherKeys,
      ),
    ).toEqual({ action: "decline" });
  });
});
