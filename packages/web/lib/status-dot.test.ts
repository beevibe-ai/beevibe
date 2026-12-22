import { describe, expect, it } from "vitest";
import { SESSION_STATUSES, TASK_STATUSES } from "@beevibe/core";
import { RECENT_ROW_DOT } from "@/components/agents/recent-row-styles";
import {
  STATUS_DOT_CLASS,
  UNKNOWN_STATUS_DOT_CLASS,
  statusDotClass,
} from "./status-dot";

describe("STATUS_DOT_CLASS", () => {
  it("covers every task and session status", () => {
    for (const status of [...TASK_STATUSES, ...SESSION_STATUSES]) {
      expect(STATUS_DOT_CLASS[status], `no dot for "${status}"`).toBeTruthy();
    }
  });

  it("gives live work the breathing pulse, and only live work", () => {
    const pulsing = Object.entries(STATUS_DOT_CLASS)
      .filter(([, cls]) => cls.includes("animate-pulse-breathe"))
      .map(([status]) => status)
      .sort();
    expect(pulsing).toEqual(["in_progress", "needs_revision", "revision", "running"]);
  });

  it("maps the terminal statuses to their own tokens, not a faded grey", () => {
    // Regression guard: chat reference cards used to render `cancelled` as
    // `bg-muted-foreground/40` while pills used `bg-status-cancelled`.
    expect(STATUS_DOT_CLASS.cancelled).toBe("bg-status-cancelled");
    expect(STATUS_DOT_CLASS.done).toBe("bg-status-done");
    expect(STATUS_DOT_CLASS.succeeded).toBe("bg-status-done");
    expect(STATUS_DOT_CLASS.failed).toBe("bg-status-failed");
  });
});

describe("statusDotClass", () => {
  it("resolves a known status to its canonical classes", () => {
    expect(statusDotClass("review")).toBe(STATUS_DOT_CLASS.review);
    expect(statusDotClass("cancelled")).toBe(STATUS_DOT_CLASS.cancelled);
  });

  it("falls back to the muted dot for an unknown status", () => {
    expect(statusDotClass("not_a_status")).toBe(UNKNOWN_STATUS_DOT_CLASS);
  });
});

describe("RECENT_ROW_DOT", () => {
  it("stays in lockstep with the canonical map", () => {
    for (const [status, cls] of Object.entries(RECENT_ROW_DOT)) {
      expect(cls).toBe(STATUS_DOT_CLASS[status as keyof typeof STATUS_DOT_CLASS]);
    }
  });
});
