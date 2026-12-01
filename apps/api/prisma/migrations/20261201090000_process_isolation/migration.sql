-- =============================================================================
-- TB-RR-1 process isolation (ADR-0025 I4 / I8).
--
-- 1. Operation-bound step-up: StepUpGrant gains "operationDigest" — the
--    SHA-256 (lower-case hex) of the canonical {purpose, details} of the ONE
--    protected request the grant was issued for. It is written by the
--    authentication service at issuance (telvyn_authn INSERT), read by the
--    financial service at consumption (telvyn_finance SELECT; the consume UPDATE
--    matches it), and the general runtime (telvyn_app) holds no privilege on it
--    (it holds none on StepUpGrant since ADR-0023 TB-R5). Legacy grants without
--    a digest (NULL) can never be consumed: the consumer requires equality.
-- 2. The digest is part of the immutable grant binding (step_up_grant_guard
--    SG001).
-- 3. Least-privilege User reads: the table-level SELECT on "User" held by
--    telvyn_authn and telvyn_finance (20261130190000) is replaced by column
--    grants. Neither identity can read "passwordHash"; only telvyn_authn reads
--    "mfaSecretEnc". telvyn_finance gains the Membership columns it needs to
--    re-derive the actor (FinanceActorResolver) — read only.
-- 4. Fail-closed assertion block: the migration aborts unless the resulting
--    privilege matrix is exactly as intended.
--
-- Runs as telvyn_migrator (owner of public tables and of schema "billing").
-- No row is modified. No migration window is required.
-- =============================================================================

-- ----------------------------- preconditions ---------------------------------
DO $$
BEGIN
  IF current_setting('server_version_num')::int < 180000 THEN
    RAISE EXCEPTION 'process isolation requires PostgreSQL 18+';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'telvyn_authn')
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'telvyn_finance')
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'telvyn_app') THEN
    RAISE EXCEPTION 'runtime identities missing - run scripts/db/trust-roles-bootstrap.sql first';
  END IF;
  IF to_regprocedure('billing.step_up_grant_guard()') IS NULL THEN
    RAISE EXCEPTION 'billing.step_up_grant_guard() missing - migration order is broken';
  END IF;
END
$$;

-- ------------------------- A. Prisma-managed DDL -----------------------------
-- AlterTable
ALTER TABLE "StepUpGrant" ADD COLUMN     "operationDigest" TEXT;

-- ------------------------- B. digest format + guard --------------------------
ALTER TABLE "StepUpGrant" ADD CONSTRAINT "StepUpGrant_operationDigest_format_chk"
  CHECK ("operationDigest" IS NULL OR "operationDigest" ~ '^[0-9a-f]{64}$');

-- Same semantics as 20261127090000 (SG001-SG003, DB-clock stamping), plus the
-- operation digest in the immutable binding. SECURITY INVOKER, hardened path.
CREATE OR REPLACE FUNCTION "billing"."step_up_grant_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."consumedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'a step-up grant cannot be issued already consumed' USING ERRCODE = 'SG003';
    END IF;
    NEW."createdAt" := now();
    RETURN NEW;
  END IF;

  -- UPDATE
  IF NEW."id" <> OLD."id"
     OR NEW."userId" <> OLD."userId"
     OR NEW."sessionId" <> OLD."sessionId"
     OR NEW."tenantId" <> OLD."tenantId"
     OR NEW."purpose" <> OLD."purpose"
     OR NEW."expiresAt" <> OLD."expiresAt"
     OR NEW."createdAt" <> OLD."createdAt"
     OR NEW."operationDigest" IS DISTINCT FROM OLD."operationDigest" THEN
    RAISE EXCEPTION 'step-up grant binding is immutable' USING ERRCODE = 'SG001';
  END IF;
  IF OLD."consumedAt" IS NOT NULL OR NEW."consumedAt" IS NULL THEN
    RAISE EXCEPTION 'a step-up grant is single-use' USING ERRCODE = 'SG002';
  END IF;
  NEW."consumedAt" := now();
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION "billing"."step_up_grant_guard"() FROM PUBLIC;

-- ------------------------- C. StepUpGrant privileges -------------------------
-- telvyn_authn: table-level SELECT + INSERT (TB-R5) already cover the new column;
-- telvyn_finance: table-level SELECT covers it, UPDATE stays "consumedAt" only.
-- telvyn_app: nothing (re-asserted; a stale column grant cannot survive).
REVOKE ALL ON "StepUpGrant" FROM telvyn_app;

-- ------------------------- D. least-privilege User reads ---------------------
-- Revoking the table-level privilege also drops any column-level SELECT, so the
-- column grants come after it.
REVOKE SELECT ON "User" FROM telvyn_authn, telvyn_finance;
-- authn: MFA state + the eligibility columns of step-up issuance (+ email for
-- the otpauth label). UPDATE("mfaEnabled","mfaSecretEnc","mfaLastTotpStep",
-- "updatedAt") is unchanged.
GRANT SELECT ("id", "email", "status", "deletedAt", "mfaEnabled", "mfaSecretEnc", "mfaLastTotpStep") ON "User" TO telvyn_authn;
-- finance: actor re-derivation + step-up consumption eligibility only.
GRANT SELECT ("id", "status", "deletedAt", "mfaEnabled") ON "User" TO telvyn_finance;
-- finance: membership of the asserted actor (FinanceActorResolver), read only.
GRANT SELECT ("id", "userId", "tenantId", "status", "deletedAt") ON "Membership" TO telvyn_finance;

-- ------------------------- E. fail-closed assertions -------------------------
DO $$
DECLARE
  v int;
  v_txt text;
BEGIN
  -- Column + format constraint.
  SELECT count(*) INTO v FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'StepUpGrant' AND column_name = 'operationDigest'
     AND data_type = 'text' AND is_nullable = 'YES';
  IF v <> 1 THEN RAISE EXCEPTION 'ASSERT: StepUpGrant.operationDigest missing or wrong type'; END IF;
  SELECT count(*) INTO v FROM pg_constraint
   WHERE conname = 'StepUpGrant_operationDigest_format_chk' AND conrelid = 'public."StepUpGrant"'::regclass AND contype = 'c';
  IF v <> 1 THEN RAISE EXCEPTION 'ASSERT: StepUpGrant_operationDigest_format_chk missing'; END IF;

  -- Guard: SECURITY INVOKER, hardened search_path, digest immutable.
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = 'billing.step_up_grant_guard()'::regprocedure
     AND NOT prosecdef AND 'search_path=pg_catalog, pg_temp' = ANY(proconfig);
  IF v_txt IS NULL OR position('NEW."operationDigest" IS DISTINCT FROM OLD."operationDigest"' IN v_txt) = 0 THEN
    RAISE EXCEPTION 'ASSERT: step_up_grant_guard does not make operationDigest immutable';
  END IF;

  -- operationDigest: insertable only by authn, readable by finance (and authn), nothing for app.
  IF has_column_privilege('telvyn_app', 'public."StepUpGrant"', 'operationDigest', 'SELECT')
     OR has_column_privilege('telvyn_app', 'public."StepUpGrant"', 'operationDigest', 'INSERT')
     OR has_column_privilege('telvyn_app', 'public."StepUpGrant"', 'operationDigest', 'UPDATE')
     OR has_any_column_privilege('telvyn_app', 'public."StepUpGrant"', 'SELECT') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_app must hold no privilege on StepUpGrant / operationDigest';
  END IF;
  IF NOT has_column_privilege('telvyn_authn', 'public."StepUpGrant"', 'operationDigest', 'INSERT') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_authn must be able to INSERT operationDigest';
  END IF;
  IF has_column_privilege('telvyn_authn', 'public."StepUpGrant"', 'operationDigest', 'UPDATE') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_authn must not UPDATE operationDigest';
  END IF;
  IF NOT has_column_privilege('telvyn_finance', 'public."StepUpGrant"', 'operationDigest', 'SELECT')
     OR has_column_privilege('telvyn_finance', 'public."StepUpGrant"', 'operationDigest', 'INSERT')
     OR has_column_privilege('telvyn_finance', 'public."StepUpGrant"', 'operationDigest', 'UPDATE') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_finance must only read operationDigest';
  END IF;

  -- User: no table-level SELECT for the trust identities; credential columns closed.
  IF has_table_privilege('telvyn_authn', 'public."User"', 'SELECT')
     OR has_table_privilege('telvyn_finance', 'public."User"', 'SELECT') THEN
    RAISE EXCEPTION 'ASSERT: table-level SELECT on User must be revoked from telvyn_authn and telvyn_finance';
  END IF;
  IF has_column_privilege('telvyn_authn', 'public."User"', 'passwordHash', 'SELECT')
     OR has_column_privilege('telvyn_finance', 'public."User"', 'passwordHash', 'SELECT')
     OR has_column_privilege('telvyn_finance', 'public."User"', 'mfaSecretEnc', 'SELECT')
     OR has_column_privilege('telvyn_finance', 'public."User"', 'mfaLastTotpStep', 'SELECT')
     OR has_column_privilege('telvyn_finance', 'public."User"', 'email', 'SELECT') THEN
    RAISE EXCEPTION 'ASSERT: a trust identity can read a User column it must not read';
  END IF;
  SELECT string_agg(column_name, ',' ORDER BY column_name) INTO v_txt FROM information_schema.column_privileges
   WHERE table_schema = 'public' AND table_name = 'User' AND grantee = 'telvyn_authn' AND privilege_type = 'SELECT';
  IF v_txt IS DISTINCT FROM 'deletedAt,email,id,mfaEnabled,mfaLastTotpStep,mfaSecretEnc,status' THEN
    RAISE EXCEPTION 'ASSERT: telvyn_authn User SELECT columns are %', coalesce(v_txt, '<none>');
  END IF;
  SELECT string_agg(column_name, ',' ORDER BY column_name) INTO v_txt FROM information_schema.column_privileges
   WHERE table_schema = 'public' AND table_name = 'User' AND grantee = 'telvyn_finance' AND privilege_type = 'SELECT';
  IF v_txt IS DISTINCT FROM 'deletedAt,id,mfaEnabled,status' THEN
    RAISE EXCEPTION 'ASSERT: telvyn_finance User SELECT columns are %', coalesce(v_txt, '<none>');
  END IF;

  -- Membership: finance reads exactly the actor columns and writes nothing.
  IF has_table_privilege('telvyn_finance', 'public."Membership"', 'SELECT')
     OR has_any_column_privilege('telvyn_finance', 'public."Membership"', 'INSERT')
     OR has_any_column_privilege('telvyn_finance', 'public."Membership"', 'UPDATE') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_finance Membership privileges too wide';
  END IF;
  SELECT string_agg(column_name, ',' ORDER BY column_name) INTO v_txt FROM information_schema.column_privileges
   WHERE table_schema = 'public' AND table_name = 'Membership' AND grantee = 'telvyn_finance' AND privilege_type = 'SELECT';
  IF v_txt IS DISTINCT FROM 'deletedAt,id,status,tenantId,userId' THEN
    RAISE EXCEPTION 'ASSERT: telvyn_finance Membership SELECT columns are %', coalesce(v_txt, '<none>');
  END IF;
END
$$;
