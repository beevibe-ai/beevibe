import { describe, expect, it, vi } from "vitest";
import {
  WatchAuthError,
  WatchNotFoundError,
  WatchValidationError,
  type WatchService,
  type WatchTasksInput,
  type WatchTasksResult,
} from "@beevibe/core/services/watch-service";
import { buildWatchTools, type WatchToolContext } from "./watch.js";
import type { AgentTool } from "./types.js";

/**
 * watch.ts is a thin adapter over WatchService: the service owns the
 * auth check, the insert and the already-terminal race. What lives
 * *here* — and so what these tests pin — is the input coercion between
 * the MCP wire shape and `WatchTasksInput`, plus the error-class →
 * error-code mapping the calling agent branches on.
 *
 * The service is faked rather than driven through Postgres: every
 * branch under test is reached before the service is consulted, or is
 * about what the adapter does with what the service threw.
 */

interface FakeWatch {
  service: WatchService;
  watchTasks: ReturnType<typeof vi.fn>;
  unwatch: ReturnType<typeof vi.fn>;
}

function fakeWatchService(overrides?: {
  watchTasks?: (input: WatchTasksInput) => Promise<WatchTasksResult>;
  unwatch?: () => Promise<void>;
}): FakeWatch {
  const watchTasks = vi.fn(
    overrides?.watchTasks ??
      (async () => ({ watchId: "tw_default", firedImmediately: false })),
  );
  const unwatch = vi.fn(overrides?.unwatch ?? (async () => {}));
  return {
    service: { watchTasks, unwatch } as unknown as WatchService,
    watchTasks,
    unwatch,
  };
}

const CTX: WatchToolContext = { agentId: "ag_caller", sessionId: "sess_1" };

/** First argument the spy was called with, asserting it was called. */
function firstArg<T>(fn: ReturnType<typeof vi.fn>): T {
  const call = fn.mock.calls[0];
  if (!call) throw new Error("expected the spy to have been called");
  return call[0] as T;
}

function tools(
  fake: FakeWatch,
  ctx: WatchToolContext = CTX,
): { watchTasks: AgentTool; unwatch: AgentTool } {
  const built = buildWatchTools(ctx, { watchService: fake.service });
  const watchTasks = built.find((t) => t.name === "watch_tasks");
  const unwatch = built.find((t) => t.name === "unwatch");
  if (!watchTasks || !unwatch) throw new Error("expected both watch tools");
  return { watchTasks, unwatch };
}

describe("buildWatchTools", () => {
  it("exposes exactly watch_tasks and unwatch", () => {
    const built = buildWatchTools(CTX, { watchService: fakeWatchService().service });
    expect(built.map((t) => t.name)).toEqual(["watch_tasks", "unwatch"]);
  });

  it("advertises both fire modes in the watch_tasks schema", () => {
    const { watchTasks } = tools(fakeWatchService());
    const props = watchTasks.schema.properties as Record<
      string,
      { enum?: string[] } | undefined
    >;
    // The enum is the agent-facing contract for the fire condition —
    // dropping a mode here silently narrows what agents can ask for.
    expect(props.mode?.enum).toEqual(["all", "any"]);
    expect(watchTasks.schema.required).toEqual(["task_ids"]);
  });
});

describe("watch_tasks handler", () => {
  it("forwards caller identity, ids, mode and reason to the service", async () => {
    const fake = fakeWatchService({
      watchTasks: async () => ({ watchId: "tw_7", firedImmediately: false }),
    });
    const { watchTasks } = tools(fake);

    const res = await watchTasks.handler({
      task_ids: ["t_1", "t_2"],
      mode: "any",
      reason: "  need the first result  ",
    });

    expect(fake.watchTasks).toHaveBeenCalledWith({
      callerAgentId: "ag_caller",
      callerSessionId: "sess_1",
      taskIds: ["t_1", "t_2"],
      mode: "any",
      // Trimmed — the reason is replayed into the wake intent, so
      // stray whitespace would show up in the agent's next prompt.
      reason: "need the first result",
    });
    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual({ watch_id: "tw_7", fired_immediately: false });
  });

  it("surfaces fired_immediately when the condition was already met", async () => {
    const fake = fakeWatchService({
      watchTasks: async () => ({ watchId: "tw_now", firedImmediately: true }),
    });
    const { watchTasks } = tools(fake);

    const res = await watchTasks.handler({ task_ids: ["t_done"] });

    expect(res.content).toEqual({ watch_id: "tw_now", fired_immediately: true });
  });

  it("defaults mode to 'all' when omitted or not a known mode", async () => {
    const fake = fakeWatchService();
    const { watchTasks } = tools(fake);

    await watchTasks.handler({ task_ids: ["t_1"] });
    await watchTasks.handler({ task_ids: ["t_1"], mode: "eventually" });
    await watchTasks.handler({ task_ids: ["t_1"], mode: 42 });

    for (const call of fake.watchTasks.mock.calls) {
      expect(call[0].mode).toBe("all");
    }
  });

  it("drops non-string entries from task_ids", async () => {
    const fake = fakeWatchService();
    const { watchTasks } = tools(fake);

    await watchTasks.handler({ task_ids: ["t_1", 7, null, "t_2", { id: "t_3" }] });

    expect(firstArg<WatchTasksInput>(fake.watchTasks).taskIds).toEqual([
      "t_1",
      "t_2",
    ]);
  });

  it("omits reason when blank or not a string", async () => {
    const fake = fakeWatchService();
    const { watchTasks } = tools(fake);

    await watchTasks.handler({ task_ids: ["t_1"], reason: "   " });
    await watchTasks.handler({ task_ids: ["t_1"], reason: 5 });

    for (const call of fake.watchTasks.mock.calls) {
      expect(call[0].reason).toBeUndefined();
    }
  });

  it("rejects an empty or non-array task_ids without calling the service", async () => {
    const fake = fakeWatchService();
    const { watchTasks } = tools(fake);

    for (const input of [{ task_ids: [] }, { task_ids: "t_1" }, {}, { task_ids: [7] }]) {
      const res = await watchTasks.handler(input);
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe("watch_validation");
      expect(res.content.message).toMatch(/non-empty array/);
    }
    expect(fake.watchTasks).not.toHaveBeenCalled();
  });

  it("refuses to register a watch with no session to wake", async () => {
    const fake = fakeWatchService();
    // No sessionId: the service could not identify the waiter, so the
    // adapter has to stop before the insert rather than orphan a watch.
    const { watchTasks } = tools(fake, { agentId: "ag_caller" });

    const res = await watchTasks.handler({ task_ids: ["t_1"] });

    expect(res.isError).toBe(true);
    expect(res.content).toEqual({
      error: "watch_validation",
      message: "watch_tasks must be called inside a session context",
    });
    expect(fake.watchTasks).not.toHaveBeenCalled();
  });

  it("validates task_ids before the session check", async () => {
    // Ordering matters for the agent's debugging loop: the more
    // specific complaint should win over the ambient one.
    const fake = fakeWatchService();
    const { watchTasks } = tools(fake, { agentId: "ag_caller" });

    const res = await watchTasks.handler({ task_ids: [] });

    expect(res.content.message).toMatch(/non-empty array/);
  });
});

describe("unwatch handler", () => {
  it("cancels the named watch for the calling agent", async () => {
    const fake = fakeWatchService();
    const { unwatch } = tools(fake);

    const res = await unwatch.handler({ watch_id: "tw_7" });

    expect(fake.unwatch).toHaveBeenCalledWith({
      callerAgentId: "ag_caller",
      watchId: "tw_7",
    });
    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual({ ok: true });
  });

  it("rejects a missing or non-string watch_id without calling the service", async () => {
    const fake = fakeWatchService();
    const { unwatch } = tools(fake);

    for (const input of [{}, { watch_id: "" }, { watch_id: 7 }]) {
      const res = await unwatch.handler(input);
      expect(res.isError).toBe(true);
      expect(res.content).toEqual({
        error: "watch_validation",
        message: "watch_id must be a non-empty string",
      });
    }
    expect(fake.unwatch).not.toHaveBeenCalled();
  });
});

describe("service error mapping", () => {
  // Each error class carries a distinct code because agents branch on
  // it: auth means "not yours", not_found means "already gone".
  const cases: Array<[string, Error, string]> = [
    ["auth", new WatchAuthError("task t_1 is not in your chain"), "watch_auth"],
    ["validation", new WatchValidationError("task_ids must be non-empty"), "watch_validation"],
    ["not found", new WatchNotFoundError("tw_gone"), "watch_not_found"],
    ["generic", new Error("pool exhausted"), "watch_error"],
  ];

  for (const [label, err, code] of cases) {
    it(`maps a ${label} failure from watch_tasks to ${code}`, async () => {
      const fake = fakeWatchService({
        watchTasks: async () => {
          throw err;
        },
      });
      const { watchTasks } = tools(fake);

      const res = await watchTasks.handler({ task_ids: ["t_1"] });

      expect(res.isError).toBe(true);
      expect(res.content.error).toBe(code);
      expect(res.content.message).toBe(err.message);
    });

    it(`maps a ${label} failure from unwatch to ${code}`, async () => {
      const fake = fakeWatchService({
        unwatch: async () => {
          throw err;
        },
      });
      const { unwatch } = tools(fake);

      const res = await unwatch.handler({ watch_id: "tw_7" });

      expect(res.isError).toBe(true);
      expect(res.content.error).toBe(code);
    });
  }

  it("stringifies a non-Error throw", async () => {
    const fake = fakeWatchService({
      watchTasks: async () => {
        throw "db offline";
      },
    });
    const { watchTasks } = tools(fake);

    const res = await watchTasks.handler({ task_ids: ["t_1"] });

    expect(res.content).toEqual({ error: "watch_error", message: "db offline" });
  });
});
