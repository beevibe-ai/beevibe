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
  api: { memory: { activity: vi.fn() } },
}));

import { useMemoryActivity } from "./use-memory-activity";
import { api } from "@/lib/api/client";

const activityMock = vi.mocked(api.memory.activity);

const activity = [{ week: "2026-W01", count: 4 }] as never;

beforeEach(() => {
  apiState.isApiConfigured = true;
  activityMock.mockReset();
});

describe("useMemoryActivity", () => {
  it("does not fire the request when the API is not configured", () => {
    apiState.isApiConfigured = false;

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useMemoryActivity({ weeks: 12 }), { wrapper: Wrapper });

    expect(activityMock).not.toHaveBeenCalled();
    expect(result.current.data).toBeUndefined();
  });

  it("folds weeks and since into the read options alongside the signal", async () => {
    activityMock.mockResolvedValue(activity);

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(
      () => useMemoryActivity({ weeks: 12, since: "2026-01-01" }),
      { wrapper: Wrapper },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    // Both params ride in the single options object, not as positional args.
    expect(activityMock).toHaveBeenCalledWith(
      expect.objectContaining({ weeks: 12, since: "2026-01-01" }),
    );
    expect(result.current.data).toEqual(activity);
  });

  it("forwards undefined params rather than dropping the keys", async () => {
    activityMock.mockResolvedValue(activity);

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useMemoryActivity({}), { wrapper: Wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const [opts] = activityMock.mock.calls[0];
    expect(opts).toMatchObject({ weeks: undefined, since: undefined });
  });

  it("caches each params shape separately", async () => {
    activityMock.mockResolvedValue(activity);

    const { Wrapper } = queryWrapper();
    const a = renderHook(() => useMemoryActivity({ weeks: 4 }), { wrapper: Wrapper });
    await waitFor(() => expect(a.result.current.isSuccess).toBe(true));

    const b = renderHook(() => useMemoryActivity({ weeks: 12 }), { wrapper: Wrapper });
    await waitFor(() => expect(b.result.current.isSuccess).toBe(true));

    expect(activityMock).toHaveBeenCalledTimes(2);
  });

  it("surfaces an api rejection as isError", async () => {
    activityMock.mockRejectedValue(new Error("boom"));

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useMemoryActivity({}), { wrapper: Wrapper });

    await waitFor(() => expect(result.current.isError).toBe(true));
  });
});
