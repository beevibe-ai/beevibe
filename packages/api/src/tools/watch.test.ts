/**
 * Tests for the `watch_tasks` / `unwatch` MCP tool adapters.
 *
 * WatchService owns the real behavior (auth, the insert, the
 * already-terminal race, the unwatch state machine) and has its own
 * DB-backed suite. What lives here is the adapter layer: input
 * coercion off the untyped MCP `input` bag, the session-context guard,
 * and the typed-error → tool-error-envelope mapping. All of that is
 * pure, so the service is a stub.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  WatchAuthError,
  WatchNotFoundError,
  WatchValidationError,
} from "@beevibe/core/services/watch-service";
import { buildWatchTools, type WatchToolContext } from "./watch.js";
import type { AgentTool } from "./types.js";

const AGENT = "agt_team";
const SESSION = "sess_caller";

interface Harness {
  watchTasks: ReturnType<typeof vi.fn>;
  unwatch: ReturnType<typeof vi.fn>;
  watch: AgentTool;
  unwatchTool: AgentTool;
}

function harness(ctx: Partial<WatchToolContext> = {}): Harness {
  const watchTasks = vi
    .fn()
    .mockResolvedValue({ watchId: "twh_1", firedImmediately: false });
  const unwatch = vi.fn().mockResolvedValue(undefined);

  const tools = buildWatchTools(
    { agentId: AGENT, sessionId: SESSION, ...ctx },
    { watchService: { watchTasks, unwatch } as never },
  );
  const watch = tools.find((t) => t.name === "watch_tasks")!;
  const unwatchTool = tools.find((t) => t.name === "unwatch")!;
  return { watchTasks, unwatch, watch, unwatchTool };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("buildWatchTools", () => {
  it("returns watch_tasks and unwatch, in that order", () => {
    const tools = buildWatchTools(
      { agentId: AGENT, sessionId: SESSION },
      { watchService: {} as never },
    );
    expect(tools.map((t) => t.name)).toEqual(["watch_tasks", "unwatch"]);
  });

  it("declares task_ids required and enumerates the real watch modes", () => {
    const { watch } = harness();
    const schema = watch.schema as {
      required: string[];
      properties: { mode: { enum: string[] }; task_ids: { minItems: number } };
    };
    expect(schema.required).toEqual(["task_ids"]);
    // The enum is spread from TASK_WATCH_MODES so the two can't drift.
    expect(schema.properties.mode.enum).toEqual(["all", "any"]);
    expect(schema.properties.task_ids.minItems).toBe(1);
  });

  it("declares watch_id required on unwatch", () => {
    const { unwatchTool } = harness();
    expect((unwatchTool.schema as { required: string[] }).required).toEqual(["watch_id"]);
  });
});

describe("watch_tasks handler", () => {
  it("registers a watch and returns the service's ids on the wire shape", async () => {
    const { watch, watchTasks } = harness();
    watchTasks.mockResolvedValue({ watchId: "twh_42", firedImmediately: true });

    const res = await watch.handler({ task_ids: ["tsk_a", "tsk_b"], mode: "any" });
    expect(res.isError).toBeFalsy();
    expect(res.content).toEqual({ watch_id: "twh_42", fired_immediately: true });
    expect(watchTasks).toHaveBeenCalledWith({
      callerAgentId: AGENT,
      callerSessionId: SESSION,
      taskIds: ["tsk_a", "tsk_b"],
      mode: "any",
      reason: undefined,
    });
  });

  it("defaults the mode to 'all'", async () => {
    const { watch, watchTasks } = harness();
    await watch.handler({ task_ids: ["tsk_a"] });
    expect(watchTasks).toHaveBeenCalledWith(expect.objectContaining({ mode: "all" }));
  });

  it.each([
    ["an unknown string", "eventually"],
    ["a non-string", 7],
    ["null", null],
  ])("falls back to 'all' when mode is %s", async (_label, mode) => {
    const { watch, watchTasks } = harness();
    await watch.handler({ task_ids: ["tsk_a"], mode });
    expect(watchTasks).toHaveBeenCalledWith(expect.objectContaining({ mode: "all" }));
  });

  it("trims a reason and forwards it", async () => {
    const { watch, watchTasks } = harness();
    await watch.handler({ task_ids: ["tsk_a"], reason: "  check the build  " });
    expect(watchTasks).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "check the build" }),
    );
  });

  it.each([
    ["blank", "   "],
    ["empty", ""],
    ["a non-string", 1],
  ])("drops a %s reason rather than forwarding it", async (_label, reason) => {
    const { watch, watchTasks } = harness();
    await watch.handler({ task_ids: ["tsk_a"], reason });
    expect(watchTasks).toHaveBeenCalledWith(
      expect.objectContaining({ reason: undefined }),
    );
  });

  it("filters non-string entries out of task_ids", async () => {
    const { watch, watchTasks } = harness();
    await watch.handler({ task_ids: ["tsk_a", 42, null, "tsk_b", { id: "x" }] });
    expect(watchTasks).toHaveBeenCalledWith(
      expect.objectContaining({ taskIds: ["tsk_a", "tsk_b"] }),
    );
  });

  it.each([
    ["missing", {}],
    ["an empty array", { task_ids: [] }],
    ["not an array", { task_ids: "tsk_a" }],
    ["an array with no strings in it", { task_ids: [1, 2, null] }],
  ])("rejects task_ids that are %s without calling the service", async (_label, input) => {
    const { watch, watchTasks } = harness();
    const res = await watch.handler(input);
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "watch_validation" });
    expect(watchTasks).not.toHaveBeenCalled();
  });

  it("rejects a call made outside a session context", async () => {
    // No sessionId: nothing identifies the waiter to wake.
    const { watch, watchTasks } = harness({ sessionId: undefined });
    const res = await watch.handler({ task_ids: ["tsk_a"] });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({
      error: "watch_validation",
      message: expect.stringContaining("session context"),
    });
    expect(watchTasks).not.toHaveBeenCalled();
  });

  it("checks task_ids before the session guard", async () => {
    // Both are wrong; the arg error is the more actionable one.
    const { watch } = harness({ sessionId: undefined });
    const res = await watch.handler({ task_ids: [] });
    expect(res.content).toMatchObject({
      message: expect.stringContaining("task_ids"),
    });
  });
});

describe("unwatch handler", () => {
  it("cancels the watch and reports ok", async () => {
    const { unwatchTool, unwatch } = harness();
    const res = await unwatchTool.handler({ watch_id: "twh_1" });
    expect(res.isError).toBeFalsy();
    expect(res.content).toEqual({ ok: true });
    expect(unwatch).toHaveBeenCalledWith({ callerAgentId: AGENT, watchId: "twh_1" });
  });

  it("does not require a session context", async () => {
    const { unwatchTool, unwatch } = harness({ sessionId: undefined });
    const res = await unwatchTool.handler({ watch_id: "twh_1" });
    expect(res.content).toEqual({ ok: true });
    expect(unwatch).toHaveBeenCalled();
  });

  it.each([
    ["missing", {}],
    ["empty", { watch_id: "" }],
    ["a non-string", { watch_id: 7 }],
  ])("rejects a watch_id that is %s without calling the service", async (_label, input) => {
    const { unwatchTool, unwatch } = harness();
    const res = await unwatchTool.handler(input);
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "watch_validation" });
    expect(unwatch).not.toHaveBeenCalled();
  });
});

describe("error mapping", () => {
  /**
   * Both handlers funnel throws through the same `caughtError`, so each
   * case is asserted on whichever tool is cheaper to drive — plus one
   * crosscheck at the end that `unwatch` shares the mapping.
   */
  it.each([
    ["WatchAuthError", new WatchAuthError("not your task"), "watch_auth", "not your task"],
    [
      "WatchValidationError",
      new WatchValidationError("task_ids must be non-empty"),
      "watch_validation",
      "task_ids must be non-empty",
    ],
    [
      "WatchNotFoundError",
      new WatchNotFoundError("twh_gone"),
      "watch_not_found",
      "task_watch twh_gone not found",
    ],
    [
      "a plain Error",
      new Error("connection reset"),
      "watch_error",
      "connection reset",
    ],
  ])("maps %s to its envelope", async (_label, thrown, code, message) => {
    const { watch, watchTasks } = harness();
    watchTasks.mockRejectedValue(thrown);

    const res = await watch.handler({ task_ids: ["tsk_a"] });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: code, message });
  });

  it("stringifies a non-Error throw", async () => {
    const { watch, watchTasks } = harness();
    watchTasks.mockRejectedValue("just a string");

    const res = await watch.handler({ task_ids: ["tsk_a"] });
    expect(res.content).toMatchObject({
      error: "watch_error",
      message: "just a string",
    });
  });

  it("applies the same mapping on the unwatch path", async () => {
    const { unwatchTool, unwatch } = harness();
    unwatch.mockRejectedValue(new WatchAuthError("someone else's watch"));

    const res = await unwatchTool.handler({ watch_id: "twh_1" });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({
      error: "watch_auth",
      message: "someone else's watch",
    });
  });
});
