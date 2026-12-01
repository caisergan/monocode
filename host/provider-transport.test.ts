import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HostChildBackend } from "./child-backend";
import { HostStore } from "./store";
import { HostEngine } from "./engine";
import { hostProviders } from "./providers";
import { discoverCodexModels } from "../src/integrations/harness/providers/codex/codexCatalog";
import { discoverClaudeModels } from "../src/integrations/harness/providers/claude/claudeCatalog";
import {
  discoverPiModels,
  discoverOmpModels,
} from "../src/integrations/harness/providers/pi/piCatalog";
import {
  acquireHarnessBridge,
  configureChildBackend,
} from "../src/integrations/harness/core/child";

const fixtureHome = vi.hoisted(() => ({ path: "" }));
vi.mock("node:os", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:os")>();
  return { ...original, homedir: () => fixtureHome.path };
});

// Real subprocesses exercise framing, startup, stdout delivery and teardown
// through the existing production adapters without contacting a paid model.
const fixture = `#!/usr/bin/env node
const readline = require('node:readline');
const fs = require('node:fs');
const path = require('node:path');
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
// Records what each turn actually received, so tests can prove that settings
// applied between turns reach the provider.
const record = value => fs.appendFileSync(path.join(__dirname, 'calls.log'), JSON.stringify(value) + '\\n');
let heldAcpPrompt = null;
let pendingElicitation = null;
if (!process.argv.includes('app-server')) record({claudeArgs: process.argv.slice(2)});
// Isolated Claude text helpers announce readiness without a control request.
if (process.argv.includes('--no-session-persistence') && !process.argv.includes('--session-id')) send({type: 'system', subtype: 'init', session_id: 'fixture-claude'});
// Devin reports where \`devin auth login\` saved its key.
if (process.argv.slice(2).join(' ') === 'auth status') {
  process.stdout.write('Logged in.\\n  Credentials path: ' + path.join(__dirname, 'credentials.toml') + '\\n');
  process.exit(0);
}
readline.createInterface({input: process.stdin}).on('line', line => {
  const request = JSON.parse(line);
  if (request.jsonrpc === '2.0') {
    if (request.id == null) return;
    if (!request.method && (request.result !== undefined || request.error)) {
      if (pendingElicitation && request.id === pendingElicitation.elicitationId) {
        const pending = pendingElicitation;
        pendingElicitation = null;
        record({
          acpElicitationReply: {
            id: request.id,
            idType: typeof request.id,
            result: request.result,
          },
        });
        send({jsonrpc: '2.0', method: 'session/update', params: {sessionId: 'fixture_acp', update: {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Antigravity question answered'}}}});
        send({jsonrpc: '2.0', id: pending.promptId, result: {stopReason: 'end_turn'}});
      }
      return;
    }
    if (request.method === 'authenticate') record({authenticate: request.params});
    if (request.method === 'session/prompt') {
      const promptText = Array.isArray(request.params?.prompt)
        ? request.params.prompt.map(block => block?.text || '').join('')
        : '';
      if (promptText.includes('ASK_QUESTION')) {
        pendingElicitation = { promptId: request.id, elicitationId: '1' };
        send({
          jsonrpc: '2.0',
          id: '1',
          method: 'elicitation/create',
          params: {
            sessionId: 'fixture_acp',
            toolCallId: 'call_ask_1',
            mode: 'form',
            message: 'The agent has 2 questions.',
            requestedSchema: {
              type: 'object',
              properties: {
                q1: {
                  type: 'string',
                  title: 'Favorite color?',
                  oneOf: [
                    { const: '1', title: '(Recommended) Blue' },
                    { const: '2', title: 'Green' },
                  ],
                },
                q1_other: {
                  type: 'string',
                  title: 'Other',
                  description: 'Optional free-form answer to: Favorite color?',
                },
                q2: {
                  type: 'array',
                  title: 'Pick fruits',
                  items: {
                    anyOf: [
                      { const: '1', title: 'Apple' },
                      { const: '2', title: 'Banana' },
                      { const: '3', title: 'Cherry' },
                    ],
                  },
                },
                q2_other: {
                  type: 'string',
                  title: 'Other',
                  description: 'Optional free-form answer to: Pick fruits',
                },
              },
            },
          },
        });
        return;
      }
      if (promptText.includes('STEER_HOLD') && !heldAcpPrompt) {
        heldAcpPrompt = { id: request.id };
        send({jsonrpc: '2.0', method: 'session/update', params: {sessionId: 'fixture_acp', update: {sessionUpdate: 'tool_call', toolCallId: 'steer-tool', title: 'Run check', kind: 'execute', status: 'in_progress'}}});
        send({jsonrpc: '2.0', method: 'session/update', params: {sessionId: 'fixture_acp', update: {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Initial segment '}}}});
        record({acpHeld: request.id});
        return;
      }
      if (heldAcpPrompt) {
        const prior = heldAcpPrompt;
        heldAcpPrompt = null;
        // Mimic agy 1.5.19: immediately resolve the prior prompt with early end_turn
        // while keeping the tool and steered continuation running under this request id.
        send({
          jsonrpc: '2.0',
          id: prior.id,
          result: {
            stopReason: 'end_turn',
            usage: { inputTokens: 100, cachedReadTokens: 0, cachedWriteTokens: 100, outputTokens: 20, thoughtTokens: 5, totalTokens: 220 },
          },
        });
        record({acpEarlyEnd: prior.id, acpSteerPrompt: promptText});
        const gate = path.join(__dirname, 'steer-release.flag');
        const finishSteer = () => {
          send({jsonrpc: '2.0', method: 'session/update', params: {sessionId: 'fixture_acp', update: {sessionUpdate: 'tool_call_update', toolCallId: 'steer-tool', status: 'completed'}}});
          send({jsonrpc: '2.0', method: 'session/update', params: {sessionId: 'fixture_acp', update: {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Steered continuation completed'}}}});
          send({
            jsonrpc: '2.0',
            id: request.id,
            result: {
              stopReason: 'end_turn',
              usage: { inputTokens: 50, cachedReadTokens: 250, cachedWriteTokens: 0, outputTokens: 30, thoughtTokens: 10, totalTokens: 330 },
            },
          });
          record({acpFinalEnd: request.id});
        };
        const poll = setInterval(() => {
          if (!fs.existsSync(gate)) return;
          clearInterval(poll);
          finishSteer();
        }, 10);
        return;
      }
      send({jsonrpc: '2.0', method: 'session/update', params: {sessionId: 'fixture_acp', update: {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Headless ACP completed'}}}});
      setTimeout(() => send({jsonrpc: '2.0', id: request.id, result: {stopReason: 'end_turn'}}), 30);
    } else {
      send({jsonrpc: '2.0', id: request.id, result: request.method === 'session/new' || request.method === 'session/load' || request.method === 'session/resume' ? {sessionId: 'fixture_acp', configOptions: []} : {}});
    }
    return;
  }
  if (request.method === 'initialize') send({id: request.id, result: {}});
  if (request.method === 'account/read') send({id: request.id, result: {account: {type: 'fixture'}, requiresOpenaiAuth: false}});
  if (request.method === 'model/list') send({id: request.id, result: {data: [{model: 'fixture-model', displayName: 'Fixture model', supportedReasoningEfforts: ['low', 'high']}], nextCursor: null}});
  if (request.method === 'thread/start' || request.method === 'thread/resume') send({id: request.id, result: {thread: {id: 'fixture-thread'}}});
  if (request.method === 'turn/start') {
    record({codexEffort: request.params.effort ?? null, codexInput: request.params.input});
    send({id: request.id, result: {turn: {id: 'fixture-turn'}}});
    setTimeout(() => {
      send({method: 'item/agentMessage/delta', params: {threadId: 'fixture-thread', turnId: 'fixture-turn', itemId: 'message', delta: 'Headless Codex completed'}});
      send({method: 'turn/completed', params: {threadId: 'fixture-thread', turn: {id: 'fixture-turn', status: 'completed'}}});
    }, 30);
  }
  if (request.type === 'control_request' && request.request.subtype === 'initialize') {
    send({type: 'system', subtype: 'init', session_id: 'fixture-claude'});
    send({type: 'control_response', response: {subtype: 'success', request_id: request.request_id}});
  }
  if (request.type === 'control_request' && request.request.subtype === 'list_models') send({type: 'control_response', response: {subtype: 'success', request_id: request.request_id, response: {models: [{value: 'claude-fixture-model', resolvedModel: 'claude-fixture-model', displayName: 'Fixture Claude'}]}}});
  if (request.type === 'user') {
    record({claudeTurn: {args: process.argv.slice(2), content: request.message.content}});
    setTimeout(() => {
      send({type: 'assistant', session_id: 'fixture-claude', message: {content: [{type: 'text', text: 'Headless Claude completed'}]}});
      send({type: 'result', subtype: 'success', session_id: 'fixture-claude'});
    }, 30);
  }
  if (request.type === 'get_state') send({type: 'response', id: request.id, command: 'get_state', success: true, data: {sessionId: 'fixture_pi', model: {provider: 'openai', id: 'fixture-model', contextWindow: 100000}}});
  if (request.type === 'get_session_stats') send({type: 'response', id: request.id, command: 'get_session_stats', success: true, data: {contextWindow: 100000}});
  if (request.type === 'get_available_models') send({type: 'response', id: request.id, command: 'get_available_models', success: true, data: {models: [{provider: 'openai', id: 'fixture-model', name: 'Fixture model'}]}});
  if (request.type === 'prompt') {
    send({type: 'response', id: request.id, command: 'prompt', success: true, data: {}});
    setTimeout(() => {
      send({type: 'message_update', assistantMessageEvent: {type: 'text_delta', delta: 'Headless Pi completed'}});
      send({type: 'agent_settled'});
    }, 30);
  }
});
`;

type FixtureCall = {
  claudeArgs?: string[];
  codexEffort?: string | null;
  codexInput?: Array<{ type: string; text?: string }>;
  claudeTurn?: {
    args: string[];
    content: Array<{ type: string; text?: string }>;
  };
  acpHeld?: number;
  acpEarlyEnd?: number;
  acpSteerPrompt?: string;
  acpFinalEnd?: number;
  acpElicitationReply?: {
    id: string | number;
    idType: string;
    result: unknown;
  };
};

describe("existing providers over headless process I/O", () => {
  let directory: string;
  let backend: HostChildBackend;
  let release: () => void;
  let store: HostStore;
  let engine: HostEngine;
  function readCalls(): FixtureCall[] {
    return readFileSync(join(directory, "calls.log"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }

  beforeAll(async () => {
    directory = realpathSync(
      mkdtempSync(join(tmpdir(), "monocode-provider-test-")),
    );
    fixtureHome.path = directory;
    const configHome = join(directory, ".config");
    vi.stubEnv("XDG_CONFIG_HOME", configHome);
    vi.stubEnv("APPDATA", configHome);
    mkdirSync(join(configHome, "devin"), { recursive: true });
    writeFileSync(
      join(configHome, "devin", "config.json"),
      `{
        // Preserve the user's settings when adding supervised permissions.
        "agent": { "model": "swe-2-high" },
        "permissions": {
          "allow": ["Exec(git status)"],
          "deny": ["Write(.env*)"],
          "ask": ["exec"]
        }
      }`,
    );
    const binary = join(directory, "provider.cjs");
    writeFileSync(join(directory, "calls.log"), "");
    writeFileSync(binary, fixture, { mode: 0o700 });
    writeFileSync(
      join(directory, "credentials.toml"),
      'windsurf_api_key = "fixture-devin-key"\n',
    );
    backend = new HostChildBackend({
      codex: binary,
      claude: binary,
      pi: binary,
      omp: binary,
      cursor: binary,
      grok: binary,
      fx: binary,
      hermes: binary,
      antigravity: binary,
      devin: binary,
    });
    configureChildBackend(backend);
    release = await acquireHarnessBridge();
    store = new HostStore(join(directory, "host.db"));
    engine = new HostEngine(store, hostProviders);
  });
  afterAll(async () => {
    await engine?.close();
    await backend?.close();
    release?.();
    store?.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
    fixtureHome.path = "";
  });

  it("discovers host models in parallel without probe process collisions", async () => {
    const [codexA, codexB, claudeA, claudeB, piA, piB, ompA, ompB] =
      await Promise.all([
        discoverCodexModels(directory),
        discoverCodexModels(directory),
        discoverClaudeModels(directory),
        discoverClaudeModels(directory),
        discoverPiModels(directory),
        discoverPiModels(directory),
        discoverOmpModels(directory),
        discoverOmpModels(directory),
      ]);
    expect(codexA).toEqual(codexB);
    expect(codexA[0]).toMatchObject({ id: "codex:fixture-model" });
    expect(claudeA).toEqual(claudeB);
    expect(claudeA[0]).toMatchObject({ nativeId: "claude-fixture-model" });
    expect(piA).toEqual(piB);
    expect(piA[0]).toMatchObject({ id: "pi:openai/fixture-model" });
    expect(ompA).toEqual(ompB);
    expect(ompA[0]).toMatchObject({ id: "omp:openai/fixture-model" });
  });

  it.each(["codex", "claude"] as const)(
    "completes and resumes %s with no React or Tauri process",
    async (harness) => {
      const project = await engine.openProject(directory);
      const { sessionId } = engine.command({
        type: "create",
        commandId: `create-${harness}`,
        projectId: project.id,
        harness,
        model: `${harness}:test`,
        runtimeMode: "supervised",
      });
      for (let turn = 0; turn < 2; turn++) {
        engine.command({
          type: "send",
          commandId: `${harness}-${turn}`,
          sessionId,
          text: "hello",
        });
        await vi.waitFor(
          () => expect(store.session(sessionId).status).toBe("idle"),
          { timeout: 4_000 },
        );
        const state = store.session(sessionId).session;
        expect(
          state.blocks.filter((block) => block.role === "assistant"),
        ).toHaveLength(turn + 1);
        expect(state.blocks.at(-1)?.text).toContain("completed");
        expect(state.providerSessionId).toBeTruthy();
      }
    },
  );

  it.each(["pi", "omp"] as const)(
    "completes and resumes %s over the host RPC transport",
    async (harness) => {
      const project = await engine.openProject(directory);
      const { sessionId } = engine.command({
        type: "create",
        commandId: `create-${harness}`,
        projectId: project.id,
        harness,
        model: `${harness}:default`,
        runtimeMode: "supervised",
      });
      for (let turn = 0; turn < 2; turn++) {
        engine.command({
          type: "send",
          commandId: `${harness}-send-${turn}`,
          sessionId,
          text: "hello",
        });
        await vi.waitFor(
          () => expect(store.session(sessionId).status).toBe("idle"),
          { timeout: 4_000 },
        );
        const state = store.session(sessionId).session;
        expect(
          state.blocks.filter((block) => block.role === "assistant"),
        ).toHaveLength(turn + 1);
        expect(state.blocks.at(-1)?.text).toContain("Headless Pi completed");
        expect(state.providerSessionId).toBe("fixture_pi");
      }
    },
  );

  it.each(["cursor", "grok", "fx", "hermes", "antigravity", "devin"] as const)(
    "completes a %s turn over the headless ACP transport",
    async (harness) => {
      const project = await engine.openProject(directory);
      const { sessionId } = engine.command({
        type: "create",
        commandId: `create-${harness}`,
        projectId: project.id,
        harness,
        model:
          harness === "antigravity"
            ? "antigravity:gemini-4-neon"
            : `${harness}:default`,
        runtimeMode: "supervised",
      });
      engine.command({
        type: "send",
        commandId: `${harness}-send`,
        sessionId,
        text: "hello",
      });
      await vi.waitFor(
        () => expect(store.session(sessionId).status).toBe("idle"),
        { timeout: 4_000 },
      );
      const state = store.session(sessionId).session;
      expect(state.blocks.at(-1)?.text).toContain("Headless ACP completed");
      expect(state.providerSessionId).toBe("fixture_acp");
      if (harness === "devin") {
        // The host reuses the key `devin auth login` left on its own disk.
        const log = readFileSync(join(directory, "calls.log"), "utf8");
        expect(log).toContain(
          JSON.stringify({
            authenticate: {
              methodId: "devin-browser",
              _meta: { api_key: "fixture-devin-key" },
            },
          }),
        );
        const args: string[] = log
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
          .find((call) => call.claudeArgs?.includes("--config"))?.claudeArgs;
        expect(args).toContain("acp");
        const configPath = args[args.indexOf("--config") + 1];
        expect(dirname(configPath)).toBe(
          join(directory, ".monocode-host", "devin"),
        );
        expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({
          agent: { model: "swe-2-high" },
          permissions: {
            allow: ["Exec(git status)"],
            deny: ["Write(.env*)"],
            ask: ["exec", "Write(**)"],
          },
        });
      }
    },
  );

  it("steers an active antigravity turn end-to-end across early end_turn handoff", async () => {
    expect(engine.canSteer("antigravity")).toBe(true);
    expect(engine.canSteer("grok")).toBe(false);
    const gatePath = join(directory, "steer-release.flag");
    rmSync(gatePath, { force: true });
    const project = await engine.openProject(directory);
    const { sessionId } = engine.command({
      type: "create",
      commandId: "create-antigravity-steer",
      projectId: project.id,
      harness: "antigravity",
      model: "antigravity:gemini-4-neon",
      runtimeMode: "supervised",
    });
    engine.command({
      type: "send",
      commandId: "antigravity-steer-initial",
      sessionId,
      text: "STEER_HOLD",
    });
    await vi.waitFor(
      () => expect(readCalls().some((call) => call.acpHeld != null)).toBe(true),
      { timeout: 4_000 },
    );
    const running = store.session(sessionId);
    expect(running.status).toBe("running");

    engine.command({
      type: "steer",
      commandId: "antigravity-steer-followup",
      sessionId,
      runId: running.runId!,
      text: "Pivot to steered path",
    });

    // Wait until prompt 1's early end_turn has been received and its segment
    // metrics have been flushed to SQLite on the root user block, proving the
    // turn stayed running across prompt 1's early end_turn while waiting for
    // prompt 2 without splitting metrics onto the mid-turn steer block.
    await vi.waitFor(
      () => {
        const snapshot = store.session(sessionId);
        const rootUser = snapshot.session.blocks.find(
          (block) => block.id === "antigravity-steer-initial",
        );
        expect(rootUser?.turnMetrics?.inputTokens).toBe(100);
      },
      { timeout: 4_000 },
    );
    expect(readCalls().some((call) => call.acpEarlyEnd != null)).toBe(true);
    expect(readCalls().some((call) => call.acpFinalEnd != null)).toBe(false);
    expect(store.session(sessionId).status).toBe("running");

    // Release prompt 2's steered continuation and final end_turn.
    writeFileSync(gatePath, "release");
    await vi.waitFor(
      () => expect(store.session(sessionId).status).toBe("idle"),
      { timeout: 4_000 },
    );
    expect(readCalls().some((call) => call.acpFinalEnd != null)).toBe(true);

    const finalState = store.session(sessionId).session;
    const rootBlock = finalState.blocks.find(
      (block) => block.id === "antigravity-steer-initial",
    );
    const steeredBlock = finalState.blocks.find(
      (block) => block.id === "antigravity-steer-followup",
    );
    expect(rootBlock).toMatchObject({
      role: "user",
      text: "STEER_HOLD",
      turnMetrics: {
        inputTokens: 150,
        outputTokens: 50,
        cacheReadTokens: 250,
        cacheWriteTokens: 100,
        cacheHitPercent: 50,
      },
    });
    expect(steeredBlock).toMatchObject({
      role: "user",
      text: "Pivot to steered path",
    });
    expect(steeredBlock?.turnMetrics).toBeUndefined();
    expect(
      finalState.blocks.some(
        (block) =>
          block.role === "tool" &&
          block.tool?.callId === "steer-tool" &&
          block.tool?.status === "completed",
      ),
    ).toBe(true);
    expect(
      finalState.blocks.some(
        (block) =>
          block.role === "assistant" &&
          block.text.includes("Steered continuation completed"),
      ),
    ).toBe(true);
    expect(
      finalState.blocks.some(
        (block) => block.role === "system" && block.notice === "error",
      ),
    ).toBe(false);
  });

  it("asks and answers an antigravity elicitation question end-to-end through the host engine", async () => {
    const project = await engine.openProject(directory);
    const { sessionId } = engine.command({
      type: "create",
      commandId: "create-antigravity-question",
      projectId: project.id,
      harness: "antigravity",
      model: "antigravity:gemini-4-neon",
      runtimeMode: "supervised",
    });
    engine.command({
      type: "send",
      commandId: "antigravity-question-send",
      sessionId,
      text: "ASK_QUESTION",
    });

    await vi.waitFor(
      () => {
        const snapshot = store.session(sessionId);
        expect(snapshot.session.pendingQuestion).toBeDefined();
      },
      { timeout: 4_000 },
    );

    const asking = store.session(sessionId);
    const pending = asking.session.pendingQuestion!;
    expect(typeof pending.requestId).toBe("number");
    expect(pending.title).toBe("The agent has 2 questions.");
    expect(pending.questions).toEqual([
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
    ]);

    engine.command({
      type: "answer",
      commandId: "antigravity-question-answer",
      sessionId,
      runId: asking.runId!,
      requestId: pending.requestId,
      reply: {
        kind: "answered",
        answers: { q1: ["1"], q2: ["1", "3"] },
        custom: { q2: "Mango" },
      },
    });

    await vi.waitFor(
      () => expect(store.session(sessionId).status).toBe("idle"),
      { timeout: 4_000 },
    );

    const settled = store.session(sessionId).session;
    expect(settled.pendingQuestion).toBeUndefined();
    expect(
      settled.blocks.some(
        (block) =>
          block.role === "assistant" &&
          block.text.includes("Antigravity question answered"),
      ),
    ).toBe(true);
    expect(
      settled.blocks.some(
        (block) => block.role === "system" && block.notice === "error",
      ),
    ).toBe(false);
    const elicitationReply = readCalls().find(
      (call) => call.acpElicitationReply != null,
    )?.acpElicitationReply;
    expect(elicitationReply).toEqual({
      id: "1",
      idType: "string",
      result: {
        action: "accept",
        content: {
          q1: "1",
          q2: ["1", "3"],
          q2_other: "Mango",
        },
      },
    });
  });

  it.each([
    ["codex", "codex", "reasoningEffort", false],
    ["claude", "claude", "effort", false],
    ["claude with a delayed title", "claude", "effort", true],
  ] as const)(
    "uses %s reasoning effort applied between turns on the next turn",
    async (scenario, harness, setting, delayTitle) => {
      // Hold the real first-turn title request until the foreground low turn
      // settles, then launch it before the high turn. No timing sleeps needed.
      const titleGate = Promise.withResolvers<void>();
      const generateTitle = hostProviders.claude.generateTitle!;
      let titleTask: ReturnType<typeof generateTitle> | undefined;
      const titleSpy = delayTitle
        ? vi
            .spyOn(hostProviders.claude, "generateTitle")
            .mockImplementation((input) => {
              titleTask = titleGate.promise.then(() => generateTitle(input));
              return titleTask;
            })
        : undefined;
      try {
        const commandPrefix = `effort-${scenario}`;
        const project = await engine.openProject(directory);
        const { sessionId } = engine.command({
          type: "create",
          commandId: `${commandPrefix}-create`,
          projectId: project.id,
          harness,
          model: `${harness}:test`,
          modelSettings: { [setting]: "low" },
          runtimeMode: "supervised",
        });
        const efforts: Array<string | null> = [];
        for (const [turn, effort] of ["low", "high"].entries()) {
          if (turn)
            engine.command({
              type: "configure",
              commandId: `${commandPrefix}-configure`,
              sessionId,
              model: `${harness}:test`,
              modelSettings: { [setting]: effort },
              runtimeMode: "supervised",
            });
          // Keep the shared log append-only: unrelated helper processes can
          // still write after a foreground turn has settled.
          const callOffset = readCalls().length;
          if (delayTitle && turn) {
            expect(titleTask).toBeDefined();
            titleGate.resolve();
            await titleTask;
            const titleArgs = readCalls()
              .slice(callOffset)
              .find((call) => call.claudeArgs)?.claudeArgs;
            expect(titleArgs).toBeDefined();
            expect(titleArgs?.[0]).toBe("--output-format");
            expect(titleArgs).toContain("--no-session-persistence");
            expect(titleArgs).not.toContain("--session-id");
            expect(titleArgs).not.toContain("--effort");
          }
          const text = `${commandPrefix}-${turn}`;
          engine.command({
            type: "send",
            commandId: `${commandPrefix}-${turn}`,
            sessionId,
            text,
          });
          await vi.waitFor(
            () => expect(store.session(sessionId).status).toBe("idle"),
            { timeout: 4_000 },
          );
          const state = store.session(sessionId).session;
          expect(
            state.blocks.filter((block) => block.role === "assistant"),
          ).toHaveLength(turn + 1);
          expect(state.blocks.at(-1)?.text).toContain("completed");
          const calls = readCalls().slice(callOffset);
          if (harness === "codex") {
            const foreground = calls.filter((call) =>
              call.codexInput?.some(
                (block) => block.type === "text" && block.text === text,
              ),
            );
            expect(foreground).toHaveLength(1);
            efforts.push(foreground[0].codexEffort ?? null);
          } else {
            // Correlate by the actual prompt received, never by the presence of
            // --effort: dropping that flag on a foreground turn must still fail.
            const foreground = calls.filter((call) =>
              call.claudeTurn?.content.some(
                (block) => block.type === "text" && block.text === text,
              ),
            );
            expect(foreground).toHaveLength(1);
            const args = foreground[0].claudeTurn!.args;
            expect(args).toContain("--permission-prompt-tool");
            expect(args).not.toContain("--no-session-persistence");
            expect(args.indexOf("--effort")).toBeGreaterThanOrEqual(0);
            efforts.push(args[args.indexOf("--effort") + 1] ?? null);
          }
        }
        expect(efforts).toEqual(["low", "high"]);
        expect(store.session(sessionId).session.modelSettings).toEqual({
          [setting]: "high",
        });
      } finally {
        titleGate.resolve();
        await titleTask;
        titleSpy?.mockRestore();
      }
    },
  );
});
