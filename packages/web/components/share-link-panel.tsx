"use client";

import type { ReactNode } from "react";
import { useCopyToClipboard } from "@/lib/hooks/use-copy-to-clipboard";

/**
 * The "here's a link, copy it" block shown by both invite dialogs.
 *
 * `user-widget`'s Invite-a-teammate and the room detail page's
 * Invite-to-room had the same twenty lines: a bordered `bg-muted/40`
 * box, an explainer line, a read-only monospace input that selects
 * itself on focus, and a Copy button that flips to "Copied". Only the
 * explainer prose differed, so that is the one thing left to the
 * caller.
 *
 * Owning the `useCopyToClipboard` call here is deliberate — the copied
 * flag belongs to this button and nothing else on either dialog read it.
 */
export function ShareLinkPanel({
  link,
  children,
}: {
  link: string;
  /** The explainer line above the link. */
  children: ReactNode;
}) {
  const { copied, copy } = useCopyToClipboard();

  return (
    <div className="mt-3 rounded border border-border bg-muted/40 p-3">
      <div className="text-[11px] text-muted-foreground mb-1.5">{children}</div>
      <div className="flex items-center gap-1.5">
        <input
          readOnly
          value={link}
          className="flex-1 rounded border border-border bg-background px-2 py-1.5 text-[11px] font-mono"
          onFocus={(e) => e.currentTarget.select()}
        />
        <button
          type="button"
          onClick={() => void copy(link)}
          className="h-7 px-2.5 rounded text-[11px] font-medium border border-border hover:bg-secondary transition-colors cursor-pointer shrink-0"
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
    </div>
  );
}
