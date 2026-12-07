import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PollLoop } from "./poll-loop.js";

describe("PollLoop", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("ticks once immediately, then on every interval", async () => {
    const tick = vi.fn(async () => {});
    const loop = new PollLoop({ tick, intervalMs: 1_000, onError: () => {} });

    await loop.start();
    expect(tick).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(3_000);
    expect(tick).toHaveBeenCalledTimes(4);

    loop.stop();
  });

  it("is idempotent — a second start does not add a second timer", async () => {
    const tick = vi.fn(async () => {});
    const loop = new PollLoop({ tick, intervalMs: 1_000, onError: () => {} });

    await loop.start();
    await loop.start();
    tick.mockClear();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(tick).toHaveBeenCalledTimes(1);

    loop.stop();
  });

  it("stops ticking after stop()", async () => {
    const tick = vi.fn(async () => {});
    const loop = new PollLoop({ tick, intervalMs: 1_000, onError: () => {} });

    await loop.start();
    loop.stop();
    tick.mockClear();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(tick).not.toHaveBeenCalled();
  });

  it("can be restarted after stop()", async () => {
    const tick = vi.fn(async () => {});
    const loop = new PollLoop({ tick, intervalMs: 1_000, onError: () => {} });

    await loop.start();
    loop.stop();
    tick.mockClear();

    await loop.start();
    expect(tick).toHaveBeenCalledTimes(1);

    loop.stop();
  });

  it("rejects start() when the first tick throws, and installs no timer", async () => {
    // Both callers relied on this: a first tick that cannot run at all
    // surfaces at the call site rather than being swallowed into onError
    // and leaving a half-started loop behind.
    const tick = vi.fn(async () => {
      throw new Error("first tick failed");
    });
    const onError = vi.fn();
    const loop = new PollLoop({ tick, intervalMs: 1_000, onError });

    await expect(loop.start()).rejects.toThrow("first tick failed");
    expect(onError).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(tick).toHaveBeenCalledTimes(1);
  });

  it("routes a later failing tick to onError and keeps polling", async () => {
    let calls = 0;
    const tick = vi.fn(async () => {
      calls += 1;
      if (calls === 2) throw new Error("transient");
    });
    const onError = vi.fn();
    const loop = new PollLoop({ tick, intervalMs: 1_000, onError });

    await loop.start();
    await vi.advanceTimersByTimeAsync(3_000);

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    // A failed tick must not cancel the interval.
    expect(tick).toHaveBeenCalledTimes(4);

    loop.stop();
  });

  it("reports isRunning true inside the first tick", async () => {
    // The worker's poll() guards on isRunning, so the flag has to be set
    // before the first tick is awaited or the opening poll returns early.
    const seen: boolean[] = [];
    const loop: PollLoop = new PollLoop({
      tick: async () => {
        seen.push(loop.isRunning);
      },
      intervalMs: 1_000,
      onError: () => {},
    });

    expect(loop.isRunning).toBe(false);
    await loop.start();
    expect(seen).toEqual([true]);
    expect(loop.isRunning).toBe(true);

    loop.stop();
    expect(loop.isRunning).toBe(false);
  });
});
