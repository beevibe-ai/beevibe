"use client";

import { useState } from "react";
import Link from "next/link";
import { useMutation } from "@tanstack/react-query";
import { ModalOverlay } from "@/components/modal-overlay";
import { api } from "@/lib/api/client";

/**
 * The "save this run as a reusable capability" dialog.
 *
 * Two copies of this existed — `SaveCapabilityModal` in
 * `capabilities/runs/[id]/run-detail-client.tsx` and
 * `SaveAsCapabilityModal` in `tasks/[id]/task-detail-client.tsx`. Both
 * were ~135 lines around the same `learnedSkills.create` mutation, the
 * same two-state (form → saved) flow, the same name + goal_pattern
 * fields with the same `[a-z0-9-]{2,64}` pattern attribute, and the
 * same success panel linking to /capabilities.
 *
 * What genuinely differs between the two call sites is only where the
 * defaults come from: the run page derives them from the `RepoRun`
 * (repo URL → slug, run goal → first sentence) while the task page
 * derives them from the work product (`slugify(wp.title)`,
 * `wp.summary ?? wp.title`). So the defaults are props and the dialog
 * itself is one component.
 *
 * `summaryPattern` is the run page's extra affordance — a one-click
 * swap to the agent's own summary of what it did, which is often a
 * better goal pattern than the first sentence of the request. The task
 * page has nothing equivalent to offer, so it passes nothing and the
 * control doesn't render.
 *
 * Built on {@link ModalOverlay} rather than carrying a third hand-rolled
 * backdrop. Note this does change how these two dialogs look: they used
 * `bg-black/50` and `bg-black/60` respectively, where ModalOverlay uses
 * the app's standard blurred backdrop. The two already disagreed with
 * each other and with the app's other two dialogs, so this settles them
 * on one — deliberate, and the only visual change here.
 */
export function SaveCapabilityModal({
  repoRunId,
  initialName,
  initialGoal,
  summaryPattern,
  onClose,
}: {
  repoRunId: string;
  initialName: string;
  initialGoal: string;
  /** Optional one-click alternative goal pattern (the agent's summary). */
  summaryPattern?: string;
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

  const body = done ? (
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
        className="w-full rounded-md border border-border/40 px-4 py-2 text-sm hover:bg-secondary/50 transition-colors"
      >
        Close
      </button>
    </div>
  ) : (
    <div className="space-y-4">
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
          className="w-full rounded-md border border-border/40 bg-background/50 px-3 py-2 text-sm focus:outline-none focus:border-border focus:bg-background focus:ring-1 focus:ring-ring/30 transition-colors"
        />
        <p className="text-[11px] text-muted-foreground mt-1">
          Lowercase letters, numbers, hyphens — 2–64 chars. Becomes the slash
          command (e.g. /skill/
          <span className="font-mono">{name || "your-name"}</span>).
        </p>
      </div>
      <div>
        <div className="flex items-baseline justify-between mb-1">
          <label className="text-xs font-medium text-muted-foreground">Goal pattern</label>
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
          required
          className="w-full rounded-md border border-border/40 bg-background/50 px-3 py-2 text-sm resize-none focus:outline-none focus:border-border focus:bg-background focus:ring-1 focus:ring-ring/30 transition-colors"
        />
        <p className="text-[11px] text-muted-foreground mt-1">
          What kind of goals should reuse this recipe? find_repo full-text-matches
          future goals against this. Edit the default down to the reusable bit —
          drop Context and one-time phrases.
        </p>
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
          {save.isPending ? "Saving…" : "Save"}
        </button>
      </div>
    </div>
  );

  return (
    <ModalOverlay
      onClose={onClose}
      className="p-6"
      // Only the form half submits; the success panel has no inputs, and
      // giving it an onSubmit would make its Close button a submit button.
      onSubmit={
        done
          ? undefined
          : (e) => {
              e.preventDefault();
              save.mutate();
            }
      }
    >
      <h2 className="text-base font-semibold mb-1">Save as capability</h2>
      <p className="text-xs text-muted-foreground mb-4">
        Adds this run to your team&apos;s learned-skill registry. Specialist agents
        will pick it up via find_repo on matching goals.
      </p>
      {body}
    </ModalOverlay>
  );
}
