/**
 * Tests for the daemon's logger. Thin, but it is the only thing that
 * stamps daemon output with a timestamp — `/tmp/beevibe-daemon.log` is
 * the primary field-debugging surface, and an unstamped line there is
 * unusable for correlating with session rows.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { log, warn, error } from "./logger.js";

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("logger", () => {
  it.each([
    ["log", log, "log"] as const,
    ["warn", warn, "warn"] as const,
    ["error", error, "error"] as const,
  ])("%s writes to console.%s with an ISO timestamp first", (_name, fn, method) => {
    const spy = vi.spyOn(console, method).mockImplementation(() => undefined);

    fn("[daemon] hello", { id: 7 });

    expect(spy).toHaveBeenCalledTimes(1);
    const [stamp, ...rest] = spy.mock.calls[0]!;
    expect(stamp).toMatch(ISO);
    expect(rest).toEqual(["[daemon] hello", { id: 7 }]);
  });

  it("keeps the timestamp current rather than capturing it at import", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-02T03:04:05.678Z"));
      log("first");
      vi.setSystemTime(new Date("2026-01-02T03:04:06.678Z"));
      log("second");
    } finally {
      vi.useRealTimers();
    }

    expect(spy.mock.calls[0]![0]).toBe("2026-01-02T03:04:05.678Z");
    expect(spy.mock.calls[1]![0]).toBe("2026-01-02T03:04:06.678Z");
  });

  it("passes a bare call through with just the timestamp", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);

    log();

    expect(spy.mock.calls[0]).toHaveLength(1);
  });
});
