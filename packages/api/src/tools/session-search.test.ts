import { describe, expect, it, vi } from "vitest";
import type { SessionSearchRequest } from "@beevibe/core";
import {
  SessionSearchError,
  type SessionSearchService,
} from "@beevibe/core/services/session-search";
import {
  createSessionSearchTool,
  type SessionSearchToolContext,
} from "./session-search.js";

/**
 * The logic that lives in session-search.ts (as opposed to the service
 * it fronts) is entirely shape inference: four calling shapes are
 * distinguished from one flat bag of MCP input. Getting that wrong
 * sends the agent down the wrong retrieval path — a bare `session_id`
 * read instead of the scroll it asked for, say — so each shape and the
 * precedence between them is pinned here.
 *
 * The service is faked; it is driven against Postgres by its own suite.
 */

interface FakeSearch {
  service: SessionSearchService;
  search: ReturnType<typeof vi.fn>;
}

function fakeSessionSearch(
  impl?: (req: SessionSearchRequest, ctx: unknown) => Promise<unknown>,
): FakeSearch {
  const search = vi.fn(impl ?? (async () => ({ kind: "browse", sessions: [] })));
  return { service: { search } as unknown as SessionSearchService, search };
}

const CTX: SessionSearchToolContext = {
  agentId: "ag_caller",
  hierarchyLevel: "team",
  sessionId: "sess_current",
};

function tool(fake: FakeSearch, ctx: SessionSearchToolContext = CTX) {
  return createSessionSearchTool(ctx, { sessionSearch: fake.service });
}

/** Arguments the faked service was handed on its first call. */
function firstCall(fake: FakeSearch): [SessionSearchRequest, unknown] {
  const call = fake.search.mock.calls[0];
  if (!call) throw new Error("expected sessionSearch.search to have been called");
  return call as [SessionSearchRequest, unknown];
}

/** The request the faked service was handed on its first call. */
function reqOf(fake: FakeSearch): SessionSearchRequest {
  return firstCall(fake)[0];
}

/** The caller context the faked service was handed on its first call. */
function ctxOf(fake: FakeSearch): unknown {
  return firstCall(fake)[1];
}

describe("session_search tool definition", () => {
  it("is named session_search and documents the four shapes", () => {
    const t = tool(fakeSessionSearch());
    expect(t.name).toBe("session_search");
    for (const shape of ["DISCOVERY", "SCROLL", "READ", "BROWSE"]) {
      expect(t.description).toContain(shape);
    }
  });

  it("leaves every field optional so the no-arg browse shape is legal", () => {
    const t = tool(fakeSessionSearch());
    // A `required` list here would make bare session_search() invalid
    // at the MCP layer, cutting off the browse shape entirely.
    expect(t.schema.required).toBeUndefined();
  });
});

describe("shape inference", () => {
  it("infers scroll when session_id and around_message_id are both set", async () => {
    const fake = fakeSessionSearch();
    await tool(fake).handler({
      session_id: "sess_x",
      around_message_id: "evt_9",
      window: 10,
    });

    expect(reqOf(fake)).toEqual({
      kind: "scroll",
      session_id: "sess_x",
      around_message_id: "evt_9",
      window: 10,
    });
  });

  it("infers read from a bare session_id", async () => {
    const fake = fakeSessionSearch();
    await tool(fake).handler({ session_id: "sess_x" });

    expect(reqOf(fake)).toEqual({ kind: "read", session_id: "sess_x" });
  });

  it("infers discover from a query", async () => {
    const fake = fakeSessionSearch();
    await tool(fake).handler({ query: "auth refactor", limit: 3, sort: "newest" });

    expect(reqOf(fake)).toEqual({
      kind: "discover",
      query: "auth refactor",
      limit: 3,
      sort: "newest",
      filters: undefined,
    });
  });

  it("infers browse from no arguments", async () => {
    const fake = fakeSessionSearch();
    await tool(fake).handler({});

    expect(reqOf(fake)).toEqual({ kind: "browse", limit: undefined, filters: undefined });
  });

  it("carries a numeric limit into the browse shape", async () => {
    const fake = fakeSessionSearch();
    await tool(fake).handler({ limit: 8 });

    expect(reqOf(fake)).toEqual({ kind: "browse", limit: 8, filters: undefined });
  });

  it("prefers scroll over the query shape when all three are present", async () => {
    // Documented precedence: "Ignored when session_id +
    // around_message_id are set". The agent gets the slice it asked
    // for rather than a silent re-search.
    const fake = fakeSessionSearch();
    await tool(fake).handler({
      query: "ignored",
      session_id: "sess_x",
      around_message_id: "evt_9",
    });

    expect(reqOf(fake).kind).toBe("scroll");
  });

  it("prefers read over discover when session_id accompanies a query", async () => {
    const fake = fakeSessionSearch();
    await tool(fake).handler({ query: "ignored", session_id: "sess_x" });

    expect(reqOf(fake).kind).toBe("read");
  });

  it("trims the string inputs that select a shape", async () => {
    const fake = fakeSessionSearch();
    await tool(fake).handler({
      session_id: "  sess_x  ",
      around_message_id: "  evt_9  ",
    });

    expect(reqOf(fake)).toMatchObject({
      session_id: "sess_x",
      around_message_id: "evt_9",
    });
  });

  it("treats whitespace-only and non-string ids as absent", async () => {
    const fake = fakeSessionSearch();
    // Falls all the way through to browse: none of these select a shape.
    await tool(fake).handler({ session_id: "   ", around_message_id: "", query: "  " });

    expect(reqOf(fake).kind).toBe("browse");

    const other = fakeSessionSearch();
    await tool(other).handler({ session_id: 7, query: null });
    expect(reqOf(other).kind).toBe("browse");
  });

  it("passes an anchor without a session_id through to browse", async () => {
    // around_message_id alone cannot identify a conversation, so it is
    // not a scroll; the service decides what a bare browse returns.
    const fake = fakeSessionSearch();
    await tool(fake).handler({ around_message_id: "evt_9" });

    expect(reqOf(fake).kind).toBe("browse");
  });

  it("drops non-numeric window, limit and unknown sort values", async () => {
    const fake = fakeSessionSearch();
    await tool(fake).handler({
      session_id: "sess_x",
      around_message_id: "evt_9",
      window: "10",
    });
    expect((reqOf(fake) as { window?: number }).window).toBeUndefined();

    const disc = fakeSessionSearch();
    await tool(disc).handler({ query: "q", limit: "3", sort: "sideways" });
    expect(reqOf(disc)).toMatchObject({ limit: undefined, sort: undefined });
  });

  it("forwards filters on the discover and browse shapes", async () => {
    const filters = { session_type: "task", status: "failed" };

    const disc = fakeSessionSearch();
    await tool(disc).handler({ query: "q", filters });
    expect((reqOf(disc) as { filters?: unknown }).filters).toEqual(filters);

    const browse = fakeSessionSearch();
    await tool(browse).handler({ filters });
    expect((reqOf(browse) as { filters?: unknown }).filters).toEqual(filters);
  });

  it("ignores a null or non-object filters value", async () => {
    const fake = fakeSessionSearch();
    await tool(fake).handler({ query: "q", filters: null });
    expect((reqOf(fake) as { filters?: unknown }).filters).toBeUndefined();

    const other = fakeSessionSearch();
    await tool(other).handler({ query: "q", filters: "task" });
    expect((reqOf(other) as { filters?: unknown }).filters).toBeUndefined();
  });
});

describe("caller context", () => {
  it("passes the caller's tier and active session to the service", async () => {
    const fake = fakeSessionSearch();
    await tool(fake, {
      agentId: "ag_org",
      hierarchyLevel: "org",
      sessionId: "sess_live",
    }).handler({ query: "q" });

    // Scope resolution and self-exclusion are the service's job, but it
    // can only do them from these three values.
    expect(ctxOf(fake)).toEqual({
      callerAgentId: "ag_org",
      hierarchyLevel: "org",
      currentSessionId: "sess_live",
    });
  });
});

describe("result and error handling", () => {
  it("returns the service result as the tool content", async () => {
    const payload = { kind: "read", messages: [{ id: "evt_1" }] };
    const fake = fakeSessionSearch(async () => payload);

    const res = await tool(fake).handler({ session_id: "sess_x" });

    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual(payload);
  });

  it("maps a null result to not_found_or_forbidden", async () => {
    // null is the service's one signal for "out of scope, or no such
    // anchor" — it deliberately does not distinguish the two.
    const fake = fakeSessionSearch(async () => null);

    const res = await tool(fake).handler({ session_id: "sess_other" });

    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("not_found_or_forbidden");
  });

  it("surfaces a SessionSearchError's code", async () => {
    const fake = fakeSessionSearch(async () => {
      throw new SessionSearchError("forbidden_agent_filter", "agent out of scope");
    });

    const res = await tool(fake).handler({ query: "q" });

    expect(res.isError).toBe(true);
    expect(res.content).toEqual({
      error: "forbidden_agent_filter",
      message: "agent out of scope",
    });
  });

  it("surfaces the code for a structurally-equal error from another bundle", async () => {
    // The handler matches on name as well as instanceof so a core
    // imported from src/ rather than dist/ still yields the code
    // instead of degrading to internal_error.
    const foreign = new Error("query is required for discovery");
    foreign.name = "SessionSearchError";
    (foreign as Error & { code: string }).code = "missing_query";

    const fake = fakeSessionSearch(async () => {
      throw foreign;
    });

    const res = await tool(fake).handler({ query: "q" });

    expect(res.content).toEqual({
      error: "missing_query",
      message: "query is required for discovery",
    });
  });

  it("degrades an unexpected throw to internal_error", async () => {
    const fake = fakeSessionSearch(async () => {
      throw new Error("connection terminated");
    });

    const res = await tool(fake).handler({ query: "q" });

    expect(res.isError).toBe(true);
    expect(res.content).toEqual({
      error: "internal_error",
      message: "connection terminated",
    });
  });

  it("stringifies a non-Error throw", async () => {
    const fake = fakeSessionSearch(async () => {
      throw "pool gone";
    });

    const res = await tool(fake).handler({ query: "q" });

    expect(res.content).toEqual({ error: "internal_error", message: "pool gone" });
  });
});
