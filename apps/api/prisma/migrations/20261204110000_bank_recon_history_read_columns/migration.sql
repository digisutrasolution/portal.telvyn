-- =============================================================================
-- Phase 13-3E follow-up: reconciliation history reads only the audit columns its owner
-- may read (ADR-0028 R12 / R15).
--
-- Found by the 13-3E E2E suite: billing.bank_recon_history_read selected
-- FinancialAuditEvent."stepUpGrantId". Its owner, telvyn_ledger_fn, holds column-level
-- SELECT on FinancialAuditEvent that deliberately EXCLUDES that column (a grant id is
-- never exposed by a read), so every history read failed with 42501. The API view never
-- returned the column.
--
-- This migration re-creates the function without that column. Arguments, authorization
-- (financial_read_authorize: billing.recon.read, PLATFORM), filters, order and the other
-- columns are unchanged. The return type changes, so the function is dropped and
-- re-created by its owner, then EXECUTE is granted to telvyn_app only (as in migration
-- 40). Additive: migration 40 stays as applied. Runs as telvyn_migrator inside the
-- migration window (scripts/db/ledger-migration-pre.sql).
-- =============================================================================

DO $$
BEGIN
  IF NOT pg_has_role(current_user, 'telvyn_ledger_fn', 'SET') THEN
    RAISE EXCEPTION 'migration window not open - run scripts/db/ledger-migration-pre.sql first';
  END IF;
  IF to_regprocedure('billing.bank_recon_history_read(uuid,uuid,uuid,uuid,integer)') IS NULL THEN
    RAISE EXCEPTION 'migration order is broken';
  END IF;
END
$$;

GRANT CREATE ON SCHEMA "billing" TO telvyn_ledger_fn;
SET LOCAL ROLE telvyn_ledger_fn;

DROP FUNCTION "billing"."bank_recon_history_read"(uuid, uuid, uuid, uuid, integer);

CREATE FUNCTION "billing"."bank_recon_history_read"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_entity_id uuid, p_cursor uuid, p_limit integer)
  RETURNS TABLE (id uuid, operation text, decision public."FinancialAuditDecision", actor_user_id uuid, permission text,
                 reason_code text, before jsonb, after jsonb, details jsonb,
                 ledger_transaction_id uuid, correlation_id text, created_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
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
$fn$;

REVOKE ALL ON FUNCTION "billing"."bank_recon_history_read"(uuid, uuid, uuid, uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "billing"."bank_recon_history_read"(uuid, uuid, uuid, uuid, integer) TO telvyn_app;

RESET ROLE;
REVOKE CREATE ON SCHEMA "billing" FROM telvyn_ledger_fn;

DO $$
DECLARE
  v_txt text;
BEGIN
  SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
    FROM pg_proc p, aclexplode(p.proacl) a
   WHERE p.oid = 'billing.bank_recon_history_read(uuid,uuid,uuid,uuid,integer)'::regprocedure
     AND a.privilege_type = 'EXECUTE';
  IF v_txt IS DISTINCT FROM 'telvyn_app,telvyn_ledger_fn' THEN
    RAISE EXCEPTION 'ASSERT: bank_recon_history_read EXECUTE grantees changed: %', coalesce(v_txt, '<none>');
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = 'billing.bank_recon_history_read(uuid,uuid,uuid,uuid,integer)'::regprocedure;
  IF v_txt NOT LIKE '%financial_read_authorize%' OR v_txt LIKE '%stepUpGrantId%' THEN
    RAISE EXCEPTION 'ASSERT: bank_recon_history_read must stay authorized and must not read stepUpGrantId';
  END IF;
  IF has_schema_privilege('telvyn_ledger_fn', 'billing', 'CREATE') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_ledger_fn must not keep CREATE on billing';
  END IF;
END
$$;
