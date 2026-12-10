import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

import { useCollapsible } from "./use-collapsible";

const KEY = "beevibe:test-panel";

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useCollapsible", () => {
  it("starts on the default when nothing is stored", () => {
    const { result } = renderHook(() => useCollapsible(KEY));
    expect(result.current[0]).toBe(false);
  });

  it("honours an explicit default", () => {
    const { result } = renderHook(() => useCollapsible(KEY, true));
    expect(result.current[0]).toBe(true);
  });

  it("loads a stored 'true' on mount", () => {
    window.localStorage.setItem(KEY, "true");
    const { result } = renderHook(() => useCollapsible(KEY));
    expect(result.current[0]).toBe(true);
  });

  it("loads a stored 'false' over a collapsed default", () => {
    // The stored value has to be able to *un*-collapse a panel whose
    // default is collapsed, so "false" can't be treated as "absent".
    window.localStorage.setItem(KEY, "false");
    const { result } = renderHook(() => useCollapsible(KEY, true));
    expect(result.current[0]).toBe(false);
  });

  it("ignores a stored value that isn't the boolean string", () => {
    window.localStorage.setItem(KEY, "yes");
    const { result } = renderHook(() => useCollapsible(KEY, true));
    expect(result.current[0]).toBe(true);
  });

  it("toggle flips the flag and persists the new value", () => {
    const { result } = renderHook(() => useCollapsible(KEY));

    act(() => result.current[1]());
    expect(result.current[0]).toBe(true);
    expect(window.localStorage.getItem(KEY)).toBe("true");

    act(() => result.current[1]());
    expect(result.current[0]).toBe(false);
    expect(window.localStorage.getItem(KEY)).toBe("false");
  });

  it("writes under the key it was given, so two panels don't share state", () => {
    const a = renderHook(() => useCollapsible("panel:a"));
    const b = renderHook(() => useCollapsible("panel:b"));

    act(() => a.result.current[1]());

    expect(a.result.current[0]).toBe(true);
    expect(b.result.current[0]).toBe(false);
    expect(window.localStorage.getItem("panel:a")).toBe("true");
    expect(window.localStorage.getItem("panel:b")).toBeNull();
  });

  it("re-reads when the storage key changes", () => {
    window.localStorage.setItem("panel:b", "true");
    const { result, rerender } = renderHook(({ k }: { k: string }) => useCollapsible(k), {
      initialProps: { k: "panel:a" },
    });
    expect(result.current[0]).toBe(false);

    rerender({ k: "panel:b" });
    expect(result.current[0]).toBe(true);
  });

  it("stays on the default when reading localStorage throws", () => {
    // Safari in private mode, and any browser with site data blocked.
    vi.spyOn(window.localStorage, "getItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    const { result } = renderHook(() => useCollapsible(KEY, true));
    expect(result.current[0]).toBe(true);
  });

  it("still toggles in memory when writing localStorage throws", () => {
    vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    const { result } = renderHook(() => useCollapsible(KEY));

    act(() => result.current[1]());
    expect(result.current[0]).toBe(true);
  });
});
