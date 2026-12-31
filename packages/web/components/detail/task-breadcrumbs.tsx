import Link from "next/link";
import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { shortId } from "@/lib/format";

/**
 * The `Tasks › <task> › <this page>` trail shared by the detail pages that
 * hang off a task — the session detail and the work-product detail.
 *
 * Both had spelled the whole trail out locally. `taskTitle` is nullable here
 * because the session view's is (`SessionDisplay.task_title`), and that page
 * fell back to the task's short id; the work-product view's is non-nullable,
 * so the fallback is inert on that call site rather than a fix to it.
 *
 * `leaf` is the caller's own element rather than a string, because the final
 * crumb is the one part that genuinely differs — a mono short id on the
 * session page, a width-capped truncating title on the work-product page.
 * Everything up to the last separator is fixed here.
 */
export function TaskBreadcrumbs({
  taskId,
  taskTitle,
  leaf,
}: {
  taskId: string;
  taskTitle: string | null;
  leaf: ReactNode;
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
        {taskTitle ?? shortId(taskId)}
      </Link>
      <ChevronRight className="h-3 w-3" />
      {leaf}
    </nav>
  );
}
