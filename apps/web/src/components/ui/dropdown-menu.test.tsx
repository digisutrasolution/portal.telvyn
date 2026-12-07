import { describe, expect, it } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./dropdown-menu";

function Menu() {
  return (
    <>
      <a href="#main">Skip to main content</a>
      <div data-testid="shell">
        <DropdownMenu>
          <DropdownMenuTrigger>Account</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>Account &amp; security</DropdownMenuItem>
            <DropdownMenuItem>Sign out</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </>
  );
}

describe("DropdownMenu (non-modal by default)", () => {
  it("never hides the page from assistive technology while open, and keeps the keyboard model", async () => {
    render(<Menu />);
    const trigger = screen.getByRole("button", { name: "Account" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });
    const menu = await screen.findByRole("menu");

    // axe aria-hidden-focus: nothing outside the menu becomes aria-hidden.
    expect(document.querySelectorAll("[aria-hidden='true']").length).toBe(0);
    expect(screen.getByTestId("shell").closest("[aria-hidden]")).toBeNull();

    // Focus moves into the menu; Escape closes it and returns focus to the trigger.
    await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(trigger).toHaveFocus();
  });
});
