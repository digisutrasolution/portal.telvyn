import { createHash } from "node:crypto";
import { Currency } from "@prisma/client";
import { z } from "zod";
import { canonicalJson, OperationDetailsError } from "@/common/operation-digest";
import { DETAILS_HASH_PATTERN } from "./financial-permission-governance.contract";
import { AmountMinorSchema, FUNDING_IDEMPOTENCY_KEY_PATTERN } from "./prepaid-funding.contract";

/**
 * Funding reversal and refund — transaction-bound step-up CORE (Step 13, ADR-0029 V4 / D7;
 * ADR-0028 amendment N6). INERT: nothing in the application imports this module.
 *
 * What this registers:
 *   - the four money-moving step-up purposes of the two future operations
 *     (`prepaid.funding.reverse` reversal, `prepaid.refund.manual` refund; names provisional), each needing an
 *     out-of-band confirmation (ADR-0026 F9). The database registers the same four in
 *     billing.step_up_requires_confirmation (migration 20261216000000), so a grant for one of
 *     them can never be inserted without a same-transaction confirmation (SG005);
 *   - the CORE digest binding of each purpose: account, amount, currency and the original
 *     transaction (reversal) or the payout destination (refund), plus the idempotency key.
 *
 * What is deliberately NOT here:
 *   - the reason code and the evidence references: the closed code set is recorded (D12,
 *     2026-12-19) but the per-code evidence mapping is open (ADR-0029 Q12.2). The posting slice must extend the request schemas with them
 *     before any use; the digest then changes, which is safe because no grant for these
 *     purposes can exist before then;
 *   - registration as a public step-up purpose: these purposes are NOT in
 *     OPERATION_DETAILS_SCHEMAS / STEP_UP_PURPOSES / CONFIRMATION_REQUIRED_PURPOSES, so the
 *     authentication service refuses to start a confirmation or issue a grant for them
 *     (invalid_purpose) and the OpenAPI contract is unchanged. Moving them there is part of
 *     the posting slice (blocked on D11, D3/D9/D12 and D6/D8/D12), as is any deployed use
 *     (also blocked on TXSIG-DELIVERY-001).
 *
 * The digest is the same function as every other purpose (ADR-0025 I4): SHA-256 hex of
 * canonicalJson({ purpose, details }) after strict validation. Money is a decimal string of
 * minor units; the database recomputes it with billing.operation_digest from the same text
 * forms.
 */

// PROVISIONAL names, pending owner confirmation of the ADR-0029 V1 naming (operation keys
// `prepaid.funding.reverse` / `prepaid.refund.manual`); renaming them before any use is safe.
export const FUNDING_REVERSAL_REQUEST_PURPOSE = "prepaid.funding.reverse.request";
export const FUNDING_REVERSAL_APPROVE_PURPOSE = "prepaid.funding.reverse.approve";
export const REFUND_REQUEST_PURPOSE = "prepaid.refund.request";
export const REFUND_APPROVE_PURPOSE = "prepaid.refund.approve";

/** Mirrors the four purposes added to billing.step_up_requires_confirmation (Step 13). */
export const CORRECTION_CONFIRMATION_PURPOSES: ReadonlySet<string> = new Set([
  FUNDING_REVERSAL_REQUEST_PURPOSE,
  FUNDING_REVERSAL_APPROVE_PURPOSE,
  REFUND_REQUEST_PURPOSE,
  REFUND_APPROVE_PURPOSE,
]);

/**
 * Payout destination reference: the `v1:` SHA-256 fingerprint form already used for bank
 * account identifiers (ADR-0028 R2; ADR-0029 V5 stores destinations only as fingerprint plus
 * last-4 hint). The full identifier is never part of a digest.
 */
export const DESTINATION_FINGERPRINT_PATTERN = /^v1:[0-9a-f]{64}$/;

const Uuid = z
  .string()
  .uuid()
  .transform((v) => v.toLowerCase());
const ApproveDetails = z.object({ requestId: Uuid, expectedDetailsHash: z.string().regex(DETAILS_HASH_PATTERN) }).strict();

export const CORRECTION_CORE_DETAILS_SCHEMAS = {
  [FUNDING_REVERSAL_REQUEST_PURPOSE]: z
    .object({
      billingAccountId: Uuid,
      currency: z.nativeEnum(Currency),
      amountMinor: AmountMinorSchema,
      originalTransactionId: Uuid,
      idempotencyKey: z.string().regex(FUNDING_IDEMPOTENCY_KEY_PATTERN),
    })
    .strict(),
  [FUNDING_REVERSAL_APPROVE_PURPOSE]: ApproveDetails,
  [REFUND_REQUEST_PURPOSE]: z
    .object({
      billingAccountId: Uuid,
      currency: z.nativeEnum(Currency),
      amountMinor: AmountMinorSchema,
      destinationFingerprint: z.string().regex(DESTINATION_FINGERPRINT_PATTERN),
      idempotencyKey: z.string().regex(FUNDING_IDEMPOTENCY_KEY_PATTERN),
    })
    .strict(),
  [REFUND_APPROVE_PURPOSE]: ApproveDetails,
} as const;

export type CorrectionPurpose = keyof typeof CORRECTION_CORE_DETAILS_SCHEMAS;

export function isCorrectionPurpose(p: unknown): p is CorrectionPurpose {
  return typeof p === "string" && Object.prototype.hasOwnProperty.call(CORRECTION_CORE_DETAILS_SCHEMAS, p);
}

/** od = SHA-256 hex of canonicalJson({ purpose, details }) after strict validation of the core fields. */
export function correctionCoreDigest(purpose: string, details: unknown): string {
  if (!isCorrectionPurpose(purpose)) throw new OperationDetailsError();
  const parsed = CORRECTION_CORE_DETAILS_SCHEMAS[purpose].safeParse(details);
  if (!parsed.success) throw new OperationDetailsError();
  return createHash("sha256").update(canonicalJson({ purpose, details: parsed.data }), "utf8").digest("hex");
}
