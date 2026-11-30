/**
 * Fixture builders for the domain entities, shared across every
 * package's tests.
 *
 * Thirty-four of these had been written by hand — fourteen `Agent`
 * builders, eleven `Session`, five `Task`, four `Person` — spread over
 * api, core and scheduler under two interchangeable names (`makeX` in
 * core and scheduler, `fakeX` in the api routes). They were the same
 * function every time: spread a `Partial<T>` over a full set of
 * required fields.
 *
 * The cost was not the duplicated lines, it was that the *required
 * field set* lived in thirty-four places. Adding a non-optional column
 * to `Agent` meant finding and editing fourteen test files before
 * anything compiled again, which is why the local copies had already
 * drifted into disagreeing about defaults — `hierarchy_level` was
 * sometimes `"ic"` and sometimes `"team"`, `created_at` sometimes a
 * fixed date and sometimes `new Date()`.
 *
 * Defaults here are deliberately neutral and deterministic:
 *
 *   - ids are the `<prefix>_1` shape the id helpers produce, so a test
 *     that doesn't care about an id doesn't have to invent one
 *   - timestamps are a fixed instant, not `new Date()`, so a test that
 *     asserts on a date gets the same value on every run. A test that
 *     needs a *relative* age (the orphan reaper, dispatch staleness)
 *     passes its own, as it already did
 *   - the shape is the dullest valid one: an `ic` agent on the default
 *     runtime, a `pending` task, a `task`-typed session
 *
 * Call sites override whatever they assert on. Where a file's own
 * defaults were load-bearing for its assertions it keeps them, as a
 * one-line wrapper over the builder rather than a second copy of the
 * field list.
 *
 * Importable as `@beevibe/core/test-fixtures`. Kept separate from
 * `@beevibe/core/test-helpers`, which reaches for `pg` and `dotenv` at
 * module load for the integration-test pool; everything here is a plain
 * object literal, so a pure unit test can pull it in without dragging a
 * database driver into the module graph.
 */

import type { Agent } from "./domain/agent.js";
import type { Daemon } from "./domain/daemon.js";
import type { Person } from "./domain/person.js";
import type { Session } from "./domain/session.js";
import type { Task } from "./domain/task.js";

/**
 * The instant every builder stamps on `created_at` / `updated_at`.
 *
 * A fixed point rather than `new Date()`: several of the local copies
 * used `new Date()` and then had to avoid asserting on timestamps at
 * all. Exported so a test can compute an offset from it ("one hour
 * older than the session") instead of hardcoding a second literal.
 */
export const FIXTURE_NOW = new Date("2026-01-01T00:00:00.000Z");

export function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "agent_1",
    name: "Test Agent",
    owner_id: "person_1",
    hierarchy_level: "ic",
    runtime_config: { type: "claude" },
    created_at: FIXTURE_NOW,
    updated_at: FIXTURE_NOW,
    ...overrides,
  };
}

export function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: "sess_1",
    agent_id: "agent_1",
    type: "task",
    status: "pending",
    intent: "do a thing",
    created_at: FIXTURE_NOW,
    ...overrides,
  };
}

export function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "task_1",
    title: "Do a thing",
    status: "pending",
    priority: "medium",
    creator_id: "person_1",
    creator_type: "person",
    created_at: FIXTURE_NOW,
    updated_at: FIXTURE_NOW,
    ...overrides,
  };
}

export function makePerson(overrides: Partial<Person> = {}): Person {
  return {
    id: "person_1",
    name: "Alice",
    // Required on the domain type, and TRUE is the column default. Most
    // of the local copies simply omitted it and relied on core's tests
    // not being typechecked (`tsconfig.json` excludes `**/*.test.ts`).
    capability_network_enabled: true,
    created_at: FIXTURE_NOW,
    updated_at: FIXTURE_NOW,
    ...overrides,
  };
}

export function makeDaemon(overrides: Partial<Daemon> = {}): Daemon {
  return {
    id: "dmn_1",
    owner_person_id: "person_1",
    external_id: "ext_1",
    device_name: "test-device",
    token_hash: "hash_1",
    created_at: FIXTURE_NOW,
    ...overrides,
  };
}
