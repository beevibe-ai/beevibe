/**
 * Tests for the `watch_tasks` + `unwatch` MCP tools.
 *
 * Both are thin adapters over `WatchService`, so the service itself is
 * stubbed and these tests pin the adapter's own three jobs:
 *
 *   1. input coercion — `task_ids` filtering, mode defaulting, reason
 *      normalisation — all of which happen before the service is asked
 *      to do anything;
 *   2. the session-context guard, since a watch with no waiting session
 *      can never be resumed;
 *   3. the error-class → error-code mapping, which is the agent-facing
 *      wire contract. An agent branches on `error`, so a WatchAuthError
 *      silently degrading to `watch_error` would be a real regression.
 */
import { describe, expect, it, vi } from "vitest";
import {
  WatchAuthError,
  WatchNotFoundError,
  WatchValidationError,
  type WatchService,
} from "@beevibe/core/services/watch-service";
import { buildWatchTools, type WatchToolContext } from "./watch.js";

const AGENT_ID = "agent_caller";
const SESSION_ID = "sess_current";

interface Harness {
  watchTasks: ReturnType<typeof vi.fn>;
  unwatch: ReturnType<typeof vi.fn>;
  watchTool: ReturnType<typeof buildWatchTools>[number];
  unwatchTool: ReturnType<typeof buildWatchTools>[number];
}

function makeTools(ctx: Partial<WatchToolContext> = {}): Harness {
  const watchTasks = vi.fn(async () => ({
    watchId: "watch_abc123456789",
    firedImmediately: false,
  }));
  const unwatch = vi.fn(async () => undefined);
  const watchService = { watchTasks, unwatch } as unknown as WatchService;

  const tools = buildWatchTools(
    { agentId: AGENT_ID, sessionId: SESSION_ID, ...ctx },
    { watchService },
  );
  const watchTool = tools.find((t) => t.name === "watch_tasks")!;
  const unwatchTool = tools.find((t) => t.name === "unwatch")!;
  return { watchTasks, unwatch, watchTool, unwatchTool };
}

describe("buildWatchTools", () => {
  it("returns watch_tasks and unwatch, in that order", () => {
    const tools = buildWatchTools(
      { agentId: AGENT_ID, sessionId: SESSION_ID },
      { watchService: {} as WatchService },
    );
    expect(tools.map((t) => t.name)).toEqual(["watch_tasks", "unwatch"]);
  });

  it("advertises both watch modes in the schema enum", () => {
    const { watchTool } = makeTools();
    const schema = watchTool.schema as {
      properties: { mode: { enum: string[] } };
      required: string[];
    };
    expect(schema.properties.mode.enum).toEqual(
      expect.arrayContaining(["all", "any"]),
    );
    expect(schema.required).toEqual(["task_ids"]);
  });

  it("documents in the description that without it the agent is not re-invoked", () => {
    const { watchTool, unwatchTool } = makeTools();
    // The spawn-prep nudge points agents here for the *how*; this is
    // the sentence that makes them call it before ending a turn.
    expect(watchTool.description).toMatch(/won't be re-invoked/);
    expect(unwatchTool.description).toMatch(/Idempotent/);
  });
});

describe("watch_tasks", () => {
  it("registers a watch and returns the id plus fired_immediately", async () => {
    const { watchTool, watchTasks } = makeTools();
    const res = await watchTool.handler({ task_ids: ["task_1", "task_2"] });

    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual({
      watch_id: "watch_abc123456789",
      fired_immediately: false,
    });
    expect(watchTasks).toHaveBeenCalledWith({
      callerAgentId: AGENT_ID,
      callerSessionId: SESSION_ID,
      taskIds: ["task_1", "task_2"],
      mode: "all",
      reason: undefined,
    });
  });

  it("surfaces fired_immediately when the condition was already met", async () => {
    const { watchTool, watchTasks } = makeTools();
    watchTasks.mockResolvedValueOnce({
      watchId: "watch_zzz999999999",
      firedImmediately: true,
    });
    const res = await watchTool.handler({ task_ids: ["task_1"] });
    expect(res.content.fired_immediately).toBe(true);
  });

  describe("task_ids coercion", () => {
    it("drops non-string entries rather than forwarding them", async () => {
      const { watchTool, watchTasks } = makeTools();
      await watchTool.handler({ task_ids: ["task_1", 42, null, "task_2", {}] });
      expect(
        (watchTasks.mock.calls[0]![0] as { taskIds: string[] }).taskIds,
      ).toEqual(["task_1", "task_2"]);
    });

    it.each([
      ["an empty array", []],
      ["an all-non-string array", [1, 2, null]],
      ["a non-array", "task_1"],
      ["undefined", undefined],
    ])("rejects %s with watch_validation", async (_label, taskIds) => {
      const { watchTool, watchTasks } = makeTools();
      const res = await watchTool.handler({ task_ids: taskIds });
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe("watch_validation");
      expect(res.content.message).toMatch(/non-empty array/);
      expect(watchTasks).not.toHaveBeenCalled();
    });
  });

  describe("mode", () => {
    it("defaults to 'all'", async () => {
      const { watchTool, watchTasks } = makeTools();
      await watchTool.handler({ task_ids: ["task_1"] });
      expect((watchTasks.mock.calls[0]![0] as { mode: string }).mode).toBe("all");
    });

    it("honours an explicit 'any'", async () => {
      const { watchTool, watchTasks } = makeTools();
      await watchTool.handler({ task_ids: ["task_1"], mode: "any" });
      expect((watchTasks.mock.calls[0]![0] as { mode: string }).mode).toBe("any");
    });

    it.each([
      ["an unknown string", "first"],
      ["a non-string", 1],
    ])("falls back to 'all' for %s", async (_label, mode) => {
      const { watchTool, watchTasks } = makeTools();
      await watchTool.handler({ task_ids: ["task_1"], mode });
      expect((watchTasks.mock.calls[0]![0] as { mode: string }).mode).toBe("all");
    });
  });

  describe("reason", () => {
    it("trims a provided reason", async () => {
      const { watchTool, watchTasks } = makeTools();
      await watchTool.handler({
        task_ids: ["task_1"],
        reason: "  waiting on the migration  ",
      });
      expect((watchTasks.mock.calls[0]![0] as { reason?: string }).reason).toBe(
        "waiting on the migration",
      );
    });

    it.each([
      ["whitespace-only", "   "],
      ["empty", ""],
      ["a non-string", 5],
      ["absent", undefined],
    ])("sends undefined for a %s reason", async (_label, reason) => {
      const { watchTool, watchTasks } = makeTools();
      await watchTool.handler({ task_ids: ["task_1"], reason });
      expect(
        (watchTasks.mock.calls[0]![0] as { reason?: string }).reason,
      ).toBeUndefined();
    });
  });

  it("refuses to register without a session id and does not call the service", async () => {
    const { watchTool, watchTasks } = makeTools({ sessionId: undefined });
    const res = await watchTool.handler({ task_ids: ["task_1"] });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("watch_validation");
    expect(res.content.message).toMatch(/inside a session context/);
    expect(watchTasks).not.toHaveBeenCalled();
  });
});

describe("unwatch", () => {
  it("cancels the watch and returns ok", async () => {
    const { unwatchTool, unwatch } = makeTools();
    const res = await unwatchTool.handler({ watch_id: "watch_abc123456789" });
    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual({ ok: true });
    expect(unwatch).toHaveBeenCalledWith({
      callerAgentId: AGENT_ID,
      watchId: "watch_abc123456789",
    });
  });

  it.each([
    ["an empty string", ""],
    ["a non-string", 123],
    ["undefined", undefined],
  ])("rejects %s watch_id with watch_validation", async (_label, watchId) => {
    const { unwatchTool, unwatch } = makeTools();
    const res = await unwatchTool.handler({ watch_id: watchId });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("watch_validation");
    expect(res.content.message).toMatch(/non-empty string/);
    expect(unwatch).not.toHaveBeenCalled();
  });

  it("does not require a session context", async () => {
    const { unwatchTool, unwatch } = makeTools({ sessionId: undefined });
    const res = await unwatchTool.handler({ watch_id: "watch_abc123456789" });
    expect(res.content).toEqual({ ok: true });
    expect(unwatch).toHaveBeenCalledOnce();
  });
});

/**
 * The mapping both tools share. Each service error class has its own
 * agent-visible code; anything else degrades to `watch_error` with the
 * message preserved.
 */
describe("error mapping", () => {
  const cases: [string, unknown, string, string][] = [
    [
      "WatchAuthError",
      new WatchAuthError("task not in your chain"),
      "watch_auth",
      "task not in your chain",
    ],
    [
      "WatchValidationError",
      new WatchValidationError("too many task_ids"),
      "watch_validation",
      "too many task_ids",
    ],
    [
      "WatchNotFoundError",
      new WatchNotFoundError("watch_missing00"),
      "watch_not_found",
      "task_watch watch_missing00 not found",
    ],
    [
      "a plain Error",
      new Error("connection reset"),
      "watch_error",
      "connection reset",
    ],
    ["a thrown string", "boom", "watch_error", "boom"],
  ];

  it.each(cases)(
    "watch_tasks maps %s to %s",
    async (_label, thrown, code, message) => {
      const { watchTool, watchTasks } = makeTools();
      watchTasks.mockRejectedValueOnce(thrown);
      const res = await watchTool.handler({ task_ids: ["task_1"] });
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe(code);
      expect(res.content.message).toBe(message);
    },
  );

  it.each(cases)(
    "unwatch maps %s to %s",
    async (_label, thrown, code, message) => {
      const { unwatchTool, unwatch } = makeTools();
      unwatch.mockRejectedValueOnce(thrown);
      const res = await unwatchTool.handler({ watch_id: "watch_abc123456789" });
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe(code);
      expect(res.content.message).toBe(message);
    },
  );
});
