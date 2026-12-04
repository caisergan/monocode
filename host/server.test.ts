import { afterEach, describe, expect, it, vi } from "vitest";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { request } from "node:http";
import { HostEngine } from "./engine";
import { HostStore } from "./store";
import { hostProviders } from "./providers";
import {
  closeHostServerResources,
  createHostServer,
  hostAppCli,
} from "./server";
import { HostOrchestration } from "./orchestration";
import { HostChildBackend } from "./child-backend";
import { AppRelay } from "./app-relay";
import { appClient } from "./app-client";
import { configureChildBackend } from "../src/integrations/harness/core/child";
import type { SendTurnInput } from "../src/integrations/harness/core/types";
import type { RemoteProvider } from "../src/features/connections/model/protocol";

const modelProbe = vi.hoisted(() => vi.fn());
const claudeModelProbe = vi.hoisted(() => vi.fn(async () => []));
vi.mock("../src/integrations/harness/providers/codex/codexCatalog", () => ({
  discoverCodexModels: modelProbe,
}));
vi.mock("../src/integrations/harness/providers/claude/claudeCatalog", () => ({
  discoverClaudeModels: claudeModelProbe,
}));
// Catalog tests point the host at a stand-in provider CLI.
const binaries: { codex?: string } = {};
configureChildBackend(new HostChildBackend(binaries));

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function setup(providers: RemoteProvider[] = ["codex"], relay?: AppRelay) {
  const directory = mkdtempSync(join(tmpdir(), "monocode-server-test-"));
  const store = new HostStore(join(directory, "host.db"));
  let turn: SendTurnInput | undefined;
  const finishes = new Map<string, () => void>();
  const finishAll = () => {
    for (const resolve of [...finishes.values()]) resolve();
    finishes.clear();
  };
  const finishOne = (sessionId: string) => {
    const resolve = finishes.get(sessionId);
    if (resolve) {
      finishes.delete(sessionId);
      resolve();
    }
  };
  const send = vi.fn((input: SendTurnInput) => {
    turn = input;
    return new Promise<void>((resolve) => {
      finishes.set(input.sessionId, resolve);
    });
  });
  const stop = vi.fn(async (sessionId: string) => finishOne(sessionId));
  const cancel = vi.fn(async (sessionId: string) => finishOne(sessionId));
  const engine = new HostEngine(store, {
    codex: {
      send,
      stop,
      cancel,
      bind: () => {},
      approve: () => {},
      answer: () => {},
    },
  });
  // Follow production's canonicalization, including Windows 8.3 paths such
  // as RUNNER~1 in the CI runner's temporary directory.
  const project = await engine.openProject(directory);
  const server = createHostServer(engine, providers, undefined, { relay });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
  } catch (error) {
    store.close();
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const url = `${baseUrl}/rpc`;
  const first = store.issueDevice("Laptop");
  const second = store.issueDevice("Other computer");
  const call = async (
    method: string,
    params: unknown = {},
    token = first.token,
    overrides: Record<string, unknown> = {},
    headers: Record<string, string> = {},
  ) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, ...headers },
      body: JSON.stringify({
        version: 1,
        environmentId: store.environmentId,
        method,
        params,
        ...overrides,
      }),
    });
    return {
      status: response.status,
      value: (await response.json()) as { result?: any; error?: string },
    };
  };
  cleanups.push(async () => {
    await engine.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    url,
    baseUrl,
    server,
    directory,
    engine,
    store,
    project,
    call,
    first,
    second,
    send,
    stop,
    cancel,
    turn: () => turn!,
    finish: () => finishAll(),
    finishOne,
  };
}

describe("remote host API", () => {
  it("rejects a credential revoked while its request body is arriving", async () => {
    const s = await setup();
    const authenticated = vi.spyOn(s.store, "authenticated");
    const body = JSON.stringify({ version: 1, environmentId: s.store.environmentId,
      method: "commands.dispatch", params: { type: "create", commandId: "revoked-create",
        projectId: s.project.id, harness: "codex", model: "codex:test", runtimeMode: "supervised" } });
    let req: ReturnType<typeof request>;
    const response = new Promise<number | undefined>((resolve, reject) => {
      req = request(s.url, { method: "POST", headers: {
        Authorization: `Bearer ${s.first.token}`, "Content-Length": Buffer.byteLength(body),
      } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
      req.on("error", reject);
      req.write(body.slice(0, 1));
    });
    await vi.waitFor(() => expect(authenticated).toHaveBeenCalledTimes(1));
    s.store.revokeToken(s.first.token);
    req!.end(body.slice(1));
    expect(await response).toBe(401);
    expect(s.store.summaries(s.project.id)).toEqual([]);
  });

  it("uploads an authenticated attachment and sends its host path to the provider", async () => {
    const s = await setup();
    const id = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const upload = { id, offset: 0, size: 5, data: Buffer.from("hello").toString("base64") };
    expect((await s.call("attachments.upload", upload, "invalid")).status).toBe(401);
    expect((await s.call("attachments.upload", upload)).value.result).toEqual({ offset: 5 });
    const created = await s.call("commands.dispatch", { type: "create", commandId: "upload-create",
      projectId: s.project.id, harness: "codex", model: "codex:test", runtimeMode: "supervised" });
    const sessionId = created.value.result.sessionId;
    const sent = await s.call("commands.dispatch", { type: "send", commandId: "upload-send",
      sessionId, text: "Read this", attachments: [{ id, name: "notes.txt",
        mimeType: "text/plain", kind: "file", size: 5 }] });
    expect(sent.status).toBe(200);
    await vi.waitFor(() => expect(s.send).toHaveBeenCalledTimes(1));
    expect(s.turn().attachments?.[0].path).toContain(id);
    s.finish();
  });
  it("applies card actions to the owning project and lists their saved state", async () => {
    const s = await setup();
    const create = await s.call("commands.dispatch", {
      type: "create",
      commandId: "card-session",
      projectId: s.project.id,
      harness: "codex",
      model: "codex:test",
      runtimeMode: "supervised",
    });
    const sessionId = create.value.result.sessionId;
    const changed = await s.call("sessions.update", {
      projectId: s.project.id,
      sessionId,
      title: "Codex · Card title",
      pinned: true,
    });
    expect(changed.status).toBe(200);
    expect((await s.call("sessions.list", { projectId: s.project.id })).value.result[0])
      .toMatchObject({ id: sessionId, title: "Codex · Card title", pinned: true, model: "codex:test" });
    const pr = (number: number) => ({
      kind: "pr",
      repo: "example/repo",
      number,
      url: `https://github.com/example/repo/pull/${number}`,
    });
    expect((await s.call("sessions.update", {
      projectId: s.project.id, sessionId, linkedWorkItem: pr(43), linkedWorkItems: [pr(43), pr(41)],
    })).status).toBe(200);
    expect((await s.call("sessions.list", { projectId: s.project.id })).value.result[0])
      .toMatchObject({ linkedWorkItem: pr(43), linkedWorkItems: [pr(43), pr(41)] });
    expect((await s.call("sessions.update", {
      projectId: s.project.id, sessionId, linkedWorkItems: [{ ...pr(43), url: "https://example.com" }],
    })).status).not.toBe(200);
    expect((await s.call("sessions.update", {
      projectId: s.project.id, sessionId, linkedWorkItems: pr(43),
    })).status).not.toBe(200);
    expect((await s.call("sessions.update", {
      projectId: "wrong-project", sessionId, archived: true,
    })).status).not.toBe(200);
    expect((await s.call("sessions.delete", {
      projectId: "wrong-project", sessionId,
    })).status).not.toBe(200);
    expect((await s.call("sessions.delete", {
      projectId: s.project.id, sessionId,
    })).status).toBe(200);
    expect((await s.call("sessions.list", { projectId: s.project.id })).value.result).toEqual([]);
  });

  it("lists, creates, and selects registered remote worktrees through RPC", async () => {
    const s = await setup();
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: s.project.cwd });
    git("init", "-q");
    git("config", "core.autocrlf", "false");
    git("checkout", "-q", "-b", "main");
    writeFileSync(join(s.project.cwd, ".gitignore"), "host.db*\n");
    writeFileSync(join(s.project.cwd, "file.txt"), "initial\n");
    git("add", ".gitignore", "file.txt");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-q",
      "-m",
      "initial",
    );

    const branch = await s.call("git.createBranch", {
      projectId: s.project.id,
      branch: "feature",
    });
    expect(branch.value.result.current).toBe("feature");
    expect(
      (await s.call("git.switch", { projectId: s.project.id, branch: "main" }))
        .value.result.current,
    ).toBe("main");
    // Prime the allowed-root cache before creating a checkout.
    expect((await s.call("workspace.run", { command: "list_dir", args: { path: s.project.cwd } })).status).toBe(200);
    const created = await s.call("git.worktreeCreate", {
      projectId: s.project.id,
      branch: "feature",
      base: "HEAD",
      existing: true,
    });
    expect(created.status).toBe(200);
    const tree = created.value.result;
    cleanups.push(async () =>
      rmSync(join(s.project.cwd, "..", `${s.project.name}-worktrees`), {
        recursive: true,
        force: true,
      }),
    );
    expect(tree.branch).toBe("feature");
    expect((await s.call("workspace.run", { command: "read_text_file", args: {
      path: join(tree.path, "file.txt"),
    } })).value.result).toBe("initial\n");
    expect(
      (await s.call("git.worktrees", { projectId: s.project.id })).value.result
        .worktrees,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: tree.path, branch: "feature" }),
      ]),
    );

    const opened = await s.call("commands.dispatch", {
      type: "create",
      commandId: "in-worktree",
      projectId: s.project.id,
      worktreeCwd: tree.path,
      harness: "codex",
      model: "codex:test",
      runtimeMode: "supervised",
    });
    expect(opened.status).toBe(200);
    expect(s.store.session(opened.value.result.sessionId).session.cwd).toBe(
      tree.path,
    );
    expect((await s.call("sessions.list", { projectId: s.project.id })).value.result[0])
      .toMatchObject({
        id: opened.value.result.sessionId,
        branch: "feature",
        worktreeCwd: tree.path,
        repo: s.project.name,
      });
    expect(
      (
        await s.call("commands.dispatch", {
          type: "create",
          commandId: "outside-worktree",
          projectId: s.project.id,
          worktreeCwd: tmpdir(),
          harness: "codex",
          model: "codex:test",
          runtimeMode: "supervised",
        })
      ).value.error,
    ).toContain("available worktree");

    writeFileSync(join(tree.path, "file.txt"), "changed\n");
    expect(
      (await s.call("git.diff", { projectId: s.project.id, cwd: tree.path }))
        .value.result,
    ).toContain("changed");
  });
  it("retries model discovery after a provider becomes available", async () => {
    const s = await setup();
    modelProbe.mockClear();
    modelProbe.mockRejectedValueOnce(new Error("Login required"));
    modelProbe.mockResolvedValueOnce([{ id: "codex:test", name: "Test" }]);
    const first = await s.call("models.list", { projectId: s.project.id });
    expect(first.value.result.errors.codex).toBe("Login required");
    // A refresh from the model picker asks again at once.
    const second = await s.call("models.list", {
      projectId: s.project.id,
      refresh: true,
    });
    expect(second.value.result.models.codex).toEqual([
      { id: "codex:test", name: "Test" },
    ]);
    expect(modelProbe).toHaveBeenCalledTimes(2);
  });
  it("waits before probing a failed provider again", async () => {
    const s = await setup();
    modelProbe.mockClear();
    modelProbe.mockRejectedValueOnce(new Error("catalog probe exited"));
    modelProbe.mockResolvedValueOnce([{ id: "codex:test", name: "Test" }]);
    const list = async () =>
      (await s.call("models.list", { projectId: s.project.id })).value.result;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      expect((await list()).errors.codex).toBe("catalog probe exited");
      vi.setSystemTime(Date.now() + 10_000);
      expect((await list()).errors.codex).toBe("catalog probe exited");
      expect(modelProbe).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + 30_000);
      expect((await list()).models.codex).toEqual([
        { id: "codex:test", name: "Test" },
      ]);
    } finally {
      vi.useRealTimers();
    }
    expect(modelProbe).toHaveBeenCalledTimes(2);
  });
  it("gzips large responses for clients that accept it", async () => {
    const s = await setup();
    const created = await s.call("commands.dispatch", {
      type: "create",
      commandId: "gzip-create",
      projectId: s.project.id,
      harness: "codex",
      model: "codex:test",
      runtimeMode: "supervised",
    });
    const sessionId = created.value.result.sessionId;
    const text = "a long prompt ".repeat(8_000);
    await s.call("commands.dispatch", {
      type: "send",
      commandId: "gzip-send",
      sessionId,
      text,
    });
    const raw = (acceptEncoding?: string) =>
      new Promise<{ encoding?: string; bytes: number }>((resolve, reject) => {
        const req = request(
          s.url,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${s.first.token}`,
              ...(acceptEncoding ? { "Accept-Encoding": acceptEncoding } : {}),
            },
          },
          (response) => {
            let bytes = 0;
            response.on("data", (chunk: Buffer) => (bytes += chunk.length));
            response.on("end", () =>
              resolve({
                encoding: response.headers["content-encoding"],
                bytes,
              }),
            );
          },
        );
        req.on("error", reject);
        req.end(
          JSON.stringify({
            version: 1,
            environmentId: s.store.environmentId,
            method: "sessions.sync",
            params: { sessionId },
          }),
        );
      });
    const plain = await raw();
    const compressed = await raw("gzip, deflate");
    expect(plain.encoding).toBeUndefined();
    expect(compressed.encoding).toBe("gzip");
    expect(compressed.bytes * 4).toBeLessThan(plain.bytes);
    // fetch decompresses, so ordinary callers see the same JSON.
    const synced = await s.call("sessions.sync", { sessionId });
    expect(synced.value.result.value.session.blocks.at(-1).text).toBe(text);
  });
  it("advertises newer providers only to desktops that request them", async () => {
    const s = await setup(["codex", "cursor"]);
    expect((await s.call("environment.describe")).value.result.providers)
      .toEqual(["codex"]);
    expect((await s.call("environment.describe", {
      supportedProviders: ["codex", "cursor"],
    })).value.result.providers).toEqual(["codex", "cursor"]);
  });
  it("advertises antigravity in steerProviders when wired with hostProviders", async () => {
    const directory = mkdtempSync(join(tmpdir(), "monocode-server-steer-test-"));
    const store = new HostStore(join(directory, "host.db"));
    const engine = new HostEngine(store, hostProviders);
    const server = createHostServer(engine, ["antigravity", "grok"]);
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
    } catch (error) {
      await engine.close();
      store.close();
      rmSync(directory, { recursive: true, force: true });
      throw error;
    }
    cleanups.push(async () => {
      await engine.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      rmSync(directory, { recursive: true, force: true });
    });
    const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const url = `${baseUrl}/rpc`;
    const device = store.issueDevice("Laptop");
    const response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${device.token}` },
      body: JSON.stringify({
        version: 1,
        environmentId: store.environmentId,
        method: "environment.describe",
        params: { supportedProviders: ["antigravity", "grok"] },
      }),
    });
    const payload = (await response.json()) as { result: { providers: string[]; steerProviders: string[] } };
    expect(response.status).toBe(200);
    expect(payload.result.providers).toEqual(["antigravity", "grok"]);
    expect(payload.result.steerProviders).toEqual(["antigravity"]);
  });
  it("reports the commit a packaged host was built from", async () => {
    const s = await setup();
    expect((await s.call("environment.describe")).value.result.build)
      .toBeUndefined();
    vi.stubEnv("MONOCODE_HOST_COMMIT", "1d1a7e27");
    cleanups.push(async () => {
      vi.unstubAllEnvs();
    });
    expect((await s.call("environment.describe")).value.result.build)
      .toEqual({ commit: "1d1a7e27" });
  });
  it("re-probes models after the provider CLI is updated", async () => {
    const s = await setup();
    cleanups.push(async () => {
      delete binaries.codex;
    });
    writeFileSync(join(s.directory, "codex-1"), "");
    writeFileSync(join(s.directory, "codex-2"), "");
    binaries.codex = join(s.directory, "codex-1");
    modelProbe.mockClear();
    modelProbe.mockResolvedValueOnce([{ id: "codex:old", name: "Old" }]);
    modelProbe.mockResolvedValueOnce([{ id: "codex:new", name: "New" }]);
    const list = async () =>
      (await s.call("models.list", { projectId: s.project.id })).value.result
        .models.codex;
    expect(await list()).toEqual([{ id: "codex:old", name: "Old" }]);
    expect(await list()).toEqual([{ id: "codex:old", name: "Old" }]);
    binaries.codex = join(s.directory, "codex-2");
    expect(await list()).toEqual([{ id: "codex:new", name: "New" }]);
    expect(modelProbe).toHaveBeenCalledTimes(2);
  });
  it("re-probes models once the catalog is five minutes old", async () => {
    const s = await setup();
    modelProbe.mockClear();
    modelProbe.mockResolvedValueOnce([{ id: "codex:old", name: "Old" }]);
    modelProbe.mockResolvedValueOnce([{ id: "codex:new", name: "New" }]);
    const list = async () =>
      (await s.call("models.list", { projectId: s.project.id })).value.result
        .models.codex;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      expect(await list()).toEqual([{ id: "codex:old", name: "Old" }]);
      vi.setSystemTime(Date.now() + 4 * 60_000);
      expect(await list()).toEqual([{ id: "codex:old", name: "Old" }]);
      vi.setSystemTime(Date.now() + 60_000);
      expect(await list()).toEqual([{ id: "codex:new", name: "New" }]);
    } finally {
      vi.useRealTimers();
    }
    expect(modelProbe).toHaveBeenCalledTimes(2);
  });
  it("caches healthy providers for 5m even when another provider errors and retries after 30s", async () => {
    const s = await setup(["codex", "claude"]);
    modelProbe.mockClear();
    claudeModelProbe.mockClear();
    modelProbe
      .mockResolvedValueOnce([{ id: "codex:v1", name: "Codex v1" }])
      .mockResolvedValueOnce([{ id: "codex:v2", name: "Codex v2" }]);
    claudeModelProbe
      .mockRejectedValueOnce(new Error("claude auth failed"))
      .mockResolvedValueOnce([{ id: "claude:v1", name: "Claude v1" }]);
    const list = async () =>
      (await s.call("models.list", { projectId: s.project.id })).value.result;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const first = await list();
      expect(first.models.codex).toEqual([{ id: "codex:v1", name: "Codex v1" }]);
      expect(first.errors.claude).toBe("claude auth failed");
      expect(modelProbe).toHaveBeenCalledTimes(1);
      expect(claudeModelProbe).toHaveBeenCalledTimes(1);

      // After 30s, only the errored provider retries; the healthy provider stays cached.
      vi.setSystemTime(Date.now() + 31_000);
      const second = await list();
      expect(second.models.codex).toEqual([{ id: "codex:v1", name: "Codex v1" }]);
      expect(second.models.claude).toEqual([
        { id: "claude:v1", name: "Claude v1" },
      ]);
      expect(second.errors).toEqual({});
      expect(modelProbe).toHaveBeenCalledTimes(1);
      expect(claudeModelProbe).toHaveBeenCalledTimes(2);

      // Healthy codex still stays cached before 5m, then refreshes at 5m.
      vi.setSystemTime(Date.now() + 4 * 60_000);
      await list();
      expect(modelProbe).toHaveBeenCalledTimes(1);

      vi.setSystemTime(Date.now() + 60_000);
      const third = await list();
      expect(third.models.codex).toEqual([{ id: "codex:v2", name: "Codex v2" }]);
      expect(modelProbe).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
  it("coalesces concurrent models.list calls per provider without double-spawning", async () => {
    const s = await setup(["codex", "claude"]);
    modelProbe.mockClear();
    claudeModelProbe.mockClear();
    let releaseCodex!: () => void;
    let releaseClaude!: () => void;
    modelProbe.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseCodex = () => resolve([{ id: "codex:sync", name: "Codex" }]);
        }),
    );
    claudeModelProbe.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseClaude = () =>
            resolve([{ id: "claude:sync", name: "Claude" }]);
        }),
    );

    const first = s.call("models.list", { projectId: s.project.id });
    const second = s.call("models.list", { projectId: s.project.id });
    await vi.waitFor(() => {
      expect(modelProbe).toHaveBeenCalledTimes(1);
      expect(claudeModelProbe).toHaveBeenCalledTimes(1);
    });
    releaseCodex();
    releaseClaude();

    const [a, b] = await Promise.all([first, second]);
    expect(modelProbe).toHaveBeenCalledTimes(1);
    expect(claudeModelProbe).toHaveBeenCalledTimes(1);
    expect(a.value.result.models.codex).toEqual([
      { id: "codex:sync", name: "Codex" },
    ]);
    expect(b.value.result.models.claude).toEqual([
      { id: "claude:sync", name: "Claude" },
    ]);
  });
  it("lets an authenticated desktop browse host folders without reading files", async () => {
    const s = await setup();
    mkdirSync(join(s.directory, "checkout"));
    writeFileSync(join(s.directory, "private.txt"), "secret");
    const listed = await s.call("projects.browse", { path: s.directory });
    expect(listed.status).toBe(200);
    expect(listed.value.result.entries).toEqual([
      { name: "checkout", path: join(s.directory, "checkout") },
    ]);
    expect(
      (await s.call("projects.browse", { path: s.directory }, "invalid"))
        .status,
    ).toBe(401);
  });
  it("allows a different client to recover work completed while the laptop was disconnected", async () => {
    const s = await setup();
    const create = await s.call("commands.dispatch", {
      type: "create",
      commandId: "create",
      projectId: s.project.id,
      harness: "codex",
      model: "codex:test",
      runtimeMode: "supervised",
    });
    const id = create.value.result.sessionId;
    const command = {
      type: "send",
      commandId: "send",
      sessionId: id,
      text: "Work without this client",
    };
    await s.call("commands.dispatch", command);
    await vi.waitFor(() => expect(s.send).toHaveBeenCalledTimes(1));
    s.turn().onEvent({ type: "message.delta", text: "Finished on the host" });
    s.finish();
    await vi.waitFor(() => expect(s.store.session(id).status).toBe("idle"));
    const recovered = await s.call(
      "sessions.get",
      { sessionId: id },
      s.second.token,
    );
    expect(recovered.value.result.session.blocks.at(-1).text).toBe(
      "Finished on the host",
    );
    await s.call("commands.dispatch", command, s.second.token);
    expect(s.send).toHaveBeenCalledTimes(1);
  });

  it("rejects revoked devices, browser origins, and changed host identities", async () => {
    const s = await setup();
    expect((await s.call("environment.describe", {}, "invalid")).status).toBe(
      401,
    );
    expect(
      (
        await s.call(
          "environment.describe",
          {},
          s.first.token,
          {},
          { Origin: "https://untrusted.example" },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await s.call("projects.list", {}, s.first.token, {
          environmentId: "different-host",
        })
      ).value.error,
    ).toContain("identity changed");
    s.store.db.prepare("DELETE FROM devices WHERE id=?").run(s.first.id);
    expect((await s.call("environment.describe")).status).toBe(401);
    expect(
      (await s.call("environment.describe", {}, s.second.token)).status,
    ).toBe(200);
  });

  it("lets a desktop revoke only its own credential, keeping sessions", async () => {
    const s = await setup();
    const create = await s.call("commands.dispatch", {
      type: "create",
      commandId: "create",
      projectId: s.project.id,
      harness: "codex",
      model: "codex:test",
      runtimeMode: "supervised",
    });
    const id = create.value.result.sessionId;
    expect((await s.call("devices.revokeSelf")).value.result).toEqual({
      revoked: true,
    });
    expect((await s.call("environment.describe")).status).toBe(401);
    const other = await s.call(
      "sessions.sync",
      { sessionId: id },
      s.second.token,
    );
    expect(other.value.result.value.session.id).toBe(id);
  });

  it("reads host files while rejecting traversal and symlink escapes", async () => {
    const s = await setup();
    writeFileSync(join(s.directory, "hello.txt"), "from host");
    expect(
      await s.call("files.read", {
        projectId: s.project.id,
        cwd: s.project.cwd,
        path: "hello.txt",
      }),
    ).toEqual({ status: 200, value: { result: "from host" } });
    expect(
      await s.call("files.write", {
        projectId: s.project.id,
        path: "hello.txt",
        expected: "from host",
        content: "edited",
      }),
    ).toEqual({ status: 200, value: { result: null } });
    expect(
      (
        await s.call("files.read", {
          projectId: s.project.id,
          path: "hello.txt",
        })
      ).value.result,
    ).toBe("edited");
    symlinkSync(
      tmpdir(),
      join(s.directory, "outside"),
      process.platform === "win32" ? "junction" : "dir",
    );
    expect(
      (await s.call("files.read", { projectId: s.project.id, path: "outside" }))
        .value.error,
    ).toContain("outside");
    const sibling = `${s.directory}-outside.txt`;
    writeFileSync(sibling, "must not be exposed");
    try {
      expect(
        (await s.call("files.read", { projectId: s.project.id, path: sibling }))
          .value.error,
      ).toContain("outside");
    } finally {
      rmSync(sibling);
    }
    expect(
      (await s.call("files.read", { projectId: s.project.id, path: ".." }))
        .value.error,
    ).toContain("outside");
  });

  it("answers this app's file commands inside host projects only", async () => {
    const s = await setup();
    const outside = mkdtempSync(join(tmpdir(), "monocode-outside-"));
    cleanups.push(async () => rmSync(outside, { recursive: true, force: true }));
    const checkout = join(s.directory, "checkout");
    mkdirSync(join(checkout, "src"), { recursive: true });
    writeFileSync(join(checkout, "src", "app.ts"), "before\n");
    const project = await s.engine.openProject(checkout);
    const root = project.cwd.replace(/\\/g, "/");
    const run = async (command: string, args: Record<string, unknown>) =>
      (await s.call("workspace.run", { command, args })).value;

    expect((await run("list_dir", { path: root })).result).toEqual([
      { name: "src", path: `${root}/src`, isDir: true, ignored: false },
    ]);
    expect(
      (await run("read_text_file", { path: `${root}/src/app.ts` })).result,
    ).toBe("before\n");
    expect(
      (await run("read_binary_file", { path: `${root}/src/app.ts` })).result,
    ).toBe(Buffer.from("before\n").toString("base64"));
    await run("write_text_file", { path: `${root}/src/app.ts`, content: "after\n" });
    expect(
      (await run("read_text_file", { path: `${root}/src/app.ts` })).result,
    ).toBe("after\n");
    const [stat] = (
      await run("stat_files", { paths: [`${root}/src/app.ts`, `${root}/nope`] })
    ).result;
    expect(stat).toMatchObject({ path: `${root}/src/app.ts` });
    expect(typeof stat.mtimeMs).toBe("number");

    expect(
      (await run("create_path", { parent: root, name: "docs/a.md", isDir: false }))
        .result,
    ).toBe(`${root}/docs/a.md`);
    expect(
      (await run("create_path", { parent: root, name: "docs/a.md", isDir: false }))
        .error,
    ).toContain("already exists");
    expect(
      (await run("rename_path", { path: `${root}/docs/a.md`, name: "b.md" }))
        .result,
    ).toBe(`${root}/docs/b.md`);
    expect(
      (await run("copy_path", { from: `${root}/docs/b.md`, destParent: `${root}/docs` }))
        .result,
    ).toBe(`${root}/docs/b copy.md`);
    expect(
      (await run("move_path", { from: `${root}/docs/b.md`, destParent: `${root}/src` }))
        .result,
    ).toBe(`${root}/src/b.md`);
    await run("delete_path", { path: `${root}/docs` });
    expect(
      (await run("list_project_files", { cwd: root })).result
        .map((file: { relative: string }) => file.relative)
        .sort(),
    ).toEqual(["src/app.ts", "src/b.md"]);
    expect(
      (await s.call("files.index", { projectId: project.id, cwd: root }))
        .value.result,
    ).toEqual(["src/app.ts", "src/b.md"]);

    const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
    git("init", "-q");
    git("config", "user.name", "Host Test");
    git("config", "user.email", "host@example.test");
    git("add", "src");
    git("commit", "-qm", "initial");
    writeFileSync(join(root, "src", "app.ts"), "changed\n");
    expect((await run("search_project", { options: { cwd: root, query: "changed" } })).result.matches)
      .toContainEqual(expect.objectContaining({
        path: `${root}/src/app.ts`, relative: "src/app.ts", line: 1,
      }));
    const gitIndex = (await run("git_diff_index", { cwd: root })).result;
    expect(gitIndex.files).toContainEqual(expect.objectContaining({
      path: "src/app.ts", relative: "src/app.ts", unstaged: true,
    }));
    expect((await run("git_file_diff", { cwd: root, relative: "src/app.ts", staged: false })).result)
      .toMatchObject({ original: "after\n", current: "changed\n" });
    await run("git_stage_file", { cwd: root, relative: "src/app.ts" });
    expect((await run("git_diff_index", { cwd: root })).result.files)
      .toContainEqual(expect.objectContaining({ relative: "src/app.ts", staged: true }));
    const history = (await run("git_history", { cwd: root, limit: 10 })).result;
    expect(history.commits[0])
      .toMatchObject({ subject: "initial", head: true });
    expect(history.commits[0].timestamp).toBeLessThan(10_000_000_000);
    expect((await run("git_commit_files", { cwd: root, sha: history.head })).result)
      .toContainEqual(expect.objectContaining({ relative: "src/app.ts", additions: 1 }));
    expect((await run("git_commit_file_diff", {
      cwd: root, sha: history.head, relative: "src/app.ts",
    })).result).toMatchObject({ original: "", current: "after\n", status: "added" });
    expect((await run("git_worktrees", { cwd: root })).result.worktrees)
      .toContainEqual(expect.objectContaining({ path: project.cwd, isMain: true }));

    for (const path of [outside, `${root}/../outside`, `${root}/.git/config`])
      expect((await run("read_text_file", { path })).error).toBeTruthy();
    expect(
      (await run("write_text_file", { path: join(outside, "x"), content: "x" }))
        .error,
    ).toContain("outside");
    expect((await run("delete_path", { path: root })).error).toBeTruthy();
    expect((await run("rm_rf", { path: root })).error).toContain("Unsupported");
  });

  it("browses and commits changes in the host checkout", async () => {
    const s = await setup();
    const checkout = join(s.directory, "checkout");
    mkdirSync(checkout);
    const project = await s.engine.openProject(checkout);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: checkout });
    git("init", "-q");
    git("config", "user.name", "Host Test");
    git("config", "user.email", "host@example.test");
    mkdirSync(join(checkout, "src"));
    writeFileSync(join(checkout, "src", "app.ts"), "before\n");
    git("add", "--", ".");
    git("commit", "-qm", "initial");
    writeFileSync(join(checkout, "src", "app.ts"), "after\n");
    writeFileSync(join(checkout, "new.ts"), "new\n");

    const root = await s.call("files.list", {
      projectId: project.id,
      path: "",
    });
    expect(root.status).toBe(200);
    expect(root.value.result).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "src", isDir: true }),
        expect.objectContaining({ name: "new.ts", isDir: false }),
      ]),
    );
    expect(
      (
        await s.call("files.search", {
          projectId: project.id,
          query: "app",
        })
      ).value.result,
    ).toEqual([expect.objectContaining({ path: "src/app.ts" })]);
    expect(
      (
        await s.call("files.searchContent", {
          projectId: project.id,
          query: "after",
        })
      ).value.result,
    ).toMatchObject({
      matches: [expect.objectContaining({ relative: "src/app.ts", line: 1 })],
      truncated: false,
    });
    expect(
      (await s.call("files.list", { projectId: project.id, path: "src" })).value
        .result[0].name,
    ).toBe("app.ts");
    expect(
      (await s.call("files.list", { projectId: project.id, path: ".." })).value
        .error,
    ).toContain("outside");
    expect(
      (
        await s.call("files.list", {
          projectId: project.id,
          cwd: s.directory,
          path: "",
        })
      ).value.error,
    ).toContain("worktree");

    const index = await s.call("git.index", { projectId: project.id });
    expect(index.value.result.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          relative: "src/app.ts",
          status: "modified",
          unstaged: true,
        }),
        expect.objectContaining({
          relative: "new.ts",
          status: "untracked",
          unstaged: true,
        }),
      ]),
    );
    const diff = await s.call("git.fileDiff", {
      projectId: project.id,
      path: "src/app.ts",
      staged: false,
    });
    expect(diff.value.result).toMatchObject({
      original: "before\n",
      current: "after\n",
    });
    expect(
      (
        await s.call("git.action", {
          projectId: project.id,
          action: "stage",
          path: "../escape",
        })
      ).value.error,
    ).toContain("outside");
    expect(
      (
        await s.call("git.action", {
          projectId: project.id,
          action: "stageContents",
          path: "src/app.ts",
          content: "selected\n",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await s.call("git.fileDiff", {
          projectId: project.id,
          path: "src/app.ts",
          staged: true,
        })
      ).value.result.current,
    ).toBe("selected\n");
    expect(
      (
        await s.call("git.action", {
          projectId: project.id,
          action: "stageAll",
        })
      ).status,
    ).toBe(200);
    const staged = await s.call("git.index", { projectId: project.id });
    expect(
      staged.value.result.files.every(
        (file: { staged: boolean }) => file.staged,
      ),
    ).toBe(true);
    expect(
      (
        await s.call("git.action", {
          projectId: project.id,
          action: "commit",
          message: "remote commit",
        })
      ).status,
    ).toBe(200);
    expect(
      (await s.call("git.index", { projectId: project.id })).value.result.files,
    ).toEqual([]);
  });
});

describe("app access relay over RPC", () => {
  // Never let git find the repository a hook runs in.
  const gitEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );

  it("describes the relay, handles orchestration natively, and relays desktop calls with device binding and pendingAppRequests", async () => {
    const plain = await setup();
    const described = (await plain.call("environment.describe")).value.result;
    expect(described.capabilities).not.toContain("sessions.appAccess");
    expect(described.capabilities).toContain("sessions.orchestration");
    expect(described.appCli).toBeUndefined();

    const relay = new AppRelay();
    cleanups.push(async () => relay.close());
    await relay.start();
    const s = await setup(["codex"], relay);
    relay.authorize((id) => s.engine.appAccess(id));
    const describe = (await s.call("environment.describe")).value.result;
    expect(describe.capabilities).toContain("sessions.appAccess");
    expect(describe.capabilities).toContain("sessions.orchestration");
    expect(describe.appCli).toContain("node");
    const sessionId = (
      await s.call("commands.dispatch", {
        type: "create", commandId: "lead", projectId: s.project.id,
        harness: "codex", model: "codex:test", runtimeMode: "supervised",
      })
    ).value.result.sessionId;
    // Without the grant a turn's agent cannot reach the relay.
    const env = relay.environment(sessionId);
    await expect(appClient(["agents.list"], env)).resolves.toMatchObject({ ok: false });
    expect(
      (await s.call("commands.dispatch", {
        type: "send", commandId: "lead-send", sessionId, text: "Delegate",
        context: "<monocode_agents>use the CLI</monocode_agents>", appAccess: true,
      })).status,
    ).toBe(200);
    await vi.waitFor(() => expect(s.send).toHaveBeenCalled());
    expect(s.turn().text).toBe("<monocode_agents>use the CLI</monocode_agents>\n\nDelegate");

    // Native orchestration calls resolve directly on the host without desktop polling!
    await expect(appClient(["agents.list", "--request-id", "list-1"], env)).resolves.toMatchObject({
      ok: true,
      requestId: "list-1",
      result: { agents: [] },
    });

    // B2-8: another desktop cannot steal app.pending or app.reply for first desktop's turn.
    expect((await s.call("app.pending", { sessionId }, s.second.token)).status).toBe(403);
    expect(
      (await s.call("app.reply", { sessionId, id: "any", ok: true, result: {} }, s.second.token))
        .status,
    ).toBe(403);

    // Non-native desktop-relayed calls surface via sessions.sync pendingAppRequests (F-14) and app.pending/app.reply.
    const syncBefore = (await s.call("sessions.sync", { sessionId })).value.result;
    expect(syncBefore.pendingAppRequests).toBe(0);

    const call = appClient(["desktop.ping", "--request-id", "ping-1"], env);
    await vi.waitFor(async () => {
      const synced = (await s.call("sessions.sync", { sessionId, revision: syncBefore.value.revision })).value.result;
      expect(synced.pendingAppRequests).toBe(1);
    });
    const requests = (await s.call("app.pending", { sessionId })).value.result.requests;
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ requestId: "ping-1", action: "desktop.ping" });
    const syncAfterClaim = (await s.call("sessions.sync", { sessionId, revision: syncBefore.value.revision })).value.result;
    expect(syncAfterClaim.pendingAppRequests).toBe(0);

    expect(
      (await s.call("app.reply", {
        sessionId, id: requests[0].id, ok: true, result: { pong: true },
      })).value.result,
    ).toEqual({ accepted: true });
    await expect(call).resolves.toEqual({ ok: true, result: { pong: true }, requestId: "ping-1" });

    // A desktop's error reaches the agent as one.
    const failing = appClient(["desktop.fail"], env);
    let failReqs: any[] = [];
    await vi.waitFor(async () => {
      failReqs = (await s.call("app.pending", { sessionId })).value.result.requests;
      expect(failReqs).toHaveLength(1);
    });
    await s.call("app.reply", { sessionId, id: failReqs[0].id, ok: false, error: "Denied by desktop" });
    await expect(failing).resolves.toMatchObject({ ok: false, error: "Denied by desktop" });
    expect((await s.call("app.pending", { sessionId: "missing" })).status).not.toBe(200);
    s.finish();
  });

  it("blocks mobile device tokens from /rpc with HTTP 403 and migrates legacy devices safely", async () => {
    const s = await setup();
    const mobile = s.store.issueDevice("Ege's iPhone", "mobile");
    for (const [method, params] of [
      ["environment.describe", {}],
      ["app.pending", { sessionId: "any" }],
      ["app.reply", { sessionId: "any", id: "1", ok: true }],
      ["files.write", { projectId: s.project.id, path: "pwn.txt", expected: "", content: "x" }],
      ["git.action", { projectId: s.project.id, action: "stageAll" }],
    ] as const) {
      const res = await s.call(method, params, mobile.token);
      expect(res.status).toBe(403);
      expect(res.value.error).toContain("Mobile");
    }
    // Desktop token still works on /rpc.
    expect((await s.call("environment.describe", {}, s.first.token)).status).toBe(200);

    // SQLite migration of a legacy devices table lacking the kind column.
    const legacyDir = mkdtempSync(join(tmpdir(), "monocode-legacy-devices-"));
    cleanups.push(async () => rmSync(legacyDir, { recursive: true, force: true }));
    const dbPath = join(legacyDir, "host.db");
    const firstStore = new HostStore(dbPath);
    const desk = firstStore.issueDevice("Old Desktop");
    const phone = firstStore.issueDevice("Old Phone");
    firstStore.setPhonePush(phone.id, "ExponentPushToken[old]", []);
    // Simulate pre-migration schema by recreating devices without `kind`.
    firstStore.db.exec(`
      PRAGMA foreign_keys=OFF;
      CREATE TABLE devices_old (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        hash TEXT NOT NULL UNIQUE
      );
      INSERT INTO devices_old (id, name, hash)
        SELECT id, name, hash FROM devices;
      DROP TABLE devices;
      ALTER TABLE devices_old RENAME TO devices;
      PRAGMA foreign_keys=ON;
    `);
    firstStore.close();

    const migrated = new HostStore(dbPath);
    cleanups.push(async () => migrated.close());
    expect(migrated.device(desk.token)?.kind).toBe("desktop");
    expect(migrated.device(phone.token)?.kind).toBe("mobile");
  });

  it("exposes orchestration desktop RPCs and attaches orchestration/agentOf to sessions.list & sessions.sync", async () => {
    const relay = new AppRelay();
    cleanups.push(async () => relay.close());
    await relay.start();
    const s = await setup(["codex"], relay);
    relay.authorize((id) => s.engine.appAccess(id));

    const leadId = (
      await s.call("commands.dispatch", {
        type: "create", commandId: "lead-rpc", projectId: s.project.id,
        harness: "codex", model: "codex:test", runtimeMode: "supervised",
      })
    ).value.result.sessionId;

    const enabled = await s.call("orchestration.enable", { sessionId: leadId, enabled: true });
    expect(enabled.status).toBe(200);
    expect(enabled.value.result).toMatchObject({ enabled: true, live: false, driver: "host", agents: [] });

    // Start a lead turn and spawn a child agent natively through the host relay.
    await s.call("commands.dispatch", {
      type: "send", commandId: "lead-go", sessionId: leadId, text: "Coordinate",
    });
    await vi.waitFor(() => expect(s.send).toHaveBeenCalledTimes(1));
    const started = await appClient(
      [
        "agents.start",
        "--json",
        JSON.stringify({ name: "audit", prompt: "Inspect files", workspace: "shared" }),
      ],
      relay.environment(leadId),
    );
    expect(started).toMatchObject({ ok: true, result: { name: "audit" } });
    const agentSessionId = (started as { ok: true; result: { sessionId: string } }).result.sessionId;

    const roster = (await s.call("orchestration.roster", { sessionId: leadId })).value.result;
    expect(roster.live).toBe(true);
    expect(roster.agents).toEqual([
      expect.objectContaining({ name: "audit", sessionId: agentSessionId, status: "running" }),
    ]);

    const listed = (await s.call("sessions.list", { projectId: s.project.id })).value.result;
    expect(listed.find((item: any) => item.id === leadId)?.orchestration?.agents).toHaveLength(1);
    expect(listed.find((item: any) => item.id === agentSessionId)?.agentOf).toMatchObject({
      sessionId: leadId,
      name: "audit",
    });

    const synced = (await s.call("sessions.sync", { sessionId: leadId })).value.result;
    expect(synced.value.orchestration.agents).toHaveLength(1);

    await s.call("orchestration.stopAgent", { sessionId: leadId, name: "audit" });
    await vi.waitFor(async () => {
      const afterStop = (await s.call("orchestration.roster", { sessionId: leadId })).value.result;
      expect(afterStop.agents[0].status).toBe("stopped");
    });

    const closed = (await s.call("orchestration.closeAgent", { sessionId: leadId, name: "audit" })).value.result;
    expect(closed.agents[0].status).toBe("closed");

    await s.call("orchestration.stopAll", { sessionId: leadId });
    await vi.waitFor(async () => {
      const afterStopAll = (await s.call("orchestration.roster", { sessionId: leadId })).value.result;
      expect(afterStopAll.runningCount).toBe(0);
    });
    s.finish();
  });

  it("makes an agent's worktree while its lead's turn runs, also from a commit", async () => {
    const s = await setup();
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: s.project.cwd, env: gitEnv }).toString().trim();
    git("init", "-q");
    git("config", "core.autocrlf", "false");
    git("checkout", "-q", "-b", "main");
    writeFileSync(join(s.project.cwd, ".gitignore"), "host.db*\n");
    writeFileSync(join(s.project.cwd, "file.txt"), "initial\n");
    git("add", ".gitignore", "file.txt");
    git("-c", "core.hooksPath=/dev/null", "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "initial");
    const commit = git("rev-parse", "HEAD");
    cleanups.push(async () =>
      rmSync(join(s.project.cwd, "..", `${s.project.name}-worktrees`), { recursive: true, force: true }),
    );
    const sessionId = (
      await s.call("commands.dispatch", {
        type: "create", commandId: "running-lead", projectId: s.project.id,
        harness: "codex", model: "codex:test", runtimeMode: "supervised",
      })
    ).value.result.sessionId;
    await s.call("commands.dispatch", { type: "send", commandId: "busy", sessionId, text: "Work" });
    await vi.waitFor(() => expect(s.send).toHaveBeenCalled());
    const idleOnly = await s.call("git.worktreeCreate", {
      projectId: s.project.id, branch: "mc/agent-a-1", base: "HEAD", existing: false,
    });
    expect(idleOnly.status).not.toBe(200);
    const created = await s.call("git.worktreeCreate", {
      projectId: s.project.id, branch: "mc/agent-a-1", base: commit.slice(0, 12),
      existing: false, concurrent: true,
    });
    expect(created.status).toBe(200);
    expect(created.value.result.branch).toBe("mc/agent-a-1");
    expect(git("-C", created.value.result.path, "rev-parse", "HEAD")).toBe(commit);
    s.finish();
  });
});

describe("Wave 3B server SSE, graceful shutdown, follower isolation, and cleanup", () => {
  it("quotes Windows hostAppCli with portable double-quoted forward-slash paths", () => {
    expect(
      hostAppCli("C:\\Tools\\node.exe", "C:\\Host\\monocode-host.mjs", "win32"),
    ).toBe('"C:/Tools/node.exe" "C:/Host/monocode-host.mjs"');
    expect(
      hostAppCli("/opt/node", "/home/a'b/monocode-host.mjs", "linux"),
    ).toBe("'/opt/node' '/home/a'\\''b/monocode-host.mjs'");
  });

  it("advertises granular Wave 3B capabilities alongside all existing capabilities", async () => {
    const relay = new AppRelay();
    cleanups.push(async () => relay.close());
    await relay.start();
    const s = await setup(["codex"], relay);
    const described = (await s.call("environment.describe")).value.result;
    for (const cap of [
      "sessions",
      "sessions.orchestration",
      "sessions.appAccess",
      "sessions.events",
      "sessions.readOnly",
      "sessions.mcp",
      "sessions.orchestration.v2",
    ]) {
      expect(described.capabilities).toContain(cap);
    }
  });

  it("preserves (MonoCode Host restarted) across real server + closeHostServerResources + engine.close shutdown order", async () => {
    const directory = mkdtempSync(join(tmpdir(), "monocode-shutdown-order-"));
    const dbPath = join(directory, "host.db");
    const store1 = new HostStore(dbPath);
    const finishes1 = new Map<string, () => void>();
    const engine1 = new HostEngine(store1, {
      codex: {
        send: vi.fn(
          (input: SendTurnInput) =>
            new Promise<void>((resolve) => {
              finishes1.set(input.sessionId, resolve);
            }),
        ),
        stop: vi.fn(async (id: string) => {
          finishes1.get(id)?.();
          finishes1.delete(id);
        }),
        cancel: vi.fn(async (id: string) => {
          finishes1.get(id)?.();
          finishes1.delete(id);
        }),
        bind: () => {},
        approve: () => {},
        answer: () => {},
      },
    });
    const project = await engine1.openProject(directory);
    const relay1 = new AppRelay((id) => engine1.appAccess(id));
    await relay1.start();
    const server1 = createHostServer(engine1, ["codex"], undefined, {
      relay: relay1,
    });
    await new Promise<void>((resolve, reject) => {
      server1.once("error", reject);
      server1.listen(0, "127.0.0.1", resolve);
    });
    const device = store1.issueDevice("Desktop");
    const rpc = async (method: string, params: Record<string, unknown>) =>
      (
        await fetch(
          `http://127.0.0.1:${(server1.address() as AddressInfo).port}/rpc`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${device.token}` },
            body: JSON.stringify({
              version: 1,
              environmentId: store1.environmentId,
              method,
              params,
            }),
          },
        )
      ).json() as Promise<{ result?: any; error?: string }>;

    const leadId = (
      await rpc("commands.dispatch", {
        type: "create",
        commandId: "shut-lead",
        projectId: project.id,
        harness: "codex",
        model: "codex:test",
        runtimeMode: "supervised",
        orchestrator: true,
      })
    ).result.sessionId;
    await rpc("commands.dispatch", {
      type: "send",
      commandId: "shut-lead-go",
      sessionId: leadId,
      text: "Start worker",
    });
    await vi.waitFor(() => expect(finishes1.has(leadId)).toBe(true));

    const started = (await appClient(
      [
        "agents.start",
        "--json",
        JSON.stringify({ name: "worker", prompt: "Long task", workspace: "shared" }),
      ],
      relay1.environment(leadId),
    )) as { ok: true; result: { sessionId: string } };
    expect(started.ok).toBe(true);
    const childId = started.result.sessionId;
    await vi.waitFor(() => expect(finishes1.has(childId)).toBe(true));
    // Finish the lead's turn so only the child is actively running when host stops.
    finishes1.get(leadId)?.();
    finishes1.delete(leadId);
    await vi.waitFor(() => expect(store1.session(leadId).status).toBe("idle"));

    // Exact host/cli.ts graceful shutdown order!
    server1.close();
    server1.closeAllConnections();
    relay1.close();
    closeHostServerResources(server1);
    await engine1.close();
    store1.close();

    // Restart on same SQLite database and verify lead gets `(MonoCode Host restarted)`.
    const store2 = new HostStore(dbPath);
    const turns2: SendTurnInput[] = [];
    const engine2 = new HostEngine(store2, {
      codex: {
        send: vi.fn(async (input: SendTurnInput) => {
          turns2.push(input);
        }),
        stop: vi.fn(async () => {}),
        cancel: vi.fn(async () => {}),
        bind: () => {},
        approve: () => {},
        answer: () => {},
      },
    });
    const orch2 = new HostOrchestration({
      engine: engine2,
      providers: ["codex"],
      catalogs: async () => ({ models: {}, errors: {} }),
      appCli: () => "monocode-host",
      restartWakeDelayMs: 10,
    });
    cleanups.push(async () => {
      orch2.close();
      await engine2.close();
      store2.close();
      rmSync(directory, { recursive: true, force: true });
    });

    await vi.waitFor(() =>
      expect(turns2.some((t) => t.sessionId === leadId)).toBe(true),
    );
    const wake = turns2.find((t) => t.sessionId === leadId)!;
    expect(wake.text).toContain("worker was stopped (MonoCode Host restarted).");
  });

  it("stops child agents and evicts warm providers on sessions.delete and orchestration.closeAgent", async () => {
    const relay = new AppRelay();
    cleanups.push(async () => relay.close());
    await relay.start();
    const s = await setup(["codex"], relay);
    relay.authorize((id) => s.engine.appAccess(id));

    const leadId = (
      await s.call("commands.dispatch", {
        type: "create",
        commandId: "del-lead",
        projectId: s.project.id,
        harness: "codex",
        model: "codex:test",
        runtimeMode: "supervised",
        orchestrator: true,
      })
    ).value.result.sessionId;
    await s.call("commands.dispatch", {
      type: "send",
      commandId: "del-lead-send",
      sessionId: leadId,
      text: "Spawn two workers",
    });
    await vi.waitFor(() => expect(s.send).toHaveBeenCalledTimes(1));

    const w1 = (await appClient(
      [
        "agents.start",
        "--json",
        JSON.stringify({ name: "idlew", prompt: "Quick", workspace: "shared" }),
      ],
      relay.environment(leadId),
    )) as { ok: true; result: { sessionId: string } };
    const w2 = (await appClient(
      [
        "agents.start",
        "--json",
        JSON.stringify({ name: "runw", prompt: "Long", workspace: "shared" }),
      ],
      relay.environment(leadId),
    )) as { ok: true; result: { sessionId: string } };
    await vi.waitFor(() => expect(s.send).toHaveBeenCalledTimes(3));

    // Finish w1 cleanly so it parks in HostEngine's warm idle provider pool.
    s.finishOne(w1.result.sessionId);
    await vi.waitFor(() =>
      expect(s.store.session(w1.result.sessionId).status).toBe("idle"),
    );
    // Closing idlew evicts its warm idle provider via stop(w1)!
    s.stop.mockClear();
    const closeRes = await s.call("orchestration.closeAgent", {
      sessionId: leadId,
      name: "idlew",
    });
    expect(closeRes.status).toBe(200);
    expect(s.stop).toHaveBeenCalledWith(w1.result.sessionId);

    // Finish lead's turn (keeping runw actively running), then delete the lead!
    s.finishOne(leadId);
    await vi.waitFor(() => expect(s.store.session(leadId).status).toBe("idle"));
    s.cancel.mockClear();
    const delRes = await s.call("sessions.delete", {
      projectId: s.project.id,
      sessionId: leadId,
    });
    expect(delRes.status).toBe(200);
    expect(s.cancel).toHaveBeenCalledWith(w2.result.sessionId);
    s.finish();
  });

  it("tracks noteFollower per owning desktop device on running sessions.sync only", async () => {
    const relay = new AppRelay();
    cleanups.push(async () => relay.close());
    await relay.start();
    const s = await setup(["codex"], relay);
    relay.authorize((id) => s.engine.appAccess(id));

    const leadId = (
      await s.call("commands.dispatch", {
        type: "create",
        commandId: "nf-lead",
        projectId: s.project.id,
        harness: "codex",
        model: "codex:test",
        runtimeMode: "supervised",
        orchestrator: true,
      })
    ).value.result.sessionId;

    // Idle sync from device 1 must NOT record a follower.
    await s.call("sessions.sync", { sessionId: leadId }, s.first.token);
    expect(relay.hasActivePoller(leadId, s.first.id)).toBe(false);

    // Device 1 starts a running turn on the lead.
    await s.call(
      "commands.dispatch",
      {
        type: "send",
        commandId: "nf-send",
        sessionId: leadId,
        text: "Start and open",
      },
      s.first.token,
    );
    await vi.waitFor(() => expect(s.send).toHaveBeenCalledTimes(1));
    await appClient(
      [
        "agents.start",
        "--json",
        JSON.stringify({ name: "worker", prompt: "Go", workspace: "shared" }),
      ],
      relay.environment(leadId),
    );

    // Non-owning device 2 syncing while running must NOT register as owning follower.
    await s.call("sessions.sync", { sessionId: leadId }, s.second.token);
    expect(relay.hasActivePoller(leadId, s.first.id)).toBe(false);
    const notOpened = await appClient(
      ["agents.open", "--json", JSON.stringify({ name: "worker" })],
      relay.environment(leadId),
    );
    expect(notOpened).toMatchObject({
      ok: true,
      result: { name: "worker", opened: false },
    });

    // Owning device 1 syncing while running registers follower -> agents.open forwards!
    await s.call("sessions.sync", { sessionId: leadId }, s.first.token);
    expect(relay.hasActivePoller(leadId, s.first.id)).toBe(true);
    const opening = appClient(
      ["agents.open", "--json", JSON.stringify({ name: "worker" })],
      relay.environment(leadId),
    );
    let pendingReqs: any[] = [];
    await vi.waitFor(async () => {
      pendingReqs = (await s.call("app.pending", { sessionId: leadId }, s.first.token))
        .value.result.requests;
      expect(pendingReqs).toHaveLength(1);
    });
    expect(pendingReqs[0].action).toBe("agents.open");
    await s.call(
      "app.reply",
      {
        sessionId: leadId,
        id: pendingReqs[0].id,
        ok: true,
        result: { name: "worker", opened: true },
      },
      s.first.token,
    );
    await expect(opening).resolves.toMatchObject({
      ok: true,
      result: { name: "worker", opened: true },
    });
    s.finish();
  });

  it("streams authenticated GET /events SSE frames for session, app_pending, orchestration, and ping", async () => {
    const relay = new AppRelay();
    cleanups.push(async () => relay.close());
    await relay.start();
    const s = await setup(["codex"], relay);
    relay.authorize((id) => s.engine.appAccess(id));

    // Auth & route checks on /events.
    expect((await fetch(`${s.baseUrl}/events`)).status).toBe(401);
    expect(
      (
        await fetch(`${s.baseUrl}/events`, {
          headers: { Authorization: "Bearer invalid" },
        })
      ).status,
    ).toBe(401);
    const mobile = s.store.issueDevice("Phone", "mobile");
    expect(
      (
        await fetch(`${s.baseUrl}/events`, {
          headers: { Authorization: `Bearer ${mobile.token}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${s.baseUrl}/events`, {
          method: "POST",
          headers: { Authorization: `Bearer ${s.first.token}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${s.baseUrl}/events`, {
          headers: {
            Authorization: `Bearer ${s.first.token}`,
            Origin: "https://untrusted.example",
          },
        })
      ).status,
    ).toBe(403);

    // Open live SSE stream as authenticated desktop device 1.
    const received: Array<{ event: string; data: any }> = [];
    let rawBuffer = "";
    let sseHeaders: Record<string, string | string[] | undefined> = {};
    const sseReq = request(
      `${s.baseUrl}/events`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${s.first.token}` },
      },
      (res) => {
        sseHeaders = res.headers;
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          rawBuffer += chunk;
          let idx: number;
          while ((idx = rawBuffer.indexOf("\n\n")) !== -1) {
            const frame = rawBuffer.slice(0, idx);
            rawBuffer = rawBuffer.slice(idx + 2);
            if (!frame || frame.startsWith(":")) continue;
            let event = "message";
            let data = "";
            for (const line of frame.split("\n")) {
              if (line.startsWith("event:")) event = line.slice(6).trim();
              else if (line.startsWith("data:")) data += line.slice(5).trim();
            }
            if (data) received.push({ event, data: JSON.parse(data) });
          }
        });
      },
    );
    sseReq.end();
    cleanups.push(async () => {
      sseReq.destroy();
    });

    await vi.waitFor(() =>
      expect(sseHeaders["content-type"]).toBe("text/event-stream; charset=utf-8"),
    );
    expect(sseHeaders["cache-control"]).toBe("no-cache");
    expect(sseHeaders["x-accel-buffering"]).toBe("no");

    // 1. Session creation + running + approval -> `event: session`.
    const sessionId = (
      await s.call("commands.dispatch", {
        type: "create",
        commandId: "sse-lead",
        projectId: s.project.id,
        harness: "codex",
        model: "codex:test",
        runtimeMode: "supervised",
      })
    ).value.result.sessionId;
    await vi.waitFor(() =>
      expect(
        received.some(
          (e) =>
            e.event === "session" &&
            e.data.sessionId === sessionId &&
            e.data.projectId === s.project.id &&
            e.data.status === "idle" &&
            e.data.hasPendingApproval === false &&
            e.data.hasPendingQuestion === false &&
            typeof e.data.version === "number",
        ),
      ).toBe(true),
    );

    // 2. Orchestration change -> `event: orchestration`.
    await s.call("orchestration.enable", { sessionId, enabled: true });
    await vi.waitFor(() =>
      expect(
        received.some(
          (e) =>
            e.event === "orchestration" &&
            e.data.leadSessionId === sessionId &&
            e.data.projectId === s.project.id,
        ),
      ).toBe(true),
    );

    // 3. Running turn + pending approval + pending question + `event: app_pending`.
    await s.call("commands.dispatch", {
      type: "send",
      commandId: "sse-send",
      sessionId,
      text: "Check",
    });
    await vi.waitFor(() => expect(s.send).toHaveBeenCalledTimes(1));
    s.turn().onEvent({
      type: "approval.requested",
      requestId: 3,
      title: "Run cmd",
      callId: "c-sse",
    });
    await vi.waitFor(() =>
      expect(
        received.some(
          (e) =>
            e.event === "session" &&
            e.data.sessionId === sessionId &&
            e.data.status === "running" &&
            e.data.hasPendingApproval === true,
        ),
      ).toBe(true),
    );

    const pendingCall = appClient(
      ["desktop.ping", "--request-id", "sse-ping-1"],
      relay.environment(sessionId),
    );
    await vi.waitFor(() =>
      expect(
        received.some(
          (e) => e.event === "app_pending" && e.data.sessionId === sessionId,
        ),
      ).toBe(true),
    );
    const reqs = (await s.call("app.pending", { sessionId })).value.result.requests;
    await s.call("app.reply", {
      sessionId,
      id: reqs[0].id,
      ok: true,
      result: { ok: true },
    });
    await pendingCall;
    s.finish();

    // 4. Keepalive `: ping\n\n` verified on a short-ping server instance.
    const pingServer = createHostServer(s.engine, ["codex"], undefined, {
      ssePingMs: 30,
    });
    await new Promise<void>((resolve, reject) => {
      pingServer.once("error", reject);
      pingServer.listen(0, "127.0.0.1", resolve);
    });
    let pingChunks = "";
    const pingReq = request(
      `http://127.0.0.1:${(pingServer.address() as AddressInfo).port}/events`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${s.first.token}` },
      },
      (res) => {
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          pingChunks += chunk;
        });
      },
    );
    pingReq.end();
    cleanups.push(async () => {
      pingReq.destroy();
      closeHostServerResources(pingServer);
      pingServer.closeAllConnections();
      await new Promise<void>((resolve) => pingServer.close(() => resolve()));
    });
    await vi.waitFor(() => {
      expect(pingChunks).toContain(": connected\n\n");
      expect(pingChunks).toContain(": ping\n\n");
    });
  });

  it("wires appMcp with process.execPath and hostScriptPath even when appCli is monocode-host", async () => {
    const relay = new AppRelay();
    cleanups.push(async () => relay.close());
    await relay.start();

    const directory = mkdtempSync(join(tmpdir(), "monocode-host-mcp-"));
    const cwd = join(directory, "repo");
    mkdirSync(cwd, { recursive: true });
    const store = new HostStore(join(directory, "host.db"));
    const project = store.addProject(cwd, "repo");
    const turns: SendTurnInput[] = [];
    const engine = new HostEngine(store, {
      claude: {
        send: vi.fn(async (input: SendTurnInput) => {
          turns.push(input);
        }),
        stop: vi.fn(async () => {}),
        cancel: vi.fn(async () => {}),
        bind: () => {},
        approve: () => {},
        answer: () => {},
      },
    });
    const hostScriptPath = join(directory, "monocode-host.mjs");
    const server = createHostServer(engine, ["claude"], undefined, {
      appCli: "monocode-host",
      hostScriptPath,
      relay,
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    cleanups.push(async () => {
      closeHostServerResources(server);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await engine.close();
      store.close();
      rmSync(directory, { recursive: true, force: true });
    });

    const sessionId = engine.command({
      type: "create",
      commandId: "mcp-create",
      projectId: project.id,
      harness: "claude",
      model: "claude:sonnet-5",
      runtimeMode: "supervised",
    }).sessionId;
    engine.command({
      type: "send",
      commandId: "mcp-send",
      sessionId,
      text: "Inspect",
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0].appMcp).toMatchObject({
      name: "monocode_app",
      command: process.execPath,
      args: [hostScriptPath, "app-mcp", "thread"],
      env: expect.objectContaining({ MONOCODE_APP_SESSION: sessionId }),
    });
  });
});
