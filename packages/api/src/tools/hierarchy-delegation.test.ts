/**
 * Hierarchy delegation tools — the three handlers `hierarchy.test.ts`
 * does not reach, plus the shared error envelope.
 *
 * `hierarchy.test.ts` covers tier gating and the read/work-product
 * surface. The handlers below were the module's three largest uncovered
 * bodies:
 *
 *   - `revise_task`              — the post-blocker unblock path, whose
 *                                  authz (caller must be the assignee's
 *                                  direct parent) and conditional
 *                                  re-dispatch were untested.
 *   - `add_to_escalation`        — the counterparty's half of an
 *                                  escalation, including the pg_notify
 *                                  refresh and the both-sides flag.
 *   - `create_subordinate_agent` — provisioning: validation, the
 *                                  per-parent daily cap, runtime
 *                                  inheritance, core-memory seeding and
 *                                  the deliberately non-fatal audit row.
 *
 * Plus a sweep asserting every handler converts a thrown service error
 * into the `isError` envelope rather than rejecting.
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
  WorkProductRepository,
} from "@beevibe/core";
import type { MemoryAgent } from "@beevibe/core/services/memory";
import type { TaskService } from "@beevibe/core/services/task-service";
import { InvalidTaskTransitionError } from "@beevibe/core/services/task-service";
import type { EscalationService } from "@beevibe/core/services/escalation-service";
import type { DispatchService } from "@beevibe/core/services/dispatch-service";
import type { Pool } from "@beevibe/core/adapters/postgres";
import { buildHierarchyTools } from "./hierarchy.js";
import type { AgentTool, AgentToolResult } from "./types.js";

const CALLER = "agent_parent";
const CHILD = "agent_child";

// ── Fakes ────────────────────────────────────────────────────────────────

function fakeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: CALLER,
    name: "Parent",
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
    status: "blocked",
    priority: "medium",
    creator_id: CALLER,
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
    agent_id: CALLER,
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
    initiator_session_id: "sess_initiatorin",
    counterparty_session_id: "sess_counterpart",
    summary: "Who owns the migration?",
    initiator_open_questions: [],
    counterparty_open_questions: [],
    escalated_by_role: "initiator",
    status: "pending",
    created_at: new Date("2026-04-01"),
    updated_at: new Date("2026-04-01"),
    ...overrides,
  };
}

interface Overrides {
  agentRepo?: Partial<AgentRepository>;
  taskRepo?: Partial<TaskRepository>;
  workProductRepo?: Partial<WorkProductRepository>;
  taskService?: Partial<TaskService>;
  memoryAgent?: Partial<MemoryAgent>;
  escalationService?: Partial<EscalationService>;
  dispatchService?: Partial<DispatchService>;
  pool?: Partial<Pool>;
  coreMemoryRepo?: Partial<CoreMemoryBlockRepository>;
  agentProvisionEventRepo?: Partial<AgentProvisionEventRepository>;
}

function buildServices(o: Overrides = {}) {
  const agentRepo = {
    findById: vi.fn(async () => undefined),
    findParent: vi.fn(async () => undefined),
    findSubordinates: vi.fn(async () => []),
    findPeers: vi.fn(async () => []),
    create: vi.fn(async (input: { id: string; name: string }) => fakeAgent(input as Partial<Agent>)),
    ...o.agentRepo,
  } as unknown as AgentRepository;

  const taskRepo = {
    findById: vi.fn(async () => undefined),
    listByAssignee: vi.fn(async () => []),
    create: vi.fn(async (input: Partial<Task>) => fakeTask(input)),
    ...o.taskRepo,
  } as unknown as TaskRepository;

  const workProductRepo = {
    findById: vi.fn(async () => undefined),
    listByTask: vi.fn(async () => []),
    ...o.workProductRepo,
  } as unknown as WorkProductRepository;

  const taskService = {
    updateProgress: vi.fn(async () => fakeTask({ status: "done" })),
    reviseTask: vi.fn(async () => fakeTask({ status: "needs_revision" })),
    createWorkProduct: vi.fn(async (input: Partial<WorkProduct>) => fakeWp(input)),
    listWorkProducts: vi.fn(async () => []),
    getWorkProduct: vi.fn(async () => undefined),
    updateWorkProduct: vi.fn(async (id: string) => fakeWp({ id })),
    ...o.taskService,
  } as unknown as TaskService;

  const memoryAgent = {
    searchArchival: vi.fn(async () => ({ results: [], query: "", total: 0 })),
    prepareBriefing: vi.fn(async () => ({
      systemPromptAppend: "",
      userMessagePrefix: "",
      snapshot: { block_count: 0, fact_count: 0, token_count: 0, blocks: [], facts: [] },
    })),
    onTaskComplete: vi.fn(async () => {}),
    ...o.memoryAgent,
  } as unknown as MemoryAgent;

  const escalationService = {
    create: vi.fn(),
    addContribution: vi.fn(async () => fakeEscalation()),
    resolve: vi.fn(),
    ...o.escalationService,
  } as unknown as EscalationService;

  const dispatchService = {
    dispatchTask: vi.fn(async (input: { agentId: string }) => ({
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
    ...o.dispatchService,
  } as unknown as DispatchService;

  const pool = {
    query: vi.fn(async () => ({ rows: [] })),
    ...o.pool,
  } as unknown as Pool;

  const coreMemoryRepo = {
    findByAgent: vi.fn(async () => []),
    initDefaults: vi.fn(async () => []),
    updateContent: vi.fn(async () => undefined),
    ...o.coreMemoryRepo,
  } as unknown as CoreMemoryBlockRepository;

  const agentProvisionEventRepo = {
    create: vi.fn(async () => ({})),
    countByParentSince: vi.fn(async () => 0),
    listByParent: vi.fn(async () => []),
    ...o.agentProvisionEventRepo,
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

type Services = ReturnType<typeof buildServices>;

function toolsFor(
  services: Services,
  level: HierarchyLevel = "team",
  sessionId?: string,
): AgentTool[] {
  return buildHierarchyTools(
    { agentId: CALLER, hierarchyLevel: level, ...(sessionId ? { sessionId } : {}) },
    services,
  );
}

function callTool(
  tools: AgentTool[],
  name: string,
  input: Record<string, unknown> = {},
): Promise<AgentToolResult> {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`tool ${name} missing from set`);
  return t.handler(input);
}

/** Shorthand: build services + the team tool set in one step. */
function setup(o: Overrides = {}, level: HierarchyLevel = "team", sessionId?: string) {
  const services = buildServices(o);
  return { services, tools: toolsFor(services, level, sessionId) };
}

// ── revise_task ──────────────────────────────────────────────────────────

describe("revise_task", () => {
  /** A child assigned to CALLER with a blocked task — the happy baseline. */
  function revisableSetup(o: Overrides = {}) {
    return setup({
      taskRepo: {
        findById: vi.fn(async () => fakeTask({ assignee_id: CHILD, status: "blocked" })),
      },
      agentRepo: {
        findById: vi.fn(async () =>
          fakeAgent({ id: CHILD, hierarchy_level: "ic", parent_agent_id: CALLER }),
        ),
      },
      ...o,
    });
  }

  it("rejects a missing task_id", async () => {
    const { tools } = setup();
    const res = await callTool(tools, "revise_task", { feedback: "try again" });
    expect(res.isError).toBe(true);
    expect(res.content).toEqual({ error: "task_id and feedback required" });
  });

  it("rejects missing feedback", async () => {
    const { tools } = setup();
    const res = await callTool(tools, "revise_task", { task_id: "task_1" });
    expect(res.isError).toBe(true);
    expect(res.content).toEqual({ error: "task_id and feedback required" });
  });

  it("404s on an unknown task", async () => {
    const { tools } = setup();
    const res = await callTool(tools, "revise_task", { task_id: "task_x", feedback: "go" });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "task_not_found", task_id: "task_x" });
  });

  it("rejects a task with no assignee", async () => {
    const { tools } = setup({
      taskRepo: { findById: vi.fn(async () => fakeTask({ assignee_id: undefined })) },
    });
    const res = await callTool(tools, "revise_task", { task_id: "task_1", feedback: "go" });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "task_unassigned" });
  });

  it("rejects when the assignee row is gone", async () => {
    const { tools } = setup({
      taskRepo: { findById: vi.fn(async () => fakeTask({ assignee_id: CHILD })) },
      agentRepo: { findById: vi.fn(async () => undefined) },
    });
    const res = await callTool(tools, "revise_task", { task_id: "task_1", feedback: "go" });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "assignee_not_found" });
  });

  it("rejects a caller who is not the assignee's direct parent", async () => {
    const { tools, services } = setup({
      taskRepo: { findById: vi.fn(async () => fakeTask({ assignee_id: CHILD })) },
      agentRepo: {
        findById: vi.fn(async () =>
          fakeAgent({ id: CHILD, parent_agent_id: "agent_someone_else" }),
        ),
      },
    });

    const res = await callTool(tools, "revise_task", { task_id: "task_1", feedback: "go" });

    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "not_parent" });
    expect((res.content as { message: string }).message).toContain(CALLER);
    expect(services.taskService.reviseTask).not.toHaveBeenCalled();
  });

  it("revises and re-dispatches when the service stamps a revision context", async () => {
    const revised = fakeTask({
      assignee_id: CHILD,
      status: "needs_revision",
      next_dispatch_context: {
        kind: "revision",
        feedback: "try the other API",
        from_status: "blocked",
      },
    } as Partial<Task>);
    const { tools, services } = revisableSetup({
      taskService: { reviseTask: vi.fn(async () => revised) },
    });

    const res = await callTool(tools, "revise_task", {
      task_id: "task_1",
      feedback: "try the other API",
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
      "try the other API",
      { source: "parent_agent", reviserAgentId: CALLER },
    );
    // Re-dispatch targets the subordinate, reusing the stamped context
    // verbatim as the resume reason.
    expect(services.dispatchService.dispatchTask).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: CHILD,
        type: "task",
        reason: revised.next_dispatch_context,
      }),
    );
  });

  it("skips the dispatch when no revision context was stamped", async () => {
    const { tools, services } = revisableSetup({
      taskService: {
        reviseTask: vi.fn(async () =>
          fakeTask({ assignee_id: CHILD, status: "needs_revision" }),
        ),
      },
    });

    const res = await callTool(tools, "revise_task", { task_id: "task_1", feedback: "go" });

    expect(res.content).toMatchObject({ revised: true });
    expect(services.dispatchService.dispatchTask).not.toHaveBeenCalled();
  });

  it("skips the dispatch when the stamped context is a post-escalation one", async () => {
    const { tools, services } = revisableSetup({
      taskService: {
        reviseTask: vi.fn(async () =>
          fakeTask({
            assignee_id: CHILD,
            next_dispatch_context: {
              kind: "post_escalation",
              role: "initiator",
              resolution: {
                title: "Ship behind a flag",
                description: "Land it dark, enable next week",
                source: "human",
              },
            },
          }),
        ),
      },
    });

    await callTool(tools, "revise_task", { task_id: "task_1", feedback: "go" });
    expect(services.dispatchService.dispatchTask).not.toHaveBeenCalled();
  });

  it("maps an illegal status transition to invalid_transition", async () => {
    const { tools } = revisableSetup({
      taskService: {
        reviseTask: vi.fn(async () => {
          throw new InvalidTaskTransitionError("Cannot revise task in status 'done'");
        }),
      },
    });

    const res = await callTool(tools, "revise_task", { task_id: "task_1", feedback: "go" });

    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "invalid_transition" });
    expect((res.content as { message: string }).message).toContain("done");
  });

  it("wraps any other service throw in the generic error envelope", async () => {
    const { tools } = revisableSetup({
      taskService: {
        reviseTask: vi.fn(async () => {
          throw new Error("db unavailable");
        }),
      },
    });

    const res = await callTool(tools, "revise_task", { task_id: "task_1", feedback: "go" });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "db unavailable" });
  });
});

// ── add_to_escalation ────────────────────────────────────────────────────

describe("add_to_escalation", () => {
  it("rejects a missing escalation_id", async () => {
    const { tools, services } = setup();
    const res = await callTool(tools, "add_to_escalation", {});
    expect(res.isError).toBe(true);
    expect(res.content).toEqual({ error: "escalation_id required" });
    expect(services.escalationService.addContribution).not.toHaveBeenCalled();
  });

  it("forwards proposals and open questions under the caller's id", async () => {
    const { tools, services } = setup();

    const res = await callTool(tools, "add_to_escalation", {
      escalation_id: "esc_1",
      proposals: [{ title: "Plan A", description: "do A", tradeoffs: "slower" }],
      open_questions: ["who owns the migration?"],
    });

    expect(res.isError).toBeUndefined();
    expect(services.escalationService.addContribution).toHaveBeenCalledWith({
      escalationId: "esc_1",
      callerAgentId: CALLER,
      proposals: [{ title: "Plan A", description: "do A", tradeoffs: "slower" }],
      openQuestions: ["who owns the migration?"],
    });
  });

  it("emits a pg_notify refresh for the escalation", async () => {
    const { tools, services } = setup();

    await callTool(tools, "add_to_escalation", { escalation_id: "esc_1" });

    expect(services.pool.query).toHaveBeenCalledWith(
      expect.stringContaining("pg_notify('escalation_updated', $1)"),
      ["esc_1"],
    );
  });

  it("drops non-string entries from open_questions", async () => {
    const { tools, services } = setup();

    await callTool(tools, "add_to_escalation", {
      escalation_id: "esc_1",
      open_questions: ["keep", 42, null, "also keep"],
    });

    expect(services.escalationService.addContribution).toHaveBeenCalledWith(
      expect.objectContaining({ openQuestions: ["keep", "also keep"] }),
    );
  });

  it("treats non-array proposals and questions as absent", async () => {
    const { tools, services } = setup();

    await callTool(tools, "add_to_escalation", {
      escalation_id: "esc_1",
      proposals: "not an array",
      open_questions: { nope: true },
    });

    expect(services.escalationService.addContribution).toHaveBeenCalledWith(
      expect.objectContaining({ proposals: undefined, openQuestions: undefined }),
    );
  });

  it("reports both_sides_submitted once each side has a timestamp", async () => {
    const { tools } = setup({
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

    const res = await callTool(tools, "add_to_escalation", { escalation_id: "esc_1" });

    expect(res.content).toEqual({
      escalation_id: "esc_1",
      status: "resolved",
      both_sides_submitted: true,
    });
  });

  it("reports both_sides_submitted false while one slot is empty", async () => {
    const { tools } = setup({
      escalationService: {
        addContribution: vi.fn(async () =>
          fakeEscalation({ initiator_submitted_at: new Date("2026-04-01") }),
        ),
      },
    });

    const res = await callTool(tools, "add_to_escalation", { escalation_id: "esc_1" });
    expect(res.content).toMatchObject({ both_sides_submitted: false });
  });

  it("wraps a service rejection (e.g. double submit) in the error envelope", async () => {
    const { tools } = setup({
      escalationService: {
        addContribution: vi.fn(async () => {
          throw new Error("agent already submitted");
        }),
      },
    });

    const res = await callTool(tools, "add_to_escalation", { escalation_id: "esc_1" });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "agent already submitted" });
  });
});

// ── create_subordinate_agent ─────────────────────────────────────────────

describe("create_subordinate_agent", () => {
  const VALID = {
    name: "Backend specialist",
    tag_line: "Owns the API surface",
    persona: "Pragmatic backend engineer",
    domain: "Express + Postgres",
  };

  /** Caller resolves to a real parent row — the happy baseline. */
  function spawnSetup(o: Overrides = {}) {
    return setup({
      agentRepo: {
        findById: vi.fn(async () => fakeAgent()),
        create: vi.fn(async (input: Partial<Agent>) => fakeAgent(input)),
      },
      ...o,
    });
  }

  it("is absent from the IC tool set — an IC cannot reach it at all", () => {
    const { services } = setup();
    const icTools = buildHierarchyTools({ agentId: CALLER, hierarchyLevel: "ic" }, services);
    expect(icTools.some((t) => t.name === "create_subordinate_agent")).toBe(false);
    // The handler repeats the check (`ic_cannot_spawn`) as defence in
    // depth; tier gating means that branch is unreachable through
    // buildHierarchyTools, so there is nothing to exercise here beyond
    // the omission itself.
    for (const level of ["team", "org"] as const) {
      const tools = buildHierarchyTools({ agentId: CALLER, hierarchyLevel: level }, services);
      expect(tools.some((t) => t.name === "create_subordinate_agent")).toBe(true);
    }
  });

  it("rejects when any required field is blank", async () => {
    const { tools, services } = spawnSetup();
    for (const missing of ["name", "tag_line", "persona", "domain"] as const) {
      const input = { ...VALID, [missing]: "   " };
      const res = await callTool(tools, "create_subordinate_agent", input);
      expect(res.isError).toBe(true);
      expect(res.content).toMatchObject({ error: "missing_required_fields" });
    }
    expect(services.agentRepo.create).not.toHaveBeenCalled();
  });

  it("rejects a tag_line over 100 chars and reports the actual length", async () => {
    const { tools } = spawnSetup();
    const res = await callTool(tools, "create_subordinate_agent", {
      ...VALID,
      tag_line: "x".repeat(101),
    });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "tag_line_too_long", actual: 101 });
  });

  it("accepts a tag_line of exactly 100 chars", async () => {
    const { tools } = spawnSetup();
    const res = await callTool(tools, "create_subordinate_agent", {
      ...VALID,
      tag_line: "x".repeat(100),
    });
    expect(res.isError).toBeUndefined();
  });

  it("rejects a name over 80 chars", async () => {
    const { tools } = spawnSetup();
    const res = await callTool(tools, "create_subordinate_agent", {
      ...VALID,
      name: "n".repeat(81),
    });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "invalid_name" });
  });

  it("rejects a name containing control characters", async () => {
    const { tools } = spawnSetup();
    const res = await callTool(tools, "create_subordinate_agent", {
      ...VALID,
      name: "Back\u0000end",
    });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "invalid_name" });
  });

  it("404s when the calling parent row cannot be resolved", async () => {
    const { tools } = setup({ agentRepo: { findById: vi.fn(async () => undefined) } });
    const res = await callTool(tools, "create_subordinate_agent", VALID);
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "parent_not_found", agent_id: CALLER });
  });

  it("enforces the per-parent 24h spawn cap", async () => {
    const { tools, services } = spawnSetup({
      agentProvisionEventRepo: { countByParentSince: vi.fn(async () => 8) },
    });

    const res = await callTool(tools, "create_subordinate_agent", VALID);

    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({
      error: "subordinate_daily_cap",
      cap: 8,
      count: 8,
    });
    expect(services.agentProvisionEventRepo.countByParentSince).toHaveBeenCalledWith(
      CALLER,
      86_400,
    );
    expect(services.agentRepo.create).not.toHaveBeenCalled();
  });

  it("allows a spawn one under the cap", async () => {
    const { tools } = spawnSetup({
      agentProvisionEventRepo: { countByParentSince: vi.fn(async () => 7) },
    });
    const res = await callTool(tools, "create_subordinate_agent", VALID);
    expect(res.isError).toBeUndefined();
  });

  it("provisions an IC under the caller, inheriting owner and runtime", async () => {
    const create = vi.fn(async (input: Partial<Agent>) => fakeAgent(input));
    const { tools, services } = spawnSetup({
      agentRepo: {
        findById: vi.fn(async () =>
          fakeAgent({ runtime_config: { type: "claude", model: "opus" } } as Partial<Agent>),
        ),
        create,
      },
    });

    const res = await callTool(tools, "create_subordinate_agent", VALID);

    expect(res.isError).toBeUndefined();
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Backend specialist",
        owner_id: "person_1",
        parent_agent_id: CALLER,
        hierarchy_level: "ic",
        runtime_config: expect.objectContaining({
          type: "claude",
          model: "opus",
          system_prompt_addition: "You are Backend specialist.",
        }),
      }),
    );
    expect(services.coreMemoryRepo.initDefaults).toHaveBeenCalledWith(
      expect.any(String),
      "ic",
    );
    expect(res.content).toMatchObject({
      created: { name: "Backend specialist", hierarchy_level: "ic", parent_agent_id: CALLER },
    });
  });

  it("trims whitespace off every supplied field", async () => {
    const create = vi.fn(async (input: Partial<Agent>) => fakeAgent(input));
    const { tools, services } = spawnSetup({
      agentRepo: { findById: vi.fn(async () => fakeAgent()), create },
    });

    await callTool(tools, "create_subordinate_agent", {
      name: "  Backend specialist  ",
      tag_line: "  Owns the API  ",
      persona: "  Pragmatic  ",
      domain: "  Express  ",
    });

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Backend specialist" }),
    );
    expect(services.coreMemoryRepo.updateContent).toHaveBeenCalledWith(
      expect.any(String),
      "tag_line",
      "Owns the API",
    );
  });

  it("seeds the three mandatory identity blocks", async () => {
    const { tools, services } = spawnSetup();

    await callTool(tools, "create_subordinate_agent", VALID);

    const seeded = vi
      .mocked(services.coreMemoryRepo.updateContent)
      .mock.calls.map(([, block, content]) => [block, content]);
    expect(seeded).toEqual([
      ["tag_line", "Owns the API surface"],
      ["persona", "Pragmatic backend engineer"],
      ["domain", "Express + Postgres"],
    ]);
  });

  it("seeds the optional blocks only when content was supplied", async () => {
    const { tools, services } = spawnSetup();

    await callTool(tools, "create_subordinate_agent", {
      ...VALID,
      active_context: "Migrating auth",
      constraints: "No breaking changes",
    });

    const blocks = vi
      .mocked(services.coreMemoryRepo.updateContent)
      .mock.calls.map(([, block]) => block);
    expect(blocks).toEqual([
      "tag_line",
      "persona",
      "domain",
      "active_context",
      "constraints",
    ]);
  });

  it("skips a blank optional block rather than writing an empty string", async () => {
    const { tools, services } = spawnSetup();

    await callTool(tools, "create_subordinate_agent", {
      ...VALID,
      active_context: "   ",
      constraints: "",
    });

    const blocks = vi
      .mocked(services.coreMemoryRepo.updateContent)
      .mock.calls.map(([, block]) => block);
    expect(blocks).toEqual(["tag_line", "persona", "domain"]);
  });

  it("pins the child to the parent's daemon when the parent has one", async () => {
    const create = vi.fn(async (input: Partial<Agent>) => fakeAgent(input));
    const { tools } = spawnSetup({
      agentRepo: {
        findById: vi.fn(async () => fakeAgent({ preferred_runtime_id: "rt_parent" })),
        create,
      },
    });

    await callTool(tools, "create_subordinate_agent", VALID);

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ preferred_runtime_id: "rt_parent" }),
    );
  });

  it("omits preferred_runtime_id when the parent has none", async () => {
    const create = vi.fn(async (input: Partial<Agent>) => fakeAgent(input));
    const { tools } = spawnSetup({
      agentRepo: { findById: vi.fn(async () => fakeAgent()), create },
    });

    await callTool(tools, "create_subordinate_agent", VALID);

    expect(create).toHaveBeenCalledWith(
      expect.not.objectContaining({ preferred_runtime_id: expect.anything() }),
    );
  });

  it("writes the provisioning audit row with the persona and domain", async () => {
    const { tools, services } = spawnSetup();

    await callTool(tools, "create_subordinate_agent", VALID);

    expect(services.agentProvisionEventRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        parent_agent_id: CALLER,
        owner_person_id: "person_1",
        child_name: "Backend specialist",
        persona: "Pragmatic backend engineer",
        domain: "Express + Postgres",
      }),
    );
  });

  it("still reports success when the audit row fails to write", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { tools } = spawnSetup({
      agentProvisionEventRepo: {
        countByParentSince: vi.fn(async () => 0),
        create: vi.fn(async () => {
          throw new Error("audit table missing");
        }),
      },
    });

    const res = await callTool(tools, "create_subordinate_agent", VALID);

    // The agent + its memory are the user-visible artifacts; the audit
    // row is best-effort and only logged.
    expect(res.isError).toBeUndefined();
    expect(res.content).toMatchObject({ created: { name: "Backend specialist" } });
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it("wraps a provisioning failure in the error envelope", async () => {
    const { tools } = setup({
      agentRepo: {
        findById: vi.fn(async () => fakeAgent()),
        create: vi.fn(async () => {
          throw new Error("insert failed");
        }),
      },
    });

    const res = await callTool(tools, "create_subordinate_agent", VALID);
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "insert failed" });
  });

  it("wraps a core-memory seeding failure in the error envelope", async () => {
    const { tools } = spawnSetup({
      coreMemoryRepo: {
        initDefaults: vi.fn(async () => []),
        updateContent: vi.fn(async () => {
          throw new Error("block write failed");
        }),
      },
    });

    const res = await callTool(tools, "create_subordinate_agent", VALID);
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "block write failed" });
  });
});

// ── get_task projection ──────────────────────────────────────────────────

describe("get_task projection", () => {
  it("projects every optional column, nulling the absent ones", async () => {
    const { tools } = setup({
      taskRepo: {
        findById: vi.fn(async () =>
          fakeTask({
            id: "task_1",
            title: "Build X",
            status: "blocked",
            priority: "high",
            assignee_id: CHILD,
            blocker_reason: "needs a key",
            created_at: new Date("2026-04-01T00:00:00Z"),
            updated_at: new Date("2026-04-02T00:00:00Z"),
          }),
        ),
      },
    });

    const res = await callTool(tools, "get_task", { task_id: "task_1" });

    expect(res.content).toEqual({
      task: {
        id: "task_1",
        title: "Build X",
        description: null,
        status: "blocked",
        priority: "high",
        assignee_id: CHILD,
        creator_id: CALLER,
        creator_type: "agent",
        parent_task_id: null,
        repo_url: null,
        result_summary: null,
        blocker_agent_id: null,
        blocker_reason: "needs a key",
        created_at: "2026-04-01T00:00:00.000Z",
        updated_at: "2026-04-02T00:00:00.000Z",
      },
    });
  });
});

// ── create_task remaining branches ───────────────────────────────────────

describe("create_task — validation branches", () => {
  it("rejects a missing intent or agent_id", async () => {
    const { tools } = setup();
    for (const input of [{ agent_id: CHILD }, { intent: "do it" }]) {
      const res = await callTool(tools, "create_task", input);
      expect(res.isError).toBe(true);
      expect(res.content).toEqual({ error: "intent and agent_id required" });
    }
  });

  it("rejects an unknown priority", async () => {
    const { tools } = setup({
      agentRepo: {
        findSubordinates: vi.fn(async () => [fakeAgent({ id: CHILD })]),
      },
    });

    const res = await callTool(tools, "create_task", {
      intent: "do it",
      agent_id: CHILD,
      priority: "urgent",
    });

    expect(res.isError).toBe(true);
    expect((res.content as { error: string }).error).toContain("priority must be one of");
  });

  it("threads the caller's session id through as the dispatch parent", async () => {
    const { tools, services } = setup(
      { agentRepo: { findSubordinates: vi.fn(async () => [fakeAgent({ id: CHILD })]) } },
      "team",
      "sess_parentparen",
    );

    await callTool(tools, "create_task", { intent: "do it", agent_id: CHILD });

    expect(services.dispatchService.dispatchTask).toHaveBeenCalledWith(
      expect.objectContaining({ parentSessionId: "sess_parentparen" }),
    );
  });
});

// ── Error envelope sweep ─────────────────────────────────────────────────

/**
 * Every handler funnels an unexpected throw through `toolErrorFromThrown`
 * rather than rejecting — the MCP transport has no way to report a
 * rejected promise to the calling agent. One case per tool keeps that
 * contract honest as handlers are edited.
 */
describe("handlers convert thrown service errors into the isError envelope", () => {
  const boom = () => {
    throw new Error("backend exploded");
  };

  const cases: Array<{
    tool: string;
    input: Record<string, unknown>;
    overrides: Overrides;
  }> = [
    {
      tool: "search_context",
      input: { query: "auth" },
      overrides: { memoryAgent: { searchArchival: vi.fn(boom) } },
    },
    {
      tool: "update_progress",
      input: { task_id: "task_1", status: "done" },
      overrides: { taskService: { updateProgress: vi.fn(boom) } },
    },
    {
      tool: "find_up",
      input: {},
      overrides: { agentRepo: { findParent: vi.fn(boom) } },
    },
    {
      tool: "get_agent_profile",
      input: { agent_id: CHILD },
      overrides: { agentRepo: { findById: vi.fn(boom) } },
    },
    {
      tool: "get_task",
      input: { task_id: "task_1" },
      overrides: { taskRepo: { findById: vi.fn(boom) } },
    },
    {
      tool: "create_work_product",
      input: { task_id: "task_1", title: "T", type: "pull_request" },
      overrides: { taskService: { createWorkProduct: vi.fn(boom) } },
    },
    {
      tool: "list_work_products",
      input: { task_id: "task_1" },
      overrides: { taskService: { listWorkProducts: vi.fn(boom) } },
    },
    {
      tool: "get_work_product",
      input: { id: "wp_1" },
      overrides: { taskService: { getWorkProduct: vi.fn(boom) } },
    },
    {
      tool: "update_work_product",
      input: { id: "wp_1", title: "New" },
      overrides: { taskService: { updateWorkProduct: vi.fn(boom) } },
    },
    {
      tool: "find_subordinates",
      input: {},
      overrides: { agentRepo: { findSubordinates: vi.fn(boom) } },
    },
    {
      tool: "find_peers",
      input: {},
      overrides: { agentRepo: { findPeers: vi.fn(boom) } },
    },
    {
      tool: "create_task",
      input: { intent: "do it", agent_id: CHILD },
      overrides: { agentRepo: { findSubordinates: vi.fn(boom) } },
    },
    {
      tool: "check_work_status",
      input: { agent_id: CALLER },
      overrides: { taskRepo: { listByAssignee: vi.fn(boom) } },
    },
  ];

  for (const { tool, input, overrides } of cases) {
    it(`${tool} reports the throw as isError`, async () => {
      const { tools } = setup(overrides);
      const res = await callTool(tools, tool, input);
      expect(res.isError).toBe(true);
      expect(res.content).toMatchObject({ error: "backend exploded" });
    });
  }
});
