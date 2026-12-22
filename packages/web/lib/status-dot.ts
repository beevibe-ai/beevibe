import type { SessionStatus, TaskStatus } from "@beevibe/core";

/**
 * Canonical status → dot-indicator classes for the small round status
 * dots rendered across the app (chat reference cards, detail-page status
 * pills, the agent page's recent-activity rows).
 *
 * Single source of truth. Three call sites used to carry their own copy
 * of this mapping and had drifted apart: `cancelled` rendered as a faded
 * `bg-muted-foreground/40` in chat reference cards but as the solid
 * `bg-status-cancelled` token in pills, `revision` took the review accent
 * in one place and the running accent in another, and live work
 * (`in_progress` / `running`) only got the breathing pulse in two of the
 * three. Keyed over `TaskStatus | SessionStatus` so adding a status to
 * either union is a type error here until it gets a dot.
 *
 * Statuses that mean different things per entity keep their own mapping
 * at the call site — an escalation's `pending` is "needs attention"
 * (review accent), not a task's "not started yet". Connection-health
 * dots (`LiveStatusDot`) are a separate vocabulary and deliberately
 * excluded.
 */
export const STATUS_DOT_CLASS: Record<TaskStatus | SessionStatus, string> = {
  pending: "bg-status-pending",
  assigned: "bg-status-pending",
  in_progress: "bg-status-running animate-pulse-breathe",
  revision: "bg-status-running animate-pulse-breathe",
  needs_revision: "bg-status-running animate-pulse-breathe",
  running: "bg-status-running animate-pulse-breathe",
  review: "bg-status-review",
  blocked: "bg-status-blocked",
  done: "bg-status-done",
  succeeded: "bg-status-done",
  failed: "bg-status-failed",
  cancelled: "bg-status-cancelled",
};

/** Fallback for the muted grey dot used when a status is unknown. */
export const UNKNOWN_STATUS_DOT_CLASS = "bg-muted-foreground/40";

/**
 * Dot classes for a status that arrives as a bare string (chat reference
 * cards resolve ids to whichever entity they point at, so the status is
 * not narrowed at the call site).
 */
export function statusDotClass(status: string): string {
  return (
    STATUS_DOT_CLASS[status as TaskStatus | SessionStatus] ?? UNKNOWN_STATUS_DOT_CLASS
  );
}
