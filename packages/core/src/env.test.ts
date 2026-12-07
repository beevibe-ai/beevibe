import { describe, expect, it } from "vitest";
import { readPositiveInt, resolveMcpServerUrl } from "./env.js";

describe("resolveMcpServerUrl", () => {
  it("prefers an explicit BEEVIBE_MCP_SERVER_URL", () => {
    expect(
      resolveMcpServerUrl({
        BEEVIBE_MCP_SERVER_URL: "https://api.example.com/mcp",
        RAILWAY_PUBLIC_DOMAIN: "ignored.up.railway.app",
      }),
    ).toBe("https://api.example.com/mcp");
  });

  it("derives the url from RAILWAY_PUBLIC_DOMAIN so a one-click deploy needs no config", () => {
    expect(resolveMcpServerUrl({ RAILWAY_PUBLIC_DOMAIN: "beevibe.up.railway.app" })).toBe(
      "https://beevibe.up.railway.app/mcp",
    );
  });

  it("returns undefined when neither var is set", () => {
    expect(resolveMcpServerUrl({})).toBeUndefined();
  });

  // A stray `BEEVIBE_MCP_SERVER_URL=` line in .env arrives as "". Falling
  // through to the Railway domain is better than handing bootstrap an empty
  // url, so pin that the empty string is not treated as configured.
  it("treats an empty explicit url as unset and falls through to Railway", () => {
    expect(
      resolveMcpServerUrl({
        BEEVIBE_MCP_SERVER_URL: "",
        RAILWAY_PUBLIC_DOMAIN: "beevibe.up.railway.app",
      }),
    ).toBe("https://beevibe.up.railway.app/mcp");
  });

  it("returns undefined when both vars are empty strings", () => {
    expect(
      resolveMcpServerUrl({ BEEVIBE_MCP_SERVER_URL: "", RAILWAY_PUBLIC_DOMAIN: "" }),
    ).toBeUndefined();
  });
});

describe("readPositiveInt", () => {
  it("parses a positive integer", () => {
    expect(readPositiveInt("3001", 1)).toBe(3001);
  });

  it("falls back when the var is missing", () => {
    expect(readPositiveInt(undefined, 3001)).toBe(3001);
  });

  // The whole reason this helper exists: `Number("")` is 0, and a 0 port
  // makes an HTTP server bind a random one. Empty must reach the fallback.
  it("falls back on an empty string rather than yielding 0", () => {
    expect(readPositiveInt("", 3001)).toBe(3001);
  });

  it("falls back on non-numeric input", () => {
    expect(readPositiveInt("not-a-number", 3001)).toBe(3001);
  });

  it("falls back on zero and on negatives", () => {
    expect(readPositiveInt("0", 3001)).toBe(3001);
    expect(readPositiveInt("-5", 3001)).toBe(3001);
  });

  // parseInt stops at the first non-digit, so "30s" is 30 rather than a
  // fallback. That is the existing behavior; pinning it means a switch to
  // a stricter parse is a deliberate edit.
  it("takes the leading digits of a trailing-garbage value", () => {
    expect(readPositiveInt("30s", 1)).toBe(30);
  });

  it("truncates a decimal to its integer part", () => {
    expect(readPositiveInt("2.9", 1)).toBe(2);
  });

  it("ignores surrounding whitespace", () => {
    expect(readPositiveInt("  42  ", 1)).toBe(42);
  });

  it("falls back on Infinity, which is numeric but not a finite port", () => {
    expect(readPositiveInt("Infinity", 3001)).toBe(3001);
  });
});
