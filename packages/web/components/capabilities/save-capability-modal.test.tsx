import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";

import { SaveCapabilityModal } from "./save-capability-modal";

const createMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/client", () => ({
  api: { learnedSkills: { create: createMock } },
}));

function renderModal(props: Partial<Parameters<typeof SaveCapabilityModal>[0]> = {}) {
  const onClose = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  }
  render(
    <SaveCapabilityModal
      repoRunId="rr_1"
      initialName="extract-pdf-tables"
      initialGoal="extract tables from a PDF"
      onClose={onClose}
      {...props}
    />,
    { wrapper: Wrapper },
  );
  return { onClose };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("SaveCapabilityModal", () => {
  it("seeds both fields from the caller's derived defaults", () => {
    renderModal();
    expect(screen.getByDisplayValue("extract-pdf-tables")).toBeInTheDocument();
    expect(screen.getByDisplayValue("extract tables from a PDF")).toBeInTheDocument();
  });

  it("posts the edited name, goal and run id", async () => {
    createMock.mockResolvedValue({ id: "ls_1" });
    const user = userEvent.setup();
    renderModal();

    const nameInput = screen.getByDisplayValue("extract-pdf-tables");
    await user.clear(nameInput);
    await user.type(nameInput, "parse-pdfs");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
    expect(createMock).toHaveBeenCalledWith({
      name: "parse-pdfs",
      goal_pattern: "extract tables from a PDF",
      repo_run_id: "rr_1",
    });
  });

  it("flips to the saved panel on success", async () => {
    createMock.mockResolvedValue({ id: "ls_1" });
    const user = userEvent.setup();
    renderModal();

    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(screen.getByRole("link", { name: /View in Capabilities/ })).toBeInTheDocument(),
    );
    // The form is gone, so Save/Cancel can't be clicked a second time.
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
  });

  it("surfaces the mutation error and keeps the form up", async () => {
    createMock.mockRejectedValue(new Error("name already taken"));
    const user = userEvent.setup();
    renderModal();

    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(screen.getByText("name already taken")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Save" })).toBeInTheDocument();
  });

  // The run page's extra affordance. The task page passes no
  // summaryPattern, which is the only reason the control is conditional.
  it("offers the agent's summary only when one is supplied and differs", async () => {
    renderModal({ summaryPattern: "pull tabular data out of PDF reports" });
    const swap = screen.getByRole("button", { name: /Use agent's summary/ });

    await userEvent.setup().click(swap);

    expect(
      screen.getByDisplayValue("pull tabular data out of PDF reports"),
    ).toBeInTheDocument();
    // Once adopted it equals the goal, so the control retires itself.
    expect(screen.queryByRole("button", { name: /Use agent's summary/ })).not.toBeInTheDocument();
  });

  it("hides the summary control when the caller has nothing to offer", () => {
    renderModal();
    expect(screen.queryByRole("button", { name: /Use agent's summary/ })).not.toBeInTheDocument();
  });

  it("closes from Cancel without posting", async () => {
    const { onClose } = renderModal();
    await userEvent.setup().click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(createMock).not.toHaveBeenCalled();
  });

  // The success panel is not inside a submitting form; if it were, its
  // Close button would default to type=submit and re-fire the mutation.
  it("closes from the saved panel without re-posting", async () => {
    createMock.mockResolvedValue({ id: "ls_1" });
    const user = userEvent.setup();
    const { onClose } = renderModal();

    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument(),
    );
    await user.click(screen.getByRole("button", { name: "Close" }));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(createMock).toHaveBeenCalledTimes(1);
  });
});
