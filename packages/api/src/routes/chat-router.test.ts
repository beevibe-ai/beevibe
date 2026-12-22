/**
 * createChatRouter — unit tests with vitest fakes (no DB, no daemon).
 *
 * `chat-internals.test.ts` already covers the pure helpers
 * (groupIntoConversations / chainToMessages / failureMessageFor). What
 * the four handlers add on top is the money-sensitive part: a chat turn
 * spawns a real CLI subprocess, so the idempotent-replay branch, the
 * rate-limit gate and the daemon-offline short-circuit all exist to stop
 * one from being spawned. Each of those, plus the 504 timeout path and
 * the fire-and-forget onboarding flip, is pinned here.
 */
import express, { json } from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import {
  SYSTEM_WAKE_INTENT_CLOSE,
  SYSTEM_WAKE_INTENT_OPEN,
  type Agent,
  type AgentRepository,
  type Person,
  type PersonRepository,
  type Runtime,
  type RuntimeRepository,
  type Session,
  type SessionRepository,
} from "@beevibe/core";
import type { DispatchService } from "@beevibe/core/services/dispatch-service";
import type { ChatResolver } from "../runtime/chat-resolver.js";
import type { DaemonHub } from "../runtime/hub.js";
import { ChatRateLimiter } from "./chat-rate-limit.js";
import { createChatRouter } from "./chat.js";

const PERSON = "person_1";
const AGENT_ID = "agent_a";

function fakeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: AGENT_ID,
    name: "Ada's team",
    owner_id: PERSON,
    hierarchy_level: "team",
    runtime_config: { type: "claude" },
    created_at: new Date("2026-04-01"),
    updated_at: new Date("2026-04-01"),
    ...overrides,
  } as Agent;
}

function fakePerson(overrides: Partial<Person> = {}): Person {
  return {
    id: PERSON,
    name: "Ada",
    email: "ada@example.com",
    capability_network_enabled: true,
    created_at: new Date("2026-04-01"),
    updated_at: new Date("2026-04-01"),
    ...overrides,
  } as Person;
}

function fakeSession(overrides: Partial<Session> & Pick<Session, "id">): Session {
  return {
    agent_id: AGENT_ID,
    type: "chat",
    status: "succeeded",
    intent: "hello",
    created_at: new Date("2026-04-01T10:00:00Z"),
    ...overrides,
  } as unknown as Session;
}

function stubAuth(source: "human" | "agent" = "human") {
  return (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    req.caller =
      source === "human"
        ? { source: "human", agentId: AGENT_ID, hierarchyLevel: "team", personId: PERSON }
        : { source: "agent", agentId: AGENT_ID, hierarchyLevel: "ic" };
    next();
  };
}

interface AppOpts {
  source?: "human" | "agent";
  agent?: Agent | undefined;
  person?: Person | undefined;
  personUpdate?: (...args: unknown[]) => Promise<Person>;
  chats?: Session[];
  existing?: Session | undefined;
  runtime?: Runtime | undefined;
  softDelete?: (...args: unknown[]) => Promise<number>;
  dispatch?: (...args: unknown[]) => Promise<unknown>;
  register?: (...args: unknown[]) => Promise<Session>;
  isOnline?: boolean;
  rateLimiter?: ChatRateLimiter;
}

function makeApp(opts: AppOpts = {}) {
  const findTopLevelForOwner = vi.fn(async () =>
    "agent" in opts ? opts.agent : fakeAgent(),
  );
  const findPerson = vi.fn(async () => ("person" in opts ? opts.person : fakePerson()));
  const updatePerson = vi.fn(opts.personUpdate ?? (async () => fakePerson()));
  const listChatForAgent = vi.fn(async () => opts.chats ?? []);
  const findSessionById = vi.fn(async () => opts.existing);
  const softDeleteChatChain = vi.fn(opts.softDelete ?? (async () => 3));
  const findRuntimeById = vi.fn(async () => opts.runtime);
  const dispatchTask = vi.fn(
    opts.dispatch ??
      (async () => ({ session: fakeSession({ id: "sess_new" }), runtime_id: null })),
  );
  const register = vi.fn(
    opts.register ??
      (async () =>
        fakeSession({ id: "sess_new", status: "succeeded", result_summary: "hi there" })),
  );
  const isOnline = vi.fn(() => opts.isOnline ?? true);

  const app = express();
  app.use(json());
  app.use(
    "/chat",
    createChatRouter({
      authMiddleware: stubAuth(opts.source ?? "human"),
      agentRepo: { findTopLevelForOwner } as unknown as AgentRepository,
      personRepo: {
        findById: findPerson,
        update: updatePerson,
      } as unknown as PersonRepository,
      runtimeRepo: { findById: findRuntimeById } as unknown as RuntimeRepository,
      sessionRepo: {
        listChatForAgent,
        findById: findSessionById,
        softDeleteChatChain,
      } as unknown as SessionRepository,
      dispatchService: { dispatchTask } as unknown as DispatchService,
      chatResolver: { register } as unknown as ChatResolver,
      hub: { isOnline } as unknown as DaemonHub,
      ...(opts.rateLimiter ? { rateLimiter: opts.rateLimiter } : {}),
    }),
  );

  return {
    app,
    findTopLevelForOwner,
    findPerson,
    updatePerson,
    listChatForAgent,
    findSessionById,
    softDeleteChatChain,
    findRuntimeById,
    dispatchTask,
    register,
    isOnline,
  };
}

/** Burn one slot in the limiter's sliding window, releasing it again. */
function burnWindowSlot(limiter: ChatRateLimiter, key: string): void {
  const outcome = limiter.acquire(key);
  if (outcome.ok) outcome.release();
}

/** Silence the route's deliberate console.error on the 500 paths. */
function muteConsole() {
  return vi.spyOn(console, "error").mockImplementation(() => {});
}

// ── GET /chat/conversations ──────────────────────────────────────────────

describe("GET /chat/conversations", () => {
  it("rejects a non-human caller", async () => {
    const { app } = makeApp({ source: "agent" });
    const res = await request(app).get("/chat/conversations");
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("human_required");
  });

  it("returns an empty list when the caller has no primary agent", async () => {
    const { app, listChatForAgent } = makeApp({ agent: undefined });
    const res = await request(app).get("/chat/conversations");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, conversations: [] });
    expect(listChatForAgent).not.toHaveBeenCalled();
  });

  it("summarizes each chain with its head title and tail preview", async () => {
    const chats = [
      fakeSession({
        id: "sess_head",
        intent: "fix the auth bug",
        result_summary: "looking",
        created_at: new Date("2026-04-01T10:00:00Z"),
      }),
      fakeSession({
        id: "sess_tail",
        prior_session_id: "sess_head",
        intent: "any luck?",
        result_summary: "fixed  it\nin  middleware",
        created_at: new Date("2026-04-01T10:05:00Z"),
      }),
    ];
    const { app } = makeApp({ chats });

    const res = await request(app).get("/chat/conversations");

    expect(res.status).toBe(200);
    expect(res.body.conversations).toEqual([
      {
        head_id: "sess_head",
        title: "fix the auth bug",
        turn_count: 2,
        last_at: "2026-04-01T10:05:00.000Z",
        last_preview: "fixed it in middleware",
      },
    ]);
  });

  it("truncates a title longer than the thread-title cap", async () => {
    const chats = [fakeSession({ id: "sess_head", intent: "y".repeat(200) })];
    const { app } = makeApp({ chats });

    const res = await request(app).get("/chat/conversations");

    expect(res.body.conversations[0].title).toHaveLength(80);
    expect(res.body.conversations[0].title.endsWith("…")).toBe(true);
  });

  it("previews the error, then the intent, when there is no summary", async () => {
    const chats = [
      fakeSession({
        id: "sess_a",
        intent: "first",
        status: "failed",
        error: "CLI blew up",
        created_at: new Date("2026-04-01T11:00:00Z"),
      }),
      fakeSession({
        id: "sess_b",
        intent: "second",
        status: "pending",
        created_at: new Date("2026-04-01T10:00:00Z"),
      }),
    ];
    const { app } = makeApp({ chats });

    const res = await request(app).get("/chat/conversations");

    const byHead = Object.fromEntries(
      (res.body.conversations as Array<{ head_id: string; last_preview: string }>).map(
        (c) => [c.head_id, c.last_preview],
      ),
    );
    expect(byHead).toEqual({ sess_a: "CLI blew up", sess_b: "second" });
  });

  it("ellipsizes a preview past the preview-char budget", async () => {
    const chats = [fakeSession({ id: "sess_a", result_summary: "z".repeat(500) })];
    const { app } = makeApp({ chats });

    const res = await request(app).get("/chat/conversations");

    expect(res.body.conversations[0].last_preview).toHaveLength(140);
    expect(res.body.conversations[0].last_preview.endsWith("…")).toBe(true);
  });
});

// ── DELETE /chat/conversations/:headId ───────────────────────────────────

describe("DELETE /chat/conversations/:headId", () => {
  it("rejects a non-human caller", async () => {
    const { app } = makeApp({ source: "agent" });
    const res = await request(app).delete("/chat/conversations/sess_head");
    expect(res.status).toBe(403);
  });

  it("404s when the caller has no primary agent", async () => {
    const { app, softDeleteChatChain } = makeApp({ agent: undefined });
    const res = await request(app).delete("/chat/conversations/sess_head");
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("agent_not_found");
    expect(softDeleteChatChain).not.toHaveBeenCalled();
  });

  it("scopes the soft delete to the caller's agent and returns the count", async () => {
    const { app, softDeleteChatChain } = makeApp();

    const res = await request(app).delete("/chat/conversations/sess_head");

    expect(softDeleteChatChain).toHaveBeenCalledWith("sess_head", AGENT_ID);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, deleted: 3 });
  });

  it("is idempotent — a chain already deleted reports zero rows", async () => {
    const { app } = makeApp({ softDelete: async () => 0 });

    const res = await request(app).delete("/chat/conversations/sess_head");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, deleted: 0 });
  });

  it("turns a repo throw into a 500 carrying a request_id", async () => {
    const spy = muteConsole();
    const { app } = makeApp({
      softDelete: async () => {
        throw new Error("deadlock detected");
      },
    });

    const res = await request(app).delete("/chat/conversations/sess_head");

    expect(res.status).toBe(500);
    expect(res.body.error).toBe("internal_error");
    expect(res.body.request_id).toMatch(/^req_/);
    // The detail stays in the log, not the response body.
    expect(JSON.stringify(res.body)).not.toContain("deadlock");
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});

// ── GET /chat ────────────────────────────────────────────────────────────

describe("GET /chat", () => {
  it("rejects a non-human caller", async () => {
    const { app } = makeApp({ source: "agent" });
    const res = await request(app).get("/chat");
    expect(res.status).toBe(403);
  });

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

  it("returns the most recent chain's messages by default", async () => {
    const chats = [
      fakeSession({
        id: "sess_old",
        intent: "older thread",
        result_summary: "ok",
        created_at: new Date("2026-04-01T09:00:00Z"),
      }),
      fakeSession({
        id: "sess_new",
        intent: "newer thread",
        result_summary: "sure",
        created_at: new Date("2026-04-01T12:00:00Z"),
      }),
    ];
    const { app } = makeApp({ chats });

    const res = await request(app).get("/chat");

    expect(res.status).toBe(200);
    expect(res.body.conversation_id).toBe("sess_new");
    expect(res.body.prior_session_id).toBe("sess_new");
    expect(res.body.agent).toEqual({
      id: AGENT_ID,
      name: "Ada's team",
      hierarchy: "team",
    });
    expect(res.body.messages).toEqual([
      { id: "u_sess_new", role: "user", content: "newer thread" },
      { id: "a_sess_new", role: "agent", content: "sure", session_id: "sess_new" },
    ]);
  });

  it("returns the chain named by ?c= instead of the newest", async () => {
    const chats = [
      fakeSession({
        id: "sess_old",
        intent: "older thread",
        created_at: new Date("2026-04-01T09:00:00Z"),
      }),
      fakeSession({
        id: "sess_new",
        intent: "newer thread",
        created_at: new Date("2026-04-01T12:00:00Z"),
      }),
    ];
    const { app } = makeApp({ chats });

    const res = await request(app).get("/chat").query({ c: "sess_old" });

    expect(res.body.conversation_id).toBe("sess_old");
  });

  it("renders an empty state, not a 404, for an unknown ?c=", async () => {
    const { app } = makeApp({ chats: [fakeSession({ id: "sess_a" })] });

    const res = await request(app).get("/chat").query({ c: "sess_missing" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      agent: { id: AGENT_ID, name: "Ada's team", hierarchy: "team" },
      messages: [],
      prior_session_id: null,
      conversation_id: null,
    });
  });

  it("renders a wake turn as a system message carrying only the summary", async () => {
    const chats = [
      fakeSession({
        id: "sess_wake",
        intent: `${SYSTEM_WAKE_INTENT_OPEN}task_1 finished\n\nDecide next steps.${SYSTEM_WAKE_INTENT_CLOSE}`,
        result_summary: "acknowledged",
      }),
    ];
    const { app } = makeApp({ chats });

    const res = await request(app).get("/chat");

    expect(res.body.messages[0]).toEqual({
      id: "w_sess_wake",
      role: "system",
      content: "task_1 finished",
      session_id: "sess_wake",
    });
  });

  it("flags the tail session as in flight so the UI can resume its indicator", async () => {
    const { app } = makeApp({
      chats: [fakeSession({ id: "sess_running", status: "running" })],
    });

    const res = await request(app).get("/chat");

    expect(res.body.in_flight_session_id).toBe("sess_running");
  });

  it("leaves in_flight_session_id unset once the tail is terminal", async () => {
    const { app } = makeApp({
      chats: [fakeSession({ id: "sess_done", status: "succeeded" })],
    });

    const res = await request(app).get("/chat");

    expect(res.body.in_flight_session_id).toBeUndefined();
  });

  it("caps rehydrated history at half the message limit, keeping the tail", async () => {
    // HISTORY_LIMIT is 50 messages ≈ 25 sessions; 30 turns must trim to
    // the newest 25, oldest-first.
    const chats = Array.from({ length: 30 }, (_, i) =>
      fakeSession({
        id: `sess_${String(i).padStart(2, "0")}`,
        ...(i === 0 ? {} : { prior_session_id: `sess_${String(i - 1).padStart(2, "0")}` }),
        intent: `turn ${i}`,
        created_at: new Date(Date.UTC(2026, 3, 1, 10, i)),
      }),
    );
    const { app } = makeApp({ chats });

    const res = await request(app).get("/chat");

    const userTurns = (res.body.messages as Array<{ role: string; content: string }>)
      .filter((m) => m.role === "user")
      .map((m) => m.content);
    expect(userTurns).toHaveLength(25);
    expect(userTurns[0]).toBe("turn 5");
    expect(userTurns.at(-1)).toBe("turn 29");
    expect(res.body.conversation_id).toBe("sess_00");
  });

  it("reports a runtime mismatch when the chain is pinned to another CLI", async () => {
    const { app, findRuntimeById } = makeApp({
      chats: [fakeSession({ id: "sess_a", runtime_id: "rt_1" })],
      runtime: { id: "rt_1", cli: "codex" } as unknown as Runtime,
    });

    const res = await request(app).get("/chat");

    expect(findRuntimeById).toHaveBeenCalledWith("rt_1");
    expect(res.body.runtime_mismatch).toEqual({
      pinned_cli: "codex",
      current_cli: "claude",
    });
  });

  it.each([
    ["the pinned CLI matches", { id: "rt_1", cli: "claude" }],
    ["the pinned CLI is unrecognized", { id: "rt_1", cli: "cursor-agent-9000" }],
    ["the runtime row is gone", undefined],
  ])("omits runtime_mismatch when %s", async (_label, runtime) => {
    const { app } = makeApp({
      chats: [fakeSession({ id: "sess_a", runtime_id: "rt_1" })],
      runtime: runtime as unknown as Runtime | undefined,
    });

    const res = await request(app).get("/chat");

    expect(res.body.runtime_mismatch).toBeUndefined();
  });

  it("skips the runtime lookup entirely for an unpinned chain", async () => {
    const { app, findRuntimeById } = makeApp({ chats: [fakeSession({ id: "sess_a" })] });

    const res = await request(app).get("/chat");

    expect(findRuntimeById).not.toHaveBeenCalled();
    expect(res.body.runtime_mismatch).toBeUndefined();
  });
});

// ── POST /chat ───────────────────────────────────────────────────────────

describe("POST /chat validation", () => {
  it("rejects a non-human caller", async () => {
    const { app } = makeApp({ source: "agent" });
    const res = await request(app).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(403);
  });

  it.each([
    ["an empty body", {}],
    ["a blank message", { message: "   " }],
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

describe("POST /chat idempotent replay", () => {
  const RETRY_ID = "sess_abcdefghijkl";

  it("replays a finished turn instead of spawning another subprocess", async () => {
    const { app, dispatchTask, findSessionById } = makeApp({
      existing: fakeSession({
        id: RETRY_ID,
        status: "succeeded",
        result_summary: "already answered",
      }),
    });

    const res = await request(app)
      .post("/chat")
      .send({ message: "hi", session_id: RETRY_ID });

    expect(findSessionById).toHaveBeenCalledWith(RETRY_ID);
    expect(dispatchTask).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      session_id: RETRY_ID,
      response: "already answered",
      status: "succeeded",
      replayed: true,
    });
  });

  it("409s while the retried session is still running", async () => {
    const { app, dispatchTask } = makeApp({
      existing: fakeSession({ id: RETRY_ID, status: "running" }),
    });

    const res = await request(app)
      .post("/chat")
      .send({ message: "hi", session_id: RETRY_ID });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("session_in_flight");
    expect(dispatchTask).not.toHaveBeenCalled();
  });

  it("403s when the session id belongs to another caller's agent", async () => {
    const { app, dispatchTask } = makeApp({
      existing: fakeSession({ id: RETRY_ID, agent_id: "agent_other" }),
    });

    const res = await request(app)
      .post("/chat")
      .send({ message: "hi", session_id: RETRY_ID });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("session_belongs_to_other_caller");
    expect(dispatchTask).not.toHaveBeenCalled();
  });

  it("runs the turn when the pre-minted row is still pending", async () => {
    const { app, dispatchTask } = makeApp({
      existing: fakeSession({ id: RETRY_ID, status: "pending" }),
    });

    const res = await request(app)
      .post("/chat")
      .send({ message: "hi", session_id: RETRY_ID });

    expect(res.status).toBe(200);
    expect(dispatchTask).toHaveBeenCalled();
    expect(res.body.replayed).toBeUndefined();
  });

  it("falls through when the row exists but is not a chat session", async () => {
    const { app, dispatchTask } = makeApp({
      existing: fakeSession({ id: RETRY_ID, type: "task", status: "succeeded" }),
    });

    const res = await request(app)
      .post("/chat")
      .send({ message: "hi", session_id: RETRY_ID });

    expect(res.status).toBe(200);
    expect(dispatchTask).toHaveBeenCalled();
  });

  it("ignores a session_id that does not match the minted-id format", async () => {
    const { app, findSessionById, dispatchTask } = makeApp();

    const res = await request(app)
      .post("/chat")
      .send({ message: "hi", session_id: "not-a-session-id" });

    expect(findSessionById).not.toHaveBeenCalled();
    expect(dispatchTask.mock.calls[0]?.[0]).toMatchObject({
      sessionIdOverride: undefined,
    });
    expect(res.status).toBe(200);
  });

  it("passes a well-formed session_id to dispatch as the override", async () => {
    const { app, dispatchTask } = makeApp({ existing: undefined });

    await request(app).post("/chat").send({ message: "hi", session_id: RETRY_ID });

    expect(dispatchTask.mock.calls[0]?.[0]).toMatchObject({
      sessionIdOverride: RETRY_ID,
    });
  });
});

describe("POST /chat rate limiting", () => {
  it("429s with turn_in_flight while the person's previous turn runs", async () => {
    const rateLimiter = new ChatRateLimiter({ maxConcurrent: 1 });
    rateLimiter.acquire(PERSON); // occupy the only concurrent slot
    const { app, dispatchTask } = makeApp({ rateLimiter });

    const res = await request(app).post("/chat").send({ message: "hi" });

    expect(res.status).toBe(429);
    expect(res.body.error).toBe("turn_in_flight");
    expect(res.headers["retry-after"]).toBeDefined();
    expect(dispatchTask).not.toHaveBeenCalled();
  });

  it("429s with rate_limited once the sliding window is full", async () => {
    const rateLimiter = new ChatRateLimiter({ maxConcurrent: 5, maxPerWindow: 2 });
    burnWindowSlot(rateLimiter, PERSON);
    burnWindowSlot(rateLimiter, PERSON);
    const { app } = makeApp({ rateLimiter });

    const res = await request(app).post("/chat").send({ message: "hi" });

    expect(res.status).toBe(429);
    expect(res.body.error).toBe("rate_limited");
    expect(res.body.retry_after_ms).toBeGreaterThan(0);
  });

  it("releases the slot after a turn so the next one is admitted", async () => {
    const rateLimiter = new ChatRateLimiter({ maxConcurrent: 1 });
    const { app } = makeApp({ rateLimiter });

    const first = await request(app).post("/chat").send({ message: "one" });
    const second = await request(app).post("/chat").send({ message: "two" });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
  });

  it("releases the slot when dispatch throws", async () => {
    const spy = muteConsole();
    const rateLimiter = new ChatRateLimiter({ maxConcurrent: 1 });
    let calls = 0;
    const { app } = makeApp({
      rateLimiter,
      dispatch: async () => {
        if (calls++ === 0) throw new Error("dispatch exploded");
        return { session: fakeSession({ id: "sess_new" }), runtime_id: null };
      },
    });

    const first = await request(app).post("/chat").send({ message: "one" });
    const second = await request(app).post("/chat").send({ message: "two" });

    expect(first.status).toBe(500);
    expect(second.status).toBe(200);
    spy.mockRestore();
  });

  it("releases the slot when the daemon turns out to be offline", async () => {
    const rateLimiter = new ChatRateLimiter({ maxConcurrent: 1 });
    const { app } = makeApp({
      rateLimiter,
      isOnline: false,
      dispatch: async () => ({
        session: fakeSession({ id: "sess_new" }),
        runtime_id: "rt_1",
      }),
    });

    const first = await request(app).post("/chat").send({ message: "one" });
    const second = await request(app).post("/chat").send({ message: "two" });

    expect(first.status).toBe(503);
    expect(second.status).toBe(503);
  });
});

describe("POST /chat dispatch", () => {
  it("dispatches a fresh chat turn and returns the resolved reply", async () => {
    const { app, dispatchTask, register } = makeApp();

    const res = await request(app).post("/chat").send({ message: "  hello  " });

    expect(dispatchTask).toHaveBeenCalledWith({
      agentId: AGENT_ID,
      intent: "hello",
      reason: { kind: "fresh" },
      type: "chat",
      sessionIdOverride: undefined,
    });
    expect(register).toHaveBeenCalledWith("sess_new", 90_000);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      agent: { id: AGENT_ID, name: "Ada's team", hierarchy: "team" },
      session_id: "sess_new",
      response: "hi there",
      status: "succeeded",
      view_refs: [],
    });
    expect(res.body.replayed).toBeUndefined();
  });

  it("sends prior_session_id through as a chat_continuation resume reason", async () => {
    const { app, dispatchTask } = makeApp();

    await request(app)
      .post("/chat")
      .send({ message: "and then?", prior_session_id: "sess_prior" });

    expect(dispatchTask.mock.calls[0]?.[0]).toMatchObject({
      reason: { kind: "chat_continuation", prior_session_id: "sess_prior" },
    });
  });

  it("ignores a non-string prior_session_id", async () => {
    const { app, dispatchTask } = makeApp();

    await request(app).post("/chat").send({ message: "hi", prior_session_id: 7 });

    expect(dispatchTask.mock.calls[0]?.[0]).toMatchObject({ reason: { kind: "fresh" } });
  });

  it("503s rather than hanging when the bound daemon is offline", async () => {
    const { app, register, isOnline } = makeApp({
      isOnline: false,
      dispatch: async () => ({
        session: fakeSession({ id: "sess_new" }),
        runtime_id: "rt_1",
      }),
    });

    const res = await request(app).post("/chat").send({ message: "hi" });

    expect(isOnline).toHaveBeenCalledWith("rt_1");
    expect(res.status).toBe(503);
    expect(res.body.error).toBe("agent_offline");
    expect(register).not.toHaveBeenCalled();
  });

  it("still waits on the resolver for a null-runtime (executor) dispatch", async () => {
    const { app, register, isOnline } = makeApp({
      isOnline: false,
      dispatch: async () => ({
        session: fakeSession({ id: "sess_new" }),
        runtime_id: null,
      }),
    });

    const res = await request(app).post("/chat").send({ message: "hi" });

    expect(isOnline).not.toHaveBeenCalled();
    expect(register).toHaveBeenCalled();
    expect(res.status).toBe(200);
  });

  it("500s with a request_id when dispatch throws", async () => {
    const spy = muteConsole();
    const { app } = makeApp({
      dispatch: async () => {
        throw new Error("no runtime");
      },
    });

    const res = await request(app).post("/chat").send({ message: "hi" });

    expect(res.status).toBe(500);
    expect(res.body.error).toBe("internal_error");
    expect(res.body.request_id).toMatch(/^req_/);
    spy.mockRestore();
  });

  it("504s when the resolver times out", async () => {
    const { app } = makeApp({
      register: async () => {
        throw new Error("chat resolver timeout (90000ms) for sess_new");
      },
    });

    const res = await request(app).post("/chat").send({ message: "hi" });

    expect(res.status).toBe(504);
    expect(res.body).toMatchObject({
      error: "chat_turn_timeout",
      timeout_ms: 90_000,
    });
  });

  it("500s on a non-timeout resolver rejection", async () => {
    const spy = muteConsole();
    const { app } = makeApp({
      register: async () => {
        throw new Error("chat resolver already registered for sess_new");
      },
    });

    const res = await request(app).post("/chat").send({ message: "hi" });

    expect(res.status).toBe(500);
    expect(res.body.error).toBe("internal_error");
    spy.mockRestore();
  });

  it("maps a failed turn to the daemon-log pointer rather than empty text", async () => {
    const { app } = makeApp({
      register: async () =>
        fakeSession({
          id: "sess_new",
          status: "failed",
          result_summary: "CLI exited with code 1",
        }),
    });

    const res = await request(app).post("/chat").send({ message: "hi" });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("failed");
    expect(res.body.response).toContain("beevibe-daemon start");
  });

  it("splits directives out of the reply into view_refs and open_view", async () => {
    const { app } = makeApp({
      register: async () =>
        fakeSession({
          id: "sess_new",
          status: "succeeded",
          result_summary: 'Done.\n<open_view path="/tasks" label="Tasks" />',
        }),
    });

    const res = await request(app).post("/chat").send({ message: "hi" });

    expect(res.body.response).toBe("Done.");
    expect(res.body.open_view).toEqual({ path: "/tasks", label: "Tasks" });
  });
});

describe("POST /chat onboarding flip", () => {
  it("marks onboarding complete after the first successful turn", async () => {
    const { app, updatePerson } = makeApp({ person: fakePerson() });

    await request(app).post("/chat").send({ message: "hi" });

    expect(updatePerson).toHaveBeenCalledWith(PERSON, {
      onboarding_completed_at: expect.any(Date),
    });
  });

  it("does not re-flip for a person who already finished onboarding", async () => {
    const { app, updatePerson } = makeApp({
      person: fakePerson({ onboarding_completed_at: new Date("2026-04-01") }),
    });

    await request(app).post("/chat").send({ message: "hi" });

    expect(updatePerson).not.toHaveBeenCalled();
  });

  it("does not flip when the first turn failed", async () => {
    const { app, updatePerson } = makeApp({
      register: async () => fakeSession({ id: "sess_new", status: "failed" }),
    });

    await request(app).post("/chat").send({ message: "hi" });

    expect(updatePerson).not.toHaveBeenCalled();
  });

  it("still answers the turn when the flip write fails", async () => {
    // The flip is fire-and-forget: a flaky write must not turn a good
    // turn into a 500.
    const spy = muteConsole();
    const { app, updatePerson } = makeApp({
      personUpdate: async () => {
        throw new Error("connection terminated");
      },
    });

    const res = await request(app).post("/chat").send({ message: "hi" });
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());

    expect(updatePerson).toHaveBeenCalled();
    expect(res.status).toBe(200);
    expect(res.body.response).toBe("hi there");
    expect(spy.mock.calls.flat().join(" ")).toContain(
      "onboarding_completed_at flip failed",
    );
    spy.mockRestore();
  });
});
