import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import type { InboxItem } from "@/lib/types/inbox";
import { queryWrapper } from "@/test/query-wrapper";

const apiState = { isApiConfigured: true };

vi.mock("@/lib/api/config", () => ({
  get isApiConfigured() {
    return apiState.isApiConfigured;
  },
  apiBaseUrl: "https://api.example.com",
}));

vi.mock("@/lib/api/client", () => ({
  api: { inbox: { list: vi.fn() } },
}));

import { useInbox } from "./use-inbox";
import { api } from "@/lib/api/client";

const listMock = vi.mocked(api.inbox.list);

const items = [{ id: "task_1", kind: "task_awaiting_review" }] as unknown as InboxItem[];

beforeEach(() => {
  apiState.isApiConfigured = true;
  listMock.mockReset();
});

describe("useInbox", () => {
  it("does not fire the request when the API is not configured", () => {
    apiState.isApiConfigured = false;

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useInbox(), { wrapper: Wrapper });

    expect(listMock).not.toHaveBeenCalled();
    expect(result.current.isLoading).toBe(false);
    expect(result.current.data).toBeUndefined();
  });

  it("resolves to the decision queue", async () => {
    listMock.mockResolvedValue(items);

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useInbox(), { wrapper: Wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual(items);
    expect(listMock).toHaveBeenCalledWith(expect.objectContaining({}));
  });

  it("does not refetch a second mount within staleTime", async () => {
    listMock.mockResolvedValue(items);

    const { Wrapper } = queryWrapper();
    const a = renderHook(() => useInbox(), { wrapper: Wrapper });
    await waitFor(() => expect(a.result.current.isSuccess).toBe(true));

    const b = renderHook(() => useInbox(), { wrapper: Wrapper });
    await waitFor(() => expect(b.result.current.isSuccess).toBe(true));

    // staleTime 10s keeps the Home sidebar from refetching on every remount.
    expect(listMock).toHaveBeenCalledTimes(1);
  });

  it("surfaces an api rejection as isError", async () => {
    listMock.mockRejectedValue(new Error("boom"));

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useInbox(), { wrapper: Wrapper });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toEqual(new Error("boom"));
  });
});
