/**
 * session_search MCP tool — unit tests with a stub SessionSearchService.
 *
 * The tool's only real logic is `inferRequest`: a four-way shape
 * inference over raw MCP input (scroll wins when session_id and
 * around_message_id are both set, bare session_id reads, a query
 * discovers, nothing browses). Everything after that is error
 * translation. Both are exercised here against a `search` spy, so the
 * typed request the service receives is the contract under test.
 *
 * The service itself resolves tier scope against Postgres and has its
 * own suite; nothing here needs a DB.
 */
import { describe, expect, it, vi } from "vitest";
import type { HierarchyLevel } from "@beevibe/core";
import {
  SessionSearchError,
  type SessionSearchService,
} from "@beevibe/core/services/session-search";
import {
  createSessionSearchTool,
  type SessionSearchToolContext,
} from "./session-search.js";

const CTX: SessionSearchToolContext = {
  agentId: "agent_searcher",
  hierarchyLevel: "team" as HierarchyLevel,
  sessionId: "sess_current00",
};

function setup(ctxOverrides: Partial<SessionSearchToolContext> = {}) {
  const search = vi.fn().mockResolvedValue({ kind: "browse", sessions: [] });
  const sessionSearch = { search } as unknown as SessionSearchService;
  return {
    tool: createSessionSearchTool({ ...CTX, ...ctxOverrides }, { sessionSearch }),
    search,
  };
}

/** The typed SessionSearchRequest the service was handed. */
function requestFrom(search: ReturnType<typeof vi.fn>): Record<string, unknown> {
  return search.mock.calls[0]?.[0] as Record<string, unknown>;
}

describe("session_search tool shape", () => {
  it("is named session_search and declares no required properties", () => {
    const { tool } = setup();
    expect(tool.name).toBe("session_search");
    // Browse is the zero-arg shape, so nothing can be required.
    expect(tool.schema.required).toBeUndefined();
  });

  it("documents all four calling shapes in its description", () => {
    const { tool } = setup();
    for (const shape of ["DISCOVERY", "SCROLL", "READ", "BROWSE"]) {
      expect(tool.description).toContain(shape);
    }
  });
});

describe("session_search caller context", () => {
  it("forwards the caller's agent id, tier and active session to the service", async () => {
    const { tool, search } = setup();
    await tool.handler({});

    expect(search.mock.calls[0]?.[1]).toEqual({
      callerAgentId: "agent_searcher",
      hierarchyLevel: "team",
      currentSessionId: "sess_current00",
    });
  });

  it("returns the service result verbatim on success", async () => {
    const { tool, search } = setup();
    const result = { kind: "read", messages: [{ id: "evt_1" }] };
    search.mockResolvedValue(result);

    const res = await tool.handler({ session_id: "sess_target0000" });

    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual(result);
  });
});

describe("inferRequest — browse shape", () => {
  it("browses when no arguments are passed", async () => {
    const { tool, search } = setup();
    await tool.handler({});

    expect(requestFrom(search)).toEqual({
      kind: "browse",
      limit: undefined,
      filters: undefined,
    });
  });

  it("carries a numeric limit and filters into the browse request", async () => {
    const { tool, search } = setup();
    await tool.handler({ limit: 7, filters: { status: "failed" } });

    expect(requestFrom(search)).toEqual({
      kind: "browse",
      limit: 7,
      filters: { status: "failed" },
    });
  });

  it("ignores a non-numeric limit so the service default applies", async () => {
    const { tool, search } = setup();
    await tool.handler({ limit: "7" });

    expect(requestFrom(search)).toMatchObject({ kind: "browse", limit: undefined });
  });

  it("browses when query and session_id are present but blank", async () => {
    const { tool, search } = setup();
    await tool.handler({ query: "   ", session_id: "  " });

    expect(requestFrom(search)).toMatchObject({ kind: "browse" });
  });

  it("ignores a non-object filters value", async () => {
    const { tool, search } = setup();
    await tool.handler({ filters: "status:failed" });

    expect(requestFrom(search)).toMatchObject({ filters: undefined });
  });

  it("ignores a null filters value", async () => {
    const { tool, search } = setup();
    await tool.handler({ filters: null });

    expect(requestFrom(search)).toMatchObject({ filters: undefined });
  });
});

describe("inferRequest — discover shape", () => {
  it("discovers on a bare query, trimming it", async () => {
    const { tool, search } = setup();
    await tool.handler({ query: "  auth refactor  " });

    expect(requestFrom(search)).toEqual({
      kind: "discover",
      query: "auth refactor",
      limit: undefined,
      sort: undefined,
      filters: undefined,
    });
  });

  it("passes limit, sort and filters through", async () => {
    const { tool, search } = setup();
    await tool.handler({
      query: "docker networking",
      limit: 3,
      sort: "newest",
      filters: { session_type: "task", agent_id: "agent_sub" },
    });

    expect(requestFrom(search)).toEqual({
      kind: "discover",
      query: "docker networking",
      limit: 3,
      sort: "newest",
      filters: { session_type: "task", agent_id: "agent_sub" },
    });
  });

  it("accepts the 'oldest' sort", async () => {
    const { tool, search } = setup();
    await tool.handler({ query: "how did it start", sort: "oldest" });

    expect(requestFrom(search)).toMatchObject({ sort: "oldest" });
  });

  it("drops an unrecognized sort rather than failing the call", async () => {
    const { tool, search } = setup();
    await tool.handler({ query: "x", sort: "relevance" });

    expect(requestFrom(search)).toMatchObject({ kind: "discover", sort: undefined });
  });

  it("ignores a non-string query", async () => {
    const { tool, search } = setup();
    await tool.handler({ query: 42 });

    expect(requestFrom(search)).toMatchObject({ kind: "browse" });
  });
});

describe("inferRequest — read shape", () => {
  it("reads on a bare session_id, trimming it", async () => {
    const { tool, search } = setup();
    await tool.handler({ session_id: "  sess_target0000  " });

    expect(requestFrom(search)).toEqual({
      kind: "read",
      session_id: "sess_target0000",
    });
  });

  it("prefers read over discover when both session_id and query are set", async () => {
    // A session_id is a precise handle; the query is the fuzzy fallback.
    const { tool, search } = setup();
    await tool.handler({ session_id: "sess_target0000", query: "auth" });

    expect(requestFrom(search)).toEqual({
      kind: "read",
      session_id: "sess_target0000",
    });
  });

  it("drops limit and filters on the read shape", async () => {
    const { tool, search } = setup();
    await tool.handler({
      session_id: "sess_target0000",
      limit: 9,
      filters: { status: "failed" },
    });

    // Reading one conversation has nothing to limit or filter.
    expect(requestFrom(search)).toEqual({
      kind: "read",
      session_id: "sess_target0000",
    });
  });
});

describe("inferRequest — scroll shape", () => {
  it("scrolls when session_id and around_message_id are both set", async () => {
    const { tool, search } = setup();
    await tool.handler({
      session_id: "  sess_target0000 ",
      around_message_id: "  evt_anchor  ",
      window: 10,
    });

    expect(requestFrom(search)).toEqual({
      kind: "scroll",
      session_id: "sess_target0000",
      around_message_id: "evt_anchor",
      window: 10,
    });
  });

  it("leaves window undefined when not a number, so the service clamps", async () => {
    const { tool, search } = setup();
    await tool.handler({
      session_id: "sess_target0000",
      around_message_id: "evt_anchor",
      window: "10",
    });

    expect(requestFrom(search)).toMatchObject({ kind: "scroll", window: undefined });
  });

  it("scrolls past a query — the anchor is the most specific handle", async () => {
    const { tool, search } = setup();
    await tool.handler({
      session_id: "sess_target0000",
      around_message_id: "evt_anchor",
      query: "auth",
    });

    expect(requestFrom(search)).toMatchObject({ kind: "scroll" });
  });

  it("falls back to read when around_message_id is blank", async () => {
    const { tool, search } = setup();
    await tool.handler({ session_id: "sess_target0000", around_message_id: "   " });

    expect(requestFrom(search)).toEqual({
      kind: "read",
      session_id: "sess_target0000",
    });
  });

  it("accepts the synthetic user-turn anchor id format", async () => {
    const { tool, search } = setup();
    await tool.handler({
      session_id: "sess_target0000",
      around_message_id: "intent:sess_target0000",
    });

    expect(requestFrom(search)).toMatchObject({
      kind: "scroll",
      around_message_id: "intent:sess_target0000",
    });
  });
});

describe("session_search error translation", () => {
  it("maps a null result to not_found_or_forbidden", async () => {
    // null covers all three of: out of scope, anchor missing, anchor in
    // the caller's own live conversation.
    const { tool, search } = setup();
    search.mockResolvedValue(null);

    const res = await tool.handler({ session_id: "sess_notmine000" });

    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "not_found_or_forbidden" });
    expect(String(res.content.message)).toContain("not in your scope");
  });

  it("surfaces a SessionSearchError's code", async () => {
    const { tool, search } = setup();
    search.mockRejectedValue(
      new SessionSearchError("forbidden_agent_filter", "agent_id outside your tier"),
    );

    const res = await tool.handler({ query: "x", filters: { agent_id: "agent_x" } });

    expect(res.isError).toBe(true);
    expect(res.content).toEqual({
      error: "forbidden_agent_filter",
      message: "agent_id outside your tier",
    });
  });

  it("recognizes a cross-bundle SessionSearchError by name", async () => {
    // src/ and dist/ copies of core aren't instanceof-compatible, so the
    // handler also matches on `err.name`.
    const { tool, search } = setup();
    const impostor = Object.assign(new Error("no query given"), {
      name: "SessionSearchError",
      code: "missing_query",
    });
    search.mockRejectedValue(impostor);

    const res = await tool.handler({ query: "x" });

    expect(res.content).toEqual({
      error: "missing_query",
      message: "no query given",
    });
  });

  it("maps an unexpected Error to internal_error, keeping its message", async () => {
    const { tool, search } = setup();
    search.mockRejectedValue(new Error("tsquery syntax error"));

    const res = await tool.handler({ query: "x" });

    expect(res.isError).toBe(true);
    expect(res.content).toEqual({
      error: "internal_error",
      message: "tsquery syntax error",
    });
  });

  it("stringifies a non-Error throw", async () => {
    const { tool, search } = setup();
    search.mockRejectedValue("pool exhausted");

    const res = await tool.handler({ query: "x" });

    expect(res.content).toEqual({
      error: "internal_error",
      message: "pool exhausted",
    });
  });
});
