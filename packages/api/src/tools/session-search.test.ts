/**
 * session_search — unit tests with vitest fakes (no DB, no FTS).
 *
 * Nearly all the logic in this module is `inferRequest`: the agent sends
 * one flat argument bag and the tool decides which of four shapes
 * (scroll / read / discover / browse) it meant. Get that wrong and the
 * agent silently gets a different kind of answer than it asked for, so
 * the precedence rules are pinned case by case here.
 *
 * The rest is the error surface: a `null` from the service means
 * not-found-or-forbidden (deliberately one code, so the caller can't
 * probe scope), and a `SessionSearchError` keeps its structured code —
 * including when it arrives from a different bundle and fails
 * `instanceof`, which the handler matches by `name` instead.
 */
import { describe, expect, it, vi } from "vitest";
import type { HierarchyLevel, SessionSearchRequest } from "@beevibe/core";
import {
  SessionSearchError,
  type SessionSearchService,
} from "@beevibe/core/services/session-search";
import { createSessionSearchTool } from "./session-search.js";
import type { AgentTool, AgentToolResult } from "./types.js";

const AGENT = "agent_a";
const SESSION = "sess_currentcurr";

function setup(
  searchImpl?: SessionSearchService["search"],
  level: HierarchyLevel = "team",
) {
  const search = vi.fn(searchImpl ?? (async () => ({ kind: "browse", sessions: [] })));
  const sessionSearch = { search } as unknown as SessionSearchService;
  const tool: AgentTool = createSessionSearchTool(
    { agentId: AGENT, hierarchyLevel: level, sessionId: SESSION },
    { sessionSearch },
  );
  return { tool, search };
}

function call(
  tool: AgentTool,
  input: Record<string, unknown> = {},
): Promise<AgentToolResult> {
  return tool.handler(input);
}

/** The request the handler passed to the service on its single call. */
function requestOf(search: ReturnType<typeof vi.fn>): SessionSearchRequest {
  return search.mock.calls[0]![0] as SessionSearchRequest;
}

describe("session_search — scope is passed from the caller's context", () => {
  it("forwards agent id, tier and the active session on every call", async () => {
    const { tool, search } = setup(undefined, "org");

    await call(tool, {});

    expect(search).toHaveBeenCalledWith(expect.anything(), {
      callerAgentId: AGENT,
      hierarchyLevel: "org",
      currentSessionId: SESSION,
    });
  });
});

describe("session_search — shape inference", () => {
  it("browses when given no arguments", async () => {
    const { tool, search } = setup();
    await call(tool, {});
    expect(requestOf(search)).toEqual({
      kind: "browse",
      limit: undefined,
      filters: undefined,
    });
  });

  it("discovers when given a query", async () => {
    const { tool, search } = setup();
    await call(tool, { query: "auth refactor" });
    expect(requestOf(search)).toMatchObject({ kind: "discover", query: "auth refactor" });
  });

  it("reads when given a bare session_id", async () => {
    const { tool, search } = setup();
    await call(tool, { session_id: "sess_targettarge" });
    expect(requestOf(search)).toEqual({ kind: "read", session_id: "sess_targettarge" });
  });

  it("scrolls when given both session_id and around_message_id", async () => {
    const { tool, search } = setup();
    await call(tool, {
      session_id: "sess_targettarge",
      around_message_id: "evt_1",
      window: 10,
    });
    expect(requestOf(search)).toEqual({
      kind: "scroll",
      session_id: "sess_targettarge",
      around_message_id: "evt_1",
      window: 10,
    });
  });

  it("prefers scroll over discover when a query is also present", async () => {
    const { tool, search } = setup();
    await call(tool, {
      query: "ignored",
      session_id: "sess_targettarge",
      around_message_id: "evt_1",
    });
    expect(requestOf(search)).toMatchObject({ kind: "scroll" });
  });

  it("prefers read over discover when a query is also present", async () => {
    const { tool, search } = setup();
    await call(tool, { query: "ignored", session_id: "sess_targettarge" });
    expect(requestOf(search)).toEqual({ kind: "read", session_id: "sess_targettarge" });
  });

  it("falls back to discover when only an anchor is given (no session_id)", async () => {
    const { tool, search } = setup();
    await call(tool, { query: "auth", around_message_id: "evt_1" });
    expect(requestOf(search)).toMatchObject({ kind: "discover", query: "auth" });
  });

  it("browses when an anchor is given with neither session_id nor query", async () => {
    const { tool, search } = setup();
    await call(tool, { around_message_id: "evt_1" });
    expect(requestOf(search)).toMatchObject({ kind: "browse" });
  });
});

describe("session_search — argument coercion", () => {
  it("trims the query, session_id and anchor", async () => {
    const { tool, search } = setup();
    await call(tool, { session_id: "  sess_x  ", around_message_id: "  evt_1  " });
    expect(requestOf(search)).toMatchObject({
      session_id: "sess_x",
      around_message_id: "evt_1",
    });
  });

  it("treats a whitespace-only session_id as absent", async () => {
    const { tool, search } = setup();
    await call(tool, { session_id: "   ", query: "auth" });
    expect(requestOf(search)).toMatchObject({ kind: "discover" });
  });

  it("treats a whitespace-only query as absent", async () => {
    const { tool, search } = setup();
    await call(tool, { query: "   " });
    expect(requestOf(search)).toMatchObject({ kind: "browse" });
  });

  it("ignores non-string ids and queries", async () => {
    const { tool, search } = setup();
    await call(tool, { session_id: 7, around_message_id: {}, query: 42 });
    expect(requestOf(search)).toMatchObject({ kind: "browse" });
  });

  it("passes a numeric limit through and drops a non-numeric one", async () => {
    const { tool, search } = setup();

    await call(tool, { query: "auth", limit: 7 });
    expect(requestOf(search)).toMatchObject({ limit: 7 });

    const second = setup();
    await call(second.tool, { query: "auth", limit: "7" });
    expect(requestOf(second.search)).toMatchObject({ limit: undefined });
  });

  it("passes a numeric window through and drops a non-numeric one", async () => {
    const { tool, search } = setup();

    await call(tool, { session_id: "sess_x", around_message_id: "evt_1", window: 12 });
    expect(requestOf(search)).toMatchObject({ window: 12 });

    const second = setup();
    await call(second.tool, {
      session_id: "sess_x",
      around_message_id: "evt_1",
      window: "12",
    });
    expect(requestOf(second.search)).toMatchObject({ window: undefined });
  });

  it("accepts only the two documented sort values", async () => {
    for (const sort of ["newest", "oldest"] as const) {
      const { tool, search } = setup();
      await call(tool, { query: "auth", sort });
      expect(requestOf(search)).toMatchObject({ sort });
    }

    for (const sort of ["relevance", "", 1, null]) {
      const { tool, search } = setup();
      await call(tool, { query: "auth", sort });
      expect(requestOf(search)).toMatchObject({ sort: undefined });
    }
  });

  it("forwards a filters object on the discover shape", async () => {
    const { tool, search } = setup();
    const filters = { status: "failed", session_type: "task" };
    await call(tool, { query: "auth", filters });
    expect(requestOf(search)).toMatchObject({ filters });
  });

  it("forwards a filters object on the browse shape", async () => {
    const { tool, search } = setup();
    const filters = { since: "2026-04-01T00:00:00Z" };
    await call(tool, { filters });
    expect(requestOf(search)).toMatchObject({ filters });
  });

  it("drops a non-object filters value", async () => {
    for (const filters of ["status=failed", 7, null]) {
      const { tool, search } = setup();
      await call(tool, { query: "auth", filters });
      expect(requestOf(search)).toMatchObject({ filters: undefined });
    }
  });
});

describe("session_search — results and errors", () => {
  it("returns the service result verbatim as the tool content", async () => {
    const result = {
      kind: "discover",
      results: [{ session: { id: "sess_hit" }, snippet: "…auth…" }],
    };
    const { tool } = setup(async () => result as never);

    const res = await call(tool, { query: "auth" });

    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual(result);
  });

  it("maps a null result to one combined not-found-or-forbidden code", async () => {
    const { tool } = setup(async () => null as never);

    const res = await call(tool, { session_id: "sess_someoneelse" });

    // Deliberately one code for all three causes, so a caller can't use
    // the tool to probe what exists outside its scope.
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "not_found_or_forbidden" });
  });

  it("preserves a SessionSearchError's structured code", async () => {
    const { tool } = setup(async () => {
      throw new SessionSearchError(
        "forbidden_agent_filter",
        "agent_b is outside your scope",
      );
    });

    const res = await call(tool, { query: "auth", filters: { agent_id: "agent_b" } });

    expect(res.isError).toBe(true);
    expect(res.content).toEqual({
      error: "forbidden_agent_filter",
      message: "agent_b is outside your scope",
    });
  });

  it("recognizes a SessionSearchError from another bundle by name", async () => {
    // A src/-vs-dist/ double import means `instanceof` fails even though
    // the error is structurally the real thing; the handler falls back to
    // matching on `name` so the code still reaches the agent.
    const foreign = new Error("missing query");
    foreign.name = "SessionSearchError";
    (foreign as Error & { code: string }).code = "missing_query";

    const { tool } = setup(async () => {
      throw foreign;
    });

    const res = await call(tool, { query: "auth" });

    expect(res.isError).toBe(true);
    expect(res.content).toEqual({ error: "missing_query", message: "missing query" });
  });

  it("wraps any other Error as internal_error", async () => {
    const { tool } = setup(async () => {
      throw new Error("connection reset");
    });

    const res = await call(tool, { query: "auth" });

    expect(res.isError).toBe(true);
    expect(res.content).toEqual({ error: "internal_error", message: "connection reset" });
  });

  it("stringifies a non-Error throw into internal_error", async () => {
    const { tool } = setup(async () => {
      throw "something odd";
    });

    const res = await call(tool, { query: "auth" });

    expect(res.isError).toBe(true);
    expect(res.content).toEqual({ error: "internal_error", message: "something odd" });
  });
});

describe("session_search — advertised schema", () => {
  it("names the tool and offers all four shapes' arguments", () => {
    const { tool } = setup();
    expect(tool.name).toBe("session_search");
    const props = (tool.schema as { properties: Record<string, unknown> }).properties;
    expect(Object.keys(props).sort()).toEqual(
      [
        "around_message_id",
        "filters",
        "limit",
        "query",
        "session_id",
        "sort",
        "window",
      ].sort(),
    );
  });

  it("requires no argument — the bare call is the browse shape", () => {
    const { tool } = setup();
    expect((tool.schema as { required?: string[] }).required).toBeUndefined();
  });
});
