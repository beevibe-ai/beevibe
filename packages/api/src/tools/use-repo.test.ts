/**
 * Unit tests for the use_repo MCP tool.
 *
 * use_repo is the Agent App Store's verb, and it writes three rows across
 * two repositories plus a dispatch. The ordering is load-bearing:
 * `repo_run.session_id` has an FK to `session.id`, so the dispatch (which
 * creates the session row under a pre-minted id) must land before the
 * repo_run insert. Both failure points leave different debris and report
 * different codes. That contract, the input validation and the limit
 * clamping are what these tests pin.
 */

import { describe, expect, it, vi } from "vitest";
import type {
  AgentRepository,
  RepoRunRepository,
  Task,
  TaskRepository,
} from "@beevibe/core";
import type { DispatchService } from "@beevibe/core/services/dispatch-service";
import { createUseRepoTool } from "./use-repo.js";
import type { AgentTool } from "./types.js";

const GOOD_URL = "https://github.com/acme/widget";

interface Harness {
  tool: AgentTool;
  order: string[];
  createdTasks: Array<Record<string, unknown>>;
  dispatches: Array<Record<string, unknown>>;
  repoRuns: Array<Record<string, unknown>>;
}

function harness(
  overrides: {
    agent?: { id: string } | null;
    dispatchImpl?: () => Promise<unknown>;
    repoRunImpl?: () => Promise<unknown>;
  } = {},
): Harness {
  const order: string[] = [];
  const createdTasks: Array<Record<string, unknown>> = [];
  const dispatches: Array<Record<string, unknown>> = [];
  const repoRuns: Array<Record<string, unknown>> = [];

  const agent =
    overrides.agent === undefined ? { id: "agent_caller" } : overrides.agent;

  const agentRepo = {
    findById: vi.fn(async () => {
      order.push("agent.findById");
      return agent ?? undefined;
    }),
  } as unknown as AgentRepository;

  const taskRepo = {
    create: vi.fn(async (input: Record<string, unknown>) => {
      order.push("task.create");
      createdTasks.push(input);
      return {
        ...input,
        status: "pending",
        created_at: new Date(),
        updated_at: new Date(),
      } as unknown as Task;
    }),
  } as unknown as TaskRepository;

  const repoRunRepo = {
    create: vi.fn(async (input: Record<string, unknown>) => {
      order.push("repoRun.create");
      repoRuns.push(input);
      if (overrides.repoRunImpl) return overrides.repoRunImpl();
      return input;
    }),
  } as unknown as RepoRunRepository;

  const dispatchService = {
    dispatchTask: vi.fn(async (input: Record<string, unknown>) => {
      order.push("dispatch");
      dispatches.push(input);
      if (overrides.dispatchImpl) return overrides.dispatchImpl();
      return { sessionId: input.sessionIdOverride };
    }),
  } as unknown as DispatchService;

  const tool = createUseRepoTool(
    { agentId: "agent_caller" },
    { agentRepo, taskRepo, repoRunRepo, dispatchService },
  );
  return { tool, order, createdTasks, dispatches, repoRuns };
}

describe("createUseRepoTool", () => {
  it("exposes the use_repo name and requires goal + repo_url", () => {
    const { tool } = harness();
    expect(tool.name).toBe("use_repo");
    expect(tool.schema.required).toEqual(["goal", "repo_url"]);
  });

  it("advertises the optional input and limits parameters", () => {
    const { tool } = harness();
    const props = tool.schema.properties as Record<
      string,
      { properties?: Record<string, unknown> }
    >;
    expect(props.input_url).toBeDefined();
    expect(props.input_filename).toBeDefined();
    expect(Object.keys(props.limits?.properties ?? {})).toEqual([
      "wall_clock_minutes",
      "max_install_attempts",
      "disk_mb",
    ]);
  });
});

describe("use_repo input validation", () => {
  it("rejects a missing goal before touching any repository", async () => {
    const { tool, order } = harness();

    const result = await tool.handler({ repo_url: GOOD_URL });

    expect(result.isError).toBe(true);
    expect(result.content).toMatchObject({ error: "invalid_goal" });
    expect(order).toEqual([]);
  });

  it("rejects a whitespace-only goal", async () => {
    const { tool, order } = harness();
    const result = await tool.handler({ goal: "   ", repo_url: GOOD_URL });
    expect(result.content).toMatchObject({ error: "invalid_goal" });
    expect(order).toEqual([]);
  });

  it("rejects a non-string goal", async () => {
    const { tool } = harness();
    const result = await tool.handler({ goal: 42, repo_url: GOOD_URL });
    expect(result.content).toMatchObject({ error: "invalid_goal" });
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["plain http", "http://github.com/acme/widget"],
    ["a non-GitHub host", "https://gitlab.com/acme/widget"],
    ["a lookalike host", "https://github.com.evil.test/acme/widget"],
    ["not a URL at all", "acme/widget"],
    ["a non-string", 7],
  ])("rejects %s repo_url", async (_label, repoUrl) => {
    const { tool, order } = harness();

    const result = await tool.handler({ goal: "do a thing", repo_url: repoUrl });

    expect(result.isError).toBe(true);
    expect(result.content).toMatchObject({ error: "invalid_repo_url" });
    expect(order).toEqual([]);
  });

  it.each([
    "https://github.com/acme/widget",
    "https://www.github.com/acme/widget",
    "https://GitHub.com/acme/widget",
    "https://github.com/acme/widget.git",
  ])("accepts %s", async (repoUrl) => {
    const { tool, repoRuns } = harness();

    const result = await tool.handler({ goal: "do a thing", repo_url: repoUrl });

    expect(result.isError).toBeFalsy();
    expect(repoRuns[0]?.repo_url).toBe(repoUrl);
  });

  it("trims goal and repo_url before using them", async () => {
    const { tool, repoRuns } = harness();

    await tool.handler({
      goal: "  extract the tables  ",
      repo_url: `  ${GOOD_URL}  `,
    });

    expect(repoRuns[0]?.goal).toBe("extract the tables");
    expect(repoRuns[0]?.repo_url).toBe(GOOD_URL);
  });
});

describe("use_repo happy path", () => {
  it("returns the three row ids, the watch url and a pending status", async () => {
    const { tool, repoRuns, createdTasks } = harness();

    const result = await tool.handler({ goal: "extract tables", repo_url: GOOD_URL });

    expect(result.isError).toBeFalsy();
    const content = result.content as Record<string, string>;
    expect(content.status).toBe("pending");
    expect(content.repo_run_id).toBe(repoRuns[0]?.id);
    expect(content.session_id).toBe(repoRuns[0]?.session_id);
    expect(content.task_id).toBe(createdTasks[0]?.id);
    expect(content.watch_url).toBe(`/capabilities/runs/${content.repo_run_id}`);
    expect(content.note).toMatch(/Sandbox run started/);
  });

  it("creates the session row before the repo_run insert that FKs to it", async () => {
    const { tool, order } = harness();

    await tool.handler({ goal: "extract tables", repo_url: GOOD_URL });

    expect(order).toEqual([
      "agent.findById",
      "task.create",
      "dispatch",
      "repoRun.create",
    ]);
  });

  it("dispatches under the same pre-minted session id the repo_run points at", async () => {
    const { tool, dispatches, repoRuns } = harness();

    const result = await tool.handler({ goal: "extract tables", repo_url: GOOD_URL });

    const sessionId = dispatches[0]?.sessionIdOverride;
    expect(sessionId).toBeTruthy();
    expect(repoRuns[0]?.session_id).toBe(sessionId);
    expect((result.content as Record<string, string>).session_id).toBe(sessionId);
  });

  it("dispatches a fresh run_repo session carrying the goal as intent", async () => {
    const { tool, dispatches, createdTasks } = harness();

    await tool.handler({ goal: "extract tables", repo_url: GOOD_URL });

    expect(dispatches[0]).toMatchObject({
      agentId: "agent_caller",
      type: "run_repo",
      intent: "extract tables",
      reason: { kind: "fresh" },
    });
    expect((dispatches[0]?.task as Task).id).toBe(createdTasks[0]?.id);
  });

  it("pins the container task to the looked-up agent as both creator and assignee", async () => {
    const { tool, createdTasks } = harness();

    await tool.handler({ goal: "extract tables", repo_url: GOOD_URL });

    expect(createdTasks[0]).toMatchObject({
      description: "extract tables",
      priority: "medium",
      assignee_id: "agent_caller",
      creator_id: "agent_caller",
      creator_type: "agent",
    });
  });

  it("seeds the repo_run as pending, tied to the container task and caller", async () => {
    const { tool, repoRuns, createdTasks } = harness();

    await tool.handler({ goal: "extract tables", repo_url: GOOD_URL });

    expect(repoRuns[0]).toMatchObject({
      task_id: createdTasks[0]?.id,
      agent_id: "agent_caller",
      goal: "extract tables",
      repo_url: GOOD_URL,
      status: "pending",
    });
  });

  it("echoes trimmed input_url and input_filename back to the agent", async () => {
    const { tool } = harness();

    const result = await tool.handler({
      goal: "extract tables",
      repo_url: GOOD_URL,
      input_url: "  https://example.test/a.pdf  ",
      input_filename: "  a.pdf  ",
    });

    expect(result.content).toMatchObject({
      input_url: "https://example.test/a.pdf",
      input_filename: "a.pdf",
    });
  });

  it("leaves the input fields undefined when not supplied", async () => {
    const { tool } = harness();

    const result = await tool.handler({ goal: "extract tables", repo_url: GOOD_URL });

    expect(result.content).toMatchObject({
      input_url: undefined,
      input_filename: undefined,
    });
  });
});

describe("use_repo container task title", () => {
  it("collapses runs of whitespace", async () => {
    const { tool, createdTasks } = harness();

    await tool.handler({
      goal: "extract\n\tthe   tables",
      repo_url: GOOD_URL,
    });

    expect(createdTasks[0]?.title).toBe("extract the tables");
  });

  it("keeps a goal of exactly 80 characters whole", async () => {
    const { tool, createdTasks } = harness();
    const goal = "x".repeat(80);

    await tool.handler({ goal, repo_url: GOOD_URL });

    expect(createdTasks[0]?.title).toBe(goal);
  });

  it("truncates a longer goal to 77 characters plus an ellipsis", async () => {
    const { tool, createdTasks } = harness();

    await tool.handler({ goal: "y".repeat(120), repo_url: GOOD_URL });

    const title = createdTasks[0]?.title as string;
    expect(title).toBe("y".repeat(77) + "…");
    expect(title).toHaveLength(78);
  });

  it("keeps the full goal as the description even when the title is cut", async () => {
    const { tool, createdTasks } = harness();
    const goal = "z".repeat(120);

    await tool.handler({ goal, repo_url: GOOD_URL });

    expect(createdTasks[0]?.description).toBe(goal);
    expect(createdTasks[0]?.title).not.toBe(goal);
  });
});

describe("use_repo limit parsing", () => {
  async function limitsFor(limits: unknown): Promise<Record<string, number>> {
    const { tool } = harness();
    const result = await tool.handler({
      goal: "do a thing",
      repo_url: GOOD_URL,
      limits,
    });
    return (result.content as { limits: Record<string, number> }).limits;
  }

  it("passes sane limits through untouched", async () => {
    expect(
      await limitsFor({
        wall_clock_minutes: 20,
        max_install_attempts: 2,
        disk_mb: 2048,
      }),
    ).toEqual({
      wall_clock_minutes: 20,
      max_install_attempts: 2,
      disk_mb: 2048,
    });
  });

  it("caps wall_clock_minutes at 60", async () => {
    expect(await limitsFor({ wall_clock_minutes: 600 })).toEqual({
      wall_clock_minutes: 60,
    });
  });

  it("caps max_install_attempts at 5 and floors a fractional value", async () => {
    expect(await limitsFor({ max_install_attempts: 99 })).toEqual({
      max_install_attempts: 5,
    });
    expect(await limitsFor({ max_install_attempts: 2.9 })).toEqual({
      max_install_attempts: 2,
    });
  });

  it("caps disk_mb at 10000 and floors a fractional value", async () => {
    expect(await limitsFor({ disk_mb: 999_999 })).toEqual({ disk_mb: 10_000 });
    expect(await limitsFor({ disk_mb: 2048.7 })).toEqual({ disk_mb: 2048 });
  });

  it("drops non-positive values rather than clamping them up", async () => {
    expect(
      await limitsFor({
        wall_clock_minutes: 0,
        max_install_attempts: -1,
        disk_mb: -2048,
      }),
    ).toEqual({});
  });

  it("drops non-numeric values", async () => {
    expect(
      await limitsFor({ wall_clock_minutes: "20", disk_mb: null }),
    ).toEqual({});
  });

  it.each([
    ["omitted", undefined],
    ["null", null],
    ["a string", "big"],
    ["a number", 5],
  ])("yields an empty object when limits is %s", async (_label, raw) => {
    expect(await limitsFor(raw)).toEqual({});
  });

  it("keeps the valid members of a partly-invalid limits object", async () => {
    expect(
      await limitsFor({ wall_clock_minutes: 10, disk_mb: "lots" }),
    ).toEqual({ wall_clock_minutes: 10 });
  });
});

describe("use_repo failure paths", () => {
  it("reports agent_not_found and writes nothing when the caller is unknown", async () => {
    const { tool, order } = harness({ agent: null });

    const result = await tool.handler({ goal: "do a thing", repo_url: GOOD_URL });

    expect(result.isError).toBe(true);
    expect(result.content).toMatchObject({ error: "agent_not_found" });
    expect(order).toEqual(["agent.findById"]);
  });

  it("reports dispatch_failed with the thrown message and skips the repo_run insert", async () => {
    const { tool, order } = harness({
      dispatchImpl: async () => {
        throw new Error("no runtime online");
      },
    });

    const result = await tool.handler({ goal: "do a thing", repo_url: GOOD_URL });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual({
      error: "dispatch_failed",
      message: "no runtime online",
    });
    expect(order).not.toContain("repoRun.create");
  });

  it("stringifies a non-Error dispatch throw", async () => {
    const { tool } = harness({
      dispatchImpl: async () => {
        throw "offline";
      },
    });

    const result = await tool.handler({ goal: "do a thing", repo_url: GOOD_URL });

    expect(result.content).toEqual({
      error: "dispatch_failed",
      message: "offline",
    });
  });

  it("surfaces repo_run_create_failed so the agent does not wait on an orphan session", async () => {
    const { tool, order } = harness({
      repoRunImpl: async () => {
        throw new Error("duplicate key");
      },
    });

    const result = await tool.handler({ goal: "do a thing", repo_url: GOOD_URL });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual({
      error: "repo_run_create_failed",
      message: "duplicate key",
    });
    // The dispatch already happened — that's the orphan the code documents.
    expect(order).toContain("dispatch");
  });

  it("stringifies a non-Error repo_run throw", async () => {
    const { tool } = harness({
      repoRunImpl: async () => {
        throw { code: "23505" };
      },
    });

    const result = await tool.handler({ goal: "do a thing", repo_url: GOOD_URL });

    expect(result.content).toMatchObject({ error: "repo_run_create_failed" });
  });
});
