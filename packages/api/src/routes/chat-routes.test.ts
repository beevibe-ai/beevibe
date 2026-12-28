/**
 * Chat HTTP surface — unit tests with vitest fakes (no DB, no CLI).
 *
 * `chat-internals.test.ts` already covers the three pure exports
 * (`groupIntoConversations`, `failureMessageFor`, `chainToMessages`).
 * This file covers the four request handlers `createChatRouter` mounts,
 * which were the bulk of the module's uncovered lines:
 *
 *   - `GET  /conversations`        — chain → conversation-card mapping
 *   - `DELETE /conversations/:id`  — soft delete + ownership scoping
 *   - `GET  /`                     — history rehydration, `?c=` selection,
 *                                    in-flight tail, runtime-pin mismatch
 *   - `POST /`                     — validation, idempotent replay, rate
 *                                    limiting, daemon-offline, timeout,
 *                                    onboarding flip
 *
 * Every dependency is an injected interface, so the whole surface runs
 * against fakes. The one deliberate exception is `ChatRateLimiter`: the
 * route builds a default when none is passed, so the tests that exercise
 * 429s inject one with a tight ceiling and a deterministic clock.
 */
import express, { json } from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Agent,
  AgentRepository,
  Person,
  PersonRepository,
  RuntimeRepository,
  Session,
  SessionRepository,
} from "@beevibe/core";
import type { DispatchService } from "@beevibe/core/services/dispatch-service";
import { ChatRateLimiter } from "./chat-rate-limit.js";
import { createChatRouter, type ChatRoutesDeps } from "./chat.js";
import type { ChatResolver } from "../runtime/chat-resolver.js";
import type { DaemonHub } from "../runtime/hub.js";

const PERSON = "person_1";
const AGENT = "agent_a";

/* ------------------------------------------------------------------ *
 * Fakes
 * ------------------------------------------------------------------ */

function makeAgentRepo(): AgentRepository {
  return {
    findById: vi.fn(),
    findByApiKey: vi.fn(),
    findTopLevelForOwner: vi.fn(),
    findSubordinates: vi.fn(),
    findPeers: vi.fn(),
    findParent: vi.fn(),
    findByLevel: vi.fn(),
    findDescendantIds: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  } as unknown as AgentRepository;
}

function makePersonRepo(): PersonRepository {
  return {
    findById: vi.fn(),
    findByEmail: vi.fn(),
    findByApiKey: vi.fn(),
    findManyByIds: vi.fn(),
    create: vi.fn(),
    update: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn(),
  } as unknown as PersonRepository;
}

function makeSessionRepo(): SessionRepository {
  return {
    findById: vi.fn(),
    findLatestForTask: vi.fn(),
    listForTask: vi.fn(),
    listForAgent: vi.fn(),
    listChatForAgent: vi.fn().mockResolvedValue([]),
    softDeleteChatChain: vi.fn().mockResolvedValue(0),
    countRunningByAgent: vi.fn(),
    listRunningWithPid: vi.fn(),
    listDaemonOrphaned: vi.fn(),
    listPendingForRuntimeIds: vi.fn(),
    claimNextForRuntime: vi.fn(),
    claimNextForServerFallback: vi.fn(),
    cancelPendingForTask: vi.fn(),
    countOwnedByDaemon: vi.fn(),
    findLatestForAgentInRoom: vi.fn(),
    listRunningInRoom: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
  } as unknown as SessionRepository;
}

function makeRuntimeRepo(): RuntimeRepository {
  return {
    findById: vi.fn().mockResolvedValue(undefined),
    findByDaemonAndCli: vi.fn(),
    listByDaemon: vi.fn(),
    listByOwnerAndCli: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    heartbeat: vi.fn(),
  } as unknown as RuntimeRepository;
}

function fakeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: AGENT,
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

/** A chat session row as `listChatForAgent` would return it. */
function chatSession(overrides: Partial<Session> = {}): Session {
  return {
    id: "sess_aaaaaaaaaaaa",
    agent_id: AGENT,
    type: "chat",
    status: "succeeded",
    intent: "hello",
    result_summary: "hi there",
    created_at: new Date("2026-04-01T00:00:00Z"),
    ...overrides,
  } as Session;
}

function stubAuth(source: "human" | "agent" | "none" = "human") {
  return (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    if (source === "human") {
      req.caller = {
        source: "human",
        agentId: AGENT,
        hierarchyLevel: "team",
        personId: PERSON,
      };
    } else if (source === "agent") {
      req.caller = { source: "agent", agentId: AGENT, hierarchyLevel: "ic" };
    }
    next();
  };
}

interface AppOpts {
  source?: "human" | "agent" | "none";
  agentRepo?: AgentRepository;
  personRepo?: PersonRepository;
  sessionRepo?: SessionRepository;
  runtimeRepo?: RuntimeRepository;
  dispatchService?: Partial<DispatchService>;
  chatResolver?: Partial<ChatResolver>;
  hub?: Partial<DaemonHub>;
  rateLimiter?: ChatRateLimiter;
}

function makeApp(opts: AppOpts = {}) {
  const agentRepo = opts.agentRepo ?? makeAgentRepo();
  const personRepo = opts.personRepo ?? makePersonRepo();
  const sessionRepo = opts.sessionRepo ?? makeSessionRepo();
  const runtimeRepo = opts.runtimeRepo ?? makeRuntimeRepo();
  const dispatchService = (opts.dispatchService ?? {
    dispatchTask: vi.fn(),
  }) as unknown as DispatchService;
  const chatResolver = (opts.chatResolver ?? {
    register: vi.fn(),
  }) as unknown as ChatResolver;
  const hub = (opts.hub ?? { isOnline: vi.fn().mockReturnValue(true) }) as unknown as DaemonHub;

  const deps: ChatRoutesDeps = {
    authMiddleware: stubAuth(opts.source ?? "human"),
    agentRepo,
    personRepo,
    runtimeRepo,
    sessionRepo,
    dispatchService,
    chatResolver,
    hub,
    ...(opts.rateLimiter ? { rateLimiter: opts.rateLimiter } : {}),
  };

  const app = express();
  app.use(json());
  app.use("/chat", createChatRouter(deps));
  return { app, agentRepo, personRepo, sessionRepo, runtimeRepo, dispatchService, chatResolver, hub };
}

/** Silence the route's intentional `console.error` on the 500 paths. */
let errSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  errSpy.mockRestore();
  vi.restoreAllMocks();
});

/* ------------------------------------------------------------------ *
 * GET /chat/conversations
 * ------------------------------------------------------------------ */

describe("GET /chat/conversations", () => {
  it("rejects a non-human caller with 403", async () => {
    const { app } = makeApp({ source: "agent" });
    const res = await request(app).get("/chat/conversations");
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("human_required");
  });

  it("returns an empty list when the caller has no primary agent", async () => {
    const { app, agentRepo, sessionRepo } = makeApp();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(undefined);
    const res = await request(app).get("/chat/conversations");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, conversations: [] });
    // Short-circuits before touching the session repo.
    expect(sessionRepo.listChatForAgent).not.toHaveBeenCalled();
  });

  it("maps each chain to a card with title, turn count, last_at and preview", async () => {
    const { app, agentRepo, sessionRepo } = makeApp();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      chatSession({ id: "sess_aaaaaaaaaaaa", intent: "first turn", result_summary: "r1" }),
      chatSession({
        id: "sess_bbbbbbbbbbbb",
        prior_session_id: "sess_aaaaaaaaaaaa",
        intent: "second turn",
        result_summary: "the latest reply",
        created_at: new Date("2026-04-02T00:00:00Z"),
      }),
    ]);

    const res = await request(app).get("/chat/conversations");
    expect(res.status).toBe(200);
    expect(res.body.conversations).toHaveLength(1);
    expect(res.body.conversations[0]).toEqual({
      head_id: "sess_aaaaaaaaaaaa",
      title: "first turn",
      turn_count: 2,
      last_at: "2026-04-02T00:00:00.000Z",
      last_preview: "the latest reply",
    });
  });

  it("truncates a long first-turn intent into the thread title at 80 chars", async () => {
    const { app, agentRepo, sessionRepo } = makeApp();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      chatSession({ intent: "x".repeat(200) }),
    ]);

    const res = await request(app).get("/chat/conversations");
    const { title } = res.body.conversations[0];
    expect(title).toHaveLength(80);
    expect(title.endsWith("…")).toBe(true);
  });

  it("collapses whitespace and ellipsizes a preview past 140 chars", async () => {
    const { app, agentRepo, sessionRepo } = makeApp();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      chatSession({ result_summary: `line one\n\n  line  two ${"y".repeat(200)}` }),
    ]);

    const { last_preview } = (await request(app).get("/chat/conversations")).body
      .conversations[0];
    expect(last_preview).toHaveLength(140);
    expect(last_preview.startsWith("line one line two ")).toBe(true);
    expect(last_preview.endsWith("…")).toBe(true);
  });

  it("falls back to the error, then the intent, when there is no summary", async () => {
    const { app, agentRepo, sessionRepo } = makeApp();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      chatSession({
        id: "sess_aaaaaaaaaaaa",
        result_summary: undefined,
        error: "boom",
        status: "failed",
      }),
      chatSession({
        id: "sess_cccccccccccc",
        intent: "only an intent",
        result_summary: undefined,
        error: undefined,
        status: "pending",
        created_at: new Date("2026-04-03T00:00:00Z"),
      }),
    ]);

    const byHead = Object.fromEntries(
      (await request(app).get("/chat/conversations")).body.conversations.map(
        (c: { head_id: string; last_preview: string }) => [c.head_id, c.last_preview],
      ),
    );
    expect(byHead["sess_aaaaaaaaaaaa"]).toBe("boom");
    expect(byHead["sess_cccccccccccc"]).toBe("only an intent");
  });

  it("caps the response at 50 conversations even when more chains exist", async () => {
    const { app, agentRepo, sessionRepo } = makeApp();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue(
      Array.from({ length: 60 }, (_, i) =>
        chatSession({
          id: `sess_${String(i).padStart(12, "0")}`,
          created_at: new Date(2026, 3, 1, 0, i),
        }),
      ),
    );

    const res = await request(app).get("/chat/conversations");
    expect(res.body.conversations).toHaveLength(50);
  });

  it("asks the repo for at most CHAT_FETCH_LIMIT rows", async () => {
    const { app, agentRepo, sessionRepo } = makeApp();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    await request(app).get("/chat/conversations");
    expect(sessionRepo.listChatForAgent).toHaveBeenCalledWith(AGENT, 400);
  });
});

/* ------------------------------------------------------------------ *
 * DELETE /chat/conversations/:headId
 * ------------------------------------------------------------------ */

describe("DELETE /chat/conversations/:headId", () => {
  it("rejects a non-human caller with 403", async () => {
    const { app } = makeApp({ source: "agent" });
    const res = await request(app).delete("/chat/conversations/sess_aaaaaaaaaaaa");
    expect(res.status).toBe(403);
  });

  it("404s when the caller has no primary agent", async () => {
    const { app, agentRepo, sessionRepo } = makeApp();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(undefined);
    const res = await request(app).delete("/chat/conversations/sess_aaaaaaaaaaaa");
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("agent_not_found");
    expect(sessionRepo.softDeleteChatChain).not.toHaveBeenCalled();
  });

  it("soft-deletes the chain scoped to the caller's agent and returns the count", async () => {
    const { app, agentRepo, sessionRepo } = makeApp();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    vi.mocked(sessionRepo.softDeleteChatChain).mockResolvedValue(3);

    const res = await request(app).delete("/chat/conversations/sess_aaaaaaaaaaaa");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, deleted: 3 });
    expect(sessionRepo.softDeleteChatChain).toHaveBeenCalledWith("sess_aaaaaaaaaaaa", AGENT);
  });

  it("is idempotent — a already-deleted chain still returns 200 with deleted: 0", async () => {
    const { app, agentRepo, sessionRepo } = makeApp();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    vi.mocked(sessionRepo.softDeleteChatChain).mockResolvedValue(0);

    const res = await request(app).delete("/chat/conversations/sess_aaaaaaaaaaaa");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, deleted: 0 });
  });

  it("turns a repo failure into a 500 carrying a request_id", async () => {
    const { app, agentRepo, sessionRepo } = makeApp();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    vi.mocked(sessionRepo.softDeleteChatChain).mockRejectedValue(new Error("db down"));

    const res = await request(app).delete("/chat/conversations/sess_aaaaaaaaaaaa");
    expect(res.status).toBe(500);
    expect(res.body.error).toBe("internal_error");
    expect(res.body.request_id).toMatch(/^req_/);
    // The internal detail stays in the log, not the body.
    expect(JSON.stringify(res.body)).not.toContain("db down");
  });
});

/* ------------------------------------------------------------------ *
 * GET /chat
 * ------------------------------------------------------------------ */

describe("GET /chat", () => {
  it("rejects a non-human caller with 403", async () => {
    const { app } = makeApp({ source: "agent" });
    expect((await request(app).get("/chat")).status).toBe(403);
  });

  it("returns a null agent and empty history when none is provisioned", async () => {
    const { app, agentRepo } = makeApp();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(undefined);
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

  it("returns the agent with an empty chain when the agent has no chat sessions", async () => {
    const { app, agentRepo } = makeApp();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    const res = await request(app).get("/chat");
    expect(res.status).toBe(200);
    expect(res.body.agent).toEqual({ id: AGENT, name: "Ada's team", hierarchy: "team" });
    expect(res.body.messages).toEqual([]);
    expect(res.body.conversation_id).toBeNull();
  });

  it("rehydrates the most recent chain as user/agent messages", async () => {
    const { app, agentRepo, sessionRepo } = makeApp();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      chatSession({ id: "sess_aaaaaaaaaaaa", intent: "ping", result_summary: "pong" }),
    ]);

    const res = await request(app).get("/chat");
    expect(res.body.conversation_id).toBe("sess_aaaaaaaaaaaa");
    expect(res.body.prior_session_id).toBe("sess_aaaaaaaaaaaa");
    expect(res.body.messages).toEqual([
      { id: "u_sess_aaaaaaaaaaaa", role: "user", content: "ping" },
      {
        id: "a_sess_aaaaaaaaaaaa",
        role: "agent",
        content: "pong",
        session_id: "sess_aaaaaaaaaaaa",
      },
    ]);
  });

  it("selects a specific conversation when ?c= names a chain head", async () => {
    const { app, agentRepo, sessionRepo } = makeApp();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      chatSession({
        id: "sess_oldoldoldol",
        intent: "older thread",
        created_at: new Date("2026-04-01T00:00:00Z"),
      }),
      chatSession({
        id: "sess_newnewnewne",
        intent: "newer thread",
        created_at: new Date("2026-04-09T00:00:00Z"),
      }),
    ]);

    const res = await request(app).get("/chat").query({ c: "sess_oldoldoldol" });
    expect(res.body.conversation_id).toBe("sess_oldoldoldol");
    expect(res.body.messages[0].content).toBe("older thread");
  });

  it("defaults to the newest chain when ?c= is absent", async () => {
    const { app, agentRepo, sessionRepo } = makeApp();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      chatSession({ id: "sess_oldoldoldol", created_at: new Date("2026-04-01T00:00:00Z") }),
      chatSession({ id: "sess_newnewnewne", created_at: new Date("2026-04-09T00:00:00Z") }),
    ]);

    const res = await request(app).get("/chat");
    expect(res.body.conversation_id).toBe("sess_newnewnewne");
  });

  it("returns the empty state (not a 404) for an unknown ?c=", async () => {
    const { app, agentRepo, sessionRepo } = makeApp();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([chatSession()]);

    const res = await request(app).get("/chat").query({ c: "sess_nosuchchain" });
    expect(res.status).toBe(200);
    expect(res.body.messages).toEqual([]);
    expect(res.body.conversation_id).toBeNull();
    expect(res.body.agent.id).toBe(AGENT);
  });

  it("ignores a repeated ?c= (array) rather than treating it as a head id", async () => {
    const { app, agentRepo, sessionRepo } = makeApp();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      chatSession({ id: "sess_aaaaaaaaaaaa" }),
    ]);

    // `typeof req.query.c === "string"` is false for ?c=a&c=b, so the
    // handler falls back to the most recent chain.
    const res = await request(app).get("/chat?c=sess_aaaaaaaaaaaa&c=sess_bbbbbbbbbbbb");
    expect(res.body.conversation_id).toBe("sess_aaaaaaaaaaaa");
  });

  it("surfaces in_flight_session_id when the tail turn is still running", async () => {
    const { app, agentRepo, sessionRepo } = makeApp();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      chatSession({
        id: "sess_aaaaaaaaaaaa",
        status: "running",
        result_summary: undefined,
      }),
    ]);

    const res = await request(app).get("/chat");
    expect(res.body.in_flight_session_id).toBe("sess_aaaaaaaaaaaa");
  });

  it("omits in_flight_session_id once the tail turn is terminal", async () => {
    const { app, agentRepo, sessionRepo } = makeApp();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([chatSession()]);

    const res = await request(app).get("/chat");
    expect(res.body.in_flight_session_id).toBeUndefined();
  });

  it("trims history to the last 25 sessions of a long chain", async () => {
    const { app, agentRepo, sessionRepo } = makeApp();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    // One 40-turn chain: each turn points at the previous.
    const sessions = Array.from({ length: 40 }, (_, i) =>
      chatSession({
        id: `sess_${String(i).padStart(12, "0")}`,
        ...(i > 0 ? { prior_session_id: `sess_${String(i - 1).padStart(12, "0")}` } : {}),
        intent: `turn ${i}`,
        result_summary: `reply ${i}`,
        created_at: new Date(2026, 3, 1, 0, i),
      }),
    );
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue(sessions);

    const res = await request(app).get("/chat");
    // 25 sessions × 2 messages each.
    expect(res.body.messages).toHaveLength(50);
    expect(res.body.messages[0].content).toBe("turn 15");
    // The conversation id still points at the real head, not the window.
    expect(res.body.conversation_id).toBe("sess_000000000000");
    expect(res.body.prior_session_id).toBe("sess_000000000039");
  });

  it("reports runtime_mismatch when the chain is pinned to another CLI", async () => {
    const { app, agentRepo, sessionRepo, runtimeRepo } = makeApp();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(
      fakeAgent({ runtime_config: { type: "codex" } } as Partial<Agent>),
    );
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      chatSession({ runtime_id: "rt_1" }),
    ]);
    vi.mocked(runtimeRepo.findById).mockResolvedValue({ id: "rt_1", cli: "claude" } as never);

    const res = await request(app).get("/chat");
    expect(res.body.runtime_mismatch).toEqual({
      pinned_cli: "claude",
      current_cli: "codex",
    });
  });

  it("omits runtime_mismatch when the pinned CLI matches the agent's current one", async () => {
    const { app, agentRepo, sessionRepo, runtimeRepo } = makeApp();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      chatSession({ runtime_id: "rt_1" }),
    ]);
    vi.mocked(runtimeRepo.findById).mockResolvedValue({ id: "rt_1", cli: "claude" } as never);

    const res = await request(app).get("/chat");
    expect(res.body.runtime_mismatch).toBeUndefined();
  });

  it("omits runtime_mismatch when the tail has no runtime binding", async () => {
    const { app, agentRepo, sessionRepo, runtimeRepo } = makeApp();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([chatSession()]);

    const res = await request(app).get("/chat");
    expect(res.body.runtime_mismatch).toBeUndefined();
    // No runtime_id → no lookup at all.
    expect(runtimeRepo.findById).not.toHaveBeenCalled();
  });

  it("omits runtime_mismatch when the pinned runtime row is gone", async () => {
    const { app, agentRepo, sessionRepo, runtimeRepo } = makeApp();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      chatSession({ runtime_id: "rt_missing" }),
    ]);
    vi.mocked(runtimeRepo.findById).mockResolvedValue(undefined);

    const res = await request(app).get("/chat");
    expect(res.body.runtime_mismatch).toBeUndefined();
  });

  it("omits runtime_mismatch when the pinned runtime names an unknown CLI", async () => {
    const { app, agentRepo, sessionRepo, runtimeRepo } = makeApp();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      chatSession({ runtime_id: "rt_1" }),
    ]);
    vi.mocked(runtimeRepo.findById).mockResolvedValue({
      id: "rt_1",
      cli: "not-a-real-cli",
    } as never);

    const res = await request(app).get("/chat");
    expect(res.body.runtime_mismatch).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ *
 * POST /chat — validation and replay
 * ------------------------------------------------------------------ */

describe("POST /chat — validation", () => {
  it("rejects a non-human caller with 403", async () => {
    const { app } = makeApp({ source: "agent" });
    const res = await request(app).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(403);
  });

  it("400s on a missing message", async () => {
    const { app } = makeApp();
    const res = await request(app).post("/chat").send({});
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("message_required");
  });

  it("400s on a whitespace-only message", async () => {
    const { app } = makeApp();
    const res = await request(app).post("/chat").send({ message: "   \n  " });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("message_required");
  });

  it("400s on a non-string message", async () => {
    const { app } = makeApp();
    const res = await request(app).post("/chat").send({ message: 42 });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("message_required");
  });

  it("404s when the caller has no primary agent", async () => {
    const { app, agentRepo } = makeApp();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(undefined);
    const res = await request(app).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("no_primary_agent");
  });
});

describe("POST /chat — idempotent replay", () => {
  function replayApp(existing: Partial<Session> | undefined) {
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.findById).mockResolvedValue(existing as Session | undefined);
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    const dispatchTask = vi.fn();
    const ctx = makeApp({
      agentRepo,
      sessionRepo,
      dispatchService: { dispatchTask } as unknown as DispatchService,
    });
    return { ...ctx, dispatchTask };
  }

  const VALID_ID = "sess_abcdefghijkl";

  it("replays a succeeded turn instead of dispatching again", async () => {
    const { app, dispatchTask } = replayApp({
      id: VALID_ID,
      type: "chat",
      agent_id: AGENT,
      status: "succeeded",
      result_summary: "cached reply",
    });

    const res = await request(app)
      .post("/chat")
      .send({ message: "hi", session_id: VALID_ID });

    expect(res.status).toBe(200);
    expect(res.body.replayed).toBe(true);
    expect(res.body.response).toBe("cached reply");
    expect(res.body.session_id).toBe(VALID_ID);
    expect(res.body.agent).toEqual({ id: AGENT, name: "Ada's team", hierarchy: "team" });
    // The whole point: no second subprocess.
    expect(dispatchTask).not.toHaveBeenCalled();
  });

  it("replays a failed turn with the friendlier failure message", async () => {
    const { app, dispatchTask } = replayApp({
      id: VALID_ID,
      type: "chat",
      agent_id: AGENT,
      status: "failed",
      error: "something broke",
    });

    const res = await request(app)
      .post("/chat")
      .send({ message: "hi", session_id: VALID_ID });

    expect(res.status).toBe(200);
    expect(res.body.replayed).toBe(true);
    expect(res.body.status).toBe("failed");
    expect(res.body.response).toBe("something broke");
    expect(dispatchTask).not.toHaveBeenCalled();
  });

  it("403s when the session id belongs to another caller's agent", async () => {
    const { app, dispatchTask } = replayApp({
      id: VALID_ID,
      type: "chat",
      agent_id: "agent_someone_else",
      status: "succeeded",
    });

    const res = await request(app)
      .post("/chat")
      .send({ message: "hi", session_id: VALID_ID });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("session_belongs_to_other_caller");
    expect(dispatchTask).not.toHaveBeenCalled();
  });

  it("409s when the named session is still running", async () => {
    const { app, dispatchTask } = replayApp({
      id: VALID_ID,
      type: "chat",
      agent_id: AGENT,
      status: "running",
    });

    const res = await request(app)
      .post("/chat")
      .send({ message: "hi", session_id: VALID_ID });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("session_in_flight");
    expect(dispatchTask).not.toHaveBeenCalled();
  });

  it("falls through to dispatch when the row exists but is still pending", async () => {
    const { app, dispatchTask } = replayApp({
      id: VALID_ID,
      type: "chat",
      agent_id: AGENT,
      status: "pending",
    });
    dispatchTask.mockRejectedValue(new Error("stop here"));

    const res = await request(app)
      .post("/chat")
      .send({ message: "hi", session_id: VALID_ID });

    // Reached the dispatch path (which we fail deliberately) rather than
    // replaying — that's the assertion.
    expect(dispatchTask).toHaveBeenCalledOnce();
    expect(res.status).toBe(500);
  });

  it("falls through to dispatch when the row is not a chat session", async () => {
    const { app, dispatchTask } = replayApp({
      id: VALID_ID,
      type: "task",
      agent_id: AGENT,
      status: "succeeded",
    });
    dispatchTask.mockRejectedValue(new Error("stop here"));

    await request(app).post("/chat").send({ message: "hi", session_id: VALID_ID });
    expect(dispatchTask).toHaveBeenCalledOnce();
  });

  it("falls through to dispatch when no such row exists", async () => {
    const { app, dispatchTask } = replayApp(undefined);
    dispatchTask.mockRejectedValue(new Error("stop here"));

    await request(app).post("/chat").send({ message: "hi", session_id: VALID_ID });
    expect(dispatchTask).toHaveBeenCalledOnce();
  });

  it("ignores a malformed session_id without looking it up", async () => {
    const { app, sessionRepo, dispatchTask } = replayApp(undefined);
    dispatchTask.mockRejectedValue(new Error("stop here"));

    await request(app).post("/chat").send({ message: "hi", session_id: "not-a-session-id" });

    // Fails the /^sess_[A-Za-z0-9]{12}$/ guard → never becomes an
    // override, so no replay lookup happens.
    expect(sessionRepo.findById).not.toHaveBeenCalled();
    expect(dispatchTask).toHaveBeenCalledWith(
      expect.objectContaining({ sessionIdOverride: undefined }),
    );
  });
});

/* ------------------------------------------------------------------ *
 * POST /chat — dispatch, rate limiting and resolution
 * ------------------------------------------------------------------ */

describe("POST /chat — dispatch and resolution", () => {
  interface RunOpts {
    agent?: Agent;
    person?: Person;
    dispatch?: unknown;
    dispatchError?: Error;
    resolved?: Partial<Session>;
    resolveError?: Error;
    online?: boolean;
    rateLimiter?: ChatRateLimiter;
  }

  function runApp(opts: RunOpts = {}) {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(opts.agent ?? fakeAgent());

    const personRepo = makePersonRepo();
    vi.mocked(personRepo.findById).mockResolvedValue(
      opts.person ?? fakePerson({ onboarding_completed_at: new Date("2026-04-01") } as never),
    );

    const dispatchTask = vi.fn();
    if (opts.dispatchError) dispatchTask.mockRejectedValue(opts.dispatchError);
    else {
      dispatchTask.mockResolvedValue(
        opts.dispatch ?? {
          session: { id: "sess_dispatched1" },
          runtime_id: null,
        },
      );
    }

    const register = vi.fn();
    if (opts.resolveError) register.mockRejectedValue(opts.resolveError);
    else {
      register.mockResolvedValue({
        id: "sess_dispatched1",
        status: "succeeded",
        result_summary: "the answer",
        ...opts.resolved,
      });
    }

    const isOnline = vi.fn().mockReturnValue(opts.online ?? true);

    const ctx = makeApp({
      agentRepo,
      personRepo,
      dispatchService: { dispatchTask } as unknown as DispatchService,
      chatResolver: { register } as unknown as ChatResolver,
      hub: { isOnline } as unknown as DaemonHub,
      ...(opts.rateLimiter ? { rateLimiter: opts.rateLimiter } : {}),
    });
    return { ...ctx, dispatchTask, register, isOnline, personRepo };
  }

  it("dispatches a fresh turn and returns the resolved reply", async () => {
    const { app, dispatchTask, register } = runApp();

    const res = await request(app).post("/chat").send({ message: "  hello  " });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      session_id: "sess_dispatched1",
      response: "the answer",
      status: "succeeded",
      view_refs: [],
    });
    expect(res.body.replayed).toBeUndefined();
    expect(dispatchTask).toHaveBeenCalledWith({
      agentId: AGENT,
      intent: "hello", // trimmed
      reason: { kind: "fresh" },
      type: "chat",
      sessionIdOverride: undefined,
    });
    expect(register).toHaveBeenCalledWith("sess_dispatched1", 90_000);
  });

  it("passes prior_session_id through as a chat_continuation resume reason", async () => {
    const { app, dispatchTask } = runApp();

    await request(app)
      .post("/chat")
      .send({ message: "follow up", prior_session_id: "sess_prevprevprev" });

    expect(dispatchTask).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: { kind: "chat_continuation", prior_session_id: "sess_prevprevprev" },
      }),
    );
  });

  it("ignores a non-string prior_session_id and dispatches fresh", async () => {
    const { app, dispatchTask } = runApp();
    await request(app).post("/chat").send({ message: "hi", prior_session_id: 7 });
    expect(dispatchTask).toHaveBeenCalledWith(
      expect.objectContaining({ reason: { kind: "fresh" } }),
    );
  });

  it("503s when the dispatched session is bound to an offline daemon", async () => {
    const { app, register, isOnline } = runApp({
      dispatch: { session: { id: "sess_dispatched1" }, runtime_id: "rt_1" },
      online: false,
    });

    const res = await request(app).post("/chat").send({ message: "hi" });

    expect(res.status).toBe(503);
    expect(res.body.error).toBe("agent_offline");
    expect(isOnline).toHaveBeenCalledWith("rt_1");
    // Never waits 90s on a daemon that isn't there.
    expect(register).not.toHaveBeenCalled();
  });

  it("proceeds when the session has no runtime binding (executor fallback)", async () => {
    const { app, register, isOnline } = runApp({
      dispatch: { session: { id: "sess_dispatched1" }, runtime_id: null },
    });

    const res = await request(app).post("/chat").send({ message: "hi" });

    expect(res.status).toBe(200);
    expect(isOnline).not.toHaveBeenCalled();
    expect(register).toHaveBeenCalledOnce();
  });

  it("500s when dispatch itself throws", async () => {
    const { app, register } = runApp({ dispatchError: new Error("dispatch exploded") });

    const res = await request(app).post("/chat").send({ message: "hi" });

    expect(res.status).toBe(500);
    expect(res.body.error).toBe("internal_error");
    expect(res.body.request_id).toMatch(/^req_/);
    expect(register).not.toHaveBeenCalled();
  });

  it("504s when the turn exceeds the chat timeout", async () => {
    const { app } = runApp({
      resolveError: new Error("chat resolver timeout (90000ms) for sess_dispatched1"),
    });

    const res = await request(app).post("/chat").send({ message: "hi" });

    expect(res.status).toBe(504);
    expect(res.body).toMatchObject({
      error: "chat_turn_timeout",
      timeout_ms: 90_000,
    });
    expect(res.body.message).toContain("90s");
  });

  it("500s when the resolver rejects for a non-timeout reason", async () => {
    const { app } = runApp({ resolveError: new Error("resolver blew up") });

    const res = await request(app).post("/chat").send({ message: "hi" });

    expect(res.status).toBe(500);
    expect(res.body.error).toBe("internal_error");
  });

  it("renders a failed turn through failureMessageFor", async () => {
    const { app } = runApp({
      resolved: { status: "failed", result_summary: undefined, error: "the CLI died" },
    });

    const res = await request(app).post("/chat").send({ message: "hi" });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("failed");
    expect(res.body.response).toBe("the CLI died");
  });

  it("splits directives out of the reply into open_view and view_refs", async () => {
    const { app } = runApp({
      resolved: {
        status: "succeeded",
        result_summary:
          'Done — see task_abcdefghijkl.\n<open_view path="/tasks" label="Tasks" />',
      },
    });

    const res = await request(app).post("/chat").send({ message: "hi" });

    expect(res.body.open_view).toEqual({ path: "/tasks", label: "Tasks" });
    expect(res.body.view_refs).toEqual(["task_abcdefghijkl"]);
    expect(res.body.response).not.toContain("<open_view");
  });
});

/* ------------------------------------------------------------------ *
 * POST /chat — rate limiting
 * ------------------------------------------------------------------ */

describe("POST /chat — rate limiting", () => {
  function limitedApp(limiter: ChatRateLimiter, register: ReturnType<typeof vi.fn>) {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    const personRepo = makePersonRepo();
    vi.mocked(personRepo.findById).mockResolvedValue(
      fakePerson({ onboarding_completed_at: new Date() } as never),
    );
    const dispatchTask = vi
      .fn()
      .mockResolvedValue({ session: { id: "sess_dispatched1" }, runtime_id: null });

    return makeApp({
      agentRepo,
      personRepo,
      dispatchService: { dispatchTask } as unknown as DispatchService,
      chatResolver: { register } as unknown as ChatResolver,
      rateLimiter: limiter,
    });
  }

  it("429s with turn_in_flight when a turn is already running for the caller", async () => {
    const limiter = new ChatRateLimiter({ maxConcurrent: 1, now: () => 1_000 });
    const register = vi
      .fn()
      .mockResolvedValue({ id: "sess_dispatched1", status: "succeeded", result_summary: "ok" });
    const { app } = limitedApp(limiter, register);

    // Hold the caller's only concurrent slot, as an in-flight turn would.
    // Taking it directly keeps the assertion off a request-timing race.
    const held = limiter.acquire(PERSON);
    expect(held.ok).toBe(true);

    const res = await request(app).post("/chat").send({ message: "two" });
    expect(res.status).toBe(429);
    expect(res.body.error).toBe("turn_in_flight");
    expect(res.body.retry_after_ms).toBeGreaterThan(0);
    expect(res.headers["retry-after"]).toBeDefined();
    // Rejected before any subprocess was dispatched.
    expect(register).not.toHaveBeenCalled();

    if (held.ok) held.release();
    // With the slot back, the next turn goes through.
    expect((await request(app).post("/chat").send({ message: "three" })).status).toBe(200);
  });

  it("429s with rate_limited once the sliding window is full", async () => {
    // Window already full, but nothing in flight → throughput, not concurrent.
    const limiter = new ChatRateLimiter({
      maxConcurrent: 5,
      maxPerWindow: 1,
      windowMs: 60_000,
      now: () => 1_000,
    });
    const register = vi
      .fn()
      .mockResolvedValue({ id: "sess_dispatched1", status: "succeeded", result_summary: "ok" });
    const { app } = limitedApp(limiter, register);

    expect((await request(app).post("/chat").send({ message: "one" })).status).toBe(200);

    const second = await request(app).post("/chat").send({ message: "two" });
    expect(second.status).toBe(429);
    expect(second.body.error).toBe("rate_limited");
    expect(second.headers["retry-after"]).toBe("60");
  });

  it("releases the slot after a successful turn so the next one proceeds", async () => {
    const limiter = new ChatRateLimiter({ maxConcurrent: 1, maxPerWindow: 10, now: () => 1_000 });
    const register = vi
      .fn()
      .mockResolvedValue({ id: "sess_dispatched1", status: "succeeded", result_summary: "ok" });
    const { app } = limitedApp(limiter, register);

    expect((await request(app).post("/chat").send({ message: "one" })).status).toBe(200);
    expect((await request(app).post("/chat").send({ message: "two" })).status).toBe(200);
  });

  it("releases the slot when dispatch throws", async () => {
    const limiter = new ChatRateLimiter({ maxConcurrent: 1, maxPerWindow: 10, now: () => 1_000 });
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    const dispatchTask = vi.fn().mockRejectedValue(new Error("boom"));
    const { app } = makeApp({
      agentRepo,
      dispatchService: { dispatchTask } as unknown as DispatchService,
      rateLimiter: limiter,
    });

    expect((await request(app).post("/chat").send({ message: "one" })).status).toBe(500);
    // A leaked slot would make this a 429 instead.
    expect((await request(app).post("/chat").send({ message: "two" })).status).toBe(500);
    expect(dispatchTask).toHaveBeenCalledTimes(2);
  });

  it("releases the slot when the daemon is offline", async () => {
    const limiter = new ChatRateLimiter({ maxConcurrent: 1, maxPerWindow: 10, now: () => 1_000 });
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    const dispatchTask = vi
      .fn()
      .mockResolvedValue({ session: { id: "sess_dispatched1" }, runtime_id: "rt_1" });
    const { app } = makeApp({
      agentRepo,
      dispatchService: { dispatchTask } as unknown as DispatchService,
      hub: { isOnline: vi.fn().mockReturnValue(false) } as unknown as DaemonHub,
      rateLimiter: limiter,
    });

    expect((await request(app).post("/chat").send({ message: "one" })).status).toBe(503);
    expect((await request(app).post("/chat").send({ message: "two" })).status).toBe(503);
  });
});

/* ------------------------------------------------------------------ *
 * POST /chat — onboarding flip
 * ------------------------------------------------------------------ */

describe("POST /chat — onboarding completion", () => {
  function onboardingApp(opts: {
    onboarded: boolean;
    status?: string;
    updateRejects?: boolean;
  }) {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());

    const personRepo = makePersonRepo();
    vi.mocked(personRepo.findById).mockResolvedValue(
      fakePerson(
        opts.onboarded ? ({ onboarding_completed_at: new Date("2026-04-01") } as never) : {},
      ),
    );
    if (opts.updateRejects) {
      vi.mocked(personRepo.update).mockRejectedValue(new Error("write failed"));
    }

    const dispatchTask = vi
      .fn()
      .mockResolvedValue({ session: { id: "sess_dispatched1" }, runtime_id: null });
    const register = vi.fn().mockResolvedValue({
      id: "sess_dispatched1",
      status: opts.status ?? "succeeded",
      result_summary: "ok",
    });

    return makeApp({
      agentRepo,
      personRepo,
      dispatchService: { dispatchTask } as unknown as DispatchService,
      chatResolver: { register } as unknown as ChatResolver,
    });
  }

  it("flips onboarding_completed_at on the first successful turn", async () => {
    const { app, personRepo } = onboardingApp({ onboarded: false });

    const res = await request(app).post("/chat").send({ message: "hi" });

    expect(res.status).toBe(200);
    await vi.waitFor(() =>
      expect(personRepo.update).toHaveBeenCalledWith(PERSON, {
        onboarding_completed_at: expect.any(Date),
      }),
    );
  });

  it("leaves onboarding_completed_at alone when it is already set", async () => {
    const { app, personRepo } = onboardingApp({ onboarded: true });

    await request(app).post("/chat").send({ message: "hi" });
    expect(personRepo.update).not.toHaveBeenCalled();
  });

  it("does not flip onboarding when the first turn failed", async () => {
    const { app, personRepo } = onboardingApp({ onboarded: false, status: "failed" });

    const res = await request(app).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(200);
    expect(personRepo.update).not.toHaveBeenCalled();
  });

  it("still answers the turn when the onboarding flip write fails", async () => {
    const { app, personRepo } = onboardingApp({ onboarded: false, updateRejects: true });

    // Fire-and-forget: the rejection is logged, never surfaced.
    const res = await request(app).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(200);
    expect(res.body.response).toBe("ok");
    await vi.waitFor(() => expect(personRepo.update).toHaveBeenCalled());
  });

  it("treats a missing person row as not-yet-onboarded", async () => {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    const personRepo = makePersonRepo();
    vi.mocked(personRepo.findById).mockResolvedValue(undefined);
    const dispatchTask = vi
      .fn()
      .mockResolvedValue({ session: { id: "sess_dispatched1" }, runtime_id: null });
    const register = vi
      .fn()
      .mockResolvedValue({ id: "sess_dispatched1", status: "succeeded", result_summary: "ok" });

    const { app } = makeApp({
      agentRepo,
      personRepo,
      dispatchService: { dispatchTask } as unknown as DispatchService,
      chatResolver: { register } as unknown as ChatResolver,
    });

    const res = await request(app).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(personRepo.update).toHaveBeenCalled());
  });
});
