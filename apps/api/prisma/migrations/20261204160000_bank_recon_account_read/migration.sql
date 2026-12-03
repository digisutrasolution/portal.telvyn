-- =============================================================================
-- Phase 13-3E follow-up: by-id receiving-account reader (ADR-0028 R9 / R15, addendum A10).
--
-- Found by the 13-3E regression: billing.bank_recon_accounts_read returns at most 200
-- receiving accounts (bounded list, ordered by currency and age), and the API answered
-- GET /receiving-accounts/{id} by searching that list. Once verify-clean held 241
-- accounts, newer accounts fell outside the bound and a valid id was answered 404.
--
-- New reader billing.bank_recon_account_read(actor, tenant, account id): the same
-- columns, authorization (financial_read_authorize: billing.recon.read, PLATFORM) and
-- aggregates as the list, for exactly one account, without JIT (migration 45 rule).
-- EXECUTE telvyn_app only. The list keeps its documented 200-row bound. Additive. Runs as
-- telvyn_migrator inside the migration window (scripts/db/ledger-migration-pre.sql).
-- =============================================================================

DO $$
BEGIN
  IF NOT pg_has_role(current_user, 'telvyn_ledger_fn', 'SET') THEN
    RAISE EXCEPTION 'migration window not open - run scripts/db/ledger-migration-pre.sql first';
  END IF;
  IF to_regprocedure('billing.bank_recon_accounts_read(uuid,uuid)') IS NULL
     OR to_regprocedure('billing.bank_recon_account_read(uuid,uuid,uuid)') IS NOT NULL THEN
    RAISE EXCEPTION 'migration order is broken';
  END IF;
END
$$;

GRANT CREATE ON SCHEMA "billing" TO telvyn_ledger_fn;
SET LOCAL ROLE telvyn_ledger_fn;

CREATE FUNCTION "billing"."bank_recon_account_read"(p_actor_user_id uuid, p_actor_tenant_id uuid, p_account_id uuid)
  RETURNS TABLE (id uuid, status text, currency public."Currency", label text, account_hint text,
                 ledger_account_id uuid, ledger_account_code text, value_date_window_days integer, details_hash text,
                 proposed_by_user_id uuid, decided_by_user_id uuid, decision_reason_code text, decided_at timestamptz,
                 created_at timestamptz, import_count bigint, coverage_from date, coverage_to date,
                 latest_import_at timestamptz, latest_bank_closing_micros bigint)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET jit = off AS $fn$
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
$fn$;
REVOKE ALL ON FUNCTION "billing"."bank_recon_account_read"(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "billing"."bank_recon_account_read"(uuid, uuid, uuid) TO telvyn_app;

RESET ROLE;
REVOKE CREATE ON SCHEMA "billing" FROM telvyn_ledger_fn;

DO $$
DECLARE
  v_txt text;
BEGIN
  SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
    FROM pg_proc p, aclexplode(p.proacl) a
   WHERE p.oid = 'billing.bank_recon_account_read(uuid,uuid,uuid)'::regprocedure AND a.privilege_type = 'EXECUTE';
  IF v_txt IS DISTINCT FROM 'telvyn_app,telvyn_ledger_fn' THEN
    RAISE EXCEPTION 'ASSERT: bank_recon_account_read EXECUTE grantees: %', coalesce(v_txt, '<none>');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'billing.bank_recon_account_read(uuid,uuid,uuid)'::regprocedure AND p.prosecdef
                   AND pg_get_userbyid(p.proowner) = 'telvyn_ledger_fn'
                   AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig) AND 'jit=off' = ANY (p.proconfig)
                   AND p.prosrc LIKE '%financial_read_authorize%') THEN
    RAISE EXCEPTION 'ASSERT: bank_recon_account_read must be an authorized, hardened definer owned by telvyn_ledger_fn';
  END IF;
  IF has_function_privilege('telvyn_finance', 'billing.bank_recon_account_read(uuid,uuid,uuid)'::regprocedure, 'EXECUTE')
     OR has_function_privilege('telvyn_authn', 'billing.bank_recon_account_read(uuid,uuid,uuid)'::regprocedure, 'EXECUTE') THEN
    RAISE EXCEPTION 'ASSERT: only telvyn_app may execute bank_recon_account_read';
  END IF;
  IF has_schema_privilege('telvyn_ledger_fn', 'billing', 'CREATE') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_ledger_fn must not keep CREATE on billing';
  END IF;
END
$$;
