/**
 * `watch_tasks` + `unwatch` MCP tools — unit tests with a fake
 * WatchService (no DB).
 *
 * Both tools are thin adapters: the service owns the auth check, the
 * insert, the already-terminal race and the unwatch state machine, so
 * what's pinned here is the adapter's own job — argument coercion
 * (task_ids filtering, mode defaulting, reason trimming), the
 * session-context guard, the shape handed back to the agent, and the
 * mapping from each WatchService error class to its tool error code.
 */
import { describe, expect, it, vi } from "vitest";
import {
  WatchAuthError,
  WatchNotFoundError,
  WatchValidationError,
  type WatchService,
} from "@beevibe/core/services/watch-service";
import { buildWatchTools, type WatchToolContext, type WatchToolServices } from "./watch.js";
import type { AgentTool } from "./types.js";

const AGENT_ID = "agent_lead";
const SESSION_ID = "sess_caller00000";

function makeService() {
  return {
    watchTasks: vi.fn().mockResolvedValue({ watchId: "watch_abc", firedImmediately: false }),
    unwatch: vi.fn().mockResolvedValue(undefined),
  };
}

function makeTools(
  service: ReturnType<typeof makeService>,
  ctx: Partial<WatchToolContext> = {},
): { watchTasks: AgentTool; unwatch: AgentTool } {
  const tools = buildWatchTools(
    { agentId: AGENT_ID, sessionId: SESSION_ID, ...ctx },
    { watchService: service as unknown as WatchService } satisfies WatchToolServices,
  );
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  return { watchTasks: byName.watch_tasks!, unwatch: byName.unwatch! };
}

// ── surface ──────────────────────────────────────────────────────────────

describe("buildWatchTools surface", () => {
  it("returns watch_tasks and unwatch, in that order", () => {
    const tools = buildWatchTools(
      { agentId: AGENT_ID, sessionId: SESSION_ID },
      { watchService: makeService() as unknown as WatchService },
    );
    expect(tools.map((t) => t.name)).toEqual(["watch_tasks", "unwatch"]);
  });

  it("advertises both modes in the watch_tasks schema", () => {
    const { watchTasks, unwatch } = makeTools(makeService());
    expect(watchTasks.schema).toMatchObject({
      type: "object",
      required: ["task_ids"],
      properties: { mode: { enum: ["all", "any"] } },
    });
    expect(unwatch.schema).toMatchObject({ required: ["watch_id"] });
  });
});

// ── watch_tasks ──────────────────────────────────────────────────────────

describe("watch_tasks", () => {
  it("registers a watch and reports the id plus the fire flag", async () => {
    const service = makeService();
    const res = await makeTools(service).watchTasks.handler({ task_ids: ["task_a", "task_b"] });
    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual({ watch_id: "watch_abc", fired_immediately: false });
    expect(service.watchTasks).toHaveBeenCalledWith({
      callerAgentId: AGENT_ID,
      callerSessionId: SESSION_ID,
      taskIds: ["task_a", "task_b"],
      mode: "all",
      reason: undefined,
    });
  });

  it("surfaces fired_immediately when the condition was already met", async () => {
    const service = makeService();
    service.watchTasks.mockResolvedValue({ watchId: "watch_now", firedImmediately: true });
    const res = await makeTools(service).watchTasks.handler({ task_ids: ["task_a"] });
    expect(res.content).toEqual({ watch_id: "watch_now", fired_immediately: true });
  });

  it("defaults mode to 'all' and passes a valid mode through", async () => {
    const service = makeService();
    const { watchTasks } = makeTools(service);
    await watchTasks.handler({ task_ids: ["task_a"], mode: "any" });
    expect(service.watchTasks.mock.calls[0]?.[0]?.mode).toBe("any");
    await watchTasks.handler({ task_ids: ["task_a"], mode: "all" });
    expect(service.watchTasks.mock.calls[1]?.[0]?.mode).toBe("all");
  });

  it.each([["sometimes"], [""], [null], [7], [["any"]]])(
    "falls back to 'all' for an unrecognized mode: %j",
    async (mode) => {
      const service = makeService();
      await makeTools(service).watchTasks.handler({ task_ids: ["task_a"], mode } as Record<string, unknown>);
      expect(service.watchTasks.mock.calls[0]?.[0]?.mode).toBe("all");
    },
  );

  it("trims a reason and drops a blank one", async () => {
    const service = makeService();
    const { watchTasks } = makeTools(service);
    await watchTasks.handler({ task_ids: ["task_a"], reason: "  check the deploy  " });
    expect(service.watchTasks.mock.calls[0]?.[0]?.reason).toBe("check the deploy");
    await watchTasks.handler({ task_ids: ["task_a"], reason: "   " });
    expect(service.watchTasks.mock.calls[1]?.[0]?.reason).toBeUndefined();
    await watchTasks.handler({ task_ids: ["task_a"], reason: 42 } as Record<string, unknown>);
    expect(service.watchTasks.mock.calls[2]?.[0]?.reason).toBeUndefined();
  });

  it("drops non-string entries from task_ids", async () => {
    const service = makeService();
    await makeTools(service).watchTasks.handler({
      task_ids: ["task_a", 7, null, "task_b", { id: "task_c" }],
    } as Record<string, unknown>);
    expect(service.watchTasks.mock.calls[0]?.[0]?.taskIds).toEqual(["task_a", "task_b"]);
  });

  it.each([
    ["an empty array", []],
    ["a non-array", "task_a"],
    ["an array with no strings", [1, 2, null]],
    ["absent", undefined],
  ])("rejects %s task_ids without calling the service", async (_label, task_ids) => {
    const service = makeService();
    const res = await makeTools(service).watchTasks.handler({ task_ids } as Record<string, unknown>);
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("watch_validation");
    expect(res.content.message).toContain("non-empty array");
    expect(service.watchTasks).not.toHaveBeenCalled();
  });

  it("requires a session context — the watch has no waiter without one", async () => {
    const service = makeService();
    const res = await makeTools(service, { sessionId: undefined }).watchTasks.handler({
      task_ids: ["task_a"],
    });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({
      error: "watch_validation",
      message: "watch_tasks must be called inside a session context",
    });
    expect(service.watchTasks).not.toHaveBeenCalled();
  });

  it("checks task_ids before the session context", async () => {
    // Both are invalid; the array check runs first, so that's the
    // message the agent gets.
    const res = await makeTools(makeService(), { sessionId: undefined }).watchTasks.handler({
      task_ids: [],
    });
    expect(res.content.message).toContain("non-empty array");
  });
});

// ── unwatch ──────────────────────────────────────────────────────────────

describe("unwatch", () => {
  it("cancels the watch and returns ok", async () => {
    const service = makeService();
    const res = await makeTools(service).unwatch.handler({ watch_id: "watch_abc" });
    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual({ ok: true });
    expect(service.unwatch).toHaveBeenCalledWith({
      callerAgentId: AGENT_ID,
      watchId: "watch_abc",
    });
  });

  it.each([["missing", undefined], ["empty", ""], ["non-string", 42]])(
    "rejects a %s watch_id without calling the service",
    async (_label, watch_id) => {
      const service = makeService();
      const res = await makeTools(service).unwatch.handler({ watch_id } as Record<string, unknown>);
      expect(res.isError).toBe(true);
      expect(res.content).toMatchObject({
        error: "watch_validation",
        message: "watch_id must be a non-empty string",
      });
      expect(service.unwatch).not.toHaveBeenCalled();
    },
  );

  it("does not require a session context", async () => {
    const service = makeService();
    const res = await makeTools(service, { sessionId: undefined }).unwatch.handler({
      watch_id: "watch_abc",
    });
    expect(res.content).toEqual({ ok: true });
    expect(service.unwatch).toHaveBeenCalledTimes(1);
  });
});

// ── error mapping ────────────────────────────────────────────────────────

describe("WatchService error mapping", () => {
  const cases = [
    ["WatchAuthError", new WatchAuthError("not your task"), "watch_auth", "not your task"],
    ["WatchValidationError", new WatchValidationError("bad mode"), "watch_validation", "bad mode"],
    // WatchNotFoundError takes the id and formats the message itself.
    [
      "WatchNotFoundError",
      new WatchNotFoundError("watch_gone"),
      "watch_not_found",
      "task_watch watch_gone not found",
    ],
    ["a plain Error", new Error("pg down"), "watch_error", "pg down"],
    ["a non-Error throw", "string boom", "watch_error", "string boom"],
  ] as const;

  it.each(cases)("watch_tasks maps %s to %s", async (_label, thrown, code, message) => {
    const service = makeService();
    service.watchTasks.mockRejectedValue(thrown);
    const res = await makeTools(service).watchTasks.handler({ task_ids: ["task_a"] });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: code, message });
  });

  it.each(cases)("unwatch maps %s to %s", async (_label, thrown, code, message) => {
    const service = makeService();
    service.unwatch.mockRejectedValue(thrown);
    const res = await makeTools(service).unwatch.handler({ watch_id: "watch_abc" });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: code, message });
  });
});
