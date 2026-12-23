import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * The shared text-input skin.
 *
 * This exact 90-character Tailwind string was written out at eight call
 * sites across five files — both credential pages, the invite dialogs in
 * `user-widget` and `room-detail-client`, and `rooms-list-client`. A string
 * that long, repeated that often, drifts by a character and nobody notices
 * until two inputs on the same screen have different focus rings.
 *
 * Exported as a bare class string rather than wrapped in a component: the
 * call sites need different element shapes around it (controlled, readOnly,
 * `font-mono`) and only want the skin. Compose with `cn` to extend it —
 * `cn(inputClass, "font-mono")`.
 */
export const inputClass =
  "w-full rounded border border-border bg-background px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-ring";
