-- Phase 13-3B — security-review remediation (ADR-0024 §Security review).
--
-- Independent review of the 13-3B change (before commit) found, all inert while no
-- real assignment exists (G9), fixed here additively:
--   M1  step-up / session expiry compared with transaction START time, so a
--       long-open telvyn_finance transaction could use grants or sessions that
--       expired later -> compare with clock_timestamp() and refuse grants created
--       after the consuming transaction began (SG004, FG003);
--   M2  approval vs concurrent subject deactivation could leave an ACTIVE
--       assignment that revives on re-activation -> advisory locks shared by
--       approve and the deactivation triggers;
--   M3  telvyn_app could change Tenant.type (e.g. CUSTOMER -> PLATFORM) and no
--       evaluator re-checked the policy's tenant types -> Tenant.type is
--       owner-only (AZ012), the helper joins the policy, and a tenant leaving
--       ACTIVE revokes its assignments (TENANT_INACTIVE);
--   L1  one revoke grant could revoke many assignments -> unique per grant;
--   L3  the FIXTURE interlock read a session setting -> database setting;
--   INFO the PG18 deferred-trigger semantics FG090 relies on are now asserted.
-- No row is modified. Runs inside the migration window.

-- ============================ A. preconditions ================================
DO $$
BEGIN
  IF current_setting('server_version_num')::int < 180000 THEN
    RAISE EXCEPTION 'financial permission governance requires PostgreSQL 18+ (deferred triggers run as the queuing role)';
  END IF;
  IF NOT pg_has_role(current_user, 'telvyn_fin_gov', 'SET') OR NOT pg_has_role(current_user, 'telvyn_ledger_fn', 'SET') THEN
    RAISE EXCEPTION 'migration window not open - run scripts/db/ledger-migration-pre.sql first';
  END IF;
END
$$;

-- ============================ B. M1 step-up expiry on the wall clock ==========
CREATE OR REPLACE FUNCTION "billing"."step_up_grant_expiry_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF OLD."consumedAt" IS NULL AND NEW."consumedAt" IS NOT NULL
     AND (OLD."expiresAt" <= clock_timestamp()
          OR OLD."expiresAt" <= transaction_timestamp()
          OR transaction_timestamp() < OLD."createdAt") THEN
    RAISE EXCEPTION 'an expired step-up grant (or one issued after this transaction began) cannot be consumed'
      USING ERRCODE = 'SG004';
  END IF;
  RETURN NEW;
END
$fn$;

-- ============================ C. M3 Tenant.type is owner-only =================
CREATE FUNCTION "billing"."tenant_type_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF NEW."type" IS DISTINCT FROM OLD."type"
     AND pg_catalog.pg_get_userbyid((SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID)) <> current_user THEN
    RAISE EXCEPTION 'tenant type is changed only by the schema owner' USING ERRCODE = 'AZ012';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION "billing"."tenant_type_guard"() FROM PUBLIC;
CREATE TRIGGER "tenant_type_guard"
  BEFORE UPDATE OF "type" ON "Tenant"
  FOR EACH ROW EXECUTE FUNCTION "billing"."tenant_type_guard"();

ALTER TABLE "FinancialPermissionAssignment" DROP CONSTRAINT "FinancialPermissionAssignment_revocation_kind";
ALTER TABLE "FinancialPermissionAssignment" ADD CONSTRAINT "FinancialPermissionAssignment_revocation_kind"
  CHECK ("revocationKind" IS NULL OR "revocationKind" IN ('MANUAL', 'MEMBERSHIP_INACTIVE', 'USER_INACTIVE', 'MFA_DISABLED', 'TENANT_INACTIVE'));

-- ============================ D. L1 one revoke per grant ======================
CREATE UNIQUE INDEX "FinancialPermissionEvent_revoke_grant_once"
  ON "FinancialPermissionEvent" ("stepUpGrantId")
  WHERE "eventType" = 'ASSIGNMENT_REVOKED' AND "actorKind" = 'USER';

-- ============================ E. L3 FIXTURE interlock (owner-owned guard) =====
CREATE OR REPLACE FUNCTION "billing"."fin_gov_assignment_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_owner boolean := pg_catalog.pg_get_userbyid((SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID)) = current_user;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'FinancialPermissionAssignment rows are never deleted' USING ERRCODE = 'FG091';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."kind" = 'GOVERNED' AND current_user <> 'telvyn_fin_gov' THEN
      RAISE EXCEPTION 'a governed assignment is created only by the approval function' USING ERRCODE = 'FG092';
    END IF;
    IF NEW."kind" IN ('BOOTSTRAP', 'FIXTURE') AND NOT v_owner THEN
      RAISE EXCEPTION '% assignments are created only by the schema owner', NEW."kind" USING ERRCODE = 'FG092';
    END IF;
    -- L3: the E2E marker is read from the admin-set DATABASE setting
    -- (ALTER DATABASE ... SET telvyn.e2e_instance), never from the session.
    IF NEW."kind" = 'FIXTURE' AND NOT EXISTS (
         SELECT 1 FROM pg_catalog.pg_db_role_setting s
           JOIN pg_catalog.pg_database d ON d.oid = s.setdatabase
          CROSS JOIN LATERAL unnest(s.setconfig) c
          WHERE d.datname = current_database() AND s.setrole = 0 AND c LIKE 'telvyn.e2e_instance=_%') THEN
      RAISE EXCEPTION 'FIXTURE assignments require an E2E instance marker' USING ERRCODE = 'FG095';
    END IF;
    IF NEW."status" <> 'ACTIVE' THEN
      RAISE EXCEPTION 'an assignment is created ACTIVE' USING ERRCODE = 'FG093';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public."Membership" m
                    WHERE m."id" = NEW."membershipId" AND m."userId" = NEW."userId" AND m."tenantId" = NEW."tenantId")
       OR NOT EXISTS (SELECT 1 FROM public."Permission" p WHERE p."id" = NEW."permissionId" AND p."key" = NEW."permissionKey") THEN
      RAISE EXCEPTION 'assignment binding does not match its membership or permission' USING ERRCODE = 'FG096';
    END IF;
    IF NEW."kind" = 'GOVERNED' AND NOT EXISTS (
      SELECT 1 FROM public."FinancialPermissionRequest" q
       WHERE q."id" = NEW."requestId" AND q."status" = 'PENDING'
         AND q."subjectMembershipId" = NEW."membershipId" AND q."permissionKey" = NEW."permissionKey") THEN
      RAISE EXCEPTION 'a governed assignment requires its pending request' USING ERRCODE = 'FG096';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT (current_user = 'telvyn_fin_gov' OR v_owner) THEN
    RAISE EXCEPTION 'FinancialPermissionAssignment is revoked only by the governance functions' USING ERRCODE = 'FG092';
  END IF;
  IF (to_jsonb(NEW) - ARRAY['status','revokedAt','revokedByUserId','revocationKind','revocationReasonCode','updatedAt'])
     IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY['status','revokedAt','revokedByUserId','revocationKind','revocationReasonCode','updatedAt']) THEN
    RAISE EXCEPTION 'assignment binding is immutable' USING ERRCODE = 'FG094';
  END IF;
  IF OLD."status" <> 'ACTIVE' OR NEW."status" <> 'REVOKED' THEN
    RAISE EXCEPTION 'assignment transition % -> % is not allowed (no restoration)', OLD."status", NEW."status" USING ERRCODE = 'FG093';
  END IF;
  RETURN NEW;
END
$fn$;

-- ============================ F. M3 helper re-checks the policy ===============
GRANT SELECT ("permissionKey", "allowedTenantTypes") ON "FinancialPermissionPolicy" TO telvyn_ledger_fn;
GRANT CREATE ON SCHEMA "billing" TO telvyn_ledger_fn;
SET LOCAL ROLE telvyn_ledger_fn;

CREATE OR REPLACE FUNCTION "billing"."billing_account_actor_has_permission"(
    p_user_id uuid, p_tenant_id uuid, p_key text)
  RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT CASE WHEN p_key LIKE 'billing.%' THEN EXISTS (
    SELECT 1
      FROM public."FinancialPermissionAssignment" a
      JOIN public."Membership" m ON m."id" = a."membershipId"
      JOIN public."User" u ON u."id" = m."userId"
      JOIN public."Tenant" t ON t."id" = m."tenantId"
      JOIN public."FinancialPermissionPolicy" pol ON pol."permissionKey" = a."permissionKey"
     WHERE a."status" = 'ACTIVE' AND a."permissionKey" = p_key
       AND m."tenantId" = p_tenant_id AND m."userId" = p_user_id
       AND m."status" = 'ACTIVE' AND m."deletedAt" IS NULL
       AND u."status" = 'ACTIVE' AND u."deletedAt" IS NULL AND u."mfaEnabled"
       AND t."status" = 'ACTIVE' AND t."deletedAt" IS NULL
       AND t."type" = ANY (pol."allowedTenantTypes"))
  ELSE EXISTS (
    SELECT 1
      FROM public."Membership" m
      JOIN public."MembershipRole" mr ON mr."membershipId" = m."id"
      JOIN public."Role" r ON r."id" = mr."roleId" AND r."deletedAt" IS NULL
                          AND (r."tenantId" IS NULL OR r."tenantId" = m."tenantId")
      JOIN public."RolePermission" rp ON rp."roleId" = r."id"
      JOIN public."Permission" p ON p."id" = rp."permissionId"
     WHERE m."tenantId" = p_tenant_id AND m."userId" = p_user_id
       AND m."status" = 'ACTIVE' AND m."deletedAt" IS NULL
       AND p."key" = p_key) END
$fn$;

RESET ROLE;
REVOKE CREATE ON SCHEMA "billing" FROM telvyn_ledger_fn;

-- ============================ G. governance definers (owner telvyn_fin_gov) ===
GRANT SELECT ("createdAt") ON "StepUpGrant" TO telvyn_fin_gov;
GRANT CREATE ON SCHEMA "billing" TO telvyn_fin_gov;
SET LOCAL ROLE telvyn_fin_gov;

-- G1. M1: grant and session expiry on the wall clock; grant must predate this transaction.
CREATE OR REPLACE FUNCTION "billing"."fin_gov_actor_check"(
    p_user_id uuid, p_tenant_id uuid, p_session_id uuid, p_grant_id uuid, p_purpose text, p_required_key text)
  RETURNS uuid LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_membership uuid;
BEGIN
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
  IF NOT EXISTS (SELECT 1 FROM public."FinancialPermissionAssignment" a
                  WHERE a."membershipId" = v_membership AND a."permissionKey" = p_required_key AND a."status" = 'ACTIVE') THEN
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

-- G2. M2: approval takes the subject locks before re-validating.
CREATE OR REPLACE FUNCTION "billing"."fin_gov_request_approve"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid,
    p_request_id uuid, p_expected_details_hash text)
  RETURNS TABLE (request_id uuid, status text, assignment_id uuid)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_actor_m uuid;
  q         public."FinancialPermissionRequest"%ROWTYPE;
  v_assign  uuid := uuidv7();
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_session_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_request_id IS NULL OR p_expected_details_hash IS NULL THEN
    RAISE EXCEPTION 'all arguments are required' USING ERRCODE = 'FG005';
  END IF;
  v_actor_m := "billing"."fin_gov_actor_check"(p_actor_user_id, p_actor_tenant_id, p_session_id, p_step_up_grant_id,
                                               'financial_permission.approve', 'billing.governance.approve');

  SELECT * INTO q FROM public."FinancialPermissionRequest" r WHERE r."id" = p_request_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'request not found' USING ERRCODE = 'FG014';
  END IF;
  -- M2: serialize with the subject's deactivation triggers (fixed order user ->
  -- membership -> tenant). Every later check runs in a new statement snapshot, so a
  -- deactivation that committed first is seen (FG011); one that commits later
  -- waits for this transaction and then revokes the new assignment.
  PERFORM pg_advisory_xact_lock(hashtextextended('telvyn.fin_gov.user:' || q."subjectUserId"::text, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('telvyn.fin_gov.membership:' || q."subjectMembershipId"::text, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('telvyn.fin_gov.tenant:' || q."subjectTenantId"::text, 0));
  IF q."status" <> 'PENDING' THEN
    RAISE EXCEPTION 'request is already %', q."status" USING ERRCODE = 'FG015';
  END IF;
  IF q."detailsHash" <> p_expected_details_hash THEN
    RAISE EXCEPTION 'the reviewed request details do not match (stale approval)' USING ERRCODE = 'FG016';
  END IF;
  IF q."expiresAt" <= transaction_timestamp() THEN
    PERFORM "billing"."fin_gov_expire_locked"(q."id");
    RETURN QUERY SELECT q."id", 'EXPIRED'::text, NULL::uuid;
    RETURN;
  END IF;
  -- Separation of duties: the checker is neither the maker nor the beneficiary.
  IF p_actor_user_id = q."requesterUserId" OR p_actor_user_id = q."subjectUserId" THEN
    RAISE EXCEPTION 'the checker must differ from the requester and the subject' USING ERRCODE = 'FG020';
  END IF;
  -- Reciprocity: the checker may not approve for a maker or subject who, in the
  -- last 90 days, requested or approved financial authority FOR the checker
  -- (pending or approved) — no quid-pro-quo / indirect self-granting.
  IF EXISTS (
    SELECT 1 FROM public."FinancialPermissionRequest" o
     WHERE o."subjectUserId" = p_actor_user_id
       AND o."status" IN ('PENDING', 'APPROVED')
       AND o."createdAt" > transaction_timestamp() - interval '90 days'
       AND (o."requesterUserId" IN (q."requesterUserId", q."subjectUserId")
            OR o."decidedByUserId" IN (q."requesterUserId", q."subjectUserId"))) THEN
    RAISE EXCEPTION 'reciprocal financial-authority grant refused' USING ERRCODE = 'FG021';
  END IF;
  -- Revalidate the maker NOW: still an active MFA platform member holding the request authority.
  IF NOT EXISTS (
    SELECT 1 FROM public."Membership" m
      JOIN public."User" u ON u."id" = m."userId"
      JOIN public."Tenant" t ON t."id" = m."tenantId"
      JOIN public."FinancialPermissionAssignment" a ON a."membershipId" = m."id"
     WHERE m."id" = q."requesterMembershipId" AND m."status" = 'ACTIVE' AND m."deletedAt" IS NULL
       AND u."status" = 'ACTIVE' AND u."deletedAt" IS NULL AND u."mfaEnabled"
       AND t."type" = 'PLATFORM' AND t."status" = 'ACTIVE' AND t."deletedAt" IS NULL
       AND a."permissionKey" = 'billing.governance.request' AND a."status" = 'ACTIVE') THEN
    RAISE EXCEPTION 'the requester no longer holds request authority' USING ERRCODE = 'FG022';
  END IF;
  IF NOT "billing"."fin_gov_subject_valid"(q."subjectMembershipId", q."permissionKey")
     OR NOT EXISTS (SELECT 1 FROM public."FinancialPermissionPolicy" pol
                     WHERE pol."permissionKey" = q."permissionKey" AND pol."grantPath" = 'GOVERNED') THEN
    RAISE EXCEPTION 'subject membership is no longer eligible' USING ERRCODE = 'FG011';
  END IF;
  IF EXISTS (SELECT 1 FROM public."FinancialPermissionAssignment" a
              WHERE a."membershipId" = q."subjectMembershipId" AND a."permissionKey" = q."permissionKey" AND a."status" = 'ACTIVE') THEN
    RAISE EXCEPTION 'the subject already holds %', q."permissionKey" USING ERRCODE = 'FG012';
  END IF;

  INSERT INTO public."FinancialPermissionAssignment"
    ("id", "membershipId", "userId", "tenantId", "permissionId", "permissionKey", "kind", "requestId")
  VALUES (v_assign, q."subjectMembershipId", q."subjectUserId", q."subjectTenantId", q."permissionId",
          q."permissionKey", 'GOVERNED', q."id");
  UPDATE public."FinancialPermissionRequest"
     SET "status" = 'APPROVED', "decidedByUserId" = p_actor_user_id, "decidedByMembershipId" = v_actor_m,
         "decisionStepUpGrantId" = p_step_up_grant_id, "decidedAt" = transaction_timestamp(),
         "assignmentId" = v_assign, "updatedAt" = transaction_timestamp()
   WHERE "id" = q."id";
  INSERT INTO public."FinancialPermissionEvent"
    ("eventType", "requestId", "assignmentId", "actorKind", "actorUserId", "actorTenantId", "stepUpGrantId",
     "permissionKey", "subjectMembershipId", "details")
  VALUES
    ('REQUEST_APPROVED', q."id", v_assign, 'USER', p_actor_user_id, p_actor_tenant_id, p_step_up_grant_id,
     q."permissionKey", q."subjectMembershipId", jsonb_build_object('detailsHash', q."detailsHash", 'requesterUserId', q."requesterUserId")),
    ('ASSIGNMENT_GRANTED', q."id", v_assign, 'USER', p_actor_user_id, p_actor_tenant_id, p_step_up_grant_id,
     q."permissionKey", q."subjectMembershipId", jsonb_build_object('kind', 'GOVERNED', 'subjectUserId', q."subjectUserId"));
  RETURN QUERY SELECT q."id", 'APPROVED'::text, v_assign;
END
$fn$;

-- G3. M2/M3: deactivation triggers take the same locks; a tenant leaving ACTIVE revokes too.
CREATE OR REPLACE FUNCTION "billing"."fin_gov_membership_revoke_trg"() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF NEW."status" <> 'ACTIVE' OR NEW."deletedAt" IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('telvyn.fin_gov.membership:' || NEW."id"::text, 0));
    PERFORM "billing"."fin_gov_revoke_for"(ARRAY[NEW."id"], 'MEMBERSHIP_INACTIVE');
  END IF;
  RETURN NULL;
END
$fn$;

CREATE OR REPLACE FUNCTION "billing"."fin_gov_user_revoke_trg"() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_ids uuid[];
BEGIN
  IF NEW."status" <> 'ACTIVE' OR NEW."deletedAt" IS NOT NULL OR NOT NEW."mfaEnabled" THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('telvyn.fin_gov.user:' || NEW."id"::text, 0));
    SELECT array_agg(m."id") INTO v_ids FROM public."Membership" m WHERE m."userId" = NEW."id";
    IF v_ids IS NOT NULL THEN
      PERFORM "billing"."fin_gov_revoke_for"(v_ids,
        CASE WHEN NEW."status" = 'ACTIVE' AND NEW."deletedAt" IS NULL THEN 'MFA_DISABLED' ELSE 'USER_INACTIVE' END);
    END IF;
  END IF;
  RETURN NULL;
END
$fn$;

CREATE FUNCTION "billing"."fin_gov_tenant_revoke_trg"() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_ids uuid[];
BEGIN
  IF NEW."status" <> 'ACTIVE' OR NEW."deletedAt" IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('telvyn.fin_gov.tenant:' || NEW."id"::text, 0));
    SELECT array_agg(m."id") INTO v_ids FROM public."Membership" m WHERE m."tenantId" = NEW."id";
    IF v_ids IS NOT NULL THEN
      PERFORM "billing"."fin_gov_revoke_for"(v_ids, 'TENANT_INACTIVE');
    END IF;
  END IF;
  RETURN NULL;
END
$fn$;
RESET ROLE;
REVOKE CREATE ON SCHEMA "billing" FROM telvyn_fin_gov;

CREATE TRIGGER "financial_permission_tenant_revoke"
  AFTER UPDATE OF "status", "deletedAt" ON "Tenant"
  FOR EACH ROW EXECUTE FUNCTION "billing"."fin_gov_tenant_revoke_trg"();

-- After CREATE TRIGGER (which needs EXECUTE as the migrator): as the owner, remove
-- PUBLIC EXECUTE from the new trigger function.
SET LOCAL ROLE telvyn_fin_gov;
REVOKE ALL ON FUNCTION "billing"."fin_gov_tenant_revoke_trg"() FROM PUBLIC;
RESET ROLE;
