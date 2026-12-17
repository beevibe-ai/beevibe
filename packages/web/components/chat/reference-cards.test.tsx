import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

type Query = { data: unknown; isLoading: boolean };

const idle: Query = { data: undefined, isLoading: false };
const hooks = {
  task: { ...idle } as Query,
  agent: { ...idle } as Query,
  session: { ...idle } as Query,
};
const seen = { task: [] as unknown[], agent: [] as unknown[], session: [] as unknown[] };

vi.mock("@/lib/hooks/use-tasks", () => ({
  useTask: (id: string) => {
    seen.task.push(id);
    return hooks.task;
  },
}));
vi.mock("@/lib/hooks/use-agents", () => ({
  useAgent: (id: string) => {
    seen.agent.push(id);
    return hooks.agent;
  },
}));
vi.mock("@/lib/hooks/use-sessions", () => ({
  useSession: (id: string) => {
    seen.session.push(id);
    return hooks.session;
  },
}));

import { ReferenceCards } from "./reference-cards";

const TASK_ID = "task_kBpTkqiCbsB3";
const AGENT_ID = "agent_kBpTkqiCbsB3";
const SESSION_ID = "sess_kBpTkqiCbsB3";

function href(): string | null | undefined {
  return document.querySelector("a")?.getAttribute("href");
}

describe("ReferenceCards", () => {
  beforeEach(() => {
    hooks.task = { ...idle };
    hooks.agent = { ...idle };
    hooks.session = { ...idle };
    seen.task = [];
    seen.agent = [];
    seen.session = [];
  });

  it("renders nothing for an empty id list", () => {
    const { container } = render(<ReferenceCards ids={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("ignores ids with an unrecognized prefix", () => {
    const { container } = render(<ReferenceCards ids={["room_abc", "wp_def", "nope"]} />);
    expect(container.querySelector("a")).toBeNull();
  });

  it("renders one card per recognized id", () => {
    render(<ReferenceCards ids={[TASK_ID, AGENT_ID, SESSION_ID]} />);
    expect(document.querySelectorAll("a")).toHaveLength(3);
  });

  describe("task reference", () => {
    it("shows the title, humanized status and short id once loaded", () => {
      hooks.task = { data: { title: "Wire up auth", status: "in_progress" }, isLoading: false };
      render(<ReferenceCards ids={[TASK_ID]} />);
      expect(screen.getByText("Wire up auth")).toBeInTheDocument();
      // `in_progress` → "in progress" for display.
      expect(screen.getByText("in progress")).toBeInTheDocument();
      expect(screen.getByText("#kBpTkq")).toBeInTheDocument();
      expect(href()).toBe(`/tasks/${encodeURIComponent(TASK_ID)}`);
    });

    it("shows a loading line while the task is in flight", () => {
      hooks.task = { data: undefined, isLoading: true };
      render(<ReferenceCards ids={[TASK_ID]} />);
      expect(screen.getByText("loading task…")).toBeInTheDocument();
    });

    it("shows a not-found line when the task resolved empty", () => {
      render(<ReferenceCards ids={[TASK_ID]} />);
      expect(screen.getByText(/task/)).toBeInTheDocument();
      expect(screen.getByText(/not found/)).toBeInTheDocument();
    });
  });

  describe("agent reference", () => {
    it("prefers display_name over name", () => {
      hooks.agent = {
        data: { display_name: "Frontend specialist", name: "fe-1", hierarchy: "ic" },
        isLoading: false,
      };
      render(<ReferenceCards ids={[AGENT_ID]} />);
      expect(screen.getByText("Frontend specialist")).toBeInTheDocument();
      expect(screen.queryByText("fe-1")).toBeNull();
      expect(screen.getByText("ic")).toBeInTheDocument();
      expect(href()).toBe(`/agents/${encodeURIComponent(AGENT_ID)}`);
    });

    it("falls back to name when display_name is blank", () => {
      hooks.agent = { data: { display_name: "", name: "fe-1", hierarchy: "team" }, isLoading: false };
      render(<ReferenceCards ids={[AGENT_ID]} />);
      expect(screen.getByText("fe-1")).toBeInTheDocument();
    });

    it("shows a loading line while the agent is in flight", () => {
      hooks.agent = { data: undefined, isLoading: true };
      render(<ReferenceCards ids={[AGENT_ID]} />);
      expect(screen.getByText("loading agent…")).toBeInTheDocument();
    });
  });

  describe("session reference", () => {
    it("queries with the 6-char short id, not the full typed id", () => {
      render(<ReferenceCards ids={[SESSION_ID]} />);
      expect(seen.session).toEqual(["kBpTkq"]);
    });

    it("renders the agent label, task title and a task-scoped href", () => {
      hooks.session = {
        data: {
          id: SESSION_ID,
          agent_label: "Backend specialist",
          task_title: "Ship the migration",
          task_id: TASK_ID,
          status: "running",
        },
        isLoading: false,
      };
      render(<ReferenceCards ids={[SESSION_ID]} />);
      expect(screen.getByText("Backend specialist ·")).toBeInTheDocument();
      expect(screen.getByText(/Ship the migration/)).toBeInTheDocument();
      expect(screen.getByText("running")).toBeInTheDocument();
      expect(href()).toBe(`/tasks/${TASK_ID}/sessions/kBpTkq`);
    });

    it("falls back to a bare session href when the session has no task", () => {
      hooks.session = {
        data: {
          id: SESSION_ID,
          agent_label: "Chat agent",
          task_title: null,
          task_id: null,
          status: "succeeded",
        },
        isLoading: false,
      };
      render(<ReferenceCards ids={[SESSION_ID]} />);
      expect(href()).toBe("/sessions/kBpTkq");
    });

    it("points the card at '#' until the session resolves", () => {
      hooks.session = { data: undefined, isLoading: true };
      render(<ReferenceCards ids={[SESSION_ID]} />);
      expect(href()).toBe("#");
      expect(screen.getByText("loading session…")).toBeInTheDocument();
    });
  });

  describe("status dot", () => {
    const cases: Array<[string, string]> = [
      ["pending", "bg-status-pending"],
      ["in_progress", "bg-status-running"],
      ["done", "bg-status-done"],
      ["blocked", "bg-status-blocked"],
      ["failed", "bg-status-failed"],
      ["review", "bg-status-review"],
      ["cancelled", "bg-muted-foreground/40"],
    ];

    it.each(cases)("maps %s to its accent class", (status, expected) => {
      hooks.task = { data: { title: "T", status }, isLoading: false };
      const { container } = render(<ReferenceCards ids={[TASK_ID]} />);
      expect(container.querySelector(`.${CSS.escape(expected)}`)).not.toBeNull();
    });

    it("falls back to the muted dot for an unknown status", () => {
      hooks.task = { data: { title: "T", status: "wat" }, isLoading: false };
      const { container } = render(<ReferenceCards ids={[TASK_ID]} />);
      expect(container.querySelector(`.${CSS.escape("bg-muted-foreground/40")}`)).not.toBeNull();
    });
  });
});
