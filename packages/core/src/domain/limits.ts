/**
 * One clamp for every paginated read in the monorepo.
 *
 * Six modules across two packages had grown their own version of
 * "coerce a caller-supplied `limit` into a sane integer":
 *
 *   - `api/views/{inbox,memory,promotions}.ts` — a byte-identical
 *     `Math.min(Math.max(1, filter.limit ?? DEFAULT), MAX)`
 *   - `api/views/memory-activity.ts` — a private `clampInt(value, min,
 *     max, fallback)`
 *   - `core/adapters/postgres/session-search-repo.ts` — a private
 *     `clamp(value, min, max)`
 *   - `api/tools/find-repo.ts` and `api/routes/find-repo.ts` — the
 *     `Math.min(max, Math.max(min, Math.floor(x)))` nest spelled inline
 *
 * They disagreed on the three edge cases that actually matter — a
 * `NaN`, a fraction, and a value below the floor — so the same `?limit=`
 * meant different things depending on which endpoint read it. This is
 * the union of what they each did, with the one real behavioral
 * difference between them kept as an explicit option rather than
 * silently harmonized (see `belowMin`).
 *
 * Pure and dependency-free, so it lives in `domain/` alongside
 * `format.ts` and is safe to pull into the browser bundle.
 */

export interface ClampLimitOptions {
  /**
   * Returned when the input is absent (`null` / `undefined`) or is not a
   * finite number — `NaN` from an unparseable `?limit=abc`, or an
   * `Infinity`. Every call site already had a default to fall back to;
   * this makes it the single answer for "I can't use what you sent".
   */
  fallback: number;
  /** Smallest accepted value. Defaults to 1 — a `LIMIT 0` read is never what a caller meant. */
  min?: number;
  /** Largest accepted value. Required: an unbounded read is the bug this guards against. */
  max: number;
  /**
   * What a finite value *below* `min` means:
   *
   *   - `"clamp"` (default) — the caller asked for too few, so give them
   *     the floor. What the view and find-repo call sites did, and what
   *     `routes/find-repo.test.ts` pins (`?limit=0` → 1, `?limit=-4` → 1).
   *   - `"fallback"` — the value is nonsense rather than merely small,
   *     so fall back to the default. `getMemoryActivity`'s `weeks`
   *     window does this, and `views/memory-activity.test.ts` pins it
   *     (`weeks: 0` and `weeks: -5` both → 12, not 1).
   *
   * Above `max` always clamps to `max`; no call site wanted otherwise.
   */
  belowMin?: "clamp" | "fallback";
}

/**
 * Coerce a caller-supplied limit into an integer within `[min, max]`.
 *
 * Fractions truncate toward zero (`8.9` → `8`), matching the previous
 * `Math.floor` / `Math.trunc` behavior — they only diverge on negatives,
 * which land below `min` and are resolved by `belowMin` before the
 * rounding is observable.
 */
export function clampLimit(
  value: number | null | undefined,
  opts: ClampLimitOptions,
): number {
  const { fallback, min = 1, max, belowMin = "clamp" } = opts;
  if (value == null || !Number.isFinite(value)) return fallback;
  const n = Math.trunc(value);
  if (n < min) return belowMin === "fallback" ? fallback : min;
  return Math.min(n, max);
}
