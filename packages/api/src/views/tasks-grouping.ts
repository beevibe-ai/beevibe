/**
 * The `?lifecycle=` / `?view=` query filters, resolved to the status sets
 * the task-list SQL binds.
 *
 * The lifecycle lanes themselves live in
 * `@beevibe/core/domain/task-lifecycle` — this file used to carry its own
 * "server-side mirror" of the web board's mapping, and the two had
 * drifted. Only the saved-view shortcuts, which are an api-side concept
 * the board has no equivalent for, are still declared here.
 */

import {
  TASK_STATUSES_BY_LIFECYCLE,
  type TaskLifecycle,
} from "@beevibe/core/domain/task-lifecycle";
import type { TaskStatus } from "@beevibe/core";

export type Lifecycle = TaskLifecycle;

export {
  TASK_STATUSES_BY_LIFECYCLE,
  isTaskLifecycle,
} from "@beevibe/core/domain/task-lifecycle";

/**
 * Saved-view shortcut → status set. "all" and "mine" are intentionally
 * absent — "all" means no filter, "mine" routes to `assignee_id`.
 *
 * Composed from the lanes rather than listing statuses, so a new
 * `TaskStatus` joins both views through whichever lane it is mapped to.
 * `sprint` is everything still in flight; `timeline` is every task
 * there has ever been.
 */
const SPRINT_LANES: readonly TaskLifecycle[] = [
  "pending",
  "in_progress",
  "blocked",
  "in_review",
];

const TIMELINE_LANES: readonly TaskLifecycle[] = [
  ...SPRINT_LANES,
  "done",
  "archived",
];

function statusesForLanes(lanes: readonly TaskLifecycle[]): readonly TaskStatus[] {
  return lanes.flatMap((lane) => [...TASK_STATUSES_BY_LIFECYCLE[lane]]);
}

export const TASK_STATUSES_BY_VIEW: Partial<Record<string, readonly TaskStatus[]>> = {
  sprint: statusesForLanes(SPRINT_LANES),
  timeline: statusesForLanes(TIMELINE_LANES),
};
