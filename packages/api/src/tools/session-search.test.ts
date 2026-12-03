/**
 * Unit tests for the session_search MCP tool.
 *
 * The service owns scope resolution and the SQL. The tool owns *shape
 * inference* — which of the four calling shapes (scroll / read / discover
 * / browse) a given raw input means — plus caller-context threading and
 * the error envelope. Shape inference is the part an agent can get
 * wrong in a way that silently returns the wrong thing, so it gets the
 * bulk of the coverage here.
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
import type { AgentTool } from "./types.js";

type CallerCtx = {
  callerAgentId: string;
  hierarchyLevel: string;
  currentSessionId: string;
};

interface Harness {
  tool: AgentTool;
  requests: SessionSearchRequest[];
  callers: CallerCtx[];
}

function harness(
  overrides: {
    ctx?: Partial<SessionSearchToolContext>;
    impl?: (req: SessionSearchRequest) => Promise<unknown>;
  } = {},
): Harness {
  const requests: SessionSearchRequest[] = [];
  const callers: CallerCtx[] = [];

  const sessionSearch = {
    search: vi.fn(async (req: SessionSearchRequest, caller: CallerCtx) => {
      requests.push(req);
      callers.push(caller);
      if (overrides.impl) return overrides.impl(req);
      return { kind: req.kind, results: [] };
    }),
  } as unknown as SessionSearchService;

  const tool = createSessionSearchTool(
    {
      agentId: "agent_caller",
      hierarchyLevel: "team",
      sessionId: "sess_current",
      ...overrides.ctx,
    },
    { sessionSearch },
  );
  return { tool, requests, callers };
}

describe("createSessionSearchTool", () => {
  it("exposes the session_search name and a schema with all four shapes' params", () => {
    const { tool } = harness();
    expect(tool.name).toBe("session_search");
    const props = tool.schema.properties as Record<string, unknown>;
    for (const key of [
      "query",
      "limit",
      "sort",
      "session_id",
      "around_message_id",
      "window",
      "filters",
    ]) {
      expect(props[key], `schema missing ${key}`).toBeDefined();
    }
  });

  it("requires no arguments, so the browse shape is reachable", () => {
    const { tool } = harness();
    expect(tool.schema.required).toBeUndefined();
  });

  it("threads caller agent, tier and current session into every search", async () => {
    const { tool, callers } = harness({
      ctx: { agentId: "agent_x", hierarchyLevel: "org", sessionId: "sess_x" },
    });

    await tool.handler({ query: "anything" });

    expect(callers[0]).toEqual({
      callerAgentId: "agent_x",
      hierarchyLevel: "org",
      currentSessionId: "sess_x",
    });
  });
});

describe("session_search shape inference", () => {
  it("infers scroll when session_id and around_message_id are both set", async () => {
    const { tool, requests } = harness();

    await tool.handler({
      session_id: "sess_1",
      around_message_id: "evt_9",
      window: 10,
    });

    expect(requests[0]).toEqual({
      kind: "scroll",
      session_id: "sess_1",
      around_message_id: "evt_9",
      window: 10,
    });
  });

  it("leaves window undefined on scroll so the service applies its own default", async () => {
    const { tool, requests } = harness();
    await tool.handler({ session_id: "sess_1", around_message_id: "evt_9" });
    expect(requests[0]).toMatchObject({ kind: "scroll", window: undefined });
  });

  it("ignores a non-numeric window", async () => {
    const { tool, requests } = harness();
    await tool.handler({
      session_id: "sess_1",
      around_message_id: "evt_9",
      window: "10",
    });
    expect(requests[0]).toMatchObject({ kind: "scroll", window: undefined });
  });

  it("prefers scroll over discover when a query is also present", async () => {
    const { tool, requests } = harness();

    await tool.handler({
      session_id: "sess_1",
      around_message_id: "evt_9",
      query: "ignored",
    });

    expect(requests[0]?.kind).toBe("scroll");
  });

  it("infers read from a bare session_id", async () => {
    const { tool, requests } = harness();
    await tool.handler({ session_id: "sess_1" });
    expect(requests[0]).toEqual({ kind: "read", session_id: "sess_1" });
  });

  it("prefers read over discover when a query is also present", async () => {
    const { tool, requests } = harness();
    await tool.handler({ session_id: "sess_1", query: "ignored" });
    expect(requests[0]).toEqual({ kind: "read", session_id: "sess_1" });
  });

  it("infers discover from a query, passing limit, sort and filters through", async () => {
    const { tool, requests } = harness();

    await tool.handler({
      query: "auth refactor",
      limit: 5,
      sort: "newest",
      filters: { status: "failed" },
    });

    expect(requests[0]).toEqual({
      kind: "discover",
      query: "auth refactor",
      limit: 5,
      sort: "newest",
      filters: { status: "failed" },
    });
  });

  it("trims the query before dispatching", async () => {
    const { tool, requests } = harness();
    await tool.handler({ query: "  docker networking  " });
    expect(requests[0]).toMatchObject({ query: "docker networking" });
  });

  it("drops an unknown sort value rather than forwarding it", async () => {
    const { tool, requests } = harness();
    await tool.handler({ query: "x", sort: "relevance" });
    expect(requests[0]).toMatchObject({ kind: "discover", sort: undefined });
  });

  it.each(["newest", "oldest"])("keeps the %s sort", async (sort) => {
    const { tool, requests } = harness();
    await tool.handler({ query: "x", sort });
    expect(requests[0]).toMatchObject({ sort });
  });

  it("infers browse from no arguments", async () => {
    const { tool, requests } = harness();
    await tool.handler({});
    expect(requests[0]).toEqual({
      kind: "browse",
      limit: undefined,
      filters: undefined,
    });
  });

  it("infers browse when every string argument is blank", async () => {
    const { tool, requests } = harness();
    await tool.handler({ query: "   ", session_id: "  ", around_message_id: " " });
    expect(requests[0]?.kind).toBe("browse");
  });

  it("carries limit and filters into browse", async () => {
    const { tool, requests } = harness();

    await tool.handler({ limit: 10, filters: { session_type: "chat" } });

    expect(requests[0]).toEqual({
      kind: "browse",
      limit: 10,
      filters: { session_type: "chat" },
    });
  });

  it("ignores a null filters value", async () => {
    const { tool, requests } = harness();
    await tool.handler({ query: "x", filters: null });
    expect(requests[0]).toMatchObject({ filters: undefined });
  });

  it("ignores a non-object filters value", async () => {
    const { tool, requests } = harness();
    await tool.handler({ query: "x", filters: "status=failed" });
    expect(requests[0]).toMatchObject({ filters: undefined });
  });

  it("ignores a non-numeric limit", async () => {
    const { tool, requests } = harness();
    await tool.handler({ query: "x", limit: "5" });
    expect(requests[0]).toMatchObject({ limit: undefined });
  });

  it("trims a padded session_id and anchor", async () => {
    const { tool, requests } = harness();
    await tool.handler({
      session_id: "  sess_1  ",
      around_message_id: "  evt_9  ",
    });
    expect(requests[0]).toMatchObject({
      session_id: "sess_1",
      around_message_id: "evt_9",
    });
  });
});

describe("session_search results and errors", () => {
  it("returns the service payload verbatim as tool content", async () => {
    const payload = { kind: "discover", results: [{ session: { id: "sess_1" } }] };
    const { tool } = harness({ impl: async () => payload });

    const result = await tool.handler({ query: "x" });

    expect(result.isError).toBeFalsy();
    expect(result.content).toBe(payload);
  });

  it("turns a null service result into not_found_or_forbidden", async () => {
    const { tool } = harness({ impl: async () => null });

    const result = await tool.handler({ session_id: "sess_not_mine" });

    expect(result.isError).toBe(true);
    expect(result.content).toMatchObject({ error: "not_found_or_forbidden" });
  });

  it.each([
    "forbidden_agent_filter",
    "missing_query",
    "missing_args",
  ] as const)("surfaces the %s SessionSearchError code", async (code) => {
    const { tool } = harness({
      impl: async () => {
        throw new SessionSearchError(code, `failed: ${code}`);
      },
    });

    const result = await tool.handler({ query: "x" });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual({ error: code, message: `failed: ${code}` });
  });

  it("matches a structurally-identical error by name, for cross-bundle imports", async () => {
    // An integration script consuming core/src while the api consumes
    // core/dist produces an error that fails `instanceof` but carries
    // the same name + code. The handler is meant to still decode it.
    class ForeignSessionSearchError extends Error {
      code = "missing_query";
      constructor(message: string) {
        super(message);
        this.name = "SessionSearchError";
      }
    }
    const { tool } = harness({
      impl: async () => {
        throw new ForeignSessionSearchError("from the other bundle");
      },
    });

    const result = await tool.handler({ query: "x" });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual({
      error: "missing_query",
      message: "from the other bundle",
    });
  });

  it("wraps an unexpected Error as internal_error", async () => {
    const { tool } = harness({
      impl: async () => {
        throw new Error("pool exploded");
      },
    });

    const result = await tool.handler({ query: "x" });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual({
      error: "internal_error",
      message: "pool exploded",
    });
  });

  it("stringifies a non-Error throw", async () => {
    const { tool } = harness({
      impl: async () => {
        throw { nope: true };
      },
    });

    const result = await tool.handler({ query: "x" });

    expect(result.isError).toBe(true);
    expect(result.content).toMatchObject({ error: "internal_error" });
  });
});
