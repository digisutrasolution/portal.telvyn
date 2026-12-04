import { Prisma } from "@prisma/client";

/**
 * ADR-0030 prototype (SEC-RLS-001, WS-E): database tenant context for PostgreSQL RLS.
 *
 * The context is minted ONLY from the server-derived request context (the AsyncLocalStorage
 * TenantContext that TenantGuard fills; ADR-0004) and set TRANSACTION-LOCALLY
 * (`set_config(..., true)`), so it can never outlive the transaction it was set in: a pooled
 * connection returns to the pool with no tenant context (verified by the RLS E2E suite).
 *
 * This is defence in depth UNDER the app-layer scoping (`prisma.scoped`), which stays mandatory.
 * It does not defend against a compromised app identity: telvyn_app can set any tenant id
 * (see docs/security/WS-E-RLS-PROTOTYPE.md, threat model).
 */

/** Step-1 tables with row-level security (ADR-0030 section 9.1). */
export const RLS_MODELS: ReadonlySet<string> = new Set([
  "SipTrunk",
  "RoutingProfile",
  "LcrPolicy",
  "FraudEvent",
  "SpendLimit",
  "VelocityLimit",
  "DestinationRule",
  "SpendReservation",
]);

export interface RlsActor {
  readonly tenantId: string;
  readonly userId?: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Thrown when an RLS context would be set from something that is not a server-derived uuid. */
export class RlsContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RlsContextError";
  }
}

/**
 * The single statement that sets the transaction-local context. Values are bound parameters
 * (never interpolated) and must be uuids; anything else is refused before reaching the database.
 */
export function rlsContextSql(actor: RlsActor): Prisma.Sql {
  if (!UUID.test(actor.tenantId)) throw new RlsContextError("RLS context: tenantId is not a uuid");
  const userId = actor.userId ?? "";
  if (userId !== "" && !UUID.test(userId)) throw new RlsContextError("RLS context: userId is not a uuid");
  return Prisma.sql`SELECT set_config('app.tenant_id', ${actor.tenantId}, true), set_config('app.user_id', ${userId}, true)`;
}
