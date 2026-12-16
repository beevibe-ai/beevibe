import { describe, expect, it, vi } from "vitest";
import type {
  Agent,
  AgentRepository,
  NewTask,
  RepoRunRepository,
  Task,
  TaskRepository,
} from "@beevibe/core";
import type { DispatchService } from "@beevibe/core/services/dispatch-service";
import { createUseRepoTool, type UseRepoServices } from "./use-repo.js";

/**
 * use_repo hands an arbitrary GitHub repo to a sandboxed child agent.
 * Two things in here are worth pinning:
 *
 *   1. The guard on `repo_url`. It is the only check standing between
 *      agent-supplied text and a clone inside the sandbox, so the
 *      accept/reject set is asserted explicitly rather than by example.
 *   2. The write ordering. `repo_run.session_id` has an FK to
 *      `session.id`, so the dispatch (which creates the session row)
 *      must land before the repo_run insert. The comments in the module
 *      explain why; these tests make the order observable.
 *
 * Repos and the dispatch service are faked — the ordering under test is
 * the tool's, and the FK itself is the DB suites' business.
 */

const NOW = new Date("2026-01-01T00:00:00Z");

function fakeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "ag_caller",
    name: "caller",
    owner_id: "usr_1",
    hierarchy_level: "ic",
    runtime_config: { cli: "claude_code" },
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  } as Agent;
}

function fakeTask(input: NewTask): Task {
  return { ...input, status: "pending", created_at: NOW, updated_at: NOW } as Task;
}

interface Harness {
  services: UseRepoServices;
  findById: ReturnType<typeof vi.fn>;
  createTask: ReturnType<typeof vi.fn>;
  createRepoRun: ReturnType<typeof vi.fn>;
  dispatchTask: ReturnType<typeof vi.fn>;
  /** Names of the side-effecting calls, in the order they happened. */
  order: string[];
}

function harness(opts?: {
  agent?: Agent | null;
  dispatchTask?: () => Promise<unknown>;
  createRepoRun?: () => Promise<unknown>;
}): Harness {
  const order: string[] = [];
  const agent = opts?.agent === undefined ? fakeAgent() : opts.agent;

  const findById = vi.fn(async () => agent);
  const createTask = vi.fn(async (input: NewTask) => {
    order.push("task");
    return fakeTask(input);
  });
  const dispatchTask = vi.fn(async (...args: unknown[]) => {
    order.push("dispatch");
    if (opts?.dispatchTask) return opts.dispatchTask();
    return { session: { id: "sess_x" }, runtime_id: "rt_1" };
  });
  const createRepoRun = vi.fn(async (...args: unknown[]) => {
    order.push("repo_run");
    if (opts?.createRepoRun) return opts.createRepoRun();
    return args[0];
  });

  return {
    services: {
      agentRepo: { findById } as unknown as AgentRepository,
      taskRepo: { create: createTask } as unknown as TaskRepository,
      repoRunRepo: { create: createRepoRun } as unknown as RepoRunRepository,
      dispatchService: { dispatchTask } as unknown as DispatchService,
    },
    findById,
    createTask,
    createRepoRun,
    dispatchTask,
    order,
  };
}

function tool(h: Harness, agentId = "ag_caller") {
  return createUseRepoTool({ agentId }, h.services);
}

const OK = { goal: "Extract the tables as JSON", repo_url: "https://github.com/a/b" };

/** First argument the spy was called with, asserting it was called. */
function firstArg<T>(fn: ReturnType<typeof vi.fn>): T {
  const call = fn.mock.calls[0];
  if (!call) throw new Error("expected the spy to have been called");
  return call[0] as T;
}

/** The NewTask handed to taskRepo.create. */
const taskArg = (h: Harness) => firstArg<NewTask>(h.createTask);
/** The row handed to repoRunRepo.create. */
const repoRunArg = (h: Harness) => firstArg<Record<string, unknown>>(h.createRepoRun);
/** The DispatchInput handed to dispatchService.dispatchTask. */
const dispatchArg = (h: Harness) =>
  firstArg<{ sessionIdOverride?: string; task?: { id: string } }>(h.dispatchTask);

describe("use_repo tool definition", () => {
  it("requires a goal and a repo_url", () => {
    const t = tool(harness());
    expect(t.name).toBe("use_repo");
    expect(t.schema.required).toEqual(["goal", "repo_url"]);
  });
});

describe("input validation", () => {
  it("rejects a blank, whitespace or non-string goal before any write", async () => {
    const h = harness();
    for (const goal of ["", "   ", 7, null, undefined]) {
      const res = await tool(h).handler({ ...OK, goal });
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe("invalid_goal");
    }
    expect(h.createTask).not.toHaveBeenCalled();
    expect(h.dispatchTask).not.toHaveBeenCalled();
  });

  it("accepts github.com and its subdomains over https", async () => {
    for (const repo_url of [
      "https://github.com/owner/repo",
      "https://www.github.com/owner/repo",
      "https://GitHub.com/owner/repo",
      "https://github.com/owner/repo.git",
    ]) {
      const h = harness();
      const res = await tool(h).handler({ ...OK, repo_url });
      expect(res.isError, repo_url).toBeUndefined();
    }
  });

  it("rejects non-github hosts, non-https schemes and unparseable urls", async () => {
    for (const repo_url of [
      "http://github.com/owner/repo", // plaintext
      "https://gitlab.com/owner/repo", // wrong host
      "https://notgithub.com/owner/repo",
      "https://github.com.evil.test/owner/repo", // suffix-match attempt
      "git@github.com:owner/repo.git", // ssh
      "file:///etc/passwd",
      "not a url",
      "",
      "   ",
      7, // non-string: coerced to "" rather than stringified
      null,
      undefined,
    ]) {
      const h = harness();
      const label = String(repo_url);
      const res = await tool(h).handler({ ...OK, repo_url });
      expect(res.isError, label).toBe(true);
      expect(res.content.error, label).toBe("invalid_repo_url");
      expect(h.createTask, label).not.toHaveBeenCalled();
    }
  });

  it("checks the goal before the repo_url", async () => {
    const h = harness();
    const res = await tool(h).handler({ goal: "", repo_url: "https://evil.test" });
    expect(res.content.error).toBe("invalid_goal");
  });

  it("trims the goal and repo_url", async () => {
    const h = harness();
    await tool(h).handler({ goal: "  do a thing  ", repo_url: "  https://github.com/a/b  " });

    expect(taskArg(h).description).toBe("do a thing");
    expect(repoRunArg(h).repo_url).toBe("https://github.com/a/b");
  });
});

describe("limit clamping", () => {
  it("passes sane limits through untouched", async () => {
    const h = harness();
    const res = await tool(h).handler({
      ...OK,
      limits: { wall_clock_minutes: 10, max_install_attempts: 3, disk_mb: 4096 },
    });

    expect(res.content.limits).toEqual({
      wall_clock_minutes: 10,
      max_install_attempts: 3,
      disk_mb: 4096,
    });
  });

  it("caps each limit at its ceiling", async () => {
    const h = harness();
    const res = await tool(h).handler({
      ...OK,
      limits: { wall_clock_minutes: 600, max_install_attempts: 99, disk_mb: 1_000_000 },
    });

    // Ceilings are the sandbox's protection against an agent asking for
    // an hour-long run on a 1TB layer.
    expect(res.content.limits).toEqual({
      wall_clock_minutes: 60,
      max_install_attempts: 5,
      disk_mb: 10_000,
    });
  });

  it("floors the integer limits", async () => {
    const h = harness();
    const res = await tool(h).handler({
      ...OK,
      limits: { max_install_attempts: 2.9, disk_mb: 512.7 },
    });

    expect(res.content.limits).toEqual({ max_install_attempts: 2, disk_mb: 512 });
  });

  it("drops zero, negative and non-numeric limits", async () => {
    const h = harness();
    const res = await tool(h).handler({
      ...OK,
      limits: { wall_clock_minutes: 0, max_install_attempts: -1, disk_mb: "2048" },
    });

    // Dropped rather than clamped to a floor: absent means "use the
    // documented default", which is what a nonsense value deserves.
    expect(res.content.limits).toEqual({});
  });

  it("treats a missing or non-object limits as empty", async () => {
    for (const limits of [undefined, null, "big", 7]) {
      const h = harness();
      const res = await tool(h).handler({ ...OK, limits });
      expect(res.content.limits).toEqual({});
    }
  });
});

describe("container task", () => {
  it("pins creator and assignee to the resolved agent", async () => {
    const h = harness({ agent: fakeAgent({ id: "ag_real" }) });
    await tool(h, "ag_token").handler(OK);

    // The row is pinned to the agent the repo returned, not the id the
    // caller presented.
    expect(h.findById).toHaveBeenCalledWith("ag_token");
    expect(taskArg(h)).toMatchObject({
      assignee_id: "ag_real",
      creator_id: "ag_real",
      creator_type: "agent",
      priority: "medium",
    });
  });

  it("uses the goal verbatim as the title when it is short", async () => {
    const h = harness();
    await tool(h).handler({ ...OK, goal: "Extract tables" });
    expect(taskArg(h).title).toBe("Extract tables");
  });

  it("collapses whitespace and truncates a long goal for the title", async () => {
    const h = harness();
    const goal = "word ".repeat(40).trim();
    await tool(h).handler({ ...OK, goal });

    const title = taskArg(h).title;
    expect(title).toHaveLength(78); // 77 chars + the ellipsis
    expect(title.endsWith("…")).toBe(true);
    expect(title).not.toMatch(/\s\s/);
    // The full goal still reaches the child agent via the description.
    expect(taskArg(h).description).toBe(goal);
  });

  it("does not truncate a goal of exactly the 80-char limit", async () => {
    const h = harness();
    const goal = "x".repeat(80);
    await tool(h).handler({ ...OK, goal });

    expect(taskArg(h).title).toBe(goal);
  });
});

describe("happy path", () => {
  it("dispatches before inserting the repo_run", async () => {
    const h = harness();
    await tool(h).handler(OK);

    // The FK direction makes this mandatory, not stylistic.
    expect(h.order).toEqual(["task", "dispatch", "repo_run"]);
  });

  it("dispatches a run_repo session under the pre-minted session id", async () => {
    const h = harness();
    const res = await tool(h).handler(OK);

    const dispatch = dispatchArg(h);
    expect(dispatch).toMatchObject({
      agentId: "ag_caller",
      type: "run_repo",
      intent: OK.goal,
      reason: { kind: "fresh" },
    });
    // The override is what lets the repo_run row point at the session.
    expect(dispatch.sessionIdOverride).toBe(res.content.session_id);
    expect(dispatch.task?.id).toBe(res.content.task_id);
  });

  it("links the repo_run to the same session and task it reports", async () => {
    const h = harness();
    const res = await tool(h).handler(OK);

    const row = repoRunArg(h);
    expect(row).toMatchObject({
      id: res.content.repo_run_id,
      session_id: res.content.session_id,
      task_id: res.content.task_id,
      agent_id: "ag_caller",
      goal: OK.goal,
      repo_url: OK.repo_url,
      status: "pending",
    });
  });

  it("returns pending ids plus a watch url the UI can resolve", async () => {
    const h = harness();
    const res = await tool(h).handler(OK);

    expect(res.isError).toBeUndefined();
    expect(res.content.status).toBe("pending");
    expect(res.content.watch_url).toBe(`/capabilities/runs/${res.content.repo_run_id}`);
    expect(res.content.note).toMatch(/poll/i);
  });

  it("mints a distinct repo_run and session per call", async () => {
    const h = harness();
    const first = await tool(h).handler(OK);
    const second = await tool(h).handler(OK);

    expect(first.content.repo_run_id).not.toBe(second.content.repo_run_id);
    expect(first.content.session_id).not.toBe(second.content.session_id);
  });

  it("forwards optional input_url and input_filename, trimmed", async () => {
    const h = harness();
    const res = await tool(h).handler({
      ...OK,
      input_url: "  https://example.test/a.pdf  ",
      input_filename: "  a.pdf  ",
    });

    expect(res.content.input_url).toBe("https://example.test/a.pdf");
    expect(res.content.input_filename).toBe("a.pdf");
  });

  it("omits the input fields when not supplied", async () => {
    const h = harness();
    const res = await tool(h).handler(OK);

    expect(res.content.input_url).toBeUndefined();
    expect(res.content.input_filename).toBeUndefined();
  });
});

describe("failure paths", () => {
  it("refuses when the calling agent does not resolve", async () => {
    const h = harness({ agent: null });
    const res = await tool(h).handler(OK);

    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("agent_not_found");
    // Nothing was written: no orphan task for an agent that isn't there.
    expect(h.createTask).not.toHaveBeenCalled();
    expect(h.dispatchTask).not.toHaveBeenCalled();
  });

  it("reports dispatch_failed and skips the repo_run insert", async () => {
    const h = harness({
      dispatchTask: async () => {
        throw new Error("no daemon registered");
      },
    });
    const res = await tool(h).handler(OK);

    expect(res.isError).toBe(true);
    expect(res.content).toEqual({
      error: "dispatch_failed",
      message: "no daemon registered",
    });
    // Inserting the repo_run now would violate the session FK.
    expect(h.createRepoRun).not.toHaveBeenCalled();
  });

  it("reports repo_run_create_failed rather than silently orphaning a session", async () => {
    const h = harness({
      createRepoRun: async () => {
        throw new Error("duplicate key");
      },
    });
    const res = await tool(h).handler(OK);

    // The session row landed and self-recovers (composeDispatchPayload
    // finds no repo_run and fails it), but the agent must be told so it
    // doesn't wait on a run that will never report.
    expect(res.isError).toBe(true);
    expect(res.content).toEqual({
      error: "repo_run_create_failed",
      message: "duplicate key",
    });
    expect(h.dispatchTask).toHaveBeenCalled();
  });

  it("stringifies a non-Error thrown from either write", async () => {
    const dispatch = harness({
      dispatchTask: async () => {
        throw "offline";
      },
    });
    expect((await tool(dispatch).handler(OK)).content.message).toBe("offline");

    const insert = harness({
      createRepoRun: async () => {
        throw "offline";
      },
    });
    expect((await tool(insert).handler(OK)).content.message).toBe("offline");
  });
});
