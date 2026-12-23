/**
 * watch_tasks + unwatch MCP tools — handler-level tests with fakes.
 *
 * Both tools are thin adapters over WatchService, so what's worth
 * pinning here is exactly the adapter's own work: input coercion
 * (`task_ids` filtering, mode defaulting, reason trimming), the
 * session-context guard, the shape of the success envelope, and the
 * mapping from the service's four error classes to stable tool-error
 * codes the calling agent branches on.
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

function fakeWatchService(
  over: Partial<Record<"watchTasks" | "unwatch", unknown>> = {},
): WatchService {
  return {
    watchTasks: vi.fn().mockResolvedValue({ watchId: "watch_1", firedImmediately: false }),
    unwatch: vi.fn().mockResolvedValue(undefined),
    ...over,
  } as unknown as WatchService;
}

function tools(ctx: WatchToolContext, watchService: WatchService) {
  const built = buildWatchTools(ctx, { watchService });
  const byName = new Map(built.map((t) => [t.name, t]));
  return {
    all: built,
    watchTasks: byName.get("watch_tasks") as AgentTool,
    unwatch: byName.get("unwatch") as AgentTool,
  };
}

describe("buildWatchTools", () => {
  it("builds watch_tasks and unwatch, in that order", () => {
    const { all } = tools(CTX, fakeWatchService());
    expect(all.map((t) => t.name)).toEqual(["watch_tasks", "unwatch"]);
  });

  it("advertises the mode enum from TASK_WATCH_MODES and requires task_ids", () => {
    const { watchTasks } = tools(CTX, fakeWatchService());
    const schema = watchTasks.schema as {
      properties: { mode: { enum: string[] } };
      required: string[];
    };
    expect(schema.required).toEqual(["task_ids"]);
    expect(schema.properties.mode.enum).toEqual(expect.arrayContaining(["all", "any"]));
  });
});

describe("watch_tasks handler", () => {
  it("registers the watch and returns watch_id + fired_immediately", async () => {
    const watchService = fakeWatchService({
      watchTasks: vi.fn().mockResolvedValue({ watchId: "watch_7", firedImmediately: true }),
    });
    const { watchTasks } = tools(CTX, watchService);

    const res = await watchTasks.handler({
      task_ids: ["task_1", "task_2"],
      mode: "any",
      reason: "  need the first result  ",
    });

    expect(res).toEqual({ content: { watch_id: "watch_7", fired_immediately: true } });
    expect(res.isError).toBeUndefined();
    expect(watchService.watchTasks).toHaveBeenCalledWith({
      callerAgentId: "agent_a",
      callerSessionId: "sess_1",
      taskIds: ["task_1", "task_2"],
      mode: "any",
      // Trimmed.
      reason: "need the first result",
    });
  });

  it("defaults mode to 'all' and reason to undefined", async () => {
    const watchService = fakeWatchService();
    const { watchTasks } = tools(CTX, watchService);

    await watchTasks.handler({ task_ids: ["task_1"] });
    expect(watchService.watchTasks).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "all", reason: undefined }),
    );
  });

  it("falls back to 'all' for an unrecognized mode rather than refusing", async () => {
    const watchService = fakeWatchService();
    const { watchTasks } = tools(CTX, watchService);

    await watchTasks.handler({ task_ids: ["task_1"], mode: "eventually" });
    expect(watchService.watchTasks).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "all" }),
    );
  });

  it("treats a whitespace-only reason as absent", async () => {
    const watchService = fakeWatchService();
    const { watchTasks } = tools(CTX, watchService);

    await watchTasks.handler({ task_ids: ["task_1"], reason: "   " });
    expect(watchService.watchTasks).toHaveBeenCalledWith(
      expect.objectContaining({ reason: undefined }),
    );
  });

  it("drops non-string entries from task_ids", async () => {
    const watchService = fakeWatchService();
    const { watchTasks } = tools(CTX, watchService);

    await watchTasks.handler({ task_ids: ["task_1", 42, null, "task_2", { id: "x" }] });
    expect(watchService.watchTasks).toHaveBeenCalledWith(
      expect.objectContaining({ taskIds: ["task_1", "task_2"] }),
    );
  });

  it("rejects an absent, non-array, empty or all-non-string task_ids", async () => {
    const watchService = fakeWatchService();
    const { watchTasks } = tools(CTX, watchService);

    for (const input of [
      {},
      { task_ids: "task_1" },
      { task_ids: [] },
      { task_ids: [1, 2, 3] },
    ]) {
      const res = await watchTasks.handler(input);
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe("watch_validation");
    }
    expect(watchService.watchTasks).not.toHaveBeenCalled();
  });

  it("refuses to register without a session context", async () => {
    const watchService = fakeWatchService();
    const { watchTasks } = tools({ agentId: "agent_a" }, watchService);

    const res = await watchTasks.handler({ task_ids: ["task_1"] });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "watch_validation" });
    expect(res.content.message).toContain("session context");
    expect(watchService.watchTasks).not.toHaveBeenCalled();
  });

  it("maps each WatchService error class to its own tool-error code", async () => {
    const cases: Array<[Error, string]> = [
      [new WatchAuthError("not yours"), "watch_auth"],
      [new WatchValidationError("bad ids"), "watch_validation"],
      [new WatchNotFoundError("watch_9"), "watch_not_found"],
      [new Error("pg down"), "watch_error"],
    ];
    for (const [thrown, code] of cases) {
      const { watchTasks } = tools(
        CTX,
        fakeWatchService({ watchTasks: vi.fn().mockRejectedValue(thrown) }),
      );
      const res = await watchTasks.handler({ task_ids: ["task_1"] });
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe(code);
      expect(res.content.message).toBe(thrown.message);
    }
  });

  it("stringifies a non-Error throw into the catch-all code", async () => {
    const { watchTasks } = tools(
      CTX,
      fakeWatchService({ watchTasks: vi.fn().mockRejectedValue("just a string") }),
    );
    const res = await watchTasks.handler({ task_ids: ["task_1"] });
    expect(res.content).toMatchObject({ error: "watch_error", message: "just a string" });
  });
});

describe("unwatch handler", () => {
  it("cancels the watch scoped to the calling agent", async () => {
    const watchService = fakeWatchService();
    const { unwatch } = tools(CTX, watchService);

    const res = await unwatch.handler({ watch_id: "watch_1" });
    expect(res).toEqual({ content: { ok: true } });
    expect(watchService.unwatch).toHaveBeenCalledWith({
      callerAgentId: "agent_a",
      watchId: "watch_1",
    });
  });

  it("rejects a missing, empty or non-string watch_id", async () => {
    const watchService = fakeWatchService();
    const { unwatch } = tools(CTX, watchService);

    for (const input of [{}, { watch_id: "" }, { watch_id: 7 }]) {
      const res = await unwatch.handler(input);
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe("watch_validation");
    }
    expect(watchService.unwatch).not.toHaveBeenCalled();
  });

  it("maps a not-found watch to watch_not_found", async () => {
    const { unwatch } = tools(
      CTX,
      fakeWatchService({ unwatch: vi.fn().mockRejectedValue(new WatchNotFoundError("watch_9")) }),
    );
    const res = await unwatch.handler({ watch_id: "watch_9" });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("watch_not_found");
  });

  it("maps an already-fired watch to watch_validation", async () => {
    const { unwatch } = tools(
      CTX,
      fakeWatchService({
        unwatch: vi.fn().mockRejectedValue(new WatchValidationError("already fired")),
      }),
    );
    const res = await unwatch.handler({ watch_id: "watch_9" });
    expect(res.content).toMatchObject({ error: "watch_validation", message: "already fired" });
  });

  it("does not need a session context (unwatch is agent-scoped)", async () => {
    const watchService = fakeWatchService();
    const { unwatch } = tools({ agentId: "agent_a" }, watchService);

    const res = await unwatch.handler({ watch_id: "watch_1" });
    expect(res).toEqual({ content: { ok: true } });
  });
});
