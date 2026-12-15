import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import type { FactCounts } from "@/lib/types/memory-facts";
import { queryWrapper } from "@/test/query-wrapper";

const apiState = { isApiConfigured: true };

vi.mock("@/lib/api/config", () => ({
  get isApiConfigured() {
    return apiState.isApiConfigured;
  },
  apiBaseUrl: "https://api.example.com",
}));

vi.mock("@/lib/api/client", () => ({
  api: { memory: { listFacts: vi.fn(), factCounts: vi.fn() } },
}));

import { useMemoryFacts, useMemoryFactCounts } from "./use-memory";
import { api } from "@/lib/api/client";
import { queryKeys } from "./keys";

const listFactsMock = vi.mocked(api.memory.listFacts);
const factCountsMock = vi.mocked(api.memory.factCounts);

const facts = [{ id: "fact_1", content: "prefers pnpm" }] as never;
const counts: FactCounts = { total: 4, ic: 3, team: 1, org: 0 };

beforeEach(() => {
  apiState.isApiConfigured = true;
  listFactsMock.mockReset();
  factCountsMock.mockReset();
});

describe("useMemoryFacts", () => {
  it("does not fire the request when the API is not configured", () => {
    apiState.isApiConfigured = false;

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useMemoryFacts(), { wrapper: Wrapper });

    expect(listFactsMock).not.toHaveBeenCalled();
    expect(result.current.data).toBeUndefined();
  });

  it("defaults to an empty filter when called with no arguments", async () => {
    listFactsMock.mockResolvedValue(facts);

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useMemoryFacts(), { wrapper: Wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(listFactsMock).toHaveBeenCalledWith({}, expect.objectContaining({}));
    expect(result.current.data).toEqual(facts);
  });

  it("passes the scope filter through to the api", async () => {
    listFactsMock.mockResolvedValue(facts);

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useMemoryFacts({ scope: "ic" }), {
      wrapper: Wrapper,
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(listFactsMock).toHaveBeenCalledWith({ scope: "ic" }, expect.objectContaining({}));
  });

  it("caches each scope separately", async () => {
    listFactsMock.mockResolvedValue(facts);

    const { Wrapper } = queryWrapper();
    const a = renderHook(() => useMemoryFacts({ scope: "ic" }), { wrapper: Wrapper });
    await waitFor(() => expect(a.result.current.isSuccess).toBe(true));

    const b = renderHook(() => useMemoryFacts({ scope: "team" }), { wrapper: Wrapper });
    await waitFor(() => expect(b.result.current.isSuccess).toBe(true));

    expect(listFactsMock).toHaveBeenCalledTimes(2);
  });

  it("surfaces an api rejection as isError", async () => {
    listFactsMock.mockRejectedValue(new Error("boom"));

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useMemoryFacts(), { wrapper: Wrapper });

    await waitFor(() => expect(result.current.isError).toBe(true));
  });
});

describe("useMemoryFactCounts", () => {
  it("does not fire the request when the API is not configured", () => {
    apiState.isApiConfigured = false;

    const { Wrapper } = queryWrapper();
    renderHook(() => useMemoryFactCounts(), { wrapper: Wrapper });

    expect(factCountsMock).not.toHaveBeenCalled();
  });

  it("resolves to the per-scope counts", async () => {
    factCountsMock.mockResolvedValue(counts);

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useMemoryFactCounts(), { wrapper: Wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual(counts);
    expect(factCountsMock).toHaveBeenCalledWith(expect.objectContaining({}));
  });

  it("is independent of the active scope filter — badges keep true cardinality", async () => {
    factCountsMock.mockResolvedValue(counts);
    listFactsMock.mockResolvedValue(facts);

    const { Wrapper } = queryWrapper();
    const countsHook = renderHook(() => useMemoryFactCounts(), { wrapper: Wrapper });
    const factsHook = renderHook(() => useMemoryFacts({ scope: "ic" }), {
      wrapper: Wrapper,
    });

    await waitFor(() => expect(countsHook.result.current.isSuccess).toBe(true));
    await waitFor(() => expect(factsHook.result.current.isSuccess).toBe(true));

    // Narrowing the list must not re-request or re-scope the badges.
    expect(factCountsMock).toHaveBeenCalledTimes(1);
    expect(factCountsMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ scope: expect.anything() }),
    );
  });

  it("shares the memory invalidation prefix with the facts query", async () => {
    factCountsMock.mockResolvedValue(counts);
    listFactsMock.mockResolvedValue(facts);

    const { client, Wrapper } = queryWrapper();
    const countsHook = renderHook(() => useMemoryFactCounts(), { wrapper: Wrapper });
    const factsHook = renderHook(() => useMemoryFacts(), { wrapper: Wrapper });

    await waitFor(() => expect(countsHook.result.current.isSuccess).toBe(true));
    await waitFor(() => expect(factsHook.result.current.isSuccess).toBe(true));

    // A `memory.fact.created` SSE event invalidates the shared `["memory"]`
    // prefix; both the list and the badges must fall under it.
    await client.invalidateQueries({ queryKey: queryKeys.memory.all });

    await waitFor(() => expect(factCountsMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(listFactsMock).toHaveBeenCalledTimes(2));
  });
});
