import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  type HttpException,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { BillingAccountStatus } from "@prisma/client";
import { z } from "zod";
import { WILDCARD_EXCLUDED_KEYS } from "@/authz/permission-catalog";
import { STEP_UP_PURPOSE_PATTERN } from "@/auth/step-up.service";

/**
 * Financial operation catalog for trusted ledger-context minting
 * (Phase 13-2B S7; ADR-0022 BA-09 / BA-11, Amendment 8 S7-R2).
 *
 * A descriptor states, per operation, everything FinancialAuthorizationService
 * must verify before it mints a TrustedLedgerContext. The descriptor cannot
 * lower the floor: every operation needs an explicit wildcard-excluded financial
 * permission, MFA, a fresh single-use step-up grant whose purpose IS the
 * operation name, an Idempotency-Key, a same-transaction ALLOWED audit event and
 * an account status other than CLOSED.
 *
 * The production catalog is deliberately EMPTY: no BA-11 posting-matrix entry is
 * approved, so no operation may mint a context and every request is refused as
 * UNKNOWN_OPERATION. Adding an entry (13-3 onward) needs its approved matrix
 * entry, its permission in the S1 catalog (wildcard-excluded) and its typed
 * FINANCIAL_AUDIT_OPERATIONS spec — the audit writer refuses unknown operations,
 * so a descriptor without one fails closed.
 */
export type FinancialActorScope = "TENANT" | "PLATFORM";

export interface FinancialOperationDescriptor {
  /** Server-defined operation name; also the required step-up purpose and audit operation. */
  readonly operation: string;
  /** Explicit, wildcard-excluded financial permission (BA-08). */
  readonly permission: string;
  /** Which actors may request it: the account's own tenant, the platform, or both. */
  readonly actorScopes: readonly FinancialActorScope[];
  /** Account statuses under which the context may be minted (never CLOSED — BA-06). */
  readonly allowedStatuses: readonly BillingAccountStatus[];
  /** Fixed floor, stated so every descriptor reads as complete. */
  readonly requiresMfa: true;
  readonly requiresStepUp: true;
  readonly idempotency: "required";
  readonly audit: "same_transaction";
}

export const FINANCIAL_OPERATIONS: ReadonlyMap<string, FinancialOperationDescriptor> = new Map();

/** DI token used ONLY by tests to inject a test catalog (validated like production). */
export const FINANCIAL_OPERATION_CATALOG = Symbol("FINANCIAL_OPERATION_CATALOG");

/**
 * The minting decision is audited as its own financial audit operation
 * (S7-R6): one ALLOWED event in the caller's transaction per minted context, one
 * DENIED event (own transaction) per refusal. The requested operation name is a
 * detail, so a refused UNKNOWN operation is still recorded.
 */
export const LEDGER_CONTEXT_MINT_OPERATION = "ledger_context.mint";
export const LEDGER_CONTEXT_MINTED_REASON = "LEDGER_CONTEXT_MINTED";

const STATUSES: ReadonlySet<string> = new Set(["ACTIVE", "SUSPENDED", "CLOSING"]);
const SCOPES: ReadonlySet<string> = new Set(["TENANT", "PLATFORM"]);
const FINANCIAL_KEY = /^billing\.[a-z_]+\.[a-z_]+$/;

export class FinancialOperationCatalogError extends Error {
  constructor(operation: string, detail: string) {
    super(`financial operation descriptor "${operation}" rejected: ${detail}`);
    this.name = "FinancialOperationCatalogError";
  }
}

/** Validates one descriptor against the fixed floor; throws on any weakening. */
export function validateFinancialOperationDescriptor(
  d: FinancialOperationDescriptor,
  excluded: ReadonlySet<string> = WILDCARD_EXCLUDED_KEYS,
): void {
  const op = typeof d?.operation === "string" ? d.operation : "<invalid>";
  const fail = (detail: string) => {
    throw new FinancialOperationCatalogError(op, detail);
  };
  if (!STEP_UP_PURPOSE_PATTERN.test(op)) fail("operation name format");
  if (typeof d.permission !== "string" || !FINANCIAL_KEY.test(d.permission) || !excluded.has(d.permission)) {
    fail("permission must be an explicit, wildcard-excluded financial key");
  }
  if (!Array.isArray(d.actorScopes) || d.actorScopes.length === 0 || d.actorScopes.some((s) => !SCOPES.has(s))) {
    fail("actorScopes must be a non-empty subset of TENANT / PLATFORM");
  }
  if (!Array.isArray(d.allowedStatuses) || d.allowedStatuses.length === 0 || d.allowedStatuses.some((s) => !STATUSES.has(s))) {
    fail("allowedStatuses must be a non-empty subset of ACTIVE / SUSPENDED / CLOSING");
  }
  if (d.requiresMfa !== true || d.requiresStepUp !== true || d.idempotency !== "required" || d.audit !== "same_transaction") {
    fail("MFA, step-up, idempotency and same-transaction audit are mandatory");
  }
}

/** Validates and freezes a catalog; the map key must equal the descriptor's operation. */
export function freezeFinancialOperationCatalog(
  input: ReadonlyMap<string, FinancialOperationDescriptor>,
  excluded: ReadonlySet<string> = WILDCARD_EXCLUDED_KEYS,
): ReadonlyMap<string, FinancialOperationDescriptor> {
  const out = new Map<string, FinancialOperationDescriptor>();
  for (const [key, d] of input) {
    validateFinancialOperationDescriptor(d, excluded);
    if (key !== d.operation) throw new FinancialOperationCatalogError(key, "catalog key differs from the operation name");
    out.set(
      key,
      Object.freeze({
        ...d,
        actorScopes: Object.freeze([...d.actorScopes]),
        allowedStatuses: Object.freeze([...d.allowedStatuses]),
      }),
    );
  }
  return out;
}

// ------------------------------ refusals -----------------------------------
export type LedgerContextRefusal =
  | "UNKNOWN_OPERATION"
  | "TRANSACTION_REQUIRED"
  | "INVALID_REQUEST"
  | "SCOPE_DENIED"
  | "PERMISSION_DENIED"
  | "STEP_UP_REQUIRED"
  | "ACCOUNT_NOT_FOUND"
  | "ACCOUNT_STATUS_NOT_ALLOWED"
  | "LEDGER_ACCOUNT_MISSING"
  | "ACCOUNT_BUSY";

export const LEDGER_CONTEXT_REFUSALS: readonly LedgerContextRefusal[] = [
  "UNKNOWN_OPERATION",
  "TRANSACTION_REQUIRED",
  "INVALID_REQUEST",
  "SCOPE_DENIED",
  "PERMISSION_DENIED",
  "STEP_UP_REQUIRED",
  "ACCOUNT_NOT_FOUND",
  "ACCOUNT_STATUS_NOT_ALLOWED",
  "LEDGER_ACCOUNT_MISSING",
  "ACCOUNT_BUSY",
];

/** SQLSTATEs of billing.ledger_context_authorize (migration 20261130150000). */
export const LEDGER_CONTEXT_SQLSTATE: Readonly<Record<string, LedgerContextRefusal>> = {
  LC001: "PERMISSION_DENIED",
  LC002: "STEP_UP_REQUIRED",
  LC003: "INVALID_REQUEST",
  LC004: "ACCOUNT_NOT_FOUND",
  LC005: "ACCOUNT_STATUS_NOT_ALLOWED",
  LC006: "LEDGER_ACCOUNT_MISSING",
  // 13-3A (ADR-0023 TB-R7): the operation is not in the database catalogue.
  LC007: "UNKNOWN_OPERATION",
  // Lock wait / deadlock / serialization: the OUTERMOST operation service retries (BA-07, S6-D1).
  "55P03": "ACCOUNT_BUSY",
  "40P01": "ACCOUNT_BUSY",
  "40001": "ACCOUNT_BUSY",
};

/** HTTP mapping for the future operation services that call the minting service. */
export function ledgerContextHttpError(reason: LedgerContextRefusal): HttpException {
  switch (reason) {
    case "UNKNOWN_OPERATION":
    case "INVALID_REQUEST":
      return new BadRequestException("Invalid financial operation request");
    case "SCOPE_DENIED":
    case "PERMISSION_DENIED":
      return new ForbiddenException("Not authorized for this financial operation");
    case "STEP_UP_REQUIRED":
      return new ForbiddenException("A valid step-up grant for this financial operation is required");
    case "ACCOUNT_NOT_FOUND":
      return new NotFoundException("Billing account not found");
    case "ACCOUNT_STATUS_NOT_ALLOWED":
    case "LEDGER_ACCOUNT_MISSING":
      return new ConflictException("The billing account cannot accept this financial operation");
    case "ACCOUNT_BUSY":
      return new ServiceUnavailableException("The billing account is busy; retry with the same Idempotency-Key");
    case "TRANSACTION_REQUIRED":
    default:
      return new ServiceUnavailableException("The financial operation could not be authorized");
  }
}

export class LedgerContextRefusedError extends Error {
  constructor(readonly reason: LedgerContextRefusal) {
    super(`ledger context refused: ${reason}`);
    this.name = "LedgerContextRefusedError";
  }
}

// --------------------------- audit schemas (O6) -----------------------------
const OperationNameSchema = z.string().regex(STEP_UP_PURPOSE_PATTERN);
export const LedgerContextAuditDetailsSchema = z
  .object({
    operation: OperationNameSchema,
    currency: z.string().regex(/^[A-Z]{3}$/),
    accountStatus: z.enum(["ACTIVE", "SUSPENDED", "CLOSING"]),
    ledgerAccountCount: z.number().int().min(1).max(100),
    // 13-3A (TB-R8): the same-transaction LedgerPostingAuthorization it created.
    authorizationId: z.string().uuid(),
  })
  .strict();
export const LedgerContextDeniedDetailsSchema = z
  .object({ operation: OperationNameSchema.optional(), billingAccountId: z.string().uuid().optional() })
  .strict();
