/**
 * use_repo MCP tool — unit tests with vitest fakes (no DB, no Docker).
 *
 * The handler is where the Capability Network's correctness lives: it is
 * the only thing standing between an agent's free-text input and a
 * dispatched sandbox run. Three clusters of risk, all covered here:
 *
 *   1. Input gating — `goal` and `repo_url` are agent-authored strings.
 *      `isLikelyGithubUrl` is the allowlist that keeps `use_repo` from
 *      cloning an arbitrary host, so the protocol + hostname rules get
 *      exhaustive cases rather than one happy example.
 *   2. Write ordering — `repo_run.session_id` has a FK to `session.id`,
 *      so `dispatchTask` (which creates the session row) MUST land
 *      before `repoRunRepo.create`. The source comment calls this out;
 *      these tests make it a regression test instead of a comment.
 *   3. Partial-failure envelopes — a dispatch throw and a repo_run
 *      throw are different error codes with different recovery stories,
 *      and the orphan-session path must still surface an error rather
 *      than reporting a run the agent will wait on forever.
 *
 * `parseLimits` / `containerTaskTitle` / `isLikelyGithubUrl` are module
 * private, so they're exercised through the handler: limits echo back in
 * the success payload and the title shows up on the `taskRepo.create`
 * call.
 */
import { describe, expect, it, vi } from "vitest";
import type {
  Agent,
  AgentRepository,
  RepoRun,
  RepoRunRepository,
  Session,
  Task,
  TaskRepository,
} from "@beevibe/core";
import type { DispatchService } from "@beevibe/core/services/dispatch-service";
import { createUseRepoTool, type UseRepoServices } from "./use-repo.js";

// ── Fakes ────────────────────────────────────────────────────────────────

const AGENT_ID = "agent_caller";
const REPO = "https://github.com/acme/pdfplumber";

function fakeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: AGENT_ID,
    name: "Caller",
    owner_id: "person_1",
    hierarchy_level: "team",
    runtime_config: { type: "claude" },
    created_at: new Date("2026-04-01"),
    updated_at: new Date("2026-04-01"),
    ...overrides,
  } as Agent;
}

function buildServices(
  overrides: {
    agentRepo?: Partial<AgentRepository>;
    taskRepo?: Partial<TaskRepository>;
    repoRunRepo?: Partial<RepoRunRepository>;
    dispatchService?: Partial<DispatchService>;
  } = {},
) {
  // Call order across the three collaborators, so the FK-ordering test
  // can assert dispatch lands before the repo_run insert.
  const calls: string[] = [];

  const agentRepo = {
    findById: vi.fn(async () => fakeAgent()),
    ...overrides.agentRepo,
  } as unknown as AgentRepository;

  const taskRepo = {
    create: vi.fn(async (input: Parameters<TaskRepository["create"]>[0]) => {
      calls.push("task.create");
      return {
        status: "todo",
        created_at: new Date("2026-04-01"),
        updated_at: new Date("2026-04-01"),
        ...input,
      } as Task;
    }),
    ...overrides.taskRepo,
  } as unknown as TaskRepository;

  const repoRunRepo = {
    create: vi.fn(async (input: Parameters<RepoRunRepository["create"]>[0]) => {
      calls.push("repoRun.create");
      return { transcript: [], ...input } as RepoRun;
    }),
    ...overrides.repoRunRepo,
  } as unknown as RepoRunRepository;

  const dispatchService = {
    dispatchTask: vi.fn(async (input: { agentId: string }) => {
      calls.push("dispatch");
      return {
        session: { id: "sess_ignored", agent_id: input.agentId } as Session,
        runtime_id: null,
      };
    }),
    ...overrides.dispatchService,
  } as unknown as DispatchService;

  const services: UseRepoServices = {
    agentRepo,
    taskRepo,
    repoRunRepo,
    dispatchService,
  };
  return { services, agentRepo, taskRepo, repoRunRepo, dispatchService, calls };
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

function build(overrides: Parameters<typeof buildServices>[0] = {}) {
  const ctx = buildServices(overrides);
  return { ...ctx, tool: createUseRepoTool({ agentId: AGENT_ID }, ctx.services) };
}

// ── Surface ──────────────────────────────────────────────────────────────

describe("createUseRepoTool — tool surface", () => {
  it("is named use_repo and requires goal + repo_url", () => {
    const { tool } = build();
    expect(tool.name).toBe("use_repo");
    // The schema is sent verbatim to MCP clients; the required pair is
    // the contract agents code against.
    expect(tool.schema.required).toEqual(["goal", "repo_url"]);
    expect(tool.schema.additionalProperties).toBe(false);
  });

  it("tells agents sandboxed installs are not system installs", () => {
    // The description is load-bearing: without this sentence agents
    // report an install blocker instead of reaching for use_repo.
    const { tool } = build();
    expect(tool.description).toContain("NOT system installs");
    expect(tool.description).toContain("find_repo");
  });
});

// ── Input gating ─────────────────────────────────────────────────────────

describe("createUseRepoTool — goal validation", () => {
  it.each([
    ["missing", {}],
    ["empty string", { goal: "" }],
    ["whitespace only", { goal: "   \n\t " }],
    ["not a string", { goal: 42 }],
    ["null", { goal: null }],
  ])("rejects a %s goal", async (_label, input) => {
    const { tool, taskRepo, dispatchService } = build();
    const res = await tool.handler({ repo_url: REPO, ...input });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("invalid_goal");
    // Gate must short-circuit before any write.
    expect(taskRepo.create).not.toHaveBeenCalled();
    expect(dispatchService.dispatchTask).not.toHaveBeenCalled();
  });
});

describe("createUseRepoTool — repo_url validation", () => {
  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["whitespace only", "    "],
    // Protocol allowlist: https only. A plain-http or git+ssh clone
    // would bypass the sandbox's TLS assumptions.
    ["http (not https)", "http://github.com/acme/tool"],
    ["ssh", "git@github.com:acme/tool.git"],
    // Hostname allowlist. The lookalike cases are the ones that matter:
    // a naive `includes("github.com")` would let all three through.
    ["a non-github host", "https://gitlab.com/acme/tool"],
    ["a github.com path on another host", "https://evil.com/github.com/acme"],
    ["a github.com prefix host", "https://github.com.evil.com/acme/tool"],
    ["a notgithub.com host", "https://notgithub.com/acme/tool"],
    ["unparseable", "not a url at all"],
  ])("rejects %s", async (_label, repoUrl) => {
    const { tool, taskRepo } = build();
    const res = await tool.handler({
      goal: "extract tables",
      ...(repoUrl === undefined ? {} : { repo_url: repoUrl }),
    });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("invalid_repo_url");
    expect(taskRepo.create).not.toHaveBeenCalled();
  });

  it.each([
    ["apex github.com", "https://github.com/acme/tool"],
    ["a github.com subdomain", "https://gist.github.com/acme/123"],
    ["mixed-case host", "https://GitHub.COM/acme/tool"],
    ["surrounding whitespace", "  https://github.com/acme/tool  "],
  ])("accepts %s", async (_label, repoUrl) => {
    const { tool, repoRunRepo } = build();
    const res = await tool.handler({ goal: "extract tables", repo_url: repoUrl });
    expect(res.isError).toBeUndefined();
    // The trimmed URL is what gets persisted, not the raw input.
    expect(callArgs(repoRunRepo.create)[0].repo_url).toBe(
      repoUrl.trim(),
    );
  });
});

describe("createUseRepoTool — caller resolution", () => {
  it("returns agent_not_found when the calling agent is gone", async () => {
    const { tool, taskRepo, dispatchService } = build({
      agentRepo: { findById: vi.fn(async () => undefined) },
    });
    const res = await tool.handler({ goal: "do it", repo_url: REPO });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("agent_not_found");
    // No container task for a caller that doesn't exist.
    expect(taskRepo.create).not.toHaveBeenCalled();
    expect(dispatchService.dispatchTask).not.toHaveBeenCalled();
  });

  it("looks the caller up by the ctx agent id", async () => {
    const { tool, agentRepo } = build();
    await tool.handler({ goal: "do it", repo_url: REPO });
    expect(agentRepo.findById).toHaveBeenCalledWith(AGENT_ID);
  });
});

// ── Happy path ───────────────────────────────────────────────────────────

describe("createUseRepoTool — successful dispatch", () => {
  it("returns the freshly minted ids plus the watch url", async () => {
    const { tool, repoRunRepo } = build();
    const res = await tool.handler({ goal: "Extract tables", repo_url: REPO });

    expect(res.isError).toBeUndefined();
    const content = res.content as Record<string, string>;
    expect(content.status).toBe("pending");
    expect(content.repo_run_id).toMatch(/\S/);
    expect(content.session_id).toMatch(/\S/);
    expect(content.task_id).toMatch(/\S/);
    // The UI route the agent hands the human.
    expect(content.watch_url).toBe(`/capabilities/runs/${content.repo_run_id}`);
    // Back-pressure hint — without it agents re-call use_repo in a loop.
    expect(String(content.note)).toContain("poll");

    // The ids in the payload are the ones actually persisted, not a
    // second set minted for the response.
    const run = callArgs(repoRunRepo.create)[0];
    expect(run.id).toBe(content.repo_run_id);
    expect(run.session_id).toBe(content.session_id);
    expect(run.task_id).toBe(content.task_id);
    expect(run.agent_id).toBe(AGENT_ID);
    expect(run.goal).toBe("Extract tables");
    expect(run.status).toBe("pending");
  });

  it("pins the container task to the resolved agent, not the ctx id", async () => {
    // agentRepo is the source of truth for the id that lands on the row;
    // ctx.agentId only picks which agent to resolve.
    const { tool, taskRepo } = build({
      agentRepo: { findById: vi.fn(async () => fakeAgent({ id: "agent_real" })) },
    });
    await tool.handler({ goal: "Extract tables", repo_url: REPO });

    const task = callArgs(taskRepo.create)[0];
    expect(task.assignee_id).toBe("agent_real");
    expect(task.creator_id).toBe("agent_real");
    expect(task.creator_type).toBe("agent");
    expect(task.priority).toBe("medium");
    // Full goal on the description, scannable cut on the title.
    expect(task.description).toBe("Extract tables");
    expect(task.title).toBe("Extract tables");
  });

  it("creates the session row before the repo_run that FKs to it", async () => {
    // repo_run.session_id references session.id, so reversing these two
    // writes is a FK violation in production.
    const { tool, calls } = build();
    await tool.handler({ goal: "Extract tables", repo_url: REPO });
    expect(calls).toEqual(["task.create", "dispatch", "repoRun.create"]);
  });

  it("dispatches a run_repo session under the pre-minted session id", async () => {
    const { tool, dispatchService } = build();
    const res = await tool.handler({ goal: "Extract tables", repo_url: REPO });

    const dispatched = callArgs(dispatchService.dispatchTask)[0];
    expect(dispatched.type).toBe("run_repo");
    expect(dispatched.intent).toBe("Extract tables");
    expect(dispatched.agentId).toBe(AGENT_ID);
    expect(dispatched.reason).toEqual({ kind: "fresh" });
    // The override is what ties the session to the repo_run; if dispatch
    // minted its own id the FK would point at the wrong row.
    expect(dispatched.sessionIdOverride).toBe(
      (res.content as Record<string, string>).session_id,
    );
    expect(dispatched.task?.id).toBe(
      (res.content as Record<string, string>).task_id,
    );
  });

  it("trims the goal before storing and dispatching it", async () => {
    const { tool, repoRunRepo, dispatchService } = build();
    await tool.handler({ goal: "  Extract tables \n", repo_url: REPO });
    expect(callArgs(repoRunRepo.create)[0].goal).toBe(
      "Extract tables",
    );
    expect(
      callArgs(dispatchService.dispatchTask)[0].intent,
    ).toBe("Extract tables");
  });
});

// ── Container task title ─────────────────────────────────────────────────

describe("createUseRepoTool — container task title", () => {
  it("collapses runs of whitespace so the inbox row stays scannable", async () => {
    const { tool, taskRepo } = build();
    await tool.handler({
      goal: "Extract\n\n  the   tables\tfrom this PDF",
      repo_url: REPO,
    });
    expect(callArgs(taskRepo.create)[0].title).toBe(
      "Extract the tables from this PDF",
    );
  });

  it("keeps an 80-char title whole", async () => {
    const goal = "x".repeat(80);
    const { tool, taskRepo } = build();
    await tool.handler({ goal, repo_url: REPO });
    const title = callArgs(taskRepo.create)[0].title;
    expect(title).toBe(goal);
    expect(title).toHaveLength(80);
  });

  it("truncates an 81-char title to 77 chars plus an ellipsis", async () => {
    const goal = "y".repeat(81);
    const { tool, taskRepo } = build();
    await tool.handler({ goal, repo_url: REPO });
    const title = callArgs(taskRepo.create)[0].title;
    expect(title).toBe("y".repeat(77) + "…");
    // 78 code points, not 80: the ellipsis is one char.
    expect([...title]).toHaveLength(78);
    // Truncation is title-only; the full goal survives on description.
    expect(callArgs(taskRepo.create)[0].description).toBe(goal);
  });
});

// ── Limits ───────────────────────────────────────────────────────────────

describe("createUseRepoTool — limit parsing", () => {
  async function limitsFor(limits: unknown) {
    const { tool } = build();
    const res = await tool.handler({ goal: "g", repo_url: REPO, limits });
    return res.content.limits;
  }

  it("passes through in-range values untouched", async () => {
    expect(
      await limitsFor({
        wall_clock_minutes: 15,
        max_install_attempts: 3,
        disk_mb: 1024,
      }),
    ).toEqual({
      wall_clock_minutes: 15,
      max_install_attempts: 3,
      disk_mb: 1024,
    });
  });

  it("clamps each limit to its ceiling", async () => {
    // Agent-supplied caps are advisory; the ceilings are what protect
    // the daemon host from a 10-hour, 500GB run.
    expect(
      await limitsFor({
        wall_clock_minutes: 600,
        max_install_attempts: 50,
        disk_mb: 500_000,
      }),
    ).toEqual({
      wall_clock_minutes: 60,
      max_install_attempts: 5,
      disk_mb: 10_000,
    });
  });

  it("floors the integer limits but not the minute budget", async () => {
    expect(
      await limitsFor({
        wall_clock_minutes: 12.5,
        max_install_attempts: 2.9,
        disk_mb: 100.9,
      }),
    ).toEqual({
      wall_clock_minutes: 12.5,
      max_install_attempts: 2,
      disk_mb: 100,
    });
  });

  it.each([
    ["zero", 0],
    ["negative", -5],
    ["a string", "20"],
    ["NaN", Number.NaN],
  ])("drops %s values rather than clamping them up", async (_label, value) => {
    expect(
      await limitsFor({
        wall_clock_minutes: value,
        max_install_attempts: value,
        disk_mb: value,
      }),
    ).toEqual({});
  });

  it.each([
    ["omitted", undefined],
    ["null", null],
    ["a string", "big"],
    ["a number", 7],
  ])("returns {} when limits is %s", async (_label, limits) => {
    expect(await limitsFor(limits)).toEqual({});
  });

  it("keeps the recognized keys and ignores the rest", async () => {
    expect(
      await limitsFor({ disk_mb: 256, cpu_shares: 1024, nonsense: true }),
    ).toEqual({ disk_mb: 256 });
  });
});

// ── Optional input download ──────────────────────────────────────────────

describe("createUseRepoTool — input_url / input_filename", () => {
  it("echoes both back trimmed", async () => {
    const { tool } = build();
    const res = await tool.handler({
      goal: "extract",
      repo_url: REPO,
      input_url: "  https://example.com/a.pdf ",
      input_filename: " a.pdf ",
    });
    expect(res.content.input_url).toBe("https://example.com/a.pdf");
    expect(res.content.input_filename).toBe("a.pdf");
  });

  it.each([
    ["omitted", {}],
    ["non-string", { input_url: 1, input_filename: false }],
  ])("reports undefined when %s", async (_label, input) => {
    const { tool } = build();
    const res = await tool.handler({ goal: "extract", repo_url: REPO, ...input });
    expect(res.content.input_url).toBeUndefined();
    expect(res.content.input_filename).toBeUndefined();
  });
});

// ── Failure envelopes ────────────────────────────────────────────────────

describe("createUseRepoTool — dispatch failure", () => {
  it("reports dispatch_failed and skips the repo_run insert", async () => {
    const { tool, repoRunRepo } = build({
      dispatchService: {
        dispatchTask: vi.fn(async () => {
          throw new Error("no runtime online");
        }),
      },
    });
    const res = await tool.handler({ goal: "g", repo_url: REPO });
    expect(res.isError).toBe(true);
    expect(res.content).toEqual({
      error: "dispatch_failed",
      message: "no runtime online",
    });
    // Without a session row the repo_run FK can't be satisfied, so the
    // insert must not be attempted.
    expect(repoRunRepo.create).not.toHaveBeenCalled();
  });

  it("stringifies a non-Error throw", async () => {
    const { tool } = build({
      dispatchService: {
        dispatchTask: vi.fn(async () => {
          throw "runtime offline";
        }),
      },
    });
    const res = await tool.handler({ goal: "g", repo_url: REPO });
    expect(res.content.message).toBe("runtime offline");
  });
});

describe("createUseRepoTool — repo_run insert failure", () => {
  it("surfaces repo_run_create_failed instead of a phantom pending run", async () => {
    // The session row already landed, so this leaves an orphan session.
    // composeDispatchPayload self-recovers by failing it — but the agent
    // has to be told, or it waits on a run that will never report.
    const { tool } = build({
      repoRunRepo: {
        create: vi.fn(async () => {
          throw new Error("duplicate key value violates unique constraint");
        }),
      },
    });
    const res = await tool.handler({ goal: "g", repo_url: REPO });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("repo_run_create_failed");
    expect(res.content.message).toContain("duplicate key");
    // Crucially not a success envelope the agent would poll on.
    expect(res.content.repo_run_id).toBeUndefined();
  });

  it("stringifies a non-Error throw", async () => {
    const { tool } = build({
      repoRunRepo: {
        create: vi.fn(async () => {
          throw { code: "23503" };
        }),
      },
    });
    const res = await tool.handler({ goal: "g", repo_url: REPO });
    expect(res.content.error).toBe("repo_run_create_failed");
    expect(res.content.message).toBe("[object Object]");
  });
});

// ── Id freshness ─────────────────────────────────────────────────────────

describe("createUseRepoTool — id minting", () => {
  it("mints distinct ids per call so concurrent runs don't collide", async () => {
    const { tool } = build();
    const a = (await tool.handler({ goal: "g", repo_url: REPO }))
      .content as Record<string, string>;
    const b = (await tool.handler({ goal: "g", repo_url: REPO }))
      .content as Record<string, string>;
    expect(a.repo_run_id).not.toBe(b.repo_run_id);
    expect(a.session_id).not.toBe(b.session_id);
    expect(a.task_id).not.toBe(b.task_id);
  });
});
