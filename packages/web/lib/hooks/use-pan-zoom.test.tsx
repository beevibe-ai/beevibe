import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, renderHook } from "@testing-library/react";

import { usePanZoom, type PanZoomController, type PanZoomTransform } from "./use-pan-zoom";

const RECT = { left: 0, top: 0, width: 400, height: 300 };

type Opts = {
  minScale?: number;
  maxScale?: number;
  initial?: Partial<PanZoomTransform>;
};

let ctrl: PanZoomController;

function Harness({ opts }: { opts?: Opts }) {
  const pz = usePanZoom(opts);
  ctrl = pz;
  return (
    <div ref={pz.containerRef} data-testid="container">
      <div data-testid="content" style={pz.style}>
        <button type="button" data-pan="ignore" data-testid="card">
          card
        </button>
      </div>
    </div>
  );
}

function mount(opts?: Opts) {
  const utils = render(<Harness opts={opts} />);
  const container = utils.getByTestId("container");
  const card = utils.getByTestId("card");
  return { ...utils, container, card };
}

/** Dispatch a pointer event; happy-dom has no PointerEvent constructor. */
function pointer(
  el: Element,
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel" | "pointerleave",
  props: { clientX?: number; clientY?: number; button?: number; pointerId?: number } = {},
) {
  const e = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(e, {
    clientX: 0,
    clientY: 0,
    button: 0,
    pointerId: 1,
    ...props,
  });
  act(() => {
    el.dispatchEvent(e);
  });
}

function wheel(el: Element, deltaY: number, clientX = 100, clientY = 50) {
  const e = new Event("wheel", { bubbles: true, cancelable: true });
  Object.assign(e, { deltaY, clientX, clientY });
  act(() => {
    el.dispatchEvent(e);
  });
  return e;
}

/** World-space point under a viewport coordinate — the zoom invariant. */
function worldAt(t: PanZoomTransform, cx: number, cy: number) {
  return { x: (cx - t.x) / t.scale, y: (cy - t.y) / t.scale };
}

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    RECT as DOMRect,
  );
  // happy-dom implements neither; the hook calls both on drag.
  Object.assign(HTMLElement.prototype, {
    setPointerCapture: vi.fn(),
    releasePointerCapture: vi.fn(),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("usePanZoom — initial state", () => {
  it("starts at identity and emits a transform-origin-pinned style", () => {
    mount();
    expect(ctrl.transform).toEqual({ x: 0, y: 0, scale: 1 });
    expect(ctrl.style.transform).toBe("translate(0px, 0px) scale(1)");
    expect(ctrl.style.transformOrigin).toBe("0 0");
  });

  it("honours a partial initial transform, defaulting the rest", () => {
    mount({ initial: { x: 40, scale: 1.5 } });
    expect(ctrl.transform).toEqual({ x: 40, y: 0, scale: 1.5 });
    expect(ctrl.style.transform).toBe("translate(40px, 0px) scale(1.5)");
  });

  it("leaves will-change off at rest so text rasterizes crisply", () => {
    mount();
    expect(ctrl.style.willChange).toBe("auto");
  });
});

describe("usePanZoom — wheel zoom", () => {
  it("zooms in on a negative deltaY and out on a positive one", () => {
    const { container } = mount();

    wheel(container, -100);
    const zoomedIn = ctrl.transform.scale;
    expect(zoomedIn).toBeGreaterThan(1);

    wheel(container, 400);
    expect(ctrl.transform.scale).toBeLessThan(zoomedIn);
  });

  it("keeps the world point under the cursor fixed across the zoom", () => {
    const { container } = mount();
    const before = worldAt(ctrl.transform, 100, 50);

    wheel(container, -120, 100, 50);

    const after = worldAt(ctrl.transform, 100, 50);
    expect(after.x).toBeCloseTo(before.x, 6);
    expect(after.y).toBeCloseTo(before.y, 6);
    expect(ctrl.transform.scale).not.toBe(1);
  });

  it("anchors on the cursor, not the origin — a zoom off-centre shifts x/y", () => {
    const { container } = mount();
    wheel(container, -120, 300, 200);
    expect(ctrl.transform.x).not.toBe(0);
    expect(ctrl.transform.y).not.toBe(0);
  });

  it("preventDefault()s so the canvas never scrolls the page", () => {
    const { container } = mount();
    const e = wheel(container, -100);
    expect(e.defaultPrevented).toBe(true);
  });

  it("clamps zoom-in at maxScale", () => {
    const { container } = mount({ maxScale: 1.2 });
    for (let i = 0; i < 20; i++) wheel(container, -300);
    expect(ctrl.transform.scale).toBe(1.2);
  });

  it("clamps zoom-out at minScale", () => {
    const { container } = mount({ minScale: 0.8 });
    for (let i = 0; i < 20; i++) wheel(container, 300);
    expect(ctrl.transform.scale).toBe(0.8);
  });

  it("defaults the clamp range to 0.4–2.5", () => {
    const { container } = mount();
    for (let i = 0; i < 40; i++) wheel(container, -400);
    expect(ctrl.transform.scale).toBe(2.5);

    for (let i = 0; i < 80; i++) wheel(container, 400);
    expect(ctrl.transform.scale).toBe(0.4);
  });

  it("is a no-op once pinned at the clamp — no x/y drift", () => {
    const { container } = mount({ maxScale: 1 });
    wheel(container, -300);
    expect(ctrl.transform).toEqual({ x: 0, y: 0, scale: 1 });
  });
});

describe("usePanZoom — pointer pan", () => {
  it("translates by the pointer delta while dragging", () => {
    const { container } = mount();

    pointer(container, "pointerdown", { clientX: 10, clientY: 10 });
    pointer(container, "pointermove", { clientX: 30, clientY: 25 });

    expect(ctrl.transform).toEqual({ x: 20, y: 15, scale: 1 });
  });

  it("accumulates across successive moves", () => {
    const { container } = mount();

    pointer(container, "pointerdown", { clientX: 0, clientY: 0 });
    pointer(container, "pointermove", { clientX: 10, clientY: 0 });
    pointer(container, "pointermove", { clientX: 10, clientY: 10 });

    expect(ctrl.transform).toEqual({ x: 10, y: 10, scale: 1 });
  });

  it("pans without touching the current scale", () => {
    const { container } = mount({ initial: { scale: 2 } });

    pointer(container, "pointerdown", { clientX: 0, clientY: 0 });
    pointer(container, "pointermove", { clientX: 5, clientY: 5 });

    expect(ctrl.transform.scale).toBe(2);
  });

  it("ignores a move with no pointer-down", () => {
    const { container } = mount();
    pointer(container, "pointermove", { clientX: 50, clientY: 50 });
    expect(ctrl.transform).toEqual({ x: 0, y: 0, scale: 1 });
  });

  it("ignores middle- and right-button drags so native handling wins", () => {
    const { container } = mount();

    pointer(container, "pointerdown", { clientX: 0, clientY: 0, button: 1 });
    pointer(container, "pointermove", { clientX: 40, clientY: 40 });
    expect(ctrl.transform).toEqual({ x: 0, y: 0, scale: 1 });

    pointer(container, "pointerdown", { clientX: 0, clientY: 0, button: 2 });
    pointer(container, "pointermove", { clientX: 40, clientY: 40 });
    expect(ctrl.transform).toEqual({ x: 0, y: 0, scale: 1 });
  });

  it("does not drag the canvas when the gesture starts on an opted-out card", () => {
    // The agent cards carry data-pan="ignore" so a click on a card never
    // slides the canvas underneath it.
    const { container, card } = mount();

    pointer(card, "pointerdown", { clientX: 0, clientY: 0 });
    pointer(container, "pointermove", { clientX: 40, clientY: 40 });

    expect(ctrl.transform).toEqual({ x: 0, y: 0, scale: 1 });
  });

  it("captures the pointer so the drag survives leaving the element", () => {
    const { container } = mount();
    pointer(container, "pointerdown", { clientX: 0, clientY: 0, pointerId: 7 });
    expect(container.setPointerCapture).toHaveBeenCalledWith(7);
    expect(container.style.cursor).toBe("grabbing");
  });

  for (const stop of ["pointerup", "pointercancel", "pointerleave"] as const) {
    it(`${stop} ends the drag and releases the cursor`, () => {
      const { container } = mount();

      pointer(container, "pointerdown", { clientX: 0, clientY: 0 });
      pointer(container, "pointermove", { clientX: 10, clientY: 0 });
      pointer(container, stop, { clientX: 10, clientY: 0 });
      pointer(container, "pointermove", { clientX: 100, clientY: 100 });

      expect(ctrl.transform).toEqual({ x: 10, y: 0, scale: 1 });
      expect(container.style.cursor).toBe("");
    });
  }

  it("a stop event with no drag in flight is harmless", () => {
    const { container } = mount();
    pointer(container, "pointerup", {});
    expect(container.releasePointerCapture).not.toHaveBeenCalled();
    expect(ctrl.transform).toEqual({ x: 0, y: 0, scale: 1 });
  });

  it("survives a releasePointerCapture that throws", () => {
    const { container } = mount();
    (container.releasePointerCapture as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error("InvalidStateError");
    });

    pointer(container, "pointerdown", { clientX: 0, clientY: 0 });
    expect(() => pointer(container, "pointerup", {})).not.toThrow();
    expect(container.style.cursor).toBe("");
  });
});

describe("usePanZoom — zoomBy and reset", () => {
  it("zooms around the container centre", () => {
    mount();
    const centre = { x: RECT.width / 2, y: RECT.height / 2 };
    const before = worldAt(ctrl.transform, centre.x, centre.y);

    act(() => ctrl.zoomBy(1.5));

    expect(ctrl.transform.scale).toBe(1.5);
    const after = worldAt(ctrl.transform, centre.x, centre.y);
    expect(after.x).toBeCloseTo(before.x, 6);
    expect(after.y).toBeCloseTo(before.y, 6);
  });

  it("clamps a button-driven zoom to the configured range", () => {
    mount({ minScale: 0.5, maxScale: 2 });

    act(() => ctrl.zoomBy(100));
    expect(ctrl.transform.scale).toBe(2);

    act(() => ctrl.zoomBy(0.001));
    expect(ctrl.transform.scale).toBe(0.5);
  });

  it("is a no-op at the clamp", () => {
    mount({ maxScale: 1 });
    act(() => ctrl.zoomBy(2));
    expect(ctrl.transform).toEqual({ x: 0, y: 0, scale: 1 });
  });

  it("does nothing when the container ref was never attached", () => {
    const { result } = renderHook(() => usePanZoom());
    act(() => result.current.zoomBy(2));
    expect(result.current.transform).toEqual({ x: 0, y: 0, scale: 1 });
  });

  it("reset returns to the initial transform after pan + zoom", () => {
    const { container } = mount({ initial: { x: 10, y: 20, scale: 1.25 } });

    wheel(container, -200);
    pointer(container, "pointerdown", { clientX: 0, clientY: 0 });
    pointer(container, "pointermove", { clientX: 60, clientY: 60 });
    expect(ctrl.transform).not.toEqual({ x: 10, y: 20, scale: 1.25 });

    act(() => ctrl.reset());
    expect(ctrl.transform).toEqual({ x: 10, y: 20, scale: 1.25 });
  });
});

describe("usePanZoom — will-change lifecycle", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("promotes the layer during a gesture and drops it once idle", () => {
    const { container } = mount();
    expect(ctrl.style.willChange).toBe("auto");

    wheel(container, -100);
    expect(ctrl.style.willChange).toBe("transform");

    act(() => {
      vi.advanceTimersByTime(199);
    });
    expect(ctrl.style.willChange).toBe("transform");

    act(() => {
      vi.advanceTimersByTime(2);
    });
    expect(ctrl.style.willChange).toBe("auto");
  });

  it("slides the idle deadline forward on a continuing gesture", () => {
    const { container } = mount();

    pointer(container, "pointerdown", { clientX: 0, clientY: 0 });
    pointer(container, "pointermove", { clientX: 5, clientY: 0 });
    act(() => {
      vi.advanceTimersByTime(150);
    });
    pointer(container, "pointermove", { clientX: 10, clientY: 0 });
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(ctrl.style.willChange).toBe("transform");

    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(ctrl.style.willChange).toBe("auto");
  });

  it("clears the pending idle timer on unmount", () => {
    const { container, unmount } = mount();
    wheel(container, -100);

    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    unmount();
    expect(clearSpy).toHaveBeenCalled();
  });
});
