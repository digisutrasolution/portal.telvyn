-- =============================================================================
-- Telvyn - restricted runtime-role privilege verification (Slice 13-1A.7A).
--
-- RUN AS: telvyn_app (the restricted application runtime role), against the
-- ephemeral CI (or isolated) database AFTER migrations + runtime grants.
--
-- Fails closed (psql ON_ERROR_STOP -> non-zero exit -> CI fails) if the runtime
-- role is over-privileged. Negative checks assert the EXACT privilege SQLSTATE
-- (42501 insufficient_privilege); a different error class (e.g. 42P01 undefined
-- object) or an unexpected success is a FAILURE - a missing object or syntax
-- error is never accepted as proof of a denied privilege.
-- =============================================================================

\set ON_ERROR_STOP on
\pset pager off

-- ---- Positive: identity + a permitted read -------------------------------
DO $$
BEGIN
  IF current_user <> 'telvyn_app' THEN
    RAISE EXCEPTION 'PRIV_FAIL: connected as % (expected telvyn_app)', current_user;
  END IF;
  PERFORM 1 FROM "Permission" LIMIT 1;  -- permitted SELECT
END
$$;

-- ---- Catalog: runtime role attributes + ownership ------------------------
DO $$
DECLARE r record;
BEGIN
  SELECT rolsuper, rolcreatedb, rolcreaterole, rolbypassrls, rolreplication
    INTO r FROM pg_roles WHERE rolname = 'telvyn_app';
  IF r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolbypassrls OR r.rolreplication THEN
    RAISE EXCEPTION 'PRIV_FAIL: telvyn_app has an elevated role attribute';
  END IF;
  IF has_schema_privilege('telvyn_app','public','CREATE') THEN
    RAISE EXCEPTION 'PRIV_FAIL: telvyn_app has CREATE on schema public';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname='public' AND tableowner='telvyn_app') THEN
    RAISE EXCEPTION 'PRIV_FAIL: telvyn_app owns application tables';
  END IF;
  IF has_table_privilege('telvyn_app','public."_prisma_migrations"','SELECT') THEN
    RAISE EXCEPTION 'PRIV_FAIL: telvyn_app can read _prisma_migrations';
  END IF;
  -- Function-owner role must remain NOLOGIN, non-super, un-privileged this slice.
  SELECT rolcanlogin, rolsuper INTO r FROM pg_roles WHERE rolname = 'telvyn_ledger_fn';
  IF r.rolcanlogin OR r.rolsuper THEN
    RAISE EXCEPTION 'PRIV_FAIL: telvyn_ledger_fn is not NOLOGIN/non-superuser';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname='public' AND tableowner='telvyn_ledger_fn') THEN
    RAISE EXCEPTION 'PRIV_FAIL: telvyn_ledger_fn owns tables';
  END IF;
  -- No managed-role memberships (no SET ROLE escalation path).
  IF EXISTS (
    SELECT 1 FROM pg_auth_members m
    JOIN pg_roles c ON c.oid=m.member
    WHERE c.rolname IN ('telvyn_migrator','telvyn_app','telvyn_ledger_fn')
  ) THEN
    RAISE EXCEPTION 'PRIV_FAIL: a managed role holds a role membership';
  END IF;

  -- Ledger (Phase 13-1B+C; ADR-0023 TB-R2): the general runtime may NOT execute
  -- the posting function (only telvyn_finance may) and has nothing else on the
  -- ledger. PUBLIC must not execute it. (Guarded so this check is a no-op before
  -- the ledger migration exists.)
  IF to_regprocedure('billing.ledger_post(jsonb)') IS NOT NULL THEN
    IF has_function_privilege('telvyn_app','billing.ledger_post(jsonb)','EXECUTE') THEN
      RAISE EXCEPTION 'PRIV_FAIL: telvyn_app must NOT EXECUTE billing.ledger_post (ADR-0023 TB-R2)';
    END IF;
    IF has_function_privilege('public','billing.ledger_post(jsonb)','EXECUTE') THEN
      RAISE EXCEPTION 'PRIV_FAIL: PUBLIC has EXECUTE on billing.ledger_post';
    END IF;
    IF has_table_privilege('telvyn_app','public."LedgerLeg"','INSERT')
       OR has_table_privilege('telvyn_app','public."LedgerTransaction"','SELECT')
       OR has_table_privilege('telvyn_app','public."IdempotencyKey"','UPDATE') THEN
      RAISE EXCEPTION 'PRIV_FAIL: telvyn_app has a direct privilege on a ledger table';
    END IF;
  END IF;
END
$$;

-- ---- Negative: each forbidden op MUST fail with 42501 --------------------
-- Helper: run `stmt`; FAIL if it succeeds or errors with a non-privilege class.
DO $$
DECLARE
  stmt text;
  forbidden text[] := ARRAY[
    'CREATE TABLE public._priv_probe(x int)',
    'UPDATE "AuditLog" SET "action" = ''x'' WHERE false',
    'DELETE FROM "FraudEvent" WHERE false',
    'SELECT 1 FROM "_prisma_migrations" WHERE false',
    'TRUNCATE TABLE "Permission"',
    'ALTER TABLE "Permission" ADD COLUMN _probe int',
    'ALTER TABLE "Permission" DISABLE TRIGGER ALL',
    'DROP TABLE "Permission"',
    'CREATE ROLE _priv_probe_role LOGIN',
    -- (CREATE DATABASE cannot run inside a transaction block, so it cannot be
    --  exercised here; telvyn_app's NOCREATEDB is asserted via pg_roles above.)
    'SET ROLE telvyn_migrator',
    'SET ROLE telvyn_ledger_fn',
    'SET ROLE telvyn_recon_fn',
    'SET ROLE telvyn'
  ];
BEGIN
  FOREACH stmt IN ARRAY forbidden LOOP
    BEGIN
      EXECUTE stmt;
      RAISE EXCEPTION 'PRIV_FAIL: runtime role unexpectedly ALLOWED: %', stmt;
    EXCEPTION
      WHEN insufficient_privilege THEN NULL;  -- 42501: the expected denial
      WHEN undefined_object OR undefined_table OR undefined_function OR syntax_error THEN
        RAISE EXCEPTION 'PRIV_FAIL: % errored with a NON-privilege class % (not a valid denial)', stmt, SQLSTATE;
    END;
    -- (a privilege-adjacent class other than 42501 re-raises and fails via ON_ERROR_STOP)
  END LOOP;
END
$$;

-- ---- Ledger-specific runtime negatives (Phase 13-1B+C) ------------------
-- Guarded: a no-op before the ledger migration. Each forbidden op MUST fail with
-- 42501 (permission is checked before any constraint/trigger), proving the runtime
-- role has NO direct access to the financial ledger (and, since 13-3A, no
-- EXECUTE on ledger_post either).
DO $$
DECLARE
  stmt text;
  forbidden text[] := ARRAY[
    'SELECT 1 FROM "LedgerTransaction"',
    'INSERT INTO "LedgerLeg"("id","transactionId","accountId","currency","amountMicros") VALUES (uuidv7(),uuidv7(),uuidv7(),''USD'',1)',
    'UPDATE "LedgerLeg" SET "amountMicros"=1 WHERE false',
    'DELETE FROM "LedgerTransaction" WHERE false',
    'TRUNCATE TABLE "LedgerLeg"',
    'ALTER TABLE "LedgerTransaction" DISABLE TRIGGER ALL',
    'DROP FUNCTION billing.ledger_post(jsonb)',
    'SELECT billing.ledger_post(''{}''::jsonb)'
  ];
BEGIN
  IF to_regprocedure('billing.ledger_post(jsonb)') IS NULL THEN
    RETURN;  -- ledger not migrated yet; nothing to probe
  END IF;
  FOREACH stmt IN ARRAY forbidden LOOP
    BEGIN
      EXECUTE stmt;
      RAISE EXCEPTION 'PRIV_FAIL: runtime role unexpectedly ALLOWED on ledger: %', stmt;
    EXCEPTION
      WHEN insufficient_privilege THEN NULL;  -- 42501: the expected denial
      WHEN undefined_object OR undefined_table OR undefined_function OR syntax_error THEN
        RAISE EXCEPTION 'PRIV_FAIL: ledger op % errored with a NON-privilege class % (not a valid denial)', stmt, SQLSTATE;
    END;
  END LOOP;
END
$$;

-- ---- BillingAccount runtime negatives (Phase 13-2B S3) -------------------
-- Owner decision E: in S3 the runtime role holds NO privilege on BillingAccount
-- (inert foundation). Every op MUST fail with 42501 — never a missing-object or
-- syntax error. S5 (SELECT+INSERT), S6 (column UPDATE) and S8 (reads) will
-- narrow this list; DELETE stays forbidden permanently (BA-13).
DO $$
DECLARE
  stmt text;
  forbidden text[] := ARRAY[
    'SELECT 1 FROM "BillingAccount" WHERE false',
    'INSERT INTO "BillingAccount"("tenantId","accountNumber","label","currency","mode","provisioningKey","provisioningFingerprint","updatedAt") VALUES (uuidv7(),''x'',''x'',''USD'',''PREPAID'',''x'',''x'',now())',
    'UPDATE "BillingAccount" SET "label" = ''x'' WHERE false',
    'UPDATE "BillingAccount" SET "currency" = ''EUR'' WHERE false',
    'DELETE FROM "BillingAccount" WHERE false',
    'TRUNCATE TABLE "BillingAccount"',
    'ALTER TABLE "BillingAccount" DISABLE TRIGGER ALL',
    'DROP FUNCTION billing.billing_account_guard()'
  ];
BEGIN
  IF to_regclass('public."BillingAccount"') IS NULL THEN
    RAISE EXCEPTION 'PRIV_FAIL: BillingAccount missing (S3 migration not applied)';
  END IF;
  FOREACH stmt IN ARRAY forbidden LOOP
    BEGIN
      EXECUTE stmt;
      RAISE EXCEPTION 'PRIV_FAIL: runtime role unexpectedly ALLOWED on BillingAccount: %', stmt;
    EXCEPTION
      WHEN insufficient_privilege THEN NULL;  -- 42501: the expected denial
      WHEN undefined_object OR undefined_table OR undefined_function OR syntax_error THEN
        RAISE EXCEPTION 'PRIV_FAIL: BillingAccount op % errored with a NON-privilege class % (not a valid denial)', stmt, SQLSTATE;
    END;
  END LOOP;
END
$$;

-- ---- StepUpGrant runtime negatives (Phase 13-2B S1) ----------------------
-- Owner decision G2: runtime holds SELECT, INSERT and UPDATE("consumedAt") only.
-- Every op below MUST fail with 42501 — never a missing-object or syntax error.
DO $$
DECLARE
  stmt text;
  forbidden text[] := ARRAY[
    'UPDATE "StepUpGrant" SET "expiresAt" = now() WHERE false',
    'UPDATE "StepUpGrant" SET "purpose" = ''x'' WHERE false',
    'UPDATE "StepUpGrant" SET "userId" = uuidv7() WHERE false',
    'UPDATE "StepUpGrant" SET "tenantId" = uuidv7() WHERE false',
    'DELETE FROM "StepUpGrant" WHERE false',
    'TRUNCATE TABLE "StepUpGrant"',
    'ALTER TABLE "StepUpGrant" DISABLE TRIGGER ALL',
    'DROP FUNCTION billing.step_up_grant_guard()'
  ];
BEGIN
  IF to_regclass('public."StepUpGrant"') IS NULL THEN
    RAISE EXCEPTION 'PRIV_FAIL: StepUpGrant missing (S1 migration not applied)';
  END IF;
  FOREACH stmt IN ARRAY forbidden LOOP
    BEGIN
      EXECUTE stmt;
      RAISE EXCEPTION 'PRIV_FAIL: runtime role unexpectedly ALLOWED on StepUpGrant: %', stmt;
    EXCEPTION
      WHEN insufficient_privilege THEN NULL;  -- 42501: the expected denial
      WHEN undefined_object OR undefined_table OR undefined_function OR syntax_error THEN
        RAISE EXCEPTION 'PRIV_FAIL: StepUpGrant op % errored with a NON-privilege class % (not a valid denial)', stmt, SQLSTATE;
    END;
  END LOOP;
END
$$;

-- ---- FinancialAuditEvent runtime negatives (Phase 13-2B S2) --------------
-- Owner decision F6 / S5 O7: runtime holds INSERT only (append-only audit).
-- Every op below MUST fail with 42501 - never a missing-object or syntax error.
DO $$
DECLARE
  stmt text;
  forbidden text[] := ARRAY[
    'UPDATE "FinancialAuditEvent" SET "reasonCode" = ''X_Y_Z'' WHERE false',
    'UPDATE "FinancialAuditEvent" SET "tenantId" = uuidv7() WHERE false',
    'DELETE FROM "FinancialAuditEvent" WHERE false',
    'TRUNCATE TABLE "FinancialAuditEvent"',
    'ALTER TABLE "FinancialAuditEvent" DISABLE TRIGGER ALL',
    'ALTER TABLE "FinancialAuditEvent" DROP CONSTRAINT "FinancialAuditEvent_reason_code_format_chk"',
    'DROP FUNCTION billing.financial_audit_event_guard()',
    'DROP FUNCTION billing.financial_audit_json_ok(jsonb)'
  ];
BEGIN
  IF to_regclass('public."FinancialAuditEvent"') IS NULL THEN
    RAISE EXCEPTION 'PRIV_FAIL: FinancialAuditEvent missing (S2 migration not applied)';
  END IF;
  FOREACH stmt IN ARRAY forbidden LOOP
    BEGIN
      EXECUTE stmt;
      RAISE EXCEPTION 'PRIV_FAIL: runtime role unexpectedly ALLOWED on FinancialAuditEvent: %', stmt;
    EXCEPTION
      WHEN insufficient_privilege THEN NULL;  -- 42501: the expected denial
      WHEN undefined_object OR undefined_table OR undefined_function OR syntax_error THEN
        RAISE EXCEPTION 'PRIV_FAIL: FinancialAuditEvent op % errored with a NON-privilege class % (not a valid denial)', stmt, SQLSTATE;
    END;
  END LOOP;
END
$$;

-- ---- Chart of Accounts runtime negatives (Phase 13-2B S4) ---------------
-- Owner decision D5: S4 is INERT - the runtime role may NOT execute the
-- account-opening function and has no direct LedgerAccount write. Each op MUST
-- fail with 42501 - never a missing-object or syntax error.
DO $$
DECLARE
  stmt text;
  forbidden text[] := ARRAY[
    'SELECT billing.ledger_account_open(uuidv7(), uuidv7(), ''USD''::"Currency", ''customer_funds'')',
    'INSERT INTO "LedgerAccount"("tenantId","currency","code","name","type","normalBalance","billingAccountId") VALUES (uuidv7(),''USD'',''customer_funds:x'',''x'',''LIABILITY'',''CREDIT'',uuidv7())',
    'UPDATE "LedgerAccount" SET "billingAccountId" = uuidv7() WHERE false',
    'ALTER TABLE "LedgerAccount" DISABLE TRIGGER ledger_account_link_guard',
    'ALTER TABLE "LedgerAccount" DROP CONSTRAINT "LedgerAccount_billing_link_tenant_chk"',
    'DROP FUNCTION billing.ledger_account_open(uuid, uuid, "Currency", text)',
    'DROP FUNCTION billing.ledger_account_link_guard()'
  ];
BEGIN
  IF to_regprocedure('billing.ledger_account_open(uuid,uuid,"Currency",text)') IS NULL THEN
    RAISE EXCEPTION 'PRIV_FAIL: billing.ledger_account_open missing (S4 migration not applied)';
  END IF;
  FOREACH stmt IN ARRAY forbidden LOOP
    BEGIN
      EXECUTE stmt;
      RAISE EXCEPTION 'PRIV_FAIL: runtime role unexpectedly ALLOWED on chart of accounts: %', stmt;
    EXCEPTION
      WHEN insufficient_privilege THEN NULL;  -- 42501: the expected denial
      WHEN undefined_object OR undefined_table OR undefined_function OR syntax_error THEN
        RAISE EXCEPTION 'PRIV_FAIL: chart-of-accounts op % errored with a NON-privilege class % (not a valid denial)', stmt, SQLSTATE;
    END;
  END LOOP;
END
$$;

-- ---- BillingAccount provisioning runtime negatives (Phase 13-2B S5) ------
-- O7: runtime has NO SELECT on FinancialAuditEvent (INSERT only). The runtime
-- role still has NO direct BillingAccount privilege and may NOT execute the
-- completeness/guard functions or ledger_account_open: the only provisioning
-- path is billing.billing_account_provision, which re-checks platform, MFA,
-- explicit permission and a step-up grant consumed in the same transaction.
DO $$
DECLARE
  stmt text;
  forbidden text[] := ARRAY[
    'SELECT 1 FROM "FinancialAuditEvent" LIMIT 1',
    'SELECT "id" FROM "FinancialAuditEvent" LIMIT 1',
    'SELECT 1 FROM "BillingAccount" LIMIT 1',
    'INSERT INTO "BillingAccount"("tenantId","accountNumber","currency","mode","label","provisioningKey","provisioningFingerprint","updatedAt") VALUES (uuidv7(),''BA-2026-222222222222'',''USD'',''PREPAID'',''x'',''aaaaaaaaaaaaaaaa'',''v1:'' || repeat(''0'',64),now())',
    'UPDATE "BillingAccount" SET "label" = ''x'' WHERE false',
    'DELETE FROM "BillingAccount" WHERE false',
    'ALTER TABLE "BillingAccount" DISABLE TRIGGER billing_account_provision_complete',
    'DROP FUNCTION billing.billing_account_provision_complete()',
    'DROP FUNCTION billing.billing_account_provisioning_guard()'
  ];
BEGIN
  IF to_regprocedure('billing.billing_account_provision(uuid,uuid,uuid,uuid,"Currency",text,boolean,text,text,text)') IS NULL THEN
    RAISE EXCEPTION 'PRIV_FAIL: billing.billing_account_provision missing (S5 migration not applied)';
  END IF;
  IF has_function_privilege(current_user, 'billing.billing_account_provision(uuid,uuid,uuid,uuid,"Currency",text,boolean,text,text,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'PRIV_FAIL: general runtime must NOT EXECUTE billing.billing_account_provision (ADR-0023 TB-R2)';
  END IF;
  IF has_function_privilege(current_user, 'billing.billing_account_provision_complete()', 'EXECUTE')
     OR has_function_privilege(current_user, 'billing.billing_account_provisioning_guard()', 'EXECUTE')
     OR has_function_privilege(current_user, 'billing.ledger_account_open(uuid,uuid,"Currency",text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'PRIV_FAIL: runtime role must not execute provisioning internals or ledger_account_open';
  END IF;
  FOREACH stmt IN ARRAY forbidden LOOP
    BEGIN
      EXECUTE stmt;
      RAISE EXCEPTION 'PRIV_FAIL: runtime role unexpectedly ALLOWED on provisioning surface: %', stmt;
    EXCEPTION
      WHEN insufficient_privilege THEN NULL;  -- 42501: the expected denial
      WHEN undefined_object OR undefined_table OR undefined_function OR undefined_column OR syntax_error THEN
        RAISE EXCEPTION 'PRIV_FAIL: provisioning op % errored with a NON-privilege class % (not a valid denial)', stmt, SQLSTATE;
    END;
  END LOOP;
END
$$;

-- ---- BillingAccount lifecycle runtime negatives (Phase 13-2B S6) ---------
-- Amendment 6 (S6-D2): status changes go through billing.billing_account_transition
-- only. The runtime role may execute that function, and nothing else on this
-- surface: no BillingAccount UPDATE (not even status), no access to the history
-- table, no ordered-lock primitive, no internal helpers.
DO $$
DECLARE
  stmt text;
  forbidden text[] := ARRAY[
    'UPDATE "BillingAccount" SET "status" = ''SUSPENDED'' WHERE false',
    'UPDATE "BillingAccount" SET "updatedAt" = now() WHERE false',
    'SELECT 1 FROM "BillingAccountTransition" LIMIT 1',
    'INSERT INTO "BillingAccountTransition"("billingAccountId","tenantId","fromStatus","toStatus","reasonCode","actorUserId","actorTenantId","idempotencyKey","fingerprint") VALUES (uuidv7(),uuidv7(),''ACTIVE'',''SUSPENDED'',''NON_PAYMENT'',uuidv7(),uuidv7(),''aaaaaaaaaaaaaaaa'',''v1:'' || repeat(''0'',64))',
    'UPDATE "BillingAccountTransition" SET "reasonCode" = ''XXX'' WHERE false',
    'DELETE FROM "BillingAccountTransition" WHERE false',
    'TRUNCATE TABLE "BillingAccountTransition"',
    'ALTER TABLE "BillingAccountTransition" DISABLE TRIGGER billing_account_transition_complete',
    'SELECT * FROM billing.billing_account_lock_ordered(ARRAY[uuidv7()])',
    'SELECT billing.billing_account_edge_permission(''ACTIVE'',''SUSPENDED'')',
    'SELECT billing.billing_account_actor_has_permission(uuidv7(),uuidv7(),''billing.account.close'')',
    'DROP FUNCTION billing.billing_account_transition_guard()'
  ];
BEGIN
  IF to_regprocedure('billing.billing_account_transition(uuid,uuid,uuid,uuid,"BillingAccountStatus",text,text,text)') IS NULL THEN
    RAISE EXCEPTION 'PRIV_FAIL: billing.billing_account_transition missing (S6 migration not applied)';
  END IF;
  IF has_function_privilege(current_user, 'billing.billing_account_transition(uuid,uuid,uuid,uuid,"BillingAccountStatus",text,text,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'PRIV_FAIL: general runtime must NOT EXECUTE billing.billing_account_transition (ADR-0023 TB-R2)';
  END IF;
  FOREACH stmt IN ARRAY forbidden LOOP
    BEGIN
      EXECUTE stmt;
      RAISE EXCEPTION 'PRIV_FAIL: runtime role unexpectedly ALLOWED on lifecycle surface: %', stmt;
    EXCEPTION
      WHEN insufficient_privilege THEN NULL;  -- 42501: the expected denial
      WHEN undefined_object OR undefined_table OR undefined_function OR undefined_column OR syntax_error THEN
        RAISE EXCEPTION 'PRIV_FAIL: lifecycle op % errored with a NON-privilege class % (not a valid denial)', stmt, SQLSTATE;
    END;
  END LOOP;
END
$$;

-- ---- Financial read runtime negatives (Phase 13-2B S8) ---------------------
-- BA-12 / X-R03: the runtime reads financial data ONLY through the SECURITY
-- DEFINER read functions; every direct table read and every helper is denied.
DO $$
DECLARE
  stmt text;
  forbidden text[] := ARRAY[
    'SELECT 1 FROM "BillingAccount" LIMIT 1',
    'SELECT 1 FROM "BillingAccountTransition" LIMIT 1',
    'SELECT "id" FROM "FinancialAuditEvent" LIMIT 1',
    'SELECT 1 FROM "LedgerAccount" LIMIT 1',
    'SELECT 1 FROM "LedgerLeg" LIMIT 1',
    'SELECT 1 FROM "LedgerTransaction" LIMIT 1',
    'SELECT billing.financial_read_actor_scope(uuidv7(), uuidv7(), ''billing.account.read'')',
    'SELECT billing.financial_read_authorize(uuidv7(), uuidv7(), ''billing.account.read'', ''PLATFORM'', 1)',
    'DROP FUNCTION billing.financial_audit_read(uuid,uuid,uuid,uuid,text,"FinancialAuditDecision",timestamptz,timestamptz,uuid,integer)'
  ];
BEGIN
  IF to_regprocedure('billing.billing_account_read(uuid,uuid,text,uuid)') IS NULL THEN
    RAISE EXCEPTION 'PRIV_FAIL: billing.billing_account_read missing (S8 migration not applied)';
  END IF;
  IF NOT has_function_privilege(current_user, 'billing.billing_account_read(uuid,uuid,text,uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'PRIV_FAIL: runtime role must EXECUTE billing.billing_account_read';
  END IF;
  -- A forged, non-existent actor is refused by the function itself (RD001).
  BEGIN
    PERFORM * FROM billing.billing_account_read(uuidv7(), uuidv7(), 'PLATFORM', uuidv7());
    RAISE EXCEPTION 'PRIV_FAIL: read function accepted a non-existent actor';
  EXCEPTION WHEN SQLSTATE 'RD001' THEN NULL;
  END;
  FOREACH stmt IN ARRAY forbidden LOOP
    BEGIN
      EXECUTE stmt;
      RAISE EXCEPTION 'PRIV_FAIL: runtime role unexpectedly ALLOWED on financial read surface: %', stmt;
    EXCEPTION
      WHEN insufficient_privilege THEN NULL;  -- 42501: the expected denial
      WHEN undefined_object OR undefined_table OR undefined_function OR undefined_column OR syntax_error THEN
        RAISE EXCEPTION 'PRIV_FAIL: financial read op % errored with a NON-privilege class % (not a valid denial)', stmt, SQLSTATE;
    END;
  END LOOP;
END
$$;

-- ---- Financial balance reads (Phase 13-3D; ADR-0027) -----------------------
-- The runtime EXECUTEs the five ledger-derived read functions; a forged actor is
-- refused by the functions themselves (RD001); direct funding-table reads stay denied.
DO $$
DECLARE
  v_sig text;
  v_sigs text[] := ARRAY[
    'billing.billing_account_balances_read(uuid,uuid,text,uuid,"Currency",uuid,uuid,integer)',
    'billing.billing_account_ledger_entries_read(uuid,uuid,text,uuid,timestamp with time zone,timestamp with time zone,text,text,uuid,integer)',
    'billing.billing_account_statement_read(uuid,uuid,text,uuid,timestamp with time zone,timestamp with time zone)',
    'billing.billing_account_ledger_entry_read(uuid,uuid,text,uuid,uuid)',
    'billing.platform_ledger_balances_read(uuid,uuid)'];
BEGIN
  FOREACH v_sig IN ARRAY v_sigs LOOP
    IF to_regprocedure(v_sig) IS NULL THEN
      RAISE EXCEPTION 'PRIV_FAIL: % missing (13-3D migration not applied)', v_sig;
    END IF;
    IF NOT has_function_privilege(current_user, v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'PRIV_FAIL: runtime role must EXECUTE %', v_sig;
    END IF;
  END LOOP;
  BEGIN
    PERFORM * FROM billing.platform_ledger_balances_read(uuidv7(), uuidv7());
    RAISE EXCEPTION 'PRIV_FAIL: platform_ledger_balances_read accepted a non-existent actor';
  EXCEPTION WHEN SQLSTATE 'RD001' THEN NULL;
  END;
  BEGIN
    PERFORM * FROM billing.billing_account_balances_read(uuidv7(), uuidv7(), 'TENANT', NULL, NULL, NULL, NULL, 26);
    RAISE EXCEPTION 'PRIV_FAIL: billing_account_balances_read accepted a non-existent actor';
  EXCEPTION WHEN SQLSTATE 'RD001' THEN NULL;
  END;
  BEGIN
    PERFORM 1 FROM "PrepaidFundingRequest" LIMIT 1;
    RAISE EXCEPTION 'PRIV_FAIL: runtime role unexpectedly reads PrepaidFundingRequest';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$$;

-- ---- Ledger-context authorization runtime negatives (Phase 13-2B S7; 13-3A) --
-- ADR-0023 TB-R2/R7: the general runtime may execute NEITHER signature of
-- billing.ledger_context_authorize (the S7 8-argument one is inert; v2 is
-- telvyn_finance only); the lock primitive and direct table access stay denied,
-- and the runtime cannot redefine or drop the functions.
DO $$
DECLARE
  stmt text;
  forbidden text[] := ARRAY[
    'SELECT * FROM billing.billing_account_lock_ordered(ARRAY[uuidv7()])',
    'DROP FUNCTION billing.ledger_context_authorize(uuid,uuid,text,text,text,uuid,uuid,"BillingAccountStatus"[])',
    'ALTER FUNCTION billing.ledger_context_authorize(uuid,uuid,text,text,text,uuid,uuid,"BillingAccountStatus"[]) SECURITY INVOKER',
    'SELECT * FROM billing.ledger_context_authorize(uuidv7(), uuidv7(), ''PLATFORM'', ''billing.account.close'', ''ledger_context.probe'', uuidv7(), uuidv7(), ARRAY[''ACTIVE'']::"BillingAccountStatus"[])',
    'SELECT * FROM billing.ledger_context_authorize(''ledger_context.probe'', uuidv7(), uuidv7(), uuidv7(), uuidv7())',
    'DROP FUNCTION billing.ledger_context_authorize(text,uuid,uuid,uuid,uuid)'
  ];
BEGIN
  IF has_function_privilege(current_user,
       'billing.ledger_context_authorize(uuid,uuid,text,text,text,uuid,uuid,"BillingAccountStatus"[])', 'EXECUTE')
     OR has_function_privilege(current_user, 'billing.ledger_context_authorize(text,uuid,uuid,uuid,uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'PRIV_FAIL: general runtime must NOT EXECUTE billing.ledger_context_authorize (ADR-0023 TB-R2)';
  END IF;
  FOREACH stmt IN ARRAY forbidden LOOP
    BEGIN
      EXECUTE stmt;
      RAISE EXCEPTION 'PRIV_FAIL: runtime role unexpectedly ALLOWED on the ledger-context surface: %', stmt;
    EXCEPTION
      WHEN insufficient_privilege THEN NULL;  -- 42501: the expected denial
      WHEN undefined_object OR undefined_table OR undefined_function OR undefined_column OR syntax_error THEN
        RAISE EXCEPTION 'PRIV_FAIL: ledger-context op % errored with a NON-privilege class % (not a valid denial)', stmt, SQLSTATE;
    END;
  END LOOP;
END
$$;

-- ---- Financial trust boundary runtime negatives (Phase 13-3A; ADR-0023) ----
-- Run as telvyn_app. (a) Every financial write path is a privilege denial
-- (42501). (b) Protected authority and MFA state writes the runtime still has
-- table privileges for are refused by the guard triggers with their own
-- SQLSTATE - never silently allowed. Nothing here can commit: every statement
-- either fails or is rolled back with its sub-transaction.
DO $$
DECLARE
  stmt text;
  r record;
  denied text[] := ARRAY[
    'SELECT 1 FROM "StepUpGrant" LIMIT 1',
    'INSERT INTO "StepUpGrant"("userId","sessionId","tenantId","purpose","expiresAt") VALUES (uuidv7(),uuidv7(),uuidv7(),''billing_account.transition'',now() + interval ''60 seconds'')',
    'UPDATE "StepUpGrant" SET "consumedAt" = now() WHERE false',
    'INSERT INTO "FinancialAuditEvent"("operation","decision","actorUserId","actorTenantId","tenantId","reasonCode") VALUES (''x.y'',''ALLOWED'',uuidv7(),uuidv7(),uuidv7(),''ABC'')',
    'SELECT 1 FROM "FinancialOperation" LIMIT 1',
    'INSERT INTO "FinancialOperation"("key","permission","actorScopes","allowedStatuses") VALUES (''x.y'',''billing.a.b'',ARRAY[''PLATFORM''],ARRAY[''ACTIVE'']::"BillingAccountStatus"[])',
    'SELECT 1 FROM "LedgerPostingAuthorization" LIMIT 1',
    'DROP TRIGGER protected_authority_guard ON "RolePermission"',
    'ALTER TABLE "User" DISABLE TRIGGER user_mfa_state_guard',
    'ALTER TABLE "LedgerTransaction" DISABLE TRIGGER ledger_tx_audit_required',
    'DROP FUNCTION billing.ledger_tx_audit_required()',
    'SELECT billing.ledger_tx_audit_required()'
  ];
BEGIN
  IF to_regclass('public."LedgerPostingAuthorization"') IS NULL THEN
    RAISE EXCEPTION 'PRIV_FAIL: LedgerPostingAuthorization missing (13-3A migration not applied)';
  END IF;
  FOREACH stmt IN ARRAY denied LOOP
    BEGIN
      EXECUTE stmt;
      RAISE EXCEPTION 'PRIV_FAIL: runtime role unexpectedly ALLOWED on the trust boundary: %', stmt;
    EXCEPTION
      WHEN insufficient_privilege THEN NULL;  -- 42501: the expected denial
      WHEN undefined_object OR undefined_table OR undefined_function OR undefined_column OR syntax_error THEN
        RAISE EXCEPTION 'PRIV_FAIL: trust-boundary op % errored with a NON-privilege class % (not a valid denial)', stmt, SQLSTATE;
    END;
  END LOOP;

  FOR r IN SELECT * FROM (VALUES
      ('INSERT INTO "User"("email","passwordHash","mfaEnabled","updatedAt") VALUES (''priv-check@telvyn.invalid'',''x'',true,now())', 'AZ010'),
      ('INSERT INTO "User"("email","passwordHash","mfaSecretEnc","updatedAt") VALUES (''priv-check@telvyn.invalid'',''x'',''a.b.c'',now())', 'AZ010'),
      ('INSERT INTO "MfaRecoveryCode"("userId","codeHash") VALUES (uuidv7(),''h'')', 'AZ011'),
      ('INSERT INTO "Permission"("key","resource","action","description") VALUES (''billing.priv_check.probe'',''billing.priv_check'',''probe'',''x'')', 'AZ001'),
      ('INSERT INTO "RolePermission"("roleId","permissionId") SELECT uuidv7(), p.id FROM "Permission" p WHERE p.key LIKE ''billing.%'' ORDER BY p.key LIMIT 1', 'AZ002')
    ) AS t(stmt, code) LOOP
    BEGIN
      EXECUTE r.stmt;
      RAISE EXCEPTION 'PRIV_FAIL: guard did not refuse: %', r.stmt;
    EXCEPTION WHEN OTHERS THEN
      IF SQLSTATE <> r.code THEN
        RAISE EXCEPTION 'PRIV_FAIL: % expected % but got % (%)', r.stmt, r.code, SQLSTATE, SQLERRM;
      END IF;
    END;
  END LOOP;
  -- The AZ002 probe must have had a protected permission to target.
  IF NOT EXISTS (SELECT 1 FROM "Permission" WHERE key LIKE 'billing.%') THEN
    RAISE EXCEPTION 'PRIV_FAIL: no billing.* permission seeded - AZ002 probe is vacuous';
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- Phase 13-3B (ADR-0024): the general runtime role cannot touch financial
-- permission governance except the four TenantGuard columns of
-- FinancialPermissionAssignment. Every probe must fail with 42501.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  stmt text;
  n int;
  denied text[] := ARRAY[
    'INSERT INTO "FinancialPermissionAssignment"("membershipId","userId","tenantId","permissionId","permissionKey","kind") SELECT m."id", m."userId", m."tenantId", p."id", p."key", ''GOVERNED'' FROM "Membership" m, "Permission" p WHERE p."key" = ''billing.account.provision'' LIMIT 1',
    'UPDATE "FinancialPermissionAssignment" SET "status" = ''REVOKED'' WHERE false',
    'DELETE FROM "FinancialPermissionAssignment" WHERE false',
    'SELECT "kind" FROM "FinancialPermissionAssignment" LIMIT 1',
    'SELECT "requestId" FROM "FinancialPermissionAssignment" LIMIT 1',
    'SELECT 1 FROM "FinancialPermissionRequest" LIMIT 1',
    'INSERT INTO "FinancialPermissionRequest"("requesterUserId") VALUES (uuidv7())',
    'SELECT 1 FROM "FinancialPermissionEvent" LIMIT 1',
    'INSERT INTO "FinancialPermissionEvent"("eventType","actorKind","permissionKey","subjectMembershipId","assignmentId") VALUES (''ASSIGNMENT_GRANTED'',''OWNER'',''billing.account.read'',uuidv7(),uuidv7())',
    'SELECT 1 FROM "FinancialPermissionPolicy" LIMIT 1',
    'UPDATE "FinancialPermissionPolicy" SET "grantPath" = ''GOVERNED'' WHERE false',
    'SELECT * FROM billing.fin_gov_request_create(uuidv7(),uuidv7(),uuidv7(),uuidv7(),uuidv7(),''billing.account.read'',''PRIV_CHECK'',''privilege check probe'',''priv-check-probe-0001'')',
    'SELECT * FROM billing.fin_gov_request_approve(uuidv7(),uuidv7(),uuidv7(),uuidv7(),uuidv7(),''v1:00'')',
    'SELECT * FROM billing.fin_gov_request_reject(uuidv7(),uuidv7(),uuidv7(),uuidv7(),uuidv7(),''PRIV_CHECK'')',
    'SELECT * FROM billing.fin_gov_request_cancel(uuidv7(),uuidv7(),uuidv7(),uuidv7(),uuidv7())',
    'SELECT * FROM billing.fin_gov_assignment_revoke(uuidv7(),uuidv7(),uuidv7(),uuidv7(),uuidv7(),''PRIV_CHECK'')',
    'SELECT billing.fin_gov_expire_due(1)',
    'SELECT billing.fin_gov_revoke_for(ARRAY[uuidv7()], ''MANUAL'')',
    'SELECT billing.fin_gov_actor_check(uuidv7(),uuidv7(),uuidv7(),uuidv7(),''x'',''y'')',
    'SET ROLE telvyn_fin_gov'
  ];
BEGIN
  IF to_regclass('public."FinancialPermissionAssignment"') IS NULL THEN
    RAISE EXCEPTION 'PRIV_FAIL: FinancialPermissionAssignment missing (13-3B migration not applied)';
  END IF;
  FOREACH stmt IN ARRAY denied LOOP
    BEGIN
      EXECUTE stmt;
      RAISE EXCEPTION 'PRIV_FAIL: runtime role unexpectedly ALLOWED on financial governance: %', stmt;
    EXCEPTION
      WHEN insufficient_privilege THEN NULL;  -- 42501: the expected denial
      WHEN undefined_object OR undefined_table OR undefined_function OR undefined_column OR syntax_error THEN
        RAISE EXCEPTION 'PRIV_FAIL: governance op % errored with a NON-privilege class % (not a valid denial)', stmt, SQLSTATE;
    END;
  END LOOP;
  -- The permitted read: exactly the TenantGuard columns.
  SELECT count(*) INTO n FROM (SELECT "id", "membershipId", "permissionKey", "status" FROM "FinancialPermissionAssignment" LIMIT 1) s;
END
$$;

\echo 'PRIV_CHECK_GOVERNANCE_OK: runtime role denied every governance write, definer and SET ROLE path.'

-- ---- Process isolation (TB-RR-1, ADR-0025 I4/I8) ---------------------------
-- The general runtime can neither read nor write the step-up operation digest,
-- nor call into the trust identities. Every probe MUST fail with 42501.
DO $$
DECLARE
  stmt text;
  denied text[] := ARRAY[
    'SELECT "operationDigest" FROM "StepUpGrant" LIMIT 1',
    'SELECT count(*) FROM "StepUpGrant" WHERE "operationDigest" IS NOT NULL',
    'INSERT INTO "StepUpGrant"("userId","sessionId","tenantId","purpose","expiresAt","operationDigest") VALUES (uuidv7(),uuidv7(),uuidv7(),''billing_account.provision'',now(),repeat(''a'',64))',
    'UPDATE "StepUpGrant" SET "operationDigest" = repeat(''b'',64) WHERE false',
    'SET ROLE telvyn_authn',
    'SET ROLE telvyn_finance',
    -- 20261201090200: the TOTP material is unreadable to the general runtime.
    'SELECT "mfaSecretEnc" FROM "User" LIMIT 1',
    'SELECT "mfaLastTotpStep" FROM "User" LIMIT 1',
    'SELECT * FROM "User" LIMIT 1',
    'SELECT count(*) FROM "User" WHERE "mfaSecretEnc" IS NOT NULL',
    'UPDATE "User" SET "email" = "email" WHERE false RETURNING "mfaSecretEnc"',
    -- 20261201090300: no UPDATE of the MFA columns (closes the AZ010 equality oracle).
    'UPDATE "User" SET "mfaLastTotpStep" = 0 WHERE false',
    'UPDATE "User" SET "mfaSecretEnc" = NULL WHERE false',
    'UPDATE "User" SET "mfaEnabled" = false WHERE false'
  ];
BEGIN
  -- pg_attribute, not information_schema.columns: the latter hides columns the
  -- current role holds no privilege on, which is exactly telvyn_app's position.
  IF NOT EXISTS (SELECT 1 FROM pg_attribute
                  WHERE attrelid = 'public."StepUpGrant"'::regclass AND attname = 'operationDigest' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'PRIV_FAIL: StepUpGrant.operationDigest missing (process-isolation migration not applied)';
  END IF;
  FOREACH stmt IN ARRAY denied LOOP
    BEGIN
      EXECUTE stmt;
      RAISE EXCEPTION 'PRIV_FAIL: runtime role unexpectedly ALLOWED on process-isolation surface: %', stmt;
    EXCEPTION
      WHEN insufficient_privilege THEN NULL;  -- 42501: the expected denial
      WHEN undefined_object OR undefined_table OR undefined_function OR undefined_column OR syntax_error THEN
        RAISE EXCEPTION 'PRIV_FAIL: process-isolation op % errored with a NON-privilege class % (not a valid denial)', stmt, SQLSTATE;
    END;
  END LOOP;
END
$$;

\echo 'PRIV_CHECK_PROCESS_ISOLATION_OK: runtime role denied the step-up operation digest and the trust identities.'


-- =============================================================================
-- Phase 13-3C (ADR-0026): prepaid manual funding + out-of-band confirmation.
-- The general runtime holds nothing on funding requests, confirmations or the
-- authentication outbox, and executes none of the funding / digest functions.
-- =============================================================================
DO $$
DECLARE
  stmt text;
  denied text[] := ARRAY[
    'SELECT count(*) FROM "PrepaidFundingRequest"',
    'INSERT INTO "PrepaidFundingRequest"("tenantId") VALUES (uuidv7())',
    'UPDATE "PrepaidFundingRequest" SET "status" = ''APPROVED'' WHERE false',
    'DELETE FROM "PrepaidFundingRequest" WHERE false',
    'SELECT count(*) FROM "StepUpConfirmation"',
    'SELECT "codeMac" FROM "StepUpConfirmation" LIMIT 1',
    'UPDATE "StepUpConfirmation" SET "attempts" = 0 WHERE false',
    'INSERT INTO "StepUpConfirmation"("userId") VALUES (uuidv7())',
    'SELECT "body" FROM "AuthnMessageOutbox" LIMIT 1',
    'UPDATE "AuthnMessageOutbox" SET "sentAt" = now() WHERE false',
    'INSERT INTO "AuthnMessageOutbox"("userId") VALUES (uuidv7())',
    'SELECT "confirmationId" FROM "StepUpGrant" LIMIT 1',
    'SELECT * FROM billing.prepaid_funding_request_create(uuidv7(),uuidv7(),uuidv7(),uuidv7(),uuidv7(),''USD'',1,''REF-0001'',current_date,''aaaaaaaaaaaaaaaa'')',
    'SELECT * FROM billing.prepaid_funding_request_approve(uuidv7(),uuidv7(),uuidv7(),uuidv7(),uuidv7(),''v1:x'')',
    'SELECT * FROM billing.prepaid_funding_request_reject(uuidv7(),uuidv7(),uuidv7(),uuidv7(),uuidv7(),''NOPE'')',
    'SELECT * FROM billing.prepaid_funding_request_cancel(uuidv7(),uuidv7(),uuidv7(),uuidv7(),uuidv7())',
    'SELECT * FROM billing.funding_confirmation_view(uuidv7(),uuidv7(),uuidv7(),NULL)',
    'SELECT billing.funding_actor_eligible(uuidv7(),uuidv7())',
    'SELECT billing.funding_actor_hold(uuidv7(),uuidv7(),''ACTOR'')',
    'SELECT billing.operation_digest(''x'',''{}''::jsonb)',
    'SELECT * FROM billing.billing_account_provision_core(uuidv7(),uuidv7(),uuidv7(),uuidv7(),''USD'',''x'',false,''x'',''x'',''x'')',
    'SELECT * FROM billing.fin_gov_request_cancel_core(uuidv7(),uuidv7(),uuidv7(),uuidv7(),uuidv7())'
  ];
BEGIN
  IF to_regclass('public."PrepaidFundingRequest"') IS NULL OR to_regclass('public."StepUpConfirmation"') IS NULL THEN
    RAISE EXCEPTION 'PRIV_FAIL: 13-3C tables missing (prepaid funding migration not applied)';
  END IF;
  FOREACH stmt IN ARRAY denied LOOP
    BEGIN
      EXECUTE stmt;
      RAISE EXCEPTION 'PRIV_FAIL: runtime role unexpectedly ALLOWED on the 13-3C funding surface: %', stmt;
    EXCEPTION
      WHEN insufficient_privilege THEN NULL;  -- 42501: the expected denial
      WHEN undefined_object OR undefined_table OR undefined_function OR undefined_column OR syntax_error THEN
        RAISE EXCEPTION 'PRIV_FAIL: 13-3C op % errored with a NON-privilege class % (not a valid denial)', stmt, SQLSTATE;
    END;
  END LOOP;
END
$$;

\echo 'PRIV_CHECK_FUNDING_OK: runtime role denied funding requests, confirmations, the authn outbox and every funding / digest function.'

-- =============================================================================
-- Phase 13-3E (ADR-0028 R9): the general runtime role holds nothing on the
-- reconciliation tables and cannot execute any reconciliation writer or helper.
-- Its read definers authorize per call: without an ACTIVE billing.recon.read
-- assignment on a PLATFORM membership they refuse with RD001.
-- =============================================================================
DO $$
DECLARE
  stmt text;
  denied text[] := ARRAY[
    'SELECT count(*) FROM "BankReceivingAccount"',
    'INSERT INTO "BankReceivingAccount"("currency") VALUES (''USD'')',
    'UPDATE "BankReceivingAccount" SET "status" = ''ACTIVE'' WHERE false',
    'SELECT count(*) FROM "BankStatementImport"',
    'INSERT INTO "BankStatementImport"("fileName") VALUES (''x'')',
    'SELECT count(*) FROM "BankTransaction"',
    'UPDATE "BankTransaction" SET "amountMicros" = 1 WHERE false',
    'DELETE FROM "BankTransaction" WHERE false',
    'SELECT count(*) FROM "ReconciliationMatch"',
    'UPDATE "ReconciliationMatch" SET "status" = ''CONFIRMED'' WHERE false',
    'SELECT count(*) FROM "ReconciliationException"',
    'UPDATE "ReconciliationException" SET "status" = ''RESOLVED'' WHERE false',
    'SELECT * FROM billing.bank_recon_account_propose(uuidv7(),uuidv7(),uuidv7(),uuidv7(),''USD'',''x'',''ABCDEFGH'',1)',
    'SELECT * FROM billing.bank_recon_account_decide(uuidv7(),uuidv7(),uuidv7(),uuidv7(),uuidv7(),''APPROVE'',''OK_X'',''v1:x'')',
    'SELECT * FROM billing.bank_recon_import(uuidv7(),uuidv7(),uuidv7(),''x'',''x'',''[]''::jsonb,NULL,NULL)',
    'SELECT * FROM billing.bank_recon_match_propose(uuidv7(),uuidv7(),uuidv7(),uuidv7(),uuidv7(),uuidv7(),''EXACT_MATCH'')',
    'SELECT * FROM billing.bank_recon_match_decide(uuidv7(),uuidv7(),uuidv7(),uuidv7(),uuidv7(),''CONFIRM'',''OK_X'',''v1:x'')',
    'SELECT * FROM billing.bank_recon_reopen_propose(uuidv7(),uuidv7(),uuidv7(),uuidv7(),uuidv7(),''WHY_X'')',
    'SELECT * FROM billing.bank_recon_reopen_decide(uuidv7(),uuidv7(),uuidv7(),uuidv7(),uuidv7(),''APPROVE'',''OK_X'',''v1:x'')',
    'SELECT * FROM billing.bank_recon_exception_open(uuidv7(),uuidv7(),''OTHER'',uuidv7(),NULL,''WHY_X'')',
    'SELECT * FROM billing.bank_recon_exception_propose(uuidv7(),uuidv7(),uuidv7(),uuidv7(),uuidv7(),''NO_ACTION_REQUIRED'')',
    'SELECT * FROM billing.bank_recon_exception_decide(uuidv7(),uuidv7(),uuidv7(),uuidv7(),uuidv7(),''APPROVE'',''OK_X'',''v1:x'')',
    'SELECT billing.bank_recon_actor_hold(uuidv7(),uuidv7(),''billing.recon.read'',''ACTOR'')',
    'SELECT billing.bank_recon_classify(uuidv7(),uuidv7())',
    'SELECT billing.bank_recon_verified_posting(uuidv7())',
    'SELECT billing.bank_recon_audit(''bank_recon.x'',NULL,''X_X'',uuidv7(),uuidv7(),NULL,uuidv7(),NULL,''OPEN'',NULL,NULL)',
    -- 13-3F RECON-OWNER-001: the reconciliation definer owner cannot be assumed.
    'SET ROLE telvyn_recon_fn'
  ];
BEGIN
  IF to_regclass('public."BankTransaction"') IS NULL OR to_regclass('public."ReconciliationMatch"') IS NULL THEN
    RAISE EXCEPTION 'PRIV_FAIL: 13-3E tables missing (bank reconciliation migration not applied)';
  END IF;
  FOREACH stmt IN ARRAY denied LOOP
    BEGIN
      EXECUTE stmt;
      RAISE EXCEPTION 'PRIV_FAIL: runtime role unexpectedly ALLOWED on the 13-3E reconciliation surface: %', stmt;
    EXCEPTION
      WHEN insufficient_privilege THEN NULL;  -- 42501: the expected denial
      WHEN undefined_object OR undefined_table OR undefined_function OR undefined_column OR syntax_error THEN
        RAISE EXCEPTION 'PRIV_FAIL: 13-3E op % errored with a NON-privilege class % (not a valid denial)', stmt, SQLSTATE;
    END;
  END LOOP;
  -- The read definer is callable but refuses an unauthorized actor (RD001).
  BEGIN
    PERFORM * FROM billing.bank_recon_summary_read(uuidv7(), uuidv7());
    RAISE EXCEPTION 'PRIV_FAIL: bank_recon_summary_read answered an unauthorized actor';
  EXCEPTION WHEN SQLSTATE 'RD001' THEN NULL;
  END;
  -- 13-3F: the keyset account search likewise (RD001).
  BEGIN
    PERFORM * FROM billing.bank_recon_accounts_search(uuidv7(), uuidv7(), NULL, NULL, NULL, NULL, 26);
    RAISE EXCEPTION 'PRIV_FAIL: bank_recon_accounts_search answered an unauthorized actor';
  EXCEPTION WHEN SQLSTATE 'RD001' THEN NULL;
  END;
END
$$;

\echo 'PRIV_CHECK_BANK_RECON_OK: runtime role denied the reconciliation tables, writers and helpers; reads refuse unauthorized actors.'

-- =============================================================================
-- Phase 13-3F (EMAIL-VERIFY-001, migration 20261210000500): the general runtime role
-- cannot record an email verification. It holds no UPDATE on "User"."emailVerifiedAt"
-- (42501), cannot insert an already-verified user (EV001), cannot assume the definer
-- owner, and the confirmation definer refuses a malformed or unknown token.
-- =============================================================================
DO $$
DECLARE
  stmt text;
  denied text[] := ARRAY[
    'UPDATE "User" SET "emailVerifiedAt" = now() WHERE false',
    'SELECT billing.user_email_change_tokens()',
    'SET ROLE telvyn_identity_fn'
  ];
BEGIN
  IF to_regprocedure('billing.email_verification_confirm(text)') IS NULL THEN
    RAISE EXCEPTION 'PRIV_FAIL: 13-3F email verification definer missing (migration 20261210000500 not applied)';
  END IF;
  FOREACH stmt IN ARRAY denied LOOP
    BEGIN
      EXECUTE stmt;
      RAISE EXCEPTION 'PRIV_FAIL: runtime role unexpectedly ALLOWED on the email-verification surface: %', stmt;
    EXCEPTION
      WHEN insufficient_privilege THEN NULL;  -- 42501: the expected denial
      WHEN undefined_object OR undefined_table OR undefined_function OR undefined_column OR syntax_error THEN
        RAISE EXCEPTION 'PRIV_FAIL: email-verification op % errored with a NON-privilege class % (not a valid denial)', stmt, SQLSTATE;
    END;
  END LOOP;
  BEGIN
    INSERT INTO "User" ("email", "passwordHash", "emailVerifiedAt", "updatedAt")
    VALUES ('priv-check-' || uuidv7()::text || '@priv-check.invalid', 'x', now(), now());
    RAISE EXCEPTION 'PRIV_FAIL: runtime role inserted an already-verified user';
  EXCEPTION WHEN SQLSTATE 'EV001' THEN NULL;
  END;
  BEGIN
    PERFORM billing.email_verification_confirm('not-a-token');
    RAISE EXCEPTION 'PRIV_FAIL: email_verification_confirm accepted a malformed token';
  EXCEPTION WHEN SQLSTATE 'EV002' THEN NULL;
  END;
  BEGIN
    PERFORM billing.email_verification_confirm(repeat('0', 64));
    RAISE EXCEPTION 'PRIV_FAIL: email_verification_confirm accepted an unknown token';
  EXCEPTION WHEN SQLSTATE 'EV003' THEN NULL;
  END;
END
$$;

\echo 'PRIV_CHECK_EMAIL_VERIFY_OK: runtime role cannot record an email verification; the confirmation definer refuses malformed and unknown tokens.'

-- =============================================================================
-- Step 13 (WS-A, migration 20261216000000): funding reversal / refund NON-POSTING
-- prerequisites are inert for the runtime role. It cannot execute any of the five
-- eligibility / separation-of-duty helpers (42501), cannot assume their owner, and no
-- reversal / refund operation or permission is visible to it.
-- =============================================================================
DO $$
DECLARE
  stmt text;
  denied text[] := ARRAY[
    'SELECT billing.funding_reversal_original_check(uuidv7(), uuidv7(), uuidv7(), ''USD''::"Currency")',
    'SELECT billing.funding_reversal_sod_check(uuidv7(), uuidv7(), uuidv7())',
    'SELECT billing.refund_sod_check(uuidv7(), uuidv7(), ARRAY[]::uuid[])',
    'SELECT billing.refund_settlement_sod_check(uuidv7(), uuidv7(), uuidv7(), uuidv7())',
    'SELECT billing.refund_destination_sod_check(uuidv7(), uuidv7(), uuidv7(), uuidv7())',
    'SET ROLE telvyn_ledger_fn'
  ];
BEGIN
  IF to_regprocedure('billing.funding_reversal_original_check(uuid,uuid,uuid,"Currency")') IS NULL
     OR to_regclass('public."LedgerTransaction_reversalOfId_one_reversal_key"') IS NULL THEN
    RAISE EXCEPTION 'PRIV_FAIL: Step 13 non-posting prerequisites missing (migration 20261216000000 not applied)';
  END IF;
  FOREACH stmt IN ARRAY denied LOOP
    BEGIN
      EXECUTE stmt;
      RAISE EXCEPTION 'PRIV_FAIL: runtime role unexpectedly ALLOWED on a Step 13 non-posting helper: %', stmt;
    EXCEPTION
      WHEN insufficient_privilege THEN NULL;  -- 42501: the expected denial
      WHEN undefined_object OR undefined_table OR undefined_function OR undefined_column OR syntax_error THEN
        RAISE EXCEPTION 'PRIV_FAIL: Step 13 helper op % errored with a NON-privilege class % (not a valid denial)', stmt, SQLSTATE;
    END;
  END LOOP;
  IF EXISTS (SELECT 1 FROM "Permission" WHERE "key" IN ('billing.funding.reverse', 'billing.refund.manual')) THEN
    RAISE EXCEPTION 'PRIV_FAIL: a reversal / refund permission exists before ADR-0029 is accepted';
  END IF;
END
$$;

\echo 'PRIV_CHECK_FUNDING_CORRECTION_OK: runtime role cannot execute the Step 13 reversal / refund eligibility and segregation helpers or assume their owner; no reversal / refund permission exists.'

-- =============================================================================
-- Step 14 slice 3 (migration 20261216000100; ADR-0033 Q13/Q14): the customer tariff
-- foundation is inert for the runtime role. Every read and write on the five tariff
-- tables is refused with 42501, and no tariff permission exists.
-- =============================================================================
DO $$
DECLARE
  stmt text;
  denied text[] := ARRAY[
    'SELECT count(*) FROM "RatingPolicy"',
    'INSERT INTO "RatingPolicy"("versionNo","authorUserId") VALUES (1, uuidv7())',
    'UPDATE "RatingPolicy" SET "status" = ''PUBLISHED'' WHERE false',
    'DELETE FROM "RatingPolicy" WHERE false',
    'SELECT count(*) FROM "Tariff"',
    'INSERT INTO "Tariff"("name","currency","authorUserId") VALUES (''x'', ''USD'', uuidv7())',
    'UPDATE "Tariff" SET "name" = ''x'' WHERE false',
    'DELETE FROM "Tariff" WHERE false',
    'SELECT count(*) FROM "TariffVersion"',
    'INSERT INTO "TariffVersion"("tariffId","currency","versionNo","effectiveFrom","authorUserId") VALUES (uuidv7(), ''USD'', 1, now(), uuidv7())',
    'UPDATE "TariffVersion" SET "status" = ''PUBLISHED'' WHERE false',
    'DELETE FROM "TariffVersion" WHERE false',
    'SELECT count(*) FROM "TariffRate"',
    'INSERT INTO "TariffRate"("versionId","currency","direction","matchPrefix","ratePerMinuteMicros") VALUES (uuidv7(), ''USD'', ''OUTBOUND'', ''1'', 1)',
    'UPDATE "TariffRate" SET "ratePerMinuteMicros" = 0 WHERE false',
    'DELETE FROM "TariffRate" WHERE false',
    'SELECT count(*) FROM "TariffAssignment"',
    'INSERT INTO "TariffAssignment"("tenantId","billingAccountId","tariffId","effectiveFrom","createdByUserId") VALUES (uuidv7(), uuidv7(), uuidv7(), now(), uuidv7())',
    'UPDATE "TariffAssignment" SET "effectiveTo" = now() WHERE false',
    'DELETE FROM "TariffAssignment" WHERE false',
    'TRUNCATE "RatingPolicy", "Tariff", "TariffVersion", "TariffRate", "TariffAssignment"'
  ];
BEGIN
  IF to_regclass('public."Tariff"') IS NULL OR to_regclass('public."TariffAssignment"') IS NULL
     OR to_regclass('public."RatingPolicy"') IS NULL THEN
    RAISE EXCEPTION 'PRIV_FAIL: Step 14 tariff tables missing (migration 20261216000100 not applied)';
  END IF;
  FOREACH stmt IN ARRAY denied LOOP
    BEGIN
      EXECUTE stmt;
      RAISE EXCEPTION 'PRIV_FAIL: runtime role unexpectedly ALLOWED on the tariff foundation: %', stmt;
    EXCEPTION
      WHEN insufficient_privilege THEN NULL;  -- 42501: the expected denial
      WHEN undefined_object OR undefined_table OR undefined_function OR undefined_column OR syntax_error THEN
        RAISE EXCEPTION 'PRIV_FAIL: tariff op % errored with a NON-privilege class % (not a valid denial)', stmt, SQLSTATE;
    END;
  END LOOP;
  IF EXISTS (SELECT 1 FROM "Permission" WHERE "key" LIKE 'tariff.%') THEN
    RAISE EXCEPTION 'PRIV_FAIL: a tariff permission exists (no tariff surface is authorized)';
  END IF;
END
$$;

\echo 'PRIV_CHECK_TARIFF_FOUNDATION_OK: runtime role denied every read, write and TRUNCATE on the five tariff tables; no tariff permission exists.'

-- =============================================================================
-- Step 14 slice 4 (migration 20261216000200; ADR-0033 Q2/Q14; owner "Authorize,
-- default-off"): the runtime role reads tariff data ONLY through the read-only
-- definer billing.rating_admission_resolve. Positive: it may execute it, and for a
-- tenant with no billing account it resolves nothing (one row, every link NULL).
-- Negative: every tariff table is still 42501 (block above), and the runtime role
-- cannot assume the definer owner.
-- =============================================================================
DO $$
DECLARE
  r record;
  n integer;
BEGIN
  IF to_regprocedure('billing.rating_admission_resolve(uuid,text,"TariffDirection")') IS NULL THEN
    RAISE EXCEPTION 'PRIV_FAIL: billing.rating_admission_resolve missing (migration 20261216000200 not applied)';
  END IF;
  IF NOT has_function_privilege(current_user, 'billing.rating_admission_resolve(uuid,text,"TariffDirection")', 'EXECUTE') THEN
    RAISE EXCEPTION 'PRIV_FAIL: runtime role cannot execute billing.rating_admission_resolve';
  END IF;
  SELECT count(*) INTO n FROM billing.rating_admission_resolve(uuidv7(), '14155550123', 'OUTBOUND');
  SELECT * INTO r FROM billing.rating_admission_resolve(uuidv7(), '14155550123', 'OUTBOUND');
  IF n <> 1 OR r.resolved_at IS NULL OR r.default_account_count <> 0 OR r.billing_account_id IS NOT NULL
     OR r.tariff_id IS NOT NULL OR r.tariff_version_id IS NOT NULL OR r.rate_per_minute_micros IS NOT NULL THEN
    RAISE EXCEPTION 'PRIV_FAIL: rating_admission_resolve resolved something for an unknown tenant';
  END IF;
  BEGIN
    PERFORM * FROM billing.rating_admission_resolve(uuidv7(), '+1415', 'OUTBOUND');
    RAISE EXCEPTION 'PRIV_FAIL: rating_admission_resolve accepted a non-digit destination';
  EXCEPTION WHEN SQLSTATE 'RA002' THEN NULL;
  END;
  BEGIN
    SET LOCAL ROLE telvyn_ledger_fn;
    RAISE EXCEPTION 'PRIV_FAIL: runtime role could assume telvyn_ledger_fn';
  EXCEPTION WHEN insufficient_privilege THEN NULL;  -- 42501: the expected denial
  END;
END
$$;

\echo 'PRIV_CHECK_RATING_ADMISSION_OK: runtime role executes only the read-only tariff resolver (nothing resolved for an unknown tenant; input validated), still denied every tariff table, and cannot assume the definer owner.'

\echo 'PRIV_CHECK_OK: restricted runtime-role privilege verification passed.'
