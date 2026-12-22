/**
 * watch_tasks + unwatch MCP tools — unit tests with a fake WatchService.
 *
 * The tools are thin adapters, so what's worth pinning is exactly the
 * logic they own and the service doesn't: input coercion (non-string
 * entries dropped from task_ids, unknown `mode` falling back to "all",
 * blank `reason` collapsing to undefined), the missing-session-context
 * guard, and the error-class → error-code mapping that decides what the
 * calling agent can branch on.
 */
import { describe, expect, it, vi } from "vitest";
import {
  WatchAuthError,
  WatchNotFoundError,
  WatchValidationError,
  type WatchService,
} from "@beevibe/core/services/watch-service";
import { buildWatchTools, type WatchToolContext } from "./watch.js";

interface Fakes {
  watchService: WatchService;
  watchTasks: ReturnType<typeof vi.fn>;
  unwatch: ReturnType<typeof vi.fn>;
}

function makeServices(
  watchTasksImpl: (...args: unknown[]) => unknown = async () => ({
    watchId: "watch_1",
    firedImmediately: false,
  }),
  unwatchImpl: (...args: unknown[]) => unknown = async () => undefined,
): Fakes {
  const watchTasks = vi.fn(watchTasksImpl);
  const unwatch = vi.fn(unwatchImpl);
  return {
    watchService: { watchTasks, unwatch } as unknown as WatchService,
    watchTasks,
    unwatch,
  };
}

const CTX: WatchToolContext = { agentId: "agent_a", sessionId: "sess_1" };

function tools(services: WatchService, ctx: WatchToolContext = CTX) {
  const [watchTasksTool, unwatchTool] = buildWatchTools(ctx, {
    watchService: services,
  });
  return { watchTasksTool: watchTasksTool!, unwatchTool: unwatchTool! };
}

describe("buildWatchTools", () => {
  it("returns watch_tasks and unwatch, in that order", () => {
    const { watchService } = makeServices();
    const built = buildWatchTools(CTX, { watchService });
    expect(built.map((t) => t.name)).toEqual(["watch_tasks", "unwatch"]);
  });

  it("declares task_ids required on watch_tasks and watch_id on unwatch", () => {
    const { watchService } = makeServices();
    const { watchTasksTool, unwatchTool } = tools(watchService);
    expect(watchTasksTool.schema.required).toEqual(["task_ids"]);
    expect(unwatchTool.schema.required).toEqual(["watch_id"]);
  });

  it("enumerates the real TaskWatchMode values in the mode schema", () => {
    const { watchService } = makeServices();
    const { watchTasksTool } = tools(watchService);
    const props = watchTasksTool.schema.properties as Record<
      string,
      { enum?: string[] }
    >;
    expect(props.mode?.enum).toEqual(["all", "any"]);
  });
});

describe("watch_tasks handler", () => {
  it("forwards caller context, task ids and mode to WatchService", async () => {
    const { watchService, watchTasks } = makeServices();
    const { watchTasksTool } = tools(watchService);

    const result = await watchTasksTool.handler({
      task_ids: ["task_1", "task_2"],
      mode: "any",
      reason: "  need the first signal  ",
    });

    expect(watchTasks).toHaveBeenCalledWith({
      callerAgentId: "agent_a",
      callerSessionId: "sess_1",
      taskIds: ["task_1", "task_2"],
      mode: "any",
      reason: "need the first signal",
    });
    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual({
      watch_id: "watch_1",
      fired_immediately: false,
    });
  });

  it("surfaces fired_immediately when the condition was already met", async () => {
    const { watchService } = makeServices(async () => ({
      watchId: "watch_now",
      firedImmediately: true,
    }));
    const { watchTasksTool } = tools(watchService);

    const result = await watchTasksTool.handler({ task_ids: ["task_1"] });

    expect(result.content).toEqual({
      watch_id: "watch_now",
      fired_immediately: true,
    });
  });

  it("defaults mode to 'all' when omitted", async () => {
    const { watchService, watchTasks } = makeServices();
    const { watchTasksTool } = tools(watchService);

    await watchTasksTool.handler({ task_ids: ["task_1"] });

    expect(watchTasks.mock.calls[0]?.[0]).toMatchObject({ mode: "all" });
  });

  it("falls back to 'all' for an unrecognized mode rather than refusing", async () => {
    const { watchService, watchTasks } = makeServices();
    const { watchTasksTool } = tools(watchService);

    await watchTasksTool.handler({ task_ids: ["task_1"], mode: "eventually" });

    expect(watchTasks.mock.calls[0]?.[0]).toMatchObject({ mode: "all" });
  });

  it("drops non-string entries from task_ids", async () => {
    const { watchService, watchTasks } = makeServices();
    const { watchTasksTool } = tools(watchService);

    await watchTasksTool.handler({ task_ids: ["task_1", 42, null, "task_2"] });

    expect(watchTasks.mock.calls[0]?.[0]).toMatchObject({
      taskIds: ["task_1", "task_2"],
    });
  });

  it("omits reason when it is blank or not a string", async () => {
    const { watchService, watchTasks } = makeServices();
    const { watchTasksTool } = tools(watchService);

    await watchTasksTool.handler({ task_ids: ["task_1"], reason: "   " });
    await watchTasksTool.handler({ task_ids: ["task_1"], reason: 7 });

    expect(watchTasks.mock.calls[0]?.[0]).toMatchObject({ reason: undefined });
    expect(watchTasks.mock.calls[1]?.[0]).toMatchObject({ reason: undefined });
  });

  it.each([
    ["omitted", {}],
    ["an empty array", { task_ids: [] }],
    ["a non-array", { task_ids: "task_1" }],
    ["an array with no strings", { task_ids: [1, 2] }],
  ])("rejects task_ids %s without calling the service", async (_label, input) => {
    const { watchService, watchTasks } = makeServices();
    const { watchTasksTool } = tools(watchService);

    const result = await watchTasksTool.handler(input as Record<string, unknown>);

    expect(result.isError).toBe(true);
    expect(result.content.error).toBe("watch_validation");
    expect(watchTasks).not.toHaveBeenCalled();
  });

  it("refuses when there is no session context to identify the waiter", async () => {
    const { watchService, watchTasks } = makeServices();
    const { watchTasksTool } = tools(watchService, { agentId: "agent_a" });

    const result = await watchTasksTool.handler({ task_ids: ["task_1"] });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual({
      error: "watch_validation",
      message: "watch_tasks must be called inside a session context",
    });
    expect(watchTasks).not.toHaveBeenCalled();
  });
});

describe("watch tool error mapping", () => {
  it.each([
    [new WatchAuthError("not yours"), "watch_auth", "not yours"],
    [new WatchValidationError("bad ids"), "watch_validation", "bad ids"],
    [
      new WatchNotFoundError("watch_9"),
      "watch_not_found",
      "task_watch watch_9 not found",
    ],
    [new Error("pool down"), "watch_error", "pool down"],
  ])("maps %s to a coded tool error", async (thrown, code, message) => {
    const { watchService } = makeServices(async () => {
      throw thrown;
    });
    const { watchTasksTool } = tools(watchService);

    const result = await watchTasksTool.handler({ task_ids: ["task_1"] });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual({ error: code, message });
  });

  it("stringifies a non-Error throw under watch_error", async () => {
    const { watchService } = makeServices(async () => {
      throw "plain string";
    });
    const { watchTasksTool } = tools(watchService);

    const result = await watchTasksTool.handler({ task_ids: ["task_1"] });

    expect(result.content).toEqual({
      error: "watch_error",
      message: "plain string",
    });
  });

  it("applies the same mapping on the unwatch path", async () => {
    const { watchService } = makeServices(undefined, async () => {
      throw new WatchNotFoundError("watch_1");
    });
    const { unwatchTool } = tools(watchService);

    const result = await unwatchTool.handler({ watch_id: "watch_1" });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual({
      error: "watch_not_found",
      message: "task_watch watch_1 not found",
    });
  });
});

describe("unwatch handler", () => {
  it("forwards the caller agent and watch id, and reports ok", async () => {
    const { watchService, unwatch } = makeServices();
    const { unwatchTool } = tools(watchService);

    const result = await unwatchTool.handler({ watch_id: "watch_1" });

    expect(unwatch).toHaveBeenCalledWith({
      callerAgentId: "agent_a",
      watchId: "watch_1",
    });
    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual({ ok: true });
  });

  it.each([
    ["omitted", {}],
    ["empty", { watch_id: "" }],
    ["not a string", { watch_id: 12 }],
  ])("rejects watch_id %s without calling the service", async (_label, input) => {
    const { watchService, unwatch } = makeServices();
    const { unwatchTool } = tools(watchService);

    const result = await unwatchTool.handler(input as Record<string, unknown>);

    expect(result.isError).toBe(true);
    expect(result.content).toEqual({
      error: "watch_validation",
      message: "watch_id must be a non-empty string",
    });
    expect(unwatch).not.toHaveBeenCalled();
  });
});
