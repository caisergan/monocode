import type { Readable, Writable } from "node:stream";
import { callHostApp, type AppCallResult } from "./app-client";

export const MCP_SERVER_NAME = "monocode_app";
export const MCP_SERVER_VERSION = "1.0.0";
export const MCP_PROTOCOL_FALLBACK = "2024-11-05";

const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_HEADER_BYTES = 16 * 1024;

export const THREAD_TOOL_DESCRIPTION =
  'Run a MonoCode app action: inspect local projects, sessions, notes, folders, models and worktrees across MonoCode (projects.list, sessions.list, sessions.search, sessions.read, folders.list, notes.list, notes.read, models.list, worktrees.list — sessionId accepts a numeric ID, MonoCode session ID, or harness/provider session ID), delegate and manage agents (agents.start, agents.list, agents.read, agents.prompt, agents.wait, agents.approve, agents.answer, agents.stop, agents.open, agents.close), and—when Operator or Orchestrator is enabled—start, message or manage sessions across local projects, write notes, move folders and create worktrees (sessions.start, sessions.send, sessions.draft, sessions.stop, sessions.archive, sessions.delete, folders.move, notes.write, worktrees.create). Call action "help" with input {"topic":"agents"} for the full agents reference, or input {} for all app actions. Pass the action name and its JSON input. Retry an uncertain mutation with the same requestId and identical input.';

export type McpFraming = "newline" | "content-length";

export type AppMcpInvoker = (
  action: string,
  input: unknown,
  requestId?: string,
) => Promise<AppCallResult>;

export type AppMcpOptions = {
  input?: Readable;
  output?: Writable;
  env?: Record<string, string | undefined>;
  callApp?: AppMcpInvoker;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Matches `crates/monocode-core/src/mono/bridge.rs` thread mode tool schema. */
export function threadToolDefinitions() {
  return [
    {
      name: "app",
      description: THREAD_TOOL_DESCRIPTION,
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            description:
              "For example projects.list, sessions.list, sessions.read or agents.start",
          },
          input: {
            type: "object",
            description: "The action's input object",
          },
          requestId: {
            type: "string",
            maxLength: 128,
            description: "Reuse when retrying an uncertain mutation",
          },
        },
        required: ["action"],
        additionalProperties: false,
      },
      annotations: { openWorldHint: false },
    },
  ];
}

export function normalizeMcpCall(
  action: string,
  input: unknown,
): { action: string; input: unknown } {
  const trimmed = action.trim();
  if (trimmed === "help agents" || trimmed === "agents.help") {
    return { action: "help", input: { topic: "agents" } };
  }
  return { action: trimmed, input };
}

export function encodeMcpMessage(
  message: unknown,
  framing: McpFraming,
): string {
  const json = JSON.stringify(message);
  if (framing === "content-length") {
    const length = Buffer.byteLength(json, "utf8");
    return `Content-Length: ${length}\r\n\r\n${json}`;
  }
  return `${json}\n`;
}

export async function handleMcpRequest(
  request: unknown,
  invoke: AppMcpInvoker,
): Promise<Record<string, unknown> | null> {
  if (!isRecord(request)) {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request" },
    };
  }
  // JSON-RPC notifications omit `id` and expect no reply.
  if (!("id" in request) || request.id === undefined) {
    return null;
  }
  const id = request.id;
  const method = typeof request.method === "string" ? request.method : "";

  switch (method) {
    case "initialize": {
      const params = isRecord(request.params) ? request.params : undefined;
      const protocolVersion =
        typeof params?.protocolVersion === "string" &&
        params.protocolVersion.length > 0
          ? params.protocolVersion
          : MCP_PROTOCOL_FALLBACK;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: {
            name: MCP_SERVER_NAME,
            version: MCP_SERVER_VERSION,
          },
        },
      };
    }
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };
    case "tools/list":
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: threadToolDefinitions() },
      };
    case "tools/call": {
      const params = isRecord(request.params) ? request.params : undefined;
      if (params?.name !== "app") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: "Unknown MonoCode app tool" }],
            isError: true,
          },
        };
      }
      const args = isRecord(params.arguments) ? params.arguments : undefined;
      const rawAction =
        typeof args?.action === "string" ? args.action.trim() : "";
      if (!rawAction) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: "action is required" }],
            isError: true,
          },
        };
      }
      const rawInput =
        args?.input === undefined || args?.input === null ? {} : args.input;
      const { action, input } = normalizeMcpCall(rawAction, rawInput);
      const requestId =
        typeof args?.requestId === "string" && args.requestId.trim().length > 0
          ? args.requestId.trim()
          : undefined;
      try {
        const result = await invoke(action, input, requestId);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result) }],
            isError: !result.ok,
          },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: message }],
            isError: true,
          },
        };
      }
    }
    default:
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "Method not found" },
      };
  }
}

type ExtractedFrame =
  | { kind: "frame"; framing: McpFraming; payload: string; rest: Buffer }
  | { kind: "incomplete"; rest: Buffer }
  | { kind: "error"; framing: McpFraming; rest: Buffer };

function extractMcpFrame(input: Buffer): ExtractedFrame {
  let offset = 0;
  while (
    offset < input.length &&
    (input[offset] === 0x0d || input[offset] === 0x0a)
  ) {
    offset++;
  }
  const buffer = offset > 0 ? input.subarray(offset) : input;
  if (buffer.length === 0) return { kind: "incomplete", rest: buffer };

  const firstNewline = buffer.indexOf(0x0a);
  if (firstNewline < 0) {
    if (buffer.length > MAX_FRAME_BYTES) {
      return { kind: "error", framing: "newline", rest: Buffer.alloc(0) };
    }
    return { kind: "incomplete", rest: buffer };
  }

  const firstLine = buffer
    .subarray(0, firstNewline)
    .toString("utf8")
    .replace(/\r$/, "");
  if (/^(?:content-length|content-type)\s*:/i.test(firstLine)) {
    const crlfSep = buffer.indexOf("\r\n\r\n");
    const lfSep = buffer.indexOf("\n\n");
    let headerEnd = -1;
    let sepLength = 0;
    if (crlfSep >= 0 && (lfSep < 0 || crlfSep < lfSep)) {
      headerEnd = crlfSep;
      sepLength = 4;
    } else if (lfSep >= 0) {
      headerEnd = lfSep;
      sepLength = 2;
    }
    if (headerEnd < 0) {
      if (buffer.length > MAX_HEADER_BYTES) {
        return {
          kind: "error",
          framing: "content-length",
          rest: Buffer.alloc(0),
        };
      }
      return { kind: "incomplete", rest: buffer };
    }
    const headers = buffer
      .subarray(0, headerEnd)
      .toString("ascii")
      .split(/\r?\n/);
    let contentLength = -1;
    for (const line of headers) {
      const match = /^content-length\s*:\s*(\d+)\s*$/i.exec(line);
      if (match) {
        contentLength = Number(match[1]);
        break;
      }
    }
    const bodyStart = headerEnd + sepLength;
    if (
      !Number.isSafeInteger(contentLength) ||
      contentLength < 0 ||
      contentLength > MAX_FRAME_BYTES
    ) {
      return {
        kind: "error",
        framing: "content-length",
        rest: buffer.subarray(bodyStart),
      };
    }
    if (buffer.length < bodyStart + contentLength) {
      return { kind: "incomplete", rest: buffer };
    }
    const payload = buffer
      .subarray(bodyStart, bodyStart + contentLength)
      .toString("utf8");
    return {
      kind: "frame",
      framing: "content-length",
      payload,
      rest: buffer.subarray(bodyStart + contentLength),
    };
  }

  if (firstNewline > MAX_FRAME_BYTES) {
    return {
      kind: "error",
      framing: "newline",
      rest: buffer.subarray(firstNewline + 1),
    };
  }
  return {
    kind: "frame",
    framing: "newline",
    payload: firstLine,
    rest: buffer.subarray(firstNewline + 1),
  };
}

/**
 * Long-lived stdio JSON-RPC 2.0 MCP server (`monocode-host app-mcp [thread]`).
 * Supports both newline-delimited JSON and LSP-style `Content-Length` framing,
 * mirroring the client's framing style on responses. Writes MCP frames only to
 * stdout and exits cleanly on stdin EOF once in-flight calls settle.
 */
export async function runAppMcp(options: AppMcpOptions = {}): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const env = options.env ?? process.env;
  const invoke: AppMcpInvoker =
    options.callApp ??
    ((action, callInput, requestId) =>
      callHostApp(action, callInput, requestId, env));

  let buffer: Buffer = Buffer.alloc(0);
  let outputClosed = false;
  let queue: Promise<void> = Promise.resolve();

  const writeResponse = (response: unknown, framing: McpFraming) => {
    if (outputClosed || output.destroyed || output.writableEnded) return;
    output.write(encodeMcpMessage(response, framing));
  };

  const enqueue = (task: () => Promise<void> | void) => {
    queue = queue.then(task).catch((error) => {
      console.error(
        "app-mcp request failed:",
        error instanceof Error ? error.message : String(error),
      );
    });
  };

  const dispatchPayload = (payload: string, framing: McpFraming) => {
    enqueue(async () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(payload);
      } catch {
        writeResponse(
          {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" },
          },
          framing,
        );
        return;
      }
      const response = await handleMcpRequest(parsed, invoke);
      if (response !== null) writeResponse(response, framing);
    });
  };

  const drainBuffer = () => {
    while (buffer.length > 0) {
      const extracted = extractMcpFrame(buffer);
      buffer = extracted.rest;
      if (extracted.kind === "incomplete") break;
      if (extracted.kind === "error") {
        const framing = extracted.framing;
        enqueue(() => {
          writeResponse(
            {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32700, message: "Parse error" },
            },
            framing,
          );
        });
        continue;
      }
      if (extracted.payload.trim().length > 0) {
        dispatchPayload(extracted.payload, extracted.framing);
      }
    }
  };

  await new Promise<void>((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      input.off("data", onData);
      input.off("end", onEnd);
      input.off("close", onEnd);
      input.off("error", onEnd);
      output.off("error", onOutputError);
      void queue.then(() => resolve());
    };

    const onOutputError = (error: NodeJS.ErrnoException) => {
      outputClosed = true;
      if (error.code !== "EPIPE") {
        console.error("app-mcp stdout error:", error.message);
      }
      finish();
    };

    const onData = (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      buffer = buffer.length > 0 ? Buffer.concat([buffer, bytes]) : bytes;
      drainBuffer();
    };

    const onEnd = () => {
      // Handle a final newline-less JSON payload if stdin closed right after it.
      const trailing = buffer.toString("utf8").trim();
      buffer = Buffer.alloc(0);
      if (
        trailing.length > 0 &&
        !/^(?:content-length|content-type)\s*:/i.test(trailing)
      ) {
        dispatchPayload(trailing, "newline");
      }
      finish();
    };

    output.on("error", onOutputError);
    input.on("data", onData);
    input.on("end", onEnd);
    input.on("close", onEnd);
    input.on("error", onEnd);
    input.resume();
  });
}
