/**
 * Pan/zoom for the mesh canvas. The maths that matters is the cursor
 * anchoring — the world point under the pointer has to stay under the
 * pointer across a scale change — plus the clamps and the opt-out that
 * keeps a click on an agent card from dragging the canvas.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { usePanZoom, type PanZoomController, type PanZoomTransform } from "./use-pan-zoom";

const RECT = { left: 100, top: 50, width: 800, height: 600 };

let controller: PanZoomController;
let container: HTMLDivElement;

function Harness(props: Parameters<typeof usePanZoom>[0]) {
  controller = usePanZoom(props);
  return <div data-testid="canvas" ref={controller.containerRef} />;
}

function mount(props: Parameters<typeof usePanZoom>[0] = {}) {
  const view = render(<Harness {...props} />);
  container = view.getByTestId("canvas") as HTMLDivElement;
  // happy-dom reports a zero-sized, origin-anchored rect; the hook converts
  // client coords to container-local ones, so give it a real box.
  container.getBoundingClientRect = () =>
    ({ ...RECT, right: RECT.left + RECT.width, bottom: RECT.top + RECT.height, x: RECT.left, y: RECT.top, toJSON: () => ({}) }) as DOMRect;
  container.setPointerCapture = vi.fn();
  container.releasePointerCapture = vi.fn();
  return view;
}

function wheel(init: { deltaY: number; clientX?: number; clientY?: number }) {
  const e = new WheelEvent("wheel", { deltaY: init.deltaY, bubbles: true, cancelable: true });
  // happy-dom's WheelEvent drops clientX/clientY from its init dict, so pin
  // them on directly — the cursor-anchored zoom maths needs real coords.
  Object.defineProperties(e, {
    clientX: { value: init.clientX ?? RECT.left + 400, configurable: true },
    clientY: { value: init.clientY ?? RECT.top + 300, configurable: true },
  });
  act(() => {
    container.dispatchEvent(e);
  });
  return e;
}

function pointer(
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel" | "pointerleave",
  init: { clientX?: number; clientY?: number; button?: number; target?: Element } = {},
) {
  const e = new Event(type, { bubbles: true, cancelable: true }) as Event & Record<string, unknown>;
  Object.assign(e, {
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    button: init.button ?? 0,
    pointerId: 1,
  });
  act(() => {
    (init.target ?? container).dispatchEvent(e);
  });
}

/** The world-space point that currently sits under a container-local point. */
function worldAt(t: PanZoomTransform, localX: number, localY: number) {
  return { x: (localX - t.x) / t.scale, y: (localY - t.y) / t.scale };
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("usePanZoom — initial state", () => {
  it("starts at the identity transform", () => {
    mount();
    expect(controller.transform).toEqual({ x: 0, y: 0, scale: 1 });
    expect(controller.style.transform).toBe("translate(0px, 0px) scale(1)");
    expect(controller.style.transformOrigin).toBe("0 0");
  });

  it("honours a partial initial transform", () => {
    mount({ initial: { x: 40, scale: 1.5 } });
    expect(controller.transform).toEqual({ x: 40, y: 0, scale: 1.5 });
    expect(controller.style.transform).toBe("translate(40px, 0px) scale(1.5)");
  });

  it("leaves will-change off at rest so content rasterizes crisply", () => {
    mount();
    expect(controller.style.willChange).toBe("auto");
  });
});

describe("usePanZoom — wheel zoom", () => {
  it("zooms in on a negative deltaY and out on a positive one", () => {
    mount();
    wheel({ deltaY: -100 });
    const zoomedIn = controller.transform.scale;
    expect(zoomedIn).toBeGreaterThan(1);

    wheel({ deltaY: 400 });
    expect(controller.transform.scale).toBeLessThan(zoomedIn);
  });

  it("always prevents default so the page never scrolls under the canvas", () => {
    mount();
    const e = wheel({ deltaY: -100 });
    expect(e.defaultPrevented).toBe(true);
  });

  it("keeps the world point under the cursor fixed across the zoom", () => {
    mount();
    const before = worldAt(controller.transform, 250, 150);
    wheel({ deltaY: -120, clientX: RECT.left + 250, clientY: RECT.top + 150 });
    const after = worldAt(controller.transform, 250, 150);

    expect(after.x).toBeCloseTo(before.x, 6);
    expect(after.y).toBeCloseTo(before.y, 6);
  });

  it("clamps at the max scale", () => {
    mount({ maxScale: 2 });
    for (let i = 0; i < 20; i += 1) wheel({ deltaY: -400 });
    expect(controller.transform.scale).toBe(2);
  });

  it("clamps at the min scale", () => {
    mount({ minScale: 0.5 });
    for (let i = 0; i < 20; i += 1) wheel({ deltaY: 400 });
    expect(controller.transform.scale).toBe(0.5);
  });

  it("is a no-op once the scale is already pinned at a bound", () => {
    mount({ maxScale: 1 });
    wheel({ deltaY: -400 });
    expect(controller.transform).toEqual({ x: 0, y: 0, scale: 1 });
  });

  it("turns will-change on during the gesture and off once it goes idle", () => {
    mount();
    wheel({ deltaY: -100 });
    expect(controller.style.willChange).toBe("transform");

    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(controller.style.willChange).toBe("auto");
  });

  it("slides the idle deadline forward while the gesture continues", () => {
    mount();
    wheel({ deltaY: -100 });
    act(() => {
      vi.advanceTimersByTime(150);
    });
    wheel({ deltaY: -100 });
    act(() => {
      vi.advanceTimersByTime(150);
    });
    // Past the first deadline, but the second wheel tick pushed it out.
    expect(controller.style.willChange).toBe("transform");
  });

  it("stops listening after unmount", () => {
    const view = mount();
    const el = container;
    view.unmount();
    const e = new WheelEvent("wheel", { deltaY: -400, bubbles: true, cancelable: true });
    el.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(false);
  });
});

describe("usePanZoom — pointer pan", () => {
  it("translates by the drag delta", () => {
    mount();
    pointer("pointerdown", { clientX: 200, clientY: 200 });
    pointer("pointermove", { clientX: 230, clientY: 180 });
    expect(controller.transform).toEqual({ x: 30, y: -20, scale: 1 });
  });

  it("accumulates across several moves", () => {
    mount();
    pointer("pointerdown", { clientX: 200, clientY: 200 });
    pointer("pointermove", { clientX: 210, clientY: 200 });
    pointer("pointermove", { clientX: 215, clientY: 205 });
    expect(controller.transform).toEqual({ x: 15, y: 5, scale: 1 });
  });

  it("leaves the scale alone while panning", () => {
    mount({ initial: { scale: 1.8 } });
    pointer("pointerdown", { clientX: 0, clientY: 0 });
    pointer("pointermove", { clientX: 10, clientY: 10 });
    expect(controller.transform.scale).toBe(1.8);
  });

  it("captures the pointer and shows the grabbing cursor", () => {
    mount();
    pointer("pointerdown", { clientX: 10, clientY: 10 });
    expect(container.setPointerCapture).toHaveBeenCalledWith(1);
    expect(container.style.cursor).toBe("grabbing");
  });

  it("ignores pointermove when no drag is in flight", () => {
    mount();
    pointer("pointermove", { clientX: 400, clientY: 400 });
    expect(controller.transform).toEqual({ x: 0, y: 0, scale: 1 });
  });

  it("ignores a zero-delta move", () => {
    mount();
    pointer("pointerdown", { clientX: 200, clientY: 200 });
    pointer("pointermove", { clientX: 200, clientY: 200 });
    expect(controller.style.willChange).toBe("auto");
    expect(controller.transform).toEqual({ x: 0, y: 0, scale: 1 });
  });

  it.each([[1], [2]])("does not pan for mouse button %i", (button) => {
    mount();
    pointer("pointerdown", { clientX: 200, clientY: 200, button });
    pointer("pointermove", { clientX: 260, clientY: 200 });
    expect(controller.transform).toEqual({ x: 0, y: 0, scale: 1 });
  });

  it('does not pan when the gesture starts inside a [data-pan="ignore"] subtree', () => {
    mount();
    const card = document.createElement("div");
    card.setAttribute("data-pan", "ignore");
    const label = document.createElement("span");
    card.appendChild(label);
    container.appendChild(card);

    // Target the nested child — the opt-out has to apply to descendants too.
    pointer("pointerdown", { clientX: 200, clientY: 200, target: label });
    pointer("pointermove", { clientX: 260, clientY: 200 });
    expect(controller.transform).toEqual({ x: 0, y: 0, scale: 1 });
  });

  it.each(["pointerup", "pointercancel", "pointerleave"] as const)(
    "stops the drag on %s",
    (endEvent) => {
      mount();
      pointer("pointerdown", { clientX: 200, clientY: 200 });
      pointer("pointermove", { clientX: 220, clientY: 200 });
      pointer(endEvent);

      expect(container.releasePointerCapture).toHaveBeenCalledWith(1);
      expect(container.style.cursor).toBe("");

      // A move after the drag ended must not keep panning.
      pointer("pointermove", { clientX: 400, clientY: 400 });
      expect(controller.transform).toEqual({ x: 20, y: 0, scale: 1 });
    },
  );

  it("is a no-op to end a drag that never started", () => {
    mount();
    pointer("pointerup");
    expect(container.releasePointerCapture).not.toHaveBeenCalled();
  });

  it("swallows a releasePointerCapture that the browser already dropped", () => {
    mount();
    container.releasePointerCapture = vi.fn(() => {
      throw new Error("pointer already released");
    });
    pointer("pointerdown", { clientX: 10, clientY: 10 });
    expect(() => pointer("pointerup")).not.toThrow();
    expect(container.style.cursor).toBe("");
  });
});

describe("usePanZoom — zoomBy", () => {
  it("zooms about the container centre", () => {
    mount();
    const before = worldAt(controller.transform, RECT.width / 2, RECT.height / 2);
    act(() => controller.zoomBy(1.5));

    expect(controller.transform.scale).toBe(1.5);
    const after = worldAt(controller.transform, RECT.width / 2, RECT.height / 2);
    expect(after.x).toBeCloseTo(before.x, 6);
    expect(after.y).toBeCloseTo(before.y, 6);
  });

  it("clamps to the configured bounds", () => {
    mount({ minScale: 0.5, maxScale: 2 });
    act(() => controller.zoomBy(10));
    expect(controller.transform.scale).toBe(2);
    act(() => controller.zoomBy(0.001));
    expect(controller.transform.scale).toBe(0.5);
  });

  it("is a no-op at a bound", () => {
    mount({ maxScale: 1 });
    act(() => controller.zoomBy(2));
    expect(controller.transform).toEqual({ x: 0, y: 0, scale: 1 });
  });

  it("marks the canvas as interacting", () => {
    mount();
    act(() => controller.zoomBy(1.5));
    expect(controller.style.willChange).toBe("transform");
  });
});

describe("usePanZoom — reset", () => {
  it("returns to the initial transform after panning and zooming", () => {
    mount({ initial: { x: 12, y: -4, scale: 1.25 } });
    wheel({ deltaY: -200 });
    pointer("pointerdown", { clientX: 0, clientY: 0 });
    pointer("pointermove", { clientX: 55, clientY: 55 });
    expect(controller.transform).not.toEqual({ x: 12, y: -4, scale: 1.25 });

    act(() => controller.reset());
    expect(controller.transform).toEqual({ x: 12, y: -4, scale: 1.25 });
  });

  it("keeps a stable identity while the initial transform is unchanged", () => {
    const view = render(<Harness initial={{ x: 0, y: 0, scale: 1 }} />);
    const first = controller.reset;
    view.rerender(<Harness initial={{ x: 0, y: 0, scale: 1 }} />);
    expect(controller.reset).toBe(first);
  });
});
