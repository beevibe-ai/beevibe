/**
 * The shared tone fragments behind this app's hand-written buttons and
 * text inputs.
 *
 * There is no `<Button>` / `<Input>` component here, and the controls that
 * stand in for them are plain `<button>` / `<a>` / `<Link>` / `<input>`
 * elements carrying a full Tailwind class string. The *layout* half of that
 * string is genuinely per-call-site (`h-7 px-2.5 text-[11px]` on a chip,
 * `h-9 px-4 text-sm` on a form's submit, `flex-1` vs `w-full` on an input),
 * but the *tone* half — colors, hover, transition, cursor, focus ring — was
 * repeated verbatim: 16 copies of the primary recipe, 15 of the bordered
 * one, 13 of the input surface, across 16 files.
 *
 * Each constant below is only the part that was character-for-character
 * identical at every site it replaces, so composing it with a call site's
 * own layout classes reproduces exactly the class set that site already had:
 *
 * ```tsx
 * <button className={cn(BTN_PRIMARY, "h-8 px-3 rounded text-xs font-medium", BTN_DISABLED)}>
 * ```
 *
 * `escalation-detail-client.tsx` had already pulled {@link INPUT_SURFACE}'s
 * full string out as a local `inputClass`; this is that, shared.
 *
 * Deliberately not a component: these are `<Link>`s and `<a>`s as often as
 * `<button>`s, and the per-site layout classes outnumber the shared ones.
 * Compose with `cn` (which runs `tailwind-merge`) so a call site can still
 * override a tone class by naming a conflicting one after it.
 */

/** Filled call-to-action. Pair with `rounded`, `font-medium` and a size. */
export const BTN_PRIMARY =
  "bg-primary text-primary-foreground hover:opacity-90 transition-opacity cursor-pointer";

/**
 * Bordered secondary action — the Cancel next to a {@link BTN_PRIMARY}
 * Save, and the standalone chip buttons in detail headers.
 */
export const BTN_GHOST =
  "border border-border hover:bg-secondary transition-colors cursor-pointer";

/**
 * The disabled pair that accompanies most of the above. Kept separate
 * because a handful of controls deliberately dim without also swapping the
 * cursor, and folding the two together would have changed those.
 */
export const BTN_DISABLED = "disabled:opacity-50 disabled:cursor-not-allowed";

/**
 * Text input / textarea / select surface. Pair with a width (`w-full` or
 * `flex-1`), padding and text size.
 */
export const INPUT_SURFACE =
  "rounded border border-border bg-background focus:outline-none focus:ring-1 focus:ring-ring";
