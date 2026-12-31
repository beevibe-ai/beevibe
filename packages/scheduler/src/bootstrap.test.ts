/**
 * Tests for the executor composition root.
 *
 * `bootstrap` is pure wiring: it opens no sockets and issues no queries,
 * so every collaborator is mocked and the test asserts what the real
 * thing can't be observed doing otherwise — that each repository gets
 * the one shared pool, that the two stacks are handed the config's
 * credentials, that the worker and health server receive their
 * overridable knobs, and that `shutdown` tears things down in an order
 * that can't strand an in-flight task.
 *
 * This is the kind of regression a unit test on any individual service
 * cannot catch: a collaborator dropped from the graph still compiles and
 * still passes its own tests, it just silently stops running.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const pool = { end: vi.fn(), __brand: "pool" };

const mocks = vi.hoisted(() => ({
  createPool: vi.fn(),
  repoCtors: new Map<string, ReturnType<typeof vi.fn>>(),
  createMemoryStack: vi.fn(),
  createWorkspaceStack: vi.fn(),
  TaskService: vi.fn(),
  DispatchService: vi.fn(),
  buildPostDispatchHook: vi.fn(),
  createTaskDispatcher: vi.fn(),
  TaskExecutionWorker: vi.fn(),
  CancelListener: vi.fn(),
  ExecutorHealthServer: vi.fn(),
}));

/**
 * Every Postgres repository the executor wires. Each is a spy
 * constructor so the test can assert it was handed the shared pool.
 */
const REPO_NAMES = [
  "PostgresAgentRepository",
  "PostgresTaskRepository",
  "PostgresSessionRepository",
  "PostgresSessionEventRepository",
  "PostgresWorkProductRepository",
  "PostgresCoreMemoryRepository",
  "PostgresMemoryFactRepository",
] as const;

vi.mock("@beevibe/core/adapters/postgres", () => {
  const mod: Record<string, unknown> = { createPool: mocks.createPool };
  for (const name of REPO_NAMES) {
    const ctor = vi.fn(function (this: Record<string, unknown>, p: unknown) {
      this.__repo = name;
      this.__pool = p;
    });
    mocks.repoCtors.set(name, ctor);
    mod[name] = ctor;
  }
  return mod;
});

vi.mock("@beevibe/core/composition", () => ({
  createMemoryStack: mocks.createMemoryStack,
  createWorkspaceStack: mocks.createWorkspaceStack,
}));
vi.mock("@beevibe/core/services/task-service", () => ({
  TaskService: mocks.TaskService,
}));
vi.mock("@beevibe/core/services/dispatch-service", () => ({
  DispatchService: mocks.DispatchService,
}));
vi.mock("@beevibe/core/services/post-dispatch", () => ({
  buildPostDispatchHook: mocks.buildPostDispatchHook,
}));
vi.mock("./dispatch.js", () => ({ createTaskDispatcher: mocks.createTaskDispatcher }));
vi.mock("./worker.js", () => ({ TaskExecutionWorker: mocks.TaskExecutionWorker }));
vi.mock("./cancel-listener.js", () => ({ CancelListener: mocks.CancelListener }));
// Keep the real DEFAULT_HEALTH_PORT so the default-port assertion can't
// drift from the constant the binary actually uses.
vi.mock("./health-server.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./health-server.js")>();
  return {
    DEFAULT_HEALTH_PORT: actual.DEFAULT_HEALTH_PORT,
    ExecutorHealthServer: mocks.ExecutorHealthServer,
  };
});

const { bootstrap } = await import("./bootstrap.js");
const { DEFAULT_HEALTH_PORT } = await import("./health-server.js");

const CFG = {
  databaseUrl: "postgresql://beevibe:beevibe@localhost:5433/beevibe_test",
  mcpServerUrl: "http://localhost:3000/mcp",
  openaiApiKey: "sk-openai-test",
  anthropicApiKey: "sk-ant-test",
};

/** Stand-ins the mocked factories hand back, so wiring can be traced. */
const memoryStack = { makeMemoryAgent: vi.fn() };
const workspaceStack = {
  runtimeRegistry: { __brand: "registry" },
  workspaceManager: { __brand: "workspaces" },
};
const dispatchTask = vi.fn();
const onSessionComplete = vi.fn();

let worker: { stop: ReturnType<typeof vi.fn> };
let cancelListener: { stop: ReturnType<typeof vi.fn> };
let healthServer: { stop: ReturnType<typeof vi.fn> };

beforeEach(() => {
  vi.clearAllMocks();
  worker = { stop: vi.fn() };
  cancelListener = { stop: vi.fn() };
  healthServer = { stop: vi.fn() };

  mocks.createPool.mockReturnValue(pool);
  mocks.createMemoryStack.mockReturnValue(memoryStack);
  mocks.createWorkspaceStack.mockReturnValue(workspaceStack);
  mocks.createTaskDispatcher.mockReturnValue(dispatchTask);
  mocks.buildPostDispatchHook.mockReturnValue(onSessionComplete);
  mocks.TaskExecutionWorker.mockImplementation(() => worker);
  mocks.CancelListener.mockImplementation(() => cancelListener);
  mocks.ExecutorHealthServer.mockImplementation(() => healthServer);
});

/** Last constructor argument a spy was called with. */
function argOf(ctor: { mock: { calls: unknown[][] } }, index = 0): Record<string, unknown> {
  return ctor.mock.calls.at(-1)![index] as Record<string, unknown>;
}

describe("bootstrap", () => {
  it("returns the worker, listener, health server and pool it assembled", async () => {
    const result = await bootstrap(CFG);

    expect(result.worker).toBe(worker);
    expect(result.cancelListener).toBe(cancelListener);
    expect(result.healthServer).toBe(healthServer);
    expect(result.pool).toBe(pool);
    expect(typeof result.shutdown).toBe("function");
  });

  it("opens one pool from the configured connection string", async () => {
    await bootstrap(CFG);

    expect(mocks.createPool).toHaveBeenCalledTimes(1);
    expect(mocks.createPool).toHaveBeenCalledWith({
      connectionString: CFG.databaseUrl,
    });
  });

  it("gives every repository that one pool", async () => {
    await bootstrap(CFG);

    for (const name of REPO_NAMES) {
      const ctor = mocks.repoCtors.get(name)!;
      expect(ctor, `${name} was never constructed`).toHaveBeenCalledTimes(1);
      expect(ctor.mock.calls[0][0], `${name} got a different pool`).toBe(pool);
    }
  });

  it("builds the memory stack from the memory repos and both provider keys", async () => {
    await bootstrap(CFG);

    const arg = argOf(mocks.createMemoryStack);
    expect(arg.openaiApiKey).toBe(CFG.openaiApiKey);
    expect(arg.anthropicApiKey).toBe(CFG.anthropicApiKey);
    expect(arg.coreMemoryRepo).toBe(
      mocks.repoCtors.get("PostgresCoreMemoryRepository")!.mock.instances[0],
    );
    expect(arg.memoryFactRepo).toBe(
      mocks.repoCtors.get("PostgresMemoryFactRepository")!.mock.instances[0],
    );
  });

  it("forwards the workspace knobs straight through to the workspace stack", async () => {
    await bootstrap({
      ...CFG,
      workspaceRoot: "/tmp/ws",
      skillsSourceDir: "/tmp/skills",
    });

    expect(mocks.createWorkspaceStack).toHaveBeenCalledWith(
      expect.objectContaining({
        mcpServerUrl: CFG.mcpServerUrl,
        workspaceRoot: "/tmp/ws",
        skillsSourceDir: "/tmp/skills",
      }),
    );
  });

  it("wires the dispatcher with the shared runtime registry and memory-agent factory", async () => {
    await bootstrap(CFG);

    const arg = argOf(mocks.createTaskDispatcher);
    expect(arg.runtimeRegistry).toBe(workspaceStack.runtimeRegistry);
    expect(arg.makeMemoryAgent).toBe(memoryStack.makeMemoryAgent);
    // The post-dispatch retry hook must reach the dispatcher, or a task
    // session that exits without update_progress is never retried (#129).
    expect(arg.onSessionComplete).toBe(onSessionComplete);
  });

  it("builds the post-dispatch hook over the same task service it hands the worker", async () => {
    await bootstrap(CFG);

    const hookArg = argOf(mocks.buildPostDispatchHook);
    expect(hookArg.taskService).toBe(mocks.TaskService.mock.instances[0]);
    expect(hookArg.dispatchService).toBe(mocks.DispatchService.mock.instances[0]);
  });

  it("gives the worker the workspace manager and the assembled dispatcher", async () => {
    await bootstrap(CFG);

    const arg = argOf(mocks.TaskExecutionWorker);
    expect(arg.workspaceManager).toBe(workspaceStack.workspaceManager);
    expect(arg.dispatchTask).toBe(dispatchTask);
    expect(arg.pollIntervalMs).toBeUndefined();
  });

  it("passes a configured poll interval to the worker", async () => {
    await bootstrap({ ...CFG, pollIntervalMs: 5_000 });

    expect(argOf(mocks.TaskExecutionWorker).pollIntervalMs).toBe(5_000);
  });

  it("points the cancel listener at the same database and worker", async () => {
    await bootstrap(CFG);

    expect(mocks.CancelListener).toHaveBeenCalledWith({
      connectionString: CFG.databaseUrl,
      worker,
    });
  });

  it("defaults the health port and honours an override", async () => {
    await bootstrap(CFG);
    expect(mocks.ExecutorHealthServer).toHaveBeenCalledWith(worker, DEFAULT_HEALTH_PORT);

    await bootstrap({ ...CFG, healthPort: 4100 });
    expect(mocks.ExecutorHealthServer).toHaveBeenLastCalledWith(worker, 4100);
  });

  it("shuts down outside-in: stop taking work, then drain, then close the pool", async () => {
    const order: string[] = [];
    healthServer.stop.mockImplementation(() => void order.push("health"));
    cancelListener.stop.mockImplementation(() => void order.push("cancel"));
    worker.stop.mockImplementation(() => void order.push("worker"));
    pool.end.mockImplementation(() => void order.push("pool"));

    const { shutdown } = await bootstrap(CFG);
    await shutdown();

    // The pool has to close last: `worker.stop()` drains the in-flight
    // task, and that drain still issues queries.
    expect(order).toEqual(["health", "cancel", "worker", "pool"]);
  });
});
