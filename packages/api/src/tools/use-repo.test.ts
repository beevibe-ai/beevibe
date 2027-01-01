/**
 * Tests for the `use_repo` MCP tool.
 *
 * Every collaborator is injected, so the handler runs against plain
 * stubs — no database, no Docker, no daemon. The interesting surface is
 * the input validation ladder, the clamping in `parseLimits`, the
 * container-task title cut, and the two-step dispatch → repo_run insert
 * whose ORDER matters (repo_run.session_id FKs to session.id, so the
 * session must exist first). Both failure points in that sequence have
 * distinct error codes the calling agent branches on.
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

const AGENT_ID = "agt_caller";
const REPO_URL = "https://github.com/owner/tool-repo";

interface Harness {
  services: UseRepoServices;
  agentFindById: ReturnType<typeof vi.fn>;
  taskCreate: ReturnType<typeof vi.fn>;
  repoRunCreate: ReturnType<typeof vi.fn>;
  dispatchTask: ReturnType<typeof vi.fn>;
}

/**
 * `taskRepo.create` echoes the row it was handed, which is what the real
 * repo does — the handler reads `containerTask.id` back out of it.
 */
function harness(overrides: Partial<Harness> = {}): Harness {
  const agentFindById =
    overrides.agentFindById ??
    vi.fn(async (id: string) =>
      id === AGENT_ID ? ({ id: AGENT_ID, name: "caller" } as Agent) : undefined,
    );
  const taskCreate = overrides.taskCreate ?? vi.fn(async (row: Task) => row);
  const repoRunCreate = overrides.repoRunCreate ?? vi.fn(async () => undefined);
  const dispatchTask = overrides.dispatchTask ?? vi.fn(async () => ({}));

  return {
    agentFindById,
    taskCreate,
    repoRunCreate,
    dispatchTask,
    services: {
      agentRepo: { findById: agentFindById } as unknown as AgentRepository,
      taskRepo: { create: taskCreate } as unknown as TaskRepository,
      repoRunRepo: { create: repoRunCreate } as unknown as RepoRunRepository,
      dispatchService: { dispatchTask } as unknown as DispatchService,
    },
  };
}

function tool(h: Harness, agentId = AGENT_ID) {
  return createUseRepoTool({ agentId }, h.services);
}

describe("use_repo — tool definition", () => {
  it("exposes the name the MCP client dispatches on", () => {
    expect(tool(harness()).name).toBe("use_repo");
  });

  it("requires goal + repo_url in the advertised schema", () => {
    const schema = tool(harness()).schema as {
      required: string[];
      additionalProperties: boolean;
    };
    expect(schema.required).toEqual(["goal", "repo_url"]);
    // The agent gets a hard failure rather than silently-dropped keys.
    expect(schema.additionalProperties).toBe(false);
  });
});

describe("use_repo — input validation", () => {
  it("rejects a missing goal before touching any collaborator", async () => {
    const h = harness();
    const res = await tool(h).handler({ repo_url: REPO_URL });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("invalid_goal");
    expect(h.agentFindById).not.toHaveBeenCalled();
    expect(h.taskCreate).not.toHaveBeenCalled();
  });

  it("rejects a whitespace-only goal", async () => {
    const res = await tool(harness()).handler({ goal: "   \n ", repo_url: REPO_URL });
    expect(res.content.error).toBe("invalid_goal");
  });

  it("rejects a non-string goal", async () => {
    const res = await tool(harness()).handler({ goal: 42, repo_url: REPO_URL });
    expect(res.content.error).toBe("invalid_goal");
  });

  it("rejects a missing repo_url", async () => {
    const res = await tool(harness()).handler({ goal: "extract tables" });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("invalid_repo_url");
  });

  // The host allowlist is the security boundary for the sandbox clone —
  // a non-GitHub host must never reach dispatch.
  it.each([
    ["plain http", "http://github.com/owner/repo"],
    ["a non-GitHub host", "https://gitlab.com/owner/repo"],
    ["a lookalike host", "https://github.com.evil.example/owner/repo"],
    ["a non-URL string", "owner/repo"],
    ["an ssh remote", "git@github.com:owner/repo.git"],
  ])("rejects %s", async (_label, url) => {
    const h = harness();
    const res = await tool(h).handler({ goal: "do the thing", repo_url: url });
    expect(res.content.error).toBe("invalid_repo_url");
    expect(h.dispatchTask).not.toHaveBeenCalled();
  });

  it.each([
    ["apex github.com", "https://github.com/owner/repo"],
    ["a github.com subdomain", "https://www.github.com/owner/repo"],
  ])("accepts %s", async (_label, url) => {
    const res = await tool(harness()).handler({ goal: "do the thing", repo_url: url });
    expect(res.isError).toBeUndefined();
  });

  it("reports agent_not_found when the caller's agent row is gone", async () => {
    const h = harness();
    const res = await tool(h, "agt_ghost").handler({
      goal: "do the thing",
      repo_url: REPO_URL,
    });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("agent_not_found");
    expect(h.taskCreate).not.toHaveBeenCalled();
  });
});

describe("use_repo — container task", () => {
  it("pins creator and assignee to the resolved agent", async () => {
    const h = harness();
    await tool(h).handler({ goal: "extract tables", repo_url: REPO_URL });
    expect(h.taskCreate).toHaveBeenCalledTimes(1);
    expect(h.taskCreate.mock.calls[0]![0]).toMatchObject({
      title: "extract tables",
      description: "extract tables",
      priority: "medium",
      assignee_id: AGENT_ID,
      creator_id: AGENT_ID,
      creator_type: "agent",
    });
  });

  it("collapses whitespace in the title but keeps the description verbatim", async () => {
    const h = harness();
    const goal = "extract   the\n\ntables";
    await tool(h).handler({ goal, repo_url: REPO_URL });
    const row = h.taskCreate.mock.calls[0]![0] as Task;
    expect(row.title).toBe("extract the tables");
    expect(row.description).toBe(goal);
  });

  it("cuts an over-long title to 77 chars plus an ellipsis", async () => {
    const h = harness();
    const goal = "x".repeat(200);
    await tool(h).handler({ goal, repo_url: REPO_URL });
    const { title } = h.taskCreate.mock.calls[0]![0] as Task;
    expect(title).toHaveLength(78);
    expect(title.endsWith("…")).toBe(true);
    expect(title.slice(0, -1)).toBe("x".repeat(77));
  });

  it("leaves a title of exactly 80 chars uncut", async () => {
    const h = harness();
    await tool(h).handler({ goal: "y".repeat(80), repo_url: REPO_URL });
    const { title } = h.taskCreate.mock.calls[0]![0] as Task;
    expect(title).toBe("y".repeat(80));
  });
});

describe("use_repo — dispatch ordering", () => {
  it("dispatches the session before inserting repo_run (FK ordering)", async () => {
    const order: string[] = [];
    const h = harness({
      dispatchTask: vi.fn(async () => {
        order.push("dispatch");
        return {};
      }),
      repoRunCreate: vi.fn(async () => {
        order.push("repo_run");
      }),
    });
    await tool(h).handler({ goal: "extract tables", repo_url: REPO_URL });
    expect(order).toEqual(["dispatch", "repo_run"]);
  });

  it("dispatches a run_repo session under the pre-minted session id", async () => {
    const h = harness();
    const res = await tool(h).handler({ goal: "extract tables", repo_url: REPO_URL });
    const dispatched = h.dispatchTask.mock.calls[0]![0] as Record<string, unknown>;
    expect(dispatched).toMatchObject({
      agentId: AGENT_ID,
      type: "run_repo",
      intent: "extract tables",
      reason: { kind: "fresh" },
    });
    // The id the handler minted is the one it dispatches under AND the
    // one it reports back, so the daemon can correlate them.
    expect(dispatched.sessionIdOverride).toBe(res.content.session_id);
  });

  it("links repo_run to the same session, task and agent", async () => {
    const h = harness();
    const res = await tool(h).handler({ goal: "extract tables", repo_url: REPO_URL });
    expect(h.repoRunCreate.mock.calls[0]![0]).toMatchObject({
      id: res.content.repo_run_id,
      session_id: res.content.session_id,
      task_id: res.content.task_id,
      agent_id: AGENT_ID,
      goal: "extract tables",
      repo_url: REPO_URL,
      status: "pending",
    });
  });

  it("trims surrounding whitespace off the repo url it persists", async () => {
    const h = harness();
    await tool(h).handler({ goal: "g", repo_url: `  ${REPO_URL}  ` });
    expect(h.repoRunCreate.mock.calls[0]![0]).toMatchObject({ repo_url: REPO_URL });
  });
});

describe("use_repo — failure paths", () => {
  it("returns dispatch_failed and skips the repo_run insert when dispatch throws", async () => {
    const h = harness({
      dispatchTask: vi.fn(async () => {
        throw new Error("no runtime bound");
      }),
    });
    const res = await tool(h).handler({ goal: "extract tables", repo_url: REPO_URL });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({
      error: "dispatch_failed",
      message: "no runtime bound",
    });
    expect(h.repoRunCreate).not.toHaveBeenCalled();
  });

  it("stringifies a non-Error thrown out of dispatch", async () => {
    const h = harness({
      dispatchTask: vi.fn(async () => {
        throw "plain string";
      }),
    });
    const res = await tool(h).handler({ goal: "g", repo_url: REPO_URL });
    expect(res.content).toMatchObject({
      error: "dispatch_failed",
      message: "plain string",
    });
  });

  // The session row has already landed here, so the agent must be told
  // rather than left waiting on a run that will self-fail.
  it("surfaces repo_run_create_failed when the repo_run insert throws", async () => {
    const h = harness({
      repoRunCreate: vi.fn(async () => {
        throw new Error("duplicate key");
      }),
    });
    const res = await tool(h).handler({ goal: "extract tables", repo_url: REPO_URL });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({
      error: "repo_run_create_failed",
      message: "duplicate key",
    });
  });

  it("stringifies a non-Error thrown out of the repo_run insert", async () => {
    const h = harness({
      repoRunCreate: vi.fn(async () => {
        throw 500;
      }),
    });
    const res = await tool(h).handler({ goal: "g", repo_url: REPO_URL });
    expect(res.content).toMatchObject({
      error: "repo_run_create_failed",
      message: "500",
    });
  });
});

describe("use_repo — limits clamping", () => {
  async function limitsFor(raw: unknown): Promise<Record<string, unknown>> {
    const res = await tool(harness()).handler({
      goal: "g",
      repo_url: REPO_URL,
      limits: raw,
    });
    return res.content.limits as Record<string, unknown>;
  }

  it("defaults to an empty object when limits is absent", async () => {
    expect(await limitsFor(undefined)).toEqual({});
  });

  it.each([
    ["null", null],
    ["a string", "20"],
    ["a number", 20],
  ])("ignores limits passed as %s", async (_label, raw) => {
    expect(await limitsFor(raw)).toEqual({});
  });

  it("passes through in-range values untouched", async () => {
    expect(
      await limitsFor({ wall_clock_minutes: 15, max_install_attempts: 3, disk_mb: 1024 }),
    ).toEqual({ wall_clock_minutes: 15, max_install_attempts: 3, disk_mb: 1024 });
  });

  it("clamps each limit to its ceiling", async () => {
    expect(
      await limitsFor({
        wall_clock_minutes: 9000,
        max_install_attempts: 99,
        disk_mb: 999_999,
      }),
    ).toEqual({ wall_clock_minutes: 60, max_install_attempts: 5, disk_mb: 10_000 });
  });

  it("floors fractional counts that must be whole", async () => {
    expect(await limitsFor({ max_install_attempts: 2.9, disk_mb: 512.7 })).toEqual({
      max_install_attempts: 2,
      disk_mb: 512,
    });
  });

  // wall_clock_minutes is deliberately NOT floored — a 1.5-minute cap is
  // meaningful where 1.5 install attempts is not.
  it("keeps a fractional wall_clock_minutes", async () => {
    expect(await limitsFor({ wall_clock_minutes: 1.5 })).toEqual({
      wall_clock_minutes: 1.5,
    });
  });

  it.each([
    ["zero", 0],
    ["negative", -5],
    ["non-numeric", "10"],
  ])("drops a %s wall_clock_minutes", async (_label, value) => {
    expect(await limitsFor({ wall_clock_minutes: value })).toEqual({});
  });

  it("keeps the valid siblings of an invalid limit", async () => {
    expect(await limitsFor({ wall_clock_minutes: -1, disk_mb: 256 })).toEqual({
      disk_mb: 256,
    });
  });
});

describe("use_repo — success envelope", () => {
  it("returns the row ids, a pending status and the watch url", async () => {
    const res = await tool(harness()).handler({
      goal: "extract tables",
      repo_url: REPO_URL,
    });
    expect(res.isError).toBeUndefined();
    const c = res.content;
    expect(c.status).toBe("pending");
    expect(c.repo_run_id).toMatch(/^repo_/);
    expect(c.session_id).toMatch(/^sess_/);
    expect(c.watch_url).toBe(`/capabilities/runs/${String(c.repo_run_id)}`);
    // The note is the agent-facing "don't re-call me" hint.
    expect(String(c.note)).toContain("poll");
  });

  it("echoes trimmed input_url and input_filename back to the agent", async () => {
    const res = await tool(harness()).handler({
      goal: "extract tables",
      repo_url: REPO_URL,
      input_url: "  https://example.com/doc.pdf  ",
      input_filename: "  doc.pdf  ",
    });
    expect(res.content).toMatchObject({
      input_url: "https://example.com/doc.pdf",
      input_filename: "doc.pdf",
    });
  });

  it("leaves input fields undefined when they are absent or non-strings", async () => {
    const res = await tool(harness()).handler({
      goal: "extract tables",
      repo_url: REPO_URL,
      input_filename: 7,
    });
    expect(res.content.input_url).toBeUndefined();
    expect(res.content.input_filename).toBeUndefined();
  });
});
