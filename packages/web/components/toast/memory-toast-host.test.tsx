/**
 * The memory toast is the only signal a user gets that an agent learned
 * something while they were on another page, so the behaviour worth pinning
 * is the aggregation window, the visible cap, and the dismiss paths.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MemoryFactDisplay } from "@beevibe/api/views/types";

const { subscribers } = vi.hoisted(() => ({
  subscribers: [] as Array<(ev: unknown) => void>,
}));
vi.mock("@/lib/sse", async () => {
  const { useEffect } = await import("react");
  return {
    useSseEvents: (cb: (ev: unknown) => void) => {
      useEffect(() => {
        subscribers.push(cb);
        return () => {
          const i = subscribers.indexOf(cb);
          if (i >= 0) subscribers.splice(i, 1);
        };
      }, [cb]);
    },
  };
});

const listFacts = vi.fn();
vi.mock("@/lib/api/client", () => ({
  api: { memory: { listFacts: (...args: unknown[]) => listFacts(...args) } },
}));

vi.mock("next/link", () => ({
  default: ({ children, href, ...rest }: { children: ReactNode; href: string }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import { MemoryToastHost } from "./memory-toast-host";

const AUTO_DISMISS_MS = 5500;
const AGGREGATE_WINDOW_MS = 3000;

function fact(overrides: Partial<MemoryFactDisplay> = {}): MemoryFactDisplay {
  return {
    id: "fact_aaaaaaaaaaaa",
    content: "The parser chokes on CRLF line endings.",
    fact_type: "gotcha",
    scope: "team",
    agent_id: "agent_aaaaaaaaaaaa",
    agent_label: "Parser specialist",
    source_session_count: 1,
    created_at: new Date("2026-03-01T12:00:00.000Z"),
    ...overrides,
  } as MemoryFactDisplay;
}

function renderHost() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryToastHost />
    </QueryClientProvider>,
  );
}

/** Fire a memory.fact.created event and let the fetch→setState land. */
async function emitFact(id: string) {
  await act(async () => {
    for (const cb of [...subscribers]) cb({ event: "memory.fact.created", id });
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  subscribers.length = 0;
  listFacts.mockReset();
  listFacts.mockResolvedValue([fact()]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("MemoryToastHost", () => {
  it("renders nothing until a fact event arrives", () => {
    renderHost();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("ignores events other than memory.fact.created", async () => {
    renderHost();
    await act(async () => {
      for (const cb of [...subscribers]) cb({ event: "task.updated", id: "task_x" });
      await Promise.resolve();
    });
    expect(listFacts).not.toHaveBeenCalled();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("shows the fact's type, scope, agent and content preview", async () => {
    renderHost();
    await emitFact("fact_aaaaaaaaaaaa");

    await waitFor(() => expect(screen.getByRole("status")).toBeInTheDocument());
    expect(screen.getByText("Gotcha")).toBeInTheDocument();
    expect(screen.getByText("team")).toBeInTheDocument();
    expect(screen.getByText("Parser specialist")).toBeInTheDocument();
    expect(screen.getByText(/parser chokes on CRLF/)).toBeInTheDocument();
    expect(screen.getByRole("link")).toHaveAttribute("href", "/memory");
  });

  it("is an assertive-free polite live region so it does not interrupt", async () => {
    renderHost();
    await emitFact("fact_aaaaaaaaaaaa");
    const region = await screen.findByRole("status");
    expect(region).toHaveAttribute("aria-live", "polite");
    expect(region).toHaveAttribute("aria-atomic", "false");
  });

  it("skips the toast when the fact is not visible to this user", async () => {
    listFacts.mockResolvedValue([fact({ id: "fact_someoneelses" })]);
    renderHost();
    await emitFact("fact_aaaaaaaaaaaa");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("skips the toast when the metadata lookup fails", async () => {
    listFacts.mockRejectedValue(new Error("offline"));
    renderHost();
    await emitFact("fact_aaaaaaaaaaaa");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("flattens rich-text content to plain text", async () => {
    listFacts.mockResolvedValue([
      fact({ content: ["Run ", { mono: "pnpm migrate up" }, " before the API boots."] }),
    ]);
    renderHost();
    await emitFact("fact_aaaaaaaaaaaa");
    expect(await screen.findByText("Run pnpm migrate up before the API boots.")).toBeInTheDocument();
  });

  it("collapses whitespace and truncates a long preview", async () => {
    listFacts.mockResolvedValue([
      fact({ content: `${"word ".repeat(40)}tail` }),
    ]);
    renderHost();
    await emitFact("fact_aaaaaaaaaaaa");
    const para = await screen.findByText(/^word word/);
    expect(para.textContent ?? "").toHaveLength(90);
    expect(para.textContent).toMatch(/…$/);
    expect(para.textContent).not.toMatch(/ {2}/);
  });

  it("falls back to the raw fact_type when it is not in the label map", async () => {
    listFacts.mockResolvedValue([
      fact({ fact_type: "speculation" as MemoryFactDisplay["fact_type"] }),
    ]);
    renderHost();
    await emitFact("fact_aaaaaaaaaaaa");
    expect(await screen.findByText("speculation")).toBeInTheDocument();
  });

  it.each([
    ["belief", "Belief"],
    ["pattern", "Pattern"],
    ["gotcha", "Gotcha"],
    ["preference", "Preference"],
    ["decision", "Decision"],
  ])("labels the %s fact type as %p", async (factType, label) => {
    listFacts.mockResolvedValue([
      fact({ fact_type: factType as MemoryFactDisplay["fact_type"] }),
    ]);
    renderHost();
    await emitFact("fact_aaaaaaaaaaaa");
    expect(await screen.findByText(label)).toBeInTheDocument();
  });

  it("aggregates facts arriving inside the window into one toast with a +N tail", async () => {
    listFacts.mockResolvedValue([
      fact({ id: "fact_one" , content: "First fact" }),
      fact({ id: "fact_two", content: "Second fact" }),
      fact({ id: "fact_three", content: "Third fact" }),
    ]);
    renderHost();

    await emitFact("fact_one");
    await emitFact("fact_two");
    await emitFact("fact_three");

    // One toast, carrying the newest fact's body and a count of the rest.
    await waitFor(() => expect(screen.getAllByRole("link")).toHaveLength(1));
    expect(screen.getByText(/Third fact/)).toBeInTheDocument();
    expect(screen.getByText("(+2 more)")).toBeInTheDocument();
    expect(screen.queryByText(/First fact/)).not.toBeInTheDocument();
  });

  it("starts a second toast once the aggregation window has passed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    listFacts.mockResolvedValue([
      fact({ id: "fact_one", content: "First fact" }),
      fact({ id: "fact_two", content: "Second fact" }),
    ]);
    renderHost();

    await emitFact("fact_one");
    await act(async () => {
      vi.advanceTimersByTime(AGGREGATE_WINDOW_MS + 1);
    });
    await emitFact("fact_two");

    await waitFor(() => expect(screen.getAllByRole("link")).toHaveLength(2));
    expect(screen.getByText(/First fact/)).toBeInTheDocument();
    expect(screen.getByText(/Second fact/)).toBeInTheDocument();
    expect(screen.queryByText(/more\)/)).not.toBeInTheDocument();
  });

  it("caps the stack at four toasts, dropping the oldest", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    listFacts.mockResolvedValue(
      ["one", "two", "three", "four", "five"].map((n, i) =>
        fact({ id: `fact_${n}`, content: `Fact number ${i + 1}` }),
      ),
    );
    renderHost();

    for (const n of ["one", "two", "three", "four", "five"]) {
      await emitFact(`fact_${n}`);
      // Step past the aggregation window so each fact gets its own toast,
      // but stay inside the auto-dismiss window so none expire yet.
      await act(async () => {
        vi.advanceTimersByTime(AGGREGATE_WINDOW_MS + 1);
      });
    }

    expect(screen.getAllByRole("link")).toHaveLength(4);
    // The first fact is the one pushed off the end of the stack.
    expect(screen.queryByText(/Fact number 1$/)).not.toBeInTheDocument();
    expect(screen.getByText(/Fact number 5/)).toBeInTheDocument();
  });

  it("auto-dismisses after the timeout", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderHost();
    await emitFact("fact_aaaaaaaaaaaa");
    expect(screen.getByRole("status")).toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(AUTO_DISMISS_MS + 1);
    });
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("restarts the auto-dismiss timer when another fact aggregates in", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    listFacts.mockResolvedValue([
      fact({ id: "fact_one", content: "First fact" }),
      fact({ id: "fact_two", content: "Second fact" }),
    ]);
    renderHost();

    await emitFact("fact_one");
    await act(async () => {
      vi.advanceTimersByTime(AUTO_DISMISS_MS - 500);
    });
    await emitFact("fact_two");

    // Past the ORIGINAL deadline — the refreshed timer must still hold it open.
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByRole("status")).toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(AUTO_DISMISS_MS);
    });
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("dismisses on the X button without navigating to /memory", async () => {
    const user = userEvent.setup();
    renderHost();
    await emitFact("fact_aaaaaaaaaaaa");

    // Listen above the React root, so the handler runs after React has
    // dispatched — a navigation would show up as a click that was allowed
    // to keep its default action.
    const navigations: string[] = [];
    const onDocumentClick = (e: Event) => {
      if (!e.defaultPrevented) navigations.push("navigated");
    };
    document.addEventListener("click", onDocumentClick);

    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    document.removeEventListener("click", onDocumentClick);

    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(navigations).toEqual([]);
  });

  it("dismisses when the toast body itself is clicked", async () => {
    const user = userEvent.setup();
    renderHost();
    await emitFact("fact_aaaaaaaaaaaa");

    await user.click(screen.getByText(/parser chokes on CRLF/));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("requests the unfiltered fact list with staleTime 0 on every event", async () => {
    renderHost();
    await emitFact("fact_aaaaaaaaaaaa");
    expect(listFacts).toHaveBeenCalledTimes(1);
    expect(listFacts.mock.calls[0][0]).toEqual({});
    // A second event must refetch rather than reuse the just-cached list.
    await emitFact("fact_aaaaaaaaaaaa");
    expect(listFacts).toHaveBeenCalledTimes(2);
  });
});
