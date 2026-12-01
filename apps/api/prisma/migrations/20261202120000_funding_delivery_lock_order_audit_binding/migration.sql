-- =============================================================================
-- Phase 13-3C-V — prepaid funding verification and completion.
--
-- 1. TXSIG-DELIVERY-001: the authentication service delivers AuthnMessageOutbox itself.
--    It reads User."emailVerifiedAt" so a confirmation is only ever sent to the actor's
--    CURRENT, VERIFIED address (column grant to telvyn_authn), and delivered message
--    bodies are purged after 30 days (outbox guard, bounded retention).
-- 2. DL-1: prepaid_funding_request_approve takes the advisory locks of BOTH parties in one
--    deterministic order (tenants, then users, ascending) before anything else, so two
--    operators approving each other's requests serialize instead of deadlocking.
-- 3. RR-2-AUD: an ALLOWED billing_account.provision / billing_account.transition audit row
--    commits only together with the real change it describes, made in the same
--    transaction by the same actor, and at most once per change (deferred FA007). The
--    financial service can no longer add orphan or duplicate ALLOWED rows.
--
-- No table, column or row is added, modified or deleted (one partial index is added for
-- the retention sweep). Runs as telvyn_migrator inside
-- the migration window (scripts/db/ledger-migration-pre.sql).
-- =============================================================================

-- ============================ 0. preconditions ================================
DO $$
BEGIN
  IF current_setting('server_version_num')::int < 180000 THEN
    RAISE EXCEPTION '13-3C-V requires PostgreSQL 18+';
  END IF;
  IF NOT pg_has_role(current_user, 'telvyn_ledger_fn', 'SET') THEN
    RAISE EXCEPTION 'migration window not open - run scripts/db/ledger-migration-pre.sql first';
  END IF;
  IF to_regprocedure('billing.prepaid_funding_request_approve(uuid,uuid,uuid,uuid,uuid,text)') IS NULL
     OR to_regprocedure('billing.authn_message_outbox_guard()') IS NULL
     OR to_regprocedure('billing.billing_account_transition_complete()') IS NULL THEN
    RAISE EXCEPTION 'migration order is broken';
  END IF;
END
$$;

-- ============================ A. delivery: verified recipient ===================
GRANT SELECT ("emailVerifiedAt") ON "User" TO telvyn_authn;

-- ============================ B. delivery: bounded retention ====================
CREATE OR REPLACE FUNCTION "billing"."authn_message_outbox_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'authentication messages are never deleted' USING ERRCODE = 'SC004';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."sentAt" IS NOT NULL THEN
      RAISE EXCEPTION 'a message is queued unsent' USING ERRCODE = 'SC005';
    END IF;
    NEW."createdAt" := now();
    NEW."updatedAt" := now();
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - ARRAY['sentAt', 'updatedAt']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['sentAt', 'updatedAt'])
     OR (OLD."sentAt" IS NOT NULL AND NEW."sentAt" IS DISTINCT FROM OLD."sentAt") THEN
    RAISE EXCEPTION 'only the delivery or redaction of a queued message is recorded' USING ERRCODE = 'SC005';
  END IF;
  NEW."body" := regexp_replace(OLD."body", '^Confirmation code: [0-9]{8}$', 'Confirmation code: [redacted]', 'n');
  -- 13-3C-V (TXSIG-DELIVERY-001): bounded retention. Once a message is 30 days old any
  -- update (the authentication service's retention sweep) purges the whole body; the
  -- envelope (recipient, subject, timestamps) stays as the delivery record.
  IF OLD."createdAt" <= now() - interval '30 days' THEN
    NEW."body" := '[purged: the 30-day retention period ended]';
  END IF;
  IF OLD."sentAt" IS NULL AND NEW."sentAt" IS NOT NULL THEN
    NEW."sentAt" := now();
  END IF;
  NEW."updatedAt" := now();
  RETURN NEW;
END
$fn$;

-- The retention sweep only visits bodies not yet purged (bounded cost per run).
CREATE INDEX "AuthnMessageOutbox_retention_due_idx" ON "AuthnMessageOutbox" ("createdAt")
  WHERE "body" <> '[purged: the 30-day retention period ended]';

-- ============================ C. DL-1 deterministic approval lock order =========
GRANT CREATE ON SCHEMA "billing" TO telvyn_ledger_fn;
SET LOCAL ROLE telvyn_ledger_fn;
CREATE OR REPLACE FUNCTION "billing"."prepaid_funding_request_approve"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid,
    p_request_id uuid, p_expected_details_hash text)
  RETURNS TABLE (request_id uuid, status text, ledger_transaction_id uuid, decided_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '2s' AS $fn$
#variable_conflict use_column
DECLARE
  q          public."PrepaidFundingRequest"%ROWTYPE;
  v_op       public."FinancialOperation"%ROWTYPE;
  v_lock     record;
  v_ba       record;
  v_funds    uuid;
  v_clearing uuid;
  v_micros   bigint;
  v_auth     uuid;
  v_txn      uuid;
  v_req_user   uuid;
  v_req_tenant uuid;
  v_key        bigint;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_session_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_request_id IS NULL OR p_expected_details_hash IS NULL
     OR p_expected_details_hash !~ '^v1:[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid approval' USING ERRCODE = 'FN004';
  END IF;
  -- 13-3C-V DL-1: deterministic lock order over BOTH parties before any other lock.
  -- Tenant locks (ascending id), then user locks (ascending id); funding_actor_hold
  -- re-takes them below (advisory locks are re-entrant) and adds the membership lock.
  -- Two operators approving each other's requests therefore serialize instead of
  -- deadlocking. requesterUserId / requesterTenantId are immutable (FN091).
  SELECT r."requesterUserId", r."requesterTenantId" INTO v_req_user, v_req_tenant
    FROM public."PrepaidFundingRequest" r WHERE r."id" = p_request_id;
  FOR v_key IN
    SELECT s.k FROM (
      SELECT DISTINCT 1 AS cls, t::text AS id, hashtextextended('telvyn.fin_gov.tenant:' || t::text, 0) AS k
        FROM unnest(ARRAY[p_actor_tenant_id, v_req_tenant]) AS t WHERE t IS NOT NULL
      UNION
      SELECT DISTINCT 2 AS cls, u::text AS id, hashtextextended('telvyn.fin_gov.user:' || u::text, 0) AS k
        FROM unnest(ARRAY[p_actor_user_id, v_req_user]) AS u WHERE u IS NOT NULL) AS s
     ORDER BY s.cls, s.id
  LOOP
    PERFORM pg_advisory_xact_lock(v_key);
  END LOOP;
  PERFORM "billing"."funding_actor_hold"(p_actor_user_id, p_actor_tenant_id, 'ACTOR');
  IF NOT "billing"."funding_step_up_ok"(p_step_up_grant_id, p_actor_user_id, p_actor_tenant_id, p_session_id,
       'prepaid.funding.approve',
       jsonb_build_object('requestId', p_request_id::text, 'expectedDetailsHash', p_expected_details_hash)) THEN
    RAISE EXCEPTION 'a confirmed prepaid.funding.approve step-up consumed in this transaction is required' USING ERRCODE = 'FN003';
  END IF;

  SELECT r.* INTO q FROM public."PrepaidFundingRequest" r WHERE r."id" = p_request_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'funding request not found' USING ERRCODE = 'FN008';
  END IF;
  IF q."status" = 'PENDING' AND q."expiresAt" <= now() THEN
    PERFORM "billing"."prepaid_funding_expire_locked"(q."id", p_actor_user_id, p_actor_tenant_id);
    RETURN QUERY SELECT q."id", 'EXPIRED'::text, NULL::uuid, now();
    RETURN;
  END IF;
  IF q."status" <> 'PENDING' THEN
    RAISE EXCEPTION 'funding request already decided' USING ERRCODE = 'FN009';
  END IF;
  IF q."detailsHash" <> p_expected_details_hash THEN
    RAISE EXCEPTION 'the reviewed details are stale' USING ERRCODE = 'FN012';
  END IF;
  IF q."requesterUserId" = p_actor_user_id THEN
    RAISE EXCEPTION 'the requester cannot approve their own funding request' USING ERRCODE = 'FN020';
  END IF;
  PERFORM "billing"."funding_actor_hold"(q."requesterUserId", q."requesterTenantId", 'REQUESTER');

  SELECT * INTO v_op FROM public."FinancialOperation" o
   WHERE o."key" = 'prepaid.funding.manual' AND o."deletedAt" IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'prepaid funding is not available' USING ERRCODE = 'FN014';
  END IF;
  SELECT * INTO v_lock FROM "billing"."billing_account_lock_ordered"(ARRAY[q."billingAccountId"]);
  SELECT b."tenantId", b."currency", b."mode", b."accountNumber" INTO v_ba
    FROM public."BillingAccount" b WHERE b."id" = q."billingAccountId";
  IF v_ba."mode" <> 'PREPAID' OR v_ba."currency" <> q."currency" OR v_ba."tenantId" <> q."tenantId" THEN
    RAISE EXCEPTION 'billing account is not fundable' USING ERRCODE = 'FN006';
  END IF;
  IF NOT (v_lock.status = ANY (v_op."allowedStatuses")) THEN
    RAISE EXCEPTION 'billing account status does not allow funding' USING ERRCODE = 'FN007';
  END IF;
  SELECT l."id" INTO v_funds FROM public."LedgerAccount" l
   WHERE l."billingAccountId" = q."billingAccountId" AND l."tenantId" = q."tenantId" AND l."currency" = q."currency"
     AND l."code" = 'customer_funds:' || v_ba."accountNumber" AND l."status" = 'ACTIVE';
  IF v_funds IS NULL THEN
    RAISE EXCEPTION 'billing account is not fundable' USING ERRCODE = 'FN006';
  END IF;
  SELECT l."id" INTO v_clearing FROM public."LedgerAccount" l
   WHERE l."tenantId" IS NULL AND l."billingAccountId" IS NULL AND l."currency" = q."currency"
     AND l."code" = 'cash_clearing:' || q."currency"::text AND l."status" = 'ACTIVE';
  IF v_clearing IS NULL THEN
    RAISE EXCEPTION 'prepaid funding is not available' USING ERRCODE = 'FN014';
  END IF;

  v_micros := q."amountMinor" * (power(10::numeric, 6 - "billing"."currency_minor_digits"(q."currency")))::bigint;

  INSERT INTO public."LedgerPostingAuthorization"
    ("transactionXid", "operation", "actorUserId", "actorTenantId", "tenantId", "billingAccountId",
     "currency", "ledgerAccountIds", "stepUpGrantId")
  VALUES (pg_current_xact_id(), v_op."key", p_actor_user_id, p_actor_tenant_id, q."tenantId",
          q."billingAccountId", q."currency", ARRAY[v_clearing, v_funds], p_step_up_grant_id)
  RETURNING "id" INTO v_auth;

  PERFORM set_config('app.tenant_id', q."tenantId"::text, true);
  PERFORM set_config('app.actor_id', p_actor_user_id::text, true);
  PERFORM set_config('app.is_platform', 'off', true);
  v_txn := "billing"."ledger_post"(jsonb_build_object(
    'operation', v_op."key",
    'ownerTenantId', q."tenantId"::text,
    'currency', q."currency"::text,
    'effectiveAt', now(),
    'sourceType', 'prepaid_funding_request',
    'sourceRef', q."id"::text,
    'actorId', p_actor_user_id::text,
    'idempotencyKey', 'prepaid.funding:' || q."id"::text,
    'requestFingerprint', q."detailsHash",
    'fingerprintVersion', 1,
    'authorizationId', v_auth::text,
    'legs', jsonb_build_array(
      jsonb_build_object('accountId', v_clearing::text, 'amountMicros', v_micros),
      jsonb_build_object('accountId', v_funds::text, 'amountMicros', -v_micros))));

  UPDATE public."PrepaidFundingRequest" r
     SET "status" = 'APPROVED', "decidedByUserId" = p_actor_user_id, "decisionStepUpGrantId" = p_step_up_grant_id,
         "decidedAt" = now(), "ledgerTransactionId" = v_txn, "updatedAt" = now()
   WHERE r."id" = q."id";
  PERFORM "billing"."prepaid_funding_audit"('prepaid.funding.approve', 'FUNDING_APPROVED', p_actor_user_id,
    p_actor_tenant_id, p_step_up_grant_id, q."id", 'PENDING', 'APPROVED', v_txn);
  RETURN QUERY SELECT q."id", 'APPROVED'::text, v_txn, now();
END
$fn$;

-- ============================ D. RR-2-AUD: ALLOWED rows bound to real changes ===
-- SECURITY DEFINER (owner telvyn_ledger_fn, which already reads these tables for
-- BP010 / BL010). DEFERRED to COMMIT, so the order of the change and its audit row
-- inside the transaction does not matter; SET CONSTRAINTS ... IMMEDIATE only makes it
-- fire earlier. The financial service still writes the row's content (RR-2-AUD-META).
CREATE FUNCTION "billing"."financial_audit_change_bound"() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF NEW."decision" <> 'ALLOWED'::public."FinancialAuditDecision" THEN
    RETURN NULL;
  END IF;
  IF NEW."operation" = 'billing_account.provision' THEN
    IF NEW."billingAccountId" IS NULL
       OR NOT EXISTS (
         SELECT 1 FROM public."BillingAccount" b
          WHERE b."id" = NEW."billingAccountId" AND b."tenantId" = NEW."tenantId"
            AND b."provisionedByUserId" = NEW."actorUserId"
            AND b."createdAt" = transaction_timestamp())
       OR (SELECT count(*) FROM public."FinancialAuditEvent" e
            WHERE e."billingAccountId" = NEW."billingAccountId" AND e."operation" = 'billing_account.provision'
              AND e."decision" = 'ALLOWED'::public."FinancialAuditDecision") <> 1 THEN
      RAISE EXCEPTION 'an ALLOWED provisioning audit row must describe exactly one provisioning of this transaction'
        USING ERRCODE = 'FA007';
    END IF;
  ELSIF NEW."operation" = 'billing_account.transition' THEN
    IF NEW."billingAccountId" IS NULL OR NEW."idempotencyKey" IS NULL
       OR NOT EXISTS (
         SELECT 1 FROM public."BillingAccountTransition" t
          WHERE t."billingAccountId" = NEW."billingAccountId" AND t."tenantId" = NEW."tenantId"
            AND t."idempotencyKey" = NEW."idempotencyKey"
            AND t."actorUserId" = NEW."actorUserId" AND t."actorTenantId" = NEW."actorTenantId"
            AND t."createdAt" = transaction_timestamp())
       OR (SELECT count(*) FROM public."FinancialAuditEvent" e
            WHERE e."billingAccountId" = NEW."billingAccountId" AND e."operation" = 'billing_account.transition'
              AND e."idempotencyKey" = NEW."idempotencyKey"
              AND e."decision" = 'ALLOWED'::public."FinancialAuditDecision") <> 1 THEN
      RAISE EXCEPTION 'an ALLOWED transition audit row must describe exactly one transition of this transaction'
        USING ERRCODE = 'FA007';
    END IF;
  END IF;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION "billing"."financial_audit_change_bound"() FROM PUBLIC;
-- The schema owner creates the constraint trigger below (CREATE TRIGGER checks EXECUTE).
GRANT EXECUTE ON FUNCTION "billing"."financial_audit_change_bound"() TO telvyn_migrator;
RESET ROLE;
REVOKE CREATE ON SCHEMA "billing" FROM telvyn_ledger_fn;

CREATE CONSTRAINT TRIGGER "financial_audit_change_bound" AFTER INSERT ON "FinancialAuditEvent"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "billing"."financial_audit_change_bound"();

-- ============================ E. assertions ===================================
DO $$
DECLARE
  v_txt text;
BEGIN
  IF NOT has_column_privilege('telvyn_authn', 'public."User"', 'emailVerifiedAt', 'SELECT') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_authn must read User.emailVerifiedAt';
  END IF;
  IF has_column_privilege('telvyn_authn', 'public."User"', 'emailVerifiedAt', 'UPDATE')
     OR has_column_privilege('telvyn_authn', 'public."User"', 'email', 'UPDATE') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_authn must not write User.email / emailVerifiedAt';
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = 'billing.prepaid_funding_request_approve(uuid,uuid,uuid,uuid,uuid,text)'::regprocedure;
  IF v_txt NOT LIKE '%DL-1%' OR v_txt NOT LIKE '%ORDER BY s.cls, s.id%' THEN
    RAISE EXCEPTION 'ASSERT: approval lock order missing';
  END IF;
  IF pg_get_userbyid((SELECT proowner FROM pg_proc WHERE oid = 'billing.prepaid_funding_request_approve(uuid,uuid,uuid,uuid,uuid,text)'::regprocedure)) <> 'telvyn_ledger_fn'
     OR pg_get_userbyid((SELECT proowner FROM pg_proc WHERE oid = 'billing.financial_audit_change_bound()'::regprocedure)) <> 'telvyn_ledger_fn' THEN
    RAISE EXCEPTION 'ASSERT: function owners changed';
  END IF;
  IF has_function_privilege('telvyn_finance', 'billing.financial_audit_change_bound()', 'EXECUTE')
     OR has_function_privilege('telvyn_app', 'billing.financial_audit_change_bound()', 'EXECUTE') THEN
    RAISE EXCEPTION 'ASSERT: runtime identities must not execute financial_audit_change_bound';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'financial_audit_change_bound' AND tgdeferrable AND tginitdeferred) THEN
    RAISE EXCEPTION 'ASSERT: financial_audit_change_bound must be DEFERRABLE INITIALLY DEFERRED';
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = 'billing.authn_message_outbox_guard()'::regprocedure;
  IF v_txt NOT LIKE '%30 days%' OR v_txt NOT LIKE '%[redacted]%' THEN
    RAISE EXCEPTION 'ASSERT: outbox retention / redaction missing';
  END IF;
END
$$;
