import { describe, expect, it } from "vitest";
import { cn } from "./utils";
import { BTN_DISABLED, BTN_GHOST, BTN_PRIMARY, INPUT_SURFACE } from "./control-classes";

/**
 * These constants exist to be composed with a call site's own layout
 * classes, and the whole point of the extraction was that doing so
 * reproduces the class set each site already had. The cases below pin
 * that contract against the exact strings that were in the tree.
 */
const set = (s: string) => new Set(s.split(/\s+/).filter(Boolean));

describe("control class constants", () => {
  it("carry tone only — no size, spacing or width", () => {
    for (const tone of [BTN_PRIMARY, BTN_GHOST, INPUT_SURFACE]) {
      for (const c of tone.split(" ")) {
        expect(c).not.toMatch(/^(h-|w-|px-|py-|p-|m[trblxy]?-|text-\[|flex-1$)/);
      }
    }
  });

  it("reproduces the primary button string it replaced", () => {
    expect(set(cn(BTN_PRIMARY, "h-8 px-3 rounded text-xs font-medium", BTN_DISABLED))).toEqual(
      set(
        "h-8 px-3 rounded text-xs font-medium bg-primary text-primary-foreground" +
          " hover:opacity-90 transition-opacity cursor-pointer disabled:opacity-50" +
          " disabled:cursor-not-allowed",
      ),
    );
  });

  it("reproduces the ghost button string it replaced", () => {
    expect(set(cn(BTN_GHOST, "h-8 px-3 rounded text-xs font-medium"))).toEqual(
      set(
        "h-8 px-3 rounded text-xs font-medium border border-border" +
          " hover:bg-secondary transition-colors cursor-pointer",
      ),
    );
  });

  it("reproduces the input surface string it replaced", () => {
    expect(set(cn(INPUT_SURFACE, "w-full px-3 py-2 text-sm"))).toEqual(
      set(
        "w-full rounded border border-border bg-background px-3 py-2 text-sm" +
          " focus:outline-none focus:ring-1 focus:ring-ring",
      ),
    );
  });

  it("lets a call site override a tone class by naming a conflicting one after it", () => {
    // `rounded-md` must win over INPUT_SURFACE's `rounded`, and
    // `transition-all` over BTN_PRIMARY's `transition-opacity`.
    expect(cn(INPUT_SURFACE, "rounded-md")).toContain("rounded-md");
    expect(cn(INPUT_SURFACE, "rounded-md").split(" ")).not.toContain("rounded");
    expect(cn(BTN_PRIMARY, "transition-all").split(" ")).not.toContain("transition-opacity");
  });
});
