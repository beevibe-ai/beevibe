"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { useMutation } from "@tanstack/react-query";
import { api } from "@/lib/api/client";
import { ModalOverlay } from "@/components/modal-overlay";

/** The house styling for a form control inside a modal, per the invite dialogs. */
const FIELD_CLASS =
  "w-full rounded border border-border bg-background px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-ring";

/**
 * "Save as capability" — name a repo run and a goal pattern, then POST it to
 * the learned-skill registry.
 *
 * The run detail page and the task detail page both offer this, and both had
 * built the whole thing locally: the same `name` / `goal` / `done` state, the
 * same `api.learnedSkills.create` mutation, the same done-state with its
 * "View in Capabilities" link, and the same two-field form down to the
 * `pattern="[a-z0-9-]{2,64}"` on the name input. Roughly 120 lines each.
 *
 * Having been written twice they had drifted apart in the usual ways — two
 * backdrop tints, two card treatments, two input focus styles, emerald vs.
 * green for the success line. Those are unified here on what the rest of the
 * app already does: `ModalOverlay` for the backdrop and card (the same
 * component the two invite dialogs use) and {@link FIELD_CLASS} for the
 * controls.
 *
 * The prose is NOT unified. Both surfaces describe the feature in their own
 * terms — the run page explains `find_repo` matching, the task page keeps it
 * plain — and which wording is right is a product call, not a refactor's. So
 * every string a reader sees arrives as a prop and both call sites keep
 * exactly the copy they had.
 */
export function SaveCapabilityModal({
  repoRunId,
  initialName,
  initialGoal,
  blurb,
  nameHint,
  goalLabel,
  goalPlaceholder,
  goalHint,
  goalSuggestion,
  submitLabel,
  onClose,
}: {
  repoRunId: string;
  initialName: string;
  initialGoal: string;
  /** One-line explanation under the heading. */
  blurb: ReactNode;
  /**
   * Helper text under the name field. Takes the current value because the
   * run page previews the slash command the name will produce as it is typed.
   */
  nameHint: (name: string) => ReactNode;
  /** Label for the goal field — the two surfaces name this differently. */
  goalLabel: string;
  goalPlaceholder?: string;
  /** Helper text under the goal field. */
  goalHint: ReactNode;
  /**
   * An alternative goal offered as a one-click fill, shown beside the label.
   * The run page offers the agent's own summary here; the task page has
   * nothing to offer and omits it.
   */
  goalSuggestion?: { label: string; value: string };
  submitLabel: string;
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

  return (
    <ModalOverlay onClose={onClose} className="p-6">
      <h2 className="text-base font-semibold mb-1">Save as capability</h2>
      <p className="text-xs text-muted-foreground mb-4">{blurb}</p>
      {done ? (
        <div className="space-y-3">
          <p className="text-sm text-emerald-600 dark:text-emerald-400">
            ✓ Saved as <strong>{name}</strong>.
          </p>
          <Link
            href="/capabilities"
            className="block text-center w-full rounded-md bg-foreground text-background px-4 py-2 text-sm font-medium hover:opacity-90 transition-opacity"
          >
            View in Capabilities →
          </Link>
          <button
            type="button"
            onClick={onClose}
            className="w-full rounded-md border border-border px-4 py-2 text-sm hover:bg-secondary/50 transition-colors"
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
              className={FIELD_CLASS}
            />
            <p className="text-xs text-muted-foreground mt-1">{nameHint(name)}</p>
          </div>
          <div>
            <div className="flex items-baseline justify-between mb-1">
              <label className="text-xs font-medium text-muted-foreground">{goalLabel}</label>
              {goalSuggestion && goalSuggestion.value !== goal ? (
                <button
                  type="button"
                  onClick={() => setGoal(goalSuggestion.value)}
                  className="text-xs text-muted-foreground hover:text-foreground transition-colors"
                >
                  {goalSuggestion.label}
                </button>
              ) : null}
            </div>
            <textarea
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              rows={3}
              placeholder={goalPlaceholder}
              required
              className={`${FIELD_CLASS} resize-none`}
            />
            <p className="text-xs text-muted-foreground mt-1">{goalHint}</p>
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
              className="flex-1 rounded-md border border-border px-4 py-2 text-sm hover:bg-secondary/50 transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={save.isPending}
              className="flex-1 rounded-md bg-foreground text-background px-4 py-2 text-sm font-medium hover:opacity-90 transition-opacity disabled:opacity-50"
            >
              {save.isPending ? "Saving…" : submitLabel}
            </button>
          </div>
        </form>
      )}
    </ModalOverlay>
  );
}
