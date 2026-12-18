import { describe, expect, it } from "vitest";
import {
  AGENT_DISPLAY_COLUMNS,
  AGENT_DISPLAY_DERIVED_COLUMNS,
  AGENT_DISPLAY_JOINS,
  AGENT_HIERARCHY_ORDER_SQL,
  toAgentDisplay,
  type AgentDisplayRow,
} from "./agent-display.js";

const NOW = new Date("2026-01-01T00:00:00Z");

function row(overrides: Partial<AgentDisplayRow> = {}): AgentDisplayRow {
  return {
    id: "agent_1",
    name: "Atlas",
    owner_id: "person_1",
    parent_agent_id: null,
    hierarchy_level: "ic",
    review_policy: null,
    runtime_config: { type: "claude", model: "opus" },
    preferred_runtime_id: null,
    created_at: NOW,
    updated_at: NOW,
    sessions_count: 3,
    facts_learned: 7,
    tag_line: null,
    ...overrides,
  };
}

describe("toAgentDisplay", () => {
  it("splits runtime (CLI tool) from model (LLM alias)", () => {
    const d = toAgentDisplay(row());
    expect(d.runtime).toBe("claude");
    expect(d.model).toBe("opus");
  });

  it("defaults runtime to claude for agents predating the runtime/model split", () => {
    expect(toAgentDisplay(row({ runtime_config: {} })).runtime).toBe("claude");
    expect(toAgentDisplay(row({ runtime_config: null })).runtime).toBe("claude");
  });

  it("leaves model undefined when the agent uses the CLI's own default", () => {
    expect(toAgentDisplay(row({ runtime_config: { type: "codex" } })).model).toBeUndefined();
  });

  it("coerces counts whether the driver returns int or text", () => {
    // The network view's SQL casts to ::int; the list view's COUNT(*)
    // comes back as a string. Both must land as numbers.
    expect(toAgentDisplay(row({ sessions_count: "12", facts_learned: "4" }))).toMatchObject({
      sessions_count: 12,
      facts_learned: 4,
    });
    expect(toAgentDisplay(row({ sessions_count: 12, facts_learned: 4 }))).toMatchObject({
      sessions_count: 12,
      facts_learned: 4,
    });
  });

  it("derives specialization from the first non-empty tag_line line", () => {
    expect(toAgentDisplay(row({ tag_line: "\n\n  Ships infra  \nmore prose" })).specialization).toBe(
      "Ships infra",
    );
    expect(toAgentDisplay(row({ tag_line: "   \n  " })).specialization).toBeUndefined();
    expect(toAgentDisplay(row({ tag_line: null })).specialization).toBeUndefined();
  });

  it("normalizes nullable columns to undefined so they drop out of JSON", () => {
    const d = toAgentDisplay(row());
    expect(d.parent_agent_id).toBeUndefined();
    expect(d.review_policy).toBeUndefined();
    expect(d.preferred_runtime_id).toBeUndefined();
  });

  it("mirrors name into display_name and hierarchy_level into hierarchy", () => {
    const d = toAgentDisplay(row({ name: "Atlas", hierarchy_level: "team" }));
    expect(d.display_name).toBe("Atlas");
    expect(d.hierarchy).toBe("team");
  });

  it("emits neither owner_label nor archived_at — those are per-view additions", () => {
    const d = toAgentDisplay(row());
    expect(d.owner_label).toBeUndefined();
    expect(d.archived_at).toBeUndefined();
  });
});

/**
 * The SQL fragments and {@link AgentDisplayRow} have to stay in step: a
 * column added to the type but not to the fragment reads `undefined` at
 * runtime with nothing to catch it, and a derived column selected without
 * its joins is a 42P01 at query time. These pin both directions.
 */
describe("agent display SQL fragments", () => {
  const ROW_KEYS = Object.keys(
    row({ sessions_count: 0, facts_learned: 0, tag_line: null }),
  ) as Array<keyof AgentDisplayRow>;

  it("selects a column for every field of AgentDisplayRow", () => {
    const selected = `${AGENT_DISPLAY_COLUMNS},${AGENT_DISPLAY_DERIVED_COLUMNS}`;
    for (const key of ROW_KEYS) {
      // Either `a.<key>` or `... AS <key>`.
      expect(
        new RegExp(`(\\ba\\.${key}\\b|\\bAS\\s+${key}\\b)`).test(selected),
        `AGENT_DISPLAY_COLUMNS is missing a column for AgentDisplayRow.${key}`,
      ).toBe(true);
    }
  });

  it("defines every alias the derived columns read", () => {
    for (const alias of ["sc", "fc", "tl"]) {
      expect(AGENT_DISPLAY_DERIVED_COLUMNS).toContain(`${alias}.`);
      expect(AGENT_DISPLAY_JOINS).toMatch(
        new RegExp(`(\\)\\s*${alias}\\b|\\bcore_memory_block ${alias}\\b)`),
      );
    }
  });

  it("joins only on the agent alias the columns use", () => {
    // Every join predicate keys off `a.id`; a caller therefore needs
    // `agent a` in FROM and nothing else.
    const onClauses = AGENT_DISPLAY_JOINS.match(/ON [^\n]+/g) ?? [];
    expect(onClauses).toHaveLength(3);
    for (const clause of onClauses) expect(clause).toContain("a.id");
  });

  it("ranks org above team above ic", () => {
    expect(AGENT_HIERARCHY_ORDER_SQL).toBe(
      "CASE a.hierarchy_level WHEN 'org' THEN 0 WHEN 'team' THEN 1 ELSE 2 END",
    );
  });

  it("leaves the caller's own columns out — no archived_at or owner_label", () => {
    const selected = `${AGENT_DISPLAY_COLUMNS},${AGENT_DISPLAY_DERIVED_COLUMNS}`;
    expect(selected).not.toContain("archived_at");
    expect(selected).not.toContain("owner_label");
  });
});
