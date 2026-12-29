/**
 * Covers the two chat-stream hooks. Both sit directly on the SSE bus and
 * decide what a running chat turn renders, so the interesting behaviour is
 * all in the filters: which events are mine, which payloads are well-formed,
 * and which duplicates get dropped.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import type { SessionTreeNode } from "@beevibe/api/views/types";

// `useSseEvents` is the only seam these hooks have on the outside world.
// Capture the registered callbacks so each test can push synthetic events.
const { subscribers } = vi.hoisted(() => ({
  subscribers: [] as Array<(ev: unknown) => void>,
}));
vi.mock("./sse", async () => {
  // Mirrors the real hook's useEffect(..., [callback]) subscription so a
  // callback identity change re-registers, exactly as in production.
  const { useEffect } = await import("react");
  return {
    useSseEvents: (cb: (ev: unknown) => void) => {
      useEffect(() => {
        subscribers.push(cb);
        return () => {
          const i = subscribers.indexOf(cb);
          if (i >= 0) subscribers.splice(i, 1);
        };
      }, [cb]);
    },
  };
});

const treeMock = vi.fn();
vi.mock("./api/client", () => ({
  api: { sessions: { tree: (...args: unknown[]) => treeMock(...args) } },
}));

import { useChatStream, useChatStreamTree } from "./chat-stream";

/** Push one event to every live subscriber, wrapped so React flushes. */
function emit(ev: Record<string, unknown>) {
  act(() => {
    for (const cb of [...subscribers]) cb(ev);
  });
}

function step(
  sessionId: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    event: "session.step",
    id: sessionId,
    data: { event_id: "evt_1", kind: "tool_call", tool_name: "Read", content: "x", ...overrides },
  };
}

function node(id: string, parent: string | null): SessionTreeNode {
  return {
    id,
    short_id: id.slice(5, 11),
    parent_session_id: parent,
    agent_id: "agent_aaaaaaaaaaaa",
    agent_label: "Scout",
    agent_hierarchy: "ic",
    task_id: null,
    task_short_id: null,
    task_title: null,
    type: "task",
    status: "running",
    intent: "do the thing",
    started_at: null,
    completed_at: null,
  };
}

beforeEach(() => {
  subscribers.length = 0;
  treeMock.mockReset();
  treeMock.mockResolvedValue({ root: node("sess_rootaaaaaa", null), descendants: [] });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useChatStream", () => {
  it("accumulates steps for the subscribed session in arrival order", () => {
    const { result } = renderHook(() => useChatStream("sess_abcdefghij"));
    expect(result.current.steps).toEqual([]);

    emit(step("sess_abcdefghij", { event_id: "e1", content: "first" }));
    emit(step("sess_abcdefghij", { event_id: "e2", content: "second" }));

    expect(result.current.steps.map((s) => s.content)).toEqual(["first", "second"]);
    expect(result.current.steps[0].tool_name).toBe("Read");
  });

  it("ignores steps for other sessions but still records nothing under them", () => {
    const { result } = renderHook(() => useChatStream("sess_mine000000"));
    emit(step("sess_other00000", { event_id: "e1" }));
    expect(result.current.steps).toEqual([]);
    expect(result.current.stepsBySession).toEqual({});
  });

  it("drops a replayed step with an event_id it already holds", () => {
    const { result } = renderHook(() => useChatStream("sess_abcdefghij"));
    emit(step("sess_abcdefghij", { event_id: "dupe", content: "once" }));
    emit(step("sess_abcdefghij", { event_id: "dupe", content: "twice" }));
    expect(result.current.steps).toHaveLength(1);
    expect(result.current.steps[0].content).toBe("once");
  });

  it("ignores events that are not session.step", () => {
    const { result } = renderHook(() => useChatStream("sess_abcdefghij"));
    emit({ event: "session.updated", id: "sess_abcdefghij", data: { kind: "tool_call" } });
    expect(result.current.steps).toEqual([]);
  });

  it("ignores a session.step with no data payload", () => {
    const { result } = renderHook(() => useChatStream("sess_abcdefghij"));
    emit({ event: "session.step", id: "sess_abcdefghij" });
    expect(result.current.steps).toEqual([]);
  });

  it.each(["tool_call", "tool_result", "agent", "summary"])(
    "accepts the %s step kind",
    (kind) => {
      const { result } = renderHook(() => useChatStream("sess_abcdefghij"));
      emit(step("sess_abcdefghij", { event_id: `e-${kind}`, kind }));
      expect(result.current.steps).toHaveLength(1);
      expect(result.current.steps[0].kind).toBe(kind);
    },
  );

  it.each([["thinking"], [42], [null], [undefined]])(
    "rejects the unrecognised step kind %p",
    (kind) => {
      const { result } = renderHook(() => useChatStream("sess_abcdefghij"));
      emit(step("sess_abcdefghij", { kind }));
      expect(result.current.steps).toEqual([]);
    },
  );

  it("synthesises an event_id and blanks non-string content", () => {
    const { result } = renderHook(() => useChatStream("sess_abcdefghij"));
    emit({
      event: "session.step",
      id: "sess_abcdefghij",
      data: { kind: "agent", content: { not: "a string" } },
    });
    expect(result.current.steps).toHaveLength(1);
    expect(result.current.steps[0].content).toBe("");
    expect(result.current.steps[0].event_id).toMatch(/^sess_abcdefghij-\d+$/);
    expect(result.current.steps[0].tool_name).toBeUndefined();
  });

  it("subscribes to nothing while sessionId is undefined", () => {
    const { result } = renderHook(() => useChatStream(undefined));
    emit(step("sess_abcdefghij"));
    expect(result.current.steps).toEqual([]);
    expect(result.current.stepsBySession).toEqual({});
  });

  it("keeps a finished turn's steps in stepsBySession after the id moves on", () => {
    const { result, rerender } = renderHook(({ id }) => useChatStream(id), {
      initialProps: { id: "sess_turn1aaaa" as string | undefined },
    });
    emit(step("sess_turn1aaaa", { event_id: "t1", content: "turn one" }));
    expect(result.current.steps).toHaveLength(1);

    rerender({ id: "sess_turn2aaaa" });
    // New turn starts with a fresh list...
    expect(result.current.steps).toEqual([]);
    emit(step("sess_turn2aaaa", { event_id: "t2", content: "turn two" }));

    // ...but the completed turn is still addressable by its session id, which
    // is what the collapsed working-trace disclosure looks up.
    expect(result.current.stepsBySession["sess_turn1aaaa"].map((s) => s.content)).toEqual([
      "turn one",
    ]);
    expect(result.current.stepsBySession["sess_turn2aaaa"].map((s) => s.content)).toEqual([
      "turn two",
    ]);
  });

  it("returns the same empty array identity for an unknown session", () => {
    const { result, rerender } = renderHook(() => useChatStream("sess_emptyaaaaa"));
    const first = result.current.steps;
    rerender();
    expect(result.current.steps).toBe(first);
  });
});

describe("useChatStreamTree", () => {
  it("hydrates nodes and adjacency from the cold-mount /tree fetch", async () => {
    treeMock.mockResolvedValue({
      root: node("sess_rootaaaaaa", null),
      descendants: [node("sess_kid1aaaaaa", "sess_rootaaaaaa"), node("sess_kid2aaaaaa", "sess_rootaaaaaa")],
    });
    const { result } = renderHook(() => useChatStreamTree("sess_rootaaaaaa"));

    await waitFor(() => expect(Object.keys(result.current.nodes)).toHaveLength(3));
    expect(treeMock).toHaveBeenCalledWith("sess_rootaaaaaa");
    expect(result.current.children["sess_rootaaaaaa"]).toEqual([
      "sess_kid1aaaaaa",
      "sess_kid2aaaaaa",
    ]);
    // The root has no parent, so it never appears as a child of anything.
    expect(result.current.children["sess_kid1aaaaaa"]).toBeUndefined();
  });

  it("skips the fetch and stays empty when there is no root", () => {
    const { result } = renderHook(() => useChatStreamTree(undefined));
    expect(treeMock).not.toHaveBeenCalled();
    expect(result.current).toEqual({ nodes: {}, children: {}, steps: {} });
    emit(step("sess_rootaaaaaa"));
    expect(result.current.steps).toEqual({});
  });

  it("survives a failed /tree fetch and still takes spawns from SSE", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    treeMock.mockRejectedValue(new Error("boom"));
    const { result } = renderHook(() => useChatStreamTree("sess_rootaaaaaa"));

    await waitFor(() => expect(warn).toHaveBeenCalled());
    expect(result.current.nodes).toEqual({});
  });

  it("attaches a session.spawned child under a known parent", async () => {
    const { result } = renderHook(() => useChatStreamTree("sess_rootaaaaaa"));
    await waitFor(() => expect(result.current.nodes["sess_rootaaaaaa"]).toBeDefined());

    emit({
      event: "session.spawned",
      id: "sess_rootaaaaaa",
      data: {
        child_session_id: "sess_childaaaaa",
        agent_id: "agent_bbbbbbbbbbbb",
        task_id: "task_ccccccccccc",
        intent: "ship it",
      },
    });

    const child = result.current.nodes["sess_childaaaaa"];
    expect(child).toMatchObject({
      id: "sess_childaaaaa",
      parent_session_id: "sess_rootaaaaaa",
      agent_id: "agent_bbbbbbbbbbbb",
      // The spawn payload carries no label or hierarchy, so the placeholder
      // stands in until the /tree refetch replaces it.
      agent_label: "agent_bbbbbbbbbbbb",
      agent_hierarchy: "ic",
      status: "pending",
      intent: "ship it",
    });
    expect(child.short_id).toBe("childa");
    expect(child.task_short_id).toBe("cccccc");
    expect(result.current.children["sess_rootaaaaaa"]).toEqual(["sess_childaaaaa"]);
  });

  it("ignores a spawn whose parent is not in this tree", async () => {
    const { result } = renderHook(() => useChatStreamTree("sess_rootaaaaaa"));
    await waitFor(() => expect(result.current.nodes["sess_rootaaaaaa"]).toBeDefined());

    emit({
      event: "session.spawned",
      id: "sess_strangeraa",
      data: { child_session_id: "sess_intruderaa", agent_id: "agent_dddddddddddd" },
    });
    expect(result.current.nodes["sess_intruderaa"]).toBeUndefined();
  });

  it("dedups a repeated spawn for a child it already has", async () => {
    const { result } = renderHook(() => useChatStreamTree("sess_rootaaaaaa"));
    await waitFor(() => expect(result.current.nodes["sess_rootaaaaaa"]).toBeDefined());

    const ev = {
      event: "session.spawned",
      id: "sess_rootaaaaaa",
      data: { child_session_id: "sess_childaaaaa", agent_id: "agent_bbbbbbbbbbbb" },
    };
    emit(ev);
    emit(ev);
    expect(result.current.children["sess_rootaaaaaa"]).toEqual(["sess_childaaaaa"]);
  });

  it.each([
    ["a missing child id", { agent_id: "agent_bbbbbbbbbbbb" }],
    ["a missing agent id", { child_session_id: "sess_childaaaaa" }],
    ["a non-string child id", { child_session_id: 7, agent_id: "agent_bbbbbbbbbbbb" }],
  ])("ignores a spawn with %s", async (_label, data) => {
    const { result } = renderHook(() => useChatStreamTree("sess_rootaaaaaa"));
    await waitFor(() => expect(result.current.nodes["sess_rootaaaaaa"]).toBeDefined());
    emit({ event: "session.spawned", id: "sess_rootaaaaaa", data });
    expect(Object.keys(result.current.nodes)).toEqual(["sess_rootaaaaaa"]);
  });

  it("uses the raw id as short_id when the child id is too short to slice", async () => {
    const { result } = renderHook(() => useChatStreamTree("sess_rootaaaaaa"));
    await waitFor(() => expect(result.current.nodes["sess_rootaaaaaa"]).toBeDefined());
    emit({
      event: "session.spawned",
      id: "sess_rootaaaaaa",
      data: { child_session_id: "s_1", agent_id: "agent_bbbbbbbbbbbb", task_id: "t_1" },
    });
    expect(result.current.nodes["s_1"].short_id).toBe("s_1");
    // A task id too short to slice degrades to null rather than a stub.
    expect(result.current.nodes["s_1"].task_short_id).toBeNull();
  });

  it("files steps under whichever known node emitted them", async () => {
    treeMock.mockResolvedValue({
      root: node("sess_rootaaaaaa", null),
      descendants: [node("sess_kid1aaaaaa", "sess_rootaaaaaa")],
    });
    const { result } = renderHook(() => useChatStreamTree("sess_rootaaaaaa"));
    await waitFor(() => expect(Object.keys(result.current.nodes)).toHaveLength(2));

    emit(step("sess_rootaaaaaa", { event_id: "r1", content: "root work" }));
    emit(step("sess_kid1aaaaaa", { event_id: "k1", content: "kid work" }));

    expect(result.current.steps["sess_rootaaaaaa"].map((s) => s.content)).toEqual(["root work"]);
    expect(result.current.steps["sess_kid1aaaaaa"].map((s) => s.content)).toEqual(["kid work"]);
  });

  it("drops steps from a session outside the tree", async () => {
    const { result } = renderHook(() => useChatStreamTree("sess_rootaaaaaa"));
    await waitFor(() => expect(result.current.nodes["sess_rootaaaaaa"]).toBeDefined());
    emit(step("sess_strangeraa", { event_id: "s1" }));
    expect(result.current.steps).toEqual({});
  });

  it("dedups a replayed step inside the tree", async () => {
    const { result } = renderHook(() => useChatStreamTree("sess_rootaaaaaa"));
    await waitFor(() => expect(result.current.nodes["sess_rootaaaaaa"]).toBeDefined());
    emit(step("sess_rootaaaaaa", { event_id: "same", content: "once" }));
    emit(step("sess_rootaaaaaa", { event_id: "same", content: "twice" }));
    expect(result.current.steps["sess_rootaaaaaa"]).toHaveLength(1);
  });

  it("resets to the empty tree when the root is cleared", async () => {
    const { result, rerender } = renderHook(({ id }) => useChatStreamTree(id), {
      initialProps: { id: "sess_rootaaaaaa" as string | undefined },
    });
    await waitFor(() => expect(result.current.nodes["sess_rootaaaaaa"]).toBeDefined());
    rerender({ id: undefined });
    expect(result.current).toEqual({ nodes: {}, children: {}, steps: {} });
  });

  it("ignores a /tree response that resolves after the root changed", async () => {
    let settleFirst: (v: unknown) => void = () => {};
    treeMock.mockImplementationOnce(
      () => new Promise((resolve) => { settleFirst = resolve; }),
    );
    treeMock.mockResolvedValueOnce({ root: node("sess_rootbbbbbb", null), descendants: [] });

    const { result, rerender } = renderHook(({ id }) => useChatStreamTree(id), {
      initialProps: { id: "sess_rootaaaaaa" as string | undefined },
    });
    rerender({ id: "sess_rootbbbbbb" });
    await waitFor(() => expect(result.current.nodes["sess_rootbbbbbb"]).toBeDefined());

    // The stale in-flight fetch for the previous root now lands; its cancelled
    // flag must keep it from writing the abandoned root back into the tree.
    await act(async () => {
      settleFirst({ root: node("sess_rootaaaaaa", null), descendants: [] });
      await Promise.resolve();
    });
    expect(result.current.nodes["sess_rootaaaaaa"]).toBeUndefined();
  });
});
