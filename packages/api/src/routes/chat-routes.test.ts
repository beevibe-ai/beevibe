/**
 * Tests for the `/chat` router's HTTP surface.
 *
 * `chat-internals.test.ts` already covers the pure helpers
 * (`groupIntoConversations`, `failureMessageFor`, `chainToMessages`).
 * This file covers the four handlers around them — every collaborator
 * is injected, so the router mounts on a bare Express app with stub
 * repos and no database.
 *
 * The interesting surface is the POST ladder, which is ordered on
 * purpose: validate → resolve agent → idempotent replay → rate limit →
 * dispatch → daemon-online check → await resolver. Replay sits *before*
 * the rate limiter so a retried turn never burns a slot, and every exit
 * after `acquire()` has to release it or the caller is wedged at
 * maxConcurrent until the process restarts. Both properties are pinned
 * below.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import express, { json, type RequestHandler } from "express";
import request from "supertest";
import { createChatRouter, type ChatSession } from "./chat.js";
import { ChatRateLimiter } from "./chat-rate-limit.js";

const PERSON = "per_alice";
// A real agent row always carries runtime_config; GET /chat dereferences
// `runtime_config.type` to compare against the chain's pinned runtime.
const AGENT = {
  id: "agt_team",
  name: "Team Lead",
  hierarchy_level: "team",
  runtime_config: { type: "claude" },
};
const SID = "sess_abcdefghijkl"; // matches the route's /^sess_[A-Za-z0-9]{12}$/

function callerAs(caller: unknown): RequestHandler {
  return (req, _res, next) => {
    if (caller !== null) (req as { caller?: unknown }).caller = caller;
    next();
  };
}

const humanCaller = { source: "human", personId: PERSON };
const agentCaller = { source: "agent", personId: PERSON, agentId: "agt_1" };

function session(over: Partial<ChatSession> & { id: string }): ChatSession {
  return {
    intent: "hello",
    status: "succeeded",
    created_at: new Date("2027-01-01T00:00:00Z"),
    ...over,
  } as ChatSession;
}

interface Stubs {
  findTopLevel: ReturnType<typeof vi.fn>;
  listChat: ReturnType<typeof vi.fn>;
  softDelete: ReturnType<typeof vi.fn>;
  sessionFindById: ReturnType<typeof vi.fn>;
  personFindById: ReturnType<typeof vi.fn>;
  personUpdate: ReturnType<typeof vi.fn>;
  runtimeFindById: ReturnType<typeof vi.fn>;
  dispatchTask: ReturnType<typeof vi.fn>;
  register: ReturnType<typeof vi.fn>;
  isOnline: ReturnType<typeof vi.fn>;
}

function makeApp(
  opts: {
    caller?: unknown;
    agent?: unknown;
    rateLimiter?: ChatRateLimiter;
    stubs?: Partial<Stubs>;
  } = {},
): { app: express.Express } & Stubs {
  const agentValue = "agent" in opts ? opts.agent : AGENT;
  const s: Stubs = {
    findTopLevel: vi.fn(async () => agentValue),
    listChat: vi.fn(async () => []),
    softDelete: vi.fn(async () => 2),
    sessionFindById: vi.fn(async () => undefined),
    personFindById: vi.fn(async () => ({
      id: PERSON,
      onboarding_completed_at: new Date("2026-01-01T00:00:00Z"),
    })),
    personUpdate: vi.fn(async () => undefined),
    runtimeFindById: vi.fn(async () => undefined),
    dispatchTask: vi.fn(async () => ({
      session: { id: SID },
      runtime_id: null,
    })),
    register: vi.fn(async () => ({ id: SID, status: "succeeded", result_summary: "hi" })),
    isOnline: vi.fn(() => true),
    ...opts.stubs,
  };

  const router = createChatRouter({
    authMiddleware: callerAs("caller" in opts ? opts.caller : humanCaller),
    agentRepo: { findTopLevelForOwner: s.findTopLevel } as never,
    personRepo: { findById: s.personFindById, update: s.personUpdate } as never,
    runtimeRepo: { findById: s.runtimeFindById } as never,
    sessionRepo: {
      listChatForAgent: s.listChat,
      softDeleteChatChain: s.softDelete,
      findById: s.sessionFindById,
    } as never,
    dispatchService: { dispatchTask: s.dispatchTask } as never,
    chatResolver: { register: s.register } as never,
    hub: { isOnline: s.isOnline } as never,
    ...(opts.rateLimiter ? { rateLimiter: opts.rateLimiter } : {}),
  });

  const app = express();
  app.use(json());
  app.use("/chat", router);
  return { app, ...s };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("auth gate", () => {
  it.each([
    ["GET", "/chat"],
    ["GET", "/chat/conversations"],
    ["POST", "/chat"],
    ["DELETE", "/chat/conversations/sess_head"],
  ])("rejects a non-human caller on %s %s", async (method, path) => {
    const { app } = makeApp({ caller: agentCaller });
    const res = await request(app)[method.toLowerCase() as "get"](path).send({
      message: "hi",
    });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("human_required");
  });

  it("rejects an unauthenticated request", async () => {
    const { app } = makeApp({ caller: null });
    const res = await request(app).get("/chat");
    expect(res.status).toBe(403);
  });
});

describe("GET /chat/conversations", () => {
  it("returns an empty list when the caller has no primary agent", async () => {
    const { app, listChat } = makeApp({ agent: undefined });
    const res = await request(app).get("/chat/conversations");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, conversations: [] });
    expect(listChat).not.toHaveBeenCalled();
  });

  it("summarizes each chain with title, turn count and last activity", async () => {
    const { app } = makeApp({
      stubs: {
        listChat: vi.fn(async () => [
          session({ id: "s1", intent: "first question" }),
          session({
            id: "s2",
            prior_session_id: "s1",
            intent: "follow up",
            result_summary: "the answer",
            created_at: new Date("2027-01-01T00:05:00Z"),
          }),
        ]),
      },
    });
    const res = await request(app).get("/chat/conversations");
    expect(res.body.conversations).toEqual([
      {
        head_id: "s1",
        title: "first question",
        turn_count: 2,
        last_at: "2027-01-01T00:05:00.000Z",
        last_preview: "the answer",
      },
    ]);
  });

  it("truncates a long title to the thread-title max", async () => {
    const { app } = makeApp({
      stubs: { listChat: vi.fn(async () => [session({ id: "s1", intent: "q".repeat(200) })]) },
    });
    const res = await request(app).get("/chat/conversations");
    const { title } = res.body.conversations[0];
    expect(title).toHaveLength(80);
    expect(title.endsWith("…")).toBe(true);
  });

  it("previews the intent when a turn produced neither summary nor error", async () => {
    const { app } = makeApp({
      stubs: {
        listChat: vi.fn(async () => [session({ id: "s1", intent: "just the intent" })]),
      },
    });
    const res = await request(app).get("/chat/conversations");
    expect(res.body.conversations[0].last_preview).toBe("just the intent");
  });

  it("previews the error when a turn failed without a summary", async () => {
    const { app } = makeApp({
      stubs: {
        listChat: vi.fn(async () => [
          session({ id: "s1", status: "failed", error: "spawn failed" }),
        ]),
      },
    });
    const res = await request(app).get("/chat/conversations");
    expect(res.body.conversations[0].last_preview).toBe("spawn failed");
  });

  it("collapses newlines and cuts an over-long preview", async () => {
    const { app } = makeApp({
      stubs: {
        listChat: vi.fn(async () => [
          session({ id: "s1", result_summary: "a\n\nb" + " ".repeat(5) + "c".repeat(300) }),
        ]),
      },
    });
    const preview = (await request(app).get("/chat/conversations")).body.conversations[0]
      .last_preview as string;
    expect(preview).toHaveLength(140);
    expect(preview.endsWith("…")).toBe(true);
    expect(preview.startsWith("a b c")).toBe(true);
  });

  // Guards the page-load cost ceiling: 400 rows fetched, at most 50
  // conversations rendered.
  it("fetches at most 400 sessions and returns at most 50 conversations", async () => {
    const many = Array.from({ length: 120 }, (_, i) =>
      session({
        id: `s${i}`,
        created_at: new Date(Date.UTC(2027, 0, 1, 0, i)),
      }),
    );
    const { app, listChat } = makeApp({ stubs: { listChat: vi.fn(async () => many) } });
    const res = await request(app).get("/chat/conversations");
    expect(listChat).toHaveBeenCalledWith(AGENT.id, 400);
    expect(res.body.conversations).toHaveLength(50);
    // Newest chain first.
    expect(res.body.conversations[0].head_id).toBe("s119");
  });
});

describe("DELETE /chat/conversations/:headId", () => {
  it("soft-deletes the chain scoped to the caller's agent", async () => {
    const { app, softDelete } = makeApp();
    const res = await request(app).delete("/chat/conversations/s1");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, deleted: 2 });
    expect(softDelete).toHaveBeenCalledWith("s1", AGENT.id);
  });

  it("is idempotent — a chain already deleted still returns ok", async () => {
    const { app } = makeApp({ stubs: { softDelete: vi.fn(async () => 0) } });
    const res = await request(app).delete("/chat/conversations/s1");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, deleted: 0 });
  });

  it("404s when the caller has no primary agent", async () => {
    const { app, softDelete } = makeApp({ agent: undefined });
    const res = await request(app).delete("/chat/conversations/s1");
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("agent_not_found");
    expect(softDelete).not.toHaveBeenCalled();
  });

  it("500s with a request id when the delete throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { app } = makeApp({
      stubs: {
        softDelete: vi.fn(async () => {
          throw new Error("deadlock");
        }),
      },
    });
    const res = await request(app).delete("/chat/conversations/s1");
    expect(res.status).toBe(500);
    expect(res.body.error).toBe("internal_error");
    expect(res.body.request_id).toMatch(/^req_/);
    // The detail stays in the log, not the response.
    expect(JSON.stringify(res.body)).not.toContain("deadlock");
  });
});

describe("GET /chat", () => {
  it("returns a null agent and empty history when none is provisioned", async () => {
    const { app } = makeApp({ agent: undefined });
    const res = await request(app).get("/chat");
    expect(res.body).toEqual({
      ok: true,
      agent: null,
      messages: [],
      prior_session_id: null,
      conversation_id: null,
    });
  });

  it("returns the most recent conversation by default", async () => {
    const { app } = makeApp({
      stubs: {
        listChat: vi.fn(async () => [
          session({ id: "old", created_at: new Date("2027-01-01T00:00:00Z") }),
          session({
            id: "new",
            intent: "newer",
            result_summary: "newer answer",
            created_at: new Date("2027-01-02T00:00:00Z"),
          }),
        ]),
      },
    });
    const res = await request(app).get("/chat");
    expect(res.body.conversation_id).toBe("new");
    expect(res.body.prior_session_id).toBe("new");
    expect(res.body.agent).toEqual({
      id: AGENT.id,
      name: AGENT.name,
      hierarchy: AGENT.hierarchy_level,
    });
    expect(res.body.messages.map((m: { role: string }) => m.role)).toEqual([
      "user",
      "agent",
    ]);
  });

  it("returns the conversation named by ?c", async () => {
    const { app } = makeApp({
      stubs: {
        listChat: vi.fn(async () => [
          session({ id: "old", created_at: new Date("2027-01-01T00:00:00Z") }),
          session({ id: "new", created_at: new Date("2027-01-02T00:00:00Z") }),
        ]),
      },
    });
    const res = await request(app).get("/chat?c=old");
    expect(res.body.conversation_id).toBe("old");
  });

  // Empty state rather than 404, so the chat UI can render normally.
  it("returns an empty history when ?c names an unknown conversation", async () => {
    const { app } = makeApp({
      stubs: { listChat: vi.fn(async () => [session({ id: "s1" })]) },
    });
    const res = await request(app).get("/chat?c=sess_missing");
    expect(res.status).toBe(200);
    expect(res.body.messages).toEqual([]);
    expect(res.body.conversation_id).toBeNull();
    expect(res.body.agent.id).toBe(AGENT.id);
  });

  it("returns an empty history when the agent has no chat sessions", async () => {
    const { app } = makeApp();
    const res = await request(app).get("/chat");
    expect(res.body.messages).toEqual([]);
    expect(res.body.conversation_id).toBeNull();
  });

  it("keeps only the last 25 sessions of a long chain", async () => {
    const chain = Array.from({ length: 40 }, (_, i) =>
      session({
        id: `s${i}`,
        intent: `turn ${i}`,
        result_summary: `answer ${i}`,
        created_at: new Date(Date.UTC(2027, 0, 1, 0, i)),
        ...(i > 0 ? { prior_session_id: `s${i - 1}` } : {}),
      }),
    );
    const { app } = makeApp({ stubs: { listChat: vi.fn(async () => chain) } });
    const res = await request(app).get("/chat");
    // 25 sessions × (user + agent).
    expect(res.body.messages).toHaveLength(50);
    expect(res.body.messages[0].content).toBe("turn 15");
    // The chain head is still reported even though its turn was dropped.
    expect(res.body.conversation_id).toBe("s0");
  });

  it.each([["pending"], ["running"]])(
    "flags a %s tail session as in flight",
    async (status) => {
      const { app } = makeApp({
        stubs: { listChat: vi.fn(async () => [session({ id: "s1", status })]) },
      });
      const res = await request(app).get("/chat");
      expect(res.body.in_flight_session_id).toBe("s1");
    },
  );

  it("omits in_flight_session_id once the tail session is terminal", async () => {
    const { app } = makeApp({
      stubs: { listChat: vi.fn(async () => [session({ id: "s1", status: "succeeded" })]) },
    });
    const res = await request(app).get("/chat");
    expect(res.body.in_flight_session_id).toBeUndefined();
  });

  describe("runtime mismatch", () => {
    const pinned = (cli: string) => ({ id: "rt_1", cli });

    it("reports a mismatch between the pinned and configured CLI", async () => {
      const { app, runtimeFindById } = makeApp({
        agent: { ...AGENT, runtime_config: { type: "codex" } },
        stubs: {
          listChat: vi.fn(async () => [session({ id: "s1", runtime_id: "rt_1" })]),
          runtimeFindById: vi.fn(async () => pinned("claude")),
        },
      });
      const res = await request(app).get("/chat");
      expect(runtimeFindById).toHaveBeenCalledWith("rt_1");
      expect(res.body.runtime_mismatch).toEqual({
        pinned_cli: "claude",
        current_cli: "codex",
      });
    });

    it("reports no mismatch when pinned and configured agree", async () => {
      const { app } = makeApp({
        agent: { ...AGENT, runtime_config: { type: "claude" } },
        stubs: {
          listChat: vi.fn(async () => [session({ id: "s1", runtime_id: "rt_1" })]),
          runtimeFindById: vi.fn(async () => pinned("claude")),
        },
      });
      const res = await request(app).get("/chat");
      expect(res.body.runtime_mismatch).toBeUndefined();
    });

    it("skips the lookup entirely for an unpinned chain", async () => {
      const { app, runtimeFindById } = makeApp({
        agent: { ...AGENT, runtime_config: { type: "claude" } },
        stubs: { listChat: vi.fn(async () => [session({ id: "s1" })]) },
      });
      const res = await request(app).get("/chat");
      expect(runtimeFindById).not.toHaveBeenCalled();
      expect(res.body.runtime_mismatch).toBeUndefined();
    });

    it("reports no mismatch when the pinned runtime row is gone", async () => {
      const { app } = makeApp({
        agent: { ...AGENT, runtime_config: { type: "claude" } },
        stubs: {
          listChat: vi.fn(async () => [session({ id: "s1", runtime_id: "rt_gone" })]),
          runtimeFindById: vi.fn(async () => undefined),
        },
      });
      const res = await request(app).get("/chat");
      expect(res.body.runtime_mismatch).toBeUndefined();
    });

    // An unrecognized cli string can't be compared meaningfully, so the
    // UI is told nothing rather than shown a bogus pairing.
    it("reports no mismatch when the pinned cli is not a known CLI", async () => {
      const { app } = makeApp({
        agent: { ...AGENT, runtime_config: { type: "claude" } },
        stubs: {
          listChat: vi.fn(async () => [session({ id: "s1", runtime_id: "rt_1" })]),
          runtimeFindById: vi.fn(async () => pinned("some-future-cli")),
        },
      });
      const res = await request(app).get("/chat");
      expect(res.body.runtime_mismatch).toBeUndefined();
    });
  });
});

describe("POST /chat — validation", () => {
  it.each([
    ["an absent message", {}],
    ["an empty message", { message: "" }],
    ["a whitespace-only message", { message: "   \n " }],
    ["a non-string message", { message: 42 }],
  ])("400s on %s", async (_label, body) => {
    const { app, dispatchTask } = makeApp();
    const res = await request(app).post("/chat").send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("message_required");
    expect(dispatchTask).not.toHaveBeenCalled();
  });

  it("404s when the caller has no primary agent", async () => {
    const { app, dispatchTask } = makeApp({ agent: undefined });
    const res = await request(app).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("no_primary_agent");
    expect(dispatchTask).not.toHaveBeenCalled();
  });
});

describe("POST /chat — dispatch", () => {
  it("dispatches a fresh chat turn and returns the resolved reply", async () => {
    const { app, dispatchTask } = makeApp();
    const res = await request(app).post("/chat").send({ message: "  hello  " });
    expect(res.status).toBe(200);
    expect(dispatchTask).toHaveBeenCalledWith({
      agentId: AGENT.id,
      intent: "hello", // trimmed
      reason: { kind: "fresh" },
      type: "chat",
      sessionIdOverride: undefined,
    });
    expect(res.body).toMatchObject({
      ok: true,
      session_id: SID,
      response: "hi",
      status: "succeeded",
      agent: { id: AGENT.id, name: AGENT.name, hierarchy: AGENT.hierarchy_level },
    });
    expect(res.body.replayed).toBeUndefined();
  });

  it("sends a chat_continuation reason when prior_session_id is given", async () => {
    const { app, dispatchTask } = makeApp();
    await request(app)
      .post("/chat")
      .send({ message: "follow up", prior_session_id: "sess_prior000001" });
    expect(dispatchTask.mock.calls[0]![0]).toMatchObject({
      reason: { kind: "chat_continuation", prior_session_id: "sess_prior000001" },
    });
  });

  it("passes a well-formed client session_id through as the override", async () => {
    const { app, dispatchTask } = makeApp();
    await request(app).post("/chat").send({ message: "hi", session_id: SID });
    expect(dispatchTask.mock.calls[0]![0]).toMatchObject({ sessionIdOverride: SID });
  });

  it.each([
    ["a malformed prefix", "chat_abcdefghijkl"],
    ["a too-short suffix", "sess_abc"],
    ["a non-alphanumeric suffix", "sess_abcdef-hijkl"],
  ])("ignores %s client session_id", async (_label, session_id) => {
    const { app, dispatchTask, sessionFindById } = makeApp();
    await request(app).post("/chat").send({ message: "hi", session_id });
    expect(dispatchTask.mock.calls[0]![0]).toMatchObject({
      sessionIdOverride: undefined,
    });
    // A rejected id must not reach the replay lookup either.
    expect(sessionFindById).not.toHaveBeenCalled();
  });

  it("500s when dispatch throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { app } = makeApp({
      stubs: {
        dispatchTask: vi.fn(async () => {
          throw new Error("no runtime");
        }),
      },
    });
    const res = await request(app).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(500);
    expect(res.body.error).toBe("internal_error");
    expect(res.body.request_id).toMatch(/^req_/);
  });

  it("503s when the bound daemon is offline", async () => {
    const { app, register } = makeApp({
      stubs: {
        dispatchTask: vi.fn(async () => ({ session: { id: SID }, runtime_id: "rt_1" })),
        isOnline: vi.fn(() => false),
      },
    });
    const res = await request(app).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(503);
    expect(res.body.error).toBe("agent_offline");
    // We must not then sit on the resolver for 90s.
    expect(register).not.toHaveBeenCalled();
  });

  // A null runtime_id means the in-process executor will claim it, so
  // daemon liveness is irrelevant.
  it("does not check daemon liveness for a null-runtime dispatch", async () => {
    const { app, isOnline } = makeApp();
    const res = await request(app).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(200);
    expect(isOnline).not.toHaveBeenCalled();
  });

  it("awaits the resolver under the 90s chat-turn timeout", async () => {
    const { app, register } = makeApp();
    await request(app).post("/chat").send({ message: "hi" });
    expect(register).toHaveBeenCalledWith(SID, 90_000);
  });

  it("504s when the resolver times out", async () => {
    const { app } = makeApp({
      stubs: {
        register: vi.fn(async () => {
          throw new Error("chat resolver timeout after 90000ms");
        }),
      },
    });
    const res = await request(app).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(504);
    expect(res.body).toMatchObject({
      error: "chat_turn_timeout",
      timeout_ms: 90_000,
    });
  });

  it("500s when the resolver rejects for any other reason", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { app } = makeApp({
      stubs: {
        register: vi.fn(async () => {
          throw new Error("resolver already registered");
        }),
      },
    });
    const res = await request(app).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(500);
    expect(res.body.error).toBe("internal_error");
  });

  it("maps a failed turn to the friendlier failure message", async () => {
    const { app } = makeApp({
      stubs: {
        register: vi.fn(async () => ({
          id: SID,
          status: "failed",
          error: "permission denied writing workspace",
        })),
      },
    });
    const res = await request(app).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("failed");
    expect(res.body.response).toBe("permission denied writing workspace");
  });
});

describe("POST /chat — onboarding flip", () => {
  it("stamps onboarding_completed_at after the first successful turn", async () => {
    const { app, personUpdate } = makeApp({
      stubs: {
        personFindById: vi.fn(async () => ({ id: PERSON, onboarding_completed_at: null })),
      },
    });
    await request(app).post("/chat").send({ message: "hi" });
    expect(personUpdate).toHaveBeenCalledWith(PERSON, {
      onboarding_completed_at: expect.any(Date),
    });
  });

  it("does not re-stamp a person who already finished onboarding", async () => {
    const { app, personUpdate } = makeApp();
    await request(app).post("/chat").send({ message: "hi" });
    expect(personUpdate).not.toHaveBeenCalled();
  });

  it("does not stamp when the first turn failed", async () => {
    const { app, personUpdate } = makeApp({
      stubs: {
        personFindById: vi.fn(async () => ({ id: PERSON, onboarding_completed_at: null })),
        register: vi.fn(async () => ({ id: SID, status: "failed", error: "boom" })),
      },
    });
    await request(app).post("/chat").send({ message: "hi" });
    expect(personUpdate).not.toHaveBeenCalled();
  });

  it("treats a missing person row as still onboarding", async () => {
    const { app, personUpdate } = makeApp({
      stubs: { personFindById: vi.fn(async () => undefined) },
    });
    await request(app).post("/chat").send({ message: "hi" });
    expect(personUpdate).toHaveBeenCalled();
  });

  // Fire-and-forget: the turn is already answered, so a failed write
  // must not turn a good turn into a 500.
  it("still answers the turn when the onboarding write rejects", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { app } = makeApp({
      stubs: {
        personFindById: vi.fn(async () => ({ id: PERSON, onboarding_completed_at: null })),
        personUpdate: vi.fn(async () => {
          throw new Error("write failed");
        }),
      },
    });
    const res = await request(app).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(200);
    await new Promise((r) => setImmediate(r)); // let the rejection land
    expect(errorSpy).toHaveBeenCalled();
  });
});

/**
 * Replay exists so a double-submit or a browser POST replay doesn't
 * spawn a second CLI subprocess — each turn is real money.
 */
describe("POST /chat — idempotent replay", () => {
  const existing = (over: Record<string, unknown>) => ({
    id: SID,
    type: "chat",
    agent_id: AGENT.id,
    ...over,
  });

  it.each([["succeeded"], ["failed"]])(
    "replays a %s session without dispatching again",
    async (status) => {
      const { app, dispatchTask } = makeApp({
        stubs: {
          sessionFindById: vi.fn(async () =>
            existing({ status, result_summary: "cached answer" }),
          ),
        },
      });
      const res = await request(app).post("/chat").send({ message: "hi", session_id: SID });
      expect(res.status).toBe(200);
      expect(res.body.replayed).toBe(true);
      expect(res.body.session_id).toBe(SID);
      expect(dispatchTask).not.toHaveBeenCalled();
    },
  );

  it("409s while the session is still running", async () => {
    const { app, dispatchTask } = makeApp({
      stubs: { sessionFindById: vi.fn(async () => existing({ status: "running" })) },
    });
    const res = await request(app).post("/chat").send({ message: "hi", session_id: SID });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("session_in_flight");
    expect(dispatchTask).not.toHaveBeenCalled();
  });

  it("403s when the session belongs to another caller's agent", async () => {
    const { app, dispatchTask } = makeApp({
      stubs: {
        sessionFindById: vi.fn(async () =>
          existing({ agent_id: "agt_someone_else", status: "succeeded" }),
        ),
      },
    });
    const res = await request(app).post("/chat").send({ message: "hi", session_id: SID });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("session_belongs_to_other_caller");
    expect(dispatchTask).not.toHaveBeenCalled();
  });

  it("falls through to dispatch when no row exists for the id", async () => {
    const { app, dispatchTask } = makeApp();
    const res = await request(app).post("/chat").send({ message: "hi", session_id: SID });
    expect(res.status).toBe(200);
    expect(dispatchTask).toHaveBeenCalled();
  });

  it("falls through to dispatch when the row is not a chat session", async () => {
    const { app, dispatchTask } = makeApp({
      stubs: {
        sessionFindById: vi.fn(async () => existing({ type: "task", status: "succeeded" })),
      },
    });
    const res = await request(app).post("/chat").send({ message: "hi", session_id: SID });
    expect(res.status).toBe(200);
    expect(dispatchTask).toHaveBeenCalled();
  });

  it("falls through to dispatch for a pending row (nothing to replay yet)", async () => {
    const { app, dispatchTask } = makeApp({
      stubs: { sessionFindById: vi.fn(async () => existing({ status: "pending" })) },
    });
    const res = await request(app).post("/chat").send({ message: "hi", session_id: SID });
    expect(res.status).toBe(200);
    expect(dispatchTask).toHaveBeenCalled();
  });
});

/**
 * The limiter is injected with a frozen clock so these assert the
 * route's wiring (status, body, Retry-After, release discipline) rather
 * than re-testing `chat-rate-limit.test.ts`.
 */
describe("POST /chat — rate limiting", () => {
  it("429s with turn_in_flight once the concurrency cap is held", async () => {
    const limiter = new ChatRateLimiter({ maxConcurrent: 1, now: () => 1_000 });
    limiter.acquire(PERSON); // occupy the only slot, never released
    const { app, dispatchTask } = makeApp({ rateLimiter: limiter });
    const res = await request(app).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(429);
    expect(res.body.error).toBe("turn_in_flight");
    expect(res.body.retry_after_ms).toBeGreaterThan(0);
    expect(res.headers["retry-after"]).toBeDefined();
    expect(dispatchTask).not.toHaveBeenCalled();
  });

  it("429s with rate_limited once the sliding window is full", async () => {
    const limiter = new ChatRateLimiter({
      maxConcurrent: 10,
      maxPerWindow: 1,
      windowMs: 60_000,
      now: () => 1_000,
    });
    const first = limiter.acquire(PERSON);
    if (first.ok) first.release(); // window entry stays, concurrency freed
    const { app, dispatchTask } = makeApp({ rateLimiter: limiter });
    const res = await request(app).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(429);
    expect(res.body.error).toBe("rate_limited");
    expect(dispatchTask).not.toHaveBeenCalled();
  });

  // Replay must not burn a slot, or retrying a cached turn could lock
  // the caller out of sending a new one.
  it("checks replay before the rate limiter", async () => {
    const limiter = new ChatRateLimiter({ maxConcurrent: 1, now: () => 1_000 });
    limiter.acquire(PERSON); // cap already held
    const { app } = makeApp({
      rateLimiter: limiter,
      stubs: {
        sessionFindById: vi.fn(async () => ({
          id: SID,
          type: "chat",
          agent_id: AGENT.id,
          status: "succeeded",
          result_summary: "cached",
        })),
      },
    });
    const res = await request(app).post("/chat").send({ message: "hi", session_id: SID });
    expect(res.status).toBe(200);
    expect(res.body.replayed).toBe(true);
  });

  /**
   * Every exit after `acquire()` has to release, or the caller is stuck
   * at maxConcurrent until the process restarts. One limiter with
   * maxConcurrent:1 is reused across two sequential requests — the
   * second only gets through if the first released on its way out.
   */
  it.each([
    [
      "a successful turn",
      {} as Record<string, unknown>,
      200,
    ],
    [
      "a dispatch throw",
      {
        dispatchTask: vi.fn(async () => {
          throw new Error("no runtime");
        }),
      },
      500,
    ],
    [
      "an offline daemon",
      {
        dispatchTask: vi.fn(async () => ({ session: { id: SID }, runtime_id: "rt_1" })),
        isOnline: vi.fn(() => false),
      },
      503,
    ],
    [
      "a resolver timeout",
      {
        register: vi.fn(async () => {
          throw new Error("chat resolver timeout after 90000ms");
        }),
      },
      504,
    ],
  ])("releases the concurrency slot after %s", async (_label, stubs, expected) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const limiter = new ChatRateLimiter({
      maxConcurrent: 1,
      maxPerWindow: 50,
      now: () => 1_000,
    });
    const { app } = makeApp({ rateLimiter: limiter, stubs: stubs as never });

    const first = await request(app).post("/chat").send({ message: "one" });
    expect(first.status).toBe(expected);

    // If the slot leaked, this second request 429s instead.
    const second = await request(app).post("/chat").send({ message: "two" });
    expect(second.status).toBe(expected);
  });
});
