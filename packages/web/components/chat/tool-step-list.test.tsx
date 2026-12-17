import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";

import type { ChatStreamStep, ChatStreamTree } from "@/lib/chat-stream";
import { ToolStepList } from "./tool-step-list";

let seq = 0;

function call(tool_name: string, content = ""): ChatStreamStep {
  return {
    event_id: `ev_call_${seq++}`,
    kind: "tool_call",
    tool_name,
    content,
    received_at: seq,
  };
}

function result(content: string, tool_name?: string): ChatStreamStep {
  return {
    event_id: `ev_res_${seq++}`,
    kind: "tool_result",
    tool_name,
    content,
    received_at: seq,
  };
}

/** A discover payload shaped the way `parseRecallContent` accepts it. */
function recallPayload(hitCount: number): string {
  return JSON.stringify({
    kind: "discover",
    query: "auth refactor",
    hits: Array.from({ length: hitCount }, (_, i) => ({
      session: {
        session_id: `sess_hit${i}`,
        conversation_id: null,
        type: "chat",
        status: "succeeded",
        agent_id: `agent_${i}`,
        task_id: null,
        intent_preview: `intent ${i}`,
        created_at: "2026-01-01T00:00:00.000Z",
        completed_at: null,
        result_summary: null,
      },
      match_message_id: `msg_${i}`,
      matched_role: "agent",
      snippet: `snippet ${i}`,
      bookend_start: [],
      messages: [],
      bookend_end: [],
    })),
  });
}

function treeWith(children: Record<string, string[]>, nodes: string[]): ChatStreamTree {
  return {
    children,
    steps: {},
    nodes: Object.fromEntries(
      nodes.map((id) => [
        id,
        {
          id,
          short_id: id.slice(5, 11),
          parent_session_id: "sess_parent000",
          agent_id: `agent_${id}`,
          agent_label: `Agent ${id}`,
          agent_hierarchy: "ic" as const,
          task_id: "task_abcdefghijk",
          task_short_id: "abcdef",
          task_title: "Ship it",
          type: "task" as const,
          status: "running" as const,
          intent: "do the thing",
          started_at: "2026-01-01T00:00:00.000Z",
          completed_at: null,
        },
      ]),
    ),
  } as unknown as ChatStreamTree;
}

describe("ToolStepList", () => {
  it("renders a call row with the formatted label and detail", () => {
    render(<ToolStepList steps={[call("ask", "How is auth wired?")]} totalSteps={1} />);
    expect(screen.getByText("Asked another agent")).toBeInTheDocument();
    expect(screen.getByText("How is auth wired?")).toBeInTheDocument();
  });

  it("indents a tool_result under its call and strips the [error] prefix", () => {
    render(
      <ToolStepList
        steps={[call("Read", "src/app.ts"), result("[error] ENOENT: no such file")]}
        totalSteps={2}
      />,
    );
    const row = screen.getByText("ENOENT: no such file");
    expect(row).toBeInTheDocument();
    // The prefix is display-only chrome — it must not survive into the text.
    expect(screen.queryByText(/\[error\]/)).toBeNull();
    expect(row).toHaveClass("text-destructive/90");
  });

  it("renders a successful result without the destructive accent", () => {
    render(<ToolStepList steps={[result("3 files changed")]} totalSteps={1} />);
    const row = screen.getByText("3 files changed");
    expect(row).toHaveClass("text-muted-foreground/50");
    expect(row).not.toHaveClass("text-destructive/90");
  });

  it("falls back to placeholder text for an empty result body", () => {
    render(<ToolStepList steps={[result("")]} totalSteps={1} />);
    expect(screen.getByText("result")).toBeInTheDocument();
  });

  it("falls back to 'tool error' for an error result with no body", () => {
    render(<ToolStepList steps={[result("[error] ")]} totalSteps={1} />);
    expect(screen.getByText("tool error")).toBeInTheDocument();
  });

  it("rolls older steps into a pluralized 'earlier moves' line", () => {
    render(<ToolStepList steps={[call("Read")]} totalSteps={4} />);
    expect(screen.getByText(/\+\s*3 earlier moves/)).toBeInTheDocument();
  });

  it("uses the singular when exactly one step was rolled up", () => {
    render(<ToolStepList steps={[call("Read")]} totalSteps={2} />);
    expect(screen.getByText(/\+\s*1 earlier move$/)).toBeInTheDocument();
  });

  it("omits the roll-up line when every step is shown", () => {
    render(<ToolStepList steps={[call("Read")]} totalSteps={1} />);
    expect(screen.queryByText(/earlier move/)).toBeNull();
  });

  it("swaps a session_search result for the rich recall block", () => {
    render(
      <ToolStepList steps={[result(recallPayload(2), "session_search")]} totalSteps={1} />,
    );
    // The rich block renders the query; the lean row would have rendered raw JSON.
    expect(screen.getByText(/auth refactor/)).toBeInTheDocument();
    expect(screen.queryByText(/"kind":"discover"/)).toBeNull();
  });

  it("falls back to the lean row when the recall JSON was truncated", () => {
    const truncated = recallPayload(1).slice(0, 40);
    render(<ToolStepList steps={[result(truncated, "session_search")]} totalSteps={1} />);
    expect(screen.getByText(truncated)).toBeInTheDocument();
  });

  it("falls back to the lean row when a session_search result has zero hits", () => {
    const empty = recallPayload(0);
    render(<ToolStepList steps={[result(empty, "session_search")]} totalSteps={1} />);
    expect(screen.getByText(empty)).toBeInTheDocument();
  });

  it("nests an inline transcript under each create_task row in spawn order", () => {
    const tree = treeWith(
      { sess_parent000: ["sess_childA000", "sess_childB000"] },
      ["sess_childA000", "sess_childB000"],
    );
    render(
      <ToolStepList
        steps={[call("create_task", "first"), call("Read"), call("create_task", "second")]}
        totalSteps={3}
        tree={tree}
        parentSessionId="sess_parent000"
      />,
    );
    // Nth create_task ↔ Nth child session.
    expect(screen.getByText("Agent sess_childA000")).toBeInTheDocument();
    expect(screen.getByText("Agent sess_childB000")).toBeInTheDocument();
  });

  it("renders no inline transcript when there are fewer children than create_task calls", () => {
    const tree = treeWith({ sess_parent000: ["sess_childA000"] }, ["sess_childA000"]);
    render(
      <ToolStepList
        steps={[call("create_task", "first"), call("create_task", "second")]}
        totalSteps={2}
        tree={tree}
        parentSessionId="sess_parent000"
      />,
    );
    expect(screen.getAllByText("Minted a task")).toHaveLength(2);
    expect(screen.getAllByText(/^Agent /)).toHaveLength(1);
  });

  it("renders plain rows when no tree is supplied", () => {
    render(<ToolStepList steps={[call("create_task", "first")]} totalSteps={1} />);
    expect(screen.getByText("Minted a task")).toBeInTheDocument();
    expect(screen.queryByText(/^Agent /)).toBeNull();
  });

  it("adds the top border only when asked", () => {
    const { container, rerender } = render(
      <ToolStepList steps={[call("Read")]} totalSteps={1} withTopBorder />,
    );
    expect(container.querySelector("ul")).toHaveClass("border-t");
    rerender(<ToolStepList steps={[call("Read")]} totalSteps={1} />);
    expect(container.querySelector("ul")).not.toHaveClass("border-t");
  });

  it("spotlights the newest row and fades older ones when emphasizeLatest is set", () => {
    const { container } = render(
      <ToolStepList
        steps={[call("Read", "old"), call("Bash", "mid"), call("ask", "newest")]}
        totalSteps={3}
        emphasizeLatest
      />,
    );
    const rows = Array.from(container.querySelectorAll("li"));
    const newest = rows[rows.length - 1];
    expect(within(newest).getByText("Asked another agent")).toBeInTheDocument();
    expect(newest).toHaveClass("animate-step-pop");
    expect(newest.style.opacity).toBe("1");
    // Older rows recede but never past the 0.4 floor.
    const opacities = rows.map((r) => Number(r.style.opacity));
    expect(opacities[0]).toBeCloseTo(0.56, 5);
    expect(Math.min(...opacities)).toBeGreaterThanOrEqual(0.4);
    expect(rows[0]).not.toHaveClass("animate-step-pop");
  });

  it("clamps the fade at 0.4 for rows far from the newest", () => {
    const steps = Array.from({ length: 8 }, (_, i) => call("Read", `f${i}`));
    const { container } = render(
      <ToolStepList steps={steps} totalSteps={8} emphasizeLatest />,
    );
    const rows = Array.from(container.querySelectorAll("li"));
    expect(Number(rows[0].style.opacity)).toBe(0.4);
  });

  it("leaves rows unstyled when emphasizeLatest is off", () => {
    const { container } = render(
      <ToolStepList steps={[call("Read", "a"), call("Bash", "b")]} totalSteps={2} />,
    );
    for (const row of container.querySelectorAll("li")) {
      expect(row.style.opacity).toBe("");
      expect(row).not.toHaveClass("animate-step-pop");
    }
  });
});
