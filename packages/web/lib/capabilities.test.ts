/**
 * These helpers exist specifically to keep four capability surfaces from
 * drifting (see the module header), so the tests pin the exact output each
 * surface renders rather than just "something non-empty".
 */
import { describe, expect, it } from "vitest";
import { cleanRepoDescription, defaultTryGoal, formatStars, slugify } from "./capabilities";

describe("formatStars", () => {
  it.each([
    [0, "0"],
    [1, "1"],
    [999, "999"],
  ])("leaves %i below a thousand verbatim", (n, expected) => {
    expect(formatStars(n)).toBe(expected);
  });

  it.each([
    [1000, "1.0k"],
    [1234, "1.2k"],
    [9999, "10.0k"],
  ])("gives %i one decimal place under ten thousand", (n, expected) => {
    expect(formatStars(n)).toBe(expected);
  });

  it.each([
    [10000, "10k"],
    [18500, "19k"],
    [123456, "123k"],
  ])("drops the decimal for %i at ten thousand and up", (n, expected) => {
    expect(formatStars(n)).toBe(expected);
  });
});

describe("slugify", () => {
  it("lowercases and hyphenates", () => {
    expect(slugify("Hello World")).toBe("hello-world");
  });

  it("collapses a run of non-alphanumerics into one hyphen", () => {
    expect(slugify("foo___bar  !! baz")).toBe("foo-bar-baz");
  });

  it("trims leading and trailing hyphens", () => {
    expect(slugify("  !hello!  ")).toBe("hello");
  });

  it("keeps digits", () => {
    expect(slugify("Next.js 14")).toBe("next-js-14");
  });

  it("caps the result at 64 characters", () => {
    const slug = slugify("a".repeat(100));
    expect(slug).toHaveLength(64);
  });

  it("returns an empty string when nothing survives", () => {
    expect(slugify("!!! ???")).toBe("");
  });
});

describe("cleanRepoDescription", () => {
  it.each([[null], [undefined], [""]])("returns undefined for %p", (desc) => {
    expect(cleanRepoDescription(desc)).toBeUndefined();
  });

  it("strips a leading emoji", () => {
    expect(cleanRepoDescription("🤖 Your AI assistant")).toBe("Your AI assistant");
  });

  it("strips a run of leading emoji and spaces", () => {
    expect(cleanRepoDescription("🚀 ✨  Fast builds")).toBe("Fast builds");
  });

  it("strips a leading gemoji shortcode", () => {
    expect(cleanRepoDescription(":books: Documentation")).toBe("Documentation");
  });

  it("leaves an emoji that is not in the lead position", () => {
    expect(cleanRepoDescription("Builds fast 🚀")).toBe("Builds fast 🚀");
  });

  it("leaves a shortcode that is not in the lead position", () => {
    expect(cleanRepoDescription("Docs :books: here")).toBe("Docs :books: here");
  });

  it("trims surrounding whitespace", () => {
    expect(cleanRepoDescription("   spaced out   ")).toBe("spaced out");
  });

  it("returns undefined when the description was nothing but decoration", () => {
    expect(cleanRepoDescription("🤖")).toBeUndefined();
    expect(cleanRepoDescription("   ")).toBeUndefined();
  });
});

describe("defaultTryGoal", () => {
  const base = { owner: "anthropics", name: "claude-code" };
  const head = "Show me what anthropics/claude-code does and how to use it.";

  it("is just the head when there is no description or pattern", () => {
    expect(defaultTryGoal(base)).toBe(head);
  });

  it("prefers the curated goal_pattern over the description", () => {
    expect(
      defaultTryGoal({ ...base, description: "A CLI", goal_pattern: "debug a failing test" }),
    ).toBe(`${head} Match: debug a failing test`);
  });

  it("appends the description as context when there is no pattern", () => {
    expect(defaultTryGoal({ ...base, description: "An agentic CLI" })).toBe(
      `${head} Context: An agentic CLI`,
    );
  });

  it.each([[null], [undefined], ["   "]])("ignores the %p description", (description) => {
    expect(defaultTryGoal({ ...base, description })).toBe(head);
  });

  it("trims a whitespace-padded description before using it", () => {
    expect(defaultTryGoal({ ...base, description: "  An agentic CLI  " })).toBe(
      `${head} Context: An agentic CLI`,
    );
  });

  it("truncates a description over 160 chars with an ellipsis", () => {
    const long = "x".repeat(200);
    const goal = defaultTryGoal({ ...base, description: long });
    expect(goal).toBe(`${head} Context: ${"x".repeat(157)}…`);
  });

  it("leaves a description of exactly 160 chars intact", () => {
    const exact = "y".repeat(160);
    expect(defaultTryGoal({ ...base, description: exact })).toBe(`${head} Context: ${exact}`);
  });
});
