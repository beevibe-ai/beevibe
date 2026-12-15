import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { queryWrapper } from "@/test/query-wrapper";

const apiState = { isApiConfigured: true };

vi.mock("@/lib/api/config", () => ({
  get isApiConfigured() {
    return apiState.isApiConfigured;
  },
  apiBaseUrl: "https://api.example.com",
}));

vi.mock("@/lib/api/client", () => ({
  api: { negotiations: { get: vi.fn() } },
}));

import { useNegotiation } from "./use-negotiations";
import { api } from "@/lib/api/client";

const getMock = vi.mocked(api.negotiations.get);

const detail = { id: "neg_1", status: "pending" } as never;

beforeEach(() => {
  apiState.isApiConfigured = true;
  getMock.mockReset();
});

describe("useNegotiation", () => {
  it("is disabled when the id is undefined", () => {
    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useNegotiation(undefined), { wrapper: Wrapper });

    expect(getMock).not.toHaveBeenCalled();
    expect(result.current.isLoading).toBe(false);
    expect(result.current.data).toBeUndefined();
  });

  it("is disabled when the API is not configured even with an id", () => {
    apiState.isApiConfigured = false;

    const { Wrapper } = queryWrapper();
    renderHook(() => useNegotiation("neg_1"), { wrapper: Wrapper });

    expect(getMock).not.toHaveBeenCalled();
  });

  it("fetches the detail once both the id and config are present", async () => {
    getMock.mockResolvedValue(detail);

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useNegotiation("neg_1"), { wrapper: Wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(getMock).toHaveBeenCalledWith("neg_1", expect.objectContaining({}));
    expect(result.current.data).toEqual(detail);
  });

  it("keeps each id in its own cache entry", async () => {
    getMock.mockResolvedValue(detail);

    const { Wrapper } = queryWrapper();
    const a = renderHook(() => useNegotiation("neg_1"), { wrapper: Wrapper });
    await waitFor(() => expect(a.result.current.isSuccess).toBe(true));

    const b = renderHook(() => useNegotiation("neg_2"), { wrapper: Wrapper });
    await waitFor(() => expect(b.result.current.isSuccess).toBe(true));

    expect(getMock).toHaveBeenCalledTimes(2);
    expect(getMock).toHaveBeenNthCalledWith(2, "neg_2", expect.anything());
  });

  it("refetches when the id changes", async () => {
    getMock.mockResolvedValue(detail);

    const { Wrapper } = queryWrapper();
    const { result, rerender } = renderHook(({ id }: { id: string }) => useNegotiation(id), {
      wrapper: Wrapper,
      initialProps: { id: "neg_1" },
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    rerender({ id: "neg_2" });
    await waitFor(() => expect(getMock).toHaveBeenCalledTimes(2));
  });

  it("surfaces an api rejection as isError", async () => {
    getMock.mockRejectedValue(new Error("404"));

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useNegotiation("neg_1"), { wrapper: Wrapper });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toEqual(new Error("404"));
  });
});
