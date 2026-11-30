-- =============================================================================
-- Telvyn - financial-governance key provisioning (Phase 13-3B, ADR-0024 G4).
--
-- The ONLY path by which a `billing.governance.*` key (request / approve /
-- revoke / read) becomes effective. Those keys are OWNER_ONLY in
-- FinancialPermissionPolicy: the runtime maker-checker workflow cannot mint
-- governors, so there is no circular dependency and no runtime bootstrap
-- function or permanent bypass. Operational billing.* keys are NEVER granted
-- here (CHECK FinancialPermissionAssignment_bootstrap_scope refuses them).
--
-- One invocation = one assignment, atomically with its OWNER audit event
-- (FinancialPermissionEvent; deferred FG090 refuses a commit without it).
--
-- RUN AS: the cluster/bootstrap administrator. The insert itself runs as the
--         schema owner (SET ROLE telvyn_migrator) - the only identity the
--         assignment guard accepts for BOOTSTRAP rows.
-- NOT AUTHORIZED for production users until the commercial-activation gate
-- (ADR-0024 G9, TB-RR-1). Every run needs an owner-approved change reference.
--
-- Required variables (all asserted, fail closed):
--   -v confirm_target=1           explicit intent
--   -v db_name=<database>         asserted against the live connection
--   -v membership_id=<uuid>       the governor's ACTIVE PLATFORM membership
--   -v permission_key=billing.governance.<request|approve|revoke|read>
--   -v change_ref=<CHG-...>       owner-approved change reference ^[A-Z][A-Z0-9_-]{2,63}$
-- =============================================================================

\set ON_ERROR_STOP on

SELECT NOT :{?confirm_target} AS _need_flag \gset
\if :_need_flag
  \set confirm_target 0
\endif
SELECT set_config('telvyn.fg_confirm', :'confirm_target', false);
SELECT set_config('telvyn.fg_db', :'db_name', false);
SELECT set_config('telvyn.fg_membership', :'membership_id', false);
SELECT set_config('telvyn.fg_key', :'permission_key', false);
SELECT set_config('telvyn.fg_change', :'change_ref', false);

BEGIN;

DO $$
DECLARE
  v_m    uuid;
  v_key  text := current_setting('telvyn.fg_key');
  v_chg  text := current_setting('telvyn.fg_change');
  v_row  record;
BEGIN
  IF current_setting('telvyn.fg_confirm') IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'ABORT: fin-gov-bootstrap.sql requires -v confirm_target=1.';
  END IF;
  IF current_database() <> current_setting('telvyn.fg_db') THEN
    RAISE EXCEPTION 'ABORT: connected to %, expected %. Refusing.', current_database(), current_setting('telvyn.fg_db');
  END IF;
  IF v_key NOT IN ('billing.governance.request', 'billing.governance.approve',
                   'billing.governance.revoke', 'billing.governance.read') THEN
    RAISE EXCEPTION 'ABORT: only billing.governance.* keys are provisioned here (got %).', v_key;
  END IF;
  IF v_chg !~ '^[A-Z][A-Z0-9_-]{2,63}$' THEN
    RAISE EXCEPTION 'ABORT: change_ref must match ^[A-Z][A-Z0-9_-]{2,63}$.';
  END IF;
  BEGIN
    v_m := current_setting('telvyn.fg_membership')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'ABORT: membership_id is not a uuid.';
  END;
  SELECT m."id", m."userId", m."tenantId" INTO v_row
    FROM public."Membership" m
    JOIN public."User" u ON u."id" = m."userId"
    JOIN public."Tenant" t ON t."id" = m."tenantId"
   WHERE m."id" = v_m AND m."status" = 'ACTIVE' AND m."deletedAt" IS NULL
     AND u."status" = 'ACTIVE' AND u."deletedAt" IS NULL AND u."mfaEnabled"
     AND t."type" = 'PLATFORM' AND t."status" = 'ACTIVE' AND t."deletedAt" IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ABORT: membership is not an ACTIVE, MFA-enabled member of an ACTIVE PLATFORM tenant.';
  END IF;
  IF EXISTS (SELECT 1 FROM public."FinancialPermissionAssignment" a
              WHERE a."membershipId" = v_m AND a."permissionKey" = v_key AND a."status" = 'ACTIVE') THEN
    RAISE EXCEPTION 'ABORT: the membership already holds % (no duplicate assignment).', v_key;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public."Permission" p WHERE p."key" = v_key) THEN
    RAISE EXCEPTION 'ABORT: Permission % is not seeded.', v_key;
  END IF;
END
$$;

SET LOCAL ROLE telvyn_migrator;

-- Insert-time re-check (no TOCTOU): the liveness predicates are repeated in the
-- INSERT itself, exactly one row must be written, and the OWNER event records who
-- ran it (session_user, client address) and the subject user.
DO $$
DECLARE
  v_assign uuid;
  v_user   uuid;
  v_member uuid;
  v_key    text;
BEGIN
  INSERT INTO public."FinancialPermissionAssignment"
    ("membershipId", "userId", "tenantId", "permissionId", "permissionKey", "kind")
  SELECT m."id", m."userId", m."tenantId", p."id", p."key", 'BOOTSTRAP'
    FROM public."Membership" m
    JOIN public."User" u ON u."id" = m."userId"
    JOIN public."Tenant" t ON t."id" = m."tenantId"
    JOIN public."Permission" p ON p."key" = current_setting('telvyn.fg_key')
   WHERE m."id" = current_setting('telvyn.fg_membership')::uuid
     AND m."status" = 'ACTIVE' AND m."deletedAt" IS NULL
     AND u."status" = 'ACTIVE' AND u."deletedAt" IS NULL AND u."mfaEnabled"
     AND t."type" = 'PLATFORM' AND t."status" = 'ACTIVE' AND t."deletedAt" IS NULL
  RETURNING "id", "userId", "membershipId", "permissionKey" INTO v_assign, v_user, v_member, v_key;
  IF v_assign IS NULL THEN
    RAISE EXCEPTION 'ABORT: no assignment written (membership no longer eligible).';
  END IF;
  INSERT INTO public."FinancialPermissionEvent"
    ("eventType", "assignmentId", "actorKind", "permissionKey", "subjectMembershipId", "reasonCode", "details")
  VALUES ('ASSIGNMENT_GRANTED', v_assign, 'OWNER', v_key, v_member, 'OWNER_BOOTSTRAP',
          jsonb_build_object('kind', 'BOOTSTRAP', 'changeRef', current_setting('telvyn.fg_change'),
                             'subjectUserId', v_user, 'operator', session_user::text,
                             'clientAddr', coalesce(host(inet_client_addr()), 'local')));
END
$$;

RESET ROLE;
COMMIT;

\echo 'FIN_GOV_BOOTSTRAP_OK: one governance assignment and its OWNER event committed.'
