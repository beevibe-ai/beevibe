/**
 * Tests for `parseRepoUrl` — the single repo-URL parse the capability
 * surfaces share. The three hand-rolled copies it replaced each had their
 * own fallback behavior for a malformed URL, so the cases below pin the
 * shape-tolerance those call sites were relying on.
 */
import { describe, it, expect } from "vitest";
import { parseRepoUrl } from "./capabilities";

describe("parseRepoUrl", () => {
  it("splits a canonical repo URL into owner, name and slug", () => {
    expect(parseRepoUrl("https://github.com/jsvine/pdfplumber")).toEqual({
      owner: "jsvine",
      name: "pdfplumber",
      slug: "jsvine/pdfplumber",
    });
  });

  it("stops at the repo root, ignoring deeper path segments", () => {
    expect(parseRepoUrl("https://github.com/jsvine/pdfplumber/blob/main/README.md")).toEqual({
      owner: "jsvine",
      name: "pdfplumber",
      slug: "jsvine/pdfplumber",
    });
  });

  it("reports the owner as the name when there is no repo segment", () => {
    // Preserves the old `parts[1] ?? parts[0]` fallback: an owner-only URL
    // still renders a label rather than an empty row.
    expect(parseRepoUrl("https://github.com/jsvine")).toEqual({
      owner: "jsvine",
      name: "jsvine",
      slug: "jsvine",
    });
  });

  it("treats an already-stripped owner/name pair as parsed", () => {
    expect(parseRepoUrl("jsvine/pdfplumber")).toEqual({
      owner: "jsvine",
      name: "pdfplumber",
      slug: "jsvine/pdfplumber",
    });
  });

  it("does not throw on an empty string", () => {
    expect(parseRepoUrl("")).toEqual({ owner: "", name: "", slug: "" });
  });

  it("leaves a non-GitHub URL alone rather than throwing", () => {
    // The prefix replace is a no-op, so the segments come from the raw URL.
    // Nothing downstream promises a meaningful label here — only that
    // rendering such a row does not crash the page.
    const parts = parseRepoUrl("https://gitlab.com/owner/repo");
    expect(parts.owner).toBe("https:");
    expect(parts.name).toBe("");
  });
});
