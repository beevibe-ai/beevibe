import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";

type LiveStatus = "connecting" | "live" | "polling-only";

let current: LiveStatus = "connecting";
const subscribers = new Set<(s: LiveStatus) => void>();
const unsubscribe = vi.fn();

vi.mock("@/lib/sse", () => ({
  getLiveStatus: () => current,
  subscribeLiveStatus: (cb: (s: LiveStatus) => void) => {
    subscribers.add(cb);
    return () => {
      subscribers.delete(cb);
      unsubscribe();
    };
  },
}));

import { LiveStatusDot } from "./live-panel";

/** Drive the status the way lib/sse does: set, then notify. */
function emit(next: LiveStatus) {
  current = next;
  act(() => {
    for (const cb of subscribers) cb(next);
  });
}

describe("LiveStatusDot", () => {
  beforeEach(() => {
    current = "connecting";
    subscribers.clear();
    unsubscribe.mockClear();
  });

  it("starts from the current status rather than a hardcoded default", () => {
    current = "live";
    render(<LiveStatusDot />);
    expect(screen.getByLabelText("live · streams via SSE")).toBeInTheDocument();
  });

  it("renders the connecting state with a pulse and no extra tooltip", () => {
    render(<LiveStatusDot />);
    const dot = screen.getByLabelText("connecting…");
    expect(dot).toHaveClass("animate-pulse");
    // No verbose title for this state — the tooltip falls back to the label.
    expect(dot).toHaveAttribute("title", "connecting…");
  });

  it("explains the proxy fallback in the tooltip when polling-only", () => {
    current = "polling-only";
    render(<LiveStatusDot />);
    const dot = screen.getByLabelText("polling every 3s");
    expect(dot).toHaveClass("bg-status-review");
    expect(dot).toHaveAttribute(
      "title",
      "SSE was buffered by the proxy. Updates still arrive every ~3s via polling.",
    );
  });

  it("re-renders when the status changes under it", () => {
    render(<LiveStatusDot />);
    expect(screen.getByLabelText("connecting…")).toBeInTheDocument();

    emit("live");
    expect(screen.getByLabelText("live · streams via SSE")).toBeInTheDocument();
    expect(screen.queryByLabelText("connecting…")).toBeNull();

    emit("polling-only");
    expect(screen.getByLabelText("polling every 3s")).toBeInTheDocument();
  });

  it("merges a caller-supplied className onto the dot", () => {
    render(<LiveStatusDot className="ml-2" />);
    const dot = screen.getByLabelText("connecting…");
    expect(dot).toHaveClass("ml-2");
    expect(dot).toHaveClass("rounded-full");
  });

  it("unsubscribes on unmount so a dismounted dot can't leak a listener", () => {
    const { unmount } = render(<LiveStatusDot />);
    expect(subscribers.size).toBe(1);
    unmount();
    expect(subscribers.size).toBe(0);
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
});
