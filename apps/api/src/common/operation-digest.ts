import { createHash } from "node:crypto";
import { Currency } from "@prisma/client";
import { z } from "zod";
import { IDEMPOTENCY_KEY_PATTERN, LabelSchema } from "@/billing/billing-account-provisioning.contract";
import { LIFECYCLE_REASON_CODES } from "@/billing/billing-account-lifecycle.contract";
import {
  DETAILS_HASH_PATTERN,
  GOVERNANCE_IDEMPOTENCY_KEY_PATTERN,
  GOVERNANCE_REASON_CODE_PATTERN,
  GOVERNED_PERMISSION_KEY_PATTERN,
  JustificationSchema,
} from "@/billing/financial-permission-governance.contract";
import {
  AmountMinorSchema,
  BankReferenceSchema,
  FUNDING_IDEMPOTENCY_KEY_PATTERN,
  ValueDateSchema,
} from "@/billing/prepaid-funding.contract";
import { RECON_OPERATION_DETAILS_SCHEMAS } from "@/billing/bank-reconciliation.contract";

/**
 * Operation digest (ADR-0025 I4): binds step-up evidence to the immutable
 * details of ONE protected request.
 *
 *   od = SHA-256 hex( canonicalJson({ purpose, details }) )
 *
 * canonicalJson: object keys sorted (code-unit order) at every depth, no
 * whitespace, strings hashed byte-exact (NO Unicode normalization: the
 * digest must cover exactly the code points that execute — security review F4), numbers/booleans/null as JSON.
 * `details` is validated by the purpose's STRICT schema first (the same
 * normalization as the public request DTOs: trimmed label / justification,
 * lower-cased UUIDs), so the client's step-up `operation`, the general API and
 * the financial service all derive the same digest from the same request.
 * The authentication service computes it at issuance; the financial service
 * RECOMPUTES it from the request it is about to execute (never trusts a digest
 * it is handed).
 */
const Uuid = z
  .string()
  .uuid()
  .transform((v) => v.toLowerCase());
const ReasonCode = z.string().regex(GOVERNANCE_REASON_CODE_PATTERN);

export const OPERATION_DETAILS_SCHEMAS = {
  "billing_account.provision": z
    .object({
      targetTenantId: Uuid,
      currency: z.nativeEnum(Currency),
      label: LabelSchema,
      isDefault: z.boolean(),
      idempotencyKey: z.string().regex(IDEMPOTENCY_KEY_PATTERN),
    })
    .strict(),
  "billing_account.transition": z
    .object({
      billingAccountId: Uuid,
      toStatus: z.enum(["ACTIVE", "SUSPENDED", "CLOSING", "CLOSED"]),
      reasonCode: z.enum(LIFECYCLE_REASON_CODES),
      idempotencyKey: z.string().regex(IDEMPOTENCY_KEY_PATTERN),
    })
    .strict(),
  "financial_permission.request": z
    .object({
      subjectMembershipId: Uuid,
      permissionKey: z.string().max(128).regex(GOVERNED_PERMISSION_KEY_PATTERN),
      reasonCode: ReasonCode,
      justification: JustificationSchema,
      idempotencyKey: z.string().regex(GOVERNANCE_IDEMPOTENCY_KEY_PATTERN),
    })
    .strict(),
  "financial_permission.approve": z
    .object({ requestId: Uuid, expectedDetailsHash: z.string().regex(DETAILS_HASH_PATTERN) })
    .strict(),
  "financial_permission.reject": z.object({ requestId: Uuid, reasonCode: ReasonCode }).strict(),
  "financial_permission.cancel": z.object({ requestId: Uuid }).strict(),
  "financial_permission.revoke": z.object({ assignmentId: Uuid, reasonCode: ReasonCode }).strict(),
  // Phase 13-3C (ADR-0026). Money is a decimal STRING of minor units (canonicalJson never
  // hashes numbers, and the database digest uses the same text form). The database
  // recomputes these digests from its own arguments (RR-2, billing.step_up_digest_matches).
  "prepaid.funding.request": z
    .object({
      billingAccountId: Uuid,
      currency: z.nativeEnum(Currency),
      amountMinor: AmountMinorSchema,
      bankReference: BankReferenceSchema,
      valueDate: ValueDateSchema,
      idempotencyKey: z.string().regex(FUNDING_IDEMPOTENCY_KEY_PATTERN),
    })
    .strict(),
  "prepaid.funding.approve": z
    .object({ requestId: Uuid, expectedDetailsHash: z.string().regex(DETAILS_HASH_PATTERN) })
    .strict(),
  "prepaid.funding.reject": z.object({ requestId: Uuid, reasonCode: ReasonCode }).strict(),
  "prepaid.funding.cancel": z.object({ requestId: Uuid }).strict(),
  // Phase 13-3E (ADR-0028 R10): TOTP step-up only (no out-of-band confirmation: no money
  // moves). The database recomputes these digests from its own arguments.
  ...RECON_OPERATION_DETAILS_SCHEMAS,
} as const;

export type OperationPurpose = keyof typeof OPERATION_DETAILS_SCHEMAS;
export type OperationDetails<P extends OperationPurpose> = z.input<(typeof OPERATION_DETAILS_SCHEMAS)[P]>;

export function isOperationPurpose(p: unknown): p is OperationPurpose {
  return typeof p === "string" && Object.prototype.hasOwnProperty.call(OPERATION_DETAILS_SCHEMAS, p);
}

export class OperationDetailsError extends Error {
  constructor() {
    super("operation details do not match the purpose");
    this.name = "OperationDetailsError";
  }
}

/** Canonical JSON (see module doc). Throws on values JSON cannot represent exactly. */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new OperationDetailsError();
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new OperationDetailsError();
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  throw new OperationDetailsError();
}

/** Validate `details` for `purpose` and return the normalized details. */
export function normalizeOperationDetails(purpose: string, details: unknown): Record<string, unknown> {
  if (!isOperationPurpose(purpose)) throw new OperationDetailsError();
  const parsed = OPERATION_DETAILS_SCHEMAS[purpose].safeParse(details);
  if (!parsed.success) throw new OperationDetailsError();
  return parsed.data as Record<string, unknown>;
}

/** od = SHA-256 hex of canonicalJson({ purpose, details }) after strict validation. */
export function operationDigest(purpose: string, details: unknown): string {
  const normalized = normalizeOperationDetails(purpose, details);
  return createHash("sha256").update(canonicalJson({ purpose, details: normalized }), "utf8").digest("hex");
}

/** Like operationDigest, but null instead of throwing for details that do not match the purpose. */
export function tryOperationDigest(purpose: string, details: unknown): string | null {
  try {
    return operationDigest(purpose, details);
  } catch (e) {
    if (e instanceof OperationDetailsError) return null;
    throw e;
  }
}
