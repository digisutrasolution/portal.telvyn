-- =============================================================================
-- Phase 13-3D follow-up: history cursor resolution and platform entry counts
-- (ADR-0027 D7 / D10, §4F evidence).
--
-- Measured on 20,000 transactions of one account: a history page that has a cursor took
-- 0.84 to 1.06 s, against 79 ms for the first page. The cursor was resolved by a
-- correlated EXISTS over the account's per-transaction CTE, so each candidate row
-- rescanned that CTE.
--
-- This migration resolves the cursor's effectiveAt ONCE into a variable before the main
-- query. Results are unchanged:
--   - the cursor must still be one of this account's transactions with effectiveAt < p_to;
--   - a foreign, unknown or out-of-period cursor still yields an empty page;
--   - order, running balance, masking and authorization are unchanged.
--
-- It also makes platform_ledger_balances_read count TRANSACTIONS (distinct transaction
-- ids) in entry_count, like billing_account_balances_read; migration 38 counted legs there
-- (13-3D security review L2). Balances are unchanged.
--
-- CREATE OR REPLACE keeps the signature, owner (telvyn_ledger_fn) and ACL (EXECUTE
-- telvyn_app only). Additive: migration 38 stays as applied. Runs as telvyn_migrator
-- inside the migration window (scripts/db/ledger-migration-pre.sql).
-- =============================================================================

DO $$
BEGIN
  IF NOT pg_has_role(current_user, 'telvyn_ledger_fn', 'SET') THEN
    RAISE EXCEPTION 'migration window not open - run scripts/db/ledger-migration-pre.sql first';
  END IF;
  IF to_regprocedure('billing.billing_account_ledger_entries_read(uuid,uuid,text,uuid,timestamptz,timestamptz,text,text,uuid,integer)') IS NULL
     OR to_regprocedure('billing.platform_ledger_balances_read(uuid,uuid)') IS NULL THEN
    RAISE EXCEPTION 'migration order is broken';
  END IF;
END
$$;

GRANT CREATE ON SCHEMA "billing" TO telvyn_ledger_fn;
SET LOCAL ROLE telvyn_ledger_fn;

CREATE OR REPLACE FUNCTION "billing"."billing_account_ledger_entries_read"(
    p_actor_user_id      uuid,
    p_actor_tenant_id    uuid,
    p_scope              text,
    p_billing_account_id uuid,
    p_from               timestamptz,
    p_to                 timestamptz,
    p_category           text,
    p_order              text,
    p_cursor             uuid,
    p_limit              integer)
  RETURNS TABLE (found boolean, transaction_id uuid, category text, operation text,
                 effective_at timestamptz, recorded_at timestamptz, currency public."Currency",
                 amount_micros text, running_balance_micros text,
                 bank_reference text, funding_request_id uuid)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
#variable_conflict use_column
DECLARE
  v_ba    uuid;
  v_acct  uuid;
  v_c_eff timestamptz;
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.balance.read', p_scope, p_limit);
  IF p_limit IS NULL OR p_billing_account_id IS NULL
     OR p_from IS NULL OR p_to IS NULL OR p_to <= p_from OR p_to - p_from > interval '366 days'
     OR p_order IS NULL OR p_order NOT IN ('ASC', 'DESC')
     OR (p_category IS NOT NULL AND p_category NOT IN ('FUNDING', 'OTHER')) THEN
    RAISE EXCEPTION 'financial read: invalid arguments' USING ERRCODE = 'RD003';
  END IF;
  SELECT b."id", a."id" INTO v_ba, v_acct
    FROM public."BillingAccount" b
    LEFT JOIN public."LedgerAccount" a
      ON a."billingAccountId" = b."id" AND a."tenantId" = b."tenantId" AND starts_with(a."code", 'customer_funds:')
   WHERE b."id" = p_billing_account_id
     AND (p_scope = 'PLATFORM' OR b."tenantId" = p_actor_tenant_id);
  IF v_ba IS NULL THEN
    RETURN QUERY SELECT false, NULL::uuid, NULL::text, NULL::text, NULL::timestamptz, NULL::timestamptz,
                        NULL::public."Currency", NULL::text, NULL::text, NULL::text, NULL::uuid;
    RETURN;
  END IF;
  IF v_acct IS NULL THEN
    RETURN;
  END IF;
  -- Resolve the cursor once: it must be a transaction with a leg on THIS account, inside
  -- the period's upper bound. Anything else (foreign, unknown, later) is an empty page.
  IF p_cursor IS NOT NULL THEN
    SELECT t."effectiveAt" INTO v_c_eff
      FROM public."LedgerTransaction" t
     WHERE t."id" = p_cursor AND t."effectiveAt" < p_to
       AND EXISTS (SELECT 1 FROM public."LedgerLeg" l WHERE l."transactionId" = t."id" AND l."accountId" = v_acct);
    IF v_c_eff IS NULL THEN
      RETURN;
    END IF;
  END IF;
  RETURN QUERY
    WITH txn AS (
      SELECT t."id" AS id, t."operation" AS op, t."effectiveAt" AS eff, t."createdAt" AS rec,
             t."currency" AS cur, SUM(l."amountMicros") AS amt
        FROM public."LedgerLeg" l
        JOIN public."LedgerTransaction" t ON t."id" = l."transactionId"
       WHERE l."accountId" = v_acct AND t."effectiveAt" < p_to
       GROUP BY t."id"),
    run AS (
      SELECT x.id, x.op, x.eff, x.rec, x.cur, x.amt,
             SUM(x.amt) OVER (ORDER BY x.eff, x.id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS bal,
             CASE WHEN x.op = 'prepaid.funding.manual' THEN 'FUNDING' ELSE 'OTHER' END AS cat
        FROM txn x)
    SELECT true, r.id, r.cat, r.op, r.eff, r.rec, r.cur, r.amt::text, r.bal::text,
           f."bankReference",
           CASE WHEN p_scope = 'PLATFORM' THEN f."id" END
      FROM run r
      LEFT JOIN public."PrepaidFundingRequest" f ON f."ledgerTransactionId" = r.id
     WHERE r.eff >= p_from
       AND (p_category IS NULL OR r.cat = p_category)
       AND (p_cursor IS NULL
            OR (p_order = 'ASC' AND (r.eff, r.id) > (v_c_eff, p_cursor))
            OR (p_order = 'DESC' AND (r.eff, r.id) < (v_c_eff, p_cursor)))
     ORDER BY CASE WHEN p_order = 'ASC' THEN r.eff END ASC,
              CASE WHEN p_order = 'ASC' THEN r.id END ASC,
              CASE WHEN p_order = 'DESC' THEN r.eff END DESC,
              CASE WHEN p_order = 'DESC' THEN r.id END DESC
     LIMIT p_limit;
END
$fn$;

CREATE OR REPLACE FUNCTION "billing"."platform_ledger_balances_read"(
    p_actor_user_id   uuid,
    p_actor_tenant_id uuid)
  RETURNS TABLE (kind text, ledger_account_id uuid, code text, currency public."Currency",
                 type public."LedgerAccountType", normal_balance public."LedgerNormalBalance",
                 raw_balance_micros text, entry_count bigint, account_count bigint)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
#variable_conflict use_column
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.balance.read', 'PLATFORM', NULL);
  RETURN QUERY
    SELECT q.kind, q.id, q.code, q.cur, q.typ, q.nb, q.raw::text, q.cnt, q.accts
      FROM (
        SELECT 'PLATFORM_ACCOUNT'::text AS kind, a."id" AS id, a."code" AS code, a."currency" AS cur,
               a."type" AS typ, a."normalBalance" AS nb,
               COALESCE(SUM(l."amountMicros"), 0) AS raw, COUNT(DISTINCT l."transactionId") AS cnt, 1::bigint AS accts
          FROM public."LedgerAccount" a
          LEFT JOIN public."LedgerLeg" l ON l."accountId" = a."id"
         WHERE a."tenantId" IS NULL
         GROUP BY a."id"
        UNION ALL
        SELECT 'CUSTOMER_FUNDS_TOTAL'::text, NULL::uuid, 'customer_funds'::text, a."currency",
               'LIABILITY'::public."LedgerAccountType", 'CREDIT'::public."LedgerNormalBalance",
               COALESCE(SUM(l."amountMicros"), 0), COUNT(DISTINCT l."transactionId"), COUNT(DISTINCT a."id")
          FROM public."LedgerAccount" a
          LEFT JOIN public."LedgerLeg" l ON l."accountId" = a."id"
         WHERE a."billingAccountId" IS NOT NULL AND starts_with(a."code", 'customer_funds:')
         GROUP BY a."currency") q
     ORDER BY q.kind DESC, q.cur, q.code;
END
$fn$;

RESET ROLE;
REVOKE CREATE ON SCHEMA "billing" FROM telvyn_ledger_fn;

DO $$
DECLARE
  v_sig text;
  v_p   record;
BEGIN
  SELECT prosrc INTO v_sig FROM pg_proc WHERE oid = 'billing.platform_ledger_balances_read(uuid,uuid)'::regprocedure;
  IF v_sig NOT LIKE '%''billing.balance.read'', ''PLATFORM''%' OR v_sig LIKE '%COUNT(l."id")%' THEN
    RAISE EXCEPTION 'ASSERT: platform_ledger_balances_read must stay PLATFORM-only and count transactions';
  END IF;
  FOREACH v_sig IN ARRAY ARRAY[
      'billing.billing_account_ledger_entries_read(uuid,uuid,text,uuid,timestamp with time zone,timestamp with time zone,text,text,uuid,integer)',
      'billing.platform_ledger_balances_read(uuid,uuid)'] LOOP
  SELECT p.prosecdef, p.provolatile, pg_get_userbyid(p.proowner) AS owner, p.proconfig, p.prosrc
    INTO v_p FROM pg_proc p WHERE p.oid = v_sig::regprocedure;
  IF NOT v_p.prosecdef OR v_p.provolatile <> 's' OR v_p.owner <> 'telvyn_ledger_fn'
     OR NOT ('search_path=pg_catalog, pg_temp' = ANY (v_p.proconfig))
     OR v_p.prosrc NOT LIKE '%financial_read_authorize%billing.balance.read%'
     OR (v_sig LIKE 'billing.billing_account_ledger_entries_read%' AND v_p.prosrc NOT LIKE '%SELECT t."effectiveAt" INTO v_c_eff%') THEN
    RAISE EXCEPTION 'ASSERT: % must be a STABLE SECURITY DEFINER read owned by telvyn_ledger_fn (history: resolved cursor)', v_sig;
  END IF;
  IF NOT has_function_privilege('telvyn_app', v_sig, 'EXECUTE')
     OR has_function_privilege('telvyn_finance', v_sig, 'EXECUTE')
     OR has_function_privilege('telvyn_authn', v_sig, 'EXECUTE')
     OR has_function_privilege('public', v_sig, 'EXECUTE') THEN
    RAISE EXCEPTION 'ASSERT: % EXECUTE must be telvyn_app only', v_sig;
  END IF;
  END LOOP;
  IF has_schema_privilege('telvyn_ledger_fn', 'billing', 'CREATE') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_ledger_fn must not keep CREATE on billing';
  END IF;
END
$$;
