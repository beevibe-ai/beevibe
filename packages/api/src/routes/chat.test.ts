/**
 * `createChatRouter` — the human chat surface's four handlers, with
 * vitest fakes (no DB, no daemon, no CLI).
 *
 * The pure helpers (`groupIntoConversations`, `chainToMessages`,
 * `failureMessageFor`) are already pinned by `chat-internals.test.ts`;
 * this file covers the request/response layer those helpers feed:
 *
 *   - `GET /conversations` — chain → list-item projection (title
 *     truncation, turn_count, the three-way `last_preview` fallback).
 *   - `DELETE /conversations/:headId` — agent scoping and the generic
 *     500 envelope.
 *   - `GET /` — conversation selection via `?c=`, the in-flight tail
 *     hint, and runtime-mismatch detection.
 *   - `POST /` — the branchy one. Validation, idempotent replay,
 *     rate limiting, daemon-offline, the resolver await (success,
 *     timeout, non-timeout rejection) and the onboarding flip.
 *
 * Every error envelope asserted here is one the web client branches
 * on by `error` code, so the codes are part of the contract.
 */
import express, { json } from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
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
import { SYSTEM_WAKE_INTENT_CLOSE, SYSTEM_WAKE_INTENT_OPEN } from "@beevibe/core";
import type { DispatchService } from "@beevibe/core/services/dispatch-service";
import { ChatRateLimiter } from "./chat-rate-limit.js";
import type { ChatResolver } from "../runtime/chat-resolver.js";
import type { DaemonHub } from "../runtime/hub.js";
import { createChatRouter } from "./chat.js";

const PERSON = "person_1";
const AGENT = "agent_a";
const T0 = new Date("2026-06-01T00:00:00Z");

// ── Fakes ────────────────────────────────────────────────────────────────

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
    listChatForAgent: vi.fn().mockResolvedValue([]),
    softDeleteChatChain: vi.fn().mockResolvedValue(0),
  } as unknown as SessionRepository;
}

function makeRuntimeRepo(): RuntimeRepository {
  return { findById: vi.fn() } as unknown as RuntimeRepository;
}

function fakeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: AGENT,
    name: "Ada's team",
    owner_id: PERSON,
    hierarchy_level: "team",
    runtime_config: { type: "claude" },
    created_at: T0,
    updated_at: T0,
    ...overrides,
  } as Agent;
}

function fakePerson(overrides: Partial<Person> = {}): Person {
  return {
    id: PERSON,
    name: "Ada",
    email: "ada@example.com",
    capability_network_enabled: true,
    created_at: T0,
    updated_at: T0,
    ...overrides,
  } as Person;
}

/** A chat `Session` row as `listChatForAgent` / `findById` return it. */
function fakeSession(overrides: Partial<Session> & Pick<Session, "id">): Session {
  return {
    agent_id: AGENT,
    type: "chat",
    status: "succeeded",
    intent: "hello",
    created_at: T0,
    ...overrides,
  } as Session;
}

function fakeRuntime(cli: string): Runtime {
  return {
    id: "rt_1",
    daemon_id: "dmn_1",
    cli,
    capabilities: {},
    created_at: T0,
  };
}

function stubAuth(source: "human" | "agent" = "human") {
  return (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    req.caller =
      source === "human"
        ? { source: "human", agentId: AGENT, hierarchyLevel: "team", personId: PERSON }
        : ({ source: "agent", agentId: AGENT, hierarchyLevel: "ic" } as never);
    next();
  };
}

interface AppOpts {
  agentRepo?: AgentRepository;
  personRepo?: PersonRepository;
  sessionRepo?: SessionRepository;
  runtimeRepo?: RuntimeRepository;
  dispatchService?: DispatchService;
  chatResolver?: ChatResolver;
  hub?: DaemonHub;
  rateLimiter?: ChatRateLimiter;
  source?: "human" | "agent";
}

function makeApp(opts: AppOpts = {}) {
  const agentRepo = opts.agentRepo ?? makeAgentRepo();
  const personRepo = opts.personRepo ?? makePersonRepo();
  const sessionRepo = opts.sessionRepo ?? makeSessionRepo();
  const runtimeRepo = opts.runtimeRepo ?? makeRuntimeRepo();
  const dispatchService =
    opts.dispatchService ?? ({ dispatchTask: vi.fn() } as unknown as DispatchService);
  const chatResolver = opts.chatResolver ?? ({ register: vi.fn() } as unknown as ChatResolver);
  const hub = opts.hub ?? ({ isOnline: vi.fn().mockReturnValue(true) } as unknown as DaemonHub);

  const app = express();
  app.use(json());
  app.use(
    "/",
    createChatRouter({
      authMiddleware: stubAuth(opts.source ?? "human"),
      agentRepo,
      personRepo,
      runtimeRepo,
      sessionRepo,
      dispatchService,
      chatResolver,
      hub,
      ...(opts.rateLimiter ? { rateLimiter: opts.rateLimiter } : {}),
    }),
  );
  return { app, agentRepo, personRepo, sessionRepo, runtimeRepo, dispatchService, chatResolver, hub };
}

/** Wires `findTopLevelForOwner` to resolve `agent` (or undefined). */
function withAgent(agent: Agent | undefined): AgentRepository {
  const repo = makeAgentRepo();
  vi.mocked(repo.findTopLevelForOwner).mockResolvedValue(agent);
  return repo;
}

// ── GET /conversations ───────────────────────────────────────────────────

describe("GET /chat/conversations", () => {
  it("403s a non-human caller", async () => {
    const { app } = makeApp({ source: "agent" });
    const res = await request(app).get("/conversations");
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("human_required");
  });

  it("returns an empty list when the caller has no primary agent", async () => {
    const sessionRepo = makeSessionRepo();
    const { app } = makeApp({ agentRepo: withAgent(undefined), sessionRepo });
    const res = await request(app).get("/conversations");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, conversations: [] });
    // No agent → no history query at all.
    expect(sessionRepo.listChatForAgent).not.toHaveBeenCalled();
  });

  it("projects each chain to head title, turn count and tail preview", async () => {
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      fakeSession({ id: "sess_a", intent: "first question", created_at: T0 }),
      fakeSession({
        id: "sess_b",
        prior_session_id: "sess_a",
        intent: "follow up",
        result_summary: "the answer",
        created_at: new Date("2026-06-01T00:05:00Z"),
      }),
    ]);
    const { app } = makeApp({ agentRepo: withAgent(fakeAgent()), sessionRepo });

    const res = await request(app).get("/conversations");
    expect(res.status).toBe(200);
    expect(res.body.conversations).toEqual([
      {
        head_id: "sess_a",
        title: "first question",
        turn_count: 2,
        last_at: "2026-06-01T00:05:00.000Z",
        last_preview: "the answer",
      },
    ]);
  });

  it("truncates a title longer than CHAT_THREAD_TITLE_MAX", async () => {
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      fakeSession({ id: "sess_a", intent: "x".repeat(200) }),
    ]);
    const { app } = makeApp({ agentRepo: withAgent(fakeAgent()), sessionRepo });

    const res = await request(app).get("/conversations");
    const title: string = res.body.conversations[0].title;
    expect(title.length).toBeLessThanOrEqual(80);
    expect(title.length).toBeLessThan(200);
  });

  it("falls back to error, then intent, for the preview of a turn with no summary", async () => {
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      fakeSession({ id: "sess_a", intent: "asked a thing", error: "boom" }),
      fakeSession({ id: "sess_b", intent: "only an intent" }),
    ]);
    const { app } = makeApp({ agentRepo: withAgent(fakeAgent()), sessionRepo });

    const res = await request(app).get("/conversations");
    const previews = res.body.conversations.map(
      (c: { head_id: string; last_preview: string }) => [c.head_id, c.last_preview],
    );
    expect(previews).toContainEqual(["sess_a", "boom"]);
    expect(previews).toContainEqual(["sess_b", "only an intent"]);
  });

  it("collapses whitespace and ellipsizes a preview past the char cap", async () => {
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      fakeSession({ id: "sess_a", result_summary: `line one\n\n   line  two ${"z".repeat(200)}` }),
    ]);
    const { app } = makeApp({ agentRepo: withAgent(fakeAgent()), sessionRepo });

    const res = await request(app).get("/conversations");
    const preview: string = res.body.conversations[0].last_preview;
    expect(preview).not.toMatch(/\n/);
    expect(preview.startsWith("line one line two")).toBe(true);
    expect(preview.endsWith("…")).toBe(true);
    expect(preview).toHaveLength(140);
  });

  it("caps the list at CONVERSATIONS_LIMIT chains", async () => {
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue(
      Array.from({ length: 60 }, (_, i) =>
        fakeSession({
          id: `sess_${i}`,
          created_at: new Date(T0.getTime() + i * 1000),
        }),
      ),
    );
    const { app } = makeApp({ agentRepo: withAgent(fakeAgent()), sessionRepo });

    const res = await request(app).get("/conversations");
    expect(res.body.conversations).toHaveLength(50);
    // Newest-first: sess_59 leads.
    expect(res.body.conversations[0].head_id).toBe("sess_59");
  });
});

// ── DELETE /conversations/:headId ────────────────────────────────────────

describe("DELETE /chat/conversations/:headId", () => {
  it("403s a non-human caller", async () => {
    const { app } = makeApp({ source: "agent" });
    const res = await request(app).delete("/conversations/sess_a");
    expect(res.status).toBe(403);
  });

  it("404s when the caller has no primary agent", async () => {
    const { app } = makeApp({ agentRepo: withAgent(undefined) });
    const res = await request(app).delete("/conversations/sess_a");
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("agent_not_found");
  });

  it("soft-deletes the chain scoped to the caller's agent", async () => {
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.softDeleteChatChain).mockResolvedValue(3);
    const { app } = makeApp({ agentRepo: withAgent(fakeAgent()), sessionRepo });

    const res = await request(app).delete("/conversations/sess_head");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, deleted: 3 });
    expect(sessionRepo.softDeleteChatChain).toHaveBeenCalledWith("sess_head", AGENT);
  });

  it("is idempotent — re-deleting an already-deleted chain still 200s with 0", async () => {
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.softDeleteChatChain).mockResolvedValue(0);
    const { app } = makeApp({ agentRepo: withAgent(fakeAgent()), sessionRepo });

    const res = await request(app).delete("/conversations/sess_head");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, deleted: 0 });
  });

  it("maps a repo throw to the generic 500 envelope with a request_id", async () => {
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.softDeleteChatChain).mockRejectedValue(new Error("pg down"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { app } = makeApp({ agentRepo: withAgent(fakeAgent()), sessionRepo });

    const res = await request(app).delete("/conversations/sess_head");
    expect(res.status).toBe(500);
    expect(res.body.error).toBe("internal_error");
    expect(res.body.request_id).toMatch(/^req_/);
    // The detail stays server-side.
    expect(JSON.stringify(res.body)).not.toContain("pg down");
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});

// ── GET / ────────────────────────────────────────────────────────────────

describe("GET /chat", () => {
  it("403s a non-human caller", async () => {
    const { app } = makeApp({ source: "agent" });
    expect((await request(app).get("/")).status).toBe(403);
  });

  it("returns a null agent envelope when none is provisioned", async () => {
    const { app } = makeApp({ agentRepo: withAgent(undefined) });
    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      agent: null,
      messages: [],
      prior_session_id: null,
      conversation_id: null,
    });
  });

  it("returns the most recent chain's messages plus the tail as prior_session_id", async () => {
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      fakeSession({ id: "sess_a", intent: "hi", result_summary: "hello back" }),
      fakeSession({
        id: "sess_b",
        prior_session_id: "sess_a",
        intent: "more",
        result_summary: "more back",
        created_at: new Date("2026-06-01T00:05:00Z"),
      }),
    ]);
    const { app } = makeApp({ agentRepo: withAgent(fakeAgent()), sessionRepo });

    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expect(res.body.agent).toEqual({ id: AGENT, name: "Ada's team", hierarchy: "team" });
    expect(res.body.conversation_id).toBe("sess_a");
    expect(res.body.prior_session_id).toBe("sess_b");
    expect(
      res.body.messages.map((m: { role: string; content: string }) => [m.role, m.content]),
    ).toEqual([
      ["user", "hi"],
      ["agent", "hello back"],
      ["user", "more"],
      ["agent", "more back"],
    ]);
    expect(res.body.in_flight_session_id).toBeUndefined();
  });

  it("selects the chain named by ?c= rather than the newest", async () => {
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      fakeSession({ id: "sess_old", intent: "older", created_at: T0 }),
      fakeSession({
        id: "sess_new",
        intent: "newer",
        created_at: new Date("2026-06-02T00:00:00Z"),
      }),
    ]);
    const { app } = makeApp({ agentRepo: withAgent(fakeAgent()), sessionRepo });

    const res = await request(app).get("/").query({ c: "sess_old" });
    expect(res.body.conversation_id).toBe("sess_old");
    expect(res.body.messages[0].content).toBe("older");
  });

  it("returns an empty chain (not 404) when ?c= names a conversation that does not exist", async () => {
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      fakeSession({ id: "sess_a", intent: "hi" }),
    ]);
    const { app } = makeApp({ agentRepo: withAgent(fakeAgent()), sessionRepo });

    const res = await request(app).get("/").query({ c: "sess_missing" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      agent: { id: AGENT, name: "Ada's team", hierarchy: "team" },
      messages: [],
      prior_session_id: null,
      conversation_id: null,
    });
  });

  it("returns the empty-chain envelope when the agent has no chat sessions yet", async () => {
    const { app } = makeApp({ agentRepo: withAgent(fakeAgent()) });
    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expect(res.body.messages).toEqual([]);
    expect(res.body.conversation_id).toBeNull();
  });

  it("surfaces an in-flight tail session so the UI can resume its thinking indicator", async () => {
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      fakeSession({ id: "sess_a", intent: "hi", result_summary: "hello" }),
      fakeSession({
        id: "sess_b",
        prior_session_id: "sess_a",
        intent: "thinking…",
        status: "running",
        result_summary: undefined,
        created_at: new Date("2026-06-01T00:05:00Z"),
      }),
    ]);
    const { app } = makeApp({ agentRepo: withAgent(fakeAgent()), sessionRepo });

    const res = await request(app).get("/");
    expect(res.body.in_flight_session_id).toBe("sess_b");
    // The user bubble is present; the agent reply slot stays empty.
    const roles = res.body.messages.map((m: { role: string }) => m.role);
    expect(roles).toEqual(["user", "agent", "user"]);
  });

  it("renders a <system-wake> turn as a system message", async () => {
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      fakeSession({
        id: "sess_a",
        intent: `${SYSTEM_WAKE_INTENT_OPEN}task_1 finished${SYSTEM_WAKE_INTENT_CLOSE}`,
        result_summary: "took a look",
      }),
    ]);
    const { app } = makeApp({ agentRepo: withAgent(fakeAgent()), sessionRepo });

    const res = await request(app).get("/");
    expect(res.body.messages[0]).toMatchObject({
      role: "system",
      content: "task_1 finished",
      session_id: "sess_a",
    });
  });

  it("renders a failed turn in history with the friendlier failure message", async () => {
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      fakeSession({ id: "sess_a", intent: "hi", result_summary: "hello" }),
      fakeSession({
        id: "sess_b",
        prior_session_id: "sess_a",
        intent: "and then?",
        status: "failed",
        error: "the CLI blew up",
        result_summary: undefined,
        created_at: new Date("2026-06-01T00:05:00Z"),
      }),
    ]);
    const { app } = makeApp({ agentRepo: withAgent(fakeAgent()), sessionRepo });

    const res = await request(app).get("/");
    expect(res.body.messages.at(-1)).toMatchObject({
      id: "a_sess_b",
      role: "agent",
      content: "the CLI blew up",
      session_id: "sess_b",
    });
    // A failed tail is terminal, not in flight.
    expect(res.body.in_flight_session_id).toBeUndefined();
  });

  it("flags a runtime mismatch when the chain is pinned to a different CLI", async () => {
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      fakeSession({ id: "sess_a", intent: "hi", runtime_id: "rt_1" }),
    ]);
    const runtimeRepo = makeRuntimeRepo();
    vi.mocked(runtimeRepo.findById).mockResolvedValue(fakeRuntime("codex"));
    const { app } = makeApp({
      agentRepo: withAgent(fakeAgent({ runtime_config: { type: "claude" } } as Partial<Agent>)),
      sessionRepo,
      runtimeRepo,
    });

    const res = await request(app).get("/");
    expect(res.body.runtime_mismatch).toEqual({ pinned_cli: "codex", current_cli: "claude" });
  });

  it("omits runtime_mismatch when the pinned CLI matches the agent's current one", async () => {
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      fakeSession({ id: "sess_a", intent: "hi", runtime_id: "rt_1" }),
    ]);
    const runtimeRepo = makeRuntimeRepo();
    vi.mocked(runtimeRepo.findById).mockResolvedValue(fakeRuntime("claude"));
    const { app } = makeApp({ agentRepo: withAgent(fakeAgent()), sessionRepo, runtimeRepo });

    const res = await request(app).get("/");
    expect(res.body.runtime_mismatch).toBeUndefined();
  });

  it("omits runtime_mismatch when the tail has no runtime_id (no lookup at all)", async () => {
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      fakeSession({ id: "sess_a", intent: "hi" }),
    ]);
    const runtimeRepo = makeRuntimeRepo();
    const { app } = makeApp({ agentRepo: withAgent(fakeAgent()), sessionRepo, runtimeRepo });

    const res = await request(app).get("/");
    expect(res.body.runtime_mismatch).toBeUndefined();
    expect(runtimeRepo.findById).not.toHaveBeenCalled();
  });

  it("omits runtime_mismatch for a missing runtime row or an unrecognized CLI", async () => {
    for (const row of [undefined, fakeRuntime("some-future-cli")]) {
      const sessionRepo = makeSessionRepo();
      vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
        fakeSession({ id: "sess_a", intent: "hi", runtime_id: "rt_1" }),
      ]);
      const runtimeRepo = makeRuntimeRepo();
      vi.mocked(runtimeRepo.findById).mockResolvedValue(row);
      const { app } = makeApp({ agentRepo: withAgent(fakeAgent()), sessionRepo, runtimeRepo });

      const res = await request(app).get("/");
      expect(res.body.runtime_mismatch).toBeUndefined();
    }
  });

  it("truncates history to the most recent turns of a long chain", async () => {
    const sessionRepo = makeSessionRepo();
    const long = Array.from({ length: 40 }, (_, i) =>
      fakeSession({
        id: `sess_${i}`,
        ...(i > 0 ? { prior_session_id: `sess_${i - 1}` } : {}),
        intent: `turn ${i}`,
        result_summary: `reply ${i}`,
        created_at: new Date(T0.getTime() + i * 1000),
      }),
    );
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue(long);
    const { app } = makeApp({ agentRepo: withAgent(fakeAgent()), sessionRepo });

    const res = await request(app).get("/");
    // 25 sessions kept (ceil(50/2)) × 2 messages each.
    expect(res.body.messages).toHaveLength(50);
    expect(res.body.messages[0].content).toBe("turn 15");
    // The chain head is still reported even though its turn was dropped.
    expect(res.body.conversation_id).toBe("sess_0");
    expect(res.body.prior_session_id).toBe("sess_39");
  });
});

// ── POST / ───────────────────────────────────────────────────────────────

/** A dispatchService whose `dispatchTask` resolves to `session`/`runtime_id`. */
function dispatchTo(session: Session, runtimeId: string | null = null): DispatchService {
  return {
    dispatchTask: vi.fn().mockResolvedValue({ session, runtime_id: runtimeId }),
  } as unknown as DispatchService;
}

/** A resolver that settles with `session` (or rejects with `err`). */
function resolverFor(session?: Session, err?: Error): ChatResolver {
  return {
    register: vi.fn(() => (err ? Promise.reject(err) : Promise.resolve(session))),
  } as unknown as ChatResolver;
}

describe("POST /chat", () => {
  it("403s a non-human caller", async () => {
    const { app } = makeApp({ source: "agent" });
    expect((await request(app).post("/").send({ message: "hi" })).status).toBe(403);
  });

  it("400s an absent, non-string or whitespace-only message", async () => {
    const { app } = makeApp({ agentRepo: withAgent(fakeAgent()) });
    for (const body of [{}, { message: "" }, { message: "   " }, { message: 42 }]) {
      const res = await request(app).post("/").send(body);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("message_required");
    }
  });

  it("404s when the caller has no primary agent", async () => {
    const { app } = makeApp({ agentRepo: withAgent(undefined) });
    const res = await request(app).post("/").send({ message: "hi" });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("no_primary_agent");
  });

  it("dispatches a fresh turn and returns the resolved summary", async () => {
    const pending = fakeSession({ id: "sess_new", status: "pending" });
    const done = fakeSession({ id: "sess_new", result_summary: "the answer" });
    const dispatchService = dispatchTo(pending);
    const personRepo = makePersonRepo();
    vi.mocked(personRepo.findById).mockResolvedValue(
      fakePerson({ onboarding_completed_at: T0 } as Partial<Person>),
    );
    const { app } = makeApp({
      agentRepo: withAgent(fakeAgent()),
      personRepo,
      dispatchService,
      chatResolver: resolverFor(done),
    });

    const res = await request(app).post("/").send({ message: "  a question  " });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      agent: { id: AGENT, name: "Ada's team", hierarchy: "team" },
      session_id: "sess_new",
      response: "the answer",
      status: "succeeded",
      view_refs: [],
    });
    expect(res.body.replayed).toBeUndefined();
    // The message is trimmed, and a turn with no prior is `fresh`.
    expect(dispatchService.dispatchTask).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: AGENT,
        intent: "a question",
        type: "chat",
        reason: { kind: "fresh" },
      }),
    );
  });

  it("passes prior_session_id through as a chat_continuation resume reason", async () => {
    const pending = fakeSession({ id: "sess_new", status: "pending" });
    const dispatchService = dispatchTo(pending);
    const { app } = makeApp({
      agentRepo: withAgent(fakeAgent()),
      dispatchService,
      chatResolver: resolverFor(fakeSession({ id: "sess_new", result_summary: "ok" })),
    });

    await request(app).post("/").send({ message: "more", prior_session_id: "sess_prior" });
    expect(dispatchService.dispatchTask).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: { kind: "chat_continuation", prior_session_id: "sess_prior" },
      }),
    );
  });

  it("honors a well-formed caller session_id and ignores a malformed one", async () => {
    for (const [sessionId, expected] of [
      ["sess_abc123DEF456", "sess_abc123DEF456"],
      ["not-a-session-id", undefined],
      ["sess_tooshort", undefined],
    ] as const) {
      const sessionRepo = makeSessionRepo();
      vi.mocked(sessionRepo.findById).mockResolvedValue(undefined);
      const dispatchService = dispatchTo(fakeSession({ id: "sess_new", status: "pending" }));
      const { app } = makeApp({
        agentRepo: withAgent(fakeAgent()),
        sessionRepo,
        dispatchService,
        chatResolver: resolverFor(fakeSession({ id: "sess_new", result_summary: "ok" })),
      });

      await request(app).post("/").send({ message: "hi", session_id: sessionId });
      expect(dispatchService.dispatchTask).toHaveBeenCalledWith(
        expect.objectContaining({ sessionIdOverride: expected }),
      );
    }
  });

  describe("idempotent replay", () => {
    const CALLER_SESSION = "sess_abc123DEF456";

    it("replays a finished turn instead of spawning another subprocess", async () => {
      const sessionRepo = makeSessionRepo();
      vi.mocked(sessionRepo.findById).mockResolvedValue(
        fakeSession({ id: CALLER_SESSION, result_summary: "already answered" }),
      );
      const dispatchService = dispatchTo(fakeSession({ id: "sess_other", status: "pending" }));
      const { app } = makeApp({
        agentRepo: withAgent(fakeAgent()),
        sessionRepo,
        dispatchService,
      });

      const res = await request(app)
        .post("/")
        .send({ message: "hi", session_id: CALLER_SESSION });
      expect(res.status).toBe(200);
      expect(res.body.replayed).toBe(true);
      expect(res.body.response).toBe("already answered");
      expect(res.body.session_id).toBe(CALLER_SESSION);
      expect(dispatchService.dispatchTask).not.toHaveBeenCalled();
    });

    it("replays a failed turn with the friendlier failure message", async () => {
      const sessionRepo = makeSessionRepo();
      vi.mocked(sessionRepo.findById).mockResolvedValue(
        fakeSession({ id: CALLER_SESSION, status: "failed", error: "the CLI blew up" }),
      );
      const { app } = makeApp({ agentRepo: withAgent(fakeAgent()), sessionRepo });

      const res = await request(app)
        .post("/")
        .send({ message: "hi", session_id: CALLER_SESSION });
      expect(res.status).toBe(200);
      expect(res.body.replayed).toBe(true);
      expect(res.body.status).toBe("failed");
      expect(res.body.response).toBe("the CLI blew up");
    });

    it("409s while the session is still running", async () => {
      const sessionRepo = makeSessionRepo();
      vi.mocked(sessionRepo.findById).mockResolvedValue(
        fakeSession({ id: CALLER_SESSION, status: "running" }),
      );
      const { app } = makeApp({ agentRepo: withAgent(fakeAgent()), sessionRepo });

      const res = await request(app)
        .post("/")
        .send({ message: "hi", session_id: CALLER_SESSION });
      expect(res.status).toBe(409);
      expect(res.body.error).toBe("session_in_flight");
    });

    it("403s when the session id collides with another caller's session", async () => {
      const sessionRepo = makeSessionRepo();
      vi.mocked(sessionRepo.findById).mockResolvedValue(
        fakeSession({ id: CALLER_SESSION, agent_id: "agent_someone_else" }),
      );
      const { app } = makeApp({ agentRepo: withAgent(fakeAgent()), sessionRepo });

      const res = await request(app)
        .post("/")
        .send({ message: "hi", session_id: CALLER_SESSION });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe("session_belongs_to_other_caller");
    });

    it("falls through to the run path for an unknown id, a non-chat row, or a pending row", async () => {
      for (const row of [
        undefined,
        fakeSession({ id: CALLER_SESSION, type: "task" }),
        fakeSession({ id: CALLER_SESSION, status: "pending" }),
      ]) {
        const sessionRepo = makeSessionRepo();
        vi.mocked(sessionRepo.findById).mockResolvedValue(row);
        const dispatchService = dispatchTo(fakeSession({ id: CALLER_SESSION, status: "pending" }));
        const { app } = makeApp({
          agentRepo: withAgent(fakeAgent()),
          sessionRepo,
          dispatchService,
          chatResolver: resolverFor(fakeSession({ id: CALLER_SESSION, result_summary: "ran" })),
        });

        const res = await request(app)
          .post("/")
          .send({ message: "hi", session_id: CALLER_SESSION });
        expect(res.status).toBe(200);
        expect(res.body.replayed).toBeUndefined();
        expect(dispatchService.dispatchTask).toHaveBeenCalled();
      }
    });
  });

  describe("rate limiting", () => {
    it("429s with turn_in_flight when the concurrency slot is taken", async () => {
      const dispatchService = dispatchTo(fakeSession({ id: "sess_new", status: "pending" }));
      const { app } = makeApp({
        agentRepo: withAgent(fakeAgent()),
        dispatchService,
        rateLimiter: new ChatRateLimiter({ maxConcurrent: 0 }),
      });

      const res = await request(app).post("/").send({ message: "hi" });
      expect(res.status).toBe(429);
      expect(res.body.error).toBe("turn_in_flight");
      expect(res.body.retry_after_ms).toBe(1000);
      expect(res.headers["retry-after"]).toBe("1");
      expect(dispatchService.dispatchTask).not.toHaveBeenCalled();
    });

    it("429s with rate_limited once the sliding window is full", async () => {
      const now = T0.getTime();
      const { app } = makeApp({
        agentRepo: withAgent(fakeAgent()),
        dispatchService: dispatchTo(fakeSession({ id: "sess_new", status: "pending" })),
        chatResolver: resolverFor(fakeSession({ id: "sess_new", result_summary: "ok" })),
        rateLimiter: new ChatRateLimiter({ maxPerWindow: 1, windowMs: 60_000, now: () => now }),
      });

      expect((await request(app).post("/").send({ message: "one" })).status).toBe(200);
      const res = await request(app).post("/").send({ message: "two" });
      expect(res.status).toBe(429);
      expect(res.body.error).toBe("rate_limited");
      expect(res.headers["retry-after"]).toBe("60");
    });

    it("releases the slot after a turn so the next one is admitted", async () => {
      const { app } = makeApp({
        agentRepo: withAgent(fakeAgent()),
        dispatchService: dispatchTo(fakeSession({ id: "sess_new", status: "pending" })),
        chatResolver: resolverFor(fakeSession({ id: "sess_new", result_summary: "ok" })),
        rateLimiter: new ChatRateLimiter({ maxConcurrent: 1 }),
      });

      expect((await request(app).post("/").send({ message: "one" })).status).toBe(200);
      expect((await request(app).post("/").send({ message: "two" })).status).toBe(200);
    });

    it("releases the slot when dispatch throws, so a retry is not wedged", async () => {
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      const dispatchService = {
        dispatchTask: vi
          .fn()
          .mockRejectedValueOnce(new Error("dispatch exploded"))
          .mockResolvedValue({
            session: fakeSession({ id: "sess_new", status: "pending" }),
            runtime_id: null,
          }),
      } as unknown as DispatchService;
      const { app } = makeApp({
        agentRepo: withAgent(fakeAgent()),
        dispatchService,
        chatResolver: resolverFor(fakeSession({ id: "sess_new", result_summary: "ok" })),
        rateLimiter: new ChatRateLimiter({ maxConcurrent: 1 }),
      });

      expect((await request(app).post("/").send({ message: "one" })).status).toBe(500);
      expect((await request(app).post("/").send({ message: "two" })).status).toBe(200);
      spy.mockRestore();
    });

    it("releases the slot when the daemon is offline", async () => {
      const hub = { isOnline: vi.fn().mockReturnValue(false) } as unknown as DaemonHub;
      const { app } = makeApp({
        agentRepo: withAgent(fakeAgent()),
        dispatchService: dispatchTo(fakeSession({ id: "sess_new", status: "pending" }), "rt_1"),
        hub,
        rateLimiter: new ChatRateLimiter({ maxConcurrent: 1 }),
      });

      expect((await request(app).post("/").send({ message: "one" })).status).toBe(503);
      expect((await request(app).post("/").send({ message: "two" })).status).toBe(503);
      expect(hub.isOnline).toHaveBeenCalledTimes(2);
    });
  });

  it("503s when the dispatched session is daemon-bound but no daemon is online", async () => {
    const hub = { isOnline: vi.fn().mockReturnValue(false) } as unknown as DaemonHub;
    const chatResolver = resolverFor(fakeSession({ id: "sess_new" }));
    const { app } = makeApp({
      agentRepo: withAgent(fakeAgent()),
      dispatchService: dispatchTo(fakeSession({ id: "sess_new", status: "pending" }), "rt_1"),
      hub,
      chatResolver,
    });

    const res = await request(app).post("/").send({ message: "hi" });
    expect(res.status).toBe(503);
    expect(res.body.error).toBe("agent_offline");
    expect(hub.isOnline).toHaveBeenCalledWith("rt_1");
    // Never waited on a turn that nothing will claim.
    expect(chatResolver.register).not.toHaveBeenCalled();
  });

  it("does not consult the hub for a null-runtime session (executor fallback)", async () => {
    const hub = { isOnline: vi.fn().mockReturnValue(false) } as unknown as DaemonHub;
    const { app } = makeApp({
      agentRepo: withAgent(fakeAgent()),
      dispatchService: dispatchTo(fakeSession({ id: "sess_new", status: "pending" }), null),
      hub,
      chatResolver: resolverFor(fakeSession({ id: "sess_new", result_summary: "ok" })),
    });

    const res = await request(app).post("/").send({ message: "hi" });
    expect(res.status).toBe(200);
    expect(hub.isOnline).not.toHaveBeenCalled();
  });

  it("504s when the resolver times out, naming the budget", async () => {
    const chatResolver = resolverFor(
      undefined,
      new Error("chat resolver timeout (90000ms) for sess_new"),
    );
    const { app } = makeApp({
      agentRepo: withAgent(fakeAgent()),
      dispatchService: dispatchTo(fakeSession({ id: "sess_new", status: "pending" })),
      chatResolver,
    });

    const res = await request(app).post("/").send({ message: "hi" });
    expect(res.status).toBe(504);
    expect(res.body.error).toBe("chat_turn_timeout");
    expect(res.body.timeout_ms).toBe(90_000);
    expect(chatResolver.register).toHaveBeenCalledWith("sess_new", 90_000);
  });

  it("500s when the resolver rejects for a reason other than timeout", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { app } = makeApp({
      agentRepo: withAgent(fakeAgent()),
      dispatchService: dispatchTo(fakeSession({ id: "sess_new", status: "pending" })),
      chatResolver: resolverFor(undefined, new Error("resolver collision")),
    });

    const res = await request(app).post("/").send({ message: "hi" });
    expect(res.status).toBe(500);
    expect(res.body.error).toBe("internal_error");
    spy.mockRestore();
  });

  it("maps a failed turn to the friendlier failure message", async () => {
    const { app } = makeApp({
      agentRepo: withAgent(fakeAgent()),
      dispatchService: dispatchTo(fakeSession({ id: "sess_new", status: "pending" })),
      chatResolver: resolverFor(
        fakeSession({ id: "sess_new", status: "failed", error: "CLI exited with code 1" }),
      ),
    });

    const res = await request(app).post("/").send({ message: "hi" });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("failed");
    // Bare exit line is unhelpful — the daemon-log pointer replaces it.
    expect(res.body.response).toContain("beevibe-daemon start");
  });

  it("flips onboarding_completed_at on the first successful turn", async () => {
    const personRepo = makePersonRepo();
    vi.mocked(personRepo.findById).mockResolvedValue(fakePerson());
    const { app } = makeApp({
      agentRepo: withAgent(fakeAgent()),
      personRepo,
      dispatchService: dispatchTo(fakeSession({ id: "sess_new", status: "pending" })),
      chatResolver: resolverFor(fakeSession({ id: "sess_new", result_summary: "welcome" })),
    });

    const res = await request(app).post("/").send({ message: "hi" });
    expect(res.status).toBe(200);
    expect(personRepo.update).toHaveBeenCalledWith(
      PERSON,
      expect.objectContaining({ onboarding_completed_at: expect.any(Date) }),
    );
  });

  it("does not re-flip onboarding for an already-onboarded person", async () => {
    const personRepo = makePersonRepo();
    vi.mocked(personRepo.findById).mockResolvedValue(
      fakePerson({ onboarding_completed_at: T0 } as Partial<Person>),
    );
    const { app } = makeApp({
      agentRepo: withAgent(fakeAgent()),
      personRepo,
      dispatchService: dispatchTo(fakeSession({ id: "sess_new", status: "pending" })),
      chatResolver: resolverFor(fakeSession({ id: "sess_new", result_summary: "hey" })),
    });

    await request(app).post("/").send({ message: "hi" });
    expect(personRepo.update).not.toHaveBeenCalled();
  });

  it("does not flip onboarding when the first turn fails", async () => {
    const personRepo = makePersonRepo();
    vi.mocked(personRepo.findById).mockResolvedValue(fakePerson());
    const { app } = makeApp({
      agentRepo: withAgent(fakeAgent()),
      personRepo,
      dispatchService: dispatchTo(fakeSession({ id: "sess_new", status: "pending" })),
      chatResolver: resolverFor(
        fakeSession({ id: "sess_new", status: "failed", error: "nope" }),
      ),
    });

    await request(app).post("/").send({ message: "hi" });
    expect(personRepo.update).not.toHaveBeenCalled();
  });

  it("still answers the turn when the onboarding flip write fails", async () => {
    const personRepo = makePersonRepo();
    vi.mocked(personRepo.findById).mockResolvedValue(fakePerson());
    vi.mocked(personRepo.update).mockRejectedValue(new Error("write failed"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { app } = makeApp({
      agentRepo: withAgent(fakeAgent()),
      personRepo,
      dispatchService: dispatchTo(fakeSession({ id: "sess_new", status: "pending" })),
      chatResolver: resolverFor(fakeSession({ id: "sess_new", result_summary: "welcome" })),
    });

    const res = await request(app).post("/").send({ message: "hi" });
    expect(res.status).toBe(200);
    expect(res.body.response).toBe("welcome");
    spy.mockRestore();
  });

  it("surfaces directive-extracted view refs and open_view from the summary", async () => {
    const { app } = makeApp({
      agentRepo: withAgent(fakeAgent()),
      dispatchService: dispatchTo(fakeSession({ id: "sess_new", status: "pending" })),
      chatResolver: resolverFor(
        fakeSession({
          id: "sess_new",
          result_summary: 'Here you go.\n<open_view path="/tasks" label="Tasks" />',
        }),
      ),
    });

    const res = await request(app).post("/").send({ message: "hi" });
    expect(res.status).toBe(200);
    expect(res.body.open_view).toEqual({ path: "/tasks", label: "Tasks" });
    // The directive markup itself is stripped from the visible text.
    expect(res.body.response).not.toContain("open_view");
  });
});
