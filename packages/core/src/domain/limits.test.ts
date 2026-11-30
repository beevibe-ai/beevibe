import { describe, expect, it } from "vitest";
import { clampLimit } from "./limits.js";

describe("clampLimit", () => {
  const opts = { fallback: 50, max: 200 } as const;

  it.each([
    ["passes an in-range value through", 7, 7],
    ["clamps above the max", 9999, 200],
    ["accepts the max boundary", 200, 200],
    ["accepts the default min", 1, 1],
    ["clamps below the min", 0, 1],
    ["clamps a negative", -4, 1],
    ["truncates a fraction", 3.9, 3],
  ])("%s", (_label, input, expected) => {
    expect(clampLimit(input, opts)).toBe(expected);
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
  ])("falls back when the input is %s", (_label, input) => {
    expect(clampLimit(input, opts)).toBe(50);
  });

  it("honors an explicit min", () => {
    expect(clampLimit(2, { fallback: 10, min: 5, max: 20 })).toBe(5);
  });

  describe('belowMin: "fallback"', () => {
    const windowOpts = { fallback: 12, max: 52, belowMin: "fallback" } as const;

    it.each([
      ["zero", 0],
      ["negative", -5],
    ])("returns the fallback for %s rather than the min", (_label, input) => {
      expect(clampLimit(input, windowOpts)).toBe(12);
    });

    it("still clamps above the max", () => {
      expect(clampLimit(999, windowOpts)).toBe(52);
    });

    it("still truncates an in-range fraction", () => {
      expect(clampLimit(8.9, windowOpts)).toBe(8);
    });
  });
});
