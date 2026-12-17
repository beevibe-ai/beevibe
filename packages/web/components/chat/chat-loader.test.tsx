import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";

import { ChatLoader } from "./chat-loader";

describe("ChatLoader", () => {
  it("exposes itself to assistive tech as a thinking indicator", () => {
    render(<ChatLoader />);
    expect(screen.getByRole("status")).toHaveAttribute("aria-label", "Agent is thinking");
  });

  it("renders all twenty icosahedron faces", () => {
    const { container } = render(<ChatLoader />);
    expect(container.querySelectorAll(".side")).toHaveLength(20);
    expect(container.querySelector(".solid")).not.toBeNull();
  });

  it("defaults to the full-size variant", () => {
    render(<ChatLoader />);
    const root = screen.getByRole("status");
    expect(root).toHaveClass("bv-chat-loader");
    expect(root).not.toHaveClass("compact");
  });

  it("adds the compact class for the inline variant", () => {
    render(<ChatLoader compact />);
    const root = screen.getByRole("status");
    expect(root).toHaveClass("bv-chat-loader");
    expect(root).toHaveClass("compact");
  });
});
