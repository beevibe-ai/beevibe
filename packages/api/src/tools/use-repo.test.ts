/**
 * `use_repo` MCP tool — unit tests with vitest fakes (no DB, no Docker).
 *
 * The tool is a closure over four ports, so a bag of `vi.fn()` repos
 * reaches every branch of the handler: input validation (goal +
 * GitHub-URL shape), the unknown-agent guard, the container-task
 * insert, the dispatch→repo_run ordering the FK depends on, both
 * failure modes of that pair, and the `limits` clamp.
 *
 * Nothing here spawns a sandbox — `dispatchService` is a fake, so the
 * daemon-side orchestration is out of scope by design. What's pinned
 * is the contract the calling agent sees, plus the write ordering a
 * reader of this file would otherwise have to infer from a comment.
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
    name: "Borrower",
    owner_id: "person_alice",
    hierarchy_level: "ic",
    runtime_config: { type: "claude" },
    created_at: new Date("2026-01-01T00:00:00Z"),
    updated_at: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  } as Agent;
}

function fakeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "task_container",
    title: "do the thing",
    description: "do the thing",
    status: "open",
    priority: "medium",
    assignee_id: AGENT_ID,
    creator_id: AGENT_ID,
    creator_type: "agent",
    created_at: new Date("2026-01-01T00:00:00Z"),
    updated_at: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  } as Task;
}

type Ports = {
  agentRepo: { findById: ReturnType<typeof vi.fn> };
  taskRepo: { create: ReturnType<typeof vi.fn> };
  repoRunRepo: { create: ReturnType<typeof vi.fn> };
  dispatchService: { dispatchTask: ReturnType<typeof vi.fn> };
};

function makePorts(): Ports {
  return {
    agentRepo: { findById: vi.fn().mockResolvedValue(fakeAgent()) },
    taskRepo: { create: vi.fn().mockImplementation(async (t: Task) => fakeTask(t)) },
    repoRunRepo: { create: vi.fn().mockResolvedValue(undefined) },
    dispatchService: { dispatchTask: vi.fn().mockResolvedValue({ session: {}, runtime_id: null }) },
  };
}

function makeTool(ports: Ports) {
  return createUseRepoTool({ agentId: AGENT_ID }, {
    agentRepo: ports.agentRepo as unknown as AgentRepository,
    taskRepo: ports.taskRepo as unknown as TaskRepository,
    repoRunRepo: ports.repoRunRepo as unknown as RepoRunRepository,
    dispatchService: ports.dispatchService as unknown as DispatchService,
  } satisfies UseRepoServices);
}

const GOOD_URL = "https://github.com/yt-dlp/yt-dlp";

// ── tool surface ─────────────────────────────────────────────────────────

describe("use_repo tool surface", () => {
  it("exposes the name and a schema requiring goal + repo_url", () => {
    const tool = makeTool(makePorts());
    expect(tool.name).toBe("use_repo");
    expect(tool.schema).toMatchObject({
      type: "object",
      required: ["goal", "repo_url"],
      additionalProperties: false,
    });
  });
});

// ── validation ───────────────────────────────────────────────────────────

describe("use_repo validation", () => {
  it.each([[undefined], [""], ["   "], [42]])("rejects a missing or blank goal: %j", async (goal) => {
    const ports = makePorts();
    const res = await makeTool(ports).handler({ goal, repo_url: GOOD_URL } as Record<string, unknown>);
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("invalid_goal");
    // Nothing was written — validation precedes every insert.
    expect(ports.taskRepo.create).not.toHaveBeenCalled();
    expect(ports.dispatchService.dispatchTask).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", undefined],
    ["blank", "  "],
    ["non-string", 42],
    ["http (not https)", "http://github.com/a/b"],
    ["a non-GitHub host", "https://gitlab.com/a/b"],
    ["a lookalike host", "https://github.com.evil.test/a/b"],
    ["not a URL at all", "github.com/a/b"],
    ["an ssh remote", "git@github.com:a/b.git"],
  ])("rejects %s repo_url", async (_label, repo_url) => {
    const ports = makePorts();
    const res = await makeTool(ports).handler({ goal: "do it", repo_url } as Record<string, unknown>);
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("invalid_repo_url");
    expect(ports.taskRepo.create).not.toHaveBeenCalled();
  });

  it.each([
    "https://github.com/yt-dlp/yt-dlp",
    "https://www.github.com/yt-dlp/yt-dlp",
    "https://GitHub.com/yt-dlp/yt-dlp",
  ])("accepts %s", async (repo_url) => {
    const res = await makeTool(makePorts()).handler({ goal: "do it", repo_url });
    expect(res.isError).toBeUndefined();
  });

  it("errors when the calling agent no longer exists", async () => {
    const ports = makePorts();
    ports.agentRepo.findById.mockResolvedValue(undefined);
    const res = await makeTool(ports).handler({ goal: "do it", repo_url: GOOD_URL });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("agent_not_found");
    expect(ports.taskRepo.create).not.toHaveBeenCalled();
  });
});

// ── happy path ───────────────────────────────────────────────────────────

describe("use_repo happy path", () => {
  it("returns the row ids, a pending status and a watch url", async () => {
    const ports = makePorts();
    const res = await makeTool(ports).handler({ goal: "Extract the tables", repo_url: GOOD_URL });
    expect(res.isError).toBeUndefined();
    expect(res.content).toMatchObject({ status: "pending" });
    expect(res.content.repo_run_id).toMatch(/^repo_/);
    expect(res.content.session_id).toMatch(/^sess_/);
    // The container task the tool just opened is the one it reports.
    expect(res.content.task_id).toBe(ports.taskRepo.create.mock.calls[0]?.[0]?.id);
    expect(res.content.task_id).toMatch(/^task_/);
    expect(res.content.watch_url).toBe(`/capabilities/runs/${String(res.content.repo_run_id)}`);
    expect(res.content.note).toContain("poll");
  });

  it("opens a container task assigned to and created by the caller", async () => {
    const ports = makePorts();
    await makeTool(ports).handler({ goal: "Extract the tables", repo_url: GOOD_URL });
    expect(ports.taskRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Extract the tables",
        description: "Extract the tables",
        priority: "medium",
        assignee_id: AGENT_ID,
        creator_id: AGENT_ID,
        creator_type: "agent",
      }),
    );
  });

  it("dispatches a run_repo session under the pre-minted session id", async () => {
    const ports = makePorts();
    const res = await makeTool(ports).handler({ goal: "do it", repo_url: GOOD_URL });
    expect(ports.dispatchService.dispatchTask).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: AGENT_ID,
        type: "run_repo",
        intent: "do it",
        reason: { kind: "fresh" },
        sessionIdOverride: res.content.session_id,
      }),
    );
  });

  it("inserts repo_run AFTER the session exists — repo_run.session_id is an FK", async () => {
    const ports = makePorts();
    const order: string[] = [];
    ports.taskRepo.create.mockImplementation(async (t: Task) => {
      order.push("task");
      return fakeTask(t);
    });
    ports.dispatchService.dispatchTask.mockImplementation(async () => {
      order.push("dispatch");
      return { session: {}, runtime_id: null };
    });
    ports.repoRunRepo.create.mockImplementation(async () => {
      order.push("repo_run");
    });
    await makeTool(ports).handler({ goal: "do it", repo_url: GOOD_URL });
    expect(order).toEqual(["task", "dispatch", "repo_run"]);
  });

  it("links the repo_run to the same session, task and agent it reported", async () => {
    const ports = makePorts();
    const res = await makeTool(ports).handler({ goal: "do it", repo_url: GOOD_URL });
    expect(ports.repoRunRepo.create).toHaveBeenCalledWith({
      id: res.content.repo_run_id,
      session_id: res.content.session_id,
      task_id: ports.taskRepo.create.mock.calls[0]?.[0]?.id,
      agent_id: AGENT_ID,
      goal: "do it",
      repo_url: GOOD_URL,
      status: "pending",
    });
  });

  it("trims the goal and url, and shortens a long container-task title", async () => {
    const ports = makePorts();
    const longGoal = "word ".repeat(40).trim();
    const res = await makeTool(ports).handler({ goal: `  ${longGoal}  `, repo_url: `  ${GOOD_URL}  ` });
    const title = ports.taskRepo.create.mock.calls[0]?.[0]?.title as string;
    expect(title).toHaveLength(78);
    expect(title.endsWith("…")).toBe(true);
    // The full goal still reaches the repo_run and the task description.
    expect(ports.repoRunRepo.create.mock.calls[0]?.[0]?.goal).toBe(longGoal);
    expect(ports.repoRunRepo.create.mock.calls[0]?.[0]?.repo_url).toBe(GOOD_URL);
    expect(res.isError).toBeUndefined();
  });

  it("collapses whitespace in the container-task title", async () => {
    const ports = makePorts();
    await makeTool(ports).handler({ goal: "extract\n\n   the   tables", repo_url: GOOD_URL });
    expect(ports.taskRepo.create.mock.calls[0]?.[0]?.title).toBe("extract the tables");
  });

  it("echoes trimmed input_url and input_filename back to the agent", async () => {
    const res = await makeTool(makePorts()).handler({
      goal: "do it",
      repo_url: GOOD_URL,
      input_url: "  https://example.test/a.pdf  ",
      input_filename: "  a.pdf  ",
    });
    expect(res.content.input_url).toBe("https://example.test/a.pdf");
    expect(res.content.input_filename).toBe("a.pdf");
  });

  it("leaves input fields undefined when not supplied or not strings", async () => {
    const res = await makeTool(makePorts()).handler({
      goal: "do it",
      repo_url: GOOD_URL,
      input_filename: 7,
    } as Record<string, unknown>);
    expect(res.content.input_url).toBeUndefined();
    expect(res.content.input_filename).toBeUndefined();
  });

  it("mints a fresh repo_run and session id per call", async () => {
    const tool = makeTool(makePorts());
    const a = await tool.handler({ goal: "do it", repo_url: GOOD_URL });
    const b = await tool.handler({ goal: "do it", repo_url: GOOD_URL });
    expect(a.content.repo_run_id).not.toBe(b.content.repo_run_id);
    expect(a.content.session_id).not.toBe(b.content.session_id);
  });
});

// ── limits clamp ─────────────────────────────────────────────────────────

describe("use_repo limits", () => {
  it("passes through in-range limits", async () => {
    const res = await makeTool(makePorts()).handler({
      goal: "do it",
      repo_url: GOOD_URL,
      limits: { wall_clock_minutes: 10, max_install_attempts: 3, disk_mb: 4096 },
    });
    expect(res.content.limits).toEqual({
      wall_clock_minutes: 10,
      max_install_attempts: 3,
      disk_mb: 4096,
    });
  });

  it("clamps each limit to its ceiling", async () => {
    const res = await makeTool(makePorts()).handler({
      goal: "do it",
      repo_url: GOOD_URL,
      limits: { wall_clock_minutes: 600, max_install_attempts: 99, disk_mb: 999_999 },
    });
    expect(res.content.limits).toEqual({
      wall_clock_minutes: 60,
      max_install_attempts: 5,
      disk_mb: 10_000,
    });
  });

  it("floors the integer limits", async () => {
    const res = await makeTool(makePorts()).handler({
      goal: "do it",
      repo_url: GOOD_URL,
      limits: { max_install_attempts: 3.9, disk_mb: 100.7 },
    });
    expect(res.content.limits).toEqual({ max_install_attempts: 3, disk_mb: 100 });
  });

  it.each([
    ["absent", undefined],
    ["null", null],
    ["not an object", "lots"],
    ["empty", {}],
    ["all non-positive", { wall_clock_minutes: 0, max_install_attempts: -1, disk_mb: 0 }],
    ["all non-numeric", { wall_clock_minutes: "10", disk_mb: true }],
  ])("yields no limits when %s", async (_label, limits) => {
    const res = await makeTool(makePorts()).handler({
      goal: "do it",
      repo_url: GOOD_URL,
      limits,
    } as Record<string, unknown>);
    expect(res.content.limits).toEqual({});
  });
});

// ── write failures ───────────────────────────────────────────────────────

describe("use_repo write failures", () => {
  it("reports dispatch_failed and never inserts an orphan repo_run", async () => {
    const ports = makePorts();
    ports.dispatchService.dispatchTask.mockRejectedValue(new Error("no runtime bound"));
    const res = await makeTool(ports).handler({ goal: "do it", repo_url: GOOD_URL });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "dispatch_failed", message: "no runtime bound" });
    expect(ports.repoRunRepo.create).not.toHaveBeenCalled();
  });

  it("reports repo_run_create_failed so the agent doesn't wait on an orphan session", async () => {
    const ports = makePorts();
    ports.repoRunRepo.create.mockRejectedValue(new Error("duplicate key"));
    const res = await makeTool(ports).handler({ goal: "do it", repo_url: GOOD_URL });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({
      error: "repo_run_create_failed",
      message: "duplicate key",
    });
  });

  it("stringifies a non-Error throw from either write", async () => {
    const dispatchPorts = makePorts();
    dispatchPorts.dispatchService.dispatchTask.mockRejectedValue("plain string boom");
    expect((await makeTool(dispatchPorts).handler({ goal: "do it", repo_url: GOOD_URL })).content.message).toBe(
      "plain string boom",
    );

    const runPorts = makePorts();
    runPorts.repoRunRepo.create.mockRejectedValue({ code: 23505 });
    expect((await makeTool(runPorts).handler({ goal: "do it", repo_url: GOOD_URL })).content.message).toBe(
      "[object Object]",
    );
  });
});
