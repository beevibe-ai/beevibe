/**
 * Shared auth stand-ins for the route-level unit tests.
 *
 * Every router under `routes/` mounts `deps.authMiddleware` and then
 * gates on the `req.caller` shape that `requireHuman` checks, so every
 * one of their test files needed a fake middleware that sets a caller.
 * Seven files had grown one: five byte-identical copies of `stubAuth`
 * (bar the ids they hardcode) in `room`, `view`, `repo-runs`,
 * `learned-skills` and `me`, plus a looser `callerAs` in `capabilities`
 * and `find-repo`. `ResolvedCaller` gaining a field meant touching all
 * seven.
 *
 * These are test-only and deliberately NOT the real
 * `createAuthMiddleware`, which resolves a `bv_` token against Postgres.
 * The point of a route unit test is the handler, not the lookup.
 */

import type { NextFunction, Request, RequestHandler, Response } from "express";

/** Which caller shape the stub middleware attaches, or none at all. */
export type StubCallerSource = "human" | "agent" | "none";

export interface StubAuthIds {
  /** `personId` on a human caller. Absent on an agent caller by design. */
  personId: string;
  /** `agentId` on both shapes. */
  agentId: string;
}

/**
 * Build a fake auth middleware that attaches a caller of the requested
 * `source`, or leaves `req.caller` unset for `"none"` so the handler
 * takes its unauthenticated branch.
 *
 * The tiers are the ones the route tests actually distinguish: a human
 * is `team`-level with a `personId`, an agent is `ic`-level without
 * one — which is what makes `requireHuman` reject it.
 */
export function makeStubAuth(ids: StubAuthIds) {
  return (source: StubCallerSource = "human"): RequestHandler =>
    (req: Request, _res: Response, next: NextFunction) => {
      if (source === "human") {
        req.caller = {
          source: "human",
          agentId: ids.agentId,
          hierarchyLevel: "team",
          personId: ids.personId,
        };
      } else if (source === "agent") {
        req.caller = { source: "agent", agentId: ids.agentId, hierarchyLevel: "ic" };
      }
      next();
    };
}

/**
 * Attach a caller verbatim, including a deliberately malformed one.
 *
 * `makeStubAuth` only produces the two well-formed shapes. The
 * `capabilities` and `find-repo` tests also assert on what a handler
 * does with a caller that is missing fields or is `null`, so they need
 * to pass the object straight through, untyped.
 */
export function callerAs(caller: unknown): RequestHandler {
  return (req, _res, next) => {
    if (caller !== null) (req as { caller?: unknown }).caller = caller;
    next();
  };
}
