import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

vi.mock("./shell-provider", () => ({ useShell: () => ({ setPaletteOpen: vi.fn() }) }));

import { Brand } from "./brand";
import { SearchButton } from "./search-button";

/**
 * WCAG 2.5.3 Label in Name (axe `label-content-name-mismatch`, found by the browser
 * acceptance lane): a control's accessible name must contain its visible text.
 */
describe("label in name", () => {
  it("the expanded brand link is named by its visible wordmark", () => {
    render(<Brand />);
    const link = screen.getByRole("link");
    expect(link).not.toHaveAttribute("aria-label");
    expect(link).toHaveAccessibleName(/^Telvyn\s+DID Portal\s+— home$/);
  });

  it("the collapsed brand link (no visible text) keeps an explicit label", () => {
    render(<Brand collapsed />);
    expect(screen.getByRole("link")).toHaveAccessibleName("Telvyn DID Portal — home");
  });

  it("the search button is named by its visible text and exposes the shortcut", () => {
    render(<SearchButton />);
    const button = screen.getByRole("button");
    expect(button).not.toHaveAttribute("aria-label");
    expect(button.textContent).toContain("Search numbers, pages, actions…");
    expect(button).toHaveAccessibleName(/^Search numbers, pages, actions…/);
    expect(button).toHaveAttribute("aria-keyshortcuts", "Control+K Meta+K");
  });
});
