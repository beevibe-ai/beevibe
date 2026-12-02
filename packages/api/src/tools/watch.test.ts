/**
 * watch_tasks + unwatch MCP tools — unit tests with a stub WatchService.
 *
 * Both tools are thin adapters: they normalize raw MCP input, enforce the
 * session-context requirement, and map the service's three typed errors
 * onto the `toolError` envelope. The service itself is DB-backed and
 * covered by its own suite, so a `watchTasks` / `unwatch` pair of
 * `vi.fn()`s reaches every branch here without Postgres.
 *
 * What's pinned:
 *   - the input normalization (task_ids filtering, mode defaulting,
 *     reason trimming) that the service receives
 *   - the two pre-flight validation errors (empty task_ids, no sessionId)
 *   - the WatchAuthError / WatchValidationError / WatchNotFoundError →
 *     error-code mapping, plus the generic Error and non-Error fallbacks
 */
import { describe, expect, it, vi } from "vitest";
import {
  WatchAuthError,
  WatchNotFoundError,
  WatchValidationError,
  type WatchService,
} from "@beevibe/core/services/watch-service";
import { buildWatchTools, type WatchToolContext } from "./watch.js";
import type { AgentTool } from "./types.js";

const AGENT = "agent_watcher";
const SESSION = "sess_abc123def456";

function setup(ctxOverrides: Partial<WatchToolContext> = {}) {
  const watchTasks = vi.fn().mockResolvedValue({
    watchId: "watch_001",
    firedImmediately: false,
  });
  const unwatch = vi.fn().mockResolvedValue(undefined);
  const watchService = { watchTasks, unwatch } as unknown as WatchService;
  const tools = buildWatchTools(
    { agentId: AGENT, sessionId: SESSION, ...ctxOverrides },
    { watchService },
  );
  const byName = (name: string): AgentTool => {
    const t = tools.find((x) => x.name === name);
    if (!t) throw new Error(`tool ${name} not built`);
    return t;
  };
  return {
    tools,
    watchTasks,
    unwatch,
    watchTasksTool: byName("watch_tasks"),
    unwatchTool: byName("unwatch"),
  };
}

describe("buildWatchTools", () => {
  it("builds watch_tasks and unwatch, in that order", () => {
    const { tools } = setup();
    expect(tools.map((t) => t.name)).toEqual(["watch_tasks", "unwatch"]);
  });

  it("declares task_ids required on watch_tasks and watch_id on unwatch", () => {
    const { watchTasksTool, unwatchTool } = setup();
    expect(watchTasksTool.schema.required).toEqual(["task_ids"]);
    expect(unwatchTool.schema.required).toEqual(["watch_id"]);
  });

  it("advertises both fire modes in the watch_tasks schema enum", () => {
    const { watchTasksTool } = setup();
    const props = watchTasksTool.schema.properties as Record<
      string,
      { enum?: string[] }
    >;
    expect(props.mode?.enum).toEqual(["all", "any"]);
  });
});

describe("watch_tasks handler", () => {
  it("passes caller identity, task ids, mode and reason through to the service", async () => {
    const { watchTasksTool, watchTasks } = setup();
    const res = await watchTasksTool.handler({
      task_ids: ["task_a", "task_b"],
      mode: "any",
      reason: "  check the deploy  ",
    });

    expect(watchTasks).toHaveBeenCalledWith({
      callerAgentId: AGENT,
      callerSessionId: SESSION,
      taskIds: ["task_a", "task_b"],
      mode: "any",
      // Trimmed — the reason is rendered into the wake intent.
      reason: "check the deploy",
    });
    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual({
      watch_id: "watch_001",
      fired_immediately: false,
    });
  });

  it("surfaces fired_immediately when the condition was already met", async () => {
    const { watchTasksTool, watchTasks } = setup();
    watchTasks.mockResolvedValue({ watchId: "watch_now", firedImmediately: true });

    const res = await watchTasksTool.handler({ task_ids: ["task_done"] });

    expect(res.content).toEqual({
      watch_id: "watch_now",
      fired_immediately: true,
    });
  });

  it("defaults mode to 'all' when omitted", async () => {
    const { watchTasksTool, watchTasks } = setup();
    await watchTasksTool.handler({ task_ids: ["task_a"] });
    expect(watchTasks.mock.calls[0]?.[0]).toMatchObject({ mode: "all" });
  });

  it("defaults mode to 'all' when the value isn't a known mode", async () => {
    const { watchTasksTool, watchTasks } = setup();
    // An agent inventing a mode shouldn't fail the call — "all" is the
    // conservative choice (waits for everything).
    await watchTasksTool.handler({ task_ids: ["task_a"], mode: "first" });
    expect(watchTasks.mock.calls[0]?.[0]).toMatchObject({ mode: "all" });

    await watchTasksTool.handler({ task_ids: ["task_a"], mode: 7 });
    expect(watchTasks.mock.calls[1]?.[0]).toMatchObject({ mode: "all" });
  });

  it("omits reason when it's missing, blank, or not a string", async () => {
    const { watchTasksTool, watchTasks } = setup();
    for (const reason of [undefined, "", "   ", 42]) {
      await watchTasksTool.handler({ task_ids: ["task_a"], reason });
    }
    for (const call of watchTasks.mock.calls) {
      expect(call[0].reason).toBeUndefined();
    }
  });

  it("drops non-string entries from task_ids", async () => {
    const { watchTasksTool, watchTasks } = setup();
    await watchTasksTool.handler({ task_ids: ["task_a", 5, null, "task_b", {}] });
    expect(watchTasks.mock.calls[0]?.[0]).toMatchObject({
      taskIds: ["task_a", "task_b"],
    });
  });

  it("rejects an empty task_ids array without calling the service", async () => {
    const { watchTasksTool, watchTasks } = setup();
    const res = await watchTasksTool.handler({ task_ids: [] });

    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "watch_validation" });
    expect(watchTasks).not.toHaveBeenCalled();
  });

  it("rejects task_ids that isn't an array", async () => {
    const { watchTasksTool, watchTasks } = setup();
    const res = await watchTasksTool.handler({ task_ids: "task_a" });

    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "watch_validation" });
    expect(watchTasks).not.toHaveBeenCalled();
  });

  it("rejects task_ids whose entries are all non-strings", async () => {
    const { watchTasksTool, watchTasks } = setup();
    const res = await watchTasksTool.handler({ task_ids: [1, 2, 3] });

    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "watch_validation" });
    expect(watchTasks).not.toHaveBeenCalled();
  });

  it("refuses to register a watch outside a session context", async () => {
    // Without a beevibe session id there's no waiter to re-invoke, so the
    // watch would be unresolvable.
    const { watchTasksTool, watchTasks } = setup({ sessionId: undefined });
    const res = await watchTasksTool.handler({ task_ids: ["task_a"] });

    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({
      error: "watch_validation",
      message: "watch_tasks must be called inside a session context",
    });
    expect(watchTasks).not.toHaveBeenCalled();
  });

  it("validates task_ids before the session context", async () => {
    // Both are broken; the task_ids message is the one that comes back.
    const { watchTasksTool } = setup({ sessionId: undefined });
    const res = await watchTasksTool.handler({ task_ids: [] });

    expect(res.content).toMatchObject({
      message: "task_ids must be a non-empty array of strings",
    });
  });
});

describe("watch_tasks error mapping", () => {
  it("maps WatchAuthError to watch_auth", async () => {
    const { watchTasksTool, watchTasks } = setup();
    watchTasks.mockRejectedValue(new WatchAuthError("task not in your chain"));

    const res = await watchTasksTool.handler({ task_ids: ["task_other"] });

    expect(res.isError).toBe(true);
    expect(res.content).toEqual({
      error: "watch_auth",
      message: "task not in your chain",
    });
  });

  it("maps WatchValidationError to watch_validation", async () => {
    const { watchTasksTool, watchTasks } = setup();
    watchTasks.mockRejectedValue(new WatchValidationError("too many tasks"));

    const res = await watchTasksTool.handler({ task_ids: ["task_a"] });

    expect(res.content).toEqual({
      error: "watch_validation",
      message: "too many tasks",
    });
  });

  it("maps WatchNotFoundError to watch_not_found", async () => {
    const { watchTasksTool, watchTasks } = setup();
    watchTasks.mockRejectedValue(new WatchNotFoundError("watch_gone"));

    const res = await watchTasksTool.handler({ task_ids: ["task_a"] });

    expect(res.content).toEqual({
      error: "watch_not_found",
      message: "task_watch watch_gone not found",
    });
  });

  it("maps an unexpected Error to watch_error, keeping its message", async () => {
    const { watchTasksTool, watchTasks } = setup();
    watchTasks.mockRejectedValue(new Error("connection terminated"));

    const res = await watchTasksTool.handler({ task_ids: ["task_a"] });

    expect(res.content).toEqual({
      error: "watch_error",
      message: "connection terminated",
    });
  });

  it("stringifies a non-Error throw", async () => {
    const { watchTasksTool, watchTasks } = setup();
    watchTasks.mockRejectedValue("pool exhausted");

    const res = await watchTasksTool.handler({ task_ids: ["task_a"] });

    expect(res.content).toEqual({
      error: "watch_error",
      message: "pool exhausted",
    });
  });
});

describe("unwatch handler", () => {
  it("cancels the watch and reports ok", async () => {
    const { unwatchTool, unwatch } = setup();
    const res = await unwatchTool.handler({ watch_id: "watch_001" });

    expect(unwatch).toHaveBeenCalledWith({
      callerAgentId: AGENT,
      watchId: "watch_001",
    });
    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual({ ok: true });
  });

  it("does not require a session context", async () => {
    // Unlike watch_tasks, unwatch identifies the watch by id — it can be
    // cancelled from anywhere the agent's token reaches.
    const { unwatchTool, unwatch } = setup({ sessionId: undefined });
    const res = await unwatchTool.handler({ watch_id: "watch_001" });

    expect(res.content).toEqual({ ok: true });
    expect(unwatch).toHaveBeenCalledOnce();
  });

  it("rejects a missing or non-string watch_id without calling the service", async () => {
    const { unwatchTool, unwatch } = setup();
    for (const watch_id of [undefined, "", 12, null]) {
      const res = await unwatchTool.handler({ watch_id });
      expect(res.isError).toBe(true);
      expect(res.content).toMatchObject({
        error: "watch_validation",
        message: "watch_id must be a non-empty string",
      });
    }
    expect(unwatch).not.toHaveBeenCalled();
  });

  it("maps a service throw through the same error table", async () => {
    const { unwatchTool, unwatch } = setup();
    unwatch.mockRejectedValue(new WatchAuthError("not your watch"));

    const res = await unwatchTool.handler({ watch_id: "watch_other" });

    expect(res.content).toEqual({
      error: "watch_auth",
      message: "not your watch",
    });
  });
});
