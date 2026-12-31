import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";

vi.mock("@/lib/api/client", () => ({
  api: { learnedSkills: { create: vi.fn() } },
}));

import { SaveCapabilityModal } from "./save-capability-modal";
import { api } from "@/lib/api/client";

const createMock = vi.mocked(api.learnedSkills.create);

function renderModal(overrides: Partial<Parameters<typeof SaveCapabilityModal>[0]> = {}) {
  const onClose = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  }
  render(
    <SaveCapabilityModal
      repoRunId="rr_1"
      initialName="extract-tables"
      initialGoal="pull tables out of a pdf"
      blurb="Reuse this later."
      nameHint={(name) => `slug: ${name || "your-name"}`}
      goalLabel="Goal pattern"
      goalHint="What should match this?"
      submitLabel="Save"
      onClose={onClose}
      {...overrides}
    />,
    { wrapper: Wrapper },
  );
  return { onClose };
}

beforeEach(() => {
  createMock.mockReset();
  createMock.mockResolvedValue({} as never);
});

describe("SaveCapabilityModal", () => {
  it("seeds both fields from the initial values", () => {
    renderModal();
    expect(screen.getByDisplayValue("extract-tables")).toBeInTheDocument();
    expect(screen.getByDisplayValue("pull tables out of a pdf")).toBeInTheDocument();
  });

  // The call sites word every visible string differently on purpose, so the
  // component has to render what it is handed rather than anything of its own.
  it("renders the caller's copy, including the name-derived hint", async () => {
    renderModal();
    expect(screen.getByText("Reuse this later.")).toBeInTheDocument();
    expect(screen.getByText("Goal pattern")).toBeInTheDocument();
    expect(screen.getByText("What should match this?")).toBeInTheDocument();
    expect(screen.getByText("slug: extract-tables")).toBeInTheDocument();

    await userEvent.clear(screen.getByDisplayValue("extract-tables"));
    expect(screen.getByText("slug: your-name")).toBeInTheDocument();
  });

  it("posts the edited values to the registry and then shows the done state", async () => {
    renderModal();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
    expect(createMock).toHaveBeenCalledWith({
      name: "extract-tables",
      goal_pattern: "pull tables out of a pdf",
      repo_run_id: "rr_1",
    });

    expect(await screen.findByText(/Saved as/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /View in Capabilities/ })).toHaveAttribute(
      "href",
      "/capabilities",
    );
    // The form is gone — a second submit can't double-post.
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });

  it("surfaces a failed save without leaving the form", async () => {
    createMock.mockRejectedValue(new Error("name already taken"));
    renderModal();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByText("name already taken")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeInTheDocument();
  });

  // Only the run page has a second goal to offer; the task page passes none
  // and must not grow a stray button.
  it("offers the suggestion only while it differs from the current goal", async () => {
    renderModal({
      goalSuggestion: { label: "Use agent's summary →", value: "summarise a pdf" },
    });
    const suggest = screen.getByRole("button", { name: /Use agent's summary/ });

    await userEvent.click(suggest);
    expect(screen.getByDisplayValue("summarise a pdf")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Use agent's summary/ })).toBeNull();
  });

  it("omits the suggestion button when the caller offers none", () => {
    renderModal();
    expect(screen.queryByRole("button", { name: /Use agent/ })).toBeNull();
  });

  it("closes from Cancel", async () => {
    const { onClose } = renderModal();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
