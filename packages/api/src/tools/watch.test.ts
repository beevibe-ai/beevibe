import { describe, expect, it, vi } from "vitest";
import {
  WatchAuthError,
  WatchNotFoundError,
  WatchValidationError,
  type UnwatchInput,
  type WatchService,
  type WatchTasksInput,
  type WatchTasksResult,
} from "@beevibe/core/services/watch-service";
import { buildWatchTools, type WatchToolContext } from "./watch.js";

function harness(
  ctx: Partial<WatchToolContext> = {},
  impl: {
    watchTasks?: () => Promise<{ watchId: string; firedImmediately: boolean }>;
    unwatch?: () => Promise<void>;
  } = {},
) {
  // Parameters are declared even though unused, so `mock.calls[n][0]` is
  // a typed tuple element rather than an index into an empty tuple.
  const watchTasks = vi.fn(
    async (_input: WatchTasksInput): Promise<WatchTasksResult> =>
      impl.watchTasks
        ? impl.watchTasks()
        : { watchId: "tw_1", firedImmediately: false },
  );
  const unwatch = vi.fn(async (_input: UnwatchInput): Promise<void> => {
    if (impl.unwatch) await impl.unwatch();
  });
  const watchService = { watchTasks, unwatch } as unknown as WatchService;

  const tools = buildWatchTools(
    { agentId: "agent_a", sessionId: "sess_1", ...ctx },
    { watchService },
  );
  const byName = (name: string) => {
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw new Error(`no tool named ${name}`);
    return tool;
  };
  return { tools, watchTasks, unwatch, watchTasksTool: byName("watch_tasks"), unwatchTool: byName("unwatch") };
}

describe("buildWatchTools", () => {
  it("returns watch_tasks and unwatch, in that order", () => {
    const { tools } = harness();
    expect(tools.map((t) => t.name)).toEqual(["watch_tasks", "unwatch"]);
  });

  it("advertises both fire modes on the watch_tasks schema", () => {
    const { watchTasksTool } = harness();
    const schema = watchTasksTool.schema as {
      required: string[];
      properties: { mode: { enum: string[] } };
    };
    expect(schema.required).toEqual(["task_ids"]);
    expect(schema.properties.mode.enum).toEqual(
      expect.arrayContaining(["all", "any"]),
    );
  });
});

describe("watch_tasks handler", () => {
  it("forwards the caller identity, task ids and mode to WatchService", async () => {
    const { watchTasksTool, watchTasks } = harness();
    const result = await watchTasksTool.handler({
      task_ids: ["task_1", "task_2"],
      mode: "any",
      reason: "need the build result",
    });

    expect(watchTasks).toHaveBeenCalledWith({
      callerAgentId: "agent_a",
      callerSessionId: "sess_1",
      taskIds: ["task_1", "task_2"],
      mode: "any",
      reason: "need the build result",
    });
    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual({ watch_id: "tw_1", fired_immediately: false });
  });

  it("surfaces fired_immediately when the condition was already met", async () => {
    const { watchTasksTool } = harness(
      {},
      { watchTasks: async () => ({ watchId: "tw_now", firedImmediately: true }) },
    );
    const result = await watchTasksTool.handler({ task_ids: ["task_1"] });
    expect(result.content).toEqual({ watch_id: "tw_now", fired_immediately: true });
  });

  describe("mode defaulting", () => {
    it.each([
      ["omitted", undefined],
      ["an unknown string", "eventually"],
      ["a non-string", 1],
      ["null", null],
    ])("falls back to 'all' when mode is %s", async (_label, mode) => {
      const { watchTasksTool, watchTasks } = harness();
      await watchTasksTool.handler({ task_ids: ["task_1"], mode });
      expect(watchTasks.mock.calls[0]?.[0]).toMatchObject({ mode: "all" });
    });

    it.each(["all", "any"])("passes '%s' through", async (mode) => {
      const { watchTasksTool, watchTasks } = harness();
      await watchTasksTool.handler({ task_ids: ["task_1"], mode });
      expect(watchTasks.mock.calls[0]?.[0]).toMatchObject({ mode });
    });
  });

  describe("reason normalization", () => {
    it("trims the reason", async () => {
      const { watchTasksTool, watchTasks } = harness();
      await watchTasksTool.handler({ task_ids: ["task_1"], reason: "  check CI  " });
      expect(watchTasks.mock.calls[0]?.[0]).toMatchObject({ reason: "check CI" });
    });

    it.each([
      ["omitted", undefined],
      ["whitespace-only", "   "],
      ["empty", ""],
      ["a non-string", 5],
    ])("drops a %s reason", async (_label, reason) => {
      const { watchTasksTool, watchTasks } = harness();
      await watchTasksTool.handler({ task_ids: ["task_1"], reason });
      expect(watchTasks.mock.calls[0]?.[0]).toMatchObject({ reason: undefined });
    });
  });

  describe("task_ids validation", () => {
    it("keeps only the string entries", async () => {
      const { watchTasksTool, watchTasks } = harness();
      await watchTasksTool.handler({ task_ids: ["task_1", 2, null, "task_3", {}] });
      expect(watchTasks.mock.calls[0]?.[0]).toMatchObject({
        taskIds: ["task_1", "task_3"],
      });
    });

    it.each([
      ["an empty array", []],
      ["an array with no strings", [1, null, {}]],
      ["a bare string", "task_1"],
      ["omitted", undefined],
      ["null", null],
    ])("rejects %s with watch_validation", async (_label, task_ids) => {
      const { watchTasksTool, watchTasks } = harness();
      const result = await watchTasksTool.handler({ task_ids });
      expect(result.isError).toBe(true);
      expect(result.content).toMatchObject({ error: "watch_validation" });
      expect(watchTasks).not.toHaveBeenCalled();
    });
  });

  describe("session context", () => {
    it("rejects the call when no beevibe session id is in context", async () => {
      const { watchTasksTool, watchTasks } = harness({ sessionId: undefined });
      const result = await watchTasksTool.handler({ task_ids: ["task_1"] });
      expect(result.isError).toBe(true);
      expect(result.content).toMatchObject({
        error: "watch_validation",
        message: expect.stringContaining("session context"),
      });
      expect(watchTasks).not.toHaveBeenCalled();
    });

    it("checks task_ids before the session context", async () => {
      // Both are invalid; task_ids is reported, which pins the order.
      const { watchTasksTool } = harness({ sessionId: undefined });
      const result = await watchTasksTool.handler({ task_ids: [] });
      expect(result.content).toMatchObject({
        message: expect.stringContaining("task_ids"),
      });
    });
  });
});

describe("unwatch handler", () => {
  it("cancels the watch and reports ok", async () => {
    const { unwatchTool, unwatch } = harness();
    const result = await unwatchTool.handler({ watch_id: "tw_1" });
    expect(unwatch).toHaveBeenCalledWith({
      callerAgentId: "agent_a",
      watchId: "tw_1",
    });
    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual({ ok: true });
  });

  it("requires watch_id in the schema", () => {
    const { unwatchTool } = harness();
    expect(unwatchTool.schema).toMatchObject({ required: ["watch_id"] });
  });

  it.each([
    ["omitted", undefined],
    ["empty", ""],
    ["a non-string", 12],
    ["null", null],
  ])("rejects a %s watch_id with watch_validation", async (_label, watch_id) => {
    const { unwatchTool, unwatch } = harness();
    const result = await unwatchTool.handler({ watch_id });
    expect(result.isError).toBe(true);
    expect(result.content).toMatchObject({ error: "watch_validation" });
    expect(unwatch).not.toHaveBeenCalled();
  });

  it("does not call the service when the caller has no session (unwatch needs none)", async () => {
    // unwatch is session-independent — it must still work without one.
    const { unwatchTool, unwatch } = harness({ sessionId: undefined });
    const result = await unwatchTool.handler({ watch_id: "tw_1" });
    expect(result.content).toEqual({ ok: true });
    expect(unwatch).toHaveBeenCalledTimes(1);
  });
});

describe("service error mapping", () => {
  const cases: Array<[string, () => unknown, string]> = [
    ["WatchAuthError", () => new WatchAuthError("not your task"), "watch_auth"],
    [
      "WatchValidationError",
      () => new WatchValidationError("mode unsupported"),
      "watch_validation",
    ],
    ["WatchNotFoundError", () => new WatchNotFoundError("tw_9"), "watch_not_found"],
    ["a plain Error", () => new Error("pool exhausted"), "watch_error"],
  ];

  it.each(cases)("maps %s thrown from watchTasks to %s", async (_label, make, code) => {
    const { watchTasksTool } = harness(
      {},
      {
        watchTasks: async () => {
          throw make();
        },
      },
    );
    const result = await watchTasksTool.handler({ task_ids: ["task_1"] });
    expect(result.isError).toBe(true);
    expect(result.content).toMatchObject({
      error: code,
      message: (make() as Error).message,
    });
  });

  it.each(cases)("maps %s thrown from unwatch to %s", async (_label, make, code) => {
    const { unwatchTool } = harness(
      {},
      {
        unwatch: async () => {
          throw make();
        },
      },
    );
    const result = await unwatchTool.handler({ watch_id: "tw_1" });
    expect(result.isError).toBe(true);
    expect(result.content).toMatchObject({ error: code });
  });

  it("stringifies a non-Error throw", async () => {
    const { watchTasksTool } = harness(
      {},
      {
        watchTasks: async () => {
          throw "kaboom";
        },
      },
    );
    const result = await watchTasksTool.handler({ task_ids: ["task_1"] });
    expect(result.content).toEqual({ error: "watch_error", message: "kaboom" });
  });

  it("keeps WatchNotFoundError's generated message", async () => {
    const { unwatchTool } = harness(
      {},
      {
        unwatch: async () => {
          throw new WatchNotFoundError("tw_missing");
        },
      },
    );
    const result = await unwatchTool.handler({ watch_id: "tw_missing" });
    expect(result.content).toMatchObject({
      error: "watch_not_found",
      message: "task_watch tw_missing not found",
    });
  });
});
