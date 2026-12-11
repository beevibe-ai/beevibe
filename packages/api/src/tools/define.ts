/**
 * The tool-handler envelope: the try/catch and the argument checks that
 * every MCP tool in this directory had written out by hand.
 *
 * Two patterns repeated across `hierarchy.ts`, `mesh.ts` and `watch.ts`:
 *
 *   - **The catch.** 23 of the 29 handlers ended in a bare
 *     `catch (err) { return toolErrorFromThrown(err); }` (watch.ts mapped
 *     its service errors with a private `caughtError` instead). This is
 *     not belt-and-braces over the route's own catch-all in
 *     `routes/mcp.ts` — that one degrades everything to
 *     `{ error: <message> }`, losing the code and meta a
 *     {@link CodedMeshError} carries. Per-handler mapping is what keeps
 *     those codes on the wire, so it stays; it just lives in one place.
 *
 *   - **The required-string preamble.** 13 handlers read their arguments
 *     with `String(input.x ?? "")` and then rejected falsy ones with
 *     `{ error: "<names> required" }`. The message was always the field
 *     names joined with " and ", so {@link requireStrings} reproduces
 *     every existing one exactly.
 *
 * Note `requireStrings` keeps the `String(...)` coercion rather than
 * switching to a `typeof` check. They differ: a numeric `5` coerces to
 * `"5"` and passes. That is the existing contract at all 13 call sites,
 * so it is preserved here rather than quietly tightened.
 */

import { toolErrorFromThrown } from "./errors.js";
import type { AgentTool, AgentToolResult } from "./types.js";

/**
 * Thrown by the argument helpers and converted straight back into its
 * envelope by {@link defineTool}, so a handler can validate in one
 * expression instead of a four-line early return.
 *
 * Only ever throw this from inside a `defineTool` handler. Raised
 * anywhere else it escapes to the MCP route's catch-all, which would
 * report the useless placeholder message below instead of `result`.
 */
export class ToolInputError extends Error {
  constructor(readonly result: AgentToolResult) {
    super("tool input rejected");
    this.name = "ToolInputError";
  }
}

/**
 * Read a set of arguments that must each be a non-empty string, in the
 * declaration order the error message uses.
 *
 * Returns them keyed by argument name, so the caller destructures:
 *
 * ```ts
 * const { task_id, feedback } = requireStrings(input, "task_id", "feedback");
 * ```
 *
 * Rejects with `{ error: "task_id and feedback required" }` — the same
 * wording the hand-written checks produced.
 */
export function requireStrings<K extends string>(
  input: Record<string, unknown>,
  ...names: K[]
): Record<K, string> {
  const values = {} as Record<K, string>;
  for (const name of names) {
    values[name] = String(input[name] ?? "");
  }
  if (names.some((name) => !values[name])) {
    throw new ToolInputError({
      content: { error: `${names.join(" and ")} required` },
      isError: true,
    });
  }
  return values;
}

/**
 * Read an argument that must be one of a fixed set of values.
 *
 * Rejects with `{ error: "status must be one of: done, failed, blocked" }`
 * — again the existing wording, so agents branching on the text keep
 * working.
 */
export function requireEnum<T extends string>(
  input: Record<string, unknown>,
  name: string,
  allowed: readonly T[],
): T {
  const value = input[name];
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new ToolInputError({
      content: { error: `${name} must be one of: ${allowed.join(", ")}` },
      isError: true,
    });
  }
  return value as T;
}

export interface ToolSpec {
  name: string;
  description: string;
  /** Raw JSON Schema for the tool's input. Sent verbatim to MCP clients. */
  schema: Record<string, unknown>;
  handler: (input: Record<string, unknown>) => Promise<AgentToolResult>;
  /**
   * Maps anything thrown out of `handler` to an envelope. Defaults to
   * {@link toolErrorFromThrown}, which preserves a `CodedMeshError`'s
   * code and meta. `watch.ts` overrides it to map its own service error
   * classes onto coded envelopes.
   *
   * A {@link ToolInputError} never reaches this — it carries its own
   * envelope and is unwrapped first.
   */
  onError?: (err: unknown) => AgentToolResult;
}

/**
 * Build an {@link AgentTool} whose handler can throw freely: a
 * {@link ToolInputError} becomes its own envelope and anything else goes
 * through `onError`.
 */
export function defineTool(spec: ToolSpec): AgentTool {
  const onError = spec.onError ?? toolErrorFromThrown;
  return {
    name: spec.name,
    description: spec.description,
    schema: spec.schema,
    handler: async (input) => {
      try {
        return await spec.handler(input);
      } catch (err) {
        if (err instanceof ToolInputError) return err.result;
        return onError(err);
      }
    },
  };
}
