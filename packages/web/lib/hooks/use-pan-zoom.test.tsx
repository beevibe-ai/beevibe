import { describe, expect, it } from "vitest";
import { act, render, renderHook } from "@testing-library/react";
import { useEffect, useRef } from "react";
import { usePanZoom } from "./use-pan-zoom";

/**
 * The hook's one piece of real math is the cursor-anchored zoom, which the
 * wheel handler and the `zoomBy` buttons now share. These pin the invariant
 * that sharing is supposed to preserve: whatever point you zoom around stays
 * under itself afterwards, and the scale stays inside its clamp.
 *
 * happy-dom gives every element a zero-sized rect, so the container's is
 * stubbed — the anchor arithmetic is entirely rect-relative.
 */
const RECT = { width: 800, height: 600, left: 100, top: 50 };

function stubRect(el: HTMLElement) {
  el.getBoundingClientRect = () =>
    ({
      ...RECT,
      right: RECT.left + RECT.width,
      bottom: RECT.top + RECT.height,
      x: RECT.left,
      y: RECT.top,
      toJSON: () => "",
    }) as DOMRect;
}

/**
 * Render a real consumer rather than the bare hook: the wheel/pointer
 * listeners bind in an effect that reads `containerRef.current`, so the ref
 * has to be attached by React during commit — assigning it afterwards is too
 * late and the effect would bail on a null container.
 */
function setup(opts?: Parameters<typeof usePanZoom>[0]) {
  let api!: ReturnType<typeof usePanZoom>;
  let el!: HTMLDivElement;

  function Canvas() {
    const pz = usePanZoom(opts);
    api = pz;
    const captured = useRef(false);
    // Stub the rect before the hook's own effects can read it.
    if (pz.containerRef.current && !captured.current) {
      captured.current = true;
      el = pz.containerRef.current;
      stubRect(el);
    }
    useEffect(() => {
      if (pz.containerRef.current) {
        el = pz.containerRef.current;
        stubRect(el);
      }
    });
    return <div ref={pz.containerRef} style={pz.style} />;
  }

  render(<Canvas />);
  return {
    get el() {
      return el;
    },
    hook: {
      get result() {
        return { current: api };
      },
    },
  };
}

/** Where a world-space point currently lands in container space. */
function project(t: { x: number; y: number; scale: number }, wx: number, wy: number) {
  return { px: t.x + wx * t.scale, py: t.y + wy * t.scale };
}

function wheel(el: HTMLElement, deltaY: number, clientX: number, clientY: number) {
  const e = new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true });
  // happy-dom drops clientX/clientY from the WheelEvent init dict, so the
  // cursor position has to be pinned on afterwards or the anchor math reads
  // undefined and yields NaN.
  Object.defineProperty(e, "clientX", { value: clientX });
  Object.defineProperty(e, "clientY", { value: clientY });
  act(() => {
    el.dispatchEvent(e);
  });
}

describe("usePanZoom", () => {
  it("starts at the identity transform", () => {
    const { hook } = setup();
    expect(hook.result.current.transform).toEqual({ x: 0, y: 0, scale: 1 });
  });

  it("honours an initial transform", () => {
    const { hook } = setup({ initial: { x: -40, y: 12, scale: 1.5 } });
    expect(hook.result.current.transform).toEqual({ x: -40, y: 12, scale: 1.5 });
  });

  it("keeps the point under the cursor fixed while wheel-zooming", () => {
    const { el, hook } = setup();
    // Container-space (300, 200) → world-space (300, 200) at identity.
    const clientX = RECT.left + 300;
    const clientY = RECT.top + 200;
    const worldX = 300;
    const worldY = 200;

    wheel(el, -200, clientX, clientY);

    const after = hook.result.current.transform;
    expect(after.scale).toBeGreaterThan(1);
    const { px, py } = project(after, worldX, worldY);
    expect(px).toBeCloseTo(300, 6);
    expect(py).toBeCloseTo(200, 6);
  });

  it("zooms out on a positive deltaY", () => {
    const { el, hook } = setup();
    wheel(el, 200, RECT.left + 10, RECT.top + 10);
    expect(hook.result.current.transform.scale).toBeLessThan(1);
  });

  it("keeps the container centre fixed while zooming by button", () => {
    const { hook } = setup();
    // Centre of the container in container space; world-space is the same
    // at identity.
    const cx = RECT.width / 2;
    const cy = RECT.height / 2;

    act(() => hook.result.current.zoomBy(1.25));

    const after = hook.result.current.transform;
    expect(after.scale).toBeCloseTo(1.25, 6);
    const { px, py } = project(after, cx, cy);
    expect(px).toBeCloseTo(cx, 6);
    expect(py).toBeCloseTo(cy, 6);
  });

  it("clamps the scale at both ends and stops moving once pinned", () => {
    const { hook } = setup({ minScale: 0.5, maxScale: 2 });

    act(() => hook.result.current.zoomBy(100));
    expect(hook.result.current.transform.scale).toBe(2);
    const pinnedIn = hook.result.current.transform;
    // Already clamped: a further zoom-in must be a no-op, not a pan.
    act(() => hook.result.current.zoomBy(100));
    expect(hook.result.current.transform).toEqual(pinnedIn);

    act(() => hook.result.current.zoomBy(0.0001));
    expect(hook.result.current.transform.scale).toBe(0.5);
    const pinnedOut = hook.result.current.transform;
    act(() => hook.result.current.zoomBy(0.0001));
    expect(hook.result.current.transform).toEqual(pinnedOut);
  });

  it("resets back to the initial transform", () => {
    const { hook } = setup({ initial: { x: 5, y: 6, scale: 1.2 } });
    act(() => hook.result.current.zoomBy(1.5));
    expect(hook.result.current.transform.scale).not.toBeCloseTo(1.2, 6);

    act(() => hook.result.current.reset());
    expect(hook.result.current.transform).toEqual({ x: 5, y: 6, scale: 1.2 });
  });

  it("exposes the transform as a CSS string", () => {
    const { hook } = setup({ initial: { x: 10, y: 20, scale: 2 } });
    expect(hook.result.current.style.transform).toBe("translate(10px, 20px) scale(2)");
    expect(hook.result.current.style.transformOrigin).toBe("0 0");
  });
});
