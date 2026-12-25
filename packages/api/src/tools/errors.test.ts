import { describe, expect, it } from "vitest";
import {
  CannotNegotiateWithIcError,
  MeshCapacityError,
  MeshMaxRoundsError,
} from "../mesh/types.js";
import { guardToolErrors, toolError, toolErrorFromThrown } from "./errors.js";
import type { AgentTool } from "./types.js";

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

describe("guardToolErrors", () => {
  const ok: AgentTool = {
    name: "ok_tool",
    description: "",
    schema: {},
    handler: async (input) => ({ content: { echoed: input.x } }),
  };

  it("passes a successful result through untouched", async () => {
    const guarded = guardToolErrors(ok);
    expect(await guarded.handler({ x: 1 })).toEqual({ content: { echoed: 1 } });
  });

  it("keeps name, description and schema", () => {
    const guarded = guardToolErrors(ok);
    expect(guarded.name).toBe("ok_tool");
    expect(guarded.schema).toBe(ok.schema);
  });

  it("envelopes a thrown Error instead of letting it escape", async () => {
    const guarded = guardToolErrors({
      ...ok,
      handler: async () => {
        throw new Error("boom");
      },
    });
    expect(await guarded.handler({})).toEqual({
      content: { error: "boom" },
      isError: true,
    });
  });

  it("preserves a CodedMeshError's code and meta via the default mapper", async () => {
    const guarded = guardToolErrors({
      ...ok,
      handler: async () => {
        throw new MeshCapacityError("at capacity", {
          agentId: "a1",
          running: 3,
          cap: 3,
        });
      },
    });
    const result = await guarded.handler({});
    expect(result.isError).toBe(true);
    expect(result.content.error).toBe("MESH_CAPACITY_EXCEEDED");
    expect(result.content.cap).toBe(3);
    expect(result.content.agentId).toBe("a1");
  });

  it("uses a supplied mapper in place of the default", async () => {
    const guarded = guardToolErrors(
      {
        ...ok,
        handler: async () => {
          throw new Error("nope");
        },
      },
      () => toolError("custom_code", "mapped"),
    );
    expect(await guarded.handler({})).toEqual({
      content: { error: "custom_code", message: "mapped" },
      isError: true,
    });
  });

  // An unguarded handler would reject the promise, which escapes into the
  // MCP transport as a protocol-level failure rather than a tool result
  // the calling agent can read and branch on.
  it("catches a rejection, not just a synchronous throw", async () => {
    const guarded = guardToolErrors({
      ...ok,
      handler: () => Promise.reject(new Error("async boom")),
    });
    expect(await guarded.handler({})).toEqual({
      content: { error: "async boom" },
      isError: true,
    });
  });
});
