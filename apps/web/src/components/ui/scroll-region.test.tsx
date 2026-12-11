import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { ScrollRegion } from "./scroll-region";

describe("ScrollRegion", () => {
  it("is a named, keyboard-focusable region that clips positioned descendants", () => {
    render(<ScrollRegion label="Statement lines" className="rounded-lg"><table><caption className="sr-only">x</caption><tbody /></table></ScrollRegion>);
    const region = screen.getByRole("region", { name: "Statement lines" });
    expect(region).toHaveAttribute("tabindex", "0");
    expect(region.className).toContain("relative");
    expect(region.className).toContain("overflow-x-auto");
    expect(region.className).toContain("rounded-lg");
  });
});
