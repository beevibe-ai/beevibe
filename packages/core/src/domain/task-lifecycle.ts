/**
 * The task lifecycle lanes — the single mapping from `TaskStatus` to the
 * coarse bucket a human reads it as.
 *
 * This was maintained as two parallel copies: `packages/web/lib/
 * tasks-grouping.ts` (status → board lane) and `packages/api/src/views/
 * tasks-grouping.ts` (lifecycle → status set, for the SQL filter), the
 * latter carrying a comment that called itself a "server-side mirror" of
 * the former. The two had already drifted in both directions:
 *
 *   - the api folded `blocked` into `in_review`, while the board gave it
 *     a lane of its own;
 *   - the api folded `failed` + `cancelled` into `done`, while the board
 *     put them in `archived` and hid them by default.
 *
 * So `GET /task?lifecycle=done` answered with tasks the UI would never
 * show under Done, and `?lifecycle=blocked` / `?lifecycle=archived` —
 * both well-typed on the web client — were silently dropped by the route
 * validator and answered with an unfiltered list.
 *
 * Everything here is pure and dependency-free (the only import is a
 * type, which erases), so it is safe in the browser bundle.
 *
 * IMPORT THIS VIA `@beevibe/core/domain/task-lifecycle`, NOT the package
 * root — same reason as `domain/format.ts`: the root barrel re-exports
 * `./auth`, which reaches for `node:crypto`, and a *value* import of the
 * root from a client component fails `next build`.
 */

import type { TaskStatus } from "./task.js";

/**
 * Lane keys in workflow order, left to right.
 *
 * `blocked` sits between `in_progress` and `in_review` because that is
 * where blockers arise: work started, hit an impasse, needs unblocking
 * before it can land in review. It is deliberately NOT folded into
 * `in_review` — blocked means "waiting on an external dependency",
 * review means "waiting on a human verdict", and they call for
 * different action from the person reading the board.
 *
 * `archived` is last and excluded from {@link VISIBLE_TASK_LIFECYCLES}:
 * `failed` and `cancelled` are terminal-but-not-success, and `done`
 * should read as "this shipped".
 */
export type TaskLifecycle =
  | "pending"
  | "in_progress"
  | "blocked"
  | "in_review"
  | "done"
  | "archived";

/** Every lane, workflow order, `archived` last. */
export const TASK_LIFECYCLES: readonly TaskLifecycle[] = [
  "pending",
  "in_progress",
  "blocked",
  "in_review",
  "done",
  "archived",
] as const;

/**
 * The lanes a board shows by default — {@link TASK_LIFECYCLES} without
 * `archived`, which hides behind a toggle so the morgue stays reachable
 * without dominating the board.
 */
export const VISIBLE_TASK_LIFECYCLES: readonly TaskLifecycle[] = [
  "pending",
  "in_progress",
  "blocked",
  "in_review",
  "done",
] as const;

/**
 * Status → lane. Exhaustive over `TaskStatus` by construction: adding a
 * status to the union without placing it here is a compile error, which
 * is the property both copies were missing (a new status used to land in
 * whichever lane each side happened to list it under, or none).
 */
export const TASK_LIFECYCLE_OF: Record<TaskStatus, TaskLifecycle> = {
  pending: "pending",
  assigned: "pending",
  in_progress: "in_progress",
  revision: "in_progress",
  needs_revision: "in_progress",
  blocked: "blocked",
  review: "in_review",
  done: "done",
  failed: "archived",
  cancelled: "archived",
};

/**
 * Lane → the statuses in it, inverted from {@link TASK_LIFECYCLE_OF} at
 * module load rather than written out a second time. Backs the api's
 * `?lifecycle=` SQL filter.
 */
export const TASK_STATUSES_BY_LIFECYCLE: Record<
  TaskLifecycle,
  readonly TaskStatus[]
> = invertLifecycleMap();

function invertLifecycleMap(): Record<TaskLifecycle, readonly TaskStatus[]> {
  const byLane = Object.fromEntries(
    TASK_LIFECYCLES.map((lane) => [lane, [] as TaskStatus[]]),
  ) as Record<TaskLifecycle, TaskStatus[]>;
  for (const [status, lane] of Object.entries(TASK_LIFECYCLE_OF) as Array<
    [TaskStatus, TaskLifecycle]
  >) {
    byLane[lane].push(status);
  }
  return byLane;
}

/** True when the status belongs to the hidden-by-default `archived` lane. */
export function isArchivedTaskStatus(status: TaskStatus): boolean {
  return TASK_LIFECYCLE_OF[status] === "archived";
}

/** Narrow an untrusted query-string value to a lane key. */
export function isTaskLifecycle(value: unknown): value is TaskLifecycle {
  return (
    typeof value === "string" &&
    (TASK_LIFECYCLES as readonly string[]).includes(value)
  );
}
