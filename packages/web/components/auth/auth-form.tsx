import type { ComponentType, FormEvent, ReactNode } from "react";
import { AlertTriangle, Loader2 } from "lucide-react";
import { cn, inputClass } from "@/lib/utils";

/**
 * The shared chrome of the two credential pages, `/sign-in` and `/sign-up`.
 *
 * Both are the same card: a centred `<main>`, a bordered `<form>`, a header
 * with a lucide glyph in a primary-tinted square, labelled text inputs, an
 * inline error line, a submit button that swaps its glyph for a spinner, and
 * a hairline footer linking to the other page. Every one of those was written
 * out twice, including the input's 90-character Tailwind string — which also
 * appears, byte-identical, in three non-auth call sites, and now lives once
 * in `lib/utils` as `inputClass`.
 *
 * Only the copy, the glyphs and the field list differ between the two pages,
 * so those are the props; the layout and the focus/disabled treatment live
 * here. Keeping it in one place is mostly about the states that are easy to
 * forget on a second copy: every control takes `disabled` while a submit is
 * in flight, so a double-submit can't mint two people.
 */

export function AuthCard({
  icon: Icon,
  title,
  blurb,
  onSubmit,
  children,
  footer,
}: {
  /** Glyph for the header square. Swaps with the page's mode on sign-in. */
  icon: ComponentType<{ className?: string }>;
  title: string;
  blurb: ReactNode;
  onSubmit: (e: FormEvent) => void;
  children: ReactNode;
  footer: ReactNode;
}) {
  return (
    <main className="min-h-screen flex items-center justify-center px-6 bg-background">
      <form
        onSubmit={onSubmit}
        className="w-full max-w-sm bg-card border border-border rounded-lg p-6 shadow-sm"
      >
        <header className="mb-5">
          <div className="inline-flex items-center justify-center h-10 w-10 rounded-md bg-primary text-primary-foreground mb-3">
            <Icon className="h-5 w-5" />
          </div>
          <h1 className="text-lg font-semibold tracking-tight">{title}</h1>
          <p className="mt-1 text-xs text-muted-foreground leading-relaxed">{blurb}</p>
        </header>
        {children}
        <footer className="mt-5 pt-4 border-t border-border/60 text-[11px] text-muted-foreground leading-relaxed">
          {footer}
        </footer>
      </form>
    </main>
  );
}

/**
 * A labelled input. `first` drops the top margin — the first field in a card
 * sits flush under the header, the rest get `mt-3`.
 */
export function AuthField({
  id,
  label,
  first,
  className,
  ...input
}: {
  id: string;
  label: string;
  first?: boolean;
} & Omit<React.InputHTMLAttributes<HTMLInputElement>, "id" | "className"> & {
    className?: string;
  }) {
  return (
    <>
      <label
        className={cn("block text-xs font-medium text-foreground mb-1.5", !first && "mt-3")}
        htmlFor={id}
      >
        {label}
      </label>
      <input id={id} className={cn(inputClass, className)} {...input} />
    </>
  );
}

/** The inline failure line under the fields. Renders nothing without a message. */
export function AuthError({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <div className="mt-3 flex items-start gap-1.5 text-xs text-status-failed">
      <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
      <span>{message}</span>
    </div>
  );
}

/**
 * The primary submit. While `submitting`, the glyph becomes a spinner and the
 * label becomes `pendingLabel` — and the button is disabled regardless of
 * what the caller passed for `disabled`, so the in-flight guard can't be
 * forgotten at a call site.
 */
export function AuthSubmit({
  icon: Icon,
  label,
  pendingLabel,
  submitting,
  disabled,
}: {
  icon: ComponentType<{ className?: string }>;
  label: string;
  pendingLabel: string;
  submitting: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type="submit"
      disabled={submitting || disabled}
      className="mt-5 w-full inline-flex items-center justify-center gap-1.5 h-9 rounded text-sm font-medium bg-primary text-primary-foreground hover:opacity-90 transition-opacity cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
    >
      {submitting ? (
        <>
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          {pendingLabel}
        </>
      ) : (
        <>
          <Icon className="h-3.5 w-3.5" />
          {label}
        </>
      )}
    </button>
  );
}
