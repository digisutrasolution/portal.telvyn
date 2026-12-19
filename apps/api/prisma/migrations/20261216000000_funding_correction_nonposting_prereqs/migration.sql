-- =============================================================================
-- Step 13 / WS-A — funding reversal and refund: NON-POSTING prerequisites (INERT).
-- ADR-0029 (Proposed; owner decisions D1, D2, D4, D5, D7 recorded 2026-12-14 and D3, D6, D8, D9,
-- D10, D12 recorded 2026-12-19; D11 open) and the ADR-0028 amendment "Non-posting prerequisites"
-- (merged in PR #67; Proposed except E4) N2, N3, N5 and N6.
--
-- Nothing here can post, reverse, refund or move money. No table, row, catalogue
-- operation, permission, grant to a runtime identity or posting path is added or changed.
--
--   N2  At most ONE reversal per original ledger transaction (D1): a unique partial index on
--       "LedgerTransaction"("reversalOfId"). Existing data is checked first; the migration
--       refuses (and changes nothing) if any original already has two reversals.
--   N3  billing.funding_reversal_original_check: the STRUCTURAL eligibility of an original
--       transaction for a future reversal (an APPROVED manual funding of this tenant, billing
--       account and currency, not itself a reversal, not already reversed, exactly the two
--       mirrorable legs). No policy rule: window, account statuses, reconciliation
--       precondition and evidence are the N3b policy part (still blocked on Q12.2, Q3.5 and Q6.3).
--   N5  Separation-of-duty checks per D7: reversal (the funding's requester and approver may
--       not approve its reversal; no self-approval), refund (the checker may not have
--       changed the payout destination), (s1) the DEBIT-statement importer may not propose
--       or decide the settlement, (s2) the refund approver may not be the settlement
--       checker, (s3) the destination-approval maker / checker may not be the refund maker /
--       checker.
--   N6  The four money-moving step-up purposes of the two future operations are registered
--       in billing.step_up_requires_confirmation, so a grant for one of them can only ever
--       be inserted with a same-transaction out-of-band confirmation (SG005). The core
--       digest binding lives in apps/api/src/billing/funding-correction.contract.ts; the
--       final digest fields (reason code, evidence) wait for the Q12.2 evidence mapping. The four purpose names are
--       PROVISIONAL, pending owner confirmation of the ADR-0029 V1 naming.
--
-- Inertness: the N3 / N5 helpers are SECURITY INVOKER functions owned by telvyn_ledger_fn
-- (the owner of the future posting definers), executable only by their owner and by
-- telvyn_migrator (fixture verification), never by a runtime identity; no function calls
-- them. The purposes are NOT public step-up purposes (the authentication service refuses
-- them), so no grant for them can be issued.
--
-- Excluded (blocked): N1 refund_payable account (D11), N3b policy checks, N4 permission
-- rows, N4b names, N7-N11, the FA006 audit-family extension, any posting.
--
-- Runs as telvyn_migrator inside the migration window (scripts/db/ledger-migration-pre.sql).
-- Lock: the unique index build takes a SHARE lock on "LedgerTransaction" (blocks postings for
-- the build); lock_timeout 5s makes a busy table fail fast instead of queueing postings.
-- Rollback: previous release + a forward migration that drops the index and the helpers and
-- restores the two-purpose confirmation set, after proving that no StepUpConfirmation row
-- uses one of the four purposes (see docs/DATABASE.md).
-- =============================================================================

-- ============================ 0. preconditions ================================
DO $$
BEGIN
  IF current_setting('server_version_num')::int < 180000 THEN
    RAISE EXCEPTION 'Step 13 non-posting prerequisites require PostgreSQL 18+';
  END IF;
  IF NOT pg_has_role(current_user, 'telvyn_ledger_fn', 'SET') THEN
    RAISE EXCEPTION 'migration window not open - run scripts/db/ledger-migration-pre.sql first';
  END IF;
  IF to_regprocedure('billing.step_up_requires_confirmation(text)') IS NULL
     OR to_regprocedure('billing.currency_minor_digits("Currency")') IS NULL
     OR to_regclass('public."PrepaidFundingRequest"') IS NULL
     OR to_regclass('public."LedgerTransaction_reversalOfId_one_reversal_key"') IS NOT NULL
     OR to_regprocedure('billing.funding_reversal_original_check(uuid,uuid,uuid,"Currency")') IS NOT NULL THEN
    RAISE EXCEPTION 'migration order is broken (20261201120000_prepaid_manual_funding must run first, once)';
  END IF;
END
$$;

-- ============================ 1. N2: one reversal per original =================
-- Existing data must already satisfy the constraint; nothing is changed to make it so.
DO $$
DECLARE v int;
BEGIN
  SELECT count(*) INTO v FROM (
    SELECT t."reversalOfId" FROM public."LedgerTransaction" t
     WHERE t."reversalOfId" IS NOT NULL GROUP BY t."reversalOfId" HAVING count(*) > 1) d;
  IF v > 0 THEN
    RAISE EXCEPTION '% original ledger transaction(s) already have more than one reversal; the one-reversal index cannot be created (no data was changed)', v;
  END IF;
END
$$;

SET LOCAL lock_timeout = '5s';
CREATE UNIQUE INDEX "LedgerTransaction_reversalOfId_one_reversal_key"
  ON public."LedgerTransaction" ("reversalOfId") WHERE "reversalOfId" IS NOT NULL;

-- ============================ 2. N3 / N5 / N6 (owner telvyn_ledger_fn) =========
GRANT CREATE ON SCHEMA "billing" TO telvyn_ledger_fn;
SET LOCAL ROLE telvyn_ledger_fn;

-- N3. Structural eligibility of an original for a full reversal (D1). Raises; returns
--     nothing when eligible. Not a lock: the unique index above is the concurrency
--     guarantee against a second reversal.
CREATE FUNCTION "billing"."funding_reversal_original_check"(
    p_original_transaction_id uuid, p_tenant_id uuid, p_billing_account_id uuid, p_currency public."Currency")
  RETURNS void LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  t        record;
  q        record;
  ba       record;
  v_micros numeric;
  v_legs   bigint;
  v_clear  bigint;
  v_funds  bigint;
BEGIN
  IF p_original_transaction_id IS NULL OR p_tenant_id IS NULL OR p_billing_account_id IS NULL OR p_currency IS NULL THEN
    RAISE EXCEPTION 'invalid reversal eligibility check' USING ERRCODE = 'FV001';
  END IF;
  SELECT x."id", x."operation", x."ownerTenantId", x."currency", x."reversalOfId" INTO t
    FROM public."LedgerTransaction" x WHERE x."id" = p_original_transaction_id;
  -- Ownership first, and the SAME code for "absent" and "another tenant's": no cross-tenant oracle.
  IF NOT FOUND OR t."ownerTenantId" IS DISTINCT FROM p_tenant_id THEN
    RAISE EXCEPTION 'original ledger transaction not found' USING ERRCODE = 'FV002';
  END IF;
  IF t."reversalOfId" IS NOT NULL THEN
    RAISE EXCEPTION 'a reversal cannot itself be reversed' USING ERRCODE = 'FV003';
  END IF;
  IF t."operation" <> 'prepaid.funding.manual' THEN
    RAISE EXCEPTION 'the original is not a manual prepaid funding' USING ERRCODE = 'FV004';
  END IF;
  IF EXISTS (SELECT 1 FROM public."LedgerTransaction" r WHERE r."reversalOfId" = t."id") THEN
    RAISE EXCEPTION 'the original is already reversed' USING ERRCODE = 'FV005';
  END IF;
  IF t."currency" <> p_currency THEN
    RAISE EXCEPTION 'the original is in another currency' USING ERRCODE = 'FV006';
  END IF;
  SELECT r."status", r."tenantId", r."billingAccountId", r."currency", r."amountMinor" INTO q
    FROM public."PrepaidFundingRequest" r WHERE r."ledgerTransactionId" = t."id";
  IF NOT FOUND OR q."status" <> 'APPROVED' THEN
    RAISE EXCEPTION 'the original was not posted by an approved funding request' USING ERRCODE = 'FV008';
  END IF;
  IF q."tenantId" <> p_tenant_id THEN
    RAISE EXCEPTION 'original ledger transaction not found' USING ERRCODE = 'FV002';
  END IF;
  IF q."currency" <> p_currency THEN
    RAISE EXCEPTION 'the original is in another currency' USING ERRCODE = 'FV006';
  END IF;
  SELECT b."tenantId", b."currency", b."accountNumber" INTO ba
    FROM public."BillingAccount" b WHERE b."id" = p_billing_account_id;
  IF NOT FOUND OR q."billingAccountId" <> p_billing_account_id
     OR ba."tenantId" <> p_tenant_id OR ba."currency" <> p_currency THEN
    RAISE EXCEPTION 'the original funded another billing account' USING ERRCODE = 'FV009';
  END IF;
  -- Exactly the two legs of a manual funding, mirrorable 1:1 for the full amount (D1):
  -- debit platform cash_clearing:<CUR> +A, credit this account's customer_funds -A.
  v_micros := q."amountMinor"::numeric * power(10::numeric, 6 - "billing"."currency_minor_digits"(p_currency));
  SELECT count(*),
         count(*) FILTER (WHERE a."tenantId" IS NULL AND a."billingAccountId" IS NULL
                            AND a."code" = 'cash_clearing:' || p_currency::text AND l."amountMicros" = v_micros),
         count(*) FILTER (WHERE a."tenantId" = p_tenant_id AND a."billingAccountId" = p_billing_account_id
                            AND a."code" = 'customer_funds:' || ba."accountNumber" AND l."amountMicros" = -v_micros)
    INTO v_legs, v_clear, v_funds
    FROM public."LedgerLeg" l JOIN public."LedgerAccount" a ON a."id" = l."accountId"
   WHERE l."transactionId" = t."id";
  IF v_legs <> 2 OR v_clear <> 1 OR v_funds <> 1 THEN
    RAISE EXCEPTION 'the original is not an exact two-leg funding' USING ERRCODE = 'FV010';
  END IF;
END
$fn$;

-- N5 (D7, reversal). The reversal checker differs from its maker and is neither the
-- requester nor the approver of the funding being reversed.
CREATE FUNCTION "billing"."funding_reversal_sod_check"(
    p_original_transaction_id uuid, p_reversal_maker_user_id uuid, p_reversal_checker_user_id uuid)
  RETURNS void LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  q record;
BEGIN
  IF p_original_transaction_id IS NULL OR p_reversal_maker_user_id IS NULL OR p_reversal_checker_user_id IS NULL THEN
    RAISE EXCEPTION 'invalid reversal segregation check' USING ERRCODE = 'FV001';
  END IF;
  IF p_reversal_maker_user_id = p_reversal_checker_user_id THEN
    RAISE EXCEPTION 'the maker cannot approve their own reversal' USING ERRCODE = 'FV020';
  END IF;
  SELECT r."requesterUserId", r."decidedByUserId" INTO q
    FROM public."PrepaidFundingRequest" r
   WHERE r."ledgerTransactionId" = p_original_transaction_id AND r."status" = 'APPROVED';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the original was not posted by an approved funding request' USING ERRCODE = 'FV008';
  END IF;
  IF p_reversal_checker_user_id = q."requesterUserId" OR p_reversal_checker_user_id = q."decidedByUserId" THEN
    RAISE EXCEPTION 'the requester or approver of a funding cannot approve its reversal' USING ERRCODE = 'FV021';
  END IF;
END
$fn$;

-- N5 (D7, refund). The refund checker differs from its maker and has not changed the
-- customer's payout destination (p_destination_changer_user_ids: every user who changed it;
-- empty when none).
CREATE FUNCTION "billing"."refund_sod_check"(
    p_refund_maker_user_id uuid, p_refund_checker_user_id uuid, p_destination_changer_user_ids uuid[])
  RETURNS void LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF p_refund_maker_user_id IS NULL OR p_refund_checker_user_id IS NULL OR p_destination_changer_user_ids IS NULL
     OR array_position(p_destination_changer_user_ids, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'invalid refund segregation check' USING ERRCODE = 'RF001';
  END IF;
  IF p_refund_maker_user_id = p_refund_checker_user_id THEN
    RAISE EXCEPTION 'the maker cannot approve their own refund' USING ERRCODE = 'RF020';
  END IF;
  IF p_refund_checker_user_id = ANY (p_destination_changer_user_ids) THEN
    RAISE EXCEPTION 'a user who changed the payout destination cannot approve the refund' USING ERRCODE = 'RF021';
  END IF;
END
$fn$;

-- N5 (D7 s1, s2). Settlement maker-checker: the importer of the cited DEBIT statement may
-- neither propose nor decide the settlement; the refund approver may not be its checker.
CREATE FUNCTION "billing"."refund_settlement_sod_check"(
    p_statement_importer_user_id uuid, p_settlement_maker_user_id uuid, p_settlement_checker_user_id uuid,
    p_refund_checker_user_id uuid)
  RETURNS void LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF p_statement_importer_user_id IS NULL OR p_settlement_maker_user_id IS NULL
     OR p_settlement_checker_user_id IS NULL OR p_refund_checker_user_id IS NULL THEN
    RAISE EXCEPTION 'invalid settlement segregation check' USING ERRCODE = 'RF001';
  END IF;
  IF p_settlement_maker_user_id = p_settlement_checker_user_id THEN
    RAISE EXCEPTION 'the maker cannot decide their own settlement' USING ERRCODE = 'RF020';
  END IF;
  IF p_statement_importer_user_id IN (p_settlement_maker_user_id, p_settlement_checker_user_id) THEN
    RAISE EXCEPTION 'the importer of the bank statement cannot propose or decide the settlement' USING ERRCODE = 'RF022';
  END IF;
  IF p_refund_checker_user_id = p_settlement_checker_user_id THEN
    RAISE EXCEPTION 'the refund approver cannot be the settlement checker' USING ERRCODE = 'RF023';
  END IF;
END
$fn$;

-- N5 (D7 s3). Destination approval (the D5 exception path) and the refund are decided by
-- four different roles: no destination-approval maker or checker is the refund maker or checker.
CREATE FUNCTION "billing"."refund_destination_sod_check"(
    p_destination_maker_user_id uuid, p_destination_checker_user_id uuid,
    p_refund_maker_user_id uuid, p_refund_checker_user_id uuid)
  RETURNS void LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF p_destination_maker_user_id IS NULL OR p_destination_checker_user_id IS NULL
     OR p_refund_maker_user_id IS NULL OR p_refund_checker_user_id IS NULL THEN
    RAISE EXCEPTION 'invalid destination segregation check' USING ERRCODE = 'RF001';
  END IF;
  IF p_destination_maker_user_id = p_destination_checker_user_id THEN
    RAISE EXCEPTION 'the maker cannot approve their own destination' USING ERRCODE = 'RF020';
  END IF;
  IF p_destination_maker_user_id IN (p_refund_maker_user_id, p_refund_checker_user_id)
     OR p_destination_checker_user_id IN (p_refund_maker_user_id, p_refund_checker_user_id) THEN
    RAISE EXCEPTION 'a destination-approval maker or checker cannot be the refund maker or checker' USING ERRCODE = 'RF024';
  END IF;
END
$fn$;

REVOKE ALL ON FUNCTION "billing"."funding_reversal_original_check"(uuid, uuid, uuid, public."Currency") FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."funding_reversal_sod_check"(uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."refund_sod_check"(uuid, uuid, uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."refund_settlement_sod_check"(uuid, uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."refund_destination_sod_check"(uuid, uuid, uuid, uuid) FROM PUBLIC;
-- Fixture verification only (the schema owner; no application process holds it).
GRANT EXECUTE ON FUNCTION "billing"."funding_reversal_original_check"(uuid, uuid, uuid, public."Currency") TO telvyn_migrator;
GRANT EXECUTE ON FUNCTION "billing"."funding_reversal_sod_check"(uuid, uuid, uuid) TO telvyn_migrator;
GRANT EXECUTE ON FUNCTION "billing"."refund_sod_check"(uuid, uuid, uuid[]) TO telvyn_migrator;
GRANT EXECUTE ON FUNCTION "billing"."refund_settlement_sod_check"(uuid, uuid, uuid, uuid) TO telvyn_migrator;
GRANT EXECUTE ON FUNCTION "billing"."refund_destination_sod_check"(uuid, uuid, uuid, uuid) TO telvyn_migrator;

-- N6. The confirmation-required purposes (ADR-0026 F9) gain the four money-moving purposes
--     of the future reversal and refund operations. Same signature, owner, volatility and
--     EXECUTE grantees; the StepUpConfirmation CHECK and the SG005 grant guard read it.
--     The four names are PROVISIONAL (pending owner confirmation of the ADR-0029 V1 naming).
CREATE OR REPLACE FUNCTION "billing"."step_up_requires_confirmation"(p_purpose text)
  RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT coalesce(p_purpose IN ('prepaid.funding.request', 'prepaid.funding.approve',
                                'prepaid.funding.reverse.request', 'prepaid.funding.reverse.approve',
                                'prepaid.refund.request', 'prepaid.refund.approve'), false)
$fn$;

RESET ROLE;
REVOKE CREATE ON SCHEMA "billing" FROM telvyn_ledger_fn;

-- ============================ 3. assertions ====================================
DO $$
DECLARE
  v_sig text;
  v_txt text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_index ix
                  WHERE ix.indexrelid = 'public."LedgerTransaction_reversalOfId_one_reversal_key"'::regclass
                    AND ix.indrelid = 'public."LedgerTransaction"'::regclass
                    AND ix.indisunique AND ix.indisvalid AND ix.indisready AND ix.indnatts = 1
                    AND pg_get_expr(ix.indpred, ix.indrelid) = '("reversalOfId" IS NOT NULL)') THEN
    RAISE EXCEPTION 'ASSERT: the one-reversal unique partial index is missing or wrong';
  END IF;
  FOREACH v_sig IN ARRAY ARRAY[
      'billing.funding_reversal_original_check(uuid,uuid,uuid,"Currency")',
      'billing.funding_reversal_sod_check(uuid,uuid,uuid)',
      'billing.refund_sod_check(uuid,uuid,uuid[])',
      'billing.refund_settlement_sod_check(uuid,uuid,uuid,uuid)',
      'billing.refund_destination_sod_check(uuid,uuid,uuid,uuid)'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig)
                     AND NOT p.prosecdef AND p.proowner = 'telvyn_ledger_fn'::regrole
                     AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'ASSERT: % must be a SECURITY INVOKER helper of telvyn_ledger_fn with a pinned search_path', v_sig;
    END IF;
    SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
      FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = to_regprocedure(v_sig) AND a.privilege_type = 'EXECUTE';
    IF v_txt IS DISTINCT FROM 'telvyn_ledger_fn,telvyn_migrator' THEN
      RAISE EXCEPTION 'ASSERT: % EXECUTE grantees are %', v_sig, coalesce(v_txt, '<none>');
    END IF;
  END LOOP;
  IF NOT ("billing"."step_up_requires_confirmation"('prepaid.funding.request')
          AND "billing"."step_up_requires_confirmation"('prepaid.funding.approve')
          AND "billing"."step_up_requires_confirmation"('prepaid.funding.reverse.request')
          AND "billing"."step_up_requires_confirmation"('prepaid.funding.reverse.approve')
          AND "billing"."step_up_requires_confirmation"('prepaid.refund.request')
          AND "billing"."step_up_requires_confirmation"('prepaid.refund.approve'))
     OR "billing"."step_up_requires_confirmation"('prepaid.funding.reject')
     OR "billing"."step_up_requires_confirmation"('prepaid.funding.cancel')
     OR "billing"."step_up_requires_confirmation"(NULL) THEN
    RAISE EXCEPTION 'ASSERT: the confirmation-required purpose set is wrong';
  END IF;
  SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
    FROM pg_proc p, aclexplode(p.proacl) a
   WHERE p.oid = 'billing.step_up_requires_confirmation(text)'::regprocedure AND a.privilege_type = 'EXECUTE';
  IF v_txt IS DISTINCT FROM 'telvyn_authn,telvyn_ledger_fn,telvyn_migrator,telvyn_recon_fn' THEN
    RAISE EXCEPTION 'ASSERT: step_up_requires_confirmation EXECUTE grantees changed: %', coalesce(v_txt, '<none>');
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p
              WHERE p.prosrc ~ '(funding_reversal_original_check|funding_reversal_sod_check|refund_sod_check|refund_settlement_sod_check|refund_destination_sod_check)'
                AND p.oid NOT IN (to_regprocedure('billing.funding_reversal_original_check(uuid,uuid,uuid,"Currency")'),
                                  to_regprocedure('billing.funding_reversal_sod_check(uuid,uuid,uuid)'),
                                  to_regprocedure('billing.refund_sod_check(uuid,uuid,uuid[])'),
                                  to_regprocedure('billing.refund_settlement_sod_check(uuid,uuid,uuid,uuid)'),
                                  to_regprocedure('billing.refund_destination_sod_check(uuid,uuid,uuid,uuid)'))) THEN
    RAISE EXCEPTION 'ASSERT: an existing function calls a Step 13 non-posting helper (they must stay inert)';
  END IF;
  IF has_schema_privilege('telvyn_ledger_fn', 'billing', 'CREATE') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_ledger_fn kept CREATE on schema billing';
  END IF;
END
$$;
