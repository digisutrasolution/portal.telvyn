-- =============================================================================
-- Telvyn — Ledger Foundation schema + privilege DRIFT CHECK (Phase 13-1B+C).
-- Verifies the SEMANTICS (not just names) of the protected ledger objects and
-- fails closed (RAISE → non-zero exit under ON_ERROR_STOP) on any deviation.
-- Implements LF §19 / R6 / slice §24. Read-only (catalog inspection + privilege
-- probes); safe to run on any target after the ledger migration.
--
-- RUN AS: any role that can read the catalogs (the bootstrap admin in CI/dev).
-- =============================================================================

\set ON_ERROR_STOP on
\pset pager off

DO $$
DECLARE
  v int; v2 int; v_txt text; v_bool boolean;
BEGIN
  -- ---- 1. Tables + key columns / NOT NULL / types -------------------------
  FOR v_txt IN SELECT unnest(ARRAY['LedgerAccount','LedgerTransaction','LedgerLeg','IdempotencyKey']) LOOP
    IF to_regclass('public.'||quote_ident(v_txt)) IS NULL THEN
      RAISE EXCEPTION 'DRIFT: table public.% missing', v_txt;
    END IF;
  END LOOP;

  -- amountMicros is BIGINT and NOT NULL
  SELECT count(*) INTO v FROM information_schema.columns
   WHERE table_schema='public' AND table_name='LedgerLeg' AND column_name='amountMicros'
     AND data_type='bigint' AND is_nullable='NO';
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: LedgerLeg.amountMicros must be NOT NULL bigint'; END IF;

  -- timestamptz on ledger timestamps
  SELECT count(*) INTO v FROM information_schema.columns
   WHERE table_schema='public' AND table_name='LedgerTransaction'
     AND column_name IN ('effectiveAt','createdAt') AND data_type='timestamp with time zone';
  IF v <> 2 THEN RAISE EXCEPTION 'DRIFT: LedgerTransaction timestamps must be timestamptz'; END IF;

  -- ---- 2. amount CHECK (non-zero + bounded) -------------------------------
  SELECT count(*) INTO v FROM pg_constraint
   WHERE conname='LedgerLeg_amountMicros_nonzero_bounded_chk' AND contype='c';
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: LedgerLeg amount CHECK constraint missing'; END IF;

  -- ---- 3. FKs are ON DELETE RESTRICT (no cascade of financial history) -----
  SELECT count(*) INTO v FROM pg_constraint
   WHERE contype='f' AND connamespace='public'::regnamespace
     AND conrelid IN ('public."LedgerAccount"'::regclass,'public."LedgerTransaction"'::regclass,
                      'public."LedgerLeg"'::regclass,'public."IdempotencyKey"'::regclass)
     AND confdeltype <> 'r';
  IF v <> 0 THEN RAISE EXCEPTION 'DRIFT: % ledger FK(s) are not ON DELETE RESTRICT', v; END IF;

  -- composite FK (accountId,currency) → LedgerAccount(id,currency)
  SELECT count(*) INTO v FROM pg_constraint
   WHERE conname='LedgerLeg_accountId_currency_fkey' AND contype='f'
     AND array_length(conkey,1)=2;
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: composite currency FK on LedgerLeg missing'; END IF;

  -- ---- 4. NULLS NOT DISTINCT unique indexes -------------------------------
  SELECT bool_and(ix.indnullsnotdistinct) INTO v_bool
    FROM pg_index ix JOIN pg_class c ON c.oid=ix.indexrelid
   WHERE c.relname IN ('LedgerAccount_tenantId_currency_code_key','IdempotencyKey_tenantId_operation_key_key');
  IF v_bool IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'DRIFT: natural-identity unique indexes must be NULLS NOT DISTINCT';
  END IF;
  -- resultTransactionId is UNIQUE
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname='IdempotencyKey_resultTransactionId_key') THEN
    RAISE EXCEPTION 'DRIFT: IdempotencyKey.resultTransactionId unique index missing';
  END IF;

  -- ---- 5. Deferred constraint triggers (deferrable + initially deferred + enabled)
  SELECT count(*) INTO v FROM pg_trigger
   WHERE tgname IN ('ledger_tx_validate','idempotency_complete')
     AND tgdeferrable AND tginitdeferred AND tgenabled='O';
  IF v <> 2 THEN RAISE EXCEPTION 'DRIFT: deferred balancing/completeness triggers missing or not deferred/enabled'; END IF;

  -- ---- 6. Immutability + guard triggers present and ENABLED ---------------
  SELECT count(*) INTO v FROM pg_trigger
   WHERE tgname IN ('ledger_tx_immutable','ledger_leg_immutable','ledger_leg_insert_guard',
                    'ledger_account_guard','idempotency_guard')
     AND tgenabled='O';
  IF v <> 5 THEN RAISE EXCEPTION 'DRIFT: immutability/guard triggers missing or not enabled (found %)', v; END IF;

  -- ---- 7. billing.ledger_post: SECURITY DEFINER, owner, search_path -------
  SELECT count(*) INTO v FROM pg_proc p
    JOIN pg_namespace n ON n.oid=p.pronamespace
    JOIN pg_roles r ON r.oid=p.proowner
   WHERE n.nspname='billing' AND p.proname='ledger_post'
     AND p.prosecdef
     AND r.rolname='telvyn_ledger_fn'
     AND 'search_path=pg_catalog, pg_temp' = ANY(p.proconfig);
  IF v <> 1 THEN
    RAISE EXCEPTION 'DRIFT: billing.ledger_post must be SECURITY DEFINER, owned by telvyn_ledger_fn, hardened search_path';
  END IF;

  -- ---- 8. Function owner role hardening ------------------------------------
  SELECT count(*) INTO v FROM pg_roles
   WHERE rolname='telvyn_ledger_fn'
     AND NOT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls
     AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication;
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: telvyn_ledger_fn must be NOLOGIN/non-super/no-bypassrls/no-create'; END IF;

  -- function owner must not OWN any ledger table (only the function)
  SELECT count(*) INTO v FROM pg_tables
   WHERE schemaname='public' AND tableowner='telvyn_ledger_fn';
  IF v <> 0 THEN RAISE EXCEPTION 'DRIFT: telvyn_ledger_fn must not own tables'; END IF;

  -- ---- 9. Function ACL: PUBLIC EXECUTE revoked; only the financial identity
  -- (and the schema owner for fixtures) may post (ADR-0023 TB-R2) ----
  IF has_function_privilege('public','billing.ledger_post(jsonb)','EXECUTE') THEN
    RAISE EXCEPTION 'DRIFT: PUBLIC must not have EXECUTE on billing.ledger_post';
  END IF;
  SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
    FROM pg_proc p, aclexplode(p.proacl) a
   WHERE p.oid = 'billing.ledger_post(jsonb)'::regprocedure AND a.privilege_type='EXECUTE';
  IF v_txt IS DISTINCT FROM 'telvyn_finance,telvyn_ledger_fn,telvyn_migrator' THEN
    RAISE EXCEPTION 'DRIFT: billing.ledger_post EXECUTE grantees changed (TB-R2): %', coalesce(v_txt,'<none>');
  END IF;

  -- ---- 10. Runtime role has NO direct DML/SELECT on the ledger tables -----
  FOR v_txt IN SELECT unnest(ARRAY['LedgerAccount','LedgerTransaction','LedgerLeg','IdempotencyKey']) LOOP
    IF has_table_privilege('telvyn_app','public.'||quote_ident(v_txt),'SELECT')
       OR has_table_privilege('telvyn_app','public.'||quote_ident(v_txt),'INSERT')
       OR has_table_privilege('telvyn_app','public.'||quote_ident(v_txt),'UPDATE')
       OR has_table_privilege('telvyn_app','public.'||quote_ident(v_txt),'DELETE')
       OR has_table_privilege('telvyn_app','public.'||quote_ident(v_txt),'TRUNCATE') THEN
      RAISE EXCEPTION 'DRIFT: telvyn_app must have NO direct privilege on public.%', v_txt;
    END IF;
  END LOOP;

  -- ---- 11. Function owner DML surface is minimal (no UPDATE/DELETE on history)
  IF has_table_privilege('telvyn_ledger_fn','public."LedgerTransaction"','UPDATE')
     OR has_table_privilege('telvyn_ledger_fn','public."LedgerTransaction"','DELETE')
     OR has_table_privilege('telvyn_ledger_fn','public."LedgerLeg"','UPDATE')
     OR has_table_privilege('telvyn_ledger_fn','public."LedgerLeg"','DELETE') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_ledger_fn must not UPDATE/DELETE posted transactions or legs';
  END IF;

  -- ---- 12. No migrator↔fn membership lingering (deployment cleanup) --------
  SELECT count(*) INTO v FROM pg_auth_members m
    JOIN pg_roles c ON c.oid=m.member JOIN pg_roles p ON p.oid=m.roleid
   WHERE c.rolname='telvyn_migrator' AND p.rolname='telvyn_ledger_fn';
  IF v <> 0 THEN RAISE EXCEPTION 'DRIFT: temporary telvyn_ledger_fn membership for telvyn_migrator still present'; END IF;
END
$$;

\echo 'LEDGER_DRIFT_OK: ledger schema, triggers, function, ownership and privileges verified.'

-- =============================================================================
-- BillingAccount foundation (Phase 13-2B S3; ADR-0022 Amendment 5 BA-01/02/04/
-- 05/06/13, X-1; owner S3 decisions S3-D1..D4 + E). The partial/expression
-- indexes, CHECKs and guard trigger are raw SQL that Prisma's schema-diff cannot
-- see — this block is their drift authority.
-- =============================================================================
DO $$
DECLARE
  v int; v_txt text; v_bool boolean;
BEGIN
  IF to_regclass('public."BillingAccount"') IS NULL THEN
    RAISE EXCEPTION 'DRIFT: table public.BillingAccount missing';
  END IF;

  -- Owner is mandatory; no soft-delete column (X-1).
  SELECT count(*) INTO v FROM information_schema.columns
   WHERE table_schema='public' AND table_name='BillingAccount'
     AND column_name='tenantId' AND is_nullable='NO';
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: BillingAccount.tenantId must be NOT NULL'; END IF;
  SELECT count(*) INTO v FROM information_schema.columns
   WHERE table_schema='public' AND table_name='BillingAccount' AND column_name='deletedAt';
  IF v <> 0 THEN RAISE EXCEPTION 'DRIFT: BillingAccount must not have deletedAt (X-1)'; END IF;

  -- Every FK is ON DELETE RESTRICT; the lineage FK is composite (same tenant).
  SELECT count(*) INTO v FROM pg_constraint
   WHERE contype='f' AND conrelid='public."BillingAccount"'::regclass AND confdeltype <> 'r';
  IF v <> 0 THEN RAISE EXCEPTION 'DRIFT: % BillingAccount FK(s) are not ON DELETE RESTRICT', v; END IF;
  SELECT count(*) INTO v FROM pg_constraint
   WHERE conname='BillingAccount_successorOfId_tenantId_fkey' AND contype='f'
     AND array_length(conkey,1)=2;
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: same-tenant composite lineage FK missing'; END IF;

  -- Unique indexes: plain + composite + the two PARTIAL ones (with predicates).
  FOR v_txt IN SELECT unnest(ARRAY[
      'BillingAccount_accountNumber_key','BillingAccount_id_tenantId_key',
      'BillingAccount_successorOfId_tenantId_key','BillingAccount_tenantId_provisioningKey_key',
      'BillingAccount_tenantId_currency_default_key','BillingAccount_tenantId_label_open_key']) LOOP
    SELECT count(*) INTO v FROM pg_index ix JOIN pg_class c ON c.oid=ix.indexrelid
     WHERE c.relname=v_txt AND ix.indisunique AND ix.indrelid='public."BillingAccount"'::regclass;
    IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: unique index % missing', v_txt; END IF;
  END LOOP;
  SELECT pg_get_indexdef(c.oid) INTO v_txt FROM pg_class c
   WHERE c.relname='BillingAccount_tenantId_currency_default_key';
  IF v_txt NOT LIKE '%("tenantId", currency)%' OR v_txt NOT LIKE '%WHERE ("isDefault" AND%'
     OR v_txt NOT LIKE '%ACTIVE%' OR v_txt NOT LIKE '%SUSPENDED%' THEN
    RAISE EXCEPTION 'DRIFT: default-account partial index definition changed: %', v_txt;
  END IF;
  SELECT pg_get_indexdef(c.oid) INTO v_txt FROM pg_class c
   WHERE c.relname='BillingAccount_tenantId_label_open_key';
  IF v_txt NOT LIKE '%lower(btrim(label))%' OR v_txt NOT LIKE '%WHERE (status <> %CLOSED%' THEN
    RAISE EXCEPTION 'DRIFT: open-label partial index definition changed: %', v_txt;
  END IF;

  -- CHECKs.
  SELECT count(*) INTO v FROM pg_constraint
   WHERE conrelid='public."BillingAccount"'::regclass AND contype='c'
     AND conname IN ('BillingAccount_label_nonblank_chk','BillingAccount_no_self_succession_chk');
  IF v <> 2 THEN RAISE EXCEPTION 'DRIFT: BillingAccount CHECK constraints missing (found %)', v; END IF;

  -- Guard trigger: enabled, BEFORE INSERT OR UPDATE, row-level; function is
  -- SECURITY INVOKER with a hardened search_path.
  SELECT count(*) INTO v FROM pg_trigger
   WHERE tgname='billing_account_guard' AND tgrelid='public."BillingAccount"'::regclass
     AND tgenabled='O' AND (tgtype & 1)=1 AND (tgtype & 2)=2 AND (tgtype & 4)=4 AND (tgtype & 16)=16;
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: billing_account_guard trigger missing, disabled or wrong timing/events'; END IF;
  SELECT count(*) INTO v FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname='billing' AND p.proname='billing_account_guard'
     AND NOT p.prosecdef AND 'search_path=pg_catalog, pg_temp' = ANY(p.proconfig);
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: billing.billing_account_guard must be SECURITY INVOKER with hardened search_path'; END IF;

  -- Runtime role holds NO privilege on BillingAccount in S3 (owner decision E);
  -- PUBLIC holds none either. (S5/S6/S8 will update this expectation.)
  FOR v_txt IN SELECT unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) LOOP
    IF has_table_privilege('telvyn_app','public."BillingAccount"',v_txt) THEN
      RAISE EXCEPTION 'DRIFT: telvyn_app must have NO % privilege on BillingAccount (S3)', v_txt;
    END IF;
  END LOOP;
  SELECT count(*) INTO v FROM information_schema.column_privileges
   WHERE table_schema='public' AND table_name='BillingAccount' AND grantee IN ('telvyn_app','PUBLIC');
  IF v <> 0 THEN RAISE EXCEPTION 'DRIFT: column-level privileges on BillingAccount must not exist in S3'; END IF;
  SELECT count(*) INTO v FROM information_schema.table_privileges
   WHERE table_schema='public' AND table_name='BillingAccount' AND grantee='PUBLIC';
  IF v <> 0 THEN RAISE EXCEPTION 'DRIFT: PUBLIC must have no privilege on BillingAccount'; END IF;
END
$$;

\echo 'BILLING_ACCOUNT_DRIFT_OK: BillingAccount indexes, constraints, guard trigger and privileges verified.'

-- =============================================================================
-- Financial authorization foundation (Phase 13-2B S1; ADR-0022 Amendment 5
-- BA-08/BA-15; owner decisions G1/G2). StepUpGrant CHECKs, guard trigger and the
-- narrow runtime grant are raw SQL — this block is their drift authority.
-- =============================================================================
DO $$
DECLARE
  v int; v_txt text;
BEGIN
  IF to_regclass('public."StepUpGrant"') IS NULL THEN
    RAISE EXCEPTION 'DRIFT: table public.StepUpGrant missing';
  END IF;
  SELECT count(*) INTO v FROM information_schema.columns
   WHERE table_schema='public' AND table_name='User' AND column_name='mfaLastTotpStep';
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: User.mfaLastTotpStep (TOTP replay guard) missing'; END IF;

  -- Grants are evidence: no soft delete/updatedAt; every FK ON DELETE RESTRICT.
  SELECT count(*) INTO v FROM information_schema.columns
   WHERE table_schema='public' AND table_name='StepUpGrant' AND column_name IN ('deletedAt','updatedAt');
  IF v <> 0 THEN RAISE EXCEPTION 'DRIFT: StepUpGrant must not have deletedAt/updatedAt'; END IF;
  SELECT count(*) INTO v FROM pg_constraint
   WHERE contype='f' AND conrelid='public."StepUpGrant"'::regclass AND confdeltype = 'r';
  -- 13-3C (ADR-0026 F9): + confirmationId -> StepUpConfirmation.
  IF v <> 4 THEN RAISE EXCEPTION 'DRIFT: StepUpGrant must have 4 ON DELETE RESTRICT FKs (found %)', v; END IF;

  -- CHECKs: purpose format + 300 s lifetime (owner decision G1).
  SELECT count(*) INTO v FROM pg_constraint
   WHERE conrelid='public."StepUpGrant"'::regclass AND contype='c'
     AND conname IN ('StepUpGrant_purpose_format_chk','StepUpGrant_lifetime_chk');
  IF v <> 2 THEN RAISE EXCEPTION 'DRIFT: StepUpGrant CHECK constraints missing (found %)', v; END IF;
  SELECT pg_get_constraintdef(oid) INTO v_txt FROM pg_constraint WHERE conname='StepUpGrant_lifetime_chk';
  IF v_txt NOT LIKE '%00:05:00%' AND v_txt NOT LIKE '%300 seconds%' THEN
    RAISE EXCEPTION 'DRIFT: StepUpGrant lifetime bound changed: %', v_txt;
  END IF;

  -- Guard trigger: enabled, BEFORE INSERT OR UPDATE, row-level, SECURITY INVOKER.
  SELECT count(*) INTO v FROM pg_trigger
   WHERE tgname='step_up_grant_guard' AND tgrelid='public."StepUpGrant"'::regclass
     AND tgenabled='O' AND (tgtype & 1)=1 AND (tgtype & 2)=2 AND (tgtype & 4)=4 AND (tgtype & 16)=16;
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: step_up_grant_guard trigger missing, disabled or wrong timing/events'; END IF;
  SELECT count(*) INTO v FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname='billing' AND p.proname='step_up_grant_guard'
     AND NOT p.prosecdef AND 'search_path=pg_catalog, pg_temp' = ANY(p.proconfig);
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: billing.step_up_grant_guard must be SECURITY INVOKER with hardened search_path'; END IF;

  -- ADR-0023 TB-R5: the general runtime holds NOTHING; telvyn_authn issues
  -- (SELECT + INSERT); telvyn_finance consumes (SELECT + UPDATE("consumedAt")).
  IF has_any_column_privilege('telvyn_app','public."StepUpGrant"','SELECT')
     OR has_any_column_privilege('telvyn_app','public."StepUpGrant"','INSERT')
     OR has_any_column_privilege('telvyn_app','public."StepUpGrant"','UPDATE')
     OR has_table_privilege('telvyn_app','public."StepUpGrant"','DELETE')
     OR has_table_privilege('telvyn_app','public."StepUpGrant"','TRUNCATE') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_app must hold NO privilege on StepUpGrant (TB-R5)';
  END IF;
  IF NOT has_table_privilege('telvyn_authn','public."StepUpGrant"','SELECT')
     OR NOT has_table_privilege('telvyn_authn','public."StepUpGrant"','INSERT')
     OR has_any_column_privilege('telvyn_authn','public."StepUpGrant"','UPDATE')
     OR has_table_privilege('telvyn_authn','public."StepUpGrant"','DELETE')
     OR has_table_privilege('telvyn_authn','public."StepUpGrant"','TRUNCATE') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_authn must have exactly SELECT + INSERT on StepUpGrant (TB-R5)';
  END IF;
  IF NOT has_table_privilege('telvyn_finance','public."StepUpGrant"','SELECT')
     OR has_any_column_privilege('telvyn_finance','public."StepUpGrant"','INSERT')
     OR has_table_privilege('telvyn_finance','public."StepUpGrant"','DELETE')
     OR has_table_privilege('telvyn_finance','public."StepUpGrant"','TRUNCATE')
     OR has_table_privilege('telvyn_finance','public."StepUpGrant"','UPDATE') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_finance must have SELECT and column UPDATE only on StepUpGrant (TB-R5)';
  END IF;
  SELECT count(*) INTO v FROM information_schema.column_privileges
   WHERE table_schema='public' AND table_name='StepUpGrant' AND grantee='telvyn_finance'
     AND privilege_type='UPDATE';
  IF v <> 1 OR NOT has_column_privilege('telvyn_finance','public."StepUpGrant"','consumedAt','UPDATE') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_finance must have UPDATE on StepUpGrant."consumedAt" ONLY (found % column grants)', v;
  END IF;
  SELECT count(*) INTO v FROM information_schema.table_privileges
   WHERE table_schema='public' AND table_name='StepUpGrant' AND grantee='PUBLIC';
  IF v <> 0 THEN RAISE EXCEPTION 'DRIFT: PUBLIC must have no privilege on StepUpGrant'; END IF;

  -- wallet.credit is retired (BA-08): no permission row, hence no grant.
  SELECT count(*) INTO v FROM public."Permission" WHERE "key"='wallet.credit';
  IF v <> 0 THEN RAISE EXCEPTION 'DRIFT: retired permission wallet.credit still present'; END IF;
END
$$;

\echo 'FINANCIAL_AUTHZ_DRIFT_OK: StepUpGrant constraints, guard trigger, runtime grant and wallet.credit retirement verified.'

-- =============================================================================
-- Financial audit foundation (Phase 13-2B S2; ADR-0022 Amendment 5 BA-14; owner
-- decisions F1-F7). FinancialAuditEvent CHECKs, guard triggers and the
-- append-only runtime grant are raw SQL - this block is their drift authority.
-- =============================================================================
DO $$
DECLARE
  v int; v_txt text;
BEGIN
  IF to_regclass('public."FinancialAuditEvent"') IS NULL THEN
    RAISE EXCEPTION 'DRIFT: table public.FinancialAuditEvent missing';
  END IF;

  -- Evidence: no soft delete/updatedAt; all 6 FKs ON DELETE RESTRICT + ON UPDATE RESTRICT.
  SELECT count(*) INTO v FROM information_schema.columns
   WHERE table_schema='public' AND table_name='FinancialAuditEvent' AND column_name IN ('deletedAt','updatedAt');
  IF v <> 0 THEN RAISE EXCEPTION 'DRIFT: FinancialAuditEvent must not have deletedAt/updatedAt'; END IF;
  SELECT count(*) INTO v FROM pg_constraint
   WHERE contype='f' AND conrelid='public."FinancialAuditEvent"'::regclass
     AND confdeltype='r' AND confupdtype='r';
  IF v <> 6 THEN RAISE EXCEPTION 'DRIFT: FinancialAuditEvent must have 6 RESTRICT/RESTRICT FKs (found %)', v; END IF;
  -- Same-tenant account attribution (F4): composite FK (billingAccountId, tenantId).
  SELECT count(*) INTO v FROM pg_constraint
   WHERE conname='FinancialAuditEvent_billingAccountId_tenantId_fkey' AND contype='f'
     AND confrelid='public."BillingAccount"'::regclass AND array_length(conkey,1)=2;
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: composite BillingAccount FK (billingAccountId, tenantId) missing'; END IF;

  -- CHECKs: identifier formats, correlation length, metadata shape (F1/F5/F7).
  SELECT count(*) INTO v FROM pg_constraint
   WHERE conrelid='public."FinancialAuditEvent"'::regclass AND contype='c'
     AND conname IN ('FinancialAuditEvent_operation_format_chk','FinancialAuditEvent_permission_format_chk',
                     'FinancialAuditEvent_reason_code_format_chk','FinancialAuditEvent_correlation_id_len_chk',
                     'FinancialAuditEvent_before_shape_chk','FinancialAuditEvent_after_shape_chk',
                     'FinancialAuditEvent_details_shape_chk');
  IF v <> 7 THEN RAISE EXCEPTION 'DRIFT: FinancialAuditEvent CHECK constraints missing (found % of 7)', v; END IF;
  SELECT prosrc INTO v_txt FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname='billing' AND p.proname='financial_audit_json_ok' AND p.provolatile='i';
  IF v_txt IS NULL OR v_txt NOT LIKE '%4096%' OR v_txt NOT LIKE '%<= 50%' THEN
    RAISE EXCEPTION 'DRIFT: billing.financial_audit_json_ok missing, not IMMUTABLE, or bounds changed';
  END IF;

  -- Guard triggers: row BEFORE INSERT/UPDATE/DELETE + statement BEFORE TRUNCATE, enabled.
  SELECT count(*) INTO v FROM pg_trigger
   WHERE tgname='financial_audit_event_guard' AND tgrelid='public."FinancialAuditEvent"'::regclass
     AND tgenabled='O' AND (tgtype & 1)=1 AND (tgtype & 2)=2 AND (tgtype & 4)=4 AND (tgtype & 8)=8 AND (tgtype & 16)=16;
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: financial_audit_event_guard trigger missing, disabled or wrong timing/events'; END IF;
  SELECT count(*) INTO v FROM pg_trigger
   WHERE tgname='financial_audit_event_no_truncate' AND tgrelid='public."FinancialAuditEvent"'::regclass
     AND tgenabled='O' AND (tgtype & 1)=0 AND (tgtype & 2)=2 AND (tgtype & 32)=32;
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: financial_audit_event_no_truncate trigger missing, disabled or wrong timing'; END IF;
  SELECT count(*) INTO v FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname='billing' AND p.proname IN ('financial_audit_event_guard','financial_audit_json_ok')
     AND NOT p.prosecdef AND 'search_path=pg_catalog, pg_temp' = ANY(p.proconfig);
  IF v <> 2 THEN RAISE EXCEPTION 'DRIFT: financial audit functions must be SECURITY INVOKER with hardened search_path'; END IF;

  -- ADR-0023 TB-R6: the general runtime holds NOTHING; telvyn_finance has INSERT
  -- only (no SELECT - S5 O7 - no UPDATE/DELETE/TRUNCATE, no column grants).
  IF has_any_column_privilege('telvyn_app','public."FinancialAuditEvent"','SELECT')
     OR has_any_column_privilege('telvyn_app','public."FinancialAuditEvent"','INSERT')
     OR has_any_column_privilege('telvyn_app','public."FinancialAuditEvent"','UPDATE')
     OR has_table_privilege('telvyn_app','public."FinancialAuditEvent"','DELETE')
     OR has_table_privilege('telvyn_app','public."FinancialAuditEvent"','TRUNCATE') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_app must hold NO privilege on FinancialAuditEvent (TB-R6)';
  END IF;
  IF NOT has_table_privilege('telvyn_finance','public."FinancialAuditEvent"','INSERT') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_finance must have INSERT on FinancialAuditEvent (TB-R6)';
  END IF;
  IF has_any_column_privilege('telvyn_finance','public."FinancialAuditEvent"','SELECT')
     OR has_any_column_privilege('telvyn_finance','public."FinancialAuditEvent"','UPDATE')
     OR has_table_privilege('telvyn_finance','public."FinancialAuditEvent"','DELETE')
     OR has_table_privilege('telvyn_finance','public."FinancialAuditEvent"','TRUNCATE')
     OR has_any_column_privilege('telvyn_authn','public."FinancialAuditEvent"','INSERT') THEN
    RAISE EXCEPTION 'DRIFT: FinancialAuditEvent runtime privileges widened (TB-R6)';
  END IF;
  SELECT count(*) INTO v FROM information_schema.table_privileges
   WHERE table_schema='public' AND table_name='FinancialAuditEvent' AND grantee='PUBLIC';
  IF v <> 0 THEN RAISE EXCEPTION 'DRIFT: PUBLIC must have no privilege on FinancialAuditEvent'; END IF;
END
$$;

\echo 'FINANCIAL_AUDIT_DRIFT_OK: FinancialAuditEvent constraints, guard triggers and append-only runtime grant verified.'

-- =============================================================================
-- Chart of Accounts foundation (Phase 13-2B S4; ADR-0022 Amendment 5 BA-10; owner
-- decisions D1-D6). The CHECKs, partial expression unique index, link guard and
-- the restricted account-opening function are raw SQL - this block is their
-- drift authority. S4 is INERT: the runtime role must NOT execute the function.
-- =============================================================================
DO $$
DECLARE
  v int; v_txt text;
  fn constant text := 'billing.ledger_account_open(uuid,uuid,"Currency",text)';
BEGIN
  -- Link column: nullable uuid (NULL for platform / pre-S4 accounts).
  SELECT count(*) INTO v FROM information_schema.columns
   WHERE table_schema='public' AND table_name='LedgerAccount' AND column_name='billingAccountId'
     AND data_type='uuid' AND is_nullable='YES';
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: LedgerAccount.billingAccountId must be a nullable uuid'; END IF;

  -- Composite same-tenant + same-currency FK, RESTRICT/RESTRICT, onto the
  -- (id, tenantId, currency) unique identity of BillingAccount.
  SELECT count(*) INTO v FROM pg_constraint
   WHERE conname='LedgerAccount_billingAccountId_tenantId_currency_fkey' AND contype='f'
     AND conrelid='public."LedgerAccount"'::regclass AND confrelid='public."BillingAccount"'::regclass
     AND array_length(conkey,1)=3 AND confdeltype='r' AND confupdtype='r';
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: composite LedgerAccount -> BillingAccount FK missing or not RESTRICT/RESTRICT'; END IF;
  SELECT count(*) INTO v FROM pg_index ix JOIN pg_class c ON c.oid=ix.indexrelid
   WHERE c.relname='BillingAccount_id_tenantId_currency_key' AND ix.indisunique
     AND ix.indrelid='public."BillingAccount"'::regclass;
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: unique BillingAccount(id, tenantId, currency) missing'; END IF;

  -- CHECKs: link needs a tenant (MATCH SIMPLE bypass closed); approved taxonomy
  -- shape; reserved prefix. All must be validated.
  SELECT count(*) INTO v FROM pg_constraint
   WHERE conrelid='public."LedgerAccount"'::regclass AND contype='c' AND convalidated
     AND conname IN ('LedgerAccount_billing_link_tenant_chk','LedgerAccount_billing_link_taxonomy_chk',
                     'LedgerAccount_customer_funds_reserved_chk');
  IF v <> 3 THEN RAISE EXCEPTION 'DRIFT: LedgerAccount S4 CHECK constraints missing or not validated (found % of 3)', v; END IF;
  SELECT pg_get_constraintdef(oid) INTO v_txt FROM pg_constraint WHERE conname='LedgerAccount_billing_link_taxonomy_chk';
  IF v_txt NOT LIKE '%customer_funds:%' OR v_txt NOT LIKE '%LIABILITY%' OR v_txt NOT LIKE '%CREDIT%' THEN
    RAISE EXCEPTION 'DRIFT: approved taxonomy CHECK changed: %', v_txt;
  END IF;
  SELECT pg_get_constraintdef(oid) INTO v_txt FROM pg_constraint WHERE conname='LedgerAccount_billing_link_tenant_chk';
  IF v_txt NOT LIKE '%"billingAccountId" IS NULL%' OR v_txt NOT LIKE '%"tenantId" IS NOT NULL%' THEN
    RAISE EXCEPTION 'DRIFT: link-requires-tenant CHECK changed: %', v_txt;
  END IF;

  -- One account per (BillingAccount, taxonomy): partial expression unique index.
  SELECT pg_get_indexdef(c.oid) INTO v_txt FROM pg_class c JOIN pg_index ix ON ix.indexrelid=c.oid
   WHERE c.relname='LedgerAccount_billingAccountId_taxonomy_key' AND ix.indisunique;
  IF v_txt IS NULL OR v_txt NOT LIKE '%split_part(code, %'
     OR v_txt NOT LIKE '%WHERE ("billingAccountId" IS NOT NULL)%' THEN
    RAISE EXCEPTION 'DRIFT: per-account taxonomy unique index missing or changed: %', coalesce(v_txt,'<none>');
  END IF;

  -- Link guard: enabled, row-level BEFORE INSERT OR UPDATE, SECURITY INVOKER.
  SELECT count(*) INTO v FROM pg_trigger
   WHERE tgname='ledger_account_link_guard' AND tgrelid='public."LedgerAccount"'::regclass
     AND tgenabled='O' AND (tgtype & 1)=1 AND (tgtype & 2)=2 AND (tgtype & 4)=4 AND (tgtype & 16)=16;
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: ledger_account_link_guard trigger missing, disabled or wrong timing/events'; END IF;
  SELECT count(*) INTO v FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname='billing' AND p.proname='ledger_account_link_guard'
     AND NOT p.prosecdef AND 'search_path=pg_catalog, pg_temp' = ANY(p.proconfig);
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: billing.ledger_account_link_guard must be SECURITY INVOKER with hardened search_path'; END IF;
  -- The pre-existing identity guard is still in force (LG011 not weakened).
  SELECT count(*) INTO v FROM pg_trigger
   WHERE tgname='ledger_account_guard' AND tgrelid='public."LedgerAccount"'::regclass AND tgenabled='O';
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: ledger_account_guard trigger missing or disabled'; END IF;

  -- Opening function: SECURITY DEFINER, owner telvyn_ledger_fn, hardened path,
  -- no dynamic SQL; PUBLIC and the runtime role cannot execute it (inert S4).
  SELECT count(*) INTO v FROM pg_proc p
    JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_roles r ON r.oid=p.proowner
   WHERE n.nspname='billing' AND p.proname='ledger_account_open' AND p.prosecdef
     AND r.rolname='telvyn_ledger_fn' AND 'search_path=pg_catalog, pg_temp' = ANY(p.proconfig)
     AND p.prosrc !~* '\mexecute\M' AND p.prosrc !~* '\mformat\s*\(';
  IF v <> 1 THEN
    RAISE EXCEPTION 'DRIFT: billing.ledger_account_open must be SECURITY DEFINER, owned by telvyn_ledger_fn, hardened search_path, no dynamic SQL';
  END IF;
  IF has_function_privilege('public', fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'DRIFT: PUBLIC must not have EXECUTE on billing.ledger_account_open';
  END IF;
  IF has_function_privilege('telvyn_app', fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_app must NOT have EXECUTE on billing.ledger_account_open in S4 (inert until S5)';
  END IF;
  -- Exactly one explicit grantee: telvyn_migrator (table owner; privilege-neutral
  -- verification path). Any other grantee is drift.
  SELECT string_agg(a.grantee::regrole::text, ',' ORDER BY a.grantee::regrole::text) INTO v_txt
    FROM pg_proc p, aclexplode(p.proacl) a
   WHERE p.oid = to_regprocedure(fn) AND a.privilege_type='EXECUTE'
     AND a.grantee <> p.proowner;
  IF v_txt IS DISTINCT FROM 'telvyn_migrator' THEN
    RAISE EXCEPTION 'DRIFT: billing.ledger_account_open EXECUTE grantees changed: %', coalesce(v_txt,'<none>');
  END IF;

  -- Function-owner privileges are minimal and column-scoped.
  IF has_table_privilege('telvyn_ledger_fn','public."LedgerAccount"','INSERT')
     OR has_table_privilege('telvyn_ledger_fn','public."LedgerAccount"','UPDATE')
     OR has_table_privilege('telvyn_ledger_fn','public."LedgerAccount"','DELETE')
     OR has_table_privilege('telvyn_ledger_fn','public."LedgerAccount"','TRUNCATE') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_ledger_fn must hold no table-level INSERT/UPDATE/DELETE/TRUNCATE on LedgerAccount';
  END IF;
  SELECT string_agg(column_name::text, ',' ORDER BY column_name::text) INTO v_txt
    FROM information_schema.column_privileges
   WHERE table_schema='public' AND table_name='LedgerAccount' AND grantee='telvyn_ledger_fn'
     AND privilege_type='INSERT';
  IF v_txt IS DISTINCT FROM 'billingAccountId,code,currency,name,normalBalance,tenantId,type' THEN
    RAISE EXCEPTION 'DRIFT: telvyn_ledger_fn LedgerAccount INSERT columns changed: %', coalesce(v_txt,'<none>');
  END IF;
  FOR v_txt IN SELECT unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) LOOP
    IF has_table_privilege('telvyn_ledger_fn','public."BillingAccount"',v_txt) THEN
      RAISE EXCEPTION 'DRIFT: telvyn_ledger_fn must hold no table-level % on BillingAccount', v_txt;
    END IF;
  END LOOP;
  SELECT string_agg(privilege_type::text||':'||column_name::text, ',' ORDER BY privilege_type::text, column_name::text) INTO v_txt
    FROM information_schema.column_privileges
   WHERE table_schema='public' AND table_name='BillingAccount' AND grantee='telvyn_ledger_fn';
  -- S4 set, extended by S5 (provisioning INSERT columns + replay/conflict reads)
  -- and S6 (lifecycle: status/updatedAt UPDATE, statusChangedAt read; Amendment 6).
  IF v_txt IS DISTINCT FROM 'INSERT:accountNumber,INSERT:currency,INSERT:isDefault,INSERT:label,INSERT:mode,INSERT:provisionedByUserId,INSERT:provisioningFingerprint,INSERT:provisioningKey,INSERT:tenantId,INSERT:updatedAt,SELECT:accountNumber,SELECT:createdAt,SELECT:currency,SELECT:id,SELECT:isDefault,SELECT:label,SELECT:mode,SELECT:provisionedByUserId,SELECT:provisioningFingerprint,SELECT:provisioningKey,SELECT:status,SELECT:statusChangedAt,SELECT:tenantId,UPDATE:status,UPDATE:statusChangedAt,UPDATE:updatedAt' THEN
    RAISE EXCEPTION 'DRIFT: telvyn_ledger_fn BillingAccount column privileges changed: %', coalesce(v_txt,'<none>');
  END IF;
END
$$;

\echo 'CHART_OF_ACCOUNTS_DRIFT_OK: LedgerAccount link, constraints, link guard, opening function and privileges verified.'

-- =============================================================================
-- BillingAccount provisioning (Phase 13-2B S5; ADR-0022 Amendment 5 BA-03/08/14/15;
-- owner decisions O1-O7). Format CHECKs, the provisioning + completeness
-- functions and triggers, function ACLs and the function-owner column grants are
-- raw SQL - this block is their drift authority.
-- =============================================================================
DO $$
DECLARE
  v int; v_txt text; v_sig text;
BEGIN
  v_sig := 'billing.billing_account_provision(uuid,uuid,uuid,uuid,"Currency",text,boolean,text,text,text)';
  IF to_regprocedure(v_sig) IS NULL THEN
    RAISE EXCEPTION 'DRIFT: billing.billing_account_provision missing';
  END IF;

  -- provisionedByUserId: nullable uuid, FK RESTRICT/RESTRICT to User.
  SELECT count(*) INTO v FROM pg_constraint
   WHERE conname='BillingAccount_provisionedByUserId_fkey' AND contype='f'
     AND conrelid='public."BillingAccount"'::regclass AND confrelid='public."User"'::regclass
     AND confdeltype='r' AND confupdtype='r';
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: BillingAccount.provisionedByUserId FK (RESTRICT/RESTRICT) missing'; END IF;

  -- Format CHECKs (O3/O5): present with the exact patterns (NOT VALID is expected).
  FOR v_txt IN SELECT unnest(ARRAY[
      'BillingAccount_account_number_format_chk|^BA-[0-9]{4}-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{12}$',
      'BillingAccount_provisioning_key_format_chk|^[A-Za-z0-9._:-]{16,128}$',
      'BillingAccount_provisioning_fingerprint_format_chk|^v1:[0-9a-f]{64}$']) LOOP
    SELECT count(*) INTO v FROM pg_constraint
     WHERE conrelid='public."BillingAccount"'::regclass AND contype='c'
       AND conname=split_part(v_txt,'|',1)
       AND strpos(pg_get_constraintdef(oid), split_part(v_txt,'|',2)) > 0;
    IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: CHECK % missing or pattern changed', split_part(v_txt,'|',1); END IF;
  END LOOP;

  -- Attribution guard: BEFORE UPDATE row trigger, enabled; INVOKER, hardened.
  SELECT count(*) INTO v FROM pg_trigger
   WHERE tgname='billing_account_provisioning_guard' AND tgrelid='public."BillingAccount"'::regclass
     AND tgenabled='O' AND (tgtype & 1)=1 AND (tgtype & 2)=2 AND (tgtype & 16)=16;
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: billing_account_provisioning_guard trigger missing, disabled or wrong timing'; END IF;
  SELECT count(*) INTO v FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname='billing' AND p.proname='billing_account_provisioning_guard'
     AND NOT p.prosecdef AND 'search_path=pg_catalog, pg_temp' = ANY(p.proconfig);
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: billing_account_provisioning_guard must be SECURITY INVOKER with hardened search_path'; END IF;

  -- Completeness: DEFERRABLE INITIALLY DEFERRED AFTER INSERT constraint trigger, enabled.
  SELECT count(*) INTO v FROM pg_trigger t
   WHERE t.tgname='billing_account_provision_complete' AND t.tgrelid='public."BillingAccount"'::regclass
     AND t.tgenabled='O' AND t.tgconstraint <> 0 AND t.tgdeferrable AND t.tginitdeferred
     AND (t.tgtype & 1)=1 AND (t.tgtype & 2)=0 AND (t.tgtype & 4)=4;
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: billing_account_provision_complete deferred constraint trigger missing or changed'; END IF;

  -- Both SECURITY DEFINER functions: owner telvyn_ledger_fn, hardened search_path.
  SELECT count(*) INTO v FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname='billing' AND p.proname IN ('billing_account_provision','billing_account_provision_complete')
     AND p.prosecdef AND pg_get_userbyid(p.proowner)='telvyn_ledger_fn'
     AND 'search_path=pg_catalog, pg_temp' = ANY(p.proconfig);
  IF v <> 2 THEN RAISE EXCEPTION 'DRIFT: provisioning functions must be SECURITY DEFINER, owned by telvyn_ledger_fn, hardened'; END IF;
  -- 13-3C (ADR-0026 F8): the body is billing_account_provision_core; the public name is
  -- the digest-binding wrapper (checked in the 13-3C block).
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = to_regprocedure('billing.billing_account_provision_core(uuid,uuid,uuid,uuid,"Currency",text,boolean,text,text,text)');
  IF v_txt NOT LIKE '%BP001%' OR v_txt NOT LIKE '%BP002%' OR v_txt NOT LIKE '%BP003%'
     OR v_txt NOT LIKE '%consumedAt" = transaction_timestamp()%' OR v_txt NOT LIKE '%billing.account.provision%'
     OR v_txt NOT LIKE '%''PLATFORM''%' OR v_txt NOT LIKE '%ON CONFLICT DO NOTHING%' OR v_txt NOT LIKE '%''PREPAID''%'
     OR v_txt ILIKE '%EXECUTE %' THEN
    RAISE EXCEPTION 'DRIFT: billing_account_provision body lost an authority check or gained dynamic SQL';
  END IF;

  -- Function ACLs: provision = {telvyn_ledger_fn owner, telvyn_finance} (ADR-0023 TB-R2);
  -- complete = owner only;
  -- no PUBLIC; ledger_account_open still has NO runtime EXECUTE.
  SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
    FROM pg_proc p, aclexplode(p.proacl) a
   WHERE p.oid = to_regprocedure(v_sig) AND a.privilege_type='EXECUTE';
  IF v_txt IS DISTINCT FROM 'telvyn_finance,telvyn_ledger_fn' THEN
    RAISE EXCEPTION 'DRIFT: billing_account_provision EXECUTE grantees changed: %', coalesce(v_txt,'<none>');
  END IF;
  SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',') INTO v_txt
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace, aclexplode(p.proacl) a
   WHERE n.nspname='billing' AND p.proname='billing_account_provision_complete' AND a.privilege_type='EXECUTE';
  IF v_txt IS DISTINCT FROM 'telvyn_ledger_fn' THEN
    RAISE EXCEPTION 'DRIFT: billing_account_provision_complete EXECUTE grantees changed: %', coalesce(v_txt,'<none>');
  END IF;
  IF has_function_privilege('telvyn_app', 'billing.ledger_account_open(uuid,uuid,"Currency",text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_app must NOT execute billing.ledger_account_open (reachable only via provisioning)';
  END IF;

  -- Function-owner privileges are column-scoped reads plus the exact BillingAccount insert columns.
  SELECT count(*) INTO v FROM information_schema.column_privileges
   WHERE table_schema='public' AND table_name='BillingAccount' AND grantee='telvyn_ledger_fn' AND privilege_type='INSERT';
  IF v <> 10 THEN RAISE EXCEPTION 'DRIFT: telvyn_ledger_fn must have INSERT on exactly 10 BillingAccount columns (found %)', v; END IF;
  FOR v_txt IN SELECT unnest(ARRAY['Tenant','Membership','User','MembershipRole','Role','RolePermission','Permission','StepUpGrant','FinancialAuditEvent']) LOOP
    IF has_table_privilege('telvyn_ledger_fn', format('public.%I', v_txt), 'SELECT')
       OR has_table_privilege('telvyn_ledger_fn', format('public.%I', v_txt), 'INSERT')
       OR has_table_privilege('telvyn_ledger_fn', format('public.%I', v_txt), 'UPDATE')
       OR has_table_privilege('telvyn_ledger_fn', format('public.%I', v_txt), 'DELETE') THEN
      RAISE EXCEPTION 'DRIFT: telvyn_ledger_fn must hold only column-level SELECT on %', v_txt;
    END IF;
  END LOOP;
  IF has_column_privilege('telvyn_ledger_fn','public."User"','passwordHash','SELECT')
     OR has_column_privilege('telvyn_ledger_fn','public."User"','mfaSecretEnc','SELECT') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_ledger_fn must not read credential columns of User';
  END IF;

  -- O6: no network data in new financial audit rows.
  SELECT count(*) INTO v FROM pg_constraint
   WHERE conname='FinancialAuditEvent_no_network_data_chk' AND contype='c'
     AND conrelid='public."FinancialAuditEvent"'::regclass;
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: FinancialAuditEvent_no_network_data_chk missing'; END IF;

  -- Runtime still holds NO privilege on BillingAccount (provisioning is via the function only).
  IF has_any_column_privilege('telvyn_app','public."BillingAccount"','SELECT')
     OR has_any_column_privilege('telvyn_app','public."BillingAccount"','INSERT')
     OR has_any_column_privilege('telvyn_app','public."BillingAccount"','UPDATE') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_app must hold no privilege on BillingAccount (S5 provisions via the function only)';
  END IF;
END
$$;

\echo 'BILLING_ACCOUNT_PROVISIONING_DRIFT_OK: provisioning function, completeness trigger, formats, ACLs and owner privileges verified.'

-- =============================================================================
-- BillingAccount lifecycle (Phase 13-2B S6; ADR-0022 Amendment 5 BA-06/07,
-- Amendment 6; owner decisions S6-D1..D4). The transition history table's CHECKs
-- and triggers, the lifecycle functions (SECURITY DEFINER, lock_timeout 2 s), their
-- ACLs and the function-owner grants are raw SQL - this block is their authority.
-- =============================================================================
DO $$
DECLARE
  v int; v_txt text; v_sig text; v_lock text;
BEGIN
  v_sig  := 'billing.billing_account_transition(uuid,uuid,uuid,uuid,"BillingAccountStatus",text,text,text)';
  v_lock := 'billing.billing_account_lock_ordered(uuid[])';
  IF to_regclass('public."BillingAccountTransition"') IS NULL THEN
    RAISE EXCEPTION 'DRIFT: BillingAccountTransition missing';
  END IF;
  IF to_regprocedure(v_sig) IS NULL OR to_regprocedure(v_lock) IS NULL
     OR to_regprocedure('billing.billing_account_edge_permission("BillingAccountStatus","BillingAccountStatus")') IS NULL
     OR to_regprocedure('billing.billing_account_actor_has_permission(uuid,uuid,text)') IS NULL THEN
    RAISE EXCEPTION 'DRIFT: a lifecycle function is missing';
  END IF;

  -- FKs: composite same-tenant account FK + actor FKs, all RESTRICT/RESTRICT.
  SELECT count(*) INTO v FROM pg_constraint
   WHERE conrelid='public."BillingAccountTransition"'::regclass AND contype='f'
     AND confdeltype='r' AND confupdtype='r'
     AND conname IN ('BillingAccountTransition_billingAccountId_tenantId_fkey',
                     'BillingAccountTransition_actorUserId_fkey',
                     'BillingAccountTransition_actorTenantId_fkey');
  IF v <> 3 THEN RAISE EXCEPTION 'DRIFT: BillingAccountTransition FKs (RESTRICT/RESTRICT) missing or changed (%)', v; END IF;
  SELECT count(*) INTO v FROM pg_indexes
   WHERE schemaname='public' AND tablename='BillingAccountTransition'
     AND indexname='BillingAccountTransition_billingAccountId_idempotencyKey_key' AND indexdef LIKE 'CREATE UNIQUE INDEX%';
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: BillingAccountTransition (billingAccountId, idempotencyKey) unique index missing'; END IF;

  -- CHECKs: edge matrix + formats.
  FOR v_txt IN SELECT unnest(ARRAY[
      'BillingAccountTransition_reason_code_format_chk|^[A-Z][A-Z0-9_]{2,63}$',
      'BillingAccountTransition_key_format_chk|^[A-Za-z0-9._:-]{16,128}$',
      'BillingAccountTransition_fingerprint_format_chk|^v1:[0-9a-f]{64}$',
      'BillingAccountTransition_edge_chk|CLOSING']) LOOP
    SELECT count(*) INTO v FROM pg_constraint
     WHERE conrelid='public."BillingAccountTransition"'::regclass AND contype='c'
       AND conname=split_part(v_txt,'|',1)
       AND strpos(pg_get_constraintdef(oid), split_part(v_txt,'|',2)) > 0;
    IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: CHECK % missing or changed', split_part(v_txt,'|',1); END IF;
  END LOOP;

  -- Append-only history: BEFORE UPDATE OR DELETE row trigger + BEFORE TRUNCATE statement trigger.
  SELECT count(*) INTO v FROM pg_trigger
   WHERE tgname='billing_account_transition_guard' AND tgrelid='public."BillingAccountTransition"'::regclass
     AND tgenabled='O' AND (tgtype & 1)=1 AND (tgtype & 2)=2 AND (tgtype & 8)=8 AND (tgtype & 16)=16;
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: billing_account_transition_guard trigger missing, disabled or wrong timing'; END IF;
  SELECT count(*) INTO v FROM pg_trigger
   WHERE tgname='billing_account_transition_truncate_guard' AND tgrelid='public."BillingAccountTransition"'::regclass
     AND tgenabled='O' AND (tgtype & 1)=0 AND (tgtype & 2)=2 AND (tgtype & 32)=32;
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: billing_account_transition_truncate_guard trigger missing or changed'; END IF;

  -- Completeness: DEFERRABLE INITIALLY DEFERRED AFTER INSERT constraint trigger.
  SELECT count(*) INTO v FROM pg_trigger t
   WHERE t.tgname='billing_account_transition_complete' AND t.tgrelid='public."BillingAccountTransition"'::regclass
     AND t.tgenabled='O' AND t.tgconstraint <> 0 AND t.tgdeferrable AND t.tginitdeferred
     AND (t.tgtype & 1)=1 AND (t.tgtype & 2)=0 AND (t.tgtype & 4)=4;
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: billing_account_transition_complete deferred constraint trigger missing or changed'; END IF;

  -- Ownership / security mode / hardened config.
  SELECT count(*) INTO v FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname='billing' AND p.proname IN ('billing_account_transition','billing_account_transition_complete')
     AND p.prosecdef AND pg_get_userbyid(p.proowner)='telvyn_ledger_fn'
     AND 'search_path=pg_catalog, pg_temp' = ANY(p.proconfig);
  IF v <> 2 THEN RAISE EXCEPTION 'DRIFT: transition functions must be SECURITY DEFINER, owned by telvyn_ledger_fn, hardened'; END IF;
  SELECT count(*) INTO v FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname='billing'
     AND p.proname IN ('billing_account_lock_ordered','billing_account_edge_permission','billing_account_actor_has_permission')
     AND NOT p.prosecdef AND pg_get_userbyid(p.proowner)='telvyn_ledger_fn'
     AND 'search_path=pg_catalog, pg_temp' = ANY(p.proconfig);
  IF v <> 3 THEN RAISE EXCEPTION 'DRIFT: lifecycle helpers must be SECURITY INVOKER, owned by telvyn_ledger_fn, hardened'; END IF;
  SELECT count(*) INTO v FROM pg_proc
   WHERE oid IN (to_regprocedure('billing.billing_account_transition_core(uuid,uuid,uuid,uuid,"BillingAccountStatus",text,text,text)'), to_regprocedure(v_lock))
     AND 'lock_timeout=2s' = ANY(proconfig);
  IF v <> 2 THEN RAISE EXCEPTION 'DRIFT: transition and lock_ordered must carry lock_timeout=2s (S6-D1)'; END IF;
  SELECT count(*) INTO v FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname='billing' AND p.proname='billing_account_transition_guard'
     AND NOT p.prosecdef AND 'search_path=pg_catalog, pg_temp' = ANY(p.proconfig);
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: billing_account_transition_guard must be SECURITY INVOKER with hardened search_path'; END IF;

  -- Body anchors: authority, step-up, ordered lock, matrix, zero balance; no dynamic SQL.
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = to_regprocedure('billing.billing_account_transition_core(uuid,uuid,uuid,uuid,"BillingAccountStatus",text,text,text)');
  IF v_txt NOT LIKE '%BL001%' OR v_txt NOT LIKE '%BL002%' OR v_txt NOT LIKE '%BL003%' OR v_txt NOT LIKE '%BL007%'
     OR v_txt NOT LIKE '%BL008%' OR v_txt NOT LIKE '%consumedAt" = transaction_timestamp()%'
     OR v_txt NOT LIKE '%billing_account_lock_ordered%' OR v_txt NOT LIKE '%billing_account_edge_permission%'
     OR v_txt NOT LIKE '%''PLATFORM''%' OR v_txt ILIKE '%EXECUTE %' THEN
    RAISE EXCEPTION 'DRIFT: billing_account_transition body lost an authority/lock/matrix check or gained dynamic SQL';
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = to_regprocedure(v_lock);
  IF v_txt NOT ILIKE '%ORDER BY%' OR v_txt NOT ILIKE '%FOR UPDATE%' THEN
    RAISE EXCEPTION 'DRIFT: billing_account_lock_ordered lost its id ordering or FOR UPDATE';
  END IF;

  -- ACLs: transition = owner + telvyn_finance (ADR-0023 TB-R2); lock_ordered = owner + telvyn_migrator (E2E);
  -- complete / helpers = owner only (+ telvyn_recon_fn for the INVOKER helper
  -- billing_account_actor_has_permission, 13-3F RECON-OWNER-001); no PUBLIC anywhere.
  SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
    FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = to_regprocedure(v_sig) AND a.privilege_type='EXECUTE';
  IF v_txt IS DISTINCT FROM 'telvyn_finance,telvyn_ledger_fn' THEN
    RAISE EXCEPTION 'DRIFT: billing_account_transition EXECUTE grantees changed: %', coalesce(v_txt,'<none>');
  END IF;
  SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
    FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = to_regprocedure(v_lock) AND a.privilege_type='EXECUTE';
  IF v_txt IS DISTINCT FROM 'telvyn_ledger_fn,telvyn_migrator' THEN
    RAISE EXCEPTION 'DRIFT: billing_account_lock_ordered EXECUTE grantees changed: %', coalesce(v_txt,'<none>');
  END IF;
  FOR v_txt IN SELECT unnest(ARRAY['billing_account_transition_complete','billing_account_edge_permission','billing_account_actor_has_permission']) LOOP
    IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace, aclexplode(p.proacl) a
                WHERE n.nspname='billing' AND p.proname=v_txt AND a.privilege_type='EXECUTE'
                  AND pg_get_userbyid(a.grantee) <> 'telvyn_ledger_fn'
                  AND NOT (v_txt = 'billing_account_actor_has_permission' AND pg_get_userbyid(a.grantee) = 'telvyn_recon_fn')) THEN
      RAISE EXCEPTION 'DRIFT: % must be EXECUTE-able by its owner only', v_txt;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
                WHERE n.nspname='billing' AND p.proname=v_txt AND p.proacl IS NULL) THEN
      RAISE EXCEPTION 'DRIFT: % has a default (PUBLIC) ACL', v_txt;
    END IF;
  END LOOP;

  -- Function-owner grants on the history table and the audit idempotency column.
  SELECT string_agg(privilege_type, ',' ORDER BY privilege_type) INTO v_txt
    FROM information_schema.table_privileges
   WHERE table_schema='public' AND table_name='BillingAccountTransition' AND grantee='telvyn_ledger_fn';
  IF v_txt IS DISTINCT FROM 'INSERT,SELECT' THEN
    RAISE EXCEPTION 'DRIFT: telvyn_ledger_fn BillingAccountTransition privileges changed: %', coalesce(v_txt,'<none>');
  END IF;
  IF NOT has_column_privilege('telvyn_ledger_fn','public."FinancialAuditEvent"','idempotencyKey','SELECT') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_ledger_fn must read FinancialAuditEvent.idempotencyKey (BL010 completeness)';
  END IF;

  -- Amendment 6 (S6-D2): runtime holds NO privilege on BillingAccount or its history.
  FOR v_txt IN SELECT unnest(ARRAY['BillingAccount','BillingAccountTransition']) LOOP
    IF has_any_column_privilege('telvyn_app', format('public.%I', v_txt), 'SELECT')
       OR has_any_column_privilege('telvyn_app', format('public.%I', v_txt), 'INSERT')
       OR has_any_column_privilege('telvyn_app', format('public.%I', v_txt), 'UPDATE')
       OR has_table_privilege('telvyn_app', format('public.%I', v_txt), 'DELETE')
       OR has_table_privilege('telvyn_app', format('public.%I', v_txt), 'TRUNCATE') THEN
      RAISE EXCEPTION 'DRIFT: telvyn_app must hold no privilege on % (Amendment 6: function only)', v_txt;
    END IF;
  END LOOP;
  IF has_function_privilege('telvyn_app', v_lock, 'EXECUTE') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_app must NOT execute billing_account_lock_ordered';
  END IF;
END
$$;

\echo 'BILLING_ACCOUNT_LIFECYCLE_DRIFT_OK: transition history, guards, deferred completeness, lifecycle functions, lock_timeout, ACLs and owner grants verified.'

-- =============================================================================
-- Restricted financial metadata reads (Phase 13-2B S8; ADR-0022 BA-12,
-- Amendment 7). The read functions, their security mode, hardened config, ACLs
-- and the masked projections are raw SQL - this block is their drift authority.
-- =============================================================================
DO $$
DECLARE
  v int; v_txt text; v_sig text;
  v_entry text[] := ARRAY[
    'billing.billing_account_read_list(uuid,uuid,text,uuid,"BillingAccountStatus","Currency",uuid,integer)',
    'billing.billing_account_read(uuid,uuid,text,uuid)',
    'billing.billing_account_ledger_accounts_read(uuid,uuid,text,uuid)',
    'billing.billing_account_transitions_read(uuid,uuid,text,uuid,uuid,integer)',
    'billing.financial_audit_read(uuid,uuid,uuid,uuid,text,"FinancialAuditDecision",timestamp with time zone,timestamp with time zone,uuid,integer)'];
  v_helper text[] := ARRAY[
    'billing.financial_read_actor_scope(uuid,uuid,text)',
    'billing.financial_read_authorize(uuid,uuid,text,text,integer)'];
BEGIN
  -- Entry points: SECURITY DEFINER, STABLE, owner telvyn_ledger_fn, hardened,
  -- authorize first, no dynamic SQL, no write statement.
  FOREACH v_sig IN ARRAY v_entry LOOP
    IF to_regprocedure(v_sig) IS NULL THEN RAISE EXCEPTION 'DRIFT: % missing', v_sig; END IF;
    SELECT count(*) INTO v FROM pg_proc p
     WHERE p.oid = to_regprocedure(v_sig) AND p.prosecdef AND p.provolatile = 's'
       AND pg_get_userbyid(p.proowner) = 'telvyn_ledger_fn'
       AND 'search_path=pg_catalog, pg_temp' = ANY(p.proconfig);
    IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: % must be SECURITY DEFINER, STABLE, owned by telvyn_ledger_fn, hardened', v_sig; END IF;
    SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = to_regprocedure(v_sig);
    IF v_txt NOT LIKE '%financial_read_authorize%' OR v_txt ILIKE '%EXECUTE %'
       OR v_txt ~* '\m(INSERT|UPDATE|DELETE|TRUNCATE)\M' THEN
      RAISE EXCEPTION 'DRIFT: % lost its authorization call or gained dynamic SQL / a write', v_sig;
    END IF;
    SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
      FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = to_regprocedure(v_sig) AND a.privilege_type = 'EXECUTE';
    IF v_txt IS DISTINCT FROM 'telvyn_app,telvyn_ledger_fn' THEN
      RAISE EXCEPTION 'DRIFT: % EXECUTE grantees changed: %', v_sig, coalesce(v_txt, '<none>');
    END IF;
  END LOOP;

  -- Helpers: SECURITY INVOKER, owner-only EXECUTE (no PUBLIC, no runtime); the
  -- reconciliation owner telvyn_recon_fn may also execute them (13-3F RECON-OWNER-001).
  FOREACH v_sig IN ARRAY v_helper LOOP
    IF to_regprocedure(v_sig) IS NULL THEN RAISE EXCEPTION 'DRIFT: % missing', v_sig; END IF;
    SELECT count(*) INTO v FROM pg_proc p
     WHERE p.oid = to_regprocedure(v_sig) AND NOT p.prosecdef AND p.proacl IS NOT NULL
       AND pg_get_userbyid(p.proowner) = 'telvyn_ledger_fn'
       AND 'search_path=pg_catalog, pg_temp' = ANY(p.proconfig);
    IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: % must be SECURITY INVOKER, owned by telvyn_ledger_fn, hardened, explicit ACL', v_sig; END IF;
    IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
                WHERE p.oid = to_regprocedure(v_sig) AND a.privilege_type = 'EXECUTE'
                  AND pg_get_userbyid(a.grantee) NOT IN ('telvyn_ledger_fn', 'telvyn_recon_fn')) THEN
      RAISE EXCEPTION 'DRIFT: % must be EXECUTE-able by its owner (and telvyn_recon_fn) only', v_sig;
    END IF;
  END LOOP;

  -- The actor check requires MFA, ACTIVE user/membership/tenant and the explicit key.
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = to_regprocedure('billing.financial_read_actor_scope(uuid,uuid,text)');
  IF v_txt NOT LIKE '%"mfaEnabled"%' OR v_txt NOT LIKE '%billing_account_actor_has_permission%'
     OR v_txt NOT LIKE '%''ACTIVE''%' THEN
    RAISE EXCEPTION 'DRIFT: financial_read_actor_scope lost an authority condition';
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = to_regprocedure('billing.financial_read_authorize(uuid,uuid,text,text,integer)');
  IF v_txt NOT LIKE '%RD001%' OR v_txt NOT LIKE '%''PLATFORM''%' OR v_txt NOT LIKE '%101%' THEN
    RAISE EXCEPTION 'DRIFT: financial_read_authorize lost the scope / limit check';
  END IF;

  -- Masked projections: the audit read never selects the step-up grant id,
  -- idempotency key, ledger transaction id, IP address or user agent; account
  -- reads never select provisioning keys / fingerprints / provisioning actor.
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = to_regprocedure(v_entry[5]);
  IF v_txt ~ '"(stepUpGrantId|idempotencyKey|ledgerTransactionId|ipAddress|userAgent)"' OR v_txt NOT LIKE '%''PLATFORM''%' THEN
    RAISE EXCEPTION 'DRIFT: financial_audit_read projection widened or lost its platform-only scope';
  END IF;
  FOR v IN 1..2 LOOP
    SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = to_regprocedure(v_entry[v]);
    IF v_txt ~ '"(provisioningKey|provisioningFingerprint|provisionedByUserId)"' THEN
      RAISE EXCEPTION 'DRIFT: % projects a provisioning secret/attribution column', v_entry[v];
    END IF;
  END LOOP;

  -- Function-owner audit read is column-scoped and excludes network data.
  IF has_column_privilege('telvyn_ledger_fn','public."FinancialAuditEvent"','ipAddress','SELECT')
     OR has_column_privilege('telvyn_ledger_fn','public."FinancialAuditEvent"','userAgent','SELECT')
     OR has_column_privilege('telvyn_ledger_fn','public."FinancialAuditEvent"','stepUpGrantId','SELECT') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_ledger_fn must not read FinancialAuditEvent network data or step-up grant ids';
  END IF;

  -- The runtime still holds NO table privilege on any financial table (X-R03 / BA-12).
  FOR v_txt IN SELECT unnest(ARRAY['BillingAccount','BillingAccountTransition','FinancialAuditEvent',
                                   'LedgerAccount','LedgerTransaction','LedgerLeg','IdempotencyKey']) LOOP
    IF has_any_column_privilege('telvyn_app', format('public.%I', v_txt), 'SELECT')
       OR has_any_column_privilege('telvyn_app', format('public.%I', v_txt), 'UPDATE')
       OR has_table_privilege('telvyn_app', format('public.%I', v_txt), 'DELETE')
       OR has_table_privilege('telvyn_app', format('public.%I', v_txt), 'TRUNCATE') THEN
      RAISE EXCEPTION 'DRIFT: telvyn_app must hold no SELECT/UPDATE/DELETE/TRUNCATE on % (S8 reads are function-only)', v_txt;
    END IF;
  END LOOP;
END
$$;

\echo 'FINANCIAL_READ_DRIFT_OK: read functions, scope/MFA checks, masked projections, ACLs and runtime table denials verified.'

-- =============================================================================
-- Trusted ledger-context authorization (Phase 13-2B S7; ADR-0022 BA-09,
-- Amendment 8). billing.ledger_context_authorize is raw SQL - this block is its
-- drift authority: security mode, owner, hardened config, ACL, the authority
-- checks it must keep and the statements it must never gain.
-- =============================================================================
DO $$
DECLARE
  v int; v_txt text;
  v_sig text := 'billing.ledger_context_authorize(uuid,uuid,text,text,text,uuid,uuid,"BillingAccountStatus"[])';
BEGIN
  IF to_regprocedure(v_sig) IS NULL THEN RAISE EXCEPTION 'DRIFT: % missing', v_sig; END IF;
  SELECT count(*) INTO v FROM pg_proc p
   WHERE p.oid = to_regprocedure(v_sig) AND p.prosecdef AND p.provolatile = 'v'
     AND pg_get_userbyid(p.proowner) = 'telvyn_ledger_fn'
     AND 'search_path=pg_catalog, pg_temp' = ANY(p.proconfig);
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: % must be SECURITY DEFINER, VOLATILE, owned by telvyn_ledger_fn, hardened', v_sig; END IF;

  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = to_regprocedure(v_sig);
  IF v_txt NOT LIKE '%financial_read_actor_scope%'
     OR v_txt NOT LIKE '%"consumedAt" = transaction_timestamp()%'
     OR v_txt NOT LIKE '%billing_account_lock_ordered%'
     OR v_txt NOT LIKE '%''CLOSED''%'
     OR v_txt NOT LIKE '%"billingAccountId" = p_billing_account_id%'
     OR v_txt NOT LIKE '%v_lock.tenant_id <> p_actor_tenant_id%' THEN
    RAISE EXCEPTION 'DRIFT: ledger_context_authorize lost an authority, step-up, lock, lifecycle or scope check';
  END IF;
  IF v_txt ILIKE '%EXECUTE %' OR v_txt ~* '\m(INSERT|UPDATE|DELETE|TRUNCATE)\M' OR v_txt LIKE '%ledger_post%' THEN
    RAISE EXCEPTION 'DRIFT: ledger_context_authorize gained dynamic SQL, a write or a posting call';
  END IF;

  SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
    FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = to_regprocedure(v_sig) AND a.privilege_type = 'EXECUTE';
  IF v_txt IS DISTINCT FROM 'telvyn_ledger_fn' THEN
    RAISE EXCEPTION 'DRIFT: % must be inert (owner-only EXECUTE, ADR-0023 TB-R7): %', v_sig, coalesce(v_txt, '<none>');
  END IF;

  -- S7 adds no runtime path around the function: still no lock primitive and no
  -- direct financial table access for the runtime.
  IF has_function_privilege('telvyn_app', 'billing.billing_account_lock_ordered(uuid[])', 'EXECUTE') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_app must NOT execute billing_account_lock_ordered';
  END IF;
END
$$;

\echo 'LEDGER_CONTEXT_DRIFT_OK: ledger_context_authorize security mode, authority checks, ACL and runtime boundary verified.'

-- =============================================================================
-- Financial trust boundary (Phase 13-3A; ADR-0023 TB-R1..TB-R12). The runtime
-- identities, guard triggers, posting catalogue / authorization, the audit-required
-- constraint trigger and the split grant model are raw SQL - this block is their
-- drift authority.
-- =============================================================================
DO $$
DECLARE
  v int; v_txt text; v_sig text; r record;
  v_auth_v2 text := 'billing.ledger_context_authorize(text,uuid,uuid,uuid,uuid)';
  v_marker text;
BEGIN
  -- TB-R1: three restricted runtime LOGIN identities, no memberships either way.
  FOR r IN SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls, rolreplication, rolinherit
             FROM pg_roles WHERE rolname IN ('telvyn_app','telvyn_authn','telvyn_finance') LOOP
    IF NOT r.rolcanlogin OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolbypassrls
       OR r.rolreplication OR r.rolinherit THEN
      RAISE EXCEPTION 'DRIFT: runtime identity % has elevated or unexpected attributes (TB-R1)', r.rolname;
    END IF;
  END LOOP;
  SELECT count(*) INTO v FROM pg_roles WHERE rolname IN ('telvyn_app','telvyn_authn','telvyn_finance');
  IF v <> 3 THEN RAISE EXCEPTION 'DRIFT: expected 3 runtime identities, found % (TB-R1)', v; END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members m
               JOIN pg_roles c ON c.oid = m.member JOIN pg_roles p ON p.oid = m.roleid
              WHERE c.rolname IN ('telvyn_app','telvyn_authn','telvyn_finance')
                 OR p.rolname IN ('telvyn_app','telvyn_authn','telvyn_finance')) THEN
    RAISE EXCEPTION 'DRIFT: a runtime identity holds or confers a role membership (TB-R1)';
  END IF;
  -- Runtime identities own nothing and cannot create in any schema.
  IF EXISTS (SELECT 1 FROM pg_class WHERE pg_get_userbyid(relowner) IN ('telvyn_app','telvyn_authn','telvyn_finance'))
     OR EXISTS (SELECT 1 FROM pg_proc WHERE pg_get_userbyid(proowner) IN ('telvyn_app','telvyn_authn','telvyn_finance')) THEN
    RAISE EXCEPTION 'DRIFT: a runtime identity owns a relation or function (TB-R1)';
  END IF;
  FOR v_txt IN SELECT unnest(ARRAY['public','billing']) LOOP
    IF has_schema_privilege('telvyn_app', v_txt, 'CREATE') OR has_schema_privilege('telvyn_authn', v_txt, 'CREATE')
       OR has_schema_privilege('telvyn_finance', v_txt, 'CREATE') THEN
      RAISE EXCEPTION 'DRIFT: a runtime identity has CREATE on schema % (TB-R1)', v_txt;
    END IF;
  END LOOP;

  -- TB-R2: alternate-path inventory over every non-system schema. A runtime
  -- identity may execute only (a) trigger functions - SECURITY INVOKER and not
  -- callable outside a trigger - (b) the pure audit JSON validator, and (c) its
  -- own allow-listed SECURITY DEFINER entry points:
  --   telvyn_app     the five S8 read functions;
  --   telvyn_authn   none;
  --   telvyn_finance provision, transition, authorize v2, ledger_post.
  FOR r IN
    SELECT w.who, p.oid::regprocedure::text AS sig, p.prosecdef AS secdef,
           (p.prorettype = 'trigger'::regtype) AS is_trigger
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace,
           unnest(ARRAY['telvyn_app','telvyn_authn','telvyn_finance']) w(who)
     WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\_%'
       AND has_function_privilege(w.who, p.oid, 'EXECUTE')
  LOOP
    CONTINUE WHEN NOT r.secdef AND r.is_trigger;
    CONTINUE WHEN NOT r.secdef AND r.sig = 'billing.financial_audit_json_ok(jsonb)';
    -- 13-3C (ADR-0026 F9): pure predicate evaluated by the StepUpGrant / StepUpConfirmation
    -- guards and CHECK when the authentication service writes (no data access).
    CONTINUE WHEN NOT r.secdef AND r.who = 'telvyn_authn' AND r.sig = 'billing.step_up_requires_confirmation(text)';
    -- 13-3C (ADR-0026 F9): read-only rendering of what a funding confirmation authorizes.
    CONTINUE WHEN r.secdef AND r.who = 'telvyn_authn' AND r.sig = 'billing.funding_confirmation_view(uuid,uuid,uuid,uuid)';
    CONTINUE WHEN r.secdef AND r.who = 'telvyn_app' AND r.sig IN (
         'billing.billing_account_read_list(uuid,uuid,text,uuid,"BillingAccountStatus","Currency",uuid,integer)',
         'billing.billing_account_read(uuid,uuid,text,uuid)',
         'billing.billing_account_ledger_accounts_read(uuid,uuid,text,uuid)',
         'billing.billing_account_transitions_read(uuid,uuid,text,uuid,uuid,integer)',
         'billing.financial_audit_read(uuid,uuid,uuid,uuid,text,"FinancialAuditDecision",timestamp with time zone,timestamp with time zone,uuid,integer)',
         -- Phase 13-3D (ADR-0027): ledger-derived balance / history / statement reads.
         'billing.billing_account_balances_read(uuid,uuid,text,uuid,"Currency",uuid,uuid,integer)',
         'billing.billing_account_ledger_entries_read(uuid,uuid,text,uuid,timestamp with time zone,timestamp with time zone,text,text,uuid,integer)',
         'billing.billing_account_statement_read(uuid,uuid,text,uuid,timestamp with time zone,timestamp with time zone)',
         'billing.billing_account_ledger_entry_read(uuid,uuid,text,uuid,uuid)',
         'billing.platform_ledger_balances_read(uuid,uuid)',
         -- Phase 13-3E (ADR-0028): bank reconciliation reads.
         'billing.bank_recon_accounts_read(uuid,uuid)',
         'billing.bank_recon_account_read(uuid,uuid,uuid)',
         -- Phase 13-3F (WS-A): keyset receiving-account search.
         'billing.bank_recon_accounts_search(uuid,uuid,text,"Currency",text,uuid,integer)',
         -- Phase 13-3F (WS-A, EMAIL-VERIFY-001): the only writer of "User"."emailVerifiedAt".
         'billing.email_verification_confirm(text)',
         'billing.bank_recon_imports_read(uuid,uuid,uuid,uuid,uuid,integer)',
         'billing.bank_recon_transactions_read(uuid,uuid,uuid,"Currency",uuid,text,uuid,uuid,integer)',
         'billing.bank_recon_fundings_read(uuid,uuid,"Currency",text,uuid,uuid,integer)',
         'billing.bank_recon_candidates_read(uuid,uuid,uuid)',
         'billing.bank_recon_matches_read(uuid,uuid,text,uuid,uuid,integer)',
         'billing.bank_recon_exceptions_read(uuid,uuid,text,text,uuid,uuid,integer)',
         'billing.bank_recon_summary_read(uuid,uuid)',
         'billing.bank_recon_history_read(uuid,uuid,uuid,uuid,integer)',
         -- Step 14 slice 4: the read-only tariff resolution for the admission estimate.
         'billing.rating_admission_resolve(uuid,text,"TariffDirection")');
    CONTINUE WHEN r.secdef AND r.who = 'telvyn_finance' AND r.sig IN (
         'billing.billing_account_provision(uuid,uuid,uuid,uuid,"Currency",text,boolean,text,text,text)',
         'billing.billing_account_transition(uuid,uuid,uuid,uuid,"BillingAccountStatus",text,text,text)',
         'billing.ledger_context_authorize(text,uuid,uuid,uuid,uuid)',
         'billing.ledger_post(jsonb)',
         -- Phase 13-3B governance entry points (ADR-0024 G-R4).
         'billing.fin_gov_request_create(uuid,uuid,uuid,uuid,uuid,text,text,text,text)',
         'billing.fin_gov_request_approve(uuid,uuid,uuid,uuid,uuid,text)',
         'billing.fin_gov_request_reject(uuid,uuid,uuid,uuid,uuid,text)',
         'billing.fin_gov_request_cancel(uuid,uuid,uuid,uuid,uuid)',
         'billing.fin_gov_assignment_revoke(uuid,uuid,uuid,uuid,uuid,text)',
         'billing.fin_gov_expire_due(integer)',
         -- Phase 13-3C prepaid manual funding (ADR-0026 F5).
         'billing.prepaid_funding_request_create(uuid,uuid,uuid,uuid,uuid,"Currency",bigint,text,date,text)',
         'billing.prepaid_funding_request_approve(uuid,uuid,uuid,uuid,uuid,text)',
         'billing.prepaid_funding_request_reject(uuid,uuid,uuid,uuid,uuid,text)',
         'billing.prepaid_funding_request_cancel(uuid,uuid,uuid,uuid,uuid)',
         -- Phase 13-3E bank reconciliation workflow (ADR-0028).
         'billing.bank_recon_account_propose(uuid,uuid,uuid,uuid,"Currency",text,text,integer)',
         'billing.bank_recon_account_decide(uuid,uuid,uuid,uuid,uuid,text,text,text)',
         'billing.bank_recon_import(uuid,uuid,uuid,text,text,jsonb,bigint,bigint)',
         'billing.bank_recon_match_propose(uuid,uuid,uuid,uuid,uuid,uuid,text)',
         'billing.bank_recon_match_decide(uuid,uuid,uuid,uuid,uuid,text,text,text)',
         'billing.bank_recon_reopen_propose(uuid,uuid,uuid,uuid,uuid,text)',
         'billing.bank_recon_reopen_decide(uuid,uuid,uuid,uuid,uuid,text,text,text)',
         'billing.bank_recon_exception_open(uuid,uuid,text,uuid,uuid,text)',
         'billing.bank_recon_exception_propose(uuid,uuid,uuid,uuid,uuid,text)',
         'billing.bank_recon_exception_decide(uuid,uuid,uuid,uuid,uuid,text,text,text)');
    RAISE EXCEPTION 'DRIFT: % may execute % (security definer: %) - not on its allow-list (TB-R2)', r.who, r.sig, r.secdef;
  END LOOP;
  -- ... and the finance allow-list is complete (no silent loss either).
  SELECT count(*) INTO v FROM pg_proc p
   WHERE p.oid IN ('billing.ledger_post(jsonb)'::regprocedure,
                   'billing.ledger_context_authorize(text,uuid,uuid,uuid,uuid)'::regprocedure)
     AND has_function_privilege('telvyn_finance', p.oid, 'EXECUTE');
  IF v <> 2 THEN RAISE EXCEPTION 'DRIFT: telvyn_finance lost EXECUTE on ledger_post / authorize v2'; END IF;

  -- TB-R3/R4/R5/R6: guard triggers present, enabled, BEFORE ROW, right events/args.
  FOR r IN SELECT * FROM (VALUES
      ('Permission',               'protected_authority_guard',          'protected_authority_guard',          28, ''),
      ('RolePermission',           'protected_authority_guard',          'protected_authority_guard',          20, ''),
      ('MembershipRole',           'protected_authority_guard',          'protected_authority_guard',          20, ''),
      ('Role',                     'protected_authority_guard',          'protected_authority_guard',          16, ''),
      ('Membership',               'protected_authority_guard',          'protected_authority_guard',          16, ''),
      ('User',                     'user_mfa_state_guard',               'user_mfa_state_guard',               20, ''),
      ('MfaRecoveryCode',          'mfa_recovery_code_writer_guard',     'trust_writer_guard',                 28, 'telvyn_authn'),
      ('StepUpGrant',              'step_up_grant_issuer_guard',         'trust_writer_guard',                  4, 'telvyn_authn'),
      ('StepUpGrant',              'step_up_grant_consumer_guard',       'trust_writer_guard',                 16, 'telvyn_finance'),
      ('FinancialAuditEvent',      'financial_audit_event_writer_guard', 'trust_writer_guard',                  4, 'telvyn_finance\000telvyn_ledger_fn\000telvyn_recon_fn'),
      ('FinancialOperation',       'financial_operation_writer_guard',   'trust_writer_guard',                 28, ''),
      ('LedgerPostingAuthorization','ledger_posting_authorization_guard','ledger_posting_authorization_guard', 28, '')
    ) AS t(tbl, tg, fn, events, arg) LOOP
    -- tgtype: ROW=1, BEFORE=2, INSERT=4, DELETE=8, UPDATE=16.
    SELECT count(*) INTO v FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE t.tgrelid = format('public.%I', r.tbl)::regclass AND t.tgname = r.tg AND t.tgenabled = 'O'
       AND n.nspname = 'billing' AND p.proname = r.fn
       AND (t.tgtype & 3) = 3 AND (t.tgtype & 28) = r.events
       AND coalesce(encode(t.tgargs, 'escape'), '') = CASE WHEN r.arg = '' THEN '' ELSE r.arg || '\000' END;
    IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: trigger %.% missing, disabled or changed', r.tbl, r.tg; END IF;
  END LOOP;
  SELECT count(*) INTO v FROM pg_trigger
   WHERE tgrelid = 'public."LedgerPostingAuthorization"'::regclass
     AND tgname = 'ledger_posting_authorization_no_truncate' AND tgenabled = 'O' AND (tgtype & 32) = 32;
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: LedgerPostingAuthorization no-truncate trigger missing'; END IF;

  -- Guard functions: SECURITY INVOKER, hardened, no PUBLIC/runtime EXECUTE, and
  -- they keep the identity / protected-key checks they exist for.
  FOREACH v_txt IN ARRAY ARRAY['protected_authority_guard','user_mfa_state_guard','trust_writer_guard',
                               'ledger_posting_authorization_guard'] LOOP
    SELECT count(*) INTO v FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'billing' AND p.proname = v_txt AND NOT p.prosecdef AND p.proacl IS NOT NULL
       AND 'search_path=pg_catalog, pg_temp' = ANY(p.proconfig)
       AND NOT has_function_privilege('public', p.oid, 'EXECUTE')
       AND NOT has_function_privilege('telvyn_app', p.oid, 'EXECUTE')
       AND NOT has_function_privilege('telvyn_authn', p.oid, 'EXECUTE')
       AND NOT has_function_privilege('telvyn_finance', p.oid, 'EXECUTE');
    IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: billing.% must be SECURITY INVOKER, hardened, no PUBLIC/runtime EXECUTE', v_txt; END IF;
  END LOOP;
  SELECT prosrc INTO v_txt FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'billing' AND p.proname = 'protected_authority_guard';
  IF v_txt NOT LIKE '%^billing\\.%' OR v_txt NOT LIKE '%relowner%' OR v_txt NOT LIKE '%current_user%'
     OR v_txt NOT LIKE '%AZ001%' OR v_txt NOT LIKE '%AZ002%' OR v_txt NOT LIKE '%AZ003%'
     OR v_txt NOT LIKE '%AZ004%' OR v_txt NOT LIKE '%AZ005%' THEN
    RAISE EXCEPTION 'DRIFT: protected_authority_guard lost its owner / protected-key checks (TB-R3)';
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'billing' AND p.proname = 'user_mfa_state_guard';
  IF v_txt NOT LIKE '%telvyn_authn%' OR v_txt NOT LIKE '%"mfaEnabled"%' OR v_txt NOT LIKE '%"mfaSecretEnc"%'
     OR v_txt NOT LIKE '%"mfaLastTotpStep"%' OR v_txt NOT LIKE '%AZ010%' THEN
    RAISE EXCEPTION 'DRIFT: user_mfa_state_guard lost an MFA column or identity check (TB-R4)';
  END IF;

  -- TB-R7: catalogue + LedgerPostingAuthorization: no PUBLIC / runtime table access.
  FOREACH v_txt IN ARRAY ARRAY['FinancialOperation','LedgerPostingAuthorization'] LOOP
    IF to_regclass(format('public.%I', v_txt)) IS NULL THEN RAISE EXCEPTION 'DRIFT: % missing', v_txt; END IF;
    FOR r IN SELECT unnest(ARRAY['public','telvyn_app','telvyn_authn','telvyn_finance']) AS who LOOP
      IF has_any_column_privilege(r.who, format('public.%I', v_txt), 'SELECT')
         OR has_any_column_privilege(r.who, format('public.%I', v_txt), 'INSERT')
         OR has_any_column_privilege(r.who, format('public.%I', v_txt), 'UPDATE')
         OR has_table_privilege(r.who, format('public.%I', v_txt), 'DELETE')
         OR has_table_privilege(r.who, format('public.%I', v_txt), 'TRUNCATE') THEN
        RAISE EXCEPTION 'DRIFT: % must hold no privilege on % (TB-R7/R8)', r.who, v_txt;
      END IF;
    END LOOP;
  END LOOP;
  -- The production catalogue holds EXACTLY the owner-approved operation
  -- prepaid.funding.manual (13-3C, ADR-0026 F3), every attribute pinned. Only a
  -- database carrying an approved E2E instance marker (ALTER DATABASE ... SET
  -- telvyn.e2e_instance, admin-set) may hold additional schema-owner fixture rows,
  -- and only in the reserved e2e_fixture.* namespace.
  SELECT count(*) INTO v FROM public."FinancialOperation" WHERE key NOT LIKE 'e2e\_fixture.%';
  IF v <> 1 OR NOT EXISTS (
       SELECT 1 FROM public."FinancialOperation" o
        WHERE o."key" = 'prepaid.funding.manual' AND o."permission" = 'billing.funding.manual'
          AND o."actorScopes" = ARRAY['PLATFORM']::text[]
          AND o."allowedStatuses" = ARRAY['ACTIVE','SUSPENDED']::public."BillingAccountStatus"[]
          AND o."authorizationPath" = 'DEDICATED' AND o."deletedAt" IS NULL) THEN
    RAISE EXCEPTION 'DRIFT: FinancialOperation must hold exactly the approved prepaid.funding.manual row (found % non-fixture) (ADR-0026 F3)', v;
  END IF;
  IF EXISTS (SELECT 1 FROM public."FinancialOperation" WHERE key LIKE 'e2e\_fixture.%' AND "authorizationPath" <> 'CONTEXT') THEN
    RAISE EXCEPTION 'DRIFT: an E2E fixture operation must use the CONTEXT authorization path';
  END IF;
  SELECT substring(c FROM '^telvyn\.e2e_instance=(.*)$') INTO v_marker
    FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase, unnest(s.setconfig) c
   WHERE d.datname = current_database() AND s.setrole = 0 AND c LIKE 'telvyn.e2e_instance=%';
  SELECT count(*) INTO v FROM public."FinancialOperation" WHERE key LIKE 'e2e\_fixture.%';
  IF v <> 0 AND v_marker IS NULL THEN
    RAISE EXCEPTION 'DRIFT: FinancialOperation holds % fixture row(s) on a database with no E2E instance marker (TB-R7)', v;
  END IF;
  SELECT count(*) INTO v FROM pg_constraint
   WHERE conrelid = 'public."FinancialOperation"'::regclass AND contype = 'c';
  IF v < 4 THEN RAISE EXCEPTION 'DRIFT: FinancialOperation lost a CHECK constraint (found %)', v; END IF;
  SELECT count(*) INTO v FROM pg_constraint
   WHERE conrelid = 'public."LedgerPostingAuthorization"'::regclass AND contype = 'f'
     AND confdeltype = 'r' AND confupdtype = 'r';
  IF v < 6 THEN RAISE EXCEPTION 'DRIFT: LedgerPostingAuthorization lost a RESTRICT foreign key (found %)', v; END IF;

  -- TB-R7: authorize v2 - SECURITY DEFINER, owner telvyn_ledger_fn, hardened,
  -- catalogue-driven, records the authorization; EXECUTE = finance + owner only.
  IF to_regprocedure(v_auth_v2) IS NULL THEN RAISE EXCEPTION 'DRIFT: % missing', v_auth_v2; END IF;
  SELECT count(*) INTO v FROM pg_proc p
   WHERE p.oid = to_regprocedure(v_auth_v2) AND p.prosecdef AND p.provolatile = 'v'
     AND pg_get_userbyid(p.proowner) = 'telvyn_ledger_fn'
     AND 'search_path=pg_catalog, pg_temp' = ANY(p.proconfig);
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: % must be SECURITY DEFINER, VOLATILE, owned by telvyn_ledger_fn, hardened', v_auth_v2; END IF;
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = to_regprocedure(v_auth_v2);
  IF v_txt NOT LIKE '%"FinancialOperation"%' OR v_txt NOT LIKE '%LC007%'
     OR v_txt NOT LIKE '%financial_read_actor_scope%'
     OR v_txt NOT LIKE '%"consumedAt" = transaction_timestamp()%'
     OR v_txt NOT LIKE '%billing_account_lock_ordered%'
     OR v_txt NOT LIKE '%INSERT INTO public."LedgerPostingAuthorization"%' THEN
    RAISE EXCEPTION 'DRIFT: ledger_context_authorize v2 lost a catalogue, authority, step-up, lock or authorization step';
  END IF;
  IF v_txt ILIKE '%EXECUTE %' OR v_txt LIKE '%ledger_post(%' THEN
    RAISE EXCEPTION 'DRIFT: ledger_context_authorize v2 gained dynamic SQL or a posting call';
  END IF;
  SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
    FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = to_regprocedure(v_auth_v2) AND a.privilege_type = 'EXECUTE';
  IF v_txt IS DISTINCT FROM 'telvyn_finance,telvyn_ledger_fn' THEN
    RAISE EXCEPTION 'DRIFT: % EXECUTE grantees changed: %', v_auth_v2, coalesce(v_txt, '<none>');
  END IF;

  -- TB-R9: ledger_post requires and consumes a same-transaction authorization.
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = 'billing.ledger_post(jsonb)'::regprocedure;
  IF v_txt NOT LIKE '%LG040%' OR v_txt NOT LIKE '%authorizationId%' OR v_txt NOT LIKE '%pg_current_xact_id()%'
     OR v_txt NOT LIKE '%"LedgerPostingAuthorization"%' OR v_txt NOT LIKE '%FOR UPDATE%' THEN
    RAISE EXCEPTION 'DRIFT: ledger_post lost its posting-authorization check (TB-R9)';
  END IF;

  -- TB-R10: deferred audit-required constraint trigger on LedgerTransaction.
  SELECT count(*) INTO v FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
   WHERE t.tgrelid = 'public."LedgerTransaction"'::regclass AND t.tgname = 'ledger_tx_audit_required'
     AND t.tgenabled = 'O' AND t.tgconstraint <> 0 AND t.tgdeferrable AND t.tginitdeferred
     AND (t.tgtype & 4) = 4 AND p.prosecdef AND pg_get_userbyid(p.proowner) = 'telvyn_ledger_fn'
     AND 'search_path=pg_catalog, pg_temp' = ANY(p.proconfig);
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: ledger_tx_audit_required constraint trigger missing, not deferred or changed (TB-R10)'; END IF;
  SELECT prosrc INTO v_txt FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'billing' AND p.proname = 'ledger_tx_audit_required';
  IF v_txt NOT LIKE '%LG041%' OR v_txt NOT LIKE '%''ALLOWED''%' OR v_txt NOT LIKE '%"ledgerTransactionId"%' THEN
    RAISE EXCEPTION 'DRIFT: ledger_tx_audit_required lost its ALLOWED-audit check (TB-R10)';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = 'billing' AND p.proname = 'ledger_tx_audit_required'
                AND (has_function_privilege('public', p.oid, 'EXECUTE')
                     OR has_function_privilege('telvyn_app', p.oid, 'EXECUTE')
                     OR has_function_privilege('telvyn_authn', p.oid, 'EXECUTE')
                     OR has_function_privilege('telvyn_finance', p.oid, 'EXECUTE'))) THEN
    RAISE EXCEPTION 'DRIFT: ledger_tx_audit_required must not be executable by PUBLIC or a runtime identity';
  END IF;

  -- TB-R4: MFA state - telvyn_authn writes exactly the MFA columns of User and
  -- MfaRecoveryCode; telvyn_finance writes no User column.
  SELECT string_agg(column_name, ',' ORDER BY column_name) INTO v_txt FROM information_schema.column_privileges
   WHERE table_schema = 'public' AND table_name = 'User' AND grantee = 'telvyn_authn' AND privilege_type = 'UPDATE';
  IF v_txt IS DISTINCT FROM 'mfaEnabled,mfaLastTotpStep,mfaSecretEnc,updatedAt'
     OR has_table_privilege('telvyn_authn', 'public."User"', 'INSERT')
     OR has_table_privilege('telvyn_authn', 'public."User"', 'DELETE') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_authn User privileges changed (TB-R4): %', coalesce(v_txt, '<none>');
  END IF;
  IF has_any_column_privilege('telvyn_finance', 'public."User"', 'UPDATE')
     OR has_any_column_privilege('telvyn_finance', 'public."User"', 'INSERT') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_finance must not write User (TB-R4)';
  END IF;
  -- Neither trust identity writes authority tables.
  FOR r IN SELECT w.who, t.tbl FROM unnest(ARRAY['telvyn_authn','telvyn_finance']) w(who),
                  unnest(ARRAY['Permission','Role','RolePermission','MembershipRole','Membership','Session','RefreshToken']) t(tbl) LOOP
    IF has_any_column_privilege(r.who, format('public.%I', r.tbl), 'INSERT')
       OR has_any_column_privilege(r.who, format('public.%I', r.tbl), 'UPDATE')
       OR has_table_privilege(r.who, format('public.%I', r.tbl), 'DELETE')
       OR has_table_privilege(r.who, format('public.%I', r.tbl), 'TRUNCATE') THEN
      RAISE EXCEPTION 'DRIFT: % must not write % (TB-R3)', r.who, r.tbl;
    END IF;
  END LOOP;
  -- Neither trust identity touches ledger / billing tables directly.
  FOR r IN SELECT w.who, t.tbl FROM unnest(ARRAY['telvyn_authn','telvyn_finance']) w(who),
                  unnest(ARRAY['BillingAccount','BillingAccountTransition','LedgerAccount','LedgerTransaction',
                               'LedgerLeg','IdempotencyKey']) t(tbl) LOOP
    IF has_any_column_privilege(r.who, format('public.%I', r.tbl), 'SELECT')
       OR has_any_column_privilege(r.who, format('public.%I', r.tbl), 'INSERT')
       OR has_any_column_privilege(r.who, format('public.%I', r.tbl), 'UPDATE')
       OR has_table_privilege(r.who, format('public.%I', r.tbl), 'DELETE') THEN
      RAISE EXCEPTION 'DRIFT: % must hold no privilege on % (function-only)', r.who, r.tbl;
    END IF;
  END LOOP;
END
$$;

\echo 'TRUST_BOUNDARY_DRIFT_OK: runtime identities, guard triggers, posting catalogue/authorization, audit-required trigger and split grants verified.'

-- =============================================================================
-- Phase 13-3B — financial permission governance (ADR-0024). Fails closed on any
-- drift of the governance owner, tables, guards, functions, ACLs or rows.
-- =============================================================================
DO $$
DECLARE
  v int;
  v_txt text;
  v_marker text;
  r record;
BEGIN
  -- G-R1 governance owner: NOLOGIN, unelevated, no memberships either way, no CREATE.
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'telvyn_fin_gov' AND NOT rolcanlogin AND NOT rolsuper
                   AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolbypassrls AND NOT rolreplication) THEN
    RAISE EXCEPTION 'DRIFT: telvyn_fin_gov missing, LOGIN or elevated (G-R1)';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles c ON c.oid = m.member JOIN pg_roles p ON p.oid = m.roleid
              WHERE c.rolname = 'telvyn_fin_gov' OR p.rolname = 'telvyn_fin_gov') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_fin_gov holds or confers a membership (G-R1; migration window left open?)';
  END IF;
  IF has_schema_privilege('telvyn_fin_gov', 'billing', 'CREATE') OR has_schema_privilege('telvyn_fin_gov', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_fin_gov must not hold CREATE on a schema (G-R1)';
  END IF;

  -- G-R2 governance owner privileges: no ledger, MFA, step-up write, audit or authority-table access.
  FOR v_txt IN SELECT unnest(ARRAY['BillingAccount','BillingAccountTransition','LedgerAccount','LedgerTransaction','LedgerLeg',
                                   'IdempotencyKey','LedgerPostingAuthorization','FinancialOperation','FinancialAuditEvent',
                                   'MfaRecoveryCode','RefreshToken','Role','RolePermission','MembershipRole']) LOOP
    IF has_any_column_privilege('telvyn_fin_gov', format('public.%I', v_txt), 'SELECT')
       OR has_any_column_privilege('telvyn_fin_gov', format('public.%I', v_txt), 'INSERT')
       OR has_any_column_privilege('telvyn_fin_gov', format('public.%I', v_txt), 'UPDATE')
       OR has_table_privilege('telvyn_fin_gov', format('public.%I', v_txt), 'DELETE') THEN
      RAISE EXCEPTION 'DRIFT: telvyn_fin_gov must hold no privilege on % (G-R2)', v_txt;
    END IF;
  END LOOP;
  FOR v_txt IN SELECT unnest(ARRAY['User','Tenant','Membership','Session','StepUpGrant','Permission']) LOOP
    IF has_table_privilege('telvyn_fin_gov', format('public.%I', v_txt), 'SELECT')
       OR has_any_column_privilege('telvyn_fin_gov', format('public.%I', v_txt), 'INSERT')
       OR has_any_column_privilege('telvyn_fin_gov', format('public.%I', v_txt), 'UPDATE')
       OR has_table_privilege('telvyn_fin_gov', format('public.%I', v_txt), 'DELETE') THEN
      RAISE EXCEPTION 'DRIFT: telvyn_fin_gov must hold only column-level SELECT on % (G-R2)', v_txt;
    END IF;
  END LOOP;
  IF has_column_privilege('telvyn_fin_gov', 'public."User"', 'passwordHash', 'SELECT')
     OR has_column_privilege('telvyn_fin_gov', 'public."User"', 'mfaSecretEnc', 'SELECT') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_fin_gov must not read credential columns (G-R2)';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = 'billing' AND pg_get_userbyid(p.proowner) <> 'telvyn_fin_gov'
                AND p.proname IN ('ledger_post','ledger_context_authorize','billing_account_provision','billing_account_transition')
                AND has_function_privilege('telvyn_fin_gov', p.oid, 'EXECUTE')) THEN
    RAISE EXCEPTION 'DRIFT: telvyn_fin_gov may execute a ledger / provisioning entry point (G-R2)';
  END IF;

  -- G-R3 tables, guards and deferred audit triggers.
  FOR r IN SELECT * FROM (VALUES
      ('FinancialPermissionPolicy',     'financial_permission_policy_writer',             'trust_writer_guard',            false),
      ('FinancialPermissionRequest',    'financial_permission_request_guard',             'fin_gov_request_guard',         false),
      ('FinancialPermissionRequest',    'financial_permission_request_truncate',          'fin_gov_truncate_guard',        false),
      ('FinancialPermissionRequest',    'financial_permission_request_event_required',    'fin_gov_event_required',        true),
      ('FinancialPermissionAssignment', 'financial_permission_assignment_guard',          'fin_gov_assignment_guard',      false),
      ('FinancialPermissionAssignment', 'financial_permission_assignment_truncate',       'fin_gov_truncate_guard',        false),
      ('FinancialPermissionAssignment', 'financial_permission_assignment_event_required', 'fin_gov_event_required',        true),
      ('FinancialPermissionEvent',      'financial_permission_event_guard',               'fin_gov_event_guard',           false),
      ('FinancialPermissionEvent',      'financial_permission_event_truncate',            'fin_gov_truncate_guard',        false),
      ('Membership',                    'financial_permission_membership_revoke',         'fin_gov_membership_revoke_trg', false),
      ('User',                          'financial_permission_user_revoke',               'fin_gov_user_revoke_trg',       false),
      ('Tenant',                        'financial_permission_tenant_revoke',             'fin_gov_tenant_revoke_trg',     false),
      ('Tenant',                        'tenant_type_guard',                              'tenant_type_guard',             false)
    ) AS x(tbl, trg, fn, deferred) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
                    WHERE t.tgrelid = format('public.%I', r.tbl)::regclass AND t.tgname = r.trg AND t.tgenabled = 'O'
                      AND p.proname = r.fn AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig)
                      AND (NOT r.deferred OR (t.tgconstraint <> 0 AND t.tgdeferrable AND t.tginitdeferred))) THEN
      RAISE EXCEPTION 'DRIFT: trigger %.% missing, disabled or changed (G-R3)', r.tbl, r.trg;
    END IF;
  END LOOP;
  SELECT count(*) INTO v FROM pg_constraint
   WHERE conrelid = 'public."FinancialPermissionRequest"'::regclass AND contype = 'c';
  IF v < 12 THEN RAISE EXCEPTION 'DRIFT: FinancialPermissionRequest lost a CHECK constraint (found %)', v; END IF;
  SELECT count(*) INTO v FROM pg_constraint
   WHERE conrelid = 'public."FinancialPermissionAssignment"'::regclass AND contype = 'c';
  IF v < 7 THEN RAISE EXCEPTION 'DRIFT: FinancialPermissionAssignment lost a CHECK constraint (found %)', v; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'FinancialPermissionAssignment_one_active'
                  AND indexdef LIKE '%UNIQUE%' AND indexdef LIKE '%ACTIVE%')
     OR NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'FinancialPermissionRequest_one_pending'
                  AND indexdef LIKE '%UNIQUE%' AND indexdef LIKE '%PENDING%') THEN
    RAISE EXCEPTION 'DRIFT: governance uniqueness index missing (G-R3)';
  END IF;
  SELECT count(*) INTO v FROM pg_constraint c
   WHERE c.conrelid IN ('public."FinancialPermissionRequest"'::regclass, 'public."FinancialPermissionAssignment"'::regclass,
                        'public."FinancialPermissionEvent"'::regclass)
     AND c.contype = 'f' AND c.confdeltype = 'r' AND c.confupdtype = 'r';
  IF v < 27 THEN RAISE EXCEPTION 'DRIFT: governance tables lost a RESTRICT foreign key (found %)', v; END IF;

  -- G-R4 governance functions: owner telvyn_fin_gov, hardened, no dynamic SQL;
  -- entry points SECURITY DEFINER; EXECUTE = owner (+ telvyn_finance for entry points).
  SELECT count(*) INTO v FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'billing' AND pg_get_userbyid(p.proowner) = 'telvyn_fin_gov'
     AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig)
     AND p.prosrc !~* '\mexecute\M' AND p.prosrc !~* '\mformat\s*\(';
  -- 13-3C (ADR-0026): + 5 digest-binding wrappers (the originals are now *_core),
  -- funding_actor_hold, funding_actor_eligible and fin_gov_user_email_revoke_trg.
  -- 13-3E (ADR-0028): + bank_recon_actor_hold.
  IF v <> 22 THEN RAISE EXCEPTION 'DRIFT: expected 22 hardened telvyn_fin_gov functions (found %) (G-R4)', v; END IF;
  SELECT count(*) INTO v FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'billing' AND pg_get_userbyid(p.proowner) = 'telvyn_fin_gov' AND p.prosecdef
     AND p.proname IN ('fin_gov_request_create','fin_gov_request_approve','fin_gov_request_reject','fin_gov_request_cancel',
                       'fin_gov_assignment_revoke','fin_gov_expire_due','fin_gov_membership_revoke_trg','fin_gov_user_revoke_trg',
                       'fin_gov_tenant_revoke_trg');
  IF v <> 9 THEN RAISE EXCEPTION 'DRIFT: governance entry points must be SECURITY DEFINER (found %) (G-R4)', v; END IF;
  FOR r IN SELECT p.proname, a.grantee
             FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            WHERE n.nspname = 'billing' AND pg_get_userbyid(p.proowner) = 'telvyn_fin_gov' AND a.privilege_type = 'EXECUTE' LOOP
    CONTINUE WHEN r.grantee = 'telvyn_fin_gov'::regrole;
    CONTINUE WHEN r.grantee = 'telvyn_ledger_fn'::regrole AND r.proname IN ('funding_actor_hold', 'funding_actor_eligible');
    -- 13-3F RECON-OWNER-001: the reconciliation actor hold belongs to the reconciliation owner only.
    CONTINUE WHEN r.grantee = 'telvyn_recon_fn'::regrole AND r.proname = 'bank_recon_actor_hold';
    CONTINUE WHEN r.grantee = 'telvyn_finance'::regrole AND r.proname IN
      ('fin_gov_request_create','fin_gov_request_approve','fin_gov_request_reject','fin_gov_request_cancel',
       'fin_gov_assignment_revoke','fin_gov_expire_due');
    RAISE EXCEPTION 'DRIFT: % is executable by % (G-R4)', r.proname,
      CASE WHEN r.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(r.grantee) END;
  END LOOP;
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = 'billing.fin_gov_actor_check(uuid,uuid,uuid,uuid,text,text)'::regprocedure;
  IF v_txt NOT LIKE '%FG001%' OR v_txt NOT LIKE '%FG002%' OR v_txt NOT LIKE '%FG003%'
     OR v_txt NOT LIKE '%"consumedAt" = transaction_timestamp()%' OR v_txt NOT LIKE '%"sessionId" = p_session_id%'
     OR v_txt NOT LIKE '%"revokedAt" IS NULL%' OR v_txt NOT LIKE '%''PLATFORM''%'
     OR v_txt NOT LIKE '%g."expiresAt" > transaction_timestamp()%' OR v_txt NOT LIKE '%g."expiresAt" > clock_timestamp()%'
     OR v_txt NOT LIKE '%s."expiresAt" > clock_timestamp()%' OR v_txt NOT LIKE '%g."createdAt" <= transaction_timestamp()%' THEN
    RAISE EXCEPTION 'DRIFT: fin_gov_actor_check lost an actor / authority / step-up / expiry check (G-R4)';
  END IF;
  -- G-R8 (20261130210200): an expired step-up grant can never be consumed (SG004),
  -- whichever identity stamps consumedAt.
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
                  WHERE t.tgrelid = 'public."StepUpGrant"'::regclass AND t.tgname = 'step_up_grant_expiry_guard'
                    AND t.tgenabled = 'O' AND NOT p.prosecdef AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig)
                    AND p.prosrc LIKE '%SG004%' AND p.prosrc LIKE '%"expiresAt" <= clock_timestamp()%'
                    AND p.prosrc LIKE '%transaction_timestamp() < OLD."createdAt"%') THEN
    RAISE EXCEPTION 'DRIFT: StepUpGrant expiry guard missing, disabled or changed (G-R8)';
  END IF;
  -- G-R9 (20261130210300 security-review hardening): subject locks, policy-checked
  -- helper, database-level FIXTURE marker, one revoke per grant, owner-only tenant type.
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = 'billing.fin_gov_request_approve_core(uuid,uuid,uuid,uuid,uuid,text)'::regprocedure;
  IF v_txt NOT LIKE '%pg_advisory_xact_lock(hashtextextended(''telvyn.fin_gov.membership:''%' THEN
    RAISE EXCEPTION 'DRIFT: fin_gov_request_approve lost its subject locks (G-R9)';
  END IF;
  FOR v_txt IN SELECT unnest(ARRAY['fin_gov_membership_revoke_trg','fin_gov_user_revoke_trg','fin_gov_tenant_revoke_trg']) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                    WHERE n.nspname = 'billing' AND p.proname = v_txt AND p.prosrc LIKE '%pg_advisory_xact_lock%') THEN
      RAISE EXCEPTION 'DRIFT: % lost its subject lock (G-R9)', v_txt;
    END IF;
  END LOOP;
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = 'billing.billing_account_actor_has_permission(uuid,uuid,text)'::regprocedure;
  IF v_txt NOT LIKE '%"allowedTenantTypes"%' THEN
    RAISE EXCEPTION 'DRIFT: effective-authority helper no longer re-checks the policy tenant types (G-R9)';
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'billing' AND p.proname = 'fin_gov_assignment_guard';
  IF v_txt NOT LIKE '%pg_db_role_setting%' OR v_txt LIKE '%current_setting(''telvyn.e2e_instance''%' THEN
    RAISE EXCEPTION 'DRIFT: FIXTURE interlock must read the database-level marker, not the session (G-R9)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'FinancialPermissionEvent_revoke_grant_once'
                  AND indexdef LIKE '%UNIQUE%' AND indexdef LIKE '%ASSIGNMENT_REVOKED%') THEN
    RAISE EXCEPTION 'DRIFT: one-revoke-per-grant index missing (G-R9)';
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'billing' AND p.proname = 'tenant_type_guard';
  IF v_txt IS NULL OR v_txt NOT LIKE '%AZ012%' THEN
    RAISE EXCEPTION 'DRIFT: Tenant.type owner-only guard missing (G-R9)';
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = 'billing.fin_gov_request_approve_core(uuid,uuid,uuid,uuid,uuid,text)'::regprocedure;
  IF v_txt NOT LIKE '%FOR UPDATE%' OR v_txt NOT LIKE '%FG016%' OR v_txt NOT LIKE '%FG020%' OR v_txt NOT LIKE '%FG021%'
     OR v_txt NOT LIKE '%FG022%' OR v_txt NOT LIKE '%FG012%' OR v_txt NOT LIKE '%''financial_permission.approve''%' THEN
    RAISE EXCEPTION 'DRIFT: fin_gov_request_approve lost a lock / stale / separation / revalidation check (G-R4)';
  END IF;

  -- G-R5 effective authority: billing.* keys resolve through ACTIVE assignments only.
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = 'billing.billing_account_actor_has_permission(uuid,uuid,text)'::regprocedure;
  IF v_txt NOT LIKE '%"FinancialPermissionAssignment"%' OR v_txt NOT LIKE '%p_key LIKE ''billing.\%''%'
     OR v_txt NOT LIKE '%"mfaEnabled"%' THEN
    RAISE EXCEPTION 'DRIFT: billing_account_actor_has_permission no longer resolves billing.* through governed assignments (G-R5)';
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc
   WHERE oid = 'billing.billing_account_provision_core(uuid,uuid,uuid,uuid,"Currency",text,boolean,text,text,text)'::regprocedure;
  IF v_txt LIKE '%"RolePermission"%' OR v_txt NOT LIKE '%billing_account_actor_has_permission%' THEN
    RAISE EXCEPTION 'DRIFT: billing_account_provision BP002 bypasses the governed helper (G-R5)';
  END IF;

  -- G-R6 runtime boundaries: no runtime identity writes governance tables directly;
  -- telvyn_app reads only the TenantGuard columns; telvyn_authn nothing.
  FOR r IN SELECT w.who, t.tbl FROM unnest(ARRAY['telvyn_app','telvyn_authn','telvyn_finance']) w(who),
                  unnest(ARRAY['FinancialPermissionPolicy','FinancialPermissionRequest','FinancialPermissionAssignment',
                               'FinancialPermissionEvent']) t(tbl) LOOP
    IF has_any_column_privilege(r.who, format('public.%I', r.tbl), 'INSERT')
       OR has_any_column_privilege(r.who, format('public.%I', r.tbl), 'UPDATE')
       OR has_table_privilege(r.who, format('public.%I', r.tbl), 'DELETE')
       OR has_table_privilege(r.who, format('public.%I', r.tbl), 'TRUNCATE') THEN
      RAISE EXCEPTION 'DRIFT: % may write % directly (G-R6)', r.who, r.tbl;
    END IF;
  END LOOP;
  SELECT string_agg(column_name, ',' ORDER BY column_name) INTO v_txt FROM information_schema.column_privileges
   WHERE table_schema = 'public' AND table_name = 'FinancialPermissionAssignment' AND grantee = 'telvyn_app' AND privilege_type = 'SELECT';
  IF v_txt IS DISTINCT FROM 'id,membershipId,permissionKey,status'
     OR has_any_column_privilege('telvyn_app', 'public."FinancialPermissionRequest"', 'SELECT')
     OR has_any_column_privilege('telvyn_app', 'public."FinancialPermissionEvent"', 'SELECT')
     OR has_any_column_privilege('telvyn_authn', 'public."FinancialPermissionAssignment"', 'SELECT') THEN
    RAISE EXCEPTION 'DRIFT: runtime read scope on governance tables changed (G-R6): %', coalesce(v_txt, '<none>');
  END IF;

  -- G-R7 rows: exact policy catalogue; no FIXTURE row without the E2E marker
  -- (BOOTSTRAP is limited to governance keys by CHECK).
  SELECT string_agg("permissionKey" || ':' || "grantPath", ',' ORDER BY "permissionKey") INTO v_txt
    FROM public."FinancialPermissionPolicy";
  IF v_txt IS DISTINCT FROM 'billing.account.close:GOVERNED,billing.account.provision:GOVERNED,billing.account.read:GOVERNED,'
                            'billing.account.suspend:GOVERNED,billing.audit.read:GOVERNED,billing.balance.read:GOVERNED,billing.funding.manual:GOVERNED,'
                            'billing.governance.approve:OWNER_ONLY,'
                            'billing.governance.read:OWNER_ONLY,billing.governance.request:OWNER_ONLY,'
                            'billing.governance.revoke:OWNER_ONLY,billing.lifecycle.read:GOVERNED,'
                            'billing.recon.approve:GOVERNED,billing.recon.import:GOVERNED,'
                            'billing.recon.propose:GOVERNED,billing.recon.read:GOVERNED' THEN
    RAISE EXCEPTION 'DRIFT: FinancialPermissionPolicy catalogue changed (G-R7): %', coalesce(v_txt, '<none>');
  END IF;
  SELECT substring(c FROM '^telvyn\.e2e_instance=(.*)$') INTO v_marker
    FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase, unnest(s.setconfig) c
   WHERE d.datname = current_database() AND s.setrole = 0 AND c LIKE 'telvyn.e2e_instance=%';
  SELECT count(*) INTO v FROM public."FinancialPermissionAssignment" WHERE "kind" = 'FIXTURE';
  IF v <> 0 AND v_marker IS NULL THEN
    RAISE EXCEPTION 'DRIFT: % FIXTURE assignment(s) on a database with no E2E instance marker (G-R7)', v;
  END IF;
END
$$;

\echo 'FIN_GOV_DRIFT_OK: governance owner, tables, guards, deferred audit, functions, ACLs, effective-authority helper, policy catalogue and step-up expiry guard verified.'

-- ---- TB-RR-1 process isolation (ADR-0025 I4/I8; migration 20261201090000) ----
-- Operation-bound step-up digest (format, immutability, privilege matrix) and the
-- least-privilege column reads of User / Membership by the trust identities.
DO $$
DECLARE
  v int; v_txt text; r record;
BEGIN
  SELECT count(*) INTO v FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'StepUpGrant' AND column_name = 'operationDigest'
     AND data_type = 'text' AND is_nullable = 'YES';
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: StepUpGrant.operationDigest missing or wrong type'; END IF;
  SELECT pg_get_constraintdef(oid) INTO v_txt FROM pg_constraint
   WHERE conname = 'StepUpGrant_operationDigest_format_chk' AND conrelid = 'public."StepUpGrant"'::regclass AND contype = 'c';
  IF v_txt IS NULL OR position('[0-9a-f]{64}' IN v_txt) = 0 THEN
    RAISE EXCEPTION 'DRIFT: StepUpGrant_operationDigest_format_chk missing or changed';
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = 'billing.step_up_grant_guard()'::regprocedure;
  IF v_txt IS NULL OR position('NEW."operationDigest" IS DISTINCT FROM OLD."operationDigest"' IN v_txt) = 0 THEN
    RAISE EXCEPTION 'DRIFT: step_up_grant_guard no longer makes operationDigest immutable (SG001)';
  END IF;

  -- Digest: authn inserts, finance reads, app holds nothing; nobody updates it.
  IF has_column_privilege('telvyn_app', 'public."StepUpGrant"', 'operationDigest', 'SELECT')
     OR has_column_privilege('telvyn_app', 'public."StepUpGrant"', 'operationDigest', 'INSERT')
     OR has_column_privilege('telvyn_app', 'public."StepUpGrant"', 'operationDigest', 'UPDATE') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_app has a privilege on StepUpGrant.operationDigest';
  END IF;
  IF NOT has_column_privilege('telvyn_authn', 'public."StepUpGrant"', 'operationDigest', 'INSERT')
     OR has_column_privilege('telvyn_authn', 'public."StepUpGrant"', 'operationDigest', 'UPDATE') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_authn must INSERT (never UPDATE) StepUpGrant.operationDigest';
  END IF;
  IF NOT has_column_privilege('telvyn_finance', 'public."StepUpGrant"', 'operationDigest', 'SELECT')
     OR has_column_privilege('telvyn_finance', 'public."StepUpGrant"', 'operationDigest', 'INSERT')
     OR has_column_privilege('telvyn_finance', 'public."StepUpGrant"', 'operationDigest', 'UPDATE') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_finance must only read StepUpGrant.operationDigest';
  END IF;

  -- User / Membership: column reads only, exactly the documented sets.
  IF has_table_privilege('telvyn_authn', 'public."User"', 'SELECT')
     OR has_table_privilege('telvyn_finance', 'public."User"', 'SELECT')
     OR has_table_privilege('telvyn_finance', 'public."Membership"', 'SELECT') THEN
    RAISE EXCEPTION 'DRIFT: a trust identity regained a table-level SELECT on User / Membership';
  END IF;
  FOR r IN
    SELECT w.who, w.tbl, a.attname,
           a.attname = ANY(w.allowed) AS allowed
      FROM (VALUES
              -- 13-3C-V: + emailVerifiedAt (confirmations go to the verified address only).
              ('telvyn_authn',   'User',       ARRAY['id','email','emailVerifiedAt','status','deletedAt','mfaEnabled','mfaSecretEnc','mfaLastTotpStep']),
              ('telvyn_finance', 'User',       ARRAY['id','status','deletedAt','mfaEnabled']),
              ('telvyn_finance', 'Membership', ARRAY['id','userId','tenantId','status','deletedAt'])
           ) AS w(who, tbl, allowed)
      JOIN pg_attribute a ON a.attrelid = format('public.%I', w.tbl)::regclass AND a.attnum > 0 AND NOT a.attisdropped
  LOOP
    IF has_column_privilege(r.who, format('public.%I', r.tbl), r.attname, 'SELECT') IS DISTINCT FROM r.allowed THEN
      RAISE EXCEPTION 'DRIFT: % SELECT on %.% is % (expected %)', r.who, r.tbl, r.attname,
        has_column_privilege(r.who, format('public.%I', r.tbl), r.attname, 'SELECT'), r.allowed;
    END IF;
  END LOOP;
END
$$;

\echo 'PROCESS_ISOLATION_DRIFT_OK: step-up operation digest (format, immutability, authn-insert / finance-read / app-none) and trust-identity column reads verified.'

-- =============================================================================
-- GOVERNANCE ACTOR SERIALIZATION (TB-RR-1; migrations 20261201090100 + 20261201090300).
-- fin_gov_actor_check serializes with every revocation path of the actor: the
-- user / membership / tenant advisory locks of the revoke triggers, FOR SHARE on
-- the actor's own governance assignment, VOLATILE (fresh snapshot after locks).
-- =============================================================================
DO $$
DECLARE
  v_oid oid := 'billing.fin_gov_actor_check(uuid,uuid,uuid,uuid,text,text)'::regprocedure;
  v_src text; v_owner text; v_vol "char"; v_def boolean;
BEGIN
  SELECT prosrc, pg_get_userbyid(proowner), provolatile, prosecdef INTO v_src, v_owner, v_vol, v_def FROM pg_proc WHERE oid = v_oid;
  IF v_owner <> 'telvyn_fin_gov' THEN RAISE EXCEPTION 'DRIFT: fin_gov_actor_check owner is %', v_owner; END IF;
  IF v_vol <> 'v' THEN RAISE EXCEPTION 'DRIFT: fin_gov_actor_check is no longer VOLATILE (stale snapshot after the locks)'; END IF;
  IF position('telvyn.fin_gov.user:' IN v_src) = 0 OR position('telvyn.fin_gov.membership:' IN v_src) = 0
     OR position('telvyn.fin_gov.tenant:' IN v_src) = 0 OR position('pg_advisory_xact_lock' IN v_src) = 0 THEN
    RAISE EXCEPTION 'DRIFT: fin_gov_actor_check lost an actor revocation lock';
  END IF;
  IF position('FOR SHARE OF a' IN v_src) = 0 THEN
    RAISE EXCEPTION 'DRIFT: fin_gov_actor_check no longer locks the actor''s governance assignment FOR SHARE';
  END IF;
  -- 20261201090300: platform-tenant key FIRST (no lock cycle with the subject keys), INVOKER, pinned search_path.
  IF position('telvyn.fin_gov.tenant:' IN v_src) > position('telvyn.fin_gov.user:' IN v_src) THEN
    RAISE EXCEPTION 'DRIFT: fin_gov_actor_check must take the tenant lock before the user lock (deadlock with subject locks)';
  END IF;
  IF v_def OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_oid AND 'search_path=pg_catalog, pg_temp' = ANY (proconfig)) THEN
    RAISE EXCEPTION 'DRIFT: fin_gov_actor_check must be SECURITY INVOKER with search_path pinned';
  END IF;
  -- The lock keys must match the revocation triggers' keys exactly.
  IF NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                  WHERE n.nspname = 'billing' AND p.oid <> v_oid AND p.prosrc LIKE '%telvyn.fin_gov.membership:%')
     OR NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                  WHERE n.nspname = 'billing' AND p.oid <> v_oid AND p.prosrc LIKE '%telvyn.fin_gov.user:%')
     OR NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                  WHERE n.nspname = 'billing' AND p.oid <> v_oid AND p.prosrc LIKE '%telvyn.fin_gov.tenant:%') THEN
    RAISE EXCEPTION 'DRIFT: a revocation path no longer takes the shared fin_gov lock keys';
  END IF;
  IF has_function_privilege('public', v_oid, 'EXECUTE') OR has_function_privilege('telvyn_app', v_oid, 'EXECUTE')
     OR has_function_privilege('telvyn_finance', v_oid, 'EXECUTE') OR has_function_privilege('telvyn_authn', v_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'DRIFT: fin_gov_actor_check is directly executable by a runtime identity';
  END IF;
END
$$;

\echo 'GOV_ACTOR_SERIALIZATION_DRIFT_OK: fin_gov_actor_check owner, VOLATILE, shared revocation lock keys, FOR SHARE on the actor assignment and ACL verified.'

-- =============================================================================
-- GENERAL RUNTIME TOTP ISOLATION (TB-RR-1; migration 20261201090200).
-- telvyn_app reads every User column except the TOTP material.
-- =============================================================================
DO $$
DECLARE
  r record;
  v_denied text[] := ARRAY['mfaSecretEnc','mfaLastTotpStep'];
BEGIN
  IF has_table_privilege('telvyn_app', 'public."User"', 'SELECT') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_app regained table-level SELECT on User (TOTP material readable)';
  END IF;
  FOR r IN SELECT a.attname FROM pg_attribute a
            WHERE a.attrelid = 'public."User"'::regclass AND a.attnum > 0 AND NOT a.attisdropped LOOP
    IF r.attname = ANY (v_denied) AND has_column_privilege('telvyn_app', 'public."User"', r.attname, 'SELECT') THEN
      RAISE EXCEPTION 'DRIFT: telvyn_app can read User.%', r.attname;
    END IF;
    -- 20261201090300: no UPDATE of the MFA columns or the key (AZ010 equality oracle).
    IF r.attname IN ('mfaEnabled','mfaSecretEnc','mfaLastTotpStep','id')
       AND has_column_privilege('telvyn_app', 'public."User"', r.attname, 'UPDATE') THEN
      RAISE EXCEPTION 'DRIFT: telvyn_app can UPDATE User.%', r.attname;
    END IF;
  END LOOP;
  IF has_table_privilege('telvyn_app', 'public."User"', 'UPDATE') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_app regained table-level UPDATE on User';
  END IF;
END
$$;

\echo 'GENERAL_RUNTIME_TOTP_ISOLATION_DRIFT_OK: telvyn_app cannot read User.mfaSecretEnc / mfaLastTotpStep nor UPDATE any MFA column.'

-- =============================================================================
-- Phase 13-3C — prepaid manual funding (ADR-0026; migration 20261201120000).
-- RR-2 digest-bound wrappers, RR-TXSIG-001 confirmation, cash_clearing, the
-- funding request table, its definers, guards and grants.
-- =============================================================================
DO $$
DECLARE
  v int;
  v_txt text;
  r record;
BEGIN
  -- F8 wrappers: original names, SECURITY DEFINER, same owner, digest assertion, core call;
  -- the cores keep their bodies and lose every runtime EXECUTE.
  FOR r IN SELECT * FROM (VALUES
      ('billing.billing_account_provision(uuid,uuid,uuid,uuid,"Currency",text,boolean,text,text,text)',
       'billing.billing_account_provision_core(uuid,uuid,uuid,uuid,"Currency",text,boolean,text,text,text)',
       'telvyn_ledger_fn', 'BP003', 'billing_account.provision'),
      ('billing.billing_account_transition(uuid,uuid,uuid,uuid,"BillingAccountStatus",text,text,text)',
       'billing.billing_account_transition_core(uuid,uuid,uuid,uuid,"BillingAccountStatus",text,text,text)',
       'telvyn_ledger_fn', 'BL003', 'billing_account.transition'),
      ('billing.fin_gov_request_create(uuid,uuid,uuid,uuid,uuid,text,text,text,text)',
       'billing.fin_gov_request_create_core(uuid,uuid,uuid,uuid,uuid,text,text,text,text)',
       'telvyn_fin_gov', 'FG003', 'financial_permission.request'),
      ('billing.fin_gov_request_approve(uuid,uuid,uuid,uuid,uuid,text)',
       'billing.fin_gov_request_approve_core(uuid,uuid,uuid,uuid,uuid,text)',
       'telvyn_fin_gov', 'FG003', 'financial_permission.approve'),
      ('billing.fin_gov_request_reject(uuid,uuid,uuid,uuid,uuid,text)',
       'billing.fin_gov_request_reject_core(uuid,uuid,uuid,uuid,uuid,text)',
       'telvyn_fin_gov', 'FG003', 'financial_permission.reject'),
      ('billing.fin_gov_request_cancel(uuid,uuid,uuid,uuid,uuid)',
       'billing.fin_gov_request_cancel_core(uuid,uuid,uuid,uuid,uuid)',
       'telvyn_fin_gov', 'FG003', 'financial_permission.cancel'),
      ('billing.fin_gov_assignment_revoke(uuid,uuid,uuid,uuid,uuid,text)',
       'billing.fin_gov_assignment_revoke_core(uuid,uuid,uuid,uuid,uuid,text)',
       'telvyn_fin_gov', 'FG003', 'financial_permission.revoke')
    ) AS t(wrapper, core, owner, code, purpose) LOOP
    SELECT p.prosrc INTO v_txt FROM pg_proc p
     WHERE p.oid = to_regprocedure(r.wrapper) AND p.prosecdef AND pg_get_userbyid(p.proowner) = r.owner
       AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig);
    IF v_txt IS NULL OR v_txt NOT LIKE '%step_up_digest_matches%' OR v_txt NOT LIKE '%' || r.code || '%'
       OR v_txt NOT LIKE '%''' || r.purpose || '''%'
       OR v_txt NOT LIKE '%' || split_part(split_part(r.core, '.', 2), '(', 1) || '%'
       OR v_txt ~* '\mexecute\M' THEN
      RAISE EXCEPTION 'DRIFT: digest-binding wrapper % missing or changed (ADR-0026 F8)', r.wrapper;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure(r.core) AND p.prosecdef
                     AND pg_get_userbyid(p.proowner) = r.owner) THEN
      RAISE EXCEPTION 'DRIFT: % missing or changed (ADR-0026 F8)', r.core;
    END IF;
    SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
      FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = to_regprocedure(r.wrapper) AND a.privilege_type = 'EXECUTE';
    IF v_txt IS DISTINCT FROM 'telvyn_finance,' || r.owner AND v_txt IS DISTINCT FROM r.owner || ',telvyn_finance' THEN
      RAISE EXCEPTION 'DRIFT: % EXECUTE grantees changed: %', r.wrapper, coalesce(v_txt, '<none>');
    END IF;
    SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',') INTO v_txt
      FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = to_regprocedure(r.core) AND a.privilege_type = 'EXECUTE';
    IF v_txt IS DISTINCT FROM r.owner THEN
      RAISE EXCEPTION 'DRIFT: % must be executable by its owner only (found %)', r.core, coalesce(v_txt, '<none>');
    END IF;
  END LOOP;

  -- Digest parity (TypeScript vector; operation-digest unit test pins the same value).
  IF "billing"."operation_digest"('billing_account.provision', jsonb_build_object(
       'targetTenantId', '01900000-0000-7000-8000-0000000000e1', 'currency', 'USD', 'label', 'Main',
       'isDefault', false, 'idempotencyKey', 'unit-digest-0001'))
     <> 'df683cbc54451dba9b72b1fbc04a69c9c99761df80874f5b97cdd326f65fba5a' THEN
    RAISE EXCEPTION 'DRIFT: billing.operation_digest no longer matches the TypeScript canonical digest (ADR-0026 F8)';
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = 'billing.step_up_requires_confirmation(text)'::regprocedure;
  IF v_txt IS NULL OR v_txt NOT LIKE '%''prepaid.funding.request''%' OR v_txt NOT LIKE '%''prepaid.funding.approve''%' THEN
    RAISE EXCEPTION 'DRIFT: the confirmation-required purposes changed (ADR-0026 F9)';
  END IF;

  -- F5 funding definers: owner telvyn_ledger_fn, hardened, lock_timeout, actor hold + digest step-up.
  FOR r IN SELECT * FROM (VALUES
      ('billing.prepaid_funding_request_create(uuid,uuid,uuid,uuid,uuid,"Currency",bigint,text,date,text)', 'prepaid.funding.request'),
      ('billing.prepaid_funding_request_approve(uuid,uuid,uuid,uuid,uuid,text)', 'prepaid.funding.approve'),
      ('billing.prepaid_funding_request_reject(uuid,uuid,uuid,uuid,uuid,text)', 'prepaid.funding.reject'),
      ('billing.prepaid_funding_request_cancel(uuid,uuid,uuid,uuid,uuid)', 'prepaid.funding.cancel')
    ) AS t(sig, purpose) LOOP
    SELECT p.prosrc INTO v_txt FROM pg_proc p
     WHERE p.oid = to_regprocedure(r.sig) AND p.prosecdef AND pg_get_userbyid(p.proowner) = 'telvyn_ledger_fn'
       AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig) AND 'lock_timeout=2s' = ANY (p.proconfig);
    IF v_txt IS NULL OR v_txt NOT LIKE '%funding_actor_hold%' OR v_txt NOT LIKE '%funding_step_up_ok%'
       OR v_txt NOT LIKE '%''' || r.purpose || '''%' OR v_txt NOT LIKE '%FN003%' OR v_txt ~* '\mexecute\M' THEN
      RAISE EXCEPTION 'DRIFT: funding definer % missing or changed (ADR-0026 F5)', r.sig;
    END IF;
    SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
      FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = to_regprocedure(r.sig) AND a.privilege_type = 'EXECUTE';
    IF v_txt IS DISTINCT FROM 'telvyn_finance,telvyn_ledger_fn' THEN
      RAISE EXCEPTION 'DRIFT: % EXECUTE grantees changed: %', r.sig, coalesce(v_txt, '<none>');
    END IF;
  END LOOP;
  SELECT prosrc INTO v_txt FROM pg_proc
   WHERE oid = 'billing.prepaid_funding_request_approve(uuid,uuid,uuid,uuid,uuid,text)'::regprocedure;
  IF v_txt NOT LIKE '%FN012%' OR v_txt NOT LIKE '%FN020%' OR v_txt NOT LIKE '%''REQUESTER''%'
     OR v_txt NOT LIKE '%"LedgerPostingAuthorization"%' OR v_txt NOT LIKE '%"billing"."ledger_post"%'
     OR v_txt NOT LIKE '%''cash_clearing:''%' OR v_txt NOT LIKE '%''prepaid.funding:''%'
     OR v_txt NOT LIKE '%prepaid_funding_audit%' OR v_txt NOT LIKE '%FOR UPDATE%' THEN
    RAISE EXCEPTION 'DRIFT: prepaid_funding_request_approve lost a separation / staleness / posting / audit step';
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = 'billing.funding_step_up_ok(uuid,uuid,uuid,uuid,text,jsonb)'::regprocedure;
  IF v_txt NOT LIKE '%operation_digest%' OR v_txt NOT LIKE '%"StepUpConfirmation"%'
     OR v_txt NOT LIKE '%"consumedAt" = transaction_timestamp()%' OR v_txt NOT LIKE '%s."revokedAt" IS NULL%' THEN
    RAISE EXCEPTION 'DRIFT: funding_step_up_ok lost its digest / confirmation / freshness checks';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'billing.funding_actor_hold(uuid,uuid,text)'::regprocedure
                   AND p.prosecdef AND pg_get_userbyid(p.proowner) = 'telvyn_fin_gov'
                   AND p.prosrc LIKE '%FOR SHARE OF a%' AND p.prosrc LIKE '%''billing.funding.manual''%'
                   AND position('telvyn.fin_gov.tenant:' IN p.prosrc) < position('telvyn.fin_gov.user:' IN p.prosrc)) THEN
    RAISE EXCEPTION 'DRIFT: funding_actor_hold missing or changed (lock order / FOR SHARE)';
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = 'billing.ledger_context_authorize(text,uuid,uuid,uuid,uuid)'::regprocedure;
  IF v_txt NOT LIKE '%LC008%' OR v_txt NOT LIKE '%"authorizationPath" <> ''CONTEXT''%' THEN
    RAISE EXCEPTION 'DRIFT: ledger_context_authorize no longer refuses DEDICATED operations (LC008)';
  END IF;

  -- F1 cash_clearing: one platform ASSET / DEBIT account per currency; prefix reserved.
  SELECT count(*) INTO v FROM public."LedgerAccount" l
   WHERE starts_with(l."code", 'cash_clearing:') AND l."tenantId" IS NULL AND l."billingAccountId" IS NULL
     AND l."type" = 'ASSET' AND l."normalBalance" = 'DEBIT' AND l."code" = 'cash_clearing:' || l."currency"::text;
  IF v <> cardinality(enum_range(NULL::public."Currency"))
     OR EXISTS (SELECT 1 FROM public."LedgerAccount" l WHERE starts_with(l."code", 'cash_clearing:') AND l."tenantId" IS NOT NULL) THEN
    RAISE EXCEPTION 'DRIFT: cash_clearing accounts changed (found % platform rows) (ADR-0026 F1)', v;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LedgerAccount_cash_clearing_reserved_chk' AND convalidated)
     OR NOT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'LedgerAccount_cash_clearing_currency_key' AND indexdef LIKE '%UNIQUE%') THEN
    RAISE EXCEPTION 'DRIFT: cash_clearing reservation constraint / index missing';
  END IF;

  -- F4 request table: CHECKs, live-reference uniqueness, guards, deferred FN090.
  SELECT count(*) INTO v FROM pg_constraint
   WHERE conrelid = 'public."PrepaidFundingRequest"'::regclass AND contype = 'c' AND convalidated;
  IF v < 8 THEN RAISE EXCEPTION 'DRIFT: PrepaidFundingRequest lost a CHECK constraint (found %)', v; END IF;
  SELECT count(*) INTO v FROM pg_constraint
   WHERE conrelid = 'public."PrepaidFundingRequest"'::regclass AND contype = 'f' AND confdeltype = 'r' AND confupdtype = 'r';
  IF v <> 9 THEN RAISE EXCEPTION 'DRIFT: PrepaidFundingRequest must have 9 RESTRICT foreign keys (found %)', v; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'PrepaidFundingRequest_live_bank_reference_key'
                    AND indexdef LIKE '%UNIQUE%' AND indexdef LIKE '%PENDING%' AND indexdef LIKE '%APPROVED%'
                    AND indexdef LIKE '%regexp_replace%') THEN
    RAISE EXCEPTION 'DRIFT: live bank-reference uniqueness missing (FN011)';
  END IF;
  SELECT count(*) INTO v FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
   WHERE t.tgrelid = 'public."PrepaidFundingRequest"'::regclass AND t.tgenabled = 'O'
     AND ((t.tgname = 'prepaid_funding_request_guard' AND (t.tgtype & 31) = 31 AND NOT p.prosecdef)
       OR (t.tgname = 'prepaid_funding_request_no_truncate' AND (t.tgtype & 32) = 32)
       OR (t.tgname = 'prepaid_funding_request_writer_guard' AND p.proname = 'trust_writer_guard'
           AND encode(t.tgargs, 'escape') = 'telvyn_ledger_fn\000')
       OR (t.tgname = 'prepaid_funding_audit_required' AND t.tgdeferrable AND t.tginitdeferred AND p.prosecdef));
  IF v <> 4 THEN RAISE EXCEPTION 'DRIFT: PrepaidFundingRequest triggers missing or changed (found % of 4)', v; END IF;

  -- F8 audit: ALLOWED prepaid.funding.* rows only from the definer owner (FA006).
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
                  WHERE t.tgrelid = 'public."FinancialAuditEvent"'::regclass AND t.tgname = 'financial_audit_funding_guard'
                    AND t.tgenabled = 'O' AND NOT p.prosecdef AND p.prosrc LIKE '%FA006%') THEN
    RAISE EXCEPTION 'DRIFT: FA006 funding audit guard missing (ADR-0026 F8)';
  END IF;

  -- F9 confirmation + outbox: authn-only writers, guards, CHECKs.
  SELECT count(*) INTO v FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
   WHERE t.tgenabled = 'O' AND (
         (t.tgrelid = 'public."StepUpConfirmation"'::regclass AND t.tgname IN ('step_up_confirmation_guard','step_up_confirmation_no_truncate'))
      OR (t.tgrelid = 'public."StepUpConfirmation"'::regclass AND t.tgname = 'step_up_confirmation_writer_guard'
          AND encode(t.tgargs, 'escape') = 'telvyn_authn\000')
      OR (t.tgrelid = 'public."AuthnMessageOutbox"'::regclass AND t.tgname IN ('authn_message_outbox_guard','authn_message_outbox_no_truncate'))
      OR (t.tgrelid = 'public."AuthnMessageOutbox"'::regclass AND t.tgname = 'authn_message_outbox_writer_guard'
          AND encode(t.tgargs, 'escape') = 'telvyn_authn\000'));
  IF v <> 6 THEN RAISE EXCEPTION 'DRIFT: confirmation / outbox triggers missing or changed (found % of 6)', v; END IF;
  SELECT pg_get_constraintdef(oid) INTO v_txt FROM pg_constraint WHERE conname = 'StepUpConfirmation_lifetime_chk';
  IF v_txt IS NULL OR (v_txt NOT LIKE '%00:05:00%' AND v_txt NOT LIKE '%300 seconds%') THEN
    RAISE EXCEPTION 'DRIFT: confirmation lifetime bound changed: %', coalesce(v_txt, '<none>');
  END IF;
  SELECT pg_get_constraintdef(oid) INTO v_txt FROM pg_constraint WHERE conname = 'StepUpConfirmation_attempts_chk';
  IF v_txt IS NULL OR v_txt NOT LIKE '%5%' THEN
    RAISE EXCEPTION 'DRIFT: confirmation attempt bound changed';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'financial_permission_user_email_revoke'
                    AND tgrelid = 'public."User"'::regclass AND tgenabled = 'O') THEN
    RAISE EXCEPTION 'DRIFT: email-change revocation trigger missing (ADR-0026 F9)';
  END IF;

  -- Runtime grants on the 13-3C tables.
  FOR r IN SELECT w.who, t.tbl FROM unnest(ARRAY['telvyn_app','telvyn_finance']) w(who),
                  unnest(ARRAY['StepUpConfirmation','AuthnMessageOutbox']) t(tbl) LOOP
    IF has_any_column_privilege(r.who, format('public.%I', r.tbl), 'SELECT,INSERT,UPDATE')
       OR has_table_privilege(r.who, format('public.%I', r.tbl), 'DELETE,TRUNCATE') THEN
      RAISE EXCEPTION 'DRIFT: % must hold no privilege on % (ADR-0026 F9)', r.who, r.tbl;
    END IF;
  END LOOP;
  IF has_any_column_privilege('telvyn_app', 'public."PrepaidFundingRequest"', 'SELECT,INSERT,UPDATE')
     OR has_any_column_privilege('telvyn_authn', 'public."PrepaidFundingRequest"', 'SELECT,INSERT,UPDATE')
     OR has_any_column_privilege('telvyn_finance', 'public."PrepaidFundingRequest"', 'INSERT,UPDATE')
     OR NOT has_table_privilege('telvyn_finance', 'public."PrepaidFundingRequest"', 'SELECT')
     OR has_table_privilege('telvyn_finance', 'public."PrepaidFundingRequest"', 'DELETE,TRUNCATE') THEN
    RAISE EXCEPTION 'DRIFT: PrepaidFundingRequest runtime grants changed (finance read-only, app/authn none)';
  END IF;
  SELECT string_agg(column_name, ',' ORDER BY column_name) INTO v_txt FROM information_schema.column_privileges
   WHERE table_schema = 'public' AND table_name = 'StepUpConfirmation' AND grantee = 'telvyn_authn' AND privilege_type = 'UPDATE';
  IF v_txt IS DISTINCT FROM 'attempts,confirmedAt,supersededAt,updatedAt' THEN
    RAISE EXCEPTION 'DRIFT: telvyn_authn StepUpConfirmation UPDATE columns are %', coalesce(v_txt, '<none>');
  END IF;
  SELECT string_agg(column_name, ',' ORDER BY column_name) INTO v_txt FROM information_schema.column_privileges
   WHERE table_schema = 'public' AND table_name = 'AuthnMessageOutbox' AND grantee = 'telvyn_authn' AND privilege_type = 'UPDATE';
  IF v_txt IS DISTINCT FROM 'sentAt,updatedAt' THEN
    RAISE EXCEPTION 'DRIFT: telvyn_authn AuthnMessageOutbox UPDATE columns are %', coalesce(v_txt, '<none>');
  END IF;
  IF NOT has_function_privilege('telvyn_authn', 'billing.funding_confirmation_view(uuid,uuid,uuid,uuid)', 'EXECUTE')
     OR has_function_privilege('telvyn_finance', 'billing.funding_confirmation_view(uuid,uuid,uuid,uuid)', 'EXECUTE')
     OR has_function_privilege('telvyn_app', 'billing.funding_confirmation_view(uuid,uuid,uuid,uuid)', 'EXECUTE')
     OR has_function_privilege('telvyn_authn', 'billing.funding_actor_eligible(uuid,uuid)', 'EXECUTE')
     OR has_function_privilege('telvyn_finance', 'billing.funding_actor_eligible(uuid,uuid)', 'EXECUTE')
     OR has_function_privilege('telvyn_app', 'billing.funding_actor_eligible(uuid,uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DRIFT: funding_confirmation_view must be executable by telvyn_authn only';
  END IF;
END
$$;

\echo 'PREPAID_FUNDING_DRIFT_OK: digest-bound wrappers, digest parity, funding definers, cash_clearing, request guards, FA006, confirmation / outbox guards and grants verified.'

-- =============================================================================
-- FUNDING VERIFICATION (Phase 13-3C-V; migration 20261202120000).
-- Delivery reads the verified recipient, delivered bodies have bounded retention,
-- approvals lock both parties in one order (DL-1), and ALLOWED provisioning /
-- transition audit rows are bound to their real same-transaction change (FA007).
-- =============================================================================
DO $$
DECLARE
  v_txt text;
BEGIN
  IF NOT has_column_privilege('telvyn_authn', 'public."User"', 'emailVerifiedAt', 'SELECT')
     OR has_column_privilege('telvyn_authn', 'public."User"', 'emailVerifiedAt', 'UPDATE')
     OR has_column_privilege('telvyn_authn', 'public."User"', 'email', 'UPDATE') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_authn must read (never write) User.email / emailVerifiedAt';
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = 'billing.authn_message_outbox_guard()'::regprocedure;
  IF v_txt NOT LIKE '%Confirmation code: [redacted]%' OR v_txt NOT LIKE '%interval ''30 days''%'
     OR v_txt NOT LIKE '%[purged: the 30-day retention period ended]%' THEN
    RAISE EXCEPTION 'DRIFT: authn_message_outbox_guard lost its redaction or retention';
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = 'billing.prepaid_funding_request_approve(uuid,uuid,uuid,uuid,uuid,text)'::regprocedure;
  IF v_txt NOT LIKE '%DL-1%' OR v_txt NOT LIKE '%ORDER BY s.cls, s.id%' OR v_txt NOT LIKE '%pg_advisory_xact_lock(v_key)%'
     OR position('pg_advisory_xact_lock(v_key)' IN v_txt) > position('"billing"."funding_actor_hold"' IN v_txt) THEN
    RAISE EXCEPTION 'DRIFT: prepaid_funding_request_approve lost its deterministic lock order (DL-1)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'billing.financial_audit_change_bound()'::regprocedure
                    AND p.prosecdef AND pg_get_userbyid(p.proowner) = 'telvyn_ledger_fn'
                    AND EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c = 'search_path=pg_catalog, pg_temp')) THEN
    RAISE EXCEPTION 'DRIFT: financial_audit_change_bound must be SECURITY DEFINER, owner telvyn_ledger_fn, pinned search_path';
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = 'billing.financial_audit_change_bound()'::regprocedure;
  IF v_txt NOT LIKE '%FA007%' OR v_txt NOT LIKE '%"BillingAccountTransition"%' OR v_txt NOT LIKE '%transaction_timestamp()%'
     OR v_txt NOT LIKE '%<> 1%' OR v_txt NOT LIKE '%b."tenantId" = NEW."tenantId"%'
     OR v_txt NOT LIKE '%t."actorTenantId" = NEW."actorTenantId"%' THEN
    RAISE EXCEPTION 'DRIFT: financial_audit_change_bound lost its change binding';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'AuthnMessageOutbox_retention_due_idx'
                    AND indexdef LIKE '%WHERE%purged: the 30-day retention period ended%') THEN
    RAISE EXCEPTION 'DRIFT: AuthnMessageOutbox retention index missing';
  END IF;
  SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
    FROM pg_proc p, aclexplode(p.proacl) a
   WHERE p.oid = 'billing.financial_audit_change_bound()'::regprocedure AND a.privilege_type = 'EXECUTE';
  IF v_txt IS DISTINCT FROM 'telvyn_ledger_fn,telvyn_migrator' THEN
    RAISE EXCEPTION 'DRIFT: financial_audit_change_bound EXECUTE grantees changed: %', coalesce(v_txt, '<none>');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'financial_audit_change_bound'
                    AND tgrelid = 'public."FinancialAuditEvent"'::regclass
                    AND tgdeferrable AND tginitdeferred AND tgenabled = 'O') THEN
    RAISE EXCEPTION 'DRIFT: financial_audit_change_bound must be an enabled DEFERRABLE INITIALLY DEFERRED trigger';
  END IF;
END
$$;

\echo 'FUNDING_VERIFICATION_DRIFT_OK: verified-recipient read, outbox retention, approval lock order (DL-1) and ALLOWED audit change binding (FA007) verified.'

-- =============================================================================
-- FINANCIAL BALANCES AND STATEMENTS (Phase 13-3D; ADR-0027; migrations 20261203090000 + 20261203100000).
-- Ledger-derived reads only: SECURITY DEFINER, STABLE, owner telvyn_ledger_fn, hardened,
-- authorized through billing.balance.read, no dynamic SQL or write, EXECUTE telvyn_app
-- only. No balance table or projection exists.
-- =============================================================================
DO $$
DECLARE
  v int; v_txt text; v_sig text;
  v_entry text[] := ARRAY[
    'billing.billing_account_balances_read(uuid,uuid,text,uuid,"Currency",uuid,uuid,integer)',
    'billing.billing_account_ledger_entries_read(uuid,uuid,text,uuid,timestamp with time zone,timestamp with time zone,text,text,uuid,integer)',
    'billing.billing_account_statement_read(uuid,uuid,text,uuid,timestamp with time zone,timestamp with time zone)',
    'billing.billing_account_ledger_entry_read(uuid,uuid,text,uuid,uuid)',
    'billing.platform_ledger_balances_read(uuid,uuid)'];
BEGIN
  FOREACH v_sig IN ARRAY v_entry LOOP
    IF to_regprocedure(v_sig) IS NULL THEN RAISE EXCEPTION 'DRIFT: % missing', v_sig; END IF;
    SELECT count(*) INTO v FROM pg_proc p
     WHERE p.oid = to_regprocedure(v_sig) AND p.prosecdef AND p.provolatile = 's'
       AND pg_get_userbyid(p.proowner) = 'telvyn_ledger_fn'
       AND 'search_path=pg_catalog, pg_temp' = ANY(p.proconfig);
    IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: % must be SECURITY DEFINER, STABLE, owned by telvyn_ledger_fn, hardened', v_sig; END IF;
    SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = to_regprocedure(v_sig);
    IF v_txt NOT LIKE '%financial_read_authorize%''billing.balance.read''%' OR v_txt ILIKE '%EXECUTE %'
       OR v_txt ~* '\m(INSERT|UPDATE|DELETE|TRUNCATE)\M' THEN
      RAISE EXCEPTION 'DRIFT: % lost its billing.balance.read authorization or gained dynamic SQL / a write', v_sig;
    END IF;
    SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
      FROM pg_proc p, aclexplode(p.proacl) a
     WHERE p.oid = to_regprocedure(v_sig) AND a.privilege_type = 'EXECUTE';
    IF v_txt IS DISTINCT FROM 'telvyn_app,telvyn_ledger_fn' THEN
      RAISE EXCEPTION 'DRIFT: % EXECUTE grantees changed: %', v_sig, coalesce(v_txt, '<none>');
    END IF;
  END LOOP;
  -- Platform-only surfaces stay platform-only; tenants never see funding request ids.
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = 'billing.platform_ledger_balances_read(uuid,uuid)'::regprocedure;
  IF v_txt NOT LIKE '%''billing.balance.read'', ''PLATFORM''%' OR v_txt NOT LIKE '%COUNT(DISTINCT l."transactionId")%'
     OR v_txt LIKE '%COUNT(l."id")%' THEN
    RAISE EXCEPTION 'DRIFT: platform_ledger_balances_read lost its PLATFORM-only scope or counts legs instead of transactions';
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc
   WHERE oid = 'billing.billing_account_ledger_entries_read(uuid,uuid,text,uuid,timestamp with time zone,timestamp with time zone,text,text,uuid,integer)'::regprocedure;
  IF v_txt NOT LIKE '%CASE WHEN p_scope = ''PLATFORM'' THEN f."id" END%' OR v_txt NOT LIKE '%interval ''366 days''%'
     OR v_txt NOT LIKE '%b."tenantId" = p_actor_tenant_id%'
     OR v_txt NOT LIKE '%SELECT t."effectiveAt" INTO v_c_eff%l."accountId" = v_acct%' THEN
    RAISE EXCEPTION 'DRIFT: billing_account_ledger_entries_read lost its scope, masking, period bound or account-bound cursor resolution (migration 20261203100000)';
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc
   WHERE oid = 'billing.billing_account_balances_read(uuid,uuid,text,uuid,"Currency",uuid,uuid,integer)'::regprocedure;
  IF v_txt NOT LIKE '%CASE WHEN p_scope = ''PLATFORM'' THEN p.cnt END%' OR v_txt NOT LIKE '%''RD002''%' THEN
    RAISE EXCEPTION 'DRIFT: billing_account_balances_read lost its pending-funding masking or tenant-filter refusal';
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc
   WHERE oid = 'billing.billing_account_ledger_entry_read(uuid,uuid,text,uuid,uuid)'::regprocedure;
  IF v_txt NOT LIKE '%(p_scope = ''PLATFORM'' OR l."accountId" = v_acct)%' THEN
    RAISE EXCEPTION 'DRIFT: billing_account_ledger_entry_read exposes counter legs outside PLATFORM scope';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "FinancialPermissionPolicy"
                  WHERE "permissionKey" = 'billing.balance.read' AND "grantPath" = 'GOVERNED'
                    AND "allowedTenantTypes" = ARRAY['PLATFORM', 'RESELLER', 'CUSTOMER']::"TenantType"[]) THEN
    RAISE EXCEPTION 'DRIFT: billing.balance.read policy changed';
  END IF;
  IF has_table_privilege('telvyn_app', 'public."LedgerLeg"', 'SELECT')
     OR has_table_privilege('telvyn_app', 'public."LedgerTransaction"', 'SELECT')
     OR has_table_privilege('telvyn_app', 'public."LedgerAccount"', 'SELECT')
     OR has_table_privilege('telvyn_app', 'public."PrepaidFundingRequest"', 'SELECT') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_app must not read ledger or funding tables directly';
  END IF;
END
$$;

\echo 'BALANCE_READ_DRIFT_OK: balance / history / statement / entry / platform-balance read functions, scope masking, period bound, policy and ACLs verified.'

-- =============================================================================
-- BANK RECONCILIATION (Phase 13-3E; ADR-0028; migration 20261204090000).
-- Evidence and decisions only: no reconciliation function writes a ledger, funding or
-- balance row. Writers: SECURITY DEFINER, owner telvyn_recon_fn (13-3F RECON-OWNER-001), hardened, EXECUTE
-- telvyn_finance only. Readers: STABLE, authorized through billing.recon.read with
-- PLATFORM scope, EXECUTE telvyn_app only. Tables: guards, writer guard, no truncate,
-- deferred RC090 audit; no runtime table privilege.
-- =============================================================================
DO $$
DECLARE
  v int; v_txt text; v_sig text; v_t text; v_role text;
  v_write text[] := ARRAY[
    'billing.bank_recon_account_propose(uuid,uuid,uuid,uuid,"Currency",text,text,integer)',
    'billing.bank_recon_account_decide(uuid,uuid,uuid,uuid,uuid,text,text,text)',
    'billing.bank_recon_import(uuid,uuid,uuid,text,text,jsonb,bigint,bigint)',
    'billing.bank_recon_match_propose(uuid,uuid,uuid,uuid,uuid,uuid,text)',
    'billing.bank_recon_match_decide(uuid,uuid,uuid,uuid,uuid,text,text,text)',
    'billing.bank_recon_reopen_propose(uuid,uuid,uuid,uuid,uuid,text)',
    'billing.bank_recon_reopen_decide(uuid,uuid,uuid,uuid,uuid,text,text,text)',
    'billing.bank_recon_exception_open(uuid,uuid,text,uuid,uuid,text)',
    'billing.bank_recon_exception_propose(uuid,uuid,uuid,uuid,uuid,text)',
    'billing.bank_recon_exception_decide(uuid,uuid,uuid,uuid,uuid,text,text,text)'];
  v_read text[] := ARRAY[
    'billing.bank_recon_accounts_read(uuid,uuid)',
    'billing.bank_recon_account_read(uuid,uuid,uuid)',
    'billing.bank_recon_accounts_search(uuid,uuid,text,"Currency",text,uuid,integer)',
    'billing.bank_recon_imports_read(uuid,uuid,uuid,uuid,uuid,integer)',
    'billing.bank_recon_transactions_read(uuid,uuid,uuid,"Currency",uuid,text,uuid,uuid,integer)',
    'billing.bank_recon_fundings_read(uuid,uuid,"Currency",text,uuid,uuid,integer)',
    'billing.bank_recon_candidates_read(uuid,uuid,uuid)',
    'billing.bank_recon_matches_read(uuid,uuid,text,uuid,uuid,integer)',
    'billing.bank_recon_exceptions_read(uuid,uuid,text,text,uuid,uuid,integer)',
    'billing.bank_recon_summary_read(uuid,uuid)',
    'billing.bank_recon_history_read(uuid,uuid,uuid,uuid,integer)'];
BEGIN
  FOREACH v_sig IN ARRAY v_write LOOP
    IF to_regprocedure(v_sig) IS NULL THEN RAISE EXCEPTION 'DRIFT: % missing', v_sig; END IF;
    SELECT count(*) INTO v FROM pg_proc p
     WHERE p.oid = to_regprocedure(v_sig) AND p.prosecdef AND p.provolatile = 'v'
       AND pg_get_userbyid(p.proowner) = 'telvyn_recon_fn'
       AND 'search_path=pg_catalog, pg_temp' = ANY(p.proconfig) AND 'lock_timeout=2s' = ANY(p.proconfig);
    IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: % must be SECURITY DEFINER, owned by telvyn_recon_fn, hardened, lock_timeout 2s', v_sig; END IF;
    SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = to_regprocedure(v_sig);
    IF v_txt NOT LIKE '%bank_recon_actor_hold%' OR v_txt ILIKE '%EXECUTE %'
       OR v_txt ~* '"(LedgerTransaction|LedgerLeg|LedgerPostingAuthorization|IdempotencyKey)"\s*(\(|SET|WHERE)'
       OR v_txt ~* '(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+public\."(LedgerTransaction|LedgerLeg|LedgerAccount|PrepaidFundingRequest|BillingAccount|LedgerPostingAuthorization)"'
       OR v_txt ILIKE '%ledger_post%' THEN
      RAISE EXCEPTION 'DRIFT: % lost its actor hold, gained dynamic SQL, or writes the ledger / funding (R1)', v_sig;
    END IF;
    IF v_sig NOT LIKE '%bank_recon_import(%' AND v_sig NOT LIKE '%bank_recon_exception_open(%'
       AND v_txt NOT LIKE '%funding_step_up_ok%' THEN
      RAISE EXCEPTION 'DRIFT: % lost its step-up check (R10)', v_sig;
    END IF;
    SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
      FROM pg_proc p, aclexplode(p.proacl) a
     WHERE p.oid = to_regprocedure(v_sig) AND a.privilege_type = 'EXECUTE';
    IF v_txt IS DISTINCT FROM 'telvyn_finance,telvyn_recon_fn' THEN
      RAISE EXCEPTION 'DRIFT: % EXECUTE grantees changed: %', v_sig, coalesce(v_txt, '<none>');
    END IF;
  END LOOP;
  FOREACH v_sig IN ARRAY v_read LOOP
    IF to_regprocedure(v_sig) IS NULL THEN RAISE EXCEPTION 'DRIFT: % missing', v_sig; END IF;
    SELECT count(*) INTO v FROM pg_proc p
     WHERE p.oid = to_regprocedure(v_sig) AND p.prosecdef AND p.provolatile = 's'
       AND pg_get_userbyid(p.proowner) = 'telvyn_recon_fn'
       AND 'search_path=pg_catalog, pg_temp' = ANY(p.proconfig);
    IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: % must be SECURITY DEFINER, STABLE, owned by telvyn_recon_fn, hardened', v_sig; END IF;
    SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = to_regprocedure(v_sig);
    IF v_txt NOT LIKE '%financial_read_authorize%''billing.recon.read'', ''PLATFORM''%' OR v_txt ILIKE '%EXECUTE %'
       OR v_txt ~* '\m(INSERT|UPDATE|DELETE|TRUNCATE)\M' THEN
      RAISE EXCEPTION 'DRIFT: % lost its PLATFORM billing.recon.read authorization or gained dynamic SQL / a write', v_sig;
    END IF;
    SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
      FROM pg_proc p, aclexplode(p.proacl) a
     WHERE p.oid = to_regprocedure(v_sig) AND a.privilege_type = 'EXECUTE';
    IF v_txt IS DISTINCT FROM 'telvyn_app,telvyn_recon_fn' THEN
      RAISE EXCEPTION 'DRIFT: % EXECUTE grantees changed: %', v_sig, coalesce(v_txt, '<none>');
    END IF;
  END LOOP;
  -- Actor hold: governance owner, reconciliation owner only.
  SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
    FROM pg_proc p, aclexplode(p.proacl) a
   WHERE p.oid = to_regprocedure('billing.bank_recon_actor_hold(uuid,uuid,text,text)') AND a.privilege_type = 'EXECUTE'
     AND pg_get_userbyid(p.proowner) = 'telvyn_fin_gov' AND p.prosecdef;
  IF v_txt IS DISTINCT FROM 'telvyn_fin_gov,telvyn_recon_fn' THEN
    RAISE EXCEPTION 'DRIFT: bank_recon_actor_hold owner or EXECUTE changed: %', coalesce(v_txt, '<none>');
  END IF;
  -- Tables: four triggers each, RC090 deferred, writer guard = telvyn_recon_fn; no runtime privilege.
  FOREACH v_t IN ARRAY ARRAY['BankReceivingAccount', 'BankStatementImport', 'BankTransaction', 'ReconciliationMatch',
                             'ReconciliationException'] LOOP
    SELECT count(*) INTO v FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
     WHERE t.tgrelid = format('public.%I', v_t)::regclass AND t.tgenabled = 'O' AND NOT t.tgisinternal
       AND ((t.tgname LIKE '%\_writer\_guard' AND p.proname = 'trust_writer_guard'
             AND encode(t.tgargs, 'escape') = 'telvyn_recon_fn\000')
         OR (t.tgname LIKE '%\_no\_truncate' AND (t.tgtype & 32) = 32)
         OR (t.tgname LIKE '%\_audit\_required' AND t.tgdeferrable AND t.tginitdeferred AND p.prosecdef
             AND p.proname = 'bank_recon_audit_required')
         OR (t.tgname NOT LIKE '%\_writer\_guard' AND t.tgname LIKE '%\_guard' AND (t.tgtype & 31) = 31 AND NOT p.prosecdef));
    IF v <> 4 THEN RAISE EXCEPTION 'DRIFT: % triggers missing or changed (found % of 4)', v_t, v; END IF;
    FOREACH v_role IN ARRAY ARRAY['telvyn_app', 'telvyn_finance', 'telvyn_authn'] LOOP
      IF has_table_privilege(v_role, format('public.%I', v_t), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
         OR has_any_column_privilege(v_role, format('public.%I', v_t), 'SELECT,INSERT,UPDATE') THEN
        RAISE EXCEPTION 'DRIFT: % holds a privilege on % (R9)', v_role, v_t;
      END IF;
    END LOOP;
  END LOOP;
  -- One live match per receipt and per funding; one unresolved exception per item and kind.
  SELECT count(*) INTO v FROM pg_indexes
   WHERE schemaname = 'public' AND indexname IN ('ReconciliationMatch_live_bank_transaction_key',
           'ReconciliationMatch_live_funding_request_key', 'ReconciliationException_open_bank_key',
           'ReconciliationException_open_funding_key', 'BankReceivingAccount_fingerprint_live_key',
           'BankTransaction_receivingAccountId_identityKey_key', 'BankStatementImport_receivingAccountId_contentSha256_key')
     AND indexdef LIKE 'CREATE UNIQUE INDEX%';
  IF v <> 7 THEN RAISE EXCEPTION 'DRIFT: reconciliation uniqueness missing (found % of 7)', v; END IF;
  -- FA006 superset: ALLOWED bank_recon.* only from the definer owner.
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = 'billing.financial_audit_funding_guard()'::regprocedure;
  IF v_txt NOT LIKE '%starts_with(NEW."operation", ''bank_recon.'')%' OR v_txt NOT LIKE '%FA006%' THEN
    RAISE EXCEPTION 'DRIFT: FA006 no longer covers bank_recon.* (ADR-0028 R11)';
  END IF;
  -- Policies: four PLATFORM-only GOVERNED keys.
  SELECT count(*) INTO v FROM "FinancialPermissionPolicy"
   WHERE "permissionKey" IN ('billing.recon.read', 'billing.recon.import', 'billing.recon.propose', 'billing.recon.approve')
     AND "grantPath" = 'GOVERNED' AND "allowedTenantTypes" = ARRAY['PLATFORM']::"TenantType"[];
  IF v <> 4 THEN RAISE EXCEPTION 'DRIFT: billing.recon.* policies changed'; END IF;
  -- No reconciliation ledger operation (R1).
  IF EXISTS (SELECT 1 FROM "FinancialOperation" WHERE "key" LIKE 'bank_recon%') THEN
    RAISE EXCEPTION 'DRIFT: a bank_recon ledger operation exists (R1)';
  END IF;
  -- Migration 43 (R15): the transactions / summary readers inline the bank-state rule.
  -- The canonical rule is pinned, so any change to it forces the inlined copies to be
  -- reviewed and re-created together; the readers never call it per row.
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'billing.bank_recon_bank_state(uuid)'::regprocedure) <> '68017cc10d5736b190bdc118bd468d69'
     OR (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'billing.bank_recon_bank_explained(uuid)'::regprocedure) <> '4e5226509f15c210d3ac7f642e58304f' THEN
    RAISE EXCEPTION 'DRIFT: the bank-state rule changed; re-inline it in bank_recon_transactions_read / bank_recon_summary_read (R15)';
  END IF;
  FOREACH v_t IN ARRAY ARRAY['billing.bank_recon_transactions_read(uuid,uuid,uuid,"Currency",uuid,text,uuid,uuid,integer)',
                             'billing.bank_recon_summary_read(uuid,uuid)'] LOOP
    SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = to_regprocedure(v_t);
    IF v_txt LIKE '%bank_recon_bank_state%' OR v_txt NOT LIKE '%''REFERRED_FOR_CORRECTION''%'
       OR v_txt NOT LIKE '%''NOT_CUSTOMER_FUNDING'', ''DUPLICATE_EVIDENCE_CONFIRMED'', ''BANK_ERROR_CONFIRMED''%'
       OR v_txt NOT LIKE '%''CONFIRMED'', ''REOPEN_PROPOSED''%' THEN
      RAISE EXCEPTION 'DRIFT: % no longer inlines the bank-state rule (R15)', v_t;
    END IF;
  END LOOP;
  -- Migration 44 (R10): the producers of the evidence (statement importer, funding
  -- requester / approver) can neither propose nor confirm its match.
  IF to_regprocedure('billing.bank_recon_match_sod(uuid,uuid,uuid)') IS NULL
     OR (SELECT prosrc FROM pg_proc WHERE oid = 'billing.bank_recon_match_sod(uuid,uuid,uuid)'::regprocedure)
        NOT LIKE '%"importedByUserId" = p_actor_user_id%'
     OR (SELECT prosrc FROM pg_proc WHERE oid = 'billing.bank_recon_match_sod(uuid,uuid,uuid)'::regprocedure)
        NOT LIKE '%"requesterUserId" = p_actor_user_id OR f."decidedByUserId" = p_actor_user_id%' THEN
    RAISE EXCEPTION 'DRIFT: billing.bank_recon_match_sod missing or weakened (R10)';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['telvyn_app', 'telvyn_finance', 'telvyn_authn', 'public'] LOOP
    IF has_function_privilege(v_role, 'billing.bank_recon_match_sod(uuid,uuid,uuid)'::regprocedure, 'EXECUTE') THEN
      RAISE EXCEPTION 'DRIFT: % may execute billing.bank_recon_match_sod', v_role;
    END IF;
  END LOOP;
  IF (SELECT prosrc FROM pg_proc WHERE oid = 'billing.bank_recon_match_propose(uuid,uuid,uuid,uuid,uuid,uuid,text)'::regprocedure)
       NOT LIKE '%bank_recon_match_sod"(p_actor_user_id, p_bank_transaction_id, p_funding_request_id)%'
     OR (SELECT prosrc FROM pg_proc WHERE oid = 'billing.bank_recon_match_decide(uuid,uuid,uuid,uuid,uuid,text,text,text)'::regprocedure)
       NOT LIKE '%bank_recon_match_sod"(p_actor_user_id, m."bankTransactionId", m."fundingRequestId")%' THEN
    RAISE EXCEPTION 'DRIFT: match propose / decide lost the evidence-producer segregation of duties (R10)';
  END IF;
  -- Migration 45 (R15): bounded OLTP readers never pay JIT compilation.
  FOREACH v_sig IN ARRAY v_read LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig) AND 'jit=off' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DRIFT: % must run with jit=off (R15)', v_sig;
    END IF;
  END LOOP;
  -- ... and ONLY those readers: no writer or other function may turn JIT off.
  IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.proconfig IS NOT NULL AND 'jit=off' = ANY (p.proconfig)
                AND NOT (p.oid::regprocedure::text = ANY (v_read))) THEN
    RAISE EXCEPTION 'DRIFT: jit=off is set on a function outside the reconciliation readers (R15)';
  END IF;
END
$$;

\echo 'BANK_RECON_DRIFT_OK: reconciliation definers (no ledger writes, actor hold, step-up), PLATFORM reads, table guards, deferred RC090, uniqueness, FA006 superset, policies and ACLs verified.'

-- =============================================================================
-- RECONCILIATION OWNER (Phase 13-3F RECON-OWNER-001; migration 20261210000000).
-- The 22 reconciliation definers (10 writers, 11 readers incl. the 13-3F account search, RC090) are owned by the NOLOGIN role telvyn_recon_fn, which
-- holds no write privilege on the ledger, funding, billing-account, identity or
-- authority tables (R1 by privilege), INSERT-only on FinancialAuditEvent, and executes
-- only the SECURITY INVOKER helpers listed below plus bank_recon_actor_hold.
-- telvyn_ledger_fn holds nothing on the reconciliation tables. FA006 is split per owner.
-- =============================================================================
DO $$
DECLARE
  v int; v_txt text; v_t text;
BEGIN
  SELECT count(*) INTO v FROM pg_roles
   WHERE rolname = 'telvyn_recon_fn' AND NOT rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole
     AND NOT rolbypassrls AND NOT rolreplication AND NOT rolinherit;
  IF v <> 1 THEN RAISE EXCEPTION 'DRIFT: telvyn_recon_fn must exist NOLOGIN / NOINHERIT / unelevated'; END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = 'telvyn_recon_fn'::regrole OR m.roleid = 'telvyn_recon_fn'::regrole) THEN
    RAISE EXCEPTION 'DRIFT: telvyn_recon_fn has a role membership (temporary migrator membership still present?)';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_class WHERE relowner = 'telvyn_recon_fn'::regrole)
     OR has_schema_privilege('telvyn_recon_fn', 'billing', 'CREATE') OR has_schema_privilege('telvyn_recon_fn', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_recon_fn owns a relation or may create objects';
  END IF;
  -- Exactly the 22 reconciliation definers (10 writers, 11 readers, RC090).
  SELECT count(*) INTO v FROM pg_proc p
   WHERE p.proowner = 'telvyn_recon_fn'::regrole AND p.prosecdef AND p.pronamespace = 'billing'::regnamespace
     AND p.proname LIKE 'bank\_recon\_%';
  IF v <> 22 OR (SELECT count(*) FROM pg_proc WHERE proowner = 'telvyn_recon_fn'::regrole) <> 22 THEN
    RAISE EXCEPTION 'DRIFT: telvyn_recon_fn must own exactly the 22 reconciliation definers (found %)', v;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.prosecdef AND p.proname LIKE 'bank\_recon\_%'
               AND p.proowner NOT IN ('telvyn_recon_fn'::regrole, 'telvyn_fin_gov'::regrole)) THEN
    RAISE EXCEPTION 'DRIFT: a reconciliation definer is owned by another role';
  END IF;
  -- R1 by privilege.
  FOREACH v_t IN ARRAY ARRAY['LedgerTransaction', 'LedgerLeg', 'LedgerAccount', 'LedgerPostingAuthorization',
                             'PrepaidFundingRequest', 'BillingAccount', 'BillingAccountTransition', 'IdempotencyKey',
                             'StepUpGrant', 'StepUpConfirmation', 'Session', 'User', 'Membership', 'MembershipRole',
                             'Role', 'RolePermission', 'Permission', 'Tenant', 'FinancialPermissionAssignment',
                             'FinancialPermissionPolicy', 'FinancialOperation', 'MfaRecoveryCode'] LOOP
    IF has_table_privilege('telvyn_recon_fn', format('public.%I', v_t), 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR has_any_column_privilege('telvyn_recon_fn', format('public.%I', v_t), 'INSERT,UPDATE,REFERENCES') THEN
      RAISE EXCEPTION 'DRIFT: telvyn_recon_fn may write % (R1)', v_t;
    END IF;
  END LOOP;
  IF has_column_privilege('telvyn_recon_fn', 'public."User"', 'passwordHash', 'SELECT')
     OR has_column_privilege('telvyn_recon_fn', 'public."User"', 'mfaSecretEnc', 'SELECT')
     OR has_table_privilege('telvyn_recon_fn', 'public."MfaRecoveryCode"', 'SELECT')
     OR has_any_column_privilege('telvyn_recon_fn', 'public."MfaRecoveryCode"', 'SELECT') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_recon_fn may read credential material';
  END IF;
  IF has_table_privilege('telvyn_recon_fn', 'public."FinancialAuditEvent"', 'UPDATE,DELETE,TRUNCATE')
     OR has_any_column_privilege('telvyn_recon_fn', 'public."FinancialAuditEvent"', 'UPDATE') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_recon_fn may change audit rows';
  END IF;
  -- Reconciliation tables: telvyn_ledger_fn holds nothing; telvyn_recon_fn never DELETE / TRUNCATE.
  FOREACH v_t IN ARRAY ARRAY['BankReceivingAccount', 'BankStatementImport', 'BankTransaction', 'ReconciliationMatch',
                             'ReconciliationException'] LOOP
    IF has_table_privilege('telvyn_ledger_fn', format('public.%I', v_t), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
       OR has_any_column_privilege('telvyn_ledger_fn', format('public.%I', v_t), 'SELECT,INSERT,UPDATE') THEN
      RAISE EXCEPTION 'DRIFT: telvyn_ledger_fn holds a privilege on % (RECON-OWNER-001)', v_t;
    END IF;
    IF has_table_privilege('telvyn_recon_fn', format('public.%I', v_t), 'DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
      RAISE EXCEPTION 'DRIFT: telvyn_recon_fn may delete / truncate %', v_t;
    END IF;
  END LOOP;
  IF has_any_column_privilege('telvyn_recon_fn', 'public."BankStatementImport"', 'UPDATE')
     OR has_any_column_privilege('telvyn_recon_fn', 'public."BankTransaction"', 'UPDATE') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_recon_fn may update immutable evidence (R4)';
  END IF;
  -- Functions it may execute: the INVOKER helpers below and bank_recon_actor_hold; no
  -- other SECURITY DEFINER function (in particular nothing that posts or funds).
  SELECT string_agg(p.oid::regprocedure::text, ',' ORDER BY p.oid::regprocedure::text) INTO v_txt
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'billing' AND p.proowner <> 'telvyn_recon_fn'::regrole
     AND has_function_privilege('telvyn_recon_fn', p.oid, 'EXECUTE')
     AND (p.prosecdef OR p.proname NOT LIKE 'bank\_recon\_%')
     AND NOT has_function_privilege('public', p.oid, 'EXECUTE');
  IF v_txt IS DISTINCT FROM 'billing.bank_recon_actor_hold(uuid,uuid,text,text),billing.billing_account_actor_has_permission(uuid,uuid,text),billing.canonical_json(jsonb),billing.currency_minor_digits("Currency"),billing.financial_read_actor_scope(uuid,uuid,text),billing.financial_read_authorize(uuid,uuid,text,text,integer),billing.funding_step_up_ok(uuid,uuid,uuid,uuid,text,jsonb),billing.operation_digest(text,jsonb),billing.step_up_requires_confirmation(text)' THEN
    RAISE EXCEPTION 'DRIFT: telvyn_recon_fn executable non-reconciliation functions changed: %', coalesce(v_txt, '<none>');
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.prosecdef AND p.proowner = 'telvyn_ledger_fn'::regrole
               AND has_function_privilege('telvyn_recon_fn', p.oid, 'EXECUTE')) THEN
    RAISE EXCEPTION 'DRIFT: telvyn_recon_fn may execute a telvyn_ledger_fn definer';
  END IF;
  -- FA006 split.
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = 'billing.financial_audit_funding_guard()'::regprocedure;
  IF v_txt NOT LIKE '%(starts_with(NEW."operation", ''prepaid.funding.'') AND current_user <> ''telvyn_ledger_fn'')%'
     OR v_txt NOT LIKE '%(starts_with(NEW."operation", ''bank_recon.'') AND current_user <> ''telvyn_recon_fn'')%'
     OR v_txt NOT LIKE '%current_user = ''telvyn_ledger_fn'' AND NOT starts_with(NEW."operation", ''prepaid.funding.'')%'
     OR v_txt NOT LIKE '%current_user = ''telvyn_recon_fn'' AND NOT starts_with(NEW."operation", ''bank_recon.'')%' THEN
    RAISE EXCEPTION 'DRIFT: FA006 per-owner split changed (RECON-OWNER-001)';
  END IF;
  IF NOT has_function_privilege('telvyn_migrator', 'billing.bank_recon_audit_required()', 'EXECUTE')
     OR has_function_privilege('telvyn_finance', 'billing.bank_recon_audit_required()', 'EXECUTE')
     OR has_function_privilege('telvyn_app', 'billing.bank_recon_audit_required()', 'EXECUTE') THEN
    RAISE EXCEPTION 'DRIFT: bank_recon_audit_required EXECUTE changed';
  END IF;
END
$$;
\echo 'RECON_OWNER_DRIFT_OK: telvyn_recon_fn owns the 22 reconciliation definers, holds no ledger / funding / identity write, telvyn_ledger_fn holds nothing on reconciliation tables, FA006 split per owner.'

-- -----------------------------------------------------------------------------
-- FINANCIAL AUDIT CONTENT BINDING (Phase 13-3F / WS-A RR-2-AUD-META; migrations
-- 20261210000200 / 20261210000300): FA008 operation allow-list for telvyn_finance and
-- FA009 deferred content binding of ALLOWED provision / transition / mint rows.
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  v_txt text;
BEGIN
  IF to_regprocedure('billing.financial_audit_finance_allowlist()') IS NOT NULL THEN
    RAISE EXCEPTION 'DRIFT: the superseded 000200 allow-list function exists again';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'billing.financial_audit_operation_allowlist()'::regprocedure
                   AND NOT p.prosecdef AND p.proowner = 'telvyn_migrator'::regrole
                   AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig)) THEN
    RAISE EXCEPTION 'DRIFT: financial_audit_operation_allowlist must be SECURITY INVOKER, owner telvyn_migrator, pinned search_path';
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = 'billing.financial_audit_operation_allowlist()'::regprocedure;
  IF v_txt NOT LIKE '%current_user = ''telvyn_finance''%'
     OR v_txt NOT LIKE '%NOT IN (''billing_account.provision'', ''billing_account.transition'', ''ledger_context.mint'')%'
     OR v_txt NOT LIKE '%NOT starts_with(NEW."operation", ''test_only.'')%' OR v_txt NOT LIKE '%FA008%' THEN
    RAISE EXCEPTION 'DRIFT: financial_audit_operation_allowlist lost its allow-list (FA008)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'billing.financial_audit_content_bound()'::regprocedure
                   AND p.prosecdef AND p.proowner = 'telvyn_ledger_fn'::regrole
                   AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig)) THEN
    RAISE EXCEPTION 'DRIFT: financial_audit_content_bound must be SECURITY DEFINER, owner telvyn_ledger_fn, pinned search_path';
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = 'billing.financial_audit_content_bound()'::regprocedure;
  IF v_txt NOT LIKE '%FA009%' OR v_txt NOT LIKE '%"StepUpGrant"%' OR v_txt NOT LIKE '%"BillingAccountTransition"%'
     OR v_txt NOT LIKE '%"LedgerPostingAuthorization"%' OR v_txt NOT LIKE '%billing_account_edge_permission%'
     OR v_txt NOT LIKE '%transaction_timestamp()%' THEN
    RAISE EXCEPTION 'DRIFT: financial_audit_content_bound lost its content binding (FA009)';
  END IF;
  SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
    FROM pg_proc p, aclexplode(p.proacl) a
   WHERE p.oid = 'billing.financial_audit_content_bound()'::regprocedure AND a.privilege_type = 'EXECUTE';
  IF v_txt IS DISTINCT FROM 'telvyn_ledger_fn,telvyn_migrator' THEN
    RAISE EXCEPTION 'DRIFT: financial_audit_content_bound EXECUTE grantees changed: %', coalesce(v_txt, '<none>');
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
              WHERE p.oid = 'billing.financial_audit_operation_allowlist()'::regprocedure AND a.privilege_type = 'EXECUTE'
                AND a.grantee <> p.proowner) THEN
    RAISE EXCEPTION 'DRIFT: financial_audit_operation_allowlist must be EXECUTE-able by its owner only';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'financial_audit_content_bound'
                   AND tgrelid = 'public."FinancialAuditEvent"'::regclass AND tgdeferrable AND tginitdeferred AND tgenabled = 'O')
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'financial_audit_operation_allowlist'
                      AND tgrelid = 'public."FinancialAuditEvent"'::regclass AND (tgtype & 7) = 7 AND tgenabled = 'O') THEN
    RAISE EXCEPTION 'DRIFT: FA008 (BEFORE INSERT ROW) / FA009 (deferred) triggers missing or disabled';
  END IF;
  -- FA006 (funding guard) and the writer guard must decide before FA008 (name order).
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public."FinancialAuditEvent"'::regclass AND NOT tgisinternal
                AND (tgtype & 7) = 7 AND tgname::text COLLATE "C" > 'financial_audit_operation_allowlist'
                AND tgname IN ('financial_audit_event_writer_guard', 'financial_audit_funding_guard')) THEN
    RAISE EXCEPTION 'DRIFT: FA008 must fire after the writer guard and FA006';
  END IF;
  -- Committed history: every ALLOWED provision / transition / mint row carries no network data
  -- and no ledger transaction (FA009 never describes rows it would refuse).
  IF EXISTS (SELECT 1 FROM public."FinancialAuditEvent" e
              WHERE e."decision" = 'ALLOWED'::public."FinancialAuditDecision"
                AND e."operation" IN ('billing_account.provision', 'billing_account.transition', 'ledger_context.mint')
                AND e."ledgerTransactionId" IS NOT NULL) THEN
    RAISE EXCEPTION 'DRIFT: an ALLOWED provision / transition / mint audit row names a ledger transaction';
  END IF;
END
$$;
\echo 'AUDIT_CONTENT_DRIFT_OK: FA008 finance ALLOWED-operation allow-list (after FA006) and FA009 deferred content binding of provision / transition / mint rows verified.'

-- -----------------------------------------------------------------------------
-- EMAIL VERIFICATION BINDING (Phase 13-3F / WS-A EMAIL-VERIFY-001; migration
-- 20261210000500): telvyn_identity_fn owns the two definers, holds only the
-- verification columns, and the general runtime cannot record a verification.
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  v_txt text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname = 'telvyn_identity_fn'
                   AND NOT (r.rolcanlogin OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolbypassrls
                            OR r.rolreplication OR r.rolinherit))
     OR EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = 'telvyn_identity_fn'::regrole OR m.roleid = 'telvyn_identity_fn'::regrole) THEN
    RAISE EXCEPTION 'DRIFT: telvyn_identity_fn must be NOLOGIN, NOINHERIT, unelevated and in no membership';
  END IF;
  -- Exactly the two definers, hardened.
  SELECT string_agg(p.oid::regprocedure::text, ',' ORDER BY p.oid::regprocedure::text) INTO v_txt
    FROM pg_proc p WHERE p.proowner = 'telvyn_identity_fn'::regrole;
  IF v_txt IS DISTINCT FROM 'billing.email_verification_confirm(text),billing.user_email_change_tokens()' THEN
    RAISE EXCEPTION 'DRIFT: telvyn_identity_fn owns exactly the two email-verification definers (found %)', coalesce(v_txt, '<none>');
  END IF;
  IF (SELECT count(*) FROM pg_proc p WHERE p.proowner = 'telvyn_identity_fn'::regrole AND p.prosecdef
         AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig)) <> 2
     OR NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'billing.email_verification_confirm(text)'::regprocedure
                      AND 'lock_timeout=2s' = ANY (p.proconfig)) THEN
    RAISE EXCEPTION 'DRIFT: the email-verification definers must be SECURITY DEFINER with a pinned search_path (confirm: lock_timeout 2s)';
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = 'billing.email_verification_confirm(text)'::regprocedure;
  IF v_txt NOT LIKE '%EV002%' OR v_txt NOT LIKE '%EV003%' OR v_txt NOT LIKE '%''VERIFY_EMAIL''%'
     OR v_txt NOT LIKE '%"usedAt" IS NULL%' OR v_txt NOT LIKE '%"expiresAt" >= v_now%' OR v_txt NOT LIKE '%FOR UPDATE%' THEN
    RAISE EXCEPTION 'DRIFT: email_verification_confirm lost its single-use / expiry / locking checks';
  END IF;
  SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
    FROM pg_proc p, aclexplode(p.proacl) a
   WHERE p.oid = 'billing.email_verification_confirm(text)'::regprocedure AND a.privilege_type = 'EXECUTE';
  IF v_txt IS DISTINCT FROM 'telvyn_app,telvyn_identity_fn' THEN
    RAISE EXCEPTION 'DRIFT: email_verification_confirm EXECUTE grantees changed: %', coalesce(v_txt, '<none>');
  END IF;
  SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
    FROM pg_proc p, aclexplode(p.proacl) a
   WHERE p.oid = 'billing.user_email_change_tokens()'::regprocedure AND a.privilege_type = 'EXECUTE';
  IF v_txt IS DISTINCT FROM 'telvyn_identity_fn,telvyn_migrator' THEN
    RAISE EXCEPTION 'DRIFT: user_email_change_tokens EXECUTE grantees changed: %', coalesce(v_txt, '<none>');
  END IF;
  -- EV001 guard: invoker, owner telvyn_migrator, owner-only EXECUTE.
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'billing.user_email_verification_guard()'::regprocedure
                   AND NOT p.prosecdef AND p.proowner = 'telvyn_migrator'::regrole
                   AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig))
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
                 WHERE p.oid = 'billing.user_email_verification_guard()'::regprocedure AND a.privilege_type = 'EXECUTE'
                   AND a.grantee <> p.proowner) THEN
    RAISE EXCEPTION 'DRIFT: user_email_verification_guard must be an owner-only SECURITY INVOKER function of telvyn_migrator';
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = 'billing.user_email_verification_guard()'::regprocedure;
  IF v_txt NOT LIKE '%NEW."email" IS DISTINCT FROM OLD."email"%' OR v_txt NOT LIKE '%NEW."emailVerifiedAt" := NULL%'
     OR v_txt NOT LIKE '%current_user NOT IN (''telvyn_identity_fn'', ''telvyn_migrator'')%' OR v_txt NOT LIKE '%EV001%' THEN
    RAISE EXCEPTION 'DRIFT: user_email_verification_guard lost its clear-on-change / writer rule (EV001)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public."User"'::regclass AND tgname = 'user_email_verification_guard'
                   AND tgenabled = 'O' AND (tgtype & 2) = 2 AND (tgtype & 4) = 4 AND (tgtype & 16) = 16 AND (tgtype & 1) = 1
                   AND tgfoid = 'billing.user_email_verification_guard()'::regprocedure)
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public."User"'::regclass AND tgname = 'user_email_change_tokens'
                      AND tgenabled = 'O' AND (tgtype & 2) = 0 AND (tgtype & 16) = 16
                      AND tgfoid = 'billing.user_email_change_tokens()'::regprocedure) THEN
    RAISE EXCEPTION 'DRIFT: the email-verification triggers on "User" are missing, disabled or changed';
  END IF;
  -- Privileges: the general runtime cannot write the verification; the owner holds only
  -- the verification columns.
  IF has_column_privilege('telvyn_app', 'public."User"', 'emailVerifiedAt', 'UPDATE')
     OR has_column_privilege('telvyn_authn', 'public."User"', 'emailVerifiedAt', 'UPDATE')
     OR has_column_privilege('telvyn_finance', 'public."User"', 'emailVerifiedAt', 'UPDATE') THEN
    RAISE EXCEPTION 'DRIFT: a runtime identity may UPDATE "User"."emailVerifiedAt"';
  END IF;
  SELECT string_agg(g.k, ',' ORDER BY g.k COLLATE "C") INTO v_txt
    FROM (SELECT c.relname || '.' || a.attname || ':' || x.privilege_type AS k
            FROM pg_class c
            JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
            CROSS JOIN LATERAL aclexplode(a.attacl) x
           WHERE x.grantee = 'telvyn_identity_fn'::regrole AND c.relnamespace = 'public'::regnamespace) AS g;
  IF v_txt IS DISTINCT FROM 'EmailToken.expiresAt:SELECT,EmailToken.id:SELECT,EmailToken.tokenHash:SELECT,EmailToken.type:SELECT,EmailToken.usedAt:SELECT,EmailToken.usedAt:UPDATE,EmailToken.userId:SELECT,User.deletedAt:SELECT,User.emailVerifiedAt:SELECT,User.emailVerifiedAt:UPDATE,User.id:SELECT,User.updatedAt:UPDATE' THEN
    RAISE EXCEPTION 'DRIFT: telvyn_identity_fn column privileges changed: %', coalesce(v_txt, '<none>');
  END IF;
  IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) x
              WHERE x.grantee = 'telvyn_identity_fn'::regrole AND c.relnamespace IN ('public'::regnamespace, 'billing'::regnamespace))
     OR has_schema_privilege('telvyn_identity_fn', 'billing', 'CREATE')
     OR has_schema_privilege('telvyn_identity_fn', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_identity_fn holds a table-level privilege or CREATE on a schema';
  END IF;
END
$$;
\echo 'EMAIL_VERIFY_DRIFT_OK: telvyn_identity_fn owns exactly the two hardened email-verification definers with column-only privileges; EV001 guard and token invalidation on email change; no runtime identity may write emailVerifiedAt.'

-- -----------------------------------------------------------------------------
-- FUNDING CORRECTION NON-POSTING PREREQUISITES (Step 13 / WS-A; migration
-- 20261216000000; ADR-0029 D1 / D7, ADR-0028 amendment N2 / N3 / N5 / N6). INERT:
-- one reversal per original (unique partial index), structural eligibility and
-- separation-of-duty helpers that no function calls and no runtime identity may
-- execute, and the four reversal / refund step-up purposes registered as needing an
-- out-of-band confirmation. No reversal / refund operation or permission exists.
-- The posting slice must update the "no caller" and "no operation" pins below.
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  r     record;
  v     int;
  v_txt text;
BEGIN
  -- N2: unique, valid, single-column, partial on reversalOfId IS NOT NULL.
  IF NOT EXISTS (SELECT 1 FROM pg_index ix
                  WHERE ix.indexrelid = to_regclass('public."LedgerTransaction_reversalOfId_one_reversal_key"')
                    AND ix.indrelid = 'public."LedgerTransaction"'::regclass
                    AND ix.indisunique AND ix.indisvalid AND ix.indisready AND ix.indnatts = 1
                    AND ix.indkey[0] = (SELECT a.attnum FROM pg_attribute a
                                         WHERE a.attrelid = 'public."LedgerTransaction"'::regclass AND a.attname = 'reversalOfId')
                    AND pg_get_expr(ix.indpred, ix.indrelid) = '("reversalOfId" IS NOT NULL)') THEN
    RAISE EXCEPTION 'DRIFT: the one-reversal-per-original unique partial index is missing or changed (ADR-0029 D1)';
  END IF;
  SELECT count(*) INTO v FROM (SELECT t."reversalOfId" FROM public."LedgerTransaction" t
                                WHERE t."reversalOfId" IS NOT NULL GROUP BY 1 HAVING count(*) > 1) d;
  IF v <> 0 THEN RAISE EXCEPTION 'DRIFT: % original ledger transaction(s) have more than one reversal', v; END IF;

  -- N3 / N5 helpers: SECURITY INVOKER, owner telvyn_ledger_fn, pinned search_path, expected
  -- volatility, read-only (no write, no dynamic SQL), EXECUTE = owner + telvyn_migrator only.
  FOR r IN SELECT * FROM (VALUES
      ('billing.funding_reversal_original_check(uuid,uuid,uuid,"Currency")', 's'),
      ('billing.funding_reversal_sod_check(uuid,uuid,uuid)', 's'),
      ('billing.refund_sod_check(uuid,uuid,uuid[])', 'i'),
      ('billing.refund_settlement_sod_check(uuid,uuid,uuid,uuid)', 'i'),
      ('billing.refund_destination_sod_check(uuid,uuid,uuid,uuid)', 'i')) AS t(sig, vol) LOOP
    SELECT p.prosrc INTO v_txt FROM pg_proc p
     WHERE p.oid = to_regprocedure(r.sig) AND NOT p.prosecdef AND p.proowner = 'telvyn_ledger_fn'::regrole
       AND p.provolatile = r.vol AND p.prorettype = 'void'::regtype
       AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig);
    IF v_txt IS NULL THEN
      RAISE EXCEPTION 'DRIFT: % missing, or not an INVOKER void helper of telvyn_ledger_fn with volatility % and a pinned search_path', r.sig, r.vol;
    END IF;
    IF v_txt ~* '\m(insert|update|delete|truncate|execute|ledger_post|set_config)\M' OR v_txt ~* '\mformat\s*\(' THEN
      RAISE EXCEPTION 'DRIFT: % must stay a read-only check (no write, posting or dynamic SQL)', r.sig;
    END IF;
    SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
      FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = to_regprocedure(r.sig) AND a.privilege_type = 'EXECUTE';
    IF v_txt IS DISTINCT FROM 'telvyn_ledger_fn,telvyn_migrator' THEN
      RAISE EXCEPTION 'DRIFT: % EXECUTE grantees changed: %', r.sig, coalesce(v_txt, '<none>');
    END IF;
  END LOOP;

  -- The rules themselves.
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = to_regprocedure('billing.funding_reversal_original_check(uuid,uuid,uuid,"Currency")');
  IF v_txt NOT LIKE '%''prepaid.funding.manual''%' OR v_txt NOT LIKE '%"reversalOfId" IS NOT NULL%'
     OR v_txt NOT LIKE '%r."reversalOfId" = t."id"%' OR v_txt NOT LIKE '%q."status" <> ''APPROVED''%'
     OR v_txt NOT LIKE '%''cash_clearing:'' || p_currency::text%' OR v_txt NOT LIKE '%''customer_funds:'' || ba."accountNumber"%'
     OR v_txt NOT LIKE '%v_legs <> 2%' OR v_txt NOT LIKE '%FV010%'
     OR v_txt NOT LIKE '%IF NOT FOUND OR t."ownerTenantId" IS DISTINCT FROM p_tenant_id THEN%' OR v_txt LIKE '%FV007%' THEN
    RAISE EXCEPTION 'DRIFT: funding_reversal_original_check lost a structural rule (N3)';
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = to_regprocedure('billing.funding_reversal_sod_check(uuid,uuid,uuid)');
  IF v_txt NOT LIKE '%p_reversal_maker_user_id = p_reversal_checker_user_id%' OR v_txt NOT LIKE '%q."requesterUserId"%'
     OR v_txt NOT LIKE '%q."decidedByUserId"%' OR v_txt NOT LIKE '%FV021%' THEN
    RAISE EXCEPTION 'DRIFT: funding_reversal_sod_check lost a D7 rule';
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = to_regprocedure('billing.refund_sod_check(uuid,uuid,uuid[])');
  IF v_txt NOT LIKE '%RF020%' OR v_txt NOT LIKE '%= ANY (p_destination_changer_user_ids)%' OR v_txt NOT LIKE '%RF021%' THEN
    RAISE EXCEPTION 'DRIFT: refund_sod_check lost a D7 rule';
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = to_regprocedure('billing.refund_settlement_sod_check(uuid,uuid,uuid,uuid)');
  IF v_txt NOT LIKE '%RF020%' OR v_txt NOT LIKE '%RF022%' OR v_txt NOT LIKE '%RF023%' THEN
    RAISE EXCEPTION 'DRIFT: refund_settlement_sod_check lost a D7 (s1) / (s2) rule';
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = to_regprocedure('billing.refund_destination_sod_check(uuid,uuid,uuid,uuid)');
  IF v_txt NOT LIKE '%RF020%' OR v_txt NOT LIKE '%RF024%' THEN
    RAISE EXCEPTION 'DRIFT: refund_destination_sod_check lost the D7 (s3) rule';
  END IF;

  -- The helpers run with their caller's privileges; the future caller is a telvyn_ledger_fn
  -- definer, which must be able to read every column they read (and they read nothing else).
  FOR r IN SELECT * FROM (VALUES
      ('LedgerTransaction', ARRAY['id', 'operation', 'ownerTenantId', 'currency', 'reversalOfId']),
      ('LedgerLeg', ARRAY['transactionId', 'accountId', 'amountMicros']),
      ('LedgerAccount', ARRAY['id', 'tenantId', 'billingAccountId', 'code']),
      ('BillingAccount', ARRAY['id', 'tenantId', 'currency', 'accountNumber']),
      ('PrepaidFundingRequest', ARRAY['status', 'tenantId', 'billingAccountId', 'currency', 'amountMinor',
                                      'ledgerTransactionId', 'requesterUserId', 'decidedByUserId'])) AS t(tbl, cols) LOOP
    FOREACH v_txt IN ARRAY r.cols LOOP
      IF NOT has_column_privilege('telvyn_ledger_fn', format('public.%I', r.tbl), v_txt, 'SELECT') THEN
        RAISE EXCEPTION 'DRIFT: telvyn_ledger_fn cannot read %.% (needed by the Step 13 helpers)', r.tbl, v_txt;
      END IF;
    END LOOP;
  END LOOP;
  IF NOT has_table_privilege('telvyn_ledger_fn', 'public."LedgerTransaction"', 'SELECT')
     OR NOT has_table_privilege('telvyn_ledger_fn', 'public."LedgerLeg"', 'SELECT')
     OR NOT has_table_privilege('telvyn_ledger_fn', 'public."LedgerAccount"', 'SELECT')
     OR NOT has_table_privilege('telvyn_ledger_fn', 'public."PrepaidFundingRequest"', 'SELECT') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_ledger_fn lost table SELECT on a table the Step 13 helpers read';
  END IF;

  -- Inert: nothing calls the helpers (update this pin when the posting slice adds its callers).
  SELECT string_agg(p.oid::regprocedure::text, ',') INTO v_txt FROM pg_proc p
   WHERE p.prosrc ~ '(funding_reversal_original_check|funding_reversal_sod_check|refund_sod_check|refund_settlement_sod_check|refund_destination_sod_check)'
     AND p.oid NOT IN (to_regprocedure('billing.funding_reversal_original_check(uuid,uuid,uuid,"Currency")'),
                       to_regprocedure('billing.funding_reversal_sod_check(uuid,uuid,uuid)'),
                       to_regprocedure('billing.refund_sod_check(uuid,uuid,uuid[])'),
                       to_regprocedure('billing.refund_settlement_sod_check(uuid,uuid,uuid,uuid)'),
                       to_regprocedure('billing.refund_destination_sod_check(uuid,uuid,uuid,uuid)'));
  IF v_txt IS NOT NULL THEN
    RAISE EXCEPTION 'DRIFT: a function calls a Step 13 non-posting helper: % (no posting slice is authorized)', v_txt;
  END IF;
  -- No reversal / refund operation or permission (N4 not implemented; postings blocked on D11).
  IF EXISTS (SELECT 1 FROM public."FinancialOperation" o
              WHERE o."key" LIKE 'prepaid.funding.reverse%' OR o."key" LIKE 'prepaid.refund%')
     OR EXISTS (SELECT 1 FROM public."Permission" p
                 WHERE p."key" IN ('billing.funding.reverse', 'billing.refund.manual', 'billing.refund.settle', 'billing.refund.destination')) THEN
    RAISE EXCEPTION 'DRIFT: a reversal / refund operation or permission exists before ADR-0029 is accepted';
  END IF;

  -- N6: exactly the two funding purposes plus the four reversal / refund purposes need a
  -- confirmation (owner telvyn_ledger_fn; EXECUTE grantees unchanged).
  SELECT string_agg(x.p, ',' ORDER BY x.p COLLATE "C") INTO v_txt
    FROM unnest(ARRAY['prepaid.funding.request', 'prepaid.funding.approve', 'prepaid.funding.reject', 'prepaid.funding.cancel',
                      'prepaid.funding.reverse.request', 'prepaid.funding.reverse.approve', 'prepaid.refund.request',
                      'prepaid.refund.approve', 'prepaid.refund.settle', 'prepaid.refund.destination', 'prepaid.funding.reverse',
                      'prepaid.refund.manual', 'bank_recon.match.decide', 'billing_account.provision']) AS x(p)
   WHERE "billing"."step_up_requires_confirmation"(x.p);
  IF v_txt IS DISTINCT FROM 'prepaid.funding.approve,prepaid.funding.request,prepaid.funding.reverse.approve,prepaid.funding.reverse.request,prepaid.refund.approve,prepaid.refund.request'
     OR "billing"."step_up_requires_confirmation"(NULL) THEN
    RAISE EXCEPTION 'DRIFT: the confirmation-required purposes changed: % (ADR-0026 F9, Step 13 N6)', coalesce(v_txt, '<none>');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'billing.step_up_requires_confirmation(text)'::regprocedure
                   AND NOT p.prosecdef AND p.proowner = 'telvyn_ledger_fn'::regrole AND p.provolatile = 'i'
                   AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig)) THEN
    RAISE EXCEPTION 'DRIFT: step_up_requires_confirmation must stay an IMMUTABLE invoker function of telvyn_ledger_fn';
  END IF;
  SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
    FROM pg_proc p, aclexplode(p.proacl) a
   WHERE p.oid = 'billing.step_up_requires_confirmation(text)'::regprocedure AND a.privilege_type = 'EXECUTE';
  IF v_txt IS DISTINCT FROM 'telvyn_authn,telvyn_ledger_fn,telvyn_migrator,telvyn_recon_fn' THEN
    RAISE EXCEPTION 'DRIFT: step_up_requires_confirmation EXECUTE grantees changed: %', coalesce(v_txt, '<none>');
  END IF;
  -- N6 digest parity (TypeScript vector; funding-correction.contract.test.ts pins the same value).
  IF "billing"."operation_digest"('prepaid.funding.reverse.request', jsonb_build_object(
       'billingAccountId', '01a21242-0000-7000-8000-0000000ba001', 'currency', 'USD', 'amountMinor', '250000',
       'originalTransactionId', '01a21242-0000-7000-8000-0000000c0001', 'idempotencyKey', 'rev-unit-key-0001'))
     <> '19ad9c53bbe897681b62cdade835d261ec87cd08229ddf22652c21f465cf3cdd'
     OR "billing"."operation_digest"('prepaid.refund.request', jsonb_build_object(
       'billingAccountId', '01a21242-0000-7000-8000-0000000ba001', 'currency', 'USD', 'amountMinor', '250000',
       'destinationFingerprint', 'v1:' || repeat('ab', 32), 'idempotencyKey', 'refund-unit-key-0001'))
     <> '43f90c290b72f04ba7756d93699d9996ded79d58bdc6929bcf1b4f1516a561e9' THEN
    RAISE EXCEPTION 'DRIFT: billing.operation_digest no longer matches the TypeScript reversal / refund core digest (Step 13 N6)';
  END IF;
END
$$;
\echo 'FUNDING_CORRECTION_PREREQ_DRIFT_OK: one reversal per original (unique partial index, no duplicate data); N3 / N5 helpers read-only, uncalled, owner-only; no reversal / refund operation or permission; six confirmation-required purposes; reversal / refund core digest parity.'
-- -----------------------------------------------------------------------------
-- CUSTOMER TARIFF FOUNDATION (Step 14 slice 3; migration 20261216000100; ADR-0033 §4,
-- owner decisions Q13 / Q14). INERT and VALUE-FREE: five platform tariff tables with
-- shape / publish / maker-checker CHECKs, partial unique indexes and five INVOKER guard
-- triggers; no row (no seed, no default tariff), no value-implying column default, no
-- privilege for anyone but the owner, no tariff permission or operation. The tariff
-- management / estimate slices must update the "no rows" and "no grantee" pins below.
-- Step 14 slice 4 (migration 20261216000200) updated the "no grantee" pin: the only other
-- grantee is the definer owner telvyn_ledger_fn, with column-level SELECT on exactly the
-- columns billing.rating_admission_resolve reads (asserted in RATING_ADMISSION_DRIFT_OK).
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  r     record;
  v     bigint;
  v_t   text;
  v_txt text;
BEGIN
  FOREACH v_t IN ARRAY ARRAY['RatingPolicy', 'Tariff', 'TariffVersion', 'TariffRate', 'TariffAssignment'] LOOP
    IF to_regclass(format('public.%I', v_t)) IS NULL THEN
      RAISE EXCEPTION 'DRIFT: tariff table % is missing', v_t;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = to_regclass(format('public.%I', v_t))
                 AND (pg_get_userbyid(c.relowner) <> 'telvyn_migrator' OR c.relrowsecurity)) THEN
      RAISE EXCEPTION 'DRIFT: % must be owned by telvyn_migrator (no RLS in this slice)', v_t;
    END IF;
    SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',') INTO v_txt
      FROM pg_class c, aclexplode(c.relacl) a
     WHERE c.oid = to_regclass(format('public.%I', v_t)) AND a.grantee <> c.relowner;
    IF v_txt IS NOT NULL THEN
      RAISE EXCEPTION 'DRIFT: % grants table privileges to % (the tariff foundation is inert)', v_t, v_txt;
    END IF;
    -- Column-level grants: only the slice 4 definer owner, SELECT only (exact set pinned below).
    SELECT string_agg(DISTINCT pg_get_userbyid(x.grantee) || ':' || x.privilege_type, ',') INTO v_txt
      FROM pg_attribute a, aclexplode(a.attacl) x
     WHERE a.attrelid = to_regclass(format('public.%I', v_t)) AND a.attnum > 0 AND NOT a.attisdropped
       AND a.attacl IS NOT NULL AND x.grantee <> (SELECT c.relowner FROM pg_class c WHERE c.oid = a.attrelid)
       AND NOT (pg_get_userbyid(x.grantee) = 'telvyn_ledger_fn' AND x.privilege_type = 'SELECT');
    IF v_txt IS NOT NULL THEN
      RAISE EXCEPTION 'DRIFT: % has a column-level grant other than telvyn_ledger_fn SELECT: %', v_t, v_txt;
    END IF;
    SELECT string_agg(a.attname, ',') INTO v_txt
      FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE a.attrelid = to_regclass(format('public.%I', v_t)) AND NOT a.attisdropped
       AND a.attname NOT IN ('id', 'status', 'createdAt', 'updatedAt');
    IF v_txt IS NOT NULL THEN
      RAISE EXCEPTION 'DRIFT: %.% has a column default (no commercial value may be implied)', v_t, v_txt;
    END IF;
    EXECUTE format('SELECT count(*) FROM public.%I', v_t) INTO v;
    IF v <> 0 THEN
      RAISE EXCEPTION 'DRIFT: % holds % row(s); no tariff value is approved (Q13) and no default tariff may exist (Q14)', v_t, v;
    END IF;
  END LOOP;

  -- Guards: INVOKER trigger functions, pinned search_path, no PUBLIC EXECUTE, enabled on
  -- their table for INSERT, UPDATE and DELETE, and still carrying their rules.
  FOR r IN SELECT * FROM (VALUES
      ('rating_policy_guard',     'RatingPolicy',     ARRAY['TR001', 'TR002', 'TR003', 'TR004', 'TR008', 'TR013', 'TR018',
                                                            '"lastEditorUserId" <> NEW."authorUserId"']),
      ('tariff_guard',            'Tariff',           ARRAY['TR001', 'TR002', 'TR003', 'TR004', 'TR008', 'TR010', 'TR012',
                                                            'repeatable read']),
      ('tariff_version_guard',    'TariffVersion',    ARRAY['TR001', 'TR002', 'TR003', 'TR004', 'TR005', 'TR006', 'TR008', 'TR010',
                                                            'TR011', 'TR013', 'TR015', 'TR016', 'TR018', 'repeatable read',
                                                            'FOR SHARE', 'clock_timestamp()',
                                                            'r."deletedByUserId" = NEW."approverUserId"']),
      ('tariff_rate_guard',       'TariffRate',       ARRAY['TR001', 'TR002', 'TR003', 'TR007', 'TR008', 'TR010', 'repeatable read',
                                                            'FOR NO KEY UPDATE', 'NEW."editorUserId" <> OLD."editorUserId"',
                                                            'v_actor := NEW."deletedByUserId"', 'SET "lastEditorUserId" = v_actor']),
      ('tariff_assignment_guard', 'TariffAssignment', ARRAY['TR001', 'TR002', 'TR003', 'TR008', 'TR009', 'TR010', 'TR011',
                                                            'TR014', 'TR017', 'FOR SHARE', 'clock_timestamp()', 'cannot be extended',
                                                            'pg_advisory_xact_lock', 'repeatable read', '&&'])) AS t(fn, tbl, needles) LOOP
    SELECT p.prosrc INTO v_txt FROM pg_proc p
     WHERE p.oid = to_regprocedure(format('billing.%I()', r.fn)) AND NOT p.prosecdef
       AND p.prorettype = 'trigger'::regtype AND p.proacl IS NOT NULL
       AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig);
    IF v_txt IS NULL OR has_function_privilege('public', format('billing.%I()', r.fn), 'EXECUTE') THEN
      RAISE EXCEPTION 'DRIFT: billing.% must be an INVOKER trigger function with a pinned search_path and no PUBLIC EXECUTE', r.fn;
    END IF;
    FOREACH v_t IN ARRAY r.needles LOOP
      IF position(v_t IN v_txt) = 0 THEN
        RAISE EXCEPTION 'DRIFT: billing.% lost a rule (%)', r.fn, v_t;
      END IF;
    END LOOP;
    IF NOT EXISTS (SELECT 1 FROM pg_trigger g
                    WHERE g.tgname = r.fn AND g.tgrelid = to_regclass(format('public.%I', r.tbl))
                      AND g.tgfoid = to_regprocedure(format('billing.%I()', r.fn)) AND g.tgenabled = 'O'
                      AND NOT g.tgisinternal AND g.tgtype = 31) THEN  -- ROW | BEFORE | INSERT | DELETE | UPDATE
      RAISE EXCEPTION 'DRIFT: trigger % on % is missing, disabled or not BEFORE INSERT OR UPDATE OR DELETE FOR EACH ROW', r.fn, r.tbl;
    END IF;
  END LOOP;

  -- TRUNCATE guard (AGENT-12 N3): refused unless the admin-set DATABASE E2E marker (never the
  -- session value) AND a transaction-local opt-in are both present; on every tariff table.
  SELECT p.prosrc INTO v_txt FROM pg_proc p
   WHERE p.oid = to_regprocedure('billing.tariff_truncate_guard()') AND NOT p.prosecdef
     AND p.prorettype = 'trigger'::regtype AND p.proacl IS NOT NULL
     AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig);
  IF v_txt IS NULL OR has_function_privilege('public', 'billing.tariff_truncate_guard()', 'EXECUTE')
     OR position('TR019' IN v_txt) = 0 OR position('pg_db_role_setting' IN v_txt) = 0
     OR position('''telvyn.e2e_instance=_%''' IN v_txt) = 0 OR position('s.setrole = 0' IN v_txt) = 0
     OR position('telvyn.tariff_e2e_cleanup' IN v_txt) = 0
     OR position('current_setting(''telvyn.e2e_instance''' IN v_txt) > 0 THEN
    RAISE EXCEPTION 'DRIFT: billing.tariff_truncate_guard is missing, changed or reads the E2E marker from the session';
  END IF;
  FOREACH v_t IN ARRAY ARRAY['RatingPolicy', 'Tariff', 'TariffVersion', 'TariffRate', 'TariffAssignment'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_trigger g
                    WHERE g.tgname = 'tariff_truncate_guard' AND g.tgrelid = to_regclass(format('public.%I', v_t))
                      AND g.tgfoid = to_regprocedure('billing.tariff_truncate_guard()') AND g.tgenabled = 'O'
                      AND NOT g.tgisinternal AND g.tgtype = 34) THEN  -- STATEMENT | BEFORE | TRUNCATE
      RAISE EXCEPTION 'DRIFT: TRUNCATE guard on % is missing, disabled or not BEFORE TRUNCATE FOR EACH STATEMENT', v_t;
    END IF;
  END LOOP;

  -- Shape / publish / maker-checker constraints.
  FOR r IN SELECT * FROM (VALUES
      ('RatingPolicy', 'RatingPolicy_publish_complete_check'), ('RatingPolicy', 'RatingPolicy_approver_check'),
      ('RatingPolicy', 'RatingPolicy_publishedAt_check'), ('RatingPolicy', 'RatingPolicy_retiredAt_check'),
      ('RatingPolicy', 'RatingPolicy_soft_delete_check'), ('RatingPolicy', 'RatingPolicy_versionNo_check'),
      ('Tariff', 'Tariff_name_check'), ('Tariff', 'Tariff_retiredAt_check'),
      ('TariffVersion', 'TariffVersion_ratingPolicy_check'), ('TariffVersion', 'TariffVersion_approver_check'),
      ('TariffVersion', 'TariffVersion_publishedAt_check'), ('TariffVersion', 'TariffVersion_retiredAt_check'),
      ('TariffVersion', 'TariffVersion_soft_delete_check'), ('TariffVersion', 'TariffVersion_versionNo_check'),
      ('TariffRate', 'TariffRate_matchPrefix_check'), ('TariffRate', 'TariffRate_ratePerMinuteMicros_check'),
      ('TariffRate', 'TariffRate_connectFeeMicros_check'), ('TariffRate', 'TariffRate_destinationGroup_check'),
      ('TariffRate', 'TariffRate_deletedBy_check'), ('TariffRate', 'TariffRate_deletedByUserId_fkey'),
      ('TariffAssignment', 'TariffAssignment_effective_range_check'),
      ('TariffVersion', 'TariffVersion_tariffId_currency_fkey'), ('TariffRate', 'TariffRate_versionId_currency_fkey'),
      ('TariffAssignment', 'TariffAssignment_billingAccountId_tenantId_fkey'),
      ('RatingPolicy', 'RatingPolicy_lastEditorUserId_fkey'), ('TariffVersion', 'TariffVersion_lastEditorUserId_fkey'),
      ('TariffRate', 'TariffRate_editorUserId_fkey')) AS t(tbl, con) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = to_regclass(format('public.%I', r.tbl))
                     AND c.conname = r.con AND c.convalidated) THEN
      RAISE EXCEPTION 'DRIFT: constraint %.% is missing or not validated', r.tbl, r.con;
    END IF;
  END LOOP;
  FOR r IN SELECT c.conname, pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
            WHERE c.conname IN ('RatingPolicy_approver_check', 'TariffVersion_approver_check') LOOP
    IF position('"lastEditorUserId"' IN r.def) = 0 OR position('"authorUserId"' IN r.def) = 0 THEN
      RAISE EXCEPTION 'DRIFT: % no longer separates the approver from the author and the last editor', r.conname;
    END IF;
  END LOOP;
  FOR r IN SELECT * FROM (VALUES
      ('Tariff_name_live_key', '("deletedAt" IS NULL)'),
      ('TariffVersion_tariffId_effectiveFrom_published_key', '(status <> ''DRAFT''::"TariffLifecycleStatus")'),
      ('TariffRate_versionId_direction_matchPrefix_live_key', '("deletedAt" IS NULL)')) AS t(ix, pred) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indexrelid = to_regclass(format('public.%I', r.ix))
                     AND i.indisunique AND i.indisvalid AND pg_get_expr(i.indpred, i.indrelid) = r.pred) THEN
      RAISE EXCEPTION 'DRIFT: partial unique index % is missing or changed', r.ix;
    END IF;
  END LOOP;

  -- Inert: no tariff permission or catalogue operation (none is authorized).
  IF EXISTS (SELECT 1 FROM public."Permission" p WHERE p."key" LIKE 'tariff.%')
     OR EXISTS (SELECT 1 FROM public."FinancialOperation" o WHERE o."key" LIKE 'tariff%' OR o."key" LIKE 'usage%') THEN
    RAISE EXCEPTION 'DRIFT: a tariff permission or financial operation exists before the tariff management slice';
  END IF;
END
$$;
\echo 'TARIFF_FOUNDATION_DRIFT_OK: five inert, value-free tariff tables (owner-only plus the slice 4 definer owner's column reads, no rows, no value defaults); guard and TRUNCATE-guard triggers, publish / maker-checker CHECKs and partial unique indexes intact; no tariff permission or operation.'
-- -----------------------------------------------------------------------------
-- RATING ADMISSION ESTIMATE READER (Step 14 slice 4; migration 20261216000200; ADR-0033
-- Q2 / Q14; owner "Authorize, default-off" 2026-12-22). One read-only SECURITY DEFINER,
-- billing.rating_admission_resolve, owned by telvyn_ledger_fn (STABLE, pinned search_path,
-- no jit setting), EXECUTE telvyn_app only; its owner reads exactly the listed tariff columns
-- (column-level SELECT, no write); no runtime identity holds anything on a tariff table.
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  v_sig text := 'billing.rating_admission_resolve(uuid,text,"TariffDirection")';
  v_txt text;
  v_t   text;
  r     record;
BEGIN
  IF to_regprocedure(v_sig) IS NULL THEN
    RAISE EXCEPTION 'DRIFT: % is missing (migration 20261216000200 not applied)', v_sig;
  END IF;
  SELECT p.prosrc INTO v_txt FROM pg_proc p
   WHERE p.oid = to_regprocedure(v_sig) AND p.prosecdef AND p.provolatile = 's'
     AND pg_get_userbyid(p.proowner) = 'telvyn_ledger_fn'
     AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp'];
  IF v_txt IS NULL THEN
    RAISE EXCEPTION 'DRIFT: % must be a STABLE SECURITY DEFINER owned by telvyn_ledger_fn with only a pinned search_path', v_sig;
  END IF;
  -- Resolution rules still present (DB time; single ACTIVE default account; live assignment;
  -- PUBLISHED version with effectiveFrom <= t; soft deletes excluded; longest live prefix).
  FOREACH v_t IN ARRAY ARRAY['now()', '"isDefault"', 'default_account_count <> 1', '''ACTIVE''',
                             '"effectiveTo" > v_t', '''PUBLISHED''', '"effectiveFrom" <= v_t',
                             '"deletedAt" IS NULL', '= ANY (v_prefixes)', 'length(r."matchPrefix") DESC',
                             'RA001', 'RA002'] LOOP
    IF position(v_t IN v_txt) = 0 THEN
      RAISE EXCEPTION 'DRIFT: % lost a resolution rule (%)', v_sig, v_t;
    END IF;
  END LOOP;
  IF v_txt ~* '\m(insert|update|delete|truncate|execute|perform)\M' THEN
    RAISE EXCEPTION 'DRIFT: % must stay read-only (no write, dynamic SQL or PERFORM)', v_sig;
  END IF;
  SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
    FROM pg_proc p, aclexplode(p.proacl) a
   WHERE p.oid = to_regprocedure(v_sig) AND a.privilege_type = 'EXECUTE';
  IF v_txt IS DISTINCT FROM 'telvyn_app,telvyn_ledger_fn' THEN
    RAISE EXCEPTION 'DRIFT: % EXECUTE grantees changed: %', v_sig, coalesce(v_txt, '<none>');
  END IF;
  IF has_function_privilege('public', v_sig, 'EXECUTE') OR has_function_privilege('telvyn_authn', v_sig, 'EXECUTE')
     OR has_function_privilege('telvyn_finance', v_sig, 'EXECUTE') THEN
    RAISE EXCEPTION 'DRIFT: only telvyn_app may execute %', v_sig;
  END IF;
  -- The owner's tariff reads: exact column sets, SELECT only, no table-level privilege.
  FOR r IN SELECT * FROM (VALUES
      ('TariffAssignment', 'billingAccountId,deletedAt,effectiveFrom,effectiveTo,id,tariffId,tenantId'),
      ('Tariff',           'currency,deletedAt,id,status'),
      ('TariffVersion',    'deletedAt,effectiveFrom,id,ratingPolicyId,status,tariffId'),
      ('RatingPolicy',     'deletedAt,id,initialIncrementSeconds,minimumBilledSeconds,status,subsequentIncrementSeconds'),
      ('TariffRate',       'connectFeeMicros,deletedAt,direction,matchPrefix,ratePerMinuteMicros,versionId')) AS t(tbl, cols) LOOP
    SELECT string_agg(column_name::text, ',' ORDER BY column_name::text) INTO v_txt
      FROM information_schema.column_privileges
     WHERE table_schema = 'public' AND table_name = r.tbl AND grantee = 'telvyn_ledger_fn' AND privilege_type = 'SELECT';
    IF v_txt IS DISTINCT FROM r.cols THEN
      RAISE EXCEPTION 'DRIFT: telvyn_ledger_fn SELECT columns on % changed: %', r.tbl, coalesce(v_txt, '<none>');
    END IF;
    IF has_table_privilege('telvyn_ledger_fn', format('public.%I', r.tbl), 'SELECT')
       OR has_any_column_privilege('telvyn_ledger_fn', format('public.%I', r.tbl), 'INSERT')
       OR has_any_column_privilege('telvyn_ledger_fn', format('public.%I', r.tbl), 'UPDATE')
       OR has_table_privilege('telvyn_ledger_fn', format('public.%I', r.tbl), 'DELETE')
       OR has_table_privilege('telvyn_ledger_fn', format('public.%I', r.tbl), 'TRUNCATE') THEN
      RAISE EXCEPTION 'DRIFT: telvyn_ledger_fn must hold only column-level SELECT on %', r.tbl;
    END IF;
    IF EXISTS (SELECT 1 FROM unnest(ARRAY['telvyn_app', 'telvyn_authn', 'telvyn_finance']) w(who)
                WHERE has_any_column_privilege(w.who, format('public.%I', r.tbl), 'SELECT')
                   OR has_any_column_privilege(w.who, format('public.%I', r.tbl), 'INSERT')
                   OR has_any_column_privilege(w.who, format('public.%I', r.tbl), 'UPDATE')
                   OR has_table_privilege(w.who, format('public.%I', r.tbl), 'DELETE')
                   OR has_table_privilege(w.who, format('public.%I', r.tbl), 'TRUNCATE')) THEN
      RAISE EXCEPTION 'DRIFT: a runtime identity holds a privilege on % (estimate reads go through the definer only)', r.tbl;
    END IF;
  END LOOP;
  IF pg_has_role('telvyn_app', 'telvyn_ledger_fn', 'MEMBER') THEN
    RAISE EXCEPTION 'DRIFT: telvyn_app must not be a member of telvyn_ledger_fn';
  END IF;
END
$$;
\echo 'RATING_ADMISSION_DRIFT_OK: billing.rating_admission_resolve is a read-only STABLE definer (telvyn_ledger_fn, pinned search_path), EXECUTE telvyn_app only; its owner reads exact tariff columns; no runtime identity holds a tariff-table privilege.'
