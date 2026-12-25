/**
 * The list-endpoint `limit` clamp, in one place.
 *
 * `listInbox`, `listMemoryFacts` and `listPromotions` each opened with a
 * byte-identical `Math.min(Math.max(1, filter.limit ?? DEFAULT), MAX)`,
 * and `listActivity` had no clamp at all — its route clamped for it,
 * which meant the only caller that could pass an unbounded limit was any
 * future in-process one.
 *
 * Clamping rather than rejecting is the existing contract on all four:
 * `?limit=0` and `?limit=99999` both answer 200 with a sane page rather
 * than 400. The defaults and ceilings stay per-view — they differ by an
 * order of magnitude (50/200 for inbox, 200/1000 for facts, 100/500 for
 * promotions) because the rows do.
 */
export function clampLimit(
  requested: number | undefined,
  bounds: { fallback: number; max: number },
): number {
  const n = requested ?? bounds.fallback;
  // NaN is the one divergence from the copies: `Math.min(Math.max(1,
  // NaN), max)` is NaN, which all four would have handed to the SQL as
  // the LIMIT. Unreachable from HTTP — `queryNumber` filters non-finite
  // input — but an in-process caller could do it, so it degrades to the
  // default instead. Infinity still clamps to `max` exactly as before.
  if (Number.isNaN(n)) return bounds.fallback;
  // Deliberately not rounded: a fractional `?limit=3.7` reached the SQL
  // unchanged in all four copies, and Postgres coerces it there. Fixing
  // that is a behavior change, not a refactor.
  return Math.min(Math.max(1, n), bounds.max);
}
