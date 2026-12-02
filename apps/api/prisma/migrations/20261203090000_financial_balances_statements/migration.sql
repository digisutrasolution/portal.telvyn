-- =============================================================================
-- Phase 13-3D: financial balances, transaction history and on-demand statements
-- (ADR-0027; implements the ADR-0022 BA-12 balance and statement functions that S8 deferred).
--
-- Read-only. Balances are computed on read from committed ledger legs. There is no
-- projection, cache, wallet table or index.
--
-- Adds:
--   - one governed permission policy row, `billing.balance.read`;
--   - five SECURITY DEFINER STABLE read functions. They are owned by telvyn_ledger_fn,
--     EXECUTE goes to telvyn_app only, and each is authorized through
--     billing.financial_read_authorize (S8).
--
-- No table, column, index or existing row is changed. Runs as telvyn_migrator inside
-- the migration window (scripts/db/ledger-migration-pre.sql).
-- =============================================================================

-- ============================ 0. preconditions ================================
DO $$
BEGIN
  IF current_setting('server_version_num')::int < 180000 THEN
    RAISE EXCEPTION '13-3D requires PostgreSQL 18+';
  END IF;
  IF NOT pg_has_role(current_user, 'telvyn_ledger_fn', 'SET') THEN
    RAISE EXCEPTION 'migration window not open - run scripts/db/ledger-migration-pre.sql first';
  END IF;
  IF to_regprocedure('billing.financial_read_authorize(uuid,uuid,text,text,integer)') IS NULL
     OR to_regprocedure('billing.prepaid_funding_request_approve(uuid,uuid,uuid,uuid,uuid,text)') IS NULL THEN
    RAISE EXCEPTION 'migration order is broken';
  END IF;
END
$$;

-- ============================ A. governed read key ============================
-- Separate from billing.account.read ("no balances"), so existing holders do not
-- silently gain balance visibility. The Permission row comes from the catalogue seed.
INSERT INTO "FinancialPermissionPolicy" ("permissionKey", "allowedTenantTypes", "grantPath")
VALUES ('billing.balance.read', ARRAY['PLATFORM', 'RESELLER', 'CUSTOMER']::"TenantType"[], 'GOVERNED');

GRANT CREATE ON SCHEMA "billing" TO telvyn_ledger_fn;
SET LOCAL ROLE telvyn_ledger_fn;

-- ============================ B. balances per billing account =================
-- One row per visible billing account (keyset on id DESC, like S8). For a PREPAID
-- account the row includes:
--   - its customer_funds ledger account;
--   - the raw signed balance (sum of committed legs, debit positive, numeric -> text);
--   - the number of transactions and the latest effective time.
-- An account without a ledger account (POSTPAID) has NULL balance columns, never zero.
-- Pending funding (PENDING, unexpired requests; never part of a balance) is returned
-- on PLATFORM scope only.
CREATE FUNCTION "billing"."billing_account_balances_read"(
    p_actor_user_id      uuid,
    p_actor_tenant_id    uuid,
    p_scope              text,
    p_tenant_id          uuid,
    p_currency           public."Currency",
    p_billing_account_id uuid,
    p_cursor             uuid,
    p_limit              integer)
  RETURNS TABLE (billing_account_id uuid, tenant_id uuid, account_number text, label text,
                 currency public."Currency", mode public."BillingMode", status public."BillingAccountStatus",
                 ledger_account_id uuid, ledger_account_code text, normal_balance public."LedgerNormalBalance",
                 raw_balance_micros text, entry_count bigint, last_effective_at timestamptz,
                 pending_count bigint, pending_amount_minor text)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
#variable_conflict use_column
DECLARE
  v_tenant uuid;
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.balance.read', p_scope, p_limit);
  IF p_limit IS NULL THEN
    RAISE EXCEPTION 'financial read: limit is required' USING ERRCODE = 'RD003';
  END IF;
  IF p_scope = 'TENANT' THEN
    IF p_tenant_id IS NOT NULL THEN
      RAISE EXCEPTION 'financial read: tenant filter is platform-only' USING ERRCODE = 'RD002';
    END IF;
    v_tenant := p_actor_tenant_id;
  ELSE
    v_tenant := p_tenant_id; -- NULL = all tenants (platform only)
  END IF;
  RETURN QUERY
    SELECT b."id", b."tenantId", b."accountNumber", b."label", b."currency", b."mode", b."status",
           a."id", a."code", a."normalBalance",
           s.raw::text, s.cnt, s.last_eff,
           CASE WHEN p_scope = 'PLATFORM' THEN p.cnt END,
           CASE WHEN p_scope = 'PLATFORM' THEN p.amt::text END
      FROM public."BillingAccount" b
      LEFT JOIN public."LedgerAccount" a
        ON a."billingAccountId" = b."id" AND a."tenantId" = b."tenantId" AND starts_with(a."code", 'customer_funds:')
      LEFT JOIN LATERAL (
        SELECT COALESCE(SUM(l."amountMicros"), 0) AS raw,
               COUNT(DISTINCT l."transactionId") AS cnt,
               MAX(t."effectiveAt") AS last_eff
          FROM public."LedgerLeg" l
          JOIN public."LedgerTransaction" t ON t."id" = l."transactionId"
         WHERE l."accountId" = a."id") s ON a."id" IS NOT NULL
      LEFT JOIN LATERAL (
        SELECT COUNT(*) AS cnt, COALESCE(SUM(f."amountMinor"), 0) AS amt
          FROM public."PrepaidFundingRequest" f
         WHERE f."billingAccountId" = b."id" AND f."status" = 'PENDING' AND f."expiresAt" > now()) p
        ON p_scope = 'PLATFORM'
     WHERE (v_tenant IS NULL OR b."tenantId" = v_tenant)
       AND (p_currency IS NULL OR b."currency" = p_currency)
       AND (p_billing_account_id IS NULL OR b."id" = p_billing_account_id)
       AND (p_cursor IS NULL OR b."id" < p_cursor)
     ORDER BY b."id" DESC
     LIMIT p_limit;
END
$fn$;

-- ============================ C. transaction history ==========================
-- The transactions of one billing account's customer_funds ledger account in a
-- half-open period [p_from, p_to), at most 366 days.
--   - Each transaction is one entry: the net of its legs on this account.
--   - Order: (effectiveAt, transaction id), ASC or DESC; the UUIDv7 id breaks ties.
--   - Running balance: the raw balance after the entry, over the account's WHOLE
--     history, independent of the category filter.
--   - Cursor: the id of the last transaction returned; it must be one of this
--     account's transactions, otherwise the page is empty.
--   - Funding request id: PLATFORM scope only.
--   - found = false (one sentinel row) when the billing account is unknown or out of
--     scope. No rows when it is visible but has no ledger account.
CREATE FUNCTION "billing"."billing_account_ledger_entries_read"(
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
  v_ba   uuid;
  v_acct uuid;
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
        FROM txn x),
    cur AS (
      SELECT x.eff AS c_eff, x.id AS c_id FROM txn x WHERE x.id = p_cursor)
    SELECT true, r.id, r.cat, r.op, r.eff, r.rec, r.cur, r.amt::text, r.bal::text,
           f."bankReference",
           CASE WHEN p_scope = 'PLATFORM' THEN f."id" END
      FROM run r
      LEFT JOIN public."PrepaidFundingRequest" f ON f."ledgerTransactionId" = r.id
     WHERE r.eff >= p_from
       AND (p_category IS NULL OR r.cat = p_category)
       AND (p_cursor IS NULL OR EXISTS (
             SELECT 1 FROM cur c
              WHERE (p_order = 'ASC' AND (r.eff, r.id) > (c.c_eff, c.c_id))
                 OR (p_order = 'DESC' AND (r.eff, r.id) < (c.c_eff, c.c_id))))
     ORDER BY CASE WHEN p_order = 'ASC' THEN r.eff END ASC,
              CASE WHEN p_order = 'ASC' THEN r.id END ASC,
              CASE WHEN p_order = 'DESC' THEN r.eff END DESC,
              CASE WHEN p_order = 'DESC' THEN r.id END DESC
     LIMIT p_limit;
END
$fn$;

-- ============================ D. statement summary ============================
-- Opening, debits, credits and closing for [p_from, p_to), over the same per-transaction
-- nets as the history, so that:
--   - opening + debits - credits = closing;
--   - debits - credits = the sum of the period's entries.
-- Credits are returned as a positive magnitude. generated_at = now() (start of the
-- REPEATABLE READ transaction the caller reads the summary and the lines in).
-- found = false: unknown or out of scope. ledger_account_id NULL: no ledger account.
CREATE FUNCTION "billing"."billing_account_statement_read"(
    p_actor_user_id      uuid,
    p_actor_tenant_id    uuid,
    p_scope              text,
    p_billing_account_id uuid,
    p_from               timestamptz,
    p_to                 timestamptz)
  RETURNS TABLE (found boolean, ledger_account_id uuid, currency public."Currency",
                 normal_balance public."LedgerNormalBalance",
                 opening_micros text, debit_micros text, credit_micros text, closing_micros text,
                 entry_count bigint, generated_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
#variable_conflict use_column
DECLARE
  v_ba   uuid;
  v_acct uuid;
  v_cur  public."Currency";
  v_nb   public."LedgerNormalBalance";
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.balance.read', p_scope, NULL);
  IF p_billing_account_id IS NULL OR p_from IS NULL OR p_to IS NULL OR p_to <= p_from
     OR p_to - p_from > interval '366 days' THEN
    RAISE EXCEPTION 'financial read: invalid arguments' USING ERRCODE = 'RD003';
  END IF;
  SELECT b."id", a."id", b."currency", a."normalBalance" INTO v_ba, v_acct, v_cur, v_nb
    FROM public."BillingAccount" b
    LEFT JOIN public."LedgerAccount" a
      ON a."billingAccountId" = b."id" AND a."tenantId" = b."tenantId" AND starts_with(a."code", 'customer_funds:')
   WHERE b."id" = p_billing_account_id
     AND (p_scope = 'PLATFORM' OR b."tenantId" = p_actor_tenant_id);
  IF v_ba IS NULL THEN
    RETURN QUERY SELECT false, NULL::uuid, NULL::public."Currency", NULL::public."LedgerNormalBalance",
                        NULL::text, NULL::text, NULL::text, NULL::text, NULL::bigint, now();
    RETURN;
  END IF;
  IF v_acct IS NULL THEN
    RETURN QUERY SELECT true, NULL::uuid, v_cur, NULL::public."LedgerNormalBalance",
                        NULL::text, NULL::text, NULL::text, NULL::text, NULL::bigint, now();
    RETURN;
  END IF;
  RETURN QUERY
    WITH txn AS (
      SELECT t."effectiveAt" AS eff, SUM(l."amountMicros") AS amt
        FROM public."LedgerLeg" l
        JOIN public."LedgerTransaction" t ON t."id" = l."transactionId"
       WHERE l."accountId" = v_acct AND t."effectiveAt" < p_to
       GROUP BY t."id")
    SELECT true, v_acct, v_cur, v_nb,
           COALESCE(SUM(x.amt) FILTER (WHERE x.eff < p_from), 0)::text,
           COALESCE(SUM(x.amt) FILTER (WHERE x.eff >= p_from AND x.amt > 0), 0)::text,
           (-COALESCE(SUM(x.amt) FILTER (WHERE x.eff >= p_from AND x.amt < 0), 0))::text,
           COALESCE(SUM(x.amt), 0)::text,
           COUNT(*) FILTER (WHERE x.eff >= p_from),
           now()
      FROM txn x;
END
$fn$;

-- ============================ E. one entry (detail) ===========================
-- One transaction of the account's customer_funds ledger account, one row per leg:
--   - TENANT scope: only the account's own leg(s);
--   - PLATFORM scope: the counter legs as well (for example cash_clearing).
-- found = false (one sentinel row) when the account is unknown or out of scope, or the
-- transaction does not touch it.
CREATE FUNCTION "billing"."billing_account_ledger_entry_read"(
    p_actor_user_id      uuid,
    p_actor_tenant_id    uuid,
    p_scope              text,
    p_billing_account_id uuid,
    p_transaction_id     uuid)
  RETURNS TABLE (found boolean, transaction_id uuid, category text, operation text,
                 effective_at timestamptz, recorded_at timestamptz, currency public."Currency",
                 amount_micros text, bank_reference text, value_date date, funding_request_id uuid,
                 leg_account_code text, leg_account_type public."LedgerAccountType",
                 leg_amount_micros text, leg_is_subject boolean)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
#variable_conflict use_column
DECLARE
  v_acct uuid;
  v_net  numeric;
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.balance.read', p_scope, NULL);
  IF p_billing_account_id IS NULL OR p_transaction_id IS NULL THEN
    RAISE EXCEPTION 'financial read: invalid arguments' USING ERRCODE = 'RD003';
  END IF;
  SELECT a."id" INTO v_acct
    FROM public."BillingAccount" b
    JOIN public."LedgerAccount" a
      ON a."billingAccountId" = b."id" AND a."tenantId" = b."tenantId" AND starts_with(a."code", 'customer_funds:')
   WHERE b."id" = p_billing_account_id
     AND (p_scope = 'PLATFORM' OR b."tenantId" = p_actor_tenant_id);
  IF v_acct IS NOT NULL THEN
    SELECT SUM(l."amountMicros") INTO v_net
      FROM public."LedgerLeg" l WHERE l."transactionId" = p_transaction_id AND l."accountId" = v_acct;
  END IF;
  IF v_acct IS NULL OR v_net IS NULL THEN
    RETURN QUERY SELECT false, NULL::uuid, NULL::text, NULL::text, NULL::timestamptz, NULL::timestamptz,
                        NULL::public."Currency", NULL::text, NULL::text, NULL::date, NULL::uuid,
                        NULL::text, NULL::public."LedgerAccountType", NULL::text, NULL::boolean;
    RETURN;
  END IF;
  RETURN QUERY
    SELECT true, t."id",
           CASE WHEN t."operation" = 'prepaid.funding.manual' THEN 'FUNDING' ELSE 'OTHER' END,
           t."operation", t."effectiveAt", t."createdAt", t."currency", v_net::text,
           f."bankReference", f."valueDate",
           CASE WHEN p_scope = 'PLATFORM' THEN f."id" END,
           a."code", a."type", l."amountMicros"::text, (l."accountId" = v_acct)
      FROM public."LedgerTransaction" t
      JOIN public."LedgerLeg" l ON l."transactionId" = t."id"
      JOIN public."LedgerAccount" a ON a."id" = l."accountId"
      LEFT JOIN public."PrepaidFundingRequest" f ON f."ledgerTransactionId" = t."id"
     WHERE t."id" = p_transaction_id
       AND (p_scope = 'PLATFORM' OR l."accountId" = v_acct)
     ORDER BY (l."accountId" = v_acct) DESC, l."id";
END
$fn$;

-- ============================ F. platform ledger balances =====================
-- PLATFORM scope only. Two kinds of row:
--   - PLATFORM_ACCOUNT: every platform-owned ledger account (tenantId NULL, e.g.
--     cash_clearing:<CUR>) with its raw balance;
--   - CUSTOMER_FUNDS_TOTAL: one row per currency with the sum of all customer_funds
--     accounts in that currency. Never aggregated across currencies.
-- Bounded by the chart of accounts and the currency enum, so not paginated.
CREATE FUNCTION "billing"."platform_ledger_balances_read"(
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
               COALESCE(SUM(l."amountMicros"), 0) AS raw, COUNT(l."id") AS cnt, 1::bigint AS accts
          FROM public."LedgerAccount" a
          LEFT JOIN public."LedgerLeg" l ON l."accountId" = a."id"
         WHERE a."tenantId" IS NULL
         GROUP BY a."id"
        UNION ALL
        SELECT 'CUSTOMER_FUNDS_TOTAL'::text, NULL::uuid, 'customer_funds'::text, a."currency",
               'LIABILITY'::public."LedgerAccountType", 'CREDIT'::public."LedgerNormalBalance",
               COALESCE(SUM(l."amountMicros"), 0), COUNT(l."id"), COUNT(DISTINCT a."id")
          FROM public."LedgerAccount" a
          LEFT JOIN public."LedgerLeg" l ON l."accountId" = a."id"
         WHERE a."billingAccountId" IS NOT NULL AND starts_with(a."code", 'customer_funds:')
         GROUP BY a."currency") q
     ORDER BY q.kind DESC, q.cur, q.code;
END
$fn$;

REVOKE ALL ON FUNCTION "billing"."billing_account_balances_read"(uuid, uuid, text, uuid, "Currency", uuid, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."billing_account_ledger_entries_read"(uuid, uuid, text, uuid, timestamptz, timestamptz, text, text, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."billing_account_statement_read"(uuid, uuid, text, uuid, timestamptz, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."billing_account_ledger_entry_read"(uuid, uuid, text, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."platform_ledger_balances_read"(uuid, uuid) FROM PUBLIC;
-- EXECUTE is granted by the owner (an EXECUTE granted before an ownership change would be
-- rewritten; S4 lesson). The functions are created as telvyn_ledger_fn.
GRANT EXECUTE ON FUNCTION "billing"."billing_account_balances_read"(uuid, uuid, text, uuid, "Currency", uuid, uuid, integer) TO telvyn_app;
GRANT EXECUTE ON FUNCTION "billing"."billing_account_ledger_entries_read"(uuid, uuid, text, uuid, timestamptz, timestamptz, text, text, uuid, integer) TO telvyn_app;
GRANT EXECUTE ON FUNCTION "billing"."billing_account_statement_read"(uuid, uuid, text, uuid, timestamptz, timestamptz) TO telvyn_app;
GRANT EXECUTE ON FUNCTION "billing"."billing_account_ledger_entry_read"(uuid, uuid, text, uuid, uuid) TO telvyn_app;
GRANT EXECUTE ON FUNCTION "billing"."platform_ledger_balances_read"(uuid, uuid) TO telvyn_app;
RESET ROLE;
REVOKE CREATE ON SCHEMA "billing" FROM telvyn_ledger_fn;

-- ============================ G. assertions ===================================
DO $$
DECLARE
  v_sig  text;
  v_sigs text[] := ARRAY[
    'billing.billing_account_balances_read(uuid,uuid,text,uuid,"Currency",uuid,uuid,integer)',
    'billing.billing_account_ledger_entries_read(uuid,uuid,text,uuid,timestamp with time zone,timestamp with time zone,text,text,uuid,integer)',
    'billing.billing_account_statement_read(uuid,uuid,text,uuid,timestamp with time zone,timestamp with time zone)',
    'billing.billing_account_ledger_entry_read(uuid,uuid,text,uuid,uuid)',
    'billing.platform_ledger_balances_read(uuid,uuid)'];
  v_p    record;
BEGIN
  FOREACH v_sig IN ARRAY v_sigs LOOP
    SELECT p.prosecdef, p.provolatile, pg_get_userbyid(p.proowner) AS owner, p.proconfig, p.prosrc
      INTO v_p FROM pg_proc p WHERE p.oid = v_sig::regprocedure;
    IF NOT v_p.prosecdef OR v_p.provolatile <> 's' OR v_p.owner <> 'telvyn_ledger_fn'
       OR NOT ('search_path=pg_catalog, pg_temp' = ANY (v_p.proconfig))
       OR v_p.prosrc NOT LIKE '%financial_read_authorize%billing.balance.read%' THEN
      RAISE EXCEPTION 'ASSERT: % must be a STABLE SECURITY DEFINER read owned by telvyn_ledger_fn', v_sig;
    END IF;
    IF NOT has_function_privilege('telvyn_app', v_sig, 'EXECUTE')
       OR has_function_privilege('telvyn_finance', v_sig, 'EXECUTE')
       OR has_function_privilege('telvyn_authn', v_sig, 'EXECUTE')
       OR has_function_privilege('public', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'ASSERT: % EXECUTE must be telvyn_app only', v_sig;
    END IF;
  END LOOP;
  IF has_table_privilege('telvyn_app', 'public."LedgerLeg"', 'SELECT')
     OR has_table_privilege('telvyn_app', 'public."LedgerTransaction"', 'SELECT')
     OR has_table_privilege('telvyn_app', 'public."LedgerAccount"', 'SELECT') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_app must not read ledger tables directly';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "FinancialPermissionPolicy"
                  WHERE "permissionKey" = 'billing.balance.read' AND "grantPath" = 'GOVERNED'
                    AND "allowedTenantTypes" = ARRAY['PLATFORM', 'RESELLER', 'CUSTOMER']::"TenantType"[]) THEN
    RAISE EXCEPTION 'ASSERT: billing.balance.read policy missing';
  END IF;
  IF has_schema_privilege('telvyn_ledger_fn', 'billing', 'CREATE') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_ledger_fn must not keep CREATE on billing';
  END IF;
END
$$;
