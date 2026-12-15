import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import type { MeshOverview } from "@/lib/types/mesh";
import { queryWrapper } from "@/test/query-wrapper";

const apiState = { isApiConfigured: true };

vi.mock("@/lib/api/config", () => ({
  get isApiConfigured() {
    return apiState.isApiConfigured;
  },
  apiBaseUrl: "https://api.example.com",
}));

vi.mock("@/lib/api/client", () => ({
  api: { mesh: { overview: vi.fn() } },
}));

import { useMeshOverview } from "./use-mesh";
import { api } from "@/lib/api/client";

const overviewMock = vi.mocked(api.mesh.overview);

/** One ask per backend status, so the display-status compression is observable. */
const overview = {
  asks: [
    {
      id: "ask_1",
      caller_label: "Ada",
      target_label: "Grace",
      type: "ask",
      status: "escalated",
      started_at: new Date("2026-01-01T00:00:00Z").toISOString(),
      completed_at: new Date("2026-01-01T00:00:30Z").toISOString(),
      intent: "review the migration",
      source_task_id: "task_9",
      rounds_completed: 1,
      max_rounds: 3,
    },
    {
      id: "ask_2",
      caller_label: "Grace",
      target_label: "Ada",
      type: "negotiate",
      status: "succeeded",
      started_at: new Date("2026-01-01T00:00:00Z").toISOString(),
      completed_at: null,
      intent: "split the PR",
      source_task_id: null,
    },
  ],
  graph: { nodes: [], edges: [] },
  summary: { asks_24h: 2, in_flight: 1, edge_count: 0 },
} as unknown as MeshOverview;

beforeEach(() => {
  apiState.isApiConfigured = true;
  overviewMock.mockReset();
});

describe("useMeshOverview", () => {
  it("does not fire the request when the API is not configured", () => {
    apiState.isApiConfigured = false;
    overviewMock.mockResolvedValue(overview);

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useMeshOverview(), { wrapper: Wrapper });

    expect(overviewMock).not.toHaveBeenCalled();
    expect(result.current.data).toBeUndefined();
  });

  it("defaults to an empty filter when called with no arguments", async () => {
    overviewMock.mockResolvedValue(overview);

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useMeshOverview(), { wrapper: Wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(overviewMock).toHaveBeenCalledWith({}, expect.objectContaining({}));
  });

  it("passes the window filter through to the api", async () => {
    overviewMock.mockResolvedValue(overview);

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useMeshOverview({ window: "7d" }), {
      wrapper: Wrapper,
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(overviewMock).toHaveBeenCalledWith({ window: "7d" }, expect.objectContaining({}));
  });

  it("returns the display projection, not the raw backend payload", async () => {
    overviewMock.mockResolvedValue(overview);

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useMeshOverview(), { wrapper: Wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    // `select: overviewToDisplay` runs between cache and consumer. Without it
    // the asks would still carry `caller_label`/`status: "escalated"`.
    const asks = result.current.data!.asks;
    expect(asks[0]).toMatchObject({
      id: "ask_1",
      caller: "Ada",
      target: "Grace",
      // escalated compresses into the blocked bucket the UI paints.
      status: "blocked",
      chain_depth: "1/3",
      source_task_short_id: "task_9",
    });
    expect(asks[0]).not.toHaveProperty("caller_label");
    expect(asks[1]).toMatchObject({ id: "ask_2", status: "succeeded", chain_depth: "—" });
  });

  it("caches each window separately rather than reusing one entry", async () => {
    overviewMock.mockResolvedValue(overview);

    const { Wrapper } = queryWrapper();
    const a = renderHook(() => useMeshOverview({ window: "24h" }), { wrapper: Wrapper });
    await waitFor(() => expect(a.result.current.isSuccess).toBe(true));

    const b = renderHook(() => useMeshOverview({ window: "7d" }), { wrapper: Wrapper });
    await waitFor(() => expect(b.result.current.isSuccess).toBe(true));

    expect(overviewMock).toHaveBeenCalledTimes(2);
    expect(overviewMock).toHaveBeenNthCalledWith(1, { window: "24h" }, expect.anything());
    expect(overviewMock).toHaveBeenNthCalledWith(2, { window: "7d" }, expect.anything());
  });

  it("surfaces an api rejection as isError", async () => {
    overviewMock.mockRejectedValue(new Error("boom"));

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useMeshOverview(), { wrapper: Wrapper });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toEqual(new Error("boom"));
  });
});
