-- =============================================================================
-- Phase 13-3E follow-up: reconciliation readers run without JIT compilation
-- (ADR-0028 R15, addendum A7).
--
-- Found by the 13-3E regression: once verify-clean held ~15,000 bank transactions,
-- billing.bank_recon_summary_read exceeded the 5 s read statement timeout. EXPLAIN
-- (ANALYZE) showed 4.67 s total of which 4.38 s was JIT compilation (265 functions,
-- inlining + optimization): the planner's cost estimate for the per-row EXISTS state
-- rule crosses jit_above_cost / jit_optimize_above_cost / jit_inline_above_cost while
-- the actual work is ~0.3 s. JIT pays off only for long analytical queries; these are
-- bounded OLTP reads, so every reconciliation reader now carries SET jit = off.
-- Only the function configuration changes (ALTER FUNCTION ... SET by the owner): body,
-- arguments, results, authorization, owner and ACL are untouched.
-- Additive: earlier migrations stay as applied. Runs as telvyn_migrator inside the
-- migration window (scripts/db/ledger-migration-pre.sql).
-- =============================================================================

DO $$
DECLARE
  v_sig text;
BEGIN
  IF NOT pg_has_role(current_user, 'telvyn_ledger_fn', 'SET') THEN
    RAISE EXCEPTION 'migration window not open - run scripts/db/ledger-migration-pre.sql first';
  END IF;
  FOREACH v_sig IN ARRAY ARRAY[
    'billing.bank_recon_accounts_read(uuid,uuid)',
    'billing.bank_recon_imports_read(uuid,uuid,uuid,uuid,uuid,integer)',
    'billing.bank_recon_transactions_read(uuid,uuid,uuid,"Currency",uuid,text,uuid,uuid,integer)',
    'billing.bank_recon_fundings_read(uuid,uuid,"Currency",text,uuid,uuid,integer)',
    'billing.bank_recon_candidates_read(uuid,uuid,uuid)',
    'billing.bank_recon_matches_read(uuid,uuid,text,uuid,uuid,integer)',
    'billing.bank_recon_exceptions_read(uuid,uuid,text,text,uuid,uuid,integer)',
    'billing.bank_recon_summary_read(uuid,uuid)',
    'billing.bank_recon_history_read(uuid,uuid,uuid,uuid,integer)'] LOOP
    IF to_regprocedure(v_sig) IS NULL THEN
      RAISE EXCEPTION 'migration order is broken: % missing', v_sig;
    END IF;
  END LOOP;
END
$$;

SET LOCAL ROLE telvyn_ledger_fn;
ALTER FUNCTION "billing"."bank_recon_accounts_read"(uuid,uuid) SET jit = off;
ALTER FUNCTION "billing"."bank_recon_imports_read"(uuid,uuid,uuid,uuid,uuid,integer) SET jit = off;
ALTER FUNCTION "billing"."bank_recon_transactions_read"(uuid,uuid,uuid,"Currency",uuid,text,uuid,uuid,integer) SET jit = off;
ALTER FUNCTION "billing"."bank_recon_fundings_read"(uuid,uuid,"Currency",text,uuid,uuid,integer) SET jit = off;
ALTER FUNCTION "billing"."bank_recon_candidates_read"(uuid,uuid,uuid) SET jit = off;
ALTER FUNCTION "billing"."bank_recon_matches_read"(uuid,uuid,text,uuid,uuid,integer) SET jit = off;
ALTER FUNCTION "billing"."bank_recon_exceptions_read"(uuid,uuid,text,text,uuid,uuid,integer) SET jit = off;
ALTER FUNCTION "billing"."bank_recon_summary_read"(uuid,uuid) SET jit = off;
ALTER FUNCTION "billing"."bank_recon_history_read"(uuid,uuid,uuid,uuid,integer) SET jit = off;
RESET ROLE;

DO $$
DECLARE
  v_sig text;
  v_txt text;
BEGIN
  FOREACH v_sig IN ARRAY ARRAY[
    'billing.bank_recon_accounts_read(uuid,uuid)',
    'billing.bank_recon_imports_read(uuid,uuid,uuid,uuid,uuid,integer)',
    'billing.bank_recon_transactions_read(uuid,uuid,uuid,"Currency",uuid,text,uuid,uuid,integer)',
    'billing.bank_recon_fundings_read(uuid,uuid,"Currency",text,uuid,uuid,integer)',
    'billing.bank_recon_candidates_read(uuid,uuid,uuid)',
    'billing.bank_recon_matches_read(uuid,uuid,text,uuid,uuid,integer)',
    'billing.bank_recon_exceptions_read(uuid,uuid,text,text,uuid,uuid,integer)',
    'billing.bank_recon_summary_read(uuid,uuid)',
    'billing.bank_recon_history_read(uuid,uuid,uuid,uuid,integer)'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig) AND p.prosecdef
                     AND pg_get_userbyid(p.proowner) = 'telvyn_ledger_fn'
                     AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig) AND 'jit=off' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'ASSERT: % must be owned by telvyn_ledger_fn, hardened and run with jit=off', v_sig;
    END IF;
    SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
      FROM pg_proc p, aclexplode(p.proacl) a
     WHERE p.oid = to_regprocedure(v_sig) AND a.privilege_type = 'EXECUTE';
    IF v_txt IS DISTINCT FROM 'telvyn_app,telvyn_ledger_fn' THEN
      RAISE EXCEPTION 'ASSERT: % EXECUTE grantees changed: %', v_sig, coalesce(v_txt, '<none>');
    END IF;
  END LOOP;
END
$$;
