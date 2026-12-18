/**
 * session_search MCP tool — unit tests with a fake SessionSearchService.
 *
 * The tool's whole job is `inferRequest`: one flat argument bag from the
 * agent has to collapse into exactly one of four request kinds, by
 * precedence (scroll > read > discover > browse). Picking the wrong kind
 * silently answers a different question than the agent asked — a browse
 * where a discover was meant looks like "no results" rather than an
 * error. The scope triple passed alongside is what keeps one agent from
 * reading another's transcripts, so it is asserted on every path.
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

const SCOPE = {
  callerAgentId: "agent_a",
  hierarchyLevel: "team",
  currentSessionId: "sess_current",
};

function harness(
  impl: (req: SessionSearchRequest) => unknown = () => ({ results: [] }),
) {
  const search = vi.fn(async (req: SessionSearchRequest) => impl(req));
  const sessionSearch = { search } as unknown as SessionSearchService;
  const tool = createSessionSearchTool(CTX, { sessionSearch });
  /** The request object the tool inferred from the raw input bag. */
  const inferred = () => search.mock.calls[0]?.[0] as SessionSearchRequest;
  return { tool, search, inferred };
}

describe("session_search tool shape", () => {
  it("is named session_search and carries the agent-facing description", () => {
    const { tool } = harness();
    expect(tool.name).toBe("session_search");
    expect(tool.description.length).toBeGreaterThan(100);
  });
});

describe("inferRequest mode selection", () => {
  it("infers scroll when both session_id and around_message_id are given", async () => {
    const { tool, inferred } = harness();

    await tool.handler({
      session_id: "sess_1",
      around_message_id: "msg_9",
      window: 25,
    });

    expect(inferred()).toEqual({
      kind: "scroll",
      session_id: "sess_1",
      around_message_id: "msg_9",
      window: 25,
    });
  });

  it("leaves window undefined on scroll when it is not a number", async () => {
    const { tool, inferred } = harness();

    await tool.handler({
      session_id: "sess_1",
      around_message_id: "msg_9",
      window: "25",
    });

    expect(inferred()).toMatchObject({ kind: "scroll", window: undefined });
  });

  it("infers read when only session_id is given", async () => {
    const { tool, inferred } = harness();

    await tool.handler({ session_id: "sess_1" });

    expect(inferred()).toEqual({ kind: "read", session_id: "sess_1" });
  });

  it("prefers read over discover when session_id and query are both given", async () => {
    const { tool, inferred } = harness();

    await tool.handler({ session_id: "sess_1", query: "migrations" });

    expect(inferred()).toEqual({ kind: "read", session_id: "sess_1" });
  });

  it("infers discover when only a query is given", async () => {
    const { tool, inferred } = harness();

    await tool.handler({ query: "postgres migration", limit: 10, sort: "oldest" });

    expect(inferred()).toEqual({
      kind: "discover",
      query: "postgres migration",
      limit: 10,
      sort: "oldest",
      filters: undefined,
    });
  });

  it.each([
    ["an unknown sort", "sideways"],
    ["a non-string sort", 1],
  ])("drops %s rather than forwarding it", async (_label, sort) => {
    const { tool, inferred } = harness();

    await tool.handler({ query: "x", sort });

    expect(inferred()).toMatchObject({ kind: "discover", sort: undefined });
  });

  it.each([["newest"], ["oldest"]])("accepts sort=%s", async (sort) => {
    const { tool, inferred } = harness();

    await tool.handler({ query: "x", sort });

    expect(inferred()).toMatchObject({ sort });
  });

  it("infers browse when neither session_id nor query is given", async () => {
    const { tool, inferred } = harness();

    await tool.handler({ limit: 5 });

    expect(inferred()).toEqual({ kind: "browse", limit: 5, filters: undefined });
  });

  it("infers browse from an entirely empty input bag", async () => {
    const { tool, inferred } = harness();

    await tool.handler({});

    expect(inferred()).toEqual({ kind: "browse", limit: undefined, filters: undefined });
  });

  it("trims the string arguments it keys off", async () => {
    const { tool, inferred } = harness();

    await tool.handler({ session_id: "  sess_1  ", around_message_id: "  msg_9  " });

    expect(inferred()).toMatchObject({ session_id: "sess_1", around_message_id: "msg_9" });
  });

  it.each([
    ["empty strings", { session_id: "", query: "" }],
    ["whitespace-only strings", { session_id: "   ", query: "  \n " }],
    ["non-strings", { session_id: 1, query: 2 }],
  ])("treats %s as absent and falls back to browse", async (_label, over) => {
    const { tool, inferred } = harness();

    await tool.handler(over);

    expect(inferred()).toMatchObject({ kind: "browse" });
  });

  it("downgrades scroll to read when the anchor is blank", async () => {
    const { tool, inferred } = harness();

    await tool.handler({ session_id: "sess_1", around_message_id: "   " });

    expect(inferred()).toEqual({ kind: "read", session_id: "sess_1" });
  });

  it("ignores an anchor with no session_id and falls back to discover", async () => {
    const { tool, inferred } = harness();

    await tool.handler({ around_message_id: "msg_9", query: "deploys" });

    expect(inferred()).toMatchObject({ kind: "discover", query: "deploys" });
  });

  it.each([
    ["discover", { query: "x" }],
    ["browse", {}],
  ])("forwards a filters object on %s", async (_label, over) => {
    const { tool, inferred } = harness();
    const filters = { type: "chat", status: "succeeded" };

    await tool.handler({ ...over, filters });

    expect(inferred()).toMatchObject({ filters });
  });

  it.each([
    ["null", null],
    ["a non-object", "chat"],
  ])("drops filters given as %s", async (_label, filters) => {
    const { tool, inferred } = harness();

    await tool.handler({ query: "x", filters });

    expect(inferred()).toMatchObject({ filters: undefined });
  });

  it.each([
    ["a non-number limit", { query: "x", limit: "10" }],
    ["a non-number limit on browse", { limit: "10" }],
  ])("drops %s", async (_label, over) => {
    const { tool, inferred } = harness();

    await tool.handler(over);

    expect(inferred()).toMatchObject({ limit: undefined });
  });
});

describe("scope propagation", () => {
  it("passes the caller's agent, tier and current session to the service", async () => {
    const { tool, search } = harness();

    await tool.handler({ query: "anything" });

    expect(search).toHaveBeenCalledWith(expect.objectContaining({ kind: "discover" }), SCOPE);
  });

  it("carries a different caller's tier through unchanged", async () => {
    const search = vi.fn().mockResolvedValue({ results: [] });
    const tool = createSessionSearchTool(
      { agentId: "agent_ic", hierarchyLevel: "ic", sessionId: "sess_other" },
      { sessionSearch: { search } as unknown as SessionSearchService },
    );

    await tool.handler({});

    expect(search).toHaveBeenCalledWith(expect.anything(), {
      callerAgentId: "agent_ic",
      hierarchyLevel: "ic",
      currentSessionId: "sess_other",
    });
  });
});

describe("result + error handling", () => {
  it("returns the service payload verbatim on success", async () => {
    const payload = { results: [{ session_id: "sess_1", snippet: "…migrations…" }], total: 1 };
    const { tool } = harness(() => payload);

    const res = await tool.handler({ query: "migrations" });

    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual(payload);
  });

  it("maps a null result to not_found_or_forbidden", async () => {
    const { tool } = harness(() => null);

    const res = await tool.handler({ session_id: "sess_private" });

    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("not_found_or_forbidden");
    expect(res.content.message).toMatch(/not in your scope/);
  });

  it.each([
    ["forbidden_agent_filter" as const, "agent filter outside your scope"],
    ["missing_query" as const, "query is required"],
    ["missing_args" as const, "need a query or a session_id"],
  ])("surfaces SessionSearchError code %s", async (code, message) => {
    const { tool } = harness(() => {
      throw new SessionSearchError(code, message);
    });

    const res = await tool.handler({ query: "x" });

    expect(res.isError).toBe(true);
    expect(res.content).toEqual({ error: code, message });
  });

  it("recognizes a cross-bundle SessionSearchError by name, not just instanceof", async () => {
    // An integration script consuming src/ while the api consumes dist/
    // produces a structurally identical error from a different module
    // instance; the code must still reach the agent.
    const foreign = Object.assign(new Error("agent filter outside your scope"), {
      name: "SessionSearchError",
      code: "forbidden_agent_filter",
    });
    const { tool } = harness(() => {
      throw foreign;
    });

    const res = await tool.handler({ query: "x" });

    expect(res.content).toEqual({
      error: "forbidden_agent_filter",
      message: "agent filter outside your scope",
    });
  });

  it("maps an unexpected Error to internal_error", async () => {
    const { tool } = harness(() => {
      throw new Error("pool exhausted");
    });

    const res = await tool.handler({ query: "x" });

    expect(res.isError).toBe(true);
    expect(res.content).toEqual({ error: "internal_error", message: "pool exhausted" });
  });

  it("stringifies a non-Error throw", async () => {
    const { tool } = harness(() => {
      throw "bare string";
    });

    const res = await tool.handler({ query: "x" });

    expect(res.content).toEqual({ error: "internal_error", message: "bare string" });
  });
});
