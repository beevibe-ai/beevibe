/**
 * Tests for the /chat router's HTTP surface.
 *
 * `chat-internals.test.ts` covers the exported pure helpers
 * (`groupIntoConversations`, `failureMessageFor`, `chainToMessages`).
 * This file covers the four handlers around them, which hold the
 * product's most load-bearing branching: the idempotent-replay ladder,
 * the rate-limit gate, the daemon-offline check, the resolver
 * timeout/error split, and the runtime-mismatch surfacing on GET.
 *
 * Every collaborator on `ChatRoutesDeps` is injected, so the router
 * mounts against a bare Express app with stub repos — no database and
 * no subprocess.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express, { json, type RequestHandler } from "express";
import request from "supertest";
import { createChatRouter } from "./chat.js";
import { ChatRateLimiter } from "./chat-rate-limit.js";

const PERSON = "per_alice";
const AGENT = { id: "agt_team", name: "Team", hierarchy_level: "team" };

/** Auth middleware stand-in — attaches whatever caller the test wants. */
function callerAs(caller: unknown): RequestHandler {
  return (req, _res, next) => {
    if (caller !== null) (req as { caller?: unknown }).caller = caller;
    next();
  };
}

const humanCaller = { source: "human", personId: PERSON };
const agentCaller = { source: "agent", personId: PERSON, agentId: "agt_1" };

interface Stubs {
  findTopLevelForOwner: ReturnType<typeof vi.fn>;
  personFindById: ReturnType<typeof vi.fn>;
  personUpdate: ReturnType<typeof vi.fn>;
  runtimeFindById: ReturnType<typeof vi.fn>;
  listChatForAgent: ReturnType<typeof vi.fn>;
  softDeleteChatChain: ReturnType<typeof vi.fn>;
  sessionFindById: ReturnType<typeof vi.fn>;
  dispatchTask: ReturnType<typeof vi.fn>;
  register: ReturnType<typeof vi.fn>;
  isOnline: ReturnType<typeof vi.fn>;
  rateLimiter: ChatRateLimiter;
}

function makeApp(
  opts: {
    caller?: unknown;
    agent?: Record<string, unknown> | null;
    rateLimiter?: ChatRateLimiter;
  } = {},
): { app: express.Express } & Stubs {
  const agent =
    opts.agent === undefined
      ? { ...AGENT, runtime_config: { type: "claude" } }
      : opts.agent;

  const findTopLevelForOwner = vi.fn().mockResolvedValue(agent);
  const personFindById = vi.fn().mockResolvedValue({
    id: PERSON,
    onboarding_completed_at: new Date("2026-01-01T00:00:00Z"),
  });
  const personUpdate = vi.fn().mockResolvedValue(undefined);
  const runtimeFindById = vi.fn().mockResolvedValue(undefined);
  const listChatForAgent = vi.fn().mockResolvedValue([]);
  const softDeleteChatChain = vi.fn().mockResolvedValue(0);
  const sessionFindById = vi.fn().mockResolvedValue(undefined);
  const dispatchTask = vi.fn();
  const register = vi.fn();
  const isOnline = vi.fn().mockReturnValue(true);
  // maxPerWindow high enough that only the tests that mean to trip the
  // limiter trip it.
  const rateLimiter = opts.rateLimiter ?? new ChatRateLimiter({ maxPerWindow: 1000 });

  const router = createChatRouter({
    authMiddleware: callerAs(opts.caller === undefined ? humanCaller : opts.caller),
    agentRepo: { findTopLevelForOwner } as never,
    personRepo: { findById: personFindById, update: personUpdate } as never,
    runtimeRepo: { findById: runtimeFindById } as never,
    sessionRepo: {
      listChatForAgent,
      softDeleteChatChain,
      findById: sessionFindById,
    } as never,
    dispatchService: { dispatchTask } as never,
    chatResolver: { register } as never,
    hub: { isOnline } as never,
    rateLimiter,
  });

  const app = express();
  app.use(json());
  app.use("/chat", router);

  return {
    app,
    findTopLevelForOwner,
    personFindById,
    personUpdate,
    runtimeFindById,
    listChatForAgent,
    softDeleteChatChain,
    sessionFindById,
    dispatchTask,
    register,
    isOnline,
    rateLimiter,
  };
}

/** Chat session row as `listChatForAgent` returns it. */
function row(
  id: string,
  over: Partial<{
    prior_session_id: string;
    intent: string;
    result_summary: string;
    status: string;
    error: string;
    created_at: Date;
    runtime_id: string;
  }> = {},
) {
  return {
    id,
    intent: `msg ${id}`,
    status: "succeeded",
    created_at: new Date("2026-01-01T00:00:00Z"),
    ...over,
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("GET /chat/conversations", () => {
  it("rejects a non-human caller with 403", async () => {
    const { app } = makeApp({ caller: agentCaller });
    const res = await request(app).get("/chat/conversations");
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("human_required");
  });

  it("returns an empty list when the caller has no primary agent", async () => {
    const { app, listChatForAgent } = makeApp({ agent: null });
    const res = await request(app).get("/chat/conversations");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, conversations: [] });
    // Short-circuits before touching the session repo.
    expect(listChatForAgent).not.toHaveBeenCalled();
  });

  it("summarizes each chain with title, turn count, last activity and preview", async () => {
    const { app, listChatForAgent } = makeApp();
    listChatForAgent.mockResolvedValue([
      row("sess_head", {
        intent: "first question",
        created_at: new Date("2026-02-01T10:00:00Z"),
      }),
      row("sess_tail", {
        prior_session_id: "sess_head",
        intent: "follow up",
        result_summary: "the answer",
        created_at: new Date("2026-02-01T10:05:00Z"),
      }),
    ]);

    const res = await request(app).get("/chat/conversations");
    expect(res.status).toBe(200);
    expect(res.body.conversations).toEqual([
      {
        head_id: "sess_head",
        title: "first question",
        turn_count: 2,
        last_at: "2026-02-01T10:05:00.000Z",
        last_preview: "the answer",
      },
    ]);
  });

  it("truncates a long first message into the thread title", async () => {
    const { app, listChatForAgent } = makeApp();
    const long = "x".repeat(200);
    listChatForAgent.mockResolvedValue([row("sess_a", { intent: long })]);

    const res = await request(app).get("/chat/conversations");
    // CHAT_THREAD_TITLE_MAX is 80.
    expect(res.body.conversations[0].title.length).toBeLessThanOrEqual(80);
    expect(res.body.conversations[0].title).not.toBe(long);
  });

  it("strips directive markup out of the preview", async () => {
    const { app, listChatForAgent } = makeApp();
    listChatForAgent.mockResolvedValue([
      row("sess_a", {
        result_summary: 'Done.<suggest_action label="Next" />',
      }),
    ]);

    const res = await request(app).get("/chat/conversations");
    expect(res.body.conversations[0].last_preview).toBe("Done.");
  });

  it("falls back to the error, then the intent, when there is no summary", async () => {
    const { app, listChatForAgent } = makeApp();
    listChatForAgent.mockResolvedValue([
      row("sess_err", {
        status: "failed",
        error: "boom",
        created_at: new Date("2026-02-02T00:00:00Z"),
      }),
      row("sess_bare", {
        intent: "just the intent",
        created_at: new Date("2026-02-01T00:00:00Z"),
      }),
    ]);

    const res = await request(app).get("/chat/conversations");
    const byHead = Object.fromEntries(
      res.body.conversations.map((c: { head_id: string; last_preview: string }) => [
        c.head_id,
        c.last_preview,
      ]),
    );
    expect(byHead.sess_err).toBe("boom");
    expect(byHead.sess_bare).toBe("just the intent");
  });

  it("collapses whitespace and ellipsizes a preview past the character cap", async () => {
    const { app, listChatForAgent } = makeApp();
    listChatForAgent.mockResolvedValue([
      row("sess_a", { result_summary: `line one\n\n   line two ${"y".repeat(200)}` }),
    ]);

    const res = await request(app).get("/chat/conversations");
    const preview = res.body.conversations[0].last_preview as string;
    expect(preview.startsWith("line one line two")).toBe(true);
    // CONVERSATION_PREVIEW_CHARS is 140.
    expect(preview).toHaveLength(140);
    expect(preview.endsWith("…")).toBe(true);
  });

  it("caps the response at CONVERSATIONS_LIMIT chains", async () => {
    const { app, listChatForAgent } = makeApp();
    // 60 independent single-turn chains; the route returns the newest 50.
    listChatForAgent.mockResolvedValue(
      Array.from({ length: 60 }, (_, i) =>
        row(`sess_${i}`, {
          created_at: new Date(Date.UTC(2026, 0, 1, 0, i)),
        }),
      ),
    );

    const res = await request(app).get("/chat/conversations");
    expect(res.body.conversations).toHaveLength(50);
    // Newest first.
    expect(res.body.conversations[0].head_id).toBe("sess_59");
  });

  it("asks the repo for the hard-capped fetch window", async () => {
    const { app, listChatForAgent } = makeApp();
    await request(app).get("/chat/conversations");
    expect(listChatForAgent).toHaveBeenCalledWith(AGENT.id, 400);
  });
});

describe("DELETE /chat/conversations/:headId", () => {
  it("rejects a non-human caller with 403", async () => {
    const { app } = makeApp({ caller: agentCaller });
    const res = await request(app).delete("/chat/conversations/sess_head");
    expect(res.status).toBe(403);
  });

  it("404s when the caller has no primary agent", async () => {
    const { app, softDeleteChatChain } = makeApp({ agent: null });
    const res = await request(app).delete("/chat/conversations/sess_head");
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("agent_not_found");
    expect(softDeleteChatChain).not.toHaveBeenCalled();
  });

  it("soft-deletes the chain scoped to the caller's agent", async () => {
    const { app, softDeleteChatChain } = makeApp();
    softDeleteChatChain.mockResolvedValue(3);

    const res = await request(app).delete("/chat/conversations/sess_head");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, deleted: 3 });
    expect(softDeleteChatChain).toHaveBeenCalledWith("sess_head", AGENT.id);
  });

  it("is idempotent — a second delete reports zero rows, not an error", async () => {
    const { app, softDeleteChatChain } = makeApp();
    softDeleteChatChain.mockResolvedValue(0);

    const res = await request(app).delete("/chat/conversations/sess_head");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, deleted: 0 });
  });

  it("maps a repo failure to a 500 carrying a request id", async () => {
    const { app, softDeleteChatChain } = makeApp();
    softDeleteChatChain.mockRejectedValue(new Error("deadlock"));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await request(app).delete("/chat/conversations/sess_head");
    expect(res.status).toBe(500);
    expect(res.body.error).toBe("internal_error");
    expect(res.body.request_id).toMatch(/^req_/);
    // The detail stays server-side.
    expect(JSON.stringify(res.body)).not.toContain("deadlock");
    expect(err).toHaveBeenCalled();
  });
});

describe("GET /chat", () => {
  it("rejects a non-human caller with 403", async () => {
    const { app } = makeApp({ caller: agentCaller });
    const res = await request(app).get("/chat");
    expect(res.status).toBe(403);
  });

  it("returns a null agent and empty history when none is provisioned", async () => {
    const { app } = makeApp({ agent: null });
    const res = await request(app).get("/chat");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      agent: null,
      messages: [],
      prior_session_id: null,
      conversation_id: null,
    });
  });

  it("returns the most recent chain by default", async () => {
    const { app, listChatForAgent } = makeApp();
    listChatForAgent.mockResolvedValue([
      row("sess_old", {
        intent: "older",
        result_summary: "old answer",
        created_at: new Date("2026-01-01T00:00:00Z"),
      }),
      row("sess_new", {
        intent: "newer",
        result_summary: "new answer",
        created_at: new Date("2026-03-01T00:00:00Z"),
      }),
    ]);

    const res = await request(app).get("/chat");
    expect(res.body.conversation_id).toBe("sess_new");
    expect(res.body.prior_session_id).toBe("sess_new");
    expect(res.body.agent).toEqual({
      id: AGENT.id,
      name: AGENT.name,
      hierarchy: AGENT.hierarchy_level,
    });
    expect(res.body.messages.map((m: { content: string }) => m.content)).toEqual([
      "newer",
      "new answer",
    ]);
  });

  it("selects a specific conversation via ?c=", async () => {
    const { app, listChatForAgent } = makeApp();
    listChatForAgent.mockResolvedValue([
      row("sess_old", {
        intent: "older",
        created_at: new Date("2026-01-01T00:00:00Z"),
      }),
      row("sess_new", {
        intent: "newer",
        created_at: new Date("2026-03-01T00:00:00Z"),
      }),
    ]);

    const res = await request(app).get("/chat").query({ c: "sess_old" });
    expect(res.body.conversation_id).toBe("sess_old");
    expect(res.body.messages[0].content).toBe("older");
  });

  it("renders the empty state (not a 404) for an unknown ?c=", async () => {
    const { app, listChatForAgent } = makeApp();
    listChatForAgent.mockResolvedValue([row("sess_a")]);

    const res = await request(app).get("/chat").query({ c: "sess_missing" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      agent: { id: AGENT.id, name: AGENT.name, hierarchy: AGENT.hierarchy_level },
      messages: [],
      prior_session_id: null,
      conversation_id: null,
    });
  });

  it("ignores a non-string ?c= and falls back to the latest chain", async () => {
    const { app, listChatForAgent } = makeApp();
    listChatForAgent.mockResolvedValue([row("sess_a", { intent: "only" })]);

    // `?c=x&c=y` arrives as an array, so the `typeof === "string"` guard fails.
    const res = await request(app).get("/chat?c=sess_a&c=sess_b");
    expect(res.body.conversation_id).toBe("sess_a");
  });

  it("flags an in-flight tail session so the UI can resume its indicator", async () => {
    const { app, listChatForAgent } = makeApp();
    listChatForAgent.mockResolvedValue([
      row("sess_a", {
        intent: "asked",
        status: "running",
        created_at: new Date("2026-01-01T00:00:00Z"),
      }),
    ]);

    const res = await request(app).get("/chat");
    expect(res.body.in_flight_session_id).toBe("sess_a");
    // The user bubble is present; the agent reply slot is still empty.
    expect(res.body.messages).toHaveLength(1);
  });

  it("renders a failed turn in history with the friendlier failure message", async () => {
    const { app, listChatForAgent } = makeApp();
    listChatForAgent.mockResolvedValue([
      row("sess_a", {
        intent: "do the thing",
        status: "failed",
        // Bare CLI-exit stand-in — swapped for the daemon-log pointer.
        error: "CLI exited with code 1",
      }),
    ]);

    const res = await request(app).get("/chat");
    expect(res.body.messages).toHaveLength(2);
    expect(res.body.messages[0]).toMatchObject({
      role: "user",
      content: "do the thing",
    });
    expect(res.body.messages[1].role).toBe("agent");
    expect(res.body.messages[1].content).toContain("beevibe-daemon start");
    expect(res.body.messages[1].session_id).toBe("sess_a");
  });

  it("omits in_flight_session_id once the tail session is terminal", async () => {
    const { app, listChatForAgent } = makeApp();
    listChatForAgent.mockResolvedValue([row("sess_a", { result_summary: "done" })]);

    const res = await request(app).get("/chat");
    expect(res.body.in_flight_session_id).toBeUndefined();
  });

  it("truncates a long chain to the most recent turns", async () => {
    const { app, listChatForAgent } = makeApp();
    // 40 chained turns; HISTORY_LIMIT/2 = 25 sessions survive.
    const sessions = Array.from({ length: 40 }, (_, i) =>
      row(`sess_${i}`, {
        ...(i > 0 ? { prior_session_id: `sess_${i - 1}` } : {}),
        intent: `turn ${i}`,
        result_summary: `reply ${i}`,
        created_at: new Date(Date.UTC(2026, 0, 1, 0, i)),
      }),
    );
    listChatForAgent.mockResolvedValue(sessions);

    const res = await request(app).get("/chat");
    // 25 sessions × (user + agent).
    expect(res.body.messages).toHaveLength(50);
    expect(res.body.messages[0].content).toBe("turn 15");
    // prior_session_id still points at the real tail, not the window's.
    expect(res.body.prior_session_id).toBe("sess_39");
  });

  it("surfaces a runtime mismatch when the chain is pinned to another CLI", async () => {
    const { app, listChatForAgent, runtimeFindById } = makeApp();
    listChatForAgent.mockResolvedValue([row("sess_a", { runtime_id: "rt_1" })]);
    runtimeFindById.mockResolvedValue({ id: "rt_1", cli: "codex" });

    const res = await request(app).get("/chat");
    expect(res.body.runtime_mismatch).toEqual({
      pinned_cli: "codex",
      current_cli: "claude",
    });
    expect(runtimeFindById).toHaveBeenCalledWith("rt_1");
  });

  it("omits the mismatch when the pinned CLI matches the agent's current one", async () => {
    const { app, listChatForAgent, runtimeFindById } = makeApp();
    listChatForAgent.mockResolvedValue([row("sess_a", { runtime_id: "rt_1" })]);
    runtimeFindById.mockResolvedValue({ id: "rt_1", cli: "claude" });

    const res = await request(app).get("/chat");
    expect(res.body.runtime_mismatch).toBeUndefined();
  });

  it("omits the mismatch when the session is not runtime-pinned", async () => {
    const { app, listChatForAgent, runtimeFindById } = makeApp();
    listChatForAgent.mockResolvedValue([row("sess_a")]);

    const res = await request(app).get("/chat");
    expect(res.body.runtime_mismatch).toBeUndefined();
    // No runtime_id — the repo is never consulted.
    expect(runtimeFindById).not.toHaveBeenCalled();
  });

  it("omits the mismatch when the pinned runtime row is gone", async () => {
    const { app, listChatForAgent, runtimeFindById } = makeApp();
    listChatForAgent.mockResolvedValue([row("sess_a", { runtime_id: "rt_gone" })]);
    runtimeFindById.mockResolvedValue(undefined);

    const res = await request(app).get("/chat");
    expect(res.body.runtime_mismatch).toBeUndefined();
  });

  it("omits the mismatch when the pinned runtime's cli is not a known CLI", async () => {
    const { app, listChatForAgent, runtimeFindById } = makeApp();
    listChatForAgent.mockResolvedValue([row("sess_a", { runtime_id: "rt_1" })]);
    runtimeFindById.mockResolvedValue({ id: "rt_1", cli: "some-fork" });

    const res = await request(app).get("/chat");
    expect(res.body.runtime_mismatch).toBeUndefined();
  });
});

describe("POST /chat", () => {
  /** Happy-path dispatch + resolver wiring. */
  function wireSuccess(
    stubs: Pick<Stubs, "dispatchTask" | "register">,
    over: { runtime_id?: string; status?: string; result_summary?: string } = {},
  ) {
    stubs.dispatchTask.mockResolvedValue({
      session: { id: "sess_new" },
      runtime_id: over.runtime_id,
    });
    stubs.register.mockResolvedValue({
      id: "sess_new",
      status: over.status ?? "succeeded",
      result_summary: over.result_summary ?? "the reply",
      error: null,
    });
  }

  it("rejects a non-human caller with 403", async () => {
    const { app } = makeApp({ caller: agentCaller });
    const res = await request(app).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(403);
  });

  it.each([
    ["missing", {}],
    ["empty", { message: "" }],
    ["whitespace only", { message: "   \n\t " }],
    ["not a string", { message: 42 }],
  ])("400s when the message is %s", async (_label, body) => {
    const { app, dispatchTask } = makeApp();
    const res = await request(app).post("/chat").send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("message_required");
    expect(dispatchTask).not.toHaveBeenCalled();
  });

  it("404s when the caller has no primary agent", async () => {
    const { app, dispatchTask } = makeApp({ agent: null });
    const res = await request(app).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("no_primary_agent");
    expect(dispatchTask).not.toHaveBeenCalled();
  });

  it("dispatches a fresh turn and returns the resolved reply", async () => {
    const stubs = makeApp();
    wireSuccess(stubs);

    const res = await request(stubs.app).post("/chat").send({ message: "  hello  " });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      session_id: "sess_new",
      response: "the reply",
      status: "succeeded",
      agent: { id: AGENT.id, name: AGENT.name, hierarchy: AGENT.hierarchy_level },
    });
    expect(stubs.dispatchTask).toHaveBeenCalledWith({
      agentId: AGENT.id,
      // Trimmed.
      intent: "hello",
      reason: { kind: "fresh" },
      type: "chat",
      sessionIdOverride: undefined,
    });
  });

  it("passes prior_session_id through as a chat_continuation resume reason", async () => {
    const stubs = makeApp();
    wireSuccess(stubs);

    await request(stubs.app)
      .post("/chat")
      .send({ message: "and then?", prior_session_id: "sess_prev" });

    expect(stubs.dispatchTask).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: { kind: "chat_continuation", prior_session_id: "sess_prev" },
      }),
    );
  });

  it("honors a well-formed client session_id as the dispatch override", async () => {
    const stubs = makeApp();
    wireSuccess(stubs);

    await request(stubs.app)
      .post("/chat")
      .send({ message: "hi", session_id: "sess_abc123DEF456" });

    expect(stubs.dispatchTask).toHaveBeenCalledWith(
      expect.objectContaining({ sessionIdOverride: "sess_abc123DEF456" }),
    );
  });

  it.each([
    ["wrong prefix", "task_abc123DEF456"],
    ["too short", "sess_abc123"],
    ["illegal characters", "sess_abc-123DEF4"],
  ])("ignores a client session_id with %s", async (_label, sessionId) => {
    const stubs = makeApp();
    wireSuccess(stubs);

    await request(stubs.app).post("/chat").send({ message: "hi", session_id: sessionId });

    // Never consulted for replay, never forwarded as an override.
    expect(stubs.sessionFindById).not.toHaveBeenCalled();
    expect(stubs.dispatchTask).toHaveBeenCalledWith(
      expect.objectContaining({ sessionIdOverride: undefined }),
    );
  });

  describe("idempotent replay", () => {
    const SID = "sess_abc123DEF456";

    it("replays a succeeded turn instead of spawning another subprocess", async () => {
      const stubs = makeApp();
      stubs.sessionFindById.mockResolvedValue({
        id: SID,
        type: "chat",
        agent_id: AGENT.id,
        status: "succeeded",
        result_summary: "cached reply",
        error: null,
      });

      const res = await request(stubs.app)
        .post("/chat")
        .send({ message: "hi", session_id: SID });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        ok: true,
        session_id: SID,
        response: "cached reply",
        status: "succeeded",
        replayed: true,
      });
      expect(stubs.dispatchTask).not.toHaveBeenCalled();
    });

    it("replays a failed turn with the friendlier failure message", async () => {
      const stubs = makeApp();
      stubs.sessionFindById.mockResolvedValue({
        id: SID,
        type: "chat",
        agent_id: AGENT.id,
        status: "failed",
        result_summary: null,
        error: "disk full",
      });

      const res = await request(stubs.app)
        .post("/chat")
        .send({ message: "hi", session_id: SID });

      expect(res.status).toBe(200);
      expect(res.body.replayed).toBe(true);
      expect(res.body.response).toBe("disk full");
      expect(stubs.dispatchTask).not.toHaveBeenCalled();
    });

    it("409s when the prior turn is still running", async () => {
      const stubs = makeApp();
      stubs.sessionFindById.mockResolvedValue({
        id: SID,
        type: "chat",
        agent_id: AGENT.id,
        status: "running",
      });

      const res = await request(stubs.app)
        .post("/chat")
        .send({ message: "hi", session_id: SID });

      expect(res.status).toBe(409);
      expect(res.body.error).toBe("session_in_flight");
      expect(stubs.dispatchTask).not.toHaveBeenCalled();
    });

    it("403s when the session id collides with another caller's session", async () => {
      const stubs = makeApp();
      stubs.sessionFindById.mockResolvedValue({
        id: SID,
        type: "chat",
        agent_id: "agt_someone_else",
        status: "succeeded",
      });

      const res = await request(stubs.app)
        .post("/chat")
        .send({ message: "hi", session_id: SID });

      expect(res.status).toBe(403);
      expect(res.body.error).toBe("session_belongs_to_other_caller");
      expect(stubs.dispatchTask).not.toHaveBeenCalled();
    });

    it("falls through to a live run when the row does not exist yet", async () => {
      const stubs = makeApp();
      stubs.sessionFindById.mockResolvedValue(undefined);
      wireSuccess(stubs);

      const res = await request(stubs.app)
        .post("/chat")
        .send({ message: "hi", session_id: SID });

      expect(res.status).toBe(200);
      expect(res.body.replayed).toBeUndefined();
      expect(stubs.dispatchTask).toHaveBeenCalled();
    });

    it("falls through to a live run when the row is not a chat session", async () => {
      const stubs = makeApp();
      stubs.sessionFindById.mockResolvedValue({
        id: SID,
        type: "task",
        agent_id: AGENT.id,
        status: "succeeded",
      });
      wireSuccess(stubs);

      await request(stubs.app).post("/chat").send({ message: "hi", session_id: SID });
      expect(stubs.dispatchTask).toHaveBeenCalled();
    });

    it("falls through to a live run when the row is still pending", async () => {
      const stubs = makeApp();
      // `pending` is neither running nor terminal — the claim never
      // happened, so re-dispatching is the right move.
      stubs.sessionFindById.mockResolvedValue({
        id: SID,
        type: "chat",
        agent_id: AGENT.id,
        status: "pending",
      });
      wireSuccess(stubs);

      const res = await request(stubs.app)
        .post("/chat")
        .send({ message: "hi", session_id: SID });

      expect(res.status).toBe(200);
      expect(stubs.dispatchTask).toHaveBeenCalled();
    });
  });

  describe("rate limiting", () => {
    it("429s with turn_in_flight when a turn is already running for the person", async () => {
      // maxConcurrent 1 and a slot already taken.
      const rateLimiter = new ChatRateLimiter({ maxConcurrent: 1, maxPerWindow: 1000 });
      rateLimiter.acquire(PERSON);
      const stubs = makeApp({ rateLimiter });

      const res = await request(stubs.app).post("/chat").send({ message: "hi" });
      expect(res.status).toBe(429);
      expect(res.body.error).toBe("turn_in_flight");
      expect(res.headers["retry-after"]).toBe("1");
      expect(res.body.retry_after_ms).toBe(1000);
      expect(stubs.dispatchTask).not.toHaveBeenCalled();
    });

    it("429s with rate_limited once the sliding window is full", async () => {
      const rateLimiter = new ChatRateLimiter({
        maxConcurrent: 5,
        maxPerWindow: 1,
        windowMs: 60_000,
        now: () => 1_000_000,
      });
      // Burn the single window slot, then free the concurrency slot so
      // throughput is the only ceiling left.
      rateLimiter.acquire(PERSON);
      const stubs = makeApp({ rateLimiter });

      const res = await request(stubs.app).post("/chat").send({ message: "hi" });
      expect(res.status).toBe(429);
      expect(res.body.error).toBe("rate_limited");
      expect(res.headers["retry-after"]).toBe("60");
      expect(stubs.dispatchTask).not.toHaveBeenCalled();
    });

    it("releases the slot after a successful turn so the next one is admitted", async () => {
      const rateLimiter = new ChatRateLimiter({ maxConcurrent: 1, maxPerWindow: 1000 });
      const stubs = makeApp({ rateLimiter });
      wireSuccess(stubs);

      const first = await request(stubs.app).post("/chat").send({ message: "one" });
      expect(first.status).toBe(200);
      const second = await request(stubs.app).post("/chat").send({ message: "two" });
      expect(second.status).toBe(200);
    });

    it("releases the slot after a 503 so the user can retry once the daemon is up", async () => {
      const rateLimiter = new ChatRateLimiter({ maxConcurrent: 1, maxPerWindow: 1000 });
      const stubs = makeApp({ rateLimiter });
      stubs.dispatchTask.mockResolvedValue({
        session: { id: "sess_new" },
        runtime_id: "rt_1",
      });
      stubs.isOnline.mockReturnValue(false);

      const first = await request(stubs.app).post("/chat").send({ message: "one" });
      expect(first.status).toBe(503);
      // Slot freed — a second attempt reaches the same check, not a 429.
      const second = await request(stubs.app).post("/chat").send({ message: "two" });
      expect(second.status).toBe(503);
    });

    it("releases the slot after a dispatch failure", async () => {
      const rateLimiter = new ChatRateLimiter({ maxConcurrent: 1, maxPerWindow: 1000 });
      const stubs = makeApp({ rateLimiter });
      stubs.dispatchTask.mockRejectedValue(new Error("pool exhausted"));
      vi.spyOn(console, "error").mockImplementation(() => {});

      expect((await request(stubs.app).post("/chat").send({ message: "one" })).status).toBe(
        500,
      );
      expect((await request(stubs.app).post("/chat").send({ message: "two" })).status).toBe(
        500,
      );
    });

    it("checks replay before spending a rate-limit slot", async () => {
      // A replayed turn costs nothing, so it must not consume the
      // person's single concurrency slot.
      const rateLimiter = new ChatRateLimiter({ maxConcurrent: 1, maxPerWindow: 1 });
      const stubs = makeApp({ rateLimiter });
      stubs.sessionFindById.mockResolvedValue({
        id: "sess_abc123DEF456",
        type: "chat",
        agent_id: AGENT.id,
        status: "succeeded",
        result_summary: "cached",
        error: null,
      });

      const res = await request(stubs.app)
        .post("/chat")
        .send({ message: "hi", session_id: "sess_abc123DEF456" });
      expect(res.status).toBe(200);
      expect(res.body.replayed).toBe(true);
      // The window slot is untouched, so a live turn is still admitted.
      expect(rateLimiter.acquire(PERSON).ok).toBe(true);
    });
  });

  it("503s when the session is daemon-bound but no daemon is online", async () => {
    const stubs = makeApp();
    stubs.dispatchTask.mockResolvedValue({
      session: { id: "sess_new" },
      runtime_id: "rt_offline",
    });
    stubs.isOnline.mockReturnValue(false);

    const res = await request(stubs.app).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(503);
    expect(res.body.error).toBe("agent_offline");
    expect(stubs.isOnline).toHaveBeenCalledWith("rt_offline");
    // We never wait on a resolver that nothing will fire.
    expect(stubs.register).not.toHaveBeenCalled();
  });

  it("proceeds without a hub check when the agent has no runtime binding", async () => {
    const stubs = makeApp();
    // Null runtime_id → the in-process executor claims it.
    wireSuccess(stubs, { runtime_id: undefined });

    const res = await request(stubs.app).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(200);
    expect(stubs.isOnline).not.toHaveBeenCalled();
    expect(stubs.register).toHaveBeenCalledWith("sess_new", 90_000);
  });

  it("504s when the resolver times out", async () => {
    const stubs = makeApp();
    stubs.dispatchTask.mockResolvedValue({ session: { id: "sess_new" } });
    stubs.register.mockRejectedValue(new Error("chat turn timeout after 90000ms"));

    const res = await request(stubs.app).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(504);
    expect(res.body).toMatchObject({
      error: "chat_turn_timeout",
      timeout_ms: 90_000,
    });
  });

  it("500s when the resolver rejects for a non-timeout reason", async () => {
    const stubs = makeApp();
    stubs.dispatchTask.mockResolvedValue({ session: { id: "sess_new" } });
    stubs.register.mockRejectedValue(new Error("resolver registry corrupt"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await request(stubs.app).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(500);
    expect(res.body.error).toBe("internal_error");
    expect(res.body.request_id).toMatch(/^req_/);
  });

  it("surfaces the friendlier failure message for a failed turn", async () => {
    const stubs = makeApp();
    stubs.dispatchTask.mockResolvedValue({ session: { id: "sess_new" } });
    stubs.register.mockResolvedValue({
      id: "sess_new",
      status: "failed",
      result_summary: null,
      // Exactly what `bareCliExitMessage` emits — tells the user nothing.
      error: "CLI exited with code 1",
    });

    const res = await request(stubs.app).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("failed");
    // A bare CLI-exit line is replaced by the daemon-log pointer.
    expect(res.body.response).toContain("beevibe-daemon start");
  });

  it("passes directive payloads from the reply through to the client", async () => {
    const stubs = makeApp();
    wireSuccess(stubs, {
      result_summary:
        'Here you go.<suggest_action label="Open tasks" prompt="show tasks" />',
    });

    const res = await request(stubs.app).post("/chat").send({ message: "hi" });
    expect(res.body.response).toBe("Here you go.");
    expect(res.body.suggested_actions).toEqual([
      { label: "Open tasks", prompt: "show tasks" },
    ]);
  });

  it("flips onboarding_completed_at on the first successful turn", async () => {
    const stubs = makeApp();
    stubs.personFindById.mockResolvedValue({ id: PERSON, onboarding_completed_at: null });
    wireSuccess(stubs);

    const res = await request(stubs.app).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(200);
    expect(stubs.personUpdate).toHaveBeenCalledWith(PERSON, {
      onboarding_completed_at: expect.any(Date),
    });
  });

  it("does not re-flip onboarding for an already-onboarded person", async () => {
    const stubs = makeApp();
    wireSuccess(stubs);

    await request(stubs.app).post("/chat").send({ message: "hi" });
    expect(stubs.personUpdate).not.toHaveBeenCalled();
  });

  it("does not flip onboarding when the first turn fails", async () => {
    const stubs = makeApp();
    stubs.personFindById.mockResolvedValue({ id: PERSON, onboarding_completed_at: null });
    wireSuccess(stubs, { status: "failed" });

    await request(stubs.app).post("/chat").send({ message: "hi" });
    expect(stubs.personUpdate).not.toHaveBeenCalled();
  });

  it("still answers the turn when the onboarding flip write fails", async () => {
    const stubs = makeApp();
    stubs.personFindById.mockResolvedValue({ id: PERSON, onboarding_completed_at: null });
    stubs.personUpdate.mockRejectedValue(new Error("write conflict"));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    wireSuccess(stubs);

    const res = await request(stubs.app).post("/chat").send({ message: "hi" });
    // Fire-and-forget: the response is unaffected.
    expect(res.status).toBe(200);
    expect(res.body.response).toBe("the reply");
    // Give the rejection handler a turn to run.
    await new Promise((r) => setImmediate(r));
    expect(err).toHaveBeenCalledWith(
      "[chat route] onboarding_completed_at flip failed:",
      "write conflict",
    );
  });

  it("treats a missing person row as not-yet-onboarded", async () => {
    const stubs = makeApp();
    stubs.personFindById.mockResolvedValue(undefined);
    wireSuccess(stubs);

    await request(stubs.app).post("/chat").send({ message: "hi" });
    expect(stubs.personUpdate).toHaveBeenCalled();
  });
});
