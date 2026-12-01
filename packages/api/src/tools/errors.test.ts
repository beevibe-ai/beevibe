import { describe, expect, it } from "vitest";
import {
  CannotNegotiateWithIcError,
  MeshCapacityError,
  MeshMaxRoundsError,
} from "../mesh/types.js";
import {
  toolError,
  toolErrorFrom,
  toolErrorFromThrown,
  toolMessageError,
} from "./errors.js";

describe("toolError", () => {
  it("puts the code in `error` and the human text in `message`", () => {
    expect(toolError("watch_auth", "not your task")).toEqual({
      content: { error: "watch_auth", message: "not your task" },
      isError: true,
    });
  });

  it("merges structured context alongside code and message", () => {
    expect(toolError("watch_validation", "bad mode", { mode: "nope" })).toEqual({
      content: { error: "watch_validation", message: "bad mode", mode: "nope" },
      isError: true,
    });
  });
});

describe("toolErrorFromThrown", () => {
  it("preserves the code and meta of every coded mesh error", () => {
    const coded = [
      new MeshCapacityError("at cap", { agentId: "agent_1", running: 3, cap: 3 }),
      new MeshMaxRoundsError({
        negotiationId: "neg_1",
        rounds_completed: 5,
        max_rounds: 5,
      }),
      new CannotNegotiateWithIcError({ agentId: "agent_2" }),
    ];

    for (const err of coded) {
      const result = toolErrorFromThrown(err);
      expect(result.isError).toBe(true);
      expect(result.content).toMatchObject({
        error: err.code,
        message: err.message,
        ...err.meta,
      });
    }
  });

  it("reports an uncoded Error by its message, in the `error` field", () => {
    expect(toolErrorFromThrown(new Error("boom"))).toEqual({
      content: { error: "boom" },
      isError: true,
    });
  });

  it("stringifies a non-Error throw", () => {
    expect(toolErrorFromThrown("just a string")).toEqual({
      content: { error: "just a string" },
      isError: true,
    });
  });

  it("merges `extra` into the uncoded envelope", () => {
    expect(toolErrorFromThrown(new Error("boom"), { agent_id: "agent_1" })).toEqual({
      content: { error: "boom", agent_id: "agent_1" },
      isError: true,
    });
  });

  it("does not treat a plain object with a `code` as a coded error", () => {
    // Guards the coded branch against duck-typing: pg and node fs errors
    // carry a `code` too, and must not be reported as a mesh code.
    const pgLike = Object.assign(new Error("duplicate key"), { code: "23505" });
    expect(toolErrorFromThrown(pgLike).content).toEqual({ error: "duplicate key" });
  });
});

describe("toolErrorFrom", () => {
  it("keeps the code in `error` and takes the message off the throw", () => {
    expect(toolErrorFrom("update_failed", new Error("block is locked"))).toEqual({
      content: { error: "update_failed", message: "block is locked" },
      isError: true,
    });
  });

  it("stringifies a non-Error throw into the message", () => {
    expect(toolErrorFrom("dispatch_failed", "just a string")).toEqual({
      content: { error: "dispatch_failed", message: "just a string" },
      isError: true,
    });
  });

  it("merges structured context alongside code and message", () => {
    expect(
      toolErrorFrom("repo_run_create_failed", new Error("boom"), { session_id: "ses_1" }),
    ).toEqual({
      content: {
        error: "repo_run_create_failed",
        message: "boom",
        session_id: "ses_1",
      },
      isError: true,
    });
  });

  it("is the coded counterpart of toolErrorFromThrown, not an alias for it", () => {
    // The distinction is the whole reason it exists: agents branch on
    // `error`, so a handler that promises a stable code must not degrade
    // to putting the message there.
    const err = new Error("boom");
    expect(toolErrorFrom("update_failed", err).content).toEqual({
      error: "update_failed",
      message: "boom",
    });
    expect(toolErrorFromThrown(err).content).toEqual({ error: "boom" });
  });
});

describe("toolMessageError", () => {
  it("puts the human text in `error` with no `message` field", () => {
    const result = toolMessageError("agent_id required");
    expect(result).toEqual({
      content: { error: "agent_id required" },
      isError: true,
    });
    expect(result.content).not.toHaveProperty("message");
  });

  it("merges structured context alongside the message", () => {
    expect(toolMessageError("work_product wp_1 not found", { id: "wp_1" })).toEqual({
      content: { error: "work_product wp_1 not found", id: "wp_1" },
      isError: true,
    });
  });

  it("matches the shape toolErrorFromThrown produces for an uncoded throw", () => {
    // Same wire shape, reached deliberately rather than as a degradation —
    // so the two must not drift apart.
    expect(toolMessageError("boom")).toEqual(toolErrorFromThrown(new Error("boom")));
  });
});
