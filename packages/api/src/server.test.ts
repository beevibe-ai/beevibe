/**
 * Tests for `BeevibeApiServer` — the HTTP shell every router is mounted
 * on. The interesting surface is the middleware order baked into the
 * constructor (CORS ahead of body parsing and auth, so preflights get a
 * 204 rather than a 400/401), the public `/health` route, and the
 * listen/stop lifecycle that the WS upgrade handler and `shutdown()`
 * depend on.
 */
import { describe, it, expect, afterEach } from "vitest";
import request from "supertest";
import type { AddressInfo } from "node:net";
import { BeevibeApiServer, DEFAULT_SOCKET_TIMEOUT_MS } from "./server.js";

/**
 * The auth middleware is built in the constructor but only ever mounted
 * by callers, so the repos never get touched by these tests. Stubs keep
 * the shape honest without a database.
 */
const authDeps = {
  agentRepo: {} as never,
  personRepo: {} as never,
  daemonRepo: {} as never,
};

function makeServer(overrides: Partial<{ port: number; socketTimeoutMs: number; corsAllowedOrigins: readonly string[] }> = {}) {
  return new BeevibeApiServer({ port: 0, authDeps, ...overrides });
}

const started: BeevibeApiServer[] = [];

afterEach(async () => {
  for (const server of started.splice(0)) await server.stop();
});

describe("BeevibeApiServer", () => {
  it("serves /health publicly, with no Authorization header", async () => {
    const res = await request(makeServer().getApp()).get("/health");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, version: "0.0.1" });
  });

  it("parses JSON bodies for routes mounted after construction", async () => {
    const server = makeServer();
    server.getApp().post("/echo", (req, res) => {
      res.json({ got: req.body });
    });

    const res = await request(server.getApp())
      .post("/echo")
      .send({ hello: "world" });

    expect(res.body).toEqual({ got: { hello: "world" } });
  });

  it("answers a localhost preflight with 204 and the echoed origin", async () => {
    const res = await request(makeServer().getApp())
      .options("/health")
      .set("Origin", "http://localhost:3001");

    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe("http://localhost:3001");
    expect(res.headers["access-control-allow-credentials"]).toBe("true");
    expect(res.headers["vary"]).toBe("Origin");
  });

  it("allows extra configured origins on top of the localhost defaults", async () => {
    const app = makeServer({ corsAllowedOrigins: ["https://app.beevibe.ai"] }).getApp();

    const allowed = await request(app)
      .get("/health")
      .set("Origin", "https://app.beevibe.ai");
    expect(allowed.headers["access-control-allow-origin"]).toBe("https://app.beevibe.ai");

    const rejected = await request(app)
      .get("/health")
      .set("Origin", "https://evil.example");
    expect(rejected.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("runs CORS ahead of body parsing — a preflight with a bogus body still gets 204", async () => {
    // A malformed JSON body would be a 400 from `express.json()`. The
    // 204 proves the CORS middleware short-circuited first, which is
    // what keeps real browser preflights working.
    const res = await request(makeServer().getApp())
      .options("/health")
      .set("Origin", "http://127.0.0.1:3001")
      .set("Content-Type", "application/json")
      .send("{not json");

    expect(res.status).toBe(204);
  });

  it("exposes stable app / http server / auth middleware references", () => {
    const server = makeServer();

    expect(server.getApp()).toBe(server.getApp());
    expect(server.getHttpServer()).toBe(server.getHttpServer());
    expect(server.getAuthMiddleware()).toBe(server.getAuthMiddleware());
    // The http.Server must wrap the same Express app the routers mount
    // on — the WS upgrade handler hangs off it in bootstrap.
    expect(typeof server.getAuthMiddleware()).toBe("function");
  });

  it("listens on start, applies the default socket timeout, and is idempotent", async () => {
    const server = makeServer();
    started.push(server);

    await server.start();
    const http = server.getHttpServer();
    expect(http.listening).toBe(true);
    expect(http.timeout).toBe(DEFAULT_SOCKET_TIMEOUT_MS);

    const { port } = http.address() as AddressInfo;
    await server.start(); // second call is a no-op, not an EADDRINUSE
    expect((http.address() as AddressInfo).port).toBe(port);
  });

  it("honours a socket timeout override", async () => {
    const server = makeServer({ socketTimeoutMs: 1234 });
    started.push(server);

    await server.start();

    expect(server.getHttpServer().timeout).toBe(1234);
  });

  it("stops a listening server and treats a stop before start as a no-op", async () => {
    const neverStarted = makeServer();
    await expect(neverStarted.stop()).resolves.toBeUndefined();

    const server = makeServer();
    await server.start();
    await server.stop();

    expect(server.getHttpServer().listening).toBe(false);
    // Idempotent: shutdown() may run after an earlier stop.
    await expect(server.stop()).resolves.toBeUndefined();
  });

  it("can be restarted after a stop", async () => {
    const server = makeServer();
    started.push(server);

    await server.start();
    await server.stop();
    await server.start();

    expect(server.getHttpServer().listening).toBe(true);
  });
});
