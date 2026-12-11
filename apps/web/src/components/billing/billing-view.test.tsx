import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ApiError } from "@/lib/api/problem";
import type { BillingAccountBalance, LedgerEntry, PlatformLedgerBalances, Statement } from "@/lib/contracts";

vi.mock("@/lib/billing/balances-actions", async (orig) => {
  const real = await orig<typeof import("@/lib/billing/balances-actions")>();
  return {
    ...real,
    listBalances: vi.fn(),
    getBalance: vi.fn(),
    listLedgerEntries: vi.fn(),
    getLedgerEntry: vi.fn(),
    getStatement: vi.fn(),
    getPlatformLedgerBalances: vi.fn(),
  };
});

import { getLedgerEntry, getPlatformLedgerBalances, getStatement, listBalances, listLedgerEntries } from "@/lib/billing/balances-actions";
import { SessionProvider, type SessionLoader } from "@/lib/session/session-context";
import { BillingView } from "./billing-view";
import { expectAccessible } from "@/test/a11y";

const tenantLoader: SessionLoader = async () => ({ userId: "u", tenantId: "t", tenantName: "Test tenant", tenantType: "CUSTOMER", roles: [], permissions: ["billing.balance.read"] });
const platformLoader: SessionLoader = async () => ({ userId: "u", tenantId: "p", tenantName: "Test tenant", tenantType: "PLATFORM", roles: [], permissions: ["billing.balance.read"] });

const NS = { state: "not_supported" as const, reason: "not implemented yet" };
function account(o: Partial<BillingAccountBalance> = {}): BillingAccountBalance {
  return {
    billingAccountId: "01960000-0000-7000-8000-000000000a01",
    tenantId: "01960000-0000-7000-8000-000000000t01",
    accountNumber: "BA-0001",
    label: "Main prepaid",
    currency: "USD",
    mode: "PREPAID",
    status: "ACTIVE",
    ledgerAccount: { id: "01960000-0000-7000-8000-000000000l01", code: "customer_funds:BA-0001", normalBalance: "CREDIT" },
    balance: {
      state: "reported",
      rawBalanceMicros: "-2500000000",
      normalBalanceMicros: "2500000000",
      fundedBalance: { micros: "2500000000", display: "2500.00", exact: true },
      entryCount: 1,
      lastEffectiveAt: "2026-11-15T10:00:00.000Z",
    },
    availableToSpend: NS,
    reserved: NS,
    outstandingExposure: NS,
    pendingFunding: { state: "not_available", reason: "Pending funding is visible to platform operators only" },
    asOf: "2026-12-02T12:00:00.000Z",
    ...o,
  };
}
const entry: LedgerEntry = {
  transactionId: "01960000-0000-7000-8000-000000000e01",
  category: "FUNDING",
  operation: "prepaid.funding.manual",
  effectiveAt: "2026-11-15T10:00:00.000Z",
  recordedAt: "2026-11-15T10:00:01.000Z",
  currency: "USD",
  side: "CREDIT",
  amountMicros: "-2500000000",
  fundedEffect: { micros: "2500000000", display: "2500.00", exact: true },
  runningBalanceMicros: "-2500000000",
  runningFundedBalance: { micros: "2500000000", display: "2500.00", exact: true },
  bankReference: "WIRE-123456",
};

function renderView(loader: SessionLoader = tenantLoader) {
  return render(
    <SessionProvider loader={loader}>
      <BillingView />
    </SessionProvider>,
  );
}

afterEach(() => vi.clearAllMocks());

describe("BillingView (13-3D)", () => {
  it("tenant: shows the exact funded balance and never shows unsupported values as zero", async () => {
    vi.mocked(listBalances).mockResolvedValue({ items: [account()], nextCursor: null });
    renderView();
    expect(await screen.findByText("2,500.00 USD")).toBeInTheDocument();
    expect(screen.getAllByText("Not available yet").length).toBeGreaterThan(0);
    expect(screen.queryByText("0.00 USD")).toBeNull();
    expect(listBalances).toHaveBeenCalledWith("tenant", expect.objectContaining({}), expect.anything());
    expect(getPlatformLedgerBalances).not.toHaveBeenCalled();
    expect(screen.queryByText("Platform ledger")).toBeNull();
    expect(screen.queryByRole("button", { name: /approve|fund|record/i })).toBeNull(); // read-only surface
  });

  it("a non-prepaid account shows 'Not available yet' instead of a balance", async () => {
    vi.mocked(listBalances).mockResolvedValue({ items: [account({ mode: "POSTPAID", ledgerAccount: null, balance: { state: "not_supported", reason: "not prepaid" } })], nextCursor: null });
    renderView();
    await screen.findByText("Main prepaid");
    expect(screen.queryByRole("button", { name: /Open activity/ })).toBeNull();
    expect(screen.getAllByText("Not available yet").length).toBeGreaterThanOrEqual(2);
  });

  it("empty state", async () => {
    vi.mocked(listBalances).mockResolvedValue({ items: [], nextCursor: null });
    renderView();
    expect(await screen.findByText("No billing accounts exist yet.")).toBeInTheDocument();
  });

  it("forbidden (403) and unavailable (503) read differently", async () => {
    vi.mocked(listBalances).mockRejectedValueOnce(new ApiError({ type: "about:blank", title: "Forbidden", status: 403 }));
    const { unmount } = renderView();
    expect(await screen.findByRole("alert")).toHaveTextContent(/billing\.balance\.read/);
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    unmount();
    vi.mocked(listBalances).mockRejectedValueOnce(new ApiError({ type: "about:blank", title: "Service Unavailable", status: 503 }));
    renderView();
    expect(await screen.findByRole("alert")).toHaveTextContent(/busy/);
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("platform: shows clearing accounts, per-currency customer funds and pending funding (not in balance)", async () => {
    const platform: PlatformLedgerBalances = {
      asOf: "2026-12-02T12:00:00.000Z",
      platformAccounts: [
        { ledgerAccountId: "01960000-0000-7000-8000-000000000c01", code: "cash_clearing:USD", currency: "USD", type: "ASSET", normalBalance: "DEBIT", rawBalanceMicros: "2500000000", balance: { micros: "2500000000", display: "2500.00", exact: true }, entryCount: 1 },
      ],
      customerFundsTotals: [{ currency: "USD", accountCount: 1, entryCount: 1, rawBalanceMicros: "-2500000000", fundedBalance: { micros: "2500000000", display: "2500.00", exact: true } }],
    };
    vi.mocked(getPlatformLedgerBalances).mockResolvedValue(platform);
    vi.mocked(listBalances).mockResolvedValue({
      items: [account({ pendingFunding: { state: "reported", count: 2, amount: { micros: "1000000000", display: "1000.00", exact: true }, includedInBalance: false } })],
      nextCursor: null,
    });
    renderView(platformLoader);
    expect(await screen.findByText("cash_clearing:USD")).toBeInTheDocument();
    expect(screen.getByText("2 · 1,000.00 USD")).toBeInTheDocument();
    expect(listBalances).toHaveBeenCalledWith("platform", expect.anything(), expect.anything());
    expect(screen.getByLabelText("Filter by tenant id")).toBeInTheDocument();
    expectAccessible(); // automated structural a11y checks (platform view)
  });

  it("history: lists entries with running balance and opens the detail dialog", async () => {
    vi.mocked(listBalances).mockResolvedValue({ items: [account()], nextCursor: null });
    vi.mocked(listLedgerEntries).mockResolvedValue({ items: [entry], nextCursor: null });
    vi.mocked(getLedgerEntry).mockResolvedValue({
      ...entry,
      valueDate: "2026-11-14",
      legs: [{ ledgerAccountCode: "customer_funds:BA-0001", ledgerAccountType: "LIABILITY", amountMicros: "-2500000000", side: "CREDIT", isSubjectAccount: true }],
    });
    renderView();
    fireEvent.click(await screen.findByRole("button", { name: "Open activity of Main prepaid" }));
    expect(await screen.findByText("+2,500.00 USD")).toBeInTheDocument();
    expect(screen.getByText("WIRE-123456")).toBeInTheDocument();
    expect(listLedgerEntries).toHaveBeenCalledWith("tenant", account().billingAccountId, expect.objectContaining({ order: "desc" }), expect.anything());
    fireEvent.click(screen.getByRole("button", { name: /Details of transaction/ }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("customer_funds:BA-0001")).toBeInTheDocument();
    expect(within(dialog).getByText("-2,500,000,000")).toBeInTheDocument();
    expect(within(dialog).queryByText("Funding request")).toBeNull(); // tenant path: no funding request id
    expectAccessible(); // history table + transaction detail dialog
  });

  it("history: an invalid period is refused client-side", async () => {
    vi.mocked(listBalances).mockResolvedValue({ items: [account()], nextCursor: null });
    vi.mocked(listLedgerEntries).mockResolvedValue({ items: [], nextCursor: null });
    renderView();
    fireEvent.click(await screen.findByRole("button", { name: "Open activity of Main prepaid" }));
    await screen.findByText(/No transactions/);
    fireEvent.change(screen.getByLabelText("From (UTC)"), { target: { value: "2026-11-30" } });
    fireEvent.change(screen.getByLabelText("To (UTC, inclusive)"), { target: { value: "2026-11-01" } });
    expect(screen.getByText("The end date must not be before the start date.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Apply period" })).toBeDisabled();
    expectAccessible(); // invalid period: fields reference their error
  });

  it("activity tabs follow the WAI-ARIA tabs keyboard pattern (one tab stop, arrows, Home/End)", async () => {
    vi.mocked(listBalances).mockResolvedValue({ items: [account()], nextCursor: null });
    vi.mocked(listLedgerEntries).mockResolvedValue({ items: [], nextCursor: null });
    vi.mocked(getStatement).mockReturnValue(new Promise(() => {}));
    renderView();
    fireEvent.click(await screen.findByRole("button", { name: "Open activity of Main prepaid" }));
    const history = await screen.findByRole("tab", { name: "Transactions" });
    const statement = screen.getByRole("tab", { name: "Statement" });
    expect(history).toHaveAttribute("tabindex", "0");
    expect(statement).toHaveAttribute("tabindex", "-1");
    history.focus();
    fireEvent.keyDown(history, { key: "ArrowRight" });
    expect(statement).toHaveAttribute("aria-selected", "true");
    expect(statement).toHaveFocus();
    expect(statement).toHaveAttribute("tabindex", "0");
    fireEvent.keyDown(statement, { key: "ArrowRight" }); // wraps
    expect(history).toHaveFocus();
    fireEvent.keyDown(history, { key: "End" });
    expect(statement).toHaveFocus();
    fireEvent.keyDown(statement, { key: "Home" });
    expect(history).toHaveAttribute("aria-selected", "true");
  });

  it("statement: on-demand view with opening, funds in/out and closing", async () => {
    vi.mocked(listBalances).mockResolvedValue({ items: [account()], nextCursor: null });
    vi.mocked(listLedgerEntries).mockResolvedValue({ items: [entry], nextCursor: null });
    const st: Statement = {
      kind: "ON_DEMAND",
      billingAccountId: account().billingAccountId,
      tenantId: account().tenantId,
      accountNumber: "BA-0001",
      label: "Main prepaid",
      currency: "USD",
      ledgerAccount: { id: "01960000-0000-7000-8000-000000000l01", code: "customer_funds:BA-0001", normalBalance: "CREDIT" },
      period: { from: "2026-11-01", to: "2026-11-30", timezone: "UTC", startsAt: "2026-11-01T00:00:00.000Z", endsBefore: "2026-12-01T00:00:00.000Z" },
      generatedAt: "2026-12-02T12:00:00.000Z",
      opening: { rawMicros: "0", funded: { micros: "0", display: "0.00", exact: true } },
      debits: { rawMicros: "0", funded: { micros: "0", display: "0.00", exact: true } },
      credits: { rawMicros: "2500000000", funded: { micros: "2500000000", display: "2500.00", exact: true } },
      closing: { rawMicros: "-2500000000", funded: { micros: "2500000000", display: "2500.00", exact: true } },
      entryCount: 1,
      lines: [entry],
      linesTruncated: false,
    };
    vi.mocked(getStatement).mockResolvedValue(st);
    renderView();
    fireEvent.click(await screen.findByRole("button", { name: "Open activity of Main prepaid" }));
    fireEvent.click(await screen.findByRole("tab", { name: "Statement" }));
    expect(await screen.findByText(/not an issued accounting document/)).toBeInTheDocument();
    expect(screen.getByText("Closing balance")).toBeInTheDocument();
    await waitFor(() => expect(screen.getAllByText("2,500.00 USD").length).toBeGreaterThanOrEqual(3));
    expectAccessible(); // statement tab
  });
});
