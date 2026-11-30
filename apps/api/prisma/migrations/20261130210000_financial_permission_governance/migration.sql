-- Phase 13-3B — financial permission governance and maker-checker (ADR-0024).
--
-- After this migration a protected financial permission (every `billing.*` key)
-- is EFFECTIVE only through an ACTIVE row of FinancialPermissionAssignment.
-- Role-based grants of `billing.*` keys (Role / RolePermission / MembershipRole)
-- no longer confer financial authority anywhere (SQL helper, provisioning BP002,
-- API TenantGuard / TenancyService). Assignments are created ONLY by:
--   * GOVERNED  — the maker-checker workflow (SECURITY DEFINER functions owned by
--                 the NOLOGIN role telvyn_fin_gov; EXECUTE = telvyn_finance only);
--   * BOOTSTRAP — the schema owner, via scripts/db/fin-gov-bootstrap.sql, and only
--                 for billing.governance.* keys while fewer than two distinct
--                 users hold an ACTIVE billing.governance.approve assignment;
--   * FIXTURE   — the schema owner, only on a database carrying the E2E marker.
-- Every request / decision / assignment / revocation writes an immutable
-- FinancialPermissionEvent in the same transaction (deferred check FG090).
--
-- No assignment, request or event row is created here. The policy catalogue is
-- seeded (owner-written). No existing row is modified or deleted; no historical
-- migration is edited. telvyn_fin_gov is created by
-- scripts/db/trust-roles-bootstrap.sql (never here) and the migrator receives a
-- temporary SET membership in it from scripts/db/ledger-migration-pre.sql.

-- ============================ A. preconditions ================================
DO $$
DECLARE
  r pg_roles%ROWTYPE;
BEGIN
  SELECT * INTO r FROM pg_roles WHERE rolname = 'telvyn_fin_gov';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'governance owner telvyn_fin_gov is missing — run scripts/db/trust-roles-bootstrap.sql first';
  END IF;
  IF r.rolcanlogin OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolbypassrls OR r.rolreplication THEN
    RAISE EXCEPTION 'telvyn_fin_gov must be NOLOGIN with no elevated attributes';
  END IF;
  IF NOT pg_has_role(current_user, 'telvyn_fin_gov', 'SET') THEN
    RAISE EXCEPTION 'migration window not open for telvyn_fin_gov — run scripts/db/ledger-migration-pre.sql first';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members m
      JOIN pg_roles child ON child.oid = m.member
      JOIN pg_roles parent ON parent.oid = m.roleid
     WHERE child.rolname IN ('telvyn_app', 'telvyn_authn', 'telvyn_finance', 'telvyn_fin_gov', 'telvyn_ledger_fn')
        OR (parent.rolname IN ('telvyn_app', 'telvyn_authn', 'telvyn_finance')))
  THEN
    RAISE EXCEPTION 'a runtime identity or function owner holds or confers a role membership';
  END IF;
END
$$;

-- ============================ B. tables =======================================
-- B1. Policy catalogue: which protected keys exist, who may hold them, and how
--     they are granted. Owner-written only.
CREATE TABLE "FinancialPermissionPolicy" (
    "permissionKey"      TEXT NOT NULL,
    "allowedTenantTypes" "TenantType"[] NOT NULL,
    "grantPath"          TEXT NOT NULL,
    "createdAt"          TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"          TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FinancialPermissionPolicy_pkey" PRIMARY KEY ("permissionKey"),
    CONSTRAINT "FinancialPermissionPolicy_key_format" CHECK ("permissionKey" ~ '^billing\.[a-z_]+(\.[a-z_]+)+$'),
    CONSTRAINT "FinancialPermissionPolicy_types_nonempty" CHECK (cardinality("allowedTenantTypes") > 0),
    CONSTRAINT "FinancialPermissionPolicy_grant_path" CHECK ("grantPath" IN ('GOVERNED', 'OWNER_ONLY')),
    CONSTRAINT "FinancialPermissionPolicy_governance_owner_only"
      CHECK ("permissionKey" NOT LIKE 'billing.governance.%' OR ("grantPath" = 'OWNER_ONLY' AND "allowedTenantTypes" = ARRAY['PLATFORM']::"TenantType"[]))
);

-- B2. Maker-checker requests. Binding columns are immutable after insert.
CREATE TABLE "FinancialPermissionRequest" (
    "id"                     UUID NOT NULL DEFAULT uuidv7(),
    "status"                 TEXT NOT NULL DEFAULT 'PENDING',
    "requesterUserId"        UUID NOT NULL,
    "requesterTenantId"      UUID NOT NULL,
    "requesterMembershipId"  UUID NOT NULL,
    "requestStepUpGrantId"   UUID NOT NULL,
    "subjectMembershipId"    UUID NOT NULL,
    "subjectUserId"          UUID NOT NULL,
    "subjectTenantId"        UUID NOT NULL,
    "permissionId"           UUID NOT NULL,
    "permissionKey"          TEXT NOT NULL,
    "reasonCode"             TEXT NOT NULL,
    "justification"          TEXT NOT NULL,
    "idempotencyKey"         TEXT NOT NULL,
    "detailsHash"            TEXT NOT NULL,
    "expiresAt"              TIMESTAMPTZ(6) NOT NULL,
    "decidedByUserId"        UUID,
    "decidedByMembershipId"  UUID,
    "decisionStepUpGrantId"  UUID,
    "decisionReasonCode"     TEXT,
    "decidedAt"              TIMESTAMPTZ(6),
    "assignmentId"           UUID,
    "createdAt"              TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"              TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FinancialPermissionRequest_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "FinancialPermissionRequest_status" CHECK ("status" IN ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'EXPIRED')),
    CONSTRAINT "FinancialPermissionRequest_reason_format" CHECK ("reasonCode" ~ '^[A-Z][A-Z0-9_]{2,63}$'),
    CONSTRAINT "FinancialPermissionRequest_decision_reason_format" CHECK ("decisionReasonCode" IS NULL OR "decisionReasonCode" ~ '^[A-Z][A-Z0-9_]{2,63}$'),
    CONSTRAINT "FinancialPermissionRequest_justification" CHECK (char_length("justification") BETWEEN 10 AND 1000 AND "justification" = btrim("justification") AND "justification" !~ '[[:cntrl:]]'),
    CONSTRAINT "FinancialPermissionRequest_idem_format" CHECK ("idempotencyKey" ~ '^[A-Za-z0-9._:-]{16,128}$'),
    CONSTRAINT "FinancialPermissionRequest_hash_format" CHECK ("detailsHash" ~ '^v1:[0-9a-f]{64}$'),
    CONSTRAINT "FinancialPermissionRequest_key_format" CHECK ("permissionKey" ~ '^billing\.'),
    -- bounded expiry (ADR-0024 G6): at most 72 h; the workflow uses 24 h.
    CONSTRAINT "FinancialPermissionRequest_expiry_bound" CHECK ("expiresAt" > "createdAt" AND "expiresAt" <= "createdAt" + interval '72 hours'),
    -- separation of duties, enforced by the database itself.
    CONSTRAINT "FinancialPermissionRequest_no_self_request" CHECK ("requesterUserId" <> "subjectUserId"),
    CONSTRAINT "FinancialPermissionRequest_checker_not_subject" CHECK ("decidedByUserId" IS NULL OR "decidedByUserId" <> "subjectUserId"),
    CONSTRAINT "FinancialPermissionRequest_checker_not_maker" CHECK ("decidedByUserId" IS NULL OR "status" = 'CANCELLED' OR "decidedByUserId" <> "requesterUserId"),
    CONSTRAINT "FinancialPermissionRequest_state_coherence" CHECK (
      ("status" = 'PENDING' AND "decidedByUserId" IS NULL AND "decidedByMembershipId" IS NULL AND "decisionStepUpGrantId" IS NULL
         AND "decisionReasonCode" IS NULL AND "decidedAt" IS NULL AND "assignmentId" IS NULL)
      OR ("status" = 'APPROVED' AND "decidedByUserId" IS NOT NULL AND "decidedByMembershipId" IS NOT NULL
         AND "decisionStepUpGrantId" IS NOT NULL AND "decidedAt" IS NOT NULL AND "assignmentId" IS NOT NULL)
      OR ("status" = 'REJECTED' AND "decidedByUserId" IS NOT NULL AND "decidedByMembershipId" IS NOT NULL
         AND "decisionStepUpGrantId" IS NOT NULL AND "decisionReasonCode" IS NOT NULL AND "decidedAt" IS NOT NULL AND "assignmentId" IS NULL)
      OR ("status" = 'CANCELLED' AND "decidedByUserId" = "requesterUserId" AND "decidedByMembershipId" IS NOT NULL
         AND "decisionStepUpGrantId" IS NOT NULL AND "decidedAt" IS NOT NULL AND "assignmentId" IS NULL)
      OR ("status" = 'EXPIRED' AND "decidedByUserId" IS NULL AND "decidedByMembershipId" IS NULL AND "decisionStepUpGrantId" IS NULL
         AND "decidedAt" IS NOT NULL AND "assignmentId" IS NULL))
);
CREATE UNIQUE INDEX "FinancialPermissionRequest_requesterUserId_idempotencyKey_key"
  ON "FinancialPermissionRequest" ("requesterUserId", "idempotencyKey");
CREATE UNIQUE INDEX "FinancialPermissionRequest_requestStepUpGrantId_key" ON "FinancialPermissionRequest" ("requestStepUpGrantId");
CREATE UNIQUE INDEX "FinancialPermissionRequest_decisionStepUpGrantId_key" ON "FinancialPermissionRequest" ("decisionStepUpGrantId");
CREATE UNIQUE INDEX "FinancialPermissionRequest_assignmentId_key" ON "FinancialPermissionRequest" ("assignmentId");
-- at most one PENDING request per (subject membership, permission).
CREATE UNIQUE INDEX "FinancialPermissionRequest_one_pending"
  ON "FinancialPermissionRequest" ("subjectMembershipId", "permissionKey") WHERE "status" = 'PENDING';
CREATE INDEX "FinancialPermissionRequest_status_expiresAt_idx" ON "FinancialPermissionRequest" ("status", "expiresAt");
CREATE INDEX "FinancialPermissionRequest_subjectUserId_idx" ON "FinancialPermissionRequest" ("subjectUserId");
CREATE INDEX "FinancialPermissionRequest_requesterTenantId_createdAt_idx" ON "FinancialPermissionRequest" ("requesterTenantId", "createdAt");

-- B3. Effective protected authority. ACTIVE -> REVOKED only; never restored.
CREATE TABLE "FinancialPermissionAssignment" (
    "id"                   UUID NOT NULL DEFAULT uuidv7(),
    "membershipId"         UUID NOT NULL,
    "userId"               UUID NOT NULL,
    "tenantId"             UUID NOT NULL,
    "permissionId"         UUID NOT NULL,
    "permissionKey"        TEXT NOT NULL,
    "kind"                 TEXT NOT NULL,
    "requestId"            UUID,
    "status"               TEXT NOT NULL DEFAULT 'ACTIVE',
    "grantedAt"            TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt"            TIMESTAMPTZ(6),
    "revokedByUserId"      UUID,
    "revocationKind"       TEXT,
    "revocationReasonCode" TEXT,
    "createdAt"            TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"            TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FinancialPermissionAssignment_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "FinancialPermissionAssignment_kind" CHECK ("kind" IN ('GOVERNED', 'BOOTSTRAP', 'FIXTURE')),
    CONSTRAINT "FinancialPermissionAssignment_status" CHECK ("status" IN ('ACTIVE', 'REVOKED')),
    CONSTRAINT "FinancialPermissionAssignment_governed_has_request" CHECK (("kind" = 'GOVERNED') = ("requestId" IS NOT NULL)),
    CONSTRAINT "FinancialPermissionAssignment_bootstrap_scope" CHECK ("kind" <> 'BOOTSTRAP' OR "permissionKey" LIKE 'billing.governance.%'),
    CONSTRAINT "FinancialPermissionAssignment_revocation_kind" CHECK ("revocationKind" IS NULL OR "revocationKind" IN ('MANUAL', 'MEMBERSHIP_INACTIVE', 'USER_INACTIVE', 'MFA_DISABLED')),
    CONSTRAINT "FinancialPermissionAssignment_revocation_reason_format" CHECK ("revocationReasonCode" IS NULL OR "revocationReasonCode" ~ '^[A-Z][A-Z0-9_]{2,63}$'),
    CONSTRAINT "FinancialPermissionAssignment_state_coherence" CHECK (
      ("status" = 'ACTIVE' AND "revokedAt" IS NULL AND "revokedByUserId" IS NULL AND "revocationKind" IS NULL AND "revocationReasonCode" IS NULL)
      OR ("status" = 'REVOKED' AND "revokedAt" IS NOT NULL AND "revocationKind" IS NOT NULL
          AND ("revocationKind" <> 'MANUAL' OR ("revokedByUserId" IS NOT NULL AND "revocationReasonCode" IS NOT NULL))))
);
CREATE UNIQUE INDEX "FinancialPermissionAssignment_requestId_key" ON "FinancialPermissionAssignment" ("requestId");
-- no duplicate effective assignment.
CREATE UNIQUE INDEX "FinancialPermissionAssignment_one_active"
  ON "FinancialPermissionAssignment" ("membershipId", "permissionKey") WHERE "status" = 'ACTIVE';
CREATE INDEX "FinancialPermissionAssignment_userId_status_idx" ON "FinancialPermissionAssignment" ("userId", "status");
CREATE INDEX "FinancialPermissionAssignment_tenantId_status_idx" ON "FinancialPermissionAssignment" ("tenantId", "status");

-- B4. Immutable governance audit trail.
CREATE TABLE "FinancialPermissionEvent" (
    "id"                  UUID NOT NULL DEFAULT uuidv7(),
    "eventType"           TEXT NOT NULL,
    "requestId"           UUID,
    "assignmentId"        UUID,
    "actorKind"           TEXT NOT NULL,
    "actorUserId"         UUID,
    "actorTenantId"       UUID,
    "stepUpGrantId"       UUID,
    "permissionKey"       TEXT NOT NULL,
    "subjectMembershipId" UUID NOT NULL,
    "reasonCode"          TEXT,
    "details"             JSONB NOT NULL DEFAULT '{}'::jsonb,
    "createdAt"           TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FinancialPermissionEvent_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "FinancialPermissionEvent_type" CHECK ("eventType" IN (
      'REQUEST_CREATED', 'REQUEST_APPROVED', 'REQUEST_REJECTED', 'REQUEST_CANCELLED', 'REQUEST_EXPIRED',
      'ASSIGNMENT_GRANTED', 'ASSIGNMENT_REVOKED')),
    CONSTRAINT "FinancialPermissionEvent_actor_kind" CHECK ("actorKind" IN ('USER', 'SYSTEM', 'OWNER')),
    CONSTRAINT "FinancialPermissionEvent_actor_coherence" CHECK (
      ("actorKind" = 'USER' AND "actorUserId" IS NOT NULL AND "actorTenantId" IS NOT NULL AND "stepUpGrantId" IS NOT NULL)
      OR ("actorKind" IN ('SYSTEM', 'OWNER') AND "actorUserId" IS NULL AND "stepUpGrantId" IS NULL)),
    CONSTRAINT "FinancialPermissionEvent_target" CHECK ("requestId" IS NOT NULL OR "assignmentId" IS NOT NULL),
    CONSTRAINT "FinancialPermissionEvent_reason_format" CHECK ("reasonCode" IS NULL OR "reasonCode" ~ '^[A-Z][A-Z0-9_]{2,63}$'),
    CONSTRAINT "FinancialPermissionEvent_details_shape" CHECK (jsonb_typeof("details") = 'object' AND pg_column_size("details") <= 2048)
);
CREATE INDEX "FinancialPermissionEvent_requestId_idx" ON "FinancialPermissionEvent" ("requestId");
CREATE INDEX "FinancialPermissionEvent_assignmentId_idx" ON "FinancialPermissionEvent" ("assignmentId");
CREATE INDEX "FinancialPermissionEvent_actorUserId_createdAt_idx" ON "FinancialPermissionEvent" ("actorUserId", "createdAt");
CREATE INDEX "FinancialPermissionEvent_createdAt_idx" ON "FinancialPermissionEvent" ("createdAt");

-- B5. Foreign keys (all RESTRICT).
ALTER TABLE "FinancialPermissionRequest"
  ADD CONSTRAINT "FinancialPermissionRequest_requesterUserId_fkey" FOREIGN KEY ("requesterUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "FinancialPermissionRequest_requesterTenantId_fkey" FOREIGN KEY ("requesterTenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "FinancialPermissionRequest_requesterMembershipId_fkey" FOREIGN KEY ("requesterMembershipId") REFERENCES "Membership"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "FinancialPermissionRequest_requestStepUpGrantId_fkey" FOREIGN KEY ("requestStepUpGrantId") REFERENCES "StepUpGrant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "FinancialPermissionRequest_subjectMembershipId_fkey" FOREIGN KEY ("subjectMembershipId") REFERENCES "Membership"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "FinancialPermissionRequest_subjectUserId_fkey" FOREIGN KEY ("subjectUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "FinancialPermissionRequest_subjectTenantId_fkey" FOREIGN KEY ("subjectTenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "FinancialPermissionRequest_permissionId_fkey" FOREIGN KEY ("permissionId") REFERENCES "Permission"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "FinancialPermissionRequest_permissionKey_fkey" FOREIGN KEY ("permissionKey") REFERENCES "FinancialPermissionPolicy"("permissionKey") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "FinancialPermissionRequest_decidedByUserId_fkey" FOREIGN KEY ("decidedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "FinancialPermissionRequest_decidedByMembershipId_fkey" FOREIGN KEY ("decidedByMembershipId") REFERENCES "Membership"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "FinancialPermissionRequest_decisionStepUpGrantId_fkey" FOREIGN KEY ("decisionStepUpGrantId") REFERENCES "StepUpGrant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "FinancialPermissionAssignment"
  ADD CONSTRAINT "FinancialPermissionAssignment_membershipId_fkey" FOREIGN KEY ("membershipId") REFERENCES "Membership"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "FinancialPermissionAssignment_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "FinancialPermissionAssignment_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "FinancialPermissionAssignment_permissionId_fkey" FOREIGN KEY ("permissionId") REFERENCES "Permission"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "FinancialPermissionAssignment_permissionKey_fkey" FOREIGN KEY ("permissionKey") REFERENCES "FinancialPermissionPolicy"("permissionKey") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "FinancialPermissionAssignment_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "FinancialPermissionRequest"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "FinancialPermissionAssignment_revokedByUserId_fkey" FOREIGN KEY ("revokedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "FinancialPermissionRequest"
  ADD CONSTRAINT "FinancialPermissionRequest_assignmentId_fkey" FOREIGN KEY ("assignmentId") REFERENCES "FinancialPermissionAssignment"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "FinancialPermissionEvent"
  ADD CONSTRAINT "FinancialPermissionEvent_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "FinancialPermissionRequest"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "FinancialPermissionEvent_assignmentId_fkey" FOREIGN KEY ("assignmentId") REFERENCES "FinancialPermissionAssignment"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "FinancialPermissionEvent_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "FinancialPermissionEvent_actorTenantId_fkey" FOREIGN KEY ("actorTenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "FinancialPermissionEvent_stepUpGrantId_fkey" FOREIGN KEY ("stepUpGrantId") REFERENCES "StepUpGrant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "FinancialPermissionEvent_subjectMembershipId_fkey" FOREIGN KEY ("subjectMembershipId") REFERENCES "Membership"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "FinancialPermissionEvent_permissionKey_fkey" FOREIGN KEY ("permissionKey") REFERENCES "FinancialPermissionPolicy"("permissionKey") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- B6. Seed the policy catalogue (ADR-0024 G2/G3). Operational keys are granted
--     through maker-checker; governance keys are OWNER_ONLY (bootstrap script),
--     so two colluding governors cannot mint further governors at runtime.
INSERT INTO "FinancialPermissionPolicy" ("permissionKey", "allowedTenantTypes", "grantPath") VALUES
  ('billing.account.provision',  ARRAY['PLATFORM']::"TenantType"[],                         'GOVERNED'),
  ('billing.account.suspend',    ARRAY['PLATFORM']::"TenantType"[],                         'GOVERNED'),
  ('billing.account.close',      ARRAY['PLATFORM']::"TenantType"[],                         'GOVERNED'),
  ('billing.account.read',       ARRAY['PLATFORM','RESELLER','CUSTOMER']::"TenantType"[],   'GOVERNED'),
  ('billing.lifecycle.read',     ARRAY['PLATFORM','RESELLER','CUSTOMER']::"TenantType"[],   'GOVERNED'),
  ('billing.audit.read',         ARRAY['PLATFORM']::"TenantType"[],                         'GOVERNED'),
  ('billing.governance.request', ARRAY['PLATFORM']::"TenantType"[],                         'OWNER_ONLY'),
  ('billing.governance.approve', ARRAY['PLATFORM']::"TenantType"[],                         'OWNER_ONLY'),
  ('billing.governance.revoke',  ARRAY['PLATFORM']::"TenantType"[],                         'OWNER_ONLY'),
  ('billing.governance.read',    ARRAY['PLATFORM']::"TenantType"[],                         'OWNER_ONLY');

-- ============================ C. guards (invoker, owner = migrator) ===========
-- All guards are SECURITY INVOKER: current_user is the real writer (the definer
-- owner telvyn_fin_gov inside the workflow functions, or the schema owner).

-- C1. Policy: schema owner only (reuses the 13-3A trusted-writer guard).
CREATE TRIGGER "financial_permission_policy_writer"
  BEFORE INSERT OR UPDATE OR DELETE ON "FinancialPermissionPolicy"
  FOR EACH ROW EXECUTE FUNCTION "billing"."trust_writer_guard"();

-- C2. Requests: insert/update by telvyn_fin_gov only; binding immutable; explicit
--     transitions; never deleted.
CREATE FUNCTION "billing"."fin_gov_request_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'FinancialPermissionRequest rows are never deleted' USING ERRCODE = 'FG091';
  END IF;
  IF current_user <> 'telvyn_fin_gov' THEN
    RAISE EXCEPTION 'FinancialPermissionRequest is written only by the governance functions' USING ERRCODE = 'FG092';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'PENDING' THEN
      RAISE EXCEPTION 'a request is created PENDING' USING ERRCODE = 'FG093';
    END IF;
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - ARRAY['status','decidedByUserId','decidedByMembershipId','decisionStepUpGrantId',
                            'decisionReasonCode','decidedAt','assignmentId','updatedAt'])
     IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY['status','decidedByUserId','decidedByMembershipId','decisionStepUpGrantId',
                            'decisionReasonCode','decidedAt','assignmentId','updatedAt']) THEN
    RAISE EXCEPTION 'request binding is immutable; submit a new request' USING ERRCODE = 'FG094';
  END IF;
  IF OLD."status" <> 'PENDING' OR NEW."status" NOT IN ('APPROVED', 'REJECTED', 'CANCELLED', 'EXPIRED') THEN
    RAISE EXCEPTION 'request transition % -> % is not allowed', OLD."status", NEW."status" USING ERRCODE = 'FG093';
  END IF;
  RETURN NEW;
END
$fn$;

-- C3. Assignments: GOVERNED by telvyn_fin_gov; BOOTSTRAP / FIXTURE by the schema
--     owner (FIXTURE only on an E2E-marked database); binding immutable;
--     ACTIVE -> REVOKED only; never deleted.
CREATE FUNCTION "billing"."fin_gov_assignment_guard"() RETURNS trigger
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
    IF NEW."kind" = 'FIXTURE' AND coalesce(current_setting('telvyn.e2e_instance', true), '') = '' THEN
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

-- C4. Events: append-only; USER / SYSTEM by telvyn_fin_gov, OWNER by the schema owner.
CREATE FUNCTION "billing"."fin_gov_event_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_owner boolean := pg_catalog.pg_get_userbyid((SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID)) = current_user;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'FinancialPermissionEvent is append-only' USING ERRCODE = 'FG091';
  END IF;
  IF NOT ((NEW."actorKind" IN ('USER', 'SYSTEM') AND current_user = 'telvyn_fin_gov')
          OR (NEW."actorKind" = 'OWNER' AND v_owner)) THEN
    RAISE EXCEPTION 'FinancialPermissionEvent is written only by the governance functions or the schema owner' USING ERRCODE = 'FG092';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE FUNCTION "billing"."fin_gov_truncate_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  RAISE EXCEPTION '% cannot be truncated', TG_TABLE_NAME USING ERRCODE = 'FG091';
END
$fn$;

-- C5. Audit atomicity (deferred): every request / assignment state change must be
--     accompanied by its event in the same transaction, or COMMIT fails.
CREATE FUNCTION "billing"."fin_gov_event_required"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_type text;
BEGIN
  IF TG_TABLE_NAME = 'FinancialPermissionRequest' THEN
    v_type := CASE NEW."status" WHEN 'PENDING' THEN 'REQUEST_CREATED' WHEN 'APPROVED' THEN 'REQUEST_APPROVED'
                                WHEN 'REJECTED' THEN 'REQUEST_REJECTED' WHEN 'CANCELLED' THEN 'REQUEST_CANCELLED'
                                ELSE 'REQUEST_EXPIRED' END;
    IF NOT EXISTS (SELECT 1 FROM public."FinancialPermissionEvent" e
                    WHERE e."requestId" = NEW."id" AND e."eventType" = v_type AND e."createdAt" = transaction_timestamp()) THEN
      RAISE EXCEPTION 'request % change to % committed without its governance event', NEW."id", NEW."status" USING ERRCODE = 'FG090';
    END IF;
  ELSE
    v_type := CASE NEW."status" WHEN 'ACTIVE' THEN 'ASSIGNMENT_GRANTED' ELSE 'ASSIGNMENT_REVOKED' END;
    IF NOT EXISTS (SELECT 1 FROM public."FinancialPermissionEvent" e
                    WHERE e."assignmentId" = NEW."id" AND e."eventType" = v_type AND e."createdAt" = transaction_timestamp()) THEN
      RAISE EXCEPTION 'assignment % change to % committed without its governance event', NEW."id", NEW."status" USING ERRCODE = 'FG090';
    END IF;
  END IF;
  RETURN NULL;
END
$fn$;

CREATE TRIGGER "financial_permission_request_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "FinancialPermissionRequest"
  FOR EACH ROW EXECUTE FUNCTION "billing"."fin_gov_request_guard"();
CREATE TRIGGER "financial_permission_request_truncate"
  BEFORE TRUNCATE ON "FinancialPermissionRequest"
  FOR EACH STATEMENT EXECUTE FUNCTION "billing"."fin_gov_truncate_guard"();
CREATE CONSTRAINT TRIGGER "financial_permission_request_event_required"
  AFTER INSERT OR UPDATE OF "status" ON "FinancialPermissionRequest"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "billing"."fin_gov_event_required"();

CREATE TRIGGER "financial_permission_assignment_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "FinancialPermissionAssignment"
  FOR EACH ROW EXECUTE FUNCTION "billing"."fin_gov_assignment_guard"();
CREATE TRIGGER "financial_permission_assignment_truncate"
  BEFORE TRUNCATE ON "FinancialPermissionAssignment"
  FOR EACH STATEMENT EXECUTE FUNCTION "billing"."fin_gov_truncate_guard"();
CREATE CONSTRAINT TRIGGER "financial_permission_assignment_event_required"
  AFTER INSERT OR UPDATE OF "status" ON "FinancialPermissionAssignment"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "billing"."fin_gov_event_required"();

CREATE TRIGGER "financial_permission_event_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "FinancialPermissionEvent"
  FOR EACH ROW EXECUTE FUNCTION "billing"."fin_gov_event_guard"();
CREATE TRIGGER "financial_permission_event_truncate"
  BEFORE TRUNCATE ON "FinancialPermissionEvent"
  FOR EACH STATEMENT EXECUTE FUNCTION "billing"."fin_gov_truncate_guard"();

REVOKE ALL ON FUNCTION "billing"."fin_gov_request_guard"() FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_assignment_guard"() FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_event_guard"() FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_truncate_guard"() FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_event_required"() FROM PUBLIC;

-- ============================ D. table privileges =============================
REVOKE ALL ON "FinancialPermissionPolicy", "FinancialPermissionRequest",
              "FinancialPermissionAssignment", "FinancialPermissionEvent" FROM PUBLIC;

-- D1. Governance owner: exactly what the workflow functions touch. Column-scoped
--     reads on the identity tables (never credential columns); no ledger, MFA,
--     step-up issuance/consumption or financial-audit privilege.
GRANT SELECT ("id", "status", "deletedAt", "mfaEnabled") ON "User" TO telvyn_fin_gov;
GRANT SELECT ("id", "type", "status", "deletedAt") ON "Tenant" TO telvyn_fin_gov;
GRANT SELECT ("id", "userId", "tenantId", "status", "deletedAt") ON "Membership" TO telvyn_fin_gov;
GRANT SELECT ("id", "userId", "revokedAt", "expiresAt") ON "Session" TO telvyn_fin_gov;
GRANT SELECT ("id", "userId", "sessionId", "tenantId", "purpose", "consumedAt") ON "StepUpGrant" TO telvyn_fin_gov;
GRANT SELECT ("id", "key") ON "Permission" TO telvyn_fin_gov;
GRANT SELECT ON "FinancialPermissionPolicy" TO telvyn_fin_gov;
GRANT SELECT, INSERT, UPDATE ON "FinancialPermissionRequest" TO telvyn_fin_gov;
GRANT SELECT, INSERT, UPDATE ON "FinancialPermissionAssignment" TO telvyn_fin_gov;
GRANT SELECT, INSERT ON "FinancialPermissionEvent" TO telvyn_fin_gov;
GRANT USAGE ON SCHEMA "billing" TO telvyn_fin_gov;

-- D2. Financial runtime: read-only on governance state (list endpoints); every
--     write goes through the definer functions (section F).
GRANT SELECT ON "FinancialPermissionPolicy", "FinancialPermissionRequest",
                "FinancialPermissionAssignment", "FinancialPermissionEvent" TO telvyn_finance;

-- D3. General runtime: only the three columns the API TenantGuard needs to
--     compute effective authority. No request / event / policy access.
GRANT SELECT ("id", "membershipId", "permissionKey", "status") ON "FinancialPermissionAssignment" TO telvyn_app;

-- D4. Ledger function owner: reads ACTIVE assignments for the effective-authority
--     helper (column-scoped, like its other authority reads).
GRANT SELECT ("membershipId", "permissionKey", "status") ON "FinancialPermissionAssignment" TO telvyn_ledger_fn;

-- ============================ E. effective authority ==========================
-- E1. billing.* keys come ONLY from an ACTIVE assignment of a live, MFA-enabled
--     user in an ACTIVE membership of an ACTIVE tenant. Any other key keeps the
--     role path. Every SQL caller (financial read scope, transition BL002,
--     ledger_context_authorize, provisioning BP002 below) resolves through here.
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
     WHERE a."status" = 'ACTIVE' AND a."permissionKey" = p_key
       AND m."tenantId" = p_tenant_id AND m."userId" = p_user_id
       AND m."status" = 'ACTIVE' AND m."deletedAt" IS NULL
       AND u."status" = 'ACTIVE' AND u."deletedAt" IS NULL AND u."mfaEnabled"
       AND t."status" = 'ACTIVE' AND t."deletedAt" IS NULL)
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

-- E2. Provisioning BP002 previously duplicated the role join inline; it now
--     resolves 'billing.account.provision' through the governed helper. Every
--     other line of the S5 body is unchanged.
CREATE OR REPLACE FUNCTION "billing"."billing_account_provision"(
    p_actor_user_id    uuid,
    p_actor_tenant_id  uuid,
    p_step_up_grant_id uuid,
    p_target_tenant_id uuid,
    p_currency         public."Currency",
    p_label            text,
    p_is_default       boolean,
    p_number_suffix    text,
    p_provisioning_key text,
    p_fingerprint      text)
  RETURNS TABLE (billing_account_id uuid, ledger_account_id uuid, account_number text, label text,
                 currency public."Currency", is_default boolean, created_at timestamptz, replayed boolean)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_ex      record;
  v_id      uuid;
  v_created timestamptz;
  v_number  text;
  v_ledger  uuid;
BEGIN
  -- BP005 — arguments.
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_target_tenant_id IS NULL OR p_currency IS NULL OR p_label IS NULL OR p_is_default IS NULL
     OR p_number_suffix IS NULL OR p_provisioning_key IS NULL OR p_fingerprint IS NULL THEN
    RAISE EXCEPTION 'billing_account_provision: all arguments are required' USING ERRCODE = 'BP005';
  END IF;
  IF p_label <> btrim(p_label) OR p_label = '' OR char_length(p_label) > 100 OR p_label ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'billing_account_provision: invalid label' USING ERRCODE = 'BP005';
  END IF;
  IF p_number_suffix !~ '^[23456789ABCDEFGHJKMNPQRSTVWXYZ]{12}$'
     OR p_provisioning_key !~ '^[A-Za-z0-9._:-]{16,128}$'
     OR p_fingerprint !~ '^v1:[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'billing_account_provision: invalid number suffix, key or fingerprint' USING ERRCODE = 'BP005';
  END IF;

  -- BP001 — platform authority: active MFA user, active membership, active PLATFORM tenant.
  IF NOT EXISTS (
    SELECT 1
      FROM public."Tenant" t
      JOIN public."Membership" m ON m."tenantId" = t."id"
      JOIN public."User" u ON u."id" = m."userId"
     WHERE t."id" = p_actor_tenant_id AND t."type" = 'PLATFORM' AND t."status" = 'ACTIVE' AND t."deletedAt" IS NULL
       AND m."userId" = p_actor_user_id AND m."status" = 'ACTIVE' AND m."deletedAt" IS NULL
       AND u."status" = 'ACTIVE' AND u."deletedAt" IS NULL AND u."mfaEnabled"
  ) THEN
    RAISE EXCEPTION 'billing_account_provision: platform authority required' USING ERRCODE = 'BP001';
  END IF;

  -- BP002 — the explicit permission through an ACTIVE governed assignment (13-3B).
  IF NOT "billing"."billing_account_actor_has_permission"(p_actor_user_id, p_actor_tenant_id, 'billing.account.provision') THEN
    RAISE EXCEPTION 'billing_account_provision: permission billing.account.provision required' USING ERRCODE = 'BP002';
  END IF;

  -- BP003 — the step-up grant was consumed by THIS transaction (StepUpService.consume
  -- stamps consumedAt = now() = transaction_timestamp()), for this purpose and actor.
  IF NOT EXISTS (
    SELECT 1 FROM public."StepUpGrant" g
     WHERE g."id" = p_step_up_grant_id
       AND g."userId" = p_actor_user_id
       AND g."tenantId" = p_actor_tenant_id
       AND g."purpose" = 'billing_account.provision'
       AND g."consumedAt" = transaction_timestamp()
  ) THEN
    RAISE EXCEPTION 'billing_account_provision: a step-up grant consumed in this transaction is required'
      USING ERRCODE = 'BP003';
  END IF;

  -- BP004 — target tenant.
  IF NOT EXISTS (
    SELECT 1 FROM public."Tenant" t
     WHERE t."id" = p_target_tenant_id AND t."type" IN ('CUSTOMER', 'RESELLER')
       AND t."status" = 'ACTIVE' AND t."deletedAt" IS NULL
  ) THEN
    RAISE EXCEPTION 'billing_account_provision: target tenant is not an active CUSTOMER or RESELLER tenant'
      USING ERRCODE = 'BP004';
  END IF;

  -- Replay / reuse check (fast path).
  SELECT b."id", b."provisioningFingerprint", b."provisionedByUserId", b."accountNumber", b."label",
         b."currency", b."isDefault", b."createdAt"
    INTO v_ex
    FROM public."BillingAccount" b
   WHERE b."tenantId" = p_target_tenant_id AND b."provisioningKey" = p_provisioning_key;
  IF NOT FOUND THEN
    v_number := 'BA-' || to_char(transaction_timestamp() AT TIME ZONE 'UTC', 'YYYY') || '-' || p_number_suffix;
    INSERT INTO public."BillingAccount"
      ("tenantId", "accountNumber", "label", "currency", "mode", "isDefault",
       "provisioningKey", "provisioningFingerprint", "provisionedByUserId", "updatedAt")
    VALUES (p_target_tenant_id, v_number, p_label, p_currency, 'PREPAID', p_is_default,
            p_provisioning_key, p_fingerprint, p_actor_user_id, transaction_timestamp())
    ON CONFLICT DO NOTHING
    RETURNING "id", "createdAt" INTO v_id, v_created;

    IF v_id IS NOT NULL THEN
      v_ledger := "billing"."ledger_account_open"(v_id, p_target_tenant_id, p_currency, 'customer_funds');
      RETURN QUERY SELECT v_id, v_ledger, v_number, p_label, p_currency, p_is_default, v_created, false;
      RETURN;
    END IF;

    -- Nothing inserted: classify the conflict (the same key may have just committed).
    SELECT b."id", b."provisioningFingerprint", b."provisionedByUserId", b."accountNumber", b."label",
           b."currency", b."isDefault", b."createdAt"
      INTO v_ex
      FROM public."BillingAccount" b
     WHERE b."tenantId" = p_target_tenant_id AND b."provisioningKey" = p_provisioning_key;
    IF NOT FOUND THEN
      IF EXISTS (SELECT 1 FROM public."BillingAccount" b WHERE b."accountNumber" = v_number) THEN
        RAISE EXCEPTION 'billing_account_provision: account number collision' USING ERRCODE = 'BP007';
      END IF;
      RAISE EXCEPTION 'billing_account_provision: conflicts with an existing open account (label or default)'
        USING ERRCODE = 'BP008';
    END IF;
  END IF;

  -- The key exists: replay only the identical request by the same actor.
  IF v_ex."provisioningFingerprint" <> p_fingerprint
     OR v_ex."provisionedByUserId" IS DISTINCT FROM p_actor_user_id THEN
    RAISE EXCEPTION 'billing_account_provision: idempotency key already used for a different request'
      USING ERRCODE = 'BP006';
  END IF;
  SELECT a."id" INTO v_ledger
    FROM public."LedgerAccount" a
   WHERE a."billingAccountId" = v_ex."id" AND split_part(a."code", ':', 1) = 'customer_funds';
  RETURN QUERY SELECT v_ex."id", v_ledger, v_ex."accountNumber", v_ex."label", v_ex."currency",
                      v_ex."isDefault", v_ex."createdAt", true;
END
$fn$;

RESET ROLE;
REVOKE CREATE ON SCHEMA "billing" FROM telvyn_ledger_fn;

-- ============================ F. governance functions (owner telvyn_fin_gov) ==
GRANT CREATE ON SCHEMA "billing" TO telvyn_fin_gov;
SET LOCAL ROLE telvyn_fin_gov;

-- F1. Actor check shared by every workflow entry point. Raises:
--   FG001 not an active, MFA-enabled member of an ACTIVE PLATFORM tenant;
--   FG002 no ACTIVE assignment of the required governance key;
--   FG003 no step-up grant for THIS purpose / user / tenant / live session that
--         was consumed in THIS transaction (reused, expired, other-session or
--         other-purpose grants all fail here).
-- Returns the actor's membership id.
CREATE FUNCTION "billing"."fin_gov_actor_check"(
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
       AND s."userId" = p_user_id AND s."revokedAt" IS NULL AND s."expiresAt" > transaction_timestamp()) THEN
    RAISE EXCEPTION 'a fresh % step-up consumed in this transaction is required', p_purpose USING ERRCODE = 'FG003';
  END IF;
  RETURN v_membership;
END
$fn$;

-- F2. Shared: is this membership a valid SUBJECT for this policy key right now?
CREATE FUNCTION "billing"."fin_gov_subject_valid"(p_membership_id uuid, p_key text)
  RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT EXISTS (
    SELECT 1
      FROM public."Membership" m
      JOIN public."User" u ON u."id" = m."userId"
      JOIN public."Tenant" t ON t."id" = m."tenantId"
      JOIN public."FinancialPermissionPolicy" pol ON pol."permissionKey" = p_key
     WHERE m."id" = p_membership_id AND m."status" = 'ACTIVE' AND m."deletedAt" IS NULL
       AND u."status" = 'ACTIVE' AND u."deletedAt" IS NULL AND u."mfaEnabled"
       AND t."status" = 'ACTIVE' AND t."deletedAt" IS NULL
       AND t."type" = ANY (pol."allowedTenantTypes"))
$fn$;

-- F3. Shared: expire one locked PENDING request (system outcome, never raises).
CREATE FUNCTION "billing"."fin_gov_expire_locked"(p_request_id uuid)
  RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  q record;
BEGIN
  UPDATE public."FinancialPermissionRequest"
     SET "status" = 'EXPIRED', "decidedAt" = transaction_timestamp(), "updatedAt" = transaction_timestamp()
   WHERE "id" = p_request_id AND "status" = 'PENDING'
  RETURNING "id", "permissionKey", "subjectMembershipId" INTO q;
  IF FOUND THEN
    INSERT INTO public."FinancialPermissionEvent"
      ("eventType", "requestId", "actorKind", "permissionKey", "subjectMembershipId", "reasonCode")
    VALUES ('REQUEST_EXPIRED', q."id", 'SYSTEM', q."permissionKey", q."subjectMembershipId", 'REQUEST_TTL_ELAPSED');
  END IF;
END
$fn$;

-- F4. Maker: submit a request (purpose financial_permission.request).
CREATE FUNCTION "billing"."fin_gov_request_create"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid,
    p_subject_membership_id uuid, p_permission_key text, p_reason_code text, p_justification text,
    p_idempotency_key text)
  RETURNS TABLE (request_id uuid, status text, details_hash text, expires_at timestamptz, replayed boolean)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_actor_m  uuid;
  v_subject  record;
  v_perm     uuid;
  v_pol      record;
  v_id       uuid := uuidv7();
  v_expires  timestamptz := transaction_timestamp() + interval '24 hours';
  v_hash     text;
  v_ex       record;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_session_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_subject_membership_id IS NULL OR p_permission_key IS NULL OR p_reason_code IS NULL
     OR p_justification IS NULL OR p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'all arguments are required' USING ERRCODE = 'FG005';
  END IF;
  v_actor_m := "billing"."fin_gov_actor_check"(p_actor_user_id, p_actor_tenant_id, p_session_id, p_step_up_grant_id,
                                               'financial_permission.request', 'billing.governance.request');

  SELECT p."id" INTO v_perm FROM public."Permission" p WHERE p."key" = p_permission_key;
  SELECT * INTO v_pol FROM public."FinancialPermissionPolicy" WHERE "permissionKey" = p_permission_key;
  IF NOT FOUND OR v_perm IS NULL OR v_pol."grantPath" <> 'GOVERNED' THEN
    RAISE EXCEPTION 'permission % is not grantable through maker-checker', p_permission_key USING ERRCODE = 'FG010';
  END IF;

  SELECT m."id", m."userId", m."tenantId" INTO v_subject FROM public."Membership" m WHERE m."id" = p_subject_membership_id;
  IF NOT FOUND OR NOT "billing"."fin_gov_subject_valid"(p_subject_membership_id, p_permission_key) THEN
    RAISE EXCEPTION 'subject membership is not eligible for %', p_permission_key USING ERRCODE = 'FG011';
  END IF;
  IF v_subject."userId" = p_actor_user_id THEN
    RAISE EXCEPTION 'a requester cannot request financial authority for themselves' USING ERRCODE = 'FG020';
  END IF;

  -- Idempotent replay: same requester + key and identical binding returns the original.
  SELECT q.* INTO v_ex FROM public."FinancialPermissionRequest" q
   WHERE q."requesterUserId" = p_actor_user_id AND q."idempotencyKey" = p_idempotency_key;
  IF FOUND THEN
    IF v_ex."subjectMembershipId" <> p_subject_membership_id OR v_ex."permissionKey" <> p_permission_key
       OR v_ex."reasonCode" <> p_reason_code OR v_ex."justification" <> p_justification
       OR v_ex."requesterTenantId" <> p_actor_tenant_id THEN
      RAISE EXCEPTION 'idempotency key already used for a different request' USING ERRCODE = 'FG006';
    END IF;
    RETURN QUERY SELECT v_ex."id", v_ex."status", v_ex."detailsHash", v_ex."expiresAt", true;
    RETURN;
  END IF;

  IF EXISTS (SELECT 1 FROM public."FinancialPermissionAssignment" a
              WHERE a."membershipId" = p_subject_membership_id AND a."permissionKey" = p_permission_key AND a."status" = 'ACTIVE') THEN
    RAISE EXCEPTION 'the subject already holds %', p_permission_key USING ERRCODE = 'FG012';
  END IF;

  v_hash := 'v1:' || encode(sha256(convert_to(jsonb_build_object(
              'id', v_id, 'requesterUserId', p_actor_user_id, 'requesterTenantId', p_actor_tenant_id,
              'subjectMembershipId', p_subject_membership_id, 'subjectUserId', v_subject."userId",
              'subjectTenantId', v_subject."tenantId", 'permissionKey', p_permission_key,
              'reasonCode', p_reason_code, 'justification', p_justification,
              'expiresAt', v_expires)::text, 'UTF8')), 'hex');

  BEGIN
    INSERT INTO public."FinancialPermissionRequest"
      ("id", "requesterUserId", "requesterTenantId", "requesterMembershipId", "requestStepUpGrantId",
       "subjectMembershipId", "subjectUserId", "subjectTenantId", "permissionId", "permissionKey",
       "reasonCode", "justification", "idempotencyKey", "detailsHash", "expiresAt")
    VALUES (v_id, p_actor_user_id, p_actor_tenant_id, v_actor_m, p_step_up_grant_id,
            p_subject_membership_id, v_subject."userId", v_subject."tenantId", v_perm, p_permission_key,
            p_reason_code, p_justification, p_idempotency_key, v_hash, v_expires);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'a pending request already exists for this subject and permission, or the key/grant was reused'
      USING ERRCODE = 'FG013';
  END;
  INSERT INTO public."FinancialPermissionEvent"
    ("eventType", "requestId", "actorKind", "actorUserId", "actorTenantId", "stepUpGrantId",
     "permissionKey", "subjectMembershipId", "reasonCode", "details")
  VALUES ('REQUEST_CREATED', v_id, 'USER', p_actor_user_id, p_actor_tenant_id, p_step_up_grant_id,
          p_permission_key, p_subject_membership_id, p_reason_code,
          jsonb_build_object('detailsHash', v_hash, 'expiresAt', v_expires, 'subjectTenantId', v_subject."tenantId"));
  RETURN QUERY SELECT v_id, 'PENDING'::text, v_hash, v_expires, false;
END
$fn$;

-- F5. Checker: approve (purpose financial_permission.approve). The checker states
--     the detailsHash they reviewed; any other binding is refused as stale.
CREATE FUNCTION "billing"."fin_gov_request_approve"(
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

-- F6. Checker: reject (purpose financial_permission.reject).
CREATE FUNCTION "billing"."fin_gov_request_reject"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid,
    p_request_id uuid, p_reason_code text)
  RETURNS TABLE (request_id uuid, status text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_actor_m uuid;
  q         public."FinancialPermissionRequest"%ROWTYPE;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_session_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_request_id IS NULL OR p_reason_code IS NULL THEN
    RAISE EXCEPTION 'all arguments are required' USING ERRCODE = 'FG005';
  END IF;
  v_actor_m := "billing"."fin_gov_actor_check"(p_actor_user_id, p_actor_tenant_id, p_session_id, p_step_up_grant_id,
                                               'financial_permission.reject', 'billing.governance.approve');
  SELECT * INTO q FROM public."FinancialPermissionRequest" r WHERE r."id" = p_request_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'request not found' USING ERRCODE = 'FG014';
  END IF;
  IF q."status" <> 'PENDING' THEN
    RAISE EXCEPTION 'request is already %', q."status" USING ERRCODE = 'FG015';
  END IF;
  IF q."expiresAt" <= transaction_timestamp() THEN
    PERFORM "billing"."fin_gov_expire_locked"(q."id");
    RETURN QUERY SELECT q."id", 'EXPIRED'::text;
    RETURN;
  END IF;
  IF p_actor_user_id = q."requesterUserId" OR p_actor_user_id = q."subjectUserId" THEN
    RAISE EXCEPTION 'the checker must differ from the requester and the subject' USING ERRCODE = 'FG020';
  END IF;
  UPDATE public."FinancialPermissionRequest"
     SET "status" = 'REJECTED', "decidedByUserId" = p_actor_user_id, "decidedByMembershipId" = v_actor_m,
         "decisionStepUpGrantId" = p_step_up_grant_id, "decisionReasonCode" = p_reason_code,
         "decidedAt" = transaction_timestamp(), "updatedAt" = transaction_timestamp()
   WHERE "id" = q."id";
  INSERT INTO public."FinancialPermissionEvent"
    ("eventType", "requestId", "actorKind", "actorUserId", "actorTenantId", "stepUpGrantId",
     "permissionKey", "subjectMembershipId", "reasonCode")
  VALUES ('REQUEST_REJECTED', q."id", 'USER', p_actor_user_id, p_actor_tenant_id, p_step_up_grant_id,
          q."permissionKey", q."subjectMembershipId", p_reason_code);
  RETURN QUERY SELECT q."id", 'REJECTED'::text;
END
$fn$;

-- F7. Maker: cancel own pending request (purpose financial_permission.cancel).
CREATE FUNCTION "billing"."fin_gov_request_cancel"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid,
    p_request_id uuid)
  RETURNS TABLE (request_id uuid, status text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_actor_m uuid;
  q         public."FinancialPermissionRequest"%ROWTYPE;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_session_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_request_id IS NULL THEN
    RAISE EXCEPTION 'all arguments are required' USING ERRCODE = 'FG005';
  END IF;
  v_actor_m := "billing"."fin_gov_actor_check"(p_actor_user_id, p_actor_tenant_id, p_session_id, p_step_up_grant_id,
                                               'financial_permission.cancel', 'billing.governance.request');
  SELECT * INTO q FROM public."FinancialPermissionRequest" r WHERE r."id" = p_request_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'request not found' USING ERRCODE = 'FG014';
  END IF;
  IF q."requesterUserId" <> p_actor_user_id THEN
    RAISE EXCEPTION 'only the requester may cancel a request' USING ERRCODE = 'FG023';
  END IF;
  IF q."status" <> 'PENDING' THEN
    RAISE EXCEPTION 'request is already %', q."status" USING ERRCODE = 'FG015';
  END IF;
  IF q."expiresAt" <= transaction_timestamp() THEN
    PERFORM "billing"."fin_gov_expire_locked"(q."id");
    RETURN QUERY SELECT q."id", 'EXPIRED'::text;
    RETURN;
  END IF;
  UPDATE public."FinancialPermissionRequest"
     SET "status" = 'CANCELLED', "decidedByUserId" = p_actor_user_id, "decidedByMembershipId" = v_actor_m,
         "decisionStepUpGrantId" = p_step_up_grant_id, "decidedAt" = transaction_timestamp(),
         "updatedAt" = transaction_timestamp()
   WHERE "id" = q."id";
  INSERT INTO public."FinancialPermissionEvent"
    ("eventType", "requestId", "actorKind", "actorUserId", "actorTenantId", "stepUpGrantId",
     "permissionKey", "subjectMembershipId")
  VALUES ('REQUEST_CANCELLED', q."id", 'USER', p_actor_user_id, p_actor_tenant_id, p_step_up_grant_id,
          q."permissionKey", q."subjectMembershipId");
  RETURN QUERY SELECT q."id", 'CANCELLED'::text;
END
$fn$;

-- F8. Emergency revocation: a single authorized actor (billing.governance.revoke,
--     purpose financial_permission.revoke) removes authority immediately.
CREATE FUNCTION "billing"."fin_gov_assignment_revoke"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid,
    p_assignment_id uuid, p_reason_code text)
  RETURNS TABLE (assignment_id uuid, status text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_actor_m uuid;
  a         public."FinancialPermissionAssignment"%ROWTYPE;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_session_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_assignment_id IS NULL OR p_reason_code IS NULL THEN
    RAISE EXCEPTION 'all arguments are required' USING ERRCODE = 'FG005';
  END IF;
  v_actor_m := "billing"."fin_gov_actor_check"(p_actor_user_id, p_actor_tenant_id, p_session_id, p_step_up_grant_id,
                                               'financial_permission.revoke', 'billing.governance.revoke');
  SELECT * INTO a FROM public."FinancialPermissionAssignment" x WHERE x."id" = p_assignment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'assignment not found' USING ERRCODE = 'FG014';
  END IF;
  IF a."status" <> 'ACTIVE' THEN
    RAISE EXCEPTION 'assignment is already %', a."status" USING ERRCODE = 'FG015';
  END IF;
  UPDATE public."FinancialPermissionAssignment"
     SET "status" = 'REVOKED', "revokedAt" = transaction_timestamp(), "revokedByUserId" = p_actor_user_id,
         "revocationKind" = 'MANUAL', "revocationReasonCode" = p_reason_code, "updatedAt" = transaction_timestamp()
   WHERE "id" = a."id";
  INSERT INTO public."FinancialPermissionEvent"
    ("eventType", "requestId", "assignmentId", "actorKind", "actorUserId", "actorTenantId", "stepUpGrantId",
     "permissionKey", "subjectMembershipId", "reasonCode", "details")
  VALUES ('ASSIGNMENT_REVOKED', a."requestId", a."id", 'USER', p_actor_user_id, p_actor_tenant_id, p_step_up_grant_id,
          a."permissionKey", a."membershipId", p_reason_code, jsonb_build_object('revocationKind', 'MANUAL', 'kind', a."kind"));
  RETURN QUERY SELECT a."id", 'REVOKED'::text;
END
$fn$;

-- F9. System expiry sweep (idempotent, bounded, skip-locked).
CREATE FUNCTION "billing"."fin_gov_expire_due"(p_limit integer)
  RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_id uuid;
  n    integer := 0;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RAISE EXCEPTION 'limit must be between 1 and 1000' USING ERRCODE = 'FG005';
  END IF;
  FOR v_id IN
    SELECT r."id" FROM public."FinancialPermissionRequest" r
     WHERE r."status" = 'PENDING' AND r."expiresAt" <= transaction_timestamp()
     ORDER BY r."expiresAt", r."id"
     LIMIT p_limit
     FOR UPDATE SKIP LOCKED
  LOOP
    PERFORM "billing"."fin_gov_expire_locked"(v_id);
    n := n + 1;
  END LOOP;
  RETURN n;
END
$fn$;

-- F10. Automatic revocation when the holder stops qualifying (membership leaves
--      ACTIVE / is soft-deleted; user leaves ACTIVE / is soft-deleted / disables
--      MFA). Never restored automatically: a new governed request is required.
CREATE FUNCTION "billing"."fin_gov_revoke_for"(p_membership_ids uuid[], p_kind text)
  RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  a record;
BEGIN
  FOR a IN
    UPDATE public."FinancialPermissionAssignment"
       SET "status" = 'REVOKED', "revokedAt" = transaction_timestamp(), "revocationKind" = p_kind,
           "updatedAt" = transaction_timestamp()
     WHERE "membershipId" = ANY (p_membership_ids) AND "status" = 'ACTIVE'
    RETURNING "id", "requestId", "permissionKey", "membershipId", "kind"
  LOOP
    INSERT INTO public."FinancialPermissionEvent"
      ("eventType", "requestId", "assignmentId", "actorKind", "permissionKey", "subjectMembershipId", "reasonCode", "details")
    VALUES ('ASSIGNMENT_REVOKED', a."requestId", a."id", 'SYSTEM', a."permissionKey", a."membershipId", p_kind,
            jsonb_build_object('revocationKind', p_kind, 'kind', a."kind"));
  END LOOP;
END
$fn$;

CREATE FUNCTION "billing"."fin_gov_membership_revoke_trg"() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF NEW."status" <> 'ACTIVE' OR NEW."deletedAt" IS NOT NULL THEN
    PERFORM "billing"."fin_gov_revoke_for"(ARRAY[NEW."id"], 'MEMBERSHIP_INACTIVE');
  END IF;
  RETURN NULL;
END
$fn$;

CREATE FUNCTION "billing"."fin_gov_user_revoke_trg"() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_ids uuid[];
BEGIN
  IF NEW."status" <> 'ACTIVE' OR NEW."deletedAt" IS NOT NULL OR NOT NEW."mfaEnabled" THEN
    SELECT array_agg(m."id") INTO v_ids FROM public."Membership" m WHERE m."userId" = NEW."id";
    IF v_ids IS NOT NULL THEN
      PERFORM "billing"."fin_gov_revoke_for"(v_ids,
        CASE WHEN NEW."status" = 'ACTIVE' AND NEW."deletedAt" IS NULL THEN 'MFA_DISABLED' ELSE 'USER_INACTIVE' END);
    END IF;
  END IF;
  RETURN NULL;
END
$fn$;

RESET ROLE;
REVOKE CREATE ON SCHEMA "billing" FROM telvyn_fin_gov;

CREATE TRIGGER "financial_permission_membership_revoke"
  AFTER UPDATE OF "status", "deletedAt" ON "Membership"
  FOR EACH ROW EXECUTE FUNCTION "billing"."fin_gov_membership_revoke_trg"();
CREATE TRIGGER "financial_permission_user_revoke"
  AFTER UPDATE OF "status", "deletedAt", "mfaEnabled" ON "User"
  FOR EACH ROW EXECUTE FUNCTION "billing"."fin_gov_user_revoke_trg"();

-- ============================ G. function ACLs ================================
REVOKE ALL ON FUNCTION "billing"."fin_gov_actor_check"(uuid, uuid, uuid, uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_subject_valid"(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_expire_locked"(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_revoke_for"(uuid[], text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_membership_revoke_trg"() FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_user_revoke_trg"() FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_request_create"(uuid, uuid, uuid, uuid, uuid, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_request_approve"(uuid, uuid, uuid, uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_request_reject"(uuid, uuid, uuid, uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_request_cancel"(uuid, uuid, uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_assignment_revoke"(uuid, uuid, uuid, uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_expire_due"(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "billing"."fin_gov_request_create"(uuid, uuid, uuid, uuid, uuid, text, text, text, text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."fin_gov_request_approve"(uuid, uuid, uuid, uuid, uuid, text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."fin_gov_request_reject"(uuid, uuid, uuid, uuid, uuid, text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."fin_gov_request_cancel"(uuid, uuid, uuid, uuid, uuid) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."fin_gov_assignment_revoke"(uuid, uuid, uuid, uuid, uuid, text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."fin_gov_expire_due"(integer) TO telvyn_finance;
