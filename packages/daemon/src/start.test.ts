/**
 * Tests for `beevibe-daemon start`.
 *
 * `runStart` deliberately never resolves — it registers signal handlers
 * and then awaits a promise that is never settled, so the process stays
 * up. The tests therefore kick it off without awaiting, wait for the
 * claimer to come up, and then drive the signal handlers directly.
 *
 * Every collaborator is mocked: the point here is the orchestration
 * (config gate, skills-sync fallback, workspace-root precedence, claimer
 * wiring, signal handling), not the collaborators' own behaviour.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { join } from "node:path";

const mocks = vi.hoisted(() => ({
  loadConfig: vi.fn(),
  getConfigRoot: vi.fn(),
  ApiClient: vi.fn(),
  Claimer: vi.fn(),
  Supervisor: vi.fn(),
  syncSkillsCache: vi.fn(),
  LocalWorkspaceManager: vi.fn(),
  createDefaultRuntimeRegistry: vi.fn(),
  log: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("./config.js", () => ({
  loadConfig: mocks.loadConfig,
  getConfigRoot: mocks.getConfigRoot,
}));
vi.mock("./api-client.js", () => ({ ApiClient: mocks.ApiClient }));
vi.mock("./claimer.js", () => ({ Claimer: mocks.Claimer }));
vi.mock("./supervisor.js", () => ({ Supervisor: mocks.Supervisor }));
vi.mock("./skills-cache.js", () => ({ syncSkillsCache: mocks.syncSkillsCache }));
vi.mock("./logger.js", () => ({ log: mocks.log, warn: mocks.warn }));
vi.mock("@beevibe/core/adapters/local-workspace", () => ({
  LocalWorkspaceManager: mocks.LocalWorkspaceManager,
}));
vi.mock("@beevibe/core/adapters/runtime-registry", () => ({
  createDefaultRuntimeRegistry: mocks.createDefaultRuntimeRegistry,
}));

const { runStart } = await import("./start.js");

const CONFIG = {
  api_url: "http://localhost:3000",
  external_id: "host-1",
  daemon_id: "dmn_1",
  daemon_token: "bv_d_secret",
  runtimes: [
    { id: "rt_claude", cli: "claude" },
    { id: "rt_codex", cli: "codex" },
  ],
};

const CONFIG_ROOT = "/tmp/beevibe-test-root";

/**
 * `process.on` handlers, loosely typed: the test installs none itself,
 * it only snapshots and replays the ones `runStart` registers.
 */
type Handler = (...args: unknown[]) => void;

/** The three events `runStart` hooks. `process.listeners` wants a signal name. */
const SIGNALS = ["SIGINT", "SIGTERM", "unhandledRejection"] as const;
type HookedEvent = (typeof SIGNALS)[number];

function listenersOf(event: HookedEvent): Handler[] {
  return process.listeners(event as NodeJS.Signals) as unknown as Handler[];
}

function makeExitSpy() {
  return vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
}

let claimer: { start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> };
let exitSpy: ReturnType<typeof makeExitSpy>;
let priorWorkspaceRoot: string | undefined;
/** Snapshot of the listeners `runStart` will add to, so they can be undone. */
let priorListeners: Map<HookedEvent, Handler[]>;

beforeEach(() => {
  vi.clearAllMocks();
  priorWorkspaceRoot = process.env.WORKSPACE_ROOT;
  delete process.env.WORKSPACE_ROOT;

  priorListeners = new Map(SIGNALS.map((event) => [event, [...listenersOf(event)]]));

  claimer = { start: vi.fn(), stop: vi.fn().mockResolvedValue(undefined) };
  mocks.loadConfig.mockReturnValue(CONFIG);
  mocks.getConfigRoot.mockReturnValue(CONFIG_ROOT);
  mocks.syncSkillsCache.mockResolvedValue("/cache/skills");
  mocks.Claimer.mockImplementation(() => claimer);
  mocks.createDefaultRuntimeRegistry.mockReturnValue({ __brand: "registry" });
  exitSpy = makeExitSpy();
});

afterEach(() => {
  // `runStart` is still "running" (its hold-open promise never settles),
  // so strip the handlers it installed or they leak into later tests.
  for (const event of SIGNALS) {
    for (const listener of listenersOf(event)) {
      if (!priorListeners.get(event)!.includes(listener)) {
        process.removeListener(
          event as NodeJS.Signals,
          listener as (...args: unknown[]) => void,
        );
      }
    }
  }
  if (priorWorkspaceRoot === undefined) delete process.env.WORKSPACE_ROOT;
  else process.env.WORKSPACE_ROOT = priorWorkspaceRoot;
  vi.restoreAllMocks();
});

/**
 * Start the daemon and resolve once the claimer is polling. The returned
 * promise from `runStart` is intentionally never awaited.
 */
async function start(options: { configRoot?: string } = { configRoot: CONFIG_ROOT }) {
  void runStart(options).catch(() => undefined);
  await vi.waitFor(() => expect(claimer.start).toHaveBeenCalled());
}

/** The handler `runStart` installed for `event`, excluding pre-existing ones. */
function installedHandler(event: HookedEvent): Handler {
  const added = listenersOf(event).filter(
    (l) => !priorListeners.get(event)!.includes(l),
  );
  expect(added, `no ${event} handler installed`).toHaveLength(1);
  return added[0]!;
}

describe("runStart", () => {
  it("refuses to start without a daemon config and names the setup command", async () => {
    mocks.loadConfig.mockReturnValue(undefined);

    await expect(runStart({ configRoot: CONFIG_ROOT })).rejects.toThrow(
      /beevibe-daemon setup --api/,
    );
    expect(mocks.Claimer).not.toHaveBeenCalled();
  });

  it("builds the api client from the stored url and daemon token", async () => {
    await start();

    expect(mocks.ApiClient).toHaveBeenCalledWith({
      apiUrl: CONFIG.api_url,
      daemonToken: CONFIG.daemon_token,
    });
  });

  it("syncs the skills cache before any workspace is built", async () => {
    await start();

    expect(mocks.syncSkillsCache).toHaveBeenCalledWith(
      mocks.ApiClient.mock.instances[0]!,
      CONFIG_ROOT,
    );
    expect(mocks.LocalWorkspaceManager.mock.calls[0]![0]).toMatchObject({
      skillsSourceDir: "/cache/skills",
    });
    expect(mocks.syncSkillsCache.mock.invocationCallOrder[0]!).toBeLessThan(
      mocks.LocalWorkspaceManager.mock.invocationCallOrder[0]!,
    );
  });

  it("keeps starting when the skills sync fails, warning and skipping the sync dir", async () => {
    mocks.syncSkillsCache.mockRejectedValue(new Error("502 from /skills"));

    await start();

    expect(mocks.warn).toHaveBeenCalledWith(
      "[daemon] skills sync failed; continuing without skills:",
      "502 from /skills",
    );
    // `/dev/null` is the "nothing to sync" sentinel the workspace
    // manager tolerates — a missing value would make it sync from cwd.
    expect(mocks.LocalWorkspaceManager.mock.calls[0]![0]).toMatchObject({
      skillsSourceDir: "/dev/null",
    });
    expect(claimer.start).toHaveBeenCalled();
  });

  it("points the workspace manager at the api's /mcp endpoint", async () => {
    await start();

    expect(mocks.LocalWorkspaceManager.mock.calls[0]![0]).toMatchObject({
      mcpServerUrl: `${CONFIG.api_url}/mcp`,
      runtimeRegistry: mocks.createDefaultRuntimeRegistry.mock.results[0]!.value,
    });
  });

  it("defaults the workspace root under the config root so two daemons don't collide", async () => {
    await start();

    expect(mocks.LocalWorkspaceManager.mock.calls[0]![0]).toMatchObject({
      workspaceRoot: join(CONFIG_ROOT, "workspaces"),
    });
    expect(mocks.getConfigRoot).toHaveBeenCalledWith(CONFIG_ROOT);
  });

  it("lets WORKSPACE_ROOT win over the config-root default", async () => {
    process.env.WORKSPACE_ROOT = "/ci/workspaces";

    await start();

    expect(mocks.LocalWorkspaceManager.mock.calls[0]![0]).toMatchObject({
      workspaceRoot: "/ci/workspaces",
    });
  });

  it("treats an empty WORKSPACE_ROOT as unset", async () => {
    process.env.WORKSPACE_ROOT = "";

    await start();

    expect(mocks.LocalWorkspaceManager.mock.calls[0]![0]).toMatchObject({
      workspaceRoot: join(CONFIG_ROOT, "workspaces"),
    });
  });

  it("subscribes the claimer to every registered runtime id", async () => {
    await start();

    expect(mocks.Claimer.mock.calls[0]![0]).toMatchObject({
      api: mocks.ApiClient.mock.instances[0]!,
      supervisor: mocks.Supervisor.mock.instances[0]!,
      workspaceManager: mocks.LocalWorkspaceManager.mock.instances[0]!,
      runtimeIds: ["rt_claude", "rt_codex"],
    });
    expect(claimer.start).toHaveBeenCalledTimes(1);
  });

  it("logs the daemon id, api url and runtime count once up", async () => {
    await start();

    expect(mocks.log).toHaveBeenCalledWith(
      `[daemon] started (${CONFIG.daemon_id} → ${CONFIG.api_url}, 2 runtime(s))`,
    );
  });

  it.each(["SIGINT", "SIGTERM"] as const)(
    "stops the claimer and exits 0 on %s",
    async (signal) => {
      await start();

      await (installedHandler(signal) as () => Promise<void>)();
      await vi.waitFor(() => expect(claimer.stop).toHaveBeenCalled());

      expect(mocks.log).toHaveBeenCalledWith(`[daemon] received ${signal}; stopping`);
      expect(exitSpy).toHaveBeenCalledWith(0);
    },
  );

  it("ignores a second signal so a double Ctrl-C doesn't double-stop", async () => {
    await start();
    const onInt = installedHandler("SIGINT") as () => Promise<void>;

    await onInt();
    await vi.waitFor(() => expect(claimer.stop).toHaveBeenCalledTimes(1));
    await onInt();
    await onInt();

    expect(claimer.stop).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledTimes(1);
  });

  it("logs and survives an unhandled rejection instead of taking the daemon down", async () => {
    await start();

    const onRejection = installedHandler("unhandledRejection") as (r: unknown) => void;
    onRejection(new Error("fetch failed"));
    onRejection("a bare string");

    expect(mocks.warn).toHaveBeenCalledWith(
      "[daemon] unhandledRejection (continuing):",
      "fetch failed",
    );
    expect(mocks.warn).toHaveBeenCalledWith(
      "[daemon] unhandledRejection (continuing):",
      "a bare string",
    );
    expect(exitSpy).not.toHaveBeenCalled();
  });
});
