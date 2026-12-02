/**
 * use_repo MCP tool — unit tests with vitest fakes (no DB, no Docker).
 *
 * The handler is a four-step pipeline: validate input → resolve the
 * calling agent → create the container task → dispatch the sandbox
 * session, then insert the repo_run row. Each step has a failure exit,
 * and the ordering between the dispatch and the repo_run insert is
 * load-bearing (repo_run.session_id has an FK to session.id), so the
 * tests below assert the call order as well as the responses.
 *
 * `agentRepo` / `taskRepo` / `repoRunRepo` / `dispatchService` are all
 * `vi.fn()` bags — the real ones are DB-backed and covered elsewhere.
 */
import { describe, expect, it, vi } from "vitest";
import type {
  Agent,
  AgentRepository,
  RepoRunRepository,
  Task,
  TaskRepository,
} from "@beevibe/core";
import type { DispatchService } from "@beevibe/core/services/dispatch-service";
import { createUseRepoTool, type UseRepoServices } from "./use-repo.js";

const AGENT_ID = "agent_borrower";

function fakeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: AGENT_ID,
    name: "Repo Borrower",
    owner_id: "person_alice",
    hierarchy_level: "ic",
    runtime_config: { type: "claude" },
    created_at: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  } as Agent;
}

interface SetupOpts {
  agent?: Agent | undefined;
  dispatchThrows?: unknown;
  repoRunThrows?: unknown;
}

function setup(opts: SetupOpts = {}) {
  const calls: string[] = [];
  const agent = "agent" in opts ? opts.agent : fakeAgent();

  const findById = vi.fn(async () => agent);
  const createTask = vi.fn(async (input: Partial<Task>) => {
    calls.push("task.create");
    return { ...input, created_at: new Date() } as Task;
  });
  // `_input` is declared on both so `mock.calls[0][0]` stays typed — the
  // dispatch argument and the inserted repo_run row are both asserted on.
  const dispatchTask = vi.fn(async (_input: Record<string, unknown>) => {
    calls.push("dispatch");
    if (opts.dispatchThrows !== undefined) throw opts.dispatchThrows;
    return { session: { id: "sess_fromdispatch" }, runtime_id: "rt_1" };
  });
  const createRepoRun = vi.fn(async (_input: Record<string, unknown>) => {
    calls.push("repoRun.create");
    if (opts.repoRunThrows !== undefined) throw opts.repoRunThrows;
    return undefined;
  });

  const services = {
    agentRepo: { findById } as unknown as AgentRepository,
    taskRepo: { create: createTask } as unknown as TaskRepository,
    repoRunRepo: { create: createRepoRun } as unknown as RepoRunRepository,
    dispatchService: { dispatchTask } as unknown as DispatchService,
  } satisfies UseRepoServices;

  return {
    tool: createUseRepoTool({ agentId: AGENT_ID }, services),
    findById,
    createTask,
    dispatchTask,
    createRepoRun,
    calls,
  };
}

const GOAL = "Extract the tables from this PDF as JSON";
const REPO = "https://github.com/jsvine/pdfplumber";

describe("use_repo tool shape", () => {
  it("is named use_repo and requires goal + repo_url", () => {
    const { tool } = setup();
    expect(tool.name).toBe("use_repo");
    expect(tool.schema.required).toEqual(["goal", "repo_url"]);
  });

  it("rejects unknown top-level properties in its schema", () => {
    const { tool } = setup();
    expect(tool.schema.additionalProperties).toBe(false);
  });
});

describe("use_repo input validation", () => {
  it("rejects a missing, blank or non-string goal", async () => {
    const { tool, findById } = setup();
    for (const goal of [undefined, "", "   ", 42]) {
      const res = await tool.handler({ goal, repo_url: REPO });
      expect(res.isError).toBe(true);
      expect(res.content).toMatchObject({
        error: "invalid_goal",
        message: "goal must be a non-empty string",
      });
    }
    // Validation runs before any IO.
    expect(findById).not.toHaveBeenCalled();
  });

  it("rejects a repo_url that isn't an https github.com URL", async () => {
    const { tool, findById } = setup();
    const bad = [
      undefined,
      "",
      "not a url",
      // Right host, wrong scheme — the sandbox clones over https only.
      "http://github.com/jsvine/pdfplumber",
      // Wrong host.
      "https://gitlab.com/some/repo",
      // Host merely *contains* "github.com".
      "https://github.com.evil.test/some/repo",
      "https://notgithub.com/some/repo",
    ];
    for (const repo_url of bad) {
      const res = await tool.handler({ goal: GOAL, repo_url });
      expect(res.isError, `expected ${String(repo_url)} to be rejected`).toBe(true);
      expect(res.content).toMatchObject({ error: "invalid_repo_url" });
    }
    expect(findById).not.toHaveBeenCalled();
  });

  it("accepts github.com subdomains and trims surrounding whitespace", async () => {
    const { tool, createRepoRun } = setup();
    const res = await tool.handler({
      goal: `  ${GOAL}  `,
      repo_url: `  ${REPO}  `,
    });

    expect(res.isError).toBeUndefined();
    expect(createRepoRun.mock.calls[0]?.[0]).toMatchObject({
      goal: GOAL,
      repo_url: REPO,
    });
  });

  it("accepts a www.github.com URL", async () => {
    const { tool } = setup();
    const res = await tool.handler({
      goal: GOAL,
      repo_url: "https://www.github.com/jsvine/pdfplumber",
    });
    expect(res.isError).toBeUndefined();
  });
});

describe("use_repo happy path", () => {
  it("creates the container task, dispatches, then inserts the repo_run", async () => {
    const { tool, calls } = setup();
    const res = await tool.handler({ goal: GOAL, repo_url: REPO });

    expect(res.isError).toBeUndefined();
    // repo_run.session_id FKs to session.id, so the dispatch (which
    // writes the session row) has to land first.
    expect(calls).toEqual(["task.create", "dispatch", "repoRun.create"]);
  });

  it("pins the container task to the calling agent as both creator and assignee", async () => {
    const { tool, createTask } = setup();
    await tool.handler({ goal: GOAL, repo_url: REPO });

    expect(createTask.mock.calls[0]?.[0]).toMatchObject({
      title: GOAL,
      description: GOAL,
      priority: "medium",
      assignee_id: AGENT_ID,
      creator_id: AGENT_ID,
      creator_type: "agent",
    });
  });

  it("dispatches a run_repo session under the pre-minted session id", async () => {
    const { tool, dispatchTask, createRepoRun } = setup();
    await tool.handler({ goal: GOAL, repo_url: REPO });

    const dispatched = dispatchTask.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(dispatched).toMatchObject({
      agentId: AGENT_ID,
      type: "run_repo",
      intent: GOAL,
      reason: { kind: "fresh" },
    });
    expect(dispatched.sessionIdOverride).toMatch(/^sess_[0-9A-Za-z]{12}$/);

    // The repo_run row has to reference the same session we dispatched,
    // not whatever id the dispatch result happened to carry.
    expect(createRepoRun.mock.calls[0]?.[0]).toMatchObject({
      session_id: dispatched.sessionIdOverride,
    });
  });

  it("inserts the repo_run as pending, linked to the task and agent", async () => {
    const { tool, createTask, createRepoRun } = setup();
    await tool.handler({ goal: GOAL, repo_url: REPO });

    const task = createTask.mock.results[0]?.value as Promise<Task>;
    const taskId = (await task).id;
    expect(createRepoRun.mock.calls[0]?.[0]).toMatchObject({
      task_id: taskId,
      agent_id: AGENT_ID,
      goal: GOAL,
      repo_url: REPO,
      status: "pending",
    });
    expect((createRepoRun.mock.calls[0]?.[0] as { id: string }).id).toMatch(
      /^repo_[0-9A-Za-z]{12}$/,
    );
  });

  it("returns the row ids, a pending status and the watch url", async () => {
    const { tool, createRepoRun } = setup();
    const res = await tool.handler({ goal: GOAL, repo_url: REPO });

    const inserted = createRepoRun.mock.calls[0]?.[0] as {
      id: string;
      session_id: string;
      task_id: string;
    };
    expect(res.content).toMatchObject({
      repo_run_id: inserted.id,
      session_id: inserted.session_id,
      task_id: inserted.task_id,
      status: "pending",
      watch_url: `/capabilities/runs/${inserted.id}`,
    });
    // The note is the agent-facing "don't re-call me" hint.
    expect(String(res.content.note)).toContain("poll");
  });

  it("echoes input_url and input_filename back, trimmed", async () => {
    const { tool } = setup();
    const res = await tool.handler({
      goal: GOAL,
      repo_url: REPO,
      input_url: "  https://example.test/report.pdf  ",
      input_filename: "  report.pdf  ",
    });

    expect(res.content).toMatchObject({
      input_url: "https://example.test/report.pdf",
      input_filename: "report.pdf",
    });
  });

  it("leaves input_url and input_filename undefined when not strings", async () => {
    const { tool } = setup();
    const res = await tool.handler({
      goal: GOAL,
      repo_url: REPO,
      input_url: 5,
      input_filename: null,
    });

    expect(res.content.input_url).toBeUndefined();
    expect(res.content.input_filename).toBeUndefined();
  });

  it("truncates a long goal to 80 chars for the container task title", async () => {
    const { tool, createTask } = setup();
    const longGoal = "x".repeat(200);
    await tool.handler({ goal: longGoal, repo_url: REPO });

    const title = (createTask.mock.calls[0]?.[0] as { title: string }).title;
    expect(title).toHaveLength(78); // 77 chars + the ellipsis
    expect(title.endsWith("…")).toBe(true);
    // The full goal still reaches the description and the repo_run.
    expect((createTask.mock.calls[0]?.[0] as { description: string }).description).toBe(
      longGoal,
    );
  });

  it("collapses whitespace runs in the task title", async () => {
    const { tool, createTask } = setup();
    await tool.handler({ goal: "extract\n\n  the   tables", repo_url: REPO });

    expect(createTask.mock.calls[0]?.[0]).toMatchObject({
      title: "extract the tables",
    });
  });

  it("keeps an exactly-80-char goal untruncated", async () => {
    const { tool, createTask } = setup();
    await tool.handler({ goal: "y".repeat(80), repo_url: REPO });

    expect((createTask.mock.calls[0]?.[0] as { title: string }).title).toBe(
      "y".repeat(80),
    );
  });
});

describe("use_repo limit parsing", () => {
  async function limitsFor(raw: unknown) {
    const { tool } = setup();
    const res = await tool.handler({ goal: GOAL, repo_url: REPO, limits: raw });
    return res.content.limits;
  }

  it("passes through in-range limits", async () => {
    expect(
      await limitsFor({ wall_clock_minutes: 10, max_install_attempts: 3, disk_mb: 512 }),
    ).toEqual({
      wall_clock_minutes: 10,
      max_install_attempts: 3,
      disk_mb: 512,
    });
  });

  it("clamps each limit to its ceiling", async () => {
    expect(
      await limitsFor({
        wall_clock_minutes: 600,
        max_install_attempts: 99,
        disk_mb: 1_000_000,
      }),
    ).toEqual({
      wall_clock_minutes: 60,
      max_install_attempts: 5,
      disk_mb: 10_000,
    });
  });

  it("floors fractional attempt and disk counts", async () => {
    expect(await limitsFor({ max_install_attempts: 2.9, disk_mb: 100.7 })).toEqual({
      max_install_attempts: 2,
      disk_mb: 100,
    });
  });

  it("drops non-positive and non-numeric values so the sandbox defaults apply", async () => {
    expect(
      await limitsFor({
        wall_clock_minutes: 0,
        max_install_attempts: -1,
        disk_mb: "2048",
      }),
    ).toEqual({});
  });

  it("returns an empty object for a missing or non-object limits field", async () => {
    for (const raw of [undefined, null, "fast", 7]) {
      expect(await limitsFor(raw)).toEqual({});
    }
  });
});

describe("use_repo failure paths", () => {
  it("404s when the calling agent row is gone", async () => {
    const { tool, createTask } = setup({ agent: undefined });
    const res = await tool.handler({ goal: GOAL, repo_url: REPO });

    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({
      error: "agent_not_found",
      message: "calling agent not found",
    });
    // No task row is created for a caller we can't resolve.
    expect(createTask).not.toHaveBeenCalled();
  });

  it("reports dispatch_failed and skips the repo_run insert when dispatch throws", async () => {
    const { tool, createRepoRun } = setup({
      dispatchThrows: new Error("no runtime bound"),
    });
    const res = await tool.handler({ goal: GOAL, repo_url: REPO });

    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({
      error: "dispatch_failed",
      message: "no runtime bound",
    });
    expect(createRepoRun).not.toHaveBeenCalled();
  });

  it("stringifies a non-Error dispatch throw", async () => {
    const { tool } = setup({ dispatchThrows: "pool gone" });
    const res = await tool.handler({ goal: GOAL, repo_url: REPO });

    expect(res.content).toMatchObject({
      error: "dispatch_failed",
      message: "pool gone",
    });
  });

  it("reports repo_run_create_failed when the insert fails after dispatch", async () => {
    // The session row landed; the run is orphaned and self-recovers, but
    // the agent must not be left waiting on it silently.
    const { tool } = setup({ repoRunThrows: new Error("duplicate key") });
    const res = await tool.handler({ goal: GOAL, repo_url: REPO });

    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({
      error: "repo_run_create_failed",
      message: "duplicate key",
    });
  });

  it("stringifies a non-Error repo_run throw", async () => {
    const { tool } = setup({ repoRunThrows: { code: "23505" } });
    const res = await tool.handler({ goal: GOAL, repo_url: REPO });

    expect(res.content).toMatchObject({ error: "repo_run_create_failed" });
    expect(typeof res.content.message).toBe("string");
  });
});
