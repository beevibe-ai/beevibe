import { describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";
import {
  invalidBody,
  loadOwned,
  makeErrorHandler,
  makeOpaqueErrorHandler,
  makeServiceErrorHandler,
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


/** Silences the handlers' server-side logging and lets a test assert on it. */
function captureConsoleError() {
  return vi.spyOn(console, "error").mockImplementation(() => {});
}

describe("makeErrorHandler", () => {
  it("logs and 500s with the error's own message", () => {
    const spy = captureConsoleError();
    const res = fakeRes();
    makeErrorHandler("room route")(new Error("pool is closed"), res);
    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ error: "internal_error", message: "pool is closed" });
    expect(spy).toHaveBeenCalledWith("[room route]", expect.any(Error));
    spy.mockRestore();
  });

  it("appends a per-call context to the log tag when given one", () => {
    const spy = captureConsoleError();
    makeErrorHandler("view route")(new Error("x"), fakeRes(), "task detail");
    expect(spy).toHaveBeenCalledWith("[view route: task detail]", expect.any(Error));
    spy.mockRestore();
  });

  it("stringifies a non-Error throw rather than reporting undefined", () => {
    const spy = captureConsoleError();
    const res = fakeRes();
    makeErrorHandler("tag")("just a string", res);
    expect(res.body).toEqual({ error: "internal_error", message: "just a string" });
    spy.mockRestore();
  });
});

describe("makeOpaqueErrorHandler", () => {
  it("defaults the code to `${op}_failed`", () => {
    const spy = captureConsoleError();
    const res = fakeRes();
    makeOpaqueErrorHandler("repo-runs")(new Error("boom"), res, "list");
    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ error: "list_failed" });
    spy.mockRestore();
  });

  it("honours an explicit code for the call sites that diverge", () => {
    // `capabilities/referenced-repos` answers `scan_failed`, not
    // `referenced-repos_failed` — the wire contract, kept verbatim.
    const spy = captureConsoleError();
    const res = fakeRes();
    makeOpaqueErrorHandler("capabilities")(
      new Error("boom"),
      res,
      "referenced-repos",
      "scan_failed",
    );
    expect(res.body).toEqual({ error: "scan_failed" });
    spy.mockRestore();
  });

  it("never reflects the error message back to the client", () => {
    // The whole point of this envelope: detail stays in the logs.
    const spy = captureConsoleError();
    const res = fakeRes();
    makeOpaqueErrorHandler("runtime")(new Error("connection string: secret"), res, "claim");
    expect(res.body).toEqual({ error: "claim_failed" });
    expect(JSON.stringify(res.body)).not.toContain("secret");
    spy.mockRestore();
  });

  it("logs under the combined `[tag/op]` prefix", () => {
    const spy = captureConsoleError();
    makeOpaqueErrorHandler("learned-skills")(new Error("boom"), fakeRes(), "create");
    expect(spy).toHaveBeenCalledWith("[learned-skills/create]", expect.any(Error));
    spy.mockRestore();
  });
});

describe("makeServiceErrorHandler", () => {
  class NotFound extends Error {}
  class BadState extends Error {}

  const handle = makeServiceErrorHandler("task route", [
    [NotFound, 404, "task_not_found"],
    [BadState, 409, "invalid_transition"],
  ]);

  it("maps a known error to its status and code, with the message", () => {
    const res = fakeRes();
    handle(new NotFound("Task not found: t_1"), res);
    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ error: "task_not_found", message: "Task not found: t_1" });
  });

  it("maps each entry in the table independently", () => {
    const res = fakeRes();
    handle(new BadState("done -> in_progress"), res);
    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ error: "invalid_transition", message: "done -> in_progress" });
  });

  it("falls through to the shared 500 for an unmapped error", () => {
    const spy = captureConsoleError();
    const res = fakeRes();
    handle(new Error("pool is closed"), res);
    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ error: "internal_error", message: "pool is closed" });
    spy.mockRestore();
  });

  it("forwards the per-call context to the fallback's log tag", () => {
    const spy = captureConsoleError();
    handle(new Error("x"), fakeRes(), "agent core_memory update");
    expect(spy).toHaveBeenCalledWith("[task route: agent core_memory update]", expect.any(Error));
    spy.mockRestore();
  });

  it("matches first-wins, so a more specific class listed first still wins", () => {
    class Specific extends NotFound {}
    const ordered = makeServiceErrorHandler("tag", [
      [Specific, 400, "specific"],
      [NotFound, 404, "general"],
    ]);
    const res = fakeRes();
    ordered(new Specific("x"), res);
    expect(res.body).toMatchObject({ error: "specific" });
  });

  it("does not treat a plain Error as a mapped subclass", () => {
    const spy = captureConsoleError();
    const res = fakeRes();
    handle("not even an Error", res);
    expect(res.statusCode).toBe(500);
    spy.mockRestore();
  });
});
