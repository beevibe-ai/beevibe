import { describe, expect, it } from "vitest";
import {
  optionalObject,
  optionalString,
  optionalStringArray,
  requiredString,
} from "./input-args.js";

describe("requiredString", () => {
  it("returns the string when present", () => {
    expect(requiredString({ task_id: "t1" }, "task_id")).toBe("t1");
  });

  it("collapses absent, null and undefined to the empty string", () => {
    expect(requiredString({}, "task_id")).toBe("");
    expect(requiredString({ task_id: null }, "task_id")).toBe("");
    expect(requiredString({ task_id: undefined }, "task_id")).toBe("");
  });

  // The call sites test the result for emptiness and return their own
  // error code; a stringifying coercion is the pre-existing behavior and
  // changing it would alter the wire contract.
  it("stringifies a non-string rather than rejecting it", () => {
    expect(requiredString({ task_id: 42 }, "task_id")).toBe("42");
    expect(requiredString({ task_id: false }, "task_id")).toBe("false");
  });

  it("trims only when asked", () => {
    expect(requiredString({ q: "  hi  " }, "q")).toBe("  hi  ");
    expect(requiredString({ q: "  hi  " }, "q", { trim: true })).toBe("hi");
  });

  it("reads whitespace-only as empty when trimming", () => {
    expect(requiredString({ q: "   " }, "q", { trim: true })).toBe("");
  });
});

describe("optionalString", () => {
  it("returns the string when present", () => {
    expect(optionalString({ url: "https://x" }, "url")).toBe("https://x");
  });

  it("returns undefined when absent", () => {
    expect(optionalString({}, "url")).toBeUndefined();
  });

  // Unlike requiredString, a non-string reads as absent — every optional
  // call site did this, so a number never reaches the repository as a
  // stringified patch value.
  it("reads a non-string as absent rather than stringifying", () => {
    expect(optionalString({ url: 42 }, "url")).toBeUndefined();
    expect(optionalString({ url: null }, "url")).toBeUndefined();
    expect(optionalString({ url: {} }, "url")).toBeUndefined();
  });

  it("passes the empty string through by default", () => {
    expect(optionalString({ url: "" }, "url")).toBe("");
  });

  it("treats the empty string as absent under nonEmpty", () => {
    expect(optionalString({ url: "" }, "url", { nonEmpty: true })).toBeUndefined();
    expect(optionalString({ url: "x" }, "url", { nonEmpty: true })).toBe("x");
  });
});

describe("optionalObject", () => {
  it("narrows a present object", () => {
    expect(optionalObject({ metadata: { a: 1 } }, "metadata")).toEqual({ a: 1 });
  });

  it("returns undefined when absent", () => {
    expect(optionalObject({}, "metadata")).toBeUndefined();
  });

  // typeof null === "object", so without the truthiness guard an explicit
  // null would be forwarded as an object and written to the JSONB column
  // instead of being omitted from the patch.
  it("reads an explicit null as absent", () => {
    expect(optionalObject({ metadata: null }, "metadata")).toBeUndefined();
  });

  it("reads a non-object as absent", () => {
    expect(optionalObject({ metadata: "nope" }, "metadata")).toBeUndefined();
    expect(optionalObject({ metadata: 7 }, "metadata")).toBeUndefined();
  });

  // Both of the copies this replaced admitted an array, and the JSONB
  // column takes one; preserved rather than tightened.
  it("admits an array, as the copies it replaced did", () => {
    expect(optionalObject({ metadata: [1, 2] }, "metadata")).toEqual([1, 2]);
  });
});

describe("optionalStringArray", () => {
  it("returns the array when every member is a string", () => {
    expect(optionalStringArray({ open_questions: ["a", "b"] }, "open_questions")).toEqual([
      "a",
      "b",
    ]);
  });

  it("drops non-string members", () => {
    expect(
      optionalStringArray({ open_questions: ["a", 1, null, "b", {}] }, "open_questions"),
    ).toEqual(["a", "b"]);
  });

  it("returns undefined for a non-array", () => {
    expect(optionalStringArray({}, "open_questions")).toBeUndefined();
    expect(optionalStringArray({ open_questions: "a" }, "open_questions")).toBeUndefined();
  });

  it("returns an empty array for an empty array, not undefined", () => {
    expect(optionalStringArray({ open_questions: [] }, "open_questions")).toEqual([]);
  });
});
