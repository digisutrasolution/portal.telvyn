-- =============================================================================
-- Phase 13-3F / WS-A — RECON-OWNER-001: dedicated owner for the bank-reconciliation
-- SECURITY DEFINER functions (ADR-0028 R1, R11; ADR-0023 trust boundaries).
--
-- Until now the 21 reconciliation definers (10 writers, 10 readers, the deferred RC090
-- audit check) were owned by telvyn_ledger_fn, which also holds the ledger / funding
-- write privileges. "Reconciliation never writes the ledger" (R1) was enforced by the
-- drift check over the function source only. After this migration:
--
--   * telvyn_recon_fn (NOLOGIN, created by scripts/db/trust-roles-bootstrap.sql) owns the
--     21 definers. It holds INSERT / UPDATE only on the five reconciliation tables and
--     INSERT on FinancialAuditEvent; on the ledger, funding, billing-account and identity
--     tables it holds column-level SELECT only. R1 is now also enforced by privileges.
--   * telvyn_ledger_fn loses every privilege on the five reconciliation tables and
--     EXECUTE on billing.bank_recon_actor_hold.
--   * FA006 is split: ALLOWED prepaid.funding.* rows only from telvyn_ledger_fn, ALLOWED
--     bank_recon.* rows only from telvyn_recon_fn; each owner audits only its own domain.
--   * The reconciliation tables' writer guards name telvyn_recon_fn; the
--     FinancialAuditEvent writer guard adds it.
--
-- PostgreSQL 18 ownership checks need the privileges of the current owner; the
-- migrator's window membership is INHERIT FALSE, so ALTER ... OWNER from
-- telvyn_ledger_fn to telvyn_recon_fn is impossible without widening the window. The
-- definers are therefore dropped (as telvyn_ledger_fn) and re-created byte-for-byte (as
-- telvyn_recon_fn) from their applied definitions; the final block asserts md5(prosrc),
-- configuration, volatility and EXECUTE grantees for every one of them. The SECURITY
-- INVOKER helpers keep their owner: they run with the calling definer's privileges and
-- telvyn_recon_fn is granted EXECUTE on them.
--
-- No table, row, ledger posting, funding request or policy is added, changed or removed.
-- Runs as telvyn_migrator inside the migration window (scripts/db/ledger-migration-pre.sql).
-- Rollback: previous release + a forward migration (see docs/DATABASE.md).
-- Generated from the applied definitions of migrations 20261204090000..20261204160000.
-- =============================================================================

-- ============================ 0. preconditions ================================
DO $$
DECLARE v int;
BEGIN
  IF current_setting('server_version_num')::int < 180000 THEN
    RAISE EXCEPTION 'RECON-OWNER-001 requires PostgreSQL 18+';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'telvyn_recon_fn'
                  AND NOT (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls OR rolreplication)) THEN
    RAISE EXCEPTION 'telvyn_recon_fn missing or elevated - run scripts/db/trust-roles-bootstrap.sql first';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles c ON c.oid = m.member WHERE c.rolname = 'telvyn_recon_fn') THEN
    RAISE EXCEPTION 'telvyn_recon_fn must not be a member of any role';
  END IF;
  IF NOT pg_has_role(current_user, 'telvyn_recon_fn', 'SET') OR NOT pg_has_role(current_user, 'telvyn_ledger_fn', 'SET')
     OR NOT pg_has_role(current_user, 'telvyn_fin_gov', 'SET') THEN
    RAISE EXCEPTION 'migration window not open - run scripts/db/ledger-migration-pre.sql first';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc WHERE proowner = 'telvyn_recon_fn'::regrole)
     OR EXISTS (SELECT 1 FROM pg_class WHERE relowner = 'telvyn_recon_fn'::regrole) THEN
    RAISE EXCEPTION 'telvyn_recon_fn already owns objects';
  END IF;
  SELECT count(*) INTO v FROM pg_proc p
   WHERE p.pronamespace = 'billing'::regnamespace AND p.proname LIKE 'bank\_recon\_%' AND p.prosecdef
     AND p.proowner = 'telvyn_ledger_fn'::regrole;
  IF v <> 21 THEN RAISE EXCEPTION 'expected 21 reconciliation definers owned by telvyn_ledger_fn, found %', v; END IF;
END
$$;

-- ============================ 1. schema and table privileges ==================
GRANT USAGE ON SCHEMA "billing" TO telvyn_recon_fn;
GRANT CREATE ON SCHEMA "billing" TO telvyn_recon_fn;  -- revoked again in section 8

-- Reconciliation tables: the exact column privileges telvyn_ledger_fn held (13-3E).
-- Everything else: column-level SELECT only (ledger verification R12, authorization,
-- step-up checks, audit lookups). INSERT on FinancialAuditEvent for the ALLOWED audit rows.

GRANT INSERT ("accountFingerprint", "accountHint", "createdAt", currency, "decidedAt", "decidedByUserId", "decisionReasonCode", "decisionStepUpGrantId", "detailsHash", id, label, "ledgerAccountId", "proposeStepUpGrantId", "proposedByUserId", status, "updatedAt", "valueDateWindowDays")
  ON public."BankReceivingAccount" TO telvyn_recon_fn;
GRANT SELECT ("accountFingerprint", "accountHint", "createdAt", currency, "decidedAt", "decidedByUserId", "decisionReasonCode", "decisionStepUpGrantId", "detailsHash", id, label, "ledgerAccountId", "proposeStepUpGrantId", "proposedByUserId", status, "updatedAt", "valueDateWindowDays")
  ON public."BankReceivingAccount" TO telvyn_recon_fn;
GRANT UPDATE ("decidedAt", "decidedByUserId", "decisionReasonCode", "decisionStepUpGrantId", status, "updatedAt")
  ON public."BankReceivingAccount" TO telvyn_recon_fn;
GRANT INSERT ("bankClosingBalanceMicros", "bankOpeningBalanceMicros", "conflictCount", "contentSha256", "coverageFrom", "coverageTo", "createdAt", currency, "debitCount", "duplicateCount", "fileName", id, "importedByUserId", "newCount", "receivingAccountId", "rowCount")
  ON public."BankStatementImport" TO telvyn_recon_fn;
GRANT SELECT ("bankClosingBalanceMicros", "bankOpeningBalanceMicros", "conflictCount", "contentSha256", "coverageFrom", "coverageTo", "createdAt", currency, "debitCount", "duplicateCount", "fileName", id, "importedByUserId", "newCount", "receivingAccountId", "rowCount")
  ON public."BankStatementImport" TO telvyn_recon_fn;
GRANT INSERT ("amountMicros", "bankReference", "bankReferenceNormalized", "bankTransactionRef", "bookingDate", "createdAt", currency, description, direction, id, "identityKey", "importId", "receivingAccountId", "rowDigest", "rowNumber", "valueDate")
  ON public."BankTransaction" TO telvyn_recon_fn;
GRANT SELECT ("amountMicros", "bankReference", "bankReferenceNormalized", "bankTransactionRef", "bookingDate", "createdAt", currency, description, direction, id, "identityKey", "importId", "receivingAccountId", "rowDigest", "rowNumber", "valueDate")
  ON public."BankTransaction" TO telvyn_recon_fn;
GRANT SELECT ("accountNumber", "createdAt", currency, id, "isDefault", label, mode, "provisionedByUserId", "provisioningFingerprint", "provisioningKey", status, "statusChangedAt", "tenantId")
  ON public."BillingAccount" TO telvyn_recon_fn;
GRANT INSERT ("actorTenantId", "actorUserId", after, before, "billingAccountId", "correlationId", decision, details, "ledgerTransactionId", operation, permission, "reasonCode", "stepUpGrantId", "tenantId")
  ON public."FinancialAuditEvent" TO telvyn_recon_fn;
GRANT SELECT ("actorTenantId", "actorUserId", after, before, "billingAccountId", "correlationId", "createdAt", decision, details, id, "idempotencyKey", "ledgerTransactionId", operation, permission, "reasonCode", "tenantId")
  ON public."FinancialAuditEvent" TO telvyn_recon_fn;
GRANT SELECT ("actorScopes", "allowedStatuses", "authorizationPath", "createdAt", "deletedAt", id, key, permission, "updatedAt")
  ON public."FinancialOperation" TO telvyn_recon_fn;
GRANT SELECT ("membershipId", "permissionKey", status)
  ON public."FinancialPermissionAssignment" TO telvyn_recon_fn;
GRANT SELECT ("allowedTenantTypes", "permissionKey")
  ON public."FinancialPermissionPolicy" TO telvyn_recon_fn;
GRANT SELECT ("billingAccountId", code, "createdAt", currency, id, name, "normalBalance", "retiredAt", status, "tenantId", type)
  ON public."LedgerAccount" TO telvyn_recon_fn;
GRANT SELECT ("accountId", "amountMicros", "createdAt", currency, id, "transactionId")
  ON public."LedgerLeg" TO telvyn_recon_fn;
GRANT SELECT ("actorId", "correlationId", "createdAt", currency, "effectiveAt", id, operation, "ownerTenantId", "reversalOfId", "sourceRef", "sourceType")
  ON public."LedgerTransaction" TO telvyn_recon_fn;
GRANT SELECT ("membershipId", "roleId")
  ON public."MembershipRole" TO telvyn_recon_fn;
GRANT SELECT ("deletedAt", id, status, "tenantId", "userId")
  ON public."Membership" TO telvyn_recon_fn;
GRANT SELECT (id, key)
  ON public."Permission" TO telvyn_recon_fn;
GRANT SELECT ("amountMinor", "bankReference", "billingAccountId", "createdAt", currency, "decidedAt", "decidedByUserId", "decisionReasonCode", "decisionStepUpGrantId", "detailsHash", "expiresAt", id, "idempotencyKey", "ledgerTransactionId", "requestStepUpGrantId", "requesterMembershipId", "requesterTenantId", "requesterUserId", status, "tenantId", "updatedAt", "valueDate")
  ON public."PrepaidFundingRequest" TO telvyn_recon_fn;
GRANT INSERT ("bankTransactionId", "createdAt", currency, "decisionStepUpGrantId", "detailsHash", "fundingRequestId", id, kind, "openReasonCode", "openedByUserId", "proposeStepUpGrantId", "receivingAccountId", "resolutionCode", "resolutionProposedAt", "resolutionProposedByUserId", "resolvedAt", "resolvedByUserId", status, "updatedAt")
  ON public."ReconciliationException" TO telvyn_recon_fn;
GRANT SELECT ("bankTransactionId", "createdAt", currency, "decisionStepUpGrantId", "detailsHash", "fundingRequestId", id, kind, "openReasonCode", "openedByUserId", "proposeStepUpGrantId", "receivingAccountId", "resolutionCode", "resolutionProposedAt", "resolutionProposedByUserId", "resolvedAt", "resolvedByUserId", status, "updatedAt")
  ON public."ReconciliationException" TO telvyn_recon_fn;
GRANT UPDATE ("decisionStepUpGrantId", "detailsHash", "proposeStepUpGrantId", "resolutionCode", "resolutionProposedAt", "resolutionProposedByUserId", "resolvedAt", "resolvedByUserId", status, "updatedAt")
  ON public."ReconciliationException" TO telvyn_recon_fn;
GRANT INSERT ("amountMicros", "bankTransactionId", "candidateClass", "createdAt", currency, "decidedAt", "decidedByUserId", "decisionReasonCode", "decisionStepUpGrantId", "detailsHash", "fundingRequestId", id, "ledgerTransactionId", "proposeReasonCode", "proposeStepUpGrantId", "proposedByUserId", "receivingAccountId", "reopenDecidedAt", "reopenDecidedByUserId", "reopenDecisionReasonCode", "reopenDecisionStepUpGrantId", "reopenProposedAt", "reopenProposedByUserId", "reopenReasonCode", "reopenStepUpGrantId", "requiresReview", status, "tenantId", "updatedAt")
  ON public."ReconciliationMatch" TO telvyn_recon_fn;
GRANT SELECT ("amountMicros", "bankTransactionId", "candidateClass", "createdAt", currency, "decidedAt", "decidedByUserId", "decisionReasonCode", "decisionStepUpGrantId", "detailsHash", "fundingRequestId", id, "ledgerTransactionId", "proposeReasonCode", "proposeStepUpGrantId", "proposedByUserId", "receivingAccountId", "reopenDecidedAt", "reopenDecidedByUserId", "reopenDecisionReasonCode", "reopenDecisionStepUpGrantId", "reopenProposedAt", "reopenProposedByUserId", "reopenReasonCode", "reopenStepUpGrantId", "requiresReview", status, "tenantId", "updatedAt")
  ON public."ReconciliationMatch" TO telvyn_recon_fn;
GRANT UPDATE ("decidedAt", "decidedByUserId", "decisionReasonCode", "decisionStepUpGrantId", "reopenDecidedAt", "reopenDecidedByUserId", "reopenDecisionReasonCode", "reopenDecisionStepUpGrantId", "reopenProposedAt", "reopenProposedByUserId", "reopenReasonCode", "reopenStepUpGrantId", status, "updatedAt")
  ON public."ReconciliationMatch" TO telvyn_recon_fn;
GRANT SELECT ("permissionId", "roleId")
  ON public."RolePermission" TO telvyn_recon_fn;
GRANT SELECT ("deletedAt", id, "tenantId")
  ON public."Role" TO telvyn_recon_fn;
GRANT SELECT ("expiresAt", id, "revokedAt", "userId")
  ON public."Session" TO telvyn_recon_fn;
GRANT SELECT ("confirmedAt", id, "operationDigest", purpose, "sessionId", "supersededAt", "tenantId", "userId")
  ON public."StepUpConfirmation" TO telvyn_recon_fn;
GRANT SELECT ("confirmationId", "consumedAt", "createdAt", "expiresAt", id, "operationDigest", purpose, "sessionId", "tenantId", "userId")
  ON public."StepUpGrant" TO telvyn_recon_fn;
GRANT SELECT ("deletedAt", id, name, status, type)
  ON public."Tenant" TO telvyn_recon_fn;
GRANT SELECT ("deletedAt", id, "mfaEnabled", status)
  ON public."User" TO telvyn_recon_fn;

-- ============================ 2. helper EXECUTE ==============================
-- SECURITY INVOKER helpers keep their owner; the definers call them as telvyn_recon_fn.
SET LOCAL ROLE telvyn_ledger_fn;
GRANT EXECUTE ON FUNCTION billing.bank_recon_audit(text,text,text,uuid,uuid,uuid,uuid,text,text,jsonb,uuid) TO telvyn_recon_fn;
GRANT EXECUTE ON FUNCTION billing.bank_recon_bank_blocked(uuid) TO telvyn_recon_fn;
GRANT EXECUTE ON FUNCTION billing.bank_recon_bank_explained(uuid) TO telvyn_recon_fn;
GRANT EXECUTE ON FUNCTION billing.bank_recon_bank_live(uuid) TO telvyn_recon_fn;
GRANT EXECUTE ON FUNCTION billing.bank_recon_bank_state(uuid) TO telvyn_recon_fn;
GRANT EXECUTE ON FUNCTION billing.bank_recon_classify(uuid,uuid) TO telvyn_recon_fn;
GRANT EXECUTE ON FUNCTION billing.bank_recon_clearing_account("Currency") TO telvyn_recon_fn;
GRANT EXECUTE ON FUNCTION billing.bank_recon_exception_insert(text,uuid,uuid,text,uuid,uuid,text) TO telvyn_recon_fn;
GRANT EXECUTE ON FUNCTION billing.bank_recon_fingerprint(text) TO telvyn_recon_fn;
GRANT EXECUTE ON FUNCTION billing.bank_recon_funding_live(uuid) TO telvyn_recon_fn;
GRANT EXECUTE ON FUNCTION billing.bank_recon_funding_micros(bigint,"Currency") TO telvyn_recon_fn;
GRANT EXECUTE ON FUNCTION billing.bank_recon_hash(jsonb) TO telvyn_recon_fn;
GRANT EXECUTE ON FUNCTION billing.bank_recon_lock(uuid[],uuid[],text[]) TO telvyn_recon_fn;
GRANT EXECUTE ON FUNCTION billing.bank_recon_match_binding(uuid,uuid,text) TO telvyn_recon_fn;
GRANT EXECUTE ON FUNCTION billing.bank_recon_match_check(uuid,uuid,text) TO telvyn_recon_fn;
GRANT EXECUTE ON FUNCTION billing.bank_recon_match_sod(uuid,uuid,uuid) TO telvyn_recon_fn;
GRANT EXECUTE ON FUNCTION billing.bank_recon_normalize(text) TO telvyn_recon_fn;
GRANT EXECUTE ON FUNCTION billing.bank_recon_reopen_binding(uuid,text,text) TO telvyn_recon_fn;
GRANT EXECUTE ON FUNCTION billing.bank_recon_safe_text(text,integer) TO telvyn_recon_fn;
GRANT EXECUTE ON FUNCTION billing.bank_recon_verified_posting(uuid) TO telvyn_recon_fn;
GRANT EXECUTE ON FUNCTION billing.billing_account_actor_has_permission(uuid,uuid,text) TO telvyn_recon_fn;
GRANT EXECUTE ON FUNCTION billing.canonical_json(jsonb) TO telvyn_recon_fn;
GRANT EXECUTE ON FUNCTION billing.currency_minor_digits("Currency") TO telvyn_recon_fn;
GRANT EXECUTE ON FUNCTION billing.financial_read_actor_scope(uuid,uuid,text) TO telvyn_recon_fn;
GRANT EXECUTE ON FUNCTION billing.financial_read_authorize(uuid,uuid,text,text,integer) TO telvyn_recon_fn;
GRANT EXECUTE ON FUNCTION billing.funding_step_up_ok(uuid,uuid,uuid,uuid,text,jsonb) TO telvyn_recon_fn;
GRANT EXECUTE ON FUNCTION billing.operation_digest(text,jsonb) TO telvyn_recon_fn;
GRANT EXECUTE ON FUNCTION billing.step_up_requires_confirmation(text) TO telvyn_recon_fn;
RESET ROLE;
SET LOCAL ROLE telvyn_fin_gov;
GRANT EXECUTE ON FUNCTION "billing"."bank_recon_actor_hold"(uuid, uuid, text, text) TO telvyn_recon_fn;
REVOKE EXECUTE ON FUNCTION "billing"."bank_recon_actor_hold"(uuid, uuid, text, text) FROM telvyn_ledger_fn;
RESET ROLE;

-- ============================ 3. drop the 21 definers =========================
DROP TRIGGER "bank_receiving_account_audit_required" ON public."BankReceivingAccount";
DROP TRIGGER "bank_statement_import_audit_required" ON public."BankStatementImport";
DROP TRIGGER "bank_transaction_audit_required" ON public."BankTransaction";
DROP TRIGGER "reconciliation_exception_audit_required" ON public."ReconciliationException";
DROP TRIGGER "reconciliation_match_audit_required" ON public."ReconciliationMatch";
SET LOCAL ROLE telvyn_ledger_fn;
DROP FUNCTION billing.bank_recon_account_decide(uuid,uuid,uuid,uuid,uuid,text,text,text);
DROP FUNCTION billing.bank_recon_account_propose(uuid,uuid,uuid,uuid,"Currency",text,text,integer);
DROP FUNCTION billing.bank_recon_account_read(uuid,uuid,uuid);
DROP FUNCTION billing.bank_recon_accounts_read(uuid,uuid);
DROP FUNCTION billing.bank_recon_audit_required();
DROP FUNCTION billing.bank_recon_candidates_read(uuid,uuid,uuid);
DROP FUNCTION billing.bank_recon_exception_decide(uuid,uuid,uuid,uuid,uuid,text,text,text);
DROP FUNCTION billing.bank_recon_exception_open(uuid,uuid,text,uuid,uuid,text);
DROP FUNCTION billing.bank_recon_exception_propose(uuid,uuid,uuid,uuid,uuid,text);
DROP FUNCTION billing.bank_recon_exceptions_read(uuid,uuid,text,text,uuid,uuid,integer);
DROP FUNCTION billing.bank_recon_fundings_read(uuid,uuid,"Currency",text,uuid,uuid,integer);
DROP FUNCTION billing.bank_recon_history_read(uuid,uuid,uuid,uuid,integer);
DROP FUNCTION billing.bank_recon_import(uuid,uuid,uuid,text,text,jsonb,bigint,bigint);
DROP FUNCTION billing.bank_recon_imports_read(uuid,uuid,uuid,uuid,uuid,integer);
DROP FUNCTION billing.bank_recon_match_decide(uuid,uuid,uuid,uuid,uuid,text,text,text);
DROP FUNCTION billing.bank_recon_match_propose(uuid,uuid,uuid,uuid,uuid,uuid,text);
DROP FUNCTION billing.bank_recon_matches_read(uuid,uuid,text,uuid,uuid,integer);
DROP FUNCTION billing.bank_recon_reopen_decide(uuid,uuid,uuid,uuid,uuid,text,text,text);
DROP FUNCTION billing.bank_recon_reopen_propose(uuid,uuid,uuid,uuid,uuid,text);
DROP FUNCTION billing.bank_recon_summary_read(uuid,uuid);
DROP FUNCTION billing.bank_recon_transactions_read(uuid,uuid,uuid,"Currency",uuid,text,uuid,uuid,integer);
RESET ROLE;

-- ============================ 4. re-create them as telvyn_recon_fn =============
SET LOCAL ROLE telvyn_recon_fn;

CREATE FUNCTION billing.bank_recon_account_decide(p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid, p_receiving_account_id uuid, p_decision text, p_reason_code text, p_expected_details_hash text)
 RETURNS TABLE(receiving_account_id uuid, status text, decided_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET lock_timeout TO '2s'
AS $function$
#variable_conflict use_column
DECLARE
  a public."BankReceivingAccount"%ROWTYPE;
  v_maker uuid;
  v_to text;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_session_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_receiving_account_id IS NULL OR p_decision IS NULL OR p_decision NOT IN ('APPROVE', 'REJECT')
     OR p_reason_code IS NULL OR p_reason_code !~ '^[A-Z][A-Z0-9_]{2,63}$'
     OR p_expected_details_hash IS NULL OR p_expected_details_hash !~ '^v1:[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid receiving-account decision' USING ERRCODE = 'RC004';
  END IF;
  SELECT x."proposedByUserId" INTO v_maker FROM public."BankReceivingAccount" x WHERE x."id" = p_receiving_account_id;
  PERFORM "billing"."bank_recon_lock"(ARRAY[p_actor_tenant_id], ARRAY[p_actor_user_id, v_maker],
                                      ARRAY['account:' || p_receiving_account_id::text]);
  PERFORM "billing"."bank_recon_actor_hold"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.approve', 'ACTOR');
  IF NOT "billing"."funding_step_up_ok"(p_step_up_grant_id, p_actor_user_id, p_actor_tenant_id, p_session_id,
       'bank_recon.account.decide',
       jsonb_build_object('receivingAccountId', p_receiving_account_id::text, 'decision', p_decision,
                          'reasonCode', p_reason_code, 'expectedDetailsHash', p_expected_details_hash)) THEN
    RAISE EXCEPTION 'a bank_recon.account.decide step-up consumed in this transaction is required' USING ERRCODE = 'RC003';
  END IF;
  SELECT x.* INTO a FROM public."BankReceivingAccount" x WHERE x."id" = p_receiving_account_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'receiving account not found' USING ERRCODE = 'RC008';
  END IF;
  IF a."status" <> 'PENDING' THEN
    RAISE EXCEPTION 'receiving account already decided' USING ERRCODE = 'RC009';
  END IF;
  IF a."proposedByUserId" = p_actor_user_id THEN
    RAISE EXCEPTION 'the maker cannot decide their own proposal' USING ERRCODE = 'RC020';
  END IF;
  IF a."detailsHash" <> p_expected_details_hash THEN
    RAISE EXCEPTION 'the reviewed details are stale' USING ERRCODE = 'RC012';
  END IF;
  IF p_decision = 'APPROVE' THEN
    PERFORM "billing"."bank_recon_actor_hold"(a."proposedByUserId", p_actor_tenant_id, 'billing.recon.propose', 'PROPOSER');
    IF a."ledgerAccountId" IS DISTINCT FROM "billing"."bank_recon_clearing_account"(a."currency") THEN
      RAISE EXCEPTION 'the mapped ledger account is not cash_clearing:%', a."currency" USING ERRCODE = 'RC040';
    END IF;
    v_to := 'ACTIVE';
  ELSE
    v_to := 'REJECTED';
  END IF;
  UPDATE public."BankReceivingAccount" x
     SET "status" = v_to, "decidedByUserId" = p_actor_user_id, "decisionStepUpGrantId" = p_step_up_grant_id,
         "decisionReasonCode" = p_reason_code, "decidedAt" = now()
   WHERE x."id" = a."id";
  PERFORM "billing"."bank_recon_audit"(
    CASE WHEN v_to = 'ACTIVE' THEN 'bank_recon.account.approve' ELSE 'bank_recon.account.reject' END,
    'billing.recon.approve', p_reason_code, p_actor_user_id, p_actor_tenant_id, p_step_up_grant_id, a."id",
    'PENDING', v_to,
    jsonb_build_object('receivingAccountId', a."id"::text, 'currency', a."currency"::text, 'accountHint', a."accountHint",
                       'proposedByUserId', a."proposedByUserId"::text, 'detailsHash', a."detailsHash"), NULL);
  RETURN QUERY SELECT a."id", v_to, now();
END
$function$;

CREATE FUNCTION billing.bank_recon_account_propose(p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid, p_currency "Currency", p_label text, p_account_identifier text, p_value_date_window_days integer)
 RETURNS TABLE(receiving_account_id uuid, status text, details_hash text, account_hint text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET lock_timeout TO '2s'
AS $function$
#variable_conflict use_column
DECLARE
  v_fp text;
  v_hint text;
  v_ledger uuid;
  v_hash text;
  v_id uuid;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_session_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_currency IS NULL OR NOT "billing"."bank_recon_safe_text"(p_label, 64)
     OR p_account_identifier IS NULL OR p_account_identifier !~ '^[A-Z0-9]{8,34}$'
     OR p_value_date_window_days IS NULL OR p_value_date_window_days NOT BETWEEN 0 AND 10 THEN
    RAISE EXCEPTION 'invalid receiving account' USING ERRCODE = 'RC004';
  END IF;
  v_fp := "billing"."bank_recon_fingerprint"(p_account_identifier);
  v_hint := right(p_account_identifier, 4);
  PERFORM "billing"."bank_recon_lock"(ARRAY[p_actor_tenant_id], ARRAY[p_actor_user_id], ARRAY['fingerprint:' || v_fp]);
  PERFORM "billing"."bank_recon_actor_hold"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.propose', 'ACTOR');
  IF NOT "billing"."funding_step_up_ok"(p_step_up_grant_id, p_actor_user_id, p_actor_tenant_id, p_session_id,
       'bank_recon.account.propose',
       jsonb_build_object('currency', p_currency::text, 'label', p_label, 'accountIdentifier', p_account_identifier,
                          'valueDateWindowDays', p_value_date_window_days::text)) THEN
    RAISE EXCEPTION 'a bank_recon.account.propose step-up consumed in this transaction is required' USING ERRCODE = 'RC003';
  END IF;
  v_ledger := "billing"."bank_recon_clearing_account"(p_currency);
  IF v_ledger IS NULL THEN
    RAISE EXCEPTION 'no cash_clearing account for %', p_currency USING ERRCODE = 'RC005';
  END IF;
  IF EXISTS (SELECT 1 FROM public."BankReceivingAccount" a WHERE a."accountFingerprint" = v_fp AND a."status" <> 'REJECTED') THEN
    RAISE EXCEPTION 'this bank account is already registered' USING ERRCODE = 'RC047';
  END IF;
  v_hash := "billing"."bank_recon_hash"(jsonb_build_object(
    'action', 'REGISTER', 'currency', p_currency::text, 'label', p_label, 'accountFingerprint', v_fp,
    'accountHint', v_hint, 'ledgerAccountId', v_ledger::text, 'valueDateWindowDays', p_value_date_window_days::text));
  INSERT INTO public."BankReceivingAccount"
    ("status", "currency", "ledgerAccountId", "label", "accountHint", "accountFingerprint", "valueDateWindowDays",
     "detailsHash", "proposedByUserId", "proposeStepUpGrantId")
  VALUES ('PENDING', p_currency, v_ledger, p_label, v_hint, v_fp, p_value_date_window_days, v_hash,
          p_actor_user_id, p_step_up_grant_id)
  RETURNING "id" INTO v_id;
  PERFORM "billing"."bank_recon_audit"('bank_recon.account.propose', 'billing.recon.propose', 'ACCOUNT_PROPOSED',
    p_actor_user_id, p_actor_tenant_id, p_step_up_grant_id, v_id, NULL, 'PENDING',
    jsonb_build_object('receivingAccountId', v_id::text, 'currency', p_currency::text, 'accountHint', v_hint,
                       'accountFingerprint', v_fp, 'ledgerAccountId', v_ledger::text,
                       'valueDateWindowDays', p_value_date_window_days::text, 'detailsHash', v_hash), NULL);
  RETURN QUERY SELECT v_id, 'PENDING'::text, v_hash, v_hint;
END
$function$;

CREATE FUNCTION billing.bank_recon_account_read(p_actor_user_id uuid, p_actor_tenant_id uuid, p_account_id uuid)
 RETURNS TABLE(id uuid, status text, currency "Currency", label text, account_hint text, ledger_account_id uuid, ledger_account_code text, value_date_window_days integer, details_hash text, proposed_by_user_id uuid, decided_by_user_id uuid, decision_reason_code text, decided_at timestamp with time zone, created_at timestamp with time zone, import_count bigint, coverage_from date, coverage_to date, latest_import_at timestamp with time zone, latest_bank_closing_micros bigint)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET jit TO 'off'
AS $function$
BEGIN
  IF p_account_id IS NULL THEN
    RAISE EXCEPTION 'financial read: account id is required' USING ERRCODE = 'RD002';
  END IF;
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.read', 'PLATFORM', NULL);
  RETURN QUERY
    SELECT a."id", a."status", a."currency", a."label", a."accountHint", a."ledgerAccountId", l."code",
           a."valueDateWindowDays", a."detailsHash", a."proposedByUserId", a."decidedByUserId", a."decisionReasonCode",
           a."decidedAt", a."createdAt", s.cnt, s.cov_from, s.cov_to, s.latest_at, s.latest_close
      FROM public."BankReceivingAccount" a
      JOIN public."LedgerAccount" l ON l."id" = a."ledgerAccountId"
      LEFT JOIN LATERAL (
        SELECT count(*) AS cnt, min(i."coverageFrom") AS cov_from, max(i."coverageTo") AS cov_to,
               max(i."createdAt") AS latest_at,
               (SELECT i2."bankClosingBalanceMicros" FROM public."BankStatementImport" i2
                 WHERE i2."receivingAccountId" = a."id" AND i2."bankClosingBalanceMicros" IS NOT NULL
                 ORDER BY i2."coverageTo" DESC, i2."id" DESC LIMIT 1) AS latest_close
          FROM public."BankStatementImport" i WHERE i."receivingAccountId" = a."id") s ON true
     WHERE a."id" = p_account_id;
END
$function$;

CREATE FUNCTION billing.bank_recon_accounts_read(p_actor_user_id uuid, p_actor_tenant_id uuid)
 RETURNS TABLE(id uuid, status text, currency "Currency", label text, account_hint text, ledger_account_id uuid, ledger_account_code text, value_date_window_days integer, details_hash text, proposed_by_user_id uuid, decided_by_user_id uuid, decision_reason_code text, decided_at timestamp with time zone, created_at timestamp with time zone, import_count bigint, coverage_from date, coverage_to date, latest_import_at timestamp with time zone, latest_bank_closing_micros bigint)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET jit TO 'off'
AS $function$
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.read', 'PLATFORM', NULL);
  RETURN QUERY
    SELECT a."id", a."status", a."currency", a."label", a."accountHint", a."ledgerAccountId", l."code",
           a."valueDateWindowDays", a."detailsHash", a."proposedByUserId", a."decidedByUserId", a."decisionReasonCode",
           a."decidedAt", a."createdAt", s.cnt, s.cov_from, s.cov_to, s.latest_at, s.latest_close
      FROM public."BankReceivingAccount" a
      JOIN public."LedgerAccount" l ON l."id" = a."ledgerAccountId"
      LEFT JOIN LATERAL (
        SELECT count(*) AS cnt, min(i."coverageFrom") AS cov_from, max(i."coverageTo") AS cov_to,
               max(i."createdAt") AS latest_at,
               (SELECT i2."bankClosingBalanceMicros" FROM public."BankStatementImport" i2
                 WHERE i2."receivingAccountId" = a."id" AND i2."bankClosingBalanceMicros" IS NOT NULL
                 ORDER BY i2."coverageTo" DESC, i2."id" DESC LIMIT 1) AS latest_close
          FROM public."BankStatementImport" i WHERE i."receivingAccountId" = a."id") s ON true
     ORDER BY a."currency", a."createdAt", a."id"
     LIMIT 200;
END
$function$;

CREATE FUNCTION billing.bank_recon_audit_required()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_entity uuid;
  v_status text;
BEGIN
  IF TG_TABLE_NAME = 'BankTransaction' THEN
    v_entity := NEW."importId"; v_status := 'IMPORTED';
  ELSIF TG_TABLE_NAME = 'BankStatementImport' THEN
    v_entity := NEW."id"; v_status := 'IMPORTED';
  ELSIF TG_TABLE_NAME = 'BankReceivingAccount' THEN
    SELECT x."status" INTO v_status FROM public."BankReceivingAccount" x WHERE x."id" = NEW."id"; v_entity := NEW."id";
  ELSIF TG_TABLE_NAME = 'ReconciliationMatch' THEN
    SELECT x."status" INTO v_status FROM public."ReconciliationMatch" x WHERE x."id" = NEW."id"; v_entity := NEW."id";
  ELSE
    SELECT x."status" INTO v_status FROM public."ReconciliationException" x WHERE x."id" = NEW."id"; v_entity := NEW."id";
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public."FinancialAuditEvent" e
     WHERE starts_with(e."operation", 'bank_recon.')
       AND (e."details" ->> 'entityId') = v_entity::text
       AND e."createdAt" = transaction_timestamp()
       AND (e."details" ->> 'toStatus') = v_status
       AND e."decision" = 'ALLOWED'::public."FinancialAuditDecision") THEN
    RAISE EXCEPTION 'a reconciliation change requires its ALLOWED financial audit event' USING ERRCODE = 'RC090';
  END IF;
  RETURN NULL;
END
$function$;

CREATE FUNCTION billing.bank_recon_candidates_read(p_actor_user_id uuid, p_actor_tenant_id uuid, p_bank_transaction_id uuid)
 RETURNS TABLE(funding_request_id uuid, tenant_id uuid, billing_account_id uuid, currency "Currency", amount_micros bigint, bank_reference text, value_date date, value_date_difference_days integer, ledger_transaction_id uuid, posting_verified boolean, candidate_class text, matchable boolean, requires_review boolean)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET jit TO 'off'
AS $function$
DECLARE
  b public."BankTransaction"%ROWTYPE;
  v_window integer;
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.read', 'PLATFORM', NULL);
  IF p_bank_transaction_id IS NULL THEN
    RAISE EXCEPTION 'financial read: bank transaction id is required' USING ERRCODE = 'RD003';
  END IF;
  SELECT x.* INTO b FROM public."BankTransaction" x WHERE x."id" = p_bank_transaction_id;
  IF NOT FOUND OR b."direction" <> 'CREDIT' THEN
    RETURN;
  END IF;
  SELECT a."valueDateWindowDays" INTO v_window FROM public."BankReceivingAccount" a WHERE a."id" = b."receivingAccountId";
  RETURN QUERY
    SELECT c.fid, c.tid, c.baid, c.cur, c.micros, c.ref, c.vd, c.diff, c.txn,
           "billing"."bank_recon_verified_posting"(c.fid) IS NOT DISTINCT FROM c.txn,
           c.cls, c.cls IN ('EXACT', 'REFERENCE_VARIANT', 'AMBIGUOUS', 'AMOUNT_DATE_ONLY'), c.cls <> 'EXACT'
      FROM (
        SELECT f."id" AS fid, f."tenantId" AS tid, f."billingAccountId" AS baid, f."currency" AS cur,
               "billing"."bank_recon_funding_micros"(f."amountMinor", f."currency") AS micros, f."bankReference" AS ref,
               f."valueDate" AS vd, (f."valueDate" - b."valueDate")::integer AS diff, f."ledgerTransactionId" AS txn,
               "billing"."bank_recon_classify"(b."id", f."id") AS cls
          FROM (
            SELECT f0.* FROM public."PrepaidFundingRequest" f0
             WHERE f0."status" = 'APPROVED'
               AND (regexp_replace(f0."bankReference", '[./-]', '', 'g') = b."bankReferenceNormalized"
                    OR (f0."currency" = b."currency"
                        AND "billing"."bank_recon_funding_micros"(f0."amountMinor", f0."currency") = b."amountMicros"
                        AND f0."valueDate" BETWEEN b."valueDate" - v_window AND b."valueDate" + v_window))
               AND NOT "billing"."bank_recon_funding_live"(f0."id")
             ORDER BY f0."id" DESC
             LIMIT 200) f) c
     WHERE c.cls <> 'NONE'
     ORDER BY CASE c.cls WHEN 'EXACT' THEN 1 WHEN 'REFERENCE_VARIANT' THEN 2 WHEN 'AMBIGUOUS' THEN 3
                         WHEN 'AMOUNT_DATE_ONLY' THEN 4 WHEN 'AMOUNT_MISMATCH' THEN 5 WHEN 'DATE_DISCREPANCY' THEN 6
                         ELSE 7 END, abs(c.diff), c.fid
     LIMIT 20;
END
$function$;

CREATE FUNCTION billing.bank_recon_exception_decide(p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid, p_exception_id uuid, p_decision text, p_reason_code text, p_expected_details_hash text)
 RETURNS TABLE(exception_id uuid, status text, decided_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET lock_timeout TO '2s'
AS $function$
#variable_conflict use_column
DECLARE
  e public."ReconciliationException"%ROWTYPE;
  v_ref record;
  v_to text;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_session_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_exception_id IS NULL OR p_decision IS NULL OR p_decision NOT IN ('APPROVE', 'REJECT')
     OR p_reason_code IS NULL OR p_reason_code !~ '^[A-Z][A-Z0-9_]{2,63}$'
     OR p_expected_details_hash IS NULL OR p_expected_details_hash !~ '^v1:[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid resolution decision' USING ERRCODE = 'RC004';
  END IF;
  SELECT x."resolutionProposedByUserId", x."bankTransactionId", x."fundingRequestId" INTO v_ref
    FROM public."ReconciliationException" x WHERE x."id" = p_exception_id;
  PERFORM "billing"."bank_recon_lock"(ARRAY[p_actor_tenant_id], ARRAY[p_actor_user_id, v_ref."resolutionProposedByUserId"],
    ARRAY['bank:' || v_ref."bankTransactionId"::text, 'funding:' || v_ref."fundingRequestId"::text]);
  PERFORM "billing"."bank_recon_actor_hold"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.approve', 'ACTOR');
  IF NOT "billing"."funding_step_up_ok"(p_step_up_grant_id, p_actor_user_id, p_actor_tenant_id, p_session_id,
       'bank_recon.exception.decide',
       jsonb_build_object('exceptionId', p_exception_id::text, 'decision', p_decision, 'reasonCode', p_reason_code,
                          'expectedDetailsHash', p_expected_details_hash)) THEN
    RAISE EXCEPTION 'a bank_recon.exception.decide step-up consumed in this transaction is required' USING ERRCODE = 'RC003';
  END IF;
  SELECT x.* INTO e FROM public."ReconciliationException" x WHERE x."id" = p_exception_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'exception not found' USING ERRCODE = 'RC008'; END IF;
  IF e."status" <> 'RESOLUTION_PROPOSED' THEN
    RAISE EXCEPTION 'no resolution proposal to decide' USING ERRCODE = 'RC009';
  END IF;
  IF e."resolutionProposedByUserId" = p_actor_user_id THEN
    RAISE EXCEPTION 'the maker cannot decide their own proposal' USING ERRCODE = 'RC020';
  END IF;
  IF e."detailsHash" <> p_expected_details_hash THEN
    RAISE EXCEPTION 'the reviewed details are stale' USING ERRCODE = 'RC012';
  END IF;
  IF p_decision = 'APPROVE' THEN
    PERFORM "billing"."bank_recon_actor_hold"(e."resolutionProposedByUserId", p_actor_tenant_id, 'billing.recon.propose', 'PROPOSER');
    IF e."resolutionCode" IN ('NOT_CUSTOMER_FUNDING', 'DUPLICATE_EVIDENCE_CONFIRMED', 'BANK_ERROR_CONFIRMED')
       AND "billing"."bank_recon_bank_live"(e."bankTransactionId") THEN
      RAISE EXCEPTION 'the bank transaction is now in a live match' USING ERRCODE = 'RC042';
    END IF;
    UPDATE public."ReconciliationException" x
       SET "status" = 'RESOLVED', "resolvedByUserId" = p_actor_user_id, "decisionStepUpGrantId" = p_step_up_grant_id,
           "resolvedAt" = now()
     WHERE x."id" = e."id";
    v_to := 'RESOLVED';
  ELSE
    UPDATE public."ReconciliationException" x
       SET "status" = 'OPEN', "resolutionCode" = NULL, "detailsHash" = NULL, "resolutionProposedByUserId" = NULL,
           "proposeStepUpGrantId" = NULL, "resolutionProposedAt" = NULL
     WHERE x."id" = e."id";
    v_to := 'OPEN';
  END IF;
  PERFORM "billing"."bank_recon_audit"(
    CASE WHEN v_to = 'RESOLVED' THEN 'bank_recon.exception.resolve' ELSE 'bank_recon.exception.reject' END,
    'billing.recon.approve', p_reason_code, p_actor_user_id, p_actor_tenant_id, p_step_up_grant_id, e."id",
    'RESOLUTION_PROPOSED', v_to,
    jsonb_build_object('exceptionId', e."id"::text, 'kind', e."kind", 'currency', e."currency"::text,
                       'bankTransactionId', coalesce(e."bankTransactionId"::text, ''),
                       'fundingRequestId', coalesce(e."fundingRequestId"::text, ''),
                       'resolutionCode', e."resolutionCode", 'proposedByUserId', e."resolutionProposedByUserId"::text,
                       'proposeStepUpGrantId', e."proposeStepUpGrantId"::text, 'detailsHash', e."detailsHash"), NULL);
  RETURN QUERY SELECT e."id", v_to, now();
END
$function$;

CREATE FUNCTION billing.bank_recon_exception_open(p_actor_user_id uuid, p_actor_tenant_id uuid, p_kind text, p_bank_transaction_id uuid, p_funding_request_id uuid, p_reason_code text)
 RETURNS TABLE(exception_id uuid, status text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET lock_timeout TO '2s'
AS $function$
#variable_conflict use_column
DECLARE
  v_id uuid;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_kind IS NULL
     OR p_kind NOT IN ('AMOUNT_MISMATCH', 'CURRENCY_MISMATCH', 'AMBIGUOUS_REFERENCE', 'DATE_DISCREPANCY',
                       'DUPLICATE_EVIDENCE', 'IDENTITY_CONFLICT', 'UNMATCHED_RECEIPT', 'UNMATCHED_FUNDING', 'OTHER')
     OR (p_bank_transaction_id IS NULL AND p_funding_request_id IS NULL)
     OR (p_kind IN ('DUPLICATE_EVIDENCE', 'IDENTITY_CONFLICT', 'UNMATCHED_RECEIPT') AND p_bank_transaction_id IS NULL)
     OR (p_kind = 'UNMATCHED_FUNDING' AND (p_funding_request_id IS NULL OR p_bank_transaction_id IS NOT NULL))
     OR p_reason_code IS NULL OR p_reason_code !~ '^[A-Z][A-Z0-9_]{2,63}$' THEN
    RAISE EXCEPTION 'invalid exception' USING ERRCODE = 'RC004';
  END IF;
  PERFORM "billing"."bank_recon_lock"(ARRAY[p_actor_tenant_id], ARRAY[p_actor_user_id],
    ARRAY['bank:' || p_bank_transaction_id::text, 'funding:' || p_funding_request_id::text]);
  PERFORM "billing"."bank_recon_actor_hold"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.propose', 'ACTOR');
  v_id := "billing"."bank_recon_exception_insert"(p_kind, p_bank_transaction_id, p_funding_request_id, p_reason_code,
    p_actor_user_id, p_actor_tenant_id, 'billing.recon.propose');
  IF v_id IS NULL THEN
    RAISE EXCEPTION 'an unresolved % exception already exists for this item', p_kind USING ERRCODE = 'RC046';
  END IF;
  RETURN QUERY SELECT v_id, 'OPEN'::text;
END
$function$;

CREATE FUNCTION billing.bank_recon_exception_propose(p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid, p_exception_id uuid, p_resolution_code text)
 RETURNS TABLE(exception_id uuid, status text, details_hash text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET lock_timeout TO '2s'
AS $function$
#variable_conflict use_column
DECLARE
  e public."ReconciliationException"%ROWTYPE;
  v_ref record;
  v_hash text;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_session_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_exception_id IS NULL OR p_resolution_code IS NULL
     OR p_resolution_code NOT IN ('NOT_CUSTOMER_FUNDING', 'DUPLICATE_EVIDENCE_CONFIRMED', 'BANK_ERROR_CONFIRMED',
                                  'REFERRED_FOR_CORRECTION', 'NO_ACTION_REQUIRED') THEN
    RAISE EXCEPTION 'invalid resolution proposal' USING ERRCODE = 'RC004';
  END IF;
  SELECT x."bankTransactionId", x."fundingRequestId" INTO v_ref FROM public."ReconciliationException" x WHERE x."id" = p_exception_id;
  PERFORM "billing"."bank_recon_lock"(ARRAY[p_actor_tenant_id], ARRAY[p_actor_user_id],
    ARRAY['bank:' || v_ref."bankTransactionId"::text, 'funding:' || v_ref."fundingRequestId"::text]);
  PERFORM "billing"."bank_recon_actor_hold"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.propose', 'ACTOR');
  IF NOT "billing"."funding_step_up_ok"(p_step_up_grant_id, p_actor_user_id, p_actor_tenant_id, p_session_id,
       'bank_recon.exception.propose',
       jsonb_build_object('exceptionId', p_exception_id::text, 'resolutionCode', p_resolution_code)) THEN
    RAISE EXCEPTION 'a bank_recon.exception.propose step-up consumed in this transaction is required' USING ERRCODE = 'RC003';
  END IF;
  SELECT x.* INTO e FROM public."ReconciliationException" x WHERE x."id" = p_exception_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'exception not found' USING ERRCODE = 'RC008'; END IF;
  IF e."status" <> 'OPEN' THEN RAISE EXCEPTION 'exception is not OPEN' USING ERRCODE = 'RC009'; END IF;
  IF p_resolution_code IN ('NOT_CUSTOMER_FUNDING', 'DUPLICATE_EVIDENCE_CONFIRMED', 'BANK_ERROR_CONFIRMED')
     AND (e."bankTransactionId" IS NULL OR "billing"."bank_recon_bank_live"(e."bankTransactionId")) THEN
    RAISE EXCEPTION 'an explaining resolution needs an unmatched bank transaction' USING ERRCODE = 'RC042';
  END IF;
  v_hash := "billing"."bank_recon_hash"(jsonb_build_object(
    'action', 'RESOLVE', 'exceptionId', e."id"::text, 'kind', e."kind", 'currency', e."currency"::text,
    'bankTransactionId', coalesce(e."bankTransactionId"::text, ''), 'fundingRequestId', coalesce(e."fundingRequestId"::text, ''),
    'resolutionCode', p_resolution_code));
  UPDATE public."ReconciliationException" x
     SET "status" = 'RESOLUTION_PROPOSED', "resolutionCode" = p_resolution_code, "detailsHash" = v_hash,
         "resolutionProposedByUserId" = p_actor_user_id, "proposeStepUpGrantId" = p_step_up_grant_id,
         "resolutionProposedAt" = now()
   WHERE x."id" = e."id";
  PERFORM "billing"."bank_recon_audit"('bank_recon.exception.propose', 'billing.recon.propose', p_resolution_code,
    p_actor_user_id, p_actor_tenant_id, p_step_up_grant_id, e."id", 'OPEN', 'RESOLUTION_PROPOSED',
    jsonb_build_object('exceptionId', e."id"::text, 'kind', e."kind", 'currency', e."currency"::text,
                       'bankTransactionId', coalesce(e."bankTransactionId"::text, ''),
                       'fundingRequestId', coalesce(e."fundingRequestId"::text, ''), 'resolutionCode', p_resolution_code,
                       'detailsHash', v_hash), NULL);
  RETURN QUERY SELECT e."id", 'RESOLUTION_PROPOSED'::text, v_hash;
END
$function$;

CREATE FUNCTION billing.bank_recon_exceptions_read(p_actor_user_id uuid, p_actor_tenant_id uuid, p_status text, p_kind text, p_exception_id uuid, p_cursor uuid, p_limit integer)
 RETURNS TABLE(id uuid, kind text, status text, currency "Currency", bank_transaction_id uuid, receiving_account_id uuid, account_hint text, bank_amount_micros bigint, bank_direction text, bank_reference text, bank_value_date date, funding_request_id uuid, funding_amount_micros bigint, funding_bank_reference text, funding_value_date date, open_reason_code text, opened_by_user_id uuid, created_at timestamp with time zone, age_days integer, resolution_code text, details_hash text, resolution_proposed_by_user_id uuid, resolution_proposed_at timestamp with time zone, resolved_by_user_id uuid, resolved_at timestamp with time zone)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET jit TO 'off'
AS $function$
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.read', 'PLATFORM', p_limit);
  IF p_limit IS NULL THEN RAISE EXCEPTION 'financial read: limit is required' USING ERRCODE = 'RD003'; END IF;
  IF (p_status IS NOT NULL AND p_status NOT IN ('OPEN', 'RESOLUTION_PROPOSED', 'RESOLVED', 'UNRESOLVED'))
     OR (p_kind IS NOT NULL AND p_kind !~ '^[A-Z_]{3,32}$') THEN
    RAISE EXCEPTION 'financial read: invalid filter' USING ERRCODE = 'RD002';
  END IF;
  RETURN QUERY
    SELECT e."id", e."kind", e."status", e."currency", e."bankTransactionId", e."receivingAccountId", a."accountHint",
           b."amountMicros", b."direction", b."bankReference", b."valueDate", e."fundingRequestId",
           CASE WHEN f."id" IS NULL THEN NULL ELSE "billing"."bank_recon_funding_micros"(f."amountMinor", f."currency") END,
           f."bankReference", f."valueDate", e."openReasonCode", e."openedByUserId", e."createdAt",
           (current_date - (e."createdAt" AT TIME ZONE 'UTC')::date)::integer,
           e."resolutionCode", e."detailsHash", e."resolutionProposedByUserId", e."resolutionProposedAt",
           e."resolvedByUserId", e."resolvedAt"
      FROM public."ReconciliationException" e
      LEFT JOIN public."BankTransaction" b ON b."id" = e."bankTransactionId"
      LEFT JOIN public."BankReceivingAccount" a ON a."id" = e."receivingAccountId"
      LEFT JOIN public."PrepaidFundingRequest" f ON f."id" = e."fundingRequestId"
     WHERE (p_status IS NULL OR e."status" = p_status OR (p_status = 'UNRESOLVED' AND e."status" <> 'RESOLVED'))
       AND (p_kind IS NULL OR e."kind" = p_kind)
       AND (p_exception_id IS NULL OR e."id" = p_exception_id)
       AND (p_cursor IS NULL OR e."id" < p_cursor)
     ORDER BY e."id" DESC
     LIMIT p_limit;
END
$function$;

CREATE FUNCTION billing.bank_recon_fundings_read(p_actor_user_id uuid, p_actor_tenant_id uuid, p_currency "Currency", p_state text, p_funding_request_id uuid, p_cursor uuid, p_limit integer)
 RETURNS TABLE(id uuid, tenant_id uuid, billing_account_id uuid, account_number text, currency "Currency", amount_minor bigint, amount_micros bigint, bank_reference text, value_date date, decided_at timestamp with time zone, ledger_transaction_id uuid, posting_verified boolean, reconciliation_state text, live_match_id uuid, live_match_status text, unresolved_exception_count bigint)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET jit TO 'off'
AS $function$
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.read', 'PLATFORM', p_limit);
  IF p_limit IS NULL THEN RAISE EXCEPTION 'financial read: limit is required' USING ERRCODE = 'RD003'; END IF;
  IF p_state IS NOT NULL AND p_state NOT IN ('UNRECONCILED', 'MATCH_PROPOSED', 'RECONCILED') THEN
    RAISE EXCEPTION 'financial read: invalid state filter' USING ERRCODE = 'RD002';
  END IF;
  RETURN QUERY
    SELECT f."id", f."tenantId", f."billingAccountId", ba."accountNumber", f."currency", f."amountMinor",
           "billing"."bank_recon_funding_micros"(f."amountMinor", f."currency"), f."bankReference", f."valueDate",
           f."decidedAt", f."ledgerTransactionId",
           "billing"."bank_recon_verified_posting"(f."id") IS NOT DISTINCT FROM f."ledgerTransactionId",
           CASE WHEN lm."status" IN ('CONFIRMED', 'REOPEN_PROPOSED') THEN 'RECONCILED'
                WHEN lm."status" = 'PROPOSED' THEN 'MATCH_PROPOSED' ELSE 'UNRECONCILED' END,
           lm."id", lm."status",
           (SELECT count(*) FROM public."ReconciliationException" e
             WHERE e."fundingRequestId" = f."id" AND e."status" <> 'RESOLVED')
      FROM public."PrepaidFundingRequest" f
      JOIN public."BillingAccount" ba ON ba."id" = f."billingAccountId"
      LEFT JOIN LATERAL (SELECT m."id", m."status" FROM public."ReconciliationMatch" m
                          WHERE m."fundingRequestId" = f."id" AND m."status" IN ('PROPOSED', 'CONFIRMED', 'REOPEN_PROPOSED')
                          LIMIT 1) lm ON true
     WHERE f."status" = 'APPROVED'
       AND (p_currency IS NULL OR f."currency" = p_currency)
       AND (p_funding_request_id IS NULL OR f."id" = p_funding_request_id)
       AND (p_state IS NULL
            OR (p_state = 'RECONCILED' AND lm."status" IN ('CONFIRMED', 'REOPEN_PROPOSED'))
            OR (p_state = 'MATCH_PROPOSED' AND lm."status" = 'PROPOSED')
            OR (p_state = 'UNRECONCILED' AND lm."id" IS NULL))
       AND (p_cursor IS NULL OR f."id" < p_cursor)
     ORDER BY f."id" DESC
     LIMIT p_limit;
END
$function$;

CREATE FUNCTION billing.bank_recon_history_read(p_actor_user_id uuid, p_actor_tenant_id uuid, p_entity_id uuid, p_cursor uuid, p_limit integer)
 RETURNS TABLE(id uuid, operation text, decision "FinancialAuditDecision", actor_user_id uuid, permission text, reason_code text, before jsonb, after jsonb, details jsonb, ledger_transaction_id uuid, correlation_id text, created_at timestamp with time zone)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET jit TO 'off'
AS $function$
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.read', 'PLATFORM', p_limit);
  IF p_limit IS NULL THEN RAISE EXCEPTION 'financial read: limit is required' USING ERRCODE = 'RD003'; END IF;
  RETURN QUERY
    SELECT e."id", e."operation", e."decision", e."actorUserId", e."permission", e."reasonCode",
           e."before", e."after", e."details", e."ledgerTransactionId", e."correlationId", e."createdAt"
      FROM public."FinancialAuditEvent" e
     WHERE starts_with(e."operation", 'bank_recon.')
       AND (p_entity_id IS NULL OR (e."details" ->> 'entityId') = p_entity_id::text)
       AND (p_cursor IS NULL OR e."id" < p_cursor)
     ORDER BY e."id" DESC
     LIMIT p_limit;
END
$function$;

CREATE FUNCTION billing.bank_recon_import(p_actor_user_id uuid, p_actor_tenant_id uuid, p_receiving_account_id uuid, p_content_sha256 text, p_file_name text, p_rows jsonb, p_bank_opening_micros bigint, p_bank_closing_micros bigint)
 RETURNS TABLE(import_id uuid, row_count integer, new_count integer, duplicate_count integer, conflict_count integer, debit_count integer, exception_count integer, coverage_from date, coverage_to date)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET lock_timeout TO '2s'
AS $function$
#variable_conflict use_column
DECLARE
  a public."BankReceivingAccount"%ROWTYPE;
  r record;
  v_import uuid := uuidv7();
  v_rows integer;
  v_new integer := 0;
  v_dup integer := 0;
  v_conflict integer := 0;
  v_debit integer := 0;
  v_exc integer := 0;
  v_from date;
  v_to date;
  v_scale bigint;
  v_txn text; v_acct text; v_ref text; v_book text; v_value text; v_cur text; v_dir text; v_amt text; v_desc text;
  v_book_d date; v_value_d date; v_micros bigint;
  v_id uuid;
  v_exc_id uuid;
  v_other uuid;
  v_ns integer[];
  v_keys text[];
  v_digests text[];
  v_conflicts text[];
  v_dup_evidence boolean[];
  i integer;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_receiving_account_id IS NULL
     OR p_content_sha256 IS NULL OR p_content_sha256 !~ '^[0-9a-f]{64}$'
     OR p_file_name IS NULL OR p_file_name !~ '^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$'
     OR p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array'
     OR (p_bank_opening_micros IS NOT NULL AND abs(p_bank_opening_micros) > 1000000000000000)
     OR (p_bank_closing_micros IS NOT NULL AND abs(p_bank_closing_micros) > 1000000000000000) THEN
    RAISE EXCEPTION 'invalid statement import' USING ERRCODE = 'RC004';
  END IF;
  v_rows := jsonb_array_length(p_rows);
  IF v_rows < 1 OR v_rows > 2000 THEN
    RAISE EXCEPTION 'a statement holds 1 to 2000 rows' USING ERRCODE = 'RC030';
  END IF;
  PERFORM "billing"."bank_recon_lock"(ARRAY[p_actor_tenant_id], ARRAY[p_actor_user_id],
                                      ARRAY['account:' || p_receiving_account_id::text]);
  PERFORM "billing"."bank_recon_actor_hold"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.import', 'ACTOR');
  SELECT x.* INTO a FROM public."BankReceivingAccount" x WHERE x."id" = p_receiving_account_id;
  IF NOT FOUND OR a."status" <> 'ACTIVE' THEN
    RAISE EXCEPTION 'receiving account not found or not ACTIVE' USING ERRCODE = 'RC005';
  END IF;
  IF EXISTS (SELECT 1 FROM public."BankStatementImport" i
              WHERE i."receivingAccountId" = a."id" AND i."contentSha256" = p_content_sha256) THEN
    RAISE EXCEPTION 'this file was already imported for this receiving account' USING ERRCODE = 'RC031';
  END IF;
  v_scale := (power(10::numeric, 6 - "billing"."currency_minor_digits"(a."currency")))::bigint;

  -- Pass 1: validate every row and the coverage period before writing anything.
  FOR r IN SELECT e.value AS row, e.ordinality::integer AS n FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS e LOOP
    IF jsonb_typeof(r.row) <> 'object'
       OR EXISTS (SELECT 1 FROM jsonb_object_keys(r.row) k
                   WHERE k NOT IN ('bankTransactionId', 'accountIdentifier', 'bankReference', 'bookingDate', 'valueDate',
                                   'currency', 'direction', 'amountMicros', 'description')) THEN
      RAISE EXCEPTION 'row %: unexpected shape', r.n USING ERRCODE = 'RC030';
    END IF;
    v_txn := r.row ->> 'bankTransactionId'; v_acct := r.row ->> 'accountIdentifier'; v_ref := r.row ->> 'bankReference';
    v_book := r.row ->> 'bookingDate'; v_value := r.row ->> 'valueDate'; v_cur := r.row ->> 'currency';
    v_dir := r.row ->> 'direction'; v_amt := r.row ->> 'amountMicros'; v_desc := r.row ->> 'description';
    IF (v_txn IS NOT NULL AND v_txn !~ '^[A-Za-z0-9._:/-]{1,64}$')
       OR v_acct IS NULL OR v_acct !~ '^[A-Z0-9]{8,34}$'
       OR NOT "billing"."bank_recon_safe_text"(v_ref, 140) OR "billing"."bank_recon_normalize"(v_ref) = ''
       OR v_book IS NULL OR v_book !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       OR v_value IS NULL OR v_value !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       OR v_dir IS NULL OR v_dir NOT IN ('CREDIT', 'DEBIT')
       OR v_amt IS NULL OR v_amt !~ '^[1-9][0-9]{0,15}$'
       OR (v_desc IS NOT NULL AND NOT "billing"."bank_recon_safe_text"(v_desc, 140)) THEN
      RAISE EXCEPTION 'row %: invalid field', r.n USING ERRCODE = 'RC030';
    END IF;
    BEGIN
      v_book_d := v_book::date;
      v_value_d := v_value::date;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'row %: invalid date', r.n USING ERRCODE = 'RC030';
    END;
    IF to_char(v_book_d, 'YYYY-MM-DD') <> v_book OR to_char(v_value_d, 'YYYY-MM-DD') <> v_value
       OR v_book_d < DATE '2000-01-01' OR v_value_d < DATE '2000-01-01'
       OR v_book_d > current_date OR v_value_d > current_date THEN
      RAISE EXCEPTION 'row %: date out of range', r.n USING ERRCODE = 'RC030';
    END IF;
    v_micros := v_amt::bigint;
    IF v_micros > 1000000000000000 OR v_micros % v_scale <> 0 THEN
      RAISE EXCEPTION 'row %: amount out of range or finer than the currency', r.n USING ERRCODE = 'RC030';
    END IF;
    IF v_cur IS DISTINCT FROM a."currency"::text
       OR "billing"."bank_recon_fingerprint"(v_acct) <> a."accountFingerprint" THEN
      RAISE EXCEPTION 'row %: the row belongs to another receiving account or currency', r.n USING ERRCODE = 'RC032';
    END IF;
    v_from := least(coalesce(v_from, v_book_d), v_book_d);
    v_to := greatest(coalesce(v_to, v_book_d), v_book_d);
  END LOOP;


  -- Pass 2 (R4): identities, planned set-based in file order before anything is written,
  -- so the immutable import row carries its final counts. Same rules as migration 40:
  --   with a bank transaction id: the first row of an id not yet stored is the base; a
  --   row identical to the base (or to the stored row) is a duplicate; each distinct
  --   different version is recorded once as a conflict against the base (row:<n>) or the
  --   stored row (id:<uuid>), unless that conflicting version is already stored;
  --   without an id: the k-th identical row in the file has identity row:<digest>#k and
  --   is new unless stored; k > 1 is duplicate evidence.
  WITH src AS (
    SELECT e.ordinality::integer AS n, e.value ->> 'bankTransactionId' AS txn, e.value ->> 'direction' AS dir,
           encode(sha256(convert_to("billing"."canonical_json"(jsonb_build_object(
             'bankTransactionId', coalesce(e.value ->> 'bankTransactionId', ''), 'accountFingerprint', a."accountFingerprint",
             'bankReference', e.value ->> 'bankReference', 'bookingDate', e.value ->> 'bookingDate',
             'valueDate', e.value ->> 'valueDate', 'currency', a."currency"::text, 'direction', e.value ->> 'direction',
             'amountMicros', e.value ->> 'amountMicros')), 'UTF8')), 'hex') AS d
      FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS e
  ), with_id AS (
    SELECT s.n, s.txn, s.dir, s.d, ex."id" AS e_id, ex."rowDigest" AS e_d,
           first_value(s.n) OVER (PARTITION BY s.txn ORDER BY s.n) AS base_n,
           first_value(s.d) OVER (PARTITION BY s.txn ORDER BY s.n) AS base_d,
           row_number() OVER (PARTITION BY s.txn, s.d ORDER BY s.n) AS dn
      FROM src s
      LEFT JOIN public."BankTransaction" ex
        ON ex."receivingAccountId" = a."id" AND ex."identityKey" = 'bank:' || s.txn
     WHERE s.txn IS NOT NULL
  ), plan_id AS (
    SELECT w.n, w.dir, w.d,
           CASE WHEN w.e_id IS NULL AND w.n = w.base_n THEN 'bank:' || w.txn
                ELSE 'bank:' || w.txn || '#conflict:' || w.d END AS k,
           CASE WHEN w.e_id IS NULL AND w.n = w.base_n THEN NULL
                WHEN w.e_id IS NOT NULL THEN 'id:' || w.e_id::text
                ELSE 'row:' || w.base_n::text END AS conflict_with,
           false AS dup_evidence
      FROM with_id w
     WHERE (w.e_id IS NULL AND w.n = w.base_n)
        OR (w.dn = 1 AND w.d <> coalesce(w.e_d, w.base_d)
            AND NOT EXISTS (SELECT 1 FROM public."BankTransaction" b
                             WHERE b."receivingAccountId" = a."id" AND b."identityKey" = 'bank:' || w.txn || '#conflict:' || w.d))
  ), no_id AS (
    SELECT s.n, s.dir, s.d, row_number() OVER (PARTITION BY s.d ORDER BY s.n) AS occ
      FROM src s WHERE s.txn IS NULL
  ), plan_row AS (
    SELECT x.n, x.dir, x.d, 'row:' || x.d || '#' || x.occ::text AS k, NULL::text AS conflict_with, x.occ > 1 AS dup_evidence
      FROM no_id x
     WHERE NOT EXISTS (SELECT 1 FROM public."BankTransaction" b
                        WHERE b."receivingAccountId" = a."id" AND b."identityKey" = 'row:' || x.d || '#' || x.occ::text)
  ), plan AS (
    SELECT * FROM plan_id UNION ALL SELECT * FROM plan_row
  )
  SELECT coalesce(array_agg(p.n ORDER BY p.n), '{}'), coalesce(array_agg(p.k ORDER BY p.n), '{}'),
         coalesce(array_agg(p.d ORDER BY p.n), '{}'), coalesce(array_agg(p.conflict_with ORDER BY p.n), '{}'),
         coalesce(array_agg(p.dup_evidence ORDER BY p.n), '{}'),
         count(*)::integer, (count(*) FILTER (WHERE p.dir = 'DEBIT'))::integer,
         (count(*) FILTER (WHERE p.conflict_with IS NOT NULL))::integer
    INTO v_ns, v_keys, v_digests, v_conflicts, v_dup_evidence, v_new, v_debit, v_conflict
    FROM plan p;
  v_dup := v_rows - v_new;

  INSERT INTO public."BankStatementImport"
    ("id", "receivingAccountId", "currency", "contentSha256", "fileName", "rowCount", "newCount", "duplicateCount",
     "conflictCount", "debitCount", "coverageFrom", "coverageTo", "bankOpeningBalanceMicros", "bankClosingBalanceMicros",
     "importedByUserId")
  VALUES (v_import, a."id", a."currency", p_content_sha256, p_file_name, v_rows, v_new, v_dup, v_conflict, v_debit,
          v_from, v_to, p_bank_opening_micros, p_bank_closing_micros, p_actor_user_id);
  PERFORM "billing"."bank_recon_audit"('bank_recon.import', 'billing.recon.import', 'STATEMENT_IMPORTED',
    p_actor_user_id, p_actor_tenant_id, NULL, v_import, NULL, 'IMPORTED',
    jsonb_build_object('importId', v_import::text, 'receivingAccountId', a."id"::text, 'currency', a."currency"::text,
                       'contentSha256', p_content_sha256, 'rowCount', v_rows::text, 'newCount', v_new::text,
                       'duplicateCount', v_dup::text, 'conflictCount', v_conflict::text, 'debitCount', v_debit::text,
                       'coverageFrom', to_char(v_from, 'YYYY-MM-DD'), 'coverageTo', to_char(v_to, 'YYYY-MM-DD')), NULL);

  -- Pass 3: write the planned rows in file order (one statement), then open the
  -- exceptions they need (conflicts and duplicate evidence only).
  INSERT INTO public."BankTransaction"
    ("importId", "receivingAccountId", "currency", "rowNumber", "direction", "amountMicros", "bankTransactionRef",
     "bankReference", "bankReferenceNormalized", "bookingDate", "valueDate", "description", "rowDigest", "identityKey")
  SELECT v_import, a."id", a."currency", u.n, x.r ->> 'direction', (x.r ->> 'amountMicros')::bigint,
         x.r ->> 'bankTransactionId', x.r ->> 'bankReference', "billing"."bank_recon_normalize"(x.r ->> 'bankReference'),
         (x.r ->> 'bookingDate')::date, (x.r ->> 'valueDate')::date, x.r ->> 'description', u.d, u.k
    FROM unnest(v_ns, v_keys, v_digests) WITH ORDINALITY AS u(n, k, d, ord)
    CROSS JOIN LATERAL (SELECT p_rows -> (u.n - 1) AS r) AS x
   ORDER BY u.ord;
  FOR i IN 1 .. coalesce(array_length(v_ns, 1), 0) LOOP
    CONTINUE WHEN v_conflicts[i] IS NULL AND NOT v_dup_evidence[i];
    SELECT b."id" INTO v_id FROM public."BankTransaction" b WHERE b."importId" = v_import AND b."rowNumber" = v_ns[i];
    IF v_conflicts[i] IS NOT NULL THEN
      IF starts_with(v_conflicts[i], 'id:') THEN
        v_other := substr(v_conflicts[i], 4)::uuid;
      ELSE
        SELECT b."id" INTO v_other FROM public."BankTransaction" b
         WHERE b."importId" = v_import AND b."rowNumber" = substr(v_conflicts[i], 5)::integer;
      END IF;
      v_exc_id := "billing"."bank_recon_exception_insert"('IDENTITY_CONFLICT', v_id, NULL, 'IMPORT_DETECTED',
        p_actor_user_id, p_actor_tenant_id, 'billing.recon.import');
      IF v_exc_id IS NOT NULL THEN v_exc := v_exc + 1; END IF;
      v_exc_id := "billing"."bank_recon_exception_insert"('IDENTITY_CONFLICT', v_other, NULL, 'IMPORT_DETECTED',
        p_actor_user_id, p_actor_tenant_id, 'billing.recon.import');
      IF v_exc_id IS NOT NULL THEN v_exc := v_exc + 1; END IF;
    ELSE
      v_exc_id := "billing"."bank_recon_exception_insert"('DUPLICATE_EVIDENCE', v_id, NULL, 'IMPORT_DETECTED',
        p_actor_user_id, p_actor_tenant_id, 'billing.recon.import');
      IF v_exc_id IS NOT NULL THEN v_exc := v_exc + 1; END IF;
    END IF;
  END LOOP;
  RETURN QUERY SELECT v_import, v_rows, v_new, v_dup, v_conflict, v_debit, v_exc, v_from, v_to;
END
$function$;

CREATE FUNCTION billing.bank_recon_imports_read(p_actor_user_id uuid, p_actor_tenant_id uuid, p_receiving_account_id uuid, p_import_id uuid, p_cursor uuid, p_limit integer)
 RETURNS TABLE(id uuid, receiving_account_id uuid, account_hint text, currency "Currency", file_name text, content_sha256 text, row_count integer, new_count integer, duplicate_count integer, conflict_count integer, debit_count integer, coverage_from date, coverage_to date, bank_opening_balance_micros bigint, bank_closing_balance_micros bigint, imported_by_user_id uuid, created_at timestamp with time zone)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET jit TO 'off'
AS $function$
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.read', 'PLATFORM', p_limit);
  IF p_limit IS NULL THEN RAISE EXCEPTION 'financial read: limit is required' USING ERRCODE = 'RD003'; END IF;
  RETURN QUERY
    SELECT i."id", i."receivingAccountId", a."accountHint", i."currency", i."fileName", i."contentSha256", i."rowCount",
           i."newCount", i."duplicateCount", i."conflictCount", i."debitCount", i."coverageFrom", i."coverageTo",
           i."bankOpeningBalanceMicros", i."bankClosingBalanceMicros", i."importedByUserId", i."createdAt"
      FROM public."BankStatementImport" i
      JOIN public."BankReceivingAccount" a ON a."id" = i."receivingAccountId"
     WHERE (p_receiving_account_id IS NULL OR i."receivingAccountId" = p_receiving_account_id)
       AND (p_import_id IS NULL OR i."id" = p_import_id)
       AND (p_cursor IS NULL OR i."id" < p_cursor)
     ORDER BY i."id" DESC
     LIMIT p_limit;
END
$function$;

CREATE FUNCTION billing.bank_recon_match_decide(p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid, p_match_id uuid, p_decision text, p_reason_code text, p_expected_details_hash text)
 RETURNS TABLE(match_id uuid, status text, ledger_transaction_id uuid, decided_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET lock_timeout TO '2s'
AS $function$
#variable_conflict use_column
DECLARE
  m public."ReconciliationMatch"%ROWTYPE;
  v_ref record;
  v_class text;
  v_to text;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_session_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_match_id IS NULL OR p_decision IS NULL OR p_decision NOT IN ('CONFIRM', 'REJECT')
     OR p_reason_code IS NULL OR p_reason_code !~ '^[A-Z][A-Z0-9_]{2,63}$'
     OR p_expected_details_hash IS NULL OR p_expected_details_hash !~ '^v1:[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid match decision' USING ERRCODE = 'RC004';
  END IF;
  SELECT x."proposedByUserId", x."bankTransactionId", x."fundingRequestId" INTO v_ref
    FROM public."ReconciliationMatch" x WHERE x."id" = p_match_id;
  PERFORM "billing"."bank_recon_lock"(ARRAY[p_actor_tenant_id], ARRAY[p_actor_user_id, v_ref."proposedByUserId"],
    ARRAY['bank:' || v_ref."bankTransactionId"::text, 'funding:' || v_ref."fundingRequestId"::text]);
  PERFORM "billing"."bank_recon_actor_hold"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.approve', 'ACTOR');
  IF NOT "billing"."funding_step_up_ok"(p_step_up_grant_id, p_actor_user_id, p_actor_tenant_id, p_session_id,
       'bank_recon.match.decide',
       jsonb_build_object('matchId', p_match_id::text, 'decision', p_decision, 'reasonCode', p_reason_code,
                          'expectedDetailsHash', p_expected_details_hash)) THEN
    RAISE EXCEPTION 'a bank_recon.match.decide step-up consumed in this transaction is required' USING ERRCODE = 'RC003';
  END IF;
  SELECT x.* INTO m FROM public."ReconciliationMatch" x WHERE x."id" = p_match_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'match not found' USING ERRCODE = 'RC008'; END IF;
  IF m."status" <> 'PROPOSED' THEN RAISE EXCEPTION 'match already decided' USING ERRCODE = 'RC009'; END IF;
  IF m."proposedByUserId" = p_actor_user_id THEN
    RAISE EXCEPTION 'the maker cannot decide their own proposal' USING ERRCODE = 'RC020';
  END IF;
  IF m."detailsHash" <> p_expected_details_hash THEN
    RAISE EXCEPTION 'the reviewed details are stale' USING ERRCODE = 'RC012';
  END IF;
  IF p_decision = 'CONFIRM' THEN
    PERFORM "billing"."bank_recon_actor_hold"(m."proposedByUserId", p_actor_tenant_id, 'billing.recon.propose', 'PROPOSER');
    PERFORM "billing"."bank_recon_match_sod"(p_actor_user_id, m."bankTransactionId", m."fundingRequestId");
    -- Re-verify at execution (R6 / R12): same class family, same binding, ledger intact.
    PERFORM "billing"."bank_recon_match_check"(m."bankTransactionId", m."fundingRequestId", m."candidateClass");
    v_class := "billing"."bank_recon_classify"(m."bankTransactionId", m."fundingRequestId");
    -- A changed class (e.g. EXACT became AMBIGUOUS) means the checker reviewed other evidence.
    IF v_class <> m."candidateClass"
       OR "billing"."bank_recon_verified_posting"(m."fundingRequestId") IS DISTINCT FROM m."ledgerTransactionId"
       OR "billing"."bank_recon_match_binding"(m."bankTransactionId", m."fundingRequestId", m."candidateClass") <> m."detailsHash" THEN
      RAISE EXCEPTION 'the reviewed evidence changed' USING ERRCODE = 'RC012';
    END IF;
    v_to := 'CONFIRMED';
  ELSE
    v_to := 'REJECTED';
  END IF;
  UPDATE public."ReconciliationMatch" x
     SET "status" = v_to, "decidedByUserId" = p_actor_user_id, "decisionStepUpGrantId" = p_step_up_grant_id,
         "decisionReasonCode" = p_reason_code
   WHERE x."id" = m."id";
  PERFORM "billing"."bank_recon_audit"(
    CASE WHEN v_to = 'CONFIRMED' THEN 'bank_recon.match.confirm' ELSE 'bank_recon.match.reject' END,
    'billing.recon.approve', p_reason_code, p_actor_user_id, p_actor_tenant_id, p_step_up_grant_id, m."id",
    'PROPOSED', v_to,
    jsonb_build_object('matchId', m."id"::text, 'bankTransactionId', m."bankTransactionId"::text,
                       'fundingRequestId', m."fundingRequestId"::text, 'fundingTenantId', m."tenantId"::text,
                       'receivingAccountId', m."receivingAccountId"::text, 'currency', m."currency"::text,
                       'amountMicros', m."amountMicros"::text, 'candidateClass', m."candidateClass",
                       'proposedByUserId', m."proposedByUserId"::text, 'detailsHash', m."detailsHash"),
    m."ledgerTransactionId");
  RETURN QUERY SELECT m."id", v_to, m."ledgerTransactionId", now();
END
$function$;

CREATE FUNCTION billing.bank_recon_match_propose(p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid, p_bank_transaction_id uuid, p_funding_request_id uuid, p_reason_code text)
 RETURNS TABLE(match_id uuid, status text, candidate_class text, requires_review boolean, details_hash text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET lock_timeout TO '2s'
AS $function$
#variable_conflict use_column
DECLARE
  b public."BankTransaction"%ROWTYPE;
  f public."PrepaidFundingRequest"%ROWTYPE;
  v_class text;
  v_txn uuid;
  v_hash text;
  v_id uuid;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_session_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_bank_transaction_id IS NULL OR p_funding_request_id IS NULL
     OR p_reason_code IS NULL OR p_reason_code NOT IN ('EXACT_MATCH', 'REFERENCE_VERIFIED') THEN
    RAISE EXCEPTION 'invalid match proposal' USING ERRCODE = 'RC004';
  END IF;
  PERFORM "billing"."bank_recon_lock"(ARRAY[p_actor_tenant_id], ARRAY[p_actor_user_id],
    ARRAY['bank:' || p_bank_transaction_id::text, 'funding:' || p_funding_request_id::text]);
  PERFORM "billing"."bank_recon_actor_hold"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.propose', 'ACTOR');
  IF NOT "billing"."funding_step_up_ok"(p_step_up_grant_id, p_actor_user_id, p_actor_tenant_id, p_session_id,
       'bank_recon.match.propose',
       jsonb_build_object('bankTransactionId', p_bank_transaction_id::text, 'fundingRequestId', p_funding_request_id::text,
                          'reasonCode', p_reason_code)) THEN
    RAISE EXCEPTION 'a bank_recon.match.propose step-up consumed in this transaction is required' USING ERRCODE = 'RC003';
  END IF;
  IF "billing"."bank_recon_bank_live"(p_bank_transaction_id) OR "billing"."bank_recon_funding_live"(p_funding_request_id) THEN
    RAISE EXCEPTION 'the receipt or the funding is already in a live match' USING ERRCODE = 'RC045';
  END IF;
  v_class := "billing"."bank_recon_classify"(p_bank_transaction_id, p_funding_request_id);
  v_txn := "billing"."bank_recon_match_check"(p_bank_transaction_id, p_funding_request_id, v_class);
  PERFORM "billing"."bank_recon_match_sod"(p_actor_user_id, p_bank_transaction_id, p_funding_request_id);
  IF v_class <> 'EXACT' AND p_reason_code <> 'REFERENCE_VERIFIED' THEN
    RAISE EXCEPTION 'a % candidate needs reason REFERENCE_VERIFIED', v_class USING ERRCODE = 'RC044';
  END IF;
  SELECT * INTO b FROM public."BankTransaction" x WHERE x."id" = p_bank_transaction_id;
  SELECT * INTO f FROM public."PrepaidFundingRequest" x WHERE x."id" = p_funding_request_id;
  v_hash := "billing"."bank_recon_match_binding"(b."id", f."id", v_class);
  INSERT INTO public."ReconciliationMatch"
    ("status", "bankTransactionId", "currency", "receivingAccountId", "fundingRequestId", "ledgerTransactionId", "tenantId",
     "amountMicros", "candidateClass", "requiresReview", "detailsHash", "proposedByUserId", "proposeStepUpGrantId",
     "proposeReasonCode")
  VALUES ('PROPOSED', b."id", b."currency", b."receivingAccountId", f."id", v_txn, f."tenantId", b."amountMicros", v_class,
          v_class <> 'EXACT', v_hash, p_actor_user_id, p_step_up_grant_id, p_reason_code)
  RETURNING "id" INTO v_id;
  PERFORM "billing"."bank_recon_audit"('bank_recon.match.propose', 'billing.recon.propose', p_reason_code,
    p_actor_user_id, p_actor_tenant_id, p_step_up_grant_id, v_id, NULL, 'PROPOSED',
    jsonb_build_object('matchId', v_id::text, 'bankTransactionId', b."id"::text, 'fundingRequestId', f."id"::text,
                       'fundingTenantId', f."tenantId"::text, 'receivingAccountId', b."receivingAccountId"::text,
                       'currency', b."currency"::text, 'amountMicros', b."amountMicros"::text,
                       'candidateClass', v_class, 'detailsHash', v_hash), v_txn);
  RETURN QUERY SELECT v_id, 'PROPOSED'::text, v_class, v_class <> 'EXACT', v_hash;
END
$function$;

CREATE FUNCTION billing.bank_recon_matches_read(p_actor_user_id uuid, p_actor_tenant_id uuid, p_status text, p_match_id uuid, p_cursor uuid, p_limit integer)
 RETURNS TABLE(id uuid, status text, bank_transaction_id uuid, funding_request_id uuid, ledger_transaction_id uuid, tenant_id uuid, receiving_account_id uuid, account_hint text, currency "Currency", amount_micros bigint, candidate_class text, requires_review boolean, details_hash text, bank_reference text, funding_bank_reference text, bank_value_date date, funding_value_date date, proposed_by_user_id uuid, propose_reason_code text, created_at timestamp with time zone, decided_by_user_id uuid, decision_reason_code text, decided_at timestamp with time zone, reopen_proposed_by_user_id uuid, reopen_reason_code text, reopen_proposed_at timestamp with time zone, reopen_decided_by_user_id uuid, reopen_decision_reason_code text, reopen_decided_at timestamp with time zone, reopen_details_hash text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET jit TO 'off'
AS $function$
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.read', 'PLATFORM', p_limit);
  IF p_limit IS NULL THEN RAISE EXCEPTION 'financial read: limit is required' USING ERRCODE = 'RD003'; END IF;
  IF p_status IS NOT NULL AND p_status NOT IN ('PROPOSED', 'CONFIRMED', 'REJECTED', 'REOPEN_PROPOSED', 'REOPENED') THEN
    RAISE EXCEPTION 'financial read: invalid status filter' USING ERRCODE = 'RD002';
  END IF;
  RETURN QUERY
    SELECT m."id", m."status", m."bankTransactionId", m."fundingRequestId", m."ledgerTransactionId", m."tenantId",
           m."receivingAccountId", a."accountHint", m."currency", m."amountMicros", m."candidateClass", m."requiresReview",
           m."detailsHash", b."bankReference", f."bankReference", b."valueDate", f."valueDate",
           m."proposedByUserId", m."proposeReasonCode", m."createdAt",
           m."decidedByUserId", m."decisionReasonCode", m."decidedAt",
           m."reopenProposedByUserId", m."reopenReasonCode", m."reopenProposedAt",
           m."reopenDecidedByUserId", m."reopenDecisionReasonCode", m."reopenDecidedAt",
           CASE WHEN m."reopenReasonCode" IS NULL THEN NULL
                ELSE "billing"."bank_recon_reopen_binding"(m."id", m."reopenReasonCode", m."detailsHash") END
      FROM public."ReconciliationMatch" m
      JOIN public."BankTransaction" b ON b."id" = m."bankTransactionId"
      JOIN public."PrepaidFundingRequest" f ON f."id" = m."fundingRequestId"
      JOIN public."BankReceivingAccount" a ON a."id" = m."receivingAccountId"
     WHERE (p_status IS NULL OR m."status" = p_status)
       AND (p_match_id IS NULL OR m."id" = p_match_id)
       AND (p_cursor IS NULL OR m."id" < p_cursor)
     ORDER BY m."id" DESC
     LIMIT p_limit;
END
$function$;

CREATE FUNCTION billing.bank_recon_reopen_decide(p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid, p_match_id uuid, p_decision text, p_reason_code text, p_expected_details_hash text)
 RETURNS TABLE(match_id uuid, status text, decided_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET lock_timeout TO '2s'
AS $function$
#variable_conflict use_column
DECLARE
  m public."ReconciliationMatch"%ROWTYPE;
  v_ref record;
  v_to text;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_session_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_match_id IS NULL OR p_decision IS NULL OR p_decision NOT IN ('APPROVE', 'REJECT')
     OR p_reason_code IS NULL OR p_reason_code !~ '^[A-Z][A-Z0-9_]{2,63}$'
     OR p_expected_details_hash IS NULL OR p_expected_details_hash !~ '^v1:[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid reopen decision' USING ERRCODE = 'RC004';
  END IF;
  SELECT x."reopenProposedByUserId", x."bankTransactionId", x."fundingRequestId" INTO v_ref
    FROM public."ReconciliationMatch" x WHERE x."id" = p_match_id;
  PERFORM "billing"."bank_recon_lock"(ARRAY[p_actor_tenant_id], ARRAY[p_actor_user_id, v_ref."reopenProposedByUserId"],
    ARRAY['bank:' || v_ref."bankTransactionId"::text, 'funding:' || v_ref."fundingRequestId"::text]);
  PERFORM "billing"."bank_recon_actor_hold"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.approve', 'ACTOR');
  IF NOT "billing"."funding_step_up_ok"(p_step_up_grant_id, p_actor_user_id, p_actor_tenant_id, p_session_id,
       'bank_recon.reopen.decide',
       jsonb_build_object('matchId', p_match_id::text, 'decision', p_decision, 'reasonCode', p_reason_code,
                          'expectedDetailsHash', p_expected_details_hash)) THEN
    RAISE EXCEPTION 'a bank_recon.reopen.decide step-up consumed in this transaction is required' USING ERRCODE = 'RC003';
  END IF;
  SELECT x.* INTO m FROM public."ReconciliationMatch" x WHERE x."id" = p_match_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'match not found' USING ERRCODE = 'RC008'; END IF;
  IF m."status" <> 'REOPEN_PROPOSED' THEN RAISE EXCEPTION 'no reopen proposal to decide' USING ERRCODE = 'RC009'; END IF;
  IF m."reopenProposedByUserId" = p_actor_user_id THEN
    RAISE EXCEPTION 'the maker cannot decide their own proposal' USING ERRCODE = 'RC020';
  END IF;
  IF "billing"."bank_recon_reopen_binding"(m."id", m."reopenReasonCode", m."detailsHash") <> p_expected_details_hash THEN
    RAISE EXCEPTION 'the reviewed details are stale' USING ERRCODE = 'RC012';
  END IF;
  IF p_decision = 'APPROVE' THEN
    PERFORM "billing"."bank_recon_actor_hold"(m."reopenProposedByUserId", p_actor_tenant_id, 'billing.recon.propose', 'PROPOSER');
    v_to := 'REOPENED';
  ELSE
    v_to := 'CONFIRMED';
  END IF;
  UPDATE public."ReconciliationMatch" x
     SET "status" = v_to, "reopenDecidedByUserId" = p_actor_user_id, "reopenDecisionStepUpGrantId" = p_step_up_grant_id,
         "reopenDecisionReasonCode" = p_reason_code, "reopenDecidedAt" = now()
   WHERE x."id" = m."id";
  PERFORM "billing"."bank_recon_audit"(
    CASE WHEN v_to = 'REOPENED' THEN 'bank_recon.reopen.approve' ELSE 'bank_recon.reopen.reject' END,
    'billing.recon.approve', p_reason_code, p_actor_user_id, p_actor_tenant_id, p_step_up_grant_id, m."id",
    'REOPEN_PROPOSED', v_to,
    jsonb_build_object('matchId', m."id"::text, 'bankTransactionId', m."bankTransactionId"::text,
                       'fundingRequestId', m."fundingRequestId"::text, 'currency', m."currency"::text,
                       'amountMicros', m."amountMicros"::text, 'reopenProposedByUserId', m."reopenProposedByUserId"::text,
                       'detailsHash', p_expected_details_hash), m."ledgerTransactionId");
  RETURN QUERY SELECT m."id", v_to, now();
END
$function$;

CREATE FUNCTION billing.bank_recon_reopen_propose(p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid, p_match_id uuid, p_reason_code text)
 RETURNS TABLE(match_id uuid, status text, details_hash text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET lock_timeout TO '2s'
AS $function$
#variable_conflict use_column
DECLARE
  m public."ReconciliationMatch"%ROWTYPE;
  v_ref record;
  v_hash text;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_session_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_match_id IS NULL OR p_reason_code IS NULL OR p_reason_code !~ '^[A-Z][A-Z0-9_]{2,63}$' THEN
    RAISE EXCEPTION 'invalid reopen proposal' USING ERRCODE = 'RC004';
  END IF;
  SELECT x."bankTransactionId", x."fundingRequestId" INTO v_ref FROM public."ReconciliationMatch" x WHERE x."id" = p_match_id;
  PERFORM "billing"."bank_recon_lock"(ARRAY[p_actor_tenant_id], ARRAY[p_actor_user_id],
    ARRAY['bank:' || v_ref."bankTransactionId"::text, 'funding:' || v_ref."fundingRequestId"::text]);
  PERFORM "billing"."bank_recon_actor_hold"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.propose', 'ACTOR');
  IF NOT "billing"."funding_step_up_ok"(p_step_up_grant_id, p_actor_user_id, p_actor_tenant_id, p_session_id,
       'bank_recon.reopen.propose', jsonb_build_object('matchId', p_match_id::text, 'reasonCode', p_reason_code)) THEN
    RAISE EXCEPTION 'a bank_recon.reopen.propose step-up consumed in this transaction is required' USING ERRCODE = 'RC003';
  END IF;
  SELECT x.* INTO m FROM public."ReconciliationMatch" x WHERE x."id" = p_match_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'match not found' USING ERRCODE = 'RC008'; END IF;
  IF m."status" <> 'CONFIRMED' THEN
    RAISE EXCEPTION 'only a CONFIRMED match can be reopened' USING ERRCODE = 'RC009';
  END IF;
  UPDATE public."ReconciliationMatch" x
     SET "status" = 'REOPEN_PROPOSED', "reopenProposedByUserId" = p_actor_user_id, "reopenStepUpGrantId" = p_step_up_grant_id,
         "reopenReasonCode" = p_reason_code, "reopenProposedAt" = now(),
         "reopenDecidedByUserId" = NULL, "reopenDecisionStepUpGrantId" = NULL, "reopenDecisionReasonCode" = NULL,
         "reopenDecidedAt" = NULL
   WHERE x."id" = m."id";
  v_hash := "billing"."bank_recon_reopen_binding"(m."id", p_reason_code, m."detailsHash");
  PERFORM "billing"."bank_recon_audit"('bank_recon.reopen.propose', 'billing.recon.propose', p_reason_code,
    p_actor_user_id, p_actor_tenant_id, p_step_up_grant_id, m."id", 'CONFIRMED', 'REOPEN_PROPOSED',
    jsonb_build_object('matchId', m."id"::text, 'bankTransactionId', m."bankTransactionId"::text,
                       'fundingRequestId', m."fundingRequestId"::text, 'currency', m."currency"::text,
                       'amountMicros', m."amountMicros"::text, 'detailsHash', v_hash), m."ledgerTransactionId");
  RETURN QUERY SELECT m."id", 'REOPEN_PROPOSED'::text, v_hash;
END
$function$;

CREATE FUNCTION billing.bank_recon_summary_read(p_actor_user_id uuid, p_actor_tenant_id uuid)
 RETURNS TABLE(currency "Currency", receiving_account_count bigint, imported_credit_count bigint, imported_credit_micros numeric, reconciled_count bigint, reconciled_micros numeric, match_proposed_count bigint, match_proposed_micros numeric, explained_count bigint, explained_micros numeric, referred_count bigint, referred_micros numeric, exception_receipt_count bigint, exception_receipt_micros numeric, unmatched_receipt_count bigint, unmatched_receipt_micros numeric, unmatched_receipt_aged_0_7 bigint, unmatched_receipt_aged_8_30 bigint, unmatched_receipt_aged_over_30 bigint, oldest_unmatched_receipt_days integer, excluded_debit_count bigint, excluded_debit_micros numeric, posted_funding_count bigint, posted_funding_micros numeric, reconciled_funding_count bigint, reconciled_funding_micros numeric, unreconciled_funding_count bigint, unreconciled_funding_micros numeric, oldest_unreconciled_funding_days integer, unresolved_exception_count bigint, oldest_unresolved_exception_days integer, cash_clearing_balance_micros numeric, coverage_from date, coverage_to date)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET jit TO 'off'
AS $function$
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.read', 'PLATFORM', NULL);
  RETURN QUERY
    WITH cur AS (
      SELECT DISTINCT x.c FROM (
        SELECT a."currency" AS c FROM public."BankReceivingAccount" a WHERE a."status" = 'ACTIVE'
        UNION ALL
        SELECT f."currency" FROM public."PrepaidFundingRequest" f WHERE f."status" = 'APPROVED') x),
    bt AS (
      SELECT b."currency" AS c, b."amountMicros" AS amt, b."valueDate" AS vd, CASE
             WHEN b."direction" = 'DEBIT' THEN 'EXCLUDED_DEBIT'
             WHEN EXISTS (SELECT 1 FROM public."ReconciliationMatch" m0 WHERE m0."bankTransactionId" = b."id"
                             AND m0."status" IN ('CONFIRMED', 'REOPEN_PROPOSED')) THEN 'RECONCILED'
             WHEN EXISTS (SELECT 1 FROM public."ReconciliationMatch" m0 WHERE m0."bankTransactionId" = b."id"
                             AND m0."status" = 'PROPOSED') THEN 'MATCH_PROPOSED'
             WHEN EXISTS (SELECT 1 FROM public."ReconciliationException" e0 WHERE e0."bankTransactionId" = b."id"
                             AND e0."status" = 'RESOLVED'
                             AND e0."resolutionCode" IN ('NOT_CUSTOMER_FUNDING', 'DUPLICATE_EVIDENCE_CONFIRMED', 'BANK_ERROR_CONFIRMED')) THEN 'EXPLAINED'
             WHEN EXISTS (SELECT 1 FROM public."ReconciliationException" e0 WHERE e0."bankTransactionId" = b."id"
                             AND e0."status" = 'RESOLVED' AND e0."resolutionCode" = 'REFERRED_FOR_CORRECTION') THEN 'REFERRED'
             WHEN EXISTS (SELECT 1 FROM public."ReconciliationException" e0 WHERE e0."bankTransactionId" = b."id"
                             AND e0."status" <> 'RESOLVED') THEN 'EXCEPTION'
             ELSE 'UNMATCHED' END AS st
        FROM public."BankTransaction" b),
    fu AS (
      SELECT f."currency" AS c, "billing"."bank_recon_funding_micros"(f."amountMinor", f."currency") AS amt,
             f."valueDate" AS vd,
             EXISTS (SELECT 1 FROM public."ReconciliationMatch" m WHERE m."fundingRequestId" = f."id"
                        AND m."status" IN ('CONFIRMED', 'REOPEN_PROPOSED')) AS rec
        FROM public."PrepaidFundingRequest" f WHERE f."status" = 'APPROVED')
    SELECT cur.c,
           (SELECT count(*) FROM public."BankReceivingAccount" a WHERE a."currency" = cur.c AND a."status" = 'ACTIVE'),
           (SELECT count(*) FROM bt WHERE bt.c = cur.c AND bt.st <> 'EXCLUDED_DEBIT'),
           (SELECT coalesce(sum(bt.amt), 0) FROM bt WHERE bt.c = cur.c AND bt.st <> 'EXCLUDED_DEBIT'),
           (SELECT count(*) FROM bt WHERE bt.c = cur.c AND bt.st = 'RECONCILED'),
           (SELECT coalesce(sum(bt.amt), 0) FROM bt WHERE bt.c = cur.c AND bt.st = 'RECONCILED'),
           (SELECT count(*) FROM bt WHERE bt.c = cur.c AND bt.st = 'MATCH_PROPOSED'),
           (SELECT coalesce(sum(bt.amt), 0) FROM bt WHERE bt.c = cur.c AND bt.st = 'MATCH_PROPOSED'),
           (SELECT count(*) FROM bt WHERE bt.c = cur.c AND bt.st = 'EXPLAINED'),
           (SELECT coalesce(sum(bt.amt), 0) FROM bt WHERE bt.c = cur.c AND bt.st = 'EXPLAINED'),
           (SELECT count(*) FROM bt WHERE bt.c = cur.c AND bt.st = 'REFERRED'),
           (SELECT coalesce(sum(bt.amt), 0) FROM bt WHERE bt.c = cur.c AND bt.st = 'REFERRED'),
           (SELECT count(*) FROM bt WHERE bt.c = cur.c AND bt.st = 'EXCEPTION'),
           (SELECT coalesce(sum(bt.amt), 0) FROM bt WHERE bt.c = cur.c AND bt.st = 'EXCEPTION'),
           (SELECT count(*) FROM bt WHERE bt.c = cur.c AND bt.st = 'UNMATCHED'),
           (SELECT coalesce(sum(bt.amt), 0) FROM bt WHERE bt.c = cur.c AND bt.st = 'UNMATCHED'),
           (SELECT count(*) FROM bt WHERE bt.c = cur.c AND bt.st = 'UNMATCHED' AND current_date - bt.vd <= 7),
           (SELECT count(*) FROM bt WHERE bt.c = cur.c AND bt.st = 'UNMATCHED' AND current_date - bt.vd BETWEEN 8 AND 30),
           (SELECT count(*) FROM bt WHERE bt.c = cur.c AND bt.st = 'UNMATCHED' AND current_date - bt.vd > 30),
           (SELECT max(current_date - bt.vd) FROM bt WHERE bt.c = cur.c AND bt.st = 'UNMATCHED')::integer,
           (SELECT count(*) FROM bt WHERE bt.c = cur.c AND bt.st = 'EXCLUDED_DEBIT'),
           (SELECT coalesce(sum(bt.amt), 0) FROM bt WHERE bt.c = cur.c AND bt.st = 'EXCLUDED_DEBIT'),
           (SELECT count(*) FROM fu WHERE fu.c = cur.c),
           (SELECT coalesce(sum(fu.amt), 0) FROM fu WHERE fu.c = cur.c),
           (SELECT count(*) FROM fu WHERE fu.c = cur.c AND fu.rec),
           (SELECT coalesce(sum(fu.amt), 0) FROM fu WHERE fu.c = cur.c AND fu.rec),
           (SELECT count(*) FROM fu WHERE fu.c = cur.c AND NOT fu.rec),
           (SELECT coalesce(sum(fu.amt), 0) FROM fu WHERE fu.c = cur.c AND NOT fu.rec),
           (SELECT max(current_date - fu.vd) FROM fu WHERE fu.c = cur.c AND NOT fu.rec)::integer,
           (SELECT count(*) FROM public."ReconciliationException" e WHERE e."currency" = cur.c AND e."status" <> 'RESOLVED'),
           (SELECT max(current_date - (e."createdAt" AT TIME ZONE 'UTC')::date) FROM public."ReconciliationException" e
             WHERE e."currency" = cur.c AND e."status" <> 'RESOLVED')::integer,
           (SELECT coalesce(sum(g."amountMicros"), 0) FROM public."LedgerLeg" g
             WHERE g."accountId" = "billing"."bank_recon_clearing_account"(cur.c)),
           (SELECT min(i."coverageFrom") FROM public."BankStatementImport" i WHERE i."currency" = cur.c),
           (SELECT max(i."coverageTo") FROM public."BankStatementImport" i WHERE i."currency" = cur.c)
      FROM cur
     ORDER BY cur.c;
END
$function$;

CREATE FUNCTION billing.bank_recon_transactions_read(p_actor_user_id uuid, p_actor_tenant_id uuid, p_receiving_account_id uuid, p_currency "Currency", p_import_id uuid, p_state text, p_bank_transaction_id uuid, p_cursor uuid, p_limit integer)
 RETURNS TABLE(id uuid, import_id uuid, receiving_account_id uuid, account_hint text, currency "Currency", row_number integer, direction text, amount_micros bigint, bank_transaction_ref text, bank_reference text, bank_reference_normalized text, booking_date date, value_date date, description text, identity_key text, state text, live_match_id uuid, live_match_status text, unresolved_exception_count bigint, created_at timestamp with time zone)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET jit TO 'off'
AS $function$
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.read', 'PLATFORM', p_limit);
  IF p_limit IS NULL THEN RAISE EXCEPTION 'financial read: limit is required' USING ERRCODE = 'RD003'; END IF;
  IF p_state IS NOT NULL AND p_state NOT IN ('UNMATCHED', 'MATCH_PROPOSED', 'RECONCILED', 'EXPLAINED', 'REFERRED',
                                             'EXCEPTION', 'EXCLUDED_DEBIT') THEN
    RAISE EXCEPTION 'financial read: invalid state filter' USING ERRCODE = 'RD002';
  END IF;
  RETURN QUERY
    SELECT b."id", b."importId", b."receivingAccountId", a."accountHint", b."currency", b."rowNumber", b."direction",
           b."amountMicros", b."bankTransactionRef", b."bankReference", b."bankReferenceNormalized", b."bookingDate",
           b."valueDate", b."description", b."identityKey", st.state, lm."id", lm."status",
           (SELECT count(*) FROM public."ReconciliationException" e
             WHERE e."bankTransactionId" = b."id" AND e."status" <> 'RESOLVED'),
           b."createdAt"
      FROM public."BankTransaction" b
      JOIN public."BankReceivingAccount" a ON a."id" = b."receivingAccountId"
      CROSS JOIN LATERAL (SELECT CASE
             WHEN b."direction" = 'DEBIT' THEN 'EXCLUDED_DEBIT'
             WHEN EXISTS (SELECT 1 FROM public."ReconciliationMatch" m0 WHERE m0."bankTransactionId" = b."id"
                             AND m0."status" IN ('CONFIRMED', 'REOPEN_PROPOSED')) THEN 'RECONCILED'
             WHEN EXISTS (SELECT 1 FROM public."ReconciliationMatch" m0 WHERE m0."bankTransactionId" = b."id"
                             AND m0."status" = 'PROPOSED') THEN 'MATCH_PROPOSED'
             WHEN EXISTS (SELECT 1 FROM public."ReconciliationException" e0 WHERE e0."bankTransactionId" = b."id"
                             AND e0."status" = 'RESOLVED'
                             AND e0."resolutionCode" IN ('NOT_CUSTOMER_FUNDING', 'DUPLICATE_EVIDENCE_CONFIRMED', 'BANK_ERROR_CONFIRMED')) THEN 'EXPLAINED'
             WHEN EXISTS (SELECT 1 FROM public."ReconciliationException" e0 WHERE e0."bankTransactionId" = b."id"
                             AND e0."status" = 'RESOLVED' AND e0."resolutionCode" = 'REFERRED_FOR_CORRECTION') THEN 'REFERRED'
             WHEN EXISTS (SELECT 1 FROM public."ReconciliationException" e0 WHERE e0."bankTransactionId" = b."id"
                             AND e0."status" <> 'RESOLVED') THEN 'EXCEPTION'
             ELSE 'UNMATCHED' END AS state) st
      LEFT JOIN LATERAL (SELECT m."id", m."status" FROM public."ReconciliationMatch" m
                          WHERE m."bankTransactionId" = b."id" AND m."status" IN ('PROPOSED', 'CONFIRMED', 'REOPEN_PROPOSED')
                          LIMIT 1) lm ON true
     WHERE (p_receiving_account_id IS NULL OR b."receivingAccountId" = p_receiving_account_id)
       AND (p_currency IS NULL OR b."currency" = p_currency)
       AND (p_import_id IS NULL OR b."importId" = p_import_id)
       AND (p_bank_transaction_id IS NULL OR b."id" = p_bank_transaction_id)
       AND (p_state IS NULL OR st.state = p_state)
       AND (p_cursor IS NULL OR b."id" < p_cursor)
     ORDER BY b."id" DESC
     LIMIT p_limit;
END
$function$;

REVOKE ALL ON FUNCTION billing.bank_recon_account_decide(uuid,uuid,uuid,uuid,uuid,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing.bank_recon_account_propose(uuid,uuid,uuid,uuid,"Currency",text,text,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing.bank_recon_account_read(uuid,uuid,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing.bank_recon_accounts_read(uuid,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing.bank_recon_audit_required() FROM PUBLIC;
REVOKE ALL ON FUNCTION billing.bank_recon_candidates_read(uuid,uuid,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing.bank_recon_exception_decide(uuid,uuid,uuid,uuid,uuid,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing.bank_recon_exception_open(uuid,uuid,text,uuid,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing.bank_recon_exception_propose(uuid,uuid,uuid,uuid,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing.bank_recon_exceptions_read(uuid,uuid,text,text,uuid,uuid,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing.bank_recon_fundings_read(uuid,uuid,"Currency",text,uuid,uuid,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing.bank_recon_history_read(uuid,uuid,uuid,uuid,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing.bank_recon_import(uuid,uuid,uuid,text,text,jsonb,bigint,bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing.bank_recon_imports_read(uuid,uuid,uuid,uuid,uuid,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing.bank_recon_match_decide(uuid,uuid,uuid,uuid,uuid,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing.bank_recon_match_propose(uuid,uuid,uuid,uuid,uuid,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing.bank_recon_matches_read(uuid,uuid,text,uuid,uuid,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing.bank_recon_reopen_decide(uuid,uuid,uuid,uuid,uuid,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing.bank_recon_reopen_propose(uuid,uuid,uuid,uuid,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing.bank_recon_summary_read(uuid,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing.bank_recon_transactions_read(uuid,uuid,uuid,"Currency",uuid,text,uuid,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing.bank_recon_account_decide(uuid,uuid,uuid,uuid,uuid,text,text,text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION billing.bank_recon_account_propose(uuid,uuid,uuid,uuid,"Currency",text,text,integer) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION billing.bank_recon_account_read(uuid,uuid,uuid) TO telvyn_app;
GRANT EXECUTE ON FUNCTION billing.bank_recon_accounts_read(uuid,uuid) TO telvyn_app;
GRANT EXECUTE ON FUNCTION billing.bank_recon_audit_required() TO telvyn_migrator;
GRANT EXECUTE ON FUNCTION billing.bank_recon_candidates_read(uuid,uuid,uuid) TO telvyn_app;
GRANT EXECUTE ON FUNCTION billing.bank_recon_exception_decide(uuid,uuid,uuid,uuid,uuid,text,text,text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION billing.bank_recon_exception_open(uuid,uuid,text,uuid,uuid,text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION billing.bank_recon_exception_propose(uuid,uuid,uuid,uuid,uuid,text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION billing.bank_recon_exceptions_read(uuid,uuid,text,text,uuid,uuid,integer) TO telvyn_app;
GRANT EXECUTE ON FUNCTION billing.bank_recon_fundings_read(uuid,uuid,"Currency",text,uuid,uuid,integer) TO telvyn_app;
GRANT EXECUTE ON FUNCTION billing.bank_recon_history_read(uuid,uuid,uuid,uuid,integer) TO telvyn_app;
GRANT EXECUTE ON FUNCTION billing.bank_recon_import(uuid,uuid,uuid,text,text,jsonb,bigint,bigint) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION billing.bank_recon_imports_read(uuid,uuid,uuid,uuid,uuid,integer) TO telvyn_app;
GRANT EXECUTE ON FUNCTION billing.bank_recon_match_decide(uuid,uuid,uuid,uuid,uuid,text,text,text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION billing.bank_recon_match_propose(uuid,uuid,uuid,uuid,uuid,uuid,text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION billing.bank_recon_matches_read(uuid,uuid,text,uuid,uuid,integer) TO telvyn_app;
GRANT EXECUTE ON FUNCTION billing.bank_recon_reopen_decide(uuid,uuid,uuid,uuid,uuid,text,text,text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION billing.bank_recon_reopen_propose(uuid,uuid,uuid,uuid,uuid,text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION billing.bank_recon_summary_read(uuid,uuid) TO telvyn_app;
GRANT EXECUTE ON FUNCTION billing.bank_recon_transactions_read(uuid,uuid,uuid,"Currency",uuid,text,uuid,uuid,integer) TO telvyn_app;
RESET ROLE;

-- ============================ 5. triggers ======================================
CREATE CONSTRAINT TRIGGER bank_receiving_account_audit_required AFTER INSERT OR UPDATE ON public."BankReceivingAccount" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION billing.bank_recon_audit_required();
CREATE CONSTRAINT TRIGGER bank_statement_import_audit_required AFTER INSERT ON public."BankStatementImport" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION billing.bank_recon_audit_required();
CREATE CONSTRAINT TRIGGER bank_transaction_audit_required AFTER INSERT ON public."BankTransaction" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION billing.bank_recon_audit_required();
CREATE CONSTRAINT TRIGGER reconciliation_exception_audit_required AFTER INSERT OR UPDATE ON public."ReconciliationException" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION billing.bank_recon_audit_required();
CREATE CONSTRAINT TRIGGER reconciliation_match_audit_required AFTER INSERT OR UPDATE ON public."ReconciliationMatch" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION billing.bank_recon_audit_required();
DROP TRIGGER "bank_receiving_account_writer_guard" ON public."BankReceivingAccount";
CREATE TRIGGER bank_receiving_account_writer_guard BEFORE INSERT OR DELETE OR UPDATE ON public."BankReceivingAccount" FOR EACH ROW EXECUTE FUNCTION billing.trust_writer_guard('telvyn_recon_fn');
DROP TRIGGER "bank_statement_import_writer_guard" ON public."BankStatementImport";
CREATE TRIGGER bank_statement_import_writer_guard BEFORE INSERT OR DELETE OR UPDATE ON public."BankStatementImport" FOR EACH ROW EXECUTE FUNCTION billing.trust_writer_guard('telvyn_recon_fn');
DROP TRIGGER "bank_transaction_writer_guard" ON public."BankTransaction";
CREATE TRIGGER bank_transaction_writer_guard BEFORE INSERT OR DELETE OR UPDATE ON public."BankTransaction" FOR EACH ROW EXECUTE FUNCTION billing.trust_writer_guard('telvyn_recon_fn');
DROP TRIGGER "financial_audit_event_writer_guard" ON public."FinancialAuditEvent";
CREATE TRIGGER financial_audit_event_writer_guard BEFORE INSERT ON public."FinancialAuditEvent" FOR EACH ROW EXECUTE FUNCTION billing.trust_writer_guard('telvyn_finance', 'telvyn_ledger_fn', 'telvyn_recon_fn');
DROP TRIGGER "reconciliation_exception_writer_guard" ON public."ReconciliationException";
CREATE TRIGGER reconciliation_exception_writer_guard BEFORE INSERT OR DELETE OR UPDATE ON public."ReconciliationException" FOR EACH ROW EXECUTE FUNCTION billing.trust_writer_guard('telvyn_recon_fn');
DROP TRIGGER "reconciliation_match_writer_guard" ON public."ReconciliationMatch";
CREATE TRIGGER reconciliation_match_writer_guard BEFORE INSERT OR DELETE OR UPDATE ON public."ReconciliationMatch" FOR EACH ROW EXECUTE FUNCTION billing.trust_writer_guard('telvyn_recon_fn');

-- ============================ 6. FA006 split ==================================
-- ALLOWED prepaid.funding.* only from telvyn_ledger_fn, ALLOWED bank_recon.* only from
-- telvyn_recon_fn (or the table owner, i.e. migrations); each owner audits only its domain.
CREATE OR REPLACE FUNCTION "billing"."financial_audit_funding_guard"()
  RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF NEW."decision" = 'ALLOWED'::public."FinancialAuditDecision"
     AND pg_catalog.pg_get_userbyid((SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID)) <> current_user
     AND ((starts_with(NEW."operation", 'prepaid.funding.') AND current_user <> 'telvyn_ledger_fn')
       OR (starts_with(NEW."operation", 'bank_recon.') AND current_user <> 'telvyn_recon_fn')) THEN
    RAISE EXCEPTION 'ALLOWED funding and reconciliation audit events are written only by their definer functions' USING ERRCODE = 'FA006';
  END IF;
  IF current_user = 'telvyn_ledger_fn' AND NOT starts_with(NEW."operation", 'prepaid.funding.') THEN
    RAISE EXCEPTION 'the funding functions audit their own operations only' USING ERRCODE = 'FA006';
  END IF;
  IF current_user = 'telvyn_recon_fn' AND NOT starts_with(NEW."operation", 'bank_recon.') THEN
    RAISE EXCEPTION 'the reconciliation functions audit their own operations only' USING ERRCODE = 'FA006';
  END IF;
  RETURN NEW;
END
$fn$;

-- ============================ 7. telvyn_ledger_fn leaves reconciliation ========
REVOKE ALL ON public."BankReceivingAccount", public."BankStatementImport", public."BankTransaction",
              public."ReconciliationMatch", public."ReconciliationException" FROM telvyn_ledger_fn;

-- ============================ 8. close =========================================
REVOKE CREATE ON SCHEMA "billing" FROM telvyn_recon_fn;

-- ============================ 9. assertions ====================================
DO $$
DECLARE
  v int; v_sig text; v_txt text; v_t text; r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('billing.bank_recon_account_decide(uuid,uuid,uuid,uuid,uuid,text,text,text)', 'eca978e8041481cff7f57c7a659a2fd2', 'telvyn_finance'),
    ('billing.bank_recon_account_propose(uuid,uuid,uuid,uuid,"Currency",text,text,integer)', 'd0fcd50c51b790cdc22b94bb6214fae0', 'telvyn_finance'),
    ('billing.bank_recon_account_read(uuid,uuid,uuid)', 'dbe054185292bc891cc8d01eb6d93873', 'telvyn_app'),
    ('billing.bank_recon_accounts_read(uuid,uuid)', '50b3d85b4649c9ebbf00e1028f49e669', 'telvyn_app'),
    ('billing.bank_recon_audit_required()', '1de03a980c4b9bf3d4ff4b15784fb304', 'telvyn_migrator'),
    ('billing.bank_recon_candidates_read(uuid,uuid,uuid)', '520e7c5edcc862dc0b0d8e7c781cc9a5', 'telvyn_app'),
    ('billing.bank_recon_exception_decide(uuid,uuid,uuid,uuid,uuid,text,text,text)', '2a8470cd704321afc199413826f6678e', 'telvyn_finance'),
    ('billing.bank_recon_exception_open(uuid,uuid,text,uuid,uuid,text)', 'ce0f21f510fadf23928028775fcb4a1c', 'telvyn_finance'),
    ('billing.bank_recon_exception_propose(uuid,uuid,uuid,uuid,uuid,text)', '1b71d808d1bfcb22647723ff5ffc6256', 'telvyn_finance'),
    ('billing.bank_recon_exceptions_read(uuid,uuid,text,text,uuid,uuid,integer)', '27a6d423565f930bc597c1d749dced68', 'telvyn_app'),
    ('billing.bank_recon_fundings_read(uuid,uuid,"Currency",text,uuid,uuid,integer)', 'c9f36dd3367f50c63847ec9b387701ee', 'telvyn_app'),
    ('billing.bank_recon_history_read(uuid,uuid,uuid,uuid,integer)', '8bc726a62ba3362518cc9c0c6bf5a399', 'telvyn_app'),
    ('billing.bank_recon_import(uuid,uuid,uuid,text,text,jsonb,bigint,bigint)', '6c5abd530632d09df8375f75dad4409c', 'telvyn_finance'),
    ('billing.bank_recon_imports_read(uuid,uuid,uuid,uuid,uuid,integer)', '8a24adc8eab97448448075f6f3b1fb93', 'telvyn_app'),
    ('billing.bank_recon_match_decide(uuid,uuid,uuid,uuid,uuid,text,text,text)', 'e06765c922e98a04556189fc6408e589', 'telvyn_finance'),
    ('billing.bank_recon_match_propose(uuid,uuid,uuid,uuid,uuid,uuid,text)', '90422d6d6fcdc31167e0654af1a624e0', 'telvyn_finance'),
    ('billing.bank_recon_matches_read(uuid,uuid,text,uuid,uuid,integer)', '51819373f4e40442a4f92b8b725062ea', 'telvyn_app'),
    ('billing.bank_recon_reopen_decide(uuid,uuid,uuid,uuid,uuid,text,text,text)', 'aef403aee3c0e43f881585ae7eb49a2a', 'telvyn_finance'),
    ('billing.bank_recon_reopen_propose(uuid,uuid,uuid,uuid,uuid,text)', 'bdc0d608f93b97b6a96f43c7a93074f4', 'telvyn_finance'),
    ('billing.bank_recon_summary_read(uuid,uuid)', 'e5a76b4ec879559c608a45c6dd08067b', 'telvyn_app'),
    ('billing.bank_recon_transactions_read(uuid,uuid,uuid,"Currency",uuid,text,uuid,uuid,integer)', '5e7e629a2a46891d993e5625d752aced', 'telvyn_app')
  ) AS x(sig, src_md5, grantees) LOOP
    SELECT count(*) INTO v FROM pg_proc p
     WHERE p.oid = to_regprocedure(r.sig) AND p.prosecdef AND p.proowner = 'telvyn_recon_fn'::regrole
       AND md5(p.prosrc) = r.src_md5 AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig);
    IF v <> 1 THEN RAISE EXCEPTION 'ASSERT: % not re-created byte-for-byte under telvyn_recon_fn', r.sig; END IF;
    SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
      FROM pg_proc p, aclexplode(p.proacl) a
     WHERE p.oid = to_regprocedure(r.sig) AND a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner;
    IF v_txt IS DISTINCT FROM r.grantees THEN RAISE EXCEPTION 'ASSERT: % EXECUTE grantees %', r.sig, v_txt; END IF;
  END LOOP;
  -- Writers keep lock_timeout 2s; readers keep jit = off and STABLE.
  SELECT count(*) INTO v FROM pg_proc p WHERE p.proowner = 'telvyn_recon_fn'::regrole AND p.provolatile = 'v'
     AND 'lock_timeout=2s' = ANY (p.proconfig);
  IF v <> 10 THEN RAISE EXCEPTION 'ASSERT: % writers with lock_timeout 2s (expected 10)', v; END IF;
  SELECT count(*) INTO v FROM pg_proc p WHERE p.proowner = 'telvyn_recon_fn'::regrole AND p.provolatile = 's'
     AND 'jit=off' = ANY (p.proconfig);
  IF v <> 10 THEN RAISE EXCEPTION 'ASSERT: % readers with jit=off (expected 10)', v; END IF;
  IF (SELECT count(*) FROM pg_proc WHERE proowner = 'telvyn_recon_fn'::regrole) <> 21
     OR EXISTS (SELECT 1 FROM pg_proc p WHERE p.proname LIKE 'bank\_recon\_%' AND p.prosecdef
                  AND p.proowner = 'telvyn_ledger_fn'::regrole) THEN
    RAISE EXCEPTION 'ASSERT: reconciliation definer ownership incomplete';
  END IF;
  -- R1 by privilege: telvyn_recon_fn cannot write the ledger, funding, balances or identity.
  FOREACH v_t IN ARRAY ARRAY['LedgerTransaction', 'LedgerLeg', 'LedgerAccount', 'LedgerPostingAuthorization',
                             'PrepaidFundingRequest', 'BillingAccount', 'BillingAccountTransition', 'IdempotencyKey',
                             'StepUpGrant', 'StepUpConfirmation', 'Session', 'User', 'Membership', 'Tenant',
                             'FinancialPermissionAssignment', 'FinancialPermissionPolicy', 'FinancialOperation'] LOOP
    IF has_table_privilege('telvyn_recon_fn', format('public.%I', v_t), 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR has_any_column_privilege('telvyn_recon_fn', format('public.%I', v_t), 'INSERT,UPDATE,REFERENCES') THEN
      RAISE EXCEPTION 'ASSERT: telvyn_recon_fn may write %', v_t;
    END IF;
  END LOOP;
  IF has_column_privilege('telvyn_recon_fn', 'public."User"', 'passwordHash', 'SELECT')
     OR has_column_privilege('telvyn_recon_fn', 'public."User"', 'mfaSecretEnc', 'SELECT') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_recon_fn may read credential columns';
  END IF;
  IF has_table_privilege('telvyn_recon_fn', 'public."FinancialAuditEvent"', 'UPDATE,DELETE,TRUNCATE')
     OR has_any_column_privilege('telvyn_recon_fn', 'public."FinancialAuditEvent"', 'UPDATE') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_recon_fn may change audit rows';
  END IF;
  -- telvyn_ledger_fn holds nothing on the reconciliation tables any more.
  FOREACH v_t IN ARRAY ARRAY['BankReceivingAccount', 'BankStatementImport', 'BankTransaction', 'ReconciliationMatch',
                             'ReconciliationException'] LOOP
    IF has_table_privilege('telvyn_ledger_fn', format('public.%I', v_t), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
       OR has_any_column_privilege('telvyn_ledger_fn', format('public.%I', v_t), 'SELECT,INSERT,UPDATE') THEN
      RAISE EXCEPTION 'ASSERT: telvyn_ledger_fn still holds a privilege on %', v_t;
    END IF;
    SELECT count(*) INTO v FROM pg_trigger t
     WHERE t.tgrelid = format('public.%I', v_t)::regclass AND NOT t.tgisinternal AND t.tgname LIKE '%\_writer\_guard'
       AND t.tgfoid = 'billing.trust_writer_guard()'::regprocedure AND encode(t.tgargs, 'escape') = 'telvyn_recon_fn\000';
    IF v <> 1 THEN RAISE EXCEPTION 'ASSERT: % writer guard must name telvyn_recon_fn', v_t; END IF;
    SELECT count(*) INTO v FROM pg_trigger t
     WHERE t.tgrelid = format('public.%I', v_t)::regclass AND NOT t.tgisinternal AND t.tgname LIKE '%\_audit\_required'
       AND t.tgdeferrable AND t.tginitdeferred AND t.tgfoid = 'billing.bank_recon_audit_required()'::regprocedure;
    IF v <> 1 THEN RAISE EXCEPTION 'ASSERT: % deferred RC090 trigger missing', v_t; END IF;
  END LOOP;
  IF has_function_privilege('telvyn_ledger_fn', 'billing.bank_recon_actor_hold(uuid,uuid,text,text)', 'EXECUTE')
     OR NOT has_function_privilege('telvyn_recon_fn', 'billing.bank_recon_actor_hold(uuid,uuid,text,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'ASSERT: bank_recon_actor_hold EXECUTE must move to telvyn_recon_fn';
  END IF;
  IF has_schema_privilege('telvyn_recon_fn', 'billing', 'CREATE') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_recon_fn kept CREATE on schema billing';
  END IF;
  FOREACH v_t IN ARRAY ARRAY['telvyn_app', 'telvyn_finance', 'telvyn_authn'] LOOP
    IF pg_has_role(v_t, 'telvyn_recon_fn', 'MEMBER') THEN
      RAISE EXCEPTION 'ASSERT: % is a member of telvyn_recon_fn', v_t;
    END IF;
  END LOOP;
  SELECT encode(t.tgargs, 'escape') INTO v_txt FROM pg_trigger t
   WHERE t.tgrelid = 'public."FinancialAuditEvent"'::regclass AND t.tgname = 'financial_audit_event_writer_guard';
  IF v_txt IS DISTINCT FROM E'telvyn_finance\\000telvyn_ledger_fn\\000telvyn_recon_fn\\000' THEN
    RAISE EXCEPTION 'ASSERT: FinancialAuditEvent writer guard arguments %', v_txt;
  END IF;
END
$$;
