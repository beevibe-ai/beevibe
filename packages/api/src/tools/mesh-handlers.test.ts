/**
 * Mesh tool *handlers* — ask, respond_ask, negotiate, respond_negotiate,
 * report_blocker, escalate_to_humans.
 *
 * `mesh.test.ts` next door locks the per-tier tool inventory; the
 * handlers themselves were only exercised by the m6/m7 e2e scripts,
 * which need live Postgres plus spawned CLI subprocesses and so never
 * run in CI. These tests fake `MeshServer` and the services so the
 * adapter layer — argument coercion, the required-arg guards, response
 * projection, side-effect ordering and error translation — is pinned
 * without any of that.
 *
 * Worth knowing about the shapes asserted here: `projectNegotiateResponse`
 * deliberately returns a *different* key set for the escalated sentinel
 * than for a normal round, and `respond_negotiate` collapses a `null`
 * service result into `{ terminal: true }`. Both are what the calling
 * agent branches on.
 */
import { describe, expect, it, vi } from "vitest";
import type { Agent, AgentRepository, TaskRepository } from "@beevibe/core";
import type { TaskService } from "@beevibe/core/services/task-service";
import type { EscalationService } from "@beevibe/core/services/escalation-service";
import type { Pool } from "@beevibe/core/adapters/postgres";
import { MeshCapacityError } from "../mesh/types.js";
import type { MeshServer } from "../mesh/server.js";
import {
  buildIcMeshTools,
  buildTeamMeshTools,
  type MeshToolContext,
  type MeshToolServices,
} from "./mesh.js";
import type { AgentTool } from "./types.js";

const CALLER = "agent_caller";
const SID = "sess_caller";

const CTX: MeshToolContext = {
  caller: { agentId: CALLER, source: "agent", hierarchyLevel: "team" },
  beevibeSid: SID,
};

function fakeMesh(over: Record<string, unknown> = {}): MeshServer {
  return {
    sendAsk: vi.fn().mockResolvedValue({
      request_id: "req_1",
      from_agent_id: "agent_target",
      answer: "yes",
    }),
    respondAsk: vi.fn(),
    sendNegotiate: vi.fn().mockResolvedValue({
      negotiation_id: "neg_1",
      from_agent_id: "agent_peer",
      decision: "accept",
      message: "fine by me",
      counter_proposal: undefined,
    }),
    respondNegotiate: vi.fn().mockResolvedValue(null),
    reportBlocker: vi.fn(),
    unblockOnEscalate: vi.fn(),
    ...over,
  } as unknown as MeshServer;
}

function fakeServices(over: Partial<MeshToolServices> = {}): MeshToolServices {
  return {
    mesh: fakeMesh(),
    agentRepo: {
      findParent: vi.fn().mockResolvedValue({ id: "agent_parent" } as Agent),
    } as unknown as AgentRepository,
    taskRepo: {} as unknown as TaskRepository,
    taskService: { markBlocked: vi.fn().mockResolvedValue(undefined) } as unknown as TaskService,
    escalationService: {
      create: vi.fn().mockResolvedValue({
        id: "esc_1",
        status: "open",
        negotiation_id: "neg_1",
      }),
    } as unknown as EscalationService,
    pool: { query: vi.fn().mockResolvedValue({ rows: [] }) } as unknown as Pool,
    ...over,
  };
}

/** Pull one tool out of the team-tier set (the superset of IC's). */
function toolNamed(name: string, services: MeshToolServices): AgentTool {
  const t = buildTeamMeshTools(CTX, services).find((x) => x.name === name);
  if (!t) throw new Error(`no such mesh tool: ${name}`);
  return t;
}

// ── ask ──────────────────────────────────────────────────────────────────

describe("ask handler", () => {
  it("sends the ask with a fresh request id and projects the answer", async () => {
    const services = fakeServices();
    const res = await toolNamed("ask", services).handler({
      target_agent_id: "agent_target",
      question: "is X feasible?",
    });

    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual({
      request_id: "req_1",
      from_agent_id: "agent_target",
      answer: "yes",
    });

    const call = vi.mocked(services.mesh.sendAsk).mock.calls[0]!;
    // (requestId, from, target, question) — the id is minted here, not by the agent.
    expect(call[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(call.slice(1)).toEqual([CALLER, "agent_target", "is X feasible?"]);
  });

  it("mints a distinct request id per call", async () => {
    const services = fakeServices();
    const ask = toolNamed("ask", services);
    await ask.handler({ target_agent_id: "a", question: "q" });
    await ask.handler({ target_agent_id: "a", question: "q" });
    const [first, second] = vi.mocked(services.mesh.sendAsk).mock.calls;
    expect(first![0]).not.toBe(second![0]);
  });

  it("requires both target_agent_id and question", async () => {
    const services = fakeServices();
    for (const input of [
      {},
      { target_agent_id: "a" },
      { question: "q" },
      { target_agent_id: "", question: "q" },
    ]) {
      const res = await toolNamed("ask", services).handler(input);
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe("target_agent_id and question required");
    }
    expect(services.mesh.sendAsk).not.toHaveBeenCalled();
  });

  it("preserves a CodedMeshError's code and meta", async () => {
    const services = fakeServices({
      mesh: fakeMesh({
        sendAsk: vi
          .fn()
          .mockRejectedValue(
            new MeshCapacityError("at capacity", { agentId: "agent_target", running: 3, cap: 3 }),
          ),
      }),
    });

    const res = await toolNamed("ask", services).handler({
      target_agent_id: "agent_target",
      question: "q",
    });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({
      error: "MESH_CAPACITY_EXCEEDED",
      agentId: "agent_target",
      running: 3,
      cap: 3,
      message: "at capacity",
    });
  });

  it("degrades a plain throw to the catch-all envelope", async () => {
    const services = fakeServices({
      mesh: fakeMesh({ sendAsk: vi.fn().mockRejectedValue(new Error("target offline")) }),
    });
    const res = await toolNamed("ask", services).handler({
      target_agent_id: "a",
      question: "q",
    });
    expect(res.content).toEqual({ error: "target offline" });
  });
});

// ── respond_ask ──────────────────────────────────────────────────────────

describe("respond_ask handler", () => {
  it("unblocks the asker with the caller stamped as responder", async () => {
    const services = fakeServices();
    const res = await toolNamed("respond_ask", services).handler({
      request_id: "req_1",
      answer: "because of Y",
    });

    expect(res.content).toEqual({ responded: true, request_id: "req_1" });
    expect(services.mesh.respondAsk).toHaveBeenCalledWith("req_1", {
      request_id: "req_1",
      from_agent_id: CALLER,
      answer: "because of Y",
    });
  });

  it("requires both request_id and answer", async () => {
    const services = fakeServices();
    for (const input of [{}, { request_id: "req_1" }, { answer: "a" }]) {
      const res = await toolNamed("respond_ask", services).handler(input);
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe("request_id and answer required");
    }
    expect(services.mesh.respondAsk).not.toHaveBeenCalled();
  });

  it("reports a throw from the resolver rather than crashing the session", async () => {
    const services = fakeServices({
      mesh: fakeMesh({
        respondAsk: vi.fn(() => {
          throw new Error("no resolver waiting");
        }),
      }),
    });
    const res = await toolNamed("respond_ask", services).handler({
      request_id: "req_1",
      answer: "a",
    });
    expect(res.isError).toBe(true);
    expect(res.content).toEqual({ error: "no resolver waiting" });
  });

  it("is reachable from the IC tier too", async () => {
    const services = fakeServices();
    const ic = buildIcMeshTools(CTX, services).find((t) => t.name === "respond_ask")!;
    const res = await ic.handler({ request_id: "req_1", answer: "a" });
    expect(res.content).toMatchObject({ responded: true });
  });
});

// ── negotiate ────────────────────────────────────────────────────────────

describe("negotiate handler", () => {
  it("opens round 1 and projects the peer's reply", async () => {
    const services = fakeServices();
    const res = await toolNamed("negotiate", services).handler({
      peer_id: "agent_peer",
      proposal: "split the work",
      task_id: "task_1",
    });

    expect(res.content).toEqual({
      negotiation_id: "neg_1",
      from_agent_id: "agent_peer",
      decision: "accept",
      message: "fine by me",
      counter_proposal: undefined,
    });
    expect(services.mesh.sendNegotiate).toHaveBeenCalledWith(
      CALLER,
      "agent_peer",
      "split the work",
      { taskId: "task_1", initiatorSessionId: SID },
    );
  });

  it("omits task_id when absent or blank", async () => {
    for (const task_id of [undefined, "", 42]) {
      const services = fakeServices();
      await toolNamed("negotiate", services).handler({
        peer_id: "agent_peer",
        proposal: "p",
        task_id,
      });
      expect(services.mesh.sendNegotiate).toHaveBeenCalledWith(
        CALLER,
        "agent_peer",
        "p",
        { taskId: undefined, initiatorSessionId: SID },
      );
    }
  });

  it("requires both peer_id and proposal", async () => {
    const services = fakeServices();
    for (const input of [{}, { peer_id: "p" }, { proposal: "p" }]) {
      const res = await toolNamed("negotiate", services).handler(input);
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe("peer_id and proposal required");
    }
    expect(services.mesh.sendNegotiate).not.toHaveBeenCalled();
  });

  it("projects the escalated sentinel with its own key set", async () => {
    const services = fakeServices({
      mesh: fakeMesh({
        sendNegotiate: vi.fn().mockResolvedValue({
          decision: "escalated",
          escalation_id: "esc_9",
          negotiation_id: "neg_1",
          message: "handed to humans",
        }),
      }),
    });

    const res = await toolNamed("negotiate", services).handler({
      peer_id: "agent_peer",
      proposal: "p",
    });
    expect(res.content).toEqual({
      decision: "escalated",
      escalation_id: "esc_9",
      negotiation_id: "neg_1",
      message: "handed to humans",
    });
    // Not the normal-round shape.
    expect(res.content.from_agent_id).toBeUndefined();
  });

  it("surfaces the IC-target guardrail as a coded error", async () => {
    const services = fakeServices({
      mesh: fakeMesh({
        sendNegotiate: vi.fn().mockRejectedValue(new Error("cannot_negotiate_with_ic")),
      }),
    });
    const res = await toolNamed("negotiate", services).handler({
      peer_id: "agent_ic",
      proposal: "p",
    });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("cannot_negotiate_with_ic");
  });
});

// ── respond_negotiate ────────────────────────────────────────────────────

describe("respond_negotiate handler", () => {
  it("counters and projects the peer's next round", async () => {
    const services = fakeServices({
      mesh: fakeMesh({
        respondNegotiate: vi.fn().mockResolvedValue({
          negotiation_id: "neg_1",
          from_agent_id: "agent_peer",
          decision: "counter",
          message: "how about this",
          counter_proposal: "other plan",
        }),
      }),
    });

    const res = await toolNamed("respond_negotiate", services).handler({
      negotiation_id: "neg_1",
      decision: "counter",
      message: "not quite",
      counter_proposal: "my plan",
    });

    expect(res.content).toMatchObject({ decision: "counter", counter_proposal: "other plan" });
    expect(services.mesh.respondNegotiate).toHaveBeenCalledWith(
      "neg_1",
      {
        negotiation_id: "neg_1",
        from_agent_id: CALLER,
        decision: "counter",
        message: "not quite",
        counter_proposal: "my plan",
      },
      SID,
    );
  });

  it("collapses a null service result into a terminal envelope", async () => {
    for (const decision of ["accept", "reject"] as const) {
      const services = fakeServices();
      const res = await toolNamed("respond_negotiate", services).handler({
        negotiation_id: "neg_1",
        decision,
        message: "done",
      });
      expect(res.isError).toBeUndefined();
      expect(res.content).toEqual({ negotiation_id: "neg_1", decision, terminal: true });
    }
  });

  it("requires negotiation_id and message", async () => {
    const services = fakeServices();
    for (const input of [
      { decision: "accept", message: "m" },
      { negotiation_id: "neg_1", decision: "accept" },
    ]) {
      const res = await toolNamed("respond_negotiate", services).handler(input);
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe("negotiation_id and message required");
    }
    expect(services.mesh.respondNegotiate).not.toHaveBeenCalled();
  });

  it("rejects a decision outside the enum, naming the valid ones", async () => {
    const services = fakeServices();
    for (const decision of [undefined, "", "maybe", 42]) {
      const res = await toolNamed("respond_negotiate", services).handler({
        negotiation_id: "neg_1",
        decision,
        message: "m",
      });
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe("decision must be one of: counter, accept, reject");
    }
    expect(services.mesh.respondNegotiate).not.toHaveBeenCalled();
  });

  it("requires a counter_proposal when countering", async () => {
    const services = fakeServices();
    for (const counter_proposal of [undefined, "", 42]) {
      const res = await toolNamed("respond_negotiate", services).handler({
        negotiation_id: "neg_1",
        decision: "counter",
        message: "m",
        counter_proposal,
      });
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe("counter_proposal required when decision='counter'");
    }
    expect(services.mesh.respondNegotiate).not.toHaveBeenCalled();
  });

  it("does not require a counter_proposal for accept or reject", async () => {
    const services = fakeServices();
    const res = await toolNamed("respond_negotiate", services).handler({
      negotiation_id: "neg_1",
      decision: "accept",
      message: "m",
    });
    expect(res.isError).toBeUndefined();
  });

  it("surfaces max_rounds_exceeded from the server", async () => {
    const services = fakeServices({
      mesh: fakeMesh({
        respondNegotiate: vi.fn().mockRejectedValue(new Error("max_rounds_exceeded")),
      }),
    });
    const res = await toolNamed("respond_negotiate", services).handler({
      negotiation_id: "neg_1",
      decision: "counter",
      message: "m",
      counter_proposal: "c",
    });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("max_rounds_exceeded");
  });
});

// ── report_blocker ───────────────────────────────────────────────────────

describe("report_blocker handler", () => {
  it("marks the task blocked, then spawns the parent", async () => {
    const order: string[] = [];
    const taskService = {
      markBlocked: vi.fn(async () => {
        order.push("markBlocked");
      }),
    } as unknown as TaskService;
    const mesh = fakeMesh({
      reportBlocker: vi.fn(() => {
        order.push("reportBlocker");
      }),
    });
    const services = fakeServices({ taskService, mesh });

    const res = await toolNamed("report_blocker", services).handler({
      task_id: "task_1",
      description: "the API key is missing",
    });

    expect(res.content).toEqual({
      reported: true,
      parent_agent_id: "agent_parent",
      task_id: "task_1",
    });
    // The task has to be blocked before the parent is woken to look at it.
    expect(order).toEqual(["markBlocked", "reportBlocker"]);
    expect(taskService.markBlocked).toHaveBeenCalledWith(
      "task_1",
      CALLER,
      "the API key is missing",
    );
    expect(mesh.reportBlocker).toHaveBeenCalledWith(
      "agent_parent",
      CALLER,
      "task_1",
      "the API key is missing",
    );
  });

  it("refuses when the caller is top-level, without touching the task", async () => {
    const services = fakeServices({
      agentRepo: { findParent: vi.fn().mockResolvedValue(undefined) } as unknown as AgentRepository,
    });

    const res = await toolNamed("report_blocker", services).handler({
      task_id: "task_1",
      description: "stuck",
    });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("no_parent_to_block");
    expect(res.content.message).toContain("escalate_to_humans");
    expect(services.taskService.markBlocked).not.toHaveBeenCalled();
    expect(services.mesh.reportBlocker).not.toHaveBeenCalled();
  });

  it("requires task_id and description", async () => {
    const services = fakeServices();
    for (const input of [{}, { task_id: "task_1" }, { description: "stuck" }]) {
      const res = await toolNamed("report_blocker", services).handler(input);
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe("task_id and description required");
    }
    expect(services.agentRepo.findParent).not.toHaveBeenCalled();
  });

  it("does not spawn the parent when marking the task blocked fails", async () => {
    const services = fakeServices({
      taskService: {
        markBlocked: vi.fn().mockRejectedValue(new Error("task not found")),
      } as unknown as TaskService,
    });

    const res = await toolNamed("report_blocker", services).handler({
      task_id: "task_gone",
      description: "stuck",
    });
    expect(res.isError).toBe(true);
    expect(res.content).toEqual({ error: "task not found" });
    expect(services.mesh.reportBlocker).not.toHaveBeenCalled();
  });
});

// ── escalate_to_humans ───────────────────────────────────────────────────

describe("escalate_to_humans handler", () => {
  it("creates the escalation, unblocks the peer, then notifies", async () => {
    const order: string[] = [];
    const escalationService = {
      create: vi.fn(async () => {
        order.push("create");
        return { id: "esc_1", status: "open", negotiation_id: "neg_1" };
      }),
    } as unknown as EscalationService;
    const mesh = fakeMesh({
      unblockOnEscalate: vi.fn(() => {
        order.push("unblock");
      }),
    });
    const pool = {
      query: vi.fn(async () => {
        order.push("notify");
        return { rows: [] };
      }),
    } as unknown as Pool;
    const services = fakeServices({ escalationService, mesh, pool });

    const proposals = [{ title: "A", description: "do A" }];
    const res = await toolNamed("escalate_to_humans", services).handler({
      negotiation_id: "neg_1",
      summary: "we are stuck on X",
      proposals,
      open_questions: ["who owns Y?"],
    });

    expect(res.content).toEqual({
      escalation_id: "esc_1",
      status: "open",
      negotiation_id: "neg_1",
    });
    expect(order).toEqual(["create", "unblock", "notify"]);
    expect(escalationService.create).toHaveBeenCalledWith({
      negotiationId: "neg_1",
      callerAgentId: CALLER,
      summary: "we are stuck on X",
      proposals,
      openQuestions: ["who owns Y?"],
    });
    expect(mesh.unblockOnEscalate).toHaveBeenCalledWith("neg_1", "esc_1");
    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining("pg_notify"), ["esc_1"]);
  });

  it("requires negotiation_id and summary", async () => {
    const services = fakeServices();
    for (const input of [{}, { negotiation_id: "neg_1" }, { summary: "s" }]) {
      const res = await toolNamed("escalate_to_humans", services).handler(input);
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe("negotiation_id and summary required");
    }
    expect(services.escalationService.create).not.toHaveBeenCalled();
  });

  it("drops non-array proposals / open_questions rather than passing them through", async () => {
    const services = fakeServices();
    await toolNamed("escalate_to_humans", services).handler({
      negotiation_id: "neg_1",
      summary: "s",
      proposals: "just one",
      open_questions: { q: 1 },
    });
    expect(services.escalationService.create).toHaveBeenCalledWith(
      expect.objectContaining({ proposals: undefined, openQuestions: undefined }),
    );
  });

  it("filters non-string entries out of open_questions", async () => {
    const services = fakeServices();
    await toolNamed("escalate_to_humans", services).handler({
      negotiation_id: "neg_1",
      summary: "s",
      open_questions: ["real question", 42, null, "another"],
    });
    expect(services.escalationService.create).toHaveBeenCalledWith(
      expect.objectContaining({ openQuestions: ["real question", "another"] }),
    );
  });

  it("does not unblock the peer when the escalation row fails to create", async () => {
    const services = fakeServices({
      escalationService: {
        create: vi.fn().mockRejectedValue(new Error("negotiation already escalated")),
      } as unknown as EscalationService,
    });

    const res = await toolNamed("escalate_to_humans", services).handler({
      negotiation_id: "neg_1",
      summary: "s",
    });
    expect(res.isError).toBe(true);
    expect(res.content).toEqual({ error: "negotiation already escalated" });
    expect(services.mesh.unblockOnEscalate).not.toHaveBeenCalled();
    expect(services.pool.query).not.toHaveBeenCalled();
  });

  it("reports a failed pg_notify even though the escalation already landed", async () => {
    const services = fakeServices({
      pool: { query: vi.fn().mockRejectedValue(new Error("pg down")) } as unknown as Pool,
    });

    const res = await toolNamed("escalate_to_humans", services).handler({
      negotiation_id: "neg_1",
      summary: "s",
    });
    expect(res.isError).toBe(true);
    expect(res.content).toEqual({ error: "pg down" });
    // The peer was already unblocked — the escalation is real, only the
    // notify failed, so the agent should not retry blindly.
    expect(services.mesh.unblockOnEscalate).toHaveBeenCalled();
  });
});
