-- =============================================================================
-- Phase 13-3F / WS-A — RR-2-AUD-META (2/2): scope of the FA008 operation allow-list.
--
-- 20261210000200 introduced FA008 as billing.financial_audit_finance_allowlist(). Two
-- corrections, made as a new migration because 000200 is immutable once applied:
--
--   1. Network data: the existing CHECK constraints (S5 owner decision O6) already refuse
--      ipAddress / userAgent on every new row for every writer with SQLSTATE 23514. The
--      FA008 duplicate fired first (BEFORE triggers run before CHECKs) and replaced that
--      established error contract, so it is removed. Nothing is weakened: the CHECK stays.
--   2. Ordering: BEFORE triggers fire in name order. "financial_audit_finance_allowlist"
--      sorted before "financial_audit_funding_guard", so a forged ALLOWED
--      prepaid.funding.* / bank_recon.* row was reported as FA008 instead of FA006. The
--      allow-list is renamed financial_audit_operation_allowlist and now fires after
--      the writer guard and FA006.
--   3. test_only.* operations: the financial-audit foundation suite (S2) proves the
--      generic writer (attribution, atomicity, immutability) with the test-only catalogue
--      operation test_only.audit_probe, which belongs to no financial flow, is in no
--      production catalogue (FINANCIAL_AUDIT_OPERATIONS) and is never read as evidence
--      of a financial change. ALLOWED rows from telvyn_finance are now limited to
--      billing_account.provision, billing_account.transition, ledger_context.mint and
--      that reserved test_only. namespace. This is recorded residual RR-2-AUD-TESTOP: an
--      owner decision is needed on whether a production release gate must assert there
--      are zero test_only.* rows, or whether the foundation suite is rewritten so the
--      exception can be removed.
--
-- FA009 (content binding, 000200) is unchanged. Runs as telvyn_migrator inside the
-- migration window (scripts/db/ledger-migration-pre.sql). No row or grant is changed.
-- =============================================================================

DO $$
BEGIN
  IF NOT pg_has_role(current_user, 'telvyn_ledger_fn', 'SET') THEN
    RAISE EXCEPTION 'migration window not open - run scripts/db/ledger-migration-pre.sql first';
  END IF;
  IF to_regprocedure('billing.financial_audit_finance_allowlist()') IS NULL
     OR to_regprocedure('billing.financial_audit_content_bound()') IS NULL
     OR to_regprocedure('billing.financial_audit_operation_allowlist()') IS NOT NULL THEN
    RAISE EXCEPTION 'migration order is broken (20261210000200_financial_audit_content_binding must run first)';
  END IF;
END
$$;

DROP TRIGGER "financial_audit_finance_allowlist" ON public."FinancialAuditEvent";
DROP FUNCTION "billing"."financial_audit_finance_allowlist"();

CREATE FUNCTION "billing"."financial_audit_operation_allowlist"()
  RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF current_user = 'telvyn_finance'
     AND NEW."decision" = 'ALLOWED'::public."FinancialAuditDecision"
     AND NEW."operation" NOT IN ('billing_account.provision', 'billing_account.transition', 'ledger_context.mint')
     AND NOT starts_with(NEW."operation", 'test_only.') THEN
    RAISE EXCEPTION 'the financial service may not record ALLOWED %', NEW."operation" USING ERRCODE = 'FA008';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION "billing"."financial_audit_operation_allowlist"() FROM PUBLIC;
CREATE TRIGGER "financial_audit_operation_allowlist" BEFORE INSERT ON public."FinancialAuditEvent"
  FOR EACH ROW EXECUTE FUNCTION "billing"."financial_audit_operation_allowlist"();

-- ============================ assertions =======================================
DO $$
DECLARE v_txt text;
BEGIN
  IF to_regprocedure('billing.financial_audit_finance_allowlist()') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'financial_audit_finance_allowlist') THEN
    RAISE EXCEPTION 'ASSERT: the 000200 allow-list is still present';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'billing.financial_audit_operation_allowlist()'::regprocedure
                   AND NOT p.prosecdef AND p.proowner = 'telvyn_migrator'::regrole
                   AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig)
                   AND p.prosrc NOT LIKE '%ipAddress%') THEN
    RAISE EXCEPTION 'ASSERT: financial_audit_operation_allowlist must be a hardened invoker function owned by telvyn_migrator';
  END IF;
  FOREACH v_txt IN ARRAY ARRAY['telvyn_app', 'telvyn_authn', 'telvyn_finance', 'public'] LOOP
    IF has_function_privilege(v_txt, 'billing.financial_audit_operation_allowlist()', 'EXECUTE') THEN
      RAISE EXCEPTION 'ASSERT: % may execute the FA008 trigger function', v_txt;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'financial_audit_operation_allowlist'
                   AND tgrelid = 'public."FinancialAuditEvent"'::regclass AND (tgtype & 7) = 7 AND tgenabled = 'O') THEN
    RAISE EXCEPTION 'ASSERT: FA008 trigger missing';
  END IF;
  -- FA006 must be decided before FA008 (BEFORE triggers fire in name order).
  IF 'financial_audit_operation_allowlist' <= 'financial_audit_funding_guard' COLLATE "C"
     OR 'financial_audit_operation_allowlist' <= 'financial_audit_event_writer_guard' COLLATE "C" THEN
    RAISE EXCEPTION 'ASSERT: FA008 must fire after the writer guard and FA006';
  END IF;
END
$$;
