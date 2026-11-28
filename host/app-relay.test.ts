import { afterEach, describe, expect, it } from "vitest";
import { AppRelay } from "./app-relay";
import { appClient } from "./app-client";
import { hostAppCli } from "./server";

const relays: AppRelay[] = [];
afterEach(() => {
  for (const relay of relays.splice(0)) relay.close();
});

async function started(
  allowed: (id: string) => boolean = () => true,
  timing = { unclaimed: 2_000, answer: 2_000 },
) {
  const relay = new AppRelay(allowed, timing);
  relays.push(relay);
  await relay.start();
  return relay;
}

/** The desktop's side: collect a session's calls as its observer does. */
async function collect(relay: AppRelay, session: string) {
  for (let i = 0; i < 100; i++) {
    const taken = relay.take(session);
    if (taken.length) return taken;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("No call arrived");
}

describe("app relay", () => {
  it("carries a session's call to the desktop and its answer back", async () => {
    const relay = await started();
    const env = relay.environment("session-1#2");
    expect(env.MONOCODE_APP_SESSION).toBe("session-1");
    expect(env.MONOCODE_APP_ENDPOINT).toMatch(/^127\.0\.0\.1:\d+$/);
    const call = appClient(
      ["agents.start", "--json", '{"name":"check","prompt":"Read it"}', "--request-id", "req-1"],
      env,
    );
    const [request] = await collect(relay, "session-1");
    expect(request).toMatchObject({
      requestId: "req-1",
      action: "agents.start",
      input: { name: "check", prompt: "Read it" },
    });
    // Each call is handed out once.
    expect(relay.take("session-1")).toEqual([]);
    expect(relay.reply("other", request.id, { ok: true, result: 1 })).toBe(false);
    expect(
      relay.reply("session-1", request.id, { ok: true, result: { name: "check" } }),
    ).toBe(true);
    await expect(call).resolves.toEqual({
      ok: true,
      result: { name: "check" },
      requestId: "req-1",
    });
  });

  it("refuses another session's credential and sessions without access", async () => {
    const relay = await started((id) => id === "lead");
    const lead = relay.environment("lead");
    const forged = { ...relay.environment("worker"), MONOCODE_APP_SESSION: "lead" };
    await expect(appClient(["agents.list"], forged)).resolves.toMatchObject({
      ok: false,
      error: "Invalid app capability",
    });
    await expect(
      appClient(["agents.list"], relay.environment("worker")),
    ).resolves.toMatchObject({
      ok: false,
      error: "MonoCode app access is not available in this session",
    });
    expect(lead.MONOCODE_APP_TOKEN).not.toBe(relay.environment("worker").MONOCODE_APP_TOKEN);
  });

  it("tells the agent when no desktop collects its call", async () => {
    const relay = await started(() => true, { unclaimed: 50, answer: 50 });
    await expect(
      appClient(["agents.list", "--request-id", "late"], relay.environment("lead")),
    ).resolves.toMatchObject({
      ok: false,
      requestId: "late",
      error: expect.stringContaining("not following this session"),
    });
  });

  it("times out a collected call the desktop never answers", async () => {
    const relay = await started(() => true, { unclaimed: 2_000, answer: 50 });
    const call = appClient(["agents.wait"], relay.environment("lead"));
    await collect(relay, "lead");
    await expect(call).resolves.toMatchObject({
      ok: false,
      error: "App request timed out; retry using the same request ID",
    });
  });

  it("relays help and rejects bad input before connecting", async () => {
    const relay = await started();
    const help = appClient(["help", "agents"], relay.environment("lead"));
    const [request] = await collect(relay, "lead");
    expect(request).toMatchObject({ action: "help", input: { topic: "agents" } });
    relay.reply("lead", request.id, { ok: true, result: { help: "text" } });
    await expect(help).resolves.toMatchObject({ ok: true, result: { help: "text" } });
    await expect(
      appClient(["agents.list", "--json", "[]"], relay.environment("lead")),
    ).resolves.toEqual({ ok: false, error: "Input must be a JSON object" });
    await expect(appClient(["agents.list"], {})).resolves.toEqual({
      ok: false,
      error: "MonoCode app access is not available in this session",
    });
    const piped = appClient(["agents.list", "--input", "-"], relay.environment("lead"), () =>
      '{"names":["check"]}',
    );
    const [read] = await collect(relay, "lead");
    expect(read.input).toEqual({ names: ["check"] });
    relay.reply("lead", read.id, { ok: false, error: "No open agent" });
    await expect(piped).resolves.toMatchObject({ ok: false, error: "No open agent" });
  });

  it("gives no environment before it listens", () => {
    expect(new AppRelay().environment("lead")).toEqual({});
  });
});

describe("hostAppCli", () => {
  it("quotes the runtime for the platform's agent shells", () => {
    expect(hostAppCli("C:\\Tools\\node.exe", "C:\\Host\\monocode-host.mjs", "win32")).toBe(
      '"C:/Tools/node.exe" "C:/Host/monocode-host.mjs"',
    );
    expect(hostAppCli("/opt/node", "/home/a'b/monocode-host.mjs", "linux")).toBe(
      "'/opt/node' '/home/a'\\''b/monocode-host.mjs'",
    );
  });
});
