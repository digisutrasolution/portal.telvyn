import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ApiError } from "@/lib/api/problem";
import type { BankReceivingAccount, BankReconSummary, BankTransaction, MatchCandidate, ReconMatch, Schemas } from "@/lib/contracts";
type ReconCountAmount = Schemas["ReconCountAmount"];

vi.mock("@/lib/billing/reconciliation-actions", async (orig) => {
  const real = await orig<typeof import("@/lib/billing/reconciliation-actions")>();
  return {
    ...real,
    issueStepUp: vi.fn(),
    getSummary: vi.fn(),
    listAccounts: vi.fn(),
    listImports: vi.fn(),
    listTransactions: vi.fn(),
    listCandidates: vi.fn(),
    listFundings: vi.fn(),
    listMatches: vi.fn(),
    listExceptions: vi.fn(),
    listHistory: vi.fn(),
    proposeAccount: vi.fn(),
    decideAccount: vi.fn(),
    previewImport: vi.fn(),
    importStatement: vi.fn(),
    proposeMatch: vi.fn(),
    decideMatch: vi.fn(),
    proposeReopen: vi.fn(),
    decideReopen: vi.fn(),
    openException: vi.fn(),
    proposeResolution: vi.fn(),
    decideResolution: vi.fn(),
  };
});

import * as A from "@/lib/billing/reconciliation-actions";
import { SessionProvider, type SessionLoader } from "@/lib/session/session-context";
import { ReconciliationView } from "./reconciliation-view";
import { expectAccessible } from "@/test/a11y";

const ME = "01960000-0000-7000-8000-0000000000a1";
const OTHER = "01960000-0000-7000-8000-0000000000b2";
const ALL = ["billing.recon.read", "billing.recon.import", "billing.recon.propose", "billing.recon.approve"];
const loader = (permissions: string[] = ALL, tenantType: "PLATFORM" | "CUSTOMER" = "PLATFORM"): SessionLoader => async () => ({ userId: ME, tenantId: "t", tenantName: "Test tenant", tenantType, roles: [], permissions });

const money = (display: string, micros: string) => ({ micros, display, exact: true });
const ca = (count: number, display = "0.00", micros = "0"): ReconCountAmount => ({ count, amount: money(display, micros) }) as ReconCountAmount;
function summary(): BankReconSummary {
  const usd = {
    currency: "USD",
    receivingAccountCount: 1,
    importedReceipts: ca(1, "2500.00", "2500000000"),
    reconciledReceipts: ca(0),
    matchProposedReceipts: ca(0),
    unmatchedReceipts: { ...ca(1, "2500.00", "2500000000"), oldestDays: 2 },
    explainedReceipts: ca(0),
    referredReceipts: ca(0),
    excludedDebits: ca(0),
    postedFunding: ca(1, "2500.00", "2500000000"),
    unreconciledFunding: ca(1, "2500.00", "2500000000"),
    unresolvedExceptions: { count: 0, oldestDays: null },
    cashClearingLedgerBalance: money("2500.00", "2500000000"),
    coverageFrom: "2026-12-01",
    coverageTo: "2026-12-01",
  };
  const eur = { ...usd, currency: "EUR", cashClearingLedgerBalance: money("10.00", "10000000") };
  return { asOf: "2026-12-03T10:00:00.000Z", currencies: [usd, eur] } as unknown as BankReconSummary;
}
function acct(o: Partial<BankReceivingAccount> = {}): BankReceivingAccount {
  return {
    id: "01960000-0000-7000-8000-00000000ac01",
    status: "ACTIVE",
    currency: "USD",
    label: "Operating USD",
    accountHint: "5555",
    ledgerAccountId: "01960000-0000-7000-8000-00000000la01",
    ledgerAccountCode: "cash_clearing:USD",
    valueDateWindowDays: 3,
    detailsHash: "a".repeat(64),
    proposedByUserId: OTHER,
    decidedByUserId: null,
    decisionReasonCode: null,
    decidedAt: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    importCount: 0,
    coverageFrom: null,
    coverageTo: null,
    latestImportAt: null,
    latestBankReportedClosingBalance: null,
    ...o,
  } as BankReceivingAccount;
}
const tx: BankTransaction = {
  id: "01960000-0000-7000-8000-00000000bt01",
  importId: "01960000-0000-7000-8000-00000000im01",
  receivingAccountId: acct().id,
  accountHint: "5555",
  currency: "USD",
  rowNumber: 2,
  direction: "CREDIT",
  amount: money("2500.00", "2500000000"),
  bankTransactionRef: "BTX-1",
  bankReference: "WIRE-123456",
  bankReferenceNormalized: "WIRE123456",
  bookingDate: "2026-12-01",
  valueDate: "2026-12-01",
  description: "Customer transfer",
  identityKey: "k",
  state: "UNMATCHED",
  liveMatchId: null,
  liveMatchStatus: null,
  unresolvedExceptionCount: 0,
  createdAt: "2026-12-02T00:00:00.000Z",
} as BankTransaction;
const cand: MatchCandidate = {
  fundingRequestId: "01960000-0000-7000-8000-00000000fr01",
  tenantId: "t2",
  billingAccountId: "b1",
  currency: "USD",
  amount: money("2500.00", "2500000000"),
  bankReference: "WIRE-123456",
  valueDate: "2026-12-01",
  valueDateDifferenceDays: 0,
  ledgerTransactionId: "l1",
  postingVerified: true,
  candidateClass: "EXACT",
  matchable: true,
  requiresReview: false,
} as MatchCandidate;
function match(o: Partial<ReconMatch> = {}): ReconMatch {
  return {
    id: "01960000-0000-7000-8000-00000000ma01",
    status: "PROPOSED",
    bankTransactionId: tx.id,
    fundingRequestId: cand.fundingRequestId,
    ledgerTransactionId: "l1",
    tenantId: "t2",
    receivingAccountId: acct().id,
    accountHint: "5555",
    currency: "USD",
    amount: money("2500.00", "2500000000"),
    candidateClass: "EXACT",
    requiresReview: false,
    detailsHash: "b".repeat(64),
    bankReference: "WIRE-123456",
    fundingBankReference: "WIRE-123456",
    bankValueDate: "2026-12-01",
    fundingValueDate: "2026-12-01",
    proposedByUserId: OTHER,
    proposeReasonCode: "EXACT_MATCH",
    createdAt: "2026-12-02T00:00:00.000Z",
    decidedByUserId: null,
    decisionReasonCode: null,
    decidedAt: null,
    reopenProposedByUserId: null,
    reopenReasonCode: null,
    reopenProposedAt: null,
    reopenDecidedByUserId: null,
    reopenDecisionReasonCode: null,
    reopenDecidedAt: null,
    reopenDetailsHash: null,
    ...o,
  } as ReconMatch;
}
const GRANT = { grantId: "01960000-0000-7000-8000-00000000gr01", attestation: "att" } as unknown as Awaited<ReturnType<typeof A.issueStepUp>>;

function renderView(l: SessionLoader = loader()) {
  return render(
    <SessionProvider loader={l}>
      <ReconciliationView />
    </SessionProvider>,
  );
}
async function confirmStepUp(code = "123456") {
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText("Authenticator code"), { target: { value: code } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Confirm" }));
  return dialog;
}

beforeEach(() => {
  vi.mocked(A.getSummary).mockResolvedValue(summary());
  vi.mocked(A.listAccounts).mockResolvedValue({ items: [acct()] } as never);
  vi.mocked(A.listImports).mockResolvedValue({ items: [], nextCursor: null } as never);
  vi.mocked(A.listTransactions).mockResolvedValue({ items: [tx], nextCursor: null } as never);
  vi.mocked(A.listCandidates).mockResolvedValue({ items: [cand] });
  vi.mocked(A.listMatches).mockResolvedValue({ items: [], nextCursor: null } as never);
  vi.mocked(A.listExceptions).mockResolvedValue({ items: [], nextCursor: null } as never);
  vi.mocked(A.issueStepUp).mockResolvedValue(GRANT);
});
afterEach(() => vi.clearAllMocks());

describe("ReconciliationView (13-3E)", () => {
  it("is platform-only: a customer session sees no reconciliation data and makes no call", async () => {
    renderView(loader(ALL, "CUSTOMER"));
    expect(await screen.findByText(/platform finance team only/)).toBeInTheDocument();
    expect(A.getSummary).not.toHaveBeenCalled();
  });

  it("overview: per-currency figures, never summed across currencies; cash_clearing shown separately", async () => {
    renderView();
    const usd = await screen.findByRole("article", { name: "USD reconciliation" });
    const eur = screen.getByRole("article", { name: "EUR reconciliation" });
    expect(within(usd).getByText("cash_clearing (ledger)")).toBeInTheDocument();
    expect(within(eur).getByText("10.00 EUR")).toBeInTheDocument();
    expect(screen.queryByText(/2,510\.00/)).toBeNull();
    expect(screen.getByText(/never added across currencies/)).toBeInTheDocument();
  });

  it("tabs follow the WAI-ARIA pattern (roving tabindex, arrow keys, Home/End)", async () => {
    renderView();
    const overview = await screen.findByRole("tab", { name: "Overview" });
    expect(overview).toHaveAttribute("aria-selected", "true");
    expect(overview).toHaveAttribute("tabIndex", "0");
    fireEvent.keyDown(overview, { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: "Import" })).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(screen.getByRole("tab", { name: "Import" }), { key: "End" });
    expect(screen.getByRole("tab", { name: "History" })).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(screen.getByRole("tab", { name: "History" }), { key: "Home" });
    expect(screen.getByRole("tab", { name: "Overview" })).toHaveFocus();
  });

  it("a read-only viewer sees no write controls", async () => {
    vi.mocked(A.listAccounts).mockResolvedValue({ items: [acct({ status: "PENDING" })] } as never);
    renderView(loader(["billing.recon.read"]));
    await screen.findByText("Operating USD");
    expect(screen.queryByRole("button", { name: /register account|approve|reject/i })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Import" }));
    expect(screen.queryByText("Import a bank statement")).toBeNull();
  });

  it("the proposer of a pending account is told to wait for another approver (no self-approval control)", async () => {
    vi.mocked(A.listAccounts).mockResolvedValue({ items: [acct({ status: "PENDING", proposedByUserId: ME })] } as never);
    renderView();
    expect(await screen.findByText("Awaiting another approver")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Approve Operating USD/ })).toBeNull();
  });

  it("account approval binds the step-up grant to the reviewed details hash", async () => {
    vi.mocked(A.listAccounts).mockResolvedValue({ items: [acct({ status: "PENDING" })] } as never);
    vi.mocked(A.decideAccount).mockResolvedValue({} as never);
    renderView();
    fireEvent.click(await screen.findByRole("button", { name: "Approve Operating USD" }));
    await confirmStepUp();
    await waitFor(() => expect(A.decideAccount).toHaveBeenCalled());
    const d = { decision: "APPROVE", reasonCode: "ACCOUNT_VERIFIED", expectedDetailsHash: "a".repeat(64) };
    expect(A.issueStepUp).toHaveBeenCalledWith("bank_recon.account.decide", { receivingAccountId: acct().id, ...d }, "123456");
    expect(A.decideAccount).toHaveBeenCalledWith(acct().id, d, { stepUpGrantId: GRANT.grantId, stepUpAttestation: "att" });
  });

  it("registration sends the normalized identifier and the window as a digest string", async () => {
    vi.mocked(A.proposeAccount).mockResolvedValue({} as never);
    renderView();
    fireEvent.click(await screen.findByRole("button", { name: "Register account" }));
    fireEvent.change(screen.getByLabelText("Label"), { target: { value: "Ops EUR" } });
    fireEvent.change(screen.getByLabelText("Account identifier (IBAN or account number)"), { target: { value: "gb33 bukb-2020 1555 5555 55" } });
    fireEvent.click(screen.getByRole("button", { name: "Propose registration" }));
    const dialog = await confirmStepUp();
    expect(within(dialog).getByText("•••• 5555")).toBeInTheDocument();
    await waitFor(() => expect(A.proposeAccount).toHaveBeenCalled());
    expect(A.issueStepUp).toHaveBeenCalledWith(
      "bank_recon.account.propose",
      { currency: "USD", label: "Ops EUR", accountIdentifier: "GB33BUKB20201555555555", valueDateWindowDays: "3" },
      "123456",
    );
  });

  it("matching: candidates for an unmatched credit; propose binds {bankTransactionId, fundingRequestId, reasonCode}", async () => {
    vi.mocked(A.proposeMatch).mockResolvedValue({} as never);
    renderView();
    fireEvent.click(await screen.findByRole("tab", { name: "Matching" }));
    fireEvent.click(await screen.findByRole("button", { name: "Find candidates for WIRE-123456" }));
    fireEvent.click(await screen.findByRole("button", { name: "Propose match with WIRE-123456" }));
    await confirmStepUp();
    const op = { bankTransactionId: tx.id, fundingRequestId: cand.fundingRequestId, reasonCode: "EXACT_MATCH" };
    await waitFor(() => expect(A.proposeMatch).toHaveBeenCalledWith(op, { stepUpGrantId: GRANT.grantId, stepUpAttestation: "att" }));
    expect(A.issueStepUp).toHaveBeenCalledWith("bank_recon.match.propose", op, "123456");
  });

  it("a non-matchable candidate offers no propose control", async () => {
    vi.mocked(A.listCandidates).mockResolvedValue({ items: [{ ...cand, candidateClass: "AMOUNT_MISMATCH", matchable: false }] });
    renderView();
    fireEvent.click(await screen.findByRole("tab", { name: "Matching" }));
    fireEvent.click(await screen.findByRole("button", { name: "Find candidates for WIRE-123456" }));
    expect(await screen.findByText("Not matchable")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Propose match/ })).toBeNull();
  });

  it("confirming another person's match; a refusal from the server is shown in the dialog", async () => {
    vi.mocked(A.listMatches).mockResolvedValue({ items: [match()], nextCursor: null } as never);
    vi.mocked(A.decideMatch).mockRejectedValue(new ApiError({ type: "about:blank", title: "Conflict", status: 409, detail: "The match changed since it was reviewed" }));
    renderView();
    fireEvent.click(await screen.findByRole("tab", { name: "Matching" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm match WIRE-123456" }));
    const dialog = await confirmStepUp();
    expect(await within(dialog).findByText("The match changed since it was reviewed")).toBeInTheDocument();
    expect(A.issueStepUp).toHaveBeenCalledWith(
      "bank_recon.match.decide",
      { matchId: match().id, decision: "CONFIRM", reasonCode: "BANK_RECEIPT_VERIFIED", expectedDetailsHash: "b".repeat(64) },
      "123456",
    );
  });

  it("the proposer of a match cannot confirm it", async () => {
    vi.mocked(A.listMatches).mockResolvedValue({ items: [match({ proposedByUserId: ME })], nextCursor: null } as never);
    renderView();
    fireEvent.click(await screen.findByRole("tab", { name: "Matching" }));
    expect(await screen.findByText("Awaiting another approver")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Confirm match/ })).toBeNull();
  });

  it("import: preview first (nothing stored), then import; base64 of the exact bytes", async () => {
    vi.mocked(A.previewImport).mockResolvedValue({ importId: null, preview: true, contentSha256: "c".repeat(64), rowCount: 1, newCount: 1, duplicateCount: 0, conflictCount: 0, debitCount: 0, exceptionCount: 0, coverageFrom: "2026-12-01", coverageTo: "2026-12-01" });
    vi.mocked(A.importStatement).mockResolvedValue({ importId: "i", preview: false, contentSha256: "c".repeat(64), rowCount: 1, newCount: 1, duplicateCount: 0, conflictCount: 0, debitCount: 0, exceptionCount: 0, coverageFrom: "2026-12-01", coverageTo: "2026-12-01" });
    renderView();
    fireEvent.click(await screen.findByRole("tab", { name: "Import" }));
    const input = await screen.findByLabelText("Statement file (CSV)");
    const file = new File(["a,b\n"], "stmt dec.csv", { type: "text/csv" });
    Object.defineProperty(file, "arrayBuffer", { value: async () => new TextEncoder().encode("a,b\n").buffer });
    fireEvent.change(input, { target: { files: [file] } });
    const importBtn = screen.getByRole("button", { name: "Import statement" });
    expect(importBtn).toBeDisabled();
    await waitFor(() => expect(screen.getByRole("button", { name: "Preview" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByText("Preview — nothing has been stored.")).toBeInTheDocument();
    expect(A.previewImport).toHaveBeenCalledWith({ receivingAccountId: acct().id, fileName: "stmt dec.csv", contentBase64: "YSxiCg==" });
    fireEvent.click(screen.getByRole("button", { name: "Import statement" }));
    expect(await screen.findByText(/Imported 1 new transaction/)).toBeInTheDocument();
  });

  it("a forbidden read names the governed permission", async () => {
    vi.mocked(A.getSummary).mockRejectedValue(new ApiError({ type: "about:blank", title: "Forbidden", status: 403 }));
    renderView();
    expect(await screen.findByText(/billing\.recon\.read/)).toBeInTheDocument();
  });
});

describe("reconciliation helpers", () => {
  it("bytesToBase64 is exact; safeFileName strips unsafe characters", () => {
    expect(A.bytesToBase64(new Uint8Array([0, 255, 10]))).toBe("AP8K");
    expect(A.safeFileName("../evil<>.csv")).toBe("evil__.csv");
    expect(A.safeFileName("***")).toBe("statement.csv");
    expect(A.normalizeAccountIdentifier("de89 3704-0044")).toBe("DE8937040044");
  });
});

describe("ReconciliationView accessibility (automated structural checks; axe NOT used)", () => {
  it("every tab passes the structural a11y checks", async () => {
    vi.mocked(A.listHistory).mockResolvedValue({ items: [], nextCursor: null } as never);
    renderView();
    await screen.findByRole("article", { name: "USD reconciliation" });
    expectAccessible();
    for (const name of ["Import", "Matching", "Exceptions", "History"]) {
      fireEvent.click(screen.getByRole("tab", { name }));
      await waitFor(() => expect(screen.getByRole("tab", { name })).toHaveAttribute("aria-selected", "true"));
      await waitFor(() => expect(screen.queryByText(/^Loading/)).toBeNull());
      expectAccessible();
    }
  });

  it("the step-up dialog passes the structural a11y checks", async () => {
    vi.mocked(A.listAccounts).mockResolvedValue({ items: [acct({ status: "PENDING" })] } as never);
    renderView();
    fireEvent.click(await screen.findByRole("button", { name: /^Approve/ }));
    await screen.findByRole("dialog");
    expectAccessible();
  });
});
