-- =============================================================================
-- Phase 13-2B, Slice S6 — ordered BillingAccount locking + lifecycle transitions.
-- Implements ADR-0022 Amendment 5 BA-06 / BA-07 / BA-08 / BA-14 / BA-15 with
-- owner decisions S6-D1..D4 (2026-11-28), recorded as ADR-0022 Amendment 6:
--   D1 lock_timeout 2 s, interactive-transaction timeout 10 s, up to 3 jittered
--      retries (40001 / 40P01 / 55P03) in the outermost service, then fail closed;
--   D2 transitions ONLY through a SECURITY DEFINER function — the runtime role
--      gets NO privilege on BillingAccount (supersedes the BA-13 runtime
--      column-UPDATE grant clause);
--   D3 platform only; wildcard-excluded billing.account.suspend /
--      billing.account.close; a fresh single-use step-up grant and a reason code
--      on EVERY transition;
--   D4 matrix: ACTIVE<->SUSPENDED, ACTIVE->CLOSING, SUSPENDED->CLOSING,
--      CLOSING->ACTIVE, CLOSING->CLOSED (CLOSED terminal — S3 BA002).
--
-- Custom SQLSTATEs (class BL — billing account lifecycle):
--   BL001 platform authority required (actor/tenant/membership/MFA)
--   BL002 the lifecycle permission for this transition is required
--   BL003 a step-up grant consumed in this transaction is required
--   BL004 billing account not found
--   BL005 invalid argument
--   BL006 idempotency key already used for a different request
--   BL007 transition not allowed by the lifecycle matrix
--   BL008 closure invariant violated (non-zero ledger balance)
--   BL009 conflicts with an existing open default account (reactivation)
--   BL010 transition committed without its ALLOWED financial audit event
--   BL011 transition history is append-only
--
-- No money movement. CLOSED requires, under the account lock, a zero balance on
-- every ledger account linked to the BillingAccount. Reservation and invoice
-- tables do not exist yet; their closure checks are added with them (S7 / 13-5 /
-- 13-7). Refund vs forfeit stays deferred (13-8 / Phase 15).
-- Runs as telvyn_migrator inside the standard migration window.
-- =============================================================================

-- ======================= PART A — Prisma-managed DDL =========================
-- CreateTable
CREATE TABLE "BillingAccountTransition" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "billingAccountId" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "fromStatus" "BillingAccountStatus" NOT NULL,
    "toStatus" "BillingAccountStatus" NOT NULL,
    "reasonCode" TEXT NOT NULL,
    "actorUserId" UUID NOT NULL,
    "actorTenantId" UUID NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BillingAccountTransition_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BillingAccountTransition_billingAccountId_createdAt_idx" ON "BillingAccountTransition"("billingAccountId", "createdAt");

-- CreateIndex
CREATE INDEX "BillingAccountTransition_actorUserId_idx" ON "BillingAccountTransition"("actorUserId");

-- CreateIndex
CREATE INDEX "BillingAccountTransition_actorTenantId_idx" ON "BillingAccountTransition"("actorTenantId");

-- CreateIndex
CREATE UNIQUE INDEX "BillingAccountTransition_billingAccountId_idempotencyKey_key" ON "BillingAccountTransition"("billingAccountId", "idempotencyKey");

-- AddForeignKey
ALTER TABLE "BillingAccountTransition" ADD CONSTRAINT "BillingAccountTransition_billingAccountId_tenantId_fkey" FOREIGN KEY ("billingAccountId", "tenantId") REFERENCES "BillingAccount"("id", "tenantId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "BillingAccountTransition" ADD CONSTRAINT "BillingAccountTransition_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "BillingAccountTransition" ADD CONSTRAINT "BillingAccountTransition_actorTenantId_fkey" FOREIGN KEY ("actorTenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;


-- ===================== PART B — raw lifecycle integrity SQL ===================
-- Verified by scripts/db/ledger-drift-check.sql (Prisma schema-diff cannot see it).

-- B1. Row formats and matrix (D4) — a history row can only record an allowed edge.
ALTER TABLE "BillingAccountTransition" ADD CONSTRAINT "BillingAccountTransition_edge_chk" CHECK (
  ("fromStatus", "toStatus") IN (
    ('ACTIVE'::"BillingAccountStatus",    'SUSPENDED'::"BillingAccountStatus"),
    ('SUSPENDED'::"BillingAccountStatus", 'ACTIVE'::"BillingAccountStatus"),
    ('ACTIVE'::"BillingAccountStatus",    'CLOSING'::"BillingAccountStatus"),
    ('SUSPENDED'::"BillingAccountStatus", 'CLOSING'::"BillingAccountStatus"),
    ('CLOSING'::"BillingAccountStatus",   'ACTIVE'::"BillingAccountStatus"),
    ('CLOSING'::"BillingAccountStatus",   'CLOSED'::"BillingAccountStatus")));
ALTER TABLE "BillingAccountTransition" ADD CONSTRAINT "BillingAccountTransition_reason_code_format_chk"
  CHECK ("reasonCode" ~ '^[A-Z][A-Z0-9_]{2,63}$');
ALTER TABLE "BillingAccountTransition" ADD CONSTRAINT "BillingAccountTransition_key_format_chk"
  CHECK ("idempotencyKey" ~ '^[A-Za-z0-9._:-]{16,128}$');
ALTER TABLE "BillingAccountTransition" ADD CONSTRAINT "BillingAccountTransition_fingerprint_format_chk"
  CHECK ("fingerprint" ~ '^v1:[0-9a-f]{64}$');

-- B2. Append-only history (BL011): no UPDATE, DELETE or TRUNCATE — for every role,
--     the table owner included. SECURITY INVOKER, hardened.
CREATE FUNCTION "billing"."billing_account_transition_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  RAISE EXCEPTION 'billing account transition history is append-only (%)', TG_OP USING ERRCODE = 'BL011';
END
$fn$;
CREATE TRIGGER "billing_account_transition_guard" BEFORE UPDATE OR DELETE ON "BillingAccountTransition"
  FOR EACH ROW EXECUTE FUNCTION "billing"."billing_account_transition_guard"();
CREATE TRIGGER "billing_account_transition_truncate_guard" BEFORE TRUNCATE ON "BillingAccountTransition"
  FOR EACH STATEMENT EXECUTE FUNCTION "billing"."billing_account_transition_guard"();

-- B3. Atomic completeness (BL010): DEFERRED to COMMIT. Every transition row needs
--     the ALLOWED billing_account.transition financial audit event by the same
--     actor, for the same account and idempotency key. SECURITY DEFINER (owner
--     telvyn_ledger_fn) — the runtime role cannot read the audit (S5 O7).
CREATE FUNCTION "billing"."billing_account_transition_complete"() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public."FinancialAuditEvent" e
     WHERE e."billingAccountId" = NEW."billingAccountId"
       AND e."operation" = 'billing_account.transition'
       AND e."decision" = 'ALLOWED'
       AND e."actorUserId" = NEW."actorUserId"
       AND e."idempotencyKey" = NEW."idempotencyKey"
  ) THEN
    RAISE EXCEPTION 'billing account transition has no ALLOWED financial audit event' USING ERRCODE = 'BL010';
  END IF;
  RETURN NULL;
END
$fn$;
CREATE CONSTRAINT TRIGGER "billing_account_transition_complete" AFTER INSERT ON "BillingAccountTransition"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "billing"."billing_account_transition_complete"();

-- B4. Ordered account locking (BA-07 / D1): the single locking primitive for
--     every billing operation. Rows are locked in ASCENDING id order (ORDER BY is
--     applied before FOR UPDATE locks each row), bounded by lock_timeout 2 s
--     (55P03 on expiry). No deadlock-free claim: callers retry on 40001/40P01/55P03
--     in the outermost service. SECURITY INVOKER — it runs with the privileges of
--     its caller (the definer functions below); it grants nothing by itself.
CREATE FUNCTION "billing"."billing_account_lock_ordered"(p_ids uuid[])
  RETURNS TABLE (id uuid, tenant_id uuid, status public."BillingAccountStatus", account_number text,
                 is_default boolean, status_changed_at timestamptz)
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  SET lock_timeout = '2s'
AS $fn$
BEGIN
  IF p_ids IS NULL OR cardinality(p_ids) = 0 OR array_position(p_ids, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'billing_account_lock_ordered: ids are required' USING ERRCODE = 'BL005';
  END IF;
  RETURN QUERY
    SELECT b."id", b."tenantId", b."status", b."accountNumber", b."isDefault", b."statusChangedAt"
      FROM public."BillingAccount" b
     WHERE b."id" = ANY (p_ids)
     ORDER BY b."id"
       FOR UPDATE;
END
$fn$;

-- B5. The transition function (SECURITY DEFINER, owner telvyn_ledger_fn, hardened
--     search_path, lock_timeout 2 s, schema-qualified, no dynamic SQL).
--     Order: arguments -> platform authority -> holds a lifecycle permission ->
--     step-up consumed in THIS transaction -> account lock -> replay (identical
--     request by the same actor, still authorized) or: matrix -> exact
--     permission -> closure invariants -> status change -> history row.
CREATE FUNCTION "billing"."billing_account_transition"(
    p_actor_user_id      uuid,
    p_actor_tenant_id    uuid,
    p_step_up_grant_id   uuid,
    p_billing_account_id uuid,
    p_to_status          public."BillingAccountStatus",
    p_reason_code        text,
    p_idempotency_key    text,
    p_fingerprint        text)
  RETURNS TABLE (transition_id uuid, billing_account_id uuid, tenant_id uuid, account_number text,
                 from_status public."BillingAccountStatus", to_status public."BillingAccountStatus",
                 reason_code text, transitioned_at timestamptz, replayed boolean)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  SET lock_timeout = '2s'
AS $fn$
DECLARE
  v_acct    record;
  v_ex      record;
  v_perm    text;
  v_id      uuid;
  v_at      timestamptz;
BEGIN
  -- BL005 — arguments.
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_billing_account_id IS NULL OR p_to_status IS NULL OR p_reason_code IS NULL
     OR p_idempotency_key IS NULL OR p_fingerprint IS NULL THEN
    RAISE EXCEPTION 'billing_account_transition: all arguments are required' USING ERRCODE = 'BL005';
  END IF;
  IF p_reason_code !~ '^[A-Z][A-Z0-9_]{2,63}$'
     OR p_idempotency_key !~ '^[A-Za-z0-9._:-]{16,128}$'
     OR p_fingerprint !~ '^v1:[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'billing_account_transition: invalid reason code, key or fingerprint' USING ERRCODE = 'BL005';
  END IF;

  -- BL001 — platform authority: active MFA user, active membership, active PLATFORM tenant.
  IF NOT EXISTS (
    SELECT 1
      FROM public."Tenant" t
      JOIN public."Membership" m ON m."tenantId" = t."id"
      JOIN public."User" u ON u."id" = m."userId"
     WHERE t."id" = p_actor_tenant_id AND t."type" = 'PLATFORM' AND t."status" = 'ACTIVE' AND t."deletedAt" IS NULL
       AND m."userId" = p_actor_user_id AND m."status" = 'ACTIVE' AND m."deletedAt" IS NULL
       AND u."status" = 'ACTIVE' AND u."deletedAt" IS NULL AND u."mfaEnabled"
  ) THEN
    RAISE EXCEPTION 'billing_account_transition: platform authority required' USING ERRCODE = 'BL001';
  END IF;

  -- BL002 (coarse) — must hold at least one lifecycle permission before any lock is taken.
  IF NOT "billing"."billing_account_actor_has_permission"(p_actor_user_id, p_actor_tenant_id, 'billing.account.suspend')
     AND NOT "billing"."billing_account_actor_has_permission"(p_actor_user_id, p_actor_tenant_id, 'billing.account.close') THEN
    RAISE EXCEPTION 'billing_account_transition: a lifecycle permission is required' USING ERRCODE = 'BL002';
  END IF;

  -- BL003 — the step-up grant was consumed by THIS transaction, for this purpose and actor.
  IF NOT EXISTS (
    SELECT 1 FROM public."StepUpGrant" g
     WHERE g."id" = p_step_up_grant_id
       AND g."userId" = p_actor_user_id
       AND g."tenantId" = p_actor_tenant_id
       AND g."purpose" = 'billing_account.transition'
       AND g."consumedAt" = transaction_timestamp()
  ) THEN
    RAISE EXCEPTION 'billing_account_transition: a step-up grant consumed in this transaction is required'
      USING ERRCODE = 'BL003';
  END IF;

  -- Lock the account (ordered primitive, 2 s lock_timeout -> 55P03).
  SELECT * INTO v_acct FROM "billing"."billing_account_lock_ordered"(ARRAY[p_billing_account_id]);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'billing_account_transition: billing account not found' USING ERRCODE = 'BL004';
  END IF;

  -- Replay: the same key on this account. Only the identical request by the same
  -- actor replays, and only while that actor still holds the edge's permission.
  SELECT t."id", t."fromStatus", t."toStatus", t."reasonCode", t."createdAt", t."fingerprint", t."actorUserId"
    INTO v_ex
    FROM public."BillingAccountTransition" t
   WHERE t."billingAccountId" = p_billing_account_id AND t."idempotencyKey" = p_idempotency_key;
  IF FOUND THEN
    IF v_ex."fingerprint" <> p_fingerprint OR v_ex."actorUserId" <> p_actor_user_id THEN
      RAISE EXCEPTION 'billing_account_transition: idempotency key already used for a different request'
        USING ERRCODE = 'BL006';
    END IF;
    v_perm := "billing"."billing_account_edge_permission"(v_ex."fromStatus", v_ex."toStatus");
    IF NOT "billing"."billing_account_actor_has_permission"(p_actor_user_id, p_actor_tenant_id, v_perm) THEN
      RAISE EXCEPTION 'billing_account_transition: permission % required', v_perm USING ERRCODE = 'BL002';
    END IF;
    RETURN QUERY SELECT v_ex."id", p_billing_account_id, v_acct.tenant_id, v_acct.account_number,
                        v_ex."fromStatus", v_ex."toStatus", v_ex."reasonCode", v_ex."createdAt", true;
    RETURN;
  END IF;

  -- BL007 — matrix (D4); same-state and CLOSED-origin edges are not edges.
  v_perm := "billing"."billing_account_edge_permission"(v_acct.status, p_to_status);
  IF v_perm IS NULL THEN
    RAISE EXCEPTION 'billing_account_transition: % -> % is not allowed', v_acct.status, p_to_status
      USING ERRCODE = 'BL007';
  END IF;

  -- BL002 (exact) — the permission for this edge.
  IF NOT "billing"."billing_account_actor_has_permission"(p_actor_user_id, p_actor_tenant_id, v_perm) THEN
    RAISE EXCEPTION 'billing_account_transition: permission % required', v_perm USING ERRCODE = 'BL002';
  END IF;

  -- BL008 — closure invariants, under the lock (BA-06): every linked ledger account nets to zero.
  IF p_to_status = 'CLOSED' AND EXISTS (
    SELECT 1
      FROM public."LedgerAccount" a
      JOIN public."LedgerLeg" l ON l."accountId" = a."id"
     WHERE a."billingAccountId" = p_billing_account_id
     GROUP BY a."id"
    HAVING sum(l."amountMicros") <> 0
  ) THEN
    RAISE EXCEPTION 'billing_account_transition: the account has a non-zero ledger balance' USING ERRCODE = 'BL008';
  END IF;

  -- Status change (the S3 guard stamps statusChangedAt and keeps CLOSED terminal).
  BEGIN
    UPDATE public."BillingAccount"
       SET "status" = p_to_status, "updatedAt" = transaction_timestamp()
     WHERE "id" = p_billing_account_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'billing_account_transition: another open default account exists for this currency'
      USING ERRCODE = 'BL009';
  END;

  INSERT INTO public."BillingAccountTransition"
    ("billingAccountId", "tenantId", "fromStatus", "toStatus", "reasonCode", "actorUserId",
     "actorTenantId", "idempotencyKey", "fingerprint")
  VALUES (p_billing_account_id, v_acct.tenant_id, v_acct.status, p_to_status, p_reason_code, p_actor_user_id,
          p_actor_tenant_id, p_idempotency_key, p_fingerprint)
  RETURNING "id", "createdAt" INTO v_id, v_at;

  RETURN QUERY SELECT v_id, p_billing_account_id, v_acct.tenant_id, v_acct.account_number,
                      v_acct.status, p_to_status, p_reason_code, v_at, false;
END
$fn$;

-- B6. Helpers (SECURITY INVOKER, owned by telvyn_ledger_fn, no runtime EXECUTE).
--     Must exist before B5 runs; PL/pgSQL resolves them at call time.
CREATE FUNCTION "billing"."billing_account_edge_permission"(
    p_from public."BillingAccountStatus", p_to public."BillingAccountStatus")
  RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT CASE
    WHEN p_from = 'ACTIVE'    AND p_to = 'SUSPENDED' THEN 'billing.account.suspend'
    WHEN p_from = 'SUSPENDED' AND p_to = 'ACTIVE'    THEN 'billing.account.suspend'
    WHEN p_from = 'ACTIVE'    AND p_to = 'CLOSING'   THEN 'billing.account.close'
    WHEN p_from = 'SUSPENDED' AND p_to = 'CLOSING'   THEN 'billing.account.close'
    WHEN p_from = 'CLOSING'   AND p_to = 'ACTIVE'    THEN 'billing.account.close'
    WHEN p_from = 'CLOSING'   AND p_to = 'CLOSED'    THEN 'billing.account.close'
    ELSE NULL
  END
$fn$;

CREATE FUNCTION "billing"."billing_account_actor_has_permission"(
    p_user_id uuid, p_tenant_id uuid, p_key text)
  RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT EXISTS (
    SELECT 1
      FROM public."Membership" m
      JOIN public."MembershipRole" mr ON mr."membershipId" = m."id"
      JOIN public."Role" r ON r."id" = mr."roleId" AND r."deletedAt" IS NULL
                          AND (r."tenantId" IS NULL OR r."tenantId" = m."tenantId")
      JOIN public."RolePermission" rp ON rp."roleId" = r."id"
      JOIN public."Permission" p ON p."id" = rp."permissionId"
     WHERE m."tenantId" = p_tenant_id AND m."userId" = p_user_id
       AND m."status" = 'ACTIVE' AND m."deletedAt" IS NULL
       AND p."key" = p_key)
$fn$;


-- ======================= PART C — ownership and grants =======================
-- C1. Minimum function-owner privileges (telvyn_ledger_fn). Existing: column reads
--     on the authority tables (S5), SELECT on LedgerAccount / LedgerLeg (13-1),
--     UPDATE ("statusChangedAt") on BillingAccount (S4). Added: the status columns
--     the transition writes and reads, the history table, and the audit column the
--     completeness trigger matches.
GRANT UPDATE ("status", "updatedAt") ON "BillingAccount" TO telvyn_ledger_fn;
GRANT SELECT ("statusChangedAt") ON "BillingAccount" TO telvyn_ledger_fn;
GRANT SELECT, INSERT ON "BillingAccountTransition" TO telvyn_ledger_fn;
GRANT SELECT ("idempotencyKey") ON "FinancialAuditEvent" TO telvyn_ledger_fn;

-- C2. Runtime: NOTHING on BillingAccountTransition (S6-D2). Explicit, so a future
--     generic grant cannot silently widen it (the grant scripts also exclude it).
REVOKE ALL ON "BillingAccountTransition" FROM telvyn_app;
REVOKE ALL ON "BillingAccountTransition" FROM PUBLIC;

-- C3. Function ACLs: nothing for PUBLIC.
REVOKE EXECUTE ON FUNCTION "billing"."billing_account_transition"(uuid, uuid, uuid, uuid, public."BillingAccountStatus", text, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION "billing"."billing_account_transition_complete"() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION "billing"."billing_account_transition_guard"() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION "billing"."billing_account_lock_ordered"(uuid[]) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION "billing"."billing_account_edge_permission"(public."BillingAccountStatus", public."BillingAccountStatus") FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION "billing"."billing_account_actor_has_permission"(uuid, uuid, text) FROM PUBLIC;

-- C4. Ownership transfer to the NOLOGIN function owner.
GRANT CREATE ON SCHEMA "billing" TO telvyn_ledger_fn;
ALTER FUNCTION "billing"."billing_account_transition"(uuid, uuid, uuid, uuid, public."BillingAccountStatus", text, text, text) OWNER TO telvyn_ledger_fn;
ALTER FUNCTION "billing"."billing_account_transition_complete"() OWNER TO telvyn_ledger_fn;
ALTER FUNCTION "billing"."billing_account_lock_ordered"(uuid[]) OWNER TO telvyn_ledger_fn;
ALTER FUNCTION "billing"."billing_account_edge_permission"(public."BillingAccountStatus", public."BillingAccountStatus") OWNER TO telvyn_ledger_fn;
ALTER FUNCTION "billing"."billing_account_actor_has_permission"(uuid, uuid, text) OWNER TO telvyn_ledger_fn;
REVOKE CREATE ON SCHEMA "billing" FROM telvyn_ledger_fn;

-- C5. EXECUTE grants issued by the new owner (after the transfer — S4 ACL note):
--     runtime may execute the transition function ONLY; telvyn_migrator may
--     execute the lock primitive (privilege-neutral: it already owns the table) so
--     the E2E suite can prove ordered locking directly.
--     Resulting ACLs (drift-checked): transition {telvyn_ledger_fn, telvyn_app};
--     lock_ordered {telvyn_ledger_fn, telvyn_migrator}; the rest owner only.
SET LOCAL ROLE telvyn_ledger_fn;
GRANT EXECUTE ON FUNCTION "billing"."billing_account_transition"(uuid, uuid, uuid, uuid, public."BillingAccountStatus", text, text, text) TO telvyn_app;
GRANT EXECUTE ON FUNCTION "billing"."billing_account_lock_ordered"(uuid[]) TO telvyn_migrator;
RESET ROLE;
