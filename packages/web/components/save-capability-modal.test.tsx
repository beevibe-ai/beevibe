import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";

vi.mock("@/lib/api/client", () => ({
  api: { learnedSkills: { create: vi.fn() } },
}));

import { SaveCapabilityModal, type SaveCapabilityCopy } from "./save-capability-modal";
import { api } from "@/lib/api/client";

const createMock = vi.mocked(api.learnedSkills.create);

const COPY: SaveCapabilityCopy = {
  description: "Remember this recipe.",
  nameHint: (name) => `slug: ${name || "your-name"}`,
  goalLabel: "When should this trigger?",
  goalHint: "Plain language, please.",
  goalPlaceholder: "e.g. extracting tables",
  submitLabel: "Save to library",
};

function renderModal(props: Partial<Parameters<typeof SaveCapabilityModal>[0]> = {}) {
  const onClose = vi.fn();
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const view = render(
    <SaveCapabilityModal
      repoRunId="rr_1"
      initialName="extract-tables"
      initialGoal="pull tables out of a PDF"
      copy={COPY}
      onClose={onClose}
      {...props}
    />,
    { wrapper: Wrapper },
  );
  return { ...view, onClose };
}

describe("SaveCapabilityModal", () => {
  it("seeds both fields from the initial values and renders the caller's copy", () => {
    renderModal();

    expect(screen.getByDisplayValue("extract-tables")).toBeInTheDocument();
    expect(screen.getByDisplayValue("pull tables out of a PDF")).toBeInTheDocument();
    expect(screen.getByText("Remember this recipe.")).toBeInTheDocument();
    expect(screen.getByText("When should this trigger?")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save to library" })).toBeInTheDocument();
  });

  it("echoes the live name through the caller's nameHint", async () => {
    const user = userEvent.setup();
    renderModal({ initialName: "" });

    expect(screen.getByText("slug: your-name")).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText("extract-pdf-tables"), "abc");
    expect(screen.getByText("slug: abc")).toBeInTheDocument();
  });

  it("posts the edited name and goal against the run id, then shows the saved panel", async () => {
    const user = userEvent.setup();
    createMock.mockResolvedValueOnce({ skill: {} } as never);
    renderModal();

    const goal = screen.getByDisplayValue("pull tables out of a PDF");
    await user.clear(goal);
    await user.type(goal, "tidy goal");
    await user.click(screen.getByRole("button", { name: "Save to library" }));

    await waitFor(() =>
      expect(createMock).toHaveBeenCalledWith({
        name: "extract-tables",
        goal_pattern: "tidy goal",
        repo_run_id: "rr_1",
      }),
    );
    expect(await screen.findByText("View in Capabilities →")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save to library" })).not.toBeInTheDocument();
  });

  it("surfaces a failed save and leaves the form up", async () => {
    const user = userEvent.setup();
    createMock.mockRejectedValueOnce(new Error("name already taken"));
    renderModal();

    await user.click(screen.getByRole("button", { name: "Save to library" }));

    expect(await screen.findByText("name already taken")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save to library" })).toBeInTheDocument();
  });

  it("offers the summary shortcut only when one is given and differs from the goal", async () => {
    const user = userEvent.setup();
    const { rerender } = renderModal();
    expect(screen.queryByRole("button", { name: /Use agent/ })).not.toBeInTheDocument();

    rerender(
      <SaveCapabilityModal
        repoRunId="rr_1"
        initialName="extract-tables"
        initialGoal="pull tables out of a PDF"
        summaryPattern="pull tables out of a PDF"
        copy={COPY}
        onClose={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: /Use agent/ })).not.toBeInTheDocument();

    renderModal({ summaryPattern: "the agent's own words" });
    const swap = screen.getAllByRole("button", { name: /Use agent/ })[0]!;
    await user.click(swap);
    expect(screen.getByDisplayValue("the agent's own words")).toBeInTheDocument();
  });

  it("closes on Cancel and on a backdrop click, but not on a click inside the card", async () => {
    const user = userEvent.setup();
    const { onClose, container } = renderModal();

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(1);

    await user.click(screen.getByText("Remember this recipe."));
    expect(onClose).toHaveBeenCalledTimes(1);

    await user.click(container.firstElementChild as Element);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
