import { api } from "@/lib/api/client";
import type {
  BankReceivingAccountList,
  BankReconDecision,
  BankReconSummary,
  BankStatementImportPage,
  BankStatementImportResult,
  BankTransactionPage,
  MatchCandidate,
  ReconExceptionPage,
  ReconFundingPage,
  ReconHistoryPage,
  ReconMatchDecision,
  ReconMatchPage,
  ReconMatchProposed,
  StepUpGrant,
  StepUpPurpose,
} from "@/lib/contracts";

/**
 * Bank reconciliation API calls (Phase 13-3E; ADR-0028). Platform only.
 *
 * - Reads need `billing.recon.read`; the API and the database re-check every call.
 * - Proposals and decisions need a single-use TOTP step-up grant bound to the exact
 *   request details (`operation`); `withStepUp` issues it and passes it to the call.
 * - Amounts are exact strings; this module never converts money to numbers.
 * - Reconciliation never posts to the ledger.
 */
const BASE = "/v1/platform/bank-reconciliation";

function query(params: Record<string, string | number | undefined>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") qs.set(k, String(v));
  const s = qs.toString();
  return s ? `?${s}` : "";
}

export interface StepUp {
  stepUpGrantId: string;
  stepUpAttestation: string;
}

/** Issue a step-up grant for exactly these operation details (TOTP code; recovery codes are refused). */
export function issueStepUp(purpose: StepUpPurpose, operation: Record<string, string>, code: string): Promise<StepUpGrant> {
  return api.post<StepUpGrant>("/v1/auth/step-up", { purpose, operation, code });
}

// ---- reads -------------------------------------------------------------------------
export const getSummary = (signal?: AbortSignal) => api.get<BankReconSummary>(`${BASE}/summary`, { signal });
export const listAccounts = (signal?: AbortSignal) => api.get<BankReceivingAccountList>(`${BASE}/receiving-accounts`, { signal });
export const listImports = (p: { receivingAccountId?: string; cursor?: string } = {}, signal?: AbortSignal) =>
  api.get<BankStatementImportPage>(`${BASE}/imports${query(p)}`, { signal });
export const listTransactions = (
  p: { receivingAccountId?: string; currency?: string; importId?: string; state?: string; cursor?: string } = {},
  signal?: AbortSignal,
) => api.get<BankTransactionPage>(`${BASE}/transactions${query(p)}`, { signal });
export const listCandidates = (bankTransactionId: string, signal?: AbortSignal) =>
  api.get<{ items: MatchCandidate[] }>(`${BASE}/transactions/${bankTransactionId}/candidates`, { signal });
export const listFundings = (p: { currency?: string; state?: string; cursor?: string } = {}, signal?: AbortSignal) =>
  api.get<ReconFundingPage>(`${BASE}/fundings${query(p)}`, { signal });
export const listMatches = (p: { status?: string; cursor?: string } = {}, signal?: AbortSignal) =>
  api.get<ReconMatchPage>(`${BASE}/matches${query(p)}`, { signal });
export const listExceptions = (p: { status?: string; kind?: string; cursor?: string } = {}, signal?: AbortSignal) =>
  api.get<ReconExceptionPage>(`${BASE}/exceptions${query(p)}`, { signal });
export const listHistory = (p: { entityId: string; cursor?: string }, signal?: AbortSignal) =>
  api.get<ReconHistoryPage>(`${BASE}/history${query(p)}`, { signal });

// ---- writes ------------------------------------------------------------------------
export interface ProposeAccountInput {
  currency: string;
  label: string;
  accountIdentifier: string;
  valueDateWindowDays: number;
}
/** Mirrors the server normalization: spaces and hyphens removed, upper case. */
export const normalizeAccountIdentifier = (s: string) => s.replace(/[\s-]/g, "").toUpperCase();

export const accountProposeOperation = (i: ProposeAccountInput) => ({
  currency: i.currency,
  label: i.label.trim(),
  accountIdentifier: normalizeAccountIdentifier(i.accountIdentifier),
  valueDateWindowDays: String(i.valueDateWindowDays),
});
export const proposeAccount = (i: ProposeAccountInput, s: StepUp) =>
  api.post<{ id: string; status: string; detailsHash: string; accountHint: string }>(`${BASE}/receiving-accounts`, {
    ...accountProposeOperation(i),
    valueDateWindowDays: i.valueDateWindowDays,
    ...s,
  });

export interface Decision {
  decision: string;
  reasonCode: string;
  expectedDetailsHash: string;
}
export const decideAccount = (id: string, d: Decision, s: StepUp) => api.post<BankReconDecision>(`${BASE}/receiving-accounts/${id}/decision`, { ...d, ...s });

export interface ImportInput {
  receivingAccountId: string;
  fileName: string;
  contentBase64: string;
  bankOpeningBalance?: string;
  bankClosingBalance?: string;
}
export const previewImport = (i: ImportInput) => api.post<BankStatementImportResult>(`${BASE}/imports/preview`, i);
export const importStatement = (i: ImportInput) => api.post<BankStatementImportResult>(`${BASE}/imports`, i);

export const proposeMatch = (i: { bankTransactionId: string; fundingRequestId: string; reasonCode: "EXACT_MATCH" | "REFERENCE_VERIFIED" }, s: StepUp) =>
  api.post<ReconMatchProposed>(`${BASE}/matches`, { ...i, ...s });
export const decideMatch = (id: string, d: Decision, s: StepUp) => api.post<ReconMatchDecision>(`${BASE}/matches/${id}/decision`, { ...d, ...s });
export const proposeReopen = (id: string, reasonCode: string, s: StepUp) =>
  api.post<{ id: string; status: string; detailsHash: string }>(`${BASE}/matches/${id}/reopen`, { reasonCode, ...s });
export const decideReopen = (id: string, d: Decision, s: StepUp) => api.post<BankReconDecision>(`${BASE}/matches/${id}/reopen-decision`, { ...d, ...s });

export const openException = (i: { kind: string; bankTransactionId?: string; fundingRequestId?: string; reasonCode: string }) =>
  api.post<{ id: string; status: string }>(`${BASE}/exceptions`, i);
export const proposeResolution = (id: string, resolutionCode: string, s: StepUp) =>
  api.post<{ id: string; status: string; detailsHash: string }>(`${BASE}/exceptions/${id}/resolution`, { resolutionCode, ...s });
export const decideResolution = (id: string, d: Decision, s: StepUp) => api.post<BankReconDecision>(`${BASE}/exceptions/${id}/decision`, { ...d, ...s });

// ---- helpers (pure) ----------------------------------------------------------------------
export const STATEMENT_MAX_BYTES = 1024 * 1024;

/** Exact file bytes → standard base64 (the server hashes the decoded bytes). */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary);
}

/** A file name the API accepts (letters, digits, . _ space -; ≤ 128), derived from the chosen file. */
export function safeFileName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._ -]/g, "_").replace(/^[^A-Za-z0-9]+/, "").slice(0, 128);
  return cleaned || "statement.csv";
}

export const RECON_REASON_CODES = {
  accountApprove: ["ACCOUNT_VERIFIED"],
  accountReject: ["ACCOUNT_NOT_VERIFIED", "WRONG_CURRENCY", "DUPLICATE_REGISTRATION"],
  matchConfirm: ["BANK_RECEIPT_VERIFIED"],
  matchReject: ["NOT_THE_SAME_PAYMENT", "INSUFFICIENT_EVIDENCE"],
  reopenPropose: ["MATCHED_IN_ERROR", "BANK_CORRECTION"],
  reopenApprove: ["REOPEN_VERIFIED"],
  reopenReject: ["MATCH_CORRECT"],
  exceptionOpen: ["SPLIT_PAYMENT", "COMBINED_PAYMENT", "PARTIAL_PAYMENT", "INVESTIGATION_REQUIRED"],
  resolutionApprove: ["RESOLUTION_VERIFIED"],
  resolutionReject: ["RESOLUTION_NOT_SUPPORTED"],
} as const;

export const BANK_STATE_LABEL: Record<string, string> = {
  UNMATCHED: "Unmatched",
  MATCH_PROPOSED: "Match proposed",
  RECONCILED: "Reconciled",
  EXPLAINED: "Explained",
  REFERRED: "Referred",
  EXCEPTION: "Exception",
  EXCLUDED_DEBIT: "Debit (excluded)",
};
