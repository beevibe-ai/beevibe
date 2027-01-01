import { describe, expect, it } from "vitest";
import {
  chainToMessages,
  failureMessageFor,
  groupIntoConversations,
  type ChatSession,
} from "./chat.js";

function makeSession(overrides: Partial<ChatSession> & Pick<ChatSession, "id">): ChatSession {
  return {
    intent: "test",
    status: "succeeded",
    created_at: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  };
}

describe("groupIntoConversations", () => {
  it("returns empty array for empty input", () => {
    expect(groupIntoConversations([])).toEqual([]);
  });

  it("places a single session in its own chain with itself as head", () => {
    const s = makeSession({ id: "sess_a" });
    const chains = groupIntoConversations([s]);
    expect(chains).toHaveLength(1);
    expect(chains[0]?.head_id).toBe("sess_a");
    expect(chains[0]?.sessions.map((x) => x.id)).toEqual(["sess_a"]);
  });

  it("walks prior_session_id pointers to find the chain head", () => {
    const head = makeSession({
      id: "sess_head",
      created_at: new Date("2026-01-01T10:00:00Z"),
    });
    const middle = makeSession({
      id: "sess_mid",
      prior_session_id: "sess_head",
      created_at: new Date("2026-01-01T10:01:00Z"),
    });
    const tail = makeSession({
      id: "sess_tail",
      prior_session_id: "sess_mid",
      created_at: new Date("2026-01-01T10:02:00Z"),
    });
    const chains = groupIntoConversations([tail, middle, head]);
    expect(chains).toHaveLength(1);
    expect(chains[0]?.head_id).toBe("sess_head");
    // Sorted oldest-first within the chain.
    expect(chains[0]?.sessions.map((s) => s.id)).toEqual([
      "sess_head",
      "sess_mid",
      "sess_tail",
    ]);
  });

  it("treats orphan sessions (parent outside the input set) as their own chain head", () => {
    // Common case: history pagination cuts the chain mid-way. We
    // surface the fragment instead of dropping it.
    const orphan = makeSession({
      id: "sess_orphan",
      prior_session_id: "sess_outside_window",
    });
    const chains = groupIntoConversations([orphan]);
    expect(chains).toHaveLength(1);
    expect(chains[0]?.head_id).toBe("sess_orphan");
  });

  it("bails with a cycle member as head when prior_session_id forms a loop", () => {
    // A cycle (data corruption only) used to recurse unbounded.
    const a = makeSession({ id: "sess_a", prior_session_id: "sess_b" });
    const b = makeSession({ id: "sess_b", prior_session_id: "sess_a" });
    const chains = groupIntoConversations([a, b]);
    expect(chains).toHaveLength(1);
    expect(["sess_a", "sess_b"]).toContain(chains[0]?.head_id);
    expect(chains[0]?.sessions).toHaveLength(2);
  });

  it("orders chains newest-first by latest activity", () => {
    const oldChain = makeSession({
      id: "sess_old_head",
      created_at: new Date("2026-01-01T00:00:00Z"),
    });
    const newChain = makeSession({
      id: "sess_new_head",
      created_at: new Date("2026-01-02T00:00:00Z"),
    });
    const chains = groupIntoConversations([oldChain, newChain]);
    expect(chains.map((c) => c.head_id)).toEqual(["sess_new_head", "sess_old_head"]);
  });

  it("groups multiple independent chains correctly", () => {
    const a1 = makeSession({ id: "sess_a1" });
    const a2 = makeSession({
      id: "sess_a2",
      prior_session_id: "sess_a1",
      created_at: new Date("2026-01-01T01:00:00Z"),
    });
    const b1 = makeSession({
      id: "sess_b1",
      created_at: new Date("2026-01-01T02:00:00Z"),
    });
    const chains = groupIntoConversations([a1, a2, b1]);
    expect(chains).toHaveLength(2);
    expect(chains.map((c) => c.head_id).sort()).toEqual(["sess_a1", "sess_b1"]);
  });
});

describe("failureMessageFor", () => {
  it("returns the error string verbatim for normal failures", () => {
    const out = failureMessageFor({ error: "ENOMEM: out of memory" });
    expect(out).toBe("ENOMEM: out of memory");
  });

  it("falls back to result_summary when error is a bareCliExitMessage", () => {
    const out = failureMessageFor({
      error: "CLI exited with code 137",
      result_summary: "Killed by OOM.",
    });
    expect(out).toBe("Killed by OOM.");
  });

  it("rewrites the daemon's runtime-missing throw to a user-actionable message", () => {
    const out = failureMessageFor({
      error: "No runtime registered for dispatch payload type 'claude'",
    });
    expect(out).toContain("This conversation is pinned to the claude runtime");
    expect(out).toContain("beevibe-daemon sync");
    expect(out).toContain("new chat");
    // The friendly message should NOT include the raw "No runtime registered…"
    // wording — that's an internal detail the user doesn't need to see.
    expect(out).not.toContain("No runtime registered");
  });

  it("preserves the runtime-missing rewrite even when result_summary is non-empty", () => {
    const out = failureMessageFor({
      error: "No runtime registered for dispatch payload type 'codex'",
      result_summary: "Codex completed.",
    });
    expect(out).toContain("pinned to the codex runtime");
  });

  it("returns the daemon-log pointer when neither field is informative", () => {
    const out = failureMessageFor({
      error: "CLI exited with code 1",
      result_summary: "CLI exited with code 1",
    });
    expect(out).toContain("beevibe-daemon start");
  });

  it("returns the daemon-log pointer when both fields are empty", () => {
    const out = failureMessageFor({});
    expect(out).toContain("beevibe-daemon start");
  });
});

describe("chainToMessages", () => {
  it("pushes a normal turn as user + agent bubbles", () => {
    const s = makeSession({
      id: "sess_u1",
      intent: "ship it",
      status: "succeeded",
      result_summary: "shipped",
    });
    const out = chainToMessages({ head_id: s.id, sessions: [s] });
    expect(out.map((m) => m.role)).toEqual(["user", "agent"]);
    expect(out[0]?.content).toBe("ship it");
    expect(out[1]?.content).toBe("shipped");
  });

  it("emits a system message for a <system-wake>-wrapped intent (wrap + 'Decide next steps.' stripped)", () => {
    const s = makeSession({
      id: "sess_wake",
      intent:
        "<system-wake>\n1 tasks completed:\n  - X — done. Result: ok\nDecide next steps.\n</system-wake>",
      status: "succeeded",
      result_summary: "Acknowledged.",
    });
    const out = chainToMessages({ head_id: s.id, sessions: [s] });
    expect(out.map((m) => m.role)).toEqual(["system", "agent"]);
    expect(out[0]?.content).toBe(
      "1 tasks completed:\n  - X — done. Result: ok",
    );
    expect(out[0]?.session_id).toBe("sess_wake");
    expect(out[1]?.content).toBe("Acknowledged.");
  });

  it("emits only the system message for a pending wake (no agent reply yet)", () => {
    // Streaming scenario: wake session was just inserted by the trigger
    // and the agent is currently running. The system message must surface
    // so the user can see what triggered the imminent reply.
    const s = makeSession({
      id: "sess_wake",
      intent:
        "<system-wake>\n2 tasks completed:\n  - A — done\n  - B — done\nDecide next steps.\n</system-wake>",
      status: "running",
      result_summary: undefined,
    });
    const out = chainToMessages({ head_id: s.id, sessions: [s] });
    expect(out.map((m) => m.role)).toEqual(["system"]);
    expect(out[0]?.content).toContain("2 tasks completed:");
    expect(out[0]?.content).not.toContain("Decide next steps.");
    expect(out[0]?.content).not.toContain("<system-wake>");
  });

  it("mixed chain: system messages alongside normal user/agent turns", () => {
    const turn1 = makeSession({
      id: "sess_1",
      intent: "ship it",
      result_summary: "Dispatched A, B.",
      status: "succeeded",
    });
    const wake = makeSession({
      id: "sess_wake",
      intent:
        "<system-wake>\n2 tasks completed:\n  - A — done\n  - B — done\nDecide next steps.\n</system-wake>",
      result_summary: "Both done; running tests.",
      status: "succeeded",
    });
    const out = chainToMessages({ head_id: turn1.id, sessions: [turn1, wake] });
    expect(out.map((m) => m.role)).toEqual(["user", "agent", "system", "agent"]);
    expect(out[0]?.content).toBe("ship it");
    expect(out[1]?.content).toBe("Dispatched A, B.");
    expect(out[2]?.content).toContain("2 tasks completed:");
    expect(out[3]?.content).toBe("Both done; running tests.");
  });

  /**
   * A failed turn renders through `failureMessageFor` and short-circuits
   * the summary branch below it — so a failed session that nonetheless
   * carries a result_summary still shows the failure, not the summary.
   */
  it("renders a failed turn through failureMessageFor", () => {
    const s = makeSession({
      id: "sess_fail",
      intent: "ship it",
      status: "failed",
      error: "permission denied writing workspace",
    });
    const out = chainToMessages({ head_id: s.id, sessions: [s] });
    expect(out.map((m) => m.role)).toEqual(["user", "agent"]);
    expect(out[1]?.content).toBe("permission denied writing workspace");
    expect(out[1]?.session_id).toBe("sess_fail");
  });

  it("prefers the failure message over a result_summary on a failed turn", () => {
    const s = makeSession({
      id: "sess_fail2",
      status: "failed",
      error: "disk full",
      result_summary: "partially done",
    });
    const out = chainToMessages({ head_id: s.id, sessions: [s] });
    expect(out).toHaveLength(2);
    expect(out[1]?.content).toBe("disk full");
  });

  it("falls back to the daemon-log pointer for a failed turn with no detail", () => {
    const s = makeSession({ id: "sess_fail3", status: "failed" });
    const out = chainToMessages({ head_id: s.id, sessions: [s] });
    expect(out[1]?.content).toContain("beevibe-daemon start");
  });

  it("emits a failure bubble for a failed system-wake turn", () => {
    const s = makeSession({
      id: "sess_wake_fail",
      intent: "<system-wake>\n1 tasks completed\nDecide next steps.\n</system-wake>",
      status: "failed",
      error: "runtime gone",
    });
    const out = chainToMessages({ head_id: s.id, sessions: [s] });
    expect(out.map((m) => m.role)).toEqual(["system", "agent"]);
    expect(out[1]?.content).toBe("runtime gone");
  });

  it("preserves a 'Wake reason:' prefix in the system message", () => {
    const s = makeSession({
      id: "sess_wake",
      intent:
        "<system-wake>\nWake reason: deploy progress check\n\n1 tasks completed:\n  - X — done\nDecide next steps.\n</system-wake>",
      status: "succeeded",
      result_summary: "ack",
    });
    const out = chainToMessages({ head_id: s.id, sessions: [s] });
    const system = out.find((m) => m.role === "system");
    expect(system?.content.startsWith("Wake reason: deploy progress check")).toBe(true);
  });
});
