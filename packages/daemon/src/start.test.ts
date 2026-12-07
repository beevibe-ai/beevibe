import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `runStart` is the daemon's start-up composition root. It never
 * resolves — the last statement awaits a promise that is never settled,
 * which is what holds the process open — so these tests fire it without
 * awaiting and assert on the wiring it performed. `settle()` flushes
 * enough microtasks for the one real `await` (the skills sync) inside.
 *
 * Signal handlers are captured through a `process.on` spy rather than
 * actually registered: a leaked `unhandledRejection` listener would
 * swallow failures in later test files.
 */

const { claimerStart, claimerStop, syncSkillsCache, loadConfig } = vi.hoisted(() => ({
  claimerStart: vi.fn(),
  claimerStop: vi.fn(async () => undefined),
  syncSkillsCache: vi.fn(async () => "/cache/skills"),
  loadConfig: vi.fn(),
}));

const claimerArgs: unknown[] = [];
const workspaceArgs: unknown[] = [];
const apiClientArgs: unknown[] = [];

vi.mock("./config.js", () => ({
  loadConfig,
  getConfigRoot: (override?: string) => override ?? "/home/tester/.beevibe",
}));

vi.mock("./skills-cache.js", () => ({ syncSkillsCache }));

vi.mock("./api-client.js", () => ({
  ApiClient: class {
    constructor(opts: unknown) {
      apiClientArgs.push(opts);
    }
  },
}));

vi.mock("./claimer.js", () => ({
  Claimer: class {
    start = claimerStart;
    stop = claimerStop;
    constructor(opts: unknown) {
      claimerArgs.push(opts);
    }
  },
}));

vi.mock("./supervisor.js", () => ({
  Supervisor: class {
    marker = "supervisor";
  },
}));

vi.mock("@beevibe/core/adapters/local-workspace", () => ({
  LocalWorkspaceManager: class {
    constructor(opts: unknown) {
      workspaceArgs.push(opts);
    }
  },
}));

vi.mock("@beevibe/core/adapters/runtime-registry", () => ({
  createDefaultRuntimeRegistry: () => ({ marker: "registry" }),
}));

const logged: unknown[][] = [];
const warned: unknown[][] = [];
vi.mock("./logger.js", () => ({
  log: (...args: unknown[]) => void logged.push(args),
  warn: (...args: unknown[]) => void warned.push(args),
  error: () => undefined,
}));

import { runStart } from "./start.js";

const CFG = {
  api_url: "https://api.beevibe.test",
  external_id: "box-1",
  daemon_id: "dmn_abc",
  daemon_token: "bv_d_secret",
  runtimes: [
    { id: "rt_claude", cli: "claude" },
    { id: "rt_codex", cli: "codex" },
  ],
};

type Handler = (...args: unknown[]) => unknown;
let handlers: Map<string, Handler[]>;
let priorWorkspaceRoot: string | undefined;

/** Flush enough microtasks for the awaits inside runStart to settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

beforeEach(() => {
  handlers = new Map();
  logged.length = 0;
  warned.length = 0;
  claimerArgs.length = 0;
  workspaceArgs.length = 0;
  apiClientArgs.length = 0;
  claimerStart.mockClear();
  claimerStop.mockClear();
  syncSkillsCache.mockReset();
  syncSkillsCache.mockResolvedValue("/cache/skills");
  loadConfig.mockReset();
  loadConfig.mockReturnValue(CFG);

  priorWorkspaceRoot = process.env.WORKSPACE_ROOT;
  delete process.env.WORKSPACE_ROOT;

  vi.spyOn(process, "on").mockImplementation(((event: string, fn: Handler) => {
    const list = handlers.get(event) ?? [];
    list.push(fn);
    handlers.set(event, list);
    return process;
  }) as typeof process.on);
});

afterEach(() => {
  vi.restoreAllMocks();
  if (priorWorkspaceRoot === undefined) delete process.env.WORKSPACE_ROOT;
  else process.env.WORKSPACE_ROOT = priorWorkspaceRoot;
});

describe("runStart", () => {
  it("rejects with setup instructions when no config is on disk", async () => {
    loadConfig.mockReturnValue(undefined);
    await expect(runStart()).rejects.toThrow(/beevibe-daemon setup --api/);
    expect(claimerStart).not.toHaveBeenCalled();
  });

  it("passes the config's url and token to the ApiClient", async () => {
    void runStart();
    await settle();
    expect(apiClientArgs[0]).toEqual({
      apiUrl: CFG.api_url,
      daemonToken: CFG.daemon_token,
    });
  });

  it("starts the claimer with every runtime id from the config", async () => {
    void runStart();
    await settle();
    expect(claimerStart).toHaveBeenCalledTimes(1);
    expect(claimerArgs[0]).toMatchObject({ runtimeIds: ["rt_claude", "rt_codex"] });
  });

  it("logs the daemon id, api url and runtime count once started", async () => {
    void runStart();
    await settle();
    const line = logged.flat().join(" ");
    expect(line).toContain("dmn_abc");
    expect(line).toContain("https://api.beevibe.test");
    expect(line).toContain("2 runtime(s)");
  });

  it("derives the MCP server url from the configured api url", async () => {
    void runStart();
    await settle();
    expect(workspaceArgs[0]).toMatchObject({
      mcpServerUrl: "https://api.beevibe.test/mcp",
    });
  });

  it("forwards the synced skills directory to the workspace manager", async () => {
    void runStart();
    await settle();
    expect(workspaceArgs[0]).toMatchObject({ skillsSourceDir: "/cache/skills" });
  });

  it("passes the config root through to the skills sync", async () => {
    void runStart({ configRoot: "/tmp/alt-root" });
    await settle();
    expect(syncSkillsCache).toHaveBeenCalledWith(expect.anything(), "/tmp/alt-root");
  });

  // A skills-sync failure must not stop the daemon from claiming work —
  // agents just run without the bundle. "/dev/null" is the sentinel that
  // makes LocalWorkspaceManager's tier sync a no-op.
  it("warns and keeps starting when the skills sync fails", async () => {
    syncSkillsCache.mockRejectedValue(new Error("502 from /skills"));
    void runStart();
    await settle();
    expect(warned.flat().join(" ")).toContain("502 from /skills");
    expect(workspaceArgs[0]).toMatchObject({ skillsSourceDir: "/dev/null" });
    expect(claimerStart).toHaveBeenCalledTimes(1);
  });

  it("stringifies a non-Error skills-sync rejection in the warning", async () => {
    syncSkillsCache.mockRejectedValue("socket hang up");
    void runStart();
    await settle();
    expect(warned.flat().join(" ")).toContain("socket hang up");
  });

  it("defaults the workspace root to <configRoot>/workspaces", async () => {
    void runStart({ configRoot: "/tmp/alt-root" });
    await settle();
    expect(workspaceArgs[0]).toMatchObject({ workspaceRoot: "/tmp/alt-root/workspaces" });
  });

  it("lets WORKSPACE_ROOT override the config-root default", async () => {
    process.env.WORKSPACE_ROOT = "/mnt/ci-workspaces";
    void runStart({ configRoot: "/tmp/alt-root" });
    await settle();
    expect(workspaceArgs[0]).toMatchObject({ workspaceRoot: "/mnt/ci-workspaces" });
  });

  // A stray `WORKSPACE_ROOT=` line in .env arrives as "". Treating it as
  // set would point every workspace at the filesystem root.
  it("ignores an empty WORKSPACE_ROOT", async () => {
    process.env.WORKSPACE_ROOT = "";
    void runStart({ configRoot: "/tmp/alt-root" });
    await settle();
    expect(workspaceArgs[0]).toMatchObject({ workspaceRoot: "/tmp/alt-root/workspaces" });
  });

  it("shares one runtime registry between the workspace manager and the claimer", async () => {
    void runStart();
    await settle();
    const fromWorkspace = (workspaceArgs[0] as { runtimeRegistry: unknown }).runtimeRegistry;
    const fromClaimer = (claimerArgs[0] as { runtimeRegistry: unknown }).runtimeRegistry;
    expect(fromWorkspace).toBe(fromClaimer);
  });

  describe("shutdown", () => {
    it("drains the claimer and exits 0 on SIGTERM", async () => {
      const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
      void runStart();
      await settle();

      await handlers.get("SIGTERM")![0]!("SIGTERM");
      expect(claimerStop).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(0);
    });

    it("handles SIGINT the same way", async () => {
      const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
      void runStart();
      await settle();

      await handlers.get("SIGINT")![0]!("SIGINT");
      expect(claimerStop).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(0);
    });

    // Two signals in quick succession (Ctrl-C twice, or SIGTERM then
    // SIGINT from an impatient supervisor) must not drain twice.
    it("is idempotent across repeated signals", async () => {
      vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
      void runStart();
      await settle();

      await handlers.get("SIGINT")![0]!("SIGINT");
      await handlers.get("SIGTERM")![0]!("SIGTERM");
      expect(claimerStop).toHaveBeenCalledTimes(1);
    });
  });

  // Node 20+ defaults to --unhandled-rejections=throw. The claimer loop is
  // self-healing, so one missed catch should log, not kill the daemon.
  describe("unhandledRejection safety net", () => {
    it("logs an Error's message and keeps running", async () => {
      void runStart();
      await settle();
      handlers.get("unhandledRejection")![0]!(new Error("fetch failed"));
      expect(warned.flat().join(" ")).toContain("fetch failed");
    });

    it("stringifies a non-Error rejection reason", async () => {
      void runStart();
      await settle();
      handlers.get("unhandledRejection")![0]!("ECONNRESET");
      expect(warned.flat().join(" ")).toContain("ECONNRESET");
    });
  });
});
