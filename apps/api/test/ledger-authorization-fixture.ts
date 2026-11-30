/**
 * Schema-owner posting fixtures for ledger-invariant E2E suites (Phase 13-3A,
 * ADR-0023 TB-R8..TB-R11).
 *
 * Since 13-3A `billing.ledger_post` commits only with (a) an unconsumed
 * LedgerPostingAuthorization created by the SAME transaction and (b) an ALLOWED
 * FinancialAuditEvent referencing the new ledger transaction (deferred LG041).
 * The authorized runtime path (authorize v2 on telvyn_finance) cannot produce a
 * balanced posting until 13-3C approves a counterparty treatment, and no runtime
 * identity may write either row directly. Ledger INVARIANTS (balance, currency,
 * ownership, idempotency, immutability, concurrency) are therefore exercised
 * with the schema owner (telvyn_migrator, via the fixture connection), which
 * creates the authorization and the audit row itself in one transaction.
 *
 * Fixture-only, never production:
 *  - operation keys live in the reserved `e2e_fixture.` namespace, which the
 *    drift check refuses on any database without an approved E2E instance marker
 *    (the production catalogue stays EMPTY);
 *  - the fixture connection is the schema owner, which no application process
 *    holds; the application's own clients are telvyn_app / _authn / _finance.
 * No accounting treatment is implied: accounts and amounts are synthetic.
 */
import type { Currency, Prisma, PrismaClient } from "@prisma/client";
import { createTrustedLedgerContext, type LedgerPostInput } from "../src/billing/ledger-contract";
import type { LedgerPostingService } from "../src/billing/ledger-posting.service";
import { testAccountNumber, testFingerprint, testProvisioningKey } from "./billing-fixtures";

export const FIXTURE_OPERATION_PREFIX = "e2e_fixture.";

type Db = Pick<PrismaClient, "$queryRawUnsafe" | "$executeRawUnsafe">;
type Tx = Prisma.TransactionClient;

/** Idempotently registers a fixture catalogue row (owner only; e2e_fixture.* namespace). */
export async function ensureFixtureOperation(fix: Db, key: string): Promise<string> {
  if (!key.startsWith(FIXTURE_OPERATION_PREFIX)) throw new Error("fixture operations must use the e2e_fixture. namespace");
  await fix.$executeRawUnsafe(
    `INSERT INTO "FinancialOperation" ("key","permission","actorScopes","allowedStatuses")
     VALUES ($1, 'billing.account.suspend', ARRAY['PLATFORM'], ARRAY['ACTIVE']::"BillingAccountStatus"[])
     ON CONFLICT ("key") DO NOTHING`,
    key,
  );
  return key;
}

/** A synthetic ACTIVE user (no MFA, no permission) to stand as the posting actor. */
export async function fixtureActor(fix: Db, run: string): Promise<string> {
  const r = await fix.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO "User" ("email","passwordHash","status","updatedAt") VALUES ($1,'x','ACTIVE',now()) RETURNING "id"`,
    `${run}-${Math.random().toString(36).slice(2, 10)}@ledger-fixture.test`,
  );
  return r[0].id;
}

/** A synthetic USD/EUR billing account of `tenantId` (the authorization's FK anchor). */
export async function fixtureBillingAccount(fix: Db, tenantId: string, run: string, currency: Currency = "USD"): Promise<string> {
  const token = `${run}-${Math.random().toString(36).slice(2, 10)}`;
  const r = await fix.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO "BillingAccount" ("tenantId","accountNumber","label","currency","mode","isDefault","provisioningKey","provisioningFingerprint","updatedAt")
     VALUES ($1::uuid,$2,$3,$4::"Currency",'PREPAID',false,$5,$6,now()) RETURNING "id"`,
    tenantId,
    testAccountNumber(),
    `fixture ${token}`.slice(0, 64),
    currency,
    testProvisioningKey(token),
    testFingerprint(token),
  );
  return r[0].id;
}

export interface FixtureAuthorization {
  operation: string;
  actorUserId: string;
  actorTenantId: string;
  tenantId: string;
  billingAccountId: string;
  currency: Currency;
  ledgerAccountIds: readonly string[];
}

/** Owner-created posting authorization, bound by the database to the CURRENT transaction. */
export async function authorizeAsOwner(tx: Db, a: FixtureAuthorization): Promise<string> {
  const r = await tx.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO "LedgerPostingAuthorization"
       ("transactionXid","operation","actorUserId","actorTenantId","tenantId","billingAccountId","currency","ledgerAccountIds")
     VALUES (pg_current_xact_id(), $1, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::"Currency", $7::uuid[]) RETURNING "id"`,
    a.operation,
    a.actorUserId,
    a.actorTenantId,
    a.tenantId,
    a.billingAccountId,
    a.currency,
    [...a.ledgerAccountIds],
  );
  return r[0].id;
}

/** Owner-written ALLOWED audit evidence for a ledger transaction (satisfies LG041). */
export async function auditAsOwner(tx: Db, a: FixtureAuthorization, ledgerTransactionId: string): Promise<void> {
  await tx.$executeRawUnsafe(
    `INSERT INTO "FinancialAuditEvent"
       ("operation","decision","actorUserId","actorTenantId","tenantId","billingAccountId","reasonCode","ledgerTransactionId")
     VALUES ($1,'ALLOWED',$2::uuid,$3::uuid,$4::uuid,$5::uuid,'E2E_FIXTURE_POSTING',$6::uuid)`,
    a.operation,
    a.actorUserId,
    a.actorTenantId,
    a.tenantId,
    a.billingAccountId,
    ledgerTransactionId,
  );
}

/**
 * Posts `input` through the real adapter inside ONE owner transaction: authorization
 * first, then `postInTransaction`, then the ALLOWED audit row. `inTx` runs before the
 * commit (e.g. to force a rollback); the result is the ledger transaction id.
 */
export async function ownerAuthorizedPostInTx(tx: Tx, svc: LedgerPostingService, a: FixtureAuthorization, input: LedgerPostInput): Promise<string> {
  const authorizationId = await authorizeAsOwner(tx, a);
  const ctx = createTrustedLedgerContext({
    owner: { kind: "tenant", tenantId: a.tenantId },
    actorId: a.actorUserId,
    operation: a.operation,
    authorizationId,
  });
  const { transactionId } = await svc.postInTransaction(tx, ctx, input);
  await auditAsOwner(tx, a, transactionId);
  return transactionId;
}

export async function ownerAuthorizedPost(
  fix: PrismaClient,
  svc: LedgerPostingService,
  a: FixtureAuthorization,
  input: LedgerPostInput,
): Promise<string> {
  return fix.$transaction((tx) => ownerAuthorizedPostInTx(tx, svc, a, input), { timeout: 20_000, maxWait: 10_000 });
}
