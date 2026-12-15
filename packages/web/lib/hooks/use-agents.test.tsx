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
  api: { agents: { list: vi.fn(), get: vi.fn() } },
}));

import { useAgents, useAgent } from "./use-agents";
import { api } from "@/lib/api/client";

const listMock = vi.mocked(api.agents.list);
const getMock = vi.mocked(api.agents.get);

const agents = [{ id: "agent_1", name: "Ada" }] as never;
const agent = { id: "agent_1", name: "Ada", hierarchy: "ic" } as never;

beforeEach(() => {
  apiState.isApiConfigured = true;
  listMock.mockReset();
  getMock.mockReset();
});

describe("useAgents", () => {
  it("does not fire the request when the API is not configured", () => {
    apiState.isApiConfigured = false;

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useAgents(), { wrapper: Wrapper });

    expect(listMock).not.toHaveBeenCalled();
    expect(result.current.isLoading).toBe(false);
    expect(result.current.data).toBeUndefined();
  });

  it("resolves to the agent list", async () => {
    listMock.mockResolvedValue(agents);

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useAgents(), { wrapper: Wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual(agents);
    expect(listMock).toHaveBeenCalledWith(expect.objectContaining({}));
  });

  it("surfaces an api rejection as isError", async () => {
    listMock.mockRejectedValue(new Error("boom"));

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useAgents(), { wrapper: Wrapper });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toEqual(new Error("boom"));
  });
});

describe("useAgent", () => {
  it("is disabled when the id is undefined", () => {
    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useAgent(undefined), { wrapper: Wrapper });

    expect(getMock).not.toHaveBeenCalled();
    expect(result.current.data).toBeUndefined();
  });

  it("is disabled when the API is not configured even with an id", () => {
    apiState.isApiConfigured = false;

    const { Wrapper } = queryWrapper();
    renderHook(() => useAgent("agent_1"), { wrapper: Wrapper });

    expect(getMock).not.toHaveBeenCalled();
  });

  it("fetches the detail once both the id and config are present", async () => {
    getMock.mockResolvedValue(agent);

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useAgent("agent_1"), { wrapper: Wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(getMock).toHaveBeenCalledWith("agent_1", expect.objectContaining({}));
    expect(result.current.data).toEqual(agent);
  });

  it("keeps the list and a detail in separate cache entries", async () => {
    listMock.mockResolvedValue(agents);
    getMock.mockResolvedValue(agent);

    const { Wrapper } = queryWrapper();
    const list = renderHook(() => useAgents(), { wrapper: Wrapper });
    const detail = renderHook(() => useAgent("agent_1"), { wrapper: Wrapper });

    await waitFor(() => expect(list.result.current.isSuccess).toBe(true));
    await waitFor(() => expect(detail.result.current.isSuccess).toBe(true));

    expect(list.result.current.data).toEqual(agents);
    expect(detail.result.current.data).toEqual(agent);
  });

  it("refetches when the id changes", async () => {
    getMock.mockResolvedValue(agent);

    const { Wrapper } = queryWrapper();
    const { result, rerender } = renderHook(({ id }: { id: string }) => useAgent(id), {
      wrapper: Wrapper,
      initialProps: { id: "agent_1" },
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    rerender({ id: "agent_2" });
    await waitFor(() => expect(getMock).toHaveBeenCalledTimes(2));

    expect(getMock).toHaveBeenNthCalledWith(2, "agent_2", expect.anything());
  });
});
