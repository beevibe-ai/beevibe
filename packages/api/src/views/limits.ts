/**
 * Row-limit policy for the list views and the routes that feed them.
 *
 * The same concern was spread across six places with three different answers
 * for the awkward inputs:
 *
 *   - `inbox`, `memory` and `promotions` each carried a byte-identical
 *     `Math.min(Math.max(1, filter.limit ?? DEFAULT_LIMIT), MAX_LIMIT)`.
 *     `Math.max(1, NaN)` is `NaN` and `Math.min(NaN, max)` is `NaN`, so that
 *     guard did not actually defend against a non-numeric limit — it only
 *     looked load-bearing because each route happened to filter non-finite
 *     values out first. Fractional values passed straight through, so
 *     `?limit=2.5` reached SQL as `LIMIT 2.5`.
 *   - `GET /inbox` and `GET /activity` each wrote out the same
 *     parse-then-range-check, and each restated its ceiling as a literal
 *     (`200`, `100`) — in `/inbox`'s case duplicating the `MAX_LIMIT = 200`
 *     that `views/inbox.ts` already declared, free to drift apart.
 *
 * Two functions rather than one, because the layers genuinely want different
 * things and the difference is observable on the wire:
 *
 *   - {@link resolveLimitParam} is the *route* rule: an out-of-band value
 *     resolves to the default rather than clamping to the edge, so
 *     `?limit=201` on `/inbox` returns 50 rows and not 200. That is the
 *     existing contract, asserted in `routes/view.test.ts`.
 *   - {@link clampLimit} is the *view* rule: clamp into range. It is the
 *     inner guard for callers that do not come through an HTTP route, so it
 *     saturates rather than discarding what the caller asked for.
 *
 * Both are total: every input, `undefined` / `NaN` / `Infinity` included,
 * yields an integer within bounds.
 */

export interface LimitBounds {
  /** Used for `undefined`, for non-finite input, and (routes) out-of-band input. */
  fallback: number;
  max: number;
  /** Floor for the clamp. Defaults to 1 — a zero-row page is never wanted. */
  min?: number;
}

/** `GET /inbox` + `views/inbox.ts`. */
export const INBOX_LIMIT: LimitBounds = { fallback: 50, max: 200 };

/** `GET /activity` + `views/activity.ts`. */
export const ACTIVITY_LIMIT: LimitBounds = { fallback: 20, max: 100 };

/**
 * Clamp a caller-supplied row limit into `[min, max]`, falling back to
 * `fallback` when there is no usable number.
 *
 * Truncates rather than rounds, so `2.9` is 2 — a limit is a ceiling, and
 * rounding up would hand back more rows than were asked for.
 */
export function clampLimit(value: number | undefined, bounds: LimitBounds): number {
  const { fallback, max, min = 1 } = bounds;
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

/**
 * Read a `?limit=` query param under the route rule: anything absent,
 * unparseable, or outside `[min, max]` resolves to `fallback`.
 *
 * Deliberately *not* `clampLimit`: a request for 5000 rows is treated as a
 * malformed request and answered with the default page, rather than silently
 * served the maximum. Takes the raw `req.query` value so the `typeof` dance
 * lives here too.
 */
export function resolveLimitParam(raw: unknown, bounds: LimitBounds): number {
  const { fallback, max, min = 1 } = bounds;
  if (typeof raw !== "string") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) return fallback;
  return Math.trunc(n);
}
