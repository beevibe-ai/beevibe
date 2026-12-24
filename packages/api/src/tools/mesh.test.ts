/**
 * Mesh tool tests — tier assembly plus per-handler behavior.
 *
 * Two layers here:
 *
 *   1. The static tier inventory — the exact tool *names* each tier gets,
 *      so future skill-loader work can rely on the surface being stable.
 *   2. Each handler's own logic: argument validation, the projection it
 *      applies to the MeshServer's reply, and the error envelope it
 *      produces. Handlers are closures over (ctx, services) and every
 *      dependency is injected, so the fakes below exercise them without
 *      Postgres or a spawned CLI. The live round-trip — real blocking,
 *      real subprocesses — stays with the m6/m7 e2e scripts.
 */
import { describe, expect, it, vi } from "vitest";
import type { AgentRepository, TaskRepository } from "@beevibe/core";
import type { TaskService } from "@beevibe/core/services/task-service";
import type { EscalationService } from "@beevibe/core/services/escalation-service";
import type { Pool } from "@beevibe/core/adapters/postgres";
import type { ResolvedCaller } from "@beevibe/core/auth";
import type { MeshServer } from "../mesh/server.js";
import {
  CannotNegotiateWithIcError,
  MeshCapacityError,
  MeshMaxRoundsError,
  type AskResponse,
  type EscalatedSentinel,
  type NegotiateResponse,
} from "../mesh/types.js";
import {
  buildIcMeshTools,
  buildTeamMeshTools,
  type MeshToolServices,
} from "./mesh.js";
import type { AgentTool, AgentToolResult } from "./types.js";

// ── Fakes ────────────────────────────────────────────────────────────────

const CALLER_ID = "agent_caller";
const SID = "ses_caller";

function fakeAskResponse(overrides: Partial<AskResponse> = {}): AskResponse {
  return {
    request_id: "req_1",
    from_agent_id: "agent_target",
    answer: "yes, feasible",
    ...overrides,
  };
}

function fakeNegotiateResponse(
  overrides: Partial<NegotiateResponse> = {},
): NegotiateResponse {
  return {
    negotiation_id: "neg_1",
    from_agent_id: "agent_peer",
    decision: "counter",
    message: "not as written",
    counter_proposal: "do it in two phases",
    ...overrides,
  };
}

function buildServices(
  overrides: {
    mesh?: Partial<MeshServer>;
    agentRepo?: Partial<AgentRepository>;
    taskRepo?: Partial<TaskRepository>;
    taskService?: Partial<TaskService>;
    escalationService?: Partial<EscalationService>;
  } = {},
) {
  const mesh = {
    sendAsk: vi.fn(async () => fakeAskResponse()),
    respondAsk: vi.fn(() => undefined),
    sendNegotiate: vi.fn(async () => fakeNegotiateResponse()),
    respondNegotiate: vi.fn(async () => fakeNegotiateResponse()),
    reportBlocker: vi.fn(() => undefined),
    unblockOnEscalate: vi.fn(() => undefined),
    ...overrides.mesh,
  } as unknown as MeshServer;

  const agentRepo = {
    findById: vi.fn(async () => undefined),
    findParent: vi.fn(async () => ({ id: "agent_parent", name: "Parent" })),
    ...overrides.agentRepo,
  } as unknown as AgentRepository;

  const taskRepo = {
    findById: vi.fn(async () => undefined),
    ...overrides.taskRepo,
  } as unknown as TaskRepository;

  const taskService = {
    markBlocked: vi.fn(async () => undefined),
    ...overrides.taskService,
  } as unknown as TaskService;

  const escalationService = {
    create: vi.fn(async () => ({
      id: "esc_1",
      status: "pending",
      negotiation_id: "neg_1",
    })),
    addContribution: vi.fn(),
    resolve: vi.fn(),
    ...overrides.escalationService,
  } as unknown as EscalationService;

  const pool = {
    query: vi.fn(async () => ({ rows: [] })),
  } as unknown as Pool;

  return { mesh, agentRepo, taskRepo, taskService, escalationService, pool };
}

const fakeCaller: ResolvedCaller = {
  agentId: CALLER_ID,
  source: "agent",
  hierarchyLevel: "team",
};
const fakeCtx = { caller: fakeCaller, beevibeSid: SID };

/** Team tier gets all six tools, so build handlers from that set. */
function teamTools(services: ReturnType<typeof buildServices>): AgentTool[] {
  return buildTeamMeshTools(fakeCtx, services as unknown as MeshToolServices);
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

async function call(
  services: ReturnType<typeof buildServices>,
  name: string,
  input: Record<string, unknown> = {},
): Promise<AgentToolResult> {
  return findTool(teamTools(services), name).handler(input);
}

// ── Tier gating ──────────────────────────────────────────────────────────

describe("buildIcMeshTools (M9.1)", () => {
  // Exact set, not a superset: ICs are responders, not initiators, so the
  // absences matter as much as the presences. No `respond_negotiate`
  // (M9.1 dropped it — ICs are workers, not deciders) and none of the
  // initiator-side surface (`ask`, `negotiate`, `escalate_to_humans`).
  it("gets exactly respond_ask + report_blocker", () => {
    const tools = buildIcMeshTools(
      fakeCtx,
      buildServices() as unknown as MeshToolServices,
    );
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(["report_blocker", "respond_ask"]);
  });
});

describe("buildTeamMeshTools", () => {
  it("gets the full mesh surface — initiator and responder sides both", () => {
    const tools = buildTeamMeshTools(
      fakeCtx,
      buildServices() as unknown as MeshToolServices,
    );
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "ask",
      "escalate_to_humans",
      "negotiate",
      "report_blocker",
      "respond_ask",
      "respond_negotiate",
    ]);
  });

  it("every tool declares its required args in the schema", () => {
    const tools = buildTeamMeshTools(
      fakeCtx,
      buildServices() as unknown as MeshToolServices,
    );
    for (const t of tools) {
      expect(t.description.length, `${t.name} description`).toBeGreaterThan(0);
      expect(t.schema.type, `${t.name} schema type`).toBe("object");
      expect(Array.isArray(t.schema.required), `${t.name} required`).toBe(true);
    }
  });
});

// ── ask ──────────────────────────────────────────────────────────────────

describe("ask", () => {
  it("forwards caller + target + question and projects the answer", async () => {
    const services = buildServices();
    const res = await call(services, "ask", {
      target_agent_id: "agent_target",
      question: "is X feasible?",
    });

    expect(res.isError).toBeUndefined();
    // Only the three projected fields reach the agent.
    expect(res.content).toEqual({
      request_id: "req_1",
      from_agent_id: "agent_target",
      answer: "yes, feasible",
    });

    expect(services.mesh.sendAsk).toHaveBeenCalledTimes(1);
    const [requestId, from, target, question] = nthCall(vi.mocked(services.mesh.sendAsk).mock.calls, 0);
    // The tool mints the request id; the agent never supplies one.
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(from).toBe(CALLER_ID);
    expect(target).toBe("agent_target");
    expect(question).toBe("is X feasible?");
  });

  it("mints a distinct request id per call", async () => {
    const services = buildServices();
    await call(services, "ask", { target_agent_id: "t", question: "q1" });
    await call(services, "ask", { target_agent_id: "t", question: "q2" });
    const ids = vi.mocked(services.mesh.sendAsk).mock.calls.map((c) => c[0]);
    expect(ids[0]).not.toBe(ids[1]);
  });

  it.each([
    ["missing target_agent_id", { question: "q" }],
    ["missing question", { target_agent_id: "t" }],
    ["empty target_agent_id", { target_agent_id: "", question: "q" }],
    ["empty question", { target_agent_id: "t", question: "" }],
  ])("rejects %s without calling the mesh", async (_label, input) => {
    const services = buildServices();
    const res = await call(services, "ask", input);
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("target_agent_id and question required");
    expect(services.mesh.sendAsk).not.toHaveBeenCalled();
  });

  it("projects a CodedMeshError's code and meta into the envelope", async () => {
    const services = buildServices({
      mesh: {
        sendAsk: vi.fn(async () => {
          throw new MeshCapacityError("at capacity", {
            agentId: "agent_target",
            running: 3,
            cap: 3,
          });
        }),
      },
    });
    const res = await call(services, "ask", {
      target_agent_id: "agent_target",
      question: "q",
    });
    expect(res.isError).toBe(true);
    expect(res.content).toEqual({
      error: "MESH_CAPACITY_EXCEEDED",
      agentId: "agent_target",
      running: 3,
      cap: 3,
      message: "at capacity",
    });
  });

  it("degrades an uncoded throw to the catch-all envelope", async () => {
    const services = buildServices({
      mesh: {
        sendAsk: vi.fn(async () => {
          throw new Error("socket hangup");
        }),
      },
    });
    const res = await call(services, "ask", {
      target_agent_id: "t",
      question: "q",
    });
    expect(res.isError).toBe(true);
    // Catch-all puts the human message in `error` (see tools/errors.ts).
    expect(res.content).toEqual({ error: "socket hangup" });
  });
});

// ── respond_ask ──────────────────────────────────────────────────────────

describe("respond_ask", () => {
  it("unblocks the asker with the caller stamped as responder", async () => {
    const services = buildServices();
    const res = await call(services, "respond_ask", {
      request_id: "req_7",
      answer: "here is the context",
    });

    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual({ responded: true, request_id: "req_7" });
    expect(services.mesh.respondAsk).toHaveBeenCalledWith("req_7", {
      request_id: "req_7",
      from_agent_id: CALLER_ID,
      answer: "here is the context",
    });
  });

  it.each([
    ["missing request_id", { answer: "a" }],
    ["missing answer", { request_id: "r" }],
    ["empty answer", { request_id: "r", answer: "" }],
  ])("rejects %s without unblocking anyone", async (_label, input) => {
    const services = buildServices();
    const res = await call(services, "respond_ask", input);
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("request_id and answer required");
    expect(services.mesh.respondAsk).not.toHaveBeenCalled();
  });

  it("envelopes a throw from respondAsk", async () => {
    const services = buildServices({
      mesh: {
        respondAsk: vi.fn(() => {
          throw new Error("no such pending ask");
        }),
      },
    });
    const res = await call(services, "respond_ask", {
      request_id: "r",
      answer: "a",
    });
    expect(res.isError).toBe(true);
    expect(res.content).toEqual({ error: "no such pending ask" });
  });
});

// ── negotiate ────────────────────────────────────────────────────────────

describe("negotiate", () => {
  it("sends round 1 and projects the peer's counter", async () => {
    const services = buildServices();
    const res = await call(services, "negotiate", {
      peer_id: "agent_peer",
      proposal: "ship behind a flag",
    });

    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual({
      negotiation_id: "neg_1",
      from_agent_id: "agent_peer",
      decision: "counter",
      message: "not as written",
      counter_proposal: "do it in two phases",
    });

    expect(services.mesh.sendNegotiate).toHaveBeenCalledWith(
      CALLER_ID,
      "agent_peer",
      "ship behind a flag",
      // task_id omitted → undefined, and the caller's sid rides along.
      { taskId: undefined, initiatorSessionId: SID },
    );
  });

  it("stamps task_id on the negotiation when supplied", async () => {
    const services = buildServices();
    await call(services, "negotiate", {
      peer_id: "agent_peer",
      proposal: "p",
      task_id: "task_9",
    });
    expect(services.mesh.sendNegotiate).toHaveBeenCalledWith(
      CALLER_ID,
      "agent_peer",
      "p",
      { taskId: "task_9", initiatorSessionId: SID },
    );
  });

  it("treats an empty task_id as absent", async () => {
    const services = buildServices();
    await call(services, "negotiate", {
      peer_id: "agent_peer",
      proposal: "p",
      task_id: "",
    });
    expect(
      nthCall(vi.mocked(services.mesh.sendNegotiate).mock.calls, 0)[3],
    ).toEqual({ taskId: undefined, initiatorSessionId: SID });
  });

  it("projects the escalated sentinel on its own shape", async () => {
    const sentinel: EscalatedSentinel = {
      decision: "escalated",
      message: "handed to humans",
      escalation_id: "esc_3",
      negotiation_id: "neg_1",
    };
    const services = buildServices({
      mesh: { sendNegotiate: vi.fn(async () => sentinel) },
    });
    const res = await call(services, "negotiate", {
      peer_id: "agent_peer",
      proposal: "p",
    });
    // Sentinel branch carries the escalation id, not a from_agent_id.
    expect(res.content).toEqual({
      decision: "escalated",
      escalation_id: "esc_3",
      negotiation_id: "neg_1",
      message: "handed to humans",
    });
  });

  it.each([
    ["missing peer_id", { proposal: "p" }],
    ["missing proposal", { peer_id: "peer" }],
    ["empty proposal", { peer_id: "peer", proposal: "" }],
  ])("rejects %s", async (_label, input) => {
    const services = buildServices();
    const res = await call(services, "negotiate", input);
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("peer_id and proposal required");
    expect(services.mesh.sendNegotiate).not.toHaveBeenCalled();
  });

  it("surfaces the IC guardrail as a coded error", async () => {
    const services = buildServices({
      mesh: {
        sendNegotiate: vi.fn(async () => {
          throw new CannotNegotiateWithIcError({ agentId: "agent_ic" });
        }),
      },
    });
    const res = await call(services, "negotiate", {
      peer_id: "agent_ic",
      proposal: "p",
    });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("CANNOT_NEGOTIATE_WITH_IC");
    expect(res.content.agentId).toBe("agent_ic");
  });
});

// ── respond_negotiate ────────────────────────────────────────────────────

describe("respond_negotiate", () => {
  it("counters and projects the peer's reply, passing the caller's sid", async () => {
    const services = buildServices();
    const res = await call(services, "respond_negotiate", {
      negotiation_id: "neg_1",
      decision: "counter",
      message: "almost",
      counter_proposal: "swap the order",
    });

    expect(res.isError).toBeUndefined();
    expect(res.content.decision).toBe("counter");
    // Round number is server-computed; the agent never passes it.
    expect(services.mesh.respondNegotiate).toHaveBeenCalledWith(
      "neg_1",
      {
        negotiation_id: "neg_1",
        from_agent_id: CALLER_ID,
        decision: "counter",
        message: "almost",
        counter_proposal: "swap the order",
      },
      SID,
    );
  });

  it.each(["accept", "reject"] as const)(
    "reports %s as terminal when the server returns null",
    async (decision) => {
      const services = buildServices({
        mesh: { respondNegotiate: vi.fn(async () => null) },
      });
      const res = await call(services, "respond_negotiate", {
        negotiation_id: "neg_1",
        decision,
        message: "done deliberating",
      });
      expect(res.isError).toBeUndefined();
      expect(res.content).toEqual({
        negotiation_id: "neg_1",
        decision,
        terminal: true,
      });
    },
  );

  it("omits counter_proposal for a terminal decision", async () => {
    const services = buildServices({
      mesh: { respondNegotiate: vi.fn(async () => null) },
    });
    await call(services, "respond_negotiate", {
      negotiation_id: "neg_1",
      decision: "accept",
      message: "agreed",
    });
    expect(
      nthCall(vi.mocked(services.mesh.respondNegotiate).mock.calls, 0)[1]
        .counter_proposal,
    ).toBeUndefined();
  });

  it.each([
    ["missing negotiation_id", { decision: "accept", message: "m" }],
    ["missing message", { negotiation_id: "n", decision: "accept" }],
  ])("rejects %s", async (_label, input) => {
    const services = buildServices();
    const res = await call(services, "respond_negotiate", input);
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("negotiation_id and message required");
    expect(services.mesh.respondNegotiate).not.toHaveBeenCalled();
  });

  it("rejects a decision outside the enum", async () => {
    const services = buildServices();
    const res = await call(services, "respond_negotiate", {
      negotiation_id: "neg_1",
      decision: "maybe",
      message: "m",
    });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("decision must be one of: counter, accept, reject");
    expect(services.mesh.respondNegotiate).not.toHaveBeenCalled();
  });

  it("requires counter_proposal when countering", async () => {
    const services = buildServices();
    const res = await call(services, "respond_negotiate", {
      negotiation_id: "neg_1",
      decision: "counter",
      message: "m",
    });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe(
      "counter_proposal required when decision='counter'",
    );
    expect(services.mesh.respondNegotiate).not.toHaveBeenCalled();
  });

  it("surfaces max-rounds as a coded error with the round meta", async () => {
    const services = buildServices({
      mesh: {
        respondNegotiate: vi.fn(async () => {
          throw new MeshMaxRoundsError({
            negotiationId: "neg_1",
            rounds_completed: 5,
            max_rounds: 5,
          });
        }),
      },
    });
    const res = await call(services, "respond_negotiate", {
      negotiation_id: "neg_1",
      decision: "counter",
      message: "m",
      counter_proposal: "c",
    });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("MAX_ROUNDS_EXCEEDED");
    expect(res.content.rounds_completed).toBe(5);
    expect(res.content.max_rounds).toBe(5);
    expect(String(res.content.message)).toContain("escalate_to_humans");
  });
});

// ── report_blocker ───────────────────────────────────────────────────────

describe("report_blocker", () => {
  it("marks the task blocked then spawns the parent", async () => {
    const services = buildServices();
    const res = await call(services, "report_blocker", {
      task_id: "task_1",
      description: "the migration won't apply",
    });

    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual({
      reported: true,
      parent_agent_id: "agent_parent",
      task_id: "task_1",
    });

    // Parent comes from the caller's hierarchy, never from the input.
    expect(services.agentRepo.findParent).toHaveBeenCalledWith(CALLER_ID);
    expect(services.taskService.markBlocked).toHaveBeenCalledWith(
      "task_1",
      CALLER_ID,
      "the migration won't apply",
    );
    expect(services.mesh.reportBlocker).toHaveBeenCalledWith(
      "agent_parent",
      CALLER_ID,
      "task_1",
      "the migration won't apply",
    );
  });

  it("refuses when the caller is top-level, leaving the task alone", async () => {
    const services = buildServices({
      agentRepo: { findParent: vi.fn(async () => undefined) },
    });
    const res = await call(services, "report_blocker", {
      task_id: "task_1",
      description: "stuck",
    });

    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("no_parent_to_block");
    expect(String(res.content.message)).toContain("escalate_to_humans");
    // No parent → no state change and no spawn.
    expect(services.taskService.markBlocked).not.toHaveBeenCalled();
    expect(services.mesh.reportBlocker).not.toHaveBeenCalled();
  });

  it.each([
    ["missing task_id", { description: "d" }],
    ["missing description", { task_id: "t" }],
    ["empty description", { task_id: "t", description: "" }],
  ])("rejects %s before any lookup", async (_label, input) => {
    const services = buildServices();
    const res = await call(services, "report_blocker", input);
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("task_id and description required");
    expect(services.agentRepo.findParent).not.toHaveBeenCalled();
  });

  it("does not spawn the parent when markBlocked throws", async () => {
    const services = buildServices({
      taskService: {
        markBlocked: vi.fn(async () => {
          throw new Error("task already closed");
        }),
      },
    });
    const res = await call(services, "report_blocker", {
      task_id: "task_1",
      description: "stuck",
    });
    expect(res.isError).toBe(true);
    expect(res.content).toEqual({ error: "task already closed" });
    expect(services.mesh.reportBlocker).not.toHaveBeenCalled();
  });
});

// ── escalate_to_humans ───────────────────────────────────────────────────

describe("escalate_to_humans", () => {
  it("creates the escalation, unblocks the peer, then notifies", async () => {
    const services = buildServices();
    const res = await call(services, "escalate_to_humans", {
      negotiation_id: "neg_1",
      summary: "stuck on storage engine",
      proposals: [{ title: "Postgres", description: "use pg" }],
      open_questions: ["what is the budget?"],
    });

    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual({
      escalation_id: "esc_1",
      status: "pending",
      negotiation_id: "neg_1",
    });

    expect(services.escalationService.create).toHaveBeenCalledWith({
      negotiationId: "neg_1",
      callerAgentId: CALLER_ID,
      summary: "stuck on storage engine",
      proposals: [{ title: "Postgres", description: "use pg" }],
      openQuestions: ["what is the budget?"],
    });
    expect(services.mesh.unblockOnEscalate).toHaveBeenCalledWith(
      "neg_1",
      "esc_1",
    );
    expect(services.pool.query).toHaveBeenCalledWith(
      `SELECT pg_notify('escalation_created', $1)`,
      ["esc_1"],
    );
  });

  it("passes undefined when proposals / open_questions are absent", async () => {
    const services = buildServices();
    await call(services, "escalate_to_humans", {
      negotiation_id: "neg_1",
      summary: "s",
    });
    expect(services.escalationService.create).toHaveBeenCalledWith({
      negotiationId: "neg_1",
      callerAgentId: CALLER_ID,
      summary: "s",
      proposals: undefined,
      openQuestions: undefined,
    });
  });

  it("ignores non-array proposals and drops non-string open_questions", async () => {
    const services = buildServices();
    await call(services, "escalate_to_humans", {
      negotiation_id: "neg_1",
      summary: "s",
      proposals: "not an array",
      open_questions: ["keep", 42, null, "also keep"],
    });
    const arg = nthCall(vi.mocked(services.escalationService.create).mock.calls, 0)[0];
    expect(arg.proposals).toBeUndefined();
    expect(arg.openQuestions).toEqual(["keep", "also keep"]);
  });

  it.each([
    ["missing negotiation_id", { summary: "s" }],
    ["missing summary", { negotiation_id: "n" }],
    ["empty summary", { negotiation_id: "n", summary: "" }],
  ])("rejects %s without creating anything", async (_label, input) => {
    const services = buildServices();
    const res = await call(services, "escalate_to_humans", input);
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("negotiation_id and summary required");
    expect(services.escalationService.create).not.toHaveBeenCalled();
  });

  it("does not unblock the peer when creation fails", async () => {
    const services = buildServices({
      escalationService: {
        create: vi.fn(async () => {
          throw new Error("negotiation not found");
        }),
      },
    });
    const res = await call(services, "escalate_to_humans", {
      negotiation_id: "neg_1",
      summary: "s",
    });
    expect(res.isError).toBe(true);
    expect(res.content).toEqual({ error: "negotiation not found" });
    expect(services.mesh.unblockOnEscalate).not.toHaveBeenCalled();
    expect(services.pool.query).not.toHaveBeenCalled();
  });
});
