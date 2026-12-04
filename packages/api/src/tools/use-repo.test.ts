/**
 * Tests for the `use_repo` MCP tool — the Capability Network's verb.
 *
 * Every collaborator is injected, so these run against plain `vi.fn`
 * stubs with no database. The surface worth pinning down:
 *
 *   - input validation (goal, repo_url) before any write happens;
 *   - the GitHub-URL guard, which is the trust boundary on what gets
 *     cloned into a sandbox;
 *   - `limits` clamping, which is what keeps an agent from asking for a
 *     10-hour run or a 100 GB disk;
 *   - the documented **write ordering** (task → dispatch → repo_run),
 *     which exists because `repo_run.session_id` has an FK to
 *     `session.id`. Getting this backwards is a FK violation in prod.
 *   - both partial-failure paths, since each leaves a different amount
 *     of orphaned state behind and reports a different error code.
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
const OWNER_ID = "per_owner";
const REPO_URL = "https://github.com/acme/pdf-tools";

interface Stubs {
  agentFindById: ReturnType<typeof vi.fn>;
  taskCreate: ReturnType<typeof vi.fn>;
  repoRunCreate: ReturnType<typeof vi.fn>;
  dispatchTask: ReturnType<typeof vi.fn>;
  /** Append-only record of which collaborator was hit, in order. */
  calls: string[];
}

/**
 * Build the tool over stub services. `calls` records the order the
 * collaborators fire in so the FK-driven ordering can be asserted
 * directly rather than inferred from mock internals.
 */
function makeTool(
  overrides: {
    agent?: Partial<Agent> | undefined;
    dispatchRejects?: Error;
    repoRunRejects?: Error;
    taskRejects?: Error;
  } = {},
): { tool: ReturnType<typeof createUseRepoTool> } & Stubs {
  const calls: string[] = [];

  const agent =
    "agent" in overrides
      ? overrides.agent
      : ({ id: AGENT_ID, owner_id: OWNER_ID } as Agent);

  const agentFindById = vi.fn(async (id: string) => {
    calls.push("agent.findById");
    return id === AGENT_ID ? (agent as Agent | undefined) : undefined;
  });

  const taskCreate = vi.fn(async (input: Record<string, unknown>) => {
    calls.push("task.create");
    if (overrides.taskRejects) throw overrides.taskRejects;
    return { ...input, status: "todo" } as unknown as Task;
  });

  const dispatchTask = vi.fn(async () => {
    calls.push("dispatch.dispatchTask");
    if (overrides.dispatchRejects) throw overrides.dispatchRejects;
    return { sessionId: "ignored" } as never;
  });

  const repoRunCreate = vi.fn(async (input: Record<string, unknown>) => {
    calls.push("repoRun.create");
    if (overrides.repoRunRejects) throw overrides.repoRunRejects;
    return input as never;
  });

  const services = {
    agentRepo: { findById: agentFindById } as unknown as AgentRepository,
    taskRepo: { create: taskCreate } as unknown as TaskRepository,
    repoRunRepo: { create: repoRunCreate } as unknown as RepoRunRepository,
    dispatchService: { dispatchTask } as unknown as DispatchService,
  } satisfies UseRepoServices;

  return {
    tool: createUseRepoTool({ agentId: AGENT_ID }, services),
    agentFindById,
    taskCreate,
    repoRunCreate,
    dispatchTask,
    calls,
  };
}

describe("createUseRepoTool", () => {
  it("advertises the use_repo name and a required goal + repo_url", () => {
    const { tool } = makeTool();
    expect(tool.name).toBe("use_repo");
    expect(tool.schema.required).toEqual(["goal", "repo_url"]);
    // The description is the agent-facing contract; the "sandboxed
    // installs are not system installs" carve-out is the part agents
    // actually need, so guard against it being dropped.
    expect(tool.description).toMatch(/NOT system installs/);
  });

  describe("input validation", () => {
    it.each([
      ["missing goal", { repo_url: REPO_URL }],
      ["blank goal", { goal: "   ", repo_url: REPO_URL }],
      ["non-string goal", { goal: 42, repo_url: REPO_URL }],
    ])("rejects %s with invalid_goal and writes nothing", async (_label, input) => {
      const { tool, taskCreate, dispatchTask, repoRunCreate } = makeTool();
      const res = await tool.handler(input as Record<string, unknown>);
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe("invalid_goal");
      expect(taskCreate).not.toHaveBeenCalled();
      expect(dispatchTask).not.toHaveBeenCalled();
      expect(repoRunCreate).not.toHaveBeenCalled();
    });

    it.each([
      ["missing repo_url", undefined],
      ["blank repo_url", "   "],
      ["non-GitHub host", "https://gitlab.com/acme/tool"],
      ["http, not https", "http://github.com/acme/tool"],
      ["unparseable URL", "not-a-url"],
      ["host merely containing github.com", "https://github.com.evil.test/acme/x"],
    ])(
      "rejects %s with invalid_repo_url and writes nothing",
      async (_label, repoUrl) => {
        const { tool, taskCreate, dispatchTask } = makeTool();
        const res = await tool.handler({ goal: "extract tables", repo_url: repoUrl });
        expect(res.isError).toBe(true);
        expect(res.content.error).toBe("invalid_repo_url");
        expect(taskCreate).not.toHaveBeenCalled();
        expect(dispatchTask).not.toHaveBeenCalled();
      },
    );

    it("accepts a github.com subdomain host", async () => {
      const { tool } = makeTool();
      const res = await tool.handler({
        goal: "clone it",
        repo_url: "https://www.github.com/acme/tool",
      });
      expect(res.isError).toBeUndefined();
    });

    it("reports agent_not_found when the caller row is gone", async () => {
      const { tool, taskCreate } = makeTool({ agent: undefined });
      const res = await tool.handler({ goal: "extract tables", repo_url: REPO_URL });
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe("agent_not_found");
      // The lookup exists to confirm the caller before any row lands.
      expect(taskCreate).not.toHaveBeenCalled();
    });
  });

  describe("happy path", () => {
    it("returns the three ids, pending status and a watch url", async () => {
      const { tool } = makeTool();
      const res = await tool.handler({ goal: "extract tables", repo_url: REPO_URL });

      expect(res.isError).toBeUndefined();
      expect(res.content.status).toBe("pending");
      expect(res.content.repo_run_id).toMatch(/^repo_[0-9A-Za-z]{12}$/);
      expect(res.content.session_id).toMatch(/^sess_[0-9A-Za-z]{12}$/);
      expect(res.content.task_id).toMatch(/^task_[0-9A-Za-z]{12}$/);
      expect(res.content.watch_url).toBe(
        `/capabilities/runs/${String(res.content.repo_run_id)}`,
      );
      expect(res.content.note).toMatch(/poll/i);
    });

    it("creates task, dispatches, THEN inserts repo_run (session FK order)", async () => {
      const { tool, calls } = makeTool();
      await tool.handler({ goal: "extract tables", repo_url: REPO_URL });
      expect(calls).toEqual([
        "agent.findById",
        "task.create",
        "dispatch.dispatchTask",
        "repoRun.create",
      ]);
    });

    it("pins the repo_run to the same session id it dispatched under", async () => {
      const { tool, dispatchTask, repoRunCreate } = makeTool();
      const res = await tool.handler({ goal: "extract tables", repo_url: REPO_URL });

      const dispatched = dispatchTask.mock.calls[0]![0] as { sessionIdOverride: string };
      const inserted = repoRunCreate.mock.calls[0]![0] as {
        id: string;
        session_id: string;
        task_id: string;
        agent_id: string;
        goal: string;
        repo_url: string;
        status: string;
      };

      // composeDispatchPayload looks the repo_run up BY session_id; if
      // these ever diverge the daemon finds nothing and fails the run.
      expect(inserted.session_id).toBe(dispatched.sessionIdOverride);
      expect(res.content.session_id).toBe(dispatched.sessionIdOverride);
      expect(inserted.id).toBe(res.content.repo_run_id);
      expect(inserted.task_id).toBe(res.content.task_id);
      expect(inserted.agent_id).toBe(AGENT_ID);
      expect(inserted.goal).toBe("extract tables");
      expect(inserted.repo_url).toBe(REPO_URL);
      expect(inserted.status).toBe("pending");
    });

    it("dispatches as a run_repo session carrying the goal as intent", async () => {
      const { tool, dispatchTask, taskCreate } = makeTool();
      await tool.handler({ goal: "extract tables", repo_url: REPO_URL });

      const task = taskCreate.mock.calls[0]![0] as Record<string, unknown>;
      expect(dispatchTask).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: AGENT_ID,
          type: "run_repo",
          intent: "extract tables",
          reason: { kind: "fresh" },
        }),
      );
      // Container task exists only to hang the work_product off, so it
      // is both created by and assigned to the calling agent.
      expect(task.assignee_id).toBe(AGENT_ID);
      expect(task.creator_id).toBe(AGENT_ID);
      expect(task.creator_type).toBe("agent");
      expect(task.priority).toBe("medium");
      expect(task.description).toBe("extract tables");
    });

    it("trims the goal and repo_url before use", async () => {
      const { tool, repoRunCreate } = makeTool();
      await tool.handler({ goal: "  extract tables  ", repo_url: `  ${REPO_URL}  ` });
      const inserted = repoRunCreate.mock.calls[0]![0] as {
        goal: string;
        repo_url: string;
      };
      expect(inserted.goal).toBe("extract tables");
      expect(inserted.repo_url).toBe(REPO_URL);
    });
  });

  describe("container task title", () => {
    it("collapses whitespace so the inbox row stays scannable", async () => {
      const { tool, taskCreate } = makeTool();
      await tool.handler({
        goal: "extract\n\n  tables   from\tthis PDF",
        repo_url: REPO_URL,
      });
      expect((taskCreate.mock.calls[0]![0] as { title: string }).title).toBe(
        "extract tables from this PDF",
      );
    });

    it("truncates past 80 chars with an ellipsis, keeping the full goal", async () => {
      const { tool, taskCreate } = makeTool();
      const goal = "x".repeat(200);
      await tool.handler({ goal, repo_url: REPO_URL });
      const task = taskCreate.mock.calls[0]![0] as {
        title: string;
        description: string;
      };
      expect(task.title).toHaveLength(78); // 77 chars + the ellipsis
      expect(task.title.endsWith("…")).toBe(true);
      // Truncation is cosmetic — the description keeps everything.
      expect(task.description).toBe(goal);
    });

    it("leaves a goal of exactly 80 chars untouched", async () => {
      const { tool, taskCreate } = makeTool();
      const goal = "y".repeat(80);
      await tool.handler({ goal, repo_url: REPO_URL });
      expect((taskCreate.mock.calls[0]![0] as { title: string }).title).toBe(goal);
    });
  });

  describe("limits", () => {
    it("omits limits entirely when none are given", async () => {
      const { tool } = makeTool();
      const res = await tool.handler({ goal: "g", repo_url: REPO_URL });
      expect(res.content.limits).toEqual({});
    });

    it.each([
      ["a non-object", "20"],
      ["null", null],
    ])("treats %s limits as none", async (_label, limits) => {
      const { tool } = makeTool();
      const res = await tool.handler({ goal: "g", repo_url: REPO_URL, limits });
      expect(res.content.limits).toEqual({});
    });

    it("passes through in-range values", async () => {
      const { tool } = makeTool();
      const res = await tool.handler({
        goal: "g",
        repo_url: REPO_URL,
        limits: { wall_clock_minutes: 15, max_install_attempts: 3, disk_mb: 1024 },
      });
      expect(res.content.limits).toEqual({
        wall_clock_minutes: 15,
        max_install_attempts: 3,
        disk_mb: 1024,
      });
    });

    it("clamps each limit to its ceiling", async () => {
      const { tool } = makeTool();
      const res = await tool.handler({
        goal: "g",
        repo_url: REPO_URL,
        limits: {
          wall_clock_minutes: 600,
          max_install_attempts: 99,
          disk_mb: 500_000,
        },
      });
      expect(res.content.limits).toEqual({
        wall_clock_minutes: 60,
        max_install_attempts: 5,
        disk_mb: 10_000,
      });
    });

    it("floors fractional attempt and disk values", async () => {
      const { tool } = makeTool();
      const res = await tool.handler({
        goal: "g",
        repo_url: REPO_URL,
        limits: { max_install_attempts: 2.9, disk_mb: 100.7 },
      });
      expect(res.content.limits).toEqual({
        max_install_attempts: 2,
        disk_mb: 100,
      });
    });

    it.each([
      ["zero", 0],
      ["negative", -5],
      ["a string", "10"],
    ])("drops %s limit values rather than coercing them", async (_label, value) => {
      const { tool } = makeTool();
      const res = await tool.handler({
        goal: "g",
        repo_url: REPO_URL,
        limits: {
          wall_clock_minutes: value,
          max_install_attempts: value,
          disk_mb: value,
        },
      });
      expect(res.content.limits).toEqual({});
    });
  });

  describe("optional input file", () => {
    it("echoes a trimmed input_url and input_filename", async () => {
      const { tool } = makeTool();
      const res = await tool.handler({
        goal: "g",
        repo_url: REPO_URL,
        input_url: "  https://files.test/a.pdf  ",
        input_filename: "  a.pdf  ",
      });
      expect(res.content.input_url).toBe("https://files.test/a.pdf");
      expect(res.content.input_filename).toBe("a.pdf");
    });

    it("reports both as undefined when absent or non-string", async () => {
      const { tool } = makeTool();
      const res = await tool.handler({
        goal: "g",
        repo_url: REPO_URL,
        input_filename: 7,
      });
      expect(res.content.input_url).toBeUndefined();
      expect(res.content.input_filename).toBeUndefined();
    });
  });

  describe("partial failure", () => {
    it("reports dispatch_failed and never inserts a repo_run", async () => {
      const { tool, repoRunCreate } = makeTool({
        dispatchRejects: new Error("no daemon online"),
      });
      const res = await tool.handler({ goal: "g", repo_url: REPO_URL });
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe("dispatch_failed");
      expect(res.content.message).toBe("no daemon online");
      expect(repoRunCreate).not.toHaveBeenCalled();
    });

    it("reports repo_run_create_failed when the session landed but the run did not", async () => {
      const { tool, dispatchTask } = makeTool({
        repoRunRejects: new Error("duplicate key"),
      });
      const res = await tool.handler({ goal: "g", repo_url: REPO_URL });
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe("repo_run_create_failed");
      expect(res.content.message).toBe("duplicate key");
      // Session row is already out there; the agent must be told rather
      // than left polling an orphan.
      expect(dispatchTask).toHaveBeenCalledOnce();
    });

    it.each([
      ["dispatch", "dispatchRejects", "dispatch_failed"],
      ["repo_run insert", "repoRunRejects", "repo_run_create_failed"],
    ])(
      "stringifies a non-Error thrown from %s",
      async (_label, key, expectedCode) => {
        const { tool } = makeTool({
          [key]: "plain string boom" as unknown as Error,
        });
        const res = await tool.handler({ goal: "g", repo_url: REPO_URL });
        expect(res.content.error).toBe(expectedCode);
        expect(res.content.message).toBe("plain string boom");
      },
    );

    it("lets a task-create failure propagate rather than masking it", async () => {
      const { tool } = makeTool({ taskRejects: new Error("task table down") });
      // No container task means nowhere for the artifact to live, so
      // there is no partial state worth reporting — the throw is the
      // honest signal.
      await expect(
        tool.handler({ goal: "g", repo_url: REPO_URL }),
      ).rejects.toThrow("task table down");
    });
  });
});
