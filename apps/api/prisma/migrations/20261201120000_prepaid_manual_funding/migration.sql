-- =============================================================================
-- Phase 13-3C — prepaid manual funding (ADR-0026).
--
-- 1. RR-2 (F8): the database verifies the operation digest. billing.operation_digest
--    reproduces the TypeScript canonical digest (ADR-0025 I4). The seven pre-existing
--    step-up-protected writers are renamed <name>_core (bodies unchanged) and replaced,
--    under their original names and signatures, by digest-binding wrappers owned by the
--    same NOLOGIN owner: a grant whose stored operationDigest is not the digest of the
--    wrapper's own arguments is refused with the function's existing step-up SQLSTATE
--    (BP003 / BL003 / FG003). telvyn_finance keeps EXECUTE on the wrappers only.
-- 2. RR-TXSIG-001 (F9): out-of-band transaction confirmation. StepUpConfirmation and
--    AuthnMessageOutbox belong to the authentication trust domain (telvyn_authn only).
--    A grant for a confirmation-required purpose cannot be inserted without a
--    confirmation of the same binding confirmed in the same transaction (SG005).
--    Changing a user's email revokes that user's financial assignments (EMAIL_CHANGED).
-- 3. Prepaid manual funding (F1-F5): platform cash_clearing accounts, the catalogue row
--    prepaid.funding.manual (DEDICATED; ledger_context_authorize refuses it, LC008), the
--    governed permission billing.funding.manual, PrepaidFundingRequest (maker-checker for
--    every amount) and the four SECURITY DEFINER workflow functions (owner
--    telvyn_ledger_fn, EXECUTE telvyn_finance only). Only those functions may write the
--    ALLOWED prepaid.funding.* financial audit rows (FA006); every request change requires
--    one in the same transaction (deferred FN090).
--
-- No existing row is modified or deleted. Rows added: one FinancialOperation, one
-- FinancialPermissionPolicy, one platform LedgerAccount per currency. No assignment.
-- Runs as telvyn_migrator inside the migration window (scripts/db/ledger-migration-pre.sql).
-- =============================================================================

-- ============================ 0. preconditions ================================
DO $$
BEGIN
  IF current_setting('server_version_num')::int < 180000 THEN
    RAISE EXCEPTION 'prepaid manual funding requires PostgreSQL 18+';
  END IF;
  IF NOT pg_has_role(current_user, 'telvyn_fin_gov', 'SET') OR NOT pg_has_role(current_user, 'telvyn_ledger_fn', 'SET') THEN
    RAISE EXCEPTION 'migration window not open - run scripts/db/ledger-migration-pre.sql first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'telvyn_app')
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'telvyn_authn')
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'telvyn_finance') THEN
    RAISE EXCEPTION 'runtime identities missing - run scripts/db/trust-roles-bootstrap.sql first';
  END IF;
  -- Production catalogue is empty before 13-3C; an E2E-marked database may hold only
  -- schema-owner fixture rows in the reserved e2e_fixture.* namespace (drift check TB-R7).
  IF EXISTS (SELECT 1 FROM public."FinancialOperation" WHERE "key" NOT LIKE 'e2e\_fixture.%') THEN
    RAISE EXCEPTION 'the operation catalogue is expected to hold no production row before 13-3C';
  END IF;
  IF to_regprocedure('billing.fin_gov_actor_check(uuid,uuid,uuid,uuid,text,text)') IS NULL
     OR to_regprocedure('billing.ledger_post(jsonb)') IS NULL THEN
    RAISE EXCEPTION 'migration order is broken';
  END IF;
END
$$;

-- ============================ A. Prisma-managed DDL ===========================
-- AlterTable
ALTER TABLE "StepUpGrant" ADD COLUMN     "confirmationId" UUID;

-- AlterTable
ALTER TABLE "FinancialOperation" ADD COLUMN     "authorizationPath" TEXT NOT NULL DEFAULT 'CONTEXT';

-- CreateTable
CREATE TABLE "StepUpConfirmation" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "userId" UUID NOT NULL,
    "sessionId" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "purpose" TEXT NOT NULL,
    "operationDigest" TEXT NOT NULL,
    "codeMac" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMPTZ(6) NOT NULL,
    "confirmedAt" TIMESTAMPTZ(6),
    "supersededAt" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StepUpConfirmation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuthnMessageOutbox" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "userId" UUID NOT NULL,
    "confirmationId" UUID,
    "channel" TEXT NOT NULL,
    "toAddress" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "sentAt" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuthnMessageOutbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PrepaidFundingRequest" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "tenantId" UUID NOT NULL,
    "billingAccountId" UUID NOT NULL,
    "currency" "Currency" NOT NULL,
    "amountMinor" BIGINT NOT NULL,
    "bankReference" TEXT NOT NULL,
    "valueDate" DATE NOT NULL,
    "detailsHash" TEXT NOT NULL,
    "requesterUserId" UUID NOT NULL,
    "requesterTenantId" UUID NOT NULL,
    "requesterMembershipId" UUID NOT NULL,
    "requestStepUpGrantId" UUID NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ(6) NOT NULL,
    "decidedByUserId" UUID,
    "decisionStepUpGrantId" UUID,
    "decisionReasonCode" TEXT,
    "decidedAt" TIMESTAMPTZ(6),
    "ledgerTransactionId" UUID,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PrepaidFundingRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "StepUpConfirmation_userId_purpose_createdAt_idx" ON "StepUpConfirmation"("userId", "purpose", "createdAt");

-- CreateIndex
CREATE INDEX "StepUpConfirmation_sessionId_idx" ON "StepUpConfirmation"("sessionId");

-- CreateIndex
CREATE INDEX "StepUpConfirmation_tenantId_idx" ON "StepUpConfirmation"("tenantId");

-- CreateIndex
CREATE INDEX "StepUpConfirmation_expiresAt_idx" ON "StepUpConfirmation"("expiresAt");

-- CreateIndex
CREATE INDEX "AuthnMessageOutbox_sentAt_createdAt_idx" ON "AuthnMessageOutbox"("sentAt", "createdAt");

-- CreateIndex
CREATE INDEX "AuthnMessageOutbox_userId_createdAt_idx" ON "AuthnMessageOutbox"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "AuthnMessageOutbox_confirmationId_idx" ON "AuthnMessageOutbox"("confirmationId");

-- CreateIndex
CREATE UNIQUE INDEX "PrepaidFundingRequest_requestStepUpGrantId_key" ON "PrepaidFundingRequest"("requestStepUpGrantId");

-- CreateIndex
CREATE UNIQUE INDEX "PrepaidFundingRequest_decisionStepUpGrantId_key" ON "PrepaidFundingRequest"("decisionStepUpGrantId");

-- CreateIndex
CREATE UNIQUE INDEX "PrepaidFundingRequest_ledgerTransactionId_key" ON "PrepaidFundingRequest"("ledgerTransactionId");

-- CreateIndex
CREATE INDEX "PrepaidFundingRequest_status_createdAt_idx" ON "PrepaidFundingRequest"("status", "createdAt");

-- CreateIndex
CREATE INDEX "PrepaidFundingRequest_tenantId_createdAt_idx" ON "PrepaidFundingRequest"("tenantId", "createdAt");

-- CreateIndex
CREATE INDEX "PrepaidFundingRequest_billingAccountId_createdAt_idx" ON "PrepaidFundingRequest"("billingAccountId", "createdAt");

-- CreateIndex
CREATE INDEX "PrepaidFundingRequest_requesterTenantId_idx" ON "PrepaidFundingRequest"("requesterTenantId");

-- CreateIndex
CREATE INDEX "PrepaidFundingRequest_requesterMembershipId_idx" ON "PrepaidFundingRequest"("requesterMembershipId");

-- CreateIndex
CREATE INDEX "PrepaidFundingRequest_decidedByUserId_idx" ON "PrepaidFundingRequest"("decidedByUserId");

-- CreateIndex
CREATE UNIQUE INDEX "PrepaidFundingRequest_requesterUserId_idempotencyKey_key" ON "PrepaidFundingRequest"("requesterUserId", "idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "StepUpGrant_confirmationId_key" ON "StepUpGrant"("confirmationId");

-- AddForeignKey
ALTER TABLE "StepUpGrant" ADD CONSTRAINT "StepUpGrant_confirmationId_fkey" FOREIGN KEY ("confirmationId") REFERENCES "StepUpConfirmation"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "StepUpConfirmation" ADD CONSTRAINT "StepUpConfirmation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "StepUpConfirmation" ADD CONSTRAINT "StepUpConfirmation_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "Session"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "StepUpConfirmation" ADD CONSTRAINT "StepUpConfirmation_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "AuthnMessageOutbox" ADD CONSTRAINT "AuthnMessageOutbox_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "AuthnMessageOutbox" ADD CONSTRAINT "AuthnMessageOutbox_confirmationId_fkey" FOREIGN KEY ("confirmationId") REFERENCES "StepUpConfirmation"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "PrepaidFundingRequest" ADD CONSTRAINT "PrepaidFundingRequest_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "PrepaidFundingRequest" ADD CONSTRAINT "PrepaidFundingRequest_billingAccountId_tenantId_currency_fkey" FOREIGN KEY ("billingAccountId", "tenantId", "currency") REFERENCES "BillingAccount"("id", "tenantId", "currency") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "PrepaidFundingRequest" ADD CONSTRAINT "PrepaidFundingRequest_requesterUserId_fkey" FOREIGN KEY ("requesterUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "PrepaidFundingRequest" ADD CONSTRAINT "PrepaidFundingRequest_requesterTenantId_fkey" FOREIGN KEY ("requesterTenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "PrepaidFundingRequest" ADD CONSTRAINT "PrepaidFundingRequest_requesterMembershipId_fkey" FOREIGN KEY ("requesterMembershipId") REFERENCES "Membership"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "PrepaidFundingRequest" ADD CONSTRAINT "PrepaidFundingRequest_requestStepUpGrantId_fkey" FOREIGN KEY ("requestStepUpGrantId") REFERENCES "StepUpGrant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "PrepaidFundingRequest" ADD CONSTRAINT "PrepaidFundingRequest_decidedByUserId_fkey" FOREIGN KEY ("decidedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "PrepaidFundingRequest" ADD CONSTRAINT "PrepaidFundingRequest_decisionStepUpGrantId_fkey" FOREIGN KEY ("decisionStepUpGrantId") REFERENCES "StepUpGrant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "PrepaidFundingRequest" ADD CONSTRAINT "PrepaidFundingRequest_ledgerTransactionId_fkey" FOREIGN KEY ("ledgerTransactionId") REFERENCES "LedgerTransaction"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ============================ B. pure helpers (owner telvyn_ledger_fn) ========
GRANT CREATE ON SCHEMA "billing" TO telvyn_ledger_fn, telvyn_fin_gov;
SET LOCAL ROLE telvyn_ledger_fn;

-- B1. Canonical JSON (ADR-0025 I4 / ADR-0026 F8): keys sorted in byte order at every
--     depth, no whitespace, strings escaped as JSON.stringify escapes them (to_json(text)
--     produces the same escapes), booleans and null as is. Numbers are refused: every
--     digested detail is a string or a boolean.
CREATE FUNCTION "billing"."canonical_json"(p_value jsonb)
  RETURNS text LANGUAGE plpgsql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_out text;
BEGIN
  CASE jsonb_typeof(p_value)
    WHEN 'null' THEN RETURN 'null';
    WHEN 'boolean' THEN RETURN CASE WHEN p_value = 'true'::jsonb THEN 'true' ELSE 'false' END;
    WHEN 'string' THEN RETURN to_json(p_value #>> '{}')::text;
    WHEN 'array' THEN
      SELECT '[' || coalesce(string_agg("billing"."canonical_json"(e.value), ',' ORDER BY e.ord), '') || ']'
        INTO v_out FROM jsonb_array_elements(p_value) WITH ORDINALITY AS e(value, ord);
      RETURN v_out;
    WHEN 'object' THEN
      SELECT '{' || coalesce(string_agg(to_json(o.key)::text || ':' || "billing"."canonical_json"(o.value),
                                        ',' ORDER BY o.key COLLATE "C"), '') || '}'
        INTO v_out FROM jsonb_each(p_value) AS o;
      RETURN v_out;
    ELSE
      RAISE EXCEPTION 'canonical_json: numbers are not part of any operation digest' USING ERRCODE = '22023';
  END CASE;
END
$fn$;

-- B2. od = SHA-256 hex(canonical_json({purpose, details})).
CREATE FUNCTION "billing"."operation_digest"(p_purpose text, p_details jsonb)
  RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT encode(sha256(convert_to(
           "billing"."canonical_json"(jsonb_build_object('purpose', p_purpose, 'details', p_details)), 'UTF8')), 'hex')
$fn$;

-- B3. The purposes that need an out-of-band confirmation (F9) — the single source.
CREATE FUNCTION "billing"."step_up_requires_confirmation"(p_purpose text)
  RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT coalesce(p_purpose IN ('prepaid.funding.request', 'prepaid.funding.approve'), false)
$fn$;

-- B4. Minor-unit exponent of a currency (ISO 4217): JPY 0, every other supported 2.
CREATE FUNCTION "billing"."currency_minor_digits"(p_currency public."Currency")
  RETURNS integer LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT CASE p_currency WHEN 'JPY' THEN 0 ELSE 2 END
$fn$;

-- B5. True when grant p_grant_id carries exactly the digest of (purpose, details).
--     SECURITY INVOKER: the caller (a definer owner) needs SELECT("operationDigest").
CREATE FUNCTION "billing"."step_up_digest_matches"(p_grant_id uuid, p_purpose text, p_details jsonb)
  RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM public."StepUpGrant" g
     WHERE g."id" = p_grant_id AND g."purpose" = p_purpose
       AND g."operationDigest" IS NOT NULL
       AND g."operationDigest" = "billing"."operation_digest"(p_purpose, p_details))
$fn$;

REVOKE ALL ON FUNCTION "billing"."canonical_json"(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."operation_digest"(text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."step_up_requires_confirmation"(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."currency_minor_digits"(public."Currency") FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."step_up_digest_matches"(uuid, text, jsonb) FROM PUBLIC;
-- The governance owner's wrappers call the digest helpers as themselves.
GRANT EXECUTE ON FUNCTION "billing"."canonical_json"(jsonb) TO telvyn_fin_gov, telvyn_migrator;
GRANT EXECUTE ON FUNCTION "billing"."operation_digest"(text, jsonb) TO telvyn_fin_gov, telvyn_migrator;
GRANT EXECUTE ON FUNCTION "billing"."step_up_digest_matches"(uuid, text, jsonb) TO telvyn_fin_gov;
-- Pure predicate used by the invoker guard on StepUpGrant (issuer telvyn_authn, owner fixtures).
GRANT EXECUTE ON FUNCTION "billing"."step_up_requires_confirmation"(text) TO telvyn_authn, telvyn_migrator;
-- CHECK expressions run with the writer's EXECUTE privilege (owner fixtures write funding rows in tests).
GRANT EXECUTE ON FUNCTION "billing"."currency_minor_digits"(public."Currency") TO telvyn_migrator;
RESET ROLE;

-- ============================ C. out-of-band confirmation (F9) ================
ALTER TABLE "StepUpConfirmation"
  ADD CONSTRAINT "StepUpConfirmation_purpose_chk" CHECK ("billing"."step_up_requires_confirmation"("purpose")),
  ADD CONSTRAINT "StepUpConfirmation_digest_chk" CHECK ("operationDigest" ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT "StepUpConfirmation_mac_chk" CHECK ("codeMac" ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT "StepUpConfirmation_attempts_chk" CHECK ("attempts" BETWEEN 0 AND 5),
  ADD CONSTRAINT "StepUpConfirmation_lifetime_chk"
    CHECK ("expiresAt" > "createdAt" AND "expiresAt" <= "createdAt" + interval '300 seconds'),
  ADD CONSTRAINT "StepUpConfirmation_outcome_chk" CHECK ("confirmedAt" IS NULL OR "supersededAt" IS NULL);

ALTER TABLE "AuthnMessageOutbox"
  ADD CONSTRAINT "AuthnMessageOutbox_channel_chk" CHECK ("channel" = 'EMAIL'),
  ADD CONSTRAINT "AuthnMessageOutbox_to_chk" CHECK (char_length("toAddress") BETWEEN 3 AND 320),
  ADD CONSTRAINT "AuthnMessageOutbox_subject_chk" CHECK (char_length("subject") BETWEEN 1 AND 200),
  ADD CONSTRAINT "AuthnMessageOutbox_body_chk" CHECK (char_length("body") BETWEEN 1 AND 8192);

-- C1. Confirmation state machine (SECURITY INVOKER, fires for every writer).
--     SC001 binding immutable; SC002 confirm once, before expiry, only after an attempt was
--     reserved (attempts >= 1; the authentication service reserves the attempt atomically
--     BEFORE it compares the code), never after superseding; SC003 attempts only grow by
--     one; SC004 never deleted.
CREATE FUNCTION "billing"."step_up_confirmation_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'step-up confirmations are never deleted' USING ERRCODE = 'SC004';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."confirmedAt" IS NOT NULL OR NEW."supersededAt" IS NOT NULL OR NEW."attempts" <> 0 THEN
      RAISE EXCEPTION 'a step-up confirmation is created open' USING ERRCODE = 'SC002';
    END IF;
    NEW."createdAt" := now();
    NEW."updatedAt" := now();
    IF NEW."expiresAt" <= clock_timestamp() OR NEW."expiresAt" > now() + interval '300 seconds' THEN
      RAISE EXCEPTION 'a step-up confirmation lives at most 300 seconds' USING ERRCODE = 'SC002';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW."id" <> OLD."id" OR NEW."userId" <> OLD."userId" OR NEW."sessionId" <> OLD."sessionId"
     OR NEW."tenantId" <> OLD."tenantId" OR NEW."purpose" <> OLD."purpose"
     OR NEW."operationDigest" <> OLD."operationDigest" OR NEW."codeMac" <> OLD."codeMac"
     OR NEW."expiresAt" <> OLD."expiresAt" OR NEW."createdAt" <> OLD."createdAt" THEN
    RAISE EXCEPTION 'step-up confirmation binding is immutable' USING ERRCODE = 'SC001';
  END IF;
  IF OLD."confirmedAt" IS NOT NULL OR OLD."supersededAt" IS NOT NULL THEN
    RAISE EXCEPTION 'a confirmed or superseded confirmation is final' USING ERRCODE = 'SC002';
  END IF;
  IF NEW."attempts" NOT IN (OLD."attempts", OLD."attempts" + 1) THEN
    RAISE EXCEPTION 'confirmation attempts only grow by one' USING ERRCODE = 'SC003';
  END IF;
  IF NEW."confirmedAt" IS NOT NULL THEN
    IF NEW."supersededAt" IS NOT NULL OR NEW."attempts" < 1
       OR OLD."expiresAt" <= clock_timestamp() OR OLD."expiresAt" <= transaction_timestamp() THEN
      RAISE EXCEPTION 'the confirmation cannot be confirmed' USING ERRCODE = 'SC002';
    END IF;
    NEW."confirmedAt" := now();
  END IF;
  IF NEW."supersededAt" IS NOT NULL THEN
    NEW."supersededAt" := now();
  END IF;
  NEW."updatedAt" := now();
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION "billing"."step_up_confirmation_guard"() FROM PUBLIC;
CREATE TRIGGER "step_up_confirmation_guard" BEFORE INSERT OR UPDATE OR DELETE ON "StepUpConfirmation"
  FOR EACH ROW EXECUTE FUNCTION "billing"."step_up_confirmation_guard"();
CREATE TRIGGER "step_up_confirmation_no_truncate" BEFORE TRUNCATE ON "StepUpConfirmation"
  FOR EACH STATEMENT EXECUTE FUNCTION "billing"."step_up_confirmation_guard"();
CREATE TRIGGER "step_up_confirmation_writer_guard" BEFORE INSERT OR UPDATE OR DELETE ON "StepUpConfirmation"
  FOR EACH ROW EXECUTE FUNCTION "billing"."trust_writer_guard"('telvyn_authn');

-- C2. Outbox: authn-written; only the delivery stamp changes; never deleted. Any
--     update (the sender's delivery stamp, or a redaction-only update of an expired
--     unsent message) replaces the one-time code line, so a code is stored in plain
--     text only while it can still be delivered (review finding F3).
CREATE FUNCTION "billing"."authn_message_outbox_guard"() RETURNS trigger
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
  IF OLD."sentAt" IS NULL AND NEW."sentAt" IS NOT NULL THEN
    NEW."sentAt" := now();
  END IF;
  NEW."updatedAt" := now();
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION "billing"."authn_message_outbox_guard"() FROM PUBLIC;
CREATE TRIGGER "authn_message_outbox_guard" BEFORE INSERT OR UPDATE OR DELETE ON "AuthnMessageOutbox"
  FOR EACH ROW EXECUTE FUNCTION "billing"."authn_message_outbox_guard"();
CREATE TRIGGER "authn_message_outbox_no_truncate" BEFORE TRUNCATE ON "AuthnMessageOutbox"
  FOR EACH STATEMENT EXECUTE FUNCTION "billing"."authn_message_outbox_guard"();
CREATE TRIGGER "authn_message_outbox_writer_guard" BEFORE INSERT OR UPDATE OR DELETE ON "AuthnMessageOutbox"
  FOR EACH ROW EXECUTE FUNCTION "billing"."trust_writer_guard"('telvyn_authn');

-- C3. Step-up grant guard: 20261201090000 semantics (SG001-SG003, DB-clock stamping,
--     digest immutable) plus confirmationId in the immutable binding and SG005: a grant
--     for a confirmation-required purpose needs a confirmation of the SAME user,
--     session, tenant, purpose and digest, confirmed in THIS transaction; any other
--     purpose carries no confirmation.
CREATE OR REPLACE FUNCTION "billing"."step_up_grant_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."consumedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'a step-up grant cannot be issued already consumed' USING ERRCODE = 'SG003';
    END IF;
    IF "billing"."step_up_requires_confirmation"(NEW."purpose") THEN
      IF NEW."confirmationId" IS NULL OR NEW."operationDigest" IS NULL OR NOT EXISTS (
           SELECT 1 FROM public."StepUpConfirmation" c
            WHERE c."id" = NEW."confirmationId" AND c."userId" = NEW."userId"
              AND c."sessionId" = NEW."sessionId" AND c."tenantId" = NEW."tenantId"
              AND c."purpose" = NEW."purpose" AND c."operationDigest" = NEW."operationDigest"
              AND c."confirmedAt" = now() AND c."supersededAt" IS NULL) THEN
        RAISE EXCEPTION 'this purpose requires an out-of-band confirmation confirmed in this transaction'
          USING ERRCODE = 'SG005';
      END IF;
    ELSIF NEW."confirmationId" IS NOT NULL THEN
      RAISE EXCEPTION 'this purpose takes no out-of-band confirmation' USING ERRCODE = 'SG005';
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
     OR NEW."operationDigest" IS DISTINCT FROM OLD."operationDigest"
     OR NEW."confirmationId" IS DISTINCT FROM OLD."confirmationId" THEN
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

-- ============================ D. funding schema (F1-F4) =======================
-- D1. Catalogue authorization path (F3).
ALTER TABLE "FinancialOperation"
  ADD CONSTRAINT "FinancialOperation_authorization_path_chk" CHECK ("authorizationPath" IN ('CONTEXT', 'DEDICATED'));

-- D2. Platform counterparty accounts (F1): the cash_clearing: prefix is reserved to
--     exactly one platform ASSET / DEBIT account per currency.
ALTER TABLE "LedgerAccount"
  ADD CONSTRAINT "LedgerAccount_cash_clearing_reserved_chk"
  CHECK (NOT starts_with("code", 'cash_clearing:')
         OR ("tenantId" IS NULL AND "billingAccountId" IS NULL
             AND "code" = 'cash_clearing:' || "currency"::text
             AND "type" = 'ASSET' AND "normalBalance" = 'DEBIT'));
CREATE UNIQUE INDEX "LedgerAccount_cash_clearing_currency_key"
  ON "LedgerAccount"("currency") WHERE starts_with("code", 'cash_clearing:');

INSERT INTO "LedgerAccount" ("id", "tenantId", "currency", "code", "name", "type", "normalBalance", "status")
SELECT uuidv7(), NULL, c.cur, 'cash_clearing:' || c.cur::text,
       'Cash clearing - verified bank receipts awaiting reconciliation (' || c.cur::text || ')',
       'ASSET', 'DEBIT', 'ACTIVE'
  FROM unnest(enum_range(NULL::"Currency")) AS c(cur)
 ORDER BY c.cur;

-- D3. Funding request integrity.
ALTER TABLE "PrepaidFundingRequest"
  ADD CONSTRAINT "PrepaidFundingRequest_status_chk"
    CHECK ("status" IN ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'EXPIRED')),
  ADD CONSTRAINT "PrepaidFundingRequest_amount_chk"
    CHECK ("amountMinor" > 0 AND "amountMinor" <= power(10::numeric, 9 + "billing"."currency_minor_digits"("currency"))),
  ADD CONSTRAINT "PrepaidFundingRequest_bank_reference_chk" CHECK ("bankReference" ~ '^[A-Z0-9][A-Z0-9./-]{3,34}$'),
  ADD CONSTRAINT "PrepaidFundingRequest_details_hash_chk" CHECK ("detailsHash" ~ '^v1:[0-9a-f]{64}$'),
  ADD CONSTRAINT "PrepaidFundingRequest_idempotency_key_chk" CHECK ("idempotencyKey" ~ '^[A-Za-z0-9._:-]{16,128}$'),
  ADD CONSTRAINT "PrepaidFundingRequest_reason_chk"
    CHECK ("decisionReasonCode" IS NULL OR "decisionReasonCode" ~ '^[A-Z][A-Z0-9_]{2,63}$'),
  ADD CONSTRAINT "PrepaidFundingRequest_ttl_chk"
    CHECK ("expiresAt" > "createdAt" AND "expiresAt" <= "createdAt" + interval '24 hours'),
  ADD CONSTRAINT "PrepaidFundingRequest_outcome_chk" CHECK (
    ("status" = 'PENDING' AND "decidedByUserId" IS NULL AND "decisionStepUpGrantId" IS NULL
       AND "decisionReasonCode" IS NULL AND "decidedAt" IS NULL AND "ledgerTransactionId" IS NULL)
    OR ("status" = 'APPROVED' AND "decidedByUserId" IS NOT NULL AND "decidedByUserId" <> "requesterUserId"
       AND "decisionStepUpGrantId" IS NOT NULL AND "decisionReasonCode" IS NULL
       AND "decidedAt" IS NOT NULL AND "ledgerTransactionId" IS NOT NULL)
    OR ("status" = 'REJECTED' AND "decidedByUserId" IS NOT NULL AND "decidedByUserId" <> "requesterUserId"
       AND "decisionStepUpGrantId" IS NOT NULL AND "decisionReasonCode" IS NOT NULL
       AND "decidedAt" IS NOT NULL AND "ledgerTransactionId" IS NULL)
    OR ("status" = 'CANCELLED' AND "decidedByUserId" = "requesterUserId"
       AND "decisionStepUpGrantId" IS NOT NULL AND "decisionReasonCode" IS NULL
       AND "decidedAt" IS NOT NULL AND "ledgerTransactionId" IS NULL)
    OR ("status" = 'EXPIRED' AND "decidedByUserId" IS NULL AND "decisionStepUpGrantId" IS NULL
       AND "decisionReasonCode" IS NULL AND "decidedAt" IS NOT NULL AND "ledgerTransactionId" IS NULL));
-- FN011: one live (PENDING or APPROVED) request per currency and NORMALIZED bank reference
-- (separators . / - removed: REF-123, REF123 and REF/123 are the same transfer).
CREATE UNIQUE INDEX "PrepaidFundingRequest_live_bank_reference_key"
  ON "PrepaidFundingRequest"("currency", (regexp_replace("bankReference", '[./-]', '', 'g'))) WHERE "status" IN ('PENDING', 'APPROVED');

-- D4. Request guard (SECURITY INVOKER): FN091 binding immutable, FN093 only
--     PENDING -> terminal, FN092 never deleted. The writer is telvyn_ledger_fn (C5).
CREATE FUNCTION "billing"."prepaid_funding_request_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'funding requests are never deleted' USING ERRCODE = 'FN092';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'PENDING' THEN
      RAISE EXCEPTION 'a funding request is created PENDING' USING ERRCODE = 'FN093';
    END IF;
    NEW."createdAt" := now();
    NEW."updatedAt" := now();
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - ARRAY['status', 'decidedByUserId', 'decisionStepUpGrantId', 'decisionReasonCode',
                            'decidedAt', 'ledgerTransactionId', 'updatedAt'])
     IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY['status', 'decidedByUserId', 'decisionStepUpGrantId', 'decisionReasonCode',
                            'decidedAt', 'ledgerTransactionId', 'updatedAt']) THEN
    RAISE EXCEPTION 'funding request binding is immutable' USING ERRCODE = 'FN091';
  END IF;
  IF OLD."status" <> 'PENDING' OR NEW."status" NOT IN ('APPROVED', 'REJECTED', 'CANCELLED', 'EXPIRED') THEN
    RAISE EXCEPTION 'funding request transition % -> % is not allowed', OLD."status", NEW."status" USING ERRCODE = 'FN093';
  END IF;
  NEW."decidedAt" := now();
  NEW."updatedAt" := now();
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION "billing"."prepaid_funding_request_guard"() FROM PUBLIC;
CREATE TRIGGER "prepaid_funding_request_guard" BEFORE INSERT OR UPDATE OR DELETE ON "PrepaidFundingRequest"
  FOR EACH ROW EXECUTE FUNCTION "billing"."prepaid_funding_request_guard"();
CREATE TRIGGER "prepaid_funding_request_no_truncate" BEFORE TRUNCATE ON "PrepaidFundingRequest"
  FOR EACH STATEMENT EXECUTE FUNCTION "billing"."prepaid_funding_request_guard"();
CREATE TRIGGER "prepaid_funding_request_writer_guard" BEFORE INSERT OR UPDATE OR DELETE ON "PrepaidFundingRequest"
  FOR EACH ROW EXECUTE FUNCTION "billing"."trust_writer_guard"('telvyn_ledger_fn');

-- D5. Financial audit: the funding definer owner may now insert (its own rows), and
--     ALLOWED prepaid.funding.* rows come ONLY from it (FA006). The general financial
--     service keeps every other audit row it wrote before.
DROP TRIGGER "financial_audit_event_writer_guard" ON "FinancialAuditEvent";
CREATE TRIGGER "financial_audit_event_writer_guard" BEFORE INSERT ON "FinancialAuditEvent"
  FOR EACH ROW EXECUTE FUNCTION "billing"."trust_writer_guard"('telvyn_finance', 'telvyn_ledger_fn');

CREATE FUNCTION "billing"."financial_audit_funding_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF starts_with(NEW."operation", 'prepaid.funding.')
     AND NEW."decision" = 'ALLOWED'::public."FinancialAuditDecision"
     AND current_user <> 'telvyn_ledger_fn'
     AND pg_catalog.pg_get_userbyid((SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID)) <> current_user THEN
    RAISE EXCEPTION 'ALLOWED funding audit events are written only by the funding functions' USING ERRCODE = 'FA006';
  END IF;
  IF current_user = 'telvyn_ledger_fn' AND NOT starts_with(NEW."operation", 'prepaid.funding.') THEN
    RAISE EXCEPTION 'the funding functions audit funding operations only' USING ERRCODE = 'FA006';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION "billing"."financial_audit_funding_guard"() FROM PUBLIC;
CREATE TRIGGER "financial_audit_funding_guard" BEFORE INSERT ON "FinancialAuditEvent"
  FOR EACH ROW EXECUTE FUNCTION "billing"."financial_audit_funding_guard"();
CREATE INDEX "FinancialAuditEvent_fundingRequestId_idx" ON "FinancialAuditEvent" ((("details" ->> 'fundingRequestId')))
  WHERE starts_with("operation", 'prepaid.funding.');

-- D6. Catalogue row (F3) and governed permission policy.
INSERT INTO "FinancialOperation" ("key", "permission", "actorScopes", "allowedStatuses", "authorizationPath")
VALUES ('prepaid.funding.manual', 'billing.funding.manual', ARRAY['PLATFORM']::text[],
        ARRAY['ACTIVE', 'SUSPENDED']::"BillingAccountStatus"[], 'DEDICATED');
INSERT INTO "FinancialPermissionPolicy" ("permissionKey", "allowedTenantTypes", "grantPath")
VALUES ('billing.funding.manual', ARRAY['PLATFORM']::"TenantType"[], 'GOVERNED');

-- D7. Email change revokes financial authority (F9 isolation).
ALTER TABLE "FinancialPermissionAssignment" DROP CONSTRAINT "FinancialPermissionAssignment_revocation_kind";
ALTER TABLE "FinancialPermissionAssignment" ADD CONSTRAINT "FinancialPermissionAssignment_revocation_kind"
  CHECK ("revocationKind" IS NULL OR "revocationKind" IN
         ('MANUAL', 'MEMBERSHIP_INACTIVE', 'USER_INACTIVE', 'MFA_DISABLED', 'TENANT_INACTIVE', 'EMAIL_CHANGED'));

-- ============================ E. privileges for the definer owners =============
-- telvyn_ledger_fn: the funding workflow (column-level where possible).
GRANT SELECT ("sessionId", "expiresAt", "createdAt", "operationDigest", "confirmationId") ON "StepUpGrant" TO telvyn_ledger_fn;
GRANT SELECT ("id", "userId", "revokedAt", "expiresAt") ON "Session" TO telvyn_ledger_fn;
-- G10 renders the funded tenant's name in the out-of-band confirmation (F9).
GRANT SELECT ("name") ON "Tenant" TO telvyn_ledger_fn;
GRANT SELECT ("id", "userId", "sessionId", "tenantId", "purpose", "operationDigest", "confirmedAt", "supersededAt")
  ON "StepUpConfirmation" TO telvyn_ledger_fn;
GRANT SELECT ("authorizationPath") ON "FinancialOperation" TO telvyn_ledger_fn;
GRANT SELECT, INSERT ON "PrepaidFundingRequest" TO telvyn_ledger_fn;
GRANT UPDATE ("status", "decidedByUserId", "decisionStepUpGrantId", "decisionReasonCode", "decidedAt",
              "ledgerTransactionId", "updatedAt") ON "PrepaidFundingRequest" TO telvyn_ledger_fn;
GRANT INSERT ("operation", "decision", "actorUserId", "actorTenantId", "tenantId", "billingAccountId", "permission",
              "stepUpGrantId", "reasonCode", "before", "after", "details", "ledgerTransactionId", "correlationId")
  ON "FinancialAuditEvent" TO telvyn_ledger_fn;
-- telvyn_fin_gov: the digest wrappers read the grant digest.
GRANT SELECT ("operationDigest") ON "StepUpGrant" TO telvyn_fin_gov;

-- ============================ F. RR-2 digest-bound wrappers (F8) ==============
-- Each wrapper calls the renamed core, then verifies that the grant's stored digest is the
-- digest of the wrapper's own arguments, and raises the core's step-up SQLSTATE if not.
-- The exception aborts the statement, so the core's writes never commit (RR-2).
-- F1. Provisioning and lifecycle (owner telvyn_ledger_fn).
SET LOCAL ROLE telvyn_ledger_fn;
ALTER FUNCTION "billing"."billing_account_provision"(uuid, uuid, uuid, uuid, public."Currency", text, boolean, text, text, text)
  RENAME TO "billing_account_provision_core";
ALTER FUNCTION "billing"."billing_account_transition"(uuid, uuid, uuid, uuid, public."BillingAccountStatus", text, text, text)
  RENAME TO "billing_account_transition_core";
REVOKE ALL ON FUNCTION "billing"."billing_account_provision_core"(uuid, uuid, uuid, uuid, public."Currency", text, boolean, text, text, text) FROM PUBLIC, telvyn_finance;
REVOKE ALL ON FUNCTION "billing"."billing_account_transition_core"(uuid, uuid, uuid, uuid, public."BillingAccountStatus", text, text, text) FROM PUBLIC, telvyn_finance;

CREATE FUNCTION "billing"."billing_account_provision"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_step_up_grant_id uuid, p_target_tenant_id uuid,
    p_currency public."Currency", p_label text, p_is_default boolean, p_number_suffix text,
    p_provisioning_key text, p_fingerprint text)
  RETURNS TABLE (billing_account_id uuid, ledger_account_id uuid, account_number text, label text,
                 currency public."Currency", is_default boolean, created_at timestamptz, replayed boolean)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  -- The core runs first, so its own refusals keep their order (actor, permission, grant).
  -- The digest is verified before returning; a mismatch raises, which rolls back every
  -- effect of the core in this statement - nothing commits without a matching digest.
  RETURN QUERY SELECT * FROM "billing"."billing_account_provision_core"(
    p_actor_user_id, p_actor_tenant_id, p_step_up_grant_id, p_target_tenant_id, p_currency, p_label,
    p_is_default, p_number_suffix, p_provisioning_key, p_fingerprint);
  IF p_step_up_grant_id IS NOT NULL AND p_target_tenant_id IS NOT NULL AND p_currency IS NOT NULL
     AND p_label IS NOT NULL AND p_is_default IS NOT NULL AND p_provisioning_key IS NOT NULL
     AND NOT "billing"."step_up_digest_matches"(p_step_up_grant_id, 'billing_account.provision',
           jsonb_build_object('targetTenantId', p_target_tenant_id::text, 'currency', p_currency::text,
                              'label', p_label, 'isDefault', p_is_default, 'idempotencyKey', p_provisioning_key)) THEN
    RAISE EXCEPTION 'billing_account_provision: the step-up grant does not authorize these details' USING ERRCODE = 'BP003';
  END IF;
END
$fn$;

CREATE FUNCTION "billing"."billing_account_transition"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_step_up_grant_id uuid, p_billing_account_id uuid,
    p_to_status public."BillingAccountStatus", p_reason_code text, p_idempotency_key text, p_fingerprint text)
  RETURNS TABLE (transition_id uuid, billing_account_id uuid, tenant_id uuid, account_number text,
                 from_status public."BillingAccountStatus", to_status public."BillingAccountStatus",
                 reason_code text, transitioned_at timestamptz, replayed boolean)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  -- The core runs first, so its own refusals keep their order (actor, permission, grant).
  -- The digest is verified before returning; a mismatch raises, which rolls back every
  -- effect of the core in this statement - nothing commits without a matching digest.
  RETURN QUERY SELECT * FROM "billing"."billing_account_transition_core"(
    p_actor_user_id, p_actor_tenant_id, p_step_up_grant_id, p_billing_account_id, p_to_status,
    p_reason_code, p_idempotency_key, p_fingerprint);
  IF p_step_up_grant_id IS NOT NULL AND p_billing_account_id IS NOT NULL AND p_to_status IS NOT NULL
     AND p_reason_code IS NOT NULL AND p_idempotency_key IS NOT NULL
     AND NOT "billing"."step_up_digest_matches"(p_step_up_grant_id, 'billing_account.transition',
           jsonb_build_object('billingAccountId', p_billing_account_id::text, 'toStatus', p_to_status::text,
                              'reasonCode', p_reason_code, 'idempotencyKey', p_idempotency_key)) THEN
    RAISE EXCEPTION 'billing_account_transition: the step-up grant does not authorize these details' USING ERRCODE = 'BL003';
  END IF;
END
$fn$;
REVOKE ALL ON FUNCTION "billing"."billing_account_provision"(uuid, uuid, uuid, uuid, public."Currency", text, boolean, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."billing_account_transition"(uuid, uuid, uuid, uuid, public."BillingAccountStatus", text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "billing"."billing_account_provision"(uuid, uuid, uuid, uuid, public."Currency", text, boolean, text, text, text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."billing_account_transition"(uuid, uuid, uuid, uuid, public."BillingAccountStatus", text, text, text) TO telvyn_finance;
RESET ROLE;

-- F2. Governance (owner telvyn_fin_gov).
SET LOCAL ROLE telvyn_fin_gov;
ALTER FUNCTION "billing"."fin_gov_request_create"(uuid, uuid, uuid, uuid, uuid, text, text, text, text) RENAME TO "fin_gov_request_create_core";
ALTER FUNCTION "billing"."fin_gov_request_approve"(uuid, uuid, uuid, uuid, uuid, text) RENAME TO "fin_gov_request_approve_core";
ALTER FUNCTION "billing"."fin_gov_request_reject"(uuid, uuid, uuid, uuid, uuid, text) RENAME TO "fin_gov_request_reject_core";
ALTER FUNCTION "billing"."fin_gov_request_cancel"(uuid, uuid, uuid, uuid, uuid) RENAME TO "fin_gov_request_cancel_core";
ALTER FUNCTION "billing"."fin_gov_assignment_revoke"(uuid, uuid, uuid, uuid, uuid, text) RENAME TO "fin_gov_assignment_revoke_core";
REVOKE ALL ON FUNCTION "billing"."fin_gov_request_create_core"(uuid, uuid, uuid, uuid, uuid, text, text, text, text) FROM PUBLIC, telvyn_finance;
REVOKE ALL ON FUNCTION "billing"."fin_gov_request_approve_core"(uuid, uuid, uuid, uuid, uuid, text) FROM PUBLIC, telvyn_finance;
REVOKE ALL ON FUNCTION "billing"."fin_gov_request_reject_core"(uuid, uuid, uuid, uuid, uuid, text) FROM PUBLIC, telvyn_finance;
REVOKE ALL ON FUNCTION "billing"."fin_gov_request_cancel_core"(uuid, uuid, uuid, uuid, uuid) FROM PUBLIC, telvyn_finance;
REVOKE ALL ON FUNCTION "billing"."fin_gov_assignment_revoke_core"(uuid, uuid, uuid, uuid, uuid, text) FROM PUBLIC, telvyn_finance;

CREATE FUNCTION "billing"."fin_gov_request_create"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid,
    p_subject_membership_id uuid, p_permission_key text, p_reason_code text, p_justification text,
    p_idempotency_key text)
  RETURNS TABLE (request_id uuid, status text, details_hash text, expires_at timestamptz, replayed boolean)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  -- The core runs first, so its own refusals keep their order (actor, permission, grant).
  -- The digest is verified before returning; a mismatch raises, which rolls back every
  -- effect of the core in this statement - nothing commits without a matching digest.
  RETURN QUERY SELECT * FROM "billing"."fin_gov_request_create_core"(
    p_actor_user_id, p_actor_tenant_id, p_session_id, p_step_up_grant_id, p_subject_membership_id,
    p_permission_key, p_reason_code, p_justification, p_idempotency_key);
  IF p_step_up_grant_id IS NOT NULL AND p_subject_membership_id IS NOT NULL AND p_permission_key IS NOT NULL
     AND p_reason_code IS NOT NULL AND p_justification IS NOT NULL AND p_idempotency_key IS NOT NULL
     AND NOT "billing"."step_up_digest_matches"(p_step_up_grant_id, 'financial_permission.request',
           jsonb_build_object('subjectMembershipId', p_subject_membership_id::text, 'permissionKey', p_permission_key,
                              'reasonCode', p_reason_code, 'justification', p_justification,
                              'idempotencyKey', p_idempotency_key)) THEN
    RAISE EXCEPTION 'the step-up grant does not authorize these details' USING ERRCODE = 'FG003';
  END IF;
END
$fn$;

CREATE FUNCTION "billing"."fin_gov_request_approve"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid,
    p_request_id uuid, p_expected_details_hash text)
  RETURNS TABLE (request_id uuid, status text, assignment_id uuid)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  -- The core runs first, so its own refusals keep their order (actor, permission, grant).
  -- The digest is verified before returning; a mismatch raises, which rolls back every
  -- effect of the core in this statement - nothing commits without a matching digest.
  RETURN QUERY SELECT * FROM "billing"."fin_gov_request_approve_core"(
    p_actor_user_id, p_actor_tenant_id, p_session_id, p_step_up_grant_id, p_request_id, p_expected_details_hash);
  IF p_step_up_grant_id IS NOT NULL AND p_request_id IS NOT NULL AND p_expected_details_hash IS NOT NULL
     AND NOT "billing"."step_up_digest_matches"(p_step_up_grant_id, 'financial_permission.approve',
           jsonb_build_object('requestId', p_request_id::text, 'expectedDetailsHash', p_expected_details_hash)) THEN
    RAISE EXCEPTION 'the step-up grant does not authorize these details' USING ERRCODE = 'FG003';
  END IF;
END
$fn$;

CREATE FUNCTION "billing"."fin_gov_request_reject"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid,
    p_request_id uuid, p_reason_code text)
  RETURNS TABLE (request_id uuid, status text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  -- The core runs first, so its own refusals keep their order (actor, permission, grant).
  -- The digest is verified before returning; a mismatch raises, which rolls back every
  -- effect of the core in this statement - nothing commits without a matching digest.
  RETURN QUERY SELECT * FROM "billing"."fin_gov_request_reject_core"(
    p_actor_user_id, p_actor_tenant_id, p_session_id, p_step_up_grant_id, p_request_id, p_reason_code);
  IF p_step_up_grant_id IS NOT NULL AND p_request_id IS NOT NULL AND p_reason_code IS NOT NULL
     AND NOT "billing"."step_up_digest_matches"(p_step_up_grant_id, 'financial_permission.reject',
           jsonb_build_object('requestId', p_request_id::text, 'reasonCode', p_reason_code)) THEN
    RAISE EXCEPTION 'the step-up grant does not authorize these details' USING ERRCODE = 'FG003';
  END IF;
END
$fn$;

CREATE FUNCTION "billing"."fin_gov_request_cancel"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid, p_request_id uuid)
  RETURNS TABLE (request_id uuid, status text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  -- The core runs first, so its own refusals keep their order (actor, permission, grant).
  -- The digest is verified before returning; a mismatch raises, which rolls back every
  -- effect of the core in this statement - nothing commits without a matching digest.
  RETURN QUERY SELECT * FROM "billing"."fin_gov_request_cancel_core"(
    p_actor_user_id, p_actor_tenant_id, p_session_id, p_step_up_grant_id, p_request_id);
  IF p_step_up_grant_id IS NOT NULL AND p_request_id IS NOT NULL
     AND NOT "billing"."step_up_digest_matches"(p_step_up_grant_id, 'financial_permission.cancel',
           jsonb_build_object('requestId', p_request_id::text)) THEN
    RAISE EXCEPTION 'the step-up grant does not authorize these details' USING ERRCODE = 'FG003';
  END IF;
END
$fn$;

CREATE FUNCTION "billing"."fin_gov_assignment_revoke"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid,
    p_assignment_id uuid, p_reason_code text)
  RETURNS TABLE (assignment_id uuid, status text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  -- The core runs first, so its own refusals keep their order (actor, permission, grant).
  -- The digest is verified before returning; a mismatch raises, which rolls back every
  -- effect of the core in this statement - nothing commits without a matching digest.
  RETURN QUERY SELECT * FROM "billing"."fin_gov_assignment_revoke_core"(
    p_actor_user_id, p_actor_tenant_id, p_session_id, p_step_up_grant_id, p_assignment_id, p_reason_code);
  IF p_step_up_grant_id IS NOT NULL AND p_assignment_id IS NOT NULL AND p_reason_code IS NOT NULL
     AND NOT "billing"."step_up_digest_matches"(p_step_up_grant_id, 'financial_permission.revoke',
           jsonb_build_object('assignmentId', p_assignment_id::text, 'reasonCode', p_reason_code)) THEN
    RAISE EXCEPTION 'the step-up grant does not authorize these details' USING ERRCODE = 'FG003';
  END IF;
END
$fn$;
REVOKE ALL ON FUNCTION "billing"."fin_gov_request_create"(uuid, uuid, uuid, uuid, uuid, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_request_approve"(uuid, uuid, uuid, uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_request_reject"(uuid, uuid, uuid, uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_request_cancel"(uuid, uuid, uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_assignment_revoke"(uuid, uuid, uuid, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "billing"."fin_gov_request_create"(uuid, uuid, uuid, uuid, uuid, text, text, text, text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."fin_gov_request_approve"(uuid, uuid, uuid, uuid, uuid, text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."fin_gov_request_reject"(uuid, uuid, uuid, uuid, uuid, text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."fin_gov_request_cancel"(uuid, uuid, uuid, uuid, uuid) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."fin_gov_assignment_revoke"(uuid, uuid, uuid, uuid, uuid, text) TO telvyn_finance;

-- F3. Funding actor hold (owner telvyn_fin_gov: FOR SHARE on the assignment needs its
--     UPDATE privilege). Same lock order as fin_gov_actor_check (platform tenant, user,
--     membership), then the ACTIVE billing.funding.manual assignment is held FOR SHARE
--     until the transaction ends, so a concurrent revocation waits. ACTOR raises
--     FN001 / FN002; REQUESTER (the maker re-checked at approval) raises FN021.
CREATE FUNCTION "billing"."funding_actor_hold"(p_user_id uuid, p_tenant_id uuid, p_role text)
  RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_lock_membership uuid;
  v_membership uuid;
BEGIN
  IF p_role NOT IN ('ACTOR', 'REQUESTER') OR p_user_id IS NULL OR p_tenant_id IS NULL THEN
    RAISE EXCEPTION 'funding_actor_hold: invalid arguments' USING ERRCODE = 'FN004';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('telvyn.fin_gov.tenant:' || p_tenant_id::text, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('telvyn.fin_gov.user:' || p_user_id::text, 0));
  SELECT m."id" INTO v_lock_membership FROM public."Membership" m
   WHERE m."userId" = p_user_id AND m."tenantId" = p_tenant_id;
  IF v_lock_membership IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('telvyn.fin_gov.membership:' || v_lock_membership::text, 0));
  END IF;

  SELECT m."id" INTO v_membership
    FROM public."Membership" m
    JOIN public."User" u ON u."id" = m."userId"
    JOIN public."Tenant" t ON t."id" = m."tenantId"
   WHERE m."userId" = p_user_id AND m."tenantId" = p_tenant_id
     AND m."status" = 'ACTIVE' AND m."deletedAt" IS NULL
     AND u."status" = 'ACTIVE' AND u."deletedAt" IS NULL AND u."mfaEnabled"
     AND t."type" = 'PLATFORM' AND t."status" = 'ACTIVE' AND t."deletedAt" IS NULL;
  IF v_membership IS NULL THEN
    IF p_role = 'REQUESTER' THEN
      RAISE EXCEPTION 'the requester is no longer eligible' USING ERRCODE = 'FN021';
    END IF;
    RAISE EXCEPTION 'prepaid funding requires an active MFA-enabled platform member' USING ERRCODE = 'FN001';
  END IF;
  PERFORM 1 FROM public."FinancialPermissionAssignment" a
    JOIN public."FinancialPermissionPolicy" pol ON pol."permissionKey" = a."permissionKey"
   WHERE a."membershipId" = v_membership AND a."permissionKey" = 'billing.funding.manual' AND a."status" = 'ACTIVE'
     AND 'PLATFORM'::public."TenantType" = ANY (pol."allowedTenantTypes")
     FOR SHARE OF a;
  IF NOT FOUND THEN
    IF p_role = 'REQUESTER' THEN
      RAISE EXCEPTION 'the requester no longer holds billing.funding.manual' USING ERRCODE = 'FN021';
    END IF;
    RAISE EXCEPTION 'permission billing.funding.manual required' USING ERRCODE = 'FN002';
  END IF;
  RETURN v_membership;
END
$fn$;
REVOKE ALL ON FUNCTION "billing"."funding_actor_hold"(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "billing"."funding_actor_hold"(uuid, uuid, text) TO telvyn_ledger_fn;

-- F3b. Lock-free eligibility predicate (review finding F1): the same conditions as
--      funding_actor_hold('ACTOR') without locks, for the confirmation rendering only.
--      The definers still take the locks and re-check under them.
CREATE FUNCTION "billing"."funding_actor_eligible"(p_user_id uuid, p_tenant_id uuid)
  RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT EXISTS (
    SELECT 1
      FROM public."Membership" m
      JOIN public."User" u ON u."id" = m."userId"
      JOIN public."Tenant" t ON t."id" = m."tenantId"
      JOIN public."FinancialPermissionAssignment" a ON a."membershipId" = m."id"
      JOIN public."FinancialPermissionPolicy" pol ON pol."permissionKey" = a."permissionKey"
     WHERE m."userId" = p_user_id AND m."tenantId" = p_tenant_id
       AND m."status" = 'ACTIVE' AND m."deletedAt" IS NULL
       AND u."status" = 'ACTIVE' AND u."deletedAt" IS NULL AND u."mfaEnabled"
       AND t."type" = 'PLATFORM' AND t."status" = 'ACTIVE' AND t."deletedAt" IS NULL
       AND a."permissionKey" = 'billing.funding.manual' AND a."status" = 'ACTIVE'
       AND 'PLATFORM'::public."TenantType" = ANY (pol."allowedTenantTypes"))
$fn$;
REVOKE ALL ON FUNCTION "billing"."funding_actor_eligible"(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "billing"."funding_actor_eligible"(uuid, uuid) TO telvyn_ledger_fn;

-- F4. Email change revokes every financial assignment of the user (EMAIL_CHANGED).
CREATE FUNCTION "billing"."fin_gov_user_email_revoke_trg"() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_ids uuid[];
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('telvyn.fin_gov.user:' || NEW."id"::text, 0));
  SELECT array_agg(m."id") INTO v_ids FROM public."Membership" m WHERE m."userId" = NEW."id";
  IF v_ids IS NOT NULL THEN
    PERFORM "billing"."fin_gov_revoke_for"(v_ids, 'EMAIL_CHANGED');
  END IF;
  RETURN NULL;
END
$fn$;
RESET ROLE;

CREATE TRIGGER "financial_permission_user_email_revoke"
  AFTER UPDATE OF "email" ON "User"
  FOR EACH ROW WHEN (OLD."email" IS DISTINCT FROM NEW."email")
  EXECUTE FUNCTION "billing"."fin_gov_user_email_revoke_trg"();
SET LOCAL ROLE telvyn_fin_gov;
REVOKE ALL ON FUNCTION "billing"."fin_gov_user_email_revoke_trg"() FROM PUBLIC;
RESET ROLE;

-- ============================ G. funding workflow (owner telvyn_ledger_fn) ====
SET LOCAL ROLE telvyn_ledger_fn;

-- G1. ledger_context_authorize v2 + LC008: a DEDICATED operation is authorized only by
--     its own definer function. Otherwise identical to 20261130190000 D1.
CREATE OR REPLACE FUNCTION "billing"."ledger_context_authorize"(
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
  IF v_op."authorizationPath" <> 'CONTEXT' THEN
    RAISE EXCEPTION 'ledger context: operation is authorized by its dedicated function only' USING ERRCODE = 'LC008';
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

-- G2. Funding step-up (F8/F9): a grant consumed in THIS transaction by this actor and
--     session for this purpose, unexpired, on a live session, whose digest is the
--     digest of exactly these details, and — for the money-moving purposes — backed by
--     a confirmed out-of-band confirmation of the same binding.
CREATE FUNCTION "billing"."funding_step_up_ok"(
    p_grant_id uuid, p_user_id uuid, p_tenant_id uuid, p_session_id uuid, p_purpose text, p_details jsonb)
  RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM public."StepUpGrant" g
      JOIN public."Session" s ON s."id" = g."sessionId"
     WHERE g."id" = p_grant_id AND g."userId" = p_user_id AND g."tenantId" = p_tenant_id
       AND g."sessionId" = p_session_id AND g."purpose" = p_purpose
       AND g."consumedAt" = transaction_timestamp()
       AND g."expiresAt" > transaction_timestamp() AND g."expiresAt" > clock_timestamp()
       AND g."createdAt" <= transaction_timestamp()
       AND s."userId" = p_user_id AND s."revokedAt" IS NULL AND s."expiresAt" > clock_timestamp()
       AND g."operationDigest" IS NOT NULL
       AND g."operationDigest" = "billing"."operation_digest"(p_purpose, p_details)
       AND (NOT "billing"."step_up_requires_confirmation"(p_purpose)
            OR EXISTS (SELECT 1 FROM public."StepUpConfirmation" c
                        WHERE c."id" = g."confirmationId" AND c."userId" = g."userId"
                          AND c."sessionId" = g."sessionId" AND c."tenantId" = g."tenantId"
                          AND c."purpose" = g."purpose" AND c."operationDigest" = g."operationDigest"
                          AND c."confirmedAt" IS NOT NULL AND c."supersededAt" IS NULL)))
$fn$;

-- G3. One ALLOWED audit event per request change, written by the definer owner only.
CREATE FUNCTION "billing"."prepaid_funding_audit"(
    p_operation text, p_reason_code text, p_actor_user_id uuid, p_actor_tenant_id uuid, p_grant_id uuid,
    p_request_id uuid, p_from_status text, p_to_status text, p_ledger_transaction_id uuid)
  RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  q public."PrepaidFundingRequest"%ROWTYPE;
BEGIN
  SELECT * INTO STRICT q FROM public."PrepaidFundingRequest" r WHERE r."id" = p_request_id;
  INSERT INTO public."FinancialAuditEvent"
    ("operation", "decision", "actorUserId", "actorTenantId", "tenantId", "billingAccountId", "permission",
     "stepUpGrantId", "reasonCode", "before", "after", "details", "ledgerTransactionId")
  VALUES
    (p_operation, 'ALLOWED', p_actor_user_id, p_actor_tenant_id, q."tenantId", q."billingAccountId",
     'billing.funding.manual', p_grant_id, p_reason_code,
     CASE WHEN p_from_status IS NULL THEN NULL ELSE jsonb_build_object('status', p_from_status) END,
     jsonb_build_object('status', p_to_status),
     jsonb_build_object('fundingRequestId', q."id"::text, 'toStatus', p_to_status,
                        'currency', q."currency"::text, 'amountMinor', q."amountMinor"::text,
                        'bankReference', q."bankReference", 'valueDate', to_char(q."valueDate", 'YYYY-MM-DD'),
                        'detailsHash', q."detailsHash", 'requesterUserId', q."requesterUserId"::text),
     p_ledger_transaction_id);
END
$fn$;

-- G4. Lazy expiry of one locked PENDING request (system outcome attributed to the
--     actor whose action found it expired).
CREATE FUNCTION "billing"."prepaid_funding_expire_locked"(p_request_id uuid, p_actor_user_id uuid, p_actor_tenant_id uuid)
  RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  UPDATE public."PrepaidFundingRequest" r
     SET "status" = 'EXPIRED', "decidedAt" = now(), "updatedAt" = now()
   WHERE r."id" = p_request_id AND r."status" = 'PENDING';
  IF FOUND THEN
    PERFORM "billing"."prepaid_funding_audit"('prepaid.funding.expire', 'REQUEST_EXPIRED', p_actor_user_id,
      p_actor_tenant_id, NULL, p_request_id, 'PENDING', 'EXPIRED', NULL);
  END IF;
END
$fn$;

-- G5. FN090: a request row cannot commit without its same-transaction ALLOWED audit.
CREATE FUNCTION "billing"."prepaid_funding_audit_required"() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_status text;
BEGIN
  SELECT r."status" INTO v_status FROM public."PrepaidFundingRequest" r WHERE r."id" = NEW."id";
  IF NOT EXISTS (
    SELECT 1 FROM public."FinancialAuditEvent" e
     WHERE starts_with(e."operation", 'prepaid.funding.')
       AND (e."details" ->> 'fundingRequestId') = NEW."id"::text
       AND (e."details" ->> 'toStatus') = v_status
       AND e."decision" = 'ALLOWED'::public."FinancialAuditDecision"
       AND e."createdAt" = transaction_timestamp()) THEN
    RAISE EXCEPTION 'a funding request change requires its ALLOWED financial audit event' USING ERRCODE = 'FN090';
  END IF;
  RETURN NULL;
END
$fn$;

-- G6. Maker: record a verified bank transfer (purpose prepaid.funding.request).
CREATE FUNCTION "billing"."prepaid_funding_request_create"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid,
    p_billing_account_id uuid, p_currency public."Currency", p_amount_minor bigint,
    p_bank_reference text, p_value_date date, p_idempotency_key text)
  RETURNS TABLE (request_id uuid, status text, details_hash text, expires_at timestamptz, replayed boolean)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '2s' AS $fn$
#variable_conflict use_column
DECLARE
  v_today      date := (now() AT TIME ZONE 'UTC')::date;
  v_membership uuid;
  v_ex         public."PrepaidFundingRequest"%ROWTYPE;
  v_lock       record;
  v_ba         record;
  v_op         public."FinancialOperation"%ROWTYPE;
  v_id         uuid := uuidv7();
  v_expires    timestamptz := now() + interval '24 hours';
  v_hash       text;
  v_stale      uuid;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_session_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_billing_account_id IS NULL OR p_currency IS NULL OR p_amount_minor IS NULL
     OR p_bank_reference IS NULL OR p_value_date IS NULL OR p_idempotency_key IS NULL
     OR p_amount_minor <= 0
     OR p_amount_minor > power(10::numeric, 9 + "billing"."currency_minor_digits"(p_currency))
     OR p_bank_reference !~ '^[A-Z0-9][A-Z0-9./-]{3,34}$'
     OR p_idempotency_key !~ '^[A-Za-z0-9._:-]{16,128}$'
     OR p_value_date > v_today OR p_value_date < v_today - 90 THEN
    RAISE EXCEPTION 'invalid funding request' USING ERRCODE = 'FN004';
  END IF;

  v_membership := "billing"."funding_actor_hold"(p_actor_user_id, p_actor_tenant_id, 'ACTOR');
  IF NOT "billing"."funding_step_up_ok"(p_step_up_grant_id, p_actor_user_id, p_actor_tenant_id, p_session_id,
       'prepaid.funding.request',
       jsonb_build_object('billingAccountId', p_billing_account_id::text, 'currency', p_currency::text,
                          'amountMinor', p_amount_minor::text, 'bankReference', p_bank_reference,
                          'valueDate', to_char(p_value_date, 'YYYY-MM-DD'), 'idempotencyKey', p_idempotency_key)) THEN
    RAISE EXCEPTION 'a confirmed prepaid.funding.request step-up consumed in this transaction is required' USING ERRCODE = 'FN003';
  END IF;

  -- Idempotent replay: same maker + key and identical details return the original.
  SELECT r.* INTO v_ex FROM public."PrepaidFundingRequest" r
   WHERE r."requesterUserId" = p_actor_user_id AND r."idempotencyKey" = p_idempotency_key;
  IF FOUND THEN
    IF v_ex."billingAccountId" <> p_billing_account_id OR v_ex."currency" <> p_currency
       OR v_ex."amountMinor" <> p_amount_minor OR v_ex."bankReference" <> p_bank_reference
       OR v_ex."valueDate" <> p_value_date OR v_ex."requesterTenantId" <> p_actor_tenant_id THEN
      RAISE EXCEPTION 'idempotency key already used for a different funding request' USING ERRCODE = 'FN010';
    END IF;
    RETURN QUERY SELECT v_ex."id", v_ex."status", v_ex."detailsHash", v_ex."expiresAt", true;
    RETURN;
  END IF;

  SELECT * INTO v_op FROM public."FinancialOperation" o
   WHERE o."key" = 'prepaid.funding.manual' AND o."deletedAt" IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'prepaid funding is not available' USING ERRCODE = 'FN014';
  END IF;

  SELECT * INTO v_lock FROM "billing"."billing_account_lock_ordered"(ARRAY[p_billing_account_id]);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'billing account not found' USING ERRCODE = 'FN005';
  END IF;
  SELECT b."tenantId", b."currency", b."mode", b."accountNumber" INTO v_ba
    FROM public."BillingAccount" b WHERE b."id" = p_billing_account_id;
  IF v_ba."mode" <> 'PREPAID' OR v_ba."currency" <> p_currency OR NOT EXISTS (
       SELECT 1 FROM public."LedgerAccount" l
        WHERE l."billingAccountId" = p_billing_account_id AND l."currency" = p_currency
          AND l."code" = 'customer_funds:' || v_ba."accountNumber" AND l."status" = 'ACTIVE') THEN
    RAISE EXCEPTION 'billing account is not fundable' USING ERRCODE = 'FN006';
  END IF;
  IF NOT (v_lock.status = ANY (v_op."allowedStatuses")) THEN
    RAISE EXCEPTION 'billing account status does not allow funding' USING ERRCODE = 'FN007';
  END IF;

  -- A live request with this bank reference that has passed its TTL is expired first.
  SELECT r."id" INTO v_stale FROM public."PrepaidFundingRequest" r
   WHERE r."currency" = p_currency
     AND regexp_replace(r."bankReference", '[./-]', '', 'g') = regexp_replace(p_bank_reference, '[./-]', '', 'g')
     AND r."status" = 'PENDING' AND r."expiresAt" <= now()
     FOR UPDATE;
  IF FOUND THEN
    PERFORM "billing"."prepaid_funding_expire_locked"(v_stale, p_actor_user_id, p_actor_tenant_id);
  END IF;
  IF EXISTS (SELECT 1 FROM public."PrepaidFundingRequest" r
              WHERE r."currency" = p_currency
                AND regexp_replace(r."bankReference", '[./-]', '', 'g') = regexp_replace(p_bank_reference, '[./-]', '', 'g')
                AND r."status" IN ('PENDING', 'APPROVED')) THEN
    RAISE EXCEPTION 'this bank reference is already recorded' USING ERRCODE = 'FN011';
  END IF;

  v_hash := 'v1:' || encode(sha256(convert_to("billing"."canonical_json"(jsonb_build_object(
              'amountMinor', p_amount_minor::text, 'bankReference', p_bank_reference,
              'billingAccountId', p_billing_account_id::text, 'currency', p_currency::text,
              'requesterUserId', p_actor_user_id::text, 'tenantId', v_ba."tenantId"::text,
              'valueDate', to_char(p_value_date, 'YYYY-MM-DD'))), 'UTF8')), 'hex');

  BEGIN
    INSERT INTO public."PrepaidFundingRequest"
      ("id", "status", "tenantId", "billingAccountId", "currency", "amountMinor", "bankReference", "valueDate",
       "detailsHash", "requesterUserId", "requesterTenantId", "requesterMembershipId", "requestStepUpGrantId",
       "idempotencyKey", "expiresAt")
    VALUES (v_id, 'PENDING', v_ba."tenantId", p_billing_account_id, p_currency, p_amount_minor, p_bank_reference,
            p_value_date, v_hash, p_actor_user_id, p_actor_tenant_id, v_membership, p_step_up_grant_id,
            p_idempotency_key, v_expires);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'this bank reference is already recorded, or the key / grant was reused' USING ERRCODE = 'FN011';
  END;
  PERFORM "billing"."prepaid_funding_audit"('prepaid.funding.request', 'FUNDING_REQUESTED', p_actor_user_id,
    p_actor_tenant_id, p_step_up_grant_id, v_id, NULL, 'PENDING', NULL);
  RETURN QUERY SELECT v_id, 'PENDING'::text, v_hash, v_expires, false;
END
$fn$;

-- G7. Checker: approve and post (purpose prepaid.funding.approve). One transaction:
--     posting authorization -> ledger_post -> ALLOWED audit carrying the ledger
--     transaction id returned in this transaction (X-R06) -> request APPROVED.
CREATE FUNCTION "billing"."prepaid_funding_request_approve"(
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
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_session_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_request_id IS NULL OR p_expected_details_hash IS NULL
     OR p_expected_details_hash !~ '^v1:[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid approval' USING ERRCODE = 'FN004';
  END IF;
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

-- G8. Checker: reject (purpose prepaid.funding.reject) — another holder, a reason code.
CREATE FUNCTION "billing"."prepaid_funding_request_reject"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid,
    p_request_id uuid, p_reason_code text)
  RETURNS TABLE (request_id uuid, status text, decided_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '2s' AS $fn$
#variable_conflict use_column
DECLARE
  q public."PrepaidFundingRequest"%ROWTYPE;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_session_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_request_id IS NULL OR p_reason_code IS NULL OR p_reason_code !~ '^[A-Z][A-Z0-9_]{2,63}$' THEN
    RAISE EXCEPTION 'invalid rejection' USING ERRCODE = 'FN004';
  END IF;
  PERFORM "billing"."funding_actor_hold"(p_actor_user_id, p_actor_tenant_id, 'ACTOR');
  IF NOT "billing"."funding_step_up_ok"(p_step_up_grant_id, p_actor_user_id, p_actor_tenant_id, p_session_id,
       'prepaid.funding.reject', jsonb_build_object('requestId', p_request_id::text, 'reasonCode', p_reason_code)) THEN
    RAISE EXCEPTION 'a prepaid.funding.reject step-up consumed in this transaction is required' USING ERRCODE = 'FN003';
  END IF;
  SELECT r.* INTO q FROM public."PrepaidFundingRequest" r WHERE r."id" = p_request_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'funding request not found' USING ERRCODE = 'FN008';
  END IF;
  IF q."status" = 'PENDING' AND q."expiresAt" <= now() THEN
    PERFORM "billing"."prepaid_funding_expire_locked"(q."id", p_actor_user_id, p_actor_tenant_id);
    RETURN QUERY SELECT q."id", 'EXPIRED'::text, now();
    RETURN;
  END IF;
  IF q."status" <> 'PENDING' THEN
    RAISE EXCEPTION 'funding request already decided' USING ERRCODE = 'FN009';
  END IF;
  IF q."requesterUserId" = p_actor_user_id THEN
    RAISE EXCEPTION 'the requester cancels, never rejects, their own request' USING ERRCODE = 'FN020';
  END IF;
  UPDATE public."PrepaidFundingRequest" r
     SET "status" = 'REJECTED', "decidedByUserId" = p_actor_user_id, "decisionStepUpGrantId" = p_step_up_grant_id,
         "decisionReasonCode" = p_reason_code, "decidedAt" = now(), "updatedAt" = now()
   WHERE r."id" = q."id";
  PERFORM "billing"."prepaid_funding_audit"('prepaid.funding.reject', p_reason_code, p_actor_user_id,
    p_actor_tenant_id, p_step_up_grant_id, q."id", 'PENDING', 'REJECTED', NULL);
  RETURN QUERY SELECT q."id", 'REJECTED'::text, now();
END
$fn$;

-- G9. Maker: cancel their own pending request (purpose prepaid.funding.cancel).
CREATE FUNCTION "billing"."prepaid_funding_request_cancel"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid, p_request_id uuid)
  RETURNS TABLE (request_id uuid, status text, decided_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '2s' AS $fn$
#variable_conflict use_column
DECLARE
  q public."PrepaidFundingRequest"%ROWTYPE;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_session_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_request_id IS NULL THEN
    RAISE EXCEPTION 'invalid cancellation' USING ERRCODE = 'FN004';
  END IF;
  PERFORM "billing"."funding_actor_hold"(p_actor_user_id, p_actor_tenant_id, 'ACTOR');
  IF NOT "billing"."funding_step_up_ok"(p_step_up_grant_id, p_actor_user_id, p_actor_tenant_id, p_session_id,
       'prepaid.funding.cancel', jsonb_build_object('requestId', p_request_id::text)) THEN
    RAISE EXCEPTION 'a prepaid.funding.cancel step-up consumed in this transaction is required' USING ERRCODE = 'FN003';
  END IF;
  SELECT r.* INTO q FROM public."PrepaidFundingRequest" r WHERE r."id" = p_request_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'funding request not found' USING ERRCODE = 'FN008';
  END IF;
  IF q."requesterUserId" <> p_actor_user_id THEN
    RAISE EXCEPTION 'only the requester cancels a funding request' USING ERRCODE = 'FN022';
  END IF;
  IF q."status" = 'PENDING' AND q."expiresAt" <= now() THEN
    PERFORM "billing"."prepaid_funding_expire_locked"(q."id", p_actor_user_id, p_actor_tenant_id);
    RETURN QUERY SELECT q."id", 'EXPIRED'::text, now();
    RETURN;
  END IF;
  IF q."status" <> 'PENDING' THEN
    RAISE EXCEPTION 'funding request already decided' USING ERRCODE = 'FN009';
  END IF;
  UPDATE public."PrepaidFundingRequest" r
     SET "status" = 'CANCELLED', "decidedByUserId" = p_actor_user_id, "decisionStepUpGrantId" = p_step_up_grant_id,
         "decidedAt" = now(), "updatedAt" = now()
   WHERE r."id" = q."id";
  PERFORM "billing"."prepaid_funding_audit"('prepaid.funding.cancel', 'FUNDING_CANCELLED', p_actor_user_id,
    p_actor_tenant_id, p_step_up_grant_id, q."id", 'PENDING', 'CANCELLED', NULL);
  RETURN QUERY SELECT q."id", 'CANCELLED'::text, now();
END
$fn$;

-- G10. Confirmation rendering (F9): the authentication service shows the user what
--      a confirmation authorizes, read from the database - never from the caller.
--      Returns the billing account (and, for an approval, the stored request) only;
--      no idempotency key, no step-up grant id. EXECUTE telvyn_authn only. Returns
--      NOTHING unless the actor is eligible to fund (funding_actor_eligible), so no
--      other user learns any account or request detail through a confirmation.
CREATE FUNCTION "billing"."funding_confirmation_view"(p_actor_user_id uuid, p_actor_tenant_id uuid,
                                                      p_billing_account_id uuid, p_request_id uuid)
  RETURNS TABLE (billing_account_id uuid, tenant_id uuid, tenant_name text, account_number text,
                 account_currency public."Currency",
                 account_mode public."BillingMode", account_status public."BillingAccountStatus",
                 request_id uuid, request_status text, amount_minor bigint, bank_reference text,
                 value_date date, details_hash text, requester_user_id uuid, request_expires_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT b."id", b."tenantId", t."name", b."accountNumber", b."currency", b."mode", b."status",
         r."id", r."status", r."amountMinor", r."bankReference", r."valueDate", r."detailsHash",
         r."requesterUserId", r."expiresAt"
    FROM public."BillingAccount" b
    JOIN public."Tenant" t ON t."id" = b."tenantId"
    LEFT JOIN public."PrepaidFundingRequest" r ON r."id" = p_request_id AND r."billingAccountId" = b."id"
   WHERE b."id" = coalesce(p_billing_account_id,
                           (SELECT q."billingAccountId" FROM public."PrepaidFundingRequest" q WHERE q."id" = p_request_id))
     AND (p_request_id IS NULL OR r."id" IS NOT NULL)
     AND "billing"."funding_actor_eligible"(p_actor_user_id, p_actor_tenant_id)
$fn$;
REVOKE ALL ON FUNCTION "billing"."funding_confirmation_view"(uuid, uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "billing"."funding_confirmation_view"(uuid, uuid, uuid, uuid) TO telvyn_authn;

REVOKE ALL ON FUNCTION "billing"."funding_step_up_ok"(uuid, uuid, uuid, uuid, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."prepaid_funding_audit"(text, text, uuid, uuid, uuid, uuid, text, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."prepaid_funding_expire_locked"(uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."prepaid_funding_audit_required"() FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."prepaid_funding_request_create"(uuid, uuid, uuid, uuid, uuid, public."Currency", bigint, text, date, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."prepaid_funding_request_approve"(uuid, uuid, uuid, uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."prepaid_funding_request_reject"(uuid, uuid, uuid, uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."prepaid_funding_request_cancel"(uuid, uuid, uuid, uuid, uuid) FROM PUBLIC;
-- The schema owner creates the constraint trigger below (CREATE TRIGGER checks EXECUTE).
GRANT EXECUTE ON FUNCTION "billing"."prepaid_funding_audit_required"() TO telvyn_migrator;
GRANT EXECUTE ON FUNCTION "billing"."prepaid_funding_request_create"(uuid, uuid, uuid, uuid, uuid, public."Currency", bigint, text, date, text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."prepaid_funding_request_approve"(uuid, uuid, uuid, uuid, uuid, text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."prepaid_funding_request_reject"(uuid, uuid, uuid, uuid, uuid, text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."prepaid_funding_request_cancel"(uuid, uuid, uuid, uuid, uuid) TO telvyn_finance;
RESET ROLE;
REVOKE CREATE ON SCHEMA "billing" FROM telvyn_ledger_fn, telvyn_fin_gov;

CREATE CONSTRAINT TRIGGER "prepaid_funding_audit_required" AFTER INSERT OR UPDATE ON "PrepaidFundingRequest"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "billing"."prepaid_funding_audit_required"();

-- ============================ H. runtime privileges ===========================
-- telvyn_authn: confirmation + outbox (its own trust domain). The funding details it
-- renders come from billing.funding_confirmation_view (G10) - no billing table access.
GRANT SELECT, INSERT ON "StepUpConfirmation" TO telvyn_authn;
GRANT UPDATE ("attempts", "confirmedAt", "supersededAt", "updatedAt") ON "StepUpConfirmation" TO telvyn_authn;
GRANT SELECT, INSERT ON "AuthnMessageOutbox" TO telvyn_authn;
GRANT UPDATE ("sentAt", "updatedAt") ON "AuthnMessageOutbox" TO telvyn_authn;
GRANT SELECT ("confirmationId"), INSERT ("confirmationId") ON "StepUpGrant" TO telvyn_authn;
-- telvyn_finance: reads funding requests (the workflow functions write them).
GRANT SELECT ON "PrepaidFundingRequest" TO telvyn_finance;
-- telvyn_app: nothing on any new table (re-asserted).
REVOKE ALL ON "StepUpConfirmation", "AuthnMessageOutbox", "PrepaidFundingRequest" FROM telvyn_app;
REVOKE ALL ON "StepUpConfirmation", "AuthnMessageOutbox" FROM telvyn_finance;

-- ============================ I. fail-closed assertions =======================
DO $$
DECLARE
  v int;
  v_txt text;
  v_fn text;
  v_owner text;
  v_label text := 'Q"\' || chr(1) || chr(31) || E'\n\t/' || U&'\00E9' || U&'\+01F600' || chr(127);
BEGIN
  -- Digest parity with the TypeScript canonical digest (vectors from operation-digest.ts).
  IF "billing"."operation_digest"('billing_account.provision', jsonb_build_object(
       'targetTenantId', '01900000-0000-7000-8000-0000000000e1', 'currency', 'USD', 'label', 'Main',
       'isDefault', false, 'idempotencyKey', 'unit-digest-0001'))
     <> 'df683cbc54451dba9b72b1fbc04a69c9c99761df80874f5b97cdd326f65fba5a' THEN
    RAISE EXCEPTION 'ASSERT: operation_digest does not match the TypeScript digest (simple vector)';
  END IF;
  IF "billing"."operation_digest"('billing_account.provision', jsonb_build_object(
       'targetTenantId', '01900000-0000-7000-8000-0000000000e1', 'currency', 'USD', 'label', v_label,
       'isDefault', false, 'idempotencyKey', 'unit-digest-0001'))
     <> '0aebe41f7fd7cfc5f45efc663748cc20064110599c0a331541276080c8b5322c' THEN
    RAISE EXCEPTION 'ASSERT: operation_digest does not match the TypeScript digest (escape vector)';
  END IF;

  -- Catalogue: exactly the approved row; policy row; one cash_clearing per currency.
  SELECT count(*) INTO v FROM public."FinancialOperation" WHERE "key" NOT LIKE 'e2e\_fixture.%';
  IF v <> 1 OR NOT EXISTS (
       SELECT 1 FROM public."FinancialOperation" o
        WHERE o."key" = 'prepaid.funding.manual' AND o."permission" = 'billing.funding.manual'
          AND o."actorScopes" = ARRAY['PLATFORM']::text[]
          AND o."allowedStatuses" = ARRAY['ACTIVE', 'SUSPENDED']::public."BillingAccountStatus"[]
          AND o."authorizationPath" = 'DEDICATED' AND o."deletedAt" IS NULL) THEN
    RAISE EXCEPTION 'ASSERT: operation catalogue is not exactly prepaid.funding.manual';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public."FinancialPermissionPolicy" p
                  WHERE p."permissionKey" = 'billing.funding.manual' AND p."grantPath" = 'GOVERNED'
                    AND p."allowedTenantTypes" = ARRAY['PLATFORM']::public."TenantType"[]) THEN
    RAISE EXCEPTION 'ASSERT: billing.funding.manual policy missing';
  END IF;
  SELECT count(*) INTO v FROM public."LedgerAccount" l
   WHERE starts_with(l."code", 'cash_clearing:') AND l."tenantId" IS NULL AND l."type" = 'ASSET'
     AND l."normalBalance" = 'DEBIT' AND l."status" = 'ACTIVE';
  IF v <> cardinality(enum_range(NULL::public."Currency")) THEN
    RAISE EXCEPTION 'ASSERT: expected one cash_clearing account per currency, found %', v;
  END IF;
  IF EXISTS (SELECT 1 FROM public."FinancialPermissionAssignment" a WHERE a."permissionKey" = 'billing.funding.manual') THEN
    RAISE EXCEPTION 'ASSERT: no one may hold billing.funding.manual after the migration';
  END IF;

  -- Definers: owner, SECURITY DEFINER, fixed search_path, EXECUTE exactly as intended.
  FOR v_fn, v_owner IN SELECT t.fn, t.owner FROM (VALUES
    ('billing.billing_account_provision(uuid,uuid,uuid,uuid,"Currency",text,boolean,text,text,text)', 'telvyn_ledger_fn'),
    ('billing.billing_account_transition(uuid,uuid,uuid,uuid,"BillingAccountStatus",text,text,text)', 'telvyn_ledger_fn'),
    ('billing.fin_gov_request_create(uuid,uuid,uuid,uuid,uuid,text,text,text,text)', 'telvyn_fin_gov'),
    ('billing.fin_gov_request_approve(uuid,uuid,uuid,uuid,uuid,text)', 'telvyn_fin_gov'),
    ('billing.fin_gov_request_reject(uuid,uuid,uuid,uuid,uuid,text)', 'telvyn_fin_gov'),
    ('billing.fin_gov_request_cancel(uuid,uuid,uuid,uuid,uuid)', 'telvyn_fin_gov'),
    ('billing.fin_gov_assignment_revoke(uuid,uuid,uuid,uuid,uuid,text)', 'telvyn_fin_gov'),
    ('billing.prepaid_funding_request_create(uuid,uuid,uuid,uuid,uuid,"Currency",bigint,text,date,text)', 'telvyn_ledger_fn'),
    ('billing.prepaid_funding_request_approve(uuid,uuid,uuid,uuid,uuid,text)', 'telvyn_ledger_fn'),
    ('billing.prepaid_funding_request_reject(uuid,uuid,uuid,uuid,uuid,text)', 'telvyn_ledger_fn'),
    ('billing.prepaid_funding_request_cancel(uuid,uuid,uuid,uuid,uuid)', 'telvyn_ledger_fn')) AS t(fn, owner)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_fn::regprocedure AND p.prosecdef
                     AND pg_get_userbyid(p.proowner) = v_owner
                     AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig))
       OR NOT has_function_privilege('telvyn_finance', v_fn::regprocedure, 'EXECUTE')
       OR has_function_privilege('telvyn_app', v_fn::regprocedure, 'EXECUTE')
       OR has_function_privilege('telvyn_authn', v_fn::regprocedure, 'EXECUTE')
       OR has_function_privilege('public', v_fn::regprocedure, 'EXECUTE') THEN
      RAISE EXCEPTION 'ASSERT: % has the wrong owner, attributes or EXECUTE privileges', v_fn;
    END IF;
  END LOOP;
  FOR v_fn IN SELECT t.fn FROM (VALUES
    ('billing.billing_account_provision_core(uuid,uuid,uuid,uuid,"Currency",text,boolean,text,text,text)'),
    ('billing.billing_account_transition_core(uuid,uuid,uuid,uuid,"BillingAccountStatus",text,text,text)'),
    ('billing.fin_gov_request_create_core(uuid,uuid,uuid,uuid,uuid,text,text,text,text)'),
    ('billing.fin_gov_request_approve_core(uuid,uuid,uuid,uuid,uuid,text)'),
    ('billing.fin_gov_request_reject_core(uuid,uuid,uuid,uuid,uuid,text)'),
    ('billing.fin_gov_request_cancel_core(uuid,uuid,uuid,uuid,uuid)'),
    ('billing.fin_gov_assignment_revoke_core(uuid,uuid,uuid,uuid,uuid,text)'),
    ('billing.funding_actor_hold(uuid,uuid,text)'),
    ('billing.funding_actor_eligible(uuid,uuid)'),
    ('billing.funding_step_up_ok(uuid,uuid,uuid,uuid,text,jsonb)'),
    ('billing.prepaid_funding_audit(text,text,uuid,uuid,uuid,uuid,text,text,uuid)'),
    ('billing.prepaid_funding_expire_locked(uuid,uuid,uuid)')) AS t(fn)
  LOOP
    IF has_function_privilege('telvyn_finance', v_fn::regprocedure, 'EXECUTE')
       OR has_function_privilege('telvyn_app', v_fn::regprocedure, 'EXECUTE')
       OR has_function_privilege('telvyn_authn', v_fn::regprocedure, 'EXECUTE')
       OR has_function_privilege('public', v_fn::regprocedure, 'EXECUTE') THEN
      RAISE EXCEPTION 'ASSERT: % must not be executable by a runtime identity', v_fn;
    END IF;
  END LOOP;

  -- Guards in place.
  SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = 'billing.step_up_grant_guard()'::regprocedure
     AND NOT prosecdef AND 'search_path=pg_catalog, pg_temp' = ANY (proconfig);
  IF v_txt IS NULL OR position('SG005' IN v_txt) = 0
     OR position('NEW."confirmationId" IS DISTINCT FROM OLD."confirmationId"' IN v_txt) = 0
     OR position('NEW."operationDigest" IS DISTINCT FROM OLD."operationDigest"' IN v_txt) = 0 THEN
    RAISE EXCEPTION 'ASSERT: step_up_grant_guard lacks SG005 / binding immutability';
  END IF;
  SELECT prosrc INTO v_txt FROM pg_proc
   WHERE oid = 'billing.ledger_context_authorize(text,uuid,uuid,uuid,uuid)'::regprocedure;
  IF v_txt IS NULL OR position('LC008' IN v_txt) = 0 THEN
    RAISE EXCEPTION 'ASSERT: ledger_context_authorize lacks LC008';
  END IF;
  SELECT count(*) INTO v FROM pg_trigger
   WHERE tgrelid = 'public."FinancialAuditEvent"'::regclass AND NOT tgisinternal
     AND tgname IN ('financial_audit_event_writer_guard', 'financial_audit_funding_guard');
  IF v <> 2 THEN RAISE EXCEPTION 'ASSERT: financial audit writer / funding guards missing'; END IF;
  SELECT count(*) INTO v FROM pg_trigger
   WHERE tgrelid = 'public."PrepaidFundingRequest"'::regclass AND NOT tgisinternal
     AND tgname IN ('prepaid_funding_request_guard', 'prepaid_funding_request_no_truncate',
                    'prepaid_funding_request_writer_guard', 'prepaid_funding_audit_required');
  IF v <> 4 THEN RAISE EXCEPTION 'ASSERT: funding request triggers missing'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'prepaid_funding_audit_required' AND tgdeferrable AND tginitdeferred) THEN
    RAISE EXCEPTION 'ASSERT: FN090 must be deferred';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'financial_permission_user_email_revoke'
                    AND tgrelid = 'public."User"'::regclass) THEN
    RAISE EXCEPTION 'ASSERT: email-change revocation trigger missing';
  END IF;

  -- Table privileges of the runtime identities.
  IF has_table_privilege('telvyn_app', 'public."StepUpConfirmation"', 'SELECT,INSERT,UPDATE,DELETE')
     OR has_table_privilege('telvyn_app', 'public."AuthnMessageOutbox"', 'SELECT,INSERT,UPDATE,DELETE')
     OR has_table_privilege('telvyn_app', 'public."PrepaidFundingRequest"', 'SELECT,INSERT,UPDATE,DELETE')
     OR has_any_column_privilege('telvyn_app', 'public."StepUpConfirmation"', 'SELECT,INSERT,UPDATE')
     OR has_any_column_privilege('telvyn_app', 'public."AuthnMessageOutbox"', 'SELECT,INSERT,UPDATE')
     OR has_any_column_privilege('telvyn_app', 'public."PrepaidFundingRequest"', 'SELECT,INSERT,UPDATE') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_app must hold no privilege on the 13-3C tables';
  END IF;
  IF has_any_column_privilege('telvyn_finance', 'public."StepUpConfirmation"', 'SELECT,INSERT,UPDATE')
     OR has_any_column_privilege('telvyn_finance', 'public."AuthnMessageOutbox"', 'SELECT,INSERT,UPDATE')
     OR has_table_privilege('telvyn_finance', 'public."StepUpConfirmation"', 'DELETE')
     OR has_table_privilege('telvyn_finance', 'public."AuthnMessageOutbox"', 'DELETE') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_finance must hold no privilege on confirmations or the authn outbox';
  END IF;
  IF NOT has_table_privilege('telvyn_finance', 'public."PrepaidFundingRequest"', 'SELECT')
     OR has_any_column_privilege('telvyn_finance', 'public."PrepaidFundingRequest"', 'INSERT,UPDATE')
     OR has_table_privilege('telvyn_finance', 'public."PrepaidFundingRequest"', 'DELETE') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_finance must only read funding requests';
  END IF;
  IF has_any_column_privilege('telvyn_authn', 'public."PrepaidFundingRequest"', 'SELECT,INSERT,UPDATE')
     OR has_any_column_privilege('telvyn_authn', 'public."BillingAccount"', 'SELECT,INSERT,UPDATE')
     OR NOT has_function_privilege('telvyn_authn', 'billing.funding_confirmation_view(uuid,uuid,uuid,uuid)', 'EXECUTE')
     OR has_function_privilege('telvyn_finance', 'billing.funding_confirmation_view(uuid,uuid,uuid,uuid)', 'EXECUTE')
     OR has_function_privilege('telvyn_app', 'billing.funding_confirmation_view(uuid,uuid,uuid,uuid)', 'EXECUTE')
     OR has_column_privilege('telvyn_authn', 'public."StepUpConfirmation"', 'codeMac', 'UPDATE')
     OR has_column_privilege('telvyn_authn', 'public."StepUpConfirmation"', 'operationDigest', 'UPDATE')
     OR has_table_privilege('telvyn_authn', 'public."StepUpConfirmation"', 'DELETE')
     OR has_table_privilege('telvyn_authn', 'public."AuthnMessageOutbox"', 'DELETE') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_authn privileges on 13-3C tables too wide';
  END IF;
  IF has_column_privilege('telvyn_finance', 'public."StepUpGrant"', 'confirmationId', 'UPDATE')
     OR has_column_privilege('telvyn_authn', 'public."StepUpGrant"', 'confirmationId', 'UPDATE') THEN
    RAISE EXCEPTION 'ASSERT: StepUpGrant.confirmationId must not be updatable';
  END IF;
END
$$;
