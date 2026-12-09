/**
 * session_search MCP tool — unit tests with vitest fakes (no DB, no FTS).
 *
 * SessionSearchService owns scope resolution, lineage exclusion and the
 * SQL. The tool owns two things the service can't see, and both are
 * easy to break silently:
 *
 *   1. `inferRequest` — the four calling shapes are inferred from which
 *      arguments are present, not from an explicit `kind`. The
 *      precedence chain (scroll > read > discover > browse) means one
 *      extra argument silently changes which query runs: pass a
 *      `session_id` alongside a `query` and the query is *ignored*.
 *      Each branch and each precedence edge gets a case here.
 *   2. The error envelope — `SessionSearchError` is matched both by
 *      `instanceof` and by `err.name`, deliberately, so a cross-bundle
 *      instance (a script importing `src/` while api runs `dist/`)
 *      still yields a coded error instead of `internal_error`. That
 *      duplicate check looks redundant and is exactly the kind of thing
 *      a cleanup pass deletes, so it's pinned.
 *
 * `null` from the service is its own case: not-found and out-of-scope
 * are deliberately indistinguishable on the wire, so an agent can't
 * probe for session ids it has no access to.
 */
import { describe, expect, it, vi } from "vitest";
import type {
  BrowseRequest,
  DiscoverRequest,
  ScrollRequest,
  SessionSearchRequest,
  SessionSearchResult,
} from "@beevibe/core";
import {
  SessionSearchError,
  type SessionSearchContext,
  type SessionSearchService,
} from "@beevibe/core/services/session-search";
import {
  createSessionSearchTool,
  type SessionSearchToolContext,
} from "./session-search.js";

const AGENT_ID = "agent_ic";
const SESSION_ID = "ses_active";

/** Minimal browse-shaped result; the tool passes it through untouched. */
const RESULT = { kind: "browse", sessions: [] } as unknown as SessionSearchResult;

function build(
  opts: {
    ctx?: Partial<SessionSearchToolContext>;
    result?: SessionSearchResult | null;
    throws?: () => unknown;
  } = {},
) {
  const search = vi.fn(
    async (
      _req: SessionSearchRequest,
      _ctx: SessionSearchContext,
    ): Promise<SessionSearchResult | null> => {
      if (opts.throws) throw opts.throws();
      return opts.result === undefined ? RESULT : opts.result;
    },
  );
  const sessionSearch = { search } as unknown as SessionSearchService;
  const tool = createSessionSearchTool(
    {
      agentId: AGENT_ID,
      hierarchyLevel: "ic",
      sessionId: SESSION_ID,
      ...opts.ctx,
    },
    { sessionSearch },
  );
  /** Args of the first call, with the index guard done once. */
  const firstCall = (): [SessionSearchRequest, SessionSearchContext] => {
    const call = search.mock.calls[0];
    if (!call) throw new Error("the service was never called");
    return call;
  };
  /**
   * The request the tool inferred from the raw input. The type argument
   * narrows to one shape so shape-specific fields (`sort`, `filters`,
   * `window`) are reachable without a cast at each assertion.
   */
  const requestFor = async <T extends SessionSearchRequest = SessionSearchRequest>(
    input: Record<string, unknown>,
  ): Promise<T> => {
    await tool.handler(input);
    return firstCall()[0] as T;
  };
  /** The scope context the tool passed alongside the request. */
  const ctxFor = async (
    input: Record<string, unknown>,
  ): Promise<SessionSearchContext> => {
    await tool.handler(input);
    return firstCall()[1];
  };
  return { tool, search, requestFor, ctxFor };
}

// ── Surface ──────────────────────────────────────────────────────────────

describe("createSessionSearchTool — tool surface", () => {
  it("is named session_search and takes no required argument", () => {
    // The browse shape is "call it with nothing", so a `required` entry
    // would make the no-args shape unreachable for strict MCP clients.
    const { tool } = build();
    expect(tool.name).toBe("session_search");
    expect(tool.schema.required).toBeUndefined();
  });

  it("enumerates the domain's session types and statuses in the filters", () => {
    // Generated from SESSION_TYPES / SESSION_STATUSES — a new session
    // type that doesn't reach this enum is unfilterable for agents.
    const { tool } = build();
    const filters = (
      tool.schema.properties as {
        filters: {
          properties: {
            session_type: { enum: string[] };
            status: { enum: string[] };
          };
        };
      }
    ).filters;
    expect(filters.properties.session_type.enum).toEqual([
      "task",
      "mesh_ask",
      "mesh_negotiate",
      "blocker",
      "chat",
      "run_repo",
    ]);
    expect(filters.properties.status.enum).toEqual([
      "pending",
      "running",
      "succeeded",
      "failed",
      "cancelled",
    ]);
  });

  it("documents all four calling shapes in the description", () => {
    // The description is the agent-facing contract — the thick-
    // description bet only pays off if the shapes stay listed.
    const { tool } = build();
    expect(tool.description).toContain("FOUR CALLING SHAPES");
    for (const shape of ["DISCOVERY", "SCROLL", "READ", "BROWSE"]) {
      expect(tool.description).toContain(shape);
    }
  });
});

// ── Shape inference ──────────────────────────────────────────────────────

describe("inferRequest — browse", () => {
  it("treats no arguments as browse", async () => {
    const { requestFor } = build();
    expect(await requestFor({})).toEqual({
      kind: "browse",
      limit: undefined,
      filters: undefined,
    });
  });

  it("carries limit and filters", async () => {
    const { requestFor } = build();
    const req = await requestFor({
      limit: 7,
      filters: { session_type: "chat" },
    });
    expect(req).toEqual({
      kind: "browse",
      limit: 7,
      filters: { session_type: "chat" },
    });
  });
});

describe("inferRequest — discover", () => {
  it("treats a bare query as discovery", async () => {
    const { requestFor } = build();
    expect(await requestFor({ query: "auth refactor" })).toEqual({
      kind: "discover",
      query: "auth refactor",
      limit: undefined,
      sort: undefined,
      filters: undefined,
    });
  });

  it("trims the query", async () => {
    const { requestFor } = build();
    const req = await requestFor({ query: "  docker networking \n" });
    expect(req).toMatchObject({ kind: "discover", query: "docker networking" });
  });

  it.each([
    ["newest", "newest"],
    ["oldest", "oldest"],
  ])("passes the %s sort through", async (_label, sort) => {
    const { requestFor } = build();
    expect(await requestFor({ query: "x", sort })).toMatchObject({ sort });
  });

  it.each([
    ["an unknown value", "relevance"],
    ["uppercase", "NEWEST"],
    ["a non-string", 1],
  ])("drops %s sort rather than forwarding it", async (_label, sort) => {
    // The service has no validation for sort, so an unrecognized value
    // has to be dropped here or it reaches the SQL builder.
    const { requestFor } = build();
    expect(
      (await requestFor<DiscoverRequest>({ query: "x", sort })).sort,
    ).toBeUndefined();
  });

  it.each([
    ["omitted", {}],
    ["a numeric string", { limit: "5" }],
    ["null", { limit: null }],
  ])("sends an undefined limit when it is %s", async (_label, extra) => {
    // Undefined lets the service apply its own default; "5" would reach
    // the query builder as a string.
    const { requestFor } = build();
    const req = await requestFor<DiscoverRequest>({ query: "x", ...extra });
    expect(req.limit).toBeUndefined();
  });
});

describe("inferRequest — read", () => {
  it("treats a bare session_id as a whole-conversation read", async () => {
    const { requestFor } = build();
    expect(await requestFor({ session_id: "ses_old" })).toEqual({
      kind: "read",
      session_id: "ses_old",
    });
  });

  it("trims the session id", async () => {
    const { requestFor } = build();
    expect(await requestFor({ session_id: "  ses_old  " })).toEqual({
      kind: "read",
      session_id: "ses_old",
    });
  });

  it("ignores limit, sort and filters on the read shape", async () => {
    // Read dumps a known conversation; silently honoring a filter would
    // return a partial transcript the agent thinks is complete.
    const { requestFor } = build();
    expect(
      await requestFor({
        session_id: "ses_old",
        limit: 3,
        sort: "newest",
        filters: { status: "failed" },
      }),
    ).toEqual({ kind: "read", session_id: "ses_old" });
  });
});

describe("inferRequest — scroll", () => {
  it("needs both session_id and around_message_id", async () => {
    const { requestFor } = build();
    expect(
      await requestFor({ session_id: "ses_old", around_message_id: "evt_9" }),
    ).toEqual({
      kind: "scroll",
      session_id: "ses_old",
      around_message_id: "evt_9",
      window: undefined,
    });
  });

  it("accepts the synthetic user-turn anchor id", async () => {
    // User turns have no session_event row; the service resolves the
    // `intent:<session_id>` form, so the tool must not mangle it.
    const { requestFor } = build();
    expect(
      await requestFor({
        session_id: "ses_old",
        around_message_id: "intent:ses_old",
      }),
    ).toMatchObject({ around_message_id: "intent:ses_old" });
  });

  it("forwards window unclamped — clamping is the service's job", async () => {
    // 99 must arrive as 99, not pre-clamped here, or the [1,20] clamp
    // would live in two places and drift.
    const { requestFor } = build();
    expect(
      await requestFor({
        session_id: "ses_old",
        around_message_id: "evt_9",
        window: 99,
      }),
    ).toMatchObject({ window: 99 });
  });

  it.each([
    ["a numeric string", "10"],
    ["null", null],
  ])("drops a %s window", async (_label, window) => {
    const { requestFor } = build();
    const req = await requestFor<ScrollRequest>({
      session_id: "ses_old",
      around_message_id: "evt_9",
      window,
    });
    expect(req.window).toBeUndefined();
  });

  it("trims the anchor id", async () => {
    const { requestFor } = build();
    expect(
      await requestFor({
        session_id: " ses_old ",
        around_message_id: "  evt_9  ",
      }),
    ).toMatchObject({ session_id: "ses_old", around_message_id: "evt_9" });
  });
});

describe("inferRequest — shape precedence", () => {
  it("scroll beats discovery when a query tags along", async () => {
    // Documented: "Ignored when session_id + around_message_id are set."
    const { requestFor } = build();
    const req = await requestFor({
      session_id: "ses_old",
      around_message_id: "evt_9",
      query: "auth refactor",
    });
    expect(req.kind).toBe("scroll");
    expect(req).not.toHaveProperty("query");
  });

  it("read beats discovery when a session_id tags along", async () => {
    // The surprising one: a query plus a session_id reads the whole
    // conversation and never runs FTS.
    const { requestFor } = build();
    const req = await requestFor({
      session_id: "ses_old",
      query: "auth refactor",
    });
    expect(req).toEqual({ kind: "read", session_id: "ses_old" });
  });

  it("an anchor without a session_id is not a scroll", async () => {
    // Nothing to scroll inside, so the anchor is dropped and the query
    // decides the shape.
    const { requestFor } = build();
    const req = await requestFor({
      around_message_id: "evt_9",
      query: "auth refactor",
    });
    expect(req).toMatchObject({ kind: "discover", query: "auth refactor" });
  });

  it("an anchor with neither session_id nor query browses", async () => {
    const { requestFor } = build();
    expect((await requestFor({ around_message_id: "evt_9" })).kind).toBe(
      "browse",
    );
  });

  it.each([
    ["empty strings", { session_id: "", query: "" }],
    ["whitespace-only strings", { session_id: "   ", query: " \n " }],
    ["non-strings", { session_id: 1, query: true }],
  ])("falls back to browse when both are %s", async (_label, input) => {
    // Blank-but-present arguments are the common MCP client artifact;
    // treating "" as a session id would send an empty id to the DB.
    const { requestFor } = build();
    expect((await requestFor(input)).kind).toBe("browse");
  });

  it("treats a whitespace-only session_id with a real query as discovery", async () => {
    const { requestFor } = build();
    expect(
      await requestFor({ session_id: "  ", query: "auth" }),
    ).toMatchObject({ kind: "discover", query: "auth" });
  });
});

describe("inferRequest — filters coercion", () => {
  it.each([
    ["null", null],
    ["a string", "status=failed"],
    ["a number", 3],
    ["omitted", undefined],
  ])("drops filters when it is %s", async (_label, filters) => {
    const { requestFor } = build();
    const req = await requestFor<BrowseRequest>(
      filters === undefined ? {} : { filters },
    );
    expect(req.filters).toBeUndefined();
  });

  it("forwards a filters object by reference", async () => {
    // Validation of filters.agent_id against tier scope is the
    // service's job; the tool must not pre-filter keys.
    const { requestFor } = build();
    const filters = {
      session_type: "task",
      status: "failed",
      agent_id: "agent_sub",
      task_id: "task_1",
      since: "2026-01-01T00:00:00Z",
      until: "2026-02-01T00:00:00Z",
    };
    expect((await requestFor<BrowseRequest>({ filters })).filters).toEqual(
      filters,
    );
  });

  it("forwards an array, since arrays are objects", async () => {
    // Documents the actual typeof-based check rather than an assumed
    // plain-object one.
    const { requestFor } = build();
    expect((await requestFor<BrowseRequest>({ filters: [] })).filters).toEqual(
      [],
    );
  });
});

// ── Context forwarding ──────────────────────────────────────────────────

describe("createSessionSearchTool — scope context", () => {
  it("forwards caller id, tier and active session to the service", async () => {
    // currentSessionId is what excludes the caller's own lineage; losing
    // it would make agents re-discover messages already in context.
    const { ctxFor } = build({
      ctx: { agentId: "agent_org", hierarchyLevel: "org", sessionId: "ses_now" },
    });
    expect(await ctxFor({ query: "x" })).toEqual({
      callerAgentId: "agent_org",
      hierarchyLevel: "org",
      currentSessionId: "ses_now",
    });
  });

  it.each([["ic"], ["team"], ["org"]])(
    "passes the %s tier through unchanged",
    async (level) => {
      const { ctxFor } = build({
        ctx: { hierarchyLevel: level as SessionSearchToolContext["hierarchyLevel"] },
      });
      expect((await ctxFor({})).hierarchyLevel).toBe(level);
    },
  );
});

// ── Result envelopes ────────────────────────────────────────────────────

describe("createSessionSearchTool — success envelope", () => {
  it("returns the service result as the tool content", async () => {
    const result = {
      kind: "discover",
      results: [{ session: { id: "ses_1" }, snippet: "…auth…" }],
    } as unknown as SessionSearchResult;
    const { tool } = build({ result });
    const res = await tool.handler({ query: "auth" });
    expect(res.isError).toBeUndefined();
    expect(res.content).toBe(result);
  });
});

describe("createSessionSearchTool — null result", () => {
  it("collapses not-found and out-of-scope into one envelope", async () => {
    // Deliberately indistinguishable: a distinct "exists but forbidden"
    // would let an agent probe for session ids outside its tier.
    const { tool } = build({ result: null });
    const res = await tool.handler({ session_id: "ses_someone_elses" });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("not_found_or_forbidden");
    expect(res.content.message).toContain("not in your scope");
  });
});

// ── Error mapping ───────────────────────────────────────────────────────

describe("createSessionSearchTool — error mapping", () => {
  it.each([
    ["forbidden_agent_filter"],
    ["missing_query"],
    ["missing_args"],
  ] as const)("surfaces the %s code from a SessionSearchError", async (code) => {
    const { tool } = build({
      throws: () => new SessionSearchError(code, `boom: ${code}`),
    });
    const res = await tool.handler({ query: "x" });
    expect(res.isError).toBe(true);
    expect(res.content).toEqual({ error: code, message: `boom: ${code}` });
  });

  it("matches a cross-bundle SessionSearchError by name", async () => {
    // Same class from a different bundle: `instanceof` fails, but the
    // name check keeps the structured code. Deleting that second check
    // would silently downgrade this to internal_error.
    const foreign = Object.assign(new Error("agent_id outside scope"), {
      name: "SessionSearchError",
      code: "forbidden_agent_filter",
    });
    const { tool } = build({ throws: () => foreign });
    const res = await tool.handler({ query: "x" });
    expect(res.content).toEqual({
      error: "forbidden_agent_filter",
      message: "agent_id outside scope",
    });
  });

  it("falls back to internal_error for an unrelated Error", async () => {
    const { tool } = build({
      throws: () => new Error("connection terminated unexpectedly"),
    });
    const res = await tool.handler({ query: "x" });
    expect(res.isError).toBe(true);
    expect(res.content).toEqual({
      error: "internal_error",
      message: "connection terminated unexpectedly",
    });
  });

  it("stringifies a non-Error throw", async () => {
    const { tool } = build({ throws: () => "pool is draining" });
    const res = await tool.handler({ query: "x" });
    expect(res.content).toEqual({
      error: "internal_error",
      message: "pool is draining",
    });
  });

  it("does not treat a same-named non-Error as coded", async () => {
    // The name check is guarded by `instanceof Error`, so a bare object
    // claiming the name still gets the catch-all.
    const { tool } = build({
      throws: () => ({ name: "SessionSearchError", code: "missing_query" }),
    });
    const res = await tool.handler({ query: "x" });
    expect(res.content.error).toBe("internal_error");
  });
});
