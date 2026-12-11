import * as React from "react";
import { describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./dialog";

function Programmatic() {
  const [open, setOpen] = React.useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Open details</button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogTitle>Details</DialogTitle>
          <DialogDescription>Body</DialogDescription>
          {/* Like the step-up dialog: React focuses this during commit, before Radix's open hook. */}
          <input aria-label="Code" autoFocus />
        </DialogContent>
      </Dialog>
    </>
  );
}

describe("DialogContent focus return (no DialogTrigger)", () => {
  it("returns focus to the element that opened the dialog", async () => {
    render(<Programmatic />);
    const opener = screen.getByRole("button", { name: "Open details" });
    act(() => opener.focus());
    fireEvent.click(opener);
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(opener).toHaveFocus();
  });
});
