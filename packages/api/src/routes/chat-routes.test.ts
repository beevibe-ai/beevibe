/**
 * `createChatRouter` HTTP surface — unit tests with vitest fakes (no DB).
 *
 * `chat-internals.test.ts` covers the exported pure helpers
 * (groupIntoConversations / chainToMessages / failureMessageFor); this
 * file covers the four request handlers that wrap them, which carry the
 * risks a pure-function test can't reach:
 *
 *   - `GET /chat` folds runtime-pin detection, in-flight tail detection
 *     and history truncation into one payload the web client branches on.
 *   - `POST /chat` is the money path: an idempotent-replay gate, a
 *     per-person rate limit, a daemon-offline probe and a 90s resolver
 *     await all sit in front of one paid CLI turn. Every early return
 *     must release the rate-limit slot it acquired, or a single failed
 *     turn wedges the caller out of chat until the process restarts.
 *   - `DELETE /chat/conversations/:headId` scopes a destructive write to
 *     the caller's own primary agent.
 */
import express, { json } from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  Agent,
  Person,
  PersonRepository,
  AgentRepository,
  RuntimeRepository,
  SessionRepository,
  Session,
} from "@beevibe/core";
import type { DispatchService } from "@beevibe/core/services/dispatch-service";
import { createChatRouter, type ChatRoutesDeps } from "./chat.js";
import { ChatRateLimiter } from "./chat-rate-limit.js";
import type { ChatResolver } from "../runtime/chat-resolver.js";
import type { DaemonHub } from "../runtime/hub.js";

const PERSON = "person_1";
const AGENT = "agent_a";

// ───────────────────────── fakes ─────────────────────────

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
    update: vi.fn(),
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

/** A chat `Session` row as `listChatForAgent` returns it. */
function chatRow(overrides: Partial<Session> & Pick<Session, "id">): Session {
  return {
    agent_id: AGENT,
    type: "chat",
    status: "succeeded",
    intent: "hello",
    created_at: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  } as Session;
}

function stubAuth(source: "human" | "agent" = "human") {
  return (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    req.caller =
      source === "human"
        ? { source: "human", agentId: AGENT, hierarchyLevel: "team", personId: PERSON }
        : { source: "agent", agentId: AGENT, hierarchyLevel: "ic" };
    next();
  };
}

interface AppOpts {
  agentRepo?: AgentRepository;
  personRepo?: PersonRepository;
  sessionRepo?: SessionRepository;
  runtimeRepo?: RuntimeRepository;
  dispatchService?: Partial<DispatchService>;
  chatResolver?: Partial<ChatResolver>;
  hub?: Partial<DaemonHub>;
  rateLimiter?: ChatRateLimiter;
  source?: "human" | "agent";
}

function makeApp(opts: AppOpts = {}) {
  const deps = {
    authMiddleware: stubAuth(opts.source ?? "human"),
    agentRepo: opts.agentRepo ?? makeAgentRepo(),
    personRepo: opts.personRepo ?? makePersonRepo(),
    runtimeRepo: opts.runtimeRepo ?? makeRuntimeRepo(),
    sessionRepo: opts.sessionRepo ?? makeSessionRepo(),
    dispatchService: (opts.dispatchService ?? { dispatchTask: vi.fn() }) as DispatchService,
    chatResolver: (opts.chatResolver ?? { register: vi.fn() }) as unknown as ChatResolver,
    hub: (opts.hub ?? { isOnline: vi.fn().mockReturnValue(true) }) as unknown as DaemonHub,
    ...(opts.rateLimiter ? { rateLimiter: opts.rateLimiter } : {}),
  } satisfies ChatRoutesDeps;

  const app = express();
  app.use(json());
  app.use("/chat", createChatRouter(deps));
  return { app, deps };
}

afterEach(() => {
  vi.restoreAllMocks();
});

// ───────────────────── GET /chat/conversations ─────────────────────

describe("GET /chat/conversations", () => {
  it("rejects a non-human caller with 403", async () => {
    const { app } = makeApp({ source: "agent" });
    const res = await request(app).get("/chat/conversations");
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("human_required");
  });

  it("returns an empty list when the caller has no primary agent", async () => {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(undefined);
    const { app, deps } = makeApp({ agentRepo });

    const res = await request(app).get("/chat/conversations");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, conversations: [] });
    // No agent → no history query at all.
    expect(deps.sessionRepo.listChatForAgent).not.toHaveBeenCalled();
  });

  it("summarizes each chain with title, turn count, last activity and preview", async () => {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      chatRow({
        id: "sess_head",
        intent: "deploy the API",
        created_at: new Date("2026-01-01T10:00:00Z"),
      }),
      chatRow({
        id: "sess_tail",
        prior_session_id: "sess_head",
        intent: "and run migrations",
        result_summary: "Migrations applied.",
        created_at: new Date("2026-01-01T10:05:00Z"),
      }),
    ]);
    const { app } = makeApp({ agentRepo, sessionRepo });

    const res = await request(app).get("/chat/conversations");

    expect(res.status).toBe(200);
    expect(res.body.conversations).toEqual([
      {
        head_id: "sess_head",
        title: "deploy the API",
        turn_count: 2,
        last_at: "2026-01-01T10:05:00.000Z",
        last_preview: "Migrations applied.",
      },
    ]);
  });

  it("strips directive markup out of the preview", async () => {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      chatRow({
        id: "sess_a",
        result_summary: 'Done.\n<open_view path="/tasks" />',
      }),
    ]);
    const { app } = makeApp({ agentRepo, sessionRepo });

    const res = await request(app).get("/chat/conversations");

    expect(res.body.conversations[0].last_preview).toBe("Done.");
  });

  it("falls back to error, then intent, when there is no result_summary", async () => {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      chatRow({
        id: "sess_err",
        intent: "intent text",
        error: "boom",
        status: "failed",
        created_at: new Date("2026-01-01T10:00:00Z"),
      }),
      chatRow({
        id: "sess_pending",
        intent: "only an intent",
        status: "pending",
        created_at: new Date("2026-01-01T11:00:00Z"),
      }),
    ]);
    const { app } = makeApp({ agentRepo, sessionRepo });

    const res = await request(app).get("/chat/conversations");

    const byHead = Object.fromEntries(
      res.body.conversations.map((c: { head_id: string; last_preview: string }) => [
        c.head_id,
        c.last_preview,
      ]),
    );
    expect(byHead["sess_err"]).toBe("boom");
    expect(byHead["sess_pending"]).toBe("only an intent");
  });

  it("collapses whitespace and truncates a long preview with an ellipsis", async () => {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      chatRow({ id: "sess_a", result_summary: `line one\n\n${"x".repeat(300)}` }),
    ]);
    const { app } = makeApp({ agentRepo, sessionRepo });

    const res = await request(app).get("/chat/conversations");

    const preview: string = res.body.conversations[0].last_preview;
    expect(preview).toHaveLength(140);
    expect(preview.endsWith("…")).toBe(true);
    expect(preview.startsWith("line one x")).toBe(true);
  });

  it("truncates a long first turn into the thread title", async () => {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      chatRow({ id: "sess_a", intent: "y".repeat(200) }),
    ]);
    const { app } = makeApp({ agentRepo, sessionRepo });

    const res = await request(app).get("/chat/conversations");

    // CHAT_THREAD_TITLE_MAX is 80.
    expect(res.body.conversations[0].title.length).toBeLessThanOrEqual(80);
    expect(res.body.conversations[0].title.length).toBeGreaterThan(1);
  });

  it("caps the response at CONVERSATIONS_LIMIT chains", async () => {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    const sessionRepo = makeSessionRepo();
    // 60 independent single-turn chains; the route returns the newest 50.
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue(
      Array.from({ length: 60 }, (_, i) =>
        chatRow({
          id: `sess_${i}`,
          created_at: new Date(Date.UTC(2026, 0, 1, 0, i)),
        }),
      ),
    );
    const { app } = makeApp({ agentRepo, sessionRepo });

    const res = await request(app).get("/chat/conversations");

    expect(res.body.conversations).toHaveLength(50);
    // Newest-first, so the newest chain heads the list.
    expect(res.body.conversations[0].head_id).toBe("sess_59");
  });

  it("asks the repo for the bounded CHAT_FETCH_LIMIT window", async () => {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    const sessionRepo = makeSessionRepo();
    const { app } = makeApp({ agentRepo, sessionRepo });

    await request(app).get("/chat/conversations");

    expect(sessionRepo.listChatForAgent).toHaveBeenCalledWith(AGENT, 400);
  });
});

// ───────────────── DELETE /chat/conversations/:headId ─────────────────

describe("DELETE /chat/conversations/:headId", () => {
  it("rejects a non-human caller with 403", async () => {
    const { app } = makeApp({ source: "agent" });
    const res = await request(app).delete("/chat/conversations/sess_head");
    expect(res.status).toBe(403);
  });

  it("404s when the caller has no primary agent", async () => {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(undefined);
    const { app, deps } = makeApp({ agentRepo });

    const res = await request(app).delete("/chat/conversations/sess_head");

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("agent_not_found");
    expect(deps.sessionRepo.softDeleteChatChain).not.toHaveBeenCalled();
  });

  it("scopes the soft delete to the caller's own agent and returns the row count", async () => {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.softDeleteChatChain).mockResolvedValue(3);
    const { app } = makeApp({ agentRepo, sessionRepo });

    const res = await request(app).delete("/chat/conversations/sess_head");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, deleted: 3 });
    expect(sessionRepo.softDeleteChatChain).toHaveBeenCalledWith("sess_head", AGENT);
  });

  it("is idempotent — re-deleting an already-deleted chain still 200s with 0", async () => {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.softDeleteChatChain).mockResolvedValue(0);
    const { app } = makeApp({ agentRepo, sessionRepo });

    const res = await request(app).delete("/chat/conversations/sess_head");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, deleted: 0 });
  });

  it("maps a repo failure to a generic 500 carrying a request_id", async () => {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.softDeleteChatChain).mockRejectedValue(new Error("db down"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { app } = makeApp({ agentRepo, sessionRepo });

    const res = await request(app).delete("/chat/conversations/sess_head");

    expect(res.status).toBe(500);
    expect(res.body.error).toBe("internal_error");
    expect(res.body.request_id).toMatch(/^req_/);
    // Internal detail stays server-side only.
    expect(JSON.stringify(res.body)).not.toContain("db down");
    expect(errSpy).toHaveBeenCalled();
  });
});

// ───────────────────────── GET /chat ─────────────────────────

describe("GET /chat", () => {
  it("rejects a non-human caller with 403", async () => {
    const { app } = makeApp({ source: "agent" });
    const res = await request(app).get("/chat");
    expect(res.status).toBe(403);
  });

  it("returns a null-agent empty payload when no primary agent exists", async () => {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(undefined);
    const { app } = makeApp({ agentRepo });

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

  it("returns the most recent chain's messages by default", async () => {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      chatRow({
        id: "sess_old",
        intent: "older",
        result_summary: "older reply",
        created_at: new Date("2026-01-01T09:00:00Z"),
      }),
      chatRow({
        id: "sess_new",
        intent: "newer",
        result_summary: "newer reply",
        created_at: new Date("2026-01-01T10:00:00Z"),
      }),
    ]);
    const { app } = makeApp({ agentRepo, sessionRepo });

    const res = await request(app).get("/chat");

    expect(res.body.conversation_id).toBe("sess_new");
    expect(res.body.prior_session_id).toBe("sess_new");
    expect(res.body.agent).toEqual({ id: AGENT, name: "Ada's team", hierarchy: "team" });
    expect(res.body.messages.map((m: { content: string }) => m.content)).toEqual([
      "newer",
      "newer reply",
    ]);
  });

  it("selects a specific conversation via ?c=", async () => {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      chatRow({
        id: "sess_old",
        intent: "older",
        result_summary: "older reply",
        created_at: new Date("2026-01-01T09:00:00Z"),
      }),
      chatRow({
        id: "sess_new",
        intent: "newer",
        result_summary: "newer reply",
        created_at: new Date("2026-01-01T10:00:00Z"),
      }),
    ]);
    const { app } = makeApp({ agentRepo, sessionRepo });

    const res = await request(app).get("/chat").query({ c: "sess_old" });

    expect(res.body.conversation_id).toBe("sess_old");
    expect(res.body.messages.map((m: { content: string }) => m.content)).toEqual([
      "older",
      "older reply",
    ]);
  });

  it("renders the empty state (not a 404) for an unknown ?c=", async () => {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([chatRow({ id: "sess_a" })]);
    const { app } = makeApp({ agentRepo, sessionRepo });

    const res = await request(app).get("/chat").query({ c: "sess_missing" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      agent: { id: AGENT, name: "Ada's team", hierarchy: "team" },
      messages: [],
      prior_session_id: null,
      conversation_id: null,
    });
  });

  it("renders the empty state when the caller has no chat sessions at all", async () => {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    const { app } = makeApp({ agentRepo });

    const res = await request(app).get("/chat");

    expect(res.status).toBe(200);
    expect(res.body.messages).toEqual([]);
    expect(res.body.conversation_id).toBeNull();
  });

  it("ignores a repeated ?c= (array-valued query) and falls back to the newest chain", async () => {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([chatRow({ id: "sess_a" })]);
    const { app } = makeApp({ agentRepo, sessionRepo });

    const res = await request(app).get("/chat?c=sess_a&c=sess_b");

    expect(res.status).toBe(200);
    expect(res.body.conversation_id).toBe("sess_a");
  });

  it("renders a failed turn in history with the friendly failure message", async () => {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      chatRow({
        id: "sess_failed",
        intent: "do the thing",
        status: "failed",
        error: "claude exited: workspace not writable",
      }),
    ]);
    const { app } = makeApp({ agentRepo, sessionRepo });

    const res = await request(app).get("/chat");

    expect(res.status).toBe(200);
    expect(res.body.messages).toEqual([
      { id: "u_sess_failed", role: "user", content: "do the thing" },
      {
        id: "a_sess_failed",
        role: "agent",
        content: "claude exited: workspace not writable",
        session_id: "sess_failed",
      },
    ]);
  });

  it("flags an in-flight tail session so the UI can resume its thinking indicator", async () => {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      chatRow({
        id: "sess_head",
        result_summary: "done",
        created_at: new Date("2026-01-01T10:00:00Z"),
      }),
      chatRow({
        id: "sess_running",
        prior_session_id: "sess_head",
        status: "running",
        intent: "second turn",
        created_at: new Date("2026-01-01T10:01:00Z"),
      }),
    ]);
    const { app } = makeApp({ agentRepo, sessionRepo });

    const res = await request(app).get("/chat");

    expect(res.body.in_flight_session_id).toBe("sess_running");
  });

  it("omits in_flight_session_id when the tail session is terminal", async () => {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      chatRow({ id: "sess_a", status: "succeeded", result_summary: "done" }),
    ]);
    const { app } = makeApp({ agentRepo, sessionRepo });

    const res = await request(app).get("/chat");

    expect(res.body.in_flight_session_id).toBeUndefined();
  });

  it("truncates history to the most recent turns", async () => {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    const sessionRepo = makeSessionRepo();
    // One 40-turn chain; the route keeps the last ceil(50/2) = 25 sessions.
    const rows = Array.from({ length: 40 }, (_, i) =>
      chatRow({
        id: `sess_${i}`,
        intent: `turn ${i}`,
        result_summary: `reply ${i}`,
        created_at: new Date(Date.UTC(2026, 0, 1, 0, i)),
        ...(i > 0 ? { prior_session_id: `sess_${i - 1}` } : {}),
      }),
    );
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue(rows);
    const { app } = makeApp({ agentRepo, sessionRepo });

    const res = await request(app).get("/chat");

    // 25 sessions × (user + agent) = 50 messages, oldest kept is turn 15.
    expect(res.body.messages).toHaveLength(50);
    expect(res.body.messages[0].content).toBe("turn 15");
    // prior_session_id still points at the true chain tail, not the window's.
    expect(res.body.prior_session_id).toBe("sess_39");
  });

  it("surfaces runtime_mismatch when the chain is pinned to a different CLI", async () => {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(
      fakeAgent({ runtime_config: { type: "claude" } } as Partial<Agent>),
    );
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      chatRow({ id: "sess_a", result_summary: "hi", runtime_id: "rt_1" }),
    ]);
    const runtimeRepo = makeRuntimeRepo();
    vi.mocked(runtimeRepo.findById).mockResolvedValue({ id: "rt_1", cli: "codex" } as never);
    const { app } = makeApp({ agentRepo, sessionRepo, runtimeRepo });

    const res = await request(app).get("/chat");

    expect(res.body.runtime_mismatch).toEqual({
      pinned_cli: "codex",
      current_cli: "claude",
    });
  });

  it("omits runtime_mismatch when the pinned CLI matches the agent's current one", async () => {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      chatRow({ id: "sess_a", result_summary: "hi", runtime_id: "rt_1" }),
    ]);
    const runtimeRepo = makeRuntimeRepo();
    vi.mocked(runtimeRepo.findById).mockResolvedValue({ id: "rt_1", cli: "claude" } as never);
    const { app } = makeApp({ agentRepo, sessionRepo, runtimeRepo });

    const res = await request(app).get("/chat");

    expect(res.body.runtime_mismatch).toBeUndefined();
  });

  it("skips the runtime probe entirely for an unpinned chain", async () => {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      chatRow({ id: "sess_a", result_summary: "hi" }),
    ]);
    const runtimeRepo = makeRuntimeRepo();
    const { app } = makeApp({ agentRepo, sessionRepo, runtimeRepo });

    const res = await request(app).get("/chat");

    expect(res.body.runtime_mismatch).toBeUndefined();
    expect(runtimeRepo.findById).not.toHaveBeenCalled();
  });

  it("omits runtime_mismatch for a missing runtime row or an unrecognized CLI", async () => {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
    const sessionRepo = makeSessionRepo();
    vi.mocked(sessionRepo.listChatForAgent).mockResolvedValue([
      chatRow({ id: "sess_a", result_summary: "hi", runtime_id: "rt_gone" }),
    ]);

    for (const row of [undefined, { id: "rt_gone", cli: "not-a-cli" }]) {
      const runtimeRepo = makeRuntimeRepo();
      vi.mocked(runtimeRepo.findById).mockResolvedValue(row as never);
      const { app } = makeApp({ agentRepo, sessionRepo, runtimeRepo });

      const res = await request(app).get("/chat");

      expect(res.body.runtime_mismatch).toBeUndefined();
    }
  });
});

// ───────────────────────── POST /chat ─────────────────────────

/** A resolver whose `register` settles with the given terminal session. */
function resolverReturning(session: Partial<Session>): Partial<ChatResolver> {
  return {
    register: vi.fn().mockResolvedValue({
      id: "sess_new",
      status: "succeeded",
      ...session,
    }),
  };
}

function dispatchReturning(
  session: Partial<Session> = {},
  runtimeId: string | null = null,
): Partial<DispatchService> {
  return {
    dispatchTask: vi.fn().mockResolvedValue({
      session: { id: "sess_new", ...session },
      runtime_id: runtimeId,
    }),
  };
}

/** Caller with a resolved agent + an onboarded person, the common setup. */
function happyRepos() {
  const agentRepo = makeAgentRepo();
  vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
  const personRepo = makePersonRepo();
  vi.mocked(personRepo.findById).mockResolvedValue(
    fakePerson({ onboarding_completed_at: new Date("2026-04-02") } as Partial<Person>),
  );
  return { agentRepo, personRepo };
}

describe("POST /chat", () => {
  it("rejects a non-human caller with 403", async () => {
    const { app } = makeApp({ source: "agent" });
    const res = await request(app).post("/chat").send({ message: "hi" });
    expect(res.status).toBe(403);
  });

  it.each([
    ["an absent message", {}],
    ["an empty message", { message: "" }],
    ["a whitespace-only message", { message: "   \n\t " }],
    ["a non-string message", { message: 42 }],
    ["an absent body", undefined],
  ])("400s on %s", async (_label, body) => {
    const { app, deps } = makeApp();

    const req = request(app).post("/chat");
    const res = body === undefined ? await req : await req.send(body);

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("message_required");
    expect(deps.dispatchService.dispatchTask).not.toHaveBeenCalled();
  });

  it("404s when the caller has no primary agent", async () => {
    const agentRepo = makeAgentRepo();
    vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(undefined);
    const { app, deps } = makeApp({ agentRepo });

    const res = await request(app).post("/chat").send({ message: "hi" });

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("no_primary_agent");
    expect(deps.dispatchService.dispatchTask).not.toHaveBeenCalled();
  });

  it("dispatches a fresh turn and returns the resolved reply", async () => {
    const { agentRepo, personRepo } = happyRepos();
    const dispatchService = dispatchReturning();
    const { app } = makeApp({
      agentRepo,
      personRepo,
      dispatchService,
      chatResolver: resolverReturning({ result_summary: "All done." }),
    });

    const res = await request(app).post("/chat").send({ message: "  ship it  " });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      agent: { id: AGENT, name: "Ada's team", hierarchy: "team" },
      session_id: "sess_new",
      response: "All done.",
      status: "succeeded",
      view_refs: [],
    });
    expect(res.body.replayed).toBeUndefined();
    // Message is trimmed before dispatch.
    expect(dispatchService.dispatchTask).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: AGENT,
        intent: "ship it",
        type: "chat",
        reason: { kind: "fresh" },
      }),
    );
  });

  it("passes prior_session_id through as a chat_continuation resume reason", async () => {
    const { agentRepo, personRepo } = happyRepos();
    const dispatchService = dispatchReturning();
    const { app } = makeApp({
      agentRepo,
      personRepo,
      dispatchService,
      chatResolver: resolverReturning({ result_summary: "ok" }),
    });

    await request(app)
      .post("/chat")
      .send({ message: "and again", prior_session_id: "sess_prior" });

    expect(dispatchService.dispatchTask).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: { kind: "chat_continuation", prior_session_id: "sess_prior" },
      }),
    );
  });

  it("lifts directives out of the reply into structured fields", async () => {
    const { agentRepo, personRepo } = happyRepos();
    const { app } = makeApp({
      agentRepo,
      personRepo,
      dispatchService: dispatchReturning(),
      chatResolver: resolverReturning({
        result_summary: 'Opening tasks.\n<open_view path="/tasks" label="Tasks" />',
      }),
    });

    const res = await request(app).post("/chat").send({ message: "show tasks" });

    expect(res.body.response).toBe("Opening tasks.");
    expect(res.body.open_view).toEqual({ path: "/tasks", label: "Tasks" });
  });

  it("maps a failed turn to the friendly failure message", async () => {
    const { agentRepo, personRepo } = happyRepos();
    const { app } = makeApp({
      agentRepo,
      personRepo,
      dispatchService: dispatchReturning(),
      chatResolver: resolverReturning({
        status: "failed",
        error: "disk full on the daemon host",
      }),
    });

    const res = await request(app).post("/chat").send({ message: "hi" });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("failed");
    expect(res.body.response).toBe("disk full on the daemon host");
  });

  describe("idempotent replay", () => {
    const SESSION_ID = "sess_ABCdef123456";

    it("replays a succeeded turn instead of paying for another CLI run", async () => {
      const { agentRepo, personRepo } = happyRepos();
      const sessionRepo = makeSessionRepo();
      vi.mocked(sessionRepo.findById).mockResolvedValue(
        chatRow({
          id: SESSION_ID,
          status: "succeeded",
          result_summary: "cached reply",
        }),
      );
      const dispatchService = dispatchReturning();
      const { app } = makeApp({ agentRepo, personRepo, sessionRepo, dispatchService });

      const res = await request(app)
        .post("/chat")
        .send({ message: "hi", session_id: SESSION_ID });

      expect(res.status).toBe(200);
      expect(res.body.replayed).toBe(true);
      expect(res.body.response).toBe("cached reply");
      expect(dispatchService.dispatchTask).not.toHaveBeenCalled();
    });

    it("replays a failed turn with the friendly failure message", async () => {
      const { agentRepo, personRepo } = happyRepos();
      const sessionRepo = makeSessionRepo();
      vi.mocked(sessionRepo.findById).mockResolvedValue(
        chatRow({ id: SESSION_ID, status: "failed", error: "spawn failed" }),
      );
      const dispatchService = dispatchReturning();
      const { app } = makeApp({ agentRepo, personRepo, sessionRepo, dispatchService });

      const res = await request(app)
        .post("/chat")
        .send({ message: "hi", session_id: SESSION_ID });

      expect(res.status).toBe(200);
      expect(res.body.replayed).toBe(true);
      expect(res.body.response).toBe("spawn failed");
      expect(dispatchService.dispatchTask).not.toHaveBeenCalled();
    });

    it("403s when the session id belongs to another caller's agent", async () => {
      const { agentRepo, personRepo } = happyRepos();
      const sessionRepo = makeSessionRepo();
      vi.mocked(sessionRepo.findById).mockResolvedValue(
        chatRow({ id: SESSION_ID, agent_id: "agent_someone_else" }),
      );
      const dispatchService = dispatchReturning();
      const { app } = makeApp({ agentRepo, personRepo, sessionRepo, dispatchService });

      const res = await request(app)
        .post("/chat")
        .send({ message: "hi", session_id: SESSION_ID });

      expect(res.status).toBe(403);
      expect(res.body.error).toBe("session_belongs_to_other_caller");
      expect(dispatchService.dispatchTask).not.toHaveBeenCalled();
    });

    it("409s while the session is still running", async () => {
      const { agentRepo, personRepo } = happyRepos();
      const sessionRepo = makeSessionRepo();
      vi.mocked(sessionRepo.findById).mockResolvedValue(
        chatRow({ id: SESSION_ID, status: "running" }),
      );
      const dispatchService = dispatchReturning();
      const { app } = makeApp({ agentRepo, personRepo, sessionRepo, dispatchService });

      const res = await request(app)
        .post("/chat")
        .send({ message: "hi", session_id: SESSION_ID });

      expect(res.status).toBe(409);
      expect(res.body.error).toBe("session_in_flight");
      expect(dispatchService.dispatchTask).not.toHaveBeenCalled();
    });

    it("falls through to a live run for a pending row", async () => {
      const { agentRepo, personRepo } = happyRepos();
      const sessionRepo = makeSessionRepo();
      vi.mocked(sessionRepo.findById).mockResolvedValue(
        chatRow({ id: SESSION_ID, status: "pending" }),
      );
      const dispatchService = dispatchReturning();
      const { app } = makeApp({
        agentRepo,
        personRepo,
        sessionRepo,
        dispatchService,
        chatResolver: resolverReturning({ result_summary: "fresh" }),
      });

      const res = await request(app)
        .post("/chat")
        .send({ message: "hi", session_id: SESSION_ID });

      expect(res.status).toBe(200);
      expect(res.body.replayed).toBeUndefined();
      expect(dispatchService.dispatchTask).toHaveBeenCalled();
    });

    it.each([
      ["no row exists", undefined],
      ["the row is not a chat session", { type: "task" }],
    ])("falls through to a live run when %s", async (_label, row) => {
      const { agentRepo, personRepo } = happyRepos();
      const sessionRepo = makeSessionRepo();
      vi.mocked(sessionRepo.findById).mockResolvedValue(
        row ? chatRow({ id: SESSION_ID, ...row } as never) : undefined,
      );
      const dispatchService = dispatchReturning();
      const { app } = makeApp({
        agentRepo,
        personRepo,
        sessionRepo,
        dispatchService,
        chatResolver: resolverReturning({ result_summary: "fresh" }),
      });

      const res = await request(app)
        .post("/chat")
        .send({ message: "hi", session_id: SESSION_ID });

      expect(res.status).toBe(200);
      expect(dispatchService.dispatchTask).toHaveBeenCalled();
    });

    it("forwards a well-formed session_id to dispatch as the row id override", async () => {
      const { agentRepo, personRepo } = happyRepos();
      const sessionRepo = makeSessionRepo();
      vi.mocked(sessionRepo.findById).mockResolvedValue(undefined);
      const dispatchService = dispatchReturning();
      const { app } = makeApp({
        agentRepo,
        personRepo,
        sessionRepo,
        dispatchService,
        chatResolver: resolverReturning({ result_summary: "ok" }),
      });

      await request(app).post("/chat").send({ message: "hi", session_id: SESSION_ID });

      expect(dispatchService.dispatchTask).toHaveBeenCalledWith(
        expect.objectContaining({ sessionIdOverride: SESSION_ID }),
      );
    });

    it.each([
      ["a wrong prefix", "chat_ABCdef123456"],
      ["too few characters", "sess_short"],
      ["a non-alphanumeric body", "sess_ABCdef12345-"],
    ])("ignores a session_id with %s rather than trusting it", async (_label, badId) => {
      const { agentRepo, personRepo } = happyRepos();
      const sessionRepo = makeSessionRepo();
      const dispatchService = dispatchReturning();
      const { app } = makeApp({
        agentRepo,
        personRepo,
        sessionRepo,
        dispatchService,
        chatResolver: resolverReturning({ result_summary: "ok" }),
      });

      const res = await request(app).post("/chat").send({ message: "hi", session_id: badId });

      expect(res.status).toBe(200);
      // Malformed id → no replay lookup, and nothing passed to dispatch.
      expect(sessionRepo.findById).not.toHaveBeenCalled();
      expect(dispatchService.dispatchTask).toHaveBeenCalledWith(
        expect.objectContaining({ sessionIdOverride: undefined }),
      );
    });
  });

  describe("rate limiting", () => {
    it("429s with turn_in_flight while the caller already has a turn running", async () => {
      const { agentRepo, personRepo } = happyRepos();
      const rateLimiter = new ChatRateLimiter();
      // Hold a concurrent slot so the request's acquire fails.
      rateLimiter.acquire(PERSON);
      const dispatchService = dispatchReturning();
      const { app } = makeApp({ agentRepo, personRepo, dispatchService, rateLimiter });

      const res = await request(app).post("/chat").send({ message: "hi" });

      expect(res.status).toBe(429);
      expect(res.body.error).toBe("turn_in_flight");
      expect(res.body.retry_after_ms).toBeGreaterThan(0);
      expect(res.headers["retry-after"]).toBeDefined();
      expect(dispatchService.dispatchTask).not.toHaveBeenCalled();
    });

    it("429s with rate_limited once the sliding window is full", async () => {
      const { agentRepo, personRepo } = happyRepos();
      // One turn per window: take it, release the concurrent slot, and the
      // next acquire fails on the window rather than on concurrency.
      const rateLimiter = new ChatRateLimiter({ maxPerWindow: 1, windowMs: 60_000 });
      const held = rateLimiter.acquire(PERSON);
      if (held.ok) held.release();
      const dispatchService = dispatchReturning();
      const { app } = makeApp({ agentRepo, personRepo, dispatchService, rateLimiter });

      const res = await request(app).post("/chat").send({ message: "hi" });

      expect(res.status).toBe(429);
      expect(res.body.error).toBe("rate_limited");
      expect(dispatchService.dispatchTask).not.toHaveBeenCalled();
    });

    it("releases the slot after a turn so the next one is admitted", async () => {
      const { agentRepo, personRepo } = happyRepos();
      const rateLimiter = new ChatRateLimiter();
      const { app } = makeApp({
        agentRepo,
        personRepo,
        rateLimiter,
        dispatchService: dispatchReturning(),
        chatResolver: resolverReturning({ result_summary: "ok" }),
      });

      const first = await request(app).post("/chat").send({ message: "one" });
      const second = await request(app).post("/chat").send({ message: "two" });

      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
    });

    it("releases the slot when dispatch throws", async () => {
      const { agentRepo, personRepo } = happyRepos();
      vi.spyOn(console, "error").mockImplementation(() => {});
      const rateLimiter = new ChatRateLimiter();
      const dispatchTask = vi
        .fn()
        .mockRejectedValueOnce(new Error("dispatch exploded"))
        .mockResolvedValue({ session: { id: "sess_new" }, runtime_id: null });
      const { app } = makeApp({
        agentRepo,
        personRepo,
        rateLimiter,
        dispatchService: { dispatchTask } as unknown as DispatchService,
        chatResolver: resolverReturning({ result_summary: "ok" }),
      });

      const failed = await request(app).post("/chat").send({ message: "one" });
      const after = await request(app).post("/chat").send({ message: "two" });

      expect(failed.status).toBe(500);
      expect(failed.body.error).toBe("internal_error");
      // Slot was released, so the retry isn't wedged behind a 429.
      expect(after.status).toBe(200);
    });

    it("releases the slot when the daemon is offline", async () => {
      const { agentRepo, personRepo } = happyRepos();
      const rateLimiter = new ChatRateLimiter();
      const isOnline = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
      const { app } = makeApp({
        agentRepo,
        personRepo,
        rateLimiter,
        dispatchService: dispatchReturning({}, "rt_1"),
        chatResolver: resolverReturning({ result_summary: "ok" }),
        hub: { isOnline } as unknown as DaemonHub,
      });

      const offline = await request(app).post("/chat").send({ message: "one" });
      const after = await request(app).post("/chat").send({ message: "two" });

      expect(offline.status).toBe(503);
      expect(after.status).toBe(200);
    });
  });

  describe("daemon availability", () => {
    it("503s when the session is pinned to an offline daemon", async () => {
      const { agentRepo, personRepo } = happyRepos();
      const register = vi.fn();
      const { app } = makeApp({
        agentRepo,
        personRepo,
        dispatchService: dispatchReturning({}, "rt_1"),
        chatResolver: { register } as unknown as ChatResolver,
        hub: { isOnline: vi.fn().mockReturnValue(false) } as unknown as DaemonHub,
      });

      const res = await request(app).post("/chat").send({ message: "hi" });

      expect(res.status).toBe(503);
      expect(res.body.error).toBe("agent_offline");
      // Never waits on a resolver that nothing will fire.
      expect(register).not.toHaveBeenCalled();
    });

    it("proceeds without a hub probe when the session has no runtime binding", async () => {
      const { agentRepo, personRepo } = happyRepos();
      const isOnline = vi.fn();
      const { app } = makeApp({
        agentRepo,
        personRepo,
        dispatchService: dispatchReturning({}, null),
        chatResolver: resolverReturning({ result_summary: "executor reply" }),
        hub: { isOnline } as unknown as DaemonHub,
      });

      const res = await request(app).post("/chat").send({ message: "hi" });

      expect(res.status).toBe(200);
      expect(res.body.response).toBe("executor reply");
      // Null runtime_id → in-process executor fallback, no daemon to probe.
      expect(isOnline).not.toHaveBeenCalled();
    });
  });

  describe("onboarding flag", () => {
    it("flips onboarding_completed_at on the first successful turn", async () => {
      const agentRepo = makeAgentRepo();
      vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
      const personRepo = makePersonRepo();
      vi.mocked(personRepo.findById).mockResolvedValue(fakePerson());
      vi.mocked(personRepo.update).mockResolvedValue(fakePerson());
      const { app } = makeApp({
        agentRepo,
        personRepo,
        dispatchService: dispatchReturning(),
        chatResolver: resolverReturning({ result_summary: "welcome" }),
      });

      const res = await request(app).post("/chat").send({ message: "hi" });

      expect(res.status).toBe(200);
      expect(personRepo.update).toHaveBeenCalledWith(
        PERSON,
        expect.objectContaining({ onboarding_completed_at: expect.any(Date) }),
      );
    });

    it("does not re-flip for an already-onboarded person", async () => {
      const { agentRepo, personRepo } = happyRepos();
      const { app } = makeApp({
        agentRepo,
        personRepo,
        dispatchService: dispatchReturning(),
        chatResolver: resolverReturning({ result_summary: "ok" }),
      });

      await request(app).post("/chat").send({ message: "hi" });

      expect(personRepo.update).not.toHaveBeenCalled();
    });

    it("does not flip when the first turn failed", async () => {
      const agentRepo = makeAgentRepo();
      vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
      const personRepo = makePersonRepo();
      vi.mocked(personRepo.findById).mockResolvedValue(fakePerson());
      const { app } = makeApp({
        agentRepo,
        personRepo,
        dispatchService: dispatchReturning(),
        chatResolver: resolverReturning({ status: "failed", error: "nope" }),
      });

      const res = await request(app).post("/chat").send({ message: "hi" });

      expect(res.status).toBe(200);
      expect(personRepo.update).not.toHaveBeenCalled();
    });

    it("still answers the turn when the onboarding flip write fails", async () => {
      const agentRepo = makeAgentRepo();
      vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
      const personRepo = makePersonRepo();
      vi.mocked(personRepo.findById).mockResolvedValue(fakePerson());
      vi.mocked(personRepo.update).mockRejectedValue(new Error("write failed"));
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const { app } = makeApp({
        agentRepo,
        personRepo,
        dispatchService: dispatchReturning(),
        chatResolver: resolverReturning({ result_summary: "welcome" }),
      });

      const res = await request(app).post("/chat").send({ message: "hi" });

      expect(res.status).toBe(200);
      expect(res.body.response).toBe("welcome");
      // Fire-and-forget: the rejection is logged, not surfaced.
      await vi.waitFor(() => expect(errSpy).toHaveBeenCalled());
    });

    it("treats a missing person row as not-yet-onboarded", async () => {
      const agentRepo = makeAgentRepo();
      vi.mocked(agentRepo.findTopLevelForOwner).mockResolvedValue(fakeAgent());
      const personRepo = makePersonRepo();
      vi.mocked(personRepo.findById).mockResolvedValue(undefined);
      vi.mocked(personRepo.update).mockResolvedValue(fakePerson());
      const { app } = makeApp({
        agentRepo,
        personRepo,
        dispatchService: dispatchReturning(),
        chatResolver: resolverReturning({ result_summary: "ok" }),
      });

      await request(app).post("/chat").send({ message: "hi" });

      expect(personRepo.update).toHaveBeenCalled();
    });
  });

  describe("resolver failures", () => {
    it("504s when the turn exceeds the chat timeout", async () => {
      const { agentRepo, personRepo } = happyRepos();
      const { app } = makeApp({
        agentRepo,
        personRepo,
        dispatchService: dispatchReturning(),
        chatResolver: {
          register: vi.fn().mockRejectedValue(new Error("chat turn timeout after 90000ms")),
        } as unknown as ChatResolver,
      });

      const res = await request(app).post("/chat").send({ message: "hi" });

      expect(res.status).toBe(504);
      expect(res.body.error).toBe("chat_turn_timeout");
      expect(res.body.timeout_ms).toBe(90_000);
    });

    it("500s on any other resolver rejection", async () => {
      const { agentRepo, personRepo } = happyRepos();
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const { app } = makeApp({
        agentRepo,
        personRepo,
        dispatchService: dispatchReturning(),
        chatResolver: {
          register: vi.fn().mockRejectedValue(new Error("resolver blew up")),
        } as unknown as ChatResolver,
      });

      const res = await request(app).post("/chat").send({ message: "hi" });

      expect(res.status).toBe(500);
      expect(res.body.error).toBe("internal_error");
      expect(JSON.stringify(res.body)).not.toContain("resolver blew up");
      expect(errSpy).toHaveBeenCalled();
    });

    it("registers the dispatched session id against the 90s chat timeout", async () => {
      const { agentRepo, personRepo } = happyRepos();
      const register = vi.fn().mockResolvedValue({ id: "sess_new", status: "succeeded" });
      const { app } = makeApp({
        agentRepo,
        personRepo,
        dispatchService: dispatchReturning({ id: "sess_dispatched" }),
        chatResolver: { register } as unknown as ChatResolver,
      });

      await request(app).post("/chat").send({ message: "hi" });

      expect(register).toHaveBeenCalledWith("sess_dispatched", 90_000);
    });
  });
});
