import { OPERATION_DETAILS_SCHEMAS } from "./operation-digest";

/**
 * Financial step-up — shared definitions (ADR-0022 Amendment 5 BA-15; Phase
 * 13-2B S1/S5; ADR-0025 I4). Issuance lives in the authentication service
 * (authn/step-up-issuer.service.ts), consumption in the financial service
 * (finance/step-up-consumer.ts); the general API only forwards.
 */

/**
 * Financial step-up lifetime — OWNER-APPROVED 2026-11-26 (Phase 13-2B S1,
 * decision G1): one value covering freshness and grant lifetime. The database
 * enforces the same bound (CHECK StepUpGrant_lifetime_chk); changing it needs an
 * owner decision AND a migration.
 */
export const STEP_UP_GRANT_TTL_SECONDS = 300;

/** Server-defined purpose identifiers (mirrors the DB CHECK). */
export const STEP_UP_PURPOSE_PATTERN = /^[a-z][a-z0-9_.]{2,63}$/;

/**
 * The operations a client may request a step-up grant for. A grant is bound to
 * exactly one of these AND to the digest of one request's details; anything
 * else is refused before the TOTP code is checked.
 */
export const STEP_UP_PURPOSES: ReadonlySet<string> = new Set(Object.keys(OPERATION_DETAILS_SCHEMAS));

export type StepUpFailure =
  | "invalid_purpose"
  | "invalid_operation"
  | "not_eligible"
  | "invalid_code"
  | "step_up_required"
  /** ADR-0026 F9: a money-moving purpose presented without an out-of-band confirmation. */
  | "confirmation_required"
  /** ADR-0026 F9: the confirmation code is wrong, or the confirmation is not open for this binding. */
  | "invalid_confirmation";

/**
 * Thrown on every step-up failure. The reason is for server-side handling and
 * tests; callers must map it to a generic 401/403 without echoing detail.
 */
export class StepUpError extends Error {
  constructor(readonly reason: StepUpFailure) {
    super(`Step-up verification failed (${reason})`);
    this.name = "StepUpError";
  }
}

export interface StepUpBinding {
  /** Server-derived actor (JWT `sub`), never client input. */
  userId: string;
  /** Server-derived session (JWT `sid`). */
  sessionId: string;
  /** Server-derived active tenant. */
  tenantId: string;
  /** Server-defined operation purpose (e.g. "billing_account.provision"). */
  purpose: string;
}
