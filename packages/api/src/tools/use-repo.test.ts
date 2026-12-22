/**
 * use_repo MCP tool — unit tests with fake repos and dispatch service.
 *
 * The tool owns three things the services below it don't: the repo_url
 * guard (an agent-supplied URL decides what gets cloned into a sandbox),
 * the limits clamping that bounds a sandbox run's wall clock and disk,
 * and the create-order contract — the session row must exist before the
 * repo_run insert, because repo_run.session_id carries an FK to it. Both
 * failure branches after the container task lands are covered too, since
 * each returns a distinct code the calling agent branches on.
 */
import { describe, expect, it, vi } from "vitest";
import type {
  Agent,
  AgentRepository,
  RepoRun,
  RepoRunRepository,
  Task,
  TaskRepository,
} from "@beevibe/core";
import type { DispatchService } from "@beevibe/core/services/dispatch-service";
import { createUseRepoTool } from "./use-repo.js";

const AGENT: Agent = {
  id: "agent_a",
  name: "Ada's team",
  owner_id: "person_1",
  hierarchy_level: "team",
  runtime_config: { type: "claude" },
  created_at: new Date("2026-04-01"),
  updated_at: new Date("2026-04-01"),
} as Agent;

interface Harness {
  tool: ReturnType<typeof createUseRepoTool>;
  findById: ReturnType<typeof vi.fn>;
  createTask: ReturnType<typeof vi.fn>;
  createRepoRun: ReturnType<typeof vi.fn>;
  dispatchTask: ReturnType<typeof vi.fn>;
  order: string[];
}

function makeTool(
  opts: {
    agent?: Agent | undefined;
    dispatchImpl?: (...args: unknown[]) => unknown;
    repoRunImpl?: (...args: unknown[]) => unknown;
  } = {},
): Harness {
  const order: string[] = [];
  const findById = vi.fn(async () => ("agent" in opts ? opts.agent : AGENT));
  const createTask = vi.fn(async (input: unknown) => {
    order.push("task");
    return input as Task;
  });
  const dispatchTask = vi.fn(
    opts.dispatchImpl ??
      (async () => {
        order.push("dispatch");
        return { session: { id: "sess_x" }, runtime_id: null };
      }),
  );
  const createRepoRun = vi.fn(
    opts.repoRunImpl ??
      (async (input: unknown) => {
        order.push("repo_run");
        return input as RepoRun;
      }),
  );

  const tool = createUseRepoTool(
    { agentId: "agent_a" },
    {
      agentRepo: { findById } as unknown as AgentRepository,
      taskRepo: { create: createTask } as unknown as TaskRepository,
      repoRunRepo: { create: createRepoRun } as unknown as RepoRunRepository,
      dispatchService: { dispatchTask } as unknown as DispatchService,
    },
  );
  return { tool, findById, createTask, createRepoRun, dispatchTask, order };
}

const GOOD = {
  goal: "Extract the tables from this PDF as JSON",
  repo_url: "https://github.com/jsvine/pdfplumber",
};

describe("use_repo tool surface", () => {
  it("is named use_repo and requires goal + repo_url", () => {
    const { tool } = makeTool();
    expect(tool.name).toBe("use_repo");
    expect(tool.schema.required).toEqual(["goal", "repo_url"]);
  });
});

describe("use_repo input validation", () => {
  it.each([
    ["omitted", { goal: undefined }],
    ["blank", { goal: "   " }],
    ["not a string", { goal: 5 }],
  ])("refuses a goal that is %s", async (_label, patch) => {
    const { tool, createTask } = makeTool();

    const result = await tool.handler({ ...GOOD, ...patch });

    expect(result.isError).toBe(true);
    expect(result.content.error).toBe("invalid_goal");
    expect(createTask).not.toHaveBeenCalled();
  });

  it.each([
    ["omitted", undefined],
    ["blank", "   "],
    ["plain http", "http://github.com/a/b"],
    ["a lookalike host", "https://github.com.evil.example/a/b"],
    ["another forge", "https://gitlab.com/a/b"],
    ["not a URL at all", "jsvine/pdfplumber"],
  ])("refuses a repo_url that is %s", async (_label, repoUrl) => {
    const { tool, createTask } = makeTool();

    const result = await tool.handler({
      ...GOOD,
      ...(repoUrl === undefined ? { repo_url: undefined } : { repo_url: repoUrl }),
    });

    expect(result.isError).toBe(true);
    expect(result.content.error).toBe("invalid_repo_url");
    expect(createTask).not.toHaveBeenCalled();
  });

  it("accepts a github subdomain over https", async () => {
    const { tool } = makeTool();

    const result = await tool.handler({
      ...GOOD,
      repo_url: "https://www.github.com/jsvine/pdfplumber",
    });

    expect(result.isError).toBeFalsy();
  });

  it("reports agent_not_found when the calling agent has no row", async () => {
    const { tool, createTask } = makeTool({ agent: undefined });

    const result = await tool.handler(GOOD);

    expect(result.isError).toBe(true);
    expect(result.content.error).toBe("agent_not_found");
    expect(createTask).not.toHaveBeenCalled();
  });
});

describe("use_repo happy path", () => {
  it("creates the container task, dispatches, then inserts the repo_run", async () => {
    const { tool, createTask, dispatchTask, createRepoRun, order } = makeTool();

    const result = await tool.handler(GOOD);

    // repo_run.session_id has an FK to session.id, so the session the
    // dispatch creates has to land first.
    expect(order).toEqual(["task", "dispatch", "repo_run"]);

    const task = createTask.mock.calls[0]?.[0] as Task;
    expect(task).toMatchObject({
      title: GOOD.goal,
      description: GOOD.goal,
      priority: "medium",
      assignee_id: "agent_a",
      creator_id: "agent_a",
      creator_type: "agent",
    });
    expect(task.id).toMatch(/^task_/);

    const dispatch = dispatchTask.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(dispatch).toMatchObject({
      agentId: "agent_a",
      type: "run_repo",
      intent: GOOD.goal,
      reason: { kind: "fresh" },
    });
    expect(dispatch.sessionIdOverride).toMatch(/^sess_/);
    expect(dispatch.task).toBe(task);

    const repoRun = createRepoRun.mock.calls[0]?.[0] as RepoRun;
    expect(repoRun).toMatchObject({
      session_id: dispatch.sessionIdOverride,
      task_id: task.id,
      agent_id: "agent_a",
      goal: GOOD.goal,
      repo_url: GOOD.repo_url,
      status: "pending",
    });
    expect(repoRun.id).toMatch(/^repo_/);

    expect(result.isError).toBeFalsy();
    expect(result.content).toMatchObject({
      repo_run_id: repoRun.id,
      session_id: dispatch.sessionIdOverride,
      task_id: task.id,
      status: "pending",
      watch_url: `/capabilities/runs/${repoRun.id}`,
    });
  });

  it("trims the goal and echoes optional input fields back", async () => {
    const { tool, createRepoRun } = makeTool();

    const result = await tool.handler({
      goal: "  Pull the audio track  ",
      repo_url: " https://github.com/yt-dlp/yt-dlp ",
      input_url: " https://example.com/clip.mp4 ",
      input_filename: " clip.mp4 ",
    });

    expect(createRepoRun.mock.calls[0]?.[0]).toMatchObject({
      goal: "Pull the audio track",
      repo_url: "https://github.com/yt-dlp/yt-dlp",
    });
    expect(result.content).toMatchObject({
      input_url: "https://example.com/clip.mp4",
      input_filename: "clip.mp4",
    });
  });

  it("truncates a long goal into an 80-char container-task title", async () => {
    const { tool, createTask } = makeTool();
    const goal = "x".repeat(200);

    await tool.handler({ ...GOOD, goal });

    const title = (createTask.mock.calls[0]?.[0] as Task).title;
    expect(title).toHaveLength(78);
    expect(title.endsWith("…")).toBe(true);
    // The full goal still reaches the child agent via `description`.
    expect((createTask.mock.calls[0]?.[0] as Task).description).toBe(goal);
  });

  it("collapses whitespace in the title but not in the goal", async () => {
    const { tool, createTask, createRepoRun } = makeTool();

    await tool.handler({ ...GOOD, goal: "do\n\n  this   thing" });

    expect((createTask.mock.calls[0]?.[0] as Task).title).toBe("do this thing");
    expect(createRepoRun.mock.calls[0]?.[0]).toMatchObject({
      goal: "do\n\n  this   thing",
    });
  });
});

describe("use_repo limits clamping", () => {
  it("returns an empty limits object when none are supplied", async () => {
    const { tool } = makeTool();

    const result = await tool.handler(GOOD);

    expect(result.content.limits).toEqual({});
  });

  it("passes through in-range limits, flooring the integer ones", async () => {
    const { tool } = makeTool();

    const result = await tool.handler({
      ...GOOD,
      limits: { wall_clock_minutes: 12.5, max_install_attempts: 3.9, disk_mb: 4096.7 },
    });

    expect(result.content.limits).toEqual({
      wall_clock_minutes: 12.5,
      max_install_attempts: 3,
      disk_mb: 4096,
    });
  });

  it("clamps limits above the ceiling", async () => {
    const { tool } = makeTool();

    const result = await tool.handler({
      ...GOOD,
      limits: { wall_clock_minutes: 600, max_install_attempts: 99, disk_mb: 1_000_000 },
    });

    expect(result.content.limits).toEqual({
      wall_clock_minutes: 60,
      max_install_attempts: 5,
      disk_mb: 10_000,
    });
  });

  it.each([
    ["zero", 0],
    ["negative", -5],
    ["a string", "20"],
  ])("drops a wall_clock_minutes that is %s", async (_label, value) => {
    const { tool } = makeTool();

    const result = await tool.handler({ ...GOOD, limits: { wall_clock_minutes: value } });

    expect(result.content.limits).toEqual({});
  });

  it("ignores a non-object limits value", async () => {
    const { tool } = makeTool();

    const result = await tool.handler({ ...GOOD, limits: "fast" });

    expect(result.content.limits).toEqual({});
  });
});

describe("use_repo failure branches", () => {
  it("reports dispatch_failed and skips the repo_run insert", async () => {
    const { tool, createRepoRun } = makeTool({
      dispatchImpl: async () => {
        throw new Error("no runtime bound");
      },
    });

    const result = await tool.handler(GOOD);

    expect(result.isError).toBe(true);
    expect(result.content).toEqual({
      error: "dispatch_failed",
      message: "no runtime bound",
    });
    expect(createRepoRun).not.toHaveBeenCalled();
  });

  it("reports repo_run_create_failed when the orphan-session branch is hit", async () => {
    const { tool } = makeTool({
      repoRunImpl: async () => {
        throw new Error("duplicate key");
      },
    });

    const result = await tool.handler(GOOD);

    expect(result.isError).toBe(true);
    expect(result.content).toEqual({
      error: "repo_run_create_failed",
      message: "duplicate key",
    });
  });

  it("stringifies a non-Error dispatch throw", async () => {
    const { tool } = makeTool({
      dispatchImpl: async () => {
        throw "kaboom";
      },
    });

    const result = await tool.handler(GOOD);

    expect(result.content).toEqual({ error: "dispatch_failed", message: "kaboom" });
  });
});
