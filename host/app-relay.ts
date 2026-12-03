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

/** Native host handler for `monocode-host app` calls. Returning `null` falls
 * through to the desktop relay queue (`app.pending` / `app.reply`);
 * `{ forward }` does too, with the input the desktop should get instead. */
export type AppCallHandler = (call: {
  sessionId: string;
  requestId: string;
  action: string;
  input: Record<string, unknown>;
  signal: AbortSignal;
}) => Promise<AppResponse | null | { forward: Record<string, unknown> }>;

type Pending = AppRequest & {
  sessionId: string;
  claimed: boolean;
  claimedBy?: string;
  /** The desktop collected it: from now on it has ANSWER_MS to reply. */
  claim: (deviceId?: string) => void;
  settle: (response: AppResponse) => void;
};

const MAX_LINE = 1024 * 1024;
const MAX_CONNECTIONS = 64;
const MAX_PENDING_PER_SESSION = 32;
/** The desktop polls a running turn every second or so. A call nobody
 * collects in this time has no desktop following its session. */
const UNCLAIMED_MS = 20_000;
/** As long as the desktop's own app bridge waits for an answer. */
const ANSWER_MS = 60_000;
/** How recently a desktop must have synced the session or polled
 *  `app.pending` to count as following it. */
const ACTIVE_POLLER_MS = 10_000;

const validRequestId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const validAction = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z][A-Za-z0-9_.-]{0,63}$/.test(value);

/**
 * Carries `monocode-host app` calls from a session's agent to the host's own
 * orchestration engine or to the desktop that runs the session. The agent
 * connects to a loopback port with a credential bound to its session; native
 * host actions resolve immediately without a desktop, and desktop-relayed
 * calls are collected by the owning desktop via `app.pending`/`app.reply`.
 */
export class AppRelay {
  private readonly secret = randomBytes(32);
  private readonly pending = new Map<string, Pending>();
  private readonly pollers = new Map<string, Map<string, number>>();
  private readonly pendingListeners = new Set<(sessionId: string) => void>();
  private readonly activeHandlers = new Set<AbortController>();
  private handler?: AppCallHandler;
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

  /** Registers an in-host handler tried before queueing a call for desktop relay. */
  setHandler(handler?: AppCallHandler): void {
    this.handler = handler;
  }

  /** Registers a listener notified whenever a request enters the desktop relay queue. */
  onPending(listener: (sessionId: string) => void): () => void {
    this.pendingListeners.add(listener);
    return () => {
      this.pendingListeners.delete(listener);
    };
  }

  private notifyPending(sessionId: string): void {
    for (const listener of this.pendingListeners) {
      try {
        listener(sessionId);
      } catch (error) {
        console.error("App relay pending listener failed:", error);
      }
    }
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
    this.pollers.clear();
    for (const controller of this.activeHandlers) controller.abort();
    this.activeHandlers.clear();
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

  /** Number of unclaimed desktop-relayed calls waiting for this session. */
  pendingCount(sessionId: string): number {
    let count = 0;
    for (const call of this.pending.values())
      if (call.sessionId === sessionId && !call.claimed) count += 1;
    return count;
  }

  /** A desktop read this session (`sessions.sync`): it follows the session,
   *  and collects calls once a sync reports them waiting. */
  noteFollower(sessionId: string, deviceId?: string): void {
    let devices = this.pollers.get(sessionId);
    if (!devices) {
      devices = new Map<string, number>();
      this.pollers.set(sessionId, devices);
    }
    devices.set(deviceId ?? "", Date.now());
  }

  /** Whether a desktop has followed this session recently. When `ownerDeviceId`
   *  is provided, only that device (or legacy unattributed pollers) counts. */
  hasActivePoller(sessionId: string, windowMs?: number): boolean;
  hasActivePoller(
    sessionId: string,
    ownerDeviceId?: string,
    windowMs?: number,
  ): boolean;
  hasActivePoller(
    sessionId: string,
    ownerOrWindow?: string | number,
    windowMs = ACTIVE_POLLER_MS,
  ): boolean {
    const ownerDeviceId =
      typeof ownerOrWindow === "string" ? ownerOrWindow : undefined;
    const effectiveWindowMs =
      typeof ownerOrWindow === "number" ? ownerOrWindow : windowMs;
    const devices = this.pollers.get(sessionId);
    if (!devices || devices.size === 0) return false;
    const now = Date.now();
    const pruneThreshold = Math.max(effectiveWindowMs, ACTIVE_POLLER_MS);
    for (const [deviceKey, last] of devices) {
      if (now - last > pruneThreshold) devices.delete(deviceKey);
    }
    if (devices.size === 0) {
      this.pollers.delete(sessionId);
      return false;
    }
    if (ownerDeviceId) {
      const own = devices.get(ownerDeviceId);
      if (own !== undefined && now - own <= effectiveWindowMs) return true;
      const legacy = devices.get("");
      return legacy !== undefined && now - legacy <= effectiveWindowMs;
    }
    for (const last of devices.values()) {
      if (now - last <= effectiveWindowMs) return true;
    }
    return false;
  }

  /** Calls the desktop has not collected yet; each is handed out once. */
  take(sessionId: string, deviceId?: string): AppRequest[] {
    this.noteFollower(sessionId, deviceId);
    const taken: AppRequest[] = [];
    for (const call of this.pending.values()) {
      if (call.sessionId !== sessionId || call.claimed) continue;
      call.claim(deviceId);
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
   * (its agent gave up, the host restarted, or another device claimed it). */
  reply(
    sessionId: string,
    id: string,
    response: AppResponse,
    deviceId?: string,
  ): boolean {
    const call = this.pending.get(id);
    if (!call || call.sessionId !== sessionId || !call.claimed) return false;
    if (call.claimedBy && deviceId && call.claimedBy !== deviceId) return false;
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
      if ((end >= 0 ? end : buffer.length) > MAX_LINE) {
        handled = true;
        socket.destroy();
        return;
      }
      if (end < 0) return;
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
    let input = wire.input as Record<string, unknown>;
    if (this.handler) {
      const controller = new AbortController();
      this.activeHandlers.add(controller);
      const onClose = () => controller.abort();
      if (socket.destroyed) controller.abort();
      else socket.once("close", onClose);
      try {
        const handled = await this.handler({
          sessionId: session,
          requestId,
          action: wire.action as string,
          input,
          signal: controller.signal,
        });
        if (socket.destroyed) return;
        if (handled !== null && !("forward" in handled)) {
          write(handled);
          return;
        }
        if (handled) input = handled.forward;
      } catch (error) {
        if (socket.destroyed) return;
        write({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      } finally {
        socket.off("close", onClose);
        this.activeHandlers.delete(controller);
      }
    }
    if (socket.destroyed) return;
    write(await this.enqueue(session, requestId, wire.action as string, input, socket));
  }

  /** Hands the following desktop a call no agent waits for (a tab to reveal);
   *  it is dropped if no desktop collects it. */
  forward(
    sessionId: string,
    requestId: string,
    action: string,
    input: Record<string, unknown>,
  ): void {
    if (!validRequestId(requestId) || !validAction(action)) return;
    void this.enqueue(sessionId, requestId, action, input);
  }

  private async enqueue(
    session: string,
    requestId: string,
    action: string,
    input: Record<string, unknown>,
    socket?: Socket,
  ): Promise<AppResponse> {
    if (socket?.destroyed) {
      return { ok: false, error: "The agent closed the request" };
    }
    if (
      [...this.pending.values()].filter((call) => call.sessionId === session)
        .length >= MAX_PENDING_PER_SESSION
    ) {
      return {
        ok: false,
        error: "Too many app requests are waiting; retry with the same request ID",
      };
    }
    const id = randomUUID();
    return new Promise<AppResponse>((resolve) => {
      let settled = false;
      let answerTimer: ReturnType<typeof setTimeout> | undefined;
      const onSocketClose = () => {
        // An agent that gave up leaves nothing for the desktop to collect.
        if (!call.claimed)
          settle({ ok: false, error: "The agent closed the request" });
      };
      const settle = (value: AppResponse) => {
        if (settled) return;
        settled = true;
        clearTimeout(unclaimedTimer);
        clearTimeout(answerTimer);
        socket?.off("close", onSocketClose);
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
        action,
        input,
        claimed: false,
        claim: (deviceId?: string) => {
          call.claimed = true;
          call.claimedBy = deviceId;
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
      socket?.once("close", onSocketClose);
      this.pending.set(id, call);
      this.notifyPending(session);
    });
  }
}
