/**
 * /chat HTTP surface — unit tests with express + supertest and vitest
 * fakes (no DB, no daemon, no CLI).
 *
 * `chat-internals.test.ts` already pins the pure helpers
 * (`groupIntoConversations`, `chainToMessages`, `failureMessageFor`).
 * This suite covers the four handlers around them, which is where the
 * product-visible behaviour lives:
 *
 *   GET    /conversations          thread list + preview/title shaping
 *   DELETE /conversations/:headId  soft-delete, scoped to the caller's agent
 *   GET    /                       rehydration payload, in-flight flag,
 *                                  runtime-mismatch detection
 *   POST   /                       the money path: validation, the
 *                                  idempotent replay ladder, the rate
 *                                  limiter, daemon-offline 503, the
 *                                  resolver await, the onboarding flip,
 *                                  and the 504/500 error exits
 *
 * The router is a closure over seven ports, so a bag of `vi.fn()`s plus
 * a stub auth middleware reaches every branch. `processResponse` and
 * `ChatRateLimiter` run for real — their output is part of the wire
 * contract asserted here.
 */
import express, { json, type NextFunction, type Request, type Response } from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import { runtimeMissingError } from "@beevibe/core/adapters/runtime-registry";
import type { DispatchService } from "@beevibe/core/services/dispatch-service";
import type { ChatResolver } from "../runtime/chat-resolver.js";
import type { DaemonHub } from "../runtime/hub.js";
import { ChatRateLimiter } from "./chat-rate-limit.js";
import { createChatRouter, type ChatSession } from "./chat.js";

const PERSON = "person_ada";
const AGENT = "agent_adasteam";

// ── Fixtures ─────────────────────────────────────────────────────────────

function fakeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: AGENT,
    name: "Ada's Team",
    owner_id: PERSON,
    hierarchy_level: "team",
    runtime_config: { type: "claude" },
    created_at: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  } as Agent;
}

function fakePerson(overrides: Partial<Person> = {}): Person {
  return {
    id: PERSON,
    name: "Ada",
    email: "ada@example.test",
    onboarding_completed_at: new Date("2026-01-01T00:00:00Z"),
    created_at: new Date("2026-01-01T00:00:00Z"),
    updated_at: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  } as Person;
}

/** A chat row as `listChatForAgent` returns it. */
function chatRow(
  id: string,
  overrides: Partial<ChatSession> = {},
): ChatSession {
  return {
    id,
    intent: `ask ${id}`,
    status: "succeeded",
    result_summary: `reply ${id}`,
    created_at: new Date("2026-05-01T10:00:00Z"),
    ...overrides,
  };
}

/** A session row as `sessionRepo.findById` / the resolver return it. */
function sessionRow(overrides: Partial<Session> = {}): Session {
  return {
    id: "sess_aaaaaaaaaaaa",
    agent_id: AGENT,
    type: "chat",
    status: "succeeded",
    intent: "hello",
    result_summary: "hi there",
    created_at: new Date("2026-05-01T10:00:00Z"),
    ...overrides,
  } as Session;
}

// ── Harness ──────────────────────────────────────────────────────────────

type CallerSource = "human" | "agent";

interface AppOpts {
  source?: CallerSource;
  agent?: Agent | undefined;
  person?: Person | undefined;
  chats?: ChatSession[];
  /** Resolved by `sessionRepo.findById` — drives the replay ladder. */
  existingSession?: Session | undefined;
  /** Resolved by `runtimeRepo.findById` — drives mismatch detection. */
  runtime?: Runtime | undefined;
  /** What `chatResolver.register` settles with. */
  resolved?: Session;
  resolverRejects?: unknown;
  dispatchThrows?: unknown;
  dispatchResult?: { session: { id: string }; runtime_id?: string };
  daemonOnline?: boolean;
  listChatThrows?: unknown;
  softDeleteThrows?: unknown;
  rateLimiter?: ChatRateLimiter;
}

function makeApp(opts: AppOpts = {}) {
  const agent = "agent" in opts ? opts.agent : fakeAgent();
  const person = "person" in opts ? opts.person : fakePerson();

  const findTopLevelForOwner = vi.fn(async () => agent);
  const findPersonById = vi.fn(async () => person);
  const updatePerson = vi.fn(async () => person as Person);

  const listChatForAgent = vi.fn(async () => {
    if (opts.listChatThrows !== undefined) throw opts.listChatThrows;
    return opts.chats ?? [];
  });
  const softDeleteChatChain = vi.fn(async () => {
    if (opts.softDeleteThrows !== undefined) throw opts.softDeleteThrows;
    return 3;
  });
  const findSessionById = vi.fn(async () => opts.existingSession);
  const findRuntimeById = vi.fn(async () => opts.runtime);

  // The `_input` parameter is declared so `mock.calls[0][0]` stays typed —
  // several tests assert on the dispatch argument.
  const dispatchTask = vi.fn(async (_input: Record<string, unknown>) => {
    if (opts.dispatchThrows !== undefined) throw opts.dispatchThrows;
    return (
      opts.dispatchResult ?? {
        session: { id: "sess_dispatched1" },
        runtime_id: undefined,
      }
    );
  });
  const register = vi.fn(async () => {
    if (opts.resolverRejects !== undefined) throw opts.resolverRejects;
    return opts.resolved ?? sessionRow({ id: "sess_dispatched1" });
  });
  const isOnline = vi.fn(() => opts.daemonOnline ?? true);

  const authMiddleware = (req: Request, _res: Response, next: NextFunction) => {
    req.caller =
      (opts.source ?? "human") === "human"
        ? { source: "human", agentId: AGENT, hierarchyLevel: "team", personId: PERSON }
        : { source: "agent", agentId: AGENT, hierarchyLevel: "ic" };
    next();
  };

  const app = express();
  app.use(json());
  app.use(
    "/chat",
    createChatRouter({
      authMiddleware,
      agentRepo: { findTopLevelForOwner } as unknown as AgentRepository,
      personRepo: {
        findById: findPersonById,
        update: updatePerson,
      } as unknown as PersonRepository,
      runtimeRepo: { findById: findRuntimeById } as unknown as RuntimeRepository,
      sessionRepo: {
        listChatForAgent,
        softDeleteChatChain,
        findById: findSessionById,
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
    findPersonById,
    updatePerson,
    listChatForAgent,
    softDeleteChatChain,
    findSessionById,
    findRuntimeById,
    dispatchTask,
    register,
    isOnline,
  };
}

/** A limiter with a frozen clock, so window maths are deterministic. */
function fixedLimiter(opts: { maxConcurrent?: number; maxPerWindow?: number } = {}) {
  return new ChatRateLimiter({ ...opts, now: () => 1_000_000 });
}

/** Take a slot and give it straight back — spends one window credit. */
function spendWindowCredit(limiter: ChatRateLimiter): void {
  const outcome = limiter.acquire(PERSON);
  if (outcome.ok) outcome.release();
}

let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  // handleError logs the stack behind a request_id; keep the suite quiet
  // while still asserting the response envelope.
  consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  consoleError.mockRestore();
  vi.restoreAllMocks();
});

// ── The human gate ───────────────────────────────────────────────────────

describe("/chat human gate", () => {
  it.each([
    ["get", "/chat"],
    ["get", "/chat/conversations"],
    ["post", "/chat"],
    ["delete", "/chat/conversations/sess_head000000"],
  ] as const)("403s %s %s for an agent token", async (method, path) => {
    const { app } = makeApp({ source: "agent" });
    const res = await request(app)[method](path).send({ message: "hi" });

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: "human_required" });
  });
});

// ── GET /chat/conversations ──────────────────────────────────────────────

describe("GET /chat/conversations", () => {
  it("returns an empty list when the caller has no primary agent", async () => {
    const { app, listChatForAgent } = makeApp({ agent: undefined });
    const res = await request(app).get("/chat/conversations");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, conversations: [] });
    // No agent means nothing to query for.
    expect(listChatForAgent).not.toHaveBeenCalled();
  });

  it("summarizes each chain with its title, turn count and last activity", async () => {
    const head = chatRow("sess_head000000", {
      intent: "set up CI",
      created_at: new Date("2026-05-01T10:00:00Z"),
    });
    const tail = chatRow("sess_tail000000", {
      prior_session_id: "sess_head000000",
      intent: "now add caching",
      result_summary: "Caching added.",
      created_at: new Date("2026-05-01T10:05:00Z"),
    });
    const { app } = makeApp({ chats: [head, tail] });

    const res = await request(app).get("/chat/conversations");

    expect(res.status).toBe(200);
    expect(res.body.conversations).toEqual([
      {
        head_id: "sess_head000000",
        // Title comes from the HEAD intent, not the latest turn.
        title: "set up CI",
        turn_count: 2,
        last_at: "2026-05-01T10:05:00.000Z",
        last_preview: "Caching added.",
      },
    ]);
  });

  it("orders conversations by latest activity, newest first", async () => {
    const older = chatRow("sess_older00000", {
      created_at: new Date("2026-05-01T09:00:00Z"),
    });
    const newer = chatRow("sess_newer00000", {
      created_at: new Date("2026-05-01T12:00:00Z"),
    });
    const { app } = makeApp({ chats: [older, newer] });

    const res = await request(app).get("/chat/conversations");

    expect(res.body.conversations.map((c: { head_id: string }) => c.head_id)).toEqual([
      "sess_newer00000",
      "sess_older00000",
    ]);
  });

  it("truncates a long thread title to the shared 80-char ceiling", async () => {
    const { app } = makeApp({
      chats: [chatRow("sess_long000000", { intent: "z".repeat(200) })],
    });
    const res = await request(app).get("/chat/conversations");

    expect(String(res.body.conversations[0].title).length).toBeLessThanOrEqual(80);
  });

  it("strips directives out of the preview and collapses whitespace", async () => {
    const { app } = makeApp({
      chats: [
        chatRow("sess_dir000000", {
          result_summary:
            'Done.\n\n  Shipped it.\n<open_view path="/tasks" label="Tasks" />',
        }),
      ],
    });
    const res = await request(app).get("/chat/conversations");

    expect(res.body.conversations[0].last_preview).toBe("Done. Shipped it.");
  });

  it("ellipsizes a preview longer than 140 chars", async () => {
    const { app } = makeApp({
      chats: [chatRow("sess_big000000", { result_summary: "y".repeat(400) })],
    });
    const res = await request(app).get("/chat/conversations");

    const preview = res.body.conversations[0].last_preview as string;
    expect(preview).toHaveLength(140);
    expect(preview.endsWith("…")).toBe(true);
  });

  it("falls back to the error, then the intent, when there's no summary", async () => {
    const { app } = makeApp({
      chats: [
        chatRow("sess_err000000", {
          result_summary: undefined,
          error: "CLI blew up",
          status: "failed",
        }),
        chatRow("sess_bare000000", {
          result_summary: undefined,
          error: undefined,
          intent: "just the question",
          created_at: new Date("2026-04-01T10:00:00Z"),
        }),
      ],
    });
    const res = await request(app).get("/chat/conversations");

    const byHead = Object.fromEntries(
      res.body.conversations.map((c: { head_id: string; last_preview: string }) => [
        c.head_id,
        c.last_preview,
      ]),
    );
    expect(byHead["sess_err000000"]).toBe("CLI blew up");
    expect(byHead["sess_bare000000"]).toBe("just the question");
  });

  it("caps the response at 50 conversations", async () => {
    const chats = Array.from({ length: 60 }, (_, i) =>
      chatRow(`sess_c${String(i).padStart(9, "0")}`, {
        created_at: new Date(Date.UTC(2026, 4, 1, 0, i)),
      }),
    );
    const { app } = makeApp({ chats });

    const res = await request(app).get("/chat/conversations");

    expect(res.body.conversations).toHaveLength(50);
  });

  it("asks the repo for at most 400 rows", async () => {
    const { app, listChatForAgent } = makeApp();
    await request(app).get("/chat/conversations");

    expect(listChatForAgent).toHaveBeenCalledWith(AGENT, 400);
  });
});

// ── DELETE /chat/conversations/:headId ───────────────────────────────────

describe("DELETE /chat/conversations/:headId", () => {
  it("soft-deletes the chain scoped to the caller's agent", async () => {
    const { app, softDeleteChatChain } = makeApp();
    const res = await request(app).delete("/chat/conversations/sess_head000000");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, deleted: 3 });
    // The agent id is what stops a guessed head id deleting someone
    // else's history.
    expect(softDeleteChatChain).toHaveBeenCalledWith("sess_head000000", AGENT);
  });

  it("is idempotent — a chain already gone reports zero deleted", async () => {
    const { app, softDeleteChatChain } = makeApp();
    softDeleteChatChain.mockResolvedValue(0);

    const res = await request(app).delete("/chat/conversations/sess_gone000000");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, deleted: 0 });
  });

  it("404s when the caller has no primary agent", async () => {
    const { app, softDeleteChatChain } = makeApp({ agent: undefined });
    const res = await request(app).delete("/chat/conversations/sess_head000000");

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: "agent_not_found" });
    expect(softDeleteChatChain).not.toHaveBeenCalled();
  });

  it("500s with a request_id when the delete throws", async () => {
    const { app } = makeApp({ softDeleteThrows: new Error("deadlock detected") });
    const res = await request(app).delete("/chat/conversations/sess_head000000");

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ error: "internal_error" });
    expect(String(res.body.request_id)).toMatch(/^req_/);
    // The internal detail stays in the log, not the response.
    expect(JSON.stringify(res.body)).not.toContain("deadlock");
    expect(consoleError).toHaveBeenCalled();
  });
});

// ── GET /chat ────────────────────────────────────────────────────────────

describe("GET /chat", () => {
  it("returns a null agent and empty history when none is provisioned", async () => {
    const { app } = makeApp({ agent: undefined });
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

  it("rehydrates the most recent chain by default", async () => {
    const older = chatRow("sess_older00000", {
      intent: "old question",
      created_at: new Date("2026-05-01T09:00:00Z"),
    });
    const newer = chatRow("sess_newer00000", {
      intent: "new question",
      result_summary: "new answer",
      created_at: new Date("2026-05-01T12:00:00Z"),
    });
    const { app } = makeApp({ chats: [older, newer] });

    const res = await request(app).get("/chat");

    expect(res.body).toMatchObject({
      ok: true,
      agent: { id: AGENT, name: "Ada's Team", hierarchy: "team" },
      conversation_id: "sess_newer00000",
      prior_session_id: "sess_newer00000",
    });
    expect(res.body.messages).toEqual([
      { id: "u_sess_newer00000", role: "user", content: "new question" },
      // History messages omit view_refs entirely when there are none
      // (the POST turn response always carries the key).
      {
        id: "a_sess_newer00000",
        role: "agent",
        content: "new answer",
        session_id: "sess_newer00000",
      },
    ]);
  });

  it("selects the chain named by ?c=", async () => {
    const a = chatRow("sess_aaa0000000", {
      intent: "chain A",
      created_at: new Date("2026-05-01T09:00:00Z"),
    });
    const b = chatRow("sess_bbb0000000", {
      intent: "chain B",
      created_at: new Date("2026-05-01T12:00:00Z"),
    });
    const { app } = makeApp({ chats: [a, b] });

    const res = await request(app).get("/chat").query({ c: "sess_aaa0000000" });

    expect(res.body.conversation_id).toBe("sess_aaa0000000");
    expect(res.body.messages[0].content).toBe("chain A");
  });

  it("returns an empty chain (not a 404) for an unknown ?c=", async () => {
    // The chat UI renders its empty state off this shape.
    const { app } = makeApp({ chats: [chatRow("sess_aaa0000000")] });
    const res = await request(app).get("/chat").query({ c: "sess_nope000000" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      agent: { id: AGENT, name: "Ada's Team", hierarchy: "team" },
      messages: [],
      prior_session_id: null,
      conversation_id: null,
    });
  });

  it("returns the empty shape when the caller has no chat history at all", async () => {
    const { app } = makeApp({ chats: [] });
    const res = await request(app).get("/chat");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ messages: [], conversation_id: null });
  });

  it("ignores a non-string ?c= and falls back to the latest chain", async () => {
    const { app } = makeApp({ chats: [chatRow("sess_aaa0000000")] });
    const res = await request(app).get("/chat?c=one&c=two");

    expect(res.body.conversation_id).toBe("sess_aaa0000000");
  });

  it("flags an in-flight tail session so the UI can resume its indicator", async () => {
    for (const status of ["pending", "running"]) {
      const { app } = makeApp({
        chats: [chatRow("sess_live000000", { status, result_summary: undefined })],
      });
      const res = await request(app).get("/chat");

      expect(res.body.in_flight_session_id).toBe("sess_live000000");
      // The user turn is present; the agent reply slot stays empty.
      expect(res.body.messages).toEqual([
        { id: "u_sess_live000000", role: "user", content: "ask sess_live000000" },
      ]);
    }
  });

  it("omits in_flight_session_id once the tail is terminal", async () => {
    const { app } = makeApp({ chats: [chatRow("sess_done000000")] });
    const res = await request(app).get("/chat");

    expect(res.body.in_flight_session_id).toBeUndefined();
  });

  it("keeps only the last 25 sessions of a long chain", async () => {
    // HISTORY_LIMIT is 50 messages and each session is up to two.
    const chats = Array.from({ length: 40 }, (_, i) =>
      chatRow(`sess_n${String(i).padStart(9, "0")}`, {
        prior_session_id: i === 0 ? undefined : `sess_n${String(i - 1).padStart(9, "0")}`,
        created_at: new Date(Date.UTC(2026, 4, 1, 0, i)),
      }),
    );
    const { app } = makeApp({ chats });

    const res = await request(app).get("/chat");

    expect(res.body.messages).toHaveLength(50);
    expect(res.body.messages[0].content).toBe("ask sess_n000000015");
    // The chain head still identifies the conversation.
    expect(res.body.conversation_id).toBe("sess_n000000000");
  });

  it("renders a system-wake turn as a system message with just the summary", async () => {
    const { app } = makeApp({
      chats: [
        chatRow("sess_wake000000", {
          intent: `${SYSTEM_WAKE_INTENT_OPEN}task_abc finished\n\nDecide next steps.${SYSTEM_WAKE_INTENT_CLOSE}`,
        }),
      ],
    });

    const res = await request(app).get("/chat");

    expect(res.body.messages[0]).toEqual({
      id: "w_sess_wake000000",
      role: "system",
      content: "task_abc finished",
      session_id: "sess_wake000000",
    });
  });

  it("reports a runtime mismatch when the chain is pinned to another CLI", async () => {
    const { app, findRuntimeById } = makeApp({
      chats: [chatRow("sess_pinned0000", { runtime_id: "rt_codex" })],
      runtime: { id: "rt_codex", cli: "codex" } as unknown as Runtime,
      agent: fakeAgent({ runtime_config: { type: "claude" } } as Partial<Agent>),
    });

    const res = await request(app).get("/chat");

    expect(findRuntimeById).toHaveBeenCalledWith("rt_codex");
    expect(res.body.runtime_mismatch).toEqual({
      pinned_cli: "codex",
      current_cli: "claude",
    });
  });

  it("omits runtime_mismatch when the pinned CLI matches the agent's", async () => {
    const { app } = makeApp({
      chats: [chatRow("sess_pinned0000", { runtime_id: "rt_claude" })],
      runtime: { id: "rt_claude", cli: "claude" } as unknown as Runtime,
    });
    const res = await request(app).get("/chat");

    expect(res.body.runtime_mismatch).toBeUndefined();
  });

  it("omits runtime_mismatch when the tail session carries no runtime_id", async () => {
    const { app, findRuntimeById } = makeApp({
      chats: [chatRow("sess_norun00000")],
    });
    const res = await request(app).get("/chat");

    expect(res.body.runtime_mismatch).toBeUndefined();
    expect(findRuntimeById).not.toHaveBeenCalled();
  });

  it("omits runtime_mismatch when the runtime row is gone", async () => {
    const { app } = makeApp({
      chats: [chatRow("sess_pinned0000", { runtime_id: "rt_deleted" })],
      runtime: undefined,
    });
    const res = await request(app).get("/chat");

    expect(res.body.runtime_mismatch).toBeUndefined();
  });

  it("omits runtime_mismatch when the pinned cli isn't a known one", async () => {
    const { app } = makeApp({
      chats: [chatRow("sess_pinned0000", { runtime_id: "rt_weird" })],
      runtime: { id: "rt_weird", cli: "aider" } as unknown as Runtime,
    });
    const res = await request(app).get("/chat");

    expect(res.body.runtime_mismatch).toBeUndefined();
  });

  it("maps a failed turn to the daemon-log pointer when the error is a bare exit", async () => {
    const { app } = makeApp({
      chats: [
        chatRow("sess_failed0000", {
          status: "failed",
          result_summary: undefined,
          error: "CLI exited with code 1",
        }),
      ],
    });

    const res = await request(app).get("/chat");

    expect(res.body.messages[1].content).toContain("beevibe-daemon start");
  });

  it("rewrites a runtime-missing error into install guidance", async () => {
    const { app } = makeApp({
      chats: [
        chatRow("sess_failed0000", {
          status: "failed",
          result_summary: undefined,
          error: runtimeMissingError("codex"),
        }),
      ],
    });

    const res = await request(app).get("/chat");

    const content = res.body.messages[1].content as string;
    expect(content).toContain("pinned to the codex runtime");
    expect(content).toContain("beevibe-daemon sync");
  });
});

// ── POST /chat ───────────────────────────────────────────────────────────

describe("POST /chat validation", () => {
  it.each([[undefined], [""], ["   "], [42], [null]])(
    "400s on a message of %p",
    async (message) => {
      const { app, dispatchTask } = makeApp();
      const res = await request(app).post("/chat").send({ message });

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: "message_required" });
      expect(dispatchTask).not.toHaveBeenCalled();
    },
  );

  it("400s on an entirely absent body", async () => {
    const { app } = makeApp();
    const res = await request(app).post("/chat").send();

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: "message_required" });
  });

  it("404s when the caller has no primary agent", async () => {
    const { app, dispatchTask } = makeApp({ agent: undefined });
    const res = await request(app).post("/chat").send({ message: "hi" });

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: "no_primary_agent" });
    expect(dispatchTask).not.toHaveBeenCalled();
  });

  it("trims the message before dispatching it", async () => {
    const { app, dispatchTask } = makeApp();
    await request(app).post("/chat").send({ message: "  deploy please  " });

    expect(dispatchTask.mock.calls[0]?.[0]).toMatchObject({ intent: "deploy please" });
  });
});

describe("POST /chat dispatch", () => {
  it("dispatches a fresh chat turn and returns the resolved reply", async () => {
    const { app, dispatchTask, register } = makeApp({
      resolved: sessionRow({ id: "sess_dispatched1", result_summary: "Deployed." }),
    });

    const res = await request(app).post("/chat").send({ message: "deploy" });

    expect(res.status).toBe(200);
    expect(dispatchTask).toHaveBeenCalledWith({
      agentId: AGENT,
      intent: "deploy",
      reason: { kind: "fresh" },
      type: "chat",
      sessionIdOverride: undefined,
    });
    // 90s hard cap on a single turn.
    expect(register).toHaveBeenCalledWith("sess_dispatched1", 90_000);
    expect(res.body).toEqual({
      ok: true,
      agent: { id: AGENT, name: "Ada's Team", hierarchy: "team" },
      session_id: "sess_dispatched1",
      response: "Deployed.",
      status: "succeeded",
      view_refs: [],
    });
  });

  it("passes prior_session_id through as a chat_continuation", async () => {
    const { app, dispatchTask } = makeApp();
    await request(app)
      .post("/chat")
      .send({ message: "and now the tests", prior_session_id: "sess_prior000000" });

    expect(dispatchTask.mock.calls[0]?.[0]).toMatchObject({
      reason: { kind: "chat_continuation", prior_session_id: "sess_prior000000" },
    });
  });

  it("ignores a non-string prior_session_id", async () => {
    const { app, dispatchTask } = makeApp();
    await request(app).post("/chat").send({ message: "hi", prior_session_id: 5 });

    expect(dispatchTask.mock.calls[0]?.[0]).toMatchObject({ reason: { kind: "fresh" } });
  });

  it("surfaces directives from the reply alongside the visible text", async () => {
    const { app } = makeApp({
      resolved: sessionRow({
        result_summary:
          'Have a look.\n<open_view path="/tasks" label="Tasks" />\n' +
          '<suggest_action label="Run it" prompt="run the deploy" />',
      }),
    });

    const res = await request(app).post("/chat").send({ message: "status?" });

    expect(res.body.response).toBe("Have a look.");
    expect(res.body.open_view).toEqual({ path: "/tasks", label: "Tasks" });
    expect(res.body.suggested_actions).toEqual([
      { label: "Run it", prompt: "run the deploy" },
    ]);
  });

  it("maps a failed turn to the friendly failure message", async () => {
    const { app } = makeApp({
      resolved: sessionRow({
        status: "failed",
        result_summary: undefined,
        error: "CLI exited with code 1",
      }),
    });

    const res = await request(app).post("/chat").send({ message: "deploy" });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("failed");
    expect(res.body.response).toContain("beevibe-daemon start");
  });

  it("falls back to session.error when a non-failed turn has no summary", async () => {
    const { app } = makeApp({
      resolved: sessionRow({
        status: "cancelled",
        result_summary: undefined,
        error: "cancelled by user",
      }),
    });

    const res = await request(app).post("/chat").send({ message: "deploy" });

    expect(res.body.response).toBe("cancelled by user");
  });

  it("honours a well-formed session_id as the dispatch override", async () => {
    const { app, dispatchTask } = makeApp({ existingSession: undefined });
    await request(app)
      .post("/chat")
      .send({ message: "hi", session_id: "sess_Abc123XyZ789" });

    expect(dispatchTask.mock.calls[0]?.[0]).toMatchObject({
      sessionIdOverride: "sess_Abc123XyZ789",
    });
  });

  it("ignores a malformed session_id rather than minting a bad row", async () => {
    const { app, dispatchTask, findSessionById } = makeApp();
    await request(app).post("/chat").send({ message: "hi", session_id: "nope" });

    expect(findSessionById).not.toHaveBeenCalled();
    expect(dispatchTask.mock.calls[0]?.[0]).toMatchObject({
      sessionIdOverride: undefined,
    });
  });
});

describe("POST /chat idempotent replay", () => {
  const SID = "sess_Abc123XyZ789";

  it("replays a succeeded turn instead of spawning another CLI", async () => {
    // Each turn costs real money; a double-submit must not pay twice.
    const { app, dispatchTask } = makeApp({
      existingSession: sessionRow({
        id: SID,
        status: "succeeded",
        result_summary: "Already done.",
      }),
    });

    const res = await request(app).post("/chat").send({ message: "hi", session_id: SID });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      session_id: SID,
      response: "Already done.",
      status: "succeeded",
      replayed: true,
    });
    expect(dispatchTask).not.toHaveBeenCalled();
  });

  it("replays a failed turn with the friendly failure message", async () => {
    const { app } = makeApp({
      existingSession: sessionRow({
        id: SID,
        status: "failed",
        result_summary: undefined,
        error: "CLI exited with code 2",
      }),
    });

    const res = await request(app).post("/chat").send({ message: "hi", session_id: SID });

    expect(res.body).toMatchObject({ status: "failed", replayed: true });
    expect(res.body.response).toContain("beevibe-daemon start");
  });

  it("409s while the session is still running", async () => {
    const { app, dispatchTask } = makeApp({
      existingSession: sessionRow({ id: SID, status: "running" }),
    });

    const res = await request(app).post("/chat").send({ message: "hi", session_id: SID });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: "session_in_flight" });
    expect(dispatchTask).not.toHaveBeenCalled();
  });

  it("403s when the id collides with another caller's session", async () => {
    const { app, dispatchTask } = makeApp({
      existingSession: sessionRow({ id: SID, agent_id: "agent_someoneelse" }),
    });

    const res = await request(app).post("/chat").send({ message: "hi", session_id: SID });

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: "session_belongs_to_other_caller" });
    expect(dispatchTask).not.toHaveBeenCalled();
  });

  it("falls through to a fresh run when the row is pending", async () => {
    // Nothing to replay yet, and it isn't running — re-dispatch under
    // the same id.
    const { app, dispatchTask } = makeApp({
      existingSession: sessionRow({ id: SID, status: "pending" }),
    });

    const res = await request(app).post("/chat").send({ message: "hi", session_id: SID });

    expect(res.status).toBe(200);
    expect(dispatchTask).toHaveBeenCalledOnce();
  });

  it("falls through when the row isn't a chat session", async () => {
    const { app, dispatchTask } = makeApp({
      existingSession: sessionRow({ id: SID, type: "task" }),
    });

    await request(app).post("/chat").send({ message: "hi", session_id: SID });

    expect(dispatchTask).toHaveBeenCalledOnce();
  });

  it("falls through when no row exists for the id", async () => {
    const { app, dispatchTask, findSessionById } = makeApp({ existingSession: undefined });

    await request(app).post("/chat").send({ message: "hi", session_id: SID });

    expect(findSessionById).toHaveBeenCalledWith(SID);
    expect(dispatchTask).toHaveBeenCalledOnce();
  });
});

describe("POST /chat rate limiting", () => {
  it("429s a second concurrent turn with a Retry-After header", async () => {
    const limiter = fixedLimiter({ maxConcurrent: 1 });
    // Burn the only concurrent slot and never release it.
    limiter.acquire(PERSON);

    const { app, dispatchTask } = makeApp({ rateLimiter: limiter });
    const res = await request(app).post("/chat").send({ message: "hi" });

    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ error: "turn_in_flight" });
    expect(res.headers["retry-after"]).toBeDefined();
    expect(dispatchTask).not.toHaveBeenCalled();
  });

  it("429s with rate_limited once the sliding window is full", async () => {
    const limiter = fixedLimiter({ maxConcurrent: 10, maxPerWindow: 2 });
    spendWindowCredit(limiter);
    spendWindowCredit(limiter);

    const { app, dispatchTask } = makeApp({ rateLimiter: limiter });
    const res = await request(app).post("/chat").send({ message: "hi" });

    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ error: "rate_limited" });
    expect(res.body.retry_after_ms).toBeGreaterThan(0);
    expect(dispatchTask).not.toHaveBeenCalled();
  });

  it("releases the slot after a successful turn, so the next one gets through", async () => {
    const limiter = fixedLimiter({ maxConcurrent: 1, maxPerWindow: 10 });
    const { app } = makeApp({ rateLimiter: limiter });

    const first = await request(app).post("/chat").send({ message: "one" });
    const second = await request(app).post("/chat").send({ message: "two" });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
  });

  it("releases the slot when dispatch throws", async () => {
    const limiter = fixedLimiter({ maxConcurrent: 1, maxPerWindow: 10 });
    const { app } = makeApp({
      rateLimiter: limiter,
      dispatchThrows: new Error("no runtime"),
    });

    const first = await request(app).post("/chat").send({ message: "one" });
    expect(first.status).toBe(500);
    // Slot freed — a retry isn't blocked by the failed attempt.
    expect(limiter.acquire(PERSON).ok).toBe(true);
  });

  it("releases the slot when the daemon is offline", async () => {
    const limiter = fixedLimiter({ maxConcurrent: 1, maxPerWindow: 10 });
    const { app } = makeApp({
      rateLimiter: limiter,
      dispatchResult: { session: { id: "sess_dispatched1" }, runtime_id: "rt_1" },
      daemonOnline: false,
    });

    const res = await request(app).post("/chat").send({ message: "one" });
    expect(res.status).toBe(503);
    expect(limiter.acquire(PERSON).ok).toBe(true);
  });

  it("releases the slot when the turn times out", async () => {
    const limiter = fixedLimiter({ maxConcurrent: 1, maxPerWindow: 10 });
    const { app } = makeApp({
      rateLimiter: limiter,
      resolverRejects: new Error("chat turn timeout after 90000ms"),
    });

    const res = await request(app).post("/chat").send({ message: "one" });
    expect(res.status).toBe(504);
    expect(limiter.acquire(PERSON).ok).toBe(true);
  });

  it("does not consume a slot on a replayed turn", async () => {
    const limiter = fixedLimiter({ maxConcurrent: 1, maxPerWindow: 1 });
    const { app } = makeApp({
      rateLimiter: limiter,
      existingSession: sessionRow({ id: "sess_Abc123XyZ789", status: "succeeded" }),
    });

    const res = await request(app)
      .post("/chat")
      .send({ message: "hi", session_id: "sess_Abc123XyZ789" });

    expect(res.body.replayed).toBe(true);
    // The window is untouched, so a real turn can still run.
    expect(limiter.acquire(PERSON).ok).toBe(true);
  });
});

describe("POST /chat daemon offline", () => {
  it("503s rather than hanging when the bound daemon isn't connected", async () => {
    const { app, isOnline, register } = makeApp({
      dispatchResult: { session: { id: "sess_dispatched1" }, runtime_id: "rt_offline" },
      daemonOnline: false,
    });

    const res = await request(app).post("/chat").send({ message: "hi" });

    expect(isOnline).toHaveBeenCalledWith("rt_offline");
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ error: "agent_offline" });
    expect(String(res.body.message)).toContain("beevibe-daemon start");
    // No point awaiting a resolver nothing will fire.
    expect(register).not.toHaveBeenCalled();
  });

  it("proceeds for a null-runtime agent — the in-process executor claims it", async () => {
    const { app, isOnline, register } = makeApp({
      dispatchResult: { session: { id: "sess_dispatched1" }, runtime_id: undefined },
    });

    const res = await request(app).post("/chat").send({ message: "hi" });

    expect(res.status).toBe(200);
    expect(isOnline).not.toHaveBeenCalled();
    expect(register).toHaveBeenCalledOnce();
  });
});

describe("POST /chat onboarding flip", () => {
  it("stamps onboarding_completed_at after the first successful turn", async () => {
    const { app, updatePerson } = makeApp({
      person: fakePerson({ onboarding_completed_at: undefined } as Partial<Person>),
    });

    const res = await request(app).post("/chat").send({ message: "hello" });

    expect(res.status).toBe(200);
    expect(updatePerson).toHaveBeenCalledWith(PERSON, {
      onboarding_completed_at: expect.any(Date),
    });
  });

  it("leaves the flag alone when the turn failed", async () => {
    const { app, updatePerson } = makeApp({
      person: fakePerson({ onboarding_completed_at: undefined } as Partial<Person>),
      resolved: sessionRow({ status: "failed", error: "boom" }),
    });

    await request(app).post("/chat").send({ message: "hello" });

    expect(updatePerson).not.toHaveBeenCalled();
  });

  it("doesn't re-stamp an already-onboarded person", async () => {
    const { app, updatePerson } = makeApp();
    await request(app).post("/chat").send({ message: "hello" });

    expect(updatePerson).not.toHaveBeenCalled();
  });

  it("treats a missing person row as mid-onboarding", async () => {
    const { app, updatePerson } = makeApp({ person: undefined });
    const res = await request(app).post("/chat").send({ message: "hello" });

    expect(res.status).toBe(200);
    expect(updatePerson).toHaveBeenCalledOnce();
  });

  it("still answers when the flag write fails", async () => {
    // Fire-and-forget: a flaky write must not fail the chat response.
    const { app, updatePerson } = makeApp({
      person: fakePerson({ onboarding_completed_at: undefined } as Partial<Person>),
    });
    updatePerson.mockRejectedValue(new Error("write conflict"));

    const res = await request(app).post("/chat").send({ message: "hello" });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });
});

describe("POST /chat error exits", () => {
  it("504s when the resolver times out, naming the budget", async () => {
    const { app } = makeApp({
      resolverRejects: new Error("chat turn timeout after 90000ms"),
    });

    const res = await request(app).post("/chat").send({ message: "hi" });

    expect(res.status).toBe(504);
    expect(res.body).toMatchObject({
      error: "chat_turn_timeout",
      timeout_ms: 90_000,
    });
    expect(String(res.body.message)).toContain("90s");
  });

  it("500s when the resolver rejects for a non-timeout reason", async () => {
    const { app } = makeApp({ resolverRejects: new Error("superseded") });
    const res = await request(app).post("/chat").send({ message: "hi" });

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ error: "internal_error" });
    expect(String(res.body.request_id)).toMatch(/^req_/);
  });

  it("500s on a non-Error rejection", async () => {
    const { app } = makeApp({ resolverRejects: "resolver gone" });
    const res = await request(app).post("/chat").send({ message: "hi" });

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ error: "internal_error" });
  });

  it("500s with a generic message when dispatch throws", async () => {
    const { app } = makeApp({ dispatchThrows: new Error("relation does not exist") });
    const res = await request(app).post("/chat").send({ message: "hi" });

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ error: "internal_error" });
    expect(JSON.stringify(res.body)).not.toContain("relation does not exist");
    expect(consoleError).toHaveBeenCalled();
  });
});
