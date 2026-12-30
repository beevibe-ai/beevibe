import { describe, expect, it, vi } from "vitest";
import { TASK_WATCH_MODES } from "@beevibe/core";
import {
  WatchAuthError,
  WatchNotFoundError,
  WatchValidationError,
  type WatchService,
} from "@beevibe/core/services/watch-service";
import { buildWatchTools, type WatchToolContext } from "./watch.js";
import type { AgentTool } from "./types.js";

/**
 * watch_tasks + unwatch are the agent-facing half of the task-completion
 * wake-up. WatchService does the auth check and the state machine; this
 * module owns the parts that only exist at the tool boundary:
 *
 *   - coercing `task_ids` out of an untyped array (agents have sent
 *     numbers and nulls in there), and refusing when nothing survives;
 *   - defaulting `mode` to "all" rather than passing an unknown mode
 *     down to the service;
 *   - refusing when there's no session context, because a watch with no
 *     waiter can never be delivered;
 *   - collapsing four WatchService error classes onto four stable error
 *     codes the agent branches on.
 *
 * Get the last one wrong and an auth refusal reads to the agent as a
 * transient failure it should retry, so each class is pinned separately.
 */

const CTX: WatchToolContext = { agentId: "agent_caller", sessionId: "sess_1" };

function fakeWatchService(
  opts: { throws?: unknown; firedImmediately?: boolean } = {},
): WatchService {
  return {
    watchTasks: vi.fn(async () => {
      if ("throws" in opts) throw opts.throws;
      return {
        watchId: "watch_1",
        firedImmediately: opts.firedImmediately ?? false,
      };
    }),
    unwatch: vi.fn(async () => {
      if ("throws" in opts) throw opts.throws;
    }),
  } as unknown as WatchService;
}

function tools(
  ctx: WatchToolContext = CTX,
  service: WatchService = fakeWatchService(),
): { watchTasks: AgentTool; unwatch: AgentTool; service: WatchService } {
  const built = buildWatchTools(ctx, { watchService: service });
  return { watchTasks: built[0]!, unwatch: built[1]!, service };
}

describe("buildWatchTools", () => {
  it("returns watch_tasks then unwatch", () => {
    const built = buildWatchTools(CTX, { watchService: fakeWatchService() });
    expect(built.map((t) => t.name)).toEqual(["watch_tasks", "unwatch"]);
  });

  it("sources the mode enum from the core constant", () => {
    const { watchTasks } = tools();
    const schema = watchTasks.schema as {
      required: string[];
      properties: { mode: { enum: string[] }; task_ids: { minItems: number } };
    };
    expect(schema.required).toEqual(["task_ids"]);
    expect(schema.properties.mode.enum).toEqual([...TASK_WATCH_MODES]);
    expect(schema.properties.task_ids.minItems).toBe(1);
  });

  it("documents both fire modes and the one-shot contract", () => {
    const { watchTasks, unwatch } = tools();
    expect(watchTasks.description).toContain("one-shot");
    expect(watchTasks.description).toContain("fired_immediately");
    expect(unwatch.description).toContain("Idempotent");
  });
});

describe("watch_tasks", () => {
  describe("task_ids validation", () => {
    it.each([
      ["missing", {}],
      ["an empty array", { task_ids: [] }],
      ["not an array", { task_ids: "task_1" }],
      ["null", { task_ids: null }],
      ["an array of only non-strings", { task_ids: [1, null, { id: "x" }] }],
    ])("refuses %s task_ids", async (_label, input) => {
      const { watchTasks, service } = tools();
      const res = await watchTasks.handler(input);
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe("watch_validation");
      expect(res.content.message).toContain("task_ids");
      expect(service.watchTasks).not.toHaveBeenCalled();
    });

    it("keeps the string entries and drops the rest from a mixed array", async () => {
      const { watchTasks, service } = tools();
      const res = await watchTasks.handler({
        task_ids: ["task_1", 7, null, "task_2", undefined],
      });
      expect(res.isError).toBeUndefined();
      expect(vi.mocked(service.watchTasks).mock.calls[0]![0].taskIds).toEqual([
        "task_1",
        "task_2",
      ]);
    });

    it("checks task_ids before session context, so the message names the real fault", async () => {
      const { watchTasks } = tools({ agentId: "agent_caller" });
      const res = await watchTasks.handler({ task_ids: [] });
      expect(res.content.message).toContain("task_ids");
    });
  });

  describe("session context", () => {
    it("refuses when there is no session id to identify the waiter", async () => {
      const { watchTasks, service } = tools({ agentId: "agent_caller" });
      const res = await watchTasks.handler({ task_ids: ["task_1"] });
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe("watch_validation");
      expect(res.content.message).toContain("session context");
      expect(service.watchTasks).not.toHaveBeenCalled();
    });

    it("refuses an empty-string session id too", async () => {
      const { watchTasks } = tools({ agentId: "agent_caller", sessionId: "" });
      const res = await watchTasks.handler({ task_ids: ["task_1"] });
      expect(res.content.message).toContain("session context");
    });
  });

  describe("mode", () => {
    it.each([...TASK_WATCH_MODES])("passes mode=%s through", async (mode) => {
      const { watchTasks, service } = tools();
      await watchTasks.handler({ task_ids: ["task_1"], mode });
      expect(vi.mocked(service.watchTasks).mock.calls[0]![0].mode).toBe(mode);
    });

    it.each([
      ["absent", undefined],
      ["an unknown string", "first"],
      ["a number", 1],
      ["null", null],
    ])("defaults to 'all' when mode is %s", async (_label, mode) => {
      const { watchTasks, service } = tools();
      await watchTasks.handler({
        task_ids: ["task_1"],
        ...(mode === undefined ? {} : { mode }),
      });
      expect(vi.mocked(service.watchTasks).mock.calls[0]![0].mode).toBe("all");
    });
  });

  describe("reason", () => {
    it("trims a supplied reason", async () => {
      const { watchTasks, service } = tools();
      await watchTasks.handler({ task_ids: ["task_1"], reason: "  need the diff  " });
      expect(vi.mocked(service.watchTasks).mock.calls[0]![0].reason).toBe(
        "need the diff",
      );
    });

    it.each([
      ["absent", undefined],
      ["empty", ""],
      ["whitespace only", "   "],
      ["a number", 5],
    ])("omits a %s reason", async (_label, reason) => {
      const { watchTasks, service } = tools();
      await watchTasks.handler({
        task_ids: ["task_1"],
        ...(reason === undefined ? {} : { reason }),
      });
      expect(vi.mocked(service.watchTasks).mock.calls[0]![0].reason).toBeUndefined();
    });
  });

  describe("success", () => {
    it("returns the watch id and a false fired_immediately for a pending watch", async () => {
      const { watchTasks } = tools();
      const res = await watchTasks.handler({ task_ids: ["task_1"] });
      expect(res.isError).toBeUndefined();
      expect(res.content).toEqual({ watch_id: "watch_1", fired_immediately: false });
    });

    it("reports fired_immediately when the condition was already met", async () => {
      const { watchTasks } = tools(CTX, fakeWatchService({ firedImmediately: true }));
      const res = await watchTasks.handler({ task_ids: ["task_1"] });
      expect(res.content.fired_immediately).toBe(true);
    });

    it("forwards the caller identity from context, not from the input", async () => {
      const { watchTasks, service } = tools();
      await watchTasks.handler({
        task_ids: ["task_1"],
        // An agent trying to register a watch as someone else must be ignored.
        callerAgentId: "agent_other",
        callerSessionId: "sess_other",
      });
      const call = vi.mocked(service.watchTasks).mock.calls[0]![0];
      expect(call.callerAgentId).toBe("agent_caller");
      expect(call.callerSessionId).toBe("sess_1");
    });
  });
});

describe("unwatch", () => {
  it.each([
    ["missing", {}],
    ["empty", { watch_id: "" }],
    ["a number", { watch_id: 7 }],
    ["null", { watch_id: null }],
  ])("refuses %s watch_id", async (_label, input) => {
    const { unwatch, service } = tools();
    const res = await unwatch.handler(input);
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("watch_validation");
    expect(res.content.message).toContain("watch_id");
    expect(service.unwatch).not.toHaveBeenCalled();
  });

  it("returns ok and forwards the caller agent id", async () => {
    const { unwatch, service } = tools();
    const res = await unwatch.handler({ watch_id: "watch_1" });
    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual({ ok: true });
    expect(service.unwatch).toHaveBeenCalledWith({
      callerAgentId: "agent_caller",
      watchId: "watch_1",
    });
  });

  it("works without a session id, unlike watch_tasks", async () => {
    const { unwatch } = tools({ agentId: "agent_caller" });
    const res = await unwatch.handler({ watch_id: "watch_1" });
    expect(res.content).toEqual({ ok: true });
  });
});

describe("error mapping", () => {
  const cases: Array<[string, unknown, string]> = [
    ["WatchAuthError", new WatchAuthError("not your task"), "watch_auth"],
    [
      "WatchValidationError",
      new WatchValidationError("bad mode"),
      "watch_validation",
    ],
    ["WatchNotFoundError", new WatchNotFoundError("watch_9"), "watch_not_found"],
    ["a plain Error", new Error("connection terminated"), "watch_error"],
  ];

  it.each(cases)("maps %s to %s on watch_tasks", async (_label, thrown, code) => {
    const { watchTasks } = tools(CTX, fakeWatchService({ throws: thrown }));
    const res = await watchTasks.handler({ task_ids: ["task_1"] });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe(code);
    expect(res.content.message).toBe((thrown as Error).message);
  });

  it.each(cases)("maps %s to %s on unwatch", async (_label, thrown, code) => {
    const { unwatch } = tools(CTX, fakeWatchService({ throws: thrown }));
    const res = await unwatch.handler({ watch_id: "watch_1" });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe(code);
  });

  it.each([
    ["a string", "kaboom", "kaboom"],
    ["undefined", undefined, "undefined"],
  ])("stringifies %s thrown from the service", async (_label, thrown, message) => {
    const { watchTasks } = tools(CTX, fakeWatchService({ throws: thrown }));
    const res = await watchTasks.handler({ task_ids: ["task_1"] });
    expect(res.content.error).toBe("watch_error");
    expect(res.content.message).toBe(message);
  });

  it("keeps the auth refusal distinct from the generic failure", async () => {
    // Both are Errors; only the subclass check separates them. If the
    // instanceof ladder ever reorders, an auth refusal would surface as
    // watch_error and the agent would retry a call it can never make.
    const auth = tools(CTX, fakeWatchService({ throws: new WatchAuthError("no") }));
    const generic = tools(CTX, fakeWatchService({ throws: new Error("no") }));
    const a = await auth.watchTasks.handler({ task_ids: ["task_1"] });
    const g = await generic.watchTasks.handler({ task_ids: ["task_1"] });
    expect(a.content.error).toBe("watch_auth");
    expect(g.content.error).toBe("watch_error");
  });
});
