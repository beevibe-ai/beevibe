/**
 * `/chat` REST surface — unit tests with vitest fakes (no DB).
 *
 * `createChatRouter` closes over eight ports, so a bag of `vi.fn()`
 * repos plus a stub auth middleware reaches every handler branch:
 * the human gate, the no-primary-agent 404s, conversation listing and
 * soft-delete, history rehydration (including the runtime-mismatch
 * banner and the in-flight tail), and the POST turn path — validation,
 * idempotent replay, rate limiting, daemon-offline 503, resolver
 * timeout 504, and the onboarding flag flip.
 *
 * The pure helpers exported from `chat.ts` (`groupIntoConversations`,
 * `chainToMessages`, `failureMessageFor`) already have direct coverage
 * in `chat-internals.test.ts`; this suite pins the wire contract the
 * handlers build on top of them. `processResponse` runs for real —
 * its directive parsing is part of that contract.
 */
import express, { json } from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Agent,
  AgentRepository,
  Person,
  PersonRepository,
  Runtime,
  RuntimeRepository,
  Session,
  SessionRepository,
} from "@beevibe/core";
import type { DispatchService } from "@beevibe/core/services/dispatch-service";
import { ChatRateLimiter } from "./chat-rate-limit.js";
import type { ChatResolver } from "./../runtime/chat-resolver.js";
import type { DaemonHub } from "./../runtime/hub.js";
import { createChatRouter, type ChatRoutesDeps } from "./chat.js";

// ── Fixtures ─────────────────────────────────────────────────────────────

const PERSON = "person_alice";
const TEAM_AGENT = "agent_alicesteam";

function fakeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: TEAM_AGENT,
    name: "Alice's Team",
    owner_id: PERSON,
    hierarchy_level: "team",
    runtime_config: { type: "claude" },
    created_at: new Date("2026-01-01T00:00:00Z"),
    updated_at: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  } as Agent;
}

function fakePerson(overrides: Partial<Person> = {}): Person {
  return {
    id: PERSON,
    name: "Alice",
    email: "alice@example.com",
    created_at: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  } as Person;
}

function fakeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: "sess_aaaaaaaaaaaa",
    agent_id: TEAM_AGENT,
    type: "chat",
    status: "succeeded",
    intent: "hello",
    created_at: new Date("2026-01-02T00:00:00Z"),
    updated_at: new Date("2026-01-02T00:00:00Z"),
    ...overrides,
  } as Session;
}

/**
 * Stand-in for `createAuthMiddleware`. The real one resolves a bv_
 * token against Postgres; these tests only care about the caller shape
 * `requireHuman` gates on, so the source is set per-app.
 */
function stubAuth(source: "human" | "agent" | "none") {
  return (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    if (source === "human") {
      req.caller = {
        source: "human",
        agentId: TEAM_AGENT,
        hierarchyLevel: "team",
        personId: PERSON,
      };
    } else if (source === "agent") {
      req.caller = { source: "agent", agentId: TEAM_AGENT, hierarchyLevel: "ic" };
    }
    next();
  };
}

type Ports = {
  agentRepo: { findTopLevelForOwner: ReturnType<typeof vi.fn> };
  personRepo: { findById: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> };
  runtimeRepo: { findById: ReturnType<typeof vi.fn> };
  sessionRepo: {
    findById: ReturnType<typeof vi.fn>;
    listChatForAgent: ReturnType<typeof vi.fn>;
    softDeleteChatChain: ReturnType<typeof vi.fn>;
  };
  dispatchService: { dispatchTask: ReturnType<typeof vi.fn> };
  chatResolver: { register: ReturnType<typeof vi.fn> };
  hub: { isOnline: ReturnType<typeof vi.fn> };
};

function makePorts(): Ports {
  return {
    agentRepo: { findTopLevelForOwner: vi.fn().mockResolvedValue(fakeAgent()) },
    personRepo: {
      findById: vi.fn().mockResolvedValue(fakePerson({ onboarding_completed_at: new Date() })),
      update: vi.fn().mockResolvedValue(undefined),
    },
    runtimeRepo: { findById: vi.fn().mockResolvedValue(undefined) },
    sessionRepo: {
      findById: vi.fn().mockResolvedValue(undefined),
      listChatForAgent: vi.fn().mockResolvedValue([]),
      softDeleteChatChain: vi.fn().mockResolvedValue(0),
    },
    dispatchService: {
      dispatchTask: vi
        .fn()
        .mockResolvedValue({ session: fakeSession({ status: "pending" }), runtime_id: null }),
    },
    chatResolver: {
      register: vi.fn().mockResolvedValue(fakeSession({ result_summary: "hi there" })),
    },
    hub: { isOnline: vi.fn().mockReturnValue(true) },
  };
}

function makeApp(ports: Ports, source: "human" | "agent" | "none" = "human", rateLimiter?: ChatRateLimiter) {
  const app = express();
  app.use(json());
  app.use(
    "/chat",
    createChatRouter({
      authMiddleware: stubAuth(source),
      agentRepo: ports.agentRepo as unknown as AgentRepository,
      personRepo: ports.personRepo as unknown as PersonRepository,
      runtimeRepo: ports.runtimeRepo as unknown as RuntimeRepository,
      sessionRepo: ports.sessionRepo as unknown as SessionRepository,
      dispatchService: ports.dispatchService as unknown as DispatchService,
      chatResolver: ports.chatResolver as unknown as ChatResolver,
      hub: ports.hub as unknown as DaemonHub,
      ...(rateLimiter ? { rateLimiter } : {}),
    } satisfies ChatRoutesDeps),
  );
  return app;
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── auth gate ────────────────────────────────────────────────────────────

describe("human gate", () => {
  it.each([
    ["GET", "/chat"],
    ["GET", "/chat/conversations"],
    ["POST", "/chat"],
  ] as const)("%s %s rejects a non-human caller with 403", async (method, path) => {
    const app = makeApp(makePorts(), "agent");
    const res =
      method === "GET" ? await request(app).get(path) : await request(app).post(path).send({ message: "hi" });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("human_required");
  });

  it("DELETE /chat/conversations/:headId rejects a non-human caller", async () => {
    const res = await request(makeApp(makePorts(), "agent")).delete("/chat/conversations/sess_x");
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("human_required");
  });
});

// ── GET /chat/conversations ──────────────────────────────────────────────

describe("GET /chat/conversations", () => {
  it("returns an empty list when the caller has no primary agent", async () => {
    const ports = makePorts();
    ports.agentRepo.findTopLevelForOwner.mockResolvedValue(undefined);
    const res = await request(makeApp(ports)).get("/chat/conversations");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, conversations: [] });
    // No agent → no history query at all.
    expect(ports.sessionRepo.listChatForAgent).not.toHaveBeenCalled();
  });

  it("summarizes each chain with title, turn count and last preview", async () => {
    const ports = makePorts();
    ports.sessionRepo.listChatForAgent.mockResolvedValue([
      fakeSession({ id: "sess_head00000", intent: "deploy the api", created_at: new Date("2026-02-01T10:00:00Z") }),
      fakeSession({
        id: "sess_tail00000",
        prior_session_id: "sess_head00000",
        intent: "and roll it back",
        result_summary: "rolled back to v1.2",
        created_at: new Date("2026-02-01T10:05:00Z"),
      }),
    ]);
    const res = await request(makeApp(ports)).get("/chat/conversations");
    expect(res.status).toBe(200);
    expect(res.body.conversations).toHaveLength(1);
    expect(res.body.conversations[0]).toMatchObject({
      head_id: "sess_head00000",
      title: "deploy the api",
      turn_count: 2,
      last_at: "2026-02-01T10:05:00.000Z",
      last_preview: "rolled back to v1.2",
    });
  });

  it("falls back to error, then intent, when a turn has no result_summary", async () => {
    const ports = makePorts();
    ports.sessionRepo.listChatForAgent.mockResolvedValue([
      fakeSession({ id: "sess_err000000", status: "failed", error: "boom", intent: "do it" }),
      fakeSession({ id: "sess_pend00000", status: "pending", intent: "pending intent" }),
    ]);
    const res = await request(makeApp(ports)).get("/chat/conversations");
    const byHead = Object.fromEntries(
      res.body.conversations.map((c: { head_id: string; last_preview: string }) => [c.head_id, c.last_preview]),
    );
    expect(byHead["sess_err000000"]).toBe("boom");
    expect(byHead["sess_pend00000"]).toBe("pending intent");
  });

  it("collapses whitespace and ellipsizes a long preview", async () => {
    const ports = makePorts();
    ports.sessionRepo.listChatForAgent.mockResolvedValue([
      fakeSession({ result_summary: "a\n\n  b" + " c".repeat(200) }),
    ]);
    const res = await request(makeApp(ports)).get("/chat/conversations");
    const preview: string = res.body.conversations[0].last_preview;
    expect(preview).toHaveLength(140);
    expect(preview.endsWith("…")).toBe(true);
    expect(preview.startsWith("a b c")).toBe(true);
  });
});

// ── DELETE /chat/conversations/:headId ───────────────────────────────────

describe("DELETE /chat/conversations/:headId", () => {
  it("soft-deletes the chain scoped to the caller's agent", async () => {
    const ports = makePorts();
    ports.sessionRepo.softDeleteChatChain.mockResolvedValue(3);
    const res = await request(makeApp(ports)).delete("/chat/conversations/sess_head00000");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, deleted: 3 });
    expect(ports.sessionRepo.softDeleteChatChain).toHaveBeenCalledWith("sess_head00000", TEAM_AGENT);
  });

  it("is idempotent — re-deleting an already-deleted chain still returns 200", async () => {
    const ports = makePorts();
    ports.sessionRepo.softDeleteChatChain.mockResolvedValue(0);
    const res = await request(makeApp(ports)).delete("/chat/conversations/sess_head00000");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, deleted: 0 });
  });

  it("404s when the caller has no primary agent", async () => {
    const ports = makePorts();
    ports.agentRepo.findTopLevelForOwner.mockResolvedValue(undefined);
    const res = await request(makeApp(ports)).delete("/chat/conversations/sess_head00000");
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("agent_not_found");
    expect(ports.sessionRepo.softDeleteChatChain).not.toHaveBeenCalled();
  });

  it("surfaces a repo failure as a 500 rather than hanging the socket", async () => {
    const ports = makePorts();
    ports.sessionRepo.softDeleteChatChain.mockRejectedValue(new Error("pg down"));
    const res = await request(makeApp(ports)).delete("/chat/conversations/sess_head00000");
    expect(res.status).toBe(500);
  });
});

// ── GET /chat ────────────────────────────────────────────────────────────

describe("GET /chat", () => {
  it("returns a null agent and empty history when none is provisioned", async () => {
    const ports = makePorts();
    ports.agentRepo.findTopLevelForOwner.mockResolvedValue(undefined);
    const res = await request(makeApp(ports)).get("/chat");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      agent: null,
      messages: [],
      prior_session_id: null,
      conversation_id: null,
    });
  });

  it("returns the agent with an empty chain when there is no chat history", async () => {
    const res = await request(makeApp(makePorts())).get("/chat");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      agent: { id: TEAM_AGENT, name: "Alice's Team", hierarchy: "team" },
      messages: [],
      prior_session_id: null,
      conversation_id: null,
    });
  });

  it("rehydrates the most recent chain as user + agent bubbles", async () => {
    const ports = makePorts();
    ports.sessionRepo.listChatForAgent.mockResolvedValue([
      fakeSession({ id: "sess_head00000", intent: "ping", result_summary: "pong" }),
    ]);
    const res = await request(makeApp(ports)).get("/chat");
    expect(res.body.conversation_id).toBe("sess_head00000");
    expect(res.body.prior_session_id).toBe("sess_head00000");
    expect(res.body.messages.map((m: { role: string; content: string }) => [m.role, m.content])).toEqual([
      ["user", "ping"],
      ["agent", "pong"],
    ]);
    expect(ports.sessionRepo.listChatForAgent).toHaveBeenCalledWith(TEAM_AGENT, 400);
  });

  it("renders a failed turn in history with the friendly failure message", async () => {
    const ports = makePorts();
    ports.sessionRepo.listChatForAgent.mockResolvedValue([
      fakeSession({
        id: "sess_head00000",
        intent: "deploy",
        status: "failed",
        error: "permission denied",
        result_summary: undefined,
      }),
    ]);
    const res = await request(makeApp(ports)).get("/chat");
    expect(res.body.messages.map((m: { role: string; content: string }) => [m.role, m.content])).toEqual([
      ["user", "deploy"],
      ["agent", "permission denied"],
    ]);
  });

  it("selects the chain named by ?c= instead of the most recent", async () => {
    const ports = makePorts();
    ports.sessionRepo.listChatForAgent.mockResolvedValue([
      fakeSession({ id: "sess_old000000", intent: "older", result_summary: "a", created_at: new Date("2026-01-01T00:00:00Z") }),
      fakeSession({ id: "sess_new000000", intent: "newer", result_summary: "b", created_at: new Date("2026-03-01T00:00:00Z") }),
    ]);
    const res = await request(makeApp(ports)).get("/chat?c=sess_old000000");
    expect(res.body.conversation_id).toBe("sess_old000000");
    expect(res.body.messages[0].content).toBe("older");
  });

  it("returns the empty state (not 404) when ?c= names an unknown conversation", async () => {
    const ports = makePorts();
    ports.sessionRepo.listChatForAgent.mockResolvedValue([fakeSession({ id: "sess_head00000" })]);
    const res = await request(makeApp(ports)).get("/chat?c=sess_nonexistent");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      agent: { id: TEAM_AGENT },
      messages: [],
      prior_session_id: null,
      conversation_id: null,
    });
  });

  it("surfaces in_flight_session_id while the tail turn is still running", async () => {
    const ports = makePorts();
    ports.sessionRepo.listChatForAgent.mockResolvedValue([
      fakeSession({ id: "sess_run000000", status: "running", intent: "working on it" }),
    ]);
    const res = await request(makeApp(ports)).get("/chat");
    expect(res.body.in_flight_session_id).toBe("sess_run000000");
  });

  it("omits in_flight_session_id once the tail turn is settled", async () => {
    const ports = makePorts();
    ports.sessionRepo.listChatForAgent.mockResolvedValue([
      fakeSession({ id: "sess_done00000", status: "succeeded", result_summary: "done" }),
    ]);
    const res = await request(makeApp(ports)).get("/chat");
    expect(res.body.in_flight_session_id).toBeUndefined();
  });

  it("flags a runtime mismatch when the chain is pinned to another CLI", async () => {
    const ports = makePorts();
    ports.sessionRepo.listChatForAgent.mockResolvedValue([
      fakeSession({ id: "sess_head00000", runtime_id: "rt_1", result_summary: "ok" }),
    ]);
    ports.runtimeRepo.findById.mockResolvedValue({ id: "rt_1", cli: "codex" } as Runtime);
    const res = await request(makeApp(ports)).get("/chat");
    expect(res.body.runtime_mismatch).toEqual({ pinned_cli: "codex", current_cli: "claude" });
  });

  it("omits the mismatch when the pinned CLI matches the agent's current one", async () => {
    const ports = makePorts();
    ports.sessionRepo.listChatForAgent.mockResolvedValue([
      fakeSession({ id: "sess_head00000", runtime_id: "rt_1", result_summary: "ok" }),
    ]);
    ports.runtimeRepo.findById.mockResolvedValue({ id: "rt_1", cli: "claude" } as Runtime);
    const res = await request(makeApp(ports)).get("/chat");
    expect(res.body.runtime_mismatch).toBeUndefined();
  });

  it("omits the mismatch when the pinned runtime row is gone or has an unknown cli", async () => {
    const ports = makePorts();
    ports.sessionRepo.listChatForAgent.mockResolvedValue([
      fakeSession({ id: "sess_head00000", runtime_id: "rt_gone", result_summary: "ok" }),
    ]);
    ports.runtimeRepo.findById.mockResolvedValue(undefined);
    expect((await request(makeApp(ports)).get("/chat")).body.runtime_mismatch).toBeUndefined();

    ports.runtimeRepo.findById.mockResolvedValue({ id: "rt_gone", cli: "wat" } as unknown as Runtime);
    expect((await request(makeApp(ports)).get("/chat")).body.runtime_mismatch).toBeUndefined();
  });

  it("skips the runtime lookup entirely for an unpinned chain", async () => {
    const ports = makePorts();
    ports.sessionRepo.listChatForAgent.mockResolvedValue([
      fakeSession({ id: "sess_head00000", result_summary: "ok" }),
    ]);
    await request(makeApp(ports)).get("/chat");
    expect(ports.runtimeRepo.findById).not.toHaveBeenCalled();
  });

  it("truncates a long chain to the most recent turns", async () => {
    const ports = makePorts();
    // 40 chained turns; the handler keeps the last ceil(50/2) = 25.
    const sessions = Array.from({ length: 40 }, (_, i) =>
      fakeSession({
        id: `sess_${String(i).padStart(12, "0")}`,
        ...(i > 0 ? { prior_session_id: `sess_${String(i - 1).padStart(12, "0")}` } : {}),
        intent: `turn ${i}`,
        result_summary: `reply ${i}`,
        created_at: new Date(Date.UTC(2026, 0, 1, 0, i)),
      }),
    );
    ports.sessionRepo.listChatForAgent.mockResolvedValue(sessions);
    const res = await request(makeApp(ports)).get("/chat");
    // 25 sessions × (user + agent) bubbles.
    expect(res.body.messages).toHaveLength(50);
    expect(res.body.messages[0].content).toBe("turn 15");
    // The chain head id is preserved even though its turn was trimmed.
    expect(res.body.conversation_id).toBe("sess_000000000000");
    expect(res.body.prior_session_id).toBe("sess_000000000039");
  });
});

// ── POST /chat — validation ──────────────────────────────────────────────

describe("POST /chat validation", () => {
  it.each([[{}], [{ message: "" }], [{ message: "   " }], [{ message: 42 }]])(
    "400s on a missing or blank message: %j",
    async (body) => {
      const ports = makePorts();
      const res = await request(makeApp(ports)).post("/chat").send(body);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("message_required");
      expect(ports.dispatchService.dispatchTask).not.toHaveBeenCalled();
    },
  );

  it("404s when the caller has no primary agent", async () => {
    const ports = makePorts();
    ports.agentRepo.findTopLevelForOwner.mockResolvedValue(undefined);
    const res = await request(makeApp(ports)).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("no_primary_agent");
  });
});

// ── POST /chat — dispatch + response shape ───────────────────────────────

describe("POST /chat turn", () => {
  it("dispatches a fresh turn and returns the agent's visible reply", async () => {
    const ports = makePorts();
    ports.chatResolver.register.mockResolvedValue(
      fakeSession({ id: "sess_new000000", result_summary: "all done" }),
    );
    const res = await request(makeApp(ports)).post("/chat").send({ message: "  ship it  " });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      agent: { id: TEAM_AGENT, name: "Alice's Team", hierarchy: "team" },
      session_id: "sess_new000000",
      response: "all done",
      status: "succeeded",
    });
    // Message is trimmed, and a turn with no prior is dispatched as fresh.
    expect(ports.dispatchService.dispatchTask).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: TEAM_AGENT, intent: "ship it", type: "chat", reason: { kind: "fresh" } }),
    );
  });

  it("passes prior_session_id through as a chat_continuation resume reason", async () => {
    const ports = makePorts();
    await request(makeApp(ports)).post("/chat").send({ message: "and now?", prior_session_id: "sess_prior00000" });
    expect(ports.dispatchService.dispatchTask).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: { kind: "chat_continuation", prior_session_id: "sess_prior00000" },
      }),
    );
  });

  it("forwards a well-formed caller session_id as the override", async () => {
    const ports = makePorts();
    await request(makeApp(ports)).post("/chat").send({ message: "hi", session_id: "sess_abc123def456" });
    expect(ports.dispatchService.dispatchTask).toHaveBeenCalledWith(
      expect.objectContaining({ sessionIdOverride: "sess_abc123def456" }),
    );
  });

  it("ignores a malformed session_id rather than trusting it", async () => {
    const ports = makePorts();
    await request(makeApp(ports)).post("/chat").send({ message: "hi", session_id: "not-a-session" });
    expect(ports.sessionRepo.findById).not.toHaveBeenCalled();
    expect(ports.dispatchService.dispatchTask).toHaveBeenCalledWith(
      expect.objectContaining({ sessionIdOverride: undefined }),
    );
  });

  it("renders a failed turn with the friendly failure message, not a bare exit", async () => {
    const ports = makePorts();
    ports.chatResolver.register.mockResolvedValue(
      fakeSession({ status: "failed", error: "context deadline exceeded", result_summary: undefined }),
    );
    const res = await request(makeApp(ports)).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("failed");
    expect(res.body.response).toBe("context deadline exceeded");
  });

  it("extracts directives from the reply into the wire contract", async () => {
    const ports = makePorts();
    ports.chatResolver.register.mockResolvedValue(
      fakeSession({
        result_summary: 'Done.\n<open_view path="/tasks" label="Tasks" />',
      }),
    );
    const res = await request(makeApp(ports)).post("/chat").send({ message: "hi" });
    expect(res.body.response).toBe("Done.");
    expect(res.body.open_view).toEqual({ path: "/tasks", label: "Tasks" });
  });

  it("surfaces a dispatch failure as a 500 and frees the rate-limit slot", async () => {
    const ports = makePorts();
    ports.dispatchService.dispatchTask.mockRejectedValue(new Error("no runtime"));
    const limiter = new ChatRateLimiter({ maxConcurrent: 1 });
    const app = makeApp(ports, "human", limiter);
    expect((await request(app).post("/chat").send({ message: "hi" })).status).toBe(500);
    // Slot was released, so a second turn is not rejected as concurrent.
    ports.dispatchService.dispatchTask.mockResolvedValue({
      session: fakeSession({ status: "pending" }),
      runtime_id: null,
    });
    expect((await request(app).post("/chat").send({ message: "hi" })).status).toBe(200);
  });
});

// ── POST /chat — idempotent replay ───────────────────────────────────────

describe("POST /chat idempotent replay", () => {
  it("replays a settled turn instead of spawning another subprocess", async () => {
    const ports = makePorts();
    ports.sessionRepo.findById.mockResolvedValue(
      fakeSession({ id: "sess_abc123def456", status: "succeeded", result_summary: "cached reply" }),
    );
    const res = await request(makeApp(ports)).post("/chat").send({ message: "hi", session_id: "sess_abc123def456" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ response: "cached reply", replayed: true, status: "succeeded" });
    expect(ports.dispatchService.dispatchTask).not.toHaveBeenCalled();
  });

  it("replays a failed turn with the friendly failure message", async () => {
    const ports = makePorts();
    ports.sessionRepo.findById.mockResolvedValue(
      fakeSession({ id: "sess_abc123def456", status: "failed", error: "it broke", result_summary: undefined }),
    );
    const res = await request(makeApp(ports)).post("/chat").send({ message: "hi", session_id: "sess_abc123def456" });
    expect(res.body).toMatchObject({ status: "failed", response: "it broke", replayed: true });
    expect(ports.dispatchService.dispatchTask).not.toHaveBeenCalled();
  });

  it("409s when the session is still running", async () => {
    const ports = makePorts();
    ports.sessionRepo.findById.mockResolvedValue(fakeSession({ id: "sess_abc123def456", status: "running" }));
    const res = await request(makeApp(ports)).post("/chat").send({ message: "hi", session_id: "sess_abc123def456" });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("session_in_flight");
    expect(ports.dispatchService.dispatchTask).not.toHaveBeenCalled();
  });

  it("403s when the session id collides with another caller's session", async () => {
    const ports = makePorts();
    ports.sessionRepo.findById.mockResolvedValue(
      fakeSession({ id: "sess_abc123def456", agent_id: "agent_someoneelse" }),
    );
    const res = await request(makeApp(ports)).post("/chat").send({ message: "hi", session_id: "sess_abc123def456" });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("session_belongs_to_other_caller");
    expect(ports.dispatchService.dispatchTask).not.toHaveBeenCalled();
  });

  it("falls through to a live run when the id is unknown or not a chat session", async () => {
    const ports = makePorts();
    ports.sessionRepo.findById.mockResolvedValue(undefined);
    expect(
      (await request(makeApp(ports)).post("/chat").send({ message: "hi", session_id: "sess_abc123def456" })).status,
    ).toBe(200);
    expect(ports.dispatchService.dispatchTask).toHaveBeenCalledTimes(1);

    const other = makePorts();
    other.sessionRepo.findById.mockResolvedValue(fakeSession({ id: "sess_abc123def456", type: "task" }));
    expect(
      (await request(makeApp(other)).post("/chat").send({ message: "hi", session_id: "sess_abc123def456" })).status,
    ).toBe(200);
    expect(other.dispatchService.dispatchTask).toHaveBeenCalledTimes(1);
  });

  it("falls through to a live run for a pending row (claim never landed)", async () => {
    const ports = makePorts();
    ports.sessionRepo.findById.mockResolvedValue(fakeSession({ id: "sess_abc123def456", status: "pending" }));
    const res = await request(makeApp(ports)).post("/chat").send({ message: "hi", session_id: "sess_abc123def456" });
    expect(res.status).toBe(200);
    expect(res.body.replayed).toBeUndefined();
    expect(ports.dispatchService.dispatchTask).toHaveBeenCalledTimes(1);
  });
});

// ── POST /chat — rate limiting ───────────────────────────────────────────

describe("POST /chat rate limiting", () => {
  it("429s a second concurrent turn with turn_in_flight and Retry-After", async () => {
    const ports = makePorts();
    let release!: () => void;
    // Resolves once the first turn is parked inside the resolver, so the
    // second request below is guaranteed to race against a held slot.
    let entered!: () => void;
    const inResolver = new Promise<void>((r) => { entered = r; });
    // Hold the first turn open inside the resolver so its slot stays taken.
    ports.chatResolver.register.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve(fakeSession({ result_summary: "ok" }));
          entered();
        }),
    );
    const app = makeApp(ports, "human", new ChatRateLimiter({ maxConcurrent: 1 }));
    // `.then()` is what actually fires a supertest request; without it the
    // first turn would never reach the resolver.
    const first = request(app).post("/chat").send({ message: "one" }).then((r) => r);
    await inResolver;

    const second = await request(app).post("/chat").send({ message: "two" });
    expect(second.status).toBe(429);
    expect(second.body.error).toBe("turn_in_flight");
    expect(second.headers["retry-after"]).toBeDefined();
    expect(second.body.retry_after_ms).toBeGreaterThan(0);

    release();
    await first;
  });

  it("429s with rate_limited once the sliding window is exhausted", async () => {
    const ports = makePorts();
    const limiter = new ChatRateLimiter({ maxConcurrent: 5, maxPerWindow: 2, windowMs: 60_000, now: () => 1_000 });
    const app = makeApp(ports, "human", limiter);
    expect((await request(app).post("/chat").send({ message: "a" })).status).toBe(200);
    expect((await request(app).post("/chat").send({ message: "b" })).status).toBe(200);
    const third = await request(app).post("/chat").send({ message: "c" });
    expect(third.status).toBe(429);
    expect(third.body.error).toBe("rate_limited");
    expect(ports.dispatchService.dispatchTask).toHaveBeenCalledTimes(2);
  });

  it("checks the replay cache before spending a rate-limit slot", async () => {
    const ports = makePorts();
    ports.sessionRepo.findById.mockResolvedValue(
      fakeSession({ id: "sess_abc123def456", status: "succeeded", result_summary: "cached" }),
    );
    const limiter = new ChatRateLimiter({ maxConcurrent: 5, maxPerWindow: 1, windowMs: 60_000, now: () => 1_000 });
    const app = makeApp(ports, "human", limiter);
    // Two replays of the same settled turn; neither should consume the
    // single windowed slot, so a real turn afterwards still gets through.
    expect((await request(app).post("/chat").send({ message: "hi", session_id: "sess_abc123def456" })).body.replayed).toBe(true);
    expect((await request(app).post("/chat").send({ message: "hi", session_id: "sess_abc123def456" })).body.replayed).toBe(true);
    ports.sessionRepo.findById.mockResolvedValue(undefined);
    expect((await request(app).post("/chat").send({ message: "real turn" })).status).toBe(200);
  });
});

// ── POST /chat — daemon offline + timeout ────────────────────────────────

describe("POST /chat daemon reachability", () => {
  it("503s when the dispatched session is bound to an offline daemon", async () => {
    const ports = makePorts();
    ports.dispatchService.dispatchTask.mockResolvedValue({
      session: fakeSession({ status: "pending" }),
      runtime_id: "rt_offline",
    });
    ports.hub.isOnline.mockReturnValue(false);
    const res = await request(makeApp(ports)).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(503);
    expect(res.body.error).toBe("agent_offline");
    expect(ports.hub.isOnline).toHaveBeenCalledWith("rt_offline");
    // Never waited on the resolver — the user gets the error immediately.
    expect(ports.chatResolver.register).not.toHaveBeenCalled();
  });

  it("proceeds for a null-runtime session even with no daemon online", async () => {
    const ports = makePorts();
    ports.hub.isOnline.mockReturnValue(false);
    const res = await request(makeApp(ports)).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(200);
    expect(ports.chatResolver.register).toHaveBeenCalledTimes(1);
  });

  it("504s when the resolver times out waiting for the turn", async () => {
    const ports = makePorts();
    ports.chatResolver.register.mockRejectedValue(new Error("chat resolver timeout after 90000ms"));
    const res = await request(makeApp(ports)).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(504);
    expect(res.body).toMatchObject({ error: "chat_turn_timeout", timeout_ms: 90_000 });
  });

  it("500s on a non-timeout resolver rejection", async () => {
    const ports = makePorts();
    ports.chatResolver.register.mockRejectedValue(new Error("resolver collision"));
    const res = await request(makeApp(ports)).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(500);
  });

  it("frees the rate-limit slot after a timeout so the user can retry", async () => {
    const ports = makePorts();
    ports.chatResolver.register.mockRejectedValueOnce(new Error("chat resolver timeout after 90000ms"));
    const app = makeApp(ports, "human", new ChatRateLimiter({ maxConcurrent: 1 }));
    expect((await request(app).post("/chat").send({ message: "hi" })).status).toBe(504);
    expect((await request(app).post("/chat").send({ message: "hi again" })).status).toBe(200);
  });
});

// ── POST /chat — onboarding flag ─────────────────────────────────────────

describe("POST /chat onboarding flip", () => {
  it("stamps onboarding_completed_at on the first successful turn", async () => {
    const ports = makePorts();
    ports.personRepo.findById.mockResolvedValue(fakePerson({ onboarding_completed_at: undefined }));
    await request(makeApp(ports)).post("/chat").send({ message: "hi" });
    expect(ports.personRepo.update).toHaveBeenCalledWith(
      PERSON,
      expect.objectContaining({ onboarding_completed_at: expect.any(Date) }),
    );
  });

  it("leaves the flag alone when the turn failed", async () => {
    const ports = makePorts();
    ports.personRepo.findById.mockResolvedValue(fakePerson({ onboarding_completed_at: undefined }));
    ports.chatResolver.register.mockResolvedValue(fakeSession({ status: "failed", error: "nope" }));
    await request(makeApp(ports)).post("/chat").send({ message: "hi" });
    expect(ports.personRepo.update).not.toHaveBeenCalled();
  });

  it("does not re-stamp a person who already finished onboarding", async () => {
    const ports = makePorts();
    await request(makeApp(ports)).post("/chat").send({ message: "hi" });
    expect(ports.personRepo.update).not.toHaveBeenCalled();
  });

  it("still answers the turn when the flag write fails", async () => {
    const ports = makePorts();
    ports.personRepo.findById.mockResolvedValue(fakePerson({ onboarding_completed_at: undefined }));
    ports.personRepo.update.mockRejectedValue(new Error("pg down"));
    const res = await request(makeApp(ports)).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });
});
