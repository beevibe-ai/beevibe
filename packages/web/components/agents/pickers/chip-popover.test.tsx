import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { ChipCaret, ChipMenuItem, ChipPopover, StatusDot } from "./chip-popover";

function renderPopover(
  props: Partial<React.ComponentProps<typeof ChipPopover>> = {},
) {
  return render(
    <div>
      <button type="button">outside</button>
      <ChipPopover ariaLabel="Runtime: unbound. Click to change." chip={<span>chip</span>} {...props}>
        {(close) => (
          <ChipMenuItem label="Unbind" onClick={close} />
        )}
      </ChipPopover>
    </div>,
  );
}

const trigger = () => screen.getByRole("button", { name: /Click to change/ });

describe("ChipPopover", () => {
  it("renders the chip content inside a closed trigger", () => {
    renderPopover();
    expect(screen.getByText("chip")).toBeInTheDocument();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    expect(trigger()).toHaveAttribute("aria-haspopup", "menu");
  });

  it("opens on click and wires aria-controls to the menu", async () => {
    const user = userEvent.setup();
    renderPopover();

    await user.click(trigger());

    const menu = screen.getByRole("menu");
    expect(menu).toBeInTheDocument();
    expect(trigger()).toHaveAttribute("aria-expanded", "true");
    expect(trigger()).toHaveAttribute("aria-controls", menu.id);
    expect(menu.id).toBeTruthy();
  });

  it("drops aria-controls again when closed", async () => {
    const user = userEvent.setup();
    renderPopover();

    await user.click(trigger());
    await user.click(trigger());

    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger()).not.toHaveAttribute("aria-controls");
  });

  it("closes when the caller's render prop invokes close()", async () => {
    const user = userEvent.setup();
    renderPopover();

    await user.click(trigger());
    await user.click(screen.getByRole("menuitem", { name: "Unbind" }));

    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("closes on a mousedown outside the popover", async () => {
    const user = userEvent.setup();
    renderPopover();

    await user.click(trigger());
    await user.click(screen.getByRole("button", { name: "outside" }));

    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("stays open on a click inside the menu surface", async () => {
    const user = userEvent.setup();
    render(
      <ChipPopover ariaLabel="Model: opus. Click to change." chip={<span>opus</span>}>
        {() => <div data-testid="inert">not a menu item</div>}
      </ChipPopover>,
    );

    await user.click(trigger());
    await user.click(screen.getByTestId("inert"));

    expect(screen.getByRole("menu")).toBeInTheDocument();
  });

  it("closes on Escape and pulls focus back to the trigger", async () => {
    // Without the explicit refocus the keyboard user is dropped at the top
    // of the document, so focus has to be somewhere else when Escape lands
    // for this assertion to mean anything.
    const user = userEvent.setup();
    renderPopover();

    await user.click(trigger());
    screen.getByRole("menuitem", { name: "Unbind" }).focus();
    expect(trigger()).not.toHaveFocus();

    await user.keyboard("{Escape}");

    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger()).toHaveFocus();
  });

  it("ignores keys other than Escape while open", async () => {
    const user = userEvent.setup();
    renderPopover();

    await user.click(trigger());
    await user.keyboard("{ArrowDown}");

    expect(screen.getByRole("menu")).toBeInTheDocument();
  });

  it("cannot be opened while disabled — a pending mutation locks the chip", async () => {
    const user = userEvent.setup();
    renderPopover({ disabled: true });

    expect(trigger()).toBeDisabled();
    await user.click(trigger());
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("aligns to the left edge by default and to the right on request", async () => {
    const user = userEvent.setup();
    const { unmount } = renderPopover();
    await user.click(trigger());
    expect(screen.getByRole("menu").className).toContain("left-0");
    unmount();

    renderPopover({ align: "right" });
    await user.click(trigger());
    expect(screen.getByRole("menu").className).toContain("right-0");
  });

  it("merges the caller's chip classes onto the shared chip chrome", () => {
    renderPopover({ chipClassName: "border-amber-500/45" });
    expect(trigger().className).toContain("border-amber-500/45");
    expect(trigger().className).toContain("rounded-full");
  });
});

describe("ChipMenuItem", () => {
  it("renders label, sublabel and leading slot", () => {
    render(
      <ChipMenuItem
        label="claude 2.1.0"
        sublabel="offline"
        leading={<span data-testid="dot" />}
        onClick={vi.fn()}
      />,
    );
    expect(screen.getByRole("menuitem")).toBeInTheDocument();
    expect(screen.getByText("claude 2.1.0")).toBeInTheDocument();
    expect(screen.getByText("offline")).toBeInTheDocument();
    expect(screen.getByTestId("dot")).toBeInTheDocument();
  });

  it("omits the optional slots when they aren't given", () => {
    const { container } = render(<ChipMenuItem label="plain" onClick={vi.fn()} />);
    expect(container.querySelectorAll("span")).toHaveLength(1);
    expect(container.querySelector("svg")).toBeNull();
  });

  it("shows a checkmark when selected", () => {
    const { container } = render(
      <ChipMenuItem selected label="opus" onClick={vi.fn()} />,
    );
    expect(container.querySelector("svg")).not.toBeNull();
  });

  it("prefers an explicit trailing slot over the checkmark", () => {
    render(
      <ChipMenuItem
        selected
        label="opus"
        trailing={<span data-testid="trailing">pinned</span>}
        onClick={vi.fn()}
      />,
    );
    expect(screen.getByTestId("trailing")).toBeInTheDocument();
  });

  it("fires onClick", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(<ChipMenuItem label="opus" onClick={onClick} />);

    await user.click(screen.getByRole("menuitem"));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("does not fire while disabled", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(<ChipMenuItem disabled label="opus" onClick={onClick} />);

    await user.click(screen.getByRole("menuitem"));
    expect(onClick).not.toHaveBeenCalled();
  });
});

describe("StatusDot", () => {
  const dot = (ui: React.ReactElement) => {
    const { container } = render(ui);
    return container.querySelector("span") as HTMLElement;
  };

  it("tints green / amber / gray by tone", () => {
    expect(dot(<StatusDot tone="green" />).className).toContain("bg-emerald-500");
    expect(dot(<StatusDot tone="amber" />).className).toContain("bg-amber-500");
    expect(dot(<StatusDot tone="gray" />).className).toContain("bg-muted-foreground/50");
  });

  it("adds a glow ring for green and amber when glow is on", () => {
    expect(dot(<StatusDot tone="green" />).className).toContain("shadow-");
    expect(dot(<StatusDot tone="amber" />).className).toContain("shadow-");
  });

  it("never rings the gray tone", () => {
    expect(dot(<StatusDot tone="gray" />).className).not.toContain("shadow-");
  });

  it("drops the ring when glow is off — the in-menu variant", () => {
    expect(dot(<StatusDot tone="green" glow={false} />).className).not.toContain("shadow-");
  });

  it("is decorative, so it is hidden from assistive tech", () => {
    expect(dot(<StatusDot tone="green" />)).toHaveAttribute("aria-hidden");
  });
});

describe("ChipCaret", () => {
  it("renders a decorative caret", () => {
    const { container } = render(<ChipCaret />);
    const svg = container.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg).toHaveAttribute("aria-hidden");
  });
});
