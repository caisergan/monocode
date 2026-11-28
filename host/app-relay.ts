import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";

/** The variables `monocode-host app` reads, named like the desktop's own app
 * access so an agent's instructions read the same on every machine. */
export const APP_ENVIRONMENT = [
  "MONOCODE_APP_ENDPOINT",
  "MONOCODE_APP_TOKEN",
  "MONOCODE_APP_SESSION",
] as const;

/** A call the desktop has not answered yet. */
export type AppRequest = {
  id: string;
  requestId: string;
  action: string;
  input: Record<string, unknown>;
};
export type AppResponse =
  | { ok: true; result: unknown }
  | { ok: false; error: string };

type Pending = AppRequest & {
  sessionId: string;
  claimed: boolean;
  /** The desktop collected it: from now on it has ANSWER_MS to reply. */
  claim: () => void;
  settle: (response: AppResponse) => void;
};

const MAX_LINE = 1024 * 1024;
const MAX_CONNECTIONS = 16;
const MAX_PENDING_PER_SESSION = 32;
/** The desktop polls a running turn every second or so. A call nobody
 * collects in this time has no desktop following its session. */
const UNCLAIMED_MS = 20_000;
/** As long as the desktop's own app bridge waits for an answer. */
const ANSWER_MS = 60_000;

const validRequestId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const validAction = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z][A-Za-z0-9_.-]{0,63}$/.test(value);

/**
 * Carries `monocode-host app` calls from a session's agent to the desktop that
 * runs the session, the way the desktop's own loopback bridge serves local
 * sessions. The agent connects to a loopback port with a credential bound to
 * its session; the desktop collects the call while it follows that session's
 * turn and answers it. The desktop checks every call again; the host only
 * proves which session sent it and whether its latest turn was granted access.
 */
export class AppRelay {
  private readonly secret = randomBytes(32);
  private readonly pending = new Map<string, Pending>();
  private server?: Server;
  private endpoint = "";
  private connections = 0;

  constructor(
    private allowed: (sessionId: string) => boolean = () => false,
    private readonly timing = { unclaimed: UNCLAIMED_MS, answer: ANSWER_MS },
  ) {}

  /** Grants are read from the host's sessions, which exist after the relay. */
  authorize(allowed: (sessionId: string) => boolean): void {
    this.allowed = allowed;
  }

  get available(): boolean {
    return this.endpoint !== "";
  }

  async start(): Promise<void> {
    if (this.server) return;
    const server = createServer((socket) => this.serve(socket));
    server.maxConnections = MAX_CONNECTIONS * 2;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("App relay has no loopback port");
    }
    this.server = server;
    this.endpoint = `127.0.0.1:${address.port}`;
  }

  close(): void {
    this.server?.close();
    this.server = undefined;
    this.endpoint = "";
    for (const call of this.pending.values())
      call.settle({ ok: false, error: "MonoCode Host is stopping" });
    this.pending.clear();
  }

  /** What a provider child of this session inherits. Children whose key adds
   * a suffix (`<session>#<n>`) belong to that session. */
  environment(childId: string): Record<string, string> {
    const session = childId.split("#")[0];
    if (!this.endpoint || !session) return {};
    return {
      MONOCODE_APP_ENDPOINT: this.endpoint,
      MONOCODE_APP_TOKEN: this.token(session),
      MONOCODE_APP_SESSION: session,
    };
  }

  /** Calls the desktop has not collected yet; each is handed out once. */
  take(sessionId: string): AppRequest[] {
    const taken: AppRequest[] = [];
    for (const call of this.pending.values()) {
      if (call.sessionId !== sessionId || call.claimed) continue;
      call.claim();
      taken.push({
        id: call.id,
        requestId: call.requestId,
        action: call.action,
        input: call.input,
      });
    }
    return taken;
  }

  /** The desktop's answer to a collected call. False when the call is gone
   * (its agent gave up or the host restarted). */
  reply(sessionId: string, id: string, response: AppResponse): boolean {
    const call = this.pending.get(id);
    if (!call || call.sessionId !== sessionId || !call.claimed) return false;
    call.settle(response);
    return true;
  }

  private token(session: string): string {
    return createHmac("sha256", this.secret)
      .update(`app:${session}`)
      .digest("base64url");
  }

  private serve(socket: Socket): void {
    if (this.connections >= MAX_CONNECTIONS) {
      socket.destroy();
      return;
    }
    this.connections++;
    socket.once("close", () => this.connections--);
    socket.setTimeout(5_000, () => socket.destroy());
    let buffer = "";
    let handled = false;
    socket.setEncoding("utf8");
    socket.on("error", () => {
      /* the agent went away */
    });
    socket.on("data", (chunk: string) => {
      if (handled) return;
      buffer += chunk;
      const end = buffer.indexOf("\n");
      if (end < 0) {
        if (buffer.length > MAX_LINE) socket.destroy();
        return;
      }
      handled = true;
      socket.setTimeout(0);
      void this.answer(buffer.slice(0, end), socket);
    });
  }

  private async answer(line: string, socket: Socket): Promise<void> {
    let requestId = "";
    const write = (response: AppResponse) => {
      if (!socket.destroyed)
        socket.end(`${JSON.stringify({ ...response, requestId })}\n`);
    };
    let wire: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw new Error();
      wire = parsed as Record<string, unknown>;
    } catch {
      write({ ok: false, error: "Invalid app request" });
      return;
    }
    const session = typeof wire.session === "string" ? wire.session : "";
    const token = typeof wire.token === "string" ? wire.token : "";
    const expected = Buffer.from(this.token(session));
    const given = Buffer.from(token);
    if (
      !session ||
      given.length !== expected.length ||
      !timingSafeEqual(given, expected) ||
      !validRequestId(wire.requestId) ||
      !validAction(wire.action) ||
      !wire.input ||
      typeof wire.input !== "object" ||
      Array.isArray(wire.input)
    ) {
      write({ ok: false, error: "Invalid app capability" });
      return;
    }
    requestId = wire.requestId;
    if (!this.allowed(session)) {
      write({
        ok: false,
        error: "MonoCode app access is not available in this session",
      });
      return;
    }
    if (
      [...this.pending.values()].filter((call) => call.sessionId === session)
        .length >= MAX_PENDING_PER_SESSION
    ) {
      write({
        ok: false,
        error: "Too many app requests are waiting; retry with the same request ID",
      });
      return;
    }
    const id = randomUUID();
    const response = await new Promise<AppResponse>((resolve) => {
      let settled = false;
      let answerTimer: ReturnType<typeof setTimeout> | undefined;
      const settle = (value: AppResponse) => {
        if (settled) return;
        settled = true;
        clearTimeout(unclaimedTimer);
        clearTimeout(answerTimer);
        this.pending.delete(id);
        resolve(value);
      };
      const unclaimedTimer = setTimeout(
        () =>
          settle({
            ok: false,
            error:
              "MonoCode on the desktop is not following this session right now. Open it in MonoCode, then retry with the same request ID.",
          }),
        this.timing.unclaimed,
      );
      const call: Pending = {
        id,
        sessionId: session,
        requestId,
        action: wire.action as string,
        input: wire.input as Record<string, unknown>,
        claimed: false,
        claim: () => {
          call.claimed = true;
          clearTimeout(unclaimedTimer);
          answerTimer = setTimeout(
            () =>
              settle({
                ok: false,
                error: "App request timed out; retry using the same request ID",
              }),
            this.timing.answer,
          );
        },
        settle,
      };
      socket.once("close", () => {
        // An agent that gave up leaves nothing for the desktop to collect.
        if (!call.claimed)
          settle({ ok: false, error: "The agent closed the request" });
      });
      this.pending.set(id, call);
    });
    write(response);
  }
}
