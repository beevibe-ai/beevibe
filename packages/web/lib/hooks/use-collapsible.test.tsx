import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useCollapsible } from "./use-collapsible";

/** Minimal in-memory localStorage, per the pattern in api/config.test.ts. */
function installStorage(overrides: Partial<Storage> = {}) {
  const store = new Map<string, string>();
  const fake = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => store.clear(),
    key: () => null,
    length: 0,
    ...overrides,
  };
  Object.defineProperty(window, "localStorage", { value: fake, configurable: true });
  return store;
}

beforeEach(() => {
  installStorage();
});

describe("useCollapsible", () => {
  it("starts on the default when nothing is stored", () => {
    const { result } = renderHook(() => useCollapsible("bv:panel"));
    expect(result.current[0]).toBe(false);
  });

  it("honours an explicit default of true", () => {
    const { result } = renderHook(() => useCollapsible("bv:panel", true));
    expect(result.current[0]).toBe(true);
  });

  it.each([
    ["true", true],
    ["false", false],
  ])("adopts the stored %s on mount", (raw, expected) => {
    const store = installStorage();
    store.set("bv:panel", raw);
    const { result } = renderHook(() => useCollapsible("bv:panel", !expected));
    expect(result.current[0]).toBe(expected);
  });

  it("stays on the default when the stored value is not a boolean string", () => {
    const store = installStorage();
    store.set("bv:panel", "yes");
    const { result } = renderHook(() => useCollapsible("bv:panel", true));
    expect(result.current[0]).toBe(true);
  });

  it("toggles and persists the new value under the storage key", () => {
    const store = installStorage();
    const { result } = renderHook(() => useCollapsible("bv:panel"));

    act(() => result.current[1]());
    expect(result.current[0]).toBe(true);
    expect(store.get("bv:panel")).toBe("true");

    act(() => result.current[1]());
    expect(result.current[0]).toBe(false);
    expect(store.get("bv:panel")).toBe("false");
  });

  it("re-reads from storage when the key changes", () => {
    const store = installStorage();
    store.set("bv:a", "true");
    store.set("bv:b", "false");
    const { result, rerender } = renderHook(({ k }) => useCollapsible(k), {
      initialProps: { k: "bv:a" },
    });
    expect(result.current[0]).toBe(true);

    rerender({ k: "bv:b" });
    expect(result.current[0]).toBe(false);
  });

  it("keeps a stable toggle identity for an unchanged key", () => {
    const { result, rerender } = renderHook(() => useCollapsible("bv:panel"));
    const toggle = result.current[1];
    rerender();
    expect(result.current[1]).toBe(toggle);
  });

  it("falls back to the default when reading storage throws", () => {
    installStorage({
      getItem: () => {
        throw new Error("blocked");
      },
    });
    const { result } = renderHook(() => useCollapsible("bv:panel", true));
    expect(result.current[0]).toBe(true);
  });

  it("still toggles in memory when writing to storage throws", () => {
    const setItem = vi.fn(() => {
      throw new Error("quota");
    });
    installStorage({ setItem });
    const { result } = renderHook(() => useCollapsible("bv:panel"));

    act(() => result.current[1]());
    expect(setItem).toHaveBeenCalled();
    expect(result.current[0]).toBe(true);
  });
});
