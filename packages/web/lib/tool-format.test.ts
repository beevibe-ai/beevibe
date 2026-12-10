import { describe, expect, it } from "vitest";
import {
  Bot,
  BookOpenText,
  Brain,
  FileSearch,
  HandHelping,
  ListTree,
  Network,
  PenLine,
  Search,
  ShieldQuestion,
  Terminal,
  UserPlus,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import {
  categoryAccent,
  formatTool,
  normalizeToolName,
  type ToolCategory,
} from "./tool-format";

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

  it("malformed JSON falls through to browse rather than throwing", () => {
    // A truncated args blob is still JSON-shaped, so the bare-string
    // fallback skips it too — browse is the only safe landing.
    expect(formatTool("session_search", '{"query": "unterminated').label).toBe(
      "Browsed recent sessions",
    );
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

describe("formatTool — tool-name dispatch", () => {
  // The dispatch table is what turns a raw `tool_name` into the verb the
  // chat bubble shows. A tool landing in the wrong arm is invisible in
  // typecheck and silently mislabels the demo's headline moments, so each
  // arm gets an assertion on all three outputs that drive the render.
  const cases: ReadonlyArray<{
    tool: string;
    label: string;
    category: ToolCategory;
    icon: LucideIcon;
  }> = [
    // ── mesh: agent-to-agent collaboration ──
    { tool: "ask", label: "Asked another agent", category: "mesh", icon: Network },
    { tool: "respond_ask", label: "Answered an ask", category: "mesh", icon: HandHelping },
    { tool: "negotiate", label: "Negotiating with peer", category: "mesh", icon: Network },
    {
      tool: "respond_negotiate",
      label: "Negotiating with peer",
      category: "mesh",
      icon: Network,
    },
    {
      tool: "report_blocker",
      label: "Reported a blocker",
      category: "mesh",
      icon: ShieldQuestion,
    },
    {
      tool: "escalate_to_humans",
      label: "Escalated to humans",
      category: "mesh",
      icon: ShieldQuestion,
    },
    {
      tool: "add_to_escalation",
      label: "Added to escalation",
      category: "mesh",
      icon: ShieldQuestion,
    },
    {
      tool: "revise_task",
      label: "Revised a subordinate's task",
      category: "mesh",
      icon: PenLine,
    },
    // ── team management ──
    {
      tool: "create_subordinate_agent",
      label: "Spawned a specialist",
      category: "team",
      icon: UserPlus,
    },
    { tool: "create_task", label: "Minted a task", category: "team", icon: ListTree },
    { tool: "find_subordinates", label: "Surveyed the team", category: "team", icon: Bot },
    { tool: "find_peers", label: "Surveyed the team", category: "team", icon: Bot },
    { tool: "find_up", label: "Surveyed the team", category: "team", icon: Bot },
    {
      tool: "get_agent_profile",
      label: "Read a peer's profile",
      category: "team",
      icon: Bot,
    },
    // ── task work ──
    {
      tool: "check_work_status",
      label: "Checked work status",
      category: "task",
      icon: ListTree,
    },
    { tool: "get_task", label: "Checked work status", category: "task", icon: ListTree },
    {
      tool: "list_work_products",
      label: "Checked work status",
      category: "task",
      icon: ListTree,
    },
    {
      tool: "create_work_product",
      label: "Filed a work product",
      category: "task",
      icon: PenLine,
    },
    {
      tool: "update_work_product",
      label: "Filed a work product",
      category: "task",
      icon: PenLine,
    },
    { tool: "update_progress", label: "Updated progress", category: "task", icon: PenLine },
    // ── memory ──
    { tool: "search_context", label: "Searched memory", category: "memory", icon: Brain },
    { tool: "save_memory", label: "Saved a memory", category: "memory", icon: Brain },
    {
      tool: "update_core_memory",
      label: "Updated core memory",
      category: "memory",
      icon: Brain,
    },
    // ── native Claude Code tools ──
    { tool: "Read", label: "Read", category: "fs", icon: BookOpenText },
    { tool: "Write", label: "Wrote file", category: "fs", icon: PenLine },
    { tool: "Edit", label: "Edited file", category: "fs", icon: PenLine },
    { tool: "Bash", label: "Bash", category: "shell", icon: Terminal },
    { tool: "Glob", label: "Globbed paths", category: "search", icon: FileSearch },
    { tool: "Grep", label: "Grepped", category: "search", icon: Search },
    { tool: "WebFetch", label: "Fetched URL", category: "search", icon: Search },
    { tool: "WebSearch", label: "Web search", category: "search", icon: Search },
  ];

  for (const c of cases) {
    it(`${c.tool} → "${c.label}" (${c.category})`, () => {
      const display = formatTool(c.tool, "some detail");
      expect(display.label).toBe(c.label);
      expect(display.category).toBe(c.category);
      expect(display.icon).toBe(c.icon);
      expect(display.detail).toBe("some detail");
    });
  }

  it("matches the mcp-prefixed name the runtime actually emits", () => {
    const display = formatTool("mcp__beevibe__create_subordinate_agent", "{}");
    expect(display.label).toBe("Spawned a specialist");
    expect(display.category).toBe("team");
  });

  it("ToolSearch is matched on the raw name, before prefix stripping", () => {
    const display = formatTool("ToolSearch", "select:Read,Edit");
    expect(display.label).toBe("Selected tools");
    expect(display.category).toBe("other");
    expect(display.icon).toBe(Wrench);
  });
});

describe("formatTool — unknown tools fall back to a readable name", () => {
  it("renders snake_case as words", () => {
    const display = formatTool("some_future_tool", "args");
    expect(display.label).toBe("some future tool");
    expect(display.category).toBe("other");
    expect(display.icon).toBe(Wrench);
  });

  it("splits camelCase", () => {
    expect(formatTool("someFutureTool", "").label).toBe("some Future Tool");
  });

  it("strips the mcp prefix off an unknown tool too", () => {
    expect(formatTool("mcp__other__widget_fetch", "").label).toBe("widget fetch");
  });

  it("renders 'step' when there is no name at all", () => {
    expect(formatTool(undefined, "").label).toBe("step");
    expect(formatTool("", "").label).toBe("step");
    expect(formatTool("   ", "").label).toBe("step");
  });
});

describe("normalizeToolName", () => {
  it("strips a single-segment mcp prefix", () => {
    expect(normalizeToolName("mcp__beevibe__ask")).toBe("ask");
  });

  it("leaves a bare tool name alone", () => {
    expect(normalizeToolName("Bash")).toBe("Bash");
  });

  it("trims surrounding whitespace before stripping", () => {
    expect(normalizeToolName("  mcp__beevibe__ask  ")).toBe("ask");
  });

  it("returns empty for missing input", () => {
    expect(normalizeToolName(undefined)).toBe("");
  });

  it("only strips the server segment, not a prefix with an underscore in it", () => {
    // `[^_]+` matches one server segment; `mcp__a_b__x` is not a shape the
    // runtime emits, and leaving it verbatim beats a half-strip.
    expect(normalizeToolName("mcp__a_b__x")).toBe("mcp__a_b__x");
  });
});

describe("formatTool — detail cleaning", () => {
  it("strips mcp prefixes out of the middle of a detail blob", () => {
    expect(formatTool("Bash", "ran mcp__beevibe__ask twice").detail).toBe("ran ask twice");
  });

  it("collapses runs of whitespace onto one space", () => {
    expect(formatTool("Bash", "ls   -la\n\n/tmp").detail).toBe("ls -la /tmp");
  });

  it("spaces out comma-separated args", () => {
    expect(formatTool("Glob", "a.ts,b.ts").detail).toBe("a.ts, b.ts");
  });

  it("replaces a task id with the bare word so ids don't crowd the line", () => {
    expect(formatTool("get_task", "task_abc123XY status").detail).toBe("task status");
  });

  it("rewrites a ToolSearch select: blob into prose with underscores dropped", () => {
    expect(formatTool("ToolSearch", "select:Read,NotebookEdit").detail).toBe(
      "selected Read, NotebookEdit",
    );
    expect(formatTool("ToolSearch", "SELECT:web_search").detail).toBe("selected web search");
  });

  it("leaves underscores intact for details that aren't tool selections", () => {
    expect(formatTool("Read", "src/my_file.ts").detail).toBe("src/my_file.ts");
  });
});

describe("categoryAccent", () => {
  it("gives mesh and team their own hierarchy tints", () => {
    expect(categoryAccent("mesh")).toBe("text-hier-team bg-hier-team/15");
    expect(categoryAccent("team")).toBe("text-hier-team bg-hier-team/10");
  });

  it("maps memory and task onto the matching status colors", () => {
    expect(categoryAccent("memory")).toBe("text-status-running bg-status-running/15");
    expect(categoryAccent("task")).toBe("text-status-review bg-status-review/15");
  });

  it("renders the three plumbing categories in muted chrome", () => {
    expect(categoryAccent("fs")).toBe("text-foreground/80 bg-muted");
    expect(categoryAccent("shell")).toBe("text-foreground/80 bg-muted");
    expect(categoryAccent("search")).toBe("text-foreground/80 bg-muted");
  });

  it("falls back to fully muted for 'other'", () => {
    expect(categoryAccent("other")).toBe("text-muted-foreground bg-muted");
  });

  it("covers every category in the union", () => {
    const all: ToolCategory[] = [
      "mesh",
      "team",
      "memory",
      "task",
      "fs",
      "shell",
      "search",
      "other",
    ];
    for (const c of all) expect(categoryAccent(c)).toMatch(/\S/);
  });
});
