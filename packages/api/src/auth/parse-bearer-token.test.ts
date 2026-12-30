/**
 * Unit tests for the bearer-header parser shared by the two transports that
 * authenticate off `Authorization` — the Express middleware in this
 * directory and the WebSocket upgrade handler in `runtime/ws-server.ts`.
 *
 * Needs no Postgres: the surrounding `middleware.test.ts` is a DB-gated
 * integration suite, so the parsing rules themselves had no runnable
 * coverage. These pin the distinctions the two call sites branch on, which
 * is what makes sharing one parser safe.
 */
import { describe, expect, it } from "vitest";
import { parseBearerToken } from "./middleware.js";

describe("parseBearerToken", () => {
  it("extracts the token from a well-formed header", () => {
    expect(parseBearerToken("Bearer bv_a_abc123")).toBe("bv_a_abc123");
  });

  it("tolerates extra whitespace on either side of the token", () => {
    expect(parseBearerToken("Bearer    bv_d_tok   ")).toBe("bv_d_tok");
  });

  it("returns null when the header is absent", () => {
    expect(parseBearerToken(undefined)).toBeNull();
    expect(parseBearerToken("")).toBeNull();
  });

  it("returns null for a non-Bearer scheme", () => {
    expect(parseBearerToken("Basic dXNlcjpwYXNz")).toBeNull();
    expect(parseBearerToken("bv_a_abc123")).toBeNull();
  });

  it("is case-sensitive on the scheme", () => {
    // Documented as-is rather than endorsed: both transports have always
    // required the capital B, and they must keep agreeing. Relaxing it is
    // a deliberate change to make in one place, which is now possible.
    expect(parseBearerToken("bearer bv_a_abc123")).toBeNull();
  });

  it("returns null when the scheme carries no token at all", () => {
    expect(parseBearerToken("Bearer")).toBeNull();
    expect(parseBearerToken("Bearer ")).toBeNull();
  });

  it("returns an empty string — not null — for a whitespace-only token", () => {
    // The two outcomes are not interchangeable: the middleware answers
    // `malformed_authorization` for null and `invalid_token` for "", the
    // latter after letting lookupApiKey reject the empty token. Folding
    // this case into null would silently change that response code.
    expect(parseBearerToken("Bearer  \t ")).toBe("");
  });
});
