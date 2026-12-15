import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { act } from "react";
import type { EscalationResolveInput } from "@/lib/api/client";
import { queryWrapper } from "@/test/query-wrapper";

vi.mock("@/lib/api/client", () => ({
  api: { escalations: { resolve: vi.fn() } },
}));

import { useResolveEscalation } from "./use-escalation-mutations";
import { api } from "@/lib/api/client";
import { queryKeys } from "./keys";

const resolveMock = vi.mocked(api.escalations.resolve);

const humanResolution: EscalationResolveInput = {
  source: "human",
  title: "Ship the smaller change",
  description: "Split the migration out of this PR.",
};

beforeEach(() => {
  resolveMock.mockReset();
});

describe("useResolveEscalation", () => {
  it("passes the bound escalation id and the caller's input through to the api", async () => {
    resolveMock.mockResolvedValue(undefined as never);

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useResolveEscalation("esc_1"), { wrapper: Wrapper });

    await act(async () => {
      await result.current.mutateAsync(humanResolution);
    });

    expect(resolveMock).toHaveBeenCalledWith("esc_1", humanResolution);
  });

  it("invalidates the escalation detail, the inbox and the dashboard on success", async () => {
    resolveMock.mockResolvedValue(undefined as never);

    const { client, Wrapper } = queryWrapper();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    const { result } = renderHook(() => useResolveEscalation("esc_1"), { wrapper: Wrapper });

    await act(async () => {
      await result.current.mutateAsync(humanResolution);
    });

    const invalidated = invalidate.mock.calls.map(([arg]) => arg?.queryKey);

    // Resolving flips the escalation out of `pending`, which is the whole
    // population of the inbox's escalation branch, and re-queues both
    // sides' tasks — so all three surfaces must refresh, not just detail.
    expect(invalidated).toEqual(
      expect.arrayContaining([
        queryKeys.escalations.detail("esc_1"),
        queryKeys.inbox.all,
        queryKeys.dashboard.all,
      ]),
    );
    expect(invalidate).toHaveBeenCalledTimes(3);
  });

  it("scopes the detail invalidation to the escalation it was bound to", async () => {
    resolveMock.mockResolvedValue(undefined as never);

    const { client, Wrapper } = queryWrapper();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    const { result } = renderHook(() => useResolveEscalation("esc_42"), { wrapper: Wrapper });

    await act(async () => {
      await result.current.mutateAsync(humanResolution);
    });

    const invalidated = invalidate.mock.calls.map(([arg]) => arg?.queryKey);
    expect(invalidated).toContainEqual(queryKeys.escalations.detail("esc_42"));
    expect(invalidated).not.toContainEqual(queryKeys.escalations.detail("esc_1"));
  });

  it("invalidates nothing when the resolve call fails", async () => {
    resolveMock.mockRejectedValue(new Error("409 already resolved"));

    const { client, Wrapper } = queryWrapper();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    const { result } = renderHook(() => useResolveEscalation("esc_1"), { wrapper: Wrapper });

    await act(async () => {
      result.current.mutate(humanResolution);
    });
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(result.current.error).toEqual(new Error("409 already resolved"));
    expect(invalidate).not.toHaveBeenCalled();
  });

  it("forwards an agent-authored resolution unchanged", async () => {
    resolveMock.mockResolvedValue(undefined as never);

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useResolveEscalation("esc_1"), { wrapper: Wrapper });

    const pick: EscalationResolveInput = {
      source: "counterparty",
      source_index: 2,
      resolution_notes: "their framing was right",
    };

    await act(async () => {
      await result.current.mutateAsync(pick);
    });

    expect(resolveMock).toHaveBeenCalledWith("esc_1", pick);
  });
});
