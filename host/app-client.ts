import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { connect } from "node:net";

const MAX_INPUT = 1024 * 1024;
const MAX_RESPONSE = 4 * 1024 * 1024;
/** The relay answers within 20 s (nobody collected the call) or 60 s after
 * the desktop collected it. */
const RESPONSE_MS = 90_000;

type Environment = Record<string, string | undefined>;

export type AppCallResult = { ok: boolean; [key: string]: unknown };

export type AppCliEnv = {
  endpoint: string;
  port: number;
  token: string;
  session: string;
};

/** Reads and validates the session-scoped `MONOCODE_APP_*` environment variables. */
export function readAppCliEnv(
  env: Environment = process.env,
): { ok: true; value: AppCliEnv } | { ok: false; error: string } {
  const endpoint = env.MONOCODE_APP_ENDPOINT;
  const token = env.MONOCODE_APP_TOKEN;
  const session = env.MONOCODE_APP_SESSION;
  if (!endpoint || !token || !session)
    return {
      ok: false,
      error: "MonoCode app access is not available in this session",
    };
  const match = /^127\.0\.0\.1:(\d{1,5})$/.exec(endpoint);
  if (!match) return { ok: false, error: "App access requires a local endpoint" };
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    return { ok: false, error: "App access requires a local endpoint" };
  return { ok: true, value: { endpoint, port, token, session } };
}

/** Sends one authenticated app action over the host's loopback app relay. */
export async function callHostApp(
  action: string,
  input: unknown = {},
  requestId?: string,
  env: Environment = process.env,
): Promise<AppCallResult> {
  if (!input || typeof input !== "object" || Array.isArray(input))
    return { ok: false, error: "Input must be a JSON object" };
  const resolvedRequestId =
    typeof requestId === "string" && requestId.trim().length > 0
      ? requestId.trim()
      : randomUUID();
  if (resolvedRequestId.length > 128)
    return { ok: false, error: "requestId must be at most 128 characters" };
  const config = readAppCliEnv(env);
  if (!config.ok) return config;
  const { port, token, session } = config.value;
  return new Promise((resolve) => {
    let buffer = "";
    let done = false;
    const finish = (value: AppCallResult) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(value);
    };
    const socket = connect({ host: "127.0.0.1", port });
    socket.setEncoding("utf8");
    socket.setTimeout(RESPONSE_MS, () =>
      finish({
        ok: false,
        error: "App request timed out; retry using the same request ID",
        requestId: resolvedRequestId,
      }),
    );
    socket.on("error", (error) =>
      finish({ ok: false, error: error.message, requestId: resolvedRequestId }),
    );
    socket.on("connect", () => {
      socket.write(
        `${JSON.stringify({
          session,
          token,
          requestId: resolvedRequestId,
          action,
          input,
        })}\n`,
      );
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_RESPONSE)
        return finish({ ok: false, error: "App response is too large" });
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      try {
        finish(JSON.parse(buffer.slice(0, end)));
      } catch {
        finish({ ok: false, error: "App response unavailable" });
      }
    });
    socket.on("end", () => {
      if (!done)
        finish({
          ok: false,
          error: "App response unavailable",
          requestId: resolvedRequestId,
        });
    });
  });
}

function parseArgs(
  args: string[],
  readInput: (path: string) => string,
): { action: string; input: unknown; requestId: string } {
  const [first, ...rest] = args;
  if (!first || first === "help" || first === "--help" || first === "-h")
    return {
      action: "help",
      input: rest[0] ? { topic: rest[0] } : {},
      requestId: randomUUID(),
    };
  let input: unknown = {};
  let requestId: string = randomUUID();
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    const next = () => {
      const value = rest[++i];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      return value;
    };
    if (arg === "--json") input = JSON.parse(next());
    else if (arg === "--input") {
      const text = readInput(next());
      if (text.length > MAX_INPUT) throw new Error("Input too large");
      input = JSON.parse(text);
    } else if (arg === "--request-id") requestId = next();
    else if (arg.startsWith("{")) input = JSON.parse(arg);
    else throw new Error(`Unknown app argument: ${arg}`);
  }
  return { action: first, input, requestId };
}

/** `monocode-host app ACTION --json '{...}'`: one call to the desktop through
 * this host, for the session whose credential the environment holds. Prints
 * {ok,result,requestId} like the desktop's `app` command. */
export async function appClient(
  args: string[],
  env: Environment = process.env,
  readInput: (path: string) => string = (path) =>
    readFileSync(path === "-" ? 0 : path, "utf8"),
): Promise<AppCallResult> {
  let call: ReturnType<typeof parseArgs>;
  try {
    call = parseArgs(args, readInput);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  return callHostApp(call.action, call.input, call.requestId, env);
}
