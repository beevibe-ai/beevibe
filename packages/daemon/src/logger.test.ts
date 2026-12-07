import { afterEach, describe, expect, it, vi } from "vitest";
import { error, log, warn } from "./logger.js";

// Every daemon log line is timestamp-prefixed so `tail -f
// /tmp/beevibe-daemon.log` is readable without a log viewer. These tests
// pin both halves of that contract: the ISO prefix, and that the caller's
// own arguments reach the console untouched (no join, no formatting), so
// console's own `%s`/object inspection still works at the call site.
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("daemon logger", () => {
  it("log() writes to console.log with an ISO timestamp first", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    log("[daemon] started");
    expect(spy).toHaveBeenCalledTimes(1);
    const [stamp, ...rest] = spy.mock.calls[0]!;
    expect(stamp).toMatch(ISO);
    expect(rest).toEqual(["[daemon] started"]);
  });

  it("warn() writes to console.warn, not console.log", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    warn("[daemon] skills sync failed");
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).not.toHaveBeenCalled();
    expect(warnSpy.mock.calls[0]![0]).toMatch(ISO);
  });

  it("error() writes to console.error, not console.log", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    error("boom");
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).not.toHaveBeenCalled();
    expect(errSpy.mock.calls[0]![0]).toMatch(ISO);
  });

  // start.ts calls `warn("[daemon] …:", err.message)` — two arguments.
  // Forwarding the rest spread verbatim is what keeps that readable.
  it("forwards every argument after the timestamp, in order", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const payload = { sessionId: "sess_1" };
    warn("[daemon] unhandledRejection (continuing):", "ECONNREFUSED", payload);
    expect(spy.mock.calls[0]!.slice(1)).toEqual([
      "[daemon] unhandledRejection (continuing):",
      "ECONNREFUSED",
      payload,
    ]);
  });

  it("emits only the timestamp when called with no arguments", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    log();
    expect(spy.mock.calls[0]).toHaveLength(1);
    expect(spy.mock.calls[0]![0]).toMatch(ISO);
  });

  it("stamps each call with the time of that call, not of module load", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      log("first");
      vi.setSystemTime(new Date("2026-01-01T00:00:05.000Z"));
      log("second");
    } finally {
      vi.useRealTimers();
    }
    expect(spy.mock.calls[0]![0]).toBe("2026-01-01T00:00:00.000Z");
    expect(spy.mock.calls[1]![0]).toBe("2026-01-01T00:00:05.000Z");
  });
});
