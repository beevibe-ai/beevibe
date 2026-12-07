import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `main.ts` is the scheduler binary's entrypoint: no exports, `main()`
 * invoked at module scope through `runEntrypoint`. Each case resets the
 * module registry and re-imports it, so the entrypoint runs once against
 * mocked collaborators.
 *
 * What is worth pinning here is the part that is this binary's own rather
 * than shared with the api: that .env is loaded before the env is read,
 * the two optional env knobs are parsed with the right fallback, the
 * handles start in an order that cannot accept traffic before the worker
 * is up, and shutdown is registered under the "scheduler" tag.
 */

const h = vi.hoisted(() => ({
  loadEnv: vi.fn(),
  resolveRuntimeEnv: vi.fn(),
  readPositiveInt: vi.fn(),
  installShutdownHandlers: vi.fn(),
  runEntrypoint: vi.fn(),
  bootstrap: vi.fn(),
  /** Holds the promise `main()` returned, so a case can await its outcome. */
  run: { value: undefined as Promise<void> | undefined },
  cancelStart: vi.fn(),
  workerStart: vi.fn(),
  healthStart: vi.fn(),
  shutdown: vi.fn(),
}));

vi.mock("dotenv", () => ({ config: h.loadEnv }));

vi.mock("@beevibe/core", () => ({
  resolveRuntimeEnv: h.resolveRuntimeEnv,
  readPositiveInt: h.readPositiveInt,
  installShutdownHandlers: h.installShutdownHandlers,
  // Invoke main immediately so importing the module runs the entrypoint.
  // The promise is parked on `h.run` for the test to await; the real
  // helper's `.catch` is stood in for by the no-op below, which keeps a
  // deliberate rejection from surfacing as an unhandled one.
  runEntrypoint: (tag: string, main: () => Promise<void>) => {
    h.runEntrypoint(tag, main);
    const promise = main();
    h.run.value = promise;
    void promise.catch(() => undefined);
  },
}));

vi.mock("./bootstrap.js", () => ({ bootstrap: h.bootstrap }));

const RESOLVED_ENV = {
  databaseUrl: "postgresql://localhost:5433/beevibe",
  openaiApiKey: "sk-openai",
  anthropicApiKey: "sk-anthropic",
  mcpServerUrl: "https://api.beevibe.test/mcp",
};

let priorEnv: Record<string, string | undefined>;
const TOUCHED = ["POLL_INTERVAL_MS", "BEEVIBE_SCHEDULER_HEALTH_PORT"] as const;

/** Import the entrypoint fresh so `main()` runs once, then await its result. */
async function runMain(): Promise<void> {
  vi.resetModules();
  await import("./main.js");
  for (let i = 0; i < 12; i++) await Promise.resolve();
  await h.run.value;
}

beforeEach(() => {
  for (const entry of Object.values(h)) {
    if (typeof entry === "function") entry.mockReset();
  }
  h.run.value = undefined;

  priorEnv = {};
  for (const k of TOUCHED) {
    priorEnv[k] = process.env[k];
    delete process.env[k];
  }

  h.resolveRuntimeEnv.mockReturnValue(RESOLVED_ENV);
  // Mirror the real helper: 0 means "absent", which main turns into undefined.
  h.readPositiveInt.mockImplementation((raw: string | undefined, fallback: number) => {
    if (raw === undefined || raw === "") return fallback;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  });
  h.cancelStart.mockResolvedValue(undefined);
  h.workerStart.mockResolvedValue(undefined);
  h.healthStart.mockResolvedValue(undefined);
  h.bootstrap.mockResolvedValue({
    worker: { start: h.workerStart },
    cancelListener: { start: h.cancelStart },
    healthServer: { start: h.healthStart },
    shutdown: h.shutdown,
  });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const k of TOUCHED) {
    if (priorEnv[k] === undefined) delete process.env[k];
    else process.env[k] = priorEnv[k]!;
  }
});

describe("scheduler main", () => {
  it("runs under the 'scheduler' tag", async () => {
    await runMain();
    expect(h.runEntrypoint).toHaveBeenCalledWith("scheduler", expect.any(Function));
  });

  // In local dev the repo-root .env is the only source of DATABASE_URL, so
  // loading it after resolveRuntimeEnv would fail validation every time.
  it("loads .env before resolving the env", async () => {
    const order: string[] = [];
    h.loadEnv.mockImplementation(() => void order.push("dotenv"));
    h.resolveRuntimeEnv.mockImplementation(() => {
      order.push("resolve");
      return RESOLVED_ENV;
    });
    await runMain();
    expect(order).toEqual(["dotenv", "resolve"]);
  });

  it("validates the live process.env", async () => {
    await runMain();
    expect(h.resolveRuntimeEnv).toHaveBeenCalledWith(process.env);
  });

  it("spreads the resolved env into the bootstrap config", async () => {
    await runMain();
    expect(h.bootstrap).toHaveBeenCalledWith(expect.objectContaining(RESOLVED_ENV));
  });

  describe("optional env knobs", () => {
    // `|| undefined` on a 0 fallback is what lets bootstrap apply its own
    // defaults; passing 0 through would mean "poll constantly" / "random port".
    it("leaves both knobs undefined when unset", async () => {
      await runMain();
      const cfg = h.bootstrap.mock.calls[0]![0] as Record<string, unknown>;
      expect(cfg.pollIntervalMs).toBeUndefined();
      expect(cfg.healthPort).toBeUndefined();
    });

    it("forwards POLL_INTERVAL_MS when set", async () => {
      process.env.POLL_INTERVAL_MS = "5000";
      await runMain();
      const cfg = h.bootstrap.mock.calls[0]![0] as Record<string, unknown>;
      expect(cfg.pollIntervalMs).toBe(5000);
    });

    it("forwards BEEVIBE_SCHEDULER_HEALTH_PORT when set", async () => {
      process.env.BEEVIBE_SCHEDULER_HEALTH_PORT = "4500";
      await runMain();
      const cfg = h.bootstrap.mock.calls[0]![0] as Record<string, unknown>;
      expect(cfg.healthPort).toBe(4500);
    });

    it("treats an unparseable knob as unset", async () => {
      process.env.POLL_INTERVAL_MS = "soon";
      process.env.BEEVIBE_SCHEDULER_HEALTH_PORT = "0";
      await runMain();
      const cfg = h.bootstrap.mock.calls[0]![0] as Record<string, unknown>;
      expect(cfg.pollIntervalMs).toBeUndefined();
      expect(cfg.healthPort).toBeUndefined();
    });

    it("reads each knob through readPositiveInt with a 0 fallback", async () => {
      await runMain();
      expect(h.readPositiveInt).toHaveBeenCalledWith(undefined, 0);
      expect(h.readPositiveInt).toHaveBeenCalledTimes(2);
    });
  });

  describe("start order", () => {
    // The health endpoint reports on the worker and must not go green
    // before it is polling; the cancel listener comes up first so a cancel
    // issued during startup is not missed.
    it("starts cancel listener → worker → health server", async () => {
      const order: string[] = [];
      h.cancelStart.mockImplementation(async () => void order.push("cancel"));
      h.workerStart.mockImplementation(async () => void order.push("worker"));
      h.healthStart.mockImplementation(async () => void order.push("health"));
      await runMain();
      expect(order).toEqual(["cancel", "worker", "health"]);
    });

    it("announces readiness only after all three are up", async () => {
      const order: string[] = [];
      h.healthStart.mockImplementation(async () => void order.push("health"));
      vi.mocked(console.error).mockImplementation((...args: unknown[]) => {
        order.push(String(args[0]));
      });
      await runMain();
      expect(order).toEqual(["health", "[scheduler] ready"]);
    });

    it("registers shutdown handlers with the bootstrap's shutdown function", async () => {
      await runMain();
      expect(h.installShutdownHandlers).toHaveBeenCalledWith("scheduler", h.shutdown);
    });

    it("does not register shutdown handlers if a start step fails", async () => {
      h.workerStart.mockRejectedValue(new Error("worker failed to start"));
      await expect(runMain()).rejects.toThrow("worker failed to start");
      expect(h.installShutdownHandlers).not.toHaveBeenCalled();
    });

    it("propagates a bootstrap failure without starting anything", async () => {
      h.bootstrap.mockRejectedValue(new Error("missing required env vars"));
      await expect(runMain()).rejects.toThrow("missing required env vars");
      expect(h.cancelStart).not.toHaveBeenCalled();
      expect(h.workerStart).not.toHaveBeenCalled();
      expect(h.healthStart).not.toHaveBeenCalled();
    });
  });
});
