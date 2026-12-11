-- =============================================================================
-- Phase 13-3F / WS-A: server-side receiving-account search with keyset pagination
-- (ADR-0028 R9 / R15; consumed by the WS-D searchable receiving-account selector).
--
-- billing.bank_recon_accounts_read returns at most 200 accounts (ordered by currency and
-- age) with per-account import aggregates. A selector needs to find an account by label
-- or last-four hint among any number of accounts and page through the rest.
--
-- New reader billing.bank_recon_accounts_search(actor, tenant, query, currency, status,
-- cursor, limit):
--   * authorization: financial_read_authorize (billing.recon.read, PLATFORM, limit
--     1..101), exactly like the other reconciliation readers;
--   * query: optional, 1..64 characters, no control characters, no leading formula
--     character, no surrounding spaces (bank_recon_safe_text); matched case-insensitively
--     as a plain substring of the label or of the four-character hint (strpos, so % and _
--     are ordinary characters - no pattern injection);
--   * filters: currency, status (PENDING | ACTIVE | REJECTED); anything else is RD002;
--   * keyset pagination on the UUIDv7 id, newest first (id < cursor ORDER BY id DESC),
--     like every other reconciliation list; the API asks for limit + 1;
--   * fixed columns, no fingerprint, no identifier, no aggregates; STABLE, jit = off.
-- Owner telvyn_recon_fn (RECON-OWNER-001), EXECUTE telvyn_app only. Additive. Runs as
-- telvyn_migrator inside the migration window (scripts/db/ledger-migration-pre.sql).
-- =============================================================================

DO $$
BEGIN
  IF NOT pg_has_role(current_user, 'telvyn_recon_fn', 'SET') THEN
    RAISE EXCEPTION 'migration window not open - run scripts/db/ledger-migration-pre.sql first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = to_regprocedure('billing.bank_recon_accounts_read(uuid,uuid)')
                   AND proowner = 'telvyn_recon_fn'::regrole)
     OR to_regprocedure('billing.bank_recon_accounts_search(uuid,uuid,text,"Currency",text,uuid,integer)') IS NOT NULL THEN
    RAISE EXCEPTION 'migration order is broken (20261210000000_recon_owner_role must run first)';
  END IF;
END
$$;

GRANT CREATE ON SCHEMA "billing" TO telvyn_recon_fn;
SET LOCAL ROLE telvyn_recon_fn;

CREATE FUNCTION "billing"."bank_recon_accounts_search"(p_actor_user_id uuid, p_actor_tenant_id uuid, p_query text,
                                                       p_currency public."Currency", p_status text, p_cursor uuid,
                                                       p_limit integer)
  RETURNS TABLE (id uuid, status text, currency public."Currency", label text, account_hint text,
                 ledger_account_code text, value_date_window_days integer, created_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET jit = off AS $fn$
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.read', 'PLATFORM', p_limit);
  IF p_limit IS NULL THEN RAISE EXCEPTION 'financial read: limit is required' USING ERRCODE = 'RD003'; END IF;
  IF (p_query IS NOT NULL AND NOT "billing"."bank_recon_safe_text"(p_query, 64))
     OR (p_status IS NOT NULL AND p_status NOT IN ('PENDING', 'ACTIVE', 'REJECTED')) THEN
    RAISE EXCEPTION 'financial read: invalid search filter' USING ERRCODE = 'RD002';
  END IF;
  RETURN QUERY
    SELECT a."id", a."status", a."currency", a."label", a."accountHint", l."code", a."valueDateWindowDays", a."createdAt"
      FROM public."BankReceivingAccount" a
      JOIN public."LedgerAccount" l ON l."id" = a."ledgerAccountId"
     WHERE (p_currency IS NULL OR a."currency" = p_currency)
       AND (p_status IS NULL OR a."status" = p_status)
       AND (p_query IS NULL
            OR strpos(lower(a."label"), lower(p_query)) > 0
            OR strpos(upper(a."accountHint"), upper(p_query)) > 0)
       AND (p_cursor IS NULL OR a."id" < p_cursor)
     ORDER BY a."id" DESC
     LIMIT p_limit;
END
$fn$;
REVOKE ALL ON FUNCTION "billing"."bank_recon_accounts_search"(uuid, uuid, text, public."Currency", text, uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "billing"."bank_recon_accounts_search"(uuid, uuid, text, public."Currency", text, uuid, integer) TO telvyn_app;

RESET ROLE;
REVOKE CREATE ON SCHEMA "billing" FROM telvyn_recon_fn;

DO $$
DECLARE
  v_txt text;
BEGIN
  SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
    FROM pg_proc p, aclexplode(p.proacl) a
   WHERE p.oid = 'billing.bank_recon_accounts_search(uuid,uuid,text,"Currency",text,uuid,integer)'::regprocedure
     AND a.privilege_type = 'EXECUTE';
  IF v_txt IS DISTINCT FROM 'telvyn_app,telvyn_recon_fn' THEN
    RAISE EXCEPTION 'ASSERT: bank_recon_accounts_search EXECUTE grantees: %', coalesce(v_txt, '<none>');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p
                  WHERE p.oid = 'billing.bank_recon_accounts_search(uuid,uuid,text,"Currency",text,uuid,integer)'::regprocedure
                    AND p.prosecdef AND p.provolatile = 's' AND p.proowner = 'telvyn_recon_fn'::regrole
                    AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig) AND 'jit=off' = ANY (p.proconfig)
                    AND p.prosrc LIKE '%financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, ''billing.recon.read'', ''PLATFORM''%') THEN
    RAISE EXCEPTION 'ASSERT: bank_recon_accounts_search must be an authorized, hardened STABLE definer owned by telvyn_recon_fn';
  END IF;
  IF has_schema_privilege('telvyn_recon_fn', 'billing', 'CREATE') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_recon_fn kept CREATE on schema billing';
  END IF;
END
$$;
