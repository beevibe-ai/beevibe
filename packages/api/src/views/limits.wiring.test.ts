/**
 * Each list view clamps its own `limit`, and this asserts the bound
 * actually reaches the SQL — the `LIMIT $n` parameter, not just the
 * value the route handed over.
 *
 * Worth testing at this layer rather than the route's: /inbox and
 * /activity used to clamp in the handler, so an in-process caller could
 * ask for an unbounded page. These pin that the guarantee now belongs to
 * the function that owns the query.
 *
 * Runs against a recording fake pool, so no Postgres — the four
 * integration suites for these views are DB-gated and skip in a bare
 * sandbox, which is exactly where a clamp regression would slip through.
 */

import { describe, expect, it } from "vitest";
import type { Pool } from "@beevibe/core/adapters/postgres";
import { listActivity } from "./activity.js";
import { listInbox } from "./inbox.js";
import { listMemoryFacts } from "./memory.js";
import { listPromotions } from "./promotions.js";

function recordingPool(): { pool: Pool; params: () => unknown[] } {
  const calls: unknown[][] = [];
  const pool = {
    query: async (_sql: string, params: unknown[] = []) => {
      calls.push(params);
      return { rows: [] };
    },
  } as unknown as Pool;
  return { pool, params: () => calls[0] ?? [] };
}

/** The views put `limit` last, except memory which puts scope in between. */
const VIEWS = [
  {
    name: "listInbox",
    fallback: 50,
    max: 200,
    run: (pool: Pool, limit?: number) => listInbox(pool, "p1", { limit }),
  },
  {
    name: "listActivity",
    fallback: 20,
    max: 100,
    run: (pool: Pool, limit?: number) => listActivity(pool, "p1", limit),
  },
  {
    name: "listPromotions",
    fallback: 100,
    max: 500,
    run: (pool: Pool, limit?: number) => listPromotions(pool, "p1", { limit }),
  },
  {
    name: "listMemoryFacts",
    fallback: 200,
    max: 1000,
    run: (pool: Pool, limit?: number) => listMemoryFacts(pool, "p1", { limit }),
  },
] as const;

describe.each(VIEWS)("$name limit clamp", ({ fallback, max, run }) => {
  it("sends its default when no limit was asked for", async () => {
    const { pool, params } = recordingPool();
    await run(pool, undefined);
    expect(params().at(-1)).toBe(fallback);
  });

  it("sends an in-band limit unchanged", async () => {
    const { pool, params } = recordingPool();
    await run(pool, max - 1);
    expect(params().at(-1)).toBe(max - 1);
  });

  it("caps an over-large limit at its ceiling", async () => {
    const { pool, params } = recordingPool();
    await run(pool, max * 10);
    expect(params().at(-1)).toBe(max);
  });

  it("raises zero and negatives to 1", async () => {
    const { pool: p1, params: q1 } = recordingPool();
    await run(p1, 0);
    expect(q1().at(-1)).toBe(1);

    const { pool: p2, params: q2 } = recordingPool();
    await run(p2, -5);
    expect(q2().at(-1)).toBe(1);
  });
});
