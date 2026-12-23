/**
 * session_search MCP tool — handler-level tests with a fake service.
 *
 * Nearly all of this module's own logic is `inferRequest`: the tool
 * takes one flat bag of optional args and has to decide which of four
 * request shapes the agent meant. The precedence rules (scroll beats
 * read beats discover beats browse) are not expressible in the JSON
 * schema, so they're only enforced here — hence the shape matrix below.
 *
 * The rest is error translation: a `null` result means "not found or
 * out of scope", a SessionSearchError carries a code the agent reads,
 * and anything else degrades to internal_error.
 */
import { describe, expect, it, vi } from "vitest";
import type { SessionSearchRequest } from "@beevibe/core";
import {
  SessionSearchError,
  type SessionSearchService,
} from "@beevibe/core/services/session-search";
import { createSessionSearchTool, type SessionSearchToolContext } from "./session-search.js";

const CTX: SessionSearchToolContext = {
  agentId: "agent_a",
  hierarchyLevel: "team",
  sessionId: "sess_current",
};

function fakeService(result: unknown = { kind: "browse", sessions: [] }): SessionSearchService {
  return { search: vi.fn().mockResolvedValue(result) } as unknown as SessionSearchService;
}

function tool(sessionSearch: SessionSearchService, ctx: SessionSearchToolContext = CTX) {
  return createSessionSearchTool(ctx, { sessionSearch });
}

/** Runs the handler and returns the request the service was handed. */
async function requestFor(
  input: Record<string, unknown>,
): Promise<SessionSearchRequest> {
  const sessionSearch = fakeService();
  await tool(sessionSearch).handler(input);
  return vi.mocked(sessionSearch.search).mock.calls[0]?.[0] as SessionSearchRequest;
}

describe("session_search tool shape", () => {
  it("is named session_search and leaves every arg optional", () => {
    const t = tool(fakeService());
    expect(t.name).toBe("session_search");
    expect((t.schema as { required?: string[] }).required).toBeUndefined();
  });

  it("advertises the session_type and status enums from the domain constants", () => {
    const schema = tool(fakeService()).schema as {
      properties: {
        filters: {
          properties: {
            session_type: { enum: string[] };
            status: { enum: string[] };
          };
        };
      };
    };
    expect(schema.properties.filters.properties.session_type.enum).toEqual(
      expect.arrayContaining(["task", "chat", "run_repo"]),
    );
    expect(schema.properties.filters.properties.status.enum).toEqual(
      expect.arrayContaining(["succeeded", "failed"]),
    );
  });
});

describe("session_search shape inference", () => {
  it("browses when given nothing", async () => {
    expect(await requestFor({})).toEqual({
      kind: "browse",
      limit: undefined,
      filters: undefined,
    });
  });

  it("discovers when given a query", async () => {
    expect(await requestFor({ query: "  auth refactor  ", limit: 7, sort: "newest" })).toEqual({
      kind: "discover",
      query: "auth refactor",
      limit: 7,
      sort: "newest",
      filters: undefined,
    });
  });

  it("reads when given a bare session_id", async () => {
    expect(await requestFor({ session_id: "  sess_x  " })).toEqual({
      kind: "read",
      session_id: "sess_x",
    });
  });

  it("scrolls when given session_id + around_message_id", async () => {
    expect(
      await requestFor({
        session_id: " sess_x ",
        around_message_id: " evt_7 ",
        window: 10,
      }),
    ).toEqual({
      kind: "scroll",
      session_id: "sess_x",
      around_message_id: "evt_7",
      window: 10,
    });
  });

  it("prefers scroll over read and discover when all three are satisfiable", async () => {
    const req = await requestFor({
      query: "ignored",
      session_id: "sess_x",
      around_message_id: "evt_7",
    });
    expect(req.kind).toBe("scroll");
  });

  it("prefers read over discover when a session_id and a query are both present", async () => {
    const req = await requestFor({ query: "ignored", session_id: "sess_x" });
    expect(req).toEqual({ kind: "read", session_id: "sess_x" });
  });

  it("falls back to browse when every string arg is blank or wrongly typed", async () => {
    for (const input of [
      { query: "   ", session_id: "   ", around_message_id: "  " },
      { query: 42, session_id: null, around_message_id: [] },
    ]) {
      expect((await requestFor(input)).kind).toBe("browse");
    }
  });

  it("browses when only around_message_id is given — an anchor needs its session", async () => {
    expect((await requestFor({ around_message_id: "evt_7" })).kind).toBe("browse");
  });

  it("drops a non-numeric limit, window and an unrecognized sort", async () => {
    const scroll = await requestFor({
      session_id: "sess_x",
      around_message_id: "evt_7",
      window: "ten",
    });
    expect(scroll).toMatchObject({ window: undefined });

    const discover = await requestFor({ query: "x", limit: "three", sort: "sideways" });
    expect(discover).toMatchObject({ limit: undefined, sort: undefined });

    const browse = await requestFor({ limit: null });
    expect(browse).toMatchObject({ limit: undefined });
  });

  it("passes filters through on the discover and browse shapes", async () => {
    const filters = { status: "failed", session_type: "task" };
    expect(await requestFor({ query: "x", filters })).toMatchObject({ filters });
    expect(await requestFor({ filters })).toMatchObject({ filters });
  });

  it("drops a non-object filters bag", async () => {
    for (const filters of ["status=failed", 42, null, true]) {
      expect(await requestFor({ query: "x", filters })).toMatchObject({
        filters: undefined,
      });
    }
  });

  it("forwards the caller's tier context on every call", async () => {
    const sessionSearch = fakeService();
    await tool(sessionSearch).handler({ query: "x" });
    expect(sessionSearch.search).toHaveBeenCalledWith(expect.anything(), {
      callerAgentId: "agent_a",
      hierarchyLevel: "team",
      currentSessionId: "sess_current",
    });
  });
});

describe("session_search results and errors", () => {
  it("returns the service result as the tool content", async () => {
    const result = { kind: "discover", hits: [{ session: { id: "sess_1" } }] };
    const res = await tool(fakeService(result)).handler({ query: "x" });
    expect(res.isError).toBeUndefined();
    expect(res.content).toEqual(result);
  });

  it("maps a null result to not_found_or_forbidden", async () => {
    const res = await tool(fakeService(null)).handler({ session_id: "sess_nope" });
    expect(res.isError).toBe(true);
    expect(res.content.error).toBe("not_found_or_forbidden");
    expect(res.content.message).toContain("scope");
  });

  it("surfaces a SessionSearchError's code verbatim", async () => {
    for (const code of ["forbidden_agent_filter", "missing_query", "missing_args"] as const) {
      const sessionSearch = {
        search: vi.fn().mockRejectedValue(new SessionSearchError(code, `nope: ${code}`)),
      } as unknown as SessionSearchService;
      const res = await tool(sessionSearch).handler({ query: "x" });
      expect(res.isError).toBe(true);
      expect(res.content).toEqual({ error: code, message: `nope: ${code}` });
    }
  });

  it("recognizes a structurally-identical error from another bundle by name", async () => {
    // A cross-bundle import (src/ vs dist/) fails `instanceof`, so the
    // handler also matches on `name` — without that, a real coded error
    // would degrade to internal_error.
    const impostor = Object.assign(new Error("out of scope"), {
      name: "SessionSearchError",
      code: "forbidden_agent_filter",
    });
    const sessionSearch = {
      search: vi.fn().mockRejectedValue(impostor),
    } as unknown as SessionSearchService;

    const res = await tool(sessionSearch).handler({ query: "x" });
    expect(res.content).toEqual({
      error: "forbidden_agent_filter",
      message: "out of scope",
    });
  });

  it("degrades an unrelated throw to internal_error", async () => {
    const sessionSearch = {
      search: vi.fn().mockRejectedValue(new Error("pg down")),
    } as unknown as SessionSearchService;
    const res = await tool(sessionSearch).handler({ query: "x" });
    expect(res.isError).toBe(true);
    expect(res.content).toEqual({ error: "internal_error", message: "pg down" });
  });

  it("stringifies a non-Error throw", async () => {
    const sessionSearch = {
      search: vi.fn().mockRejectedValue("just a string"),
    } as unknown as SessionSearchService;
    const res = await tool(sessionSearch).handler({});
    expect(res.content).toEqual({ error: "internal_error", message: "just a string" });
  });
});
