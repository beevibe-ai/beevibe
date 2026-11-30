/**
 * Tests for `bootstrap()` — the api binary's composition root.
 *
 * The function itself is pure wiring, so the whole module graph it pulls
 * in (postgres adapters, core services, every route factory) is mocked.
 * What that leaves, and what these tests actually pin down, is the logic
 * that only exists *inside* bootstrap and is therefore reachable nowhere
 * else:
 *
 *   - the config defaults and the two conditional spreads (`socketTimeoutMs`,
 *     `corsAllowedOrigins`) that must stay absent rather than `undefined`;
 *   - `failMeshCalleeIfTerminal`, the mesh fast-fail predicate shared by the
 *     session-complete and orphan-reap paths;
 *   - `dispatchService`'s `onSessionInserted` / `isRuntimeOnline` hooks;
 *   - `sessionCache`'s `onEvict` fact-promotion path;
 *   - the runtime router's `onSessionComplete` — chat resolve, the
 *     `run_repo` → `review` flip and its error isolation, and the #129
 *     post-dispatch hook;
 *   - `forwardMeshFailFromSession`, the cross-process SSE fast-fail whose
 *     two guards exist to keep the 99% case off the DB;
 *   - the signup/signin env gate, mount ordering, and `shutdown` teardown.
 *
 * These are the regressions that wiring bugs produce and that no route
 * test can catch, because each hook is an anonymous closure handed to a
 * constructor.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Session } from "@beevibe/core";

/**
 * Shared recording registry. `vi.mock` factories are hoisted above the
 * module body, so everything they touch has to come from `vi.hoisted`.
 */
const reg = vi.hoisted(() => {
  interface Call {
    name: string;
    args: unknown[];
  }
  const calls: Call[] = [];
  /** Ordered list of `app.use` mounts, by the marker each factory returned. */
  const mounts: Array<{ path: string | undefined; router: unknown }> = [];

  const record = (name: string, ...args: unknown[]): void => {
    calls.push({ name, args });
  };
  /** First recorded config object for `name`. */
  const cfgOf = (name: string): Record<string, unknown> =>
    (calls.find((c) => c.name === name)?.args[0] ?? {}) as Record<string, unknown>;
  const countOf = (name: string): number => calls.filter((c) => c.name === name).length;

  return { calls, mounts, record, cfgOf, countOf };
});

/** A recording stand-in for a class whose instance methods we stub out. */
function fakeClass(name: string, methods: Record<string, unknown> = {}) {
  return class {
    constructor(...args: unknown[]) {
      reg.record(name, ...args);
      Object.assign(this, methods);
    }
  };
}

/** Marker object so mount assertions can identify each router. */
const routerMarker = (name: string) => ({ __router: name });

/** A recording route factory that returns a unique marker. */
function fakeFactory(name: string) {
  return (...args: unknown[]) => {
    reg.record(name, ...args);
    return routerMarker(name);
  };
}

// ---------------------------------------------------------------------------
// Postgres adapters — every repo is an inert recording stand-in.
// ---------------------------------------------------------------------------
const poolFake = vi.hoisted(() => ({
  end: vi.fn(async () => {}),
  __pool: true,
}));

vi.mock("@beevibe/core/adapters/postgres", () => {
  const repoNames = [
    "PostgresAgentRepository",
    "PostgresCoreMemoryRepository",
    "PostgresDaemonRepository",
    "PostgresEscalationRepository",
    "PostgresLearnedSkillRepository",
    "PostgresMemoryFactRepository",
    "PostgresNegotiationRepository",
    "PostgresNegotiationRoundRepository",
    "PostgresAgentProvisionEventRepository",
    "PostgresPersonRepository",
    "PostgresRepoRunRepository",
    "PostgresRoomRepository",
    "PostgresRuntimeRepository",
    "PostgresSessionEventRepository",
    "PostgresSessionRepository",
    "PostgresSessionSearchRepository",
    "PostgresSkillOutcomeRepository",
    "PostgresTaskRepository",
    "PostgresTaskWatchRepository",
    "PostgresWorkProductRepository",
  ];
  const mod: Record<string, unknown> = {
    createPool: (opts: unknown) => {
      reg.record("createPool", opts);
      return poolFake;
    },
  };
  for (const n of repoNames) {
    // The session repo needs a stubbable findById for the onEvict /
    // SSE-fast-fail paths; the rest only need to be constructible.
    mod[n] =
      n === "PostgresSessionRepository"
        ? class {
            findById = sessionRepoFake.findById;
            constructor(...args: unknown[]) {
              reg.record(n, ...args);
            }
          }
        : n === "PostgresTaskRepository"
          ? class {
              update = taskRepoFake.update;
              constructor(...args: unknown[]) {
                reg.record(n, ...args);
              }
            }
          : fakeClass(n);
  }
  return mod;
});

const sessionRepoFake = vi.hoisted(() => ({ findById: vi.fn(async (_id: string) => null as unknown) }));
const taskRepoFake = vi.hoisted(() => ({ update: vi.fn(async (..._a: unknown[]) => {}) }));

// ---------------------------------------------------------------------------
// Core composition + services.
// ---------------------------------------------------------------------------
const memoryAgentFake = vi.hoisted(() => ({ onTaskComplete: vi.fn(async (_sid: string) => {}) }));
const makeMemoryAgentFake = vi.hoisted(() => vi.fn((_agentId: string) => memoryAgentFake));

vi.mock("@beevibe/core/composition", () => ({
  createMemoryStack: (cfg: unknown) => {
    reg.record("createMemoryStack", cfg);
    return {
      embed: { __embed: true },
      coreMemory: { __coreMemory: true },
      factStore: { __factStore: true },
      makeMemoryAgent: makeMemoryAgentFake,
    };
  },
  createWorkspaceStack: (cfg: unknown) => {
    reg.record("createWorkspaceStack", cfg);
    return {
      runtimeRegistry: { __runtimeRegistry: true },
      workspaceManager: { __workspaceManager: true },
    };
  },
  resolveSkillsSourceDir: (dir: unknown) => {
    reg.record("resolveSkillsSourceDir", dir);
    return "/resolved/skills";
  },
}));

vi.mock("@beevibe/core/services/task-service", () => ({ TaskService: fakeClass("TaskService") }));
vi.mock("@beevibe/core/services/escalation-service", () => ({
  EscalationService: fakeClass("EscalationService"),
}));
vi.mock("@beevibe/core/services/negotiation-service", () => ({
  NegotiationService: fakeClass("NegotiationService"),
}));
vi.mock("@beevibe/core/services/dispatch-service", () => ({
  DispatchService: fakeClass("DispatchService"),
}));
vi.mock("@beevibe/core/services/watch-service", () => ({ WatchService: fakeClass("WatchService") }));
vi.mock("@beevibe/core/services/session-search", () => ({
  SessionSearchService: fakeClass("SessionSearchService"),
}));

const reaperFake = vi.hoisted(() => ({
  start: vi.fn(async () => {}),
  stop: vi.fn(async () => {}),
}));
vi.mock("@beevibe/core/services/orphan-reaper", () => ({
  DaemonOrphanReaper: fakeClass("DaemonOrphanReaper", reaperFake),
}));

const postDispatchHookFake = vi.hoisted(() => vi.fn(async (_s: unknown) => {}));
vi.mock("@beevibe/core/services/post-dispatch", () => ({
  buildPostDispatchHook: (cfg: unknown) => {
    reg.record("buildPostDispatchHook", cfg);
    return postDispatchHookFake;
  },
}));

// ---------------------------------------------------------------------------
// api-local collaborators.
// ---------------------------------------------------------------------------
const meshFake = vi.hoisted(() => ({
  failResolverForCalleeSession: vi.fn((_id: string, _reason: string) => {}),
  hasPendingCalleeSession: vi.fn((_id: string) => false),
}));
vi.mock("./mesh/server.js", () => ({ MeshServer: fakeClass("MeshServer", meshFake) }));

const appFake = vi.hoisted(() => ({
  use: vi.fn((...args: unknown[]) => {
    if (typeof args[0] === "string") {
      reg.mounts.push({ path: args[0], router: args[1] });
    } else {
      reg.mounts.push({ path: undefined, router: args[0] });
    }
  }),
}));
const serverFake = vi.hoisted(() => ({
  getAuthMiddleware: vi.fn(() => ({ __authMiddleware: true })),
  getApp: vi.fn(() => appFake),
  getHttpServer: vi.fn(() => ({ __httpServer: true })),
  stop: vi.fn(async () => {}),
}));
vi.mock("./server.js", () => ({ BeevibeApiServer: fakeClass("BeevibeApiServer", serverFake) }));

const sessionCacheFake = vi.hoisted(() => ({
  startIdleSweep: vi.fn(() => {}),
  stopIdleSweep: vi.fn(() => {}),
}));
vi.mock("./session-cache.js", () => ({ SessionCache: fakeClass("SessionCache", sessionCacheFake) }));

vi.mock("./routes/mcp.js", () => ({ createMcpRouter: fakeFactory("createMcpRouter") }));
vi.mock("./routes/task.js", () => ({ createTaskRouter: fakeFactory("createTaskRouter") }));
vi.mock("./routes/repo-runs.js", () => ({
  createRepoRunsRouter: fakeFactory("createRepoRunsRouter"),
}));
vi.mock("./routes/learned-skills.js", () => ({
  createLearnedSkillsRouter: fakeFactory("createLearnedSkillsRouter"),
}));
vi.mock("./routes/find-repo.js", () => ({
  createFindRepoRouter: fakeFactory("createFindRepoRouter"),
}));
vi.mock("./routes/capabilities.js", () => ({
  createCapabilitiesRouter: fakeFactory("createCapabilitiesRouter"),
}));
vi.mock("./routes/escalation.js", () => ({
  createEscalationRouter: fakeFactory("createEscalationRouter"),
}));
vi.mock("./routes/negotiation.js", () => ({
  createNegotiationRouter: fakeFactory("createNegotiationRouter"),
}));
vi.mock("./routes/view.js", () => ({ createViewRouter: fakeFactory("createViewRouter") }));
vi.mock("./routes/stream.js", () => ({ createStreamRouter: fakeFactory("createStreamRouter") }));
vi.mock("./routes/chat.js", () => ({ createChatRouter: fakeFactory("createChatRouter") }));
vi.mock("./routes/runtimes.js", () => ({
  createRuntimesRouter: fakeFactory("createRuntimesRouter"),
}));
vi.mock("./routes/signup.js", () => ({ createSignupRouter: fakeFactory("createSignupRouter") }));
vi.mock("./routes/signin.js", () => ({ createSigninRouter: fakeFactory("createSigninRouter") }));
vi.mock("./routes/me.js", () => ({ createMeRouter: fakeFactory("createMeRouter") }));
vi.mock("./routes/room.js", () => ({ createRoomRouter: fakeFactory("createRoomRouter") }));

vi.mock("./auth/middleware.js", () => ({
  createStreamAuthMiddleware: (cfg: unknown) => {
    reg.record("createStreamAuthMiddleware", cfg);
    return { __streamAuth: true };
  },
  streamTokenAdapter: { __streamTokenAdapter: true },
}));

const chatResolverFake = vi.hoisted(() => ({
  resolve: vi.fn((_id: string, _s: unknown) => {}),
}));
vi.mock("./runtime/chat-resolver.js", () => ({
  ChatResolver: fakeClass("ChatResolver", chatResolverFake),
}));

const hubFake = vi.hoisted(() => ({
  notify: vi.fn((_r: string, _s: string) => {}),
  isOnline: vi.fn((_r: string) => true),
}));
vi.mock("./runtime/hub.js", () => ({ DaemonHub: fakeClass("DaemonHub", hubFake) }));

vi.mock("./runtime/router.js", () => ({ createRuntimeRouter: fakeFactory("createRuntimeRouter") }));

const wsFake = vi.hoisted(() => ({
  attach: vi.fn((_s: unknown) => {}),
  stop: vi.fn(async () => {}),
}));
vi.mock("./runtime/ws-server.js", () => ({
  RuntimeWsServer: fakeClass("RuntimeWsServer", wsFake),
}));

vi.mock("./sse/manager.js", () => ({ SseManager: fakeClass("SseManager") }));

const sseListenerFake = vi.hoisted(() => ({
  start: vi.fn(() => {}),
  stop: vi.fn(async () => {}),
}));
vi.mock("./sse/listener.js", () => ({ SseListener: fakeClass("SseListener", sseListenerFake) }));
vi.mock("./sse/owner-lookup.js", () => ({ OwnerLookup: fakeClass("OwnerLookup") }));

// ---------------------------------------------------------------------------

import { bootstrap, type BootstrapConfig, type BootstrapResult } from "./bootstrap.js";

const BASE_CFG: BootstrapConfig = {
  databaseUrl: "postgresql://u:p@localhost:5433/db",
  openaiApiKey: "sk-openai",
  anthropicApiKey: "sk-anthropic",
  mcpServerUrl: "http://localhost:3000/mcp",
};

/** Minimal Session fixture — only the fields the hooks read. */
function session(over: Partial<Session> = {}): Session {
  return {
    id: "sess-1",
    agent_id: "agent-1",
    type: "task",
    status: "running",
    runtime_id: undefined,
    task_id: undefined,
    error: undefined,
    ...over,
  } as unknown as Session;
}

/** The config object a named collaborator was constructed with. */
const cfgOf = (name: string) => reg.cfgOf(name);

describe("bootstrap — api composition root", () => {
  let result: BootstrapResult | undefined;
  const envBefore = process.env.BEEVIBE_SIGNUP_ENABLED;

  beforeEach(() => {
    reg.calls.length = 0;
    reg.mounts.length = 0;
    vi.clearAllMocks();
    // clearAllMocks wipes return values set at hoist time.
    serverFake.getAuthMiddleware.mockReturnValue({ __authMiddleware: true });
    serverFake.getApp.mockReturnValue(appFake);
    serverFake.getHttpServer.mockReturnValue({ __httpServer: true });
    hubFake.isOnline.mockReturnValue(true);
    meshFake.hasPendingCalleeSession.mockReturnValue(false);
    makeMemoryAgentFake.mockReturnValue(memoryAgentFake);
    sessionRepoFake.findById.mockResolvedValue(null);
    result = undefined;
  });

  afterEach(() => {
    if (envBefore === undefined) delete process.env.BEEVIBE_SIGNUP_ENABLED;
    else process.env.BEEVIBE_SIGNUP_ENABLED = envBefore;
    vi.restoreAllMocks();
  });

  describe("config", () => {
    it("builds the pool from databaseUrl and returns it for teardown", async () => {
      result = await bootstrap(BASE_CFG);
      expect(cfgOf("createPool")).toEqual({ connectionString: BASE_CFG.databaseUrl });
      expect(result.pool).toBe(poolFake);
    });

    it("defaults the port to 3000", async () => {
      await bootstrap(BASE_CFG);
      expect(cfgOf("BeevibeApiServer").port).toBe(3000);
    });

    it("honours an explicit port", async () => {
      await bootstrap({ ...BASE_CFG, port: 8080 });
      expect(cfgOf("BeevibeApiServer").port).toBe(8080);
    });

    it("omits socketTimeoutMs entirely when unset, rather than passing undefined", async () => {
      await bootstrap(BASE_CFG);
      expect("socketTimeoutMs" in cfgOf("BeevibeApiServer")).toBe(false);
    });

    it("forwards socketTimeoutMs when set", async () => {
      await bootstrap({ ...BASE_CFG, socketTimeoutMs: 1234 });
      expect(cfgOf("BeevibeApiServer").socketTimeoutMs).toBe(1234);
    });

    it("omits corsAllowedOrigins entirely when unset", async () => {
      await bootstrap(BASE_CFG);
      expect("corsAllowedOrigins" in cfgOf("BeevibeApiServer")).toBe(false);
    });

    it("forwards corsAllowedOrigins when set", async () => {
      await bootstrap({ ...BASE_CFG, corsAllowedOrigins: ["https://app.example.com"] });
      expect(cfgOf("BeevibeApiServer").corsAllowedOrigins).toEqual([
        "https://app.example.com",
      ]);
    });

    it("passes both provider keys into the memory stack", async () => {
      await bootstrap(BASE_CFG);
      expect(cfgOf("createMemoryStack")).toMatchObject({
        openaiApiKey: "sk-openai",
        anthropicApiKey: "sk-anthropic",
      });
    });

    it("forwards the cache sizing knobs to SessionCache and starts the idle sweep", async () => {
      await bootstrap({
        ...BASE_CFG,
        sessionCacheMaxEntries: 42,
        sessionCacheIdleTimeoutMs: 99,
      });
      expect(cfgOf("SessionCache")).toMatchObject({ maxEntries: 42, idleTimeoutMs: 99 });
      expect(sessionCacheFake.startIdleSweep).toHaveBeenCalledOnce();
    });

    it("resolves the skills dir through resolveSkillsSourceDir and hands it to the runtime router", async () => {
      await bootstrap({ ...BASE_CFG, skillsSourceDir: "/custom/skills" });
      expect(reg.calls.some((c) => c.name === "resolveSkillsSourceDir" && c.args[0] === "/custom/skills")).toBe(true);
      expect(cfgOf("createRuntimeRouter").skillsSourceDir).toBe("/resolved/skills");
    });

    it("embeds the mcpServerUrl in the runtime router so spawned agents call back correctly", async () => {
      await bootstrap(BASE_CFG);
      expect(cfgOf("createRuntimeRouter").mcpServerUrl).toBe(BASE_CFG.mcpServerUrl);
    });
  });

  describe("dispatchService hooks", () => {
    it("notifies the hub when the inserted session is bound to a runtime", async () => {
      await bootstrap(BASE_CFG);
      const onInserted = cfgOf("DispatchService").onSessionInserted as (s: Session) => void;
      onInserted(session({ id: "s-9", runtime_id: "rt-1" }));
      expect(hubFake.notify).toHaveBeenCalledWith("rt-1", "s-9");
    });

    it("does not notify the hub for an unbound (server-fallback) session", async () => {
      await bootstrap(BASE_CFG);
      const onInserted = cfgOf("DispatchService").onSessionInserted as (s: Session) => void;
      onInserted(session({ runtime_id: undefined }));
      expect(hubFake.notify).not.toHaveBeenCalled();
    });

    it("resolves runtime reachability via hub.isOnline, not the narrower hasRuntime", async () => {
      await bootstrap(BASE_CFG);
      const isOnline = cfgOf("DispatchService").isRuntimeOnline as (id: string) => boolean;
      hubFake.isOnline.mockReturnValue(false);
      expect(isOnline("rt-7")).toBe(false);
      expect(hubFake.isOnline).toHaveBeenCalledWith("rt-7");
    });
  });

  describe("sessionCache.onEvict — fact promotion", () => {
    const evict = async () => {
      const onEvict = cfgOf("SessionCache").onEvict as (sid: string) => Promise<void>;
      await onEvict("sess-evicted");
    };

    it("promotes facts through the MemoryAgent of the session's own agent", async () => {
      await bootstrap(BASE_CFG);
      sessionRepoFake.findById.mockResolvedValue(session({ id: "sess-evicted", agent_id: "agent-77" }));
      await evict();
      expect(makeMemoryAgentFake).toHaveBeenCalledWith("agent-77");
      expect(memoryAgentFake.onTaskComplete).toHaveBeenCalledWith("sess-evicted");
    });

    it("is a no-op when the session row is gone", async () => {
      await bootstrap(BASE_CFG);
      sessionRepoFake.findById.mockResolvedValue(null);
      await evict();
      expect(makeMemoryAgentFake).not.toHaveBeenCalled();
      expect(memoryAgentFake.onTaskComplete).not.toHaveBeenCalled();
    });
  });

  describe("onSessionComplete", () => {
    const complete = async (s: Session) => {
      const hook = cfgOf("createRuntimeRouter").onSessionComplete as (s: Session) => Promise<void>;
      await hook(s);
    };

    it("resolves the awaiting POST /chat for a chat session", async () => {
      await bootstrap(BASE_CFG);
      const s = session({ id: "chat-1", type: "chat", status: "succeeded" });
      await complete(s);
      expect(chatResolverFake.resolve).toHaveBeenCalledWith("chat-1", s);
    });

    it("leaves the chat resolver alone for non-chat sessions", async () => {
      await bootstrap(BASE_CFG);
      await complete(session({ type: "task", status: "succeeded" }));
      expect(chatResolverFake.resolve).not.toHaveBeenCalled();
    });

    it("flips the container task to review when a run_repo session succeeds", async () => {
      await bootstrap(BASE_CFG);
      await complete(session({ type: "run_repo", status: "succeeded", task_id: "task-5" }));
      expect(taskRepoFake.update).toHaveBeenCalledWith("task-5", { status: "review" });
    });

    it("does not flip the task when the run_repo session failed", async () => {
      await bootstrap(BASE_CFG);
      await complete(session({ type: "run_repo", status: "failed", task_id: "task-5" }));
      expect(taskRepoFake.update).not.toHaveBeenCalled();
    });

    it("does not flip anything when a succeeded run_repo session has no container task", async () => {
      await bootstrap(BASE_CFG);
      await complete(session({ type: "run_repo", status: "succeeded", task_id: undefined }));
      expect(taskRepoFake.update).not.toHaveBeenCalled();
    });

    it("isolates a task-update failure and still runs the post-dispatch hook", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await bootstrap(BASE_CFG);
      taskRepoFake.update.mockRejectedValueOnce(new Error("deadlock"));
      await expect(
        complete(session({ type: "run_repo", status: "succeeded", task_id: "task-5" })),
      ).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(
        "[onSessionComplete] run_repo task→review failed:",
        "deadlock",
      );
      expect(postDispatchHookFake).toHaveBeenCalledOnce();
    });

    it("stringifies a non-Error thrown by the task update", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await bootstrap(BASE_CFG);
      taskRepoFake.update.mockRejectedValueOnce("plain string rejection");
      await complete(session({ type: "run_repo", status: "succeeded", task_id: "task-6" }));
      expect(warn).toHaveBeenCalledWith(
        "[onSessionComplete] run_repo task→review failed:",
        "plain string rejection",
      );
    });

    it("always runs the #129 retry-then-fail hook for the completed session", async () => {
      await bootstrap(BASE_CFG);
      const s = session({ type: "task", status: "failed" });
      await complete(s);
      expect(postDispatchHookFake).toHaveBeenCalledWith(s);
    });
  });

  describe("failMeshCalleeIfTerminal", () => {
    const complete = async (s: Session) => {
      const hook = cfgOf("createRuntimeRouter").onSessionComplete as (s: Session) => Promise<void>;
      await hook(s);
    };

    it.each(["mesh_ask", "mesh_negotiate"] as const)(
      "fast-fails a waiting caller when a %s callee fails",
      async (type) => {
        await bootstrap(BASE_CFG);
        await complete(session({ id: "callee-1", type, status: "failed", error: "boom" }));
        expect(meshFake.failResolverForCalleeSession).toHaveBeenCalledWith("callee-1", "boom");
      },
    );

    it("fast-fails on cancellation too", async () => {
      await bootstrap(BASE_CFG);
      await complete(session({ id: "callee-2", type: "mesh_ask", status: "cancelled", error: "stopped" }));
      expect(meshFake.failResolverForCalleeSession).toHaveBeenCalledWith("callee-2", "stopped");
    });

    it("falls back to the status when the row carries no error text", async () => {
      await bootstrap(BASE_CFG);
      await complete(session({ id: "callee-3", type: "mesh_ask", status: "failed", error: undefined }));
      expect(meshFake.failResolverForCalleeSession).toHaveBeenCalledWith("callee-3", "failed");
    });

    it("leaves the resolver alone on the success path", async () => {
      await bootstrap(BASE_CFG);
      await complete(session({ type: "mesh_ask", status: "succeeded" }));
      expect(meshFake.failResolverForCalleeSession).not.toHaveBeenCalled();
    });

    it("ignores a failed session that is not a mesh call", async () => {
      await bootstrap(BASE_CFG);
      await complete(session({ type: "chat", status: "failed" }));
      expect(meshFake.failResolverForCalleeSession).not.toHaveBeenCalled();
    });
  });

  describe("onSessionReaped — orphan reaper", () => {
    const reap = (s: Session) => {
      const hook = cfgOf("DaemonOrphanReaper").onSessionReaped as (s: Session) => void;
      hook(s);
    };

    it("starts the reaper", async () => {
      await bootstrap(BASE_CFG);
      expect(reaperFake.start).toHaveBeenCalledOnce();
    });

    it("unblocks an awaiting POST /chat when a chat session is reaped", async () => {
      await bootstrap(BASE_CFG);
      const s = session({ id: "chat-9", type: "chat", status: "failed" });
      reap(s);
      expect(chatResolverFake.resolve).toHaveBeenCalledWith("chat-9", s);
    });

    it("fast-fails a reaped mesh callee with the daemon_orphaned reason", async () => {
      await bootstrap(BASE_CFG);
      reap(session({ id: "callee-r", type: "mesh_negotiate", status: "failed", error: undefined }));
      expect(meshFake.failResolverForCalleeSession).toHaveBeenCalledWith(
        "callee-r",
        "daemon_orphaned",
      );
    });
  });

  describe("forwardMeshFailFromSession — cross-process mesh fast-fail", () => {
    const fire = (event: { event: string; id: string }) => {
      const onEvent = cfgOf("SseListener").onEvent as (e: { event: string; id: string }) => void;
      onEvent(event);
    };

    it("ignores events that are not session.updated without touching the DB", async () => {
      await bootstrap(BASE_CFG);
      fire({ event: "task.updated", id: "s-1" });
      expect(meshFake.hasPendingCalleeSession).not.toHaveBeenCalled();
      expect(sessionRepoFake.findById).not.toHaveBeenCalled();
    });

    it("short-circuits before the DB when no caller is waiting on that session", async () => {
      await bootstrap(BASE_CFG);
      meshFake.hasPendingCalleeSession.mockReturnValue(false);
      fire({ event: "session.updated", id: "s-2" });
      expect(meshFake.hasPendingCalleeSession).toHaveBeenCalledWith("s-2");
      expect(sessionRepoFake.findById).not.toHaveBeenCalled();
    });

    it("fast-fails the waiting caller when the looked-up callee is terminal", async () => {
      await bootstrap(BASE_CFG);
      meshFake.hasPendingCalleeSession.mockReturnValue(true);
      sessionRepoFake.findById.mockResolvedValue(
        session({ id: "s-3", type: "mesh_ask", status: "failed", error: "callee died" }),
      );
      fire({ event: "session.updated", id: "s-3" });
      await vi.waitFor(() =>
        expect(meshFake.failResolverForCalleeSession).toHaveBeenCalledWith("s-3", "callee died"),
      );
    });

    it("does nothing when the session row has vanished", async () => {
      await bootstrap(BASE_CFG);
      meshFake.hasPendingCalleeSession.mockReturnValue(true);
      sessionRepoFake.findById.mockResolvedValue(null);
      fire({ event: "session.updated", id: "s-4" });
      await vi.waitFor(() => expect(sessionRepoFake.findById).toHaveBeenCalledWith("s-4"));
      expect(meshFake.failResolverForCalleeSession).not.toHaveBeenCalled();
    });

    it("logs and swallows a lookup failure instead of raising an unhandled rejection", async () => {
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      await bootstrap(BASE_CFG);
      meshFake.hasPendingCalleeSession.mockReturnValue(true);
      sessionRepoFake.findById.mockRejectedValue(new Error("pool gone"));
      fire({ event: "session.updated", id: "s-5" });
      await vi.waitFor(() =>
        expect(err).toHaveBeenCalledWith("[sse] mesh-fail lookup failed:", "pool gone"),
      );
    });

    it("logs a non-Error lookup rejection as-is", async () => {
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      await bootstrap(BASE_CFG);
      meshFake.hasPendingCalleeSession.mockReturnValue(true);
      sessionRepoFake.findById.mockRejectedValue({ code: "57P01" });
      fire({ event: "session.updated", id: "s-6" });
      await vi.waitFor(() =>
        expect(err).toHaveBeenCalledWith("[sse] mesh-fail lookup failed:", { code: "57P01" }),
      );
    });

    it("starts the SSE listener against the same database url", async () => {
      await bootstrap(BASE_CFG);
      expect(cfgOf("SseListener").databaseUrl).toBe(BASE_CFG.databaseUrl);
      expect(sseListenerFake.start).toHaveBeenCalledOnce();
    });
  });

  describe("signup/signin gate", () => {
    it("enables both surfaces by default", async () => {
      delete process.env.BEEVIBE_SIGNUP_ENABLED;
      await bootstrap(BASE_CFG);
      expect(cfgOf("createSignupRouter").enabled).toBe(true);
      expect(cfgOf("createSigninRouter").enabled).toBe(true);
    });

    it("disables both when BEEVIBE_SIGNUP_ENABLED=0", async () => {
      process.env.BEEVIBE_SIGNUP_ENABLED = "0";
      await bootstrap(BASE_CFG);
      expect(cfgOf("createSignupRouter").enabled).toBe(false);
      expect(cfgOf("createSigninRouter").enabled).toBe(false);
    });

    it("treats any other value as enabled", async () => {
      process.env.BEEVIBE_SIGNUP_ENABLED = "1";
      await bootstrap(BASE_CFG);
      expect(cfgOf("createSignupRouter").enabled).toBe(true);
    });
  });

  describe("mount order", () => {
    const indexOf = (marker: string) =>
      reg.mounts.findIndex(
        (m) => (m.router as { __router?: string } | undefined)?.__router === marker,
      );

    it("mounts the unauthenticated signup/signin surfaces ahead of the root-mounted view router", async () => {
      await bootstrap(BASE_CFG);
      const view = indexOf("createViewRouter");
      expect(view).toBeGreaterThan(-1);
      expect(indexOf("createSignupRouter")).toBeLessThan(view);
      expect(indexOf("createSigninRouter")).toBeLessThan(view);
    });

    it("installs the ?token= SSE adapter ahead of the view router's header-only auth", async () => {
      await bootstrap(BASE_CFG);
      const adapterAt = reg.mounts.findIndex(
        (m) =>
          m.path === "/api/stream" &&
          (m.router as { __streamTokenAdapter?: boolean } | undefined)?.__streamTokenAdapter === true,
      );
      expect(adapterAt).toBeGreaterThan(-1);
      expect(adapterAt).toBeLessThan(indexOf("createViewRouter"));
    });

    it.each([
      ["/mcp", "createMcpRouter"],
      ["/task", "createTaskRouter"],
      ["/escalation", "createEscalationRouter"],
      ["/negotiation", "createNegotiationRouter"],
      ["/runtime", "createRuntimeRouter"],
      ["/chat", "createChatRouter"],
      ["/runtimes", "createRuntimesRouter"],
      ["/repo-runs", "createRepoRunsRouter"],
      ["/learned-skills", "createLearnedSkillsRouter"],
      ["/find-repo", "createFindRepoRouter"],
      ["/capabilities", "createCapabilitiesRouter"],
      ["/room", "createRoomRouter"],
      ["/api", "createStreamRouter"],
    ])("mounts %s", async (path, marker) => {
      await bootstrap(BASE_CFG);
      expect(
        reg.mounts.some(
          (m) =>
            m.path === path &&
            (m.router as { __router?: string } | undefined)?.__router === marker,
        ),
      ).toBe(true);
    });

    it("attaches the WS upgrade listener to the same http server as express", async () => {
      await bootstrap(BASE_CFG);
      expect(wsFake.attach).toHaveBeenCalledWith({ __httpServer: true });
    });

    it("gives every authenticated router the server's shared auth middleware", async () => {
      await bootstrap(BASE_CFG);
      for (const name of [
        "createMcpRouter",
        "createTaskRouter",
        "createViewRouter",
        "createRuntimeRouter",
        "createChatRouter",
        "createRoomRouter",
      ]) {
        expect(cfgOf(name).authMiddleware, name).toEqual({ __authMiddleware: true });
      }
    });

    it("gives the SSE stream route its own ?token=-aware middleware", async () => {
      await bootstrap(BASE_CFG);
      expect(cfgOf("createStreamRouter").authMiddleware).toEqual({ __streamAuth: true });
      expect(reg.countOf("createStreamAuthMiddleware")).toBe(1);
    });
  });

  describe("shutdown", () => {
    it("tears every long-lived resource down and ends the pool last", async () => {
      result = await bootstrap(BASE_CFG);
      const order: string[] = [];
      sessionCacheFake.stopIdleSweep.mockImplementation(() => void order.push("cache"));
      reaperFake.stop.mockImplementation(async () => void order.push("reaper"));
      sseListenerFake.stop.mockImplementation(async () => void order.push("sse"));
      wsFake.stop.mockImplementation(async () => void order.push("ws"));
      serverFake.stop.mockImplementation(async () => void order.push("server"));
      poolFake.end.mockImplementation(async () => void order.push("pool"));

      await result.shutdown();

      expect(order).toEqual(["cache", "reaper", "sse", "ws", "server", "pool"]);
    });

    it("returns the server and cache so the caller can drive them", async () => {
      result = await bootstrap(BASE_CFG);
      expect(result.server).toBeDefined();
      expect(result.sessionCache).toBeDefined();
      expect(typeof result.shutdown).toBe("function");
    });
  });
});
