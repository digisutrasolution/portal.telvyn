import { createHash } from "node:crypto";
import { BillingAccountStatus } from "@prisma/client";
import { z } from "zod";
import { PROVISIONING_FINGERPRINT_VERSION, StepUpAttestationSchema } from "./billing-account-provisioning.contract";

/**
 * BillingAccount lifecycle contract (Phase 13-2B S6; ADR-0022 Amendment 5 BA-06 /
 * BA-07, Amendment 6; owner decisions S6-D1..D4). Pure values and functions
 * shared by the service, the financial audit schema and tests. The database
 * function billing.billing_account_transition re-checks the matrix, the
 * permission per edge and every format.
 */

export const BILLING_ACCOUNT_TRANSITION_OPERATION = "billing_account.transition";
export const BILLING_ACCOUNT_SUSPEND_PERMISSION = "billing.account.suspend";
export const BILLING_ACCOUNT_CLOSE_PERMISSION = "billing.account.close";
export const BILLING_ACCOUNT_LIFECYCLE_PERMISSIONS = [BILLING_ACCOUNT_SUSPEND_PERMISSION, BILLING_ACCOUNT_CLOSE_PERMISSION] as const;
export type LifecyclePermission = (typeof BILLING_ACCOUNT_LIFECYCLE_PERMISSIONS)[number];

// ---- S6-D1: locking / retry -------------------------------------------------------
/** Interactive-transaction timeout (ms). The DB functions carry lock_timeout = 2 s. */
export const LIFECYCLE_TX_TIMEOUT_MS = 10_000;
export const LIFECYCLE_TX_MAX_WAIT_MS = 5_000;
/** Retries after the first attempt (S6-D1: up to 3 → at most 4 attempts), only on these SQLSTATEs. */
export const LIFECYCLE_MAX_RETRIES = 3;
export const LIFECYCLE_RETRYABLE_SQLSTATES: ReadonlySet<string> = new Set(["40001", "40P01", "55P03"]);
/** Jittered backoff before retry n (1-based): uniform in [25, 100] ms × n. */
export function lifecycleBackoffMs(retry: number, random: () => number = Math.random): number {
  return Math.round((25 + random() * 75) * retry);
}

// ---- S6-D4: transition matrix -----------------------------------------------------
type Status = `${BillingAccountStatus}`;
/** The approved edges and the permission each requires (mirrors billing.billing_account_edge_permission). */
export const LIFECYCLE_EDGES: ReadonlyArray<{ from: Status; to: Status; permission: LifecyclePermission }> = [
  { from: "ACTIVE", to: "SUSPENDED", permission: BILLING_ACCOUNT_SUSPEND_PERMISSION },
  { from: "SUSPENDED", to: "ACTIVE", permission: BILLING_ACCOUNT_SUSPEND_PERMISSION },
  { from: "ACTIVE", to: "CLOSING", permission: BILLING_ACCOUNT_CLOSE_PERMISSION },
  { from: "SUSPENDED", to: "CLOSING", permission: BILLING_ACCOUNT_CLOSE_PERMISSION },
  { from: "CLOSING", to: "ACTIVE", permission: BILLING_ACCOUNT_CLOSE_PERMISSION },
  { from: "CLOSING", to: "CLOSED", permission: BILLING_ACCOUNT_CLOSE_PERMISSION },
];

export function edgePermission(from: Status, to: Status): LifecyclePermission | null {
  return LIFECYCLE_EDGES.find((e) => e.from === from && e.to === to)?.permission ?? null;
}

// ---- reason codes (mandatory on every transition, S6-D3) --------------------------
/**
 * Lifecycle reason codes, owner-approved 2026-11-30 (ADR-0022 Amendment 6). The
 * database enforces the format (^[A-Z][A-Z0-9_]{2,63}$); the application restricts
 * to this list, which is the financial-audit `reasonCode` of the ALLOWED event.
 * Codes are not scoped per edge and confer no authority: they never relax the
 * permission, step-up, matrix or closure checks. Extending the list is a reviewed
 * code change.
 */
export const LIFECYCLE_REASON_CODES = [
  "CUSTOMER_REQUEST",
  "NON_PAYMENT",
  "FRAUD_SUSPECTED",
  "COMPLIANCE_HOLD",
  "OPERATIONAL_HOLD",
  "CONTRACT_ENDED",
  "ISSUE_RESOLVED",
  "ERROR_CORRECTION",
] as const;
export type LifecycleReasonCode = (typeof LIFECYCLE_REASON_CODES)[number];

// ---- idempotency fingerprint (same rules as S5 O5) --------------------------------
export interface TransitionFingerprintInput {
  actorUserId: string;
  actorTenantId: string;
  billingAccountId: string;
  toStatus: Status;
  reasonCode: string;
}

/**
 * Versioned canonical fingerprint: a fixed-order JSON array binding the
 * operation, the actor, the account, the target status and the reason code. It
 * excludes the step-up grant id, so a retry with a fresh grant replays.
 */
export function transitionFingerprint(i: TransitionFingerprintInput): string {
  const canonical = JSON.stringify([
    ["v", 1],
    ["operation", BILLING_ACCOUNT_TRANSITION_OPERATION],
    ["actorUserId", i.actorUserId.toLowerCase()],
    ["actorTenantId", i.actorTenantId.toLowerCase()],
    ["billingAccountId", i.billingAccountId.toLowerCase()],
    ["toStatus", i.toStatus],
    ["reasonCode", i.reasonCode],
  ]);
  return `${PROVISIONING_FINGERPRINT_VERSION}:${createHash("sha256").update(canonical, "utf8").digest("hex")}`;
}

// ---- request ----------------------------------------------------------------------
export const TransitionBillingAccountDto = z
  .object({
    toStatus: z.enum(["ACTIVE", "SUSPENDED", "CLOSING", "CLOSED"]),
    reasonCode: z.enum(LIFECYCLE_REASON_CODES),
    /** A fresh single-use step-up grant for purpose billing_account.transition. */
    stepUpGrantId: z.string().uuid(),
    /** The authn step-up attestation returned with that grant (ADR-0025 I4). */
    stepUpAttestation: StepUpAttestationSchema,
  })
  .strict();
export type TransitionBillingAccountInput = z.infer<typeof TransitionBillingAccountDto>;

// ---- financial audit metadata (O6: strict, server-derived) ------------------------
const StatusSchema = z.nativeEnum(BillingAccountStatus);
export const TransitionAuditBeforeSchema = z.object({ status: StatusSchema }).strict();
export const TransitionAuditAfterSchema = z.object({ status: StatusSchema, accountNumber: z.string().min(1).max(64) }).strict();
export const TransitionAuditDetailsSchema = z
  .object({ fingerprintVersion: z.literal(PROVISIONING_FINGERPRINT_VERSION), transitionId: z.string().uuid() })
  .strict();
export const TransitionDeniedDetailsSchema = z
  .object({
    billingAccountId: z.string().uuid().optional(),
    toStatus: StatusSchema.optional(),
    /** ADR-0025 I4: false when the refusal happened before the actor was verified by an attestation. */
    actorVerified: z.literal(false).optional(),
  })
  .strict();

export const TRANSITION_ALLOWED_REASON_CODES: readonly string[] = LIFECYCLE_REASON_CODES;
export const TRANSITION_DENIED_REASON_CODES = [
  "PLATFORM_REQUIRED",
  "PERMISSION_DENIED",
  "STEP_UP_REQUIRED",
  "INVALID_REQUEST",
  "ACCOUNT_NOT_FOUND",
  "IDEMPOTENCY_CONFLICT",
  "TRANSITION_NOT_ALLOWED",
  "CLOSURE_BLOCKED",
  "ACCOUNT_CONFLICT",
  "ACCOUNT_BUSY",
] as const;
export type TransitionDeniedReason = (typeof TRANSITION_DENIED_REASON_CODES)[number];
