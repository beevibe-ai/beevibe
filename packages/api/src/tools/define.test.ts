import { describe, expect, it, vi } from "vitest";
import { MeshCapacityError } from "../mesh/types.js";
import { defineTool, requireEnum, requireStrings, ToolInputError } from "./define.js";
import { toolError } from "./errors.js";

/** Wraps a bare handler so a thrown ToolInputError becomes its envelope. */
function run(
  handler: (input: Record<string, unknown>) => Promise<ReturnType<typeof toolError>>,
  input: Record<string, unknown>,
) {
  return defineTool({
    name: "t",
    description: "d",
    schema: { type: "object" },
    handler,
  }).handler(input);
}

describe("requireStrings", () => {
  it("returns the requested args keyed by name", () => {
    expect(requireStrings({ a: "x", b: "y", c: "z" }, "a", "b")).toEqual({ a: "x", b: "y" });
  });

  it("names a single missing arg in the error", async () => {
    const result = await run(async (input) => {
      requireStrings(input, "agent_id");
      return toolError("unreachable", "");
    }, {});
    expect(result).toEqual({ content: { error: "agent_id required" }, isError: true });
  });

  it("joins several names with ' and ', reproducing the hand-written wording", async () => {
    const result = await run(async (input) => {
      requireStrings(input, "task_id", "feedback");
      return toolError("unreachable", "");
    }, { task_id: "task_1" });
    expect(result).toEqual({
      content: { error: "task_id and feedback required" },
      isError: true,
    });
  });

  it("rejects an empty string as missing", () => {
    expect(() => requireStrings({ a: "" }, "a")).toThrow(ToolInputError);
  });

  it("rejects an absent key as missing", () => {
    expect(() => requireStrings({}, "a")).toThrow(ToolInputError);
  });

  it("coerces a non-string through String(), so a number passes", () => {
    // Deliberate: `String(input.x ?? "")` was the contract at every call
    // site this replaced. A typeof check would have tightened it.
    expect(requireStrings({ a: 5 }, "a")).toEqual({ a: "5" });
  });

  it("treats null and undefined as the empty string, not 'null'", () => {
    expect(() => requireStrings({ a: null }, "a")).toThrow(ToolInputError);
    expect(() => requireStrings({ a: undefined }, "a")).toThrow(ToolInputError);
  });

  it("reports the full name list even when only the last arg is missing", async () => {
    const result = await run(async (input) => {
      requireStrings(input, "negotiation_id", "summary");
      return toolError("unreachable", "");
    }, { negotiation_id: "neg_1", summary: "" });
    expect(result).toEqual({
      content: { error: "negotiation_id and summary required" },
      isError: true,
    });
  });
});

describe("requireEnum", () => {
  const ALLOWED = ["counter", "accept", "reject"] as const;

  it("returns an allowed value", () => {
    expect(requireEnum({ decision: "accept" }, "decision", ALLOWED)).toBe("accept");
  });

  it("lists the allowed values when the arg is not one of them", async () => {
    const result = await run(async (input) => {
      requireEnum(input, "decision", ALLOWED);
      return toolError("unreachable", "");
    }, { decision: "maybe" });
    expect(result).toEqual({
      content: { error: "decision must be one of: counter, accept, reject" },
      isError: true,
    });
  });

  it("rejects a non-string", () => {
    expect(() => requireEnum({ decision: 1 }, "decision", ALLOWED)).toThrow(ToolInputError);
  });

  it("rejects an absent arg", () => {
    expect(() => requireEnum({}, "decision", ALLOWED)).toThrow(ToolInputError);
  });
});

describe("defineTool", () => {
  const spec = {
    name: "my_tool",
    description: "does a thing",
    schema: { type: "object", properties: {} },
  };

  it("passes name, description and schema through untouched", () => {
    const tool = defineTool({ ...spec, handler: async () => ({ content: {} }) });
    expect(tool.name).toBe("my_tool");
    expect(tool.description).toBe("does a thing");
    expect(tool.schema).toEqual({ type: "object", properties: {} });
  });

  it("returns the handler's result when nothing throws", async () => {
    const tool = defineTool({ ...spec, handler: async () => ({ content: { ok: true } }) });
    await expect(tool.handler({})).resolves.toEqual({ content: { ok: true } });
  });

  it("unwraps a ToolInputError to its own envelope", async () => {
    const envelope = { content: { error: "nope" }, isError: true };
    const tool = defineTool({
      ...spec,
      handler: async () => {
        throw new ToolInputError(envelope);
      },
    });
    await expect(tool.handler({})).resolves.toEqual(envelope);
  });

  it("maps an unexpected throw through toolErrorFromThrown by default", async () => {
    const tool = defineTool({
      ...spec,
      handler: async () => {
        throw new Error("boom");
      },
    });
    await expect(tool.handler({})).resolves.toEqual({
      content: { error: "boom" },
      isError: true,
    });
  });

  it("keeps a CodedMeshError's code and meta — the reason the catch exists", async () => {
    // routes/mcp.ts has its own catch-all, but it degrades everything to
    // `{ error: <message> }`. This is what per-handler mapping buys.
    const tool = defineTool({
      ...spec,
      handler: async () => {
        throw new MeshCapacityError("at cap", { agentId: "agent_1", running: 3, cap: 3 });
      },
    });
    const result = await tool.handler({});
    expect(result.isError).toBe(true);
    expect(result.content).toMatchObject({ agentId: "agent_1", running: 3, cap: 3 });
    expect(result.content.error).not.toBe("at cap");
  });

  it("uses a custom onError when one is supplied", async () => {
    const onError = vi.fn(() => toolError("watch_error", "mapped"));
    const tool = defineTool({
      ...spec,
      onError,
      handler: async () => {
        throw new Error("boom");
      },
    });
    await expect(tool.handler({})).resolves.toEqual({
      content: { error: "watch_error", message: "mapped" },
      isError: true,
    });
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("does not route a ToolInputError through a custom onError", async () => {
    const onError = vi.fn(() => toolError("wrong", "wrong"));
    const envelope = { content: { error: "id required" }, isError: true };
    const tool = defineTool({
      ...spec,
      onError,
      handler: async () => {
        throw new ToolInputError(envelope);
      },
    });
    await expect(tool.handler({})).resolves.toEqual(envelope);
    expect(onError).not.toHaveBeenCalled();
  });

  it("catches a synchronous throw as well as a rejected promise", async () => {
    const tool = defineTool({
      ...spec,
      handler: () => {
        throw new Error("sync boom");
      },
    });
    await expect(tool.handler({})).resolves.toEqual({
      content: { error: "sync boom" },
      isError: true,
    });
  });
});
