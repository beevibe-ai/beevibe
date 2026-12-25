/**
 * `session_search` MCP tool — unit tests with a fake
 * SessionSearchService (no DB, no FTS).
 *
 * The tool's own logic is shape inference: four calling shapes
 * (scroll / read / discover / browse) inferred from which arguments
 * the agent passed, plus the scope context it attaches and the error
 * mapping on the way back. The FTS query itself belongs to
 * SessionSearchService, so the service is a fake here and every test
 * asserts on the `SessionSearchRequest` the tool builds from raw input.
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
  type SessionSearchToolServices,
} from "./session-search.js";

const AGENT_ID = "agent_searcher";
const SESSION_ID = "sess_current0000";

function makeService() {
  return { search: vi.fn().mockResolvedValue({ kind: "browse", sessions: [] }) };
}

function makeTool(
  service: ReturnType<typeof makeService>,
  ctx: Partial<SessionSearchToolContext> = {},
) {
  return createSessionSearchTool(
    {
      agentId: AGENT_ID,
      hierarchyLevel: "team" as HierarchyLevel,
      sessionId: SESSION_ID,
      ...ctx,
    },
    { sessionSearch: service as unknown as SessionSearchService } satisfies SessionSearchToolServices,
  );
}

/** The request the tool inferred from the last call. */
function lastRequest(service: ReturnType<typeof makeService>) {
  return service.search.mock.calls.at(-1)?.[0];
}

// ── surface + scope ──────────────────────────────────────────────────────

describe("session_search surface", () => {
  it("is named session_search and ships a schema plus the agent-facing description", () => {
    const tool = makeTool(makeService());
    expect(tool.name).toBe("session_search");
    expect(tool.schema).toMatchObject({ type: "object" });
    expect(tool.description).toContain("FOUR CALLING SHAPES");
  });

  it("attaches the caller's scope to every search", async () => {
    const service = makeService();
    await makeTool(service, { hierarchyLevel: "ic" as HierarchyLevel }).handler({ query: "auth" });
    expect(service.search.mock.calls[0]?.[1]).toEqual({
      callerAgentId: AGENT_ID,
      hierarchyLevel: "ic",
      currentSessionId: SESSION_ID,
    });
  });
});

// ── shape inference ──────────────────────────────────────────────────────

describe("session_search shape inference", () => {
  it("infers browse when nothing useful was passed", async () => {
    const service = makeService();
    await makeTool(service).handler({});
    expect(lastRequest(service)).toEqual({ kind: "browse", limit: undefined, filters: undefined });
  });

  it("infers discover from a query", async () => {
    const service = makeService();
    await makeTool(service).handler({ query: "  auth refactor  ", limit: 3 });
    expect(lastRequest(service)).toMatchObject({
      kind: "discover",
      query: "auth refactor",
      limit: 3,
    });
  });

  it("infers read from a bare session_id", async () => {
    const service = makeService();
    await makeTool(service).handler({ session_id: "  sess_target0000  " });
    expect(lastRequest(service)).toEqual({ kind: "read", session_id: "sess_target0000" });
  });

  it("infers scroll when session_id and around_message_id are both set", async () => {
    const service = makeService();
    await makeTool(service).handler({
      session_id: "  sess_target0000 ",
      around_message_id: "  msg_42  ",
      window: 8,
    });
    expect(lastRequest(service)).toEqual({
      kind: "scroll",
      session_id: "sess_target0000",
      around_message_id: "msg_42",
      window: 8,
    });
  });

  it("prefers scroll over read and discover when all three are satisfiable", async () => {
    const service = makeService();
    await makeTool(service).handler({
      session_id: "sess_target0000",
      around_message_id: "msg_42",
      query: "ignored",
    });
    expect(lastRequest(service)?.kind).toBe("scroll");
  });

  it("prefers read over discover when a session_id is given with a query", async () => {
    const service = makeService();
    await makeTool(service).handler({ session_id: "sess_target0000", query: "ignored" });
    expect(lastRequest(service)).toEqual({ kind: "read", session_id: "sess_target0000" });
  });

  it("ignores a lone around_message_id and falls back to query, then browse", async () => {
    const service = makeService();
    const tool = makeTool(service);
    await tool.handler({ around_message_id: "msg_42", query: "auth" });
    expect(lastRequest(service)?.kind).toBe("discover");
    await tool.handler({ around_message_id: "msg_42" });
    expect(lastRequest(service)?.kind).toBe("browse");
  });

  it.each([
    ["blank", "   "],
    ["empty", ""],
    ["non-string", 42],
  ])("treats a %s session_id as absent", async (_label, session_id) => {
    const service = makeService();
    await makeTool(service).handler({ session_id, query: "auth" } as Record<string, unknown>);
    expect(lastRequest(service)?.kind).toBe("discover");
  });

  it.each([
    ["blank", "   "],
    ["empty", ""],
    ["non-string", 42],
  ])("treats a %s query as absent and browses instead", async (_label, query) => {
    const service = makeService();
    await makeTool(service).handler({ query } as Record<string, unknown>);
    expect(lastRequest(service)?.kind).toBe("browse");
  });

  it("treats a blank around_message_id as absent, so session_id reads", async () => {
    const service = makeService();
    await makeTool(service).handler({ session_id: "sess_target0000", around_message_id: "  " });
    expect(lastRequest(service)?.kind).toBe("read");
  });
});

// ── optional argument coercion ───────────────────────────────────────────

describe("session_search argument coercion", () => {
  it.each([
    ["a string", "5"],
    ["null", null],
    ["absent", undefined],
  ])("drops a non-numeric limit (%s)", async (_label, limit) => {
    const service = makeService();
    await makeTool(service).handler({ query: "auth", limit } as Record<string, unknown>);
    expect(lastRequest(service)?.limit).toBeUndefined();
  });

  it("keeps a numeric limit on browse too", async () => {
    const service = makeService();
    await makeTool(service).handler({ limit: 7 });
    expect(lastRequest(service)).toMatchObject({ kind: "browse", limit: 7 });
  });

  it("drops a non-numeric window on scroll", async () => {
    const service = makeService();
    await makeTool(service).handler({
      session_id: "sess_target0000",
      around_message_id: "msg_42",
      window: "8",
    } as Record<string, unknown>);
    expect(lastRequest(service)?.window).toBeUndefined();
  });

  it.each([["newest"], ["oldest"]])("passes sort=%s through on discover", async (sort) => {
    const service = makeService();
    await makeTool(service).handler({ query: "auth", sort });
    expect(lastRequest(service)?.sort).toBe(sort);
  });

  it.each([["relevance"], [""], [null], [7]])("drops an unsupported sort: %j", async (sort) => {
    const service = makeService();
    await makeTool(service).handler({ query: "auth", sort } as Record<string, unknown>);
    expect(lastRequest(service)?.sort).toBeUndefined();
  });

  it("passes a filters object through on discover and browse", async () => {
    const service = makeService();
    const tool = makeTool(service);
    const filters = { type: "chat", status: "succeeded" };
    await tool.handler({ query: "auth", filters });
    expect(lastRequest(service)?.filters).toEqual(filters);
    await tool.handler({ filters });
    expect(lastRequest(service)?.filters).toEqual(filters);
  });

  it.each([
    ["null", null],
    ["a string", "type:chat"],
    ["absent", undefined],
  ])("drops non-object filters (%s)", async (_label, filters) => {
    const service = makeService();
    await makeTool(service).handler({ query: "auth", filters } as Record<string, unknown>);
    expect(lastRequest(service)?.filters).toBeUndefined();
  });
});

// ── results + errors ─────────────────────────────────────────────────────

describe("session_search results", () => {
  it("returns the service result verbatim", async () => {
    const service = makeService();
    const payload = { kind: "discover", results: [{ session: { id: "sess_hit00000000" } }] };
    service.search.mockResolvedValue(payload);
    const res = await makeTool(service).handler({ query: "auth" });
    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual(payload);
  });

  it("maps a null result to not_found_or_forbidden", async () => {
    const service = makeService();
    service.search.mockResolvedValue(null);
    const res = await makeTool(service).handler({ session_id: "sess_other00000" });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("not_found_or_forbidden");
    expect(res.content.message).toContain("not in your scope");
  });

  it.each([
    ["forbidden_agent_filter"],
    ["missing_query"],
    ["missing_args"],
  ] as const)("surfaces the %s SessionSearchError code", async (code) => {
    const service = makeService();
    service.search.mockRejectedValue(new SessionSearchError(code, `nope: ${code}`));
    const res = await makeTool(service).handler({ query: "auth" });
    expect(res.isError).toBe(true);
    expect(res.content).toEqual({ error: code, message: `nope: ${code}` });
  });

  it("matches a cross-bundle SessionSearchError by name, not just instanceof", async () => {
    // An integration script consuming src/ while api consumes dist/
    // throws a structurally identical error from a different module
    // instance; the code must still reach the agent.
    const service = makeService();
    const foreign = Object.assign(new Error("scope violation"), {
      name: "SessionSearchError",
      code: "forbidden_agent_filter",
    });
    service.search.mockRejectedValue(foreign);
    const res = await makeTool(service).handler({ query: "auth" });
    expect(res.content).toEqual({
      error: "forbidden_agent_filter",
      message: "scope violation",
    });
  });

  it("maps any other Error to internal_error", async () => {
    const service = makeService();
    service.search.mockRejectedValue(new Error("pg down"));
    const res = await makeTool(service).handler({ query: "auth" });
    expect(res.isError).toBe(true);
    expect(res.content).toEqual({ error: "internal_error", message: "pg down" });
  });

  it("stringifies a non-Error throw", async () => {
    const service = makeService();
    service.search.mockRejectedValue("boom");
    const res = await makeTool(service).handler({ query: "auth" });
    expect(res.content).toEqual({ error: "internal_error", message: "boom" });
  });
});
