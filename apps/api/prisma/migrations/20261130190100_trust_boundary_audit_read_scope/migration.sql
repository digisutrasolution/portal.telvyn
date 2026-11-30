-- =============================================================================
-- Phase 13-3A (ADR-0023 TB-R10) - restore the column-scoped audit read of the
-- function owner.
--
-- 20261130190000_financial_trust_boundary granted telvyn_ledger_fn a TABLE-level
-- SELECT on "FinancialAuditEvent" so the deferred ledger_tx_audit_required trigger
-- can find the ALLOWED audit row of a ledger transaction. That widened the S5/S6/S8
-- column-scoped grant to the network-data and step-up-grant columns, which the
-- S8 drift rule forbids (the function owner must never read "ipAddress",
-- "userAgent" or "stepUpGrantId").
--
-- Additive correction (the earlier migration is already applied to a
-- verification database and is not edited): drop the table-level grant (which,
-- per PostgreSQL, also drops the column-level grants) and re-grant exactly the
-- columns held before 13-3A plus "ledgerTransactionId", the one column the
-- audit-required trigger needs. No runtime identity is affected.
-- =============================================================================

REVOKE SELECT ON "FinancialAuditEvent" FROM telvyn_ledger_fn;

GRANT SELECT ("id", "createdAt", "tenantId", "actorTenantId", "actorUserId", "billingAccountId",
              "operation", "decision", "permission", "reasonCode", "idempotencyKey",
              "before", "after", "details", "correlationId", "ledgerTransactionId")
  ON "FinancialAuditEvent" TO telvyn_ledger_fn;
