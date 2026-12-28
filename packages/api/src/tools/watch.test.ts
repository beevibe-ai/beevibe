/**
 * watch_tasks + unwatch — unit tests with vitest fakes (no DB).
 *
 * Both tools are thin adapters over `WatchService`: the service owns the
 * auth check, the insert, the already-terminal race and the unwatch
 * state machine. What lives *here* — and so what these tests pin — is
 * the adapter layer:
 *
 *   - input coercion (non-string ids filtered, mode defaulted, blank
 *     reason dropped rather than forwarded as "")
 *   - the `sessionId`-missing guard, which is the one check the service
 *     cannot make for itself
 *   - the mapping from each WatchService error class onto a stable
 *     `error` code the calling agent branches on
 */
import { describe, expect, it, vi } from "vitest";
import {
  WatchAuthError,
  WatchNotFoundError,
  WatchValidationError,
  type WatchService,
} from "@beevibe/core/services/watch-service";
import { buildWatchTools, type WatchToolContext } from "./watch.js";
import type { AgentTool, AgentToolResult } from "./types.js";

const AGENT = "agent_a";
const SESSION = "sess_abcdefghijkl";

function makeService(overrides: Partial<WatchService> = {}): WatchService {
  return {
    watchTasks: vi.fn(async () => ({ watchId: "tw_1", firedImmediately: false })),
    unwatch: vi.fn(async () => undefined),
    ...overrides,
  } as unknown as WatchService;
}

function setup(
  overrides: Partial<WatchService> = {},
  ctx: WatchToolContext = { agentId: AGENT, sessionId: SESSION },
) {
  const watchService = makeService(overrides);
  const tools = buildWatchTools(ctx, { watchService });
  return { tools, watchService };
}

function call(
  tools: AgentTool[],
  name: string,
  input: Record<string, unknown> = {},
): Promise<AgentToolResult> {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`tool ${name} missing from set`);
  return t.handler(input);
}

describe("buildWatchTools", () => {
  it("exposes exactly watch_tasks and unwatch", () => {
    const { tools } = setup();
    expect(tools.map((t) => t.name)).toEqual(["watch_tasks", "unwatch"]);
  });

  it("advertises both fire modes in the watch_tasks schema", () => {
    const { tools } = setup();
    const schema = tools[0]!.schema as {
      properties: { mode: { enum: string[] } };
      required: string[];
    };
    expect(schema.properties.mode.enum).toEqual(["all", "any"]);
    expect(schema.required).toEqual(["task_ids"]);
  });
});

describe("watch_tasks", () => {
  it("registers a watch and returns the id plus the fired flag", async () => {
    const { tools, watchService } = setup();

    const res = await call(tools, "watch_tasks", {
      task_ids: ["task_1", "task_2"],
      mode: "any",
      reason: "need the first result",
    });

    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual({ watch_id: "tw_1", fired_immediately: false });
    expect(watchService.watchTasks).toHaveBeenCalledWith({
      callerAgentId: AGENT,
      callerSessionId: SESSION,
      taskIds: ["task_1", "task_2"],
      mode: "any",
      reason: "need the first result",
    });
  });

  it("surfaces fired_immediately when the condition was already met", async () => {
    const { tools } = setup({
      watchTasks: vi.fn(async () => ({ watchId: "tw_2", firedImmediately: true })),
    });

    const res = await call(tools, "watch_tasks", { task_ids: ["task_1"] });
    expect(res.content).toEqual({ watch_id: "tw_2", fired_immediately: true });
  });

  it("defaults the mode to 'all'", async () => {
    const { tools, watchService } = setup();
    await call(tools, "watch_tasks", { task_ids: ["task_1"] });
    expect(watchService.watchTasks).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "all" }),
    );
  });

  it("falls back to 'all' for an unrecognized mode rather than erroring", async () => {
    const { tools, watchService } = setup();
    await call(tools, "watch_tasks", { task_ids: ["task_1"], mode: "eventually" });
    expect(watchService.watchTasks).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "all" }),
    );
  });

  it("accepts 'any' as given", async () => {
    const { tools, watchService } = setup();
    await call(tools, "watch_tasks", { task_ids: ["task_1"], mode: "any" });
    expect(watchService.watchTasks).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "any" }),
    );
  });

  it("filters non-string entries out of task_ids", async () => {
    const { tools, watchService } = setup();

    await call(tools, "watch_tasks", { task_ids: ["task_1", 7, null, "task_2", {}] });

    expect(watchService.watchTasks).toHaveBeenCalledWith(
      expect.objectContaining({ taskIds: ["task_1", "task_2"] }),
    );
  });

  it("rejects an empty task_ids array", async () => {
    const { tools, watchService } = setup();
    const res = await call(tools, "watch_tasks", { task_ids: [] });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "watch_validation" });
    expect(watchService.watchTasks).not.toHaveBeenCalled();
  });

  it("rejects a task_ids that is not an array", async () => {
    const { tools, watchService } = setup();
    const res = await call(tools, "watch_tasks", { task_ids: "task_1" });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "watch_validation" });
    expect(watchService.watchTasks).not.toHaveBeenCalled();
  });

  it("rejects a task_ids array holding no strings at all", async () => {
    const { tools, watchService } = setup();
    const res = await call(tools, "watch_tasks", { task_ids: [1, 2, 3] });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "watch_validation" });
    expect(watchService.watchTasks).not.toHaveBeenCalled();
  });

  it("trims the reason and drops a blank one", async () => {
    const { tools, watchService } = setup();

    await call(tools, "watch_tasks", { task_ids: ["task_1"], reason: "  keep me  " });
    expect(watchService.watchTasks).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "keep me" }),
    );

    await call(tools, "watch_tasks", { task_ids: ["task_1"], reason: "   " });
    expect(watchService.watchTasks).toHaveBeenLastCalledWith(
      expect.objectContaining({ reason: undefined }),
    );
  });

  it("drops a non-string reason", async () => {
    const { tools, watchService } = setup();
    await call(tools, "watch_tasks", { task_ids: ["task_1"], reason: 42 });
    expect(watchService.watchTasks).toHaveBeenCalledWith(
      expect.objectContaining({ reason: undefined }),
    );
  });

  it("refuses to register a watch outside a session context", async () => {
    const { tools, watchService } = setup({}, { agentId: AGENT });

    const res = await call(tools, "watch_tasks", { task_ids: ["task_1"] });

    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "watch_validation" });
    expect((res.content as { message: string }).message).toContain("session context");
    // Without a waiter id the service has nothing to wake, so we never call it.
    expect(watchService.watchTasks).not.toHaveBeenCalled();
  });
});

describe("unwatch", () => {
  it("cancels the named watch for the calling agent", async () => {
    const { tools, watchService } = setup();

    const res = await call(tools, "unwatch", { watch_id: "tw_1" });

    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual({ ok: true });
    expect(watchService.unwatch).toHaveBeenCalledWith({
      callerAgentId: AGENT,
      watchId: "tw_1",
    });
  });

  it("rejects a missing watch_id", async () => {
    const { tools, watchService } = setup();
    const res = await call(tools, "unwatch", {});
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "watch_validation" });
    expect(watchService.unwatch).not.toHaveBeenCalled();
  });

  it("rejects a blank or non-string watch_id", async () => {
    const { tools, watchService } = setup();
    for (const watch_id of ["", 7, null, {}]) {
      const res = await call(tools, "unwatch", { watch_id });
      expect(res.isError).toBe(true);
      expect(res.content).toMatchObject({ error: "watch_validation" });
    }
    expect(watchService.unwatch).not.toHaveBeenCalled();
  });

  it("works without a session context — unwatch only needs the agent", async () => {
    const { tools, watchService } = setup({}, { agentId: AGENT });
    const res = await call(tools, "unwatch", { watch_id: "tw_1" });
    expect(res.content).toEqual({ ok: true });
    expect(watchService.unwatch).toHaveBeenCalledOnce();
  });
});

describe("WatchService errors map to stable agent-facing codes", () => {
  const cases: Array<{ name: string; thrown: unknown; code: string }> = [
    {
      name: "auth failure",
      thrown: new WatchAuthError("task task_1 is not in your chain"),
      code: "watch_auth",
    },
    {
      name: "validation failure",
      thrown: new WatchValidationError("task_ids must be non-empty"),
      code: "watch_validation",
    },
    {
      name: "missing watch",
      thrown: new WatchNotFoundError("tw_404"),
      code: "watch_not_found",
    },
    {
      name: "an unexpected Error",
      thrown: new Error("connection reset"),
      code: "watch_error",
    },
    {
      name: "a non-Error throw",
      thrown: "something odd",
      code: "watch_error",
    },
  ];

  for (const { name, thrown, code } of cases) {
    it(`watch_tasks maps ${name} to ${code}`, async () => {
      const { tools } = setup({
        watchTasks: vi.fn(async () => {
          throw thrown;
        }),
      });

      const res = await call(tools, "watch_tasks", { task_ids: ["task_1"] });
      expect(res.isError).toBe(true);
      expect(res.content).toMatchObject({ error: code });
    });

    it(`unwatch maps ${name} to ${code}`, async () => {
      const { tools } = setup({
        unwatch: vi.fn(async () => {
          throw thrown;
        }),
      });

      const res = await call(tools, "unwatch", { watch_id: "tw_1" });
      expect(res.isError).toBe(true);
      expect(res.content).toMatchObject({ error: code });
    });
  }

  it("carries the service's message through for the human reading the transcript", async () => {
    const { tools } = setup({
      watchTasks: vi.fn(async () => {
        throw new WatchAuthError("task task_9 is not in your chain");
      }),
    });

    const res = await call(tools, "watch_tasks", { task_ids: ["task_9"] });
    expect(res.content).toMatchObject({
      error: "watch_auth",
      message: "task task_9 is not in your chain",
    });
  });

  it("stringifies a non-Error throw into the message", async () => {
    const { tools } = setup({
      unwatch: vi.fn(async () => {
        throw { code: 42 };
      }),
    });

    const res = await call(tools, "unwatch", { watch_id: "tw_1" });
    expect(res.content).toMatchObject({ error: "watch_error" });
    expect(typeof (res.content as { message: unknown }).message).toBe("string");
  });
});
