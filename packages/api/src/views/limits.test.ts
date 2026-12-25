import { describe, expect, it } from "vitest";
import { clampLimit } from "./limits.js";

const BOUNDS = { fallback: 50, max: 200 };

describe("clampLimit", () => {
  it("passes an in-range limit through", () => {
    expect(clampLimit(25, BOUNDS)).toBe(25);
  });

  it("falls back when no limit was requested", () => {
    expect(clampLimit(undefined, BOUNDS)).toBe(50);
  });

  // Clamping rather than rejecting is the existing contract: these
  // answer 200 with a sane page, not 400.
  it("raises a below-range limit to 1 rather than erroring", () => {
    expect(clampLimit(0, BOUNDS)).toBe(1);
    expect(clampLimit(-10, BOUNDS)).toBe(1);
  });

  it("caps an above-range limit at max rather than erroring", () => {
    expect(clampLimit(99999, BOUNDS)).toBe(200);
  });

  it("returns the boundary values unchanged", () => {
    expect(clampLimit(1, BOUNDS)).toBe(1);
    expect(clampLimit(200, BOUNDS)).toBe(200);
  });

  // The copies would have handed NaN straight to the SQL as the LIMIT;
  // this is the one deliberate divergence. Infinity clamps as before.
  it("falls back on NaN but still clamps the infinities", () => {
    expect(clampLimit(Number.NaN, BOUNDS)).toBe(50);
    expect(clampLimit(Number.POSITIVE_INFINITY, BOUNDS)).toBe(200);
    expect(clampLimit(Number.NEGATIVE_INFINITY, BOUNDS)).toBe(1);
  });

  // Pinned as a known quirk of the four copies this replaces, not as
  // desirable: Postgres coerces the fractional LIMIT itself.
  it("leaves a fractional limit fractional", () => {
    expect(clampLimit(3.7, BOUNDS)).toBe(3.7);
  });

  it("honours each view's own bounds", () => {
    expect(clampLimit(undefined, { fallback: 200, max: 1000 })).toBe(200);
    expect(clampLimit(750, { fallback: 100, max: 500 })).toBe(500);
  });
});
