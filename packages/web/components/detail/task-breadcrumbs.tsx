import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * The `Tasks › <task> › <leaf>` trail above a task-scoped detail page.
 *
 * Both pages that nest under a task — the session detail and the work-product
 * detail — carried their own `Breadcrumbs`, and the two were identical down to
 * every class: the same `gap-1.5 text-xs text-muted-foreground mb-4` nav, the
 * same `max-w-[18rem] truncate` task link, the same `h-3 w-3` chevrons. Only
 * the last crumb differed, and only in styling — the work product renders a
 * truncated title, the session a monospace short id.
 *
 * They are both passed as `DetailGate`'s `nav`, so a change to the trail (an
 * added crumb, a different separator) has to land on both to avoid the two
 * task-scoped pages disagreeing about where the user is. `leafClassName`
 * carries the one genuine difference instead.
 */
export function TaskBreadcrumbs({
  taskId,
  taskTitle,
  leaf,
  leafClassName,
}: {
  taskId: string;
  /** Already resolved by the caller — the session page falls back to a short id. */
  taskTitle: string;
  leaf: string;
  leafClassName?: string;
}) {
  return (
    <nav
      aria-label="Breadcrumb"
      className="flex items-center gap-1.5 text-xs text-muted-foreground mb-4"
    >
      <Link href="/tasks" className="hover:text-foreground transition-colors">
        Tasks
      </Link>
      <ChevronRight className="h-3 w-3" />
      <Link
        href={`/tasks/${taskId}`}
        className="hover:text-foreground transition-colors max-w-[18rem] truncate"
      >
        {taskTitle}
      </Link>
      <ChevronRight className="h-3 w-3" />
      <span className={cn("text-foreground/80", leafClassName)}>{leaf}</span>
    </nav>
  );
}
