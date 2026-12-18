/**
 * watch_tasks + unwatch MCP tools — unit tests with a fake WatchService.
 *
 * Both tools are thin adapters, so the risk isn't the happy path: it's
 * the input coercion in front of the service (a bad `task_ids`, an
 * unknown `mode`, a missing session context) and the error translation
 * behind it. WatchService raises four distinct error classes and each
 * has to land on its own stable `error` code — agents branch on those
 * codes, so collapsing two of them is a silent wire-contract break.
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

const CTX: WatchToolContext = { agentId: "agent_a", sessionId: "sess_1" };

function fakeWatchService(overrides: Partial<WatchService> = {}): WatchService {
  return {
    watchTasks: vi.fn().mockResolvedValue({ watchId: "watch_1", firedImmediately: false }),
    unwatch: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as unknown as WatchService;
}

function tools(ctx: WatchToolContext = CTX, watchService = fakeWatchService()) {
  const list = buildWatchTools(ctx, { watchService });
  const byName = (name: string): AgentTool => {
    const t = list.find((x) => x.name === name);
    if (!t) throw new Error(`no tool named ${name}`);
    return t;
  };
  return { list, watchService, watchTasks: byName("watch_tasks"), unwatch: byName("unwatch") };
}

describe("buildWatchTools", () => {
  it("exposes exactly watch_tasks and unwatch", () => {
    expect(tools().list.map((t) => t.name)).toEqual(["watch_tasks", "unwatch"]);
  });

  it("advertises both fire modes in the watch_tasks schema", () => {
    const schema = tools().watchTasks.schema as {
      properties: { mode: { enum: string[] }; task_ids: { minItems: number } };
      required: string[];
    };
    expect(schema.properties.mode.enum).toEqual(["all", "any"]);
    expect(schema.properties.task_ids.minItems).toBe(1);
    expect(schema.required).toEqual(["task_ids"]);
  });

  it("requires watch_id on the unwatch schema", () => {
    expect((tools().unwatch.schema as { required: string[] }).required).toEqual(["watch_id"]);
  });
});

describe("watch_tasks", () => {
  it("registers a watch and returns the service's ids", async () => {
    const svc = fakeWatchService({
      watchTasks: vi.fn().mockResolvedValue({ watchId: "watch_7", firedImmediately: true }),
    } as Partial<WatchService>);
    const { watchTasks } = tools(CTX, svc);

    const res = await watchTasks.handler({ task_ids: ["task_1", "task_2"], mode: "any" });

    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual({ watch_id: "watch_7", fired_immediately: true });
    expect(svc.watchTasks).toHaveBeenCalledWith({
      callerAgentId: "agent_a",
      callerSessionId: "sess_1",
      taskIds: ["task_1", "task_2"],
      mode: "any",
      reason: undefined,
    });
  });

  it("defaults mode to 'all' when omitted", async () => {
    const { watchTasks, watchService } = tools();

    await watchTasks.handler({ task_ids: ["task_1"] });

    expect(watchService.watchTasks).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "all" }),
    );
  });

  it.each([["unknown"], [""], [42], [null]])(
    "falls back to 'all' for an invalid mode (%s)",
    async (mode) => {
      const { watchTasks, watchService } = tools();

      await watchTasks.handler({ task_ids: ["task_1"], mode });

      expect(watchService.watchTasks).toHaveBeenCalledWith(
        expect.objectContaining({ mode: "all" }),
      );
    },
  );

  it("trims a reason and forwards it", async () => {
    const { watchTasks, watchService } = tools();

    await watchTasks.handler({ task_ids: ["task_1"], reason: "  waiting on the migration  " });

    expect(watchService.watchTasks).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "waiting on the migration" }),
    );
  });

  it.each([
    ["an empty string", ""],
    ["whitespace only", "   \n "],
    ["a non-string", 7],
  ])("drops a reason that is %s", async (_label, reason) => {
    const { watchTasks, watchService } = tools();

    await watchTasks.handler({ task_ids: ["task_1"], reason });

    expect(watchService.watchTasks).toHaveBeenCalledWith(
      expect.objectContaining({ reason: undefined }),
    );
  });

  it("keeps only the string entries of a mixed task_ids array", async () => {
    const { watchTasks, watchService } = tools();

    await watchTasks.handler({ task_ids: ["task_1", 42, null, "task_2", { id: "x" }] });

    expect(watchService.watchTasks).toHaveBeenCalledWith(
      expect.objectContaining({ taskIds: ["task_1", "task_2"] }),
    );
  });

  it.each([
    ["an empty array", []],
    ["an array with no strings", [1, 2, null]],
    ["a non-array", "task_1"],
    ["an absent field", undefined],
  ])("rejects %s with watch_validation and never calls the service", async (_label, task_ids) => {
    const { watchTasks, watchService } = tools();

    const res = await watchTasks.handler(task_ids === undefined ? {} : { task_ids });

    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("watch_validation");
    expect(res.content.message).toMatch(/non-empty array of strings/);
    expect(watchService.watchTasks).not.toHaveBeenCalled();
  });

  it("rejects a call made outside a session context", async () => {
    const { watchTasks, watchService } = tools({ agentId: "agent_a" });

    const res = await watchTasks.handler({ task_ids: ["task_1"] });

    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("watch_validation");
    expect(res.content.message).toMatch(/inside a session context/);
    expect(watchService.watchTasks).not.toHaveBeenCalled();
  });

  it.each([
    [new WatchAuthError("not your task"), "watch_auth", "not your task"],
    [new WatchValidationError("bad mode"), "watch_validation", "bad mode"],
    [new WatchNotFoundError("task_9"), "watch_not_found", "task_watch task_9 not found"],
    [new Error("pool exhausted"), "watch_error", "pool exhausted"],
  ])("maps %s to its own error code", async (thrown, code, message) => {
    const svc = fakeWatchService({
      watchTasks: vi.fn().mockRejectedValue(thrown),
    } as Partial<WatchService>);
    const { watchTasks } = tools(CTX, svc);

    const res = await watchTasks.handler({ task_ids: ["task_1"] });

    expect(res.isError).toBe(true);
    expect(res.content).toEqual({ error: code, message });
  });

  it("stringifies a non-Error throw rather than leaking undefined", async () => {
    const svc = fakeWatchService({
      watchTasks: vi.fn().mockRejectedValue("plain string failure"),
    } as Partial<WatchService>);
    const { watchTasks } = tools(CTX, svc);

    const res = await watchTasks.handler({ task_ids: ["task_1"] });

    expect(res.content).toEqual({ error: "watch_error", message: "plain string failure" });
  });
});

describe("unwatch", () => {
  it("cancels the watch and reports ok", async () => {
    const { unwatch, watchService } = tools();

    const res = await unwatch.handler({ watch_id: "watch_1" });

    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual({ ok: true });
    expect(watchService.unwatch).toHaveBeenCalledWith({
      callerAgentId: "agent_a",
      watchId: "watch_1",
    });
  });

  it.each([
    ["an empty string", ""],
    ["a non-string", 42],
    ["an absent field", undefined],
  ])("rejects %s with watch_validation", async (_label, watch_id) => {
    const { unwatch, watchService } = tools();

    const res = await unwatch.handler(watch_id === undefined ? {} : { watch_id });

    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("watch_validation");
    expect(watchService.unwatch).not.toHaveBeenCalled();
  });

  it("surfaces an auth failure as watch_auth", async () => {
    const svc = fakeWatchService({
      unwatch: vi.fn().mockRejectedValue(new WatchAuthError("not your watch")),
    } as Partial<WatchService>);
    const { unwatch } = tools(CTX, svc);

    const res = await unwatch.handler({ watch_id: "watch_1" });

    expect(res.content).toEqual({ error: "watch_auth", message: "not your watch" });
  });

  it("surfaces a missing watch as watch_not_found", async () => {
    const svc = fakeWatchService({
      unwatch: vi.fn().mockRejectedValue(new WatchNotFoundError("watch_1")),
    } as Partial<WatchService>);
    const { unwatch } = tools(CTX, svc);

    const res = await unwatch.handler({ watch_id: "watch_1" });

    expect(res.content).toEqual({
      error: "watch_not_found",
      message: "task_watch watch_1 not found",
    });
  });

  it("works without a session context — unwatch is keyed by agent alone", async () => {
    const svc = fakeWatchService();
    const { unwatch } = tools({ agentId: "agent_a" }, svc);

    const res = await unwatch.handler({ watch_id: "watch_1" });

    expect(res.content).toEqual({ ok: true });
    expect(svc.unwatch).toHaveBeenCalledWith({
      callerAgentId: "agent_a",
      watchId: "watch_1",
    });
  });
});
