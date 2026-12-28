/**
 * use_repo — unit tests with vitest fakes (no DB, no Docker).
 *
 * The tool itself never touches a sandbox: it validates input, mints
 * the container task, dispatches a `run_repo` session under a
 * pre-minted id, then inserts the repo_run row. These tests pin the
 * parts that are easy to break and expensive to notice:
 *
 *   - the GitHub-URL guard (an http:// or look-alike host must not
 *     reach the sandbox)
 *   - `limits` clamping, which is the only thing standing between an
 *     agent-supplied number and a sandbox resource cap
 *   - the documented insert ORDER — session before repo_run, because
 *     repo_run.session_id carries an FK to session.id — and the
 *     distinct error each half reports when it fails
 */
import { describe, expect, it, vi } from "vitest";
import type {
  Agent,
  AgentRepository,
  RepoRunRepository,
  Session,
  Task,
  TaskRepository,
} from "@beevibe/core";
import type { DispatchService } from "@beevibe/core/services/dispatch-service";
import { createUseRepoTool } from "./use-repo.js";
import type { AgentToolResult } from "./types.js";

const AGENT = "agent_a";

function fakeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: AGENT,
    name: "A",
    owner_id: "person_1",
    hierarchy_level: "ic",
    runtime_config: { type: "claude" },
    created_at: new Date("2026-04-01"),
    updated_at: new Date("2026-04-01"),
    ...overrides,
  };
}

function fakeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "task_1",
    title: "Extract tables",
    status: "assigned",
    priority: "medium",
    creator_id: AGENT,
    creator_type: "agent",
    created_at: new Date("2026-04-01"),
    updated_at: new Date("2026-04-01"),
    ...overrides,
  };
}

interface Overrides {
  agentRepo?: Partial<AgentRepository>;
  taskRepo?: Partial<TaskRepository>;
  repoRunRepo?: Partial<RepoRunRepository>;
  dispatchService?: Partial<DispatchService>;
}

function setup(o: Overrides = {}) {
  const agentRepo = {
    findById: vi.fn(async () => fakeAgent()),
    ...o.agentRepo,
  } as unknown as AgentRepository;

  const taskRepo = {
    create: vi.fn(async (input: Partial<Task>) => fakeTask(input)),
    ...o.taskRepo,
  } as unknown as TaskRepository;

  const repoRunRepo = {
    create: vi.fn(async (input: unknown) => input),
    ...o.repoRunRepo,
  } as unknown as RepoRunRepository;

  const dispatchService = {
    dispatchTask: vi.fn(async (input: { agentId: string }) => ({
      session: {
        id: "sess_test",
        agent_id: input.agentId,
        type: "run_repo",
        status: "pending",
        intent: "x",
        created_at: new Date(),
      } as Session,
      runtime_id: null,
    })),
    ...o.dispatchService,
  } as unknown as DispatchService;

  const tool = createUseRepoTool(
    { agentId: AGENT },
    { agentRepo, taskRepo, repoRunRepo, dispatchService },
  );
  return { tool, agentRepo, taskRepo, repoRunRepo, dispatchService };
}

const GOAL = "Extract the tables from this PDF as JSON";
const REPO = "https://github.com/pymupdf/PyMuPDF";

function run(
  tool: { handler: (i: Record<string, unknown>) => Promise<AgentToolResult> },
  input: Record<string, unknown> = {},
): Promise<AgentToolResult> {
  return tool.handler({ goal: GOAL, repo_url: REPO, ...input });
}

describe("use_repo — input validation", () => {
  it("rejects a missing or blank goal", async () => {
    const { tool, taskRepo } = setup();
    for (const goal of [undefined, "", "   ", 42]) {
      const res = await tool.handler({ goal, repo_url: REPO });
      expect(res.isError).toBe(true);
      expect(res.content).toMatchObject({ error: "invalid_goal" });
    }
    expect(taskRepo.create).not.toHaveBeenCalled();
  });

  it("rejects a missing repo_url", async () => {
    const { tool } = setup();
    const res = await tool.handler({ goal: GOAL });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "invalid_repo_url" });
  });

  it("rejects a non-GitHub host", async () => {
    const { tool, dispatchService } = setup();
    for (const repo_url of [
      "https://gitlab.com/foo/bar",
      "https://notgithub.com/foo/bar",
      "https://github.com.evil.test/foo/bar",
    ]) {
      const res = await tool.handler({ goal: GOAL, repo_url });
      expect(res.isError).toBe(true);
      expect(res.content).toMatchObject({ error: "invalid_repo_url" });
    }
    expect(dispatchService.dispatchTask).not.toHaveBeenCalled();
  });

  it("rejects a non-HTTPS GitHub URL", async () => {
    const { tool } = setup();
    for (const repo_url of [
      "http://github.com/foo/bar",
      "git@github.com:foo/bar.git",
      "ssh://github.com/foo/bar",
    ]) {
      const res = await tool.handler({ goal: GOAL, repo_url });
      expect(res.isError).toBe(true);
      expect(res.content).toMatchObject({ error: "invalid_repo_url" });
    }
  });

  it("rejects an unparseable URL", async () => {
    const { tool } = setup();
    const res = await tool.handler({ goal: GOAL, repo_url: "not a url at all" });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "invalid_repo_url" });
  });

  it("accepts a github.com subdomain host", async () => {
    const { tool } = setup();
    const res = await tool.handler({
      goal: GOAL,
      repo_url: "https://www.github.com/foo/bar",
    });
    expect(res.isError).toBeUndefined();
  });

  it("404s when the calling agent cannot be resolved", async () => {
    const { tool, taskRepo } = setup({ agentRepo: { findById: vi.fn(async () => undefined) } });
    const res = await run(tool);
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "agent_not_found" });
    expect(taskRepo.create).not.toHaveBeenCalled();
  });
});

describe("use_repo — container task", () => {
  it("creates the container task assigned to and created by the caller", async () => {
    const { tool, taskRepo } = setup();

    await run(tool);

    expect(taskRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        title: GOAL,
        description: GOAL,
        priority: "medium",
        assignee_id: AGENT,
        creator_id: AGENT,
        creator_type: "agent",
      }),
    );
  });

  it("collapses whitespace in the task title", async () => {
    const { tool, taskRepo } = setup();

    await run(tool, { goal: "  Extract\n\n  the   tables  " });

    expect(taskRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Extract the tables" }),
    );
  });

  it("ellipsizes a title past 80 chars while keeping the full goal as the description", async () => {
    const { tool, taskRepo } = setup();
    const longGoal = "z".repeat(200);

    await run(tool, { goal: longGoal });

    const arg = vi.mocked(taskRepo.create).mock.calls[0]![0] as unknown as Task;
    expect(arg.title).toHaveLength(78);
    expect(arg.title.endsWith("…")).toBe(true);
    expect(arg.description).toBe(longGoal);
  });
});

describe("use_repo — dispatch and repo_run ordering", () => {
  it("dispatches a run_repo session under a pre-minted id, then inserts repo_run", async () => {
    const { tool, dispatchService, repoRunRepo } = setup();

    const res = await run(tool);

    expect(res.isError).toBeUndefined();
    const dispatchArg = vi.mocked(dispatchService.dispatchTask).mock
      .calls[0]![0] as unknown as { sessionIdOverride: string; type: string };
    expect(dispatchArg.type).toBe("run_repo");
    expect(dispatchArg.sessionIdOverride).toMatch(/^sess_/);

    const runArg = vi.mocked(repoRunRepo.create).mock.calls[0]![0] as unknown as {
      session_id: string;
      repo_url: string;
      status: string;
      agent_id: string;
    };
    // repo_run.session_id has an FK to session.id, so the ids must agree
    // and the session insert must have happened first.
    expect(runArg.session_id).toBe(dispatchArg.sessionIdOverride);
    expect(runArg.repo_url).toBe(REPO);
    expect(runArg.status).toBe("pending");
    expect(runArg.agent_id).toBe(AGENT);

    const dispatchOrder = vi.mocked(dispatchService.dispatchTask).mock.invocationCallOrder[0]!;
    const repoRunOrder = vi.mocked(repoRunRepo.create).mock.invocationCallOrder[0]!;
    expect(dispatchOrder).toBeLessThan(repoRunOrder);
  });

  it("returns the ids and the watch URL the UI streams from", async () => {
    const { tool } = setup();

    const res = await run(tool);
    const body = res.content as Record<string, string>;

    expect(body.repo_run_id).toMatch(/^repo_/);
    expect(body.session_id).toMatch(/^sess_/);
    expect(body.task_id).toMatch(/^task_/);
    expect(body.status).toBe("pending");
    expect(body.watch_url).toBe(`/capabilities/runs/${body.repo_run_id}`);
    expect(body.note).toContain("poll");
  });

  it("reports dispatch_failed without attempting the repo_run insert", async () => {
    const { tool, repoRunRepo } = setup({
      dispatchService: {
        dispatchTask: vi.fn(async () => {
          throw new Error("no runtime available");
        }),
      },
    });

    const res = await run(tool);

    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({
      error: "dispatch_failed",
      message: "no runtime available",
    });
    expect(repoRunRepo.create).not.toHaveBeenCalled();
  });

  it("reports repo_run_create_failed when the session landed but the run row did not", async () => {
    const { tool } = setup({
      repoRunRepo: {
        create: vi.fn(async () => {
          throw new Error("unique violation");
        }),
      },
    });

    const res = await run(tool);

    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({
      error: "repo_run_create_failed",
      message: "unique violation",
    });
  });

  it("stringifies a non-Error throw from either half", async () => {
    const dispatchFail = setup({
      dispatchService: { dispatchTask: vi.fn(async () => Promise.reject("plain string")) },
    });
    const res1 = await run(dispatchFail.tool);
    expect(res1.content).toMatchObject({
      error: "dispatch_failed",
      message: "plain string",
    });

    const runFail = setup({
      repoRunRepo: { create: vi.fn(async () => Promise.reject(404)) },
    });
    const res2 = await run(runFail.tool);
    expect(res2.content).toMatchObject({
      error: "repo_run_create_failed",
      message: "404",
    });
  });
});

describe("use_repo — optional inputs", () => {
  it("echoes a trimmed input_url and input_filename", async () => {
    const { tool } = setup();

    const res = await run(tool, {
      input_url: "  https://example.test/doc.pdf  ",
      input_filename: "  doc.pdf  ",
    });

    expect(res.content).toMatchObject({
      input_url: "https://example.test/doc.pdf",
      input_filename: "doc.pdf",
    });
  });

  it("leaves the optional inputs undefined when not supplied", async () => {
    const { tool } = setup();
    const res = await run(tool);
    expect((res.content as Record<string, unknown>).input_url).toBeUndefined();
    expect((res.content as Record<string, unknown>).input_filename).toBeUndefined();
  });

  it("ignores non-string optional inputs", async () => {
    const { tool } = setup();
    const res = await run(tool, { input_url: 7, input_filename: {} });
    expect((res.content as Record<string, unknown>).input_url).toBeUndefined();
    expect((res.content as Record<string, unknown>).input_filename).toBeUndefined();
  });
});

describe("use_repo — limits clamping", () => {
  async function limitsOf(limits: unknown) {
    const { tool } = setup();
    const res = await run(tool, { limits });
    return (res.content as { limits: Record<string, number> }).limits;
  }

  it("passes through in-range values", async () => {
    expect(
      await limitsOf({ wall_clock_minutes: 10, max_install_attempts: 3, disk_mb: 1024 }),
    ).toEqual({ wall_clock_minutes: 10, max_install_attempts: 3, disk_mb: 1024 });
  });

  it("clamps each limit to its ceiling", async () => {
    expect(
      await limitsOf({
        wall_clock_minutes: 600,
        max_install_attempts: 50,
        disk_mb: 999_999,
      }),
    ).toEqual({ wall_clock_minutes: 60, max_install_attempts: 5, disk_mb: 10_000 });
  });

  it("floors the integral limits", async () => {
    expect(await limitsOf({ max_install_attempts: 3.9, disk_mb: 100.7 })).toEqual({
      max_install_attempts: 3,
      disk_mb: 100,
    });
  });

  it("drops zero and negative values rather than clamping them up", async () => {
    expect(
      await limitsOf({ wall_clock_minutes: 0, max_install_attempts: -1, disk_mb: -500 }),
    ).toEqual({});
  });

  it("drops non-numeric values", async () => {
    expect(
      await limitsOf({ wall_clock_minutes: "20", max_install_attempts: null, disk_mb: {} }),
    ).toEqual({});
  });

  it("returns an empty object when limits is absent or not an object", async () => {
    expect(await limitsOf(undefined)).toEqual({});
    expect(await limitsOf(null)).toEqual({});
    expect(await limitsOf("none")).toEqual({});
  });
});
