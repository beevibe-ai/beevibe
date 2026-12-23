/**
 * use_repo MCP tool — handler-level tests with fakes (no Docker, no DB).
 *
 * The handler's own work, and so what's pinned here:
 *   - input validation, including the GitHub-HTTPS check that keeps an
 *     agent from handing the sandbox an arbitrary host;
 *   - `limits` coercion — each field is floored and capped, and junk is
 *     dropped rather than passed through;
 *   - the three-write ordering (container task → dispatch → repo_run),
 *     which exists because `repo_run.session_id` FKs `session.id`;
 *   - the two partial-failure envelopes, since a failed dispatch and a
 *     failed repo_run insert leave different debris behind.
 */
import { describe, expect, it, vi } from "vitest";
import type {
  Agent,
  AgentRepository,
  RepoRun,
  RepoRunRepository,
  Task,
  TaskRepository,
} from "@beevibe/core";
import type { DispatchService } from "@beevibe/core/services/dispatch-service";
import { createUseRepoTool } from "./use-repo.js";

const AGENT = "agent_a";
const T0 = new Date("2026-06-01T00:00:00Z");

function fakeAgent(): Agent {
  return {
    id: AGENT,
    name: "Ada",
    owner_id: "person_1",
    hierarchy_level: "ic",
    runtime_config: { type: "claude" },
    created_at: T0,
    updated_at: T0,
  } as Agent;
}

interface Harness {
  agentRepo: AgentRepository;
  taskRepo: TaskRepository;
  repoRunRepo: RepoRunRepository;
  dispatchService: DispatchService;
}

function harness(over: Partial<Harness> = {}): Harness {
  const agentRepo = {
    findById: vi.fn().mockResolvedValue(fakeAgent()),
  } as unknown as AgentRepository;
  const taskRepo = {
    create: vi.fn(async (input: Partial<Task>) => ({ ...input, created_at: T0 }) as Task),
  } as unknown as TaskRepository;
  const repoRunRepo = {
    create: vi.fn(async (input: Partial<RepoRun>) => input as RepoRun),
  } as unknown as RepoRunRepository;
  const dispatchService = {
    dispatchTask: vi.fn().mockResolvedValue({ session: { id: "sess_x" }, runtime_id: null }),
  } as unknown as DispatchService;
  return { agentRepo, taskRepo, repoRunRepo, dispatchService, ...over };
}

function tool(h: Harness) {
  return createUseRepoTool({ agentId: AGENT }, h);
}

const GOOD = { goal: "extract the tables", repo_url: "https://github.com/acme/pdfplumber" };

describe("use_repo tool shape", () => {
  it("is named use_repo and requires goal + repo_url", () => {
    const t = tool(harness());
    expect(t.name).toBe("use_repo");
    const schema = t.schema as { required: string[]; additionalProperties: boolean };
    expect(schema.required).toEqual(["goal", "repo_url"]);
    expect(schema.additionalProperties).toBe(false);
  });
});

describe("use_repo validation", () => {
  it("rejects an absent, blank or non-string goal", async () => {
    const h = harness();
    const t = tool(h);
    for (const goal of [undefined, "", "   ", 42]) {
      const res = await t.handler({ ...GOOD, goal });
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe("invalid_goal");
    }
    expect(h.taskRepo.create).not.toHaveBeenCalled();
  });

  it("rejects a repo_url that is not a GitHub HTTPS URL", async () => {
    const h = harness();
    const t = tool(h);
    for (const repo_url of [
      undefined,
      "",
      42,
      "not a url",
      "http://github.com/acme/tool", // plain http
      "https://gitlab.com/acme/tool", // wrong host
      "https://notgithub.com/acme/tool",
      "https://github.com.evil.test/acme/tool", // suffix trick
      "ssh://git@github.com/acme/tool",
    ]) {
      const res = await t.handler({ ...GOOD, repo_url });
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe("invalid_repo_url");
    }
    expect(h.dispatchService.dispatchTask).not.toHaveBeenCalled();
  });

  it("accepts github.com and its subdomains over https", async () => {
    for (const repo_url of [
      "https://github.com/acme/tool",
      "https://www.github.com/acme/tool",
      "https://GITHUB.COM/acme/tool",
    ]) {
      const h = harness();
      const res = await tool(h).handler({ ...GOOD, repo_url });
      expect(res.isError).toBeUndefined();
      expect(h.repoRunRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ repo_url }),
      );
    }
  });

  it("errors when the calling agent row is gone", async () => {
    const h = harness();
    vi.mocked(h.agentRepo.findById).mockResolvedValue(undefined);
    const res = await tool(h).handler(GOOD);
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("agent_not_found");
    expect(h.taskRepo.create).not.toHaveBeenCalled();
  });
});

describe("use_repo happy path", () => {
  it("creates the container task, dispatches, then inserts the repo_run", async () => {
    const h = harness();
    const res = await tool(h).handler({ ...GOOD, goal: "  extract the tables  " });

    expect(res.isError).toBeUndefined();
    const content = res.content as Record<string, string>;
    expect(content.repo_run_id).toMatch(/^repo_/);
    expect(content.session_id).toMatch(/^sess_/);
    expect(content.task_id).toMatch(/^task_/);
    expect(content.status).toBe("pending");
    expect(content.watch_url).toBe(`/capabilities/runs/${content.repo_run_id}`);

    // Container task is owned by, and assigned to, the caller.
    expect(h.taskRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "extract the tables",
        description: "extract the tables",
        assignee_id: AGENT,
        creator_id: AGENT,
        creator_type: "agent",
      }),
    );

    // Dispatch carries the pre-minted session id so the repo_run FK resolves.
    expect(h.dispatchService.dispatchTask).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: AGENT,
        type: "run_repo",
        intent: "extract the tables",
        reason: { kind: "fresh" },
        sessionIdOverride: content.session_id,
      }),
    );

    // repo_run points at the same session + task.
    expect(h.repoRunRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        id: content.repo_run_id,
        session_id: content.session_id,
        task_id: content.task_id,
        agent_id: AGENT,
        goal: "extract the tables",
        status: "pending",
      }),
    );
  });

  it("writes the session row before the repo_run that FKs it", async () => {
    const order: string[] = [];
    const h = harness();
    vi.mocked(h.taskRepo.create).mockImplementation(async (input) => {
      order.push("task");
      return { ...input, created_at: T0 } as Task;
    });
    vi.mocked(h.dispatchService.dispatchTask).mockImplementation(async () => {
      order.push("dispatch");
      return { session: { id: "sess_x" }, runtime_id: null } as never;
    });
    vi.mocked(h.repoRunRepo.create).mockImplementation(async (input) => {
      order.push("repo_run");
      return input as RepoRun;
    });

    await tool(h).handler(GOOD);
    expect(order).toEqual(["task", "dispatch", "repo_run"]);
  });

  it("mints a distinct repo_run / session / task id per call", async () => {
    const h = harness();
    const a = (await tool(h).handler(GOOD)).content as Record<string, string>;
    const b = (await tool(h).handler(GOOD)).content as Record<string, string>;
    expect(a.repo_run_id).not.toBe(b.repo_run_id);
    expect(a.session_id).not.toBe(b.session_id);
    expect(a.task_id).not.toBe(b.task_id);
  });

  it("collapses whitespace and ellipsizes a long goal for the task title", async () => {
    const h = harness();
    const goal = `do   the\n\nthing ${"y".repeat(200)}`;
    await tool(h).handler({ ...GOOD, goal });

    const title = vi.mocked(h.taskRepo.create).mock.calls[0]?.[0].title as string;
    // 77 chars + the ellipsis, so comfortably inside the 80-char cap.
    expect(title).toHaveLength(78);
    expect(title.startsWith("do the thing")).toBe(true);
    expect(title.endsWith("…")).toBe(true);
    // The full goal still reaches the description and the repo_run.
    expect(vi.mocked(h.taskRepo.create).mock.calls[0]?.[0].description).toBe(
      goal.trim(),
    );
  });

  it("keeps a goal exactly at the title cap unabbreviated", async () => {
    const h = harness();
    await tool(h).handler({ ...GOOD, goal: "z".repeat(80) });
    const title = vi.mocked(h.taskRepo.create).mock.calls[0]?.[0].title as string;
    expect(title).toBe("z".repeat(80));
    expect(title).not.toContain("…");
  });

  it("echoes trimmed input_url / input_filename, and omits them when absent", async () => {
    const withInput = (await tool(harness()).handler({
      ...GOOD,
      input_url: "  https://example.test/a.pdf  ",
      input_filename: "  a.pdf  ",
    })) as { content: Record<string, unknown> };
    expect(withInput.content.input_url).toBe("https://example.test/a.pdf");
    expect(withInput.content.input_filename).toBe("a.pdf");

    const without = (await tool(harness()).handler(GOOD)) as {
      content: Record<string, unknown>;
    };
    expect(without.content.input_url).toBeUndefined();
    expect(without.content.input_filename).toBeUndefined();
  });
});

describe("use_repo limits coercion", () => {
  async function limitsFor(limits: unknown): Promise<Record<string, number>> {
    const res = await tool(harness()).handler({ ...GOOD, limits });
    return (res.content as { limits: Record<string, number> }).limits;
  }

  it("passes sane values through", async () => {
    expect(
      await limitsFor({ wall_clock_minutes: 10, max_install_attempts: 3, disk_mb: 1024 }),
    ).toEqual({ wall_clock_minutes: 10, max_install_attempts: 3, disk_mb: 1024 });
  });

  it("caps each field at its ceiling", async () => {
    expect(
      await limitsFor({
        wall_clock_minutes: 9_999,
        max_install_attempts: 50,
        disk_mb: 1_000_000,
      }),
    ).toEqual({ wall_clock_minutes: 60, max_install_attempts: 5, disk_mb: 10_000 });
  });

  it("floors the integer fields but leaves wall clock fractional", async () => {
    expect(
      await limitsFor({ wall_clock_minutes: 1.5, max_install_attempts: 2.9, disk_mb: 100.7 }),
    ).toEqual({ wall_clock_minutes: 1.5, max_install_attempts: 2, disk_mb: 100 });
  });

  it("drops non-positive and non-numeric fields instead of passing them on", async () => {
    expect(
      await limitsFor({
        wall_clock_minutes: 0,
        max_install_attempts: -3,
        disk_mb: "lots",
      }),
    ).toEqual({});
  });

  it("returns an empty object for absent or non-object limits", async () => {
    for (const raw of [undefined, null, "20", 20, true]) {
      expect(await limitsFor(raw)).toEqual({});
    }
  });
});

describe("use_repo partial failures", () => {
  it("reports dispatch_failed without inserting a repo_run", async () => {
    const h = harness();
    vi.mocked(h.dispatchService.dispatchTask).mockRejectedValue(new Error("no runtime"));

    const res = await tool(h).handler(GOOD);
    expect(res.isError).toBe(true);
    expect(res.content).toEqual({ error: "dispatch_failed", message: "no runtime" });
    expect(h.repoRunRepo.create).not.toHaveBeenCalled();
  });

  it("reports repo_run_create_failed when the session landed but the run insert did not", async () => {
    const h = harness();
    vi.mocked(h.repoRunRepo.create).mockRejectedValue(new Error("unique violation"));

    const res = await tool(h).handler(GOOD);
    expect(res.isError).toBe(true);
    expect(res.content).toEqual({
      error: "repo_run_create_failed",
      message: "unique violation",
    });
    // The orphan session was still dispatched — that's the known,
    // self-recovering debris the error exists to surface.
    expect(h.dispatchService.dispatchTask).toHaveBeenCalled();
  });

  it("stringifies a non-Error throw from either write", async () => {
    const dispatchH = harness();
    vi.mocked(dispatchH.dispatchService.dispatchTask).mockRejectedValue("nope");
    expect((await tool(dispatchH).handler(GOOD)).content.message).toBe("nope");

    const runH = harness();
    vi.mocked(runH.repoRunRepo.create).mockRejectedValue("also nope");
    expect((await tool(runH).handler(GOOD)).content.message).toBe("also nope");
  });
});
