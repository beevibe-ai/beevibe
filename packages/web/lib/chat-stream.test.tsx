/**
 * chat-stream hooks — the live "working trace" behind the chat surface.
 *
 * Both hooks are SSE reducers: they take `session.step` (and, for the
 * tree variant, `session.spawned`) events off the shared bus and fold
 * them into per-session state. The interesting behaviour is all in the
 * guards — id scoping, event_id dedupe, parent-must-be-known for
 * spawns — plus `useChatStreamTree`'s cold-mount `/tree` hydration and
 * its race with the stream.
 *
 * `useSseEvents` is mocked so each test can push events synchronously
 * rather than standing up an EventSource; `api.sessions.tree` is mocked
 * because the hydration path is an HTTP fetch. Everything else (the
 * reducers, `buildChildren`, the short_id derivation) runs for real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { SessionTreeNode, SessionTreeResponse } from "./types/sessions";

// ── Mocks ────────────────────────────────────────────────────────────────

/** Listeners registered by the hook under test, newest last. */
const listeners: ((ev: BvEventLike) => void)[] = [];

interface BvEventLike {
  event: string;
  id: string;
  data?: Record<string, unknown>;
}

vi.mock("./sse", () => ({
  useSseEvents: (cb: (ev: BvEventLike) => void) => {
    // The real hook re-subscribes whenever the callback identity
    // changes; keeping only the latest is equivalent for these tests.
    listeners.length = 0;
    listeners.push(cb);
  },
}));

vi.mock("./api/client", () => ({
  api: { sessions: { tree: vi.fn() } },
}));

import { useChatStream, useChatStreamTree } from "./chat-stream";
import { api } from "./api/client";

const treeMock = vi.mocked(api.sessions.tree);

/** Push an event through every registered listener. */
function emit(ev: BvEventLike) {
  act(() => {
    for (const cb of [...listeners]) cb(ev);
  });
}

function stepEvent(
  sessionId: string,
  data: Record<string, unknown> = {},
): BvEventLike {
  return {
    event: "session.step",
    id: sessionId,
    data: {
      event_id: "evt_1",
      kind: "tool_call",
      tool_name: "Bash",
      content: "ls -la",
      ...data,
    },
  };
}

function node(overrides: Partial<SessionTreeNode> = {}): SessionTreeNode {
  return {
    id: "sess_root000000",
    short_id: "root00",
    parent_session_id: null,
    agent_id: "agent_team",
    agent_label: "Ada's Team",
    agent_hierarchy: "team",
    task_id: null,
    task_short_id: null,
    task_title: null,
    type: "chat",
    status: "running",
    intent: "ship it",
    started_at: null,
    completed_at: null,
    ...overrides,
  };
}

function treeResponse(
  root: SessionTreeNode,
  descendants: SessionTreeNode[] = [],
): SessionTreeResponse {
  return { root, descendants };
}

let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  listeners.length = 0;
  treeMock.mockReset();
  treeMock.mockResolvedValue(treeResponse(node()));
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  warnSpy.mockRestore();
  vi.clearAllMocks();
});

// ── useChatStream ────────────────────────────────────────────────────────

describe("useChatStream", () => {
  it("starts empty and subscribes to the bus", () => {
    const { result } = renderHook(() => useChatStream("sess_a000000000"));

    expect(result.current.steps).toEqual([]);
    expect(result.current.stepsBySession).toEqual({});
    expect(listeners).toHaveLength(1);
  });

  it("accumulates steps for the subscribed session, in arrival order", () => {
    const { result } = renderHook(() => useChatStream("sess_a000000000"));

    emit(stepEvent("sess_a000000000", { event_id: "evt_1", content: "first" }));
    emit(stepEvent("sess_a000000000", { event_id: "evt_2", content: "second" }));

    expect(result.current.steps.map((s) => s.content)).toEqual(["first", "second"]);
    expect(result.current.stepsBySession["sess_a000000000"]).toHaveLength(2);
  });

  it("parses the step fields off the event payload", () => {
    const { result } = renderHook(() => useChatStream("sess_a000000000"));

    emit(
      stepEvent("sess_a000000000", {
        event_id: "evt_x",
        kind: "tool_result",
        tool_name: "Read",
        content: "file contents",
      }),
    );

    expect(result.current.steps[0]).toMatchObject({
      event_id: "evt_x",
      kind: "tool_result",
      tool_name: "Read",
      content: "file contents",
    });
    expect(typeof result.current.steps[0]?.received_at).toBe("number");
  });

  it.each(["tool_call", "tool_result", "agent", "summary"] as const)(
    "accepts the %s step kind",
    (kind) => {
      const { result } = renderHook(() => useChatStream("sess_a000000000"));
      emit(stepEvent("sess_a000000000", { kind }));

      expect(result.current.steps[0]?.kind).toBe(kind);
    },
  );

  it("ignores an unknown step kind", () => {
    const { result } = renderHook(() => useChatStream("sess_a000000000"));
    emit(stepEvent("sess_a000000000", { kind: "thinking" }));

    expect(result.current.steps).toEqual([]);
  });

  it("ignores a non-string step kind", () => {
    const { result } = renderHook(() => useChatStream("sess_a000000000"));
    emit(stepEvent("sess_a000000000", { kind: 3 }));

    expect(result.current.steps).toEqual([]);
  });

  it("ignores events that aren't session.step", () => {
    const { result } = renderHook(() => useChatStream("sess_a000000000"));
    emit({ event: "session.done", id: "sess_a000000000", data: { kind: "agent" } });

    expect(result.current.steps).toEqual([]);
  });

  it("ignores a session.step with no data payload", () => {
    const { result } = renderHook(() => useChatStream("sess_a000000000"));
    emit({ event: "session.step", id: "sess_a000000000" });

    expect(result.current.steps).toEqual([]);
  });

  it("ignores steps keyed on a different session", () => {
    const { result } = renderHook(() => useChatStream("sess_a000000000"));
    emit(stepEvent("sess_other00000"));

    expect(result.current.steps).toEqual([]);
    // Not merely filtered out of `steps` — never accumulated at all, so
    // the shared bus can't leak other sessions into this hook.
    expect(result.current.stepsBySession).toEqual({});
  });

  it("ignores every step while no session is subscribed", () => {
    const { result } = renderHook(() => useChatStream(undefined));
    emit(stepEvent("sess_a000000000"));

    expect(result.current.steps).toEqual([]);
    expect(result.current.stepsBySession).toEqual({});
  });

  it("dedupes a replayed event_id", () => {
    // SSE reconnects replay recent events; a step must not double up.
    const { result } = renderHook(() => useChatStream("sess_a000000000"));

    emit(stepEvent("sess_a000000000", { event_id: "evt_dup" }));
    emit(stepEvent("sess_a000000000", { event_id: "evt_dup", content: "changed" }));

    expect(result.current.steps).toHaveLength(1);
    expect(result.current.steps[0]?.content).toBe("ls -la");
  });

  it("synthesizes an event_id when the payload omits one", () => {
    const { result } = renderHook(() => useChatStream("sess_a000000000"));
    emit(stepEvent("sess_a000000000", { event_id: undefined }));

    expect(result.current.steps).toHaveLength(1);
    expect(result.current.steps[0]?.event_id).toContain("sess_a000000000-");
  });

  it("defaults a missing content to the empty string", () => {
    const { result } = renderHook(() => useChatStream("sess_a000000000"));
    emit(stepEvent("sess_a000000000", { content: undefined }));

    expect(result.current.steps[0]?.content).toBe("");
  });

  it("leaves tool_name undefined when it isn't a string", () => {
    const { result } = renderHook(() => useChatStream("sess_a000000000"));
    emit(stepEvent("sess_a000000000", { tool_name: 7 }));

    expect(result.current.steps[0]?.tool_name).toBeUndefined();
  });

  it("keeps a finished turn's steps when the subscription moves on", () => {
    // This is what lets a completed agent message still render its trace
    // as a collapsed disclosure, looked up by the message's session_id.
    const { result, rerender } = renderHook(
      ({ id }: { id: string | undefined }) => useChatStream(id),
      { initialProps: { id: "sess_turn1_____" as string | undefined } },
    );

    emit(stepEvent("sess_turn1_____", { event_id: "evt_1", content: "turn one" }));
    rerender({ id: "sess_turn2_____" });
    emit(stepEvent("sess_turn2_____", { event_id: "evt_2", content: "turn two" }));

    // The live view is the new turn only…
    expect(result.current.steps.map((s) => s.content)).toEqual(["turn two"]);
    // …while the map retains both.
    expect(result.current.stepsBySession["sess_turn1_____"]?.[0]?.content).toBe(
      "turn one",
    );
    expect(result.current.stepsBySession["sess_turn2_____"]?.[0]?.content).toBe(
      "turn two",
    );
  });

  it("returns an empty array for a session with no steps yet", () => {
    const { result, rerender } = renderHook(
      ({ id }: { id: string | undefined }) => useChatStream(id),
      { initialProps: { id: "sess_turn1_____" as string | undefined } },
    );
    emit(stepEvent("sess_turn1_____"));
    rerender({ id: "sess_fresh_____" });

    expect(result.current.steps).toEqual([]);
  });

  it("returns an empty array when the session id goes away", () => {
    const { result, rerender } = renderHook(
      ({ id }: { id: string | undefined }) => useChatStream(id),
      { initialProps: { id: "sess_turn1_____" as string | undefined } },
    );
    emit(stepEvent("sess_turn1_____"));
    rerender({ id: undefined });

    expect(result.current.steps).toEqual([]);
    // The accumulated map survives — only the live slice is empty.
    expect(result.current.stepsBySession["sess_turn1_____"]).toHaveLength(1);
  });
});

// ── useChatStreamTree ────────────────────────────────────────────────────

const ROOT = "sess_root000000";
const CHILD = "sess_child00000";

function spawnEvent(
  parentId: string,
  overrides: Record<string, unknown> = {},
): BvEventLike {
  return {
    event: "session.spawned",
    id: parentId,
    data: {
      child_session_id: CHILD,
      agent_id: "agent_ic",
      task_id: "task_abc123456",
      intent: "write the tests",
      ...overrides,
    },
  };
}

describe("useChatStreamTree hydration", () => {
  it("stays empty and skips the fetch with no root", () => {
    const { result } = renderHook(() => useChatStreamTree(undefined));

    expect(result.current).toEqual({ nodes: {}, children: {}, steps: {} });
    expect(treeMock).not.toHaveBeenCalled();
  });

  it("hydrates the root and its descendants from /tree", async () => {
    const child = node({
      id: CHILD,
      short_id: "child0",
      parent_session_id: ROOT,
      agent_hierarchy: "ic",
      type: "task",
    });
    treeMock.mockResolvedValue(treeResponse(node(), [child]));

    const { result } = renderHook(() => useChatStreamTree(ROOT));

    await waitFor(() => expect(Object.keys(result.current.nodes)).toHaveLength(2));
    expect(treeMock).toHaveBeenCalledWith(ROOT);
    expect(result.current.nodes[CHILD]).toEqual(child);
    expect(result.current.children[ROOT]).toEqual([CHILD]);
    // Steps only arrive over SSE.
    expect(result.current.steps).toEqual({});
  });

  it("builds the adjacency map across multiple levels", async () => {
    const mid = node({ id: "sess_mid000000x", parent_session_id: ROOT });
    const leafA = node({ id: "sess_leafa00000", parent_session_id: "sess_mid000000x" });
    const leafB = node({ id: "sess_leafb00000", parent_session_id: "sess_mid000000x" });
    treeMock.mockResolvedValue(treeResponse(node(), [mid, leafA, leafB]));

    const { result } = renderHook(() => useChatStreamTree(ROOT));

    await waitFor(() => expect(Object.keys(result.current.nodes)).toHaveLength(4));
    expect(result.current.children[ROOT]).toEqual(["sess_mid000000x"]);
    expect(result.current.children["sess_mid000000x"]).toEqual([
      "sess_leafa00000",
      "sess_leafb00000",
    ]);
    // Only parents are keys — leaves and the root itself are absent.
    expect(result.current.children["sess_leafa00000"]).toBeUndefined();
    expect(Object.keys(result.current.children).sort()).toEqual([
      "sess_mid000000x",
      ROOT,
    ]);
  });

  it("refetches and re-hydrates when the root changes", async () => {
    const { result, rerender } = renderHook(
      ({ id }: { id: string | undefined }) => useChatStreamTree(id),
      { initialProps: { id: ROOT as string | undefined } },
    );
    await waitFor(() => expect(result.current.nodes[ROOT]).toBeDefined());

    const other = node({ id: "sess_root2_____" });
    treeMock.mockResolvedValue(treeResponse(other));
    rerender({ id: "sess_root2_____" });

    await waitFor(() => expect(result.current.nodes["sess_root2_____"]).toBeDefined());
    expect(treeMock).toHaveBeenCalledTimes(2);
  });

  it("resets to empty when the root goes away", async () => {
    const { result, rerender } = renderHook(
      ({ id }: { id: string | undefined }) => useChatStreamTree(id),
      { initialProps: { id: ROOT as string | undefined } },
    );
    await waitFor(() => expect(result.current.nodes[ROOT]).toBeDefined());

    rerender({ id: undefined });

    expect(result.current).toEqual({ nodes: {}, children: {}, steps: {} });
  });

  it("survives a failed /tree fetch — SSE still populates the tree", async () => {
    treeMock.mockRejectedValue(new Error("502"));

    const { result } = renderHook(() => useChatStreamTree(ROOT));

    await waitFor(() => expect(warnSpy).toHaveBeenCalled());
    expect(result.current.nodes).toEqual({});
    expect(warnSpy.mock.calls[0]?.[0]).toContain("[chat-stream]");
  });

  it("drops a resolved /tree for a root that's already been replaced", async () => {
    // Cold-mount fetch in flight when the user switches conversation:
    // the stale response must not land.
    let release: (r: SessionTreeResponse) => void = () => {};
    treeMock.mockReturnValue(
      new Promise<SessionTreeResponse>((resolve) => {
        release = resolve;
      }),
    );

    const { result, rerender } = renderHook(
      ({ id }: { id: string | undefined }) => useChatStreamTree(id),
      { initialProps: { id: ROOT as string | undefined } },
    );

    treeMock.mockResolvedValue(treeResponse(node({ id: "sess_root2_____" })));
    rerender({ id: "sess_root2_____" });
    await act(async () => {
      release(treeResponse(node({ id: ROOT })));
    });

    await waitFor(() => expect(result.current.nodes["sess_root2_____"]).toBeDefined());
    expect(result.current.nodes[ROOT]).toBeUndefined();
  });
});

describe("useChatStreamTree spawn events", () => {
  it("attaches a spawn whose parent is already known", async () => {
    const { result } = renderHook(() => useChatStreamTree(ROOT));
    await waitFor(() => expect(result.current.nodes[ROOT]).toBeDefined());

    emit(spawnEvent(ROOT));

    expect(result.current.nodes[CHILD]).toMatchObject({
      id: CHILD,
      parent_session_id: ROOT,
      agent_id: "agent_ic",
      task_id: "task_abc123456",
      intent: "write the tests",
      type: "task",
      status: "pending",
    });
    expect(result.current.children[ROOT]).toEqual([CHILD]);
  });

  it("derives short ids for the child session and its task", async () => {
    const { result } = renderHook(() => useChatStreamTree(ROOT));
    await waitFor(() => expect(result.current.nodes[ROOT]).toBeDefined());

    emit(spawnEvent(ROOT));

    // `sess_child00000` → chars 5..11.
    expect(result.current.nodes[CHILD]?.short_id).toBe("child0");
    expect(result.current.nodes[CHILD]?.task_short_id).toBe("abc123");
  });

  it("falls back to the full id when it's too short to slice", async () => {
    const { result } = renderHook(() => useChatStreamTree(ROOT));
    await waitFor(() => expect(result.current.nodes[ROOT]).toBeDefined());

    emit(spawnEvent(ROOT, { child_session_id: "s_1" }));

    expect(result.current.nodes["s_1"]?.short_id).toBe("s_1");
  });

  it("nulls task_short_id when the spawn carries no task", async () => {
    const { result } = renderHook(() => useChatStreamTree(ROOT));
    await waitFor(() => expect(result.current.nodes[ROOT]).toBeDefined());

    emit(spawnEvent(ROOT, { task_id: undefined }));

    expect(result.current.nodes[CHILD]?.task_id).toBeNull();
    expect(result.current.nodes[CHILD]?.task_short_id).toBeNull();
  });

  it("nulls task_short_id when the task id is too short to slice", async () => {
    const { result } = renderHook(() => useChatStreamTree(ROOT));
    await waitFor(() => expect(result.current.nodes[ROOT]).toBeDefined());

    emit(spawnEvent(ROOT, { task_id: "task_1" }));

    expect(result.current.nodes[CHILD]?.task_id).toBe("task_1");
    expect(result.current.nodes[CHILD]?.task_short_id).toBeNull();
  });

  it("uses the agent id as a placeholder label until /tree refetches", async () => {
    // The spawn payload has no agent label or hierarchy.
    const { result } = renderHook(() => useChatStreamTree(ROOT));
    await waitFor(() => expect(result.current.nodes[ROOT]).toBeDefined());

    emit(spawnEvent(ROOT));

    expect(result.current.nodes[CHILD]).toMatchObject({
      agent_label: "agent_ic",
      agent_hierarchy: "ic",
    });
  });

  it("defaults a missing intent to the empty string", async () => {
    const { result } = renderHook(() => useChatStreamTree(ROOT));
    await waitFor(() => expect(result.current.nodes[ROOT]).toBeDefined());

    emit(spawnEvent(ROOT, { intent: undefined }));

    expect(result.current.nodes[CHILD]?.intent).toBe("");
  });

  it("rejects a spawn whose parent isn't in the tree", async () => {
    // Otherwise unrelated sessions on the shared bus would accumulate.
    const { result } = renderHook(() => useChatStreamTree(ROOT));
    await waitFor(() => expect(result.current.nodes[ROOT]).toBeDefined());

    emit(spawnEvent("sess_stranger00"));

    expect(result.current.nodes[CHILD]).toBeUndefined();
    expect(Object.keys(result.current.nodes)).toEqual([ROOT]);
  });

  it("dedupes a repeated spawn for the same child", async () => {
    const { result } = renderHook(() => useChatStreamTree(ROOT));
    await waitFor(() => expect(result.current.nodes[ROOT]).toBeDefined());

    emit(spawnEvent(ROOT));
    emit(spawnEvent(ROOT, { intent: "a different intent" }));

    expect(result.current.children[ROOT]).toEqual([CHILD]);
    expect(result.current.nodes[CHILD]?.intent).toBe("write the tests");
  });

  it("ignores a spawn missing child_session_id or agent_id", async () => {
    const { result } = renderHook(() => useChatStreamTree(ROOT));
    await waitFor(() => expect(result.current.nodes[ROOT]).toBeDefined());

    emit(spawnEvent(ROOT, { child_session_id: undefined }));
    emit(spawnEvent(ROOT, { agent_id: undefined }));

    expect(Object.keys(result.current.nodes)).toEqual([ROOT]);
  });

  it("ignores a session.spawned with no data payload", async () => {
    const { result } = renderHook(() => useChatStreamTree(ROOT));
    await waitFor(() => expect(result.current.nodes[ROOT]).toBeDefined());

    emit({ event: "session.spawned", id: ROOT });

    expect(Object.keys(result.current.nodes)).toEqual([ROOT]);
  });

  it("ignores every event while no root is set", () => {
    const { result } = renderHook(() => useChatStreamTree(undefined));

    emit(spawnEvent(ROOT));
    emit(stepEvent(ROOT));

    expect(result.current).toEqual({ nodes: {}, children: {}, steps: {} });
  });

  it("lets a grandchild attach once its parent has spawned", async () => {
    const { result } = renderHook(() => useChatStreamTree(ROOT));
    await waitFor(() => expect(result.current.nodes[ROOT]).toBeDefined());

    emit(spawnEvent(ROOT));
    emit(spawnEvent(CHILD, { child_session_id: "sess_grand00000" }));

    expect(result.current.children[CHILD]).toEqual(["sess_grand00000"]);
  });
});

describe("useChatStreamTree step events", () => {
  it("accumulates steps per session for any node in the tree", async () => {
    const child = node({ id: CHILD, parent_session_id: ROOT });
    treeMock.mockResolvedValue(treeResponse(node(), [child]));

    const { result } = renderHook(() => useChatStreamTree(ROOT));
    await waitFor(() => expect(result.current.nodes[CHILD]).toBeDefined());

    emit(stepEvent(ROOT, { event_id: "evt_r", content: "root step" }));
    emit(stepEvent(CHILD, { event_id: "evt_c", content: "child step" }));

    expect(result.current.steps[ROOT]?.map((s) => s.content)).toEqual(["root step"]);
    expect(result.current.steps[CHILD]?.map((s) => s.content)).toEqual(["child step"]);
  });

  it("appends in arrival order", async () => {
    const { result } = renderHook(() => useChatStreamTree(ROOT));
    await waitFor(() => expect(result.current.nodes[ROOT]).toBeDefined());

    emit(stepEvent(ROOT, { event_id: "evt_1", content: "one" }));
    emit(stepEvent(ROOT, { event_id: "evt_2", content: "two" }));

    expect(result.current.steps[ROOT]?.map((s) => s.content)).toEqual(["one", "two"]);
  });

  it("dedupes a replayed event_id", async () => {
    const { result } = renderHook(() => useChatStreamTree(ROOT));
    await waitFor(() => expect(result.current.nodes[ROOT]).toBeDefined());

    emit(stepEvent(ROOT, { event_id: "evt_dup" }));
    emit(stepEvent(ROOT, { event_id: "evt_dup" }));

    expect(result.current.steps[ROOT]).toHaveLength(1);
  });

  it("drops steps for a session not in the tree", async () => {
    const { result } = renderHook(() => useChatStreamTree(ROOT));
    await waitFor(() => expect(result.current.nodes[ROOT]).toBeDefined());

    emit(stepEvent("sess_stranger00"));

    expect(result.current.steps).toEqual({});
  });

  it("drops a step that arrives before its session is known, then keeps the next", async () => {
    // Events can beat the /tree response; the hook is tolerant rather
    // than buffering, so the pre-hydration step is simply lost.
    const { result } = renderHook(() => useChatStreamTree(ROOT));
    await waitFor(() => expect(result.current.nodes[ROOT]).toBeDefined());

    emit(stepEvent(CHILD, { event_id: "evt_early" }));
    expect(result.current.steps[CHILD]).toBeUndefined();

    emit(spawnEvent(ROOT));
    emit(stepEvent(CHILD, { event_id: "evt_late" }));

    expect(result.current.steps[CHILD]?.map((s) => s.event_id)).toEqual(["evt_late"]);
  });

  it("ignores an unparseable step without disturbing existing state", async () => {
    const { result } = renderHook(() => useChatStreamTree(ROOT));
    await waitFor(() => expect(result.current.nodes[ROOT]).toBeDefined());

    emit(stepEvent(ROOT, { event_id: "evt_ok" }));
    const before = result.current.steps[ROOT];

    emit(stepEvent(ROOT, { kind: "nonsense" }));
    emit({ event: "something.else", id: ROOT, data: { kind: "agent" } });

    expect(result.current.steps[ROOT]).toBe(before);
  });

  it("keeps a stable object identity across an ignored event", async () => {
    const { result } = renderHook(() => useChatStreamTree(ROOT));
    await waitFor(() => expect(result.current.nodes[ROOT]).toBeDefined());

    const before = result.current;
    emit(stepEvent("sess_stranger00"));

    expect(result.current).toBe(before);
  });
});
