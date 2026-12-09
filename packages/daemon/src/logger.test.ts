/**
 * Daemon logger — the ISO-timestamp prefix on every line.
 *
 * Small surface, but it's the only timestamp source for
 * /tmp/beevibe-daemon.log, which is the primary debugging artifact when
 * a spawned agent session misbehaves. Two properties are worth pinning:
 * the prefix is a parseable ISO-8601 instant (grep/sort by time only
 * works if it is), and each function reaches its *own* console method,
 * so a daemon run piped with stderr separated still splits warnings and
 * errors from ordinary output.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { error, log, warn } from "./logger.js";

const FROZEN = "2026-05-04T12:34:56.789Z";

type Spies = {
  log: ReturnType<typeof vi.spyOn>;
  warn: ReturnType<typeof vi.spyOn>;
  error: ReturnType<typeof vi.spyOn>;
};
let spies: Spies;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(FROZEN));
  spies = {
    log: vi.spyOn(console, "log").mockImplementation(() => {}),
    warn: vi.spyOn(console, "warn").mockImplementation(() => {}),
    error: vi.spyOn(console, "error").mockImplementation(() => {}),
  };
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const cases = [
  ["log", log, () => spies.log, "log"],
  ["warn", warn, () => spies.warn, "warn"],
  ["error", error, () => spies.error, "error"],
] as const;

describe.each(cases)("%s", (name, fn, spyFor, channel) => {
  it(`writes to console.${channel} with the timestamp first`, () => {
    fn("spawned session", "ses_1");
    const spy = spyFor();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(FROZEN, "spawned session", "ses_1");
  });

  it("does not write to the other two channels", () => {
    // Keeps stdout/stderr separation intact for piped daemon runs.
    fn("x");
    for (const [other, spy] of Object.entries(spies)) {
      if (other === channel) continue;
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it("prefixes the timestamp even with no arguments", () => {
    fn();
    expect(spyFor()).toHaveBeenCalledWith(FROZEN);
  });

  it("passes non-string arguments through unformatted", () => {
    // console does its own inspection; pre-stringifying here would lose
    // object structure in the log.
    const payload = { sessionId: "ses_1", pid: 4242 };
    fn("exit", payload, 0, null, undefined);
    expect(spyFor()).toHaveBeenCalledWith(
      FROZEN,
      "exit",
      payload,
      0,
      null,
      undefined,
    );
    // Same reference, not a copy.
    expect(vi.mocked(spyFor()).mock.calls[0]![2]).toBe(payload);
  });

  it(`emits a parseable ISO-8601 instant (${name})`, () => {
    fn("x");
    const stamp = vi.mocked(spyFor()).mock.calls[0]![0] as string;
    expect(stamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(new Date(stamp).toISOString()).toBe(stamp);
  });
});

describe("timestamp freshness", () => {
  it("re-reads the clock per call rather than caching at import", () => {
    // A module-level `const now` would make every line in a long daemon
    // run share the process start time.
    log("first");
    vi.advanceTimersByTime(5_000);
    log("second");
    const calls = vi.mocked(spies.log).mock.calls;
    expect(calls[0]![0]).toBe(FROZEN);
    expect(calls[1]![0]).toBe("2026-05-04T12:35:01.789Z");
  });
});
