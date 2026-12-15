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
  api: { sessions: { get: vi.fn(), conversation: vi.fn() } },
}));

import { useSession, useConversation } from "./use-sessions";
import { api } from "@/lib/api/client";

const getMock = vi.mocked(api.sessions.get);
const conversationMock = vi.mocked(api.sessions.conversation);

const session = { id: "sess_1", short_id: "s1" } as never;
const conversation = { turns: [] } as never;

beforeEach(() => {
  apiState.isApiConfigured = true;
  getMock.mockReset();
  conversationMock.mockReset();
});

describe("useSession", () => {
  it("is disabled when the short id is undefined", () => {
    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useSession(undefined), { wrapper: Wrapper });

    expect(getMock).not.toHaveBeenCalled();
    expect(result.current.data).toBeUndefined();
  });

  it("is disabled when the API is not configured even with a short id", () => {
    apiState.isApiConfigured = false;

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useSession("s1"), { wrapper: Wrapper });

    expect(getMock).not.toHaveBeenCalled();
    expect(result.current.data).toBeUndefined();
  });

  it("fetches the session once both the short id and config are present", async () => {
    getMock.mockResolvedValue(session);

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useSession("s1"), { wrapper: Wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(getMock).toHaveBeenCalledWith("s1", expect.objectContaining({}));
    expect(result.current.data).toEqual(session);
  });

  it("keeps each short id in its own cache entry", async () => {
    getMock.mockResolvedValue(session);

    const { Wrapper } = queryWrapper();
    const a = renderHook(() => useSession("s1"), { wrapper: Wrapper });
    await waitFor(() => expect(a.result.current.isSuccess).toBe(true));

    const b = renderHook(() => useSession("s2"), { wrapper: Wrapper });
    await waitFor(() => expect(b.result.current.isSuccess).toBe(true));

    expect(getMock).toHaveBeenNthCalledWith(1, "s1", expect.anything());
    expect(getMock).toHaveBeenNthCalledWith(2, "s2", expect.anything());
  });

  it("surfaces an api rejection as isError", async () => {
    getMock.mockRejectedValue(new Error("404"));

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useSession("s1"), { wrapper: Wrapper });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toEqual(new Error("404"));
  });
});

describe("useConversation", () => {
  it("is disabled when the short id is undefined", () => {
    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useConversation(undefined), { wrapper: Wrapper });

    expect(conversationMock).not.toHaveBeenCalled();
    expect(result.current.data).toBeUndefined();
  });

  it("is disabled when the API is not configured even with a short id", () => {
    apiState.isApiConfigured = false;

    const { Wrapper } = queryWrapper();
    renderHook(() => useConversation("s1"), { wrapper: Wrapper });

    expect(conversationMock).not.toHaveBeenCalled();
  });

  it("fetches the whole conversation for the addressed session", async () => {
    conversationMock.mockResolvedValue(conversation);

    const { Wrapper } = queryWrapper();
    const { result } = renderHook(() => useConversation("s1"), { wrapper: Wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(conversationMock).toHaveBeenCalledWith("s1", expect.objectContaining({}));
    expect(result.current.data).toEqual(conversation);
  });

  it("does not refetch a second mount within staleTime — the transcript is immutable", async () => {
    conversationMock.mockResolvedValue(conversation);

    const { Wrapper } = queryWrapper();
    const a = renderHook(() => useConversation("s1"), { wrapper: Wrapper });
    await waitFor(() => expect(a.result.current.isSuccess).toBe(true));

    const b = renderHook(() => useConversation("s1"), { wrapper: Wrapper });
    await waitFor(() => expect(b.result.current.isSuccess).toBe(true));

    // staleTime 60s guards a potentially-large fetch (every turn x up to 500
    // events). Dropping it would make this 2, as it is for `useSession`.
    expect(conversationMock).toHaveBeenCalledTimes(1);
  });

  it("keys separately from useSession so the two payloads never collide", async () => {
    getMock.mockResolvedValue(session);
    conversationMock.mockResolvedValue(conversation);

    const { Wrapper } = queryWrapper();
    const detail = renderHook(() => useSession("s1"), { wrapper: Wrapper });
    const convo = renderHook(() => useConversation("s1"), { wrapper: Wrapper });

    await waitFor(() => expect(detail.result.current.isSuccess).toBe(true));
    await waitFor(() => expect(convo.result.current.isSuccess).toBe(true));

    expect(detail.result.current.data).toEqual(session);
    expect(convo.result.current.data).toEqual(conversation);
  });
});
