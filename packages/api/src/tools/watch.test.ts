/**
 * Unit tests for the watch_tasks + unwatch MCP tools.
 *
 * Both handlers are thin adapters over WatchService: the service owns the
 * auth check, the insert and the already-terminal race. What lives *here*
 * is input coercion (task_ids filtering, mode defaulting, reason trimming),
 * the session-context guard, and the error-class -> error-code mapping.
 * Those are what these tests pin.
 */

import { describe, expect, it, vi } from "vitest";
import {
  WatchAuthError,
  WatchNotFoundError,
  WatchValidationError,
  type WatchService,
  type WatchTasksInput,
  type WatchTasksResult,
  type UnwatchInput,
} from "@beevibe/core/services/watch-service";
import { buildWatchTools, type WatchToolContext } from "./watch.js";
import type { AgentTool } from "./types.js";

interface Harness {
  watchTasks: AgentTool;
  unwatch: AgentTool;
  watchCalls: WatchTasksInput[];
  unwatchCalls: UnwatchInput[];
}

function harness(
  overrides: {
    ctx?: Partial<WatchToolContext>;
    watchTasksImpl?: (input: WatchTasksInput) => Promise<WatchTasksResult>;
    unwatchImpl?: (input: UnwatchInput) => Promise<void>;
  } = {},
): Harness {
  const watchCalls: WatchTasksInput[] = [];
  const unwatchCalls: UnwatchInput[] = [];

  const watchService = {
    watchTasks: vi.fn(async (input: WatchTasksInput) => {
      watchCalls.push(input);
      if (overrides.watchTasksImpl) return overrides.watchTasksImpl(input);
      return { watchId: "tw_minted", firedImmediately: false };
    }),
    unwatch: vi.fn(async (input: UnwatchInput) => {
      unwatchCalls.push(input);
      if (overrides.unwatchImpl) return overrides.unwatchImpl(input);
    }),
  } as unknown as WatchService;

  const tools = buildWatchTools(
    { agentId: "agent_caller", sessionId: "sess_caller", ...overrides.ctx },
    { watchService },
  );
  const watchTasks = tools.find((t) => t.name === "watch_tasks");
  const unwatch = tools.find((t) => t.name === "unwatch");
  if (!watchTasks || !unwatch) throw new Error("tool not built");
  return { watchTasks, unwatch, watchCalls, unwatchCalls };
}

describe("buildWatchTools", () => {
  it("builds watch_tasks and unwatch, in that order", () => {
    const { watchTasks, unwatch } = harness();
    expect(watchTasks.name).toBe("watch_tasks");
    expect(unwatch.name).toBe("unwatch");
  });

  it("advertises both watch modes in the watch_tasks schema", () => {
    const { watchTasks } = harness();
    const props = watchTasks.schema.properties as Record<
      string,
      { enum?: string[]; items?: unknown; minItems?: number }
    >;
    expect(props.mode?.enum).toEqual(["all", "any"]);
    expect(props.task_ids?.minItems).toBe(1);
    expect(watchTasks.schema.required).toEqual(["task_ids"]);
  });
});

describe("watch_tasks handler", () => {
  it("forwards caller identity, task ids, mode and reason to the service", async () => {
    const { watchTasks, watchCalls } = harness();

    const result = await watchTasks.handler({
      task_ids: ["task_a", "task_b"],
      mode: "any",
      reason: "need the first result",
    });

    expect(watchCalls).toHaveLength(1);
    expect(watchCalls[0]).toEqual({
      callerAgentId: "agent_caller",
      callerSessionId: "sess_caller",
      taskIds: ["task_a", "task_b"],
      mode: "any",
      reason: "need the first result",
    });
    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual({
      watch_id: "tw_minted",
      fired_immediately: false,
    });
  });

  it("defaults mode to 'all' when omitted", async () => {
    const { watchTasks, watchCalls } = harness();
    await watchTasks.handler({ task_ids: ["task_a"] });
    expect(watchCalls[0]?.mode).toBe("all");
  });

  it("defaults mode to 'all' when the value is not a known mode", async () => {
    const { watchTasks, watchCalls } = harness();
    await watchTasks.handler({ task_ids: ["task_a"], mode: "sometimes" });
    expect(watchCalls[0]?.mode).toBe("all");
  });

  it("trims reason and drops it when blank", async () => {
    const { watchTasks, watchCalls } = harness();

    await watchTasks.handler({ task_ids: ["task_a"], reason: "  spaced  " });
    expect(watchCalls[0]?.reason).toBe("spaced");

    await watchTasks.handler({ task_ids: ["task_a"], reason: "   " });
    expect(watchCalls[1]?.reason).toBeUndefined();

    await watchTasks.handler({ task_ids: ["task_a"], reason: 42 });
    expect(watchCalls[2]?.reason).toBeUndefined();
  });

  it("filters non-string entries out of task_ids", async () => {
    const { watchTasks, watchCalls } = harness();
    await watchTasks.handler({ task_ids: ["task_a", 7, null, "task_b"] });
    expect(watchCalls[0]?.taskIds).toEqual(["task_a", "task_b"]);
  });

  it("reports fired_immediately straight from the service", async () => {
    const { watchTasks } = harness({
      watchTasksImpl: async () => ({
        watchId: "tw_race",
        firedImmediately: true,
      }),
    });

    const result = await watchTasks.handler({ task_ids: ["task_done"] });

    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual({
      watch_id: "tw_race",
      fired_immediately: true,
    });
  });

  it("rejects a missing task_ids array without calling the service", async () => {
    const { watchTasks, watchCalls } = harness();
    const result = await watchTasks.handler({});
    expect(result.isError).toBe(true);
    expect(result.content).toMatchObject({ error: "watch_validation" });
    expect(watchCalls).toHaveLength(0);
  });

  it("rejects a task_ids array that holds no strings", async () => {
    const { watchTasks, watchCalls } = harness();
    const result = await watchTasks.handler({ task_ids: [1, 2, 3] });
    expect(result.isError).toBe(true);
    expect(result.content).toMatchObject({ error: "watch_validation" });
    expect(watchCalls).toHaveLength(0);
  });

  it("rejects a non-array task_ids", async () => {
    const { watchTasks, watchCalls } = harness();
    const result = await watchTasks.handler({ task_ids: "task_a" });
    expect(result.isError).toBe(true);
    expect(result.content).toMatchObject({ error: "watch_validation" });
    expect(watchCalls).toHaveLength(0);
  });

  it("refuses to register a watch outside a session context", async () => {
    const { watchTasks, watchCalls } = harness({ ctx: { sessionId: undefined } });

    const result = await watchTasks.handler({ task_ids: ["task_a"] });

    expect(result.isError).toBe(true);
    expect(result.content).toMatchObject({
      error: "watch_validation",
      message: "watch_tasks must be called inside a session context",
    });
    expect(watchCalls).toHaveLength(0);
  });

  it.each([
    [new WatchAuthError("not yours"), "watch_auth"],
    [new WatchValidationError("bad ids"), "watch_validation"],
    [new WatchNotFoundError("gone"), "watch_not_found"],
    [new Error("pool exploded"), "watch_error"],
  ])("maps %s to a coded tool error", async (thrown, code) => {
    const { watchTasks } = harness({
      watchTasksImpl: async () => {
        throw thrown;
      },
    });

    const result = await watchTasks.handler({ task_ids: ["task_a"] });

    expect(result.isError).toBe(true);
    expect(result.content).toMatchObject({
      error: code,
      message: (thrown as Error).message,
    });
  });

  it("stringifies a non-Error throw", async () => {
    const { watchTasks } = harness({
      watchTasksImpl: async () => {
        throw "plain string";
      },
    });

    const result = await watchTasks.handler({ task_ids: ["task_a"] });

    expect(result.isError).toBe(true);
    expect(result.content).toMatchObject({
      error: "watch_error",
      message: "plain string",
    });
  });
});

describe("unwatch handler", () => {
  it("forwards the caller agent and watch id", async () => {
    const { unwatch, unwatchCalls } = harness();

    const result = await unwatch.handler({ watch_id: "tw_1" });

    expect(unwatchCalls).toEqual([
      { callerAgentId: "agent_caller", watchId: "tw_1" },
    ]);
    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual({ ok: true });
  });

  it("rejects a missing or non-string watch_id without calling the service", async () => {
    const { unwatch, unwatchCalls } = harness();

    for (const input of [{}, { watch_id: "" }, { watch_id: 7 }]) {
      const result = await unwatch.handler(input);
      expect(result.isError).toBe(true);
      expect(result.content).toMatchObject({
        error: "watch_validation",
        message: "watch_id must be a non-empty string",
      });
    }
    expect(unwatchCalls).toHaveLength(0);
  });

  it("maps a service auth failure to watch_auth", async () => {
    const { unwatch } = harness({
      unwatchImpl: async () => {
        throw new WatchAuthError("someone else's watch");
      },
    });

    const result = await unwatch.handler({ watch_id: "tw_other" });

    expect(result.isError).toBe(true);
    expect(result.content).toMatchObject({
      error: "watch_auth",
      message: "someone else's watch",
    });
  });

  it("maps a not-found watch to watch_not_found", async () => {
    const { unwatch } = harness({
      unwatchImpl: async () => {
        throw new WatchNotFoundError("no such watch");
      },
    });

    const result = await unwatch.handler({ watch_id: "tw_ghost" });

    expect(result.isError).toBe(true);
    expect(result.content).toMatchObject({ error: "watch_not_found" });
  });

  it("is idempotent from the tool's side — a resolving service always yields ok", async () => {
    const { unwatch } = harness({ unwatchImpl: async () => undefined });

    const first = await unwatch.handler({ watch_id: "tw_1" });
    const second = await unwatch.handler({ watch_id: "tw_1" });

    expect(first.content).toEqual({ ok: true });
    expect(second.content).toEqual({ ok: true });
  });
});
