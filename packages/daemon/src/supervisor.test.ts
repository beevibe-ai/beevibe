import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_MAX_CONCURRENT, Supervisor } from "./supervisor.js";

const MAX_ENV = "BEEVIBE_DAEMON_MAX_CONCURRENT";

/**
 * `readMaxFromEnv` runs as the constructor's default argument, so each
 * `new Supervisor()` re-reads the env — no module reload needed to
 * exercise these branches.
 */
function withMaxEnv<T>(value: string | undefined, fn: () => T): T {
  const prior = process.env[MAX_ENV];
  if (value === undefined) delete process.env[MAX_ENV];
  else process.env[MAX_ENV] = value;
  try {
    return fn();
  } finally {
    if (prior === undefined) delete process.env[MAX_ENV];
    else process.env[MAX_ENV] = prior;
  }
}

describe("Supervisor", () => {
  it("respects maxConcurrent: hasCapacity flips to false at the cap", () => {
    const s = new Supervisor(2);
    expect(s.hasCapacity()).toBe(true);
    s.start("sess_1");
    s.start("sess_2");
    expect(s.hasCapacity()).toBe(false);
    expect(() => s.start("sess_3")).toThrow(/at capacity/);
  });

  it("finish() frees a slot", () => {
    const s = new Supervisor(1);
    s.start("sess_1");
    expect(s.hasCapacity()).toBe(false);
    s.finish("sess_1");
    expect(s.hasCapacity()).toBe(true);
    expect(s.inFlight()).toBe(0);
  });

  it("cancel(id) aborts the controller and returns true", () => {
    const s = new Supervisor(1);
    const ctrl = s.start("sess_1");
    let aborted = false;
    ctrl.signal.addEventListener("abort", () => {
      aborted = true;
    });
    expect(s.cancel("sess_1")).toBe(true);
    expect(aborted).toBe(true);
  });

  it("cancel(id) returns false for unknown sessions", () => {
    const s = new Supervisor(1);
    expect(s.cancel("sess_ghost")).toBe(false);
  });

  it("cancelAll() aborts every in-flight controller", () => {
    const s = new Supervisor(3);
    const ctrls = [s.start("a"), s.start("b"), s.start("c")];
    let abortCount = 0;
    for (const ctrl of ctrls) {
      ctrl.signal.addEventListener("abort", () => abortCount++);
    }
    s.cancelAll();
    expect(abortCount).toBe(3);
    expect(s.inFlight()).toBe(0);
  });
});

describe("Supervisor — cap from BEEVIBE_DAEMON_MAX_CONCURRENT", () => {
  afterEach(() => {
    delete process.env[MAX_ENV];
  });

  /** Start sessions until the supervisor refuses, and report how many fit. */
  function capacityOf(s: Supervisor): number {
    let n = 0;
    while (s.hasCapacity()) {
      s.start(`sess_${n}`);
      n += 1;
      if (n > DEFAULT_MAX_CONCURRENT + 5) break; // guard against a runaway cap
    }
    return n;
  }

  it("defaults to DEFAULT_MAX_CONCURRENT when the env var is unset", () => {
    const s = withMaxEnv(undefined, () => new Supervisor());
    expect(capacityOf(s)).toBe(DEFAULT_MAX_CONCURRENT);
  });

  it("honors a valid override", () => {
    const s = withMaxEnv("3", () => new Supervisor());
    expect(capacityOf(s)).toBe(3);
  });

  it("allows a cap of 1", () => {
    const s = withMaxEnv("1", () => new Supervisor());
    expect(capacityOf(s)).toBe(1);
  });

  // An operator typo must not silently serialize the daemon (cap 0 would
  // make hasCapacity() always false and nothing would ever spawn), nor
  // uncap it. Every bad value falls back to the documented default.
  it.each([
    ["an empty string", ""],
    ["a non-numeric value", "lots"],
    ["zero", "0"],
    ["a negative", "-4"],
    ["Infinity", "Infinity"],
  ])("falls back to the default on %s", (_label, raw) => {
    const s = withMaxEnv(raw, () => new Supervisor());
    expect(capacityOf(s)).toBe(DEFAULT_MAX_CONCURRENT);
  });

  it("takes the leading digits of a trailing-garbage value", () => {
    const s = withMaxEnv("2x", () => new Supervisor());
    expect(capacityOf(s)).toBe(2);
  });

  it("lets an explicit constructor argument win over the env var", () => {
    const s = withMaxEnv("9", () => new Supervisor(2));
    expect(capacityOf(s)).toBe(2);
  });
});
