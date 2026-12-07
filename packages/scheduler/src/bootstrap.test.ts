import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `bootstrap` is the executor process's composition root. It builds no
 * logic of its own, so what is worth pinning is the wiring: that every
 * repository shares the single pool, that the two shared core stacks get
 * the config they need, that the worker / cancel-listener / health server
 * receive the handles and overrides they are supposed to, and that
 * `shutdown` drains in an order that cannot strand an in-flight task.
 *
 * Every collaborator is mocked — a real `createPool` would open sockets,
 * and `createMemoryStack` constructs provider SDK clients.
 */

interface Ctor {
  calls: unknown[][];
}

/**
 * Recorders and stop-spies live inside `vi.hoisted` because the `vi.mock`
 * factories below are hoisted above ordinary module-scope consts.
 */
const h = vi.hoisted(() => {
  /** Record a constructor's arguments and tag instances so wiring is checkable. */
  function recorder(tag: string): { cls: new (...args: unknown[]) => object; calls: unknown[][] } {
    const calls: unknown[][] = [];
    const cls = class {
      readonly __tag = tag;
      constructor(...args: unknown[]) {
        calls.push(args);
      }
    } as unknown as new (...args: unknown[]) => object;
    return { cls, calls };
  }

  /** A recorder whose instances also expose an async `stop()` spy. */
  function stoppable(tag: string, stop: ReturnType<typeof vi.fn>) {
    const calls: unknown[][] = [];
    const cls = class {
      readonly __tag = tag;
      stop = stop;
      constructor(...args: unknown[]) {
        calls.push(args);
      }
    } as unknown as new (...args: unknown[]) => object;
    return { cls, calls };
  }

  const healthStop = vi.fn();
  const cancelStop = vi.fn();
  const workerStop = vi.fn();

  return {
    createPool: vi.fn(),
    createWorkspaceStack: vi.fn(),
    createMemoryStack: vi.fn(),
    createTaskDispatcher: vi.fn(),
    buildPostDispatchHook: vi.fn(),
    healthStop,
    cancelStop,
    workerStop,
    poolEnd: vi.fn(),

    agentRepo: recorder("agentRepo"),
    taskRepo: recorder("taskRepo"),
    sessionRepo: recorder("sessionRepo"),
    sessionEventRepo: recorder("sessionEventRepo"),
    workProductRepo: recorder("workProductRepo"),
    coreMemoryRepo: recorder("coreMemoryRepo"),
    memoryFactRepo: recorder("memoryFactRepo"),
    taskService: recorder("taskService"),
    dispatchService: recorder("dispatchService"),

    worker: stoppable("worker", workerStop),
    cancelListener: stoppable("cancelListener", cancelStop),
    healthServer: stoppable("healthServer", healthStop),
  };
});

const POOL = { __tag: "pool", end: h.poolEnd };

vi.mock("@beevibe/core/adapters/postgres", () => ({
  createPool: h.createPool,
  PostgresAgentRepository: h.agentRepo.cls,
  PostgresTaskRepository: h.taskRepo.cls,
  PostgresSessionRepository: h.sessionRepo.cls,
  PostgresSessionEventRepository: h.sessionEventRepo.cls,
  PostgresWorkProductRepository: h.workProductRepo.cls,
  PostgresCoreMemoryRepository: h.coreMemoryRepo.cls,
  PostgresMemoryFactRepository: h.memoryFactRepo.cls,
}));

vi.mock("@beevibe/core/composition", () => ({
  createWorkspaceStack: h.createWorkspaceStack,
  createMemoryStack: h.createMemoryStack,
}));

vi.mock("@beevibe/core/services/task-service", () => ({ TaskService: h.taskService.cls }));
vi.mock("@beevibe/core/services/dispatch-service", () => ({
  DispatchService: h.dispatchService.cls,
}));
vi.mock("@beevibe/core/services/post-dispatch", () => ({
  buildPostDispatchHook: h.buildPostDispatchHook,
}));

vi.mock("./worker.js", () => ({ TaskExecutionWorker: h.worker.cls }));
vi.mock("./cancel-listener.js", () => ({ CancelListener: h.cancelListener.cls }));
vi.mock("./health-server.js", () => ({
  DEFAULT_HEALTH_PORT: 3001,
  ExecutorHealthServer: h.healthServer.cls,
}));
vi.mock("./dispatch.js", () => ({ createTaskDispatcher: h.createTaskDispatcher }));

import { bootstrap } from "./bootstrap.js";

const CFG = {
  databaseUrl: "postgresql://beevibe:beevibe@localhost:5433/beevibe",
  mcpServerUrl: "https://api.beevibe.test/mcp",
  openaiApiKey: "sk-openai",
  anthropicApiKey: "sk-anthropic",
};

const RUNTIME_REGISTRY = { __tag: "runtimeRegistry" };
const WORKSPACE_MANAGER = { __tag: "workspaceManager" };
const MAKE_MEMORY_AGENT = (): object => ({ __tag: "memoryAgent" });
const DISPATCH_TASK = (): Promise<void> => Promise.resolve();
const POST_DISPATCH_HOOK = (): Promise<void> => Promise.resolve();

/** First (only) constructor argument of a recorded collaborator. */
function firstArg<T = Record<string, unknown>>(r: Ctor): T {
  return r.calls[0]![0] as T;
}

const REPOS = [
  h.agentRepo,
  h.taskRepo,
  h.sessionRepo,
  h.sessionEventRepo,
  h.workProductRepo,
  h.coreMemoryRepo,
  h.memoryFactRepo,
];

const RECORDERS = [
  h.agentRepo,
  h.taskRepo,
  h.sessionRepo,
  h.sessionEventRepo,
  h.workProductRepo,
  h.coreMemoryRepo,
  h.memoryFactRepo,
  h.taskService,
  h.dispatchService,
  h.worker,
  h.cancelListener,
  h.healthServer,
];

const FNS = [
  h.createPool,
  h.createWorkspaceStack,
  h.createMemoryStack,
  h.createTaskDispatcher,
  h.buildPostDispatchHook,
  h.healthStop,
  h.cancelStop,
  h.workerStop,
  h.poolEnd,
];

beforeEach(() => {
  for (const r of RECORDERS) r.calls.length = 0;
  for (const fn of FNS) fn.mockReset();

  h.createPool.mockReturnValue(POOL);
  h.createWorkspaceStack.mockReturnValue({
    runtimeRegistry: RUNTIME_REGISTRY,
    workspaceManager: WORKSPACE_MANAGER,
  });
  h.createMemoryStack.mockReturnValue({ makeMemoryAgent: MAKE_MEMORY_AGENT });
  h.createTaskDispatcher.mockReturnValue(DISPATCH_TASK);
  h.buildPostDispatchHook.mockReturnValue(POST_DISPATCH_HOOK);
  h.healthStop.mockResolvedValue(undefined);
  h.cancelStop.mockResolvedValue(undefined);
  h.workerStop.mockResolvedValue(undefined);
  h.poolEnd.mockResolvedValue(undefined);
});

describe("bootstrap — pool and repositories", () => {
  it("opens one pool from the configured database url", async () => {
    await bootstrap(CFG);
    expect(h.createPool).toHaveBeenCalledTimes(1);
    expect(h.createPool).toHaveBeenCalledWith({ connectionString: CFG.databaseUrl });
  });

  // A repository built on a second pool would hold its own connections and
  // survive `shutdown`'s single `pool.end()`.
  it("constructs every repository against that same pool", async () => {
    await bootstrap(CFG);
    for (const r of REPOS) {
      expect(r.calls).toHaveLength(1);
      expect(r.calls[0]![0]).toBe(POOL);
    }
  });

  it("returns the pool so the caller can observe it", async () => {
    const result = await bootstrap(CFG);
    expect(result.pool).toBe(POOL);
  });
});

describe("bootstrap — shared core stacks", () => {
  it("hands the whole config to the workspace stack", async () => {
    await bootstrap(CFG);
    expect(h.createWorkspaceStack).toHaveBeenCalledWith(CFG);
  });

  it("gives the memory stack both provider keys and both memory repos", async () => {
    await bootstrap(CFG);
    const arg = h.createMemoryStack.mock.calls[0]![0] as Record<string, unknown>;
    expect(arg.openaiApiKey).toBe(CFG.openaiApiKey);
    expect(arg.anthropicApiKey).toBe(CFG.anthropicApiKey);
    expect((arg.coreMemoryRepo as { __tag: string }).__tag).toBe("coreMemoryRepo");
    expect((arg.memoryFactRepo as { __tag: string }).__tag).toBe("memoryFactRepo");
  });

  it("passes the workspace manager to the worker and the registry to the dispatcher", async () => {
    await bootstrap(CFG);
    expect(firstArg(h.worker).workspaceManager).toBe(WORKSPACE_MANAGER);
    const dispatcherArg = h.createTaskDispatcher.mock.calls[0]![0] as Record<string, unknown>;
    expect(dispatcherArg.runtimeRegistry).toBe(RUNTIME_REGISTRY);
    expect(dispatcherArg.makeMemoryAgent).toBe(MAKE_MEMORY_AGENT);
  });
});

describe("bootstrap — dispatcher and post-dispatch hook", () => {
  // Phase 4 routes retries through dispatchService rather than running
  // AgentSession inline, so the hook must receive that service.
  it("builds the post-dispatch hook with the task and dispatch services", async () => {
    await bootstrap(CFG);
    const arg = h.buildPostDispatchHook.mock.calls[0]![0] as Record<string, unknown>;
    expect((arg.taskService as { __tag: string }).__tag).toBe("taskService");
    expect((arg.dispatchService as { __tag: string }).__tag).toBe("dispatchService");
  });

  // The scheduler is not connected to the daemon hub, so retries rely on
  // daemon polling; wiring a hub callback here would be wrong.
  it("builds the dispatch service without an onSessionInserted hook", async () => {
    await bootstrap(CFG);
    expect(firstArg(h.dispatchService)).not.toHaveProperty("onSessionInserted");
  });

  it("gives the dispatcher the built hook as onSessionComplete", async () => {
    await bootstrap(CFG);
    const arg = h.createTaskDispatcher.mock.calls[0]![0] as Record<string, unknown>;
    expect(arg.onSessionComplete).toBe(POST_DISPATCH_HOOK);
  });

  it("passes the dispatcher to the worker", async () => {
    await bootstrap(CFG);
    expect(firstArg(h.worker).dispatchTask).toBe(DISPATCH_TASK);
  });
});

describe("bootstrap — overrides and defaults", () => {
  it("forwards an explicit poll interval", async () => {
    await bootstrap({ ...CFG, pollIntervalMs: 5_000 });
    expect(firstArg(h.worker).pollIntervalMs).toBe(5_000);
  });

  it("leaves the poll interval undefined so the worker's own default applies", async () => {
    await bootstrap(CFG);
    expect(firstArg(h.worker).pollIntervalMs).toBeUndefined();
  });

  it("defaults the health port to DEFAULT_HEALTH_PORT", async () => {
    await bootstrap(CFG);
    expect(h.healthServer.calls[0]![1]).toBe(3001);
  });

  it("forwards an explicit health port", async () => {
    await bootstrap({ ...CFG, healthPort: 4500 });
    expect(h.healthServer.calls[0]![1]).toBe(4500);
  });

  it("gives the health server the worker it reports on", async () => {
    const result = await bootstrap(CFG);
    expect(h.healthServer.calls[0]![0]).toBe(result.worker);
  });

  // The listener needs its own pg.Client for LISTEN/NOTIFY, so it takes a
  // connection string rather than the pool.
  it("gives the cancel listener the connection string and the worker", async () => {
    const result = await bootstrap(CFG);
    expect(firstArg(h.cancelListener)).toEqual({
      connectionString: CFG.databaseUrl,
      worker: result.worker,
    });
  });
});

describe("bootstrap — result and shutdown", () => {
  it("returns the worker, cancel listener, health server, pool and shutdown", async () => {
    const result = await bootstrap(CFG);
    expect(Object.keys(result).sort()).toEqual(
      ["cancelListener", "healthServer", "pool", "shutdown", "worker"].sort(),
    );
    expect(typeof result.shutdown).toBe("function");
  });

  it("does not start anything — main.ts owns start order", async () => {
    const result = await bootstrap(CFG);
    expect(result.worker).toBeDefined();
    expect(h.workerStop).not.toHaveBeenCalled();
    expect(h.poolEnd).not.toHaveBeenCalled();
  });

  // Order matters: stop accepting traffic and notifications, let the worker
  // drain, and only then end the pool the worker was still querying through.
  it("shuts down health → cancel listener → worker → pool, in that order", async () => {
    const order: string[] = [];
    h.healthStop.mockImplementation(async () => void order.push("health"));
    h.cancelStop.mockImplementation(async () => void order.push("cancel"));
    h.workerStop.mockImplementation(async () => void order.push("worker"));
    h.poolEnd.mockImplementation(async () => void order.push("pool"));

    const { shutdown } = await bootstrap(CFG);
    await shutdown();

    expect(order).toEqual(["health", "cancel", "worker", "pool"]);
  });

  it("propagates a shutdown failure rather than swallowing it", async () => {
    h.workerStop.mockRejectedValue(new Error("worker still draining"));
    const { shutdown } = await bootstrap(CFG);
    await expect(shutdown()).rejects.toThrow("worker still draining");
  });
});
