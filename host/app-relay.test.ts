import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createConnection } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppRelay } from "./app-relay";
import { appClient } from "./app-client";
import { hostAppCli } from "./server";
import { ensureAppCliLauncher, prependEnvPath } from "./child-backend";

const relays: AppRelay[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const relay of relays.splice(0)) relay.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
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

  it("rejects an oversized single line even when a newline arrives in the same chunk (F-10)", async () => {
    const relay = await started();
    const env = relay.environment("lead");
    const [host, portText] = env.MONOCODE_APP_ENDPOINT.split(":");
    const oversized = `${JSON.stringify({
      session: env.MONOCODE_APP_SESSION,
      token: env.MONOCODE_APP_TOKEN,
      requestId: "big-1",
      action: "agents.list",
      input: { pad: "x".repeat(1024 * 1024 + 128) },
    })}\n`;
    const result = await new Promise<{ data: string; closed: boolean }>((resolve) => {
      let data = "";
      const socket = createConnection({ host, port: Number(portText) }, () => {
        socket.write(oversized);
      });
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => (data += chunk));
      socket.on("error", () => {
        /* reset by peer when relay destroys socket */
      });
      socket.on("close", () => resolve({ data, closed: true }));
    });
    expect(result.closed).toBe(true);
    expect(result.data).toBe("");
    expect(relay.take("lead")).toEqual([]);
  });

  it("accepts more than 16 concurrent connections and enforces MAX_PENDING_PER_SESSION (32) (F-10)", async () => {
    const relay = await started(() => true, { unclaimed: 5_000, answer: 5_000 });
    const env = relay.environment("lead");
    const pending: Array<Promise<unknown>> = [];
    for (let i = 0; i < 32; i++) {
      pending.push(appClient(["agents.list", "--request-id", `r-${i}`], env));
    }
    const deadline = Date.now() + 3_000;
    while (relay.pendingCount("lead") < 32 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(relay.pendingCount("lead")).toBe(32);
    // The 33rd simultaneous call reaches the relay (not dropped at connection cap) and gets the per-session cap error.
    await expect(appClient(["agents.list", "--request-id", "r-32"], env)).resolves.toMatchObject({
      ok: false,
      requestId: "r-32",
      error: expect.stringContaining("Too many app requests"),
    });
    const taken = relay.take("lead");
    expect(taken).toHaveLength(32);
    for (const req of taken) {
      expect(relay.reply("lead", req.id, { ok: true, result: { n: req.requestId } })).toBe(true);
    }
    const resolved = await Promise.all(pending);
    expect(resolved).toHaveLength(32);
  });

  it("aborts the native handler AbortSignal when the caller socket disconnects (H3)", async () => {
    const relay = await started();
    let seenSignal: AbortSignal | undefined;
    let releaseHandler!: () => void;
    relay.setHandler(async (call) => {
      seenSignal = call.signal;
      await new Promise<void>((resolve) => {
        releaseHandler = resolve;
      });
      return { ok: true, result: { late: true } };
    });

    const env = relay.environment("lead");
    const [host, portText] = env.MONOCODE_APP_ENDPOINT.split(":");
    const socket = createConnection({ host, port: Number(portText) }, () => {
      socket.write(
        `${JSON.stringify({
          session: env.MONOCODE_APP_SESSION,
          token: env.MONOCODE_APP_TOKEN,
          requestId: "abort-1",
          action: "agents.wait",
          input: {},
        })}\n`,
      );
    });
    socket.on("error", () => {
      /* expected when destroyed */
    });

    const deadline = Date.now() + 2_000;
    while (!seenSignal && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(seenSignal).toBeDefined();
    expect(seenSignal!.aborted).toBe(false);

    socket.destroy();
    const abortDeadline = Date.now() + 2_000;
    while (!seenSignal!.aborted && Date.now() < abortDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(seenSignal!.aborted).toBe(true);
    // Resolving after disconnect must not write to the destroyed socket or throw.
    releaseHandler();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it("scopes noteFollower, take, and hasActivePoller per device while keeping legacy callers working", async () => {
    const relay = await started();
    expect(relay.hasActivePoller("s1")).toBe(false);
    expect(relay.hasActivePoller("s1", "desktop-a")).toBe(false);

    // Desktop B following the session does NOT count as an active poller for Desktop A.
    relay.noteFollower("s1", "desktop-b");
    expect(relay.hasActivePoller("s1", "desktop-b")).toBe(true);
    expect(relay.hasActivePoller("s1", "desktop-a")).toBe(false);
    expect(relay.hasActivePoller("s1")).toBe(true);

    // Polling app.pending via take() records the polling deviceId.
    relay.take("s1", "desktop-a");
    expect(relay.hasActivePoller("s1", "desktop-a")).toBe(true);
    expect(relay.hasActivePoller("s1", "desktop-c")).toBe(false);

    // Legacy unattributed noteFollower (no deviceId) matches any ownerDeviceId and window overload.
    relay.noteFollower("s2");
    expect(relay.hasActivePoller("s2")).toBe(true);
    expect(relay.hasActivePoller("s2", "desktop-a")).toBe(true);
    expect(relay.hasActivePoller("s2", 5_000)).toBe(true);
  });

  it("invokes onPending listeners when requests enqueue via serve fallback or forward", async () => {
    const relay = await started();
    const notified: string[] = [];
    const unsubscribe = relay.onPending((sessionId) => notified.push(sessionId));

    // Enqueued via serve fallback (no handler).
    const call = appClient(["agents.list", "--request-id", "sse-1"], relay.environment("lead"));
    const [request] = await collect(relay, "lead");
    expect(notified).toEqual(["lead"]);
    relay.reply("lead", request.id, { ok: true, result: { ok: 1 } });
    await call;

    // Enqueued via forward().
    relay.forward("lead", "fwd-1", "agents.open", { sessionId: "child-1" });
    expect(notified).toEqual(["lead", "lead"]);

    unsubscribe();
    relay.forward("lead", "fwd-2", "agents.open", { sessionId: "child-2" });
    expect(notified).toEqual(["lead", "lead"]);
  });
});

function findPowerShell(): string | null {
  for (const candidate of ["/opt/homebrew/bin/pwsh", "pwsh", "powershell.exe", "powershell"]) {
    try {
      execFileSync(candidate, ["-NoProfile", "-Command", "exit 0"], { stdio: "ignore", timeout: 5_000 });
      return candidate;
    } catch {
      /* try next */
    }
  }
  return null;
}

describe("hostAppCli", () => {
  it("quotes the runtime for PowerShell (without $ expansion) and POSIX shells (F-04)", () => {
    expect(hostAppCli("C:\\Tools\\node.exe", "C:\\Host\\monocode-host.mjs", "win32")).toBe(
      "& 'C:/Tools/node.exe' 'C:/Host/monocode-host.mjs'",
    );
    expect(
      hostAppCli("C:\\Users\\Nick's $PC\\node.exe", "C:\\Users\\Nick's $PC\\host.mjs", "win32"),
    ).toBe("& 'C:/Users/Nick''s $PC/node.exe' 'C:/Users/Nick''s $PC/host.mjs'");
    expect(hostAppCli("/opt/node", "/home/a'b/monocode-host.mjs", "linux")).toBe(
      "'/opt/node' '/home/a'\\''b/monocode-host.mjs'",
    );
  });

  it("parses cleanly in real PowerShell and preserves literal $ segments (F-04)", () => {
    const pwsh = findPowerShell();
    if (!pwsh) return;
    const cli = hostAppCli(
      "C:\\Users\\Nick's $PC\\node.exe",
      "C:\\Users\\Nick's $PC\\monocode-host.mjs",
      "win32",
    );
    const command = `${cli} app agents.list --json '{}'`;
    // Parse with PowerShell's real AST parser and verify zero syntax errors and literal single-quoted tokens.
    const script = [
      `$tokens = $null; $errors = $null`,
      `$ast = [System.Management.Automation.Language.Parser]::ParseInput($env:MONOCODE_TEST_CMD, [ref]$tokens, [ref]$errors)`,
      `if ($errors.Count -gt 0) { Write-Error ($errors | Out-String); exit 1 }`,
      `$elems = $ast.EndBlock.Statements[0].PipelineElements[0].CommandElements`,
      `Write-Output ($elems[0].Value + '|' + $elems[1].Value + '|' + $elems[2].Value)`,
    ].join("; ");
    const out = execFileSync(pwsh, ["-NoProfile", "-Command", script], {
      encoding: "utf8",
      env: { ...process.env, MONOCODE_TEST_CMD: command },
      timeout: 10_000,
    }).trim();
    expect(out).toBe(
      "C:/Users/Nick's $PC/node.exe|C:/Users/Nick's $PC/monocode-host.mjs|app",
    );
  });

  it("writes platform-safe PATH launcher shims via ensureAppCliLauncher (F-04)", async () => {
    const unixDir = mkdtempSync(join(tmpdir(), "monocode-shim-unix-"));
    const winDir = mkdtempSync(join(tmpdir(), "monocode-shim-win-"));
    dirs.push(unixDir, winDir);
    await ensureAppCliLauncher(unixDir, "/opt/node", "/home/a'b/host.mjs", "linux");
    expect(readFileSync(join(unixDir, "monocode-host"), "utf8")).toContain(
      "exec '/opt/node' '/home/a'\\''b/host.mjs' \"$@\"",
    );
    await ensureAppCliLauncher(winDir, "C:\\Tools\\node.exe", "C:\\100%\\host.mjs", "win32");
    expect(existsSync(join(winDir, "monocode-host"))).toBe(true);
    const cmd = readFileSync(join(winDir, "monocode-host.cmd"), "utf8");
    expect(cmd).toContain("setlocal DisableDelayedExpansion");
    expect(cmd).toContain('"C:\\Tools\\node.exe" "C:\\100%%\\host.mjs" %*');
    expect(prependEnvPath({ Path: "C:\\Windows" }, winDir, "win32").Path).toBe(
      `${winDir};C:\\Windows`,
    );
  });
});
