import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";

vi.mock("@/lib/api/client", () => ({
  api: { agents: { setModel: vi.fn() } },
}));

import { MODEL_PRESETS, ModelChip, ModelPicker } from "./model-picker";
import { api } from "@/lib/api/client";
import type { AgentDisplay } from "@/lib/api/types";

const setModel = vi.mocked(api.agents.setModel);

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

function agent(model?: string): AgentDisplay {
  return model === undefined ? baseAgent : { ...baseAgent, model };
}

function renderWithQuery(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  }
  return render(<>{ui}</>, { wrapper: Wrapper });
}

beforeEach(() => {
  setModel.mockReset();
  setModel.mockResolvedValue({ ok: true } as never);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("MODEL_PRESETS", () => {
  it("leads with the empty-string 'CLI default' sentinel", () => {
    // The empty string is what clears runtime_config.model server-side;
    // reordering or renaming it changes the wire value the pickers send.
    expect(MODEL_PRESETS[0]).toMatchObject({ value: "", label: "CLI default" });
  });

  it("offers the three common aliases after it", () => {
    expect(MODEL_PRESETS.map((p) => p.value)).toEqual(["", "opus", "sonnet", "haiku"]);
  });
});

describe("ModelChip", () => {
  it("labels an unset model as the CLI default, in muted italics", () => {
    renderWithQuery(<ModelChip agent={agent()} />);
    const chip = screen.getByRole("button", { name: /Model: CLI default/ });
    expect(screen.getByText("CLI default")).toBeInTheDocument();
    expect(chip.className).toContain("italic");
  });

  it("labels a preset by its preset label", () => {
    renderWithQuery(<ModelChip agent={agent("opus")} />);
    expect(screen.getByRole("button", { name: /Model: opus/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Model: opus/ }).className).not.toContain(
      "italic",
    );
  });

  it("falls back to the raw id for a pinned custom model", () => {
    renderWithQuery(<ModelChip agent={agent("claude-opus-4-7")} />);
    expect(
      screen.getByRole("button", { name: /Model: claude-opus-4-7/ }),
    ).toBeInTheDocument();
  });

  it("lists every preset in the popover", async () => {
    const user = userEvent.setup();
    renderWithQuery(<ModelChip agent={agent()} />);

    await user.click(screen.getByRole("button", { name: /Model:/ }));

    for (const p of MODEL_PRESETS) {
      expect(screen.getByRole("menuitem", { name: new RegExp(p.label) })).toBeInTheDocument();
    }
  });

  it("sends the alias for a preset pick", async () => {
    const user = userEvent.setup();
    renderWithQuery(<ModelChip agent={agent()} />);

    await user.click(screen.getByRole("button", { name: /Model:/ }));
    await user.click(screen.getByRole("menuitem", { name: /sonnet/ }));

    expect(setModel).toHaveBeenCalledWith("agent_abc123", "sonnet");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("sends null for 'CLI default' so the server clears the pin", async () => {
    const user = userEvent.setup();
    renderWithQuery(<ModelChip agent={agent("opus")} />);

    await user.click(screen.getByRole("button", { name: /Model:/ }));
    await user.click(screen.getByRole("menuitem", { name: /CLI default/ }));

    expect(setModel).toHaveBeenCalledWith("agent_abc123", null);
  });

  it("shows a pinned custom model as an extra selected row", async () => {
    const user = userEvent.setup();
    renderWithQuery(<ModelChip agent={agent("claude-opus-4-7")} />);

    await user.click(screen.getByRole("button", { name: /Model:/ }));

    const pinned = screen.getByRole("menuitem", { name: /claude-opus-4-7/ });
    expect(pinned).toBeInTheDocument();
    expect(screen.getByText("pinned")).toBeInTheDocument();
  });

  it("clicking the pinned row just closes — it is already the value", async () => {
    const user = userEvent.setup();
    renderWithQuery(<ModelChip agent={agent("claude-opus-4-7")} />);

    await user.click(screen.getByRole("button", { name: /Model:/ }));
    await user.click(screen.getByRole("menuitem", { name: /claude-opus-4-7/ }));

    expect(setModel).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("adds no pinned row when the value is a preset", async () => {
    const user = userEvent.setup();
    renderWithQuery(<ModelChip agent={agent("opus")} />);

    await user.click(screen.getByRole("button", { name: /Model:/ }));

    expect(screen.queryByText("pinned")).not.toBeInTheDocument();
  });

  it("points at the detail page for pinning a custom id", async () => {
    const user = userEvent.setup();
    renderWithQuery(<ModelChip agent={agent()} />);

    await user.click(screen.getByRole("button", { name: /Model:/ }));

    expect(screen.getByText(/Pin a custom model ID/)).toBeInTheDocument();
  });
});

describe("ModelPicker (card)", () => {
  it("selects the agent's preset", () => {
    renderWithQuery(<ModelPicker agent={agent("haiku")} />);
    expect(screen.getByRole("combobox")).toHaveValue("haiku");
    expect(screen.queryByPlaceholderText(/claude-opus/)).not.toBeInTheDocument();
  });

  it("selects the CLI-default option for an unset model", () => {
    renderWithQuery(<ModelPicker agent={agent()} />);
    expect(screen.getByRole("combobox")).toHaveValue("");
    expect(
      screen.getByRole("option", { name: "CLI default (recommended)" }),
    ).toBeInTheDocument();
  });

  it("opens in custom mode, prefilled, when the model is a pinned id", () => {
    renderWithQuery(<ModelPicker agent={agent("claude-opus-4-7")} />);
    expect(screen.getByRole("combobox")).toHaveValue("__custom");
    expect(screen.getByPlaceholderText(/claude-opus/)).toHaveValue("claude-opus-4-7");
  });

  it("entering custom mode reveals the input without writing anything", async () => {
    const user = userEvent.setup();
    renderWithQuery(<ModelPicker agent={agent("opus")} />);

    await user.selectOptions(screen.getByRole("combobox"), "__custom");

    expect(screen.getByPlaceholderText(/claude-opus/)).toBeInTheDocument();
    expect(setModel).not.toHaveBeenCalled();
  });

  it("writes the alias when a preset is chosen", async () => {
    const user = userEvent.setup();
    renderWithQuery(<ModelPicker agent={agent()} />);

    await user.selectOptions(screen.getByRole("combobox"), "sonnet");

    expect(setModel).toHaveBeenCalledWith("agent_abc123", "sonnet");
  });

  it("writes null when 'CLI default' is chosen", async () => {
    const user = userEvent.setup();
    renderWithQuery(<ModelPicker agent={agent("opus")} />);

    await user.selectOptions(screen.getByRole("combobox"), "");

    expect(setModel).toHaveBeenCalledWith("agent_abc123", null);
  });

  it("leaves custom mode when a preset is chosen from inside it", async () => {
    const user = userEvent.setup();
    renderWithQuery(<ModelPicker agent={agent("claude-opus-4-7")} />);

    await user.selectOptions(screen.getByRole("combobox"), "opus");

    expect(screen.queryByPlaceholderText(/claude-opus/)).not.toBeInTheDocument();
    expect(setModel).toHaveBeenCalledWith("agent_abc123", "opus");
  });

  it("submits a trimmed custom model id", async () => {
    const user = userEvent.setup();
    renderWithQuery(<ModelPicker agent={agent("opus")} />);

    await user.selectOptions(screen.getByRole("combobox"), "__custom");
    await user.type(screen.getByPlaceholderText(/claude-opus/), "  claude-sonnet-5-5  ");
    await user.click(screen.getByRole("button", { name: "Set" }));

    expect(setModel).toHaveBeenCalledWith("agent_abc123", "claude-sonnet-5-5");
  });

  it("keeps Set disabled until the custom id has non-space content", async () => {
    const user = userEvent.setup();
    renderWithQuery(<ModelPicker agent={agent("opus")} />);

    await user.selectOptions(screen.getByRole("combobox"), "__custom");
    const set = screen.getByRole("button", { name: "Set" });
    expect(set).toBeDisabled();

    await user.type(screen.getByPlaceholderText(/claude-opus/), "   ");
    expect(set).toBeDisabled();

    await user.type(screen.getByPlaceholderText(/claude-opus/), "x");
    expect(set).toBeEnabled();
  });

  it("re-syncs custom mode when the agent prop lands on a new value", () => {
    const { rerender } = renderWithQuery(<ModelPicker agent={agent("opus")} />);
    expect(screen.getByRole("combobox")).toHaveValue("opus");

    // Refetch after a mutation hands the card a pinned id.
    rerender(<ModelPicker agent={agent("claude-opus-4-7")} />);
    expect(screen.getByRole("combobox")).toHaveValue("__custom");
    expect(screen.getByPlaceholderText(/claude-opus/)).toHaveValue("claude-opus-4-7");

    rerender(<ModelPicker agent={agent("opus")} />);
    expect(screen.getByRole("combobox")).toHaveValue("opus");
    expect(screen.queryByPlaceholderText(/claude-opus/)).not.toBeInTheDocument();
  });

  it("surfaces a failed write", async () => {
    const user = userEvent.setup();
    setModel.mockRejectedValue(new Error("500"));
    renderWithQuery(<ModelPicker agent={agent()} />);

    await user.selectOptions(screen.getByRole("combobox"), "opus");

    expect(await screen.findByText(/Couldn't update model/)).toBeInTheDocument();
  });

  it("disables the select while the write is in flight", async () => {
    const user = userEvent.setup();
    setModel.mockReturnValue(new Promise(() => {}) as never);
    renderWithQuery(<ModelPicker agent={agent()} />);

    await user.selectOptions(screen.getByRole("combobox"), "opus");

    await waitFor(() => expect(screen.getByRole("combobox")).toBeDisabled());
  });

  it("explains the --model flag under the control", () => {
    renderWithQuery(<ModelPicker agent={agent()} />);
    expect(screen.getByRole("heading", { name: "Model" })).toBeInTheDocument();
    expect(screen.getByText("--model")).toBeInTheDocument();
  });
});
