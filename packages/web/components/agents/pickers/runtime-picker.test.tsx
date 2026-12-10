import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";

vi.mock("@/lib/api/client", () => ({
  api: {
    agents: { setRuntime: vi.fn() },
    runtimes: { list: vi.fn() },
  },
}));

import { RuntimeChip, RuntimePicker } from "./runtime-picker";
import { api, type RuntimesListResponse } from "@/lib/api/client";
import type { AgentDisplay } from "@/lib/api/types";

const setRuntime = vi.mocked(api.agents.setRuntime);
const listRuntimes = vi.mocked(api.runtimes.list);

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

function agent(preferred_runtime_id?: string): AgentDisplay {
  return preferred_runtime_id === undefined
    ? baseAgent
    : { ...baseAgent, preferred_runtime_id };
}

const ONE_DAEMON: RuntimesListResponse = {
  ok: true,
  daemons: [
    {
      id: "daemon_1",
      device_name: "Zhe's MacBook",
      external_id: "dev_mac",
      created_at: "2026-01-01T00:00:00Z",
      runtimes: [
        { id: "rt_online", cli: "claude", cli_version: "2.1.0", online: true },
        { id: "rt_offline", cli: "codex", online: false },
      ],
    },
  ],
};

const TWO_DAEMONS: RuntimesListResponse = {
  ok: true,
  daemons: [
    ONE_DAEMON.daemons[0],
    {
      id: "daemon_2",
      // No device_name — the picker falls back to external_id.
      external_id: "dev_linux_box",
      created_at: "2026-01-01T00:00:00Z",
      runtimes: [{ id: "rt_linux", cli: "claude", cli_version: "2.0.9", online: true }],
    },
  ],
};

function renderWithQuery(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  }
  return render(<>{ui}</>, { wrapper: Wrapper });
}

beforeEach(() => {
  setRuntime.mockReset();
  setRuntime.mockResolvedValue({ ok: true } as never);
  listRuntimes.mockReset();
  listRuntimes.mockResolvedValue(ONE_DAEMON);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("RuntimeChip", () => {
  it("renders the bound runtime with its cli version", async () => {
    renderWithQuery(<RuntimeChip agent={agent("rt_online")} />);

    expect(
      await screen.findByRole("button", { name: /Runtime: claude 2\.1\.0/ }),
    ).toBeInTheDocument();
  });

  it("omits the version for a runtime that never reported one", async () => {
    renderWithQuery(<RuntimeChip agent={agent("rt_offline")} />);

    expect(await screen.findByRole("button", { name: /Runtime: codex\./ })).toBeInTheDocument();
  });

  it("shows an amber 'Set runtime' CTA when the agent is unbound", async () => {
    renderWithQuery(<RuntimeChip agent={agent()} />);

    const chip = await screen.findByRole("button", { name: /Runtime: unbound/ });
    expect(screen.getByText("Set runtime")).toBeInTheDocument();
    expect(chip.className).toContain("amber");
  });

  it("mutes the chip when the bound runtime is offline", async () => {
    renderWithQuery(<RuntimeChip agent={agent("rt_offline")} />);

    const chip = await screen.findByRole("button", { name: /Runtime: codex/ });
    expect(chip.className).toContain("text-muted-foreground");
  });

  it("keeps a bound online runtime in normal foreground chrome", async () => {
    renderWithQuery(<RuntimeChip agent={agent("rt_online")} />);

    const chip = await screen.findByRole("button", { name: /Runtime: claude/ });
    expect(chip.className).not.toContain("amber");
    expect(chip.className).toContain("text-foreground");
  });

  it("links to /runtimes instead of a popover when no daemon is registered", async () => {
    listRuntimes.mockResolvedValue({ ok: true, daemons: [] });
    renderWithQuery(<RuntimeChip agent={agent()} />);

    const link = await screen.findByRole("link", { name: /Set up a daemon/ });
    expect(link).toHaveAttribute("href", "/runtimes");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("groups the popover rows by daemon, falling back to external_id", async () => {
    const user = userEvent.setup();
    listRuntimes.mockResolvedValue(TWO_DAEMONS);
    renderWithQuery(<RuntimeChip agent={agent("rt_online")} />);

    await user.click(await screen.findByRole("button", { name: /Runtime:/ }));

    expect(screen.getByText("Zhe's MacBook")).toBeInTheDocument();
    expect(screen.getByText("dev_linux_box")).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /claude 2\.0\.9/ })).toBeInTheDocument();
  });

  it("flags offline runtimes in the menu", async () => {
    const user = userEvent.setup();
    renderWithQuery(<RuntimeChip agent={agent("rt_online")} />);

    await user.click(await screen.findByRole("button", { name: /Runtime:/ }));

    expect(screen.getByRole("menuitem", { name: /codex.*offline/ })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /^claude 2\.1\.0$/ })).toBeInTheDocument();
  });

  it("binds the picked runtime and closes", async () => {
    const user = userEvent.setup();
    renderWithQuery(<RuntimeChip agent={agent()} />);

    await user.click(await screen.findByRole("button", { name: /Runtime:/ }));
    await user.click(screen.getByRole("menuitem", { name: /claude 2\.1\.0/ }));

    expect(setRuntime).toHaveBeenCalledWith("agent_abc123", "rt_online");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("sends null for Unbind", async () => {
    const user = userEvent.setup();
    renderWithQuery(<RuntimeChip agent={agent("rt_online")} />);

    await user.click(await screen.findByRole("button", { name: /Runtime:/ }));
    await user.click(screen.getByRole("menuitem", { name: /Unbind/ }));

    expect(setRuntime).toHaveBeenCalledWith("agent_abc123", null);
  });

  it("marks Unbind as the selected row while unbound", async () => {
    const user = userEvent.setup();
    renderWithQuery(<RuntimeChip agent={agent()} />);

    await user.click(await screen.findByRole("button", { name: /Runtime:/ }));

    const unbind = screen.getByRole("menuitem", { name: /Unbind/ });
    expect(unbind.querySelector("svg[stroke-width='3']")).not.toBeNull();
  });

  it("locks the chip while the write is in flight", async () => {
    const user = userEvent.setup();
    setRuntime.mockReturnValue(new Promise(() => {}) as never);
    renderWithQuery(<RuntimeChip agent={agent()} />);

    await user.click(await screen.findByRole("button", { name: /Runtime:/ }));
    await user.click(screen.getByRole("menuitem", { name: /claude 2\.1\.0/ }));

    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Runtime:/ })).toBeDisabled(),
    );
  });
});

describe("RuntimePicker (card)", () => {
  it("shows a loading line while the runtimes query is in flight", () => {
    listRuntimes.mockReturnValue(new Promise(() => {}) as never);
    renderWithQuery(<RuntimePicker agent={agent()} />);

    expect(screen.getByText(/Loading runtimes/)).toBeInTheDocument();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  });

  it("offers the daemon setup link when nothing is registered", async () => {
    listRuntimes.mockResolvedValue({ ok: true, daemons: [] });
    renderWithQuery(<RuntimePicker agent={agent()} />);

    expect(await screen.findByText(/No daemons registered yet/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Set up a daemon" })).toHaveAttribute(
      "href",
      "/runtimes",
    );
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  });

  it("selects the agent's bound runtime", async () => {
    renderWithQuery(<RuntimePicker agent={agent("rt_offline")} />);

    expect(await screen.findByRole("combobox")).toHaveValue("rt_offline");
  });

  it("selects the unbound sentinel for an agent with no runtime", async () => {
    renderWithQuery(<RuntimePicker agent={agent()} />);

    expect(await screen.findByRole("combobox")).toHaveValue("");
    expect(screen.getByRole("option", { name: "— unbound —" })).toBeInTheDocument();
  });

  it("labels each option with its device and online state", async () => {
    listRuntimes.mockResolvedValue(TWO_DAEMONS);
    renderWithQuery(<RuntimePicker agent={agent()} />);

    expect(
      await screen.findByRole("option", { name: "Zhe's MacBook · claude 2.1.0 (online)" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: "Zhe's MacBook · codex (offline)" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: "dev_linux_box · claude 2.0.9 (online)" }),
    ).toBeInTheDocument();
  });

  it("binds the newly selected runtime", async () => {
    const user = userEvent.setup();
    renderWithQuery(<RuntimePicker agent={agent()} />);

    await user.selectOptions(await screen.findByRole("combobox"), "rt_online");

    expect(setRuntime).toHaveBeenCalledWith("agent_abc123", "rt_online");
  });

  it("maps the unbound sentinel back to null", async () => {
    const user = userEvent.setup();
    renderWithQuery(<RuntimePicker agent={agent("rt_online")} />);

    await user.selectOptions(await screen.findByRole("combobox"), "");

    expect(setRuntime).toHaveBeenCalledWith("agent_abc123", null);
  });

  it("surfaces a failed write", async () => {
    const user = userEvent.setup();
    setRuntime.mockRejectedValue(new Error("500"));
    renderWithQuery(<RuntimePicker agent={agent()} />);

    await user.selectOptions(await screen.findByRole("combobox"), "rt_online");

    expect(await screen.findByText(/Couldn't update runtime/)).toBeInTheDocument();
  });

  it("disables the select while the write is in flight", async () => {
    const user = userEvent.setup();
    setRuntime.mockReturnValue(new Promise(() => {}) as never);
    renderWithQuery(<RuntimePicker agent={agent()} />);

    await user.selectOptions(await screen.findByRole("combobox"), "rt_online");

    await waitFor(() => expect(screen.getByRole("combobox")).toBeDisabled());
  });

  it("explains unbinding and links the daemon sync page", async () => {
    renderWithQuery(<RuntimePicker agent={agent()} />);

    await screen.findByRole("combobox");
    expect(screen.getByRole("heading", { name: "Runtime" })).toBeInTheDocument();
    expect(screen.getByText(/sessions sit pending until rebound/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Sync your daemon" })).toHaveAttribute(
      "href",
      "/runtimes",
    );
  });
});
