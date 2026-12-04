/**
 * Test for `GET /health`.
 *
 * Small, but it is the readiness probe: deploys gate on it, so the
 * contract worth holding is that it answers 200 with `ok: true` and
 * stays public — an auth check creeping onto this handler would make
 * every container fail its health check.
 */
import { describe, expect, it } from "vitest";
import express from "express";
import request from "supertest";
import { healthRoute } from "./health.js";

function makeApp(): express.Express {
  const app = express();
  app.get("/health", healthRoute);
  return app;
}

describe("healthRoute", () => {
  it("answers 200 with ok and the version", async () => {
    const res = await request(makeApp()).get("/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, version: "0.0.1" });
  });

  it("needs no auth middleware or caller to answer", async () => {
    // Mounted bare above — no auth middleware, no `req.caller`. If the
    // handler ever starts reading the caller this throws instead of 200.
    const res = await request(makeApp()).get("/health");
    expect(res.status).toBe(200);
  });

  it("returns JSON", async () => {
    const res = await request(makeApp()).get("/health");
    expect(res.headers["content-type"]).toMatch(/application\/json/);
  });
});
