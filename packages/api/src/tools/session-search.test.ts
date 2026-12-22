/**
 * session_search MCP tool — unit tests with a fake SessionSearchService.
 *
 * All four calling shapes are inferred from untyped MCP input, and the
 * precedence between them (scroll > read > discover > browse) is the
 * tool's own logic — the service only sees the already-typed request.
 * These tests pin that inference, the whitespace coercion that decides
 * whether an argument counts as present, and the three distinct failure
 * envelopes (null result, SessionSearchError, unexpected throw).
 */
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

const CTX: SessionSearchToolContext = {
  agentId: "agent_a",
  hierarchyLevel: "team",
  sessionId: "sess_current",
};

function makeTool(
  impl: (...args: unknown[]) => unknown = async () => ({ kind: "browse", sessions: [] }),
) {
  const search = vi.fn(impl);
  const sessionSearch = { search } as unknown as SessionSearchService;
  return { tool: createSessionSearchTool(CTX, { sessionSearch }), search };
}

/** The typed request the tool handed the service on its first call. */
function requestOf(search: ReturnType<typeof vi.fn>): SessionSearchRequest {
  return search.mock.calls[0]?.[0] as SessionSearchRequest;
}

describe("session_search tool surface", () => {
  it("is named session_search and carries a schema with the documented keys", () => {
    const { tool } = makeTool();
    expect(tool.name).toBe("session_search");
    const props = tool.schema.properties as Record<string, unknown>;
    expect(Object.keys(props)).toEqual([
      "query",
      "limit",
      "sort",
      "session_id",
      "around_message_id",
      "window",
      "filters",
    ]);
  });

  it("documents all four calling shapes in the agent-facing description", () => {
    const { tool } = makeTool();
    for (const shape of ["DISCOVERY", "SCROLL", "READ", "BROWSE"]) {
      expect(tool.description).toContain(shape);
    }
  });
});

describe("session_search shape inference", () => {
  it("browses when called with no arguments", async () => {
    const { tool, search } = makeTool();

    await tool.handler({});

    expect(requestOf(search)).toEqual({
      kind: "browse",
      limit: undefined,
      filters: undefined,
    });
  });

  it("passes the caller context through on every call", async () => {
    const { tool, search } = makeTool();

    await tool.handler({});

    expect(search.mock.calls[0]?.[1]).toEqual({
      callerAgentId: "agent_a",
      hierarchyLevel: "team",
      currentSessionId: "sess_current",
    });
  });

  it("discovers when a query is present, carrying limit, sort and filters", async () => {
    const { tool, search } = makeTool();

    await tool.handler({
      query: "  auth refactor  ",
      limit: 7,
      sort: "newest",
      filters: { status: "failed" },
    });

    expect(requestOf(search)).toEqual({
      kind: "discover",
      query: "auth refactor",
      limit: 7,
      sort: "newest",
      filters: { status: "failed" },
    });
  });

  it("drops an unrecognized sort instead of forwarding it", async () => {
    const { tool, search } = makeTool();

    await tool.handler({ query: "x", sort: "relevance" });

    expect(requestOf(search)).toMatchObject({ sort: undefined });
  });

  it("drops a non-numeric limit", async () => {
    const { tool, search } = makeTool();

    await tool.handler({ query: "x", limit: "3" });

    expect(requestOf(search)).toMatchObject({ limit: undefined });
  });

  it("reads the whole conversation for a bare session_id", async () => {
    const { tool, search } = makeTool();

    await tool.handler({ session_id: " sess_old " });

    expect(requestOf(search)).toEqual({ kind: "read", session_id: "sess_old" });
  });

  it("scrolls when session_id and around_message_id are both present", async () => {
    const { tool, search } = makeTool();

    await tool.handler({
      session_id: "sess_old",
      around_message_id: "evt_42",
      window: 10,
    });

    expect(requestOf(search)).toEqual({
      kind: "scroll",
      session_id: "sess_old",
      around_message_id: "evt_42",
      window: 10,
    });
  });

  it("prefers scroll over a query supplied alongside it", async () => {
    const { tool, search } = makeTool();

    await tool.handler({
      query: "ignored",
      session_id: "sess_old",
      around_message_id: "evt_42",
    });

    expect(requestOf(search)).toMatchObject({ kind: "scroll", window: undefined });
  });

  it("prefers read over a query when only session_id is set", async () => {
    const { tool, search } = makeTool();

    await tool.handler({ query: "ignored", session_id: "sess_old" });

    expect(requestOf(search)).toEqual({ kind: "read", session_id: "sess_old" });
  });

  it("treats whitespace-only string arguments as absent", async () => {
    const { tool, search } = makeTool();

    await tool.handler({ query: "   ", session_id: "  ", around_message_id: " " });

    expect(requestOf(search)).toMatchObject({ kind: "browse" });
  });

  it("ignores a non-object filters value", async () => {
    const { tool, search } = makeTool();

    await tool.handler({ filters: "status=failed" });

    expect(requestOf(search)).toMatchObject({ filters: undefined });
  });

  it("ignores a null filters value", async () => {
    const { tool, search } = makeTool();

    await tool.handler({ filters: null });

    expect(requestOf(search)).toMatchObject({ filters: undefined });
  });
});

describe("session_search results and failures", () => {
  it("returns the service result verbatim on success", async () => {
    const payload = { kind: "read", messages: [{ id: "evt_1" }] };
    const { tool } = makeTool(async () => payload);

    const result = await tool.handler({ session_id: "sess_old" });

    expect(result.isError).toBeFalsy();
    expect(result.content).toBe(payload);
  });

  it("maps a null result to not_found_or_forbidden", async () => {
    const { tool } = makeTool(async () => null);

    const result = await tool.handler({ session_id: "sess_other" });

    expect(result.isError).toBe(true);
    expect(result.content.error).toBe("not_found_or_forbidden");
  });

  it("surfaces a SessionSearchError's code and message", async () => {
    const { tool } = makeTool(async () => {
      throw new SessionSearchError("forbidden_agent_filter", "outside your scope");
    });

    const result = await tool.handler({ query: "x", filters: { agent_id: "agent_b" } });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual({
      error: "forbidden_agent_filter",
      message: "outside your scope",
    });
  });

  it("recognizes a cross-bundle SessionSearchError by name, not just instanceof", async () => {
    // An integration script consuming core's `src/` while the api
    // consumes `dist/` throws a structurally identical but
    // non-instanceof error; the code must still reach the agent.
    const foreign = Object.assign(new Error("no query"), {
      name: "SessionSearchError",
      code: "missing_query",
    });
    const { tool } = makeTool(async () => {
      throw foreign;
    });

    const result = await tool.handler({ query: "x" });

    expect(result.content).toEqual({ error: "missing_query", message: "no query" });
  });

  it("wraps an unexpected throw as internal_error", async () => {
    const { tool } = makeTool(async () => {
      throw new Error("pool exhausted");
    });

    const result = await tool.handler({});

    expect(result.isError).toBe(true);
    expect(result.content).toEqual({
      error: "internal_error",
      message: "pool exhausted",
    });
  });

  it("stringifies a non-Error throw under internal_error", async () => {
    const { tool } = makeTool(async () => {
      throw "boom";
    });

    const result = await tool.handler({});

    expect(result.content).toEqual({ error: "internal_error", message: "boom" });
  });
});
