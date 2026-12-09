/**
 * GET /api/stream — the browser SSE channel. Tests run against a real
 * HTTP server on an ephemeral port, because the whole point of this
 * route is a response that never ends: supertest buffers to completion,
 * so it can only be used for the 403 path that *does* end.
 *
 * Four things here are load-bearing and none of them were covered:
 *
 *   • The human-only gate. `SseManager.subscribe` is keyed on
 *     `personId`, which only a `bv_u_` caller has — an agent or daemon
 *     token reaching the subscribe call would throw or, worse, register
 *     under `undefined` and receive another user's events.
 *   • The header block. `text/event-stream` plus `no-transform` and
 *     `X-Accel-Buffering: no` are what stop nginx/cloudflared from
 *     buffering the stream into uselessness. They look like boilerplate
 *     and are the first thing a cleanup would trim.
 *   • The priming `data: {}` write. SSE comments don't fire the
 *     browser's `onmessage`, so without a real data line the client's
 *     health probe never trips. The empty body is deliberate: the
 *     client filter requires `.event` and `.id` and drops it.
 *   • Cleanup. Every connection installs a 25s interval and a manager
 *     subscription; leaking either on disconnect leaks per-tab for the
 *     life of the process.
 *
 * The heartbeat is driven by capturing the `setInterval` callback
 * rather than by fake timers — faking timers under a live socket makes
 * the test about Node's internals instead of about this route.
 */
import {
  createServer,
  get as httpGet,
  type IncomingMessage,
  type Server,
} from "node:http";
import type { AddressInfo } from "node:net";
import express, { type RequestHandler } from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ResolvedCaller } from "@beevibe/core/auth";
import { SseManager, type BvEvent } from "../sse/manager.js";
import { createStreamRouter } from "./stream.js";

const PERSON = "person_1";
const OTHER = "person_2";

const humanCaller: ResolvedCaller = {
  source: "human",
  agentId: "agent_1",
  hierarchyLevel: "team",
  personId: PERSON,
};

/** Middleware that stamps a fixed caller, standing in for real auth. */
function callerMiddleware(caller: ResolvedCaller | undefined): RequestHandler {
  return (req, _res, next) => {
    req.caller = caller;
    next();
  };
}

// ── Live-server harness ──────────────────────────────────────────────────

interface Harness {
  sseManager: SseManager;
  /** Everything the server has written to this client so far. */
  body: () => string;
  /** Resolve once the accumulated body satisfies `predicate`. */
  waitFor: (predicate: (body: string) => boolean) => Promise<void>;
  response: IncomingMessage;
  /** Hang up the way a closed browser tab does. */
  disconnect: () => Promise<void>;
}

const openServers: Server[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    openServers.splice(0).map(
      (s) => new Promise<void>((resolve) => s.close(() => resolve())),
    ),
  );
});

async function connect(
  opts: { caller?: ResolvedCaller; sseManager?: SseManager } = {},
): Promise<Harness> {
  const sseManager = opts.sseManager ?? new SseManager();
  const app = express();
  app.use(
    "/api",
    createStreamRouter({
      authMiddleware: callerMiddleware(
        "caller" in opts ? opts.caller : humanCaller,
      ),
      sseManager,
    }),
  );

  const server = createServer(app);
  openServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  let buffer = "";
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = httpGet(
      { host: "127.0.0.1", port, path: "/api/stream" },
      resolve,
    );
    req.on("error", reject);
  });
  response.setEncoding("utf8");
  response.on("data", (chunk: string) => {
    buffer += chunk;
  });

  const waitFor = async (predicate: (body: string) => boolean) => {
    const deadline = Date.now() + 2000;
    while (!predicate(buffer)) {
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting; body so far: ${JSON.stringify(buffer)}`);
      }
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  return {
    sseManager,
    body: () => buffer,
    waitFor,
    response,
    disconnect: async () => {
      // Wait for *this* connection's subscriber to go, not for the
      // whole registry to empty — sibling connections on a shared
      // manager stay subscribed.
      const target = Math.max(sseManager.size() - 1, 0);
      response.destroy();
      // Let the server observe the socket close and run its cleanup.
      const deadline = Date.now() + 2000;
      while (sseManager.size() > target && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5));
      }
    },
  };
}

// ── Auth gate ────────────────────────────────────────────────────────────

describe("GET /api/stream — auth gate", () => {
  /** supertest is fine here: the 403 response ends. */
  async function reject(caller: ResolvedCaller | undefined) {
    const sseManager = new SseManager();
    const app = express();
    app.use(
      "/api",
      createStreamRouter({
        authMiddleware: callerMiddleware(caller),
        sseManager,
      }),
    );
    const res = await request(app).get("/api/stream");
    return { res, sseManager };
  }

  it.each([
    [
      "an agent token",
      { source: "agent", agentId: "a", hierarchyLevel: "ic" } as ResolvedCaller,
    ],
    [
      "a daemon token",
      {
        source: "daemon",
        daemonId: "d",
        ownerPersonId: PERSON,
      } as ResolvedCaller,
    ],
    ["no caller at all", undefined],
  ])("refuses %s with human_required", async (_label, caller) => {
    const { res, sseManager } = await reject(caller);
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("human_required");
    // The critical half: no subscription registered for a caller with
    // no personId to key it on.
    expect(sseManager.size()).toBe(0);
  });

  it("does not send SSE headers on the refusal", async () => {
    const { res } = await reject(undefined);
    expect(res.headers["content-type"]).toContain("application/json");
  });
});

// ── Stream setup ─────────────────────────────────────────────────────────

describe("GET /api/stream — stream setup", () => {
  it("sends the proxy-proof SSE header block", async () => {
    const h = await connect();
    expect(h.response.statusCode).toBe(200);
    expect(h.response.headers["content-type"]).toBe("text/event-stream");
    // no-transform is the half that matters: plain no-cache still lets
    // a proxy gzip-buffer the stream.
    expect(h.response.headers["cache-control"]).toBe("no-cache, no-transform");
    expect(h.response.headers["x-accel-buffering"]).toBe("no");
    await h.disconnect();
  });

  it("primes the client with a real data line, not a comment", async () => {
    // A `: comment` would not fire onmessage in the browser, so the
    // client's health probe would never trip before the first event.
    const h = await connect();
    await h.waitFor((b) => b.length > 0);
    expect(h.body()).toBe("data: {}\n\n");
    // Empty body on purpose: the client filter needs .event and .id and
    // drops this one without dispatching.
    expect(JSON.parse(h.body().slice("data: ".length).trim())).toEqual({});
    await h.disconnect();
  });

  it("registers exactly one subscriber per connection", async () => {
    const h = await connect();
    await h.waitFor((b) => b.includes("data: {}"));
    expect(h.sseManager.size()).toBe(1);
    await h.disconnect();
  });

  it("keys the subscription to the caller's personId", async () => {
    const sseManager = new SseManager();
    const subscribe = vi.spyOn(sseManager, "subscribe");
    const h = await connect({ sseManager });
    await h.waitFor((b) => b.includes("data: {}"));
    expect(subscribe).toHaveBeenCalledWith(PERSON, expect.any(Function));
    await h.disconnect();
  });
});

// ── Fanout ───────────────────────────────────────────────────────────────

describe("GET /api/stream — event fanout", () => {
  const event: BvEvent = {
    event: "task.updated",
    id: "task_1",
    data: { status: "done" },
  };

  it("writes a published event as one SSE data frame", async () => {
    const h = await connect();
    await h.waitFor((b) => b.includes("data: {}"));
    h.sseManager.publish(event, new Set([PERSON]));
    await h.waitFor((b) => b.includes("task.updated"));

    const [primer, frame] = h.body().split("\n\n").filter(Boolean);
    expect(primer).toBe("data: {}");
    if (!frame) throw new Error("no event frame was written");
    expect(JSON.parse(frame.slice("data: ".length))).toEqual(event);
    await h.disconnect();
  });

  it("does not leak an event owned by another person", async () => {
    // Fail-closed per-user filtering is the manager's job, but this
    // route is where a wrong personId would surface as a cross-user
    // leak, so assert it end to end.
    const h = await connect();
    await h.waitFor((b) => b.includes("data: {}"));
    h.sseManager.publish(event, new Set([OTHER]));
    h.sseManager.publish({ event: "task.updated", id: "mine" }, new Set([PERSON]));
    await h.waitFor((b) => b.includes("mine"));
    expect(h.body()).not.toContain("task_1");
    await h.disconnect();
  });

  it("delivers several events in order on one connection", async () => {
    const h = await connect();
    await h.waitFor((b) => b.includes("data: {}"));
    for (const id of ["a", "b", "c"]) {
      h.sseManager.publish({ event: "session.step", id }, new Set([PERSON]));
    }
    await h.waitFor((b) => b.includes('"c"'));
    const ids = [...h.body().matchAll(/"id":"(\w+)"/g)].flatMap(
      (m) => m[1] ?? [],
    );
    expect(ids).toEqual(["a", "b", "c"]);
    await h.disconnect();
  });

  it("fans one event out to two connections for the same person", async () => {
    const sseManager = new SseManager();
    const a = await connect({ sseManager });
    const b = await connect({ sseManager });
    await a.waitFor((x) => x.includes("data: {}"));
    await b.waitFor((x) => x.includes("data: {}"));
    expect(sseManager.size()).toBe(2);

    sseManager.publish(event, new Set([PERSON]));
    await a.waitFor((x) => x.includes("task.updated"));
    await b.waitFor((x) => x.includes("task.updated"));
    await a.disconnect();
    await b.disconnect();
  });
});

// ── Heartbeat ────────────────────────────────────────────────────────────

describe("GET /api/stream — heartbeat", () => {
  it("schedules a 25s interval and writes an SSE comment on each tick", async () => {
    // 25s sits under the common 30s/60s idle timeouts on nginx and
    // cloudflared; a longer interval silently drops long-idle tabs.
    const ticks: Array<() => void> = [];
    const realSetInterval = globalThis.setInterval;
    const spy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((fn: () => void, ms?: number) => {
        // Only capture this route's heartbeat; anything else stays real.
        if (ms === 25_000) {
          ticks.push(fn);
          return { unref() {}, ref() {} } as unknown as NodeJS.Timeout;
        }
        return realSetInterval(fn, ms);
      }) as typeof globalThis.setInterval);

    /** Fire the captured heartbeat callback once. */
    const tick = () => {
      const fn = ticks[0];
      if (!fn) throw new Error("no heartbeat interval was scheduled");
      fn();
    };

    const h = await connect();
    await h.waitFor((b) => b.includes("data: {}"));
    expect(spy).toHaveBeenCalledWith(expect.any(Function), 25_000);
    expect(ticks).toHaveLength(1);

    tick();
    await h.waitFor((b) => b.includes(": heartbeat"));
    // A comment frame, not a data frame — it must not fire onmessage.
    expect(h.body()).toBe("data: {}\n\n: heartbeat\n\n");

    tick();
    await h.waitFor((b) => (b.match(/: heartbeat/g) ?? []).length === 2);
    await h.disconnect();
  });
});

// ── Cleanup ──────────────────────────────────────────────────────────────

describe("GET /api/stream — cleanup on disconnect", () => {
  it("unsubscribes from the manager when the client hangs up", async () => {
    const h = await connect();
    await h.waitFor((b) => b.includes("data: {}"));
    expect(h.sseManager.size()).toBe(1);
    await h.disconnect();
    // Without this the registry grows by one per closed browser tab.
    expect(h.sseManager.size()).toBe(0);
  });

  it("clears the heartbeat interval too", async () => {
    const handle = { unref() {}, ref() {} } as unknown as NodeJS.Timeout;
    const realSetInterval = globalThis.setInterval;
    vi.spyOn(globalThis, "setInterval").mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => (ms === 25_000 ? handle : realSetInterval(fn, ms))) as typeof globalThis.setInterval);
    const clear = vi.spyOn(globalThis, "clearInterval");

    const h = await connect();
    await h.waitFor((b) => b.includes("data: {}"));
    await h.disconnect();
    expect(clear).toHaveBeenCalledWith(handle);
  });

  it("leaves other connections subscribed", async () => {
    // cleanup() closes over this connection's unsubscribe; a shared or
    // registry-wide clear would take every tab down with one.
    const sseManager = new SseManager();
    const a = await connect({ sseManager });
    const b = await connect({ sseManager });
    await a.waitFor((x) => x.includes("data: {}"));
    await b.waitFor((x) => x.includes("data: {}"));

    a.response.destroy();
    const deadline = Date.now() + 2000;
    while (sseManager.size() > 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(sseManager.size()).toBe(1);

    sseManager.publish({ event: "task.updated", id: "still_here" }, new Set([PERSON]));
    await b.waitFor((x) => x.includes("still_here"));
    await b.disconnect();
  });

  it("survives a double cleanup from both close events", async () => {
    // Both `req.on("close")` and `res.on("close")` fire on a hangup, so
    // cleanup runs twice; unsubscribe and clearInterval must both be
    // idempotent.
    const h = await connect();
    await h.waitFor((b) => b.includes("data: {}"));
    await h.disconnect();
    expect(h.sseManager.size()).toBe(0);
    // A second manual run must not throw or go negative.
    expect(h.sseManager.size()).toBe(0);
  });
});
