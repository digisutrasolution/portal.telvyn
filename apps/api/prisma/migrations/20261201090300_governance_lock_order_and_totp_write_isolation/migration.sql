-- =============================================================================
-- TB-RR-1 independent security review fixes (ADR-0025 I8 / I13).
--
-- 1. Lock order (deadlock, availability). 20261201090100 made fin_gov_actor_check
--    take the ACTOR's locks user -> membership -> tenant before the governance
--    function takes the SUBJECT's locks. Two governors approving each other's
--    requests at the same moment (A for B, B for A) could then wait on each other
--    (T1: userA, membA, P -> userB; T2: userB, membB -> P) and PostgreSQL aborted
--    one with 40P01 (answered 503). Every governance actor is a member of the ONE
--    platform tenant, so the actor check now takes the platform tenant's lock
--    FIRST: concurrent governance actions queue on it before holding anything
--    else, and no cycle can form. The revocation triggers take a single key each
--    and are unaffected. Governance actions on the platform tenant are therefore
--    serialized (low-volume, human-driven operations).
--    The fail-closed block now also pins SECURITY INVOKER and the fixed
--    search_path (CREATE OR REPLACE resets unstated attributes).
--
-- 2. TOTP write-oracle. telvyn_app held table-level UPDATE on "User"; the AZ010
--    guard refuses any change of the MFA columns, but
--      UPDATE "User" SET "mfaLastTotpStep" = <guess> WHERE "id" = ...
--    succeeded when the guess EQUALLED the stored value and raised AZ010
--    otherwise - an equality oracle on the last TOTP step (SET needs no SELECT).
--    UPDATE is now granted per column and excludes "mfaEnabled", "mfaSecretEnc",
--    "mfaLastTotpStep" and the primary key; such a statement is refused with
--    42501 before any row is examined. INSERT / DELETE are unchanged (AZ010 still
--    guards INSERT of MFA state).
--
-- Runs as telvyn_migrator inside the migration window (ledger-migration-pre.sql).
-- No row is modified.
-- =============================================================================

DO $$
BEGIN
  IF current_setting('server_version_num')::int < 180000 THEN
    RAISE EXCEPTION 'process isolation requires PostgreSQL 18+';
  END IF;
  IF NOT pg_has_role(current_user, 'telvyn_fin_gov', 'SET') THEN
    RAISE EXCEPTION 'migration window not open - run scripts/db/ledger-migration-pre.sql first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'telvyn_app') THEN
    RAISE EXCEPTION 'runtime identity telvyn_app missing - run scripts/db/trust-roles-bootstrap.sql first';
  END IF;
END
$$;

-- ---------------------------------------------------------------- 1. lock order
GRANT CREATE ON SCHEMA "billing" TO telvyn_fin_gov;
SET LOCAL ROLE telvyn_fin_gov;

CREATE OR REPLACE FUNCTION "billing"."fin_gov_actor_check"(
    p_user_id uuid, p_tenant_id uuid, p_session_id uuid, p_grant_id uuid, p_purpose text, p_required_key text)
  RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_membership uuid;
  v_lock_membership uuid;
BEGIN
  -- Serialize with revocation of THIS actor. The actor's (platform) tenant key is
  -- taken FIRST: every governance actor shares it, so concurrent governance
  -- actions queue here before holding any user / membership key (no lock cycle
  -- with the subject keys the caller takes afterwards).
  PERFORM pg_advisory_xact_lock(hashtextextended('telvyn.fin_gov.tenant:' || p_tenant_id::text, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('telvyn.fin_gov.user:' || p_user_id::text, 0));
  SELECT m."id" INTO v_lock_membership
    FROM public."Membership" m
   WHERE m."userId" = p_user_id AND m."tenantId" = p_tenant_id;
  IF v_lock_membership IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('telvyn.fin_gov.membership:' || v_lock_membership::text, 0));
  END IF;

  -- Re-read after the locks (VOLATILE: fresh snapshot per statement under READ COMMITTED).
  SELECT m."id" INTO v_membership
    FROM public."Membership" m
    JOIN public."User" u ON u."id" = m."userId"
    JOIN public."Tenant" t ON t."id" = m."tenantId"
   WHERE m."userId" = p_user_id AND m."tenantId" = p_tenant_id
     AND m."status" = 'ACTIVE' AND m."deletedAt" IS NULL
     AND u."status" = 'ACTIVE' AND u."deletedAt" IS NULL AND u."mfaEnabled"
     AND t."type" = 'PLATFORM' AND t."status" = 'ACTIVE' AND t."deletedAt" IS NULL;
  IF v_membership IS NULL THEN
    RAISE EXCEPTION 'financial permission governance requires an active MFA-enabled platform member' USING ERRCODE = 'FG001';
  END IF;
  -- The actor's own authority row stays ACTIVE until this transaction ends.
  PERFORM 1 FROM public."FinancialPermissionAssignment" a
   WHERE a."membershipId" = v_membership AND a."permissionKey" = p_required_key AND a."status" = 'ACTIVE'
     FOR SHARE OF a;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'permission % required', p_required_key USING ERRCODE = 'FG002';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public."StepUpGrant" g
      JOIN public."Session" s ON s."id" = g."sessionId"
     WHERE g."id" = p_grant_id AND g."userId" = p_user_id AND g."tenantId" = p_tenant_id
       AND g."sessionId" = p_session_id AND g."purpose" = p_purpose
       AND g."consumedAt" = transaction_timestamp()
       AND g."expiresAt" > transaction_timestamp()
       AND g."expiresAt" > clock_timestamp()
       AND g."createdAt" <= transaction_timestamp()
       AND s."userId" = p_user_id AND s."revokedAt" IS NULL AND s."expiresAt" > clock_timestamp()) THEN
    RAISE EXCEPTION 'a fresh % step-up consumed in this transaction is required', p_purpose USING ERRCODE = 'FG003';
  END IF;
  RETURN v_membership;
END
$fn$;

RESET ROLE;
REVOKE CREATE ON SCHEMA "billing" FROM telvyn_fin_gov;

DO $$
DECLARE
  v_oid oid := 'billing.fin_gov_actor_check(uuid,uuid,uuid,uuid,text,text)'::regprocedure;
  v_src text;
BEGIN
  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = v_oid;
  IF (SELECT pg_get_userbyid(proowner) FROM pg_proc WHERE oid = v_oid) <> 'telvyn_fin_gov'
     OR (SELECT provolatile FROM pg_proc WHERE oid = v_oid) <> 'v'
     OR (SELECT prosecdef FROM pg_proc WHERE oid = v_oid)
     OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_oid AND 'search_path=pg_catalog, pg_temp' = ANY (proconfig))
     OR v_src NOT LIKE '%FOR SHARE OF a%'
     OR v_src NOT LIKE '%telvyn.fin_gov.user:%' OR v_src NOT LIKE '%telvyn.fin_gov.membership:%'
     OR v_src NOT LIKE '%telvyn.fin_gov.tenant:%'
     OR position('telvyn.fin_gov.tenant:' IN v_src) > position('telvyn.fin_gov.user:' IN v_src) THEN
    RAISE EXCEPTION 'fin_gov_actor_check serialization / lock order not in place';
  END IF;
  IF has_function_privilege('public', v_oid, 'EXECUTE') OR has_function_privilege('telvyn_app', v_oid, 'EXECUTE')
     OR has_function_privilege('telvyn_finance', v_oid, 'EXECUTE') OR has_function_privilege('telvyn_authn', v_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'fin_gov_actor_check must not be directly executable by a runtime identity';
  END IF;
END
$$;

-- ---------------------------------------------------------- 2. TOTP write oracle
-- Revoking the table-level UPDATE also drops column-level UPDATE; the column grant follows.
REVOKE UPDATE ON "User" FROM telvyn_app;
GRANT UPDATE ("tenantId", "email", "passwordHash", "fullName", "status", "emailVerifiedAt",
              "failedLogins", "lockedUntil", "createdAt", "updatedAt", "deletedAt") ON "User" TO telvyn_app;

DO $$
DECLARE
  r record;
  v_allowed text[] := ARRAY['tenantId','email','passwordHash','fullName','status','emailVerifiedAt',
                            'failedLogins','lockedUntil','createdAt','updatedAt','deletedAt'];
BEGIN
  IF has_table_privilege('telvyn_app', 'public."User"', 'UPDATE') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_app still holds table-level UPDATE on User';
  END IF;
  FOR r IN SELECT a.attname FROM pg_attribute a
            WHERE a.attrelid = 'public."User"'::regclass AND a.attnum > 0 AND NOT a.attisdropped LOOP
    IF has_column_privilege('telvyn_app', 'public."User"', r.attname, 'UPDATE') IS DISTINCT FROM (r.attname = ANY (v_allowed)) THEN
      RAISE EXCEPTION 'ASSERT: telvyn_app UPDATE on User.% is wrong', r.attname;
    END IF;
  END LOOP;
END
$$;
