/**
 * The `agent` row → `AgentDisplay` mapping, in one place.
 *
 * Three views project the same agent columns into the same display
 * shape: the list (`agents.ts:listAgents`), the detail header
 * (`agents.ts:getAgent`) and the network graph
 * (`agent-network.ts:getAgentNetwork`, for both self and peer orbits).
 * Each used to carry its own copy of the field-by-field mapping, which
 * meant the derivation rules below had to be re-explained — and
 * re-fixed — in each one.
 *
 * Callers with extra columns (`owner_label`, `archived_at`) spread the
 * result and add them, so a view only opts into the fields its SQL
 * actually selects.
 */

import type { HierarchyLevel } from "@beevibe/core";
import { firstNonEmptyLine } from "./format.js";
import type { AgentDisplay } from "./types.js";

/**
 * The columns every agent view selects. Widened where the callers
 * disagree: counts come back as `int` (number) from the network's
 * `COALESCE(...)::int` and as a string from `COUNT(*)` elsewhere, and
 * `runtime_config` is read as loose JSON because it arrives straight
 * from a jsonb column.
 */
export interface AgentDisplayRow {
  id: string;
  name: string;
  owner_id: string;
  parent_agent_id: string | null;
  hierarchy_level: HierarchyLevel;
  review_policy: string | null;
  runtime_config: Record<string, unknown> | null;
  preferred_runtime_id: string | null;
  created_at: Date;
  updated_at: Date;
  sessions_count: string | number;
  facts_learned: string | number;
  tag_line: string | null;
}

/**
 * The `agent` columns {@link AgentDisplayRow} is built from, aliased to
 * table `a`. Four queries select this same list — the agent list, the agent
 * detail header, and the network graph's self + peer legs — so it lives here
 * next to the row type and the mapper it feeds.
 *
 * Callers append the columns only they select (`a.archived_at`,
 * `p.name AS owner_label`).
 */
export const AGENT_DISPLAY_COLUMNS = /* sql */ `
  a.id, a.name, a.owner_id, a.parent_agent_id, a.hierarchy_level,
  a.review_policy, a.runtime_config, a.preferred_runtime_id,
  a.created_at, a.updated_at`;

/**
 * The three derived columns of {@link AgentDisplayRow}, as produced by
 * {@link AGENT_DISPLAY_JOINS}. Select these only alongside those joins —
 * they read the `sc` / `fc` / `tl` aliases it introduces.
 */
export const AGENT_DISPLAY_DERIVED_COLUMNS = /* sql */ `
  COALESCE(sc.n, 0)::int  AS sessions_count,
  COALESCE(fc.n, 0)::int  AS facts_learned,
  tl.content              AS tag_line`;

/**
 * Per-agent session count, fact count and tag_line, as grouped subqueries.
 * Requires `agent a` in the FROM clause.
 *
 * Aggregating once and joining beats three correlated subqueries when the
 * query returns many agents, which is why the list and both network legs
 * use it. `agents.ts:getAgent` deliberately does *not*: it fetches a single
 * row by id, where correlated subqueries touch only that agent's sessions
 * and facts instead of grouping every row in both tables.
 */
export const AGENT_DISPLAY_JOINS = /* sql */ `
LEFT JOIN (
  SELECT agent_id, COUNT(*)::int AS n
  FROM session
  GROUP BY agent_id
) sc ON sc.agent_id = a.id
LEFT JOIN (
  SELECT agent_id, COUNT(*)::int AS n
  FROM memory_fact
  GROUP BY agent_id
) fc ON fc.agent_id = a.id
LEFT JOIN core_memory_block tl ON tl.agent_id = a.id AND tl.block_name = 'tag_line'`;

/**
 * Hierarchy weight for `ORDER BY` — org first, then team, then ic — so a
 * team reads top-down wherever it is listed. Spelled out in four queries
 * across three view modules before this.
 */
export const AGENT_HIERARCHY_ORDER_SQL = /* sql */ `CASE a.hierarchy_level WHEN 'org' THEN 0 WHEN 'team' THEN 1 ELSE 2 END`;

export function toAgentDisplay(row: AgentDisplayRow): AgentDisplay {
  // PR #96 split runtime (the CLI tool) from model (the LLM alias
  // passed to it), so the UI shows "claude" under the Runtime label
  // rather than "claude-opus-4-7". Agents predating the split have no
  // `type`, hence the default.
  const cfg = row.runtime_config ?? {};
  const runtime = (cfg.type as string | undefined) ?? "claude";
  const model = cfg.model as string | undefined;

  // `specialization` is the first non-empty line of the `tag_line` core
  // memory block (≤100 chars by template). Deliberately no fallback to
  // `domain`: that block holds the agent's enduring expertise prose,
  // not a UI headline, and mixing the two left agents with a set
  // tag_line still showing their domain text on the card.
  const specialization = firstNonEmptyLine(row.tag_line);

  return {
    id: row.id,
    name: row.name,
    owner_id: row.owner_id,
    parent_agent_id: row.parent_agent_id ?? undefined,
    hierarchy_level: row.hierarchy_level,
    created_at: row.created_at,
    updated_at: row.updated_at,
    display_name: row.name,
    hierarchy: row.hierarchy_level,
    sessions_count: Number(row.sessions_count),
    facts_learned: Number(row.facts_learned),
    runtime,
    model,
    specialization,
    review_policy: row.review_policy ?? undefined,
    preferred_runtime_id: row.preferred_runtime_id ?? undefined,
  };
}
