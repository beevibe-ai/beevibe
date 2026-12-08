/**
 * Shared fixtures for the route-level unit tests. Replaces five
 * near-identical local `stubAuth` helpers across `routes/*.test.ts`
 * (room, view, repo-runs, learned-skills, me), three of which were
 * byte-for-byte copies and two of which differed only in the agent/person
 * id they closed over.
 *
 * Mirrors the `views/test-helpers.ts` pattern: the mock surface for a
 * cross-cutting contract lives in one file, so a change to
 * `ResolvedCaller` only has to be made once.
 */

import { vi } from "vitest";
import type { RequestHandler } from "express";
import type { AgentRepository, HierarchyLevel, PersonRepository } from "@beevibe/core";

/** The caller kinds the route tests exercise. `"none"` leaves `req.caller` unset. */
export type StubCallerSource = "human" | "agent" | "none";

export interface StubAuthIds {
  /** Agent id put on the caller. */
  agentId?: string;
  /** Person id put on a `"human"` caller (ignored for the other sources). */
  personId?: string;
  /** Hierarchy level for a `"human"` caller. Defaults to `"team"`. */
  humanLevel?: HierarchyLevel;
  /** Hierarchy level for an `"agent"` caller. Defaults to `"ic"`. */
  agentLevel?: HierarchyLevel;
}

/**
 * Stand-in for `createAuthMiddleware` that attaches a fixed `req.caller`
 * instead of resolving a bearer token.
 *
 * The id defaults match what the majority of the route tests used when
 * each kept its own copy; the two suites that assert on a specific agent
 * ("agent_alicesteam") pass `agentId` explicitly.
 *
 * A `"human"` caller defaults to `hierarchyLevel: "team"` and an
 * `"agent"` caller to `"ic"` — the combination the route authorization
 * checks are written against.
 */
export function stubAuth(
  source: StubCallerSource = "human",
  ids: StubAuthIds = {},
): RequestHandler {
  const {
    agentId = "agent_a",
    personId = "person_1",
    humanLevel = "team",
    agentLevel = "ic",
  } = ids;
  return (req, _res, next) => {
    if (source === "human") {
      req.caller = {
        source: "human",
        agentId,
        hierarchyLevel: humanLevel,
        personId,
      };
    } else if (source === "agent") {
      req.caller = { source: "agent", agentId, hierarchyLevel: agentLevel };
    }
    next();
  };
}

/**
 * Full-surface `vi.fn()` repository fakes.
 *
 * Each enumerates every method on its port, so adding a method to
 * `PersonRepository` / `AgentRepository` only has to be reflected here
 * rather than in each suite that stubs one. `signup`, `signin` and `me`
 * each carried a byte-identical copy of these before.
 *
 * `@beevibe/core/auth/test-fakes` holds the same two fakes for core's own
 * auth unit tests, but core's tsconfig deliberately excludes
 * `**\/test-fakes.ts` from its build, so that module never reaches `dist`
 * and cannot be imported across the package boundary. Collapsing the two
 * remaining copies into one means deciding to ship a vitest-importing
 * module in core's `dist` — a call for a separate change, not this one.
 *
 * For a fake with pre-stubbed return values, spread one of these and
 * override just the methods under test.
 */

export function makePersonRepoFake(): PersonRepository {
  return {
    findById: vi.fn(),
    findByEmail: vi.fn(),
    findByApiKey: vi.fn(),
    findManyByIds: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  };
}

export function makeAgentRepoFake(): AgentRepository {
  return {
    findById: vi.fn(),
    findByApiKey: vi.fn(),
    findTopLevelForOwner: vi.fn(),
    findSubordinates: vi.fn(),
    findPeers: vi.fn(),
    findParent: vi.fn(),
    findByLevel: vi.fn(),
    findDescendantIds: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  };
}
