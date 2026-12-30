import { describe, expect, it, vi } from "vitest";
import type { SessionSearchRequest } from "@beevibe/core";
import { SESSION_STATUSES, SESSION_TYPES } from "@beevibe/core";
import {
  SessionSearchError,
  type SessionSearchService,
} from "@beevibe/core/services/session-search";
import {
  createSessionSearchTool,
  type SessionSearchToolContext,
} from "./session-search.js";

/**
 * The session_search tool is a thin wrapper, but the thin part is the
 * interesting part: `inferRequest` decides which of FOUR calling shapes
 * the agent meant from an untyped `Record<string, unknown>`, and the
 * precedence between them is implicit in the order of the `if`s.
 *
 * An agent that passes `query` *and* `session_id` + `around_message_id`
 * must get a scroll, not a discover — and nothing in the JSON schema
 * enforces that, so only this layer does. These tests pin the shape
 * table, the trim/type coercions around it, and the error mapping.
 *
 * The service itself is faked: real scope resolution is covered by the
 * (Postgres-gated) session-search service tests.
 */

const CTX: SessionSearchToolContext = {
  agentId: "agent_caller",
  hierarchyLevel: "team",
  sessionId: "sess_current",
};

/** Captures the request the tool inferred, and returns `result`. */
function fakeService(result: unknown = { kind: "browse", sessions: [] }) {
  const search = vi.fn(async (_req: unknown, _ctx: unknown) => result);
  return {
    service: { search } as unknown as SessionSearchService,
    search,
  };
}

function buildWith(result?: unknown) {
  const { service, search } = fakeService(result);
  const tool = createSessionSearchTool(CTX, { sessionSearch: service });
  return { tool, search };
}

/** Run the handler and return the SessionSearchRequest it inferred. */
async function inferred(input: Record<string, unknown>): Promise<SessionSearchRequest> {
  const { tool, search } = buildWith();
  await tool.handler(input);
  expect(search).toHaveBeenCalledOnce();
  return search.mock.calls[0]![0] as unknown as SessionSearchRequest;
}

describe("createSessionSearchTool", () => {
  it("is named session_search and documents all four shapes", () => {
    const { tool } = buildWith();
    expect(tool.name).toBe("session_search");
    for (const shape of ["DISCOVERY", "SCROLL", "READ", "BROWSE"]) {
      expect(tool.description).toContain(shape);
    }
  });

  it("sources the filter enums from the core constants, not a local copy", () => {
    const { tool } = buildWith();
    const props = (
      tool.schema as {
        properties: { filters: { properties: Record<string, { enum?: string[] }> } };
      }
    ).properties.filters.properties;
    expect(props.session_type!.enum).toEqual([...SESSION_TYPES]);
    expect(props.status!.enum).toEqual([...SESSION_STATUSES]);
  });

  describe("shape inference", () => {
    it("infers browse from no arguments", async () => {
      expect(await inferred({})).toEqual({
        kind: "browse",
        limit: undefined,
        filters: undefined,
      });
    });

    it("infers discover from a query", async () => {
      expect(await inferred({ query: "auth refactor" })).toEqual({
        kind: "discover",
        query: "auth refactor",
        limit: undefined,
        sort: undefined,
        filters: undefined,
      });
    });

    it("infers read from a bare session_id", async () => {
      expect(await inferred({ session_id: "sess_42" })).toEqual({
        kind: "read",
        session_id: "sess_42",
      });
    });

    it("infers scroll from session_id + around_message_id", async () => {
      expect(
        await inferred({ session_id: "sess_42", around_message_id: "evt_7" }),
      ).toEqual({
        kind: "scroll",
        session_id: "sess_42",
        around_message_id: "evt_7",
        window: undefined,
      });
    });

    it("lets scroll win when a query is passed alongside the anchor pair", async () => {
      const req = await inferred({
        query: "auth refactor",
        session_id: "sess_42",
        around_message_id: "evt_7",
      });
      expect(req.kind).toBe("scroll");
    });

    it("lets read win over discover when session_id has no anchor", async () => {
      const req = await inferred({ query: "auth refactor", session_id: "sess_42" });
      expect(req).toEqual({ kind: "read", session_id: "sess_42" });
    });

    it("falls back to discover when the anchor is present but session_id is not", async () => {
      const req = await inferred({ query: "auth", around_message_id: "evt_7" });
      expect(req.kind).toBe("discover");
    });

    it("falls back to browse when only a stray anchor is passed", async () => {
      const req = await inferred({ around_message_id: "evt_7" });
      expect(req.kind).toBe("browse");
    });

    it("accepts the synthetic user-turn anchor id format", async () => {
      const req = await inferred({
        session_id: "sess_42",
        around_message_id: "intent:sess_41",
      });
      expect(req).toMatchObject({
        kind: "scroll",
        around_message_id: "intent:sess_41",
      });
    });
  });

  describe("string coercion", () => {
    it("trims each string argument", async () => {
      const req = await inferred({
        session_id: "  sess_42  ",
        around_message_id: "  evt_7  ",
      });
      expect(req).toMatchObject({
        session_id: "sess_42",
        around_message_id: "evt_7",
      });
    });

    it("trims the discovery query", async () => {
      const req = await inferred({ query: "  auth refactor  " });
      expect(req).toMatchObject({ query: "auth refactor" });
    });

    it.each([
      ["empty", ""],
      ["whitespace only", "   "],
      ["a number", 42],
      ["null", null],
    ])("treats %s session_id and query as absent, so it browses", async (_l, value) => {
      const req = await inferred({ session_id: value, query: value });
      expect(req.kind).toBe("browse");
    });

    it("treats a whitespace-only anchor as absent, so a session_id reads", async () => {
      const req = await inferred({ session_id: "sess_42", around_message_id: "  " });
      expect(req).toEqual({ kind: "read", session_id: "sess_42" });
    });
  });

  describe("numeric and enum coercion", () => {
    it("passes a numeric limit through on discover and browse", async () => {
      expect(await inferred({ query: "x", limit: 7 })).toMatchObject({ limit: 7 });
      expect(await inferred({ limit: 7 })).toMatchObject({ limit: 7 });
    });

    it.each([
      ["a string", "7"],
      ["null", null],
      ["a boolean", true],
    ])("drops %s limit, leaving the service default", async (_l, limit) => {
      expect(await inferred({ query: "x", limit })).toMatchObject({
        limit: undefined,
      });
    });

    it("passes a numeric scroll window through", async () => {
      const req = await inferred({
        session_id: "s",
        around_message_id: "a",
        window: 12,
      });
      expect(req).toMatchObject({ window: 12 });
    });

    it("drops a non-numeric window", async () => {
      const req = await inferred({
        session_id: "s",
        around_message_id: "a",
        window: "12",
      });
      expect(req).toMatchObject({ window: undefined });
    });

    it.each(["newest", "oldest"])("accepts sort=%s", async (sort) => {
      expect(await inferred({ query: "x", sort })).toMatchObject({ sort });
    });

    it.each([
      ["an unknown value", "relevance"],
      ["a number", 1],
    ])("drops %s sort, falling back to relevance-only", async (_l, sort) => {
      expect(await inferred({ query: "x", sort })).toMatchObject({
        sort: undefined,
      });
    });
  });

  describe("filters", () => {
    it("forwards a filters object verbatim on discover", async () => {
      const filters = { session_type: "task", status: "failed", agent_id: "agent_x" };
      expect(await inferred({ query: "x", filters })).toMatchObject({ filters });
    });

    it("forwards filters on browse too", async () => {
      const filters = { since: "2026-01-01T00:00:00Z" };
      expect(await inferred({ filters })).toMatchObject({ filters });
    });

    it.each([
      ["null", null],
      ["a string", "task"],
      ["a number", 3],
    ])("drops %s filters", async (_l, filters) => {
      expect(await inferred({ query: "x", filters })).toMatchObject({
        filters: undefined,
      });
    });

    it("does not attach filters to read or scroll requests", async () => {
      const filters = { status: "failed" };
      expect(await inferred({ session_id: "s", filters })).not.toHaveProperty(
        "filters",
      );
      expect(
        await inferred({ session_id: "s", around_message_id: "a", filters }),
      ).not.toHaveProperty("filters");
    });
  });

  it("forwards the caller context so the service can resolve tier scope", async () => {
    const { tool, search } = buildWith();
    await tool.handler({ query: "x" });
    expect(search.mock.calls[0]![1]).toEqual({
      callerAgentId: "agent_caller",
      hierarchyLevel: "team",
      currentSessionId: "sess_current",
    });
  });

  describe("results", () => {
    it("returns the service payload as the tool content", async () => {
      const payload = { kind: "read", messages: [{ id: "evt_1" }] };
      const { tool } = buildWith(payload);
      const res = await tool.handler({ session_id: "sess_42" });
      expect(res.isError).toBeUndefined();
      expect(res.content).toBe(payload);
    });

    it("maps a null result to not_found_or_forbidden", async () => {
      const { tool } = buildWith(null);
      const res = await tool.handler({ session_id: "sess_missing" });
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe("not_found_or_forbidden");
      expect(res.content.message).toContain("scope");
    });
  });

  describe("error mapping", () => {
    function throwing(err: unknown) {
      const service = {
        search: vi.fn(async (_req: unknown, _ctx: unknown) => {
          throw err;
        }),
      } as unknown as SessionSearchService;
      return createSessionSearchTool(CTX, { sessionSearch: service });
    }

    it.each([
      "forbidden_agent_filter",
      "missing_query",
      "missing_args",
    ] as const)("surfaces the %s code from a SessionSearchError", async (code) => {
      const tool = throwing(new SessionSearchError(code, `bad: ${code}`));
      const res = await tool.handler({ query: "x" });
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe(code);
      expect(res.content.message).toBe(`bad: ${code}`);
    });

    it("recognises a cross-bundle SessionSearchError by name, not instanceof", async () => {
      // An integration script consuming src/ while the api consumes dist/
      // produces a structurally identical error from a different class
      // identity. The code must still reach the agent.
      const impostor = Object.assign(new Error("out of scope"), {
        name: "SessionSearchError",
        code: "forbidden_agent_filter",
      });
      expect(impostor instanceof SessionSearchError).toBe(false);

      const tool = throwing(impostor);
      const res = await tool.handler({ query: "x" });
      expect(res.content.error).toBe("forbidden_agent_filter");
      expect(res.content.message).toBe("out of scope");
    });

    it("wraps an unrelated Error as internal_error", async () => {
      const tool = throwing(new Error("connection terminated"));
      const res = await tool.handler({ query: "x" });
      expect(res.isError).toBe(true);
      expect(res.content.error).toBe("internal_error");
      expect(res.content.message).toBe("connection terminated");
    });

    it("stringifies a non-Error throw", async () => {
      const tool = throwing("kaboom");
      const res = await tool.handler({ query: "x" });
      expect(res.content.error).toBe("internal_error");
      expect(res.content.message).toBe("kaboom");
    });

    it("does not mistake a plain Error carrying a code for a SessionSearchError", async () => {
      const tool = throwing(Object.assign(new Error("nope"), { code: "missing_query" }));
      const res = await tool.handler({ query: "x" });
      expect(res.content.error).toBe("internal_error");
    });
  });
});
