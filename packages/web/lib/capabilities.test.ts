import { describe, expect, it } from "vitest";
import {
  cleanRepoDescription,
  defaultTryGoal,
  formatStars,
  slugify,
} from "./capabilities";

describe("formatStars", () => {
  it("leaves sub-1k counts verbatim", () => {
    expect(formatStars(0)).toBe("0");
    expect(formatStars(7)).toBe("7");
    expect(formatStars(999)).toBe("999");
  });

  it("keeps one decimal between 1k and 10k", () => {
    expect(formatStars(1000)).toBe("1.0k");
    expect(formatStars(1234)).toBe("1.2k");
    expect(formatStars(9499)).toBe("9.5k");
  });

  it("drops the decimal at 10k and above", () => {
    expect(formatStars(10000)).toBe("10k");
    expect(formatStars(18500)).toBe("19k");
    expect(formatStars(140000)).toBe("140k");
  });
});

describe("slugify", () => {
  it("lowercases and collapses punctuation runs into single dashes", () => {
    expect(slugify("Hello, World!")).toBe("hello-world");
    expect(slugify("Agent  SDK -- v2")).toBe("agent-sdk-v2");
  });

  it("trims the dashes a leading/trailing separator would leave", () => {
    expect(slugify("  spaces  ")).toBe("spaces");
    expect(slugify("...dots...")).toBe("dots");
  });

  it("returns empty when nothing sluggable survives", () => {
    expect(slugify("---")).toBe("");
    expect(slugify("")).toBe("");
    expect(slugify("!!!")).toBe("");
  });

  it("replaces non-ascii letters rather than passing them through", () => {
    expect(slugify("Ünïcode")).toBe("n-code");
  });

  it("caps the slug at 64 chars", () => {
    const slug = slugify("a".repeat(70));
    expect(slug).toHaveLength(64);
    expect(slug).toBe("a".repeat(64));
  });
});

describe("cleanRepoDescription", () => {
  it("returns undefined for a missing description", () => {
    expect(cleanRepoDescription(null)).toBeUndefined();
    expect(cleanRepoDescription(undefined)).toBeUndefined();
    expect(cleanRepoDescription("")).toBeUndefined();
  });

  it("returns undefined when only whitespace or decoration is left", () => {
    expect(cleanRepoDescription("   ")).toBeUndefined();
    expect(cleanRepoDescription("🤖")).toBeUndefined();
  });

  it("drops a leading emoji so rows align on text", () => {
    expect(cleanRepoDescription("🤖 Your AI assistant")).toBe("Your AI assistant");
  });

  it("drops a leading gemoji shortcode", () => {
    expect(cleanRepoDescription(":books: Documentation for the SDK")).toBe(
      "Documentation for the SDK",
    );
  });

  it("drops an emoji leader followed by a shortcode", () => {
    expect(cleanRepoDescription("🤖 :books: Docs")).toBe("Docs");
  });

  it("keeps emoji that are not the leader", () => {
    expect(cleanRepoDescription("Ships fast 🚀")).toBe("Ships fast 🚀");
  });

  it("trims surrounding whitespace off an otherwise plain description", () => {
    expect(cleanRepoDescription("  plain text  ")).toBe("plain text");
  });
});

describe("defaultTryGoal", () => {
  const base = { owner: "anthropics", name: "claude-code" };
  const head = "Show me what anthropics/claude-code does and how to use it.";

  it("is the bare head when there is no pattern and no description", () => {
    expect(defaultTryGoal(base)).toBe(head);
    expect(defaultTryGoal({ ...base, description: null })).toBe(head);
    expect(defaultTryGoal({ ...base, description: "   " })).toBe(head);
  });

  it("appends the curated goal_pattern when the learned skill has one", () => {
    expect(defaultTryGoal({ ...base, goal_pattern: "review a diff" })).toBe(
      `${head} Match: review a diff`,
    );
  });

  it("prefers goal_pattern over the repo description", () => {
    // The /capabilities search variant carries both; the curated pattern
    // is the more useful prompt, so the description is dropped.
    expect(
      defaultTryGoal({ ...base, goal_pattern: "review a diff", description: "a CLI" }),
    ).toBe(`${head} Match: review a diff`);
  });

  it("appends a trimmed description as context (the chat repo_card path)", () => {
    expect(defaultTryGoal({ ...base, description: "  an agentic CLI  " })).toBe(
      `${head} Context: an agentic CLI`,
    );
  });

  it("keeps a description of exactly 160 chars whole", () => {
    const desc = "d".repeat(160);
    expect(defaultTryGoal({ ...base, description: desc })).toBe(`${head} Context: ${desc}`);
  });

  it("ellipsizes a description longer than 160 chars at 157", () => {
    const goal = defaultTryGoal({ ...base, description: "d".repeat(200) });
    expect(goal).toBe(`${head} Context: ${"d".repeat(157)}…`);
  });
});
