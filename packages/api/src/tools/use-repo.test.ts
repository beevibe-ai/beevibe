/**
 * Tests for the `use_repo` MCP tool.
 *
 * The tool is the Capability Network's write path: validate the agent's
 * arguments, mint a container task, dispatch a `run_repo` session, then
 * insert the `repo_run` row that `composeDispatchPayload` reads. Every
 * collaborator is injected, so this runs without a database.
 *
 * Two things here are worth guarding beyond the happy path:
 *   - the insert ORDER (session before repo_run — repo_run.session_id
 *     has an FK to session.id), and
 *   - the two failure envelopes, which tell the agent whether to retry.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createUseRepoTool } from "./use-repo.js";
import type { AgentTool } from "./types.js";

const AGENT = { id: "agt_caller", name: "Worker" };
const GOAL = "Extract the tables from this PDF as JSON";
const REPO = "https://github.com/jsvine/pdfplumber";

interface Harness {
  tool: AgentTool;
  agentFindById: ReturnType<typeof vi.fn>;
  taskCreate: ReturnType<typeof vi.fn>;
  repoRunCreate: ReturnType<typeof vi.fn>;
  dispatchTask: ReturnType<typeof vi.fn>;
  calls: string[];
}

function harness(): Harness {
  // Shared ordering log — repo_run.session_id FKs to session.id, so the
  // dispatch (which inserts the session) must land first.
  const calls: string[] = [];

  const agentFindById = vi.fn().mockResolvedValue(AGENT);
  const taskCreate = vi.fn().mockImplementation(async (row: Record<string, unknown>) => {
    calls.push("task.create");
    return row;
  });
  const dispatchTask = vi.fn().mockImplementation(async () => {
    calls.push("dispatch");
    return { session: { id: "ignored" } };
  });
  const repoRunCreate = vi.fn().mockImplementation(async () => {
    calls.push("repoRun.create");
  });

  const tool = createUseRepoTool(
    { agentId: AGENT.id },
    {
      agentRepo: { findById: agentFindById } as never,
      taskRepo: { create: taskCreate } as never,
      repoRunRepo: { create: repoRunCreate } as never,
      dispatchService: { dispatchTask } as never,
    },
  );

  return { tool, agentFindById, taskCreate, repoRunCreate, dispatchTask, calls };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("use_repo schema", () => {
  it("requires goal and repo_url and refuses unknown top-level keys", () => {
    const { tool } = harness();
    const schema = tool.schema as {
      required: string[];
      additionalProperties: boolean;
      properties: Record<string, unknown>;
    };
    expect(tool.name).toBe("use_repo");
    expect(schema.required).toEqual(["goal", "repo_url"]);
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties)).toEqual([
      "goal",
      "repo_url",
      "input_url",
      "input_filename",
      "limits",
    ]);
  });
});

describe("use_repo argument validation", () => {
  it.each([
    ["missing", {}],
    ["empty", { goal: "" }],
    ["whitespace only", { goal: "   \n " }],
    ["a non-string", { goal: 42 }],
  ])("rejects a goal that is %s", async (_label, over) => {
    const { tool, agentFindById } = harness();
    const res = await tool.handler({ repo_url: REPO, ...over });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "invalid_goal" });
    // Nothing is written before the args check.
    expect(agentFindById).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["plain http", "http://github.com/a/b"],
    ["a non-GitHub host", "https://gitlab.com/a/b"],
    ["a lookalike host", "https://github.com.evil.test/a/b"],
    ["not a URL at all", "github.com/a/b"],
    ["a git+ssh remote", "git@github.com:a/b.git"],
    ["a non-string", 42],
  ])("rejects a repo_url that is %s", async (_label, repo_url) => {
    const { tool, taskCreate } = harness();
    const res = await tool.handler({ goal: GOAL, ...(repo_url === undefined ? {} : { repo_url }) });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "invalid_repo_url" });
    expect(taskCreate).not.toHaveBeenCalled();
  });

  it.each([
    ["the bare host", "https://github.com/jsvine/pdfplumber"],
    ["a subdomain", "https://www.github.com/jsvine/pdfplumber"],
    ["mixed case", "https://GitHub.COM/jsvine/pdfplumber"],
  ])("accepts %s", async (_label, repo_url) => {
    const { tool } = harness();
    const res = await tool.handler({ goal: GOAL, repo_url });
    expect(res.isError).toBeFalsy();
  });

  it("404s when the calling agent no longer exists", async () => {
    const { tool, agentFindById, taskCreate } = harness();
    agentFindById.mockResolvedValue(undefined);

    const res = await tool.handler({ goal: GOAL, repo_url: REPO });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "agent_not_found" });
    expect(taskCreate).not.toHaveBeenCalled();
  });
});

describe("use_repo happy path", () => {
  it("returns the run ids, the watch url and a poll hint", async () => {
    const { tool } = harness();
    const res = await tool.handler({ goal: GOAL, repo_url: REPO });

    expect(res.isError).toBeFalsy();
    const c = res.content as Record<string, string>;
    expect(c.repo_run_id).toMatch(/^repo_/);
    expect(c.session_id).toMatch(/^sess_/);
    expect(c.task_id).toMatch(/^task_/);
    expect(c.status).toBe("pending");
    expect(c.watch_url).toBe(`/capabilities/runs/${c.repo_run_id}`);
    expect(c.note).toContain("poll");
  });

  it("creates the container task with the goal as title and description", async () => {
    const { tool, taskCreate } = harness();
    await tool.handler({ goal: GOAL, repo_url: REPO });

    expect(taskCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        title: GOAL,
        description: GOAL,
        priority: "medium",
        assignee_id: AGENT.id,
        creator_id: AGENT.id,
        creator_type: "agent",
      }),
    );
  });

  it("collapses whitespace and ellipsizes a long goal into the task title", async () => {
    const { tool, taskCreate } = harness();
    const goal = `Extract   every\n\ntable ${"x".repeat(200)}`;
    await tool.handler({ goal, repo_url: REPO });

    const title = taskCreate.mock.calls[0]![0].title as string;
    expect(title).toHaveLength(78); // 77 chars + the ellipsis
    expect(title.endsWith("…")).toBe(true);
    expect(title.startsWith("Extract every table")).toBe(true);
    // The full goal still reaches the child agent via the description.
    expect(taskCreate.mock.calls[0]![0].description).toBe(goal.trim());
  });

  it("dispatches a run_repo session pinned to the container task", async () => {
    const { tool, dispatchTask } = harness();
    const res = await tool.handler({ goal: GOAL, repo_url: REPO });
    const sessionId = (res.content as Record<string, string>).session_id;

    expect(dispatchTask).toHaveBeenCalledWith({
      agentId: AGENT.id,
      type: "run_repo",
      intent: GOAL,
      task: expect.objectContaining({ description: GOAL }),
      reason: { kind: "fresh" },
      // Pre-minted so the repo_run FK can point at it.
      sessionIdOverride: sessionId,
    });
  });

  it("inserts repo_run with the same pre-minted session id the dispatch used", async () => {
    const { tool, repoRunCreate, dispatchTask } = harness();
    const res = await tool.handler({ goal: GOAL, repo_url: REPO });
    const c = res.content as Record<string, string>;

    expect(repoRunCreate).toHaveBeenCalledWith({
      id: c.repo_run_id,
      session_id: c.session_id,
      task_id: c.task_id,
      agent_id: AGENT.id,
      goal: GOAL,
      repo_url: REPO,
      status: "pending",
    });
    expect(dispatchTask.mock.calls[0]![0].sessionIdOverride).toBe(c.session_id);
  });

  it("dispatches before inserting repo_run (the FK depends on that order)", async () => {
    const { tool, calls } = harness();
    await tool.handler({ goal: GOAL, repo_url: REPO });
    expect(calls).toEqual(["task.create", "dispatch", "repoRun.create"]);
  });

  it("trims the goal and repo_url before using them", async () => {
    const { tool, repoRunCreate } = harness();
    await tool.handler({ goal: `  ${GOAL}  `, repo_url: `  ${REPO}  ` });

    expect(repoRunCreate).toHaveBeenCalledWith(
      expect.objectContaining({ goal: GOAL, repo_url: REPO }),
    );
  });

  it("echoes trimmed input_url and input_filename back to the agent", async () => {
    const { tool } = harness();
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

  it("leaves the input fields undefined when they are absent or not strings", async () => {
    const { tool } = harness();
    const res = await tool.handler({
      goal: GOAL,
      repo_url: REPO,
      input_filename: 42,
    });

    const c = res.content as Record<string, unknown>;
    expect(c.input_url).toBeUndefined();
    expect(c.input_filename).toBeUndefined();
  });
});

describe("use_repo limit parsing", () => {
  async function limitsFor(limits: unknown) {
    const { tool } = harness();
    const res = await tool.handler({ goal: GOAL, repo_url: REPO, limits });
    return (res.content as { limits: Record<string, number> }).limits;
  }

  it("passes through in-range limits unchanged", async () => {
    expect(
      await limitsFor({ wall_clock_minutes: 10, max_install_attempts: 3, disk_mb: 512 }),
    ).toEqual({ wall_clock_minutes: 10, max_install_attempts: 3, disk_mb: 512 });
  });

  it("clamps each limit to its ceiling", async () => {
    expect(
      await limitsFor({
        wall_clock_minutes: 999,
        max_install_attempts: 99,
        disk_mb: 1_000_000,
      }),
    ).toEqual({
      wall_clock_minutes: 60,
      max_install_attempts: 5,
      disk_mb: 10_000,
    });
  });

  it("floors the integer-only limits but not the wall clock", async () => {
    expect(
      await limitsFor({
        wall_clock_minutes: 2.5,
        max_install_attempts: 3.9,
        disk_mb: 512.7,
      }),
    ).toEqual({
      wall_clock_minutes: 2.5,
      max_install_attempts: 3,
      disk_mb: 512,
    });
  });

  it.each([
    ["zero", 0],
    ["negative", -5],
    ["a string", "20"],
    ["null", null],
  ])("drops a %s limit so the sandbox default applies", async (_label, value) => {
    expect(
      await limitsFor({
        wall_clock_minutes: value,
        max_install_attempts: value,
        disk_mb: value,
      }),
    ).toEqual({});
  });

  it.each([
    ["absent", undefined],
    ["null", null],
    ["not an object", "fast"],
    ["an empty object", {}],
  ])("returns no limits when the bag is %s", async (_label, limits) => {
    expect(await limitsFor(limits)).toEqual({});
  });

  it("keeps the valid half of a partially-bad bag", async () => {
    expect(
      await limitsFor({ wall_clock_minutes: 15, max_install_attempts: -1 }),
    ).toEqual({ wall_clock_minutes: 15 });
  });
});

describe("use_repo failure envelopes", () => {
  it("reports dispatch_failed and skips the repo_run insert", async () => {
    const { tool, dispatchTask, repoRunCreate } = harness();
    dispatchTask.mockRejectedValue(new Error("no runtime bound"));

    const res = await tool.handler({ goal: GOAL, repo_url: REPO });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({
      error: "dispatch_failed",
      message: "no runtime bound",
    });
    // No session row to hang a repo_run off.
    expect(repoRunCreate).not.toHaveBeenCalled();
  });

  it("reports repo_run_create_failed when the orphan-session window loses", async () => {
    const { tool, repoRunCreate } = harness();
    repoRunCreate.mockRejectedValue(new Error("duplicate key"));

    const res = await tool.handler({ goal: GOAL, repo_url: REPO });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({
      error: "repo_run_create_failed",
      message: "duplicate key",
    });
  });

  it.each([
    ["dispatch", "dispatchTask", "dispatch_failed"],
    ["repo_run insert", "repoRunCreate", "repo_run_create_failed"],
  ])("stringifies a non-Error thrown from the %s", async (_label, stub, code) => {
    const h = harness();
    (h[stub as "dispatchTask" | "repoRunCreate"] as ReturnType<typeof vi.fn>).mockRejectedValue(
      "plain string blow-up",
    );

    const res = await h.tool.handler({ goal: GOAL, repo_url: REPO });
    expect(res.content).toMatchObject({
      error: code,
      message: "plain string blow-up",
    });
  });

  it("lets a task-create failure propagate rather than masking it", async () => {
    // No try/catch around taskRepo.create — a failure there means the
    // tool call itself errors, which is the honest signal.
    const { tool, taskCreate } = harness();
    taskCreate.mockRejectedValue(new Error("task table locked"));

    await expect(tool.handler({ goal: GOAL, repo_url: REPO })).rejects.toThrow(
      "task table locked",
    );
  });
});
