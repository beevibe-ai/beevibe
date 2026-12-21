"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import { api } from "@/lib/api/client";

/**
 * Page-specific wording for {@link SaveCapabilityModal}.
 *
 * The run-detail and task-detail entry points describe the same action
 * to different audiences ("goal pattern" to someone looking at a repo
 * run, "when should this trigger?" to someone reviewing a work
 * product), so the copy stays a caller's choice while the form,
 * validation and mutation are shared.
 */
export interface SaveCapabilityCopy {
  /** Sub-heading under "Save as capability". */
  description: ReactNode;
  /** Hint under the name field; takes the live value so it can echo it. */
  nameHint: (name: string) => ReactNode;
  goalLabel: string;
  goalHint: ReactNode;
  goalPlaceholder?: string;
  submitLabel: string;
}

/**
 * "Save as capability" dialog — registers a repo run as a learned skill.
 *
 * Both entry points (the capability run detail page and the work-product
 * card on task detail) carried a near-identical ~120-line copy of this:
 * the same `name`/`goal`/`done` state machine, the same
 * `learnedSkills.create` mutation, the same success panel with the
 * "View in Capabilities" link, and the same two-field form. Only the
 * product copy, an optional "use the agent's summary" shortcut, and a
 * drifted set of Tailwind classes differed.
 *
 * The two had drifted visually — the run page had the newer treatment
 * (softened borders, `focus:ring-1`, emerald success text), the task
 * page the older one (plain `border`, `focus:ring-2`, green). This
 * keeps the run page's, so the dialog now looks the same from both
 * entry points.
 */
export function SaveCapabilityModal({
  repoRunId,
  initialName,
  initialGoal,
  summaryPattern,
  copy,
  onClose,
}: {
  repoRunId: string;
  initialName: string;
  initialGoal: string;
  /**
   * An alternative goal pattern to offer in one click. The run page
   * passes the agent's own summary; when it is absent, or already the
   * current value, the shortcut is not rendered.
   */
  summaryPattern?: string;
  copy: SaveCapabilityCopy;
  onClose: () => void;
}) {
  const [name, setName] = useState(initialName);
  const [goal, setGoal] = useState(initialGoal);
  const [done, setDone] = useState(false);
  const save = useMutation({
    mutationFn: () =>
      api.learnedSkills.create({ name, goal_pattern: goal, repo_run_id: repoRunId }),
    onSuccess: () => setDone(true),
  });

  const fieldClass =
    "w-full rounded-md border border-border/40 bg-background/50 px-3 py-2 text-sm focus:outline-none focus:border-border focus:bg-background focus:ring-1 focus:ring-ring/30 transition-colors";

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-card rounded-lg shadow-2xl ring-1 ring-border/40 w-full max-w-md p-6">
        <h2 className="text-base font-semibold mb-1">Save as capability</h2>
        <p className="text-xs text-muted-foreground mb-4">{copy.description}</p>
        {done ? (
          <div className="space-y-3">
            <p className="text-sm text-emerald-600 dark:text-emerald-400">
              ✓ Saved as <strong>{name}</strong>.
            </p>
            <Link
              href="/capabilities"
              className="block text-center w-full rounded-md bg-foreground text-background px-4 py-2 text-sm font-medium hover:opacity-90"
            >
              View in Capabilities →
            </Link>
            <button
              type="button"
              onClick={onClose}
              className="w-full rounded-md border border-border/40 px-4 py-2 text-sm hover:bg-secondary/50 transition-colors"
            >
              Close
            </button>
          </div>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              save.mutate();
            }}
            className="space-y-4"
          >
            <div>
              <label className="text-xs font-medium text-muted-foreground block mb-1">
                Capability name
              </label>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="extract-pdf-tables"
                pattern="[a-z0-9-]{2,64}"
                required
                className={fieldClass}
              />
              <p className="text-[11px] text-muted-foreground mt-1">{copy.nameHint(name)}</p>
            </div>
            <div>
              <div className="flex items-baseline justify-between mb-1">
                <label className="text-xs font-medium text-muted-foreground">
                  {copy.goalLabel}
                </label>
                {summaryPattern && summaryPattern !== goal ? (
                  <button
                    type="button"
                    onClick={() => setGoal(summaryPattern)}
                    className="text-[11px] text-muted-foreground hover:text-foreground transition-colors"
                  >
                    Use agent&apos;s summary →
                  </button>
                ) : null}
              </div>
              <textarea
                value={goal}
                onChange={(e) => setGoal(e.target.value)}
                rows={3}
                placeholder={copy.goalPlaceholder}
                required
                className={`${fieldClass} resize-none`}
              />
              <p className="text-[11px] text-muted-foreground mt-1">{copy.goalHint}</p>
            </div>
            {save.error ? (
              <p className="text-xs text-red-500">
                {save.error instanceof Error ? save.error.message : "Save failed."}
              </p>
            ) : null}
            <div className="flex gap-2 pt-1">
              <button
                type="button"
                onClick={onClose}
                className="flex-1 rounded-md border border-border/40 px-4 py-2 text-sm hover:bg-secondary/50 transition-colors"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={save.isPending}
                className="flex-1 rounded-md bg-foreground text-background px-4 py-2 text-sm font-medium hover:opacity-90 disabled:opacity-50"
              >
                {save.isPending ? "Saving…" : copy.submitLabel}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
