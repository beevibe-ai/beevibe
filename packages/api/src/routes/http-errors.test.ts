import { describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";
import {
  errorMessage,
  invalidBody,
  loadOwned,
  makeDomainErrorHandler,
  makeFailureHandler,
  requireNullableString,
  requireParam,
} from "./http-errors.js";

function fakeRes(): Response & { statusCode?: number; body?: unknown } {
  const res = {
    statusCode: undefined as number | undefined,
    body: undefined as unknown,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.body = payload;
      return res;
    },
  };
  return res as unknown as Response & { statusCode?: number; body?: unknown };
}

function fakeReq(params: Record<string, unknown>): Request {
  return { params } as unknown as Request;
}

function fakeBodyReq(body: unknown): Request {
  return { body } as unknown as Request;
}

describe("requireParam", () => {
  it("returns the param and answers nothing when present", () => {
    const res = fakeRes();
    expect(requireParam(fakeReq({ id: "agent_123" }), res, "id", "missing_agent_id")).toBe(
      "agent_123",
    );
    expect(res.statusCode).toBeUndefined();
  });

  it("400s with the caller's own error code, not a generic one", () => {
    // The codes are already in the wire contract and clients may branch
    // on them, so the helper factors out the shape but never the code.
    const res = fakeRes();
    expect(requireParam(fakeReq({}), res, "id", "missing_task_id")).toBeUndefined();
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ error: "missing_task_id" });
  });

  it("treats an empty segment as missing", () => {
    const res = fakeRes();
    expect(requireParam(fakeReq({ id: "" }), res, "id", "missing_id")).toBeUndefined();
    expect(res.statusCode).toBe(400);
  });

  it("rejects an array-valued param rather than handing back an array", () => {
    // Express 5 types params as `string | string[]`; a repeated segment
    // must not reach a handler that expects a string.
    const res = fakeRes();
    expect(requireParam(fakeReq({ id: ["a", "b"] }), res, "id", "missing_id")).toBeUndefined();
    expect(res.statusCode).toBe(400);
  });
});

describe("loadOwned", () => {
  const agent = { id: "agent_1", owner_id: "person_1" };

  it("returns the entity when the caller owns it", async () => {
    const res = fakeRes();
    const got = await loadOwned(
      res,
      "person_1",
      () => Promise.resolve(agent),
      (a) => a.owner_id,
      "agent_not_found",
    );
    expect(got).toBe(agent);
    expect(res.statusCode).toBeUndefined();
  });

  it("404s with the caller's code when the row is missing", async () => {
    const res = fakeRes();
    const got = await loadOwned(
      res,
      "person_1",
      () => Promise.resolve(undefined),
      (a: typeof agent) => a.owner_id,
      "agent_not_found",
    );
    expect(got).toBeUndefined();
    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ error: "agent_not_found" });
  });

  it("403s when the row belongs to somebody else", async () => {
    // The half that's easy to forget when this is written out by hand —
    // forgetting it is a cross-tenant read.
    const res = fakeRes();
    const got = await loadOwned(
      res,
      "person_OTHER",
      () => Promise.resolve(agent),
      (a) => a.owner_id,
      "agent_not_found",
    );
    expect(got).toBeUndefined();
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: "not_owner" });
  });

  it("can answer non-owners with the not-found shape instead", async () => {
    // What `runtimes` does: don't confirm that a daemon id exists.
    const res = fakeRes();
    const got = await loadOwned(
      res,
      "person_OTHER",
      () => Promise.resolve({ id: "rt_1", owner_person_id: "person_1" }),
      (d) => d.owner_person_id,
      "daemon_not_found",
      { status: 404, error: "daemon_not_found" },
    );
    expect(got).toBeUndefined();
    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ error: "daemon_not_found" });
  });

  it("treats a null owner column as not-owned", async () => {
    const res = fakeRes();
    const got = await loadOwned(
      res,
      "person_1",
      () => Promise.resolve({ id: "x", owner_id: null }),
      (e) => e.owner_id,
      "not_found",
    );
    expect(got).toBeUndefined();
    expect(res.statusCode).toBe(403);
  });

  it("does not call the loader more than once", async () => {
    const load = vi.fn().mockResolvedValue(agent);
    await loadOwned(fakeRes(), "person_1", load, (a: typeof agent) => a.owner_id, "nf");
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe("invalidBody", () => {
  it("400s with the invalid_body envelope and the caller's message", () => {
    const res = fakeRes();
    invalidBody(res, "expected { content: string }");
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({
      error: "invalid_body",
      message: "expected { content: string }",
    });
  });

  // The wording is the only part a client sees and it is not uniform
  // across routers, so the helper factors out the envelope, not the prose.
  it("passes the message through verbatim", () => {
    const res = fakeRes();
    invalidBody(res, "name, goal_pattern, repo_run_id required");
    expect(res.body).toMatchObject({
      message: "name, goal_pattern, repo_run_id required",
    });
  });
});

describe("requireNullableString", () => {
  it("returns a non-empty string and answers nothing", () => {
    const res = fakeRes();
    expect(requireNullableString(fakeBodyReq({ model: "opus" }), res, "model")).toBe("opus");
    expect(res.statusCode).toBeUndefined();
  });

  // null is a VALID value here — it clears the column — so it must come
  // back as null rather than being lumped in with the reject case.
  it("returns null for an explicit null without responding", () => {
    const res = fakeRes();
    expect(requireNullableString(fakeBodyReq({ model: null }), res, "model")).toBeNull();
    expect(res.statusCode).toBeUndefined();
  });

  it("400s when the field is absent", () => {
    const res = fakeRes();
    expect(requireNullableString(fakeBodyReq({}), res, "model")).toBeUndefined();
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({
      error: "invalid_body",
      message: "expected { model: string | null }",
    });
  });

  it("400s on an empty string rather than binding it", () => {
    const res = fakeRes();
    expect(requireNullableString(fakeBodyReq({ runtime_id: "" }), res, "runtime_id")).toBeUndefined();
    expect(res.statusCode).toBe(400);
  });

  it("400s on a non-string, non-null type", () => {
    const res = fakeRes();
    expect(requireNullableString(fakeBodyReq({ model: 7 }), res, "model")).toBeUndefined();
    expect(res.statusCode).toBe(400);
  });

  it("400s when there is no body at all", () => {
    const res = fakeRes();
    expect(requireNullableString(fakeBodyReq(undefined), res, "model")).toBeUndefined();
    expect(res.statusCode).toBe(400);
  });

  it("names the field it was asked for in the message", () => {
    const res = fakeRes();
    requireNullableString(fakeBodyReq({}), res, "runtime_id");
    expect(res.body).toMatchObject({
      message: "expected { runtime_id: string | null }",
    });
  });
});

describe("errorMessage", () => {
  it("uses an Error's own message", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom");
  });

  it("stringifies anything that isn't an Error", () => {
    expect(errorMessage("plain string")).toBe("plain string");
    expect(errorMessage(42)).toBe("42");
    expect(errorMessage(null)).toBe("null");
  });

  it("keeps a subclass's message", () => {
    class Sub extends Error {}
    expect(errorMessage(new Sub("sub"))).toBe("sub");
  });
});

describe("makeDomainErrorHandler", () => {
  class NotFound extends Error {}
  class Conflict extends Error {}
  class Narrower extends NotFound {}

  const handle = makeDomainErrorHandler("test route", [
    { type: NotFound, status: 404, error: "not_found" },
    { type: Conflict, status: 409, error: "conflict" },
  ]);

  it("maps a listed error to its status + code, reflecting its message", () => {
    const res = fakeRes();
    handle(new NotFound("task 7 is gone"), res);
    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ error: "not_found", message: "task 7 is gone" });
  });

  it("picks the matching row, not just the first", () => {
    const res = fakeRes();
    handle(new Conflict("already done"), res);
    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ error: "conflict", message: "already done" });
  });

  it("matches a subclass of a listed error", () => {
    const res = fakeRes();
    handle(new Narrower("still missing"), res);
    expect(res.statusCode).toBe(404);
  });

  it("falls through to the tagged 500 for an unlisted error", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = fakeRes();
    handle(new Error("unexpected"), res);
    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ error: "internal_error", message: "unexpected" });
    expect(spy).toHaveBeenCalledWith("[test route]", expect.any(Error));
    spy.mockRestore();
  });

  it("passes the per-call context through to the fallback's log tag", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    handle(new Error("x"), fakeRes(), "detail");
    expect(spy).toHaveBeenCalledWith("[test route: detail]", expect.any(Error));
    spy.mockRestore();
  });

  it("stringifies a non-Error throw on the fallback path", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = fakeRes();
    handle("just a string", res);
    expect(res.body).toEqual({ error: "internal_error", message: "just a string" });
    spy.mockRestore();
  });

  it("sends the 500 when no rows are configured at all", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = fakeRes();
    makeDomainErrorHandler("bare", [])(new NotFound("nope"), res);
    expect(res.statusCode).toBe(500);
    spy.mockRestore();
  });
});

describe("makeFailureHandler", () => {
  it("derives the error code from the operation name", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = fakeRes();
    makeFailureHandler("repo-runs")(res, "list", new Error("db down"));
    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ error: "list_failed" });
    expect(spy).toHaveBeenCalledWith("[repo-runs/list]", expect.any(Error));
    spy.mockRestore();
  });

  it("does not leak the throw's message by default", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = fakeRes();
    makeFailureHandler("repo-runs")(res, "get", new Error("secret detail"));
    expect(res.body).not.toHaveProperty("message");
    spy.mockRestore();
  });

  it("honours an errorCode override", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = fakeRes();
    makeFailureHandler("capabilities")(res, "referenced-repos", new Error("x"), {
      errorCode: "scan_failed",
    });
    expect(res.body).toEqual({ error: "scan_failed" });
    // The log tag still names the operation, not the overridden code.
    expect(spy).toHaveBeenCalledWith("[capabilities/referenced-repos]", expect.any(Error));
    spy.mockRestore();
  });

  it("includes the message when asked", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = fakeRes();
    makeFailureHandler("learned-skills")(res, "publish", new Error("gh pr create failed"), {
      includeMessage: true,
    });
    expect(res.body).toEqual({
      error: "publish_failed",
      message: "gh pr create failed",
    });
    spy.mockRestore();
  });

  it("stringifies a non-Error throw when including the message", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = fakeRes();
    makeFailureHandler("learned-skills")(res, "publish", "exit 1", { includeMessage: true });
    expect(res.body).toEqual({ error: "publish_failed", message: "exit 1" });
    spy.mockRestore();
  });
});
