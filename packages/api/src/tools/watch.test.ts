/**
 * Tests for the `watch_tasks` + `unwatch` MCP tools.
 *
 * Both are thin adapters over WatchService: the service owns the auth
 * check, the insert, the already-terminal race and the unwatch state
 * machine. What lives *here* — and so is what these tests pin — is the
 * input coercion (which ids survive, what `mode` defaults to, when a
 * blank reason is dropped), the session-context guard, and the mapping
 * from the service's four error classes onto stable `error` codes the
 * calling agent branches on.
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

const AGENT_ID = "agt_caller";
const SESSION_ID = "sess_abc123abc123";

interface Harness {
  watchTasks: ReturnType<typeof vi.fn>;
  unwatch: ReturnType<typeof vi.fn>;
  tools: AgentTool[];
}

function harness(
  ctx: Partial<WatchToolContext> = {},
  impl: { watchTasks?: () => unknown; unwatch?: () => unknown } = {},
): Harness {
  const watchTasks = vi.fn(
    impl.watchTasks ?? (async () => ({ watchId: "tw_1", firedImmediately: false })),
  );
  const unwatch = vi.fn(impl.unwatch ?? (async () => undefined));
  const tools = buildWatchTools(
    { agentId: AGENT_ID, sessionId: SESSION_ID, ...ctx },
    { watchService: { watchTasks, unwatch } as unknown as WatchService },
  );
  return { watchTasks, unwatch, tools };
}

const watchTool = (h: Harness): AgentTool => h.tools[0]!;
const unwatchTool = (h: Harness): AgentTool => h.tools[1]!;

describe("buildWatchTools — tool definitions", () => {
  it("returns watch_tasks then unwatch, in that order", () => {
    const h = harness();
    expect(h.tools.map((t) => t.name)).toEqual(["watch_tasks", "unwatch"]);
  });

  it("advertises task_ids as the only required watch_tasks input", () => {
    const schema = watchTool(harness()).schema as { required: string[] };
    expect(schema.required).toEqual(["task_ids"]);
  });

  // The enum is generated from TASK_WATCH_MODES, so the agent-facing
  // contract can't drift from the domain constant.
  it("offers exactly the domain's watch modes", () => {
    const schema = watchTool(harness()).schema as {
      properties: { mode: { enum: string[] } };
    };
    expect(schema.properties.mode.enum).toEqual(["all", "any"]);
  });

  it("advertises watch_id as the only required unwatch input", () => {
    const schema = unwatchTool(harness()).schema as { required: string[] };
    expect(schema.required).toEqual(["watch_id"]);
  });
});

describe("watch_tasks — input handling", () => {
  it("forwards caller identity, ids and mode to the service", async () => {
    const h = harness();
    await watchTool(h).handler({ task_ids: ["tsk_1", "tsk_2"], mode: "any" });
    expect(h.watchTasks).toHaveBeenCalledWith({
      callerAgentId: AGENT_ID,
      callerSessionId: SESSION_ID,
      taskIds: ["tsk_1", "tsk_2"],
      mode: "any",
      reason: undefined,
    });
  });

  it("defaults mode to 'all' when omitted", async () => {
    const h = harness();
    await watchTool(h).handler({ task_ids: ["tsk_1"] });
    expect(h.watchTasks.mock.calls[0]![0]).toMatchObject({ mode: "all" });
  });

  it.each([
    ["an unknown string", "first"],
    ["a non-string", 1],
    ["null", null],
  ])("falls back to 'all' for %s mode", async (_label, mode) => {
    const h = harness();
    await watchTool(h).handler({ task_ids: ["tsk_1"], mode });
    expect(h.watchTasks.mock.calls[0]![0]).toMatchObject({ mode: "all" });
  });

  it("drops non-string entries from task_ids", async () => {
    const h = harness();
    await watchTool(h).handler({ task_ids: ["tsk_1", 2, null, "tsk_3", undefined] });
    expect(h.watchTasks.mock.calls[0]![0]).toMatchObject({
      taskIds: ["tsk_1", "tsk_3"],
    });
  });

  it("trims a reason and passes it through", async () => {
    const h = harness();
    await watchTool(h).handler({ task_ids: ["tsk_1"], reason: "  need the build  " });
    expect(h.watchTasks.mock.calls[0]![0]).toMatchObject({ reason: "need the build" });
  });

  it.each([
    ["whitespace-only", "   "],
    ["empty", ""],
    ["a non-string", 5],
  ])("drops a %s reason", async (_label, reason) => {
    const h = harness();
    await watchTool(h).handler({ task_ids: ["tsk_1"], reason });
    expect(h.watchTasks.mock.calls[0]![0]).toMatchObject({ reason: undefined });
  });
});

describe("watch_tasks — guards", () => {
  it.each([
    ["an empty array", []],
    ["an array with no strings", [1, null]],
    ["a non-array", "tsk_1"],
    ["omitted", undefined],
  ])("rejects task_ids given as %s without calling the service", async (_l, task_ids) => {
    const h = harness();
    const res = await watchTool(h).handler({ task_ids });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("watch_validation");
    expect(h.watchTasks).not.toHaveBeenCalled();
  });

  // Without a session id the service can't identify the waiter, so the
  // adapter refuses rather than letting it throw deeper in.
  it("refuses when there is no session context", async () => {
    const h = harness({ sessionId: undefined });
    const res = await watchTool(h).handler({ task_ids: ["tsk_1"] });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({
      error: "watch_validation",
      message: "watch_tasks must be called inside a session context",
    });
    expect(h.watchTasks).not.toHaveBeenCalled();
  });

  it("checks task_ids before the session guard", async () => {
    // Both are wrong; the id complaint is the more actionable one.
    const h = harness({ sessionId: undefined });
    const res = await watchTool(h).handler({ task_ids: [] });
    expect(res.content.message).toContain("non-empty array");
  });
});

describe("watch_tasks — result", () => {
  it("maps the service result onto the agent-facing keys", async () => {
    const h = harness(
      {},
      { watchTasks: async () => ({ watchId: "tw_42", firedImmediately: false }) },
    );
    const res = await watchTool(h).handler({ task_ids: ["tsk_1"] });
    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual({ watch_id: "tw_42", fired_immediately: false });
  });

  it("reports fired_immediately for an already-terminal task set", async () => {
    const h = harness(
      {},
      { watchTasks: async () => ({ watchId: "tw_7", firedImmediately: true }) },
    );
    const res = await watchTool(h).handler({ task_ids: ["tsk_done"] });
    expect(res.content).toEqual({ watch_id: "tw_7", fired_immediately: true });
  });
});

describe("unwatch", () => {
  it("forwards the watch id and caller to the service", async () => {
    const h = harness();
    const res = await unwatchTool(h).handler({ watch_id: "tw_1" });
    expect(h.unwatch).toHaveBeenCalledWith({
      callerAgentId: AGENT_ID,
      watchId: "tw_1",
    });
    expect(res.content).toEqual({ ok: true });
    expect(res.isError).toBeUndefined();
  });

  it.each([
    ["empty", ""],
    ["a non-string", 12],
    ["omitted", undefined],
  ])("rejects a %s watch_id without calling the service", async (_l, watch_id) => {
    const h = harness();
    const res = await unwatchTool(h).handler({ watch_id });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({
      error: "watch_validation",
      message: "watch_id must be a non-empty string",
    });
    expect(h.unwatch).not.toHaveBeenCalled();
  });
});

/**
 * One shared mapper backs both handlers, so each class is checked on
 * whichever tool can realistically raise it plus a spot-check that the
 * other tool maps identically.
 */
describe("service error mapping", () => {
  it.each([
    ["WatchAuthError", () => new WatchAuthError("not yours"), "watch_auth", "not yours"],
    [
      "WatchValidationError",
      () => new WatchValidationError("task_ids must be non-empty"),
      "watch_validation",
      "task_ids must be non-empty",
    ],
    [
      "WatchNotFoundError",
      () => new WatchNotFoundError("tw_gone"),
      "watch_not_found",
      "task_watch tw_gone not found",
    ],
    [
      "a plain Error",
      () => new Error("connection reset"),
      "watch_error",
      "connection reset",
    ],
  ])("maps %s thrown by watch_tasks", async (_label, make, code, message) => {
    const h = harness(
      {},
      {
        watchTasks: async () => {
          throw make();
        },
      },
    );
    const res = await watchTool(h).handler({ task_ids: ["tsk_1"] });
    expect(res.isError).toBe(true);
    expect(res.content).toEqual({ error: code, message });
  });

  it("stringifies a non-Error thrown by watch_tasks", async () => {
    const h = harness(
      {},
      {
        watchTasks: async () => {
          throw "boom";
        },
      },
    );
    const res = await watchTool(h).handler({ task_ids: ["tsk_1"] });
    expect(res.content).toEqual({ error: "watch_error", message: "boom" });
  });

  it("maps WatchNotFoundError thrown by unwatch", async () => {
    const h = harness(
      {},
      {
        unwatch: async () => {
          throw new WatchNotFoundError("tw_gone");
        },
      },
    );
    const res = await unwatchTool(h).handler({ watch_id: "tw_gone" });
    expect(res.isError).toBe(true);
    expect(res.content).toEqual({
      error: "watch_not_found",
      message: "task_watch tw_gone not found",
    });
  });

  it("maps the already-fired WatchValidationError thrown by unwatch", async () => {
    const h = harness(
      {},
      {
        unwatch: async () => {
          throw new WatchValidationError("watch already fired");
        },
      },
    );
    const res = await unwatchTool(h).handler({ watch_id: "tw_1" });
    expect(res.content).toEqual({
      error: "watch_validation",
      message: "watch already fired",
    });
  });

  it("stringifies a non-Error thrown by unwatch", async () => {
    const h = harness(
      {},
      {
        unwatch: async () => {
          throw 404;
        },
      },
    );
    const res = await unwatchTool(h).handler({ watch_id: "tw_1" });
    expect(res.content).toEqual({ error: "watch_error", message: "404" });
  });
});
