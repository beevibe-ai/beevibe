/**
 * Tests for the SSE live-update route — `GET /api/stream`.
 *
 * Driven over a real socket on an ephemeral port rather than through
 * supertest: the response never ends, so supertest's "wait for the
 * response to finish" model would hang. A real request also exercises
 * the parts that only exist on a live socket — `writeHead`,
 * `flushHeaders`, and the `close` cleanup that unsubscribes from the
 * manager when a browser goes away.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import express, { type Express, type RequestHandler } from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createStreamRouter } from "./stream.js";
import { SseManager } from "../sse/manager.js";

const PERSON = "per_alice";
const OTHER = "per_bob";

/** Auth middleware stand-in — attaches whatever caller the test wants. */
function callerAs(caller: unknown): RequestHandler {
  return (req, _res, next) => {
    if (caller !== null) (req as { caller?: unknown }).caller = caller;
    next();
  };
}

const humanCaller = { source: "human", personId: PERSON };

interface Harness {
  app: Express;
  sseManager: SseManager;
}

function makeApp(caller: unknown = humanCaller): Harness {
  const sseManager = new SseManager();
  const app = express();
  app.use(
    "/api",
    createStreamRouter({ authMiddleware: callerAs(caller), sseManager }),
  );
  return { app, sseManager };
}

const servers: Server[] = [];
const aborters: AbortController[] = [];

afterEach(async () => {
  for (const ac of aborters.splice(0)) ac.abort();
  for (const server of servers.splice(0)) {
    // Drop lingering keep-alive sockets first; `close` alone waits for
    // them and undici holds one open for several seconds.
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  vi.useRealTimers();
});

/** Listen on an ephemeral port and return the base URL. */
async function listen(app: Express): Promise<string> {
  const server = app.listen(0);
  servers.push(server);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

/**
 * Open the stream and return the response plus a `next()` that resolves
 * with the next decoded chunk the server writes.
 */
async function openStream(base: string): Promise<{
  res: Response;
  next: () => Promise<string>;
}> {
  const ac = new AbortController();
  aborters.push(ac);
  const res = await fetch(`${base}/api/stream`, { signal: ac.signal });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  return {
    res,
    next: async () => {
      const { value, done } = await reader.read();
      if (done) throw new Error("stream ended");
      return decoder.decode(value);
    },
  };
}

describe("createStreamRouter", () => {
  it("rejects a non-human caller with 403 and never subscribes", async () => {
    const { app, sseManager } = makeApp({
      source: "agent",
      personId: PERSON,
      agentId: "agt_1",
    });
    const base = await listen(app);

    const res = await fetch(`${base}/api/stream`);

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: "human_required",
      message: "this endpoint requires a bv_u_ token",
    });
    expect(sseManager.size()).toBe(0);
  });

  it("rejects an unauthenticated request that reaches the router", async () => {
    const { app, sseManager } = makeApp(null);
    const base = await listen(app);

    const res = await fetch(`${base}/api/stream`);

    expect(res.status).toBe(403);
    expect(sseManager.size()).toBe(0);
  });

  it("sends the SSE headers and a priming data event", async () => {
    const { app } = makeApp();
    const base = await listen(app);

    const { res, next } = await openStream(base);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(res.headers.get("cache-control")).toBe("no-cache, no-transform");
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    // The priming event must be a `data:` line — an SSE comment would
    // not fire the browser's onmessage and the client health probe
    // would never trip.
    expect(await next()).toBe("data: {}\n\n");
  });

  it("forwards events published for the subscriber's person", async () => {
    const { app, sseManager } = makeApp();
    const base = await listen(app);
    const { next } = await openStream(base);
    await next(); // priming event

    await vi.waitFor(() => expect(sseManager.size()).toBe(1));
    const event = { event: "task.updated", id: "tsk_1", data: { status: "done" } };
    sseManager.publish(event, new Set([PERSON]));

    expect(await next()).toBe(`data: ${JSON.stringify(event)}\n\n`);
  });

  it("subscribes under the caller's personId, so another person's events are dropped", async () => {
    const { app, sseManager } = makeApp();
    const base = await listen(app);
    const { next } = await openStream(base);
    await next(); // priming event

    await vi.waitFor(() => expect(sseManager.size()).toBe(1));
    sseManager.publish({ event: "task.updated", id: "tsk_other" }, new Set([OTHER]));
    sseManager.publish({ event: "task.updated", id: "tsk_mine" }, new Set([PERSON]));

    // Only the second one arrives — had the first been forwarded it
    // would be the next chunk read.
    expect(await next()).toBe(
      `data: ${JSON.stringify({ event: "task.updated", id: "tsk_mine" })}\n\n`,
    );
  });

  it("unsubscribes when the browser disconnects", async () => {
    const { app, sseManager } = makeApp();
    const base = await listen(app);
    const ac = new AbortController();
    const res = await fetch(`${base}/api/stream`, { signal: ac.signal });
    // Dangling read: it rejects with AbortError on disconnect, which is
    // the point — swallow it so it isn't an unhandled rejection.
    void res.body!.getReader().read().catch(() => undefined);

    await vi.waitFor(() => expect(sseManager.size()).toBe(1));
    ac.abort();

    await vi.waitFor(() => expect(sseManager.size()).toBe(0));
  });

  it("writes a heartbeat comment every 25s to keep proxies from idling out", async () => {
    // Fake only the interval timers: the socket machinery underneath
    // fetch/http still needs real ones.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { app, sseManager } = makeApp();
    const base = await listen(app);
    const { next } = await openStream(base);
    await next(); // priming event
    await vi.waitFor(() => expect(sseManager.size()).toBe(1));

    vi.advanceTimersByTime(25_000);

    expect(await next()).toBe(": heartbeat\n\n");
  });
});
