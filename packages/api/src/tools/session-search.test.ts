import { describe, expect, it, vi } from "vitest";
import type { SessionSearchRequest } from "@beevibe/core";
import {
  SessionSearchError,
  type SessionSearchContext,
  type SessionSearchService,
} from "@beevibe/core/services/session-search";
import {
  createSessionSearchTool,
  type SessionSearchToolContext,
} from "./session-search.js";

function harness(
  ctx: Partial<SessionSearchToolContext> = {},
  impl?: () => Promise<unknown>,
) {
  // Parameters are declared even though unused, so `mock.calls[n][0]` is
  // a typed tuple element rather than an index into an empty tuple.
  const search = vi.fn(
    async (
      _req: SessionSearchRequest,
      _ctx: SessionSearchContext,
    ): Promise<unknown> => (impl ? impl() : { kind: "browse", sessions: [] }),
  );
  const sessionSearch = { search } as unknown as SessionSearchService;
  const tool = createSessionSearchTool(
    { agentId: "agent_a", hierarchyLevel: "ic", sessionId: "sess_now", ...ctx },
    { sessionSearch },
  );
  /** The SessionSearchRequest the handler inferred from raw tool input. */
  const requestFor = async (input: Record<string, unknown>) => {
    await tool.handler(input);
    return search.mock.calls.at(-1)?.[0] as SessionSearchRequest;
  };
  return { tool, search, requestFor };
}

describe("session_search tool surface", () => {
  it("is named session_search and documents the four calling shapes", () => {
    const { tool } = harness();
    expect(tool.name).toBe("session_search");
    for (const shape of ["DISCOVERY", "SCROLL", "READ", "BROWSE"]) {
      expect(tool.description).toContain(shape);
    }
  });

  it("requires no arguments, so the browse shape is reachable", () => {
    const { tool } = harness();
    expect(tool.schema).toMatchObject({ type: "object" });
    expect(tool.schema).not.toHaveProperty("required");
  });

  it("enumerates the session types and statuses available as filters", () => {
    const { tool } = harness();
    const props = (
      tool.schema as {
        properties: {
          filters: {
            properties: {
              session_type: { enum: string[] };
              status: { enum: string[] };
            };
          };
          sort: { enum: string[] };
        };
      }
    ).properties;
    expect(props.filters.properties.session_type.enum).toEqual(
      expect.arrayContaining(["task", "chat", "run_repo"]),
    );
    expect(props.filters.properties.status.enum).toEqual(
      expect.arrayContaining(["failed", "succeeded"]),
    );
    expect(props.sort.enum).toEqual(["newest", "oldest"]);
  });
});

describe("caller context", () => {
  it("passes the caller's agent id, tier and active session to the service", async () => {
    const { tool, search } = harness({
      agentId: "agent_team",
      hierarchyLevel: "team",
      sessionId: "sess_active",
    });
    await tool.handler({ query: "auth" });
    expect(search.mock.calls[0]?.[1]).toEqual({
      callerAgentId: "agent_team",
      hierarchyLevel: "team",
      currentSessionId: "sess_active",
    });
  });
});

describe("shape inference", () => {
  it("infers browse from no arguments", async () => {
    const { requestFor } = harness();
    expect(await requestFor({})).toEqual({
      kind: "browse",
      limit: undefined,
      filters: undefined,
    });
  });

  it("infers discover from a query", async () => {
    const { requestFor } = harness();
    expect(await requestFor({ query: "auth refactor" })).toMatchObject({
      kind: "discover",
      query: "auth refactor",
    });
  });

  it("infers read from a bare session_id", async () => {
    const { requestFor } = harness();
    expect(await requestFor({ session_id: "sess_1" })).toEqual({
      kind: "read",
      session_id: "sess_1",
    });
  });

  it("infers scroll from session_id plus around_message_id", async () => {
    const { requestFor } = harness();
    expect(
      await requestFor({
        session_id: "sess_1",
        around_message_id: "evt_9",
        window: 10,
      }),
    ).toEqual({
      kind: "scroll",
      session_id: "sess_1",
      around_message_id: "evt_9",
      window: 10,
    });
  });

  it("lets scroll win over a query supplied alongside it", async () => {
    const { requestFor } = harness();
    const req = await requestFor({
      query: "ignored",
      session_id: "sess_1",
      around_message_id: "evt_9",
    });
    expect(req.kind).toBe("scroll");
    expect(req).not.toHaveProperty("query");
  });

  it("lets read win over a query supplied alongside it", async () => {
    const { requestFor } = harness();
    expect(await requestFor({ query: "ignored", session_id: "sess_1" })).toEqual({
      kind: "read",
      session_id: "sess_1",
    });
  });

  it("falls back to read when around_message_id is present but blank", async () => {
    const { requestFor } = harness();
    expect(
      await requestFor({ session_id: "sess_1", around_message_id: "   " }),
    ).toEqual({ kind: "read", session_id: "sess_1" });
  });

  it("falls back to browse when every string argument is blank", async () => {
    const { requestFor } = harness();
    expect(
      await requestFor({ query: "  ", session_id: "  ", around_message_id: "  " }),
    ).toMatchObject({ kind: "browse" });
  });

  it("ignores non-string query / session_id / around_message_id", async () => {
    const { requestFor } = harness();
    expect(
      await requestFor({ query: 1, session_id: {}, around_message_id: [] }),
    ).toMatchObject({ kind: "browse" });
  });

  it("trims the query, session_id and anchor", async () => {
    const { requestFor } = harness();
    expect(
      await requestFor({ session_id: "  sess_1  ", around_message_id: "  evt_9  " }),
    ).toMatchObject({ session_id: "sess_1", around_message_id: "evt_9" });
    expect(await requestFor({ query: "  auth  " })).toMatchObject({ query: "auth" });
  });

  it("accepts the synthetic user-turn anchor id format", async () => {
    const { requestFor } = harness();
    expect(
      await requestFor({ session_id: "sess_1", around_message_id: "intent:sess_1" }),
    ).toMatchObject({ kind: "scroll", around_message_id: "intent:sess_1" });
  });
});

describe("numeric and enum options", () => {
  it("passes a numeric window through and drops a non-numeric one", async () => {
    const { requestFor } = harness();
    const base = { session_id: "sess_1", around_message_id: "evt_9" };
    expect(await requestFor({ ...base, window: 3 })).toMatchObject({ window: 3 });
    expect(await requestFor({ ...base, window: "3" })).toMatchObject({
      window: undefined,
    });
  });

  it("passes limit through on discover and browse, dropping non-numbers", async () => {
    const { requestFor } = harness();
    expect(await requestFor({ query: "x", limit: 7 })).toMatchObject({ limit: 7 });
    expect(await requestFor({ limit: 7 })).toMatchObject({ kind: "browse", limit: 7 });
    expect(await requestFor({ query: "x", limit: "7" })).toMatchObject({
      limit: undefined,
    });
  });

  it.each(["newest", "oldest"])("passes sort '%s' through on discover", async (sort) => {
    const { requestFor } = harness();
    expect(await requestFor({ query: "x", sort })).toMatchObject({ sort });
  });

  it.each([
    ["an unknown value", "sideways"],
    ["a non-string", 1],
    ["omitted", undefined],
  ])("drops sort when it is %s", async (_label, sort) => {
    const { requestFor } = harness();
    expect(await requestFor({ query: "x", sort })).toMatchObject({ sort: undefined });
  });
});

describe("filters", () => {
  it("forwards a filters object verbatim on discover", async () => {
    const { requestFor } = harness();
    const filters = { status: "failed", session_type: "task", agent_id: "agent_b" };
    expect(await requestFor({ query: "x", filters })).toMatchObject({ filters });
  });

  it("forwards filters on browse too", async () => {
    const { requestFor } = harness();
    const filters = { since: "2026-01-01T00:00:00Z" };
    expect(await requestFor({ filters })).toMatchObject({ kind: "browse", filters });
  });

  it.each([
    ["null", null],
    ["a string", "status=failed"],
    ["a number", 3],
    ["omitted", undefined],
  ])("drops filters when it is %s", async (_label, filters) => {
    const { requestFor } = harness();
    expect(await requestFor({ query: "x", filters })).toMatchObject({
      filters: undefined,
    });
  });

  it("does not attach filters to the scroll or read shapes", async () => {
    const { requestFor } = harness();
    const filters = { status: "failed" };
    expect(await requestFor({ session_id: "sess_1", filters })).not.toHaveProperty(
      "filters",
    );
    expect(
      await requestFor({ session_id: "sess_1", around_message_id: "evt_9", filters }),
    ).not.toHaveProperty("filters");
  });
});

describe("results and failures", () => {
  it("returns the service result as the tool content", async () => {
    const payload = { kind: "read", messages: [{ id: "evt_1" }] };
    const { tool } = harness({}, async () => payload);
    const result = await tool.handler({ session_id: "sess_1" });
    expect(result.isError).toBeFalsy();
    expect(result.content).toBe(payload);
  });

  it("maps a null result to not_found_or_forbidden", async () => {
    const { tool } = harness({}, async () => null);
    const result = await tool.handler({ session_id: "sess_out_of_scope" });
    expect(result.isError).toBe(true);
    expect(result.content).toMatchObject({ error: "not_found_or_forbidden" });
    expect((result.content as { message: string }).message).toContain("scope");
  });

  it.each([
    "forbidden_agent_filter",
    "missing_query",
    "missing_args",
  ] as const)("surfaces the SessionSearchError code '%s'", async (code) => {
    const { tool } = harness({}, async () => {
      throw new SessionSearchError(code, `rejected: ${code}`);
    });
    const result = await tool.handler({ query: "x" });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual({ error: code, message: `rejected: ${code}` });
  });

  it("recognizes a SessionSearchError from another bundle by its name", async () => {
    // An integration script consuming src/ while the api consumes dist/
    // produces a structurally identical error that fails `instanceof`.
    class ForeignSessionSearchError extends Error {
      code = "forbidden_agent_filter";
      constructor(message: string) {
        super(message);
        this.name = "SessionSearchError";
      }
    }
    const { tool } = harness({}, async () => {
      throw new ForeignSessionSearchError("out of scope");
    });
    const result = await tool.handler({ query: "x", filters: { agent_id: "agent_z" } });
    expect(result.content).toEqual({
      error: "forbidden_agent_filter",
      message: "out of scope",
    });
  });

  it("wraps an unexpected Error as internal_error", async () => {
    const { tool } = harness({}, async () => {
      throw new Error("tsquery syntax error");
    });
    const result = await tool.handler({ query: "x" });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual({
      error: "internal_error",
      message: "tsquery syntax error",
    });
  });

  it("stringifies a non-Error throw as internal_error", async () => {
    const { tool } = harness({}, async () => {
      throw "pool gone";
    });
    const result = await tool.handler({ query: "x" });
    expect(result.content).toEqual({ error: "internal_error", message: "pool gone" });
  });

  it("does not treat an unrelated named error as a SessionSearchError", async () => {
    const other = new Error("nope");
    other.name = "SomeOtherError";
    const { tool } = harness({}, async () => {
      throw other;
    });
    const result = await tool.handler({ query: "x" });
    expect(result.content).toMatchObject({ error: "internal_error" });
  });
});
