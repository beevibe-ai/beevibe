import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";

vi.mock("@/lib/api/client", () => ({
  api: { agents: { setReviewPolicy: vi.fn() } },
}));

import { ReviewPolicyChip, ReviewPolicyPicker } from "./review-policy-picker";
import { api } from "@/lib/api/client";
import type { AgentDisplay } from "@/lib/api/types";

const setReviewPolicy = vi.mocked(api.agents.setReviewPolicy);

const baseAgent: AgentDisplay = {
  id: "agent_abc123",
  name: "backend",
  display_name: "Backend",
  hierarchy: "ic",
  hierarchy_level: "ic",
  owner_id: "person_1",
  created_at: new Date("2026-01-01T00:00:00Z"),
  updated_at: new Date("2026-01-01T00:00:00Z"),
};

function agent(review_policy?: string): AgentDisplay {
  return review_policy === undefined ? baseAgent : { ...baseAgent, review_policy };
}

function renderWithQuery(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  }
  return render(<>{ui}</>, { wrapper: Wrapper });
}

beforeEach(() => {
  setReviewPolicy.mockReset();
  setReviewPolicy.mockResolvedValue({ ok: true } as never);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("ReviewPolicyChip", () => {
  it("reads auto-done for an explicit auto_done agent", () => {
    renderWithQuery(<ReviewPolicyChip agent={agent("auto_done")} />);
    expect(screen.getByRole("button", { name: /Review policy: Auto-done/ })).toBeInTheDocument();
    expect(screen.getByText("Auto-done")).toBeInTheDocument();
  });

  it("reads auto-done for a legacy agent with no policy column value", () => {
    // Agents provisioned before the column had a default carry null, and
    // TaskService treats that exactly like auto_done.
    renderWithQuery(<ReviewPolicyChip agent={agent()} />);
    expect(screen.getByText("Auto-done")).toBeInTheDocument();
  });

  it("reads require-human and tints the chip amber", () => {
    renderWithQuery(<ReviewPolicyChip agent={agent("require_human")} />);
    const chip = screen.getByRole("button", { name: /Review policy: Require human/ });
    expect(screen.getByText("Require human")).toBeInTheDocument();
    expect(chip.className).toContain("amber");
  });

  it("marks the current value as selected in the menu", async () => {
    const user = userEvent.setup();
    renderWithQuery(<ReviewPolicyChip agent={agent("require_human")} />);

    await user.click(screen.getByRole("button", { name: /Review policy/ }));

    const human = screen.getByRole("menuitem", { name: /Require human/ });
    const auto = screen.getByRole("menuitem", { name: /Auto-done/ });
    expect(human.querySelector("svg[stroke-width='3']")).not.toBeNull();
    expect(auto.querySelector("svg[stroke-width='3']")).toBeNull();
  });

  it("sends require_human and closes the popover on pick", async () => {
    const user = userEvent.setup();
    renderWithQuery(<ReviewPolicyChip agent={agent("auto_done")} />);

    await user.click(screen.getByRole("button", { name: /Review policy/ }));
    await user.click(screen.getByRole("menuitem", { name: /Require human/ }));

    expect(setReviewPolicy).toHaveBeenCalledWith("agent_abc123", "require_human");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("sends auto_done when switching back", async () => {
    const user = userEvent.setup();
    renderWithQuery(<ReviewPolicyChip agent={agent("require_human")} />);

    await user.click(screen.getByRole("button", { name: /Review policy/ }));
    await user.click(screen.getByRole("menuitem", { name: /Auto-done/ }));

    expect(setReviewPolicy).toHaveBeenCalledWith("agent_abc123", "auto_done");
  });

  it("locks the chip while the write is in flight", async () => {
    const user = userEvent.setup();
    setReviewPolicy.mockReturnValue(new Promise(() => {}) as never);
    renderWithQuery(<ReviewPolicyChip agent={agent("auto_done")} />);

    await user.click(screen.getByRole("button", { name: /Review policy/ }));
    await user.click(screen.getByRole("menuitem", { name: /Require human/ }));

    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Review policy/ })).toBeDisabled(),
    );
  });
});

describe("ReviewPolicyPicker (card)", () => {
  it("selects the agent's current policy", () => {
    renderWithQuery(<ReviewPolicyPicker agent={agent("require_human")} />);
    expect(screen.getByRole("combobox")).toHaveValue("require_human");
  });

  it("falls back to auto_done for a legacy null policy", () => {
    renderWithQuery(<ReviewPolicyPicker agent={agent()} />);
    expect(screen.getByRole("combobox")).toHaveValue("auto_done");
  });

  it("renders under the Review policy heading with both options", () => {
    renderWithQuery(<ReviewPolicyPicker agent={agent()} />);
    expect(screen.getByRole("heading", { name: "Review policy" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Auto-done (default)" })).toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: "Require human review" }),
    ).toBeInTheDocument();
  });

  it("writes the newly selected policy", async () => {
    const user = userEvent.setup();
    renderWithQuery(<ReviewPolicyPicker agent={agent("auto_done")} />);

    await user.selectOptions(screen.getByRole("combobox"), "require_human");

    expect(setReviewPolicy).toHaveBeenCalledWith("agent_abc123", "require_human");
  });

  it("shows no error line on the happy path", async () => {
    const user = userEvent.setup();
    renderWithQuery(<ReviewPolicyPicker agent={agent("auto_done")} />);

    await user.selectOptions(screen.getByRole("combobox"), "require_human");

    await waitFor(() => expect(setReviewPolicy).toHaveBeenCalled());
    expect(screen.queryByText(/Couldn't update review policy/)).not.toBeInTheDocument();
  });

  it("surfaces a failed write instead of silently reverting", async () => {
    const user = userEvent.setup();
    setReviewPolicy.mockRejectedValue(new Error("500"));
    renderWithQuery(<ReviewPolicyPicker agent={agent("auto_done")} />);

    await user.selectOptions(screen.getByRole("combobox"), "require_human");

    expect(await screen.findByText(/Couldn't update review policy/)).toBeInTheDocument();
  });

  it("disables the select while the write is in flight", async () => {
    const user = userEvent.setup();
    setReviewPolicy.mockReturnValue(new Promise(() => {}) as never);
    renderWithQuery(<ReviewPolicyPicker agent={agent("auto_done")} />);

    await user.selectOptions(screen.getByRole("combobox"), "require_human");

    await waitFor(() => expect(screen.getByRole("combobox")).toBeDisabled());
  });
});
