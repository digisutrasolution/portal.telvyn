-- Phase 13-3B — database-enforced step-up expiry (ADR-0024 G7; defect found by the
-- 13-3B governance E2E suite, case 11c).
--
-- Finding: a StepUpGrant whose expiresAt had passed could still be consumed by a
-- direct UPDATE of "consumedAt" from telvyn_finance. The application refused it
-- (StepUpService.consume), but neither the S1 step_up_grant_guard nor the
-- definers' "consumed in this transaction" checks (BP003, BL003,
-- ledger_context_authorize, fin_gov_actor_check FG003) compared expiresAt. Under
-- ADR-0023 RR-2 (compromised telvyn_finance) that widened the grant window
-- beyond 300 s.
--
-- Fix (additive):
--   A. a guard trigger refuses setting consumedAt on a grant that has expired
--      (SG004), so every consumer (provisioning, lifecycle, ledger context,
--      governance) inherits it;
--   B. fin_gov_actor_check additionally requires expiresAt > transaction time
--      (defence in depth). Its ACL is preserved by CREATE OR REPLACE.
-- No row is modified. Runs inside the migration window (SET membership in
-- telvyn_fin_gov from scripts/db/ledger-migration-pre.sql).

-- ============================ A. consumption expiry guard =====================
CREATE FUNCTION "billing"."step_up_grant_expiry_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF OLD."consumedAt" IS NULL AND NEW."consumedAt" IS NOT NULL
     AND (OLD."expiresAt" <= transaction_timestamp() OR OLD."expiresAt" <= NEW."consumedAt") THEN
    RAISE EXCEPTION 'an expired step-up grant cannot be consumed' USING ERRCODE = 'SG004';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION "billing"."step_up_grant_expiry_guard"() FROM PUBLIC;

CREATE TRIGGER "step_up_grant_expiry_guard"
  BEFORE UPDATE OF "consumedAt" ON "StepUpGrant"
  FOR EACH ROW EXECUTE FUNCTION "billing"."step_up_grant_expiry_guard"();

-- ============================ B. governance actor check =======================
GRANT SELECT ("expiresAt") ON "StepUpGrant" TO telvyn_fin_gov;
GRANT CREATE ON SCHEMA "billing" TO telvyn_fin_gov;
SET LOCAL ROLE telvyn_fin_gov;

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
       AND s."userId" = p_user_id AND s."revokedAt" IS NULL AND s."expiresAt" > transaction_timestamp()) THEN
    RAISE EXCEPTION 'a fresh % step-up consumed in this transaction is required', p_purpose USING ERRCODE = 'FG003';
  END IF;
  RETURN v_membership;
END
$fn$;

RESET ROLE;
REVOKE CREATE ON SCHEMA "billing" FROM telvyn_fin_gov;
