import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { KeyRound, LogIn } from "lucide-react";

import { AuthCard, AuthError, AuthField, AuthSubmit } from "./auth-form";
import { inputClass } from "@/lib/utils";

describe("AuthCard", () => {
  it("renders the title, blurb and footer, and submits the form", async () => {
    const onSubmit = vi.fn((e: React.FormEvent) => e.preventDefault());
    render(
      <AuthCard
        icon={LogIn}
        title="Sign in to beevibe"
        blurb={<>Email + password.</>}
        onSubmit={onSubmit}
        footer={<>New here?</>}
      >
        <AuthSubmit icon={LogIn} label="Sign in" pendingLabel="…" submitting={false} />
      </AuthCard>,
    );

    expect(screen.getByRole("heading", { name: "Sign in to beevibe" })).toBeTruthy();
    expect(screen.getByText("Email + password.")).toBeTruthy();
    expect(screen.getByText("New here?")).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: /sign in/i }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("takes the icon as a component, so a page can swap it per mode", () => {
    const { container, rerender } = render(
      <AuthCard icon={LogIn} title="t" blurb="b" onSubmit={vi.fn()} footer="f">
        <span />
      </AuthCard>,
    );
    const first = container.querySelector("header svg")?.getAttribute("class");
    rerender(
      <AuthCard icon={KeyRound} title="t" blurb="b" onSubmit={vi.fn()} footer="f">
        <span />
      </AuthCard>,
    );
    const second = container.querySelector("header svg")?.getAttribute("class");
    expect(first).not.toBe(second);
  });
});

describe("AuthField", () => {
  it("associates the label with the input", () => {
    render(<AuthField first id="email" label="Email" type="email" />);
    expect(screen.getByLabelText("Email").getAttribute("id")).toBe("email");
  });

  it("carries the shared input skin", () => {
    render(<AuthField first id="email" label="Email" />);
    const cls = screen.getByLabelText("Email").getAttribute("class") ?? "";
    for (const token of inputClass.split(" ")) expect(cls).toContain(token);
  });

  it("extends the skin with a caller class rather than replacing it", () => {
    render(<AuthField first id="key" label="Key" className="font-mono" />);
    const cls = screen.getByLabelText("Key").getAttribute("class") ?? "";
    expect(cls).toContain("font-mono");
    expect(cls).toContain("border-border");
  });

  it("drops the top margin on the first field and keeps it on the rest", () => {
    const { container } = render(
      <>
        <AuthField first id="a" label="A" />
        <AuthField id="b" label="B" />
      </>,
    );
    const labels = container.querySelectorAll("label");
    expect(labels[0]?.getAttribute("class")).not.toContain("mt-3");
    expect(labels[1]?.getAttribute("class")).toContain("mt-3");
  });

  it("forwards arbitrary input props through", () => {
    render(
      <AuthField
        first
        id="password"
        label="Password"
        type="password"
        minLength={12}
        disabled
      />,
    );
    const input = screen.getByLabelText("Password") as HTMLInputElement;
    expect(input.type).toBe("password");
    expect(input.minLength).toBe(12);
    expect(input.disabled).toBe(true);
  });
});

describe("AuthError", () => {
  it("renders nothing without a message", () => {
    const { container } = render(<AuthError message={null} />);
    expect(container.firstChild).toBeNull();
  });

  it("renders the message when there is one", () => {
    render(<AuthError message="Email or password is incorrect." />);
    expect(screen.getByText("Email or password is incorrect.")).toBeTruthy();
  });
});

describe("AuthSubmit", () => {
  it("shows the label and is enabled when idle and valid", () => {
    render(
      <AuthSubmit icon={LogIn} label="Sign in" pendingLabel="Signing in…" submitting={false} />,
    );
    const button = screen.getByRole("button") as HTMLButtonElement;
    expect(button.textContent).toContain("Sign in");
    expect(button.disabled).toBe(false);
  });

  it("swaps to the pending label while submitting", () => {
    render(
      <AuthSubmit icon={LogIn} label="Sign in" pendingLabel="Signing in…" submitting />,
    );
    expect(screen.getByRole("button").textContent).toContain("Signing in…");
  });

  it("disables itself while submitting even when the caller says it is valid", () => {
    // The in-flight guard is the point: a second submit would mint a second
    // person on /sign-up, so it must not be possible to forget at a call site.
    render(
      <AuthSubmit
        icon={LogIn}
        label="Sign in"
        pendingLabel="…"
        submitting
        disabled={false}
      />,
    );
    expect((screen.getByRole("button") as HTMLButtonElement).disabled).toBe(true);
  });

  it("honours the caller's disabled when idle", () => {
    render(
      <AuthSubmit icon={LogIn} label="Sign in" pendingLabel="…" submitting={false} disabled />,
    );
    expect((screen.getByRole("button") as HTMLButtonElement).disabled).toBe(true);
  });
});
