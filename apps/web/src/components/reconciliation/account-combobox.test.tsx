import * as React from "react";
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { BankReceivingAccount } from "@/lib/contracts";
import { AccountCombobox, RECEIVING_ACCOUNT_LIST_BOUND, matchesAccount } from "./account-combobox";

function account(i: number, over: Partial<BankReceivingAccount> = {}): BankReceivingAccount {
  return {
    id: `00000000-0000-7000-8000-${String(i).padStart(12, "0")}`,
    label: `Operating ${i}`,
    currency: "USD",
    accountHint: String(1000 + i),
    status: "ACTIVE",
    ...over,
  } as BankReceivingAccount;
}

const ACCOUNTS = [
  account(1, { label: "Citi operating", currency: "USD", accountHint: "4321" }),
  account(2, { label: "HSBC collections", currency: "GBP", accountHint: "9876" }),
  account(3, { label: "HSBC euro", currency: "EUR", accountHint: "5555" }),
];

function Harness({ accounts = ACCOUNTS, onChange = vi.fn() }: { accounts?: BankReceivingAccount[]; onChange?: (id: string) => void }) {
  const [value, setValue] = React.useState(accounts[0]?.id ?? "");
  return (
    <AccountCombobox
      id="acct"
      label="Receiving account"
      accounts={accounts}
      value={value}
      onChange={(v) => {
        setValue(v);
        onChange(v);
      }}
      maxVisible={5}
    />
  );
}

describe("matchesAccount", () => {
  it("matches every term case-insensitively against label, currency and hint", () => {
    expect(matchesAccount(ACCOUNTS[1], "hsbc gbp")).toBe(true);
    expect(matchesAccount(ACCOUNTS[1], "9876")).toBe(true);
    expect(matchesAccount(ACCOUNTS[1], "hsbc eur")).toBe(false);
    expect(matchesAccount(ACCOUNTS[0], "   ")).toBe(true);
  });
});

describe("AccountCombobox", () => {
  it("is a labelled, collapsed combobox showing the selected account", () => {
    render(<Harness />);
    const box = screen.getByRole("combobox", { name: "Receiving account" });
    expect(box).toHaveAttribute("aria-expanded", "false");
    expect(box).toHaveValue("Citi operating · USD · •••• 4321");
  });

  it("filters by typed text and selects with the keyboard", async () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const user = userEvent.setup();
    const box = screen.getByRole("combobox", { name: "Receiving account" });

    await user.click(box);
    await user.keyboard("{Control>}a{/Control}hsbc");
    expect(box).toHaveAttribute("aria-expanded", "true");
    const options = screen.getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual(["HSBC collections · GBP · •••• 9876", "HSBC euro · EUR · •••• 5555"]);
    expect(screen.getByRole("status")).toHaveTextContent("2 matching accounts.");

    await user.keyboard("{ArrowDown}");
    expect(box).toHaveAttribute("aria-activedescendant", `acct-opt-${ACCOUNTS[2].id}`);
    await user.keyboard("{Enter}");

    expect(onChange).toHaveBeenCalledWith(ACCOUNTS[2].id);
    expect(box).toHaveAttribute("aria-expanded", "false");
    expect(box).toHaveValue("HSBC euro · EUR · •••• 5555");
  });

  it("selects with the mouse and closes on Escape", async () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const user = userEvent.setup();
    const box = screen.getByRole("combobox", { name: "Receiving account" });

    await user.click(box);
    await user.keyboard("{Control>}a{/Control}9876");
    await user.click(screen.getByRole("option", { name: "HSBC collections · GBP · •••• 9876" }));
    expect(onChange).toHaveBeenCalledWith(ACCOUNTS[1].id);

    await user.click(box);
    await user.keyboard("{Escape}");
    expect(box).toHaveAttribute("aria-expanded", "false");
  });

  it("says when nothing matches", async () => {
    render(<Harness />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("combobox", { name: "Receiving account" }));
    await user.keyboard("{Control>}a{/Control}zzz");
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(screen.getByRole("status")).toHaveTextContent("No matching account.");
  });

  it("caps rendered options and tells the user to refine; flags the list bound", async () => {
    const many = Array.from({ length: RECEIVING_ACCOUNT_LIST_BOUND }, (_, i) => account(i + 1));
    render(<Harness accounts={many} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("combobox", { name: "Receiving account" }));
    await user.keyboard("{Control>}a{/Control}operating");
    expect(screen.getAllByRole("option")).toHaveLength(5);
    expect(screen.getByRole("status")).toHaveTextContent(`${RECEIVING_ACCOUNT_LIST_BOUND} matching accounts; showing the first 5.`);
    expect(screen.getByText(/Only the first 200 receiving accounts are searchable here\./)).toBeInTheDocument();
  });
});
