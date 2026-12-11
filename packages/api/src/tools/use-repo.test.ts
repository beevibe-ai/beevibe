import { describe, expect, it, vi } from "vitest";
import type {
  AgentRepository,
  RepoRunRepository,
  TaskRepository,
} from "@beevibe/core";
import type { DispatchService } from "@beevibe/core/services/dispatch-service";
import { createUseRepoTool, type UseRepoServices } from "./use-repo.js";

/**
 * Fakes over the four ports `use_repo` touches. `order` records the
 * sequence of side effects so the test can assert the FK-driven
 * ordering contract the handler documents: the session row (created by
 * dispatchTask) must exist before the repo_run insert.
 */
function harness(
  overrides: {
    agent?: { id: string } | undefined;
    dispatchImpl?: () => Promise<unknown>;
    repoRunImpl?: () => Promise<unknown>;
  } = {},
) {
  const order: string[] = [];
  const agent = "agent" in overrides ? overrides.agent : { id: "agent_a" };

  const taskCreate = vi.fn(async (row: Record<string, unknown>) => {
    order.push("task.create");
    return row as unknown as Awaited<ReturnType<TaskRepository["create"]>>;
  });
  const dispatchTask = vi.fn(async (input: Record<string, unknown>) => {
    order.push("dispatch");
    if (overrides.dispatchImpl) return overrides.dispatchImpl() as never;
    return { sessionId: input.sessionIdOverride } as never;
  });
  const repoRunCreate = vi.fn(async (row: Record<string, unknown>) => {
    order.push("repoRun.create");
    if (overrides.repoRunImpl) return overrides.repoRunImpl() as never;
    return row as never;
  });

  const services: UseRepoServices = {
    agentRepo: { findById: vi.fn(async () => agent) } as unknown as AgentRepository,
    taskRepo: { create: taskCreate } as unknown as TaskRepository,
    repoRunRepo: { create: repoRunCreate } as unknown as RepoRunRepository,
    dispatchService: { dispatchTask } as unknown as DispatchService,
  };

  const tool = createUseRepoTool({ agentId: "agent_a" }, services);
  return { tool, services, order, taskCreate, dispatchTask, repoRunCreate };
}

const GOOD = { goal: "Extract tables from this PDF", repo_url: "https://github.com/acme/tool" };

describe("use_repo tool", () => {
  it("exposes the use_repo name and a schema requiring goal + repo_url", () => {
    const { tool } = harness();
    expect(tool.name).toBe("use_repo");
    expect(tool.schema).toMatchObject({
      type: "object",
      required: ["goal", "repo_url"],
      additionalProperties: false,
    });
  });

  describe("input validation", () => {
    it.each([
      ["missing goal", { repo_url: GOOD.repo_url }],
      ["empty goal", { goal: "", repo_url: GOOD.repo_url }],
      ["whitespace-only goal", { goal: "   \n ", repo_url: GOOD.repo_url }],
      ["non-string goal", { goal: 42, repo_url: GOOD.repo_url }],
    ])("rejects %s with invalid_goal", async (_label, input) => {
      const { tool, taskCreate } = harness();
      const result = await tool.handler(input as Record<string, unknown>);
      expect(result.isError).toBe(true);
      expect(result.content).toMatchObject({ error: "invalid_goal" });
      // Bails before touching any repository.
      expect(taskCreate).not.toHaveBeenCalled();
    });

    it.each([
      ["missing repo_url", {}],
      ["empty repo_url", { repo_url: "" }],
      ["non-string repo_url", { repo_url: 7 }],
      ["plain http", { repo_url: "http://github.com/acme/tool" }],
      ["a non-github host", { repo_url: "https://gitlab.com/acme/tool" }],
      ["a host merely ending in the name", { repo_url: "https://notgithub.com/acme/tool" }],
      ["an unparseable URL", { repo_url: "github.com/acme/tool" }],
      ["a git@ scp-style remote", { repo_url: "git@github.com:acme/tool.git" }],
    ])("rejects %s with invalid_repo_url", async (_label, extra) => {
      const { tool, taskCreate } = harness();
      const result = await tool.handler({ goal: GOOD.goal, ...extra });
      expect(result.isError).toBe(true);
      expect(result.content).toMatchObject({ error: "invalid_repo_url" });
      expect(taskCreate).not.toHaveBeenCalled();
    });

    it.each([
      "https://github.com/acme/tool",
      "https://www.github.com/acme/tool",
      "https://GITHUB.COM/acme/tool",
    ])("accepts %s", async (repo_url) => {
      const { tool } = harness();
      const result = await tool.handler({ goal: GOOD.goal, repo_url });
      expect(result.isError).toBeFalsy();
    });

    it("trims surrounding whitespace off goal and repo_url", async () => {
      const { tool, taskCreate, repoRunCreate } = harness();
      await tool.handler({
        goal: "  Extract tables  ",
        repo_url: "  https://github.com/acme/tool  ",
      });
      expect(taskCreate.mock.calls[0]?.[0]).toMatchObject({
        description: "Extract tables",
      });
      expect(repoRunCreate.mock.calls[0]?.[0]).toMatchObject({
        goal: "Extract tables",
        repo_url: "https://github.com/acme/tool",
      });
    });
  });

  describe("caller resolution", () => {
    it("returns agent_not_found when the calling agent is gone", async () => {
      const { tool, taskCreate, dispatchTask } = harness({ agent: undefined });
      const result = await tool.handler(GOOD);
      expect(result.isError).toBe(true);
      expect(result.content).toMatchObject({ error: "agent_not_found" });
      expect(taskCreate).not.toHaveBeenCalled();
      expect(dispatchTask).not.toHaveBeenCalled();
    });

    it("looks the agent up by the context agentId", async () => {
      const { tool, services } = harness();
      await tool.handler(GOOD);
      expect(services.agentRepo.findById).toHaveBeenCalledWith("agent_a");
    });
  });

  describe("happy path", () => {
    it("creates the container task with the agent as both creator and assignee", async () => {
      const { tool, taskCreate } = harness();
      await tool.handler(GOOD);
      expect(taskCreate).toHaveBeenCalledTimes(1);
      expect(taskCreate.mock.calls[0]?.[0]).toMatchObject({
        title: GOOD.goal,
        description: GOOD.goal,
        priority: "medium",
        assignee_id: "agent_a",
        creator_id: "agent_a",
        creator_type: "agent",
      });
    });

    it("dispatches a run_repo session before inserting repo_run (session FK ordering)", async () => {
      const { tool, order } = harness();
      await tool.handler(GOOD);
      expect(order).toEqual(["task.create", "dispatch", "repoRun.create"]);
    });

    it("dispatches with the pre-minted session id and the goal as intent", async () => {
      const { tool, dispatchTask, taskCreate } = harness();
      const result = await tool.handler(GOOD);
      const dispatched = dispatchTask.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(dispatched).toMatchObject({
        agentId: "agent_a",
        type: "run_repo",
        intent: GOOD.goal,
        reason: { kind: "fresh" },
      });
      // The override is what the caller is told to watch, and the task
      // handed to dispatch is the container task that was just created.
      expect(dispatched.sessionIdOverride).toBe(
        (result.content as Record<string, unknown>).session_id,
      );
      expect(dispatched.task).toBe(await taskCreate.mock.results[0]?.value);
    });

    it("inserts repo_run status pending, joined to the same session and task", async () => {
      const { tool, repoRunCreate } = harness();
      const result = await tool.handler(GOOD);
      const content = result.content as Record<string, unknown>;
      expect(repoRunCreate.mock.calls[0]?.[0]).toMatchObject({
        id: content.repo_run_id,
        session_id: content.session_id,
        task_id: content.task_id,
        agent_id: "agent_a",
        goal: GOOD.goal,
        repo_url: GOOD.repo_url,
        status: "pending",
      });
    });

    it("returns the ids, a pending status, and a watch_url built from repo_run_id", async () => {
      const { tool } = harness();
      const result = await tool.handler(GOOD);
      expect(result.isError).toBeFalsy();
      const content = result.content as Record<string, unknown>;
      expect(content.status).toBe("pending");
      expect(typeof content.repo_run_id).toBe("string");
      expect(typeof content.session_id).toBe("string");
      expect(typeof content.task_id).toBe("string");
      expect(content.watch_url).toBe(`/capabilities/runs/${content.repo_run_id}`);
      expect(content.note).toContain("poll");
    });

    it("mints a fresh id triple per call", async () => {
      const { tool } = harness();
      const a = (await tool.handler(GOOD)).content as Record<string, unknown>;
      const b = (await tool.handler(GOOD)).content as Record<string, unknown>;
      expect(a.repo_run_id).not.toBe(b.repo_run_id);
      expect(a.session_id).not.toBe(b.session_id);
      expect(a.task_id).not.toBe(b.task_id);
    });

    it("echoes trimmed input_url / input_filename, and omits them when absent", async () => {
      const { tool } = harness();
      const withInput = (
        await tool.handler({
          ...GOOD,
          input_url: "  https://x.test/a.pdf  ",
          input_filename: "  a.pdf  ",
        })
      ).content as Record<string, unknown>;
      expect(withInput.input_url).toBe("https://x.test/a.pdf");
      expect(withInput.input_filename).toBe("a.pdf");

      const without = (await tool.handler(GOOD)).content as Record<string, unknown>;
      expect(without.input_url).toBeUndefined();
      expect(without.input_filename).toBeUndefined();
    });

    it("ignores non-string input_url / input_filename", async () => {
      const { tool } = harness();
      const content = (
        await tool.handler({ ...GOOD, input_url: 1, input_filename: false })
      ).content as Record<string, unknown>;
      expect(content.input_url).toBeUndefined();
      expect(content.input_filename).toBeUndefined();
    });
  });

  describe("container task title", () => {
    it("collapses runs of whitespace", async () => {
      const { tool, taskCreate } = harness();
      await tool.handler({ ...GOOD, goal: "extract\n\n  tables   from\tthis" });
      expect(taskCreate.mock.calls[0]?.[0]).toMatchObject({
        title: "extract tables from this",
      });
    });

    it("keeps an 80-character goal intact", async () => {
      const { tool, taskCreate } = harness();
      const goal = "g".repeat(80);
      await tool.handler({ ...GOOD, goal });
      expect(taskCreate.mock.calls[0]?.[0]).toMatchObject({ title: goal });
    });

    it("truncates past 80 characters to 77 plus an ellipsis", async () => {
      const { tool, taskCreate } = harness();
      await tool.handler({ ...GOOD, goal: "g".repeat(81) });
      const title = (taskCreate.mock.calls[0]?.[0] as Record<string, unknown>)
        .title as string;
      expect(title).toBe("g".repeat(77) + "…");
      expect(title).toHaveLength(78);
    });

    it("truncates on the collapsed length, not the raw one", async () => {
      const { tool, taskCreate } = harness();
      // 40 chars of text padded out past 80 by whitespace that collapses away.
      await tool.handler({ ...GOOD, goal: "a".repeat(40) + " ".repeat(50) + "b" });
      expect(taskCreate.mock.calls[0]?.[0]).toMatchObject({
        title: "a".repeat(40) + " b",
      });
    });
  });

  describe("limits parsing", () => {
    async function limitsFor(limits: unknown) {
      const { tool } = harness();
      const result = await tool.handler({ ...GOOD, limits });
      return (result.content as Record<string, unknown>).limits;
    }

    it.each([
      ["omitted", undefined],
      ["null", null],
      ["a string", "20"],
      ["a number", 20],
    ])("yields an empty object when limits is %s", async (_label, limits) => {
      expect(await limitsFor(limits)).toEqual({});
    });

    it("passes through in-range values", async () => {
      expect(
        await limitsFor({
          wall_clock_minutes: 30,
          max_install_attempts: 3,
          disk_mb: 4096,
        }),
      ).toEqual({ wall_clock_minutes: 30, max_install_attempts: 3, disk_mb: 4096 });
    });

    it("clamps each value to its ceiling", async () => {
      expect(
        await limitsFor({
          wall_clock_minutes: 600,
          max_install_attempts: 99,
          disk_mb: 1_000_000,
        }),
      ).toEqual({ wall_clock_minutes: 60, max_install_attempts: 5, disk_mb: 10_000 });
    });

    it("floors the integer limits but keeps wall_clock fractional", async () => {
      expect(
        await limitsFor({
          wall_clock_minutes: 1.5,
          max_install_attempts: 3.9,
          disk_mb: 2048.7,
        }),
      ).toEqual({ wall_clock_minutes: 1.5, max_install_attempts: 3, disk_mb: 2048 });
    });

    it.each([0, -1, Number.NaN, "5", null])(
      "drops non-positive or non-numeric entries (%s)",
      async (bad) => {
        expect(
          await limitsFor({
            wall_clock_minutes: bad,
            max_install_attempts: bad,
            disk_mb: bad,
          }),
        ).toEqual({});
      },
    );

    it("keeps the good keys when only some are invalid", async () => {
      expect(
        await limitsFor({ wall_clock_minutes: 10, max_install_attempts: 0, disk_mb: "x" }),
      ).toEqual({ wall_clock_minutes: 10 });
    });
  });

  describe("downstream failures", () => {
    it("reports dispatch_failed with the thrown message and skips the repo_run insert", async () => {
      const { tool, repoRunCreate } = harness({
        dispatchImpl: async () => {
          throw new Error("no runtime online");
        },
      });
      const result = await tool.handler(GOOD);
      expect(result.isError).toBe(true);
      expect(result.content).toEqual({
        error: "dispatch_failed",
        message: "no runtime online",
      });
      expect(repoRunCreate).not.toHaveBeenCalled();
    });

    it("stringifies a non-Error thrown from dispatch", async () => {
      const { tool } = harness({
        dispatchImpl: async () => {
          throw "boom";
        },
      });
      const result = await tool.handler(GOOD);
      expect(result.content).toEqual({ error: "dispatch_failed", message: "boom" });
    });

    it("reports repo_run_create_failed when the insert loses the race", async () => {
      const { tool } = harness({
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

    it("stringifies a non-Error thrown from the repo_run insert", async () => {
      const { tool } = harness({
        repoRunImpl: async () => {
          throw { code: "23505" };
        },
      });
      const result = await tool.handler(GOOD);
      expect(result.content).toMatchObject({ error: "repo_run_create_failed" });
      expect(
        (result.content as Record<string, unknown>).message,
      ).toBe("[object Object]");
    });
  });
});
