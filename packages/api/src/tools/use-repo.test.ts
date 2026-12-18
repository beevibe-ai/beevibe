/**
 * use_repo MCP tool — unit tests with fakes (no Docker, no DB).
 *
 * The tool mints three correlated rows for one sandbox run, so the
 * risks are at its edges rather than in its middle:
 *
 *   - `repo_url` is the one field that decides whether an arbitrary
 *     host gets cloned inside a sandbox. Only HTTPS github.com passes,
 *     and a lookalike host (`github.com.evil.test`) must not.
 *   - `limits` come straight from an agent and are clamped before they
 *     reach the sandbox; an unclamped `wall_clock_minutes` is a bill.
 *   - `repo_run.session_id` has an FK to `session.id`, so dispatch MUST
 *     happen before the repo_run insert. Swapping the two produces an
 *     FK violation only under a real DB, so the order is asserted here.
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

const AGENT = "agent_a";

function fakeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: AGENT,
    name: "Ada",
    owner_id: "person_1",
    hierarchy_level: "ic",
    runtime_config: { type: "claude" },
    created_at: new Date("2026-04-01"),
    updated_at: new Date("2026-04-01"),
    ...overrides,
  } as Agent;
}

interface Harness {
  services: UseRepoServices;
  calls: string[];
}

function harness(opts: {
  agent?: Agent | undefined;
  dispatchError?: Error;
  repoRunError?: Error;
} = {}): Harness {
  // Shared ordering log — `repo_run.session_id` FKs to `session.id`, so
  // the relative order of these two writes is part of the contract.
  const calls: string[] = [];

  const agentRepo = {
    findById: vi.fn().mockResolvedValue("agent" in opts ? opts.agent : fakeAgent()),
  } as unknown as AgentRepository;

  const taskRepo = {
    create: vi.fn(async (t: Task) => {
      calls.push("task.create");
      return t;
    }),
  } as unknown as TaskRepository;

  const repoRunRepo = {
    create: vi.fn(async (r: unknown) => {
      calls.push("repoRun.create");
      if (opts.repoRunError) throw opts.repoRunError;
      return r;
    }),
  } as unknown as RepoRunRepository;

  const dispatchService = {
    dispatchTask: vi.fn(async () => {
      calls.push("dispatch");
      if (opts.dispatchError) throw opts.dispatchError;
      return { session: { id: "sess_x" }, runtime_id: null };
    }),
  } as unknown as DispatchService;

  return { services: { agentRepo, taskRepo, repoRunRepo, dispatchService }, calls };
}

function tool(h: Harness) {
  return createUseRepoTool({ agentId: AGENT }, h.services);
}

const GOOD = { goal: "extract tables", repo_url: "https://github.com/acme/pdf-tool" };

describe("use_repo tool shape", () => {
  it("is named use_repo and requires goal + repo_url", () => {
    const t = tool(harness());
    expect(t.name).toBe("use_repo");
    expect((t.schema as { required: string[] }).required).toEqual(["goal", "repo_url"]);
  });

  it("rejects unknown top-level properties in its schema", () => {
    const t = tool(harness());
    expect((t.schema as { additionalProperties: boolean }).additionalProperties).toBe(false);
  });
});

describe("use_repo validation", () => {
  it.each([
    ["an absent goal", {}],
    ["an empty goal", { goal: "" }],
    ["a whitespace-only goal", { goal: "   " }],
    ["a non-string goal", { goal: 42 }],
  ])("rejects %s with invalid_goal", async (_label, over) => {
    const h = harness();

    const res = await tool(h).handler({ repo_url: GOOD.repo_url, ...over });

    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("invalid_goal");
    expect(h.calls).toEqual([]);
  });

  it.each([
    ["an absent url", undefined],
    ["an empty url", ""],
    ["a non-string url", 42],
    ["plain http", "http://github.com/acme/tool"],
    ["a non-github host", "https://gitlab.com/acme/tool"],
    ["a github lookalike host", "https://github.com.evil.test/acme/tool"],
    ["a github-suffixed word", "https://notgithub.com/acme/tool"],
    ["an unparseable url", "not a url at all"],
    ["an ssh remote", "git@github.com:acme/tool.git"],
  ])("rejects %s with invalid_repo_url", async (_label, repo_url) => {
    const h = harness();

    const res = await tool(h).handler(
      repo_url === undefined ? { goal: GOOD.goal } : { goal: GOOD.goal, repo_url },
    );

    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("invalid_repo_url");
    expect(h.calls).toEqual([]);
  });

  it.each([
    ["github.com", "https://github.com/acme/tool"],
    ["a github subdomain", "https://www.github.com/acme/tool"],
    ["mixed-case host", "https://GitHub.com/acme/tool"],
    ["a url with surrounding whitespace", "  https://github.com/acme/tool  "],
  ])("accepts %s", async (_label, repo_url) => {
    const h = harness();

    const res = await tool(h).handler({ goal: GOOD.goal, repo_url });

    expect(res.isError).toBeUndefined();
  });

  it("404s the caller when the calling agent row is gone", async () => {
    const h = harness({ agent: undefined });

    const res = await tool(h).handler(GOOD);

    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("agent_not_found");
    // No rows minted for a caller we can't resolve.
    expect(h.calls).toEqual([]);
  });
});

describe("use_repo happy path", () => {
  it("returns correlated ids, pending status and a watch url", async () => {
    const h = harness();

    const res = await tool(h).handler(GOOD);

    expect(res.isError).toBeUndefined();
    expect(res.content.status).toBe("pending");
    expect(res.content.repo_run_id).toMatch(/^repo_/);
    expect(res.content.watch_url).toBe(`/capabilities/runs/${res.content.repo_run_id}`);
    expect(res.content.note).toMatch(/poll/i);
  });

  it("dispatches the session BEFORE inserting repo_run (FK ordering)", async () => {
    const h = harness();

    await tool(h).handler(GOOD);

    expect(h.calls).toEqual(["task.create", "dispatch", "repoRun.create"]);
  });

  it("pins the repo_run to the same session id it dispatched under", async () => {
    const h = harness();

    const res = await tool(h).handler(GOOD);

    const dispatchArg = vi.mocked(h.services.dispatchService.dispatchTask).mock.calls[0]?.[0] as {
      sessionIdOverride: string;
      type: string;
      intent: string;
    };
    const repoRunArg = vi.mocked(h.services.repoRunRepo.create).mock.calls[0]?.[0] as {
      session_id: string;
      task_id: string;
      repo_url: string;
      goal: string;
      status: string;
    };

    expect(dispatchArg.type).toBe("run_repo");
    expect(dispatchArg.intent).toBe("extract tables");
    expect(repoRunArg.session_id).toBe(dispatchArg.sessionIdOverride);
    expect(res.content.session_id).toBe(dispatchArg.sessionIdOverride);
    expect(repoRunArg.task_id).toBe(res.content.task_id);
    expect(repoRunArg.repo_url).toBe("https://github.com/acme/pdf-tool");
    expect(repoRunArg.status).toBe("pending");
  });

  it("creates the container task assigned to and created by the calling agent", async () => {
    const h = harness();

    await tool(h).handler(GOOD);

    expect(h.services.taskRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "extract tables",
        description: "extract tables",
        assignee_id: AGENT,
        creator_id: AGENT,
        creator_type: "agent",
        priority: "medium",
      }),
    );
  });

  it("collapses whitespace and truncates a long goal into the task title", async () => {
    const h = harness();

    await tool(h).handler({
      goal: `extract   every\n\ntable from ${"x".repeat(200)}`,
      repo_url: GOOD.repo_url,
    });

    const title = (
      vi.mocked(h.services.taskRepo.create).mock.calls[0]?.[0] as { title: string }
    ).title;
    // Truncation is slice(0, 77) + "…", so a cut title is 78 chars.
    expect(title).toHaveLength(78);
    expect(title.endsWith("…")).toBe(true);
    expect(title.startsWith("extract every table from")).toBe(true);
  });

  it("trims the goal before storing and dispatching it", async () => {
    const h = harness();

    await tool(h).handler({ goal: "   padded goal   ", repo_url: GOOD.repo_url });

    expect(h.services.taskRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({ description: "padded goal" }),
    );
  });

  it("echoes a trimmed input_url and input_filename back to the agent", async () => {
    const h = harness();

    const res = await tool(h).handler({
      ...GOOD,
      input_url: "  https://example.test/report.pdf  ",
      input_filename: "  report.pdf  ",
    });

    expect(res.content.input_url).toBe("https://example.test/report.pdf");
    expect(res.content.input_filename).toBe("report.pdf");
  });

  it("leaves input fields undefined when they are absent or non-strings", async () => {
    const h = harness();

    const res = await tool(h).handler({ ...GOOD, input_url: 42, input_filename: null });

    expect(res.content.input_url).toBeUndefined();
    expect(res.content.input_filename).toBeUndefined();
  });
});

describe("use_repo limits", () => {
  it("defaults to no explicit limits when the field is absent", async () => {
    const h = harness();

    const res = await tool(h).handler(GOOD);

    expect(res.content.limits).toEqual({});
  });

  it.each([
    ["a non-object", "20"],
    ["null", null],
    ["an empty object", {}],
  ])("treats %s as no limits", async (_label, limits) => {
    const h = harness();

    const res = await tool(h).handler({ ...GOOD, limits });

    expect(res.content.limits).toEqual({});
  });

  it("passes through in-range limits unchanged", async () => {
    const h = harness();

    const res = await tool(h).handler({
      ...GOOD,
      limits: { wall_clock_minutes: 10, max_install_attempts: 3, disk_mb: 1024 },
    });

    expect(res.content.limits).toEqual({
      wall_clock_minutes: 10,
      max_install_attempts: 3,
      disk_mb: 1024,
    });
  });

  it("clamps each limit to its ceiling", async () => {
    const h = harness();

    const res = await tool(h).handler({
      ...GOOD,
      limits: { wall_clock_minutes: 600, max_install_attempts: 99, disk_mb: 999_999 },
    });

    expect(res.content.limits).toEqual({
      wall_clock_minutes: 60,
      max_install_attempts: 5,
      disk_mb: 10_000,
    });
  });

  it("floors fractional attempt and disk limits", async () => {
    const h = harness();

    const res = await tool(h).handler({
      ...GOOD,
      limits: { max_install_attempts: 2.9, disk_mb: 100.7 },
    });

    expect(res.content.limits).toEqual({ max_install_attempts: 2, disk_mb: 100 });
  });

  it.each([
    ["zero", 0],
    ["negative", -5],
    ["a non-number", "20"],
  ])("drops %s limit values rather than passing them down", async (_label, value) => {
    const h = harness();

    const res = await tool(h).handler({
      ...GOOD,
      limits: { wall_clock_minutes: value, max_install_attempts: value, disk_mb: value },
    });

    expect(res.content.limits).toEqual({});
  });
});

describe("use_repo failure paths", () => {
  it("reports dispatch_failed and never inserts an orphan repo_run", async () => {
    const h = harness({ dispatchError: new Error("no runtime available") });

    const res = await tool(h).handler(GOOD);

    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("dispatch_failed");
    expect(res.content.message).toBe("no runtime available");
    expect(h.calls).toEqual(["task.create", "dispatch"]);
    expect(h.services.repoRunRepo.create).not.toHaveBeenCalled();
  });

  it("reports repo_run_create_failed so the agent doesn't wait on an orphan session", async () => {
    const h = harness({ repoRunError: new Error("unique violation") });

    const res = await tool(h).handler(GOOD);

    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("repo_run_create_failed");
    expect(res.content.message).toBe("unique violation");
  });

  it.each([
    ["dispatch", "dispatchError" as const, "dispatch_failed"],
    ["repo_run insert", "repoRunError" as const, "repo_run_create_failed"],
  ])("stringifies a non-Error thrown from %s", async (_label, key, code) => {
    // A thrown string would otherwise surface as `undefined` in `message`.
    const h = harness({ [key]: "bare string" as unknown as Error });

    const res = await tool(h).handler(GOOD);

    expect(res.content.error).toBe(code);
    expect(res.content.message).toBe("bare string");
  });
});
