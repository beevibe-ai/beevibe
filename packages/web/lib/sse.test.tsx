import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, act } from "@testing-library/react";
import type { ReactNode } from "react";

const apiState: { isApiConfigured: boolean; apiBaseUrl: string | null; userKey: string | null } = {
  isApiConfigured: true,
  apiBaseUrl: "https://api.example.com",
  userKey: "bv_u_testkey1234567890", // tests assume an authed visitor unless overridden
};

vi.mock("@/lib/api/config", () => ({
  get isApiConfigured() {
    return apiState.isApiConfigured;
  },
  get apiBaseUrl() {
    return apiState.apiBaseUrl;
  },
  getUserKey: () => apiState.userKey,
  subscribeToUserKey: (cb: () => void) => {
    keyWatchers.push(cb);
    return () => {
      const i = keyWatchers.indexOf(cb);
      if (i >= 0) keyWatchers.splice(i, 1);
    };
  },
}));

/** Callbacks the module registered with subscribeToUserKey. */
const keyWatchers: Array<() => void> = [];

import {
  getLiveStatus,
  subscribeLiveStatus,
  useLiveUpdates,
  useSseEvents,
  __resetSseStateForTests,
} from "./sse";
import { queryKeys } from "./hooks/keys";

class MockEventSource {
  static instances: MockEventSource[] = [];
  url: string;
  withCredentials: boolean;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  closed = false;

  constructor(url: string, init?: { withCredentials?: boolean }) {
    this.url = url;
    this.withCredentials = init?.withCredentials ?? false;
    MockEventSource.instances.push(this);
  }

  emit(data: unknown) {
    this.onmessage?.({ data: typeof data === "string" ? data : JSON.stringify(data) } as MessageEvent);
  }

  close() {
    this.closed = true;
  }
}

beforeEach(() => {
  __resetSseStateForTests();
  MockEventSource.instances = [];
  // NOT cleared: ensureKeyWatcher() guards on a module-level handle, so the
  // watcher is registered exactly once for the lifetime of the module —
  // which is the behaviour the sign-out test below leans on.
  apiState.isApiConfigured = true;
  apiState.apiBaseUrl = "https://api.example.com";
  apiState.userKey = "bv_u_testkey1234567890";
  vi.stubGlobal("EventSource", MockEventSource);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeWrapper(client: QueryClient) {
  return function TestQueryWrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

describe("useLiveUpdates", () => {
  it("does not open an EventSource when API is not configured", () => {
    apiState.isApiConfigured = false;
    apiState.apiBaseUrl = null;
    const client = new QueryClient();
    renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });
    expect(MockEventSource.instances).toHaveLength(0);
  });

  it("does not open an EventSource when no user key is set (visitor not signed in)", () => {
    apiState.userKey = null;
    const client = new QueryClient();
    renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });
    expect(MockEventSource.instances).toHaveLength(0);
    apiState.userKey = "bv_u_testkey1234567890"; // restore for subsequent tests
  });

  it("opens an EventSource on /api/stream with the user key as a token query param", () => {
    const client = new QueryClient();
    renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });
    expect(MockEventSource.instances).toHaveLength(1);
    const url = new URL(MockEventSource.instances[0].url);
    expect(url.origin + url.pathname).toBe("https://api.example.com/api/stream");
    expect(url.searchParams.get("token")).toBe("bv_u_testkey1234567890");
    expect(MockEventSource.instances[0].withCredentials).toBe(true);
  });

  it("closes the EventSource on unmount", () => {
    const client = new QueryClient();
    const { unmount } = renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });
    const source = MockEventSource.instances[0];
    expect(source.closed).toBe(false);
    unmount();
    expect(source.closed).toBe(true);
  });

  it("invalidates the right query keys on a known event", () => {
    const client = new QueryClient();
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });
    const source = MockEventSource.instances[0];

    act(() => {
      source.emit({ event: "task.updated", id: "t1" });
    });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.tasks.all });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.dashboard.all });
  });

  it("ignores events without an event field and malformed JSON", () => {
    const client = new QueryClient();
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });
    const source = MockEventSource.instances[0];

    act(() => {
      source.emit({ no_event_field: true });
      source.emit("not-json-at-all");
    });

    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it("ignores unknown event names without throwing", () => {
    const client = new QueryClient();
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });
    const source = MockEventSource.instances[0];

    act(() => {
      source.emit({ event: "completely.unknown", id: "x1" });
    });

    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it("dispatches mesh + memory + promotion invalidations on their events", () => {
    const client = new QueryClient();
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });
    const source = MockEventSource.instances[0];

    act(() => {
      source.emit({ event: "mesh.activity", id: "n1" });
      source.emit({ event: "memory.fact.created", id: "f1" });
      source.emit({ event: "promotion.created", id: "p1" });
      source.emit({ event: "session.updated", id: "s1" });
      source.emit({ event: "agent.updated", id: "a1" });
    });

    const invocations = invalidateSpy.mock.calls.map((c) => c[0]?.queryKey);
    expect(invocations).toEqual(
      expect.arrayContaining([
        queryKeys.mesh.all,
        queryKeys.memory.all,
        queryKeys.promotions.all,
        queryKeys.sessions.all,
        queryKeys.agents.all,
      ]),
    );
  });
});

// The whole page shares one EventSource. Getting the refcount wrong either
// tears the stream down under a live subscriber or leaks a connection per
// mount, so these pin the bookkeeping directly.
describe("shared EventSource bus", () => {
  it("opens exactly one connection for many subscribers", () => {
    const client = new QueryClient();
    const wrapper = makeWrapper(client);
    renderHook(() => useLiveUpdates(), { wrapper });
    renderHook(() => useSseEvents(() => {}), { wrapper });
    renderHook(() => useSseEvents(() => {}), { wrapper });
    expect(MockEventSource.instances).toHaveLength(1);
  });

  it("keeps the connection open while any subscriber remains", () => {
    const client = new QueryClient();
    const wrapper = makeWrapper(client);
    const first = renderHook(() => useLiveUpdates(), { wrapper });
    renderHook(() => useSseEvents(() => {}), { wrapper });

    first.unmount();
    expect(MockEventSource.instances[0].closed).toBe(false);
  });

  it("reopens a connection for a subscriber mounting after the last one left", () => {
    const client = new QueryClient();
    const wrapper = makeWrapper(client);
    const first = renderHook(() => useLiveUpdates(), { wrapper });
    first.unmount();
    expect(MockEventSource.instances[0].closed).toBe(true);

    renderHook(() => useLiveUpdates(), { wrapper });
    expect(MockEventSource.instances).toHaveLength(2);
    expect(MockEventSource.instances[1].closed).toBe(false);
  });
});

describe("useSseEvents", () => {
  it("delivers parsed events to a raw subscriber", () => {
    const client = new QueryClient();
    const seen: unknown[] = [];
    renderHook(() => useSseEvents((ev) => seen.push(ev)), { wrapper: makeWrapper(client) });

    act(() => {
      MockEventSource.instances[0].emit({
        event: "session.step",
        id: "sess_1",
        data: { kind: "agent" },
      });
    });

    expect(seen).toEqual([{ event: "session.step", id: "sess_1", data: { kind: "agent" } }]);
  });

  it("omits the data key entirely for an invalidation-only event", () => {
    const client = new QueryClient();
    const seen: Array<Record<string, unknown>> = [];
    renderHook(() => useSseEvents((ev) => seen.push(ev as unknown as Record<string, unknown>)), {
      wrapper: makeWrapper(client),
    });

    act(() => {
      MockEventSource.instances[0].emit({ event: "task.updated", id: "task_1" });
    });

    expect(seen[0]).toEqual({ event: "task.updated", id: "task_1" });
    expect("data" in seen[0]).toBe(false);
  });

  it("stops delivering after unmount", () => {
    const client = new QueryClient();
    const seen: unknown[] = [];
    const { unmount } = renderHook(() => useSseEvents((ev) => seen.push(ev)), {
      wrapper: makeWrapper(client),
    });
    const source = MockEventSource.instances[0];

    unmount();
    act(() => {
      source.emit({ event: "task.updated", id: "task_1" });
    });

    expect(seen).toEqual([]);
  });

  it("isolates a throwing subscriber so the others still receive the event", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const client = new QueryClient();
    const wrapper = makeWrapper(client);
    const seen: unknown[] = [];
    renderHook(
      () =>
        useSseEvents(() => {
          throw new Error("subscriber blew up");
        }),
      { wrapper },
    );
    renderHook(() => useSseEvents((ev) => seen.push(ev)), { wrapper });

    act(() => {
      MockEventSource.instances[0].emit({ event: "task.updated", id: "task_1" });
    });

    expect(seen).toHaveLength(1);
    expect(error).toHaveBeenCalled();
  });
});

// A buffering proxy (cloudflared quick tunnels) opens the stream but never
// flushes, so the browser retries every few seconds and spams the api log.
// These cover the detection that shuts that loop down.
describe("live status and the buffering-proxy fallback", () => {
  it("starts out connecting and goes live on the first byte", () => {
    const client = new QueryClient();
    renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });
    expect(getLiveStatus()).toBe("connecting");

    act(() => {
      MockEventSource.instances[0].emit({ event: "task.updated", id: "task_1" });
    });
    expect(getLiveStatus()).toBe("live");
  });

  it("counts a heartbeat comment line as data even though it is not JSON", () => {
    const client = new QueryClient();
    renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });
    act(() => {
      MockEventSource.instances[0].emit(": heartbeat");
    });
    expect(getLiveStatus()).toBe("live");
  });

  it("falls back to polling-only when no bytes arrive in time", () => {
    vi.useFakeTimers();
    vi.spyOn(console, "info").mockImplementation(() => {});
    const client = new QueryClient();
    renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });

    act(() => {
      vi.advanceTimersByTime(8_000);
    });

    expect(getLiveStatus()).toBe("polling-only");
    expect(MockEventSource.instances[0].closed).toBe(true);
  });

  it("does not reopen a connection once SSE has been given up on", () => {
    vi.useFakeTimers();
    vi.spyOn(console, "info").mockImplementation(() => {});
    const client = new QueryClient();
    const wrapper = makeWrapper(client);
    const first = renderHook(() => useLiveUpdates(), { wrapper });
    act(() => {
      vi.advanceTimersByTime(8_000);
    });
    first.unmount();

    renderHook(() => useLiveUpdates(), { wrapper });
    expect(MockEventSource.instances).toHaveLength(1);
  });

  it("leaves the stream alone when data arrived before the health deadline", () => {
    vi.useFakeTimers();
    const client = new QueryClient();
    renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });

    act(() => {
      MockEventSource.instances[0].emit({ event: "task.updated", id: "task_1" });
      vi.advanceTimersByTime(20_000);
    });

    expect(MockEventSource.instances[0].closed).toBe(false);
    expect(getLiveStatus()).toBe("live");
  });

  it("gives up when the stream errors before any data", () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const client = new QueryClient();
    renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });

    act(() => {
      MockEventSource.instances[0].onerror?.(new Event("error"));
    });

    expect(getLiveStatus()).toBe("polling-only");
    expect(MockEventSource.instances[0].closed).toBe(true);
  });

  it("lets EventSource reconnect when the error follows real data", () => {
    const client = new QueryClient();
    renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });
    const source = MockEventSource.instances[0];

    act(() => {
      source.emit({ event: "task.updated", id: "task_1" });
      source.onerror?.(new Event("error"));
    });

    expect(source.closed).toBe(false);
    expect(getLiveStatus()).toBe("live");
  });

  it("notifies status subscribers on each transition, and stops after unsubscribe", () => {
    const client = new QueryClient();
    const seen: string[] = [];
    const unsubscribe = subscribeLiveStatus((s) => seen.push(s));
    renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });

    act(() => {
      MockEventSource.instances[0].emit({ event: "task.updated", id: "task_1" });
    });
    expect(seen).toEqual(["live"]);

    unsubscribe();
    vi.spyOn(console, "info").mockImplementation(() => {});
    act(() => {
      MockEventSource.instances[0].onerror?.(new Event("error"));
    });
    expect(seen).toEqual(["live"]);
  });

  it("does not re-notify when the status is set to its current value", () => {
    const client = new QueryClient();
    const seen: string[] = [];
    subscribeLiveStatus((s) => seen.push(s));
    renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });

    act(() => {
      MockEventSource.instances[0].emit({ event: "task.updated", id: "t1" });
      MockEventSource.instances[0].emit({ event: "task.updated", id: "t2" });
    });

    expect(seen).toEqual(["live"]);
  });

  it("isolates a throwing status subscriber", () => {
    const client = new QueryClient();
    const seen: string[] = [];
    subscribeLiveStatus(() => {
      throw new Error("status subscriber blew up");
    });
    subscribeLiveStatus((s) => seen.push(s));
    renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });

    act(() => {
      MockEventSource.instances[0].emit({ event: "task.updated", id: "task_1" });
    });

    expect(seen).toEqual(["live"]);
  });
});

// The token is baked into the stream URL, so a sign-in or sign-out has to
// swap the connection or the stream keeps carrying the old identity.
describe("user-key changes", () => {
  it("reopens the stream with the new token when the key changes", () => {
    const client = new QueryClient();
    renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });
    expect(keyWatchers).toHaveLength(1);

    apiState.userKey = "bv_u_rotatedkey12345678";
    act(() => {
      for (const cb of keyWatchers) cb();
    });

    expect(MockEventSource.instances).toHaveLength(2);
    expect(MockEventSource.instances[0].closed).toBe(true);
    expect(new URL(MockEventSource.instances[1].url).searchParams.get("token")).toBe(
      "bv_u_rotatedkey12345678",
    );
  });

  it("closes without reopening when the key is cleared on sign-out", () => {
    const client = new QueryClient();
    renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });

    apiState.userKey = null;
    act(() => {
      for (const cb of keyWatchers) cb();
    });

    expect(MockEventSource.instances).toHaveLength(1);
    expect(MockEventSource.instances[0].closed).toBe(true);
  });

  it("registers the key watcher only once, however many subscribers mount", () => {
    const client = new QueryClient();
    const wrapper = makeWrapper(client);
    renderHook(() => useLiveUpdates(), { wrapper });
    renderHook(() => useSseEvents(() => {}), { wrapper });
    renderHook(() => useSseEvents(() => {}), { wrapper });
    expect(keyWatchers).toHaveLength(1);
  });

  it("does not open a stream on a key change with no live subscribers", () => {
    const client = new QueryClient();
    const { unmount } = renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });
    unmount();

    act(() => {
      for (const cb of keyWatchers) cb();
    });

    expect(MockEventSource.instances).toHaveLength(1);
  });
});
