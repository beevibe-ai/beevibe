/**
 * Tests for the `session_search` MCP tool — Layer-3 memory.
 *
 * The service is stubbed, because what this module actually owns is the
 * mapping from loose MCP input to a typed `SessionSearchRequest`. That
 * inference is positional and precedence-ordered (scroll > read >
 * discover > browse), and an agent that gets the wrong shape back gets
 * the wrong *kind* of answer — a whole transcript instead of a window,
 * or a browse instead of a search. So each branch and each tie-break is
 * pinned here.
 *
 * The other half is error translation. `SessionSearchError` is matched
 * both by `instanceof` and by `name`, deliberately, so that a tool
 * consuming `src/` while the api consumes `dist/` still reports the
 * structured code instead of `internal_error`. Both arms are covered.
 */
import { describe, expect, it, vi } from "vitest";
import type { HierarchyLevel, SessionSearchRequest } from "@beevibe/core";
import {
  SessionSearchError,
  type SessionSearchService,
} from "@beevibe/core/services/session-search";
import { createSessionSearchTool } from "./session-search.js";

const AGENT_ID = "agent_caller";
const SESSION_ID = "sess_current00";

/**
 * The service returns one of several result shapes, and tests swap in
 * nulls and foreign shapes freely, so the stub is typed loosely on
 * purpose — the tool treats the payload as opaque and only the request
 * it *sends* is under test.
 */
type SearchStub = ReturnType<
  typeof vi.fn<
    (req: SessionSearchRequest, ctx: unknown) => Promise<unknown>
  >
>;

function makeTool(hierarchyLevel: HierarchyLevel = "ic"): {
  tool: ReturnType<typeof createSessionSearchTool>;
  search: SearchStub;
} {
  const search: SearchStub = vi.fn(async () => ({
    kind: "browse",
    sessions: [],
  }));
  const tool = createSessionSearchTool(
    { agentId: AGENT_ID, hierarchyLevel, sessionId: SESSION_ID },
    { sessionSearch: { search } as unknown as SessionSearchService },
  );
  return { tool, search };
}

/** The request the stubbed service was handed on its first call. */
function requestOf(search: SearchStub): SessionSearchRequest {
  return search.mock.calls[0]![0];
}

describe("createSessionSearchTool", () => {
  it("advertises the session_search name and no required fields", () => {
    const { tool } = makeTool();
    expect(tool.name).toBe("session_search");
    // Browse is the zero-arg shape, so nothing may be required.
    expect((tool.schema as { required?: string[] }).required).toBeUndefined();
  });

  it("documents the four calling shapes agents branch on", () => {
    const { tool } = makeTool();
    for (const shape of ["DISCOVERY", "SCROLL", "READ", "BROWSE"]) {
      expect(tool.description).toContain(shape);
    }
  });

  it("passes the caller context through verbatim", async () => {
    const { tool, search } = makeTool("team");
    await tool.handler({});
    expect(search.mock.calls[0]![1]).toEqual({
      callerAgentId: AGENT_ID,
      hierarchyLevel: "team",
      currentSessionId: SESSION_ID,
    });
  });

  it("returns the service result as the tool content untouched", async () => {
    const { tool, search } = makeTool();
    const result = { kind: "read", messages: [{ id: "evt_1" }] };
    search.mockResolvedValueOnce(result);
    const res = await tool.handler({ session_id: "sess_other000" });
    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual(result);
  });
});

describe("shape inference", () => {
  describe("scroll — session_id + around_message_id", () => {
    it("infers scroll and trims both ids", async () => {
      const { tool, search } = makeTool();
      await tool.handler({
        session_id: "  sess_target00  ",
        around_message_id: "  evt_anchor  ",
        window: 10,
      });
      expect(requestOf(search)).toEqual({
        kind: "scroll",
        session_id: "sess_target00",
        around_message_id: "evt_anchor",
        window: 10,
      });
    });

    it("leaves window undefined so the service applies its own default", async () => {
      const { tool, search } = makeTool();
      await tool.handler({
        session_id: "sess_target00",
        around_message_id: "evt_anchor",
      });
      expect((requestOf(search) as { window?: number }).window).toBeUndefined();
    });

    it("ignores a non-numeric window rather than coercing it", async () => {
      const { tool, search } = makeTool();
      await tool.handler({
        session_id: "sess_target00",
        around_message_id: "evt_anchor",
        window: "10",
      });
      expect((requestOf(search) as { window?: number }).window).toBeUndefined();
    });

    it("accepts the synthetic `intent:<session_id>` user-turn anchor", async () => {
      const { tool, search } = makeTool();
      await tool.handler({
        session_id: "sess_target00",
        around_message_id: "intent:sess_target00",
      });
      expect(
        (requestOf(search) as { around_message_id: string }).around_message_id,
      ).toBe("intent:sess_target00");
    });

    it("wins over a query passed alongside it", async () => {
      const { tool, search } = makeTool();
      await tool.handler({
        session_id: "sess_target00",
        around_message_id: "evt_anchor",
        query: "auth refactor",
      });
      // The description promises query is "ignored when session_id +
      // around_message_id are set".
      expect(requestOf(search).kind).toBe("scroll");
      expect(requestOf(search)).not.toHaveProperty("query");
    });
  });

  describe("read — bare session_id", () => {
    it("infers read when the anchor is absent", async () => {
      const { tool, search } = makeTool();
      await tool.handler({ session_id: "  sess_target00  " });
      expect(requestOf(search)).toEqual({
        kind: "read",
        session_id: "sess_target00",
      });
    });

    it.each([
      ["whitespace-only", "   "],
      ["empty", ""],
      ["a non-string", 7],
    ])("falls back to read when around_message_id is %s", async (_l, anchor) => {
      const { tool, search } = makeTool();
      await tool.handler({ session_id: "sess_target00", around_message_id: anchor });
      expect(requestOf(search).kind).toBe("read");
    });

    it("wins over a query passed alongside it", async () => {
      const { tool, search } = makeTool();
      await tool.handler({ session_id: "sess_target00", query: "auth refactor" });
      expect(requestOf(search).kind).toBe("read");
    });

    it("ignores filters, which the read shape does not accept", async () => {
      const { tool, search } = makeTool();
      await tool.handler({
        session_id: "sess_target00",
        filters: { status: "failed" },
      });
      expect(requestOf(search)).toEqual({
        kind: "read",
        session_id: "sess_target00",
      });
    });
  });

  describe("discover — query, no session_id", () => {
    it("infers discover and trims the query", async () => {
      const { tool, search } = makeTool();
      await tool.handler({ query: "  auth refactor  ", limit: 5, sort: "newest" });
      expect(requestOf(search)).toEqual({
        kind: "discover",
        query: "auth refactor",
        limit: 5,
        sort: "newest",
        filters: undefined,
      });
    });

    it.each([["newest"], ["oldest"]])("accepts sort=%s", async (sort) => {
      const { tool, search } = makeTool();
      await tool.handler({ query: "q", sort });
      expect((requestOf(search) as { sort?: string }).sort).toBe(sort);
    });

    it.each([
      ["an unknown value", "relevance"],
      ["a non-string", 1],
    ])("drops sort when it is %s", async (_l, sort) => {
      const { tool, search } = makeTool();
      await tool.handler({ query: "q", sort });
      expect((requestOf(search) as { sort?: string }).sort).toBeUndefined();
    });

    it("forwards filters as given", async () => {
      const { tool, search } = makeTool();
      const filters = {
        session_type: "task",
        status: "failed",
        agent_id: "agent_sub",
        task_id: "task_7",
        since: "2026-01-01T00:00:00Z",
        until: "2026-02-01T00:00:00Z",
      };
      await tool.handler({ query: "q", filters });
      expect((requestOf(search) as { filters?: unknown }).filters).toEqual(filters);
    });

    it.each([
      ["null", null],
      ["a string", "status:failed"],
      ["absent", undefined],
    ])("sends undefined filters when they are %s", async (_l, filters) => {
      const { tool, search } = makeTool();
      await tool.handler({ query: "q", filters });
      expect((requestOf(search) as { filters?: unknown }).filters).toBeUndefined();
    });

    it("drops a non-numeric limit", async () => {
      const { tool, search } = makeTool();
      await tool.handler({ query: "q", limit: "5" });
      expect((requestOf(search) as { limit?: number }).limit).toBeUndefined();
    });
  });

  describe("browse — nothing usable", () => {
    it("infers browse from no arguments at all", async () => {
      const { tool, search } = makeTool();
      await tool.handler({});
      expect(requestOf(search)).toEqual({
        kind: "browse",
        limit: undefined,
        filters: undefined,
      });
    });

    it.each([
      ["a whitespace-only query", { query: "   " }],
      ["an empty query", { query: "" }],
      ["a non-string query", { query: 42 }],
      ["a whitespace-only session_id", { session_id: "   " }],
      ["a non-string session_id", { session_id: 42 }],
    ])("falls through to browse for %s", async (_label, input) => {
      const { tool, search } = makeTool();
      await tool.handler(input as Record<string, unknown>);
      expect(requestOf(search).kind).toBe("browse");
    });

    it("carries limit and filters into the browse shape", async () => {
      const { tool, search } = makeTool();
      await tool.handler({ limit: 10, filters: { session_type: "chat" } });
      expect(requestOf(search)).toEqual({
        kind: "browse",
        limit: 10,
        filters: { session_type: "chat" },
      });
    });

    it("ignores an orphan around_message_id with no session_id", async () => {
      const { tool, search } = makeTool();
      await tool.handler({ around_message_id: "evt_anchor" });
      expect(requestOf(search).kind).toBe("browse");
    });
  });
});

describe("error handling", () => {
  it("maps a null result to not_found_or_forbidden", async () => {
    const { tool, search } = makeTool();
    search.mockResolvedValueOnce(null);
    const res = await tool.handler({ session_id: "sess_notmine0" });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("not_found_or_forbidden");
    // One message covers all three causes deliberately — the tool must
    // not disclose which, since that would leak scope membership.
    expect(res.content.message).toMatch(/not in your scope/);
  });

  it.each([
    ["forbidden_agent_filter"],
    ["missing_query"],
    ["missing_args"],
  ] as const)("passes through the %s service code", async (code) => {
    const { tool, search } = makeTool();
    search.mockRejectedValueOnce(new SessionSearchError(code, `bad: ${code}`));
    const res = await tool.handler({ query: "q" });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe(code);
    expect(res.content.message).toBe(`bad: ${code}`);
  });

  it("matches a cross-bundle SessionSearchError by name, not just instanceof", async () => {
    const { tool, search } = makeTool();
    // Stands in for the same class loaded from `src/` while the api
    // holds the `dist/` copy: structurally identical, not instanceof.
    const foreign = new Error("agent_id outside your scope");
    foreign.name = "SessionSearchError";
    (foreign as Error & { code: string }).code = "forbidden_agent_filter";
    search.mockRejectedValueOnce(foreign);

    const res = await tool.handler({ query: "q" });
    expect(res.content.error).toBe("forbidden_agent_filter");
    expect(res.content.message).toBe("agent_id outside your scope");
  });

  it("wraps an unexpected Error as internal_error", async () => {
    const { tool, search } = makeTool();
    search.mockRejectedValueOnce(new Error("connection terminated"));
    const res = await tool.handler({ query: "q" });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("internal_error");
    expect(res.content.message).toBe("connection terminated");
  });

  it("stringifies a non-Error throw", async () => {
    const { tool, search } = makeTool();
    search.mockRejectedValueOnce("pool exhausted");
    const res = await tool.handler({ query: "q" });
    expect(res.content.error).toBe("internal_error");
    expect(res.content.message).toBe("pool exhausted");
  });
});
