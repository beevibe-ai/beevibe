/**
 * The MCP tool error envelope, in one place.
 *
 * Every agent tool reports failure as an `AgentToolResult` with
 * `isError: true` and a `content` object. Two shapes were being
 * hand-rolled across the tool modules:
 *
 *   - `{ error: <code>, message: <human text> }` — a known, named
 *     failure the calling agent can branch on. `watch.ts` had this as a
 *     private `errResult`; most other modules wrote the literal inline.
 *   - `{ error: <message> }` — the catch-all for an unexpected throw.
 *     `mesh.ts` and `hierarchy.ts` each had a private `asError` for it.
 *
 * Note the catch-all puts the human message in `error`, where the coded
 * shape puts a stable code there. That is the existing wire contract on
 * both paths, preserved here rather than harmonized — agents already
 * branch on `error` for the coded tools.
 */

import { CodedMeshError } from "../mesh/types.js";
import type { AgentTool, AgentToolResult } from "./types.js";

/**
 * A named failure: `code` is the stable identifier the agent branches
 * on, `message` is for the human reading the transcript. `extra` merges
 * in structured context (ids, limits) alongside them.
 */
export function toolError(
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): AgentToolResult {
  return { content: { error: code, message, ...extra }, isError: true };
}

/**
 * Envelope for something thrown out of a tool handler.
 *
 * A {@link CodedMeshError} keeps its code and meta — that's the whole
 * point of raising one. Anything else degrades to the catch-all shape,
 * with `extra` carrying whatever context the call site can add (which
 * agent, which request) to an otherwise opaque failure.
 */
export function toolErrorFromThrown(
  err: unknown,
  extra: Record<string, unknown> = {},
): AgentToolResult {
  if (err instanceof CodedMeshError) {
    return {
      content: { error: err.code, ...err.meta, message: err.message },
      isError: true,
    };
  }
  return {
    content: {
      error: err instanceof Error ? err.message : String(err),
      ...extra,
    },
    isError: true,
  };
}

/**
 * Wrap a tool's handler so anything it throws becomes an error envelope
 * instead of escaping into the MCP transport.
 *
 * Every handler in `hierarchy.ts` and `mesh.ts` — 21 of them — had its
 * whole body inside a byte-identical
 * `try { … } catch (err) { return toolErrorFromThrown(err); }`, and
 * `watch.ts` had the same shape over its own `caughtError` mapper. The
 * try/catch is not what varies between tools; the mapper is, so that is
 * the parameter.
 *
 * Applied at the array-building site rather than inside each tool
 * factory: a tool that is never wrapped is then a visible omission at
 * one place, not a missing try/catch buried in a 100-line factory.
 */
export function guardToolErrors(
  tool: AgentTool,
  onThrow: (err: unknown) => AgentToolResult = toolErrorFromThrown,
): AgentTool {
  return {
    ...tool,
    handler: async (input) => {
      try {
        return await tool.handler(input);
      } catch (err) {
        return onThrow(err);
      }
    },
  };
}
