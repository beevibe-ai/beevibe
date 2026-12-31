"use client";

import type { ReactNode } from "react";
import { AlertTriangle, type LucideIcon } from "lucide-react";
import { isApiConfigured } from "@/lib/api/config";
import { DetailShell } from "./detail-shell";
import { EmptyState } from "@/components/empty-state";

/**
 * The load states a gate resolves to before it will render a body.
 *
 * Ordering matters and is asserted in the tests: an unconfigured API is
 * reported ahead of a failed fetch, because with no API URL set every query
 * also errors and "couldn't load" would bury the actual cause.
 */
type GateState<T> =
  | { kind: "unconfigured" }
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "ready"; data: T };

/** The react-query slice both gates read. */
interface GateQuery<T> {
  data: T | undefined;
  isLoading: boolean;
  isError: boolean;
}

function gateState<T>(query: GateQuery<T>): GateState<T> {
  if (!isApiConfigured) return { kind: "unconfigured" };
  if (query.isLoading) return { kind: "loading" };
  // A query can settle without erroring and still hand back nothing (a 404
  // mapped to undefined); that has to land on the error state rather than
  // render a body with a missing row.
  if (query.isError || !query.data) return { kind: "error" };
  return { kind: "ready", data: query.data };
}

/**
 * The two failure messages, derived from `noun` so no surface can word them
 * a different way.
 *
 * This is the whole reason the states live here rather than in each caller:
 * the copy had already drifted once — the unconfigured condition variously
 * said "run the API server", "run the api server" and "run the MCP server"
 * (one process, three names), and half the surfaces dropped the "check the
 * logs" hint off the fetch error. Both gates below render these, so a new
 * surface cannot reintroduce a fourth spelling.
 */
function UnconfiguredState({ noun, icon }: { noun: string; icon?: LucideIcon }) {
  return (
    <EmptyState
      icon={icon}
      title="API not configured"
      description={`Set NEXT_PUBLIC_BV_API_URL and run the API server to load this ${noun}.`}
    />
  );
}

function LoadErrorState({ noun, id }: { noun: string; id: string }) {
  const Noun = noun.charAt(0).toUpperCase() + noun.slice(1);
  return (
    <EmptyState
      icon={AlertTriangle}
      title={`Couldn't load ${noun}`}
      description={`${Noun} ${id} could not be fetched. Check the API server logs.`}
    />
  );
}

interface GateProps<T> {
  /** Icon for the "API not configured" state. The error state is always AlertTriangle. */
  icon?: LucideIcon;
  /** Lowercase singular of what the surface shows — "task", "work product". */
  noun: string;
  /** Id echoed back in the error message so a failed fetch is identifiable. */
  id: string;
  /** The react-query result driving the surface. */
  query: GateQuery<T>;
  /**
   * Loading placeholder. Per-surface rather than generic: the skeleton
   * mirrors the layout it stands in for, so a shared one would jump on
   * hydration.
   */
  skeleton: ReactNode;
  /** Rendered once the fetch succeeded. */
  children: (data: T) => ReactNode;
}

/**
 * The three-branch preamble every detail *page* opens with — API not
 * configured, still loading, failed to load — plus the `DetailShell` all
 * four states share.
 */
export function DetailGate<T>({
  nav,
  icon,
  noun,
  id,
  query,
  skeleton,
  children,
}: GateProps<T> & {
  /**
   * Breadcrumb or back-link, rendered above the body in every state so the
   * user can navigate away from a page that failed to load. Pages whose
   * breadcrumb needs the fetched row pass `data ? <Crumbs row={data}/> : undefined`.
   */
  nav?: ReactNode;
}) {
  const state = gateState(query);
  return (
    <DetailShell nav={nav}>
      {state.kind === "unconfigured" ? (
        <UnconfiguredState noun={noun} icon={icon} />
      ) : state.kind === "loading" ? (
        skeleton
      ) : state.kind === "error" ? (
        <LoadErrorState noun={noun} id={id} />
      ) : (
        children(state.data)
      )}
    </DetailShell>
  );
}

/**
 * `DetailGate` for the peek panels (`AgentDetailPanel`, `TaskDetailPanel`),
 * which show the same four states inside a `PeekPanel` rather than on a page.
 *
 * Both panels had hand-written copies of the branch chain, and both had
 * already drifted from the page wording — dropping "and run the API server"
 * and the "check the logs" hint. Only the padding differs from a page, so
 * the padding is all this adds: the states and their copy come from the same
 * helpers `DetailGate` uses.
 *
 * `skeleton` is the placeholder's *contents* — this supplies the surrounding
 * `p-5 space-y-4`, which both panels had spelled out identically.
 */
export function PanelGate<T>({ icon, noun, id, query, skeleton, children }: GateProps<T>) {
  const state = gateState(query);

  if (state.kind === "loading") {
    return <div className="p-5 space-y-4">{skeleton}</div>;
  }
  if (state.kind === "ready") {
    return <>{children(state.data)}</>;
  }
  return (
    <div className="p-4">
      {state.kind === "unconfigured" ? (
        <UnconfiguredState noun={noun} icon={icon} />
      ) : (
        <LoadErrorState noun={noun} id={id} />
      )}
    </div>
  );
}
