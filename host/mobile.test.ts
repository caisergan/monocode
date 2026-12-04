import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { SendTurnInput } from "../src/integrations/harness/core/types";
import type { HostProvider } from "./providers";
import { HostEngine, type HostEngineOptions } from "./engine";
import { CHATS_PROJECT_ID, HostStore } from "./store";
import { createHostServer } from "./server";
import { PhoneLink, pendingApproval, phoneUrl, tailnetHost } from "./mobile";
import { serveRoute } from "./tailscale";
import { AppRelay } from "./app-relay";
import { appClient } from "./app-client";

const reach = vi.hoisted(() => ({
  value: { state: "ready", url: "http://box.tailnet.ts.net:3774", secure: false } as unknown,
}));
vi.mock("./tailscale", async (original) => ({
  ...(await original<typeof import("./tailscale")>()),
  phoneReach: vi.fn(async () => reach.value),
}));

// The host asks Codex's CLI for its models; here it answers at once.
vi.mock("../src/integrations/harness/providers/codex/codexCatalog", () => ({
  discoverCodexModels: vi.fn(async () => [{ id: "codex:test", harness: "codex", name: "Test model" }]),
}));

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function setup(options: { withRelay?: boolean; steerable?: boolean; existingDir?: string; skipDefaultProject?: boolean; engineOptions?: HostEngineOptions; usageFetcher?: Parameters<typeof createHostServer>[3] extends infer O ? O extends { usageFetcher?: infer U } ? U : never : never } = {}) {
  const directory = options.existingDir ?? mkdtempSync(join(tmpdir(), "monocode-phone-test-"));
  const store = new HostStore(join(directory, "host.db"));
  const turns: Array<{ input: SendTurnInput; finish: () => void }> = [];
  const finishFor = (sessionId: string) => {
    const match = [...turns].reverse().find((t) => t.input.sessionId === sessionId);
    match?.finish();
  };
  const provider: HostProvider = {
    send: vi.fn(
      (input) =>
        new Promise<void>((resolve) => {
          turns.push({ input, finish: resolve });
        }),
    ),
    cancel: vi.fn(async (sessionId: string) => finishFor(sessionId)),
    stop: vi.fn(async (sessionId: string) => finishFor(sessionId)),
    bind: vi.fn(),
    approve: vi.fn(),
    answer: vi.fn(),
    ...(options.steerable ? { steer: vi.fn(async () => {}) } : {}),
  };
  const engine = new HostEngine(store, { codex: provider }, options.engineOptions);
  const project = (
    options.skipDefaultProject ? undefined : await engine.openProject(directory)
  )!;
  let relay: AppRelay | undefined;
  if (options.withRelay) {
    relay = new AppRelay();
    await relay.start();
    relay.authorize((id) => engine.appAccess(id));
  }
  // Expo's push service, as the host would reach it.
  const pushes: unknown[][] = [];
  const pushReplies: unknown[] = [];
  const push = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      pushes.push(JSON.parse(body));
      response.end(JSON.stringify({ data: pushReplies.shift() ?? [{ status: "ok" }] }));
    });
  });
  const pushUrl = await listen(push);
  const server = createHostServer(engine, ["codex"], undefined, {
    port: 3774,
    pushEndpoint: pushUrl,
    relay,
    usageFetcher: options.usageFetcher,
  });
  const base = await listen(server);
  cleanups.push(async () => {
    relay?.close();
    await engine.close();
    store.close();
    if (!options.existingDir) rmSync(directory, { recursive: true, force: true });
  });
  const desktop = store.issueDevice("Laptop");
  /** The desktop's RPC, over its SSH tunnel. */
  const rpc = async (method: string, params: unknown = {}, token = desktop.token) => {
    const response = await fetch(`${base}/rpc`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ version: 1, environmentId: store.environmentId, method, params }),
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error);
    return body.result;
  };
  const rpcRaw = async (method: string, params: unknown = {}, token = desktop.token) => {
    const response = await fetch(`${base}/rpc`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ version: 1, environmentId: store.environmentId, method, params }),
    });
    return { status: response.status, body: await response.json() };
  };
  let next = 0;
  /** The phone, as its native link sends requests. */
  const phone = async (
    method: string,
    params: unknown = {},
    token?: string,
    id = `request-${++next}`,
    headers: Record<string, string> = {},
  ) => {
    const response = await fetch(`${base}/mobile`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: JSON.stringify({ version: 1, id, method, params }),
    });
    return { status: response.status, body: await response.json() };
  };
  const pair = async () => {
    const invite = await rpc("phones.invite");
    const enrolled = await phone("device.enroll", { code: invite.code, name: "Ege's iPhone" });
    expect(enrolled.body.ok).toBe(true);
    const token: string = enrolled.body.result.token;
    const call = async (method: string, params: unknown = {}, id?: string) => {
      const { body } = await phone(method, params, token, id);
      if (!body.ok) throw new Error(body.error);
      return body.result;
    };
    return { invite, token, call, enrolled: enrolled.body.result };
  };
  return {
    directory,
    store,
    engine,
    project,
    provider,
    turns,
    relay,
    server,
    rpc,
    rpcRaw,
    phone,
    pair,
    pushes,
    pushReplies,
  };
}

function decode(link: string) {
  const code = new URL(link).searchParams.get("i")!;
  return JSON.parse(Buffer.from(code, "base64url").toString("utf8"));
}

describe("pairing a phone with a host", () => {
  it("makes a one-use code whose link says where the phone reaches the host", async () => {
    const { rpc, phone, store } = await setup();
    const describe = await rpc("environment.describe");
    expect(describe.capabilities).toContain("phones.direct");
    const invite = await rpc("phones.invite");
    expect(invite.url).toBe("http://box.tailnet.ts.net:3774");
    const payload = decode(invite.link);
    expect(payload).toMatchObject({
      version: 1,
      kind: "host",
      environmentId: store.environmentId,
      url: "http://box.tailnet.ts.net:3774",
      code: invite.code,
    });
    expect(await rpc("phones.inviteStatus", { code: invite.code })).toEqual({
      paired: null,
      expired: false,
    });

    const first = await phone("device.enroll", { code: invite.code, name: "Ege's iPhone" });
    expect(first.body.ok).toBe(true);
    expect(first.body.result).toMatchObject({ environmentId: store.environmentId });
    expect(store.authenticated(first.body.result.token)).toBe(true);
    expect(await rpc("phones.inviteStatus", { code: invite.code })).toEqual({
      paired: "Ege's iPhone",
      expired: false,
    });
    // Each code works once.
    const again = await phone("device.enroll", { code: invite.code, name: "Other" });
    expect(again.body).toMatchObject({ ok: false, error: expect.stringContaining("expired or was used") });
  });

  it("refuses phones without a credential, after leaving, and from browsers", async () => {
    const { phone, pair } = await setup();
    expect((await phone("workspace.list")).status).toBe(401);
    const paired = await pair();
    expect((await phone("workspace.list", {}, paired.token, "x", { Origin: "https://evil.example" })).status).toBe(403);
    await paired.call("device.leave");
    expect((await phone("workspace.list", {}, paired.token)).status).toBe(401);
  });

  it("takes an address given for the link, but only an encrypted or tailnet one", async () => {
    const { rpc } = await setup();
    const invite = await rpc("phones.invite", { url: "https://host.example.com/" });
    expect(decode(invite.link).url).toBe("https://host.example.com");
    await expect(rpc("phones.invite", { url: "http://203.0.113.4:3774" })).rejects.toThrow(/https/);
    reach.value = { state: "serve", url: "https://box.tailnet.ts.net", secure: true, command: ["tailscale"] };
    try {
      // Until Serve is on, the desktop shows how to turn it on, with no link.
      const pending = await rpc("phones.invite");
      expect(pending.link).toBeNull();
      expect(pending.reach.state).toBe("serve");
    } finally {
      reach.value = { state: "ready", url: "http://box.tailnet.ts.net:3774", secure: false };
    }
  });
});

describe("a phone working with the host's sessions", () => {
  it("lists the workspace, starts a session, and streams its turn through a watch", async () => {
    const { pair, turns, project, pushes, store } = await setup();
    const { call } = await pair();
    const empty = await call("workspace.list");
    expect(empty.projects).toEqual([
      expect.objectContaining({
        id: CHATS_PROJECT_ID,
        path: CHATS_PROJECT_ID,
        homePath: homedir(),
        name: "Chats",
        branch: "",
        isChats: true,
        defaultHarness: "codex",
        defaultRuntimeMode: "supervised",
      }),
      expect.objectContaining({ id: project.id, path: project.cwd, defaultHarness: "codex", defaultRuntimeMode: "supervised" }),
    ]);
    expect(empty).toMatchObject({ monos: [], sessions: [], push: true, approvals: true });

    await call("device.push", { token: "ExponentPushToken[abc]", disabled: [] });
    const { sessionId } = await call(
      "session.start",
      { projectId: project.id, text: "Fix the build", harness: "codex", model: "codex:test", runtimeMode: "auto" },
      "start-1",
    );
    // A retried start gets the same session, not another.
    expect(await call("session.start", { projectId: project.id, text: "Fix the build", harness: "codex", model: "codex:test", runtimeMode: "auto" }, "start-1")).toEqual({ sessionId });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0].input.text).toBe("Fix the build");

    const listed = await call("workspace.list");
    expect(listed.sessions).toEqual([
      expect.objectContaining({ id: sessionId, projectId: project.id, harness: "codex", busy: true, runtimeMode: "auto" }),
    ]);

    const { watchId } = await call("conversation.watch", { conversationId: sessionId, tail: 3, incremental: true });
    const first = await call("watch.next", { watchId, after: 0, wait: 1000 });
    expect(first.seq).toBe(1);
    expect(first.updates[0]).toMatchObject({ busy: true, order: [expect.any(String)] });
    expect(JSON.stringify(first.updates[0])).toContain("Fix the build");

    // Nothing new: the poll waits for the reply to stream.
    const waiting = call("watch.next", { watchId, after: 1, wait: 5000 });
    turns[0].input.onEvent({ type: "message.delta", text: "Found the typo." });
    const streamed = await waiting;
    expect(streamed.seq).toBe(2);
    expect(JSON.stringify(streamed.updates)).toContain("Found the typo.");
    // A lost reply is sent again; a phone far behind reopens.
    expect(await call("watch.next", { watchId, after: 1, wait: 0 })).toEqual(streamed);
    await expect(call("watch.next", { watchId, after: 0, wait: 0 })).rejects.toThrow(/reopen/);

    turns[0].finish();
    await vi.waitFor(() => expect(store.session(sessionId).status).toBe("idle"));
    // The phone started it, so the phone hears it finished, with the reply.
    await vi.waitFor(() => expect(pushes).toHaveLength(1));
    expect(pushes[0]).toEqual([
      expect.objectContaining({
        to: "ExponentPushToken[abc]",
        body: "Found the typo.",
        data: { projectId: project.id, sessionId },
        channelId: "sessions",
      }),
    ]);
    const read = await call("conversation.read", { conversationId: sessionId });
    expect(read).toMatchObject({ id: sessionId, busy: false, question: null, approval: null });
    expect(read.messages.map((message: { text: string }) => message.text)).toEqual(["Fix the build", "Found the typo."]);
  });

  it("shows an approval to answer from the phone, and notifies of it", async () => {
    const { pair, turns, project, provider, pushes, store } = await setup();
    const { call } = await pair();
    await call("device.push", { token: "ExponentPushToken[abc]", disabled: ["agentFinished"] });
    const { sessionId } = await call("session.start", { projectId: project.id, text: "Deploy" });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const { watchId } = await call("conversation.watch", { conversationId: sessionId });
    const opened = await call("watch.next", { watchId, after: 0, wait: 1000 });
    expect(opened.updates[0].approval).toBeNull();

    turns[0].input.onEvent({
      type: "tool.started",
      callId: "call-1",
      title: "Run npm run deploy",
      kind: "shell",
    } as never);
    turns[0].input.onEvent({ type: "approval.requested", requestId: 7, title: "Run npm run deploy", callId: "call-1" } as never);
    const asked = await call("watch.next", { watchId, after: 1, wait: 5000 });
    const frame = asked.updates.find((update: { approval?: unknown }) => update.approval);
    expect(frame.approval).toMatchObject({ requestId: 7, title: "Run npm run deploy" });
    const listed = await call("workspace.list");
    expect(listed.sessions[0].waiting).toBe("approval");
    await vi.waitFor(() => expect(pushes).toHaveLength(1));
    expect(pushes[0][0]).toMatchObject({ body: "Needs your approval" });

    await expect(call("session.approve", { conversationId: sessionId, requestId: 8, decision: "allow" })).rejects.toThrow(/already answered/);
    await call("session.approve", { conversationId: sessionId, requestId: 7, decision: "allow" });
    await vi.waitFor(() => expect(provider.approve).toHaveBeenCalled());
    turns[0].finish();
    await vi.waitFor(() => expect(store.session(sessionId).status).toBe("idle"));
    // Finished alerts are off on this phone.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(pushes).toHaveLength(1);
  });

  it("answers a question with only the options it asked", async () => {
    const { pair, turns, project, provider } = await setup();
    const { call } = await pair();
    const { sessionId } = await call("session.start", { projectId: project.id, text: "Pick one" });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    turns[0].input.onEvent({
      type: "question.asked",
      requestId: 3,
      questions: [
        {
          id: "q",
          prompt: "Which?",
          multiSelect: false,
          allowCustom: false,
          options: [
            { id: "a", label: "A" },
            { id: "b", label: "B" },
          ],
        },
      ],
    } as never);
    await vi.waitFor(async () =>
      expect((await call("conversation.read", { conversationId: sessionId })).question?.requestId).toBe(3),
    );
    await expect(
      call("session.answerQuestion", { conversationId: sessionId, requestId: 3, reply: { kind: "answered", answers: { q: ["nope"] } } }),
    ).rejects.toThrow(/Choose an answer/);
    await call("session.answerQuestion", {
      conversationId: sessionId,
      requestId: 3,
      reply: { kind: "answered", answers: { q: ["b"] } },
    });
    await vi.waitFor(() => expect(provider.answer).toHaveBeenCalled());
    expect(JSON.stringify(vi.mocked(provider.answer).mock.calls[0])).toContain('"b"');
    turns[0].finish();
  });

  it("stores a message's attachments once, however often it is retried", async () => {
    const { pair, turns, project, store } = await setup();
    const { call } = await pair();
    const { sessionId } = await call("session.start", { projectId: project.id, text: "Hi" });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    turns[0].finish();
    await vi.waitFor(() => expect(store.session(sessionId).status).toBe("idle"));
    const params = {
      conversationId: sessionId,
      text: "Look at this",
      attachments: [{ name: "note.txt", mimeType: "text/plain", data: Buffer.from("hello").toString("base64") }],
    };
    await call("conversation.send", params, "send-1");
    await call("conversation.send", params, "send-1");
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    const block = store.session(sessionId).session.blocks.filter((entry) => entry.role === "user").at(-1)!;
    expect(block.attachments).toHaveLength(1);
    expect(readFileSync(block.attachments![0].path!, "utf8")).toBe("hello");
    expect(existsSync(block.attachments![0].path!)).toBe(true);
    // Mid-turn, a provider that can't steer says so.
    await expect(call("conversation.send", { conversationId: sessionId, text: "More" }, "send-2")).rejects.toThrow(/mid-turn/);
    turns[1].finish();
  });

  it("sends a message that arrives as the agent finishes as the next turn", async () => {
    const { pair, turns, project, provider, store } = await setup({
      steerable: true,
      engineOptions: { idleProviderTtlMs: 0 },
    });
    const { call } = await pair();
    const { sessionId } = await call("session.start", { projectId: project.id, text: "Hi" });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    let release!: () => void;
    vi.mocked(provider.stop).mockImplementationOnce(
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    turns[0].finish();
    await vi.waitFor(() => expect(provider.stop).toHaveBeenCalled());
    expect(store.session(sessionId).status).toBe("running");
    await call("conversation.send", { conversationId: sessionId, text: "One more thing" }, "late-1");
    expect(provider.steer).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    expect(turns[1].input.text).toBe("One more thing");
    turns[1].finish();
    await vi.waitFor(() => expect(store.session(sessionId).status).toBe("idle"));
  });

  it("renames, archives and deletes sessions, and leaves Monos to the desktop", async () => {
    const { pair, turns, project, store } = await setup();
    const { call } = await pair();
    const { sessionId } = await call("session.start", { projectId: project.id, text: "Hi" });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    await expect(call("session.delete", { conversationId: sessionId })).rejects.toThrow(/Stop this session/);
    await call("session.cancel", { conversationId: sessionId });
    await vi.waitFor(() => expect(store.session(sessionId).status).not.toBe("running"));
    await call("session.rename", { conversationId: sessionId, title: "Renamed" });
    expect((await call("workspace.list")).sessions[0].title).toBe("Renamed");
    await call("session.archive", { conversationId: sessionId });
    expect((await call("workspace.list")).sessions).toEqual([]);
    await call("session.delete", { conversationId: sessionId });
    expect(() => store.session(sessionId)).toThrow();
    await expect(call("mono.profile", { monoId: "x" })).rejects.toThrow(/desktop/);
  });
});

describe("addresses a phone may be sent to", () => {
  it("accepts HTTPS anywhere and HTTP only inside a tailnet", () => {
    expect(phoneUrl("https://host.example.com/path")).toBe("https://host.example.com");
    expect(phoneUrl("http://box.tailnet.ts.net:3774")).toBe("http://box.tailnet.ts.net:3774");
    expect(phoneUrl("http://100.110.106.27:3774")).toBe("http://100.110.106.27:3774");
    expect(() => phoneUrl("http://192.168.1.4:3774")).toThrow();
    expect(() => phoneUrl("https://user:pass@host.example.com")).toThrow();
    expect(tailnetHost("100.63.0.1")).toBe(false);
    expect(tailnetHost("100.127.255.1")).toBe(true);
  });

  it("finds Serve's forward to this host and proposes one that leaves others alone", () => {
    const dns = "box.tailnet.ts.net";
    expect(
      serveRoute(
        {
          TCP: { "443": { HTTPS: true } },
          Web: { [`${dns}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3774" } } } },
        },
        dns,
        3774,
        true,
      ),
    ).toMatchObject({ url: `https://${dns}`, existing: true });
    // Another service holds 443 and Postgres is forwarded: a new HTTPS
    // forward takes the host's port instead.
    expect(
      serveRoute(
        {
          TCP: { "443": { HTTPS: true }, "5432": { TCPForward: "127.0.0.1:5432" } },
          Web: { [`${dns}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:8080" } } } },
        },
        dns,
        3774,
        true,
      ),
    ).toMatchObject({ url: `https://${dns}:3774`, existing: false, servePort: 3774 });
    // Without the tailnet's certificates, plain HTTP inside the tailnet.
    expect(serveRoute({}, dns, 3774, false)).toMatchObject({ url: `http://${dns}:3774`, secure: false });
  });
});

describe("direct mobile orchestration bridge", () => {
  it("advertises orchestration capabilities, scopes phone tokens off /rpc, and separates agentSessions without stealing session cap slots", async () => {
    const { pair, rpcRaw, turns, project, relay, engine } = await setup({ withRelay: true, steerable: true });
    const { call, token } = await pair();

    // Enrolled mobile tokens are strictly blocked from /rpc.
    expect((await rpcRaw("environment.describe", {}, token)).status).toBe(403);

    const empty = await call("workspace.list");
    expect(empty).toMatchObject({
      push: true,
      approvals: true,
      orchestration: true,
      orchestratorModes: true,
      agentSessions: [],
    });

    // Start a lead directly from mobile with mode="orchestrator".
    const { sessionId: leadId } = await call("session.start", {
      projectId: project.id,
      text: "Orchestrate the release",
      mode: "orchestrator",
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0].input.text).toContain("<monocode_orchestration>");
    expect(engine.appAccess(leadId)).toBe(true);

    // Spawn a child agent directly on the host.
    const spawned = await appClient(
      [
        "agents.start",
        "--json",
        JSON.stringify({ name: "backend", title: "API work", prompt: "Build API", workspace: "shared" }),
      ],
      relay!.environment(leadId),
    );
    expect(spawned).toMatchObject({ ok: true, result: { name: "backend" } });
    const childId = (spawned as { ok: true; result: { sessionId: string } }).result.sessionId;
    await vi.waitFor(() => expect(turns).toHaveLength(2));

    // Create 20 extra idle top-level sessions to verify child agents never steal slots from the 20-session cap.
    for (let i = 0; i < 20; i++) {
      engine.command({
        type: "create",
        commandId: `extra-${i}`,
        projectId: project.id,
        harness: "codex",
        model: "codex:test",
        runtimeMode: "supervised",
      });
    }

    const ws = await call("workspace.list");
    // 20 recent idle + 1 running lead = 21 top-level, zero child agents in sessions.
    expect(ws.sessions.some((s: any) => s.id === childId)).toBe(false);
    expect(ws.sessions.find((s: any) => s.id === leadId)?.orchestration).toMatchObject({
      enabled: true,
      live: true,
      driver: "host",
      runningCount: 1,
    });
    expect(ws.agentSessions).toEqual([
      expect.objectContaining({
        id: childId,
        agentOf: expect.objectContaining({ sessionId: leadId, name: "backend" }),
      }),
    ]);

    const page = await call("sessions.list", { projectId: project.id, limit: 10 });
    expect(page.sessions.some((s: any) => s.id === childId)).toBe(false);
    expect(page.agentSessions.some((s: any) => s.id === childId)).toBe(true);

    // Watch lead; child blocking on approval wakes the lead watch and populates agentRequests (NOT top-level approval).
    const { watchId } = await call("conversation.watch", { conversationId: leadId });
    const initial = await call("watch.next", { watchId, after: 0, wait: 1000 });
    expect(initial.updates[0]).toMatchObject({
      canSteer: true,
      mode: "orchestrator",
      approval: null,
      question: null,
      agentRequests: [],
    });

    const waitBlocked = call("watch.next", { watchId, after: initial.seq, wait: 5000 });
    const childTurn = turns.find((t) => t.input.sessionId === childId)!;
    childTurn.input.onEvent({ type: "approval.requested", requestId: 11, title: "First approval" } as never);
    childTurn.input.onEvent({ type: "approval.requested", requestId: 12, title: "Second approval" } as never);

    const blockedFrame = await waitBlocked;
    const latestUpdate = blockedFrame.updates.at(-1);
    expect(latestUpdate.approval).toBeUndefined();
    // Each request names its agent's provider, so the phone draws its logo.
    const childHarness = ws.agentSessions[0].harness;
    expect(childHarness).toEqual(expect.any(String));
    expect(latestUpdate.agentRequests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sessionId: childId,
          name: "backend",
          harness: childHarness,
          kind: "approval",
          approval: expect.objectContaining({ requestId: 11, canRemember: false }),
        }),
      ]),
    );

    const leadRead = await call("conversation.read", { conversationId: leadId });
    expect(leadRead.approval).toBeNull();
    expect(leadRead.question).toBeNull();
    expect(leadRead.agentRequests.length).toBeGreaterThanOrEqual(2);
    expect(leadRead.mode).toBe("orchestrator");
    expect(leadRead.canSteer).toBe(true);

    // Child agent is directly readable and can answer a specific (non-latest) requestId with "session".
    const childRead = await call("conversation.read", { conversationId: childId });
    expect(childRead.agentOf).toMatchObject({ sessionId: leadId, name: "backend" });
    await call("session.approve", { conversationId: childId, requestId: 11, decision: "session" });
    await call("session.approve", { conversationId: childId, requestId: 12, decision: "allow" });

    // Finish lead and child so host delivers a wake-up turn to the lead, projected as orchestration-update notice.
    turns[0].finish();
    await vi.waitFor(() => expect(engine.store.session(leadId).status).toBe("idle"));
    childTurn.input.onEvent({ type: "message.delta", text: "STATUS: DONE\nAPI ready." });
    childTurn.finish();
    await vi.waitFor(() => expect(turns.filter((t) => t.input.sessionId === leadId).length).toBeGreaterThanOrEqual(2));

    const afterWake = await call("conversation.read", { conversationId: leadId });
    const wakeNotices = afterWake.turns
      .flatMap((t: any) => t.items)
      .filter((item: any) => item.type === "notice" && item.kind === "orchestration-update");
    expect(wakeNotices.some((item: any) => item.text.includes("backend needs input"))).toBe(true);
    const finishedNotice = wakeNotices.find((item: any) => item.text.includes("backend finished"));
    expect(finishedNotice).toBeTruthy();
    expect(finishedNotice.detail).toContain("[Orchestration update]");

    // Mobile orchestration controls: agents.stop, agents.close, orchestration.enable, session.cancel(all).
    const stoppedRes = await call("agents.stop", { conversationId: leadId, name: "backend" });
    expect(stoppedRes.orchestration.agents[0].name).toBe("backend");
    const closedRes = await call("agents.close", { conversationId: leadId, name: "backend" });
    expect(closedRes.orchestration.agents[0].status).toBe("closed");
    const disabledRes = await call("orchestration.enable", { conversationId: leadId, enabled: false });
    expect(disabledRes.orchestration.enabled).toBe(false);
    await call("session.cancel", { conversationId: leadId, scope: "all" });
    await vi.waitFor(() => expect(engine.store.session(leadId).status).not.toBe("running"));

    // session.archive with agents="keep" leaves children alone; default stops live agents.
    await call("session.archive", { conversationId: leadId, agents: "keep" });
    expect(engine.store.session(leadId).archived).toBe(true);
  });

  it("persists push ownership across host restarts and sends child-agent blocked pushes with leadId", async () => {
    const dir = mkdtempSync(join(tmpdir(), "monocode-phone-restart-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    // First host lifecycle: pair phone, register push, start orchestrator lead + child agent, finish lead turn.
    const first = await setup({ withRelay: true, existingDir: dir });
    const paired = await first.pair();
    await paired.call("device.push", { token: "ExponentPushToken[survive]", disabled: [] });
    const { sessionId: leadId } = await paired.call("session.start", {
      projectId: first.project.id,
      text: "Lead task",
      mode: "orchestrator",
    });
    await vi.waitFor(() => expect(first.turns).toHaveLength(1));
    const spawned = await appClient(
      [
        "agents.start",
        "--json",
        JSON.stringify({ name: "worker", prompt: "Do background work", workspace: "shared" }),
      ],
      first.relay!.environment(leadId),
    );
    const childId = (spawned as { ok: true; result: { sessionId: string } }).result.sessionId;
    await vi.waitFor(() => expect(first.turns).toHaveLength(2));

    // Finish lead while worker is still running: phone ownership MUST persist in SQLite!
    first.turns[0].finish();
    await vi.waitFor(() => expect(first.store.session(leadId).status).toBe("idle"));
    expect(first.store.isPhoneOwned(leadId)).toBe(true);

    // Shut down first host cleanly (simulating host restart).
    first.relay?.close();
    await first.engine.close();
    await new Promise<void>((resolve) => {
      first.server.closeAllConnections();
      first.server.close(() => resolve());
    });
    first.store.close();

    // Second host lifecycle on the same SQLite DB: phone token and push ownership survive!
    const second = await setup({ withRelay: true, existingDir: dir });
    expect(second.store.isPhoneOwned(leadId)).toBe(true);

    // Send a new turn to the child agent and block it on approval; phone must get push with leadId!
    const resumed = await second.phone(
      "conversation.send",
      { conversationId: childId, text: "Continue work" },
      paired.token,
    );
    expect(resumed.body.ok).toBe(true);
    await vi.waitFor(() => expect(second.turns).toHaveLength(1));
    second.turns[0].input.onEvent({
      type: "approval.requested",
      requestId: 55,
      title: "Run migration",
    } as never);
    await vi.waitFor(() => expect(second.pushes).toHaveLength(1));
    expect(second.pushes[0]).toEqual([
      expect.objectContaining({
        to: "ExponentPushToken[survive]",
        body: "Needs your approval",
        data: {
          projectId: second.project.id,
          sessionId: childId,
          leadId,
        },
      }),
    ]);
    second.turns[0].finish();
  });

  it("advertises usage in models.list and answers accounts.usage for providers including antigravity", async () => {
    const usageFetcher = vi.fn(async (provider: string) => ({
      ok: true as const,
      snapshot: {
        updatedAt: 1_700_000_000_000,
        windows: [{ usedPercent: 20, minutes: 300, resetsAt: null }],
        groups:
          provider === "antigravity"
            ? [
                {
                  name: "Gemini Models",
                  models: "Gemini 4 Neon",
                  windows: [{ usedPercent: 20, minutes: 300, resetsAt: null }],
                },
              ]
            : [],
      },
    }));
    const { pair, project } = await setup({ usageFetcher });
    const { call } = await pair();

    const catalog = await call("models.list", { projectId: project.id });
    expect(catalog.usage).toBe(true);

    const antigravity = await call("accounts.usage", {
      projectId: project.id,
      provider: "antigravity",
    });
    expect(antigravity.accounts.default.status.tone).toBe("ready");
    expect(antigravity.accounts.default.meters[0].label).toBe("20% used");
    expect(antigravity.accounts.default.groups).toHaveLength(1);
    expect(antigravity.accounts.default.groups[0].name).toBe("Gemini Models");

    await call("accounts.usage", {
      projectId: project.id,
      provider: "antigravity",
      refresh: true,
    });
    expect(usageFetcher).toHaveBeenCalledTimes(2);

    await expect(
      call("accounts.usage", { projectId: project.id, provider: "cursor" }),
    ).rejects.toThrow("Usage is not available for this provider");
  });

  it("coalesces concurrent accounts.usage requests onto one in-flight probe without returning Checking", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const usageFetcher = vi.fn(async () => {
      await gate;
      return {
        ok: true as const,
        snapshot: {
          updatedAt: 1_700_000_000_000,
          windows: [{ usedPercent: 35, minutes: 300, resetsAt: null }],
          groups: [],
        },
      };
    });
    const { pair, project } = await setup({ usageFetcher });
    const { call } = await pair();

    const firstReq = call("accounts.usage", {
      projectId: project.id,
      provider: "claude",
    });
    const secondReq = call("accounts.usage", {
      projectId: project.id,
      provider: "claude",
    });
    await vi.waitFor(() => expect(usageFetcher).toHaveBeenCalledTimes(1));

    release();
    const [first, second] = await Promise.all([firstReq, secondReq]);
    expect(usageFetcher).toHaveBeenCalledTimes(1);
    expect(first.accounts.default.status.tone).toBe("ready");
    expect(second.accounts.default.status.tone).toBe("ready");
    expect(second.accounts.default.stale).toBe(false);
    expect(second.accounts.default.meters[0].label).toBe("35% used");
  });
});

describe("built-in Chats space (~)", () => {
  it("exposes Chats in workspace.list even with zero regular projects and keeps it out of desktop projects.list", async () => {
    const { pair, rpc, store } = await setup({ skipDefaultProject: true });
    const { call } = await pair();

    const ws = await call("workspace.list");
    expect(ws.projects).toEqual([
      expect.objectContaining({
        id: "~",
        path: "~",
        homePath: homedir(),
        name: "Chats",
        branch: "",
        isChats: true,
        additions: 0,
        deletions: 0,
        busy: false,
        defaultHarness: "codex",
        defaultRuntimeMode: "supervised",
      }),
    ]);
    expect(ws.sessions).toEqual([]);
    expect(store.projects()).toEqual([]);
    expect(await rpc("projects.list")).toEqual([]);
  });

  it("starts and lists Chats sessions in homedir() with empty branch and supports models.list and push", async () => {
    const { pair, turns, store, pushes } = await setup({ skipDefaultProject: true });
    const { call } = await pair();

    const catalog = await call("models.list", { projectId: "~" });
    expect(catalog.harnesses).toEqual([{ id: "codex", label: "Codex" }]);

    await call("device.push", { token: "ExponentPushToken[chats]", disabled: [] });
    const { sessionId } = await call("session.start", {
      projectId: "~",
      text: "Hello from Chats",
      harness: "codex",
      model: "codex:test",
      runtimeMode: "supervised",
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0].input.cwd).toBe(homedir());
    expect(store.session(sessionId).projectId).toBe("~");
    expect(store.session(sessionId).session.cwd).toBe(homedir());

    const wsRunning = await call("workspace.list");
    expect(wsRunning.projects[0]).toMatchObject({
      id: "~",
      isChats: true,
      busy: true,
      branch: "",
    });
    expect(wsRunning.sessions).toEqual([
      expect.objectContaining({
        id: sessionId,
        projectId: "~",
        branch: "",
        busy: true,
      }),
    ]);
    expect(wsRunning.sessions[0].worktreePath).toBeUndefined();

    const page = await call("sessions.list", { projectId: "~", limit: 10 });
    expect(page.sessions).toEqual([
      expect.objectContaining({
        id: sessionId,
        projectId: "~",
        branch: "",
        busy: true,
      }),
    ]);
    expect(page.sessions[0].worktreePath).toBeUndefined();

    turns[0].input.onEvent({ type: "message.delta", text: "Hi there!" });
    turns[0].finish();
    await vi.waitFor(() => expect(store.session(sessionId).status).toBe("idle"));
    await vi.waitFor(() => expect(pushes).toHaveLength(1));
    expect(pushes[0]).toEqual([
      expect.objectContaining({
        to: "ExponentPushToken[chats]",
        subtitle: "Chats",
        body: "Hi there!",
        data: { projectId: "~", sessionId },
      }),
    ]);

    const wsIdle = await call("workspace.list");
    expect(wsIdle.projects[0]).toMatchObject({ id: "~", busy: false });
  });

  it("rejects worktree session starts and git endpoints for ~ while returning empty worktrees and changes", async () => {
    const { pair, turns } = await setup({ skipDefaultProject: true });
    const { call } = await pair();

    await expect(
      call("session.start", {
        projectId: "~",
        text: "Make a worktree",
        workspaceMode: "worktree",
      }),
    ).rejects.toThrow("Chats do not support git worktrees");

    await expect(
      call("session.start", {
        projectId: "~",
        text: "Use a worktree",
        worktreePath: "/tmp/wt",
      }),
    ).rejects.toThrow("Chats do not support git worktrees");

    expect(turns).toHaveLength(0);

    expect(await call("project.worktrees", { projectId: "~" })).toEqual({
      worktrees: [],
    });
    expect(await call("project.changes", { projectId: "~" })).toEqual({
      branch: "",
      files: [],
    });
    await expect(call("project.git", { projectId: "~" })).rejects.toThrow(
      "Chats do not have a git repository",
    );
    await expect(
      call("project.gitAction", { projectId: "~", action: "stageAll" }),
    ).rejects.toThrow("Chats do not have a git repository");

    const homeFiles = await call("project.files", { projectId: "~" });
    expect(Array.isArray(homeFiles.entries)).toBe(true);
    await expect(
      call("project.files", { projectId: "~", worktreePath: "/tmp/wt" }),
    ).rejects.toThrow("Chats do not support git worktrees");
  });

  it("allows adding homedir() as a regular project without colliding with built-in ~", async () => {
    const { pair, rpc, store } = await setup({ skipDefaultProject: true });
    const { call } = await pair();

    // Ensure built-in "~" row exists first.
    await call("workspace.list");

    const homeProject = store.addProject(homedir(), "home");
    expect(homeProject.id).not.toBe("~");
    expect(homeProject.cwd).toBe(homedir());
    expect(homeProject.name).toBe("home");

    // Desktop projects.list sees only the explicitly added home project, never "~".
    const desktopProjects = await rpc("projects.list");
    expect(desktopProjects).toEqual([homeProject]);
    expect(store.projects()).toEqual([homeProject]);

    // Mobile workspace.list sees both built-in Chats ("~") and the regular home project.
    const ws = await call("workspace.list");
    expect(ws.projects).toHaveLength(2);
    expect(ws.projects[0]).toMatchObject({
      id: "~",
      path: "~",
      homePath: homedir(),
      name: "Chats",
      isChats: true,
    });
    expect(ws.projects[1]).toMatchObject({
      id: homeProject.id,
      path: homedir(),
      name: "home",
    });
    expect(ws.projects[1].isChats).toBeUndefined();
  });

  it("canonicalizes symlinked $HOME and symlinked workspace roots for project.files and project.file", async () => {
    const { pair, directory, store } = await setup({ skipDefaultProject: true });
    const { call } = await pair();

    const realHome = join(directory, "real-home");
    const linkHome = join(directory, "link-home");
    mkdirSync(realHome, { recursive: true });
    writeFileSync(join(realHome, "notes.txt"), "hello from symlinked home\n");
    symlinkSync(
      directory,
      join(realHome, "escape"),
      process.platform === "win32" ? "junction" : "dir",
    );
    symlinkSync(
      realHome,
      linkHome,
      process.platform === "win32" ? "junction" : "dir",
    );

    const prevHome = process.env.HOME;
    process.env.HOME = linkHome;
    cleanups.push(() => {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    });

    const canonicalHome = realpathSync(realHome);
    const ws = await call("workspace.list");
    expect(ws.projects[0]).toMatchObject({
      id: "~",
      homePath: canonicalHome,
    });

    const chatsFiles = await call("project.files", { projectId: "~" });
    expect(chatsFiles.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "notes.txt", isDir: false, ignored: false }),
      ]),
    );
    const chatsFile = await call("project.file", {
      projectId: "~",
      path: "notes.txt",
    });
    expect(chatsFile.text).toBe("hello from symlinked home\n");

    // Also verify a project registered directly with a symlinked root works
    // cleanly while still blocking symlinks escaping outside the workspace.
    const linkedProject = store.addProject(linkHome, "linked");
    const linkedFiles = await call("project.files", { projectId: linkedProject.id });
    expect(linkedFiles.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "notes.txt", isDir: false }),
      ]),
    );
    const linkedFile = await call("project.file", {
      projectId: linkedProject.id,
      path: "notes.txt",
    });
    expect(linkedFile.text).toBe("hello from symlinked home\n");

    await expect(
      call("project.file", {
        projectId: linkedProject.id,
        path: "escape/host.db",
      }),
    ).rejects.toThrow("Path is outside the workspace");
  });

  it("keeps project.files and project.search git-free for ~ even when $HOME has a dotfiles git repo", async () => {
    const { pair, directory } = await setup({ skipDefaultProject: true });
    const { call } = await pair();

    const fakeHome = join(directory, "dotfiles-home");
    mkdirSync(join(fakeHome, "sub"), { recursive: true });
    const gitEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
    );
    execFileSync("git", ["init", "-q"], { cwd: fakeHome, env: gitEnv });
    writeFileSync(join(fakeHome, ".gitignore"), "ignored-note.txt\nsub/\n");
    writeFileSync(join(fakeHome, "ignored-note.txt"), "visible in chats\n");
    writeFileSync(join(fakeHome, "sub", "nested-note.txt"), "nested content\n");
    // Corrupt the git index so any git ls-files probe would fail.
    writeFileSync(join(fakeHome, ".git", "index"), "broken");

    const prevHome = process.env.HOME;
    process.env.HOME = fakeHome;
    cleanups.push(() => {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    });

    const listed = await call("project.files", { projectId: "~" });
    expect(listed.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "ignored-note.txt",
          isDir: false,
          ignored: false,
        }),
      ]),
    );

    const searched = await call("project.search", {
      projectId: "~",
      query: "ignored-note",
    });
    expect(searched.results).toEqual([
      { path: "ignored-note.txt", name: "ignored-note.txt" },
    ]);

    const fallbackFile = await call("project.file", {
      projectId: "~",
      path: "nested-note.txt",
    });
    expect(fallbackFile.path).toBe("sub/nested-note.txt");
    expect(fallbackFile.text).toBe("nested content\n");
  });
});

describe("read-only approval push suppression and approval remembers (CL-07d, M2.4)", () => {
  it("includes remembers on PhoneApproval alongside canRemember", async () => {
    const { pair, turns, project, store } = await setup();
    const { call } = await pair();
    const { sessionId } = await call("session.start", {
      projectId: project.id,
      text: "Run tests",
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));

    turns[0].input.onEvent({
      type: "approval.requested",
      requestId: 19,
      title: "Run npm test",
      canRemember: true,
      remembers: ["Bash(npm test:*)"],
    });
    await vi.waitFor(() => expect(pendingApproval(store.session(sessionId).session)).toBeDefined());

    expect(pendingApproval(store.session(sessionId).session)).toMatchObject({
      requestId: 19,
      title: "Run npm test",
      canRemember: true,
      remembers: ["Bash(npm test:*)"],
    });
    const read = await call("conversation.read", { conversationId: sessionId });
    expect(read.approval).toMatchObject({
      requestId: 19,
      canRemember: true,
      remembers: ["Bash(npm test:*)"],
    });
    turns[0].finish();
  });

  it("suppresses approval push alerts for read-only sessions and read-only child agents", async () => {
    const { pair, turns, project, relay, pushes, store } = await setup({ withRelay: true });
    const { call } = await pair();
    await call("device.push", { token: "ExponentPushToken[ro]", disabled: [] });

    // 1. Direct phone-owned session in read-only mode does NOT get "Needs your approval" push.
    const { sessionId: roSession } = await call("session.start", {
      projectId: project.id,
      text: "Inspect code",
      runtimeMode: "read-only",
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    turns[0].input.onEvent({
      type: "approval.requested",
      requestId: 1,
      title: "Edit file",
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(pushes).toHaveLength(0);

    // But finishing the turn still sends the agentFinished push.
    turns[0].input.onEvent({ type: "message.delta", text: "Done inspecting." });
    turns[0].finish();
    await vi.waitFor(() => expect(store.session(roSession).status).toBe("idle"));
    await vi.waitFor(() => expect(pushes).toHaveLength(1));
    expect(pushes[0][0]).toMatchObject({ body: "Done inspecting." });

    // 2. Read-only child agent under a phone-owned lead does NOT trigger approval pushes.
    const { sessionId: leadId } = await call("session.start", {
      projectId: project.id,
      text: "Audit repository",
      mode: "orchestrator",
      runtimeMode: "supervised",
    });
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    const spawned = await appClient(
      [
        "agents.start",
        "--json",
        JSON.stringify({
          name: "reviewer",
          prompt: "Review files",
          runtimeMode: "read-only",
          workspace: "shared",
        }),
      ],
      relay!.environment(leadId),
    );
    expect(spawned).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(turns).toHaveLength(3));
    turns[2].input.onEvent({
      type: "approval.requested",
      requestId: 2,
      title: "Write file",
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    // Still only the earlier agentFinished push from roSession.
    expect(pushes).toHaveLength(1);
    turns[2].finish();
    turns[1].finish();
  });

  it("honors the optional isReadOnlySession callback on PhoneLink", async () => {
    const directory = mkdtempSync(join(tmpdir(), "monocode-phone-ro-hook-"));
    const store = new HostStore(join(directory, "host.db"));
    const turns: Array<{ input: SendTurnInput; finish: () => void }> = [];
    const provider: HostProvider = {
      send: vi.fn((input) => new Promise<void>((resolve) => { turns.push({ input, finish: resolve }); })),
      cancel: vi.fn(async () => turns.at(-1)?.finish()),
      stop: vi.fn(async () => turns.at(-1)?.finish()),
      bind: vi.fn(),
      approve: vi.fn(),
      answer: vi.fn(),
    };
    const engine = new HostEngine(store, { codex: provider });
    const project = store.addProject(directory, "Test");
    const pushes: unknown[][] = [];
    const pushServer = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        pushes.push(JSON.parse(body));
        res.end(JSON.stringify({ data: [{ status: "ok" }] }));
      });
    });
    const pushUrl = await listen(pushServer);
    const readOnlyIds = new Set<string>();
    const phoneLink = new PhoneLink(
      engine,
      ["codex"],
      async () => ({ models: {}, errors: {} }),
      3774,
      pushUrl,
      undefined,
      undefined,
      (id) => readOnlyIds.has(id),
    );
    cleanups.push(async () => {
      phoneLink.close();
      await engine.close();
      store.close();
      rmSync(directory, { recursive: true, force: true });
    });

    const dev = store.issueDevice("Phone", "mobile");
    store.setPhonePush(dev.id, "ExponentPushToken[hook]", []);
    const { sessionId } = engine.command({
      type: "create",
      commandId: "ro-hook-create",
      projectId: project.id,
      harness: "codex",
      model: "codex:test",
      runtimeMode: "supervised",
    });
    readOnlyIds.add(sessionId);
    store.markPhoneOwned(sessionId, dev.id);
    engine.command({
      type: "send",
      commandId: "ro-hook-send",
      sessionId,
      text: "Check",
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    turns[0].input.onEvent({
      type: "approval.requested",
      requestId: 3,
      title: "Run rm",
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(pushes).toHaveLength(0);
    turns[0].finish();
    await vi.waitFor(() => expect(store.session(sessionId).status).toBe("idle"));
    await vi.waitFor(() => expect(pushes).toHaveLength(1));
    expect(pushes[0][0]).toMatchObject({ body: "Finished" });
  });
});
