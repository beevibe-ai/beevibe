import {
  TASK_LIFECYCLE_OF,
  TASK_LIFECYCLES,
  VISIBLE_TASK_LIFECYCLES,
  isArchivedTaskStatus,
  type TaskLifecycle,
} from "@beevibe/core/domain/task-lifecycle";
import type { TaskListItem } from "@/lib/types/tasks";
import type { BoardLane } from "@/components/tasks/board-column";

/**
 * Board grouping — lane *presentation* only. Which status belongs in
 * which lane, and the lane order, come from
 * `@beevibe/core/domain/task-lifecycle`, shared with the api's
 * `?lifecycle=` filter so the two can't drift (they had: see that
 * module's header).
 */

export type Lifecycle = TaskLifecycle;

const LANE_LABELS: Record<TaskLifecycle, string> = {
  pending: "Pending",
  in_progress: "In progress",
  blocked: "Blocked",
  in_review: "In review",
  done: "Done",
  archived: "Archived",
};

const LANE_DOTS: Record<TaskLifecycle, string> = {
  pending: "bg-muted-foreground/50",
  in_progress: "bg-status-running",
  blocked: "bg-status-blocked",
  in_review: "bg-status-review",
  done: "bg-status-done",
  archived: "bg-muted-foreground/40",
};

interface GroupOptions {
  /** Append the Archived lane (failed + cancelled). Default: false. */
  showArchived?: boolean;
}

export function groupTasks(
  tasks: TaskListItem[],
  options: GroupOptions = {},
): BoardLane[] {
  const buckets = Object.fromEntries(
    TASK_LIFECYCLES.map((lane) => [lane, [] as TaskListItem[]]),
  ) as Record<TaskLifecycle, TaskListItem[]>;
  for (const t of tasks) buckets[TASK_LIFECYCLE_OF[t.status]].push(t);
  const lanes = options.showArchived ? TASK_LIFECYCLES : VISIBLE_TASK_LIFECYCLES;
  return lanes.map((key) => ({
    key,
    label: LANE_LABELS[key],
    dot: LANE_DOTS[key],
    count: buckets[key].length,
    tasks: buckets[key],
  }));
}

/** Count of failed+cancelled tasks — drives the "X archived" toggle. */
export function countArchivedTasks(tasks: TaskListItem[]): number {
  let n = 0;
  for (const t of tasks) {
    if (isArchivedTaskStatus(t.status)) n += 1;
  }
  return n;
}
