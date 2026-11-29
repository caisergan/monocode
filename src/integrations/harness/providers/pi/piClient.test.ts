import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ writeChild: vi.fn() }));

vi.mock("../../core/child", () => ({ writeChild: mocks.writeChild }));

import { PiRpc } from "./piClient";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

afterEach(() => {
  mocks.writeChild.mockReset();
  vi.useRealTimers();
});

describe("PiRpc.request", () => {
  it("rejects when the transport write fails", async () => {
    mocks.writeChild.mockRejectedValue(new Error("write failed"));
    const rpc = new PiRpc("probe", vi.fn());

    await expect(rpc.request({ type: "get_commands" })).rejects.toThrow(
      "write failed",
    );
    rpc.close();
  });

  it("times out even when the transport write stalls", async () => {
    vi.useFakeTimers();
    const write = deferred<void>();
    mocks.writeChild.mockReturnValue(write.promise);
    const rpc = new PiRpc("probe", vi.fn());
    const request = rpc.request({ type: "get_commands" }, 100);
    const rejected = expect(request).rejects.toThrow(
      "Pi get_commands timed out",
    );

    await vi.advanceTimersByTimeAsync(100);
    await rejected;

    write.resolve();
    rpc.close();
  });

  it("waits without a timer when timeoutMs is 0", async () => {
    vi.useFakeTimers();
    mocks.writeChild.mockResolvedValue(undefined);
    const rpc = new PiRpc("omp", vi.fn(), "OMP");
    let settled = false;
    const request = rpc.request({ type: "prompt", id: "p1" }, 0).finally(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(31 * 60_000);
    expect(settled).toBe(false);

    rpc.pushLine(
      JSON.stringify({
        type: "response",
        id: "p1",
        command: "prompt",
        success: true,
        data: {},
      }),
    );
    await expect(request).resolves.toMatchObject({ id: "p1", success: true });
    expect(settled).toBe(true);
    rpc.close();
  });
});
