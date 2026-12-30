/**
 * Mesh tool assembly tests — IC vs team tier gating.
 *
 * Per-tool handler behavior is covered indirectly by the m6/m7 e2e scripts
 * (mesh flows require live Postgres + spawned CLI subprocesses). This file
 * locks the static tier inventory — the exact tool *names* each tier gets,
 * so future skill-loader work can rely on the surface being stable.
 */
import { describe, expect, it, vi } from "vitest";
import type { AgentRepository, TaskRepository } from "@beevibe/core";
import type { ResolvedCaller } from "@beevibe/core/auth";
import type { Pool } from "@beevibe/core/adapters/postgres";
import type { EscalationService } from "@beevibe/core/services/escalation-service";
import type { TaskService } from "@beevibe/core/services/task-service";
import { MeshCapacityError, MeshMaxRoundsError } from "../mesh/types.js";
import type { MeshServer } from "../mesh/server.js";
import { buildIcMeshTools, buildTeamMeshTools, type MeshToolServices } from "./mesh.js";
import type { AgentTool } from "./types.js";

// Fake services — the assembly itself doesn't invoke handlers, so the
// dependencies just need to be the right shape.
const fakeServices = {} as unknown as MeshToolServices;

const fakeCaller: ResolvedCaller = {
  agentId: "agent_x",
  source: "agent",
  hierarchyLevel: "team",
};
const fakeCtx = { caller: fakeCaller, beevibeSid: "ses_x" };

describe("buildIcMeshTools (M9.1)", () => {
  // Exact set, not a superset: ICs are responders, not initiators, so the
  // absences matter as much as the presences. No `respond_negotiate`
  // (M9.1 dropped it — ICs are workers, not deciders) and none of the
  // initiator-side surface (`ask`, `negotiate`, `escalate_to_humans`).
  it("gets exactly respond_ask + report_blocker", () => {
    const tools = buildIcMeshTools(fakeCtx, fakeServices);
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(["report_blocker", "respond_ask"]);
  });
});

describe("buildTeamMeshTools", () => {
  it("gets the full mesh surface — initiator and responder sides both", () => {
    const tools = buildTeamMeshTools(fakeCtx, fakeServices);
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
});

// ── Handler behaviour ────────────────────────────────────────────────────
//
// The tier-inventory tests above deliberately stopped at the tool names:
// when they were written, exercising a handler meant live Postgres plus a
// spawned CLI subprocess, so the m6/m7 e2e scripts carried that load.
//
// They don't have to. Every handler takes its MeshServer, repositories and
// services by injection, so the whole tool-boundary layer — argument
// coercion, the required-field refusals, which service call happens in
// which order, and how a thrown CodedMeshError is projected back to the
// agent — is reachable with fakes. That layer is where the agent-visible
// contract actually lives: `respond_negotiate` returning `terminal: true`
// instead of a response body, `report_blocker` refusing a parentless
// caller before it touches the task, `escalate_to_humans` unblocking the
// peer before it notifies Postgres. The e2e scripts still own the real
// spawn/block semantics underneath.

const CALLER_ID = "agent_x";
const SID = "ses_x";

interface MeshFakes {
  mesh: {
    sendAsk: ReturnType<typeof vi.fn>;
    respondAsk: ReturnType<typeof vi.fn>;
    sendNegotiate: ReturnType<typeof vi.fn>;
    respondNegotiate: ReturnType<typeof vi.fn>;
    reportBlocker: ReturnType<typeof vi.fn>;
    unblockOnEscalate: ReturnType<typeof vi.fn>;
  };
  agentRepo: { findParent: ReturnType<typeof vi.fn> };
  taskService: { markBlocked: ReturnType<typeof vi.fn> };
  escalationService: { create: ReturnType<typeof vi.fn> };
  pool: { query: ReturnType<typeof vi.fn> };
  /** Call order across every faked collaborator, for ordering assertions. */
  calls: string[];
}

function makeFakes(): MeshFakes {
  const calls: string[] = [];
  const track =
    (label: string, impl: (...args: unknown[]) => unknown = () => undefined) =>
    (...args: unknown[]) => {
      calls.push(label);
      return impl(...args);
    };

  return {
    calls,
    mesh: {
      sendAsk: vi.fn(
        track("sendAsk", () => ({
          request_id: "req_1",
          from_agent_id: "agent_target",
          answer: "yes, feasible",
        })),
      ),
      respondAsk: vi.fn(track("respondAsk")),
      sendNegotiate: vi.fn(
        track("sendNegotiate", () => ({
          negotiation_id: "neg_1",
          from_agent_id: "agent_peer",
          decision: "accept",
          message: "deal",
        })),
      ),
      respondNegotiate: vi.fn(
        track("respondNegotiate", () => ({
          negotiation_id: "neg_1",
          from_agent_id: "agent_peer",
          decision: "counter",
          message: "how about this",
          counter_proposal: "ship friday",
        })),
      ),
      reportBlocker: vi.fn(track("reportBlocker")),
      unblockOnEscalate: vi.fn(track("unblockOnEscalate")),
    },
    agentRepo: {
      findParent: vi.fn(track("findParent", () => ({ id: "agent_parent" }))),
    },
    taskService: { markBlocked: vi.fn(track("markBlocked")) },
    escalationService: {
      create: vi.fn(
        track("createEscalation", () => ({
          id: "esc_1",
          status: "open",
          negotiation_id: "neg_1",
        })),
      ),
    },
    pool: { query: vi.fn(track("pg_notify")) },
  };
}

function meshTools(fakes: MeshFakes): Record<string, AgentTool> {
  const services = {
    mesh: fakes.mesh as unknown as MeshServer,
    agentRepo: fakes.agentRepo as unknown as AgentRepository,
    taskRepo: {} as unknown as TaskRepository,
    taskService: fakes.taskService as unknown as TaskService,
    escalationService: fakes.escalationService as unknown as EscalationService,
    pool: fakes.pool as unknown as Pool,
  } satisfies MeshToolServices;

  const ctx = {
    caller: { agentId: CALLER_ID, source: "agent", hierarchyLevel: "team" },
    beevibeSid: SID,
  } as unknown as Parameters<typeof buildTeamMeshTools>[0];

  return Object.fromEntries(
    buildTeamMeshTools(ctx, services).map((t) => [t.name, t]),
  );
}

/** Build the tool set and hand back one tool plus the shared fakes. */
function withTool(name: string) {
  const fakes = makeFakes();
  return { tool: meshTools(fakes)[name]!, fakes };
}

describe("ask", () => {
  it("mints a fresh request id per call and forwards caller + target", async () => {
    const { tool, fakes } = withTool("ask");
    const res = await tool.handler({
      target_agent_id: "agent_target",
      question: "is X feasible?",
    });

    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual({
      request_id: "req_1",
      from_agent_id: "agent_target",
      answer: "yes, feasible",
    });

    const [requestId, from, target, question] = fakes.mesh.sendAsk.mock.calls[0]!;
    expect(requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(from).toBe(CALLER_ID);
    expect(target).toBe("agent_target");
    expect(question).toBe("is X feasible?");
  });

  it("uses a different request id on a second call", async () => {
    const { tool, fakes } = withTool("ask");
    const input = { target_agent_id: "agent_target", question: "q" };
    await tool.handler(input);
    await tool.handler(input);
    const [a] = fakes.mesh.sendAsk.mock.calls[0]!;
    const [b] = fakes.mesh.sendAsk.mock.calls[1]!;
    expect(a).not.toBe(b);
  });

  it("projects only request_id, from_agent_id and answer", async () => {
    const { tool, fakes } = withTool("ask");
    fakes.mesh.sendAsk.mockResolvedValue({
      request_id: "req_1",
      from_agent_id: "agent_target",
      answer: "a",
      // Internals that must not leak to the asking agent.
      internal_session_id: "ses_secret",
      spawn_pid: 4242,
    });
    const res = await tool.handler({ target_agent_id: "t", question: "q" });
    expect(Object.keys(res.content).sort()).toEqual([
      "answer",
      "from_agent_id",
      "request_id",
    ]);
  });

  it.each([
    ["both missing", {}],
    ["no question", { target_agent_id: "agent_target" }],
    ["no target", { question: "q" }],
    ["empty strings", { target_agent_id: "", question: "" }],
    ["nulls", { target_agent_id: null, question: null }],
  ])("refuses %s without spawning the target", async (_label, input) => {
    const { tool, fakes } = withTool("ask");
    const res = await tool.handler(input);
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("target_agent_id and question required");
    expect(fakes.mesh.sendAsk).not.toHaveBeenCalled();
  });

  it("projects a CodedMeshError's code and meta back to the agent", async () => {
    const { tool, fakes } = withTool("ask");
    fakes.mesh.sendAsk.mockRejectedValue(
      new MeshCapacityError("too many running", {
        agentId: "agent_target",
        running: 3,
        cap: 3,
      }),
    );
    const res = await tool.handler({ target_agent_id: "t", question: "q" });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({
      error: "MESH_CAPACITY_EXCEEDED",
      agentId: "agent_target",
      running: 3,
      cap: 3,
      message: "too many running",
    });
  });

  it("degrades an uncoded throw to the catch-all envelope", async () => {
    const { tool, fakes } = withTool("ask");
    fakes.mesh.sendAsk.mockRejectedValue(new Error("target offline"));
    const res = await tool.handler({ target_agent_id: "t", question: "q" });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("target offline");
  });
});

describe("respond_ask", () => {
  it("stamps the responder from context and confirms synchronously", async () => {
    const { tool, fakes } = withTool("respond_ask");
    const res = await tool.handler({ request_id: "req_1", answer: "here you go" });
    expect(res.content).toEqual({ responded: true, request_id: "req_1" });
    expect(fakes.mesh.respondAsk).toHaveBeenCalledWith("req_1", {
      request_id: "req_1",
      from_agent_id: CALLER_ID,
      answer: "here you go",
    });
  });

  it("ignores a from_agent_id supplied by the caller", async () => {
    const { tool, fakes } = withTool("respond_ask");
    await tool.handler({
      request_id: "req_1",
      answer: "a",
      from_agent_id: "agent_impostor",
    });
    expect(fakes.mesh.respondAsk.mock.calls[0]![1].from_agent_id).toBe(CALLER_ID);
  });

  it.each([
    ["both missing", {}],
    ["no answer", { request_id: "req_1" }],
    ["empty answer", { request_id: "req_1", answer: "" }],
    ["no request_id", { answer: "a" }],
  ])("refuses %s", async (_label, input) => {
    const { tool, fakes } = withTool("respond_ask");
    const res = await tool.handler(input);
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("request_id and answer required");
    expect(fakes.mesh.respondAsk).not.toHaveBeenCalled();
  });

  it("envelopes a throw from the unblock path", async () => {
    const { tool, fakes } = withTool("respond_ask");
    fakes.mesh.respondAsk.mockImplementation(() => {
      throw new Error("no waiter for req_1");
    });
    const res = await tool.handler({ request_id: "req_1", answer: "a" });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("no waiter for req_1");
  });
});

describe("negotiate", () => {
  it("forwards the proposal with the initiator's session id", async () => {
    const { tool, fakes } = withTool("negotiate");
    const res = await tool.handler({ peer_id: "agent_peer", proposal: "ship friday" });

    expect(res.content).toEqual({
      negotiation_id: "neg_1",
      from_agent_id: "agent_peer",
      decision: "accept",
      message: "deal",
      counter_proposal: undefined,
    });
    expect(fakes.mesh.sendNegotiate).toHaveBeenCalledWith(
      CALLER_ID,
      "agent_peer",
      "ship friday",
      { taskId: undefined, initiatorSessionId: SID },
    );
  });

  it("passes a string task_id through", async () => {
    const { tool, fakes } = withTool("negotiate");
    await tool.handler({ peer_id: "p", proposal: "x", task_id: "task_7" });
    expect(fakes.mesh.sendNegotiate.mock.calls[0]![3].taskId).toBe("task_7");
  });

  it.each([
    ["empty", ""],
    ["a number", 7],
    ["null", null],
  ])("drops a %s task_id rather than stamping it", async (_label, task_id) => {
    const { tool, fakes } = withTool("negotiate");
    await tool.handler({ peer_id: "p", proposal: "x", task_id });
    expect(fakes.mesh.sendNegotiate.mock.calls[0]![3].taskId).toBeUndefined();
  });

  it.each([
    ["both missing", {}],
    ["no proposal", { peer_id: "p" }],
    ["no peer", { proposal: "x" }],
  ])("refuses %s without spawning the peer", async (_label, input) => {
    const { tool, fakes } = withTool("negotiate");
    const res = await tool.handler(input);
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("peer_id and proposal required");
    expect(fakes.mesh.sendNegotiate).not.toHaveBeenCalled();
  });

  it("projects the escalated sentinel into its own shape", async () => {
    const { tool, fakes } = withTool("negotiate");
    fakes.mesh.sendNegotiate.mockResolvedValue({
      decision: "escalated",
      escalation_id: "esc_1",
      negotiation_id: "neg_1",
      message: "handed to humans",
    });
    const res = await tool.handler({ peer_id: "p", proposal: "x" });
    expect(res.content).toEqual({
      decision: "escalated",
      escalation_id: "esc_1",
      negotiation_id: "neg_1",
      message: "handed to humans",
    });
    // The peer-response keys must be absent, not present-and-undefined.
    expect(res.content).not.toHaveProperty("from_agent_id");
    expect(res.content).not.toHaveProperty("counter_proposal");
  });

  it("surfaces MAX_ROUNDS_EXCEEDED with its round counters", async () => {
    const { tool, fakes } = withTool("negotiate");
    fakes.mesh.sendNegotiate.mockRejectedValue(
      new MeshMaxRoundsError({
        negotiationId: "neg_1",
        rounds_completed: 5,
        max_rounds: 5,
      }),
    );
    const res = await tool.handler({ peer_id: "p", proposal: "x" });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({
      error: "MAX_ROUNDS_EXCEEDED",
      negotiationId: "neg_1",
      rounds_completed: 5,
      max_rounds: 5,
    });
    expect(String(res.content.message)).toContain("escalate_to_humans");
  });
});

describe("respond_negotiate", () => {
  it("relays the peer's counter when the exchange continues", async () => {
    const { tool, fakes } = withTool("respond_negotiate");
    const res = await tool.handler({
      negotiation_id: "neg_1",
      decision: "counter",
      message: "not quite",
      counter_proposal: "ship monday",
    });

    expect(res.content).toEqual({
      negotiation_id: "neg_1",
      from_agent_id: "agent_peer",
      decision: "counter",
      message: "how about this",
      counter_proposal: "ship friday",
    });
    const [negId, payload, sid] = fakes.mesh.respondNegotiate.mock.calls[0]!;
    expect(negId).toBe("neg_1");
    expect(sid).toBe(SID);
    expect(payload).toEqual({
      negotiation_id: "neg_1",
      from_agent_id: CALLER_ID,
      decision: "counter",
      message: "not quite",
      counter_proposal: "ship monday",
    });
  });

  it.each(["accept", "reject"])(
    "reports terminal:true when the server returns null after %s",
    async (decision) => {
      const { tool, fakes } = withTool("respond_negotiate");
      fakes.mesh.respondNegotiate.mockResolvedValue(null);
      const res = await tool.handler({
        negotiation_id: "neg_1",
        decision,
        message: "done",
      });
      expect(res.isError).toBeUndefined();
      expect(res.content).toEqual({
        negotiation_id: "neg_1",
        decision,
        terminal: true,
      });
    },
  );

  it("never sends a round number — the server computes it", async () => {
    const { tool, fakes } = withTool("respond_negotiate");
    await tool.handler({
      negotiation_id: "neg_1",
      decision: "accept",
      message: "ok",
      round: 99,
    });
    expect(fakes.mesh.respondNegotiate.mock.calls[0]![1]).not.toHaveProperty("round");
  });

  it.each([
    ["no negotiation_id", { decision: "accept", message: "m" }],
    ["no message", { negotiation_id: "neg_1", decision: "accept" }],
    ["an empty message", { negotiation_id: "neg_1", decision: "accept", message: "" }],
  ])("refuses %s", async (_label, input) => {
    const { tool, fakes } = withTool("respond_negotiate");
    const res = await tool.handler(input);
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("negotiation_id and message required");
    expect(fakes.mesh.respondNegotiate).not.toHaveBeenCalled();
  });

  it.each([
    ["an unknown decision", "maybe"],
    ["a missing decision", undefined],
    ["a number", 1],
  ])("refuses %s and lists the valid ones", async (_label, decision) => {
    const { tool, fakes } = withTool("respond_negotiate");
    const res = await tool.handler({
      negotiation_id: "neg_1",
      message: "m",
      ...(decision === undefined ? {} : { decision }),
    });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("decision must be one of: counter, accept, reject");
    expect(fakes.mesh.respondNegotiate).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["a number", 3],
  ])("refuses decision='counter' with a %s counter_proposal", async (_l, counter) => {
    const { tool, fakes } = withTool("respond_negotiate");
    const res = await tool.handler({
      negotiation_id: "neg_1",
      decision: "counter",
      message: "m",
      ...(counter === undefined ? {} : { counter_proposal: counter }),
    });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("counter_proposal required when decision='counter'");
    expect(fakes.mesh.respondNegotiate).not.toHaveBeenCalled();
  });

  it("does not require a counter_proposal for accept or reject", async () => {
    for (const decision of ["accept", "reject"]) {
      const { tool, fakes } = withTool("respond_negotiate");
      const res = await tool.handler({
        negotiation_id: "neg_1",
        decision,
        message: "m",
      });
      expect(res.isError).toBeUndefined();
      expect(fakes.mesh.respondNegotiate.mock.calls[0]![1].counter_proposal).toBeUndefined();
    }
  });

  it("surfaces MAX_ROUNDS_EXCEEDED thrown mid-exchange", async () => {
    const { tool, fakes } = withTool("respond_negotiate");
    fakes.mesh.respondNegotiate.mockRejectedValue(
      new MeshMaxRoundsError({
        negotiationId: "neg_1",
        rounds_completed: 5,
        max_rounds: 5,
      }),
    );
    const res = await tool.handler({
      negotiation_id: "neg_1",
      decision: "counter",
      message: "m",
      counter_proposal: "c",
    });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({
      error: "MAX_ROUNDS_EXCEEDED",
      negotiationId: "neg_1",
      max_rounds: 5,
    });
  });

  it("degrades an uncoded throw to the catch-all envelope", async () => {
    const { tool, fakes } = withTool("respond_negotiate");
    fakes.mesh.respondNegotiate.mockRejectedValue(new Error("peer session died"));
    const res = await tool.handler({
      negotiation_id: "neg_1",
      decision: "accept",
      message: "m",
    });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("peer session died");
  });

  it("projects an escalated sentinel returned mid-exchange", async () => {
    const { tool, fakes } = withTool("respond_negotiate");
    fakes.mesh.respondNegotiate.mockResolvedValue({
      decision: "escalated",
      escalation_id: "esc_1",
      negotiation_id: "neg_1",
      message: "peer escalated",
    });
    const res = await tool.handler({
      negotiation_id: "neg_1",
      decision: "counter",
      message: "m",
      counter_proposal: "c",
    });
    expect(res.content).toEqual({
      decision: "escalated",
      escalation_id: "esc_1",
      negotiation_id: "neg_1",
      message: "peer escalated",
    });
  });
});

describe("report_blocker", () => {
  it("marks the task blocked, then spawns the parent", async () => {
    const { tool, fakes } = withTool("report_blocker");
    const res = await tool.handler({
      task_id: "task_7",
      description: "npm registry is down",
    });

    expect(res.content).toEqual({
      reported: true,
      parent_agent_id: "agent_parent",
      task_id: "task_7",
    });
    expect(fakes.taskService.markBlocked).toHaveBeenCalledWith(
      "task_7",
      CALLER_ID,
      "npm registry is down",
    );
    expect(fakes.mesh.reportBlocker).toHaveBeenCalledWith(
      "agent_parent",
      CALLER_ID,
      "task_7",
      "npm registry is down",
    );
    // Order is load-bearing: the parent wakes to investigate a task that
    // must already read as blocked.
    expect(fakes.calls).toEqual(["findParent", "markBlocked", "reportBlocker"]);
  });

  it("refuses a parentless caller before touching the task", async () => {
    const { tool, fakes } = withTool("report_blocker");
    fakes.agentRepo.findParent.mockResolvedValue(undefined);
    const res = await tool.handler({ task_id: "task_7", description: "d" });

    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("no_parent_to_block");
    expect(String(res.content.message)).toContain("escalate_to_humans");
    expect(fakes.taskService.markBlocked).not.toHaveBeenCalled();
    expect(fakes.mesh.reportBlocker).not.toHaveBeenCalled();
  });

  it.each([
    ["both missing", {}],
    ["no description", { task_id: "task_7" }],
    ["no task_id", { description: "d" }],
    ["empty strings", { task_id: "", description: "" }],
  ])("refuses %s before resolving the parent", async (_label, input) => {
    const { tool, fakes } = withTool("report_blocker");
    const res = await tool.handler(input);
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("task_id and description required");
    expect(fakes.agentRepo.findParent).not.toHaveBeenCalled();
  });

  it("does not spawn the parent when marking the task blocked fails", async () => {
    const { tool, fakes } = withTool("report_blocker");
    fakes.taskService.markBlocked.mockRejectedValue(new Error("task not found"));
    const res = await tool.handler({ task_id: "task_7", description: "d" });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("task not found");
    expect(fakes.mesh.reportBlocker).not.toHaveBeenCalled();
  });
});

describe("escalate_to_humans", () => {
  it("creates the escalation, unblocks the peer, then notifies Postgres", async () => {
    const { tool, fakes } = withTool("escalate_to_humans");
    const res = await tool.handler({
      negotiation_id: "neg_1",
      summary: "We're stuck on X",
      proposals: [{ title: "A", description: "do A" }],
      open_questions: ["what's the deadline?"],
    });

    expect(res.content).toEqual({
      escalation_id: "esc_1",
      status: "open",
      negotiation_id: "neg_1",
    });
    expect(fakes.escalationService.create).toHaveBeenCalledWith({
      negotiationId: "neg_1",
      callerAgentId: CALLER_ID,
      summary: "We're stuck on X",
      proposals: [{ title: "A", description: "do A" }],
      openQuestions: ["what's the deadline?"],
    });
    expect(fakes.mesh.unblockOnEscalate).toHaveBeenCalledWith("neg_1", "esc_1");
    expect(fakes.pool.query).toHaveBeenCalledWith(
      expect.stringContaining("pg_notify('escalation_created'"),
      ["esc_1"],
    );
    // The waiting peer is freed before the UI is told, so the peer can
    // add its perspective while the human is still reading.
    expect(fakes.calls).toEqual([
      "createEscalation",
      "unblockOnEscalate",
      "pg_notify",
    ]);
  });

  it.each([
    ["absent", undefined],
    ["not an array", "A, then B"],
    ["null", null],
  ])("omits %s proposals rather than forwarding a bad value", async (_l, proposals) => {
    const { tool, fakes } = withTool("escalate_to_humans");
    await tool.handler({
      negotiation_id: "neg_1",
      summary: "s",
      ...(proposals === undefined ? {} : { proposals }),
    });
    expect(fakes.escalationService.create.mock.calls[0]![0].proposals).toBeUndefined();
  });

  it("filters non-string entries out of open_questions", async () => {
    const { tool, fakes } = withTool("escalate_to_humans");
    await tool.handler({
      negotiation_id: "neg_1",
      summary: "s",
      open_questions: ["real question", 42, null, "another"],
    });
    expect(fakes.escalationService.create.mock.calls[0]![0].openQuestions).toEqual([
      "real question",
      "another",
    ]);
  });

  it("omits open_questions entirely when it is not an array", async () => {
    const { tool, fakes } = withTool("escalate_to_humans");
    await tool.handler({
      negotiation_id: "neg_1",
      summary: "s",
      open_questions: "just one",
    });
    expect(
      fakes.escalationService.create.mock.calls[0]![0].openQuestions,
    ).toBeUndefined();
  });

  it.each([
    ["both missing", {}],
    ["no summary", { negotiation_id: "neg_1" }],
    ["an empty summary", { negotiation_id: "neg_1", summary: "" }],
    ["no negotiation_id", { summary: "s" }],
  ])("refuses %s", async (_label, input) => {
    const { tool, fakes } = withTool("escalate_to_humans");
    const res = await tool.handler(input);
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("negotiation_id and summary required");
    expect(fakes.escalationService.create).not.toHaveBeenCalled();
  });

  it("leaves the peer blocked when the escalation row cannot be created", async () => {
    const { tool, fakes } = withTool("escalate_to_humans");
    fakes.escalationService.create.mockRejectedValue(
      new Error("negotiation already escalated"),
    );
    const res = await tool.handler({ negotiation_id: "neg_1", summary: "s" });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("negotiation already escalated");
    expect(fakes.mesh.unblockOnEscalate).not.toHaveBeenCalled();
    expect(fakes.pool.query).not.toHaveBeenCalled();
  });

  it("envelopes a pg_notify failure after the escalation already landed", async () => {
    const { tool, fakes } = withTool("escalate_to_humans");
    fakes.pool.query.mockRejectedValue(new Error("connection terminated"));
    const res = await tool.handler({ negotiation_id: "neg_1", summary: "s" });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("connection terminated");
    // The peer was still freed — it doesn't stay blocked on a notify fault.
    expect(fakes.mesh.unblockOnEscalate).toHaveBeenCalled();
  });
});

describe("IC tier handlers", () => {
  it("wires the same respond_ask and report_blocker implementations", async () => {
    const fakes = makeFakes();
    const services = {
      mesh: fakes.mesh as unknown as MeshServer,
      agentRepo: fakes.agentRepo as unknown as AgentRepository,
      taskRepo: {} as unknown as TaskRepository,
      taskService: fakes.taskService as unknown as TaskService,
      escalationService: fakes.escalationService as unknown as EscalationService,
      pool: fakes.pool as unknown as Pool,
    } satisfies MeshToolServices;
    const ic = Object.fromEntries(
      buildIcMeshTools(
        { caller: fakeCaller, beevibeSid: SID },
        services,
      ).map((t) => [t.name, t]),
    );

    const answered = await ic.respond_ask!.handler({
      request_id: "req_1",
      answer: "a",
    });
    expect(answered.content).toEqual({ responded: true, request_id: "req_1" });

    const blocked = await ic.report_blocker!.handler({
      task_id: "task_7",
      description: "d",
    });
    expect(blocked.content).toMatchObject({ reported: true });
  });
});
