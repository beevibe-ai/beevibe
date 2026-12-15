import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import type { MeResponse } from "@/lib/api/client";
import { queryWrapper } from "@/test/query-wrapper";

const apiState = { isApiConfigured: true };

vi.mock("@/lib/api/config", () => ({
  get isApiConfigured() {
    return apiState.isApiConfigured;
  },
  apiBaseUrl: "https://api.example.com",
}));

vi.mock("@/lib/api/client", () => ({
  api: { me: { self: vi.fn() } },
}));

import { useMe, useIsOwner } from "./use-me";
import { api } from "@/lib/api/client";

const selfMock = vi.mocked(api.me.self);

const me = {
  person: {
    id: "person_1",
    name: "Ada",
    email: "ada@example.com",
    onboarding_completed_at: null,
  },
  primary_agent: null,
  preferences: {},
  needs_onboarding: true,
} as unknown as MeResponse;

beforeEach(() => {
  apiState.isApiConfigured = true;
  selfMock.mockReset();
});

describe("useMe", () => {
  it("does not fire the request when the API is not configured", () => {
    apiState.isApiConfigured = false;
    selfMock.mockResolvedValue(me);

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useMe(), { wrapper: Wrapper });

    expect(selfMock).not.toHaveBeenCalled();
    expect(result.current.isLoading).toBe(false);
    expect(result.current.data).toBeUndefined();
  });

  it("resolves to the identity payload", async () => {
    selfMock.mockResolvedValue(me);

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useMe(), { wrapper: Wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual(me);
    expect(selfMock).toHaveBeenCalledWith(expect.objectContaining({}));
  });

  it("surfaces an api rejection as isError", async () => {
    selfMock.mockRejectedValue(new Error("401"));

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useMe(), { wrapper: Wrapper });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toEqual(new Error("401"));
  });

  it("is staleTime 0 — a second consumer mounting refetches rather than reusing a fresh entry", async () => {
    selfMock.mockResolvedValue(me);

    const { Wrapper } = queryWrapper();
    const a = renderHook(() => useMe(), { wrapper: Wrapper });
    await waitFor(() => expect(a.result.current.isSuccess).toBe(true));

    const b = renderHook(() => useMe(), { wrapper: Wrapper });
    await waitFor(() => expect(b.result.current.isSuccess).toBe(true));

    // staleTime: 0 means the cached entry is immediately stale, so the
    // second mount triggers a background refetch. A non-zero staleTime
    // would leave this at 1.
    expect(selfMock).toHaveBeenCalledTimes(2);
  });
});

describe("useIsOwner", () => {
  it("is null while the identity query is still loading", () => {
    let resolve: (v: MeResponse) => void = () => {};
    selfMock.mockReturnValue(
      new Promise<MeResponse>((r) => {
        resolve = r;
      }),
    );

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useIsOwner("person_1"), { wrapper: Wrapper });

    // Tri-state contract: neither owner UI nor read-only UI during load.
    expect(result.current).toBeNull();
    resolve(me);
  });

  it("is null — not false — when the API is not configured, so the query never resolves", () => {
    apiState.isApiConfigured = false;

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useIsOwner("person_1"), { wrapper: Wrapper });

    expect(result.current).toBeNull();
  });

  it("is true once loaded and the owner id matches the signed-in person", async () => {
    selfMock.mockResolvedValue(me);

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useIsOwner("person_1"), { wrapper: Wrapper });

    await waitFor(() => expect(result.current).toBe(true));
  });

  it("is false once loaded when the owner id belongs to someone else", async () => {
    selfMock.mockResolvedValue(me);

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useIsOwner("person_2"), { wrapper: Wrapper });

    await waitFor(() => expect(result.current).toBe(false));
  });

  it("is false once loaded when the resource has no owner id at all", async () => {
    selfMock.mockResolvedValue(me);

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useIsOwner(undefined), { wrapper: Wrapper });

    // An unowned resource reads as "not yours" after load, never as
    // still-loading — otherwise callers gating on `=== true` would hang
    // on the loading layout forever.
    await waitFor(() => expect(result.current).toBe(false));
  });
});
