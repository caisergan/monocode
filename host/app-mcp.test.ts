import { afterEach, describe, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";
import { AppRelay } from "./app-relay";
import {
  encodeMcpMessage,
  handleMcpRequest,
  MCP_PROTOCOL_FALLBACK,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
  normalizeMcpCall,
  runAppMcp,
  threadToolDefinitions,
  type AppMcpInvoker,
} from "./app-mcp";

const relays: AppRelay[] = [];
afterEach(() => {
  for (const relay of relays.splice(0)) relay.close();
});

function parseContentLengthFrames(raw: Buffer): unknown[] {
  const frames: unknown[] = [];
  let rest = raw;
  while (rest.length > 0) {
    const sep = rest.indexOf("\r\n\r\n");
    if (sep < 0) throw new Error(`Incomplete Content-Length frame: ${rest.toString("utf8")}`);
    const header = rest.subarray(0, sep).toString("ascii");
    const match = /^Content-Length:\s*(\d+)$/im.exec(header);
    if (!match) throw new Error(`Missing Content-Length header: ${header}`);
    const length = Number(match[1]);
    const bodyStart = sep + 4;
    const body = rest.subarray(bodyStart, bodyStart + length).toString("utf8");
    frames.push(JSON.parse(body));
    rest = rest.subarray(bodyStart + length);
  }
  return frames;
}

function collectStream(stream: PassThrough): { read: () => Buffer } {
  const chunks: Buffer[] = [];
  stream.on("data", (chunk: Buffer | string) => {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8"));
  });
  return { read: () => Buffer.concat(chunks) };
}

describe("host app-mcp protocol", () => {
  it("echoes client protocolVersion on initialize and falls back to 2024-11-05", async () => {
    const invoke = vi.fn<AppMcpInvoker>();
    const echoed = await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26" },
      },
      invoke,
    );
    expect(echoed).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
      },
    });

    const fallback = await handleMcpRequest(
      { jsonrpc: "2.0", id: "init-2", method: "initialize", params: {} },
      invoke,
    );
    expect(fallback).toEqual({
      jsonrpc: "2.0",
      id: "init-2",
      result: {
        protocolVersion: MCP_PROTOCOL_FALLBACK,
        capabilities: { tools: {} },
        serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
      },
    });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("ignores notifications without id and answers ping", async () => {
    const invoke = vi.fn<AppMcpInvoker>();
    expect(
      await handleMcpRequest(
        { jsonrpc: "2.0", method: "notifications/initialized" },
        invoke,
      ),
    ).toBeNull();
    expect(
      await handleMcpRequest(
        { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } },
        invoke,
      ),
    ).toBeNull();
    expect(
      await handleMcpRequest({ jsonrpc: "2.0", id: 2, method: "ping" }, invoke),
    ).toEqual({ jsonrpc: "2.0", id: 2, result: {} });
  });

  it("advertises the single thread-mode app tool matching bridge.rs", async () => {
    const invoke = vi.fn<AppMcpInvoker>();
    const listed = await handleMcpRequest(
      { jsonrpc: "2.0", id: 3, method: "tools/list" },
      invoke,
    );
    expect(listed).toEqual({
      jsonrpc: "2.0",
      id: 3,
      result: { tools: threadToolDefinitions() },
    });
    const tools = threadToolDefinitions();
    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe("app");
    expect(tools[0].description).toContain("projects.list");
    expect(tools[0].description).toContain("sessions.search");
    expect(tools[0].description).toContain("agents.start");
    expect(tools[0].description).toContain('{"topic":"agents"}');
    expect(tools[0].inputSchema.required).toEqual(["action"]);
    expect(tools[0].inputSchema.properties).toHaveProperty("action");
    expect(tools[0].inputSchema.properties).toHaveProperty("input");
    expect(tools[0].inputSchema.properties).toHaveProperty("requestId");
    expect(tools[0].inputSchema.additionalProperties).toBe(false);
  });

  it("handles tools/call for success, app error, requestId, default input, and alias normalization", async () => {
    const invoke = vi.fn<AppMcpInvoker>(async (action, input, requestId) => {
      if (action === "sessions.list") {
        return { ok: true, result: { sessions: [] }, requestId };
      }
      if (action === "help") {
        return { ok: true, result: { help: "agents reference", input }, requestId };
      }
      return { ok: false, error: "Forbidden", requestId };
    });

    const okRes = await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "app",
          arguments: {
            action: "sessions.list",
            input: { limit: 5 },
            requestId: "req-10",
          },
        },
      },
      invoke,
    );
    expect(invoke).toHaveBeenCalledWith("sessions.list", { limit: 5 }, "req-10");
    expect(okRes).toEqual({
      jsonrpc: "2.0",
      id: 10,
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ok: true,
              result: { sessions: [] },
              requestId: "req-10",
            }),
          },
        ],
        isError: false,
      },
    });

    // Omitted input defaults to {} and "help agents" normalizes to help + topic:agents.
    const helpRes = await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "app",
          arguments: { action: "help agents" },
        },
      },
      invoke,
    );
    expect(invoke).toHaveBeenCalledWith("help", { topic: "agents" }, undefined);
    expect(helpRes).toMatchObject({
      jsonrpc: "2.0",
      id: 11,
      result: { isError: false },
    });
    expect(normalizeMcpCall("agents.help", {})).toEqual({
      action: "help",
      input: { topic: "agents" },
    });

    // Failed app call surfaces isError: true with JSON body.
    const errRes = await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: {
          name: "app",
          arguments: { action: "sessions.delete", requestId: "req-12" },
        },
      },
      invoke,
    );
    expect(invoke).toHaveBeenCalledWith("sessions.delete", {}, "req-12");
    expect(errRes).toEqual({
      jsonrpc: "2.0",
      id: 12,
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ok: false,
              error: "Forbidden",
              requestId: "req-12",
            }),
          },
        ],
        isError: true,
      },
    });
  });

  it("rejects unknown tools, missing action, and unknown methods", async () => {
    const invoke = vi.fn<AppMcpInvoker>();
    expect(
      await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 20,
          method: "tools/call",
          params: { name: "other", arguments: { action: "projects.list" } },
        },
        invoke,
      ),
    ).toEqual({
      jsonrpc: "2.0",
      id: 20,
      result: {
        content: [{ type: "text", text: "Unknown MonoCode app tool" }],
        isError: true,
      },
    });

    expect(
      await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 21,
          method: "tools/call",
          params: { name: "app", arguments: {} },
        },
        invoke,
      ),
    ).toEqual({
      jsonrpc: "2.0",
      id: 21,
      result: {
        content: [{ type: "text", text: "action is required" }],
        isError: true,
      },
    });

    expect(
      await handleMcpRequest(
        { jsonrpc: "2.0", id: 22, method: "resources/list" },
        invoke,
      ),
    ).toEqual({
      jsonrpc: "2.0",
      id: 22,
      error: { code: -32601, message: "Method not found" },
    });
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("host app-mcp stdio framing & lifecycle", () => {
  it("handles newline-delimited JSON requests, parse errors, and exits cleanly on EOF", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const collected = collectStream(output);
    const callApp = vi.fn<AppMcpInvoker>(async (action, callInput, requestId) => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return { ok: true, result: { action, input: callInput }, requestId };
    });

    const done = runAppMcp({ input, output, callApp });
    input.write(
      [
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05" },
        }),
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        "{not valid json",
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "app",
            arguments: {
              action: "agents.list",
              input: { all: true },
              requestId: "nl-3",
            },
          },
        }),
      ].join("\n") + "\n",
    );
    input.end();
    await done;

    const lines = collected
      .read()
      .toString("utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: { serverInfo: { name: "monocode_app", version: "1.0.0" } },
    });
    expect(lines[1]).toMatchObject({
      jsonrpc: "2.0",
      id: 2,
      result: { tools: [{ name: "app" }] },
    });
    expect(lines[2]).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    });
    expect(lines[3]).toEqual({
      jsonrpc: "2.0",
      id: 3,
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ok: true,
              result: { action: "agents.list", input: { all: true } },
              requestId: "nl-3",
            }),
          },
        ],
        isError: false,
      },
    });
  });

  it("handles chunked Content-Length framing with multi-byte UTF-8 and Content-Type headers", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const collected = collectStream(output);
    const callApp = vi.fn<AppMcpInvoker>(async (action, callInput, requestId) => ({
      ok: true,
      result: { action, echo: callInput },
      requestId,
    }));

    const done = runAppMcp({ input, output, callApp });

    const initFrame = encodeMcpMessage(
      {
        jsonrpc: "2.0",
        id: "c-1",
        method: "initialize",
        params: { protocolVersion: "2025-06-18" },
      },
      "content-length",
    );
    const notifFrame = encodeMcpMessage(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      "content-length",
    );
    const utf8CallBody = JSON.stringify({
      jsonrpc: "2.0",
      id: "c-2",
      method: "tools/call",
      params: {
        name: "app",
        arguments: {
          action: "notes.write",
          input: { title: "Café — 🚀", body: "Unicode bytes" },
          requestId: "utf8-req",
        },
      },
    });
    const withContentType = `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(utf8CallBody, "utf8")}\r\n\r\n${utf8CallBody}`;
    const pingFrame = encodeMcpMessage(
      { jsonrpc: "2.0", id: "c-3", method: "ping" },
      "content-length",
    );

    // Drip-feed in small arbitrary byte chunks to test partial header/body boundaries.
    const wire = Buffer.from(initFrame + notifFrame + withContentType + pingFrame, "utf8");
    for (let i = 0; i < wire.length; i += 7) {
      input.write(wire.subarray(i, i + 7));
    }
    input.end();
    await done;

    const responses = parseContentLengthFrames(collected.read());
    expect(responses).toEqual([
      {
        jsonrpc: "2.0",
        id: "c-1",
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "monocode_app", version: "1.0.0" },
        },
      },
      {
        jsonrpc: "2.0",
        id: "c-2",
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ok: true,
                result: {
                  action: "notes.write",
                  echo: { title: "Café — 🚀", body: "Unicode bytes" },
                },
                requestId: "utf8-req",
              }),
            },
          ],
          isError: false,
        },
      },
      {
        jsonrpc: "2.0",
        id: "c-3",
        result: {},
      },
    ]);
  });

  it("bridges tools/call end-to-end through AppRelay using MONOCODE_APP_* env", async () => {
    const relay = new AppRelay(() => true, { unclaimed: 2_000, answer: 2_000 });
    relays.push(relay);
    relay.setHandler(async (call) => {
      if (call.action === "agents.list") {
        return {
          ok: true,
          result: { sessionId: call.sessionId, agents: [{ name: "worker-1" }] },
        };
      }
      return { ok: false, error: `Unknown action: ${call.action}` };
    });
    await relay.start();

    const env = relay.environment("lead-1");
    const input = new PassThrough();
    const output = new PassThrough();
    const collected = collectStream(output);

    const done = runAppMcp({ input, output, env });
    input.write(
      encodeMcpMessage(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "app",
            arguments: { action: "agents.list", requestId: "relay-1" },
          },
        },
        "newline",
      ),
    );
    input.write(
      encodeMcpMessage(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "app",
            arguments: { action: "nope.bad", requestId: "relay-2" },
          },
        },
        "newline",
      ),
    );
    input.end();
    await done;

    const responses = collected
      .read()
      .toString("utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(responses).toEqual([
      {
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ok: true,
                result: { sessionId: "lead-1", agents: [{ name: "worker-1" }] },
                requestId: "relay-1",
              }),
            },
          ],
          isError: false,
        },
      },
      {
        jsonrpc: "2.0",
        id: 2,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ok: false,
                error: "Unknown action: nope.bad",
                requestId: "relay-2",
              }),
            },
          ],
          isError: true,
        },
      },
    ]);
  });
});
