/**
 * Tests for the `session_search` MCP tool adapter.
 *
 * SessionSearchService does the scope resolution and the FTS query (and
 * has its own DB-backed suite). This file covers the adapter: the shape
 * inference that turns one untyped argument bag into the four request
 * kinds, and the error mapping on the way back out.
 *
 * `inferRequest` isn't exported, so it's driven through the handler and
 * asserted on what the service receives.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { SessionSearchError } from "@beevibe/core/services/session-search";
import { createSessionSearchTool } from "./session-search.js";
import type { AgentTool } from "./types.js";

const CTX = {
  agentId: "agt_caller",
  hierarchyLevel: "team" as const,
  sessionId: "sess_current",
};

interface Harness {
  tool: AgentTool;
  search: ReturnType<typeof vi.fn>;
}

function harness(): Harness {
  const search = vi.fn().mockResolvedValue({ results: [] });
  const tool = createSessionSearchTool(CTX, {
    sessionSearch: { search } as never,
  });
  return { tool, search };
}

/** Run the handler and return the request the service was handed. */
async function requestFor(input: Record<string, unknown>) {
  const { tool, search } = harness();
  await tool.handler(input);
  return search.mock.calls[0]![0];
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("session_search tool shape", () => {
  it("is named session_search and carries the agent-facing description", () => {
    const { tool } = harness();
    expect(tool.name).toBe("session_search");
    expect(typeof tool.description).toBe("string");
    expect(tool.description.length).toBeGreaterThan(0);
  });

  it("forwards the caller's scope on every call", async () => {
    const { tool, search } = harness();
    await tool.handler({ query: "deploy" });
    expect(search.mock.calls[0]![1]).toEqual({
      callerAgentId: CTX.agentId,
      hierarchyLevel: CTX.hierarchyLevel,
      currentSessionId: CTX.sessionId,
    });
  });

  it("passes the service result straight through on success", async () => {
    const { tool, search } = harness();
    const payload = { results: [{ session_id: "sess_a", snippet: "…" }], total: 1 };
    search.mockResolvedValue(payload);

    const res = await tool.handler({ query: "deploy" });
    expect(res.isError).toBeFalsy();
    expect(res.content).toEqual(payload);
  });
});

describe("request shape inference", () => {
  it("infers browse from an empty bag", async () => {
    expect(await requestFor({})).toEqual({
      kind: "browse",
      limit: undefined,
      filters: undefined,
    });
  });

  it("infers discover from a query", async () => {
    expect(await requestFor({ query: "flaky migration" })).toEqual({
      kind: "discover",
      query: "flaky migration",
      limit: undefined,
      sort: undefined,
      filters: undefined,
    });
  });

  it("infers read from a bare session_id", async () => {
    expect(await requestFor({ session_id: "sess_a" })).toEqual({
      kind: "read",
      session_id: "sess_a",
    });
  });

  it("infers scroll when session_id and around_message_id are both set", async () => {
    expect(
      await requestFor({ session_id: "sess_a", around_message_id: "msg_7", window: 5 }),
    ).toEqual({
      kind: "scroll",
      session_id: "sess_a",
      around_message_id: "msg_7",
      window: 5,
    });
  });

  it("lets session_id win over query — reading beats searching", async () => {
    expect(await requestFor({ session_id: "sess_a", query: "ignored" })).toEqual({
      kind: "read",
      session_id: "sess_a",
    });
  });

  it("lets scroll win over query when all three are set", async () => {
    const req = await requestFor({
      session_id: "sess_a",
      around_message_id: "msg_7",
      query: "ignored",
    });
    expect(req.kind).toBe("scroll");
  });

  it("falls back to browse when an anchor arrives without a session_id", async () => {
    // An anchor alone can't be resolved — there's no conversation to
    // scroll inside of.
    expect((await requestFor({ around_message_id: "msg_7" })).kind).toBe("browse");
  });

  it("trims the string arguments", async () => {
    expect(
      await requestFor({ session_id: "  sess_a  ", around_message_id: "  msg_7  " }),
    ).toMatchObject({ session_id: "sess_a", around_message_id: "msg_7" });
    expect(await requestFor({ query: "  deploy  " })).toMatchObject({ query: "deploy" });
  });

  it.each([
    ["empty", ""],
    ["whitespace only", "   "],
    ["a non-string", 42],
    ["null", null],
  ])("treats a %s session_id as absent", async (_label, session_id) => {
    expect((await requestFor({ session_id })).kind).toBe("browse");
  });

  it.each([
    ["empty", ""],
    ["whitespace only", "  \n "],
    ["a non-string", 42],
  ])("treats a %s query as absent", async (_label, query) => {
    expect((await requestFor({ query })).kind).toBe("browse");
  });

  it("treats a blank anchor as absent and degrades scroll to read", async () => {
    expect(await requestFor({ session_id: "sess_a", around_message_id: "   " })).toEqual({
      kind: "read",
      session_id: "sess_a",
    });
  });
});

describe("optional argument coercion", () => {
  it("forwards a numeric limit on discover and browse", async () => {
    expect(await requestFor({ query: "x", limit: 10 })).toMatchObject({ limit: 10 });
    expect(await requestFor({ limit: 10 })).toMatchObject({ limit: 10 });
  });

  it.each([
    ["a numeric string", "10"],
    ["null", null],
    ["an object", {}],
  ])("drops a limit that is %s so the service default applies", async (_label, limit) => {
    expect(await requestFor({ query: "x", limit })).toMatchObject({ limit: undefined });
  });

  it("forwards a numeric window on scroll", async () => {
    expect(
      await requestFor({ session_id: "sess_a", around_message_id: "msg_7", window: 3 }),
    ).toMatchObject({ window: 3 });
  });

  it("drops a non-numeric window", async () => {
    expect(
      await requestFor({ session_id: "sess_a", around_message_id: "msg_7", window: "3" }),
    ).toMatchObject({ window: undefined });
  });

  it.each([["newest"], ["oldest"]])("accepts sort=%s", async (sort) => {
    expect(await requestFor({ query: "x", sort })).toMatchObject({ sort });
  });

  it.each([
    ["an unknown value", "relevance"],
    ["a non-string", 1],
  ])("drops a sort that is %s", async (_label, sort) => {
    expect(await requestFor({ query: "x", sort })).toMatchObject({ sort: undefined });
  });

  it("forwards a filters object on discover and browse", async () => {
    const filters = { type: "chat", status: "succeeded" };
    expect(await requestFor({ query: "x", filters })).toMatchObject({ filters });
    expect(await requestFor({ filters })).toMatchObject({ filters });
  });

  it.each([
    ["null", null],
    ["a string", "type:chat"],
    ["a number", 1],
  ])("drops filters that are %s", async (_label, filters) => {
    expect(await requestFor({ query: "x", filters })).toMatchObject({
      filters: undefined,
    });
  });

  it("does not forward limit, sort or filters on the read shape", async () => {
    // `read` takes only the session id — extras are inert, not errors.
    expect(
      await requestFor({
        session_id: "sess_a",
        limit: 10,
        sort: "newest",
        filters: { type: "chat" },
      }),
    ).toEqual({ kind: "read", session_id: "sess_a" });
  });
});

describe("error mapping", () => {
  it("maps a null service result to not_found_or_forbidden", async () => {
    const { tool, search } = harness();
    search.mockResolvedValue(null);

    const res = await tool.handler({ session_id: "sess_someone_elses" });
    expect(res.isError).toBe(true);
    expect(res.content).toMatchObject({ error: "not_found_or_forbidden" });
    expect((res.content as { message: string }).message).toContain("scope");
  });

  it.each([
    ["forbidden_agent_filter"],
    ["missing_query"],
    ["missing_args"],
  ] as const)("surfaces the %s code off a SessionSearchError", async (code) => {
    const { tool, search } = harness();
    search.mockRejectedValue(new SessionSearchError(code, `nope: ${code}`));

    const res = await tool.handler({ query: "x" });
    expect(res.isError).toBe(true);
    expect(res.content).toEqual({ error: code, message: `nope: ${code}` });
  });

  it("recognizes a cross-bundle SessionSearchError by name", async () => {
    // src/ and dist/ copies of the class aren't `instanceof`-compatible,
    // so the handler also matches on `err.name`.
    const { tool, search } = harness();
    const impostor = Object.assign(new Error("duplicate class identity"), {
      name: "SessionSearchError",
      code: "missing_query",
    });
    search.mockRejectedValue(impostor);

    const res = await tool.handler({ query: "x" });
    expect(res.content).toEqual({
      error: "missing_query",
      message: "duplicate class identity",
    });
  });

  it("maps an unexpected Error to internal_error", async () => {
    const { tool, search } = harness();
    search.mockRejectedValue(new Error("connection terminated"));

    const res = await tool.handler({ query: "x" });
    expect(res.isError).toBe(true);
    expect(res.content).toEqual({
      error: "internal_error",
      message: "connection terminated",
    });
  });

  it("stringifies a non-Error throw", async () => {
    const { tool, search } = harness();
    search.mockRejectedValue({ pgCode: "57014" });

    const res = await tool.handler({ query: "x" });
    expect(res.content).toMatchObject({ error: "internal_error" });
    expect(typeof (res.content as { message: unknown }).message).toBe("string");
  });
});
