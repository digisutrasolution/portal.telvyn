-- =============================================================================
-- Phase 13-3E follow-up: reconciliation readers compute the bank-transaction state
-- set-based (ADR-0028 R16 / performance).
--
-- Found by the 13-3E performance check: billing.bank_recon_transactions_read and
-- billing.bank_recon_summary_read called billing.bank_recon_bank_state(id) once per bank
-- transaction. That function (and the bank_recon_bank_explained it calls) carries
-- SET search_path, so PostgreSQL never inlines it: every row paid two function calls and
-- their planning. Measured on ~5,000 transactions: transactions_read with a state filter
-- 7.3 s, summary_read 2.9-4.9 s.
--
-- This migration re-creates both readers with the state rule INLINED as index-backed
-- EXISTS predicates - the same predicates, in the same order, as bank_recon_bank_state /
-- bank_recon_bank_explained (which stay the canonical definition, unchanged). Arguments,
-- return types, authorization (financial_read_authorize: billing.recon.read, PLATFORM),
-- filters, order, limits and grants are unchanged (CREATE OR REPLACE by the owner keeps
-- the ACL). Before finishing, the migration proves that the inlined rule equals
-- bank_recon_bank_state for every existing bank transaction.
-- Additive: migration 40 stays as applied. Runs as telvyn_migrator inside the migration
-- window (scripts/db/ledger-migration-pre.sql).
-- =============================================================================

DO $$
BEGIN
  IF NOT pg_has_role(current_user, 'telvyn_ledger_fn', 'SET') THEN
    RAISE EXCEPTION 'migration window not open - run scripts/db/ledger-migration-pre.sql first';
  END IF;
  IF to_regprocedure('billing.bank_recon_transactions_read(uuid,uuid,uuid,"Currency",uuid,text,uuid,uuid,integer)') IS NULL OR to_regprocedure('billing.bank_recon_summary_read(uuid,uuid)') IS NULL
     OR to_regprocedure('billing.bank_recon_bank_state(uuid)') IS NULL THEN
    RAISE EXCEPTION 'migration order is broken';
  END IF;
END
$$;

GRANT CREATE ON SCHEMA "billing" TO telvyn_ledger_fn;
SET LOCAL ROLE telvyn_ledger_fn;

CREATE OR REPLACE FUNCTION "billing"."bank_recon_transactions_read"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_receiving_account_id uuid, p_currency public."Currency",
    p_import_id uuid, p_state text, p_bank_transaction_id uuid, p_cursor uuid, p_limit integer)
  RETURNS TABLE (id uuid, import_id uuid, receiving_account_id uuid, account_hint text, currency public."Currency",
                 row_number integer, direction text, amount_micros bigint, bank_transaction_ref text, bank_reference text,
                 bank_reference_normalized text, booking_date date, value_date date, description text, identity_key text,
                 state text, live_match_id uuid, live_match_status text, unresolved_exception_count bigint,
                 created_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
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
$fn$;

CREATE OR REPLACE FUNCTION "billing"."bank_recon_summary_read"(p_actor_user_id uuid, p_actor_tenant_id uuid)
  RETURNS TABLE (currency public."Currency", receiving_account_count bigint,
                 imported_credit_count bigint, imported_credit_micros numeric,
                 reconciled_count bigint, reconciled_micros numeric,
                 match_proposed_count bigint, match_proposed_micros numeric,
                 explained_count bigint, explained_micros numeric,
                 referred_count bigint, referred_micros numeric,
                 exception_receipt_count bigint, exception_receipt_micros numeric,
                 unmatched_receipt_count bigint, unmatched_receipt_micros numeric,
                 unmatched_receipt_aged_0_7 bigint, unmatched_receipt_aged_8_30 bigint, unmatched_receipt_aged_over_30 bigint,
                 oldest_unmatched_receipt_days integer,
                 excluded_debit_count bigint, excluded_debit_micros numeric,
                 posted_funding_count bigint, posted_funding_micros numeric,
                 reconciled_funding_count bigint, reconciled_funding_micros numeric,
                 unreconciled_funding_count bigint, unreconciled_funding_micros numeric,
                 oldest_unreconciled_funding_days integer,
                 unresolved_exception_count bigint, oldest_unresolved_exception_days integer,
                 cash_clearing_balance_micros numeric,
                 coverage_from date, coverage_to date)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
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
$fn$;

-- Still as the owner (the only role that may execute bank_recon_bank_state): the inlined
-- rule equals the canonical function for every existing bank transaction.
DO $$
DECLARE
  v_n bigint;
BEGIN
  SELECT count(*) INTO v_n FROM public."BankTransaction" b
   WHERE (CASE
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
             ELSE 'UNMATCHED' END) IS DISTINCT FROM "billing"."bank_recon_bank_state"(b."id");
  IF v_n <> 0 THEN
    RAISE EXCEPTION 'ASSERT: inlined bank state differs from bank_recon_bank_state for % transaction(s)', v_n;
  END IF;
END
$$;

RESET ROLE;
REVOKE CREATE ON SCHEMA "billing" FROM telvyn_ledger_fn;

DO $$
DECLARE
  v_txt text;
  v_sig text;
BEGIN
  FOREACH v_sig IN ARRAY ARRAY['billing.bank_recon_transactions_read(uuid,uuid,uuid,"Currency",uuid,text,uuid,uuid,integer)', 'billing.bank_recon_summary_read(uuid,uuid)'] LOOP
    SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
      FROM pg_proc p, aclexplode(p.proacl) a
     WHERE p.oid = to_regprocedure(v_sig) AND a.privilege_type = 'EXECUTE';
    IF v_txt IS DISTINCT FROM 'telvyn_app,telvyn_ledger_fn' THEN
      RAISE EXCEPTION 'ASSERT: % EXECUTE grantees changed: %', v_sig, coalesce(v_txt, '<none>');
    END IF;
    SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = to_regprocedure(v_sig);
    IF v_txt NOT LIKE '%financial_read_authorize%' OR v_txt LIKE '%bank_recon_bank_state%' THEN
      RAISE EXCEPTION 'ASSERT: % must stay authorized and must not call bank_recon_bank_state per row', v_sig;
    END IF;
    IF pg_get_userbyid((SELECT proowner FROM pg_proc WHERE oid = to_regprocedure(v_sig))) <> 'telvyn_ledger_fn' THEN
      RAISE EXCEPTION 'ASSERT: % must stay owned by telvyn_ledger_fn', v_sig;
    END IF;
  END LOOP;
  IF has_schema_privilege('telvyn_ledger_fn', 'billing', 'CREATE') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_ledger_fn must not keep CREATE on billing';
  END IF;
END
$$;
