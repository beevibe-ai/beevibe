import { describe, expect, it, vi } from "vitest";
import type {
  Agent,
  AgentRepository,
  RepoRun,
  RepoRunRepository,
  Session,
  TaskRepository,
} from "@beevibe/core";
import type { DispatchService } from "@beevibe/core/services/dispatch-service";
import { createUseRepoTool, type UseRepoServices } from "./use-repo.js";

/**
 * use_repo is the Capability Network's one verb: it mints a container
 * task, dispatches a `run_repo` session, then inserts the repo_run row
 * that the daemon's `composeDispatchPayload` looks up by session_id.
 *
 * Three things make it worth testing as a unit:
 *
 *   1. **Input validation** — goal and repo_url are agent-supplied free
 *      text. `isLikelyGithubUrl` is a hostname-anchored check, and the
 *      anchor (`(^|\.)github\.com$`) is the kind of regex that silently
 *      accepts `github.com.evil.test` if the `$` ever goes missing.
 *   2. **Write ordering** — repo_run.session_id has a FK to session.id,
 *      so dispatch (which creates the session row) MUST land before the
 *      repo_run insert. Reverse them and production hits a FK violation
 *      that no amount of retrying fixes.
 *   3. **Partial-failure envelopes** — a throw from dispatch and a throw
 *      from the repo_run insert leave the system in different states and
 *      return different error codes, because the agent's recovery
 *      differs (retry vs. wait for the session to self-fail).
 *
 * Everything here is injected, so none of it needs Postgres.
 */

const AGENT_ID = "agent_caller";
const OWNER_ID = "person_owner";

function fakeAgentRepo(opts: { found?: boolean } = {}): AgentRepository {
  const found = opts.found ?? true;
  return {
    findById: vi.fn(async (id: string) =>
      found && id === AGENT_ID
        ? ({ id: AGENT_ID, owner_id: OWNER_ID, hierarchy_level: "ic" } as Agent)
        : undefined,
    ),
  } as unknown as AgentRepository;
}

function fakeTaskRepo(): TaskRepository {
  return {
    create: vi.fn(async (input: Record<string, unknown>) => ({
      ...input,
      status: "todo",
      created_at: new Date(),
      updated_at: new Date(),
    })) as unknown as TaskRepository["create"],
  } as unknown as TaskRepository;
}

function fakeRepoRunRepo(opts: { throws?: Error } = {}): RepoRunRepository {
  return {
    create: vi.fn(async (input: Record<string, unknown>) => {
      if (opts.throws) throw opts.throws;
      return { ...input, created_at: new Date() } as unknown as RepoRun;
    }),
  } as unknown as RepoRunRepository;
}

function fakeDispatchService(opts: { throws?: Error } = {}): DispatchService {
  return {
    dispatchTask: vi.fn(async (input: { sessionIdOverride?: string }) => {
      if (opts.throws) throw opts.throws;
      return {
        session: { id: input.sessionIdOverride } as Session,
        runtime_id: "rt_fake",
      };
    }),
  } as unknown as DispatchService;
}

function build(overrides: Partial<UseRepoServices> = {}) {
  const services: UseRepoServices = {
    agentRepo: fakeAgentRepo(),
    taskRepo: fakeTaskRepo(),
    repoRunRepo: fakeRepoRunRepo(),
    dispatchService: fakeDispatchService(),
    ...overrides,
  };
  const tool = createUseRepoTool({ agentId: AGENT_ID }, services);
  return { tool, services };
}

const GOOD_URL = "https://github.com/yt-dlp/yt-dlp";

describe("createUseRepoTool", () => {
  it("exposes the use_repo name and a schema requiring goal + repo_url", () => {
    const { tool } = build();
    expect(tool.name).toBe("use_repo");
    const schema = tool.schema as {
      required: string[];
      additionalProperties: boolean;
      properties: Record<string, unknown>;
    };
    expect(schema.required).toEqual(["goal", "repo_url"]);
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties)).toContain("limits");
  });

  describe("goal validation", () => {
    it.each([
      ["missing", {}],
      ["empty string", { goal: "" }],
      ["whitespace only", { goal: "   \t\n " }],
      ["wrong type", { goal: 42 }],
    ])("rejects a %s goal", async (_label, extra) => {
      const { tool, services } = build();
      const res = await tool.handler({ repo_url: GOOD_URL, ...extra });
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe("invalid_goal");
      // Validation must short-circuit before any write.
      expect(services.taskRepo.create).not.toHaveBeenCalled();
      expect(services.dispatchService.dispatchTask).not.toHaveBeenCalled();
    });
  });

  describe("repo_url validation", () => {
    it.each([
      ["missing", undefined],
      ["empty", ""],
      ["not a URL at all", "yt-dlp"],
      ["http, not https", "http://github.com/a/b"],
      ["git protocol", "git://github.com/a/b"],
      ["a non-GitHub host", "https://gitlab.com/a/b"],
      // The `$` anchor in `(^|\.)github\.com$` is what stops this one.
      ["a lookalike host", "https://github.com.evil.test/a/b"],
      ["github as a path, not a host", "https://evil.test/github.com/a/b"],
    ])("rejects %s", async (_label, repo_url) => {
      const { tool, services } = build();
      const res = await tool.handler({
        goal: "extract tables",
        ...(repo_url === undefined ? {} : { repo_url }),
      });
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe("invalid_repo_url");
      expect(services.dispatchService.dispatchTask).not.toHaveBeenCalled();
    });

    it.each([
      ["apex github.com", "https://github.com/yt-dlp/yt-dlp"],
      ["www subdomain", "https://www.github.com/yt-dlp/yt-dlp"],
      ["mixed case host", "https://GitHub.COM/yt-dlp/yt-dlp"],
    ])("accepts %s", async (_label, repo_url) => {
      const { tool } = build();
      const res = await tool.handler({ goal: "extract tables", repo_url });
      expect(res.isError).toBeUndefined();
      expect(res.content.status).toBe("pending");
    });

    it("trims surrounding whitespace before validating", async () => {
      const { tool, services } = build();
      const res = await tool.handler({
        goal: "  extract tables  ",
        repo_url: `  ${GOOD_URL}  `,
      });
      expect(res.isError).toBeUndefined();
      const run = vi.mocked(services.repoRunRepo.create).mock.calls[0]![0];
      expect(run.repo_url).toBe(GOOD_URL);
      expect(run.goal).toBe("extract tables");
    });
  });

  it("refuses when the calling agent no longer exists", async () => {
    const { tool, services } = build({ agentRepo: fakeAgentRepo({ found: false }) });
    const res = await tool.handler({ goal: "extract tables", repo_url: GOOD_URL });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("agent_not_found");
    expect(services.taskRepo.create).not.toHaveBeenCalled();
  });

  describe("happy path", () => {
    it("returns the three row ids, pending status and a watch url", async () => {
      const { tool, services } = build();
      const res = await tool.handler({ goal: "extract tables", repo_url: GOOD_URL });

      expect(res.isError).toBeUndefined();
      const c = res.content as Record<string, string>;
      expect(c.repo_run_id).toMatch(/^.+$/);
      expect(c.session_id).toMatch(/^.+$/);
      expect(c.task_id).toMatch(/^.+$/);
      expect(c.status).toBe("pending");
      expect(c.watch_url).toBe(`/capabilities/runs/${c.repo_run_id}`);
      expect(res.content.note).toContain("poll");

      // The ids in the response are the ids actually written.
      const task = vi.mocked(services.taskRepo.create).mock.calls[0]![0];
      const run = vi.mocked(services.repoRunRepo.create).mock.calls[0]![0];
      expect(task.id).toBe(c.task_id);
      expect(run.id).toBe(c.repo_run_id);
      expect(run.session_id).toBe(c.session_id);
      expect(run.task_id).toBe(c.task_id);
      expect(run.status).toBe("pending");
    });

    it("pins the container task to the calling agent as both creator and assignee", async () => {
      const { tool, services } = build();
      await tool.handler({ goal: "extract tables", repo_url: GOOD_URL });
      const task = vi.mocked(services.taskRepo.create).mock.calls[0]![0];
      expect(task.assignee_id).toBe(AGENT_ID);
      expect(task.creator_id).toBe(AGENT_ID);
      expect(task.creator_type).toBe("agent");
      expect(task.priority).toBe("medium");
      expect(task.description).toBe("extract tables");
    });

    it("dispatches a run_repo session under the pre-minted session id", async () => {
      const { tool, services } = build();
      const res = await tool.handler({ goal: "extract tables", repo_url: GOOD_URL });
      const dispatch = vi.mocked(services.dispatchService.dispatchTask).mock.calls[0]![0];
      expect(dispatch.type).toBe("run_repo");
      expect(dispatch.intent).toBe("extract tables");
      expect(dispatch.agentId).toBe(AGENT_ID);
      expect(dispatch.reason).toEqual({ kind: "fresh" });
      expect(dispatch.sessionIdOverride).toBe(res.content.session_id);
      expect(dispatch.task?.id).toBe(res.content.task_id);
    });

    it("creates the session before the repo_run row, because of the FK", async () => {
      const order: string[] = [];
      const services: UseRepoServices = {
        agentRepo: fakeAgentRepo(),
        taskRepo: fakeTaskRepo(),
        repoRunRepo: {
          create: vi.fn(async (input: Record<string, unknown>) => {
            order.push("repo_run");
            return input as unknown as RepoRun;
          }),
        } as unknown as RepoRunRepository,
        dispatchService: {
          dispatchTask: vi.fn(async () => {
            order.push("dispatch");
            return { session: {} as Session, runtime_id: null };
          }),
        } as unknown as DispatchService,
      };
      const tool = createUseRepoTool({ agentId: AGENT_ID }, services);
      await tool.handler({ goal: "extract tables", repo_url: GOOD_URL });
      expect(order).toEqual(["dispatch", "repo_run"]);
    });

    it("mints a fresh id triple on every call", async () => {
      const { tool } = build();
      const a = await tool.handler({ goal: "g", repo_url: GOOD_URL });
      const b = await tool.handler({ goal: "g", repo_url: GOOD_URL });
      expect(a.content.repo_run_id).not.toBe(b.content.repo_run_id);
      expect(a.content.session_id).not.toBe(b.content.session_id);
      expect(a.content.task_id).not.toBe(b.content.task_id);
    });
  });

  describe("container task title", () => {
    it("collapses runs of whitespace so the inbox row stays scannable", async () => {
      const { tool, services } = build();
      await tool.handler({
        goal: "extract\n\n  the   tables\tplease",
        repo_url: GOOD_URL,
      });
      const task = vi.mocked(services.taskRepo.create).mock.calls[0]![0];
      expect(task.title).toBe("extract the tables please");
      // description keeps the agent's original text, only trimmed.
      expect(task.description).toBe("extract\n\n  the   tables\tplease");
    });

    it("keeps a title of exactly 80 characters intact", async () => {
      const goal = "x".repeat(80);
      const { tool, services } = build();
      await tool.handler({ goal, repo_url: GOOD_URL });
      const task = vi.mocked(services.taskRepo.create).mock.calls[0]![0];
      expect(task.title).toBe(goal);
      expect(task.title).not.toContain("…");
    });

    it("ellipsises a title longer than 80 characters", async () => {
      const goal = "y".repeat(200);
      const { tool, services } = build();
      await tool.handler({ goal, repo_url: GOOD_URL });
      const task = vi.mocked(services.taskRepo.create).mock.calls[0]![0];
      expect(task.title).toBe("y".repeat(77) + "…");
      expect(task.title).toHaveLength(78);
      // The full goal still reaches the child agent.
      expect(task.description).toBe(goal);
    });
  });

  describe("limits", () => {
    it("defaults to an empty object when limits is absent or not an object", async () => {
      for (const limits of [undefined, null, "20", 20, true]) {
        const { tool } = build();
        const res = await tool.handler({
          goal: "g",
          repo_url: GOOD_URL,
          ...(limits === undefined ? {} : { limits }),
        });
        expect(res.content.limits).toEqual({});
      }
    });

    it("passes through in-range values untouched", async () => {
      const { tool } = build();
      const res = await tool.handler({
        goal: "g",
        repo_url: GOOD_URL,
        limits: { wall_clock_minutes: 30, max_install_attempts: 3, disk_mb: 4096 },
      });
      expect(res.content.limits).toEqual({
        wall_clock_minutes: 30,
        max_install_attempts: 3,
        disk_mb: 4096,
      });
    });

    it("clamps each limit to its ceiling", async () => {
      const { tool } = build();
      const res = await tool.handler({
        goal: "g",
        repo_url: GOOD_URL,
        limits: {
          wall_clock_minutes: 10_000,
          max_install_attempts: 99,
          disk_mb: 1_000_000,
        },
      });
      expect(res.content.limits).toEqual({
        wall_clock_minutes: 60,
        max_install_attempts: 5,
        disk_mb: 10_000,
      });
    });

    it("floors the integer limits but leaves wall clock fractional", async () => {
      const { tool } = build();
      const res = await tool.handler({
        goal: "g",
        repo_url: GOOD_URL,
        limits: { wall_clock_minutes: 1.5, max_install_attempts: 2.9, disk_mb: 512.7 },
      });
      expect(res.content.limits).toEqual({
        wall_clock_minutes: 1.5,
        max_install_attempts: 2,
        disk_mb: 512,
      });
    });

    it.each([
      ["zero", 0],
      ["negative", -5],
      ["a numeric string", "30"],
    ])("drops %s limit values rather than clamping them", async (_label, value) => {
      const { tool } = build();
      const res = await tool.handler({
        goal: "g",
        repo_url: GOOD_URL,
        limits: {
          wall_clock_minutes: value,
          max_install_attempts: value,
          disk_mb: value,
        },
      });
      expect(res.content.limits).toEqual({});
    });

    it("keeps the valid keys when only some are bad", async () => {
      const { tool } = build();
      const res = await tool.handler({
        goal: "g",
        repo_url: GOOD_URL,
        limits: { wall_clock_minutes: 5, max_install_attempts: -1 },
      });
      expect(res.content.limits).toEqual({ wall_clock_minutes: 5 });
    });
  });

  describe("input_url / input_filename", () => {
    it("echoes both back trimmed", async () => {
      const { tool } = build();
      const res = await tool.handler({
        goal: "g",
        repo_url: GOOD_URL,
        input_url: "  https://example.test/a.pdf  ",
        input_filename: "  a.pdf  ",
      });
      expect(res.content.input_url).toBe("https://example.test/a.pdf");
      expect(res.content.input_filename).toBe("a.pdf");
    });

    it("leaves both undefined when not supplied or wrongly typed", async () => {
      const { tool } = build();
      const res = await tool.handler({
        goal: "g",
        repo_url: GOOD_URL,
        input_filename: 7,
      });
      expect(res.content.input_url).toBeUndefined();
      expect(res.content.input_filename).toBeUndefined();
    });
  });

  describe("failure envelopes", () => {
    it("reports dispatch_failed and never inserts a repo_run", async () => {
      const { tool, services } = build({
        dispatchService: fakeDispatchService({ throws: new Error("no daemon online") }),
      });
      const res = await tool.handler({ goal: "g", repo_url: GOOD_URL });
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe("dispatch_failed");
      expect(res.content.message).toBe("no daemon online");
      expect(services.repoRunRepo.create).not.toHaveBeenCalled();
    });

    it("reports repo_run_create_failed when the insert throws after dispatch", async () => {
      const { tool, services } = build({
        repoRunRepo: fakeRepoRunRepo({ throws: new Error("duplicate key") }),
      });
      const res = await tool.handler({ goal: "g", repo_url: GOOD_URL });
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe("repo_run_create_failed");
      expect(res.content.message).toBe("duplicate key");
      // The session was already created — that's the orphan the comment warns about.
      expect(services.dispatchService.dispatchTask).toHaveBeenCalledOnce();
    });

    it.each([
      ["dispatch", "dispatch_failed"],
      ["repo_run", "repo_run_create_failed"],
    ])("stringifies a non-Error thrown from %s", async (where, code) => {
      const thrown = "boom" as unknown as Error;
      const { tool } = build(
        where === "dispatch"
          ? { dispatchService: fakeDispatchService({ throws: thrown }) }
          : { repoRunRepo: fakeRepoRunRepo({ throws: thrown }) },
      );
      const res = await tool.handler({ goal: "g", repo_url: GOOD_URL });
      expect(res.content.error).toBe(code);
      expect(res.content.message).toBe("boom");
    });
  });
});
