/**
 * Tests for the SSE live-update route — `GET /api/stream`.
 *
 * A real HTTP server is used rather than supertest, because what matters
 * here is behaviour on a connection that *stays open*: the headers that
 * stop proxies buffering, the priming `data: {}` line, the heartbeat
 * cadence, and — most importantly — that the heartbeat interval and the
 * SseManager subscription are both released when the client hangs up.
 * A leaked interval here is a server that never idles down, and a leaked
 * subscriber is a write to a dead socket on every later event.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express, { type RequestHandler } from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { SseManager } from "../sse/manager.js";
import { createStreamRouter } from "./stream.js";

const PERSON = "person_alice0";
const OTHER = "person_bob000";

function callerAs(caller: unknown): RequestHandler {
  return (req, _res, next) => {
    if (caller !== null) (req as { caller?: unknown }).caller = caller;
    next();
  };
}

const humanCaller = { source: "human", personId: PERSON };

interface Harness {
  server: Server;
  url: string;
  sseManager: SseManager;
}

async function listen(caller: unknown = humanCaller): Promise<Harness> {
  const sseManager = new SseManager();
  const app = express();
  app.use(
    "/api",
    createStreamRouter({ authMiddleware: callerAs(caller), sseManager }),
  );
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}/api/stream`, sseManager };
}

/**
 * Open the stream and collect raw chunks as they arrive. `next()`
 * resolves on the next chunk, so a test can await a specific write
 * instead of sleeping.
 */
async function openStream(url: string): Promise<{
  status: number;
  headers: Headers;
  chunks: string[];
  close: () => void;
}> {
  const controller = new AbortController();
  const res = await fetch(url, { signal: controller.signal });
  const chunks: string[] = [];

  if (res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const text = decoder.decode(value, { stream: true });
          if (text) chunks.push(text);
        }
      } catch {
        // Aborted by the test; nothing to do.
      }
    })();
  }

  return {
    status: res.status,
    headers: res.headers,
    chunks,
    close: () => controller.abort(),
  };
}

/** Spin the event loop until `predicate` holds or the attempts run out. */
async function until(
  predicate: () => boolean,
  attempts = 200,
): Promise<void> {
  for (let i = 0; i < attempts && !predicate(); i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  if (!predicate()) throw new Error("condition never became true");
}

describe("createStreamRouter", () => {
  let harness: Harness | undefined;

  afterEach(async () => {
    harness?.server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      if (!harness) return resolve();
      harness.server.close(() => resolve());
    });
    harness = undefined;
  });

  it("rejects a non-human caller with 403 human_required", async () => {
    harness = await listen({ source: "agent", personId: PERSON, agentId: "agent_1" });
    const res = await fetch(harness.url);
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({
      error: "human_required",
      message: "this endpoint requires a bv_u_ token",
    });
  });

  it("rejects an unauthenticated request with 403", async () => {
    harness = await listen(null);
    const res = await fetch(harness.url);
    expect(res.status).toBe(403);
  });

  it("sends the event-stream headers that keep proxies from buffering", async () => {
    harness = await listen();
    const stream = await openStream(harness.url);
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toBe("text/event-stream");
    expect(stream.headers.get("cache-control")).toBe("no-cache, no-transform");
    // nginx / cloudflared both honour this; without it the first event
    // can sit in a proxy buffer indefinitely.
    expect(stream.headers.get("x-accel-buffering")).toBe("no");
    stream.close();
  });

  it("primes the connection with a data line, not a comment", async () => {
    harness = await listen();
    const stream = await openStream(harness.url);
    await until(() => stream.chunks.length > 0);
    // Must be `data:` — an SSE comment does not fire onmessage in the
    // browser, so the client's health probe would never trip.
    expect(stream.chunks[0]).toBe("data: {}\n\n");
    stream.close();
  });

  it("forwards an event published for this person", async () => {
    harness = await listen();
    const stream = await openStream(harness.url);
    await until(() => stream.chunks.length > 0);

    harness.sseManager.publish(
      { event: "task.updated", id: "task_42" },
      new Set([PERSON]),
    );
    await until(() => stream.chunks.length > 1);

    expect(stream.chunks[1]).toBe(
      `data: ${JSON.stringify({ event: "task.updated", id: "task_42" })}\n\n`,
    );
    stream.close();
  });

  it("forwards an inline data payload for push-style events", async () => {
    harness = await listen();
    const stream = await openStream(harness.url);
    await until(() => stream.chunks.length > 0);

    const event = {
      event: "session.step",
      id: "evt_9",
      data: { kind: "tool_use", tool_name: "find_repo" },
    };
    harness.sseManager.publish(event, new Set([PERSON]));
    await until(() => stream.chunks.length > 1);

    expect(JSON.parse(stream.chunks[1]!.replace(/^data: /, ""))).toEqual(event);
    stream.close();
  });

  it("does not forward an event owned by someone else", async () => {
    harness = await listen();
    const stream = await openStream(harness.url);
    await until(() => stream.chunks.length > 0);

    harness.sseManager.publish({ event: "task.updated", id: "t" }, new Set([OTHER]));
    // Nothing to await on, so give the fan-out a real chance to misfire.
    await new Promise((r) => setTimeout(r, 50));
    expect(stream.chunks).toEqual(["data: {}\n\n"]);
    stream.close();
  });

  describe("heartbeat", () => {
    beforeEach(() => {
      vi.useFakeTimers({
        // The HTTP plumbing itself needs real timers; only the route's
        // own setInterval is under test.
        toFake: ["setInterval", "clearInterval"],
      });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("writes a comment line every 25s to hold the connection open", async () => {
      harness = await listen();
      const stream = await openStream(harness.url);
      await vi.waitFor(() => expect(stream.chunks.length).toBeGreaterThan(0));

      await vi.advanceTimersByTimeAsync(25_000);
      await vi.waitFor(() => expect(stream.chunks).toContain(": heartbeat\n\n"));

      const first = stream.chunks.filter((c) => c === ": heartbeat\n\n").length;
      await vi.advanceTimersByTimeAsync(25_000);
      await vi.waitFor(() =>
        expect(
          stream.chunks.filter((c) => c === ": heartbeat\n\n").length,
        ).toBeGreaterThan(first),
      );
      stream.close();
    });
  });

  describe("cleanup on disconnect", () => {
    it("unsubscribes from the manager when the client hangs up", async () => {
      harness = await listen();
      const { sseManager } = harness;
      const subscribe = vi.spyOn(sseManager, "subscribe");
      const stream = await openStream(harness.url);
      await until(() => stream.chunks.length > 0);

      expect(subscribe).toHaveBeenCalledOnce();
      expect(subscribe.mock.calls[0]![0]).toBe(PERSON);
      expect(sseManager.size()).toBe(1);

      stream.close();

      // Without the unsubscribe the manager keeps the entry and every
      // later publish writes to a dead socket.
      await until(() => sseManager.size() === 0);
      expect(sseManager.size()).toBe(0);
    });

    it("clears the heartbeat interval when the client hangs up", async () => {
      const clearSpy = vi.spyOn(globalThis, "clearInterval");
      harness = await listen();
      const stream = await openStream(harness.url);
      await until(() => stream.chunks.length > 0);

      stream.close();
      await until(() => clearSpy.mock.calls.length > 0);
      expect(clearSpy).toHaveBeenCalled();
      clearSpy.mockRestore();
    });

    it("leaves a second connection subscribed when the first hangs up", async () => {
      harness = await listen();
      const { sseManager } = harness;
      const first = await openStream(harness.url);
      const second = await openStream(harness.url);
      await until(() => sseManager.size() === 2);

      first.close();
      await until(() => sseManager.size() === 1);

      // Both `req.on("close")` and `res.on("close")` fire for the
      // closed connection; the duplicate cleanup must not evict the
      // surviving subscriber.
      await new Promise((r) => setTimeout(r, 50));
      expect(sseManager.size()).toBe(1);

      sseManager.publish({ event: "task.updated", id: "task_7" }, new Set([PERSON]));
      await until(() => second.chunks.length > 1);
      expect(second.chunks.at(-1)).toContain("task_7");

      second.close();
    });
  });
});
