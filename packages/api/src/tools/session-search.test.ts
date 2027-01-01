/**
 * Tests for the `session_search` MCP tool.
 *
 * The service is stubbed, so what these tests pin is the adapter's own
 * work: `inferRequest`'s shape inference (scroll beats read beats
 * discover beats browse), the trimming and type-guarding of each field,
 * the caller context handed to the service, and the error envelope —
 * including the deliberate name-based fallback that keeps the structured
 * error code working when `SessionSearchError` crosses a bundle boundary
 * (src/ vs dist/) and so fails `instanceof`.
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

const AGENT_ID = "agt_caller";
const SESSION_ID = "sess_current00";

interface Harness {
  search: ReturnType<typeof vi.fn>;
  tool: ReturnType<typeof createSessionSearchTool>;
}

function harness(
  impl?: () => unknown,
  ctx: Partial<SessionSearchToolContext> = {},
): Harness {
  const search = vi.fn(impl ?? (async () => ({ kind: "browse", sessions: [] })));
  const tool = createSessionSearchTool(
    {
      agentId: AGENT_ID,
      hierarchyLevel: "team",
      sessionId: SESSION_ID,
      ...ctx,
    } as SessionSearchToolContext,
    { sessionSearch: { search } as unknown as SessionSearchService },
  );
  return { search, tool };
}

/** The request the adapter inferred from a given raw tool input. */
async function requestFor(input: Record<string, unknown>): Promise<SessionSearchRequest> {
  const h = harness();
  await h.tool.handler(input);
  return h.search.mock.calls[0]![0] as SessionSearchRequest;
}

describe("session_search — tool definition", () => {
  it("exposes the name the MCP client dispatches on", () => {
    expect(harness().tool.name).toBe("session_search");
  });

  // Every shape is optional — a bare call is the valid "browse" shape —
  // so the schema must not mark anything required.
  it("marks no field required", () => {
    const schema = harness().tool.schema as { required?: string[] };
    expect(schema.required).toBeUndefined();
  });

  it("documents all four calling shapes in the description", () => {
    const { description } = harness().tool;
    for (const shape of ["DISCOVERY", "SCROLL", "READ", "BROWSE"]) {
      expect(description).toContain(shape);
    }
  });
});

describe("session_search — caller context", () => {
  it("passes the caller's agent, tier and active session to the service", async () => {
    const h = harness(undefined, { hierarchyLevel: "org" });
    await h.tool.handler({});
    expect(h.search.mock.calls[0]![1]).toEqual({
      callerAgentId: AGENT_ID,
      hierarchyLevel: "org",
      currentSessionId: SESSION_ID,
    });
  });
});

describe("session_search — shape inference", () => {
  it("infers browse from no arguments", async () => {
    expect(await requestFor({})).toEqual({
      kind: "browse",
      limit: undefined,
      filters: undefined,
    });
  });

  it("infers discover from a query", async () => {
    expect(await requestFor({ query: "auth refactor" })).toMatchObject({
      kind: "discover",
      query: "auth refactor",
    });
  });

  it("infers read from a bare session_id", async () => {
    expect(await requestFor({ session_id: "sess_other00001" })).toEqual({
      kind: "read",
      session_id: "sess_other00001",
    });
  });

  it("infers scroll from session_id + around_message_id", async () => {
    expect(
      await requestFor({ session_id: "sess_other00001", around_message_id: "evt_9" }),
    ).toMatchObject({
      kind: "scroll",
      session_id: "sess_other00001",
      around_message_id: "evt_9",
    });
  });

  // Documented precedence: scroll wins over read, and session_id wins
  // over query, so a client that over-sends doesn't get a surprise shape.
  it("prefers scroll over discover when a query is also present", async () => {
    expect(
      await requestFor({
        query: "ignored",
        session_id: "sess_other00001",
        around_message_id: "evt_9",
      }),
    ).toMatchObject({ kind: "scroll" });
  });

  it("prefers read over discover when a query is also present", async () => {
    expect(
      await requestFor({ query: "ignored", session_id: "sess_other00001" }),
    ).toMatchObject({ kind: "read" });
  });

  it("falls back to discover when around_message_id is set but session_id is not", async () => {
    expect(await requestFor({ query: "x", around_message_id: "evt_9" })).toMatchObject({
      kind: "discover",
      query: "x",
    });
  });

  it("falls back to browse when only around_message_id is set", async () => {
    expect(await requestFor({ around_message_id: "evt_9" })).toMatchObject({
      kind: "browse",
    });
  });
});

describe("session_search — field coercion", () => {
  it("trims session_id and around_message_id", async () => {
    expect(
      await requestFor({ session_id: "  sess_x  ", around_message_id: "  evt_9  " }),
    ).toMatchObject({ session_id: "sess_x", around_message_id: "evt_9" });
  });

  it("trims the query", async () => {
    expect(await requestFor({ query: "  auth  " })).toMatchObject({ query: "auth" });
  });

  it.each([
    ["whitespace-only", "   "],
    ["empty", ""],
    ["a non-string", 7],
  ])("treats a %s session_id as absent (browse, not read)", async (_l, session_id) => {
    expect(await requestFor({ session_id })).toMatchObject({ kind: "browse" });
  });

  it.each([
    ["whitespace-only", "   "],
    ["empty", ""],
    ["a non-string", 7],
  ])("treats a %s query as absent (browse, not discover)", async (_l, query) => {
    expect(await requestFor({ query })).toMatchObject({ kind: "browse" });
  });

  it("treats a whitespace-only anchor as absent, degrading scroll to read", async () => {
    expect(
      await requestFor({ session_id: "sess_x", around_message_id: "   " }),
    ).toEqual({ kind: "read", session_id: "sess_x" });
  });

  it("forwards a numeric window on scroll and drops a non-numeric one", async () => {
    expect(
      await requestFor({ session_id: "s", around_message_id: "e", window: 10 }),
    ).toMatchObject({ window: 10 });
    expect(
      await requestFor({ session_id: "s", around_message_id: "e", window: "10" }),
    ).toMatchObject({ window: undefined });
  });

  it("forwards a numeric limit on discover and browse, dropping non-numerics", async () => {
    expect(await requestFor({ query: "x", limit: 7 })).toMatchObject({ limit: 7 });
    expect(await requestFor({ limit: 7 })).toMatchObject({ limit: 7 });
    expect(await requestFor({ query: "x", limit: "7" })).toMatchObject({
      limit: undefined,
    });
  });

  it.each([["newest"], ["oldest"]])("forwards sort=%s on discover", async (sort) => {
    expect(await requestFor({ query: "x", sort })).toMatchObject({ sort });
  });

  it.each([
    ["an unknown value", "relevance"],
    ["a non-string", 1],
  ])("drops %s for sort", async (_l, sort) => {
    expect(await requestFor({ query: "x", sort })).toMatchObject({ sort: undefined });
  });

  it("passes filters through on discover and browse", async () => {
    const filters = { status: "failed", session_type: "task" };
    expect(await requestFor({ query: "x", filters })).toMatchObject({ filters });
    expect(await requestFor({ filters })).toMatchObject({ filters });
  });

  it.each([
    ["null", null],
    ["a string", "status:failed"],
  ])("drops filters passed as %s", async (_l, filters) => {
    expect(await requestFor({ filters })).toMatchObject({ filters: undefined });
  });

  // read and scroll take no filters — the session id already scopes them.
  it("does not attach filters to a read request", async () => {
    expect(await requestFor({ session_id: "sess_x", filters: { status: "failed" } })).toEqual(
      { kind: "read", session_id: "sess_x" },
    );
  });
});

describe("session_search — results", () => {
  it("returns the service result as the tool content", async () => {
    const result = { kind: "read", messages: [{ id: "evt_1", role: "user" }] };
    const h = harness(async () => result);
    const res = await h.tool.handler({ session_id: "sess_x" });
    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual(result);
  });

  // A null return means "out of scope, missing anchor, or your own live
  // conversation" — deliberately one code, so the adapter can't leak
  // which sessions exist to a caller outside their tier.
  it("maps a null result to not_found_or_forbidden", async () => {
    const h = harness(async () => null);
    const res = await h.tool.handler({ session_id: "sess_out_of_scope" });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("not_found_or_forbidden");
    expect(String(res.content.message)).toContain("not in your scope");
  });
});

describe("session_search — error envelope", () => {
  it.each([
    ["forbidden_agent_filter"],
    ["missing_query"],
    ["missing_args"],
  ] as const)("surfaces the %s code from a SessionSearchError", async (code) => {
    const h = harness(async () => {
      throw new SessionSearchError(code, `failed: ${code}`);
    });
    const res = await h.tool.handler({ query: "x" });
    expect(res.isError).toBe(true);
    expect(res.content).toEqual({ error: code, message: `failed: ${code}` });
  });

  /**
   * Cross-bundle guard: an error raised by a *different* copy of the
   * module fails `instanceof`, so the adapter also matches on
   * `err.name`. Without that fallback this would degrade to
   * internal_error and the agent would lose the actionable code.
   */
  it("surfaces the code from a look-alike error that fails instanceof", async () => {
    const lookAlike = Object.assign(new Error("agent filter outside scope"), {
      name: "SessionSearchError",
      code: "forbidden_agent_filter",
    });
    expect(lookAlike instanceof SessionSearchError).toBe(false);

    const h = harness(async () => {
      throw lookAlike;
    });
    const res = await h.tool.handler({ query: "x" });
    expect(res.content).toEqual({
      error: "forbidden_agent_filter",
      message: "agent filter outside scope",
    });
  });

  it("wraps an unrelated Error as internal_error", async () => {
    const h = harness(async () => {
      throw new Error("connection reset");
    });
    const res = await h.tool.handler({ query: "x" });
    expect(res.isError).toBe(true);
    expect(res.content).toEqual({
      error: "internal_error",
      message: "connection reset",
    });
  });

  it("stringifies a non-Error throw", async () => {
    const h = harness(async () => {
      throw "boom";
    });
    const res = await h.tool.handler({ query: "x" });
    expect(res.content).toEqual({ error: "internal_error", message: "boom" });
  });
});
