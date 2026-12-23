import { describe, expect, it } from "vitest";
import { clampLimit } from "./limits.js";

const BOUNDS = { fallback: 50, max: 200 };

describe("clampLimit", () => {
  it("passes an in-range value through", () => {
    expect(clampLimit(75, BOUNDS)).toBe(75);
  });

  it("falls back when no limit was supplied", () => {
    expect(clampLimit(undefined, BOUNDS)).toBe(50);
  });

  it("caps at max", () => {
    expect(clampLimit(5000, BOUNDS)).toBe(200);
  });

  it("raises to the floor rather than returning zero rows", () => {
    expect(clampLimit(0, BOUNDS)).toBe(1);
    expect(clampLimit(-10, BOUNDS)).toBe(1);
  });

  it("honours an explicit min", () => {
    expect(clampLimit(1, { ...BOUNDS, min: 10 })).toBe(10);
  });

  // The three copies this replaced did `Math.min(Math.max(1, v), max)`, which
  // is NaN for a NaN input — `LIMIT NaN` rather than a usable page size. They
  // only looked safe because each route filtered non-finite values first.
  it("falls back on NaN instead of propagating it", () => {
    expect(clampLimit(Number.NaN, BOUNDS)).toBe(50);
  });

  it("falls back on Infinity instead of propagating it", () => {
    expect(clampLimit(Number.POSITIVE_INFINITY, BOUNDS)).toBe(50);
    expect(clampLimit(Number.NEGATIVE_INFINITY, BOUNDS)).toBe(50);
  });

  // A limit is a ceiling, so a fractional request truncates down. The old
  // copies passed 2.5 through untouched and it reached SQL as `LIMIT 2.5`.
  it("truncates a fractional limit downwards", () => {
    expect(clampLimit(2.9, BOUNDS)).toBe(2);
    expect(clampLimit(2.1, BOUNDS)).toBe(2);
  });

  it("is total — every input lands in [min, max] or on the fallback", () => {
    const inputs = [undefined, Number.NaN, Infinity, -Infinity, -1, 0, 1, 2.5, 199, 200, 1e9];
    for (const input of inputs) {
      const out = clampLimit(input, BOUNDS);
      expect(Number.isInteger(out)).toBe(true);
      expect(out).toBeGreaterThanOrEqual(1);
      expect(out).toBeLessThanOrEqual(200);
    }
  });
});
