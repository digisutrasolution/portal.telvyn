-- Phase 13-3A — financial trust-boundary remediation (ADR-0023 TB-R1..TB-R12).
--
-- Resolves the S9 activation findings for the GENERAL runtime role:
--   FIN-TRUST-001  telvyn_app could post to the ledger directly (no audit);
--   FIN-TRUST-002  telvyn_app could manufacture step-up grants;
--   FIN-TRUST-003  telvyn_app could grant itself financial authority / MFA state.
--
-- Three runtime identities (created by scripts/db/trust-roles-bootstrap.sql, never
-- here): telvyn_app (general), telvyn_authn (MFA state + step-up issuance),
-- telvyn_finance (financial execution). This migration:
--   A. asserts those identities exist and are restricted (fail closed);
--   B. adds the owner-only operation catalogue (EMPTY) and the single-use,
--      same-transaction LedgerPostingAuthorization;
--   C. guard triggers: protected financial authority (billing.* keys) is
--      owner-only; MFA state is telvyn_authn-only; step-up issuance is
--      telvyn_authn-only, consumption telvyn_finance-only; financial audit is
--      telvyn_finance-only — independent of table grants;
--   D. ledger_context_authorize v2 (catalogue-keyed, records an authorization),
--      ledger_post requires that authorization (LG040), and a deferred
--      constraint refuses COMMIT of a posting without an ALLOWED audit (LG041);
--   E. moves every financial EXECUTE / step-up / audit privilege off telvyn_app.
--
-- No catalogue row, no posting operation, no permission assignment and no
-- accounting treatment is added. No existing row is modified or deleted.
--
-- Runs as telvyn_migrator inside the ledger migration window
-- (scripts/db/ledger-migration-pre.sql: SET membership in telvyn_ledger_fn).

-- ============================ A. preconditions ================================
DO $$
DECLARE
  v_name text;
  r pg_roles%ROWTYPE;
BEGIN
  FOREACH v_name IN ARRAY ARRAY['telvyn_app', 'telvyn_authn', 'telvyn_finance'] LOOP
    SELECT * INTO r FROM pg_roles WHERE rolname = v_name;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'runtime identity % is missing — run scripts/db/trust-roles-bootstrap.sql first', v_name;
    END IF;
    IF r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolbypassrls OR r.rolreplication OR NOT r.rolcanlogin THEN
      RAISE EXCEPTION 'runtime identity % has unexpected attributes', v_name;
    END IF;
  END LOOP;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members m
      JOIN pg_roles child ON child.oid = m.member
      JOIN pg_roles parent ON parent.oid = m.roleid
     WHERE child.rolname IN ('telvyn_app', 'telvyn_authn', 'telvyn_finance')
        OR parent.rolname IN ('telvyn_app', 'telvyn_authn', 'telvyn_finance')) THEN
    RAISE EXCEPTION 'a runtime identity holds or confers a role membership';
  END IF;
END
$$;

-- ============================ B. tables =======================================
-- B1. Operation catalogue (TB-R7). Owner-written only; EMPTY in every migration
--     until an operation (BA-11 entry) is approved.
CREATE TABLE "FinancialOperation" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "key" TEXT NOT NULL,
    "permission" TEXT NOT NULL,
    "actorScopes" TEXT[],
    "allowedStatuses" "BillingAccountStatus"[],
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
    "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
    "deletedAt" TIMESTAMPTZ(6),

    CONSTRAINT "FinancialOperation_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "FinancialOperation_key_key" ON "FinancialOperation"("key");
ALTER TABLE "FinancialOperation"
  ADD CONSTRAINT "FinancialOperation_key_chk"
    CHECK ("key" ~ '^[a-z][a-z0-9_.]{2,63}$' AND "key" <> 'ledger_context.mint'),
  ADD CONSTRAINT "FinancialOperation_permission_chk"
    CHECK ("permission" ~ '^billing\.[a-z_]+\.[a-z_]+$'),
  ADD CONSTRAINT "FinancialOperation_scopes_chk"
    CHECK ("actorScopes" IS NOT NULL AND cardinality("actorScopes") BETWEEN 1 AND 2
           AND array_position("actorScopes", NULL) IS NULL
           AND "actorScopes" <@ ARRAY['TENANT', 'PLATFORM']::text[]),
  ADD CONSTRAINT "FinancialOperation_statuses_chk"
    CHECK ("allowedStatuses" IS NOT NULL AND cardinality("allowedStatuses") >= 1
           AND array_position("allowedStatuses", NULL) IS NULL
           AND NOT ('CLOSED'::"BillingAccountStatus" = ANY ("allowedStatuses")));

-- B2. Single-use posting authorization (TB-R8), bound to the creating transaction.
CREATE TABLE "LedgerPostingAuthorization" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "transactionXid" xid8 NOT NULL,
    "operation" TEXT NOT NULL,
    "actorUserId" UUID NOT NULL,
    "actorTenantId" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "billingAccountId" UUID NOT NULL,
    "currency" "Currency" NOT NULL,
    "ledgerAccountIds" UUID[],
    "stepUpGrantId" UUID,
    "ledgerTransactionId" UUID,
    "consumedAt" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
    "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

    CONSTRAINT "LedgerPostingAuthorization_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "LedgerPostingAuthorization_operation_idx" ON "LedgerPostingAuthorization"("operation");
CREATE INDEX "LedgerPostingAuthorization_actorUserId_createdAt_idx" ON "LedgerPostingAuthorization"("actorUserId", "createdAt");
CREATE INDEX "LedgerPostingAuthorization_actorTenantId_idx" ON "LedgerPostingAuthorization"("actorTenantId");
CREATE INDEX "LedgerPostingAuthorization_tenantId_idx" ON "LedgerPostingAuthorization"("tenantId");
CREATE INDEX "LedgerPostingAuthorization_billingAccountId_createdAt_idx" ON "LedgerPostingAuthorization"("billingAccountId", "createdAt");
CREATE INDEX "LedgerPostingAuthorization_stepUpGrantId_idx" ON "LedgerPostingAuthorization"("stepUpGrantId");
CREATE INDEX "LedgerPostingAuthorization_ledgerTransactionId_idx" ON "LedgerPostingAuthorization"("ledgerTransactionId");
ALTER TABLE "LedgerPostingAuthorization"
  ADD CONSTRAINT "LedgerPostingAuthorization_operation_fkey" FOREIGN KEY ("operation") REFERENCES "FinancialOperation"("key") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "LedgerPostingAuthorization_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "LedgerPostingAuthorization_actorTenantId_fkey" FOREIGN KEY ("actorTenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "LedgerPostingAuthorization_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "LedgerPostingAuthorization_billingAccountId_tenantId_currency_fkey" FOREIGN KEY ("billingAccountId", "tenantId", "currency") REFERENCES "BillingAccount"("id", "tenantId", "currency") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "LedgerPostingAuthorization_stepUpGrantId_fkey" FOREIGN KEY ("stepUpGrantId") REFERENCES "StepUpGrant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "LedgerPostingAuthorization_ledgerTransactionId_fkey" FOREIGN KEY ("ledgerTransactionId") REFERENCES "LedgerTransaction"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "LedgerPostingAuthorization_accounts_chk"
    CHECK ("ledgerAccountIds" IS NOT NULL AND cardinality("ledgerAccountIds") >= 1
           AND array_position("ledgerAccountIds", NULL) IS NULL),
  ADD CONSTRAINT "LedgerPostingAuthorization_consumed_chk"
    CHECK (("consumedAt" IS NULL) = ("ledgerTransactionId" IS NULL));

-- ============================ C. guards =======================================
-- C0. "Owner" = the owning role of the table the trigger fires on (the schema
--     owner, telvyn_migrator): migrations, seed and E2E fixtures. A runtime
--     identity is never the owner and cannot SET ROLE to it. The checks are
--     inlined (SECURITY INVOKER triggers; runtime identities hold no EXECUTE on
--     helper functions, and a definer helper would change current_user).
--     Protected financial authority (TB-R3) = every permission key ~ '^billing\.'.

-- C1. Protected-authority guard (SQLSTATE AZ001..AZ005). Fires for every identity;
--     only the table owner passes. Removing authority (DELETE of an assignment)
--     stays allowed.
CREATE FUNCTION "billing"."protected_authority_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF pg_catalog.pg_get_userbyid((SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID)) = current_user THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME = 'Permission' THEN
    IF TG_OP IN ('UPDATE', 'DELETE') THEN
      IF OLD."key" ~ '^billing\.' THEN
        RAISE EXCEPTION 'protected financial permissions are managed by governance only' USING ERRCODE = 'AZ001';
      END IF;
    END IF;
    IF TG_OP IN ('INSERT', 'UPDATE') THEN
      IF NEW."key" ~ '^billing\.' THEN
        RAISE EXCEPTION 'protected financial permissions are managed by governance only' USING ERRCODE = 'AZ001';
      END IF;
    END IF;
  ELSIF TG_TABLE_NAME = 'RolePermission' THEN
    IF EXISTS (SELECT 1 FROM public."Permission" p
                WHERE p."id" = NEW."permissionId" AND p."key" ~ '^billing\.') THEN
      RAISE EXCEPTION 'a protected financial permission cannot be assigned to a role here' USING ERRCODE = 'AZ002';
    END IF;
  ELSIF TG_TABLE_NAME = 'MembershipRole' THEN
    IF EXISTS (SELECT 1 FROM public."RolePermission" rp
                 JOIN public."Permission" p ON p."id" = rp."permissionId"
                WHERE rp."roleId" = NEW."roleId" AND p."key" ~ '^billing\.') THEN
      RAISE EXCEPTION 'a role holding protected financial authority cannot be assigned here' USING ERRCODE = 'AZ003';
    END IF;
  ELSIF TG_TABLE_NAME = 'Role' THEN
    IF EXISTS (SELECT 1 FROM public."RolePermission" rp
                 JOIN public."Permission" p ON p."id" = rp."permissionId"
                WHERE rp."roleId" = OLD."id" AND p."key" ~ '^billing\.') THEN
      RAISE EXCEPTION 'a role holding protected financial authority is managed by governance only' USING ERRCODE = 'AZ004';
    END IF;
  ELSIF TG_TABLE_NAME = 'Membership' THEN
    IF NEW."userId" <> OLD."userId" OR NEW."tenantId" <> OLD."tenantId" THEN
      RAISE EXCEPTION 'membership identity is immutable' USING ERRCODE = 'AZ005';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER "protected_authority_guard" BEFORE INSERT OR UPDATE OR DELETE ON "Permission"
  FOR EACH ROW EXECUTE FUNCTION "billing"."protected_authority_guard"();
CREATE TRIGGER "protected_authority_guard" BEFORE INSERT OR UPDATE ON "RolePermission"
  FOR EACH ROW EXECUTE FUNCTION "billing"."protected_authority_guard"();
CREATE TRIGGER "protected_authority_guard" BEFORE INSERT OR UPDATE ON "MembershipRole"
  FOR EACH ROW EXECUTE FUNCTION "billing"."protected_authority_guard"();
CREATE TRIGGER "protected_authority_guard" BEFORE UPDATE ON "Role"
  FOR EACH ROW EXECUTE FUNCTION "billing"."protected_authority_guard"();
CREATE TRIGGER "protected_authority_guard" BEFORE UPDATE ON "Membership"
  FOR EACH ROW EXECUTE FUNCTION "billing"."protected_authority_guard"();

-- C2. MFA state guard (TB-R4, SQLSTATE AZ010): only telvyn_authn or the owner may
--     set or change the MFA columns of a User.
CREATE FUNCTION "billing"."user_mfa_state_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF current_user = 'telvyn_authn'
     OR pg_catalog.pg_get_userbyid((SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID)) = current_user THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."mfaEnabled" OR NEW."mfaSecretEnc" IS NOT NULL OR NEW."mfaLastTotpStep" IS NOT NULL THEN
      RAISE EXCEPTION 'MFA state is managed by the authentication-trust identity only' USING ERRCODE = 'AZ010';
    END IF;
  ELSIF NEW."mfaEnabled" IS DISTINCT FROM OLD."mfaEnabled"
     OR NEW."mfaSecretEnc" IS DISTINCT FROM OLD."mfaSecretEnc"
     OR NEW."mfaLastTotpStep" IS DISTINCT FROM OLD."mfaLastTotpStep" THEN
    RAISE EXCEPTION 'MFA state is managed by the authentication-trust identity only' USING ERRCODE = 'AZ010';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER "user_mfa_state_guard" BEFORE INSERT OR UPDATE ON "User"
  FOR EACH ROW EXECUTE FUNCTION "billing"."user_mfa_state_guard"();

-- C3. Writer-identity guard (SQLSTATE AZ011): the row may be written only by the
--     table owner or one of the identities named in the trigger arguments.
CREATE FUNCTION "billing"."trust_writer_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF NOT (current_user::text = ANY (TG_ARGV)
          OR pg_catalog.pg_get_userbyid((SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID)) = current_user) THEN
    RAISE EXCEPTION '% on % is reserved to a trusted identity', TG_OP, TG_TABLE_NAME USING ERRCODE = 'AZ011';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER "mfa_recovery_code_writer_guard" BEFORE INSERT OR UPDATE OR DELETE ON "MfaRecoveryCode"
  FOR EACH ROW EXECUTE FUNCTION "billing"."trust_writer_guard"('telvyn_authn');
CREATE TRIGGER "step_up_grant_issuer_guard" BEFORE INSERT ON "StepUpGrant"
  FOR EACH ROW EXECUTE FUNCTION "billing"."trust_writer_guard"('telvyn_authn');
CREATE TRIGGER "step_up_grant_consumer_guard" BEFORE UPDATE ON "StepUpGrant"
  FOR EACH ROW EXECUTE FUNCTION "billing"."trust_writer_guard"('telvyn_finance');
CREATE TRIGGER "financial_audit_event_writer_guard" BEFORE INSERT ON "FinancialAuditEvent"
  FOR EACH ROW EXECUTE FUNCTION "billing"."trust_writer_guard"('telvyn_finance');
CREATE TRIGGER "financial_operation_writer_guard" BEFORE INSERT OR UPDATE OR DELETE ON "FinancialOperation"
  FOR EACH ROW EXECUTE FUNCTION "billing"."trust_writer_guard"();

-- C4. Posting-authorization guard (SQLSTATE LP001..LP004). Created only by the
--     definer owner (authorize v2) or the schema owner; consumed exactly once by
--     ledger_post; never deleted. Binding columns are immutable; the transaction
--     id and timestamps come from the database.
CREATE FUNCTION "billing"."ledger_posting_authorization_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'posting authorizations are never deleted' USING ERRCODE = 'LP004';
  END IF;
  IF NOT (current_user = 'telvyn_ledger_fn'
          OR pg_catalog.pg_get_userbyid((SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID)) = current_user) THEN
    RAISE EXCEPTION 'posting authorizations are created and consumed by the ledger functions only' USING ERRCODE = 'LP001';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."consumedAt" IS NOT NULL OR NEW."ledgerTransactionId" IS NOT NULL THEN
      RAISE EXCEPTION 'a posting authorization cannot be created consumed' USING ERRCODE = 'LP002';
    END IF;
    NEW."transactionXid" := pg_current_xact_id();
    NEW."createdAt" := now();
    NEW."updatedAt" := now();
    RETURN NEW;
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."transactionXid" <> OLD."transactionXid"
     OR NEW."operation" <> OLD."operation" OR NEW."actorUserId" <> OLD."actorUserId"
     OR NEW."actorTenantId" <> OLD."actorTenantId" OR NEW."tenantId" <> OLD."tenantId"
     OR NEW."billingAccountId" <> OLD."billingAccountId" OR NEW."currency" <> OLD."currency"
     OR NEW."ledgerAccountIds" <> OLD."ledgerAccountIds"
     OR NEW."stepUpGrantId" IS DISTINCT FROM OLD."stepUpGrantId"
     OR NEW."createdAt" <> OLD."createdAt" THEN
    RAISE EXCEPTION 'posting authorization binding is immutable' USING ERRCODE = 'LP003';
  END IF;
  IF OLD."consumedAt" IS NOT NULL OR NEW."consumedAt" IS NULL THEN
    RAISE EXCEPTION 'a posting authorization is single-use' USING ERRCODE = 'LP002';
  END IF;
  NEW."consumedAt" := now();
  NEW."updatedAt" := now();
  RETURN NEW;
END
$fn$;
CREATE TRIGGER "ledger_posting_authorization_guard" BEFORE INSERT OR UPDATE OR DELETE ON "LedgerPostingAuthorization"
  FOR EACH ROW EXECUTE FUNCTION "billing"."ledger_posting_authorization_guard"();
CREATE TRIGGER "ledger_posting_authorization_no_truncate" BEFORE TRUNCATE ON "LedgerPostingAuthorization"
  FOR EACH STATEMENT EXECUTE FUNCTION "billing"."ledger_posting_authorization_guard"();

REVOKE ALL ON FUNCTION "billing"."protected_authority_guard"() FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."user_mfa_state_guard"() FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."trust_writer_guard"() FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."ledger_posting_authorization_guard"() FROM PUBLIC;

-- ============================ D. ledger functions =============================
-- The definer owner needs these for authorize v2, ledger_post and the deferred
-- audit check (C1 pattern: least privilege, column-level where possible).
GRANT SELECT ON "FinancialOperation" TO telvyn_ledger_fn;
GRANT SELECT, INSERT ON "LedgerPostingAuthorization" TO telvyn_ledger_fn;
GRANT UPDATE ("consumedAt", "ledgerTransactionId", "updatedAt") ON "LedgerPostingAuthorization" TO telvyn_ledger_fn;
GRANT SELECT ON "FinancialAuditEvent" TO telvyn_ledger_fn;

GRANT CREATE ON SCHEMA "billing" TO telvyn_ledger_fn;
SET LOCAL ROLE telvyn_ledger_fn;

-- D1. ledger_context_authorize v2 (TB-R7/R8). SQLSTATEs as S7 plus
--     LC007 unknown or retired operation. Permission, scope, step-up purpose and
--     allowed statuses come from the catalogue row, never from the caller.
CREATE FUNCTION "billing"."ledger_context_authorize"(
    p_operation          text,
    p_actor_user_id      uuid,
    p_actor_tenant_id    uuid,
    p_step_up_grant_id   uuid,
    p_billing_account_id uuid)
  RETURNS TABLE (authorization_id uuid, permission text, billing_account_id uuid, tenant_id uuid,
                 currency public."Currency", mode public."BillingMode",
                 status public."BillingAccountStatus", ledger_account_ids uuid[])
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_op     public."FinancialOperation"%ROWTYPE;
  v_type   public."TenantType";
  v_scope  text;
  v_lock   record;
  v_acct   record;
  v_ledger uuid[];
  v_auth   uuid;
BEGIN
  IF p_operation IS NULL OR p_operation !~ '^[a-z][a-z0-9_.]{2,63}$'
     OR p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL
     OR p_step_up_grant_id IS NULL OR p_billing_account_id IS NULL THEN
    RAISE EXCEPTION 'ledger context: invalid arguments' USING ERRCODE = 'LC003';
  END IF;

  SELECT * INTO v_op FROM public."FinancialOperation" o
   WHERE o."key" = p_operation AND o."deletedAt" IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ledger context: unknown operation' USING ERRCODE = 'LC007';
  END IF;

  v_type := "billing"."financial_read_actor_scope"(p_actor_user_id, p_actor_tenant_id, v_op."permission");
  v_scope := CASE WHEN v_type = 'PLATFORM' THEN 'PLATFORM'
                  WHEN v_type IN ('CUSTOMER', 'RESELLER') THEN 'TENANT' END;
  IF v_scope IS NULL OR NOT (v_scope = ANY (v_op."actorScopes")) THEN
    RAISE EXCEPTION 'ledger context: not authorized' USING ERRCODE = 'LC001';
  END IF;

  PERFORM 1 FROM public."StepUpGrant" g
   WHERE g."id" = p_step_up_grant_id AND g."userId" = p_actor_user_id
     AND g."tenantId" = p_actor_tenant_id AND g."purpose" = v_op."key"
     AND g."consumedAt" = transaction_timestamp();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ledger context: step-up required' USING ERRCODE = 'LC002';
  END IF;

  SELECT * INTO v_lock FROM "billing"."billing_account_lock_ordered"(ARRAY[p_billing_account_id]);
  IF NOT FOUND OR (v_scope = 'TENANT' AND v_lock.tenant_id <> p_actor_tenant_id) THEN
    RAISE EXCEPTION 'ledger context: account not found' USING ERRCODE = 'LC004';
  END IF;
  IF NOT (v_lock.status = ANY (v_op."allowedStatuses")) THEN
    RAISE EXCEPTION 'ledger context: account status not allowed' USING ERRCODE = 'LC005';
  END IF;

  SELECT b."currency", b."mode" INTO v_acct
    FROM public."BillingAccount" b WHERE b."id" = p_billing_account_id;
  SELECT array_agg(l."id" ORDER BY l."id") INTO v_ledger
    FROM public."LedgerAccount" l
   WHERE l."billingAccountId" = p_billing_account_id AND l."currency" = v_acct.currency;
  IF v_ledger IS NULL THEN
    RAISE EXCEPTION 'ledger context: no linked ledger account' USING ERRCODE = 'LC006';
  END IF;

  INSERT INTO public."LedgerPostingAuthorization"
    ("transactionXid", "operation", "actorUserId", "actorTenantId", "tenantId", "billingAccountId",
     "currency", "ledgerAccountIds", "stepUpGrantId")
  VALUES (pg_current_xact_id(), v_op."key", p_actor_user_id, p_actor_tenant_id, v_lock.tenant_id,
          p_billing_account_id, v_acct.currency, v_ledger, p_step_up_grant_id)
  RETURNING "id" INTO v_auth;

  RETURN QUERY SELECT v_auth, v_op."permission", p_billing_account_id, v_lock.tenant_id,
                      v_acct.currency, v_acct.mode, v_lock.status, v_ledger;
END
$fn$;

-- D2. ledger_post (TB-R9): unchanged validation (13-1), then the posting
--     authorization of THIS transaction is required and consumed (LG040).
CREATE OR REPLACE FUNCTION "billing"."ledger_post"(payload jsonb)
  RETURNS uuid
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_operation    text               := payload->>'operation';
  v_owner        uuid               := NULLIF(payload->>'ownerTenantId', '')::uuid;
  v_currency     public."Currency"  := (payload->>'currency')::public."Currency";
  v_effective    timestamptz        := (payload->>'effectiveAt')::timestamptz;
  v_correlation  text               := payload->>'correlationId';
  v_sourceType   text               := payload->>'sourceType';
  v_sourceRef    text               := payload->>'sourceRef';
  v_actor        uuid               := NULLIF(payload->>'actorId', '')::uuid;
  v_reversalOf   uuid               := NULLIF(payload->>'reversalOfId', '')::uuid;
  v_idemKey      text               := payload->>'idempotencyKey';
  v_fingerprint  text               := payload->>'requestFingerprint';
  v_fpVersion    int                := (payload->>'fingerprintVersion')::int;
  v_legs         jsonb              := payload->'legs';
  v_auth_text    text               := payload->>'authorizationId';
  v_ctx_tenant   uuid               := NULLIF(current_setting('app.tenant_id', true), '')::uuid;
  v_ctx_platform boolean            := coalesce(current_setting('app.is_platform', true), 'off') = 'on';
  v_ctx_actor    uuid               := NULLIF(current_setting('app.actor_id', true), '')::uuid;
  v_leg_count    int;
  v_sum          numeric;
  v_rowcount     int;
  v_existing     public."IdempotencyKey"%ROWTYPE;
  v_auth         public."LedgerPostingAuthorization"%ROWTYPE;
  v_txn          uuid;
BEGIN
  -- 1. Structural input validation.
  IF v_operation IS NULL OR v_operation = '' THEN
    RAISE EXCEPTION 'ledger_post: operation required' USING ERRCODE = 'LG031';
  END IF;
  IF v_idemKey IS NULL OR v_idemKey = '' OR v_fingerprint IS NULL OR v_fingerprint = '' OR v_fpVersion IS NULL THEN
    RAISE EXCEPTION 'ledger_post: idempotency key, fingerprint and version required' USING ERRCODE = 'LG031';
  END IF;
  IF v_currency IS NULL OR v_effective IS NULL THEN
    RAISE EXCEPTION 'ledger_post: currency and effectiveAt required' USING ERRCODE = 'LG031';
  END IF;
  IF v_legs IS NULL OR jsonb_typeof(v_legs) <> 'array' THEN
    RAISE EXCEPTION 'ledger_post: legs[] required' USING ERRCODE = 'LG031';
  END IF;

  -- 2. Consistency with the server-derived context (secondary check only — the
  --    authorization in step 3c is what authorizes a posting).
  IF v_owner IS NOT NULL THEN
    IF v_ctx_tenant IS NULL OR v_ctx_tenant <> v_owner THEN
      RAISE EXCEPTION 'ledger_post: owner tenant does not match the authenticated session context'
        USING ERRCODE = 'LG030';
    END IF;
  ELSE
    IF NOT v_ctx_platform THEN
      RAISE EXCEPTION 'ledger_post: platform posting requires platform authority in the session context'
        USING ERRCODE = 'LG030';
    END IF;
  END IF;
  IF v_actor IS NOT NULL AND v_ctx_actor IS NOT NULL AND v_actor <> v_ctx_actor THEN
    RAISE EXCEPTION 'ledger_post: actor does not match the authenticated session context'
      USING ERRCODE = 'LG030';
  END IF;
  IF v_operation = 'adjust' AND v_actor IS NULL THEN
    RAISE EXCEPTION 'ledger_post: an adjustment requires an authorized actor' USING ERRCODE = 'LG031';
  END IF;

  -- 3. Leg validation: >=2 legs, each non-zero and within bounds, Σ = 0 (NUMERIC).
  SELECT count(*), coalesce(sum((l->>'amountMicros')::numeric), 0)
    INTO v_leg_count, v_sum
    FROM jsonb_array_elements(v_legs) AS l;
  IF v_leg_count < 2 THEN
    RAISE EXCEPTION 'ledger_post: at least two legs are required' USING ERRCODE = 'LG001';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_legs) AS l
    WHERE (l->>'amountMicros') IS NULL
       OR (l->>'amountMicros')::numeric = 0
       OR (l->>'amountMicros')::numeric < -1000000000000000
       OR (l->>'amountMicros')::numeric >  1000000000000000
  ) THEN
    RAISE EXCEPTION 'ledger_post: a leg amount is zero or outside the ±1e15 micro bound' USING ERRCODE = 'LG032';
  END IF;
  IF v_sum <> 0 THEN
    RAISE EXCEPTION 'ledger_post: legs do not balance (Σ micros = %)', v_sum USING ERRCODE = 'LG002';
  END IF;

  -- 3b. Account validation: existence, currency match, ownership ⊆ {owner, platform}.
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_legs) AS l
    LEFT JOIN public."LedgerAccount" a ON a."id" = (l->>'accountId')::uuid
    WHERE a."id" IS NULL
  ) THEN
    RAISE EXCEPTION 'ledger_post: unknown account reference' USING ERRCODE = 'LG033';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_legs) AS l
    JOIN public."LedgerAccount" a ON a."id" = (l->>'accountId')::uuid
    WHERE a."currency" <> v_currency
  ) THEN
    RAISE EXCEPTION 'ledger_post: a leg account currency does not match the transaction currency'
      USING ERRCODE = 'LG003';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_legs) AS l
    JOIN public."LedgerAccount" a ON a."id" = (l->>'accountId')::uuid
    WHERE a."tenantId" IS NOT NULL AND a."tenantId" IS DISTINCT FROM v_owner
  ) THEN
    RAISE EXCEPTION 'ledger_post: a leg account is owned by another tenant (cross-tenant posting)'
      USING ERRCODE = 'LG004';
  END IF;

  -- 3c. Posting authorization (Phase 13-3A, TB-R9): an unconsumed authorization
  --     created by THIS transaction, for this operation, currency, owner and actor,
  --     whose authorized ledger accounts contain every leg. Locked, then consumed.
  IF v_auth_text IS NULL
     OR v_auth_text !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
    RAISE EXCEPTION 'ledger_post: a posting authorization is required' USING ERRCODE = 'LG040';
  END IF;
  SELECT * INTO v_auth FROM public."LedgerPostingAuthorization" a
   WHERE a."id" = v_auth_text::uuid
   FOR UPDATE;
  IF NOT FOUND
     OR v_auth."transactionXid" <> pg_current_xact_id()
     OR v_auth."consumedAt" IS NOT NULL
     OR v_auth."operation" <> v_operation
     OR v_auth."currency" <> v_currency
     OR v_owner IS DISTINCT FROM v_auth."tenantId"
     OR v_actor IS DISTINCT FROM v_auth."actorUserId"
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(v_legs) AS l
                 WHERE NOT ((l->>'accountId')::uuid = ANY (v_auth."ledgerAccountIds"))) THEN
    RAISE EXCEPTION 'ledger_post: no valid posting authorization in this transaction' USING ERRCODE = 'LG040';
  END IF;

  -- 4. Claim the idempotency key (resultTransactionId NULL for now).
  INSERT INTO public."IdempotencyKey"
    ("id", "tenantId", "operation", "key", "requestFingerprint", "fingerprintVersion", "resultTransactionId", "createdAt")
  VALUES (uuidv7(), v_owner, v_operation, v_idemKey, v_fingerprint, v_fpVersion, NULL, now())
  ON CONFLICT ("tenantId", "operation", "key") DO NOTHING;
  GET DIAGNOSTICS v_rowcount = ROW_COUNT;

  IF v_rowcount = 0 THEN
    SELECT * INTO v_existing
      FROM public."IdempotencyKey"
     WHERE "tenantId" IS NOT DISTINCT FROM v_owner AND "operation" = v_operation AND "key" = v_idemKey;
    IF v_existing."requestFingerprint" = v_fingerprint THEN
      UPDATE public."LedgerPostingAuthorization"
         SET "consumedAt" = now(), "ledgerTransactionId" = v_existing."resultTransactionId"
       WHERE "id" = v_auth."id";
      RETURN v_existing."resultTransactionId";  -- replay
    ELSE
      RAISE EXCEPTION 'ledger_post: idempotency conflict — same key, different payload'
        USING ERRCODE = 'LG020';
    END IF;
  END IF;

  -- 5. Insert the immutable transaction header + legs.
  INSERT INTO public."LedgerTransaction"
    ("id", "operation", "ownerTenantId", "currency", "effectiveAt", "correlationId", "sourceType", "sourceRef", "actorId", "reversalOfId", "createdAt")
  VALUES (uuidv7(), v_operation, v_owner, v_currency, v_effective, v_correlation, v_sourceType, v_sourceRef, v_actor, v_reversalOf, now())
  RETURNING "id" INTO v_txn;

  INSERT INTO public."LedgerLeg" ("id", "transactionId", "accountId", "currency", "amountMicros", "createdAt")
  SELECT uuidv7(), v_txn, (l->>'accountId')::uuid, v_currency, (l->>'amountMicros')::bigint, now()
    FROM jsonb_array_elements(v_legs) AS l;

  -- 6. Finalize the idempotency linkage and consume the authorization.
  UPDATE public."IdempotencyKey" SET "resultTransactionId" = v_txn
   WHERE "tenantId" IS NOT DISTINCT FROM v_owner AND "operation" = v_operation AND "key" = v_idemKey;
  UPDATE public."LedgerPostingAuthorization"
     SET "consumedAt" = now(), "ledgerTransactionId" = v_txn
   WHERE "id" = v_auth."id";

  -- 7. Deferred constraint triggers assert Σ=0, >=2 legs, currency, ownership,
  --    idempotency completeness and (TB-R10) an ALLOWED audit event at COMMIT.
  RETURN v_txn;
END
$fn$;

-- D3. A posting cannot commit without audit evidence (TB-R10, LG041).
CREATE FUNCTION "billing"."ledger_tx_audit_required"() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public."FinancialAuditEvent" e
                  WHERE e."ledgerTransactionId" = NEW."id"
                    AND e."decision" = 'ALLOWED'::public."FinancialAuditDecision") THEN
    RAISE EXCEPTION 'a ledger transaction requires an ALLOWED financial audit event' USING ERRCODE = 'LG041';
  END IF;
  RETURN NULL;
END
$fn$;

REVOKE ALL ON FUNCTION "billing"."ledger_context_authorize"(text, uuid, uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."ledger_tx_audit_required"() FROM PUBLIC;
-- The schema owner creates the constraint trigger below (CREATE TRIGGER checks
-- EXECUTE); calling a trigger function directly is refused by PostgreSQL.
GRANT EXECUTE ON FUNCTION "billing"."ledger_tx_audit_required"() TO telvyn_migrator;

-- ============================ E. privileges ===================================
-- E1. Functions (as their owner, telvyn_ledger_fn). The general runtime loses
--     every financial write path; telvyn_finance gains them. The S7 signature
--     keeps no grant at all (inert). telvyn_migrator EXECUTE on ledger_post is
--     privilege-neutral (it owns every ledger table) and serves owner fixtures.
REVOKE EXECUTE ON FUNCTION "billing"."ledger_post"(jsonb) FROM telvyn_app;
REVOKE EXECUTE ON FUNCTION "billing"."billing_account_provision"(uuid, uuid, uuid, uuid, public."Currency", text, boolean, text, text, text) FROM telvyn_app;
REVOKE EXECUTE ON FUNCTION "billing"."billing_account_transition"(uuid, uuid, uuid, uuid, public."BillingAccountStatus", text, text, text) FROM telvyn_app;
REVOKE EXECUTE ON FUNCTION "billing"."ledger_context_authorize"(uuid, uuid, text, text, text, uuid, uuid, public."BillingAccountStatus"[]) FROM telvyn_app;
GRANT EXECUTE ON FUNCTION "billing"."ledger_post"(jsonb) TO telvyn_finance, telvyn_migrator;
GRANT EXECUTE ON FUNCTION "billing"."billing_account_provision"(uuid, uuid, uuid, uuid, public."Currency", text, boolean, text, text, text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."billing_account_transition"(uuid, uuid, uuid, uuid, public."BillingAccountStatus", text, text, text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."ledger_context_authorize"(text, uuid, uuid, uuid, uuid) TO telvyn_finance;
RESET ROLE;
REVOKE CREATE ON SCHEMA "billing" FROM telvyn_ledger_fn;

CREATE CONSTRAINT TRIGGER "ledger_tx_audit_required" AFTER INSERT ON "LedgerTransaction"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "billing"."ledger_tx_audit_required"();

-- E2. Tables. PUBLIC and the general runtime hold nothing on the trust tables.
REVOKE ALL ON "FinancialOperation" FROM PUBLIC;
REVOKE ALL ON "FinancialOperation" FROM telvyn_app;
REVOKE ALL ON "LedgerPostingAuthorization" FROM PUBLIC;
REVOKE ALL ON "LedgerPostingAuthorization" FROM telvyn_app;
REVOKE ALL ON "StepUpGrant" FROM telvyn_app;
REVOKE ALL ON "FinancialAuditEvent" FROM telvyn_app;

-- telvyn_authn: MFA state + step-up issuance (eligibility reads).
GRANT USAGE ON SCHEMA "billing" TO telvyn_authn;
GRANT SELECT ON "User", "Session", "Membership", "Tenant" TO telvyn_authn;
GRANT UPDATE ("mfaEnabled", "mfaSecretEnc", "mfaLastTotpStep", "updatedAt") ON "User" TO telvyn_authn;
GRANT SELECT, INSERT, DELETE ON "MfaRecoveryCode" TO telvyn_authn;
GRANT UPDATE ("usedAt") ON "MfaRecoveryCode" TO telvyn_authn;
GRANT SELECT, INSERT ON "StepUpGrant" TO telvyn_authn;

-- telvyn_finance: financial execution (grant consumption, audit append, functions).
GRANT USAGE ON SCHEMA "billing" TO telvyn_finance;
GRANT SELECT ON "StepUpGrant", "Session", "User", "Tenant" TO telvyn_finance;
GRANT UPDATE ("consumedAt") ON "StepUpGrant" TO telvyn_finance;
GRANT INSERT ON "FinancialAuditEvent" TO telvyn_finance;
