/**
 * Coercion of raw MCP tool input, in one place.
 *
 * `AgentTool.handler` receives `Record<string, unknown>` — the arguments
 * an MCP client sent, unvalidated. The JSON Schema on the tool declares
 * what *should* arrive, but nothing enforces it at runtime, so every
 * handler re-narrows each field by hand. Four shapes were written out
 * across `hierarchy.ts`, `mesh.ts` and `find-repo.ts`:
 *
 *   - `String(input.x ?? "")` — the required string, 26 call sites.
 *   - `typeof input.x === "string" ? input.x : undefined` — the optional
 *     string, 14 call sites.
 *   - `typeof input.x === "string" && input.x ? input.x : undefined` —
 *     the optional string that treats "" as absent, 3 call sites.
 *   - `input.x && typeof input.x === "object" ? (input.x as Record<…>)
 *     : undefined` — the optional object, 2 byte-identical call sites.
 *
 * These are deliberately permissive rather than strict validators: the
 * existing behavior is to coerce whatever arrived and let the service
 * layer reject it, and a tool that started 400ing on a number where it
 * used to stringify would be a wire-contract change. `requiredString`
 * therefore keeps `String()` semantics — a number argument stringifies,
 * exactly as before.
 */

/**
 * A required string argument. Absent, null and undefined all collapse to
 * `""`, which call sites test for and reject with their own error code —
 * the codes are not uniform across tools (`task_id required`, `query
 * must be a non-empty string`, …) and agents branch on them, so this
 * returns the value rather than erroring.
 *
 * `trim` matches the call sites that trimmed before testing emptiness,
 * so a whitespace-only argument reads as absent there and only there.
 */
export function requiredString(
  input: Record<string, unknown>,
  key: string,
  opts: { trim?: boolean } = {},
): string {
  const raw = String(input[key] ?? "");
  return opts.trim ? raw.trim() : raw;
}

/**
 * An optional string argument: present and of type string, or
 * `undefined`. A non-string (number, object) reads as absent rather than
 * stringifying — which is what every optional call site already did.
 *
 * `nonEmpty` additionally treats `""` as absent. Three call sites wanted
 * that (`repo_url`, `task_id` and `counter_proposal`, where an empty
 * string and a missing field mean the same thing downstream); the rest
 * pass `""` through, so it is opt-in.
 */
export function optionalString(
  input: Record<string, unknown>,
  key: string,
  opts: { nonEmpty?: boolean } = {},
): string | undefined {
  const raw = input[key];
  if (typeof raw !== "string") return undefined;
  if (opts.nonEmpty && !raw) return undefined;
  return raw;
}

/**
 * An optional object argument (a `metadata` / `filters` blob), narrowed
 * to `Record<string, unknown>`.
 *
 * Note the `raw &&` guard is load-bearing and was present in both
 * copies: `typeof null === "object"`, so without it an explicit
 * `"metadata": null` would be forwarded to the repository as an object
 * and written to the JSONB column as a null row value rather than being
 * omitted from the patch.
 *
 * An array passes this guard, since `typeof [] === "object"`. Both
 * copies admitted one and the JSONB column takes it, so that is
 * preserved rather than tightened here — rejecting it would be a
 * behavior change on a wire contract, not a refactor.
 */
export function optionalObject(
  input: Record<string, unknown>,
  key: string,
): Record<string, unknown> | undefined {
  const raw = input[key];
  if (!raw || typeof raw !== "object") return undefined;
  return raw as Record<string, unknown>;
}

/**
 * An optional array-of-strings argument, with non-string members
 * dropped. Both call sites (`open_questions` on `add_to_escalation` and
 * on `escalate_to_human`) wrote the same
 * `Array.isArray(x) ? (x as string[]).filter(…) : undefined`.
 */
export function optionalStringArray(
  input: Record<string, unknown>,
  key: string,
): string[] | undefined {
  const raw = input[key];
  if (!Array.isArray(raw)) return undefined;
  return raw.filter((v): v is string => typeof v === "string");
}
