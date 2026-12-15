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
  api: { promotions: { list: vi.fn() } },
}));

import { usePromotions } from "./use-promotions";
import { api } from "@/lib/api/client";

const listMock = vi.mocked(api.promotions.list);

const promotions = [{ id: "promo_1" }] as never;

beforeEach(() => {
  apiState.isApiConfigured = true;
  listMock.mockReset();
});

describe("usePromotions", () => {
  it("does not fire the request when the API is not configured", () => {
    apiState.isApiConfigured = false;

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => usePromotions(), { wrapper: Wrapper });

    expect(listMock).not.toHaveBeenCalled();
    expect(result.current.isLoading).toBe(false);
    expect(result.current.data).toBeUndefined();
  });

  it("resolves to the promotion list", async () => {
    listMock.mockResolvedValue(promotions);

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => usePromotions(), { wrapper: Wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual(promotions);
    expect(listMock).toHaveBeenCalledWith(expect.objectContaining({}));
  });

  it("returns an empty list as data rather than as a loading state", async () => {
    listMock.mockResolvedValue([] as never);

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => usePromotions(), { wrapper: Wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual([]);
    expect(result.current.isLoading).toBe(false);
  });

  it("surfaces an api rejection as isError", async () => {
    listMock.mockRejectedValue(new Error("boom"));

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => usePromotions(), { wrapper: Wrapper });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toEqual(new Error("boom"));
  });
});
