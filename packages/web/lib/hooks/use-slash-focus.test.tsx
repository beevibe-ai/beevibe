import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import type { RefObject } from "react";
import { useSlashFocus } from "./use-slash-focus";

/**
 * The hook binds a window-level keydown listener, so every case here
 * dispatches a real KeyboardEvent. `e.target` is what the guard reads:
 * dispatching on `window` leaves target === window (no tagName — the
 * "user isn't typing" case), while dispatching on an element with
 * `bubbles: true` reaches the same listener with target === element.
 */

const created: HTMLElement[] = [];

function makeInput(): HTMLInputElement {
  const input = document.createElement("input");
  document.body.appendChild(input);
  created.push(input);
  return input;
}

function mount(input: HTMLInputElement) {
  const ref = { current: input } as RefObject<HTMLInputElement>;
  const focus = vi.spyOn(input, "focus");
  const select = vi.spyOn(input, "select");
  const view = renderHook(() => useSlashFocus(ref));
  return { ...view, focus, select };
}

afterEach(() => {
  for (const el of created.splice(0)) el.remove();
  vi.restoreAllMocks();
});

describe("useSlashFocus", () => {
  it("focuses and selects the input when `/` is pressed outside a text field", () => {
    const input = makeInput();
    const { focus, select } = mount(input);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "/", cancelable: true }));

    expect(focus).toHaveBeenCalledTimes(1);
    expect(select).toHaveBeenCalledTimes(1);
  });

  it("calls preventDefault so the `/` character never reaches the page", () => {
    const input = makeInput();
    mount(input);

    const event = new KeyboardEvent("keydown", { key: "/", cancelable: true });
    window.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
  });

  it("ignores keys other than `/`", () => {
    const input = makeInput();
    const { focus, select } = mount(input);

    for (const key of ["a", "Enter", "Escape", "?", " "]) {
      window.dispatchEvent(new KeyboardEvent("keydown", { key, cancelable: true }));
    }

    expect(focus).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
  });

  it.each([
    ["metaKey", { metaKey: true }],
    ["ctrlKey", { ctrlKey: true }],
    ["altKey", { altKey: true }],
  ])("bypasses `/` pressed with %s so browser-native bindings still work", (_label, modifier) => {
    const input = makeInput();
    const { focus, select } = mount(input);

    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "/", cancelable: true, ...modifier }),
    );

    expect(focus).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
  });

  it.each(["input", "textarea"])(
    "no-ops while the user is already typing in a <%s>",
    (tag) => {
      const target = document.createElement(tag);
      document.body.appendChild(target);
      created.push(target);
      const input = makeInput();
      const { focus, select } = mount(input);

      target.dispatchEvent(
        new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true }),
      );

      expect(focus).not.toHaveBeenCalled();
      expect(select).not.toHaveBeenCalled();
    },
  );

  it("no-ops on a contenteditable surface", () => {
    const editable = document.createElement("div");
    Object.defineProperty(editable, "isContentEditable", { value: true });
    document.body.appendChild(editable);
    created.push(editable);
    const input = makeInput();
    const { focus, select } = mount(input);

    editable.dispatchEvent(
      new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true }),
    );

    expect(focus).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
  });

  it("tolerates a null ref without throwing", () => {
    const ref = { current: null } as RefObject<HTMLInputElement>;
    renderHook(() => useSlashFocus(ref));

    expect(() =>
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "/", cancelable: true })),
    ).not.toThrow();
  });

  it("removes the listener on unmount", () => {
    const input = makeInput();
    const { focus, unmount } = mount(input);

    unmount();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "/", cancelable: true }));

    expect(focus).not.toHaveBeenCalled();
  });
});
