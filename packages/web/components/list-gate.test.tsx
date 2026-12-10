import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

const apiState = { isApiConfigured: true };

vi.mock("@/lib/api/config", () => ({
  get isApiConfigured() {
    return apiState.isApiConfigured;
  },
}));

import { ListGate } from "./list-gate";

type Row = { id: string };

function renderGate(
  query: { data: Row[] | undefined; isLoading: boolean; isError: boolean },
  extra: Partial<{
    isEmpty: (rows: Row[]) => boolean;
    empty: React.ReactNode;
    errorDescription: string;
    what: string;
  }> = {},
) {
  return render(
    <ListGate
      noun="promotions"
      query={query}
      skeleton={<div data-testid="skeleton" />}
      {...extra}
    >
      {(rows) => <div data-testid="body">{rows.length} rows</div>}
    </ListGate>,
  );
}

const loaded = { data: [{ id: "a" }], isLoading: false, isError: false };

describe("ListGate", () => {
  beforeEach(() => {
    apiState.isApiConfigured = true;
  });

  it("renders the body once the rows are in hand", () => {
    renderGate(loaded);
    expect(screen.getByTestId("body")).toHaveTextContent("1 rows");
    expect(screen.queryByTestId("skeleton")).toBeNull();
  });

  it("renders the skeleton while loading, never the body", () => {
    renderGate({ data: undefined, isLoading: true, isError: false });
    expect(screen.getByTestId("skeleton")).toBeInTheDocument();
    expect(screen.queryByTestId("body")).toBeNull();
  });

  // With no API URL the query is `enabled: false`, which react-query reports
  // as pending forever. The not-configured branch has to win over `isLoading`
  // or the page shows a skeleton instead of saying what to set.
  it("reports an unconfigured API in preference to the loading state", () => {
    apiState.isApiConfigured = false;
    renderGate({ data: undefined, isLoading: true, isError: false });
    expect(screen.getByText("API not configured")).toBeInTheDocument();
    expect(screen.queryByTestId("skeleton")).toBeNull();
  });

  it("reports an unconfigured API before it reports a failed fetch", () => {
    apiState.isApiConfigured = false;
    renderGate({ data: undefined, isLoading: false, isError: true });
    expect(screen.getByText("API not configured")).toBeInTheDocument();
    expect(screen.queryByText(/Couldn't load/)).toBeNull();
  });

  it("derives both messages from the noun", () => {
    apiState.isApiConfigured = false;
    renderGate({ data: undefined, isLoading: false, isError: false });
    expect(
      screen.getByText("Set NEXT_PUBLIC_BV_API_URL and run the API server to load promotions."),
    ).toBeInTheDocument();
  });

  it("names something more specific than the noun when given `what`", () => {
    apiState.isApiConfigured = false;
    renderGate({ data: undefined, isLoading: false, isError: false }, {
      what: "promotion events",
    });
    expect(screen.getByText(/to load promotion events\./)).toBeInTheDocument();
  });

  it("titles the error from the noun and hints at the API server logs", () => {
    renderGate({ data: undefined, isLoading: false, isError: true });
    expect(screen.getByText("Couldn't load promotions")).toBeInTheDocument();
    expect(screen.getByText("Check the API server logs.")).toBeInTheDocument();
  });

  it("prefers a supplied error description over the generic hint", () => {
    renderGate({ data: undefined, isLoading: false, isError: true }, {
      errorDescription: "502 from upstream",
    });
    expect(screen.getByText("502 from upstream")).toBeInTheDocument();
    expect(screen.queryByText("Check the API server logs.")).toBeNull();
  });

  // Unlike DetailGate, a settled-but-undefined query is NOT an error here:
  // an overview page's first render after a cache reset has no rows yet and
  // should hold the skeleton rather than claim the fetch failed.
  it("holds the skeleton when a settled query has no data yet", () => {
    renderGate({ data: undefined, isLoading: false, isError: false });
    expect(screen.getByTestId("skeleton")).toBeInTheDocument();
    expect(screen.queryByText(/Couldn't load/)).toBeNull();
  });

  it("renders the empty state when the fetch succeeded with nothing to show", () => {
    renderGate({ data: [], isLoading: false, isError: false }, {
      isEmpty: (rows) => rows.length === 0,
      empty: <div data-testid="empty" />,
    });
    expect(screen.getByTestId("empty")).toBeInTheDocument();
    expect(screen.queryByTestId("body")).toBeNull();
  });

  // `isEmpty` without an `empty` node would otherwise render nothing at all.
  it("falls through to the body when isEmpty is given without an empty node", () => {
    renderGate({ data: [], isLoading: false, isError: false }, {
      isEmpty: (rows) => rows.length === 0,
    });
    expect(screen.getByTestId("body")).toHaveTextContent("0 rows");
  });
});
