import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import type { ChatConversationSummary } from "@/lib/api/client";

const apiState = { isApiConfigured: true };

vi.mock("@/lib/api/config", () => ({
  get isApiConfigured() {
    return apiState.isApiConfigured;
  },
}));

vi.mock("@/lib/api/client", () => ({
  api: {
    chat: {
      conversations: vi.fn(),
      deleteConversation: vi.fn(),
    },
  },
}));

const replace = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace }),
}));

import { ConversationSidebar } from "./conversation-sidebar";
import { api } from "@/lib/api/client";

const listMock = vi.mocked(api.chat.conversations);
const deleteMock = vi.mocked(api.chat.deleteConversation);

/** Frozen "now" so the day buckets are deterministic. */
const NOW = new Date("2026-06-15T12:00:00.000Z");

function conv(over: Partial<ChatConversationSummary> = {}): ChatConversationSummary {
  return {
    head_id: "sess_head00001",
    title: "How does auth work?",
    turn_count: 2,
    last_at: NOW.toISOString(),
    last_preview: "It uses signed cookies.",
    ...over,
  };
}

function renderSidebar(
  list: ChatConversationSummary[],
  props: { activeConversationId?: string; isFresh?: boolean } = {},
) {
  listMock.mockResolvedValue({ ok: true, conversations: list } as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const utils = render(
    <ConversationSidebar
      activeConversationId={props.activeConversationId}
      isFresh={props.isFresh ?? false}
    />,
    { wrapper: Wrapper },
  );
  return { ...utils, client };
}

function row(title: string): HTMLElement {
  // Each row's chrome is the <div class="group"> wrapping link + delete button.
  const link = screen.getByText(title).closest("a");
  const group = link?.parentElement;
  if (!group) throw new Error(`no row for ${title}`);
  return group as HTMLElement;
}

describe("ConversationSidebar", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(NOW);
    apiState.isApiConfigured = true;
    listMock.mockReset();
    deleteMock.mockReset();
    replace.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders the loading skeleton before the list lands", () => {
    const { container } = renderSidebar([]);
    expect(container.querySelectorAll(".animate-pulse").length).toBeGreaterThan(0);
  });

  it("renders the empty state once the list comes back empty", async () => {
    renderSidebar([]);
    expect(await screen.findByText("No conversations yet.")).toBeInTheDocument();
    expect(screen.getByText("Send a message to start one.")).toBeInTheDocument();
  });

  it("links each row at the conversation's head id", async () => {
    renderSidebar([conv({ head_id: "sess_abc/def", title: "Slash in the id" })]);
    const link = await screen.findByText("Slash in the id");
    expect(link.closest("a")).toHaveAttribute(
      "href",
      `/chat?c=${encodeURIComponent("sess_abc/def")}`,
    );
  });

  describe("day bucketing", () => {
    it("groups conversations under Today / Yesterday / This week / Older", async () => {
      renderSidebar([
        conv({ head_id: "s1", title: "Just now", last_at: NOW.toISOString() }),
        conv({ head_id: "s2", title: "A day back", last_at: "2026-06-14T12:00:00.000Z" }),
        conv({ head_id: "s3", title: "Mid week", last_at: "2026-06-11T12:00:00.000Z" }),
        conv({ head_id: "s4", title: "Ages ago", last_at: "2026-01-01T12:00:00.000Z" }),
      ]);
      await screen.findByText("Just now");
      for (const label of ["Today", "Yesterday", "This week", "Older"]) {
        expect(screen.getByText(label)).toBeInTheDocument();
      }
      const sections = Array.from(document.querySelectorAll("section"));
      expect(sections.map((s) => s.querySelector("div")?.textContent)).toEqual([
        "Today",
        "Yesterday",
        "This week",
        "Older",
      ]);
      expect(within(sections[1]).getByText("A day back")).toBeInTheDocument();
      expect(within(sections[3]).getByText("Ages ago")).toBeInTheDocument();
    });

    it("omits a bucket heading when that bucket is empty", async () => {
      renderSidebar([conv({ title: "Only today" })]);
      await screen.findByText("Only today");
      expect(screen.getByText("Today")).toBeInTheDocument();
      expect(screen.queryByText("Yesterday")).toBeNull();
      expect(screen.queryByText("Older")).toBeNull();
    });

    it("counts earlier-the-same-day as Today, not Yesterday", async () => {
      // 00:30 local on the same calendar day — still today.
      renderSidebar([conv({ title: "Early bird", last_at: "2026-06-15T00:30:00.000Z" })]);
      await screen.findByText("Early bird");
      expect(screen.getByText("Today")).toBeInTheDocument();
      expect(screen.queryByText("Yesterday")).toBeNull();
    });

    it("fades Older rows but leaves recent ones at full strength", async () => {
      renderSidebar([
        conv({ head_id: "s1", title: "Recent", last_at: NOW.toISOString() }),
        conv({ head_id: "s2", title: "Ancient", last_at: "2026-01-01T12:00:00.000Z" }),
      ]);
      await screen.findByText("Ancient");
      expect(row("Ancient")).toHaveClass("opacity-55");
      expect(row("Recent")).not.toHaveClass("opacity-55");
    });

    it("does not fade an Older row that is the active one", async () => {
      renderSidebar([conv({ head_id: "s2", title: "Ancient", last_at: "2026-01-01T12:00:00.000Z" })], {
        activeConversationId: "s2",
      });
      await screen.findByText("Ancient");
      expect(row("Ancient")).not.toHaveClass("opacity-55");
    });
  });

  describe("active highlighting", () => {
    it("highlights the explicitly addressed conversation", async () => {
      renderSidebar(
        [conv({ head_id: "s1", title: "First" }), conv({ head_id: "s2", title: "Second" })],
        { activeConversationId: "s2" },
      );
      await screen.findByText("Second");
      expect(row("Second")).toHaveClass("bg-secondary/70");
      expect(row("First")).not.toHaveClass("bg-secondary/70");
    });

    it("falls back to the latest conversation when none is addressed", async () => {
      renderSidebar([conv({ head_id: "s1", title: "First" }), conv({ head_id: "s2", title: "Second" })]);
      await screen.findByText("First");
      // conversations[0] is the latest — highlight it so the user sees they're in it.
      expect(row("First")).toHaveClass("bg-secondary/70");
      expect(row("Second")).not.toHaveClass("bg-secondary/70");
    });

    it("highlights nothing on a fresh chat", async () => {
      renderSidebar([conv({ head_id: "s1", title: "First" })], { isFresh: true });
      await screen.findByText("First");
      expect(row("First")).not.toHaveClass("bg-secondary/70");
    });
  });

  describe("title compaction", () => {
    const cases: Array<[string, string, string]> = [
      ["a github url to owner/repo", "Please review https://github.com/beevibe-ai/beevibe now", "beevibe-ai/beevibe"],
      ["bare interactive", "interactive", "Interactive session"],
      ["parenthesized interactive", "(interactive)", "Interactive session"],
      ["a task reply", "reply to task_abc123 please", "Task reply"],
      ["a task follow-up", "use task_abc123 for this", "Task follow-up"],
      ["a task attempt", "try task_abc123 again", "Task attempt"],
    ];

    it.each(cases)("rewrites %s", async (_name, raw, expected) => {
      renderSidebar([conv({ title: raw })]);
      expect(await screen.findByText(expected)).toBeInTheDocument();
    });

    it("strips task ids and collapses whitespace in an ordinary title", async () => {
      renderSidebar([conv({ title: "  Why did   task_abc123 fail  ?  " })]);
      expect(await screen.findByText("Why did task fail?")).toBeInTheDocument();
    });
  });

  describe("preview compaction", () => {
    const cases: Array<[string, string]> = [
      ["CLI exited with code null", "Session ended"],
      ["Dispatched: task_abc123", "Dispatched to an agent"],
      ["Spawned task_abc123", "Spawned an agent task"],
      ["Task task_abc123 is live", "Task is live"],
      ["Unblocked task_abc123", "Task unblocked"],
    ];

    it.each(cases)("rewrites %s", async (raw, expected) => {
      renderSidebar([conv({ last_preview: raw })]);
      expect(await screen.findByText(expected)).toBeInTheDocument();
    });

    it("shortens a github url in place", async () => {
      renderSidebar([conv({ last_preview: "Opened https://github.com/beevibe-ai/beevibe for review" })]);
      expect(await screen.findByText("Opened beevibe-ai/beevibe for review")).toBeInTheDocument();
    });

    it("strips task ids and markdown bold from an ordinary preview", async () => {
      renderSidebar([conv({ last_preview: "  **Done** with   task_abc123  " })]);
      expect(await screen.findByText("Done with task")).toBeInTheDocument();
    });

    it("renders no preview line when the preview is blank", async () => {
      renderSidebar([
        conv({ head_id: "s1", title: "No preview", last_preview: "   " }),
        conv({ head_id: "s2", title: "Has preview", last_preview: "a real reply" }),
      ]);
      await screen.findByText("No preview");
      // The row with a preview gets a second line; the blank one gets one line.
      const withPreview = screen.getByText("Has preview").closest("a");
      const withoutPreview = screen.getByText("No preview").closest("a");
      expect(within(withPreview as HTMLElement).getByText("a real reply")).toBeInTheDocument();
      expect(withoutPreview?.children).toHaveLength(1);
      expect(withPreview?.children).toHaveLength(2);
    });
  });

  describe("delete flow", () => {
    it("requires a second click to confirm", async () => {
      const user = userEvent.setup();
      deleteMock.mockResolvedValue({ ok: true } as never);
      renderSidebar([conv({ head_id: "s1", title: "Doomed" })]);
      await screen.findByText("Doomed");

      await user.click(screen.getByRole("button", { name: "Delete conversation" }));
      expect(deleteMock).not.toHaveBeenCalled();

      const confirm = screen.getByRole("button", { name: "Confirm delete conversation" });
      expect(confirm).toHaveTextContent("Delete?");
      expect(confirm).toHaveAttribute("title", "Click again to delete");

      await user.click(confirm);
      await waitFor(() => expect(deleteMock).toHaveBeenCalledWith("s1"));
    });

    it("drops back to /chat when the deleted chain was the active one", async () => {
      const user = userEvent.setup();
      deleteMock.mockResolvedValue({ ok: true } as never);
      renderSidebar([conv({ head_id: "s1", title: "Doomed" })], { activeConversationId: "s1" });
      await screen.findByText("Doomed");

      await user.click(screen.getByRole("button", { name: "Delete conversation" }));
      await user.click(screen.getByRole("button", { name: "Confirm delete conversation" }));
      await waitFor(() => expect(replace).toHaveBeenCalledWith("/chat"));
    });

    it("leaves the URL alone when deleting a chain the user isn't viewing", async () => {
      const user = userEvent.setup();
      deleteMock.mockResolvedValue({ ok: true } as never);
      renderSidebar(
        [conv({ head_id: "s1", title: "Active" }), conv({ head_id: "s2", title: "Doomed" })],
        { activeConversationId: "s1" },
      );
      await screen.findByText("Doomed");

      const buttons = screen.getAllByRole("button", { name: "Delete conversation" });
      await user.click(buttons[1]);
      await user.click(screen.getByRole("button", { name: "Confirm delete conversation" }));
      await waitFor(() => expect(deleteMock).toHaveBeenCalledWith("s2"));
      expect(replace).not.toHaveBeenCalled();
    });

    it("invalidates the conversations query after a successful delete", async () => {
      const user = userEvent.setup();
      deleteMock.mockResolvedValue({ ok: true } as never);
      const { client } = renderSidebar([conv({ head_id: "s1", title: "Doomed" })]);
      await screen.findByText("Doomed");
      const spy = vi.spyOn(client, "invalidateQueries");

      await user.click(screen.getByRole("button", { name: "Delete conversation" }));
      await user.click(screen.getByRole("button", { name: "Confirm delete conversation" }));
      await waitFor(() =>
        expect(spy).toHaveBeenCalledWith({ queryKey: ["chat", "conversations"] }),
      );
    });

    it("cancels the confirm state on blur", async () => {
      const user = userEvent.setup();
      renderSidebar([conv({ title: "Doomed" })]);
      await screen.findByText("Doomed");

      await user.click(screen.getByRole("button", { name: "Delete conversation" }));
      expect(screen.getByRole("button", { name: "Confirm delete conversation" })).toBeInTheDocument();

      await user.tab();
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Delete conversation" })).toBeInTheDocument(),
      );
      expect(deleteMock).not.toHaveBeenCalled();
    });

    it("cancels the confirm state when the row itself is clicked", async () => {
      const user = userEvent.setup();
      renderSidebar([conv({ title: "Doomed" })]);
      const title = await screen.findByText("Doomed");

      await user.click(screen.getByRole("button", { name: "Delete conversation" }));
      await user.click(title);
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Delete conversation" })).toBeInTheDocument(),
      );
      expect(deleteMock).not.toHaveBeenCalled();
    });

    it("locks the row while the delete is in flight", async () => {
      const user = userEvent.setup();
      let settle: () => void = () => {};
      deleteMock.mockImplementation(
        () => new Promise<never>((res) => { settle = () => res(undefined as never); }),
      );
      renderSidebar([conv({ title: "Doomed" })]);
      await screen.findByText("Doomed");

      await user.click(screen.getByRole("button", { name: "Delete conversation" }));
      await user.click(screen.getByRole("button", { name: "Confirm delete conversation" }));
      await waitFor(() => expect(row("Doomed")).toHaveClass("pointer-events-none"));
      expect(row("Doomed")).toHaveClass("opacity-50");
      settle();
    });
  });

  it("skips the fetch entirely when the API is not configured", async () => {
    apiState.isApiConfigured = false;
    renderSidebar([conv()]);
    expect(await screen.findByText("No conversations yet.")).toBeInTheDocument();
    expect(listMock).not.toHaveBeenCalled();
  });
});
