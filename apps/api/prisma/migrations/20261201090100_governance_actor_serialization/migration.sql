-- TB-RR-1 governance integrity follow-up (ADR-0024 security review residual
-- "checker-versus-revoke ordering race"; ADR-0025).
--
-- Before: billing.fin_gov_actor_check was STABLE and took no lock, so it read the
-- actor's membership and governance assignment in the CALLER's snapshot. A checker
-- whose own billing.governance.* assignment was revoked, or whose membership / user /
-- tenant was deactivated, by a transaction that committed while the governance
-- transaction was in flight could still complete the governance action.
--
-- After: the actor check serializes with every revocation path of THIS actor:
--   * the same transaction-scoped advisory locks the membership / user / tenant
--     revocation triggers take (20261130210300 M2), acquired in the same order
--     (user -> membership -> tenant) as the subject locks in fin_gov_request_approve;
--   * the actor's governance assignment row is locked FOR SHARE, so a concurrent
--     fin_gov_assignment_revoke (which UPDATEs that row) waits for this transaction,
--     and if the revocation already holds the row this check waits and then re-reads
--     the committed row (READ COMMITTED re-evaluation) and refuses (FG002);
--   * the function is VOLATILE, so each statement after the locks reads a fresh
--     snapshot and observes a deactivation that committed while it waited.
-- Outcome: governance action and revocation of the actor are totally ordered; an
-- action never commits after a revocation of its actor that it could have observed.
-- No row is modified. Runs inside the migration window.

DO $$
BEGIN
  IF current_setting('server_version_num')::int < 180000 THEN
    RAISE EXCEPTION 'financial permission governance requires PostgreSQL 18+';
  END IF;
  IF NOT pg_has_role(current_user, 'telvyn_fin_gov', 'SET') THEN
    RAISE EXCEPTION 'migration window not open - run scripts/db/ledger-migration-pre.sql first';
  END IF;
  IF NOT has_table_privilege('telvyn_fin_gov', 'public."FinancialPermissionAssignment"', 'UPDATE') THEN
    RAISE EXCEPTION 'telvyn_fin_gov needs UPDATE on FinancialPermissionAssignment for FOR SHARE';
  END IF;
END
$$;

GRANT CREATE ON SCHEMA "billing" TO telvyn_fin_gov;
SET LOCAL ROLE telvyn_fin_gov;

CREATE OR REPLACE FUNCTION "billing"."fin_gov_actor_check"(
    p_user_id uuid, p_tenant_id uuid, p_session_id uuid, p_grant_id uuid, p_purpose text, p_required_key text)
  RETURNS uuid LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_membership uuid;
  v_lock_membership uuid;
BEGIN
  -- Serialize with revocation of THIS actor (same keys and order as the revoke triggers / approve).
  PERFORM pg_advisory_xact_lock(hashtextextended('telvyn.fin_gov.user:' || p_user_id::text, 0));
  SELECT m."id" INTO v_lock_membership
    FROM public."Membership" m
   WHERE m."userId" = p_user_id AND m."tenantId" = p_tenant_id;
  IF v_lock_membership IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('telvyn.fin_gov.membership:' || v_lock_membership::text, 0));
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('telvyn.fin_gov.tenant:' || p_tenant_id::text, 0));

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

-- Fail closed: the replacement kept its owner, volatility, locks and ACL (not callable by PUBLIC).
DO $$
DECLARE
  v_oid oid := 'billing.fin_gov_actor_check(uuid,uuid,uuid,uuid,text,text)'::regprocedure;
  v_src text;
BEGIN
  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = v_oid;
  IF (SELECT pg_get_userbyid(proowner) FROM pg_proc WHERE oid = v_oid) <> 'telvyn_fin_gov'
     OR (SELECT provolatile FROM pg_proc WHERE oid = v_oid) <> 'v'
     OR v_src NOT LIKE '%FOR SHARE OF a%'
     OR v_src NOT LIKE '%telvyn.fin_gov.user:%' OR v_src NOT LIKE '%telvyn.fin_gov.membership:%'
     OR v_src NOT LIKE '%telvyn.fin_gov.tenant:%' THEN
    RAISE EXCEPTION 'fin_gov_actor_check serialization not in place';
  END IF;
  IF has_function_privilege('public', v_oid, 'EXECUTE') OR has_function_privilege('telvyn_app', v_oid, 'EXECUTE')
     OR has_function_privilege('telvyn_finance', v_oid, 'EXECUTE') OR has_function_privilege('telvyn_authn', v_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'fin_gov_actor_check must not be directly executable by a runtime identity';
  END IF;
END
$$;
