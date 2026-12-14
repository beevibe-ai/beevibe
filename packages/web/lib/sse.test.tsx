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
  // Registered for real so tests can fire a sign-in / sign-out and watch
  // the bus rebuild its EventSource with the new token.
  subscribeToUserKey: (cb: () => void) => {
    keyListeners.add(cb);
    return () => {
      keyListeners.delete(cb);
    };
  },
}));

/**
 * Callbacks the sse module registered via `subscribeToUserKey`. The real
 * config module fires these from `setUserKey`/`clearUserKey`.
 */
const keyListeners = new Set<() => void>();

function fireKeyChange() {
  for (const cb of keyListeners) cb();
}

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
  apiState.isApiConfigured = true;
  apiState.apiBaseUrl = "https://api.example.com";
  vi.stubGlobal("EventSource", MockEventSource);
});

afterEach(() => {
  vi.unstubAllGlobals();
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

// ── Connection health ──────────────────────────────────────────────────────
// A buffering proxy (cloudflared quick tunnels) lets the EventSource open
// but never delivers bytes, so the browser times out, reconnects, and spams
// the api log. The bus gives up after HEALTH_TIMEOUT_MS and lets polling
// carry the load for the rest of the tab session.

describe("useLiveUpdates — connection health", () => {
  it("reports `live` once the first bytes arrive", () => {
    const client = new QueryClient();
    const seen: string[] = [];
    subscribeLiveStatus((s) => seen.push(s));
    renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });

    expect(getLiveStatus()).toBe("connecting");

    act(() => {
      MockEventSource.instances[0].emit({ event: "task.updated", id: "t1" });
    });

    expect(getLiveStatus()).toBe("live");
    expect(seen).toEqual(["live"]);
  });

  it("only announces a status change once, not on every message", () => {
    const client = new QueryClient();
    const seen: string[] = [];
    subscribeLiveStatus((s) => seen.push(s));
    renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });
    const source = MockEventSource.instances[0];

    act(() => {
      source.emit({ event: "task.updated", id: "t1" });
      source.emit({ event: "task.updated", id: "t2" });
      source.emit({ event: "task.updated", id: "t3" });
    });

    expect(seen).toEqual(["live"]);
  });

  it("falls back to polling when no bytes arrive within the health timeout", () => {
    vi.useFakeTimers();
    try {
      const client = new QueryClient();
      const seen: string[] = [];
      subscribeLiveStatus((s) => seen.push(s));
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });
      const source = MockEventSource.instances[0];

      act(() => {
        vi.advanceTimersByTime(8_000);
      });

      expect(getLiveStatus()).toBe("polling-only");
      expect(seen).toEqual(["polling-only"]);
      expect(source.closed).toBe(true);
      expect(info).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops opening new connections once SSE is written off for the session", () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, "info").mockImplementation(() => {});
      const client = new QueryClient();
      const first = renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });

      act(() => {
        vi.advanceTimersByTime(8_000);
      });
      expect(MockEventSource.instances).toHaveLength(1);
      first.unmount();

      // A second consumer mounting later must not restart the retry loop.
      renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });

      expect(MockEventSource.instances).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a healthy connection open past the health timeout", () => {
    vi.useFakeTimers();
    try {
      const client = new QueryClient();
      renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });
      const source = MockEventSource.instances[0];

      // Any byte — even an unparseable heartbeat — disarms the probe.
      act(() => {
        source.emit("heartbeat-not-json");
        vi.advanceTimersByTime(30_000);
      });

      expect(getLiveStatus()).toBe("live");
      expect(source.closed).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── Stream errors ──────────────────────────────────────────────────────────

describe("useLiveUpdates — stream errors", () => {
  it("gives up on SSE when the stream errors before any data", () => {
    const client = new QueryClient();
    const seen: string[] = [];
    subscribeLiveStatus((s) => seen.push(s));
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });
    const source = MockEventSource.instances[0];

    act(() => {
      source.onerror?.(new Event("error"));
    });

    expect(getLiveStatus()).toBe("polling-only");
    expect(seen).toEqual(["polling-only"]);
    expect(source.closed).toBe(true);
    expect(info).toHaveBeenCalled();
  });

  it("lets EventSource auto-reconnect when the stream errors after data", () => {
    const client = new QueryClient();
    renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });
    const source = MockEventSource.instances[0];

    act(() => {
      source.emit({ event: "task.updated", id: "t1" });
      source.onerror?.(new Event("error"));
    });

    // Closing here would kill the browser's own reconnect.
    expect(source.closed).toBe(false);
    expect(getLiveStatus()).toBe("live");
  });

  it("isolates a throwing subscriber so later subscribers still receive the event", () => {
    const client = new QueryClient();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const after = vi.fn();
    const throwing = () => {
      throw new Error("subscriber blew up");
    };

    renderHook(() => useSseEvents(throwing), { wrapper: makeWrapper(client) });
    renderHook(() => useSseEvents(after), { wrapper: makeWrapper(client) });

    act(() => {
      MockEventSource.instances[0].emit({ event: "task.updated", id: "t1" });
    });

    expect(after).toHaveBeenCalledWith({ event: "task.updated", id: "t1" });
    expect(error).toHaveBeenCalled();
  });

  it("isolates a throwing status listener", () => {
    const client = new QueryClient();
    const after = vi.fn();
    subscribeLiveStatus(() => {
      throw new Error("status listener blew up");
    });
    subscribeLiveStatus(after);
    renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });

    act(() => {
      MockEventSource.instances[0].emit({ event: "task.updated", id: "t1" });
    });

    expect(after).toHaveBeenCalledWith("live");
  });

  it("stops calling a status listener after it unsubscribes", () => {
    const client = new QueryClient();
    const cb = vi.fn();
    const unsubscribe = subscribeLiveStatus(cb);
    unsubscribe();
    renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });

    act(() => {
      MockEventSource.instances[0].emit({ event: "task.updated", id: "t1" });
    });

    expect(cb).not.toHaveBeenCalled();
  });
});

// ── Token rotation ─────────────────────────────────────────────────────────
// The token is baked into the EventSource URL, so a sign-in or sign-out has
// to tear the connection down and rebuild it.

describe("useLiveUpdates — user key changes", () => {
  it("reconnects with the new token when the user key changes", () => {
    const client = new QueryClient();
    renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });
    const first = MockEventSource.instances[0];
    expect(new URL(first.url).searchParams.get("token")).toBe("bv_u_testkey1234567890");

    apiState.userKey = "bv_u_rotatedkey0987654321";
    act(() => {
      fireKeyChange();
    });

    expect(first.closed).toBe(true);
    expect(MockEventSource.instances).toHaveLength(2);
    const second = MockEventSource.instances[1];
    expect(new URL(second.url).searchParams.get("token")).toBe("bv_u_rotatedkey0987654321");

    apiState.userKey = "bv_u_testkey1234567890";
  });

  it("delivers events over the rebuilt connection", () => {
    const client = new QueryClient();
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });

    act(() => {
      fireKeyChange();
    });
    invalidateSpy.mockClear();

    act(() => {
      MockEventSource.instances[1].emit({ event: "task.updated", id: "t1" });
    });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.tasks.all });
  });

  it("does not reopen a connection on sign-out when nothing is subscribed", () => {
    const client = new QueryClient();
    const { unmount } = renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });
    unmount();
    expect(MockEventSource.instances).toHaveLength(1);

    act(() => {
      fireKeyChange();
    });

    expect(MockEventSource.instances).toHaveLength(1);
  });
});

// ── Raw event subscription ─────────────────────────────────────────────────

describe("useSseEvents", () => {
  it("hands push events to the subscriber with their inline payload", () => {
    const client = new QueryClient();
    const seen: unknown[] = [];
    renderHook(() => useSseEvents((e) => seen.push(e)), { wrapper: makeWrapper(client) });

    act(() => {
      MockEventSource.instances[0].emit({
        event: "session.spawned",
        id: "parent-1",
        data: { child_session_id: "child-1", intent: "research" },
      });
    });

    expect(seen).toEqual([
      {
        event: "session.spawned",
        id: "parent-1",
        data: { child_session_id: "child-1", intent: "research" },
      },
    ]);
  });

  it("omits `data` entirely for cache-invalidation events", () => {
    const client = new QueryClient();
    const seen: Array<Record<string, unknown>> = [];
    renderHook(() => useSseEvents((e) => seen.push(e as unknown as Record<string, unknown>)), {
      wrapper: makeWrapper(client),
    });

    act(() => {
      MockEventSource.instances[0].emit({ event: "task.updated", id: "t1" });
    });

    expect(seen[0]).not.toHaveProperty("data");
  });

  it("shares one EventSource across every subscriber on the page", () => {
    const client = new QueryClient();
    const a = vi.fn();
    const b = vi.fn();
    renderHook(() => useSseEvents(a), { wrapper: makeWrapper(client) });
    renderHook(() => useLiveUpdates(), { wrapper: makeWrapper(client) });
    renderHook(() => useSseEvents(b), { wrapper: makeWrapper(client) });

    expect(MockEventSource.instances).toHaveLength(1);

    act(() => {
      MockEventSource.instances[0].emit({ event: "task.updated", id: "t1" });
    });

    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it("keeps the connection open until the last subscriber unmounts", () => {
    const client = new QueryClient();
    const first = renderHook(() => useSseEvents(vi.fn()), { wrapper: makeWrapper(client) });
    const second = renderHook(() => useSseEvents(vi.fn()), { wrapper: makeWrapper(client) });
    const source = MockEventSource.instances[0];

    first.unmount();
    expect(source.closed).toBe(false);

    second.unmount();
    expect(source.closed).toBe(true);
  });

  it("stops delivering events to a subscriber after it unmounts", () => {
    const client = new QueryClient();
    const gone = vi.fn();
    const stays = vi.fn();
    const first = renderHook(() => useSseEvents(gone), { wrapper: makeWrapper(client) });
    renderHook(() => useSseEvents(stays), { wrapper: makeWrapper(client) });

    first.unmount();
    act(() => {
      MockEventSource.instances[0].emit({ event: "task.updated", id: "t1" });
    });

    expect(gone).not.toHaveBeenCalled();
    expect(stays).toHaveBeenCalledTimes(1);
  });
});
