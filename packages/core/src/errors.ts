/**
 * The two shapes every `catch` block in this monorepo needs from an
 * `unknown`: a string to log or put on the wire, and a real `Error` to
 * rethrow or stash.
 *
 * Both were written out inline — `err instanceof Error ? err.message :
 * String(err)` appeared in ~40 files across api, core, daemon and
 * scheduler, and two api modules had already grown a private `errMsg` for
 * it. Narrowing is identical everywhere, so it lives here once.
 */

/**
 * The human-readable message for a caught value.
 *
 * Non-`Error` throws (a string, a rejected plain object, `undefined`) go
 * through `String()` rather than being dropped — a lossy rendering still
 * beats "[unknown error]" when something throws a bare string.
 *
 * For `console.error`-style logging of a value that might be a structured
 * non-`Error`, pass the raw value instead: the inspector output is more
 * use there than `"[object Object]"`.
 */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The first line of {@link errorMessage}, capped at `maxLength` (default
 * 200). For places that surface a failure in a single-line UI slot or a
 * JSON field, where a multi-line stack-ish message would blow the layout.
 */
export function errorSummary(err: unknown, maxLength = 200): string {
  return errorMessage(err).split("\n")[0]!.slice(0, maxLength);
}

/**
 * A real `Error` for a caught value, so callers can rethrow it, stash it,
 * or read `.stack`. An `Error` passes through untouched — wrapping it
 * would bury the original stack.
 */
export function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}
