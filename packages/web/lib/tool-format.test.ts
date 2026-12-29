import { describe, expect, it } from "vitest";
import { categoryAccent, formatTool, normalizeToolName, type ToolCategory } from "./tool-format";

describe("formatTool — session_search shape detection", () => {
  it("discover: query → 'Recalled past conversation' with quoted detail", () => {
    const display = formatTool(
      "mcp__beevibe__session_search",
      JSON.stringify({ query: "auth refactor" }),
    );
    expect(display.label).toBe("Recalled past conversation");
    expect(display.detail).toBe('"auth refactor"');
    expect(display.category).toBe("memory");
    expect(display.icon.displayName ?? "").toMatch(/History/);
  });

  it("scroll: session_id + around_message_id → 'Scrolled back'", () => {
    const display = formatTool(
      "session_search",
      JSON.stringify({ session_id: "sess_abc123def", around_message_id: "evt_xyz" }),
    );
    expect(display.label).toBe("Scrolled back");
    expect(display.detail).toBe("#abc123");
    expect(display.category).toBe("memory");
  });

  it("read: session_id alone → 'Re-read a past session'", () => {
    const display = formatTool(
      "session_search",
      JSON.stringify({ session_id: "sess_abc123def456" }),
    );
    expect(display.label).toBe("Re-read a past session");
    expect(display.detail).toBe("#abc123");
  });

  it("browse: empty args → 'Browsed recent sessions'", () => {
    const display = formatTool("session_search", JSON.stringify({}));
    expect(display.label).toBe("Browsed recent sessions");
    expect(display.detail).toBe("");
  });

  it("browse: actual runtime empty-input shape ('{}') falls back to browse label", () => {
    // describeToolInput emits "{}" for session_search() with no args.
    const display = formatTool("session_search", "{}");
    expect(display.label).toBe("Browsed recent sessions");
  });

  it("discover with whitespace-only query falls back to browse", () => {
    const display = formatTool(
      "session_search",
      JSON.stringify({ query: "   " }),
    );
    expect(display.label).toBe("Browsed recent sessions");
  });

  it("mcp__ prefix is stripped before name matching", () => {
    const display = formatTool(
      "mcp__beevibe__session_search",
      JSON.stringify({ query: "x" }),
    );
    expect(display.label).toBe("Recalled past conversation");
  });

  // tool_call rows from Claude Code's stream-json arrive as a stringified
  // function-call signature, NOT JSON. The discover/scroll/read inference
  // has to work against both.
  it("discover from function-call signature (Claude Code stream format)", () => {
    const display = formatTool(
      "mcp__beevibe__session_search",
      'mcp__beevibe__session_search(query="daemon timestamp", limit=5)',
    );
    expect(display.label).toBe("Recalled past conversation");
    expect(display.detail).toBe('"daemon timestamp"');
  });

  it("scroll from function-call signature", () => {
    const display = formatTool(
      "session_search",
      'session_search(session_id="sess_abc123def", around_message_id="evt_xyz", window=10)',
    );
    expect(display.label).toBe("Scrolled back");
    expect(display.detail).toBe("#abc123");
  });

  it("read from function-call signature", () => {
    const display = formatTool(
      "session_search",
      'session_search(session_id="sess_abc123def456")',
    );
    expect(display.label).toBe("Re-read a past session");
    expect(display.detail).toBe("#abc123");
  });

  it("handles single-quoted values in the call signature", () => {
    const display = formatTool(
      "session_search",
      "session_search(query='auth refactor', limit=3)",
    );
    expect(display.label).toBe("Recalled past conversation");
    expect(display.detail).toBe('"auth refactor"');
  });

  it("escaped quotes inside call-signature values survive intact", () => {
    const display = formatTool(
      "session_search",
      'session_search(query="he said \\"hi\\"")',
    );
    expect(display.label).toBe("Recalled past conversation");
    expect(display.detail).toBe('"he said "hi""');
  });

  // The runtime adapter's describeToolInput
  // (packages/core/src/adapters/claude-code/stream-json.ts) emits a
  // BARE value when a PREFERRED_INPUT_FIELDS key matches, or when
  // the input has a single string-valued key. These are the actual
  // shapes that arrive in production for tool_call rows — the JSON /
  // call-signature paths above are defensive coverage for tool_result
  // rows and any future emitter.
  it("discover from bare query string (the production runtime shape)", () => {
    const display = formatTool("session_search", "daemon timestamp");
    expect(display.label).toBe("Recalled past conversation");
    expect(display.detail).toBe('"daemon timestamp"');
  });

  it("read from a bare session id (single-key input emit)", () => {
    const display = formatTool("session_search", "sess_abc123def");
    expect(display.label).toBe("Re-read a past session");
    expect(display.detail).toBe("#abc123");
  });

  it("bare empty / whitespace content falls through to browse", () => {
    expect(formatTool("session_search", "").label).toBe("Browsed recent sessions");
    expect(formatTool("session_search", "   ").label).toBe("Browsed recent sessions");
  });

  it("bare JSON-shaped content stays in browse (no accidental discover)", () => {
    // '{}' is the explicit empty-input emit; '[]' is just defensive.
    expect(formatTool("session_search", "{}").label).toBe("Browsed recent sessions");
    expect(formatTool("session_search", "[]").label).toBe("Browsed recent sessions");
  });
});

describe("formatTool — empty-args blobs render no stray detail", () => {
  // find_subordinates() takes no args, so describeToolInput emits "{}".
  // Without cleanup that rendered as "Surveyed the team {}" — the stray
  // braces are noise, so the detail should be blank.
  it("find_subordinates with empty '{}' args → 'Surveyed the team', no detail", () => {
    const display = formatTool("mcp__beevibe__find_subordinates", "{}");
    expect(display.label).toBe("Surveyed the team");
    expect(display.detail).toBe("");
    expect(display.category).toBe("team");
  });

  it("find_peers / find_up also drop the empty-object detail", () => {
    expect(formatTool("find_peers", "{}").detail).toBe("");
    expect(formatTool("find_up", "{ }").detail).toBe("");
  });

  it("empty object/array args carry no detail for any tool", () => {
    expect(formatTool("get_agent_profile", "{}").detail).toBe("");
    expect(formatTool("create_task", "[]").detail).toBe("");
  });

  it("non-empty args still render a detail", () => {
    expect(formatTool("Bash", "ls -la").detail).toBe("ls -la");
  });
});

describe("formatTool — malformed session_search args", () => {
  it("falls back to the browse label when the JSON blob does not parse", () => {
    // Truncated JSON reaches safeParseJson (it starts with "{"), throws, and
    // must degrade to a label rather than taking the whole row down.
    const out = formatTool("session_search", '{"query": "parser work"');
    expect(out.category).toBe("memory");
    expect(out.label).toBe("Browsed recent sessions");
  });

  it("does not treat a JSON array as an args object", () => {
    const out = formatTool("session_search", '[{"query":"x"}]');
    expect(out.label).toBe("Browsed recent sessions");
  });
});

describe("normalizeToolName", () => {
  it.each([
    ["mcp__beevibe__ask", "ask"],
    ["mcp__other__create_task", "create_task"],
    ["  Bash  ", "Bash"],
    ["Read", "Read"],
  ])("normalizes %p to %p", (input, expected) => {
    expect(normalizeToolName(input)).toBe(expected);
  });

  it.each([[undefined], [""], ["   "]])("returns an empty string for %p", (input) => {
    expect(normalizeToolName(input)).toBe("");
  });

  it("strips only the first mcp segment pair", () => {
    // The prefix regex is anchored, so a second occurrence inside the name
    // survives normalization (cleanToolDetail handles the detail side).
    expect(normalizeToolName("mcp__a__mcp__b__tool")).toBe("mcp__b__tool");
  });
});

// The dispatch table drives the icon, accent color, and verb on every step
// row in the chat transcript. One case per branch, asserted by name rather
// than by count so a reordering of the table can't quietly pass.
describe("formatTool — tool name dispatch", () => {
  const cases: Array<[string, string, ToolCategory]> = [
    // mesh
    ["ask", "Asked another agent", "mesh"],
    ["respond_ask", "Answered an ask", "mesh"],
    ["negotiate", "Negotiating with peer", "mesh"],
    ["respond_negotiate", "Negotiating with peer", "mesh"],
    ["report_blocker", "Reported a blocker", "mesh"],
    ["escalate_to_humans", "Escalated to humans", "mesh"],
    ["add_to_escalation", "Added to escalation", "mesh"],
    ["revise_task", "Revised a subordinate's task", "mesh"],
    // team
    ["create_subordinate_agent", "Spawned a specialist", "team"],
    ["create_task", "Minted a task", "team"],
    ["find_subordinates", "Surveyed the team", "team"],
    ["find_peers", "Surveyed the team", "team"],
    ["find_up", "Surveyed the team", "team"],
    ["get_agent_profile", "Read a peer's profile", "team"],
    // task
    ["check_work_status", "Checked work status", "task"],
    ["get_task", "Checked work status", "task"],
    ["list_work_products", "Checked work status", "task"],
    ["create_work_product", "Filed a work product", "task"],
    ["update_work_product", "Filed a work product", "task"],
    ["update_progress", "Updated progress", "task"],
    // memory
    ["search_context", "Searched memory", "memory"],
    ["save_memory", "Saved a memory", "memory"],
    ["update_core_memory", "Updated core memory", "memory"],
    // native Claude Code tools
    ["Read", "Read", "fs"],
    ["Write", "Wrote file", "fs"],
    ["Edit", "Edited file", "fs"],
    ["Bash", "Bash", "shell"],
    ["Glob", "Globbed paths", "search"],
    ["Grep", "Grepped", "search"],
    ["WebFetch", "Fetched URL", "search"],
    ["WebSearch", "Web search", "search"],
  ];

  it.each(cases)("%s renders as %p in the %s category", (tool, label, category) => {
    const out = formatTool(tool, "args");
    expect(out.label).toBe(label);
    expect(out.category).toBe(category);
    expect(out.icon).toBeTypeOf("object");
  });

  it.each(cases)("%s dispatches the same way behind an mcp__ prefix", (tool, label, category) => {
    const out = formatTool(`mcp__beevibe__${tool}`, "args");
    expect(out.label).toBe(label);
    expect(out.category).toBe(category);
  });

  it("matches ToolSearch on the RAW name, before mcp stripping", () => {
    expect(formatTool("ToolSearch", "select:Read,Edit").label).toBe("Selected tools");
    // An mcp-prefixed ToolSearch is NOT the host tool, so it falls through to
    // the unknown-tool label rather than claiming the "Selected tools" verb.
    expect(formatTool("mcp__beevibe__ToolSearch", "x").label).not.toBe("Selected tools");
  });
});

describe("formatTool — unknown tools", () => {
  it("humanises a snake_case name", () => {
    const out = formatTool("some_future_tool", "args");
    expect(out.label).toBe("some future tool");
    expect(out.category).toBe("other");
  });

  it("splits camelCase into words", () => {
    expect(formatTool("someFutureTool", "args").label).toBe("some Future Tool");
  });

  it("humanises the name after stripping the mcp prefix", () => {
    expect(formatTool("mcp__vendor__do_a_thing", "args").label).toBe("do a thing");
  });

  it.each([[undefined], [""], ["   "], ["___"]])(
    "falls back to 'step' when %p leaves nothing to name",
    (tool) => {
      expect(formatTool(tool, "args").label).toBe("step");
    },
  );

  it("still surfaces the detail for an unknown tool", () => {
    expect(formatTool("some_future_tool", "payload here").detail).toBe("payload here");
  });
});

describe("formatTool — detail cleanup", () => {
  it("strips mcp prefixes out of the detail text", () => {
    expect(formatTool("Bash", "mcp__beevibe__ask then mcp__other__respond_ask").detail).toBe(
      "ask then respond_ask",
    );
  });

  it("rewrites a select: list into prose and un-snakes it", () => {
    expect(formatTool("ToolSearch", "select:Read,Edit").detail).toBe("selected Read, Edit");
    expect(formatTool("ToolSearch", "select:use_repo,save_memory").detail).toBe(
      "selected use repo, save memory",
    );
  });

  it("redacts task ids down to the bare word", () => {
    expect(formatTool("get_task", "task_kBpTkqiCbsB3 status").detail).toBe("task status");
  });

  it("collapses runs of whitespace, newlines included, into single spaces", () => {
    expect(formatTool("Bash", "  ls    -la \n  /tmp  ").detail).toBe("ls -la /tmp");
  });

  it("spaces out commas", () => {
    expect(formatTool("Bash", "a,b,c").detail).toBe("a, b, c");
  });
});

describe("categoryAccent", () => {
  it.each<[ToolCategory, string]>([
    ["mesh", "text-hier-team bg-hier-team/15"],
    ["team", "text-hier-team bg-hier-team/10"],
    ["memory", "text-status-running bg-status-running/15"],
    ["task", "text-status-review bg-status-review/15"],
    ["fs", "text-foreground/80 bg-muted"],
    ["shell", "text-foreground/80 bg-muted"],
    ["search", "text-foreground/80 bg-muted"],
    ["other", "text-muted-foreground bg-muted"],
  ])("maps %s to its accent classes", (category, expected) => {
    expect(categoryAccent(category)).toBe(expected);
  });

  it("gives every category a non-empty class string", () => {
    const categories: ToolCategory[] = [
      "mesh",
      "team",
      "memory",
      "task",
      "fs",
      "shell",
      "search",
      "other",
    ];
    for (const c of categories) expect(categoryAccent(c)).not.toBe("");
  });
});
