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
import type { TaskService } from "@beevibe/core/services/task-service";
import type { EscalationService } from "@beevibe/core/services/escalation-service";
import type { DispatchService } from "@beevibe/core/services/dispatch-service";
import type { Pool } from "@beevibe/core/adapters/postgres";
import { InvalidTaskTransitionError } from "@beevibe/core/services/task-service";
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
    initiator_session_id: "sess_init",
    counterparty_session_id: "sess_cp",
    summary: "who owns the rollback?",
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
    // provisionAgent (create_subordinate_agent) inserts through this.
    create: vi.fn(async (input: Partial<Agent>) => fakeAgent(input)),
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
    // provisionAgent seeds the level's default blocks through this.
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

// ── revise_task ──────────────────────────────────────────────────────────

describe("revise_task", () => {
  const PARENT = "agent_parent";
  const CHILD = "agent_child";

  function teamTools(services: ReturnType<typeof buildServices>) {
    return buildHierarchyTools({ agentId: PARENT, hierarchyLevel: "team" }, services);
  }

  it.each([
    ["both missing", {}],
    ["no feedback", { task_id: "task_1" }],
    ["no task_id", { feedback: "try again" }],
    ["blank feedback", { task_id: "task_1", feedback: "" }],
  ])("rejects %s", async (_label, input) => {
    const services = buildServices();
    const res = await callTool(teamTools(services), "revise_task", input);
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("task_id and feedback required");
    expect(services.taskService.reviseTask).not.toHaveBeenCalled();
  });

  it("404s an unknown task", async () => {
    const services = buildServices();
    const res = await callTool(teamTools(services), "revise_task", {
      task_id: "task_gone",
      feedback: "go on",
    });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "task_not_found", task_id: "task_gone" });
  });

  it("rejects a task with no assignee", async () => {
    const services = buildServices({
      taskRepo: { findById: vi.fn(async () => fakeTask({ assignee_id: undefined })) },
    });
    const res = await callTool(teamTools(services), "revise_task", {
      task_id: "task_1",
      feedback: "go on",
    });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("task_unassigned");
  });

  it("rejects when the assignee row is missing", async () => {
    const services = buildServices({
      taskRepo: { findById: vi.fn(async () => fakeTask({ assignee_id: CHILD })) },
      agentRepo: { findById: vi.fn(async () => undefined) },
    });
    const res = await callTool(teamTools(services), "revise_task", {
      task_id: "task_1",
      feedback: "go on",
    });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("assignee_not_found");
  });

  it("refuses a caller who is not the assignee's direct parent", async () => {
    const services = buildServices({
      taskRepo: { findById: vi.fn(async () => fakeTask({ assignee_id: CHILD })) },
      agentRepo: {
        findById: vi.fn(async () => fakeAgent({ id: CHILD, parent_agent_id: "agent_someoneelse" })),
      },
    });
    const res = await callTool(teamTools(services), "revise_task", {
      task_id: "task_1",
      feedback: "go on",
    });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("not_parent");
    expect(services.taskService.reviseTask).not.toHaveBeenCalled();
  });

  it("revises a blocked task and reports both statuses", async () => {
    const services = buildServices({
      taskRepo: {
        findById: vi.fn(async () => fakeTask({ assignee_id: CHILD, status: "blocked" })),
      },
      agentRepo: { findById: vi.fn(async () => fakeAgent({ id: CHILD, parent_agent_id: PARENT })) },
    });
    const res = await callTool(teamTools(services), "revise_task", {
      task_id: "task_1",
      feedback: "use the staging creds",
    });
    expect(res.isError).toBeUndefined();
    expect(res.content).toMatchObject({
      revised: true,
      task_id: "task_1",
      status: "needs_revision",
      from_status: "blocked",
    });
    expect(services.taskService.reviseTask).toHaveBeenCalledWith(
      "task_1",
      "use the staging creds",
      { source: "parent_agent", reviserAgentId: PARENT },
    );
  });

  it("dispatches the revision session reusing the stamped next_dispatch_context", async () => {
    const reason = {
      kind: "revision" as const,
      feedback: "use the staging creds",
      source: "parent_agent" as const,
      from_status: "blocked" as const,
    };
    const services = buildServices({
      taskRepo: {
        findById: vi.fn(async () => fakeTask({ assignee_id: CHILD, status: "blocked" })),
      },
      agentRepo: { findById: vi.fn(async () => fakeAgent({ id: CHILD, parent_agent_id: PARENT })) },
      taskService: {
        reviseTask: vi.fn(async () =>
          fakeTask({
            assignee_id: CHILD,
            status: "needs_revision",
            next_dispatch_context: reason,
          }),
        ),
      },
    });
    await callTool(teamTools(services), "revise_task", {
      task_id: "task_1",
      feedback: "use the staging creds",
    });
    expect(services.dispatchService.dispatchTask).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: CHILD, reason, type: "task" }),
    );
    // The intent carries the feedback the subordinate needs to act on.
    const intent = vi.mocked(services.dispatchService.dispatchTask).mock.calls[0]?.[0]?.intent;
    expect(intent).toContain("use the staging creds");
  });

  it("skips dispatch when no revision context was stamped", async () => {
    const services = buildServices({
      taskRepo: {
        findById: vi.fn(async () => fakeTask({ assignee_id: CHILD, status: "blocked" })),
      },
      agentRepo: { findById: vi.fn(async () => fakeAgent({ id: CHILD, parent_agent_id: PARENT })) },
    });
    const res = await callTool(teamTools(services), "revise_task", {
      task_id: "task_1",
      feedback: "go on",
    });
    expect(res.content.revised).toBe(true);
    expect(services.dispatchService.dispatchTask).not.toHaveBeenCalled();
  });

  it("maps an illegal state transition to invalid_transition", async () => {
    const services = buildServices({
      taskRepo: {
        findById: vi.fn(async () => fakeTask({ assignee_id: CHILD, status: "done" })),
      },
      agentRepo: { findById: vi.fn(async () => fakeAgent({ id: CHILD, parent_agent_id: PARENT })) },
      taskService: {
        reviseTask: vi.fn(async () => {
          throw new InvalidTaskTransitionError("done -> needs_revision is not allowed");
        }),
      },
    });
    const res = await callTool(teamTools(services), "revise_task", {
      task_id: "task_1",
      feedback: "go on",
    });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({
      error: "invalid_transition",
      message: "done -> needs_revision is not allowed",
    });
  });

  it("surfaces an unexpected repo failure through the shared error mapper", async () => {
    const services = buildServices({
      taskRepo: {
        findById: vi.fn(async () => {
          throw new Error("pg down");
        }),
      },
    });
    const res = await callTool(teamTools(services), "revise_task", {
      task_id: "task_1",
      feedback: "go on",
    });
    expect(res.isError).toBe(true);
    // toolErrorFromThrown puts a plain Error's message in `error`.
    expect(res.content.error).toContain("pg down");
  });
});

// ── add_to_escalation ────────────────────────────────────────────────────

describe("add_to_escalation", () => {
  const CALLER = "agent_counterparty";

  function teamTools(services: ReturnType<typeof buildServices>) {
    return buildHierarchyTools({ agentId: CALLER, hierarchyLevel: "team" }, services);
  }

  it("requires an escalation_id", async () => {
    const services = buildServices();
    const res = await callTool(teamTools(services), "add_to_escalation", {});
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("escalation_id required");
    expect(services.escalationService.addContribution).not.toHaveBeenCalled();
  });

  it("adds the caller's proposals and open questions", async () => {
    const services = buildServices();
    const proposals = [{ title: "Ship it", description: "behind a flag", tradeoffs: "risk" }];
    const res = await callTool(teamTools(services), "add_to_escalation", {
      escalation_id: "esc_1",
      proposals,
      open_questions: ["who owns rollback?"],
    });
    expect(res.isError).toBeUndefined();
    expect(services.escalationService.addContribution).toHaveBeenCalledWith({
      escalationId: "esc_1",
      callerAgentId: CALLER,
      proposals,
      openQuestions: ["who owns rollback?"],
    });
    expect(res.content).toMatchObject({ escalation_id: "esc_1", status: "pending" });
  });

  it("drops non-array proposals / questions rather than forwarding junk", async () => {
    const services = buildServices();
    await callTool(teamTools(services), "add_to_escalation", {
      escalation_id: "esc_1",
      proposals: "just ship it",
      open_questions: "who knows",
    });
    expect(services.escalationService.addContribution).toHaveBeenCalledWith(
      expect.objectContaining({ proposals: undefined, openQuestions: undefined }),
    );
  });

  it("filters non-string open questions", async () => {
    const services = buildServices();
    await callTool(teamTools(services), "add_to_escalation", {
      escalation_id: "esc_1",
      open_questions: ["real", 7, null, "also real"],
    });
    expect(
      vi.mocked(services.escalationService.addContribution).mock.calls[0]?.[0]?.openQuestions,
    ).toEqual(["real", "also real"]);
  });

  it("notifies listeners that the escalation changed", async () => {
    const services = buildServices();
    await callTool(teamTools(services), "add_to_escalation", { escalation_id: "esc_1" });
    expect(services.pool.query).toHaveBeenCalledWith(expect.stringContaining("pg_notify"), [
      "esc_1",
    ]);
  });

  it("reports both_sides_submitted only once each side has submitted", async () => {
    const onlyOne = buildServices({
      escalationService: {
        addContribution: vi.fn(async () =>
          fakeEscalation({ initiator_submitted_at: new Date("2026-04-01") }),
        ),
      },
    });
    expect(
      (await callTool(teamTools(onlyOne), "add_to_escalation", { escalation_id: "esc_1" })).content
        .both_sides_submitted,
    ).toBe(false);

    const both = buildServices({
      escalationService: {
        addContribution: vi.fn(async () =>
          fakeEscalation({
            status: "resolved",
            initiator_submitted_at: new Date("2026-04-01"),
            counterparty_submitted_at: new Date("2026-04-02"),
          }),
        ),
      },
    });
    const res = await callTool(teamTools(both), "add_to_escalation", { escalation_id: "esc_1" });
    expect(res.content).toMatchObject({
      both_sides_submitted: true,
      status: "resolved",
    });
  });

  it("surfaces a service rejection through the shared error mapper", async () => {
    const services = buildServices({
      escalationService: {
        addContribution: vi.fn(async () => {
          throw new Error("not a party to this escalation");
        }),
      },
    });
    const res = await callTool(teamTools(services), "add_to_escalation", {
      escalation_id: "esc_1",
    });
    expect(res.isError).toBe(true);
    expect(res.content.error).toContain("not a party");
  });
});

// ── create_subordinate_agent ─────────────────────────────────────────────

describe("create_subordinate_agent", () => {
  const PARENT = "agent_parent";

  function tools(
    services: ReturnType<typeof buildServices>,
    level: HierarchyLevel = "team",
  ) {
    return buildHierarchyTools({ agentId: PARENT, hierarchyLevel: level }, services);
  }

  const GOOD = {
    name: "Backend specialist",
    tag_line: "Owns the API surface",
    persona: "Pragmatic backend engineer",
    domain: "Express + Postgres",
  };

  function parentServices(overrides: Parameters<typeof buildServices>[0] = {}) {
    return buildServices({
      agentRepo: {
        findById: vi.fn(async () =>
          fakeAgent({ id: PARENT, owner_id: "person_1", runtime_config: { type: "claude" } }),
        ),
        create: vi.fn(async (input: Partial<Agent>) => fakeAgent(input)),
        ...overrides.agentRepo,
      },
      ...overrides,
    });
  }

  it("is withheld from IC callers and granted to team and org", () => {
    // `buildHierarchyTools` gates the tool by tier, and ctx carries the
    // same level the set was built for — so the handler's own
    // `ic_cannot_spawn` guard is a second line of defence that the
    // public builder can't reach. The tier gating is the behaviour that
    // actually protects this, so that's what's asserted.
    const services = parentServices();
    const has = (level: HierarchyLevel) =>
      buildHierarchyTools({ agentId: PARENT, hierarchyLevel: level }, services).some(
        (t) => t.name === "create_subordinate_agent",
      );
    expect(has("ic")).toBe(false);
    expect(has("team")).toBe(true);
    expect(has("org")).toBe(true);
  });

  it.each([
    ["name", { ...GOOD, name: "" }],
    ["tag_line", { ...GOOD, tag_line: "  " }],
    ["persona", { ...GOOD, persona: "" }],
    ["domain", { ...GOOD, domain: "" }],
  ])("rejects a missing %s", async (_field, input) => {
    const services = parentServices();
    const res = await callTool(tools(services), "create_subordinate_agent", input);
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("missing_required_fields");
    expect(services.agentRepo.create).not.toHaveBeenCalled();
  });

  it("rejects a tag_line over 100 chars and reports the actual length", async () => {
    const services = parentServices();
    const res = await callTool(tools(services), "create_subordinate_agent", {
      ...GOOD,
      tag_line: "x".repeat(101),
    });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "tag_line_too_long", actual: 101 });
  });

  it.each([
    ["over 80 chars", "x".repeat(81)],
    ["with a control character", "Backend\u0000specialist"],
    ["with a newline", "Backend\nspecialist"],
  ])("rejects a name %s", async (_label, name) => {
    const services = parentServices();
    const res = await callTool(tools(services), "create_subordinate_agent", { ...GOOD, name });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("invalid_name");
    expect(services.agentRepo.create).not.toHaveBeenCalled();
  });

  it("errors when the parent row is gone", async () => {
    const services = buildServices({ agentRepo: { findById: vi.fn(async () => undefined) } });
    const res = await callTool(tools(services), "create_subordinate_agent", GOOD);
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "parent_not_found", agent_id: PARENT });
  });

  it("enforces the per-parent daily spawn cap", async () => {
    const services = parentServices({
      agentProvisionEventRepo: { countByParentSince: vi.fn(async () => 8) },
    });
    const res = await callTool(tools(services), "create_subordinate_agent", GOOD);
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({
      error: "subordinate_daily_cap",
      cap: 8,
      count: 8,
    });
    expect(services.agentRepo.create).not.toHaveBeenCalled();
    // The cap window is 24h.
    expect(services.agentProvisionEventRepo.countByParentSince).toHaveBeenCalledWith(
      PARENT,
      86_400,
    );
  });

  it("allows a spawn just under the cap", async () => {
    const services = parentServices({
      agentProvisionEventRepo: { countByParentSince: vi.fn(async () => 7) },
    });
    const res = await callTool(tools(services), "create_subordinate_agent", GOOD);
    expect(res.isError).toBeUndefined();
    expect(services.agentRepo.create).toHaveBeenCalledTimes(1);
  });

  it("creates an IC under the caller, inheriting owner and runtime", async () => {
    const services = parentServices();
    const res = await callTool(tools(services), "create_subordinate_agent", GOOD);
    expect(res.isError).toBeUndefined();
    expect(services.agentRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Backend specialist",
        owner_id: "person_1",
        parent_agent_id: PARENT,
        hierarchy_level: "ic",
        runtime_config: expect.objectContaining({
          type: "claude",
          system_prompt_addition: "You are Backend specialist.",
        }),
      }),
    );
    expect(res.content.created).toMatchObject({
      name: "Backend specialist",
      hierarchy_level: "ic",
      parent_agent_id: PARENT,
    });
  });

  it("pins the child to the parent's daemon when one is bound", async () => {
    const services = buildServices({
      agentRepo: {
        findById: vi.fn(async () =>
          fakeAgent({ id: PARENT, owner_id: "person_1", preferred_runtime_id: "rt_parent" }),
        ),
        create: vi.fn(async (input: Partial<Agent>) => fakeAgent(input)),
      },
    });
    await callTool(tools(services), "create_subordinate_agent", GOOD);
    expect(services.agentRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({ preferred_runtime_id: "rt_parent" }),
    );
  });

  it("omits preferred_runtime_id when the parent has none", async () => {
    const services = parentServices();
    await callTool(tools(services), "create_subordinate_agent", GOOD);
    expect(vi.mocked(services.agentRepo.create).mock.calls[0]?.[0]).not.toHaveProperty(
      "preferred_runtime_id",
    );
  });

  it("seeds the three required core-memory blocks", async () => {
    const services = parentServices();
    const res = await callTool(tools(services), "create_subordinate_agent", GOOD);
    const childId = (res.content.created as { id: string }).id;
    const seeded = vi
      .mocked(services.coreMemoryRepo.updateContent)
      .mock.calls.map(([, label, content]) => [label, content]);
    expect(seeded).toEqual([
      ["tag_line", "Owns the API surface"],
      ["persona", "Pragmatic backend engineer"],
      ["domain", "Express + Postgres"],
    ]);
    expect(
      vi.mocked(services.coreMemoryRepo.updateContent).mock.calls.every(([id]) => id === childId),
    ).toBe(true);
  });

  it("seeds the optional blocks only when the parent supplied them", async () => {
    const services = parentServices();
    await callTool(tools(services), "create_subordinate_agent", {
      ...GOOD,
      active_context: "  migrating to v2  ",
      constraints: "no breaking changes",
    });
    const seeded = Object.fromEntries(
      vi.mocked(services.coreMemoryRepo.updateContent).mock.calls.map(([, l, c]) => [l, c]),
    );
    expect(seeded.active_context).toBe("migrating to v2");
    expect(seeded.constraints).toBe("no breaking changes");
  });

  it("leaves a blank optional block unwritten", async () => {
    const services = parentServices();
    await callTool(tools(services), "create_subordinate_agent", {
      ...GOOD,
      active_context: "   ",
      constraints: "",
    });
    const labels = vi
      .mocked(services.coreMemoryRepo.updateContent)
      .mock.calls.map(([, label]) => label);
    expect(labels).not.toContain("active_context");
    expect(labels).not.toContain("constraints");
  });

  it("writes the provisioning audit row", async () => {
    const services = parentServices();
    const res = await callTool(tools(services), "create_subordinate_agent", GOOD);
    expect(services.agentProvisionEventRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        parent_agent_id: PARENT,
        child_agent_id: (res.content.created as { id: string }).id,
        owner_person_id: "person_1",
        child_name: "Backend specialist",
        persona: "Pragmatic backend engineer",
        domain: "Express + Postgres",
      }),
    );
  });

  it("still returns the new agent when the audit row fails to write", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const services = parentServices({
      agentProvisionEventRepo: {
        create: vi.fn(async () => {
          throw new Error("audit table missing");
        }),
      },
    });
    const res = await callTool(tools(services), "create_subordinate_agent", GOOD);
    expect(res.isError).toBeUndefined();
    expect(res.content.created).toMatchObject({ hierarchy_level: "ic" });
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it("trims whitespace off every supplied field", async () => {
    const services = parentServices();
    await callTool(tools(services), "create_subordinate_agent", {
      name: "  Backend specialist  ",
      tag_line: "  Owns the API surface  ",
      persona: "  Pragmatic backend engineer  ",
      domain: "  Express + Postgres  ",
    });
    expect(services.agentRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Backend specialist" }),
    );
  });

  it("surfaces a provisioning failure through the shared error mapper", async () => {
    const services = parentServices({
      agentRepo: {
        findById: vi.fn(async () => fakeAgent({ id: PARENT, owner_id: "person_1" })),
        create: vi.fn(async () => {
          throw new Error("duplicate agent name");
        }),
      },
    });
    const res = await callTool(tools(services), "create_subordinate_agent", GOOD);
    expect(res.isError).toBe(true);
    expect(res.content.error).toContain("duplicate agent name");
  });
});
