import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import type { ChatStreamStep, ChatStreamTree } from "@/lib/chat-stream";
import { InlineICTranscript } from "./inline-ic-transcript";

const SESSION_ID = "sess_childA000";

function node(over: Record<string, unknown> = {}) {
  return {
    id: SESSION_ID,
    short_id: "childA",
    parent_session_id: "sess_parent000",
    agent_id: "agent_fe1",
    agent_label: "Frontend specialist",
    agent_hierarchy: "ic",
    task_id: "task_abcdefghijk",
    task_short_id: "abcdef",
    task_title: "Ship it",
    type: "task",
    status: "running",
    intent: "build the nav",
    started_at: "2026-01-01T00:00:00.000Z",
    completed_at: null,
    ...over,
  };
}

function step(i: number): ChatStreamStep {
  return {
    event_id: `ev_${i}`,
    kind: "tool_call",
    tool_name: "Read",
    content: `file-${i}.ts`,
    received_at: i,
  };
}

function tree(over: {
  node?: Record<string, unknown>;
  steps?: ChatStreamStep[];
  children?: Record<string, string[]>;
} = {}): ChatStreamTree {
  return {
    nodes: { [SESSION_ID]: node(over.node) },
    children: over.children ?? {},
    steps: over.steps ? { [SESSION_ID]: over.steps } : {},
  } as unknown as ChatStreamTree;
}

describe("InlineICTranscript", () => {
  it("renders nothing when the tree has no node for the session", () => {
    const { container } = render(
      <InlineICTranscript
        sessionId="sess_missing000"
        tree={{ nodes: {}, children: {}, steps: {} } as ChatStreamTree}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("renders the agent label, hierarchy chip and step count", () => {
    render(<InlineICTranscript sessionId={SESSION_ID} tree={tree({ steps: [step(1), step(2)] })} />);
    expect(screen.getByText("Frontend specialist")).toBeInTheDocument();
    expect(screen.getByText("ic")).toBeInTheDocument();
    expect(screen.getByText("2 steps")).toBeInTheDocument();
  });

  it("uses the singular for a one-step transcript", () => {
    render(<InlineICTranscript sessionId={SESSION_ID} tree={tree({ steps: [step(1)] })} />);
    expect(screen.getByText("1 step")).toBeInTheDocument();
  });

  it("shows the intent when present", () => {
    render(<InlineICTranscript sessionId={SESSION_ID} tree={tree()} />);
    expect(screen.getByText("· build the nav")).toBeInTheDocument();
  });

  it("omits the intent line when the intent is blank", () => {
    render(<InlineICTranscript sessionId={SESSION_ID} tree={tree({ node: { intent: "" } })} />);
    expect(screen.queryByText(/^·/)).toBeNull();
  });

  it("starts expanded and collapses the step list on click", async () => {
    const user = userEvent.setup();
    render(<InlineICTranscript sessionId={SESSION_ID} tree={tree({ steps: [step(1)] })} />);
    const toggle = screen.getByRole("button");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("file-1.ts")).toBeInTheDocument();

    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("file-1.ts")).toBeNull();

    await user.click(toggle);
    expect(screen.getByText("file-1.ts")).toBeInTheDocument();
  });

  it("previews only the last 12 steps but reports the full total", () => {
    const steps = Array.from({ length: 15 }, (_, i) => step(i));
    render(<InlineICTranscript sessionId={SESSION_ID} tree={tree({ steps })} />);
    expect(screen.getByText("15 steps")).toBeInTheDocument();
    // Oldest three are rolled up by ToolStepList, newest is shown.
    expect(screen.queryByText("file-0.ts")).toBeNull();
    expect(screen.getByText("file-14.ts")).toBeInTheDocument();
    expect(screen.getByText(/\+\s*3 earlier moves/)).toBeInTheDocument();
  });

  it("says 'Spawning…' for a pending session with no steps yet", () => {
    render(<InlineICTranscript sessionId={SESSION_ID} tree={tree({ node: { status: "pending" } })} />);
    expect(screen.getByText("Spawning…")).toBeInTheDocument();
  });

  it("says 'Waiting for first step…' for a claimed session with no steps yet", () => {
    render(<InlineICTranscript sessionId={SESSION_ID} tree={tree()} />);
    expect(screen.getByText("Waiting for first step…")).toBeInTheDocument();
  });

  describe("status dot", () => {
    function dotClasses(over: Record<string, unknown>): string {
      const { container } = render(
        <InlineICTranscript sessionId={SESSION_ID} tree={tree({ node: over })} />,
      );
      const dot = container.querySelector("button > span.rounded-full");
      return dot?.className ?? "";
    }

    it("pulses green while the session is in flight", () => {
      expect(dotClasses({})).toContain("animate-pulse");
    });

    it("goes destructive for a failed session", () => {
      expect(dotClasses({ status: "failed" })).toContain("bg-destructive");
    });

    it("goes muted once completed, even if the status still reads failed", () => {
      // `completed_at` wins over `status` — a finished session never pulses.
      const cls = dotClasses({ status: "failed", completed_at: "2026-01-02T00:00:00.000Z" });
      expect(cls).toContain("bg-muted-foreground/40");
      expect(cls).not.toContain("animate-pulse");
    });
  });

  describe("full-session link", () => {
    it("links to the task-scoped session page when both ids are known", () => {
      render(<InlineICTranscript sessionId={SESSION_ID} tree={tree()} />);
      const link = screen.getByTitle("Open full session");
      expect(link).toHaveAttribute("href", "/tasks/task_abcdefghijk/sessions/childA");
    });

    it("is omitted when the node has no task_short_id", () => {
      render(
        <InlineICTranscript sessionId={SESSION_ID} tree={tree({ node: { task_short_id: null } })} />,
      );
      expect(screen.queryByTitle("Open full session")).toBeNull();
    });

    it("is omitted when the node has no task_id", () => {
      render(<InlineICTranscript sessionId={SESSION_ID} tree={tree({ node: { task_id: null } })} />);
      expect(screen.queryByTitle("Open full session")).toBeNull();
    });
  });

  describe("depth handling", () => {
    it("tightens the indent at depth 2", () => {
      const { container } = render(
        <InlineICTranscript sessionId={SESSION_ID} tree={tree()} depth={2} />,
      );
      expect(container.firstElementChild).toHaveClass("ml-3");
    });

    it("keeps the wide indent at depth 1", () => {
      const { container } = render(
        <InlineICTranscript sessionId={SESSION_ID} tree={tree()} depth={1} />,
      );
      expect(container.firstElementChild).toHaveClass("ml-6");
      expect(container.firstElementChild).not.toHaveClass("ml-3");
    });

    it("swaps the block for a link past the inline depth cap", () => {
      render(<InlineICTranscript sessionId={SESSION_ID} tree={tree({ steps: [step(1)] })} depth={3} />);
      const link = screen.getByRole("link");
      expect(link).toHaveAttribute("href", "/tasks/task_abcdefghijk/sessions/childA");
      expect(screen.getByText(/View nested session/)).toBeInTheDocument();
      // No collapsible block, no steps — the cap replaces the whole thing.
      expect(screen.queryByRole("button")).toBeNull();
      expect(screen.queryByText("file-1.ts")).toBeNull();
    });

    it("renders an empty task segment in the capped link when the node has no task", () => {
      render(
        <InlineICTranscript
          sessionId={SESSION_ID}
          tree={tree({ node: { task_id: null } })}
          depth={3}
        />,
      );
      expect(screen.getByRole("link")).toHaveAttribute("href", "/tasks//sessions/childA");
    });
  });
});
