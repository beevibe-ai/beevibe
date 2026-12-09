/**
 * watch_tasks + unwatch MCP tools — unit tests with vitest fakes (no DB).
 *
 * Both tools are deliberately thin: WatchService owns the auth check,
 * the insert, the already-terminal race fire and the unwatch state
 * machine. What lives *here* is everything the service never sees —
 * and that's exactly what these tests pin:
 *
 *   • Input coercion. `task_ids` arrives as untyped JSON from an MCP
 *     client, so the filter-to-strings step and the non-empty check run
 *     before the service is ever called.
 *   • Mode defaulting. An unrecognized `mode` silently becomes "all"
 *     rather than erroring — "all" is the conservative choice (wait for
 *     everything) and a typo shouldn't drop the agent's wake-up.
 *   • The session-context requirement. Without `ctx.sessionId` there is
 *     no waiter to chain the wake session off, so the handler refuses.
 *   • The error taxonomy. `caughtError` maps four service error classes
 *     to four distinct codes; agents branch on those codes, so a
 *     collapsed mapping is a silent behavior change for every caller.
 *
 * WatchService is faked rather than constructed — the real one needs a
 * Pool plus three repositories, and none of its internals are under
 * test here.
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

const AGENT_ID = "agent_team";
const SESSION_ID = "ses_caller";

function fakeWatchService(overrides: Partial<WatchService> = {}): WatchService {
  return {
    watchTasks: vi.fn(async () => ({
      watchId: "twatch_1",
      firedImmediately: false,
    })),
    unwatch: vi.fn(async () => {}),
    ...overrides,
  } as unknown as WatchService;
}

/**
 * Arguments of the nth call to a mocked function, with the
 * `noUncheckedIndexedAccess` guard done once rather than at every
 * assertion site.
 */
function callArgs<A extends unknown[], R>(fn: (...args: A) => R, n = 0): A {
  const call = vi.mocked(fn).mock.calls[n];
  if (!call) throw new Error(`expected at least ${n + 1} call(s), got none`);
  return call;
}

function build(
  opts: {
    ctx?: Partial<WatchToolContext>;
    service?: Partial<WatchService>;
  } = {},
) {
  const watchService = fakeWatchService(opts.service);
  const tools = buildWatchTools(
    { agentId: AGENT_ID, sessionId: SESSION_ID, ...opts.ctx },
    { watchService },
  );
  const byName = (name: string): AgentTool => {
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw new Error(`no such tool: ${name}`);
    return tool;
  };
  return {
    tools,
    watchService,
    watchTasks: byName("watch_tasks"),
    unwatch: byName("unwatch"),
  };
}

// ── Assembly ─────────────────────────────────────────────────────────────

describe("buildWatchTools", () => {
  it("returns watch_tasks then unwatch, in that order", () => {
    // Order is the agent-facing listing order; registering the canceller
    // first would bury the tool agents actually need.
    expect(build().tools.map((t) => t.name)).toEqual([
      "watch_tasks",
      "unwatch",
    ]);
  });

  it("advertises both watch modes on the schema enum", () => {
    // The enum is generated from TASK_WATCH_MODES; if a mode is added to
    // the domain without surfacing here, agents can't request it.
    const { watchTasks } = build();
    const props = watchTasks.schema.properties as {
      mode: { enum?: string[] };
    };
    expect(props.mode.enum).toEqual(["all", "any"]);
    expect(watchTasks.schema.required).toEqual(["task_ids"]);
  });

  it("tells agents the watch is required to be re-invoked", () => {
    // The nudge in spawn-prep says "call watch_tasks"; the *why* has to
    // be here, at the decide-to-call moment.
    const { watchTasks, unwatch } = build();
    expect(watchTasks.description).toContain("one-shot");
    expect(watchTasks.description).toContain("you won't be re-invoked");
    expect(unwatch.description).toContain("Idempotent");
  });
});

// ── watch_tasks: input coercion ──────────────────────────────────────────

describe("watch_tasks — task_ids validation", () => {
  it.each([
    ["missing", {}],
    ["empty array", { task_ids: [] }],
    ["not an array", { task_ids: "task_1" }],
    ["null", { task_ids: null }],
    ["an array of non-strings", { task_ids: [1, null, { id: "x" }] }],
  ])("rejects %s without calling the service", async (_label, input) => {
    const { watchTasks, watchService } = build();
    const res = await watchTasks.handler(input);
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("watch_validation");
    expect(res.content.message).toContain("non-empty array");
    expect(watchService.watchTasks).not.toHaveBeenCalled();
  });

  it("drops non-string entries and forwards the rest", async () => {
    // A partially-malformed array still carries a usable watch; dropping
    // the junk beats refusing the whole call.
    const { watchTasks, watchService } = build();
    const res = await watchTasks.handler({
      task_ids: ["task_1", 7, "task_2", null],
    });
    expect(res.isError).toBeUndefined();
    expect(
      callArgs(watchService.watchTasks)[0].taskIds,
    ).toEqual(["task_1", "task_2"]);
  });
});

describe("watch_tasks — mode defaulting", () => {
  it.each([
    ["all", "all"],
    ["any", "any"],
  ])("forwards the %s mode verbatim", async (_label, mode) => {
    const { watchTasks, watchService } = build();
    await watchTasks.handler({ task_ids: ["task_1"], mode });
    expect(callArgs(watchService.watchTasks)[0].mode).toBe(mode);
  });

  it.each([
    ["omitted", {}],
    ["an unknown string", { mode: "first" }],
    ["uppercase", { mode: "ALL" }],
    ["a non-string", { mode: 1 }],
  ])("falls back to all when mode is %s", async (_label, extra) => {
    // "all" is the conservative default: a typo shouldn't turn a
    // wait-for-everything into a fire-on-first.
    const { watchTasks, watchService } = build();
    await watchTasks.handler({ task_ids: ["task_1"], ...extra });
    expect(callArgs(watchService.watchTasks)[0].mode).toBe("all");
  });
});

describe("watch_tasks — reason normalization", () => {
  it("trims a reason before it reaches the wake intent", async () => {
    const { watchTasks, watchService } = build();
    await watchTasks.handler({
      task_ids: ["task_1"],
      reason: "  check the migration  ",
    });
    expect(callArgs(watchService.watchTasks)[0].reason).toBe(
      "check the migration",
    );
  });

  it.each([
    ["omitted", {}],
    ["empty", { reason: "" }],
    ["whitespace only", { reason: "   \n " }],
    ["a non-string", { reason: 42 }],
  ])("sends undefined when reason is %s", async (_label, extra) => {
    const { watchTasks, watchService } = build();
    await watchTasks.handler({ task_ids: ["task_1"], ...extra });
    expect(
      callArgs(watchService.watchTasks)[0].reason,
    ).toBeUndefined();
  });
});

describe("watch_tasks — session context requirement", () => {
  it("refuses when there is no beevibe session id", async () => {
    // The wake session chains off the waiter session; with no waiter
    // there is nothing to resume, so this must fail loudly rather than
    // register an unfireable watch.
    const { watchTasks, watchService } = build({ ctx: { sessionId: undefined } });
    const res = await watchTasks.handler({ task_ids: ["task_1"] });
    expect(res.isError).toBe(true);
    expect(res.content).toEqual({
      error: "watch_validation",
      message: "watch_tasks must be called inside a session context",
    });
    expect(watchService.watchTasks).not.toHaveBeenCalled();
  });

  it("checks task_ids before the session context", async () => {
    // Both are validation errors, but the message differs — lock which
    // one the agent sees so the guidance stays actionable.
    const { watchTasks } = build({ ctx: { sessionId: undefined } });
    const res = await watchTasks.handler({ task_ids: [] });
    expect(res.content.message).toContain("non-empty array");
  });
});

// ── watch_tasks: success ─────────────────────────────────────────────────

describe("watch_tasks — success envelope", () => {
  it("forwards the caller identity and returns the service result", async () => {
    const { watchTasks, watchService } = build({
      service: {
        watchTasks: vi.fn(async () => ({
          watchId: "twatch_42",
          firedImmediately: true,
        })),
      },
    });
    const res = await watchTasks.handler({
      task_ids: ["task_1", "task_2"],
      mode: "any",
      reason: "ship it",
    });

    expect(res.isError).toBeUndefined();
    // snake_case on the wire, camelCase in the service — the rename is
    // this layer's job.
    expect(res.content).toEqual({
      watch_id: "twatch_42",
      fired_immediately: true,
    });
    expect(callArgs(watchService.watchTasks)[0]).toEqual({
      callerAgentId: AGENT_ID,
      callerSessionId: SESSION_ID,
      taskIds: ["task_1", "task_2"],
      mode: "any",
      reason: "ship it",
    });
  });

  it("reports fired_immediately false for the ordinary waiting case", async () => {
    const { watchTasks } = build();
    const res = await watchTasks.handler({ task_ids: ["task_1"] });
    expect(res.content.fired_immediately).toBe(false);
  });
});

// ── unwatch ──────────────────────────────────────────────────────────────

describe("unwatch", () => {
  it.each([
    ["missing", {}],
    ["empty", { watch_id: "" }],
    ["a non-string", { watch_id: 7 }],
    ["null", { watch_id: null }],
  ])("rejects a %s watch_id without calling the service", async (_label, input) => {
    const { unwatch, watchService } = build();
    const res = await unwatch.handler(input);
    expect(res.isError).toBe(true);
    expect(res.content).toEqual({
      error: "watch_validation",
      message: "watch_id must be a non-empty string",
    });
    expect(watchService.unwatch).not.toHaveBeenCalled();
  });

  it("returns ok and forwards the caller agent id", async () => {
    const { unwatch, watchService } = build();
    const res = await unwatch.handler({ watch_id: "twatch_1" });
    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual({ ok: true });
    expect(callArgs(watchService.unwatch)[0]).toEqual({
      callerAgentId: AGENT_ID,
      watchId: "twatch_1",
    });
  });

  it("does not trim the id — ids are opaque", async () => {
    // watch_tasks trims free text; an id is matched verbatim so a
    // padded id must reach the service unchanged and 404 there.
    const { unwatch, watchService } = build();
    await unwatch.handler({ watch_id: " twatch_1 " });
    expect(callArgs(watchService.unwatch)[0].watchId).toBe(
      " twatch_1 ",
    );
  });
});

// ── Error taxonomy ───────────────────────────────────────────────────────

describe("service error mapping", () => {
  const cases: Array<[string, () => unknown, string, string]> = [
    [
      "WatchAuthError",
      () => new WatchAuthError("task task_9 is not in your chain"),
      "watch_auth",
      "task task_9 is not in your chain",
    ],
    [
      "WatchValidationError",
      () => new WatchValidationError("task_ids must be unique"),
      "watch_validation",
      "task_ids must be unique",
    ],
    [
      // Constructed from an id, so the message is service-built.
      "WatchNotFoundError",
      () => new WatchNotFoundError("twatch_404"),
      "watch_not_found",
      "task_watch twatch_404 not found",
    ],
    [
      "a plain Error",
      () => new Error("connection terminated unexpectedly"),
      "watch_error",
      "connection terminated unexpectedly",
    ],
    [
      // Non-Error throws reach the String() branch.
      "a thrown string",
      () => "pool is draining",
      "watch_error",
      "pool is draining",
    ],
  ];

  it.each(cases)(
    "watch_tasks maps %s to %s",
    async (_label, makeErr, code, message) => {
      const { watchTasks } = build({
        service: {
          watchTasks: vi.fn(async () => {
            throw makeErr();
          }),
        },
      });
      const res = await watchTasks.handler({ task_ids: ["task_1"] });
      expect(res.isError).toBe(true);
      expect(res.content).toEqual({ error: code, message });
    },
  );

  it.each(cases)(
    "unwatch maps %s to %s",
    async (_label, makeErr, code, message) => {
      // Same mapper, both call sites — a regression on one would
      // otherwise hide behind the other's coverage.
      const { unwatch } = build({
        service: {
          unwatch: vi.fn(async () => {
            throw makeErr();
          }),
        },
      });
      const res = await unwatch.handler({ watch_id: "twatch_1" });
      expect(res.isError).toBe(true);
      expect(res.content).toEqual({ error: code, message });
    },
  );

  it("keeps the auth code distinct from the generic one", async () => {
    // WatchAuthError extends Error, so an instanceof chain checked in
    // the wrong order would swallow it into watch_error.
    const { watchTasks } = build({
      service: {
        watchTasks: vi.fn(async () => {
          throw new WatchAuthError("nope");
        }),
      },
    });
    const res = await watchTasks.handler({ task_ids: ["task_1"] });
    expect(res.content.error).not.toBe("watch_error");
    expect(res.content.error).toBe("watch_auth");
  });
});
