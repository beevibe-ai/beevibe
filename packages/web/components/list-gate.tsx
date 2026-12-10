"use client";

import type { ReactNode } from "react";
import { AlertTriangle, type LucideIcon } from "lucide-react";
import { isApiConfigured } from "@/lib/api/config";
import { EmptyState } from "@/components/empty-state";
import {
  LOAD_ERROR_HINT,
  NOT_CONFIGURED_TITLE,
  loadErrorTitle,
  notConfiguredDescription,
} from "@/lib/gate-copy";

/**
 * The dashed card the overview pages frame a non-content state in, so the
 * placeholder occupies the same box the real content would.
 */
export function DashedPanel({ children }: { children: ReactNode }) {
  return <div className="rounded-lg border border-dashed border-border">{children}</div>;
}

interface Props<T> {
  /** Icon for the "API not configured" state. The error state is always AlertTriangle. */
  icon?: LucideIcon;
  /** Lowercase plural of what the page lists — "tasks", "promotions". Titles the error. */
  noun: string;
  /**
   * Completes "…to load ___" in the not-configured description when the page
   * can say something more useful than `noun` ("KPIs and fleet status").
   * Defaults to `noun`.
   */
  what?: string;
  /** The react-query result driving the page. */
  query: { data: T | undefined; isLoading: boolean; isError: boolean };
  /**
   * Loading placeholder. Per-page rather than generic: the skeleton mirrors
   * the layout it stands in for, so a shared one would jump on hydration.
   */
  skeleton: ReactNode;
  /**
   * Replaces {@link LOAD_ERROR_HINT} on the error branch when the page has a
   * better diagnostic to hand (a `describeError(error)` string).
   */
  errorDescription?: string;
  /**
   * True when the fetch succeeded but there is nothing to show. Pages without
   * a distinct empty state omit this and render the empty case themselves.
   */
  isEmpty?: (data: T) => boolean;
  /** Shown when `isEmpty` returns true. Required for `isEmpty` to do anything. */
  empty?: ReactNode;
  /** Rendered once the fetch succeeded and produced something to show. */
  children: (data: T) => ReactNode;
}

/**
 * The gate every overview page opens with: API not configured, fetch failed,
 * still loading, loaded-but-empty, loaded.
 *
 * This is {@link DetailGate}'s counterpart for pages that list things rather
 * than show one row. The two differ in what they own: `DetailGate` also
 * supplies the `DetailShell` and a breadcrumb, because a detail page that
 * fails to load still needs a way back out. An overview page is already a
 * top-level destination, so this renders only the body and leaves each page
 * its own header and prose — which is why it is a second component and not a
 * flag on the first. They share their wording through `lib/gate-copy`.
 *
 * Ordering note: the not-configured branch comes first because it must win
 * over `isLoading`. With no API URL the query is `enabled: false`, which
 * react-query reports as pending — so a page that checked loading first
 * would show a skeleton forever instead of saying what to configure.
 */
export function ListGate<T>({
  icon,
  noun,
  what,
  query,
  skeleton,
  errorDescription,
  isEmpty,
  empty,
  children,
}: Props<T>) {
  if (!isApiConfigured) {
    return (
      <DashedPanel>
        <EmptyState
          icon={icon}
          title={NOT_CONFIGURED_TITLE}
          description={notConfiguredDescription(what ?? noun)}
        />
      </DashedPanel>
    );
  }

  if (query.isError) {
    return (
      <DashedPanel>
        <EmptyState
          icon={AlertTriangle}
          title={loadErrorTitle(noun)}
          description={errorDescription ?? LOAD_ERROR_HINT}
        />
      </DashedPanel>
    );
  }

  // `!data` rides with `isLoading` rather than falling through to the error
  // branch: a settled query with no data is the first render after a cache
  // reset, not a failure.
  if (query.isLoading || query.data === undefined) return <>{skeleton}</>;

  if (isEmpty?.(query.data) && empty) return <>{empty}</>;

  return <>{children(query.data)}</>;
}
