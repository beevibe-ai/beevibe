/**
 * Hierarchy / work-product tools — unit tests with vitest fakes (no DB).
 *
 * Covers the IC-shared and team-only tools plus the IC vs team set gating
 * in `buildHierarchyTools`. Each tool's handler is a thin closure over
 * (ctx, services); the fakes here exercise auth + delegation.
 */
import { describe, expect, it, vi } from "vitest";
import type {
  Agent,
  AgentProvisionEventRepository,
  AgentRepository,
  CoreMemoryBlockRepository,
  Escalation,
  HierarchyLevel,
  Session,
  Task,
  TaskRepository,
  WorkProduct,
  WorkProductListItem,
  WorkProductRepository,
} from "@beevibe/core";
import type { MemoryAgent } from "@beevibe/core/services/memory";
import {
  InvalidTaskTransitionError,
  type TaskService,
} from "@beevibe/core/services/task-service";
import type { EscalationService } from "@beevibe/core/services/escalation-service";
import type { DispatchService } from "@beevibe/core/services/dispatch-service";
import type { Pool } from "@beevibe/core/adapters/postgres";
import { buildHierarchyTools } from "./hierarchy.js";
import type { AgentTool, AgentToolResult } from "./types.js";

// ── Fakes ────────────────────────────────────────────────────────────────

function fakeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "agent_a",
    name: "A",
    owner_id: "person_1",
    hierarchy_level: "team",
    runtime_config: { type: "claude" },
    created_at: new Date("2026-04-01"),
    updated_at: new Date("2026-04-01"),
    ...overrides,
  };
}

function fakeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "task_1",
    title: "Build X",
    status: "in_progress",
    priority: "medium",
    creator_id: "agent_a",
    creator_type: "agent",
    created_at: new Date("2026-04-01"),
    updated_at: new Date("2026-04-01"),
    ...overrides,
  };
}

function fakeWp(overrides: Partial<WorkProduct> = {}): WorkProduct {
  return {
    id: "wp_1",
    task_id: "task_1",
    agent_id: "agent_a",
    type: "pull_request",
    title: "Add error handling",
    created_at: new Date("2026-04-01"),
    updated_at: new Date("2026-04-01"),
    ...overrides,
  };
}

function fakeEscalation(overrides: Partial<Escalation> = {}): Escalation {
  return {
    id: "esc_1",
    negotiation_id: "neg_1",
    initiator_session_id: "ses_init",
    counterparty_session_id: "ses_counter",
    summary: "stuck on the storage engine",
    initiator_open_questions: [],
    counterparty_open_questions: [],
    escalated_by_role: "initiator",
    status: "pending",
    created_at: new Date("2026-04-01"),
    updated_at: new Date("2026-04-01"),
    ...overrides,
  };
}

function fakeWpListItem(
  overrides: Partial<WorkProductListItem> = {},
): WorkProductListItem {
  const { body: _body, ...rest } = fakeWp();
  return { ...rest, body_bytes: 0, ...overrides };
}

function buildServices(overrides: {
  agentRepo?: Partial<AgentRepository>;
  taskRepo?: Partial<TaskRepository>;
  workProductRepo?: Partial<WorkProductRepository>;
  taskService?: Partial<TaskService>;
  memoryAgent?: Partial<MemoryAgent>;
  escalationService?: Partial<EscalationService>;
  dispatchService?: Partial<DispatchService>;
  coreMemoryRepo?: Partial<CoreMemoryBlockRepository>;
  agentProvisionEventRepo?: Partial<AgentProvisionEventRepository>;
} = {}) {
  const agentRepo = {
    findById: vi.fn(async () => undefined),
    findParent: vi.fn(async () => undefined),
    findSubordinates: vi.fn(async () => []),
    findPeers: vi.fn(async () => []),
    ...overrides.agentRepo,
  } as unknown as AgentRepository;

  const taskRepo = {
    findById: vi.fn(async () => undefined),
    listByAssignee: vi.fn(async () => []),
    create: vi.fn(async (input: Parameters<TaskRepository["create"]>[0]) => fakeTask(input as Partial<Task>)),
    ...overrides.taskRepo,
  } as unknown as TaskRepository;

  const workProductRepo = {
    findById: vi.fn(async () => undefined),
    listByTask: vi.fn(async () => []),
    ...overrides.workProductRepo,
  } as unknown as WorkProductRepository;

  const taskService = {
    updateProgress: vi.fn(async () => fakeTask({ status: "done" })),
    reviseTask: vi.fn(async () => fakeTask({ status: "needs_revision" })),
    createWorkProduct: vi.fn(async (input) => fakeWp(input as Partial<WorkProduct>)),
    listWorkProducts: vi.fn(async () => []),
    getWorkProduct: vi.fn(async () => undefined),
    updateWorkProduct: vi.fn(async (id) => fakeWp({ id })),
    ...overrides.taskService,
  } as unknown as TaskService;

  const memoryAgent = {
    prepareBriefing: vi.fn(async () => ({
      systemPromptAppend: "<core_memory></core_memory>",
      userMessagePrefix: "",
      snapshot: { block_count: 0, fact_count: 0, token_count: 0, blocks: [], facts: [] },
    })),
    onTaskComplete: vi.fn(async () => {}),
    ...overrides.memoryAgent,
  } as unknown as MemoryAgent;

  const escalationService = {
    create: vi.fn(),
    addContribution: vi.fn(async () => ({ id: "esc_1", status: "pending" })),
    resolve: vi.fn(),
    ...overrides.escalationService,
  } as unknown as EscalationService;

  const dispatchService = {
    dispatchTask: vi.fn(async (input: { task?: Task; agentId: string }) => ({
      session: {
        id: "sess_test",
        agent_id: input.agentId,
        type: "task",
        status: "pending",
        intent: "x",
        created_at: new Date(),
      } as Session,
      runtime_id: null,
    })),
    ...overrides.dispatchService,
  } as unknown as DispatchService;

  const pool = {
    query: vi.fn(async () => ({ rows: [] })),
  } as unknown as Pool;

  const coreMemoryRepo = {
    findByAgent: vi.fn(async () => []),
    updateContent: vi.fn(async () => undefined),
    // provisionAgent runs for real in the create_subordinate_agent tests,
    // so the fake has to answer initDefaults too.
    initDefaults: vi.fn(async () => []),
    ...overrides.coreMemoryRepo,
  } as unknown as CoreMemoryBlockRepository;

  const agentProvisionEventRepo = {
    create: vi.fn(async () => ({})),
    countByParentSince: vi.fn(async () => 0),
    listByParent: vi.fn(async () => []),
    ...overrides.agentProvisionEventRepo,
  } as unknown as AgentProvisionEventRepository;

  return {
    agentRepo,
    taskRepo,
    workProductRepo,
    taskService,
    memoryAgent,
    escalationService,
    dispatchService,
    pool,
    coreMemoryRepo,
    agentProvisionEventRepo,
  };
}

/**
 * vitest types `mock.calls` as index-unchecked, so reach for a call
 * through this rather than sprinkling non-null assertions: a missing call
 * then fails as "expected at least N call(s)" instead of a TypeError.
 */
function nthCall<T extends unknown[]>(calls: T[], n = 0): T {
  const c = calls[n];
  if (!c) throw new Error(`expected at least ${n + 1} mock call(s), got ${calls.length}`);
  return c;
}

function findTool(tools: AgentTool[], name: string): AgentTool {
  const t = tools.find((t) => t.name === name);
  if (!t) throw new Error(`tool ${name} missing from set`);
  return t;
}

async function callTool(
  tools: AgentTool[],
  name: string,
  input: Record<string, unknown> = {},
): Promise<AgentToolResult> {
  return findTool(tools, name).handler(input);
}

// ── Tier gating ──────────────────────────────────────────────────────────

/** Every tier gets these; the IC tier gets nothing else. */
const SHARED_TOOLS = [
  "create_work_product",
  "find_up",
  "get_agent_profile",
  "get_task",
  "get_work_product",
  "list_work_products",
  "search_context",
  "update_progress",
  "update_work_product",
];

/** Delegation surface — only tiers that can have subordinates get these. */
const TEAM_ONLY_TOOLS = [
  "add_to_escalation",
  "check_work_status",
  "create_subordinate_agent",
  "create_task",
  "find_peers",
  "find_subordinates",
  "revise_task",
];

function toolNames(level: HierarchyLevel): string[] {
  return buildHierarchyTools({ agentId: `agent_${level}`, hierarchyLevel: level }, buildServices())
    .map((t) => t.name)
    .sort();
}

describe("buildHierarchyTools — IC vs team gating", () => {
  it("IC tier gets the shared tools and nothing that implies subordinates", () => {
    expect(toolNames("ic")).toEqual([...SHARED_TOOLS].sort());
  });

  it("team tier gets the shared tools plus the delegation surface", () => {
    expect(toolNames("team")).toEqual([...SHARED_TOOLS, ...TEAM_ONLY_TOOLS].sort());
  });

  it("org tier gets exactly the team set (parents have subordinates too)", () => {
    expect(toolNames("org")).toEqual(toolNames("team"));
  });
});

// ── Shared tools ─────────────────────────────────────────────────────────

describe("update_progress", () => {
  it("accepts done/failed/blocked and delegates to taskService.updateProgress", async () => {
    const services = buildServices();
    const tools = buildHierarchyTools(
      { agentId: "a", hierarchyLevel: "ic" },
      services,
    );

    const result = await callTool(tools, "update_progress", {
      task_id: "t1",
      status: "done",
      summary: "shipped",
    });
    expect(result.isError).toBeFalsy();
    expect(services.taskService.updateProgress).toHaveBeenCalledWith("t1", "done", "shipped");
  });

  it("rejects review (system-only) and other non-end statuses", async () => {
    const services = buildServices();
    const tools = buildHierarchyTools({ agentId: "a", hierarchyLevel: "ic" }, services);

    const result = await callTool(tools, "update_progress", {
      task_id: "t1",
      status: "review",
      summary: "x",
    });
    expect(result.isError).toBe(true);
    expect(services.taskService.updateProgress).not.toHaveBeenCalled();
  });
});

describe("find_up", () => {
  it("returns parent projection or null", async () => {
    const parent = fakeAgent({ id: "agent_parent", name: "Boss", hierarchy_level: "team" });
    const services = buildServices({
      agentRepo: { findParent: vi.fn(async () => parent) },
    });
    const tools = buildHierarchyTools({ agentId: "a", hierarchyLevel: "ic" }, services);

    const result = await callTool(tools, "find_up");
    expect((result.content as { parent: { id: string } }).parent.id).toBe("agent_parent");
  });

  it("returns null parent for top-level agents", async () => {
    const services = buildServices({
      agentRepo: { findParent: vi.fn(async () => undefined) },
    });
    const tools = buildHierarchyTools({ agentId: "a", hierarchyLevel: "team" }, services);

    const result = await callTool(tools, "find_up");
    expect((result.content as { parent: unknown }).parent).toBeNull();
  });
});

describe("get_agent_profile + get_task", () => {
  it("get_agent_profile returns null for unknown id", async () => {
    const services = buildServices();
    const tools = buildHierarchyTools({ agentId: "a", hierarchyLevel: "ic" }, services);
    const result = await callTool(tools, "get_agent_profile", { agent_id: "nope" });
    expect((result.content as { agent: unknown }).agent).toBeNull();
  });

  it("get_task returns null for unknown id", async () => {
    const services = buildServices();
    const tools = buildHierarchyTools({ agentId: "a", hierarchyLevel: "ic" }, services);
    const result = await callTool(tools, "get_task", { task_id: "nope" });
    expect((result.content as { task: unknown }).task).toBeNull();
  });
});

describe("search_context", () => {
  it("delegates query to memoryAgent.searchArchival and returns the archival envelope", async () => {
    const archival =
      '<archival_memory>\n  <fact type="decision" scope="ic" saved="2026-01-15">Auth uses JWT.</fact>\n</archival_memory>';
    const services = buildServices({
      memoryAgent: {
        searchArchival: vi.fn(async () => archival),
      } as Partial<MemoryAgent>,
    });
    const tools = buildHierarchyTools({ agentId: "a", hierarchyLevel: "ic" }, services);

    const result = await callTool(tools, "search_context", { query: "auth flow" });
    expect(services.memoryAgent.searchArchival).toHaveBeenCalledWith("auth flow");
    expect((result.content as { archival: string }).archival).toBe(archival);
  });

  it("rejects empty query", async () => {
    const services = buildServices();
    const tools = buildHierarchyTools({ agentId: "a", hierarchyLevel: "ic" }, services);
    const result = await callTool(tools, "search_context", { query: "  " });
    expect(result.isError).toBe(true);
  });
});

// ── Work-product tools ───────────────────────────────────────────────────

describe("create_work_product / list_work_products / update_work_product", () => {
  it("create_work_product validates type and forwards to taskService", async () => {
    const services = buildServices();
    const tools = buildHierarchyTools({ agentId: "a", hierarchyLevel: "ic" }, services);

    const result = await callTool(tools, "create_work_product", {
      task_id: "t1",
      type: "pull_request",
      title: "PR: add error handling",
      url: "https://example.com/pr/1",
    });
    expect(result.isError).toBeFalsy();
    expect(services.taskService.createWorkProduct).toHaveBeenCalledWith(
      expect.objectContaining({
        task_id: "t1",
        agent_id: "a",
        type: "pull_request",
        title: "PR: add error handling",
        url: "https://example.com/pr/1",
      }),
    );
  });

  it("create_work_product rejects unknown type", async () => {
    const services = buildServices();
    const tools = buildHierarchyTools({ agentId: "a", hierarchyLevel: "ic" }, services);
    const result = await callTool(tools, "create_work_product", {
      task_id: "t1",
      type: "ufo",
      title: "x",
    });
    expect(result.isError).toBe(true);
    expect(services.taskService.createWorkProduct).not.toHaveBeenCalled();
  });

  it("list_work_products returns projected rows", async () => {
    const services = buildServices({
      taskService: {
        listWorkProducts: vi.fn(async () => [
          fakeWpListItem({ id: "wp_1", title: "first" }),
          fakeWpListItem({ id: "wp_2", title: "second", url: "https://example.com/x" }),
        ]),
      } as Partial<TaskService>,
    });
    const tools = buildHierarchyTools({ agentId: "a", hierarchyLevel: "ic" }, services);
    const result = await callTool(tools, "list_work_products", { task_id: "t1" });
    const wps = (result.content as { work_products: Array<{ id: string }> }).work_products;
    expect(wps.map((w) => w.id)).toEqual(["wp_1", "wp_2"]);
  });

  it("update_work_product forwards patch to taskService", async () => {
    const services = buildServices();
    const tools = buildHierarchyTools({ agentId: "a", hierarchyLevel: "ic" }, services);
    const result = await callTool(tools, "update_work_product", {
      id: "wp_1",
      summary: "v2 summary",
      url: "https://example.com/v2",
    });
    expect(result.isError).toBeFalsy();
    expect(services.taskService.updateWorkProduct).toHaveBeenCalledWith("wp_1", {
      summary: "v2 summary",
      body: undefined,
      url: "https://example.com/v2",
      provider: undefined,
      external_id: undefined,
      metadata: undefined,
    });
  });

  it("create_work_product forwards body to taskService", async () => {
    const services = buildServices();
    const tools = buildHierarchyTools({ agentId: "a", hierarchyLevel: "ic" }, services);
    const result = await callTool(tools, "create_work_product", {
      task_id: "t1",
      type: "analysis",
      title: "Extracted tables",
      body: "| col | val |\n|-----|-----|\n| a   | 1   |\n",
    });
    expect(result.isError).toBeFalsy();
    expect(services.taskService.createWorkProduct).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "analysis",
        title: "Extracted tables",
        body: "| col | val |\n|-----|-----|\n| a   | 1   |\n",
      }),
    );
  });

  it("list_work_products surfaces body_bytes from the repo's SQL-computed size", async () => {
    const services = buildServices({
      taskService: {
        listWorkProducts: vi.fn(async () => [
          fakeWpListItem({ id: "wp_1", body_bytes: 5 }),
          fakeWpListItem({ id: "wp_2", body_bytes: 0 }),
        ]),
      } as Partial<TaskService>,
    });
    const tools = buildHierarchyTools({ agentId: "a", hierarchyLevel: "ic" }, services);
    const result = await callTool(tools, "list_work_products", { task_id: "t1" });
    const wps = (
      result.content as { work_products: Array<{ id: string; body_bytes: number }> }
    ).work_products;
    expect(wps).toEqual([
      expect.objectContaining({ id: "wp_1", body_bytes: 5 }),
      expect.objectContaining({ id: "wp_2", body_bytes: 0 }),
    ]);
  });

  it("get_work_product returns full body content", async () => {
    const wp = fakeWp({ id: "wp_1", body: "## Table 1\n\nrow data" });
    const services = buildServices({
      taskService: {
        getWorkProduct: vi.fn(async () => wp),
      } as Partial<TaskService>,
    });
    const tools = buildHierarchyTools({ agentId: "a", hierarchyLevel: "ic" }, services);
    const result = await callTool(tools, "get_work_product", { id: "wp_1" });
    expect(result.isError).toBeFalsy();
    const got = (result.content as { work_product: { id: string; body: string } }).work_product;
    expect(got.id).toBe("wp_1");
    expect(got.body).toContain("Table 1");
  });

  it("get_work_product 404s on missing id", async () => {
    const services = buildServices({
      taskService: {
        getWorkProduct: vi.fn(async () => undefined),
      } as Partial<TaskService>,
    });
    const tools = buildHierarchyTools({ agentId: "a", hierarchyLevel: "ic" }, services);
    const result = await callTool(tools, "get_work_product", { id: "wp_nope" });
    expect(result.isError).toBe(true);
  });
});

// ── Team-only tools ──────────────────────────────────────────────────────

describe("find_subordinates + find_peers", () => {
  it("find_subordinates lists direct children", async () => {
    const subs = [fakeAgent({ id: "s1", hierarchy_level: "ic" }), fakeAgent({ id: "s2", hierarchy_level: "ic" })];
    const services = buildServices({
      agentRepo: { findSubordinates: vi.fn(async () => subs) },
    });
    const tools = buildHierarchyTools({ agentId: "agent_t", hierarchyLevel: "team" }, services);
    const result = await callTool(tools, "find_subordinates");
    expect((result.content as { agents: Array<{ id: string }> }).agents.map((a) => a.id)).toEqual([
      "s1",
      "s2",
    ]);
    expect(services.agentRepo.findSubordinates).toHaveBeenCalledWith("agent_t");
  });

  it("find_peers via agentRepo.findPeers", async () => {
    const peers = [fakeAgent({ id: "p1" })];
    const services = buildServices({
      agentRepo: { findPeers: vi.fn(async () => peers) },
    });
    const tools = buildHierarchyTools({ agentId: "agent_t", hierarchyLevel: "team" }, services);
    const result = await callTool(tools, "find_peers");
    expect((result.content as { agents: Array<{ id: string }> }).agents.map((a) => a.id)).toEqual([
      "p1",
    ]);
  });
});

describe("create_task", () => {
  it("authorizes assignee as direct subordinate before creating", async () => {
    const sub = fakeAgent({ id: "sub_1", hierarchy_level: "ic" });
    const services = buildServices({
      agentRepo: { findSubordinates: vi.fn(async () => [sub]) },
    });
    const tools = buildHierarchyTools({ agentId: "agent_t", hierarchyLevel: "team" }, services);

    const result = await callTool(tools, "create_task", {
      intent: "Fix the auth bug",
      agent_id: "sub_1",
      priority: "high",
    });
    expect(result.isError).toBeFalsy();
    expect(services.taskRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Fix the auth bug",
        assignee_id: "sub_1",
        creator_id: "agent_t",
        creator_type: "agent",
        status: "assigned",
        priority: "high",
      }),
    );
  });

  it("rejects when assignee is not a direct subordinate", async () => {
    const services = buildServices({
      agentRepo: { findSubordinates: vi.fn(async () => []) },
    });
    const tools = buildHierarchyTools({ agentId: "agent_t", hierarchyLevel: "team" }, services);

    const result = await callTool(tools, "create_task", {
      intent: "x",
      agent_id: "rando",
    });
    expect(result.isError).toBe(true);
    expect((result.content as { error: string }).error).toBe("not_subordinate");
    expect(services.taskRepo.create).not.toHaveBeenCalled();
  });
});

describe("check_work_status", () => {
  it("allows checking own work without subordinate lookup", async () => {
    const services = buildServices({
      taskRepo: {
        listByAssignee: vi.fn(async () => [
          fakeTask({ id: "t1", status: "done" }),
          fakeTask({ id: "t2", status: "in_progress" }),
        ]),
      },
    });
    const tools = buildHierarchyTools({ agentId: "agent_t", hierarchyLevel: "team" }, services);

    const result = await callTool(tools, "check_work_status", { agent_id: "agent_t" });
    expect(result.isError).toBeFalsy();
    const content = result.content as { counts: Record<string, number> };
    expect(content.counts.done).toBe(1);
    expect(content.counts.in_progress).toBe(1);
    expect(services.agentRepo.findSubordinates).not.toHaveBeenCalled();
  });

  it("authorizes against subordinates when checking another agent", async () => {
    const services = buildServices({
      agentRepo: {
        findSubordinates: vi.fn(async () => [fakeAgent({ id: "sub_1" })]),
      },
      taskRepo: { listByAssignee: vi.fn(async () => []) },
    });
    const tools = buildHierarchyTools({ agentId: "agent_t", hierarchyLevel: "team" }, services);

    const result = await callTool(tools, "check_work_status", { agent_id: "rando" });
    expect(result.isError).toBe(true);
    expect((result.content as { error: string }).error).toBe("unauthorized");
  });
});

// ── revise_task (M6.4) ───────────────────────────────────────────────────

/** A task parked at needs_revision with the context reviseTask stamps on. */
function revisedTask(overrides: Partial<Task> = {}): Task {
  return fakeTask({
    id: "task_1",
    status: "needs_revision",
    assignee_id: "sub_1",
    next_dispatch_context: {
      kind: "revision",
      feedback: "try the other migration path",
      source: "parent_agent",
      from_status: "blocked",
      reviser_agent_id: "agent_parent",
    },
    ...overrides,
  });
}

describe("revise_task", () => {
  /** Caller is the parent of sub_1, whose blocked task is up for revision. */
  function parentOfBlockedSub(overrides: Parameters<typeof buildServices>[0] = {}) {
    return buildServices({
      taskRepo: {
        findById: vi.fn(async () => fakeTask({ status: "blocked", assignee_id: "sub_1" })),
        ...overrides.taskRepo,
      },
      agentRepo: {
        findById: vi.fn(async () => fakeAgent({ id: "sub_1", parent_agent_id: "agent_parent" })),
        ...overrides.agentRepo,
      },
      taskService: {
        reviseTask: vi.fn(async () => revisedTask()),
        ...overrides.taskService,
      },
      ...overrides,
    });
  }

  it("transitions the task and dispatches the revision session", async () => {
    const services = parentOfBlockedSub();
    const tools = buildHierarchyTools(
      { agentId: "agent_parent", hierarchyLevel: "team" },
      services,
    );

    const result = await callTool(tools, "revise_task", {
      task_id: "task_1",
      feedback: "try the other migration path",
    });

    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual({
      revised: true,
      task_id: "task_1",
      // Stays at needs_revision until the daemon claims it (#186).
      status: "needs_revision",
      from_status: "blocked",
    });

    expect(services.taskService.reviseTask).toHaveBeenCalledWith(
      "task_1",
      "try the other migration path",
      { source: "parent_agent", reviserAgentId: "agent_parent" },
    );

    // The stamped revision context is reused verbatim as the ResumeReason.
    expect(services.dispatchService.dispatchTask).toHaveBeenCalledTimes(1);
    const dispatched = nthCall(vi.mocked(services.dispatchService.dispatchTask).mock.calls, 0)[0];
    expect(dispatched.agentId).toBe("sub_1");
    expect(dispatched.type).toBe("task");
    expect(dispatched.reason).toEqual(revisedTask().next_dispatch_context);
    expect(String(dispatched.intent)).toContain("try the other migration path");
  });

  it("skips dispatch when reviseTask stamped no revision context", async () => {
    const services = parentOfBlockedSub({
      taskService: {
        reviseTask: vi.fn(async () => revisedTask({ next_dispatch_context: undefined })),
      },
    });
    const tools = buildHierarchyTools(
      { agentId: "agent_parent", hierarchyLevel: "team" },
      services,
    );

    const result = await callTool(tools, "revise_task", {
      task_id: "task_1",
      feedback: "f",
    });
    expect(result.isError).toBeFalsy();
    expect(services.dispatchService.dispatchTask).not.toHaveBeenCalled();
  });

  it.each([
    ["missing task_id", { feedback: "f" }],
    ["missing feedback", { task_id: "task_1" }],
    ["empty feedback", { task_id: "task_1", feedback: "" }],
  ])("rejects %s before touching the repo", async (_label, input) => {
    const services = parentOfBlockedSub();
    const tools = buildHierarchyTools(
      { agentId: "agent_parent", hierarchyLevel: "team" },
      services,
    );
    const result = await callTool(tools, "revise_task", input);
    expect(result.isError).toBe(true);
    expect((result.content as { error: string }).error).toBe("task_id and feedback required");
    expect(services.taskRepo.findById).not.toHaveBeenCalled();
  });

  it("404s an unknown task", async () => {
    const services = buildServices({ taskRepo: { findById: vi.fn(async () => undefined) } });
    const tools = buildHierarchyTools(
      { agentId: "agent_parent", hierarchyLevel: "team" },
      services,
    );
    const result = await callTool(tools, "revise_task", { task_id: "nope", feedback: "f" });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual({ error: "task_not_found", task_id: "nope" });
  });

  it("refuses a task with no assignee to revise", async () => {
    const services = buildServices({
      taskRepo: { findById: vi.fn(async () => fakeTask({ assignee_id: undefined })) },
    });
    const tools = buildHierarchyTools(
      { agentId: "agent_parent", hierarchyLevel: "team" },
      services,
    );
    const result = await callTool(tools, "revise_task", { task_id: "task_1", feedback: "f" });
    expect(result.isError).toBe(true);
    expect((result.content as { error: string }).error).toBe("task_unassigned");
  });

  it("errors when the assignee row is gone", async () => {
    const services = buildServices({
      taskRepo: { findById: vi.fn(async () => fakeTask({ assignee_id: "ghost" })) },
      agentRepo: { findById: vi.fn(async () => undefined) },
    });
    const tools = buildHierarchyTools(
      { agentId: "agent_parent", hierarchyLevel: "team" },
      services,
    );
    const result = await callTool(tools, "revise_task", { task_id: "task_1", feedback: "f" });
    expect(result.isError).toBe(true);
    expect((result.content as { error: string }).error).toBe("assignee_not_found");
  });

  it("refuses a caller who is not the assignee's direct parent", async () => {
    const services = parentOfBlockedSub({
      agentRepo: {
        findById: vi.fn(async () => fakeAgent({ id: "sub_1", parent_agent_id: "someone_else" })),
      },
    });
    const tools = buildHierarchyTools(
      { agentId: "agent_parent", hierarchyLevel: "team" },
      services,
    );
    const result = await callTool(tools, "revise_task", { task_id: "task_1", feedback: "f" });
    expect(result.isError).toBe(true);
    expect((result.content as { error: string }).error).toBe("not_parent");
    expect(services.taskService.reviseTask).not.toHaveBeenCalled();
  });

  it("maps an invalid transition onto its own error code", async () => {
    const services = parentOfBlockedSub({
      taskService: {
        reviseTask: vi.fn(async () => {
          throw new InvalidTaskTransitionError("cannot revise from done");
        }),
      },
    });
    const tools = buildHierarchyTools(
      { agentId: "agent_parent", hierarchyLevel: "team" },
      services,
    );
    const result = await callTool(tools, "revise_task", { task_id: "task_1", feedback: "f" });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual({
      error: "invalid_transition",
      message: "cannot revise from done",
    });
  });

  it("degrades any other throw to the catch-all envelope", async () => {
    const services = parentOfBlockedSub({
      taskService: {
        reviseTask: vi.fn(async () => {
          throw new Error("deadlock detected");
        }),
      },
    });
    const tools = buildHierarchyTools(
      { agentId: "agent_parent", hierarchyLevel: "team" },
      services,
    );
    const result = await callTool(tools, "revise_task", { task_id: "task_1", feedback: "f" });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual({ error: "deadlock detected" });
  });
});

// ── add_to_escalation (M6.4) ─────────────────────────────────────────────

describe("add_to_escalation", () => {
  it("records the contribution and notifies listeners", async () => {
    const services = buildServices({
      escalationService: {
        addContribution: vi.fn(async () =>
          fakeEscalation({
            initiator_submitted_at: new Date("2026-04-02"),
            counterparty_submitted_at: undefined,
          }),
        ),
      },
    });
    const tools = buildHierarchyTools(
      { agentId: "agent_peer", hierarchyLevel: "team" },
      services,
    );

    const result = await callTool(tools, "add_to_escalation", {
      escalation_id: "esc_1",
      proposals: [{ title: "Split it", description: "two PRs" }],
      open_questions: ["is the deadline firm?"],
    });

    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual({
      escalation_id: "esc_1",
      status: "pending",
      // Only the initiator has submitted so far.
      both_sides_submitted: false,
    });

    // The slot is derived from the caller, never passed in.
    expect(services.escalationService.addContribution).toHaveBeenCalledWith({
      escalationId: "esc_1",
      callerAgentId: "agent_peer",
      proposals: [{ title: "Split it", description: "two PRs" }],
      openQuestions: ["is the deadline firm?"],
    });
    expect(services.pool.query).toHaveBeenCalledWith(
      `SELECT pg_notify('escalation_updated', $1)`,
      ["esc_1"],
    );
  });

  it("reports both_sides_submitted once the second slot lands", async () => {
    const services = buildServices({
      escalationService: {
        addContribution: vi.fn(async () =>
          fakeEscalation({
            initiator_submitted_at: new Date("2026-04-02"),
            counterparty_submitted_at: new Date("2026-04-03"),
          }),
        ),
      },
    });
    const tools = buildHierarchyTools(
      { agentId: "agent_peer", hierarchyLevel: "team" },
      services,
    );
    const result = await callTool(tools, "add_to_escalation", { escalation_id: "esc_1" });
    expect((result.content as { both_sides_submitted: boolean }).both_sides_submitted).toBe(true);
  });

  it("omits both optional lists when absent", async () => {
    const services = buildServices();
    const tools = buildHierarchyTools(
      { agentId: "agent_peer", hierarchyLevel: "team" },
      services,
    );
    await callTool(tools, "add_to_escalation", { escalation_id: "esc_1" });
    expect(services.escalationService.addContribution).toHaveBeenCalledWith({
      escalationId: "esc_1",
      callerAgentId: "agent_peer",
      proposals: undefined,
      openQuestions: undefined,
    });
  });

  it("ignores a non-array proposals and filters non-string questions", async () => {
    const services = buildServices();
    const tools = buildHierarchyTools(
      { agentId: "agent_peer", hierarchyLevel: "team" },
      services,
    );
    await callTool(tools, "add_to_escalation", {
      escalation_id: "esc_1",
      proposals: "nope",
      open_questions: ["keep", 7, undefined, "also keep"],
    });
    const arg = nthCall(vi.mocked(services.escalationService.addContribution).mock.calls, 0)[0];
    expect(arg.proposals).toBeUndefined();
    expect(arg.openQuestions).toEqual(["keep", "also keep"]);
  });

  it("rejects a missing escalation_id", async () => {
    const services = buildServices();
    const tools = buildHierarchyTools(
      { agentId: "agent_peer", hierarchyLevel: "team" },
      services,
    );
    const result = await callTool(tools, "add_to_escalation", {});
    expect(result.isError).toBe(true);
    expect((result.content as { error: string }).error).toBe("escalation_id required");
    expect(services.escalationService.addContribution).not.toHaveBeenCalled();
  });

  it("does not notify when the contribution is refused", async () => {
    const services = buildServices({
      escalationService: {
        addContribution: vi.fn(async () => {
          throw new Error("already submitted");
        }),
      },
    });
    const tools = buildHierarchyTools(
      { agentId: "agent_peer", hierarchyLevel: "team" },
      services,
    );
    const result = await callTool(tools, "add_to_escalation", { escalation_id: "esc_1" });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual({ error: "already submitted" });
    expect(services.pool.query).not.toHaveBeenCalled();
  });
});

// ── create_subordinate_agent (Phase 9) ───────────────────────────────────

describe("create_subordinate_agent", () => {
  const VALID = {
    name: "Backend specialist",
    tag_line: "Owns the API surface",
    persona: "Pragmatic, test-first",
    domain: "Express + Postgres",
  };

  /** Parent exists and provisionAgent can write; runs the real provisionAgent. */
  function spawnable(overrides: Parameters<typeof buildServices>[0] = {}) {
    return buildServices({
      agentRepo: {
        findById: vi.fn(async () => fakeAgent({ id: "agent_parent", owner_id: "person_1" })),
        create: vi.fn(async (input: Partial<Agent>) => fakeAgent(input)),
        ...overrides.agentRepo,
      },
      ...overrides,
    });
  }

  it("provisions the IC, seeds its blocks, and writes the audit row", async () => {
    const services = spawnable();
    const tools = buildHierarchyTools(
      { agentId: "agent_parent", hierarchyLevel: "team" },
      services,
    );

    const result = await callTool(tools, "create_subordinate_agent", {
      ...VALID,
      active_context: "Migrating to v2",
      constraints: "No breaking changes",
    });

    expect(result.isError).toBeFalsy();
    const created = (result.content as { created: Record<string, unknown> }).created;
    expect(created.name).toBe("Backend specialist");
    expect(created.hierarchy_level).toBe("ic");
    expect(created.parent_agent_id).toBe("agent_parent");

    // Child inherits the parent's owner and gets the IC tier.
    const createArg = nthCall(vi.mocked(services.agentRepo.create).mock.calls, 0)[0];
    expect(createArg.owner_id).toBe("person_1");
    expect(createArg.hierarchy_level).toBe("ic");
    expect(createArg.parent_agent_id).toBe("agent_parent");
    // Name rides in the system prompt; the persona text does not.
    expect(createArg.runtime_config?.system_prompt_addition).toBe(
      "You are Backend specialist.",
    );

    // All five supplied blocks seeded.
    const seeded = vi
      .mocked(services.coreMemoryRepo.updateContent)
      .mock.calls.map((c) => c[1]);
    expect(seeded.sort()).toEqual(
      ["active_context", "constraints", "domain", "persona", "tag_line"].sort(),
    );

    expect(services.agentProvisionEventRepo.create).toHaveBeenCalledTimes(1);
    const audit = nthCall(vi.mocked(services.agentProvisionEventRepo.create).mock.calls, 0)[0];
    expect(audit.parent_agent_id).toBe("agent_parent");
    expect(audit.child_name).toBe("Backend specialist");
    expect(audit.persona).toBe("Pragmatic, test-first");
  });

  it("leaves the optional blocks untouched when not supplied", async () => {
    const services = spawnable();
    const tools = buildHierarchyTools(
      { agentId: "agent_parent", hierarchyLevel: "team" },
      services,
    );
    await callTool(tools, "create_subordinate_agent", VALID);

    const seeded = vi
      .mocked(services.coreMemoryRepo.updateContent)
      .mock.calls.map((c) => c[1]);
    expect(seeded.sort()).toEqual(["domain", "persona", "tag_line"]);
  });

  it("pins the child to the parent's runtime when the parent has one", async () => {
    const services = spawnable({
      agentRepo: {
        findById: vi.fn(async () =>
          fakeAgent({ id: "agent_parent", preferred_runtime_id: "rt_1" }),
        ),
        create: vi.fn(async (input: Partial<Agent>) => fakeAgent(input)),
      },
    });
    const tools = buildHierarchyTools(
      { agentId: "agent_parent", hierarchyLevel: "team" },
      services,
    );
    await callTool(tools, "create_subordinate_agent", VALID);
    expect(
      nthCall(vi.mocked(services.agentRepo.create).mock.calls, 0)[0].preferred_runtime_id,
    ).toBe("rt_1");
  });

  it("omits preferred_runtime_id when the parent has none", async () => {
    const services = spawnable();
    const tools = buildHierarchyTools(
      { agentId: "agent_parent", hierarchyLevel: "team" },
      services,
    );
    await callTool(tools, "create_subordinate_agent", VALID);
    expect(
      nthCall(vi.mocked(services.agentRepo.create).mock.calls, 0)[0],
    ).not.toHaveProperty("preferred_runtime_id");
  });

  // The handler opens with an `ic_cannot_spawn` guard, but
  // buildHierarchyTools never puts this tool in the IC set, so that branch
  // is defense-in-depth against a future caller that builds the team set
  // with an IC context. The reachable contract is the set gating.
  it("is absent from the IC tool set", () => {
    const services = spawnable();
    const icSet = buildHierarchyTools({ agentId: "agent_ic", hierarchyLevel: "ic" }, services);
    expect(icSet.map((t) => t.name)).not.toContain("create_subordinate_agent");
  });

  it.each([
    ["no name", { ...VALID, name: "" }],
    ["no tag_line", { ...VALID, tag_line: "" }],
    ["no persona", { ...VALID, persona: "" }],
    ["no domain", { ...VALID, domain: "" }],
    ["whitespace-only name", { ...VALID, name: "   " }],
  ])("rejects %s", async (_label, input) => {
    const services = spawnable();
    const tools = buildHierarchyTools(
      { agentId: "agent_parent", hierarchyLevel: "team" },
      services,
    );
    const result = await callTool(tools, "create_subordinate_agent", input);
    expect(result.isError).toBe(true);
    expect((result.content as { error: string }).error).toBe("missing_required_fields");
    expect(services.agentRepo.create).not.toHaveBeenCalled();
  });

  it("rejects a tag_line over the soft limit and reports its length", async () => {
    const services = spawnable();
    const tools = buildHierarchyTools(
      { agentId: "agent_parent", hierarchyLevel: "team" },
      services,
    );
    const result = await callTool(tools, "create_subordinate_agent", {
      ...VALID,
      tag_line: "x".repeat(101),
    });
    expect(result.isError).toBe(true);
    expect(result.content).toMatchObject({ error: "tag_line_too_long", actual: 101 });
  });

  it("accepts a tag_line exactly at the limit", async () => {
    const services = spawnable();
    const tools = buildHierarchyTools(
      { agentId: "agent_parent", hierarchyLevel: "team" },
      services,
    );
    const result = await callTool(tools, "create_subordinate_agent", {
      ...VALID,
      tag_line: "x".repeat(100),
    });
    expect(result.isError).toBeFalsy();
  });

  it.each([
    ["over 80 chars", "n".repeat(81)],
    ["a NUL byte", "Bad\u0000Name"],
    ["a control character", "Bad\u001fName"],
    ["DEL", "Bad\u007fName"],
  ])("rejects a name with %s", async (_label, name) => {
    const services = spawnable();
    const tools = buildHierarchyTools(
      { agentId: "agent_parent", hierarchyLevel: "team" },
      services,
    );
    const result = await callTool(tools, "create_subordinate_agent", { ...VALID, name });
    expect(result.isError).toBe(true);
    expect((result.content as { error: string }).error).toBe("invalid_name");
    expect(services.agentRepo.create).not.toHaveBeenCalled();
  });

  it("errors when the calling parent cannot be resolved", async () => {
    const services = buildServices({ agentRepo: { findById: vi.fn(async () => undefined) } });
    const tools = buildHierarchyTools(
      { agentId: "agent_ghost", hierarchyLevel: "team" },
      services,
    );
    const result = await callTool(tools, "create_subordinate_agent", VALID);
    expect(result.isError).toBe(true);
    expect(result.content).toEqual({ error: "parent_not_found", agent_id: "agent_ghost" });
  });

  it("enforces the per-parent daily spawn cap", async () => {
    const services = spawnable({
      agentProvisionEventRepo: { countByParentSince: vi.fn(async () => 8) },
    });
    const tools = buildHierarchyTools(
      { agentId: "agent_parent", hierarchyLevel: "team" },
      services,
    );
    const result = await callTool(tools, "create_subordinate_agent", VALID);
    expect(result.isError).toBe(true);
    expect(result.content).toMatchObject({
      error: "subordinate_daily_cap",
      cap: 8,
      count: 8,
    });
    expect(services.agentRepo.create).not.toHaveBeenCalled();
    // 24h window, in seconds.
    expect(services.agentProvisionEventRepo.countByParentSince).toHaveBeenCalledWith(
      "agent_parent",
      86400,
    );
  });

  it("allows the spawn one under the cap", async () => {
    const services = spawnable({
      agentProvisionEventRepo: { countByParentSince: vi.fn(async () => 7) },
    });
    const tools = buildHierarchyTools(
      { agentId: "agent_parent", hierarchyLevel: "team" },
      services,
    );
    const result = await callTool(tools, "create_subordinate_agent", VALID);
    expect(result.isError).toBeFalsy();
  });

  it("still reports success when the audit row fails to write", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const services = spawnable({
      agentProvisionEventRepo: {
        create: vi.fn(async () => {
          throw new Error("audit table is full");
        }),
      },
    });
    const tools = buildHierarchyTools(
      { agentId: "agent_parent", hierarchyLevel: "team" },
      services,
    );

    const result = await callTool(tools, "create_subordinate_agent", VALID);
    // The agent + its memory are the user-visible artifacts; the audit row
    // is best-effort.
    expect(result.isError).toBeFalsy();
    expect((result.content as { created: { name: string } }).created.name).toBe(
      "Backend specialist",
    );
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("envelopes a failure to provision", async () => {
    const services = spawnable({
      agentRepo: {
        findById: vi.fn(async () => fakeAgent({ id: "agent_parent" })),
        create: vi.fn(async () => {
          throw new Error("unique violation on name");
        }),
      },
    });
    const tools = buildHierarchyTools(
      { agentId: "agent_parent", hierarchyLevel: "team" },
      services,
    );
    const result = await callTool(tools, "create_subordinate_agent", VALID);
    expect(result.isError).toBe(true);
    expect(result.content).toEqual({ error: "unique violation on name" });
  });

  it("documents every field from the IC block templates", () => {
    const services = spawnable();
    const tools = buildHierarchyTools(
      { agentId: "agent_parent", hierarchyLevel: "team" },
      services,
    );
    const schema = findTool(tools, "create_subordinate_agent").schema as {
      properties: Record<string, { description: string }>;
      required: string[];
    };
    // Descriptions are pulled from DEFAULT_BLOCK_TEMPLATES.ic so the tool
    // guidance and the <core_memory> block descriptions stay in lockstep.
    for (const field of ["tag_line", "persona", "domain", "active_context", "constraints"]) {
      expect(schema.properties[field]?.description.length, field).toBeGreaterThan(0);
    }
    expect(schema.required).toEqual(["name", "tag_line", "persona", "domain"]);
  });
});

// ── Projections ──────────────────────────────────────────────────────────
//
// projectAgent / projectTask normalize every optional column to an
// explicit null so agents never have to distinguish "absent key" from
// "no value". Both the populated and the sparse row matter.

describe("projectTask / projectAgent", () => {
  it("get_task returns every column, nulling the ones that are unset", async () => {
    const services = buildServices({
      taskRepo: {
        findById: vi.fn(async () =>
          fakeTask({
            id: "task_9",
            description: undefined,
            assignee_id: undefined,
            parent_task_id: undefined,
            repo_url: undefined,
            result_summary: undefined,
            blocker_agent_id: undefined,
            blocker_reason: undefined,
          }),
        ),
      },
    });
    const tools = buildHierarchyTools({ agentId: "agent_a", hierarchyLevel: "ic" }, services);
    const result = await callTool(tools, "get_task", { task_id: "task_9" });

    expect(result.isError).toBeFalsy();
    expect((result.content as { task: Record<string, unknown> }).task).toEqual({
      id: "task_9",
      title: "Build X",
      description: null,
      status: "in_progress",
      priority: "medium",
      assignee_id: null,
      creator_id: "agent_a",
      creator_type: "agent",
      parent_task_id: null,
      repo_url: null,
      result_summary: null,
      blocker_agent_id: null,
      blocker_reason: null,
      created_at: "2026-04-01T00:00:00.000Z",
      updated_at: "2026-04-01T00:00:00.000Z",
    });
  });

  it("get_task passes through the populated columns verbatim", async () => {
    const services = buildServices({
      taskRepo: {
        findById: vi.fn(async () =>
          fakeTask({
            description: "the long form",
            assignee_id: "sub_1",
            parent_task_id: "task_0",
            repo_url: "https://example.test/repo",
            result_summary: "shipped",
            blocker_agent_id: "sub_2",
            blocker_reason: "waiting on review",
          }),
        ),
      },
    });
    const tools = buildHierarchyTools({ agentId: "agent_a", hierarchyLevel: "ic" }, services);
    const result = await callTool(tools, "get_task", { task_id: "task_1" });
    expect((result.content as { task: Record<string, unknown> }).task).toMatchObject({
      description: "the long form",
      assignee_id: "sub_1",
      parent_task_id: "task_0",
      repo_url: "https://example.test/repo",
      result_summary: "shipped",
      blocker_agent_id: "sub_2",
      blocker_reason: "waiting on review",
    });
  });

  it("get_agent_profile nulls a missing parent and keeps a present one", async () => {
    const orphan = buildServices({
      agentRepo: { findById: vi.fn(async () => fakeAgent({ parent_agent_id: undefined })) },
    });
    const orphanTools = buildHierarchyTools(
      { agentId: "agent_a", hierarchyLevel: "ic" },
      orphan,
    );
    const top = await callTool(orphanTools, "get_agent_profile", { agent_id: "agent_a" });
    expect((top.content as { agent: Record<string, unknown> }).agent).toEqual({
      id: "agent_a",
      name: "A",
      hierarchy_level: "team",
      parent_agent_id: null,
      owner_id: "person_1",
    });

    const child = buildServices({
      agentRepo: { findById: vi.fn(async () => fakeAgent({ parent_agent_id: "agent_p" })) },
    });
    const childTools = buildHierarchyTools(
      { agentId: "agent_a", hierarchyLevel: "ic" },
      child,
    );
    const nested = await callTool(childTools, "get_agent_profile", { agent_id: "agent_a" });
    expect(
      (nested.content as { agent: Record<string, unknown> }).agent.parent_agent_id,
    ).toBe("agent_p");
  });
});

// ── Optional-field plumbing ──────────────────────────────────────────────

describe("optional work-product fields", () => {
  it("create_work_product forwards a metadata object and drops a non-object", async () => {
    const services = buildServices();
    const tools = buildHierarchyTools({ agentId: "agent_a", hierarchyLevel: "ic" }, services);

    await callTool(tools, "create_work_product", {
      task_id: "task_1",
      type: "pull_request",
      title: "T",
      summary: "s",
      body: "b",
      url: "u",
      provider: "github",
      external_id: "gh_1",
      metadata: { pr: 7 },
    });
    expect(nthCall(vi.mocked(services.taskService.createWorkProduct).mock.calls, 0)[0]).toMatchObject({
      summary: "s",
      body: "b",
      url: "u",
      provider: "github",
      external_id: "gh_1",
      metadata: { pr: 7 },
    });

    await callTool(tools, "create_work_product", {
      task_id: "task_1",
      type: "pull_request",
      title: "T",
      // Wrong types across the board — each one degrades to undefined.
      summary: 1,
      body: 2,
      url: 3,
      provider: 4,
      external_id: 5,
      metadata: "not an object",
    });
    const second = nthCall(vi.mocked(services.taskService.createWorkProduct).mock.calls, 1)[0];
    expect(second.summary).toBeUndefined();
    expect(second.body).toBeUndefined();
    expect(second.url).toBeUndefined();
    expect(second.provider).toBeUndefined();
    expect(second.external_id).toBeUndefined();
    expect(second.metadata).toBeUndefined();
  });

  it.each([
    ["task_id", { type: "pull_request", title: "T" }],
    ["title", { task_id: "task_1", type: "pull_request" }],
  ])("create_work_product rejects a missing %s", async (_label, input) => {
    const services = buildServices();
    const tools = buildHierarchyTools({ agentId: "agent_a", hierarchyLevel: "ic" }, services);
    const result = await callTool(tools, "create_work_product", input);
    expect(result.isError).toBe(true);
    expect((result.content as { error: string }).error).toBe("task_id and title required");
    expect(services.taskService.createWorkProduct).not.toHaveBeenCalled();
  });

  it("update_work_product forwards metadata and ignores a non-object", async () => {
    const services = buildServices();
    const tools = buildHierarchyTools({ agentId: "agent_a", hierarchyLevel: "ic" }, services);

    await callTool(tools, "update_work_product", {
      id: "wp_1",
      summary: "s2",
      body: "b2",
      url: "u2",
      provider: "gitlab",
      external_id: "gl_2",
      metadata: { rev: 2 },
    });
    expect(nthCall(vi.mocked(services.taskService.updateWorkProduct).mock.calls, 0)[1]).toEqual({
      summary: "s2",
      body: "b2",
      url: "u2",
      provider: "gitlab",
      external_id: "gl_2",
      metadata: { rev: 2 },
    });

    await callTool(tools, "update_work_product", { id: "wp_1", metadata: 42 });
    expect(
      nthCall(vi.mocked(services.taskService.updateWorkProduct).mock.calls, 1)[1].metadata,
    ).toBeUndefined();
  });

  it("update_work_product rejects a missing id", async () => {
    const services = buildServices();
    const tools = buildHierarchyTools({ agentId: "agent_a", hierarchyLevel: "ic" }, services);
    const result = await callTool(tools, "update_work_product", {});
    expect(result.isError).toBe(true);
    expect((result.content as { error: string }).error).toBe("id required");
    expect(services.taskService.updateWorkProduct).not.toHaveBeenCalled();
  });
});

describe("create_task argument handling", () => {
  function teamWithSub() {
    return buildServices({
      agentRepo: { findSubordinates: vi.fn(async () => [fakeAgent({ id: "sub_1" })]) },
    });
  }

  it.each([
    ["intent", { agent_id: "sub_1" }],
    ["agent_id", { intent: "do the thing" }],
  ])("rejects a missing %s before the authz lookup", async (_label, input) => {
    const services = teamWithSub();
    const tools = buildHierarchyTools({ agentId: "agent_t", hierarchyLevel: "team" }, services);
    const result = await callTool(tools, "create_task", input);
    expect(result.isError).toBe(true);
    expect((result.content as { error: string }).error).toBe("intent and agent_id required");
    expect(services.agentRepo.findSubordinates).not.toHaveBeenCalled();
  });

  it("rejects a priority outside the enum", async () => {
    const services = teamWithSub();
    const tools = buildHierarchyTools({ agentId: "agent_t", hierarchyLevel: "team" }, services);
    const result = await callTool(tools, "create_task", {
      intent: "do the thing",
      agent_id: "sub_1",
      priority: "catastrophic",
    });
    expect(result.isError).toBe(true);
    expect(String((result.content as { error: string }).error)).toContain(
      "priority must be one of:",
    );
    expect(services.taskRepo.create).not.toHaveBeenCalled();
  });

  it("defaults priority to medium and forwards the optional columns", async () => {
    const services = teamWithSub();
    const tools = buildHierarchyTools(
      { agentId: "agent_t", hierarchyLevel: "team", sessionId: "ses_parent" },
      services,
    );
    await callTool(tools, "create_task", {
      intent: "do the thing",
      agent_id: "sub_1",
      description: "with detail",
      parent_task_id: "task_0",
      repo_url: "https://example.test/r",
    });

    const arg = nthCall(vi.mocked(services.taskRepo.create).mock.calls, 0)[0];
    expect(arg.priority).toBe("medium");
    expect(arg.description).toBe("with detail");
    expect(arg.parent_task_id).toBe("task_0");
    expect(arg.repo_url).toBe("https://example.test/r");
    expect(arg.status).toBe("assigned");
    expect(arg.creator_id).toBe("agent_t");

    // The IC session is linked back to the calling team session.
    expect(
      nthCall(vi.mocked(services.dispatchService.dispatchTask).mock.calls, 0)[0].parentSessionId,
    ).toBe("ses_parent");
  });

  it("drops non-string and empty optional columns", async () => {
    const services = teamWithSub();
    const tools = buildHierarchyTools({ agentId: "agent_t", hierarchyLevel: "team" }, services);
    await callTool(tools, "create_task", {
      intent: "do the thing",
      agent_id: "sub_1",
      description: 9,
      parent_task_id: 9,
      // Empty string is treated as absent, not as an empty repo_url.
      repo_url: "",
    });
    const arg = nthCall(vi.mocked(services.taskRepo.create).mock.calls, 0)[0];
    expect(arg.description).toBeUndefined();
    expect(arg.parent_task_id).toBeUndefined();
    expect(arg.repo_url).toBeUndefined();
  });
});

// ── Catch-all envelopes ──────────────────────────────────────────────────
//
// Every handler wraps its body in the same try/catch. These assert the
// envelope rather than the failure: a repo throw must come back as a tool
// error, never as a rejected promise the MCP layer has to field.

describe("handler catch-alls", () => {
  const BOOM = new Error("connection terminated unexpectedly");

  it.each([
    [
      "search_context",
      { query: "q" },
      () => buildServices({ memoryAgent: { searchArchival: vi.fn(async () => { throw BOOM; }) } }),
    ],
    [
      "update_progress",
      { task_id: "t", status: "done" },
      () => buildServices({ taskService: { updateProgress: vi.fn(async () => { throw BOOM; }) } }),
    ],
    [
      "find_up",
      {},
      () => buildServices({ agentRepo: { findParent: vi.fn(async () => { throw BOOM; }) } }),
    ],
    [
      "get_agent_profile",
      { agent_id: "a" },
      () => buildServices({ agentRepo: { findById: vi.fn(async () => { throw BOOM; }) } }),
    ],
    [
      "get_task",
      { task_id: "t" },
      () => buildServices({ taskRepo: { findById: vi.fn(async () => { throw BOOM; }) } }),
    ],
    [
      "create_work_product",
      { task_id: "t", type: "pull_request", title: "T" },
      () =>
        buildServices({
          taskService: { createWorkProduct: vi.fn(async () => { throw BOOM; }) },
        }),
    ],
    [
      "list_work_products",
      { task_id: "t" },
      () =>
        buildServices({ taskService: { listWorkProducts: vi.fn(async () => { throw BOOM; }) } }),
    ],
    [
      "get_work_product",
      { id: "wp_1" },
      () => buildServices({ taskService: { getWorkProduct: vi.fn(async () => { throw BOOM; }) } }),
    ],
    [
      "update_work_product",
      { id: "wp_1" },
      () =>
        buildServices({ taskService: { updateWorkProduct: vi.fn(async () => { throw BOOM; }) } }),
    ],
    [
      "find_subordinates",
      {},
      () => buildServices({ agentRepo: { findSubordinates: vi.fn(async () => { throw BOOM; }) } }),
    ],
    [
      "find_peers",
      {},
      () => buildServices({ agentRepo: { findPeers: vi.fn(async () => { throw BOOM; }) } }),
    ],
    [
      "check_work_status",
      { agent_id: "agent_t" },
      () => buildServices({ taskRepo: { listByAssignee: vi.fn(async () => { throw BOOM; }) } }),
    ],
  ])("%s returns a tool error instead of rejecting", async (name, input, make) => {
    const services = make();
    const tools = buildHierarchyTools(
      { agentId: "agent_t", hierarchyLevel: "team" },
      services,
    );
    const result = await callTool(tools, name, input);
    expect(result.isError).toBe(true);
    expect((result.content as { error: string }).error).toBe(
      "connection terminated unexpectedly",
    );
  });

  it("create_task envelopes a dispatch failure after the row is written", async () => {
    const services = buildServices({
      agentRepo: { findSubordinates: vi.fn(async () => [fakeAgent({ id: "sub_1" })]) },
      dispatchService: {
        dispatchTask: vi.fn(async () => {
          throw BOOM;
        }),
      },
    });
    const tools = buildHierarchyTools({ agentId: "agent_t", hierarchyLevel: "team" }, services);
    const result = await callTool(tools, "create_task", {
      intent: "do the thing",
      agent_id: "sub_1",
    });
    expect(result.isError).toBe(true);
    expect((result.content as { error: string }).error).toBe(
      "connection terminated unexpectedly",
    );
  });

  it("create_subordinate_agent logs a non-Error audit rejection", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const services = buildServices({
      agentRepo: {
        findById: vi.fn(async () => fakeAgent({ id: "agent_parent" })),
        create: vi.fn(async (input: Partial<Agent>) => fakeAgent(input)),
      },
      agentProvisionEventRepo: {
        // Rejecting with a bare string exercises the non-Error log branch.
        create: vi.fn(async () => {
          throw "audit string failure";
        }),
      },
    });
    const tools = buildHierarchyTools(
      { agentId: "agent_parent", hierarchyLevel: "team" },
      services,
    );
    const result = await callTool(tools, "create_subordinate_agent", {
      name: "N",
      tag_line: "t",
      persona: "p",
      domain: "d",
    });
    expect(result.isError).toBeFalsy();
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining("audit row failed"),
      "audit string failure",
    );
    consoleError.mockRestore();
  });
});
