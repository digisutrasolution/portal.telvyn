-- =============================================================================
-- Phase 13-3E — bank reconciliation and financial exception management (ADR-0028,
-- FUND-RECON-001 development scope).
--
-- 1. Receiving-account registry (R2): minimum bank identity (fingerprint + last four),
--    mapped to cash_clearing:<currency>; maker-checker registration; immutable mapping.
-- 2. Statement evidence (R3/R4): BankStatementImport + BankTransaction, immutable,
--    file-level dedup (SHA-256 per receiving account) and transaction-level identity
--    keys; identity conflicts and duplicate evidence open exceptions, never merge.
-- 3. Matching (R6/R7): one-to-one ReconciliationMatch (maker-checker), deterministic
--    candidate classes, ledger-verified fundings only (R12), reopen by maker-checker.
-- 4. Exceptions (R7): ReconciliationException, maker-checker resolution.
-- 5. Governed keys billing.recon.read / .import / .propose / .approve (R8), SECURITY
--    DEFINER writers (owner telvyn_ledger_fn, EXECUTE telvyn_finance) and readers
--    (EXECUTE telvyn_app), ALLOWED bank_recon.* audit only from the definer owner
--    (FA006 superset) and required in the same transaction (deferred RC090).
--
-- Reconciliation never writes a ledger, funding or balance row (R1). No existing row
-- is modified or deleted. Rows added: four FinancialPermissionPolicy rows. No
-- assignment. Runs as telvyn_migrator inside the migration window
-- (scripts/db/ledger-migration-pre.sql).
-- =============================================================================

-- ============================ 0. preconditions ================================
DO $$
BEGIN
  IF current_setting('server_version_num')::int < 180000 THEN
    RAISE EXCEPTION 'bank reconciliation requires PostgreSQL 18+';
  END IF;
  IF NOT pg_has_role(current_user, 'telvyn_fin_gov', 'SET') OR NOT pg_has_role(current_user, 'telvyn_ledger_fn', 'SET') THEN
    RAISE EXCEPTION 'migration window not open - run scripts/db/ledger-migration-pre.sql first';
  END IF;
  IF to_regprocedure('billing.funding_step_up_ok(uuid,uuid,uuid,uuid,text,jsonb)') IS NULL
     OR to_regprocedure('billing.financial_read_authorize(uuid,uuid,text,text,integer)') IS NULL
     OR to_regprocedure('billing.platform_ledger_balances_read(uuid,uuid)') IS NULL
     OR to_regprocedure('billing.financial_audit_funding_guard()') IS NULL THEN
    RAISE EXCEPTION 'migration order is broken';
  END IF;
  IF EXISTS (SELECT 1 FROM public."FinancialPermissionPolicy" p WHERE p."permissionKey" LIKE 'billing.recon.%') THEN
    RAISE EXCEPTION 'billing.recon.* policies already exist';
  END IF;
END
$$;

-- ============================ A. Prisma-managed DDL ===========================
-- CreateTable
CREATE TABLE "BankReceivingAccount" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "currency" "Currency" NOT NULL,
    "ledgerAccountId" UUID NOT NULL,
    "label" TEXT NOT NULL,
    "accountHint" TEXT NOT NULL,
    "accountFingerprint" TEXT NOT NULL,
    "valueDateWindowDays" INTEGER NOT NULL,
    "detailsHash" TEXT NOT NULL,
    "proposedByUserId" UUID NOT NULL,
    "proposeStepUpGrantId" UUID NOT NULL,
    "decidedByUserId" UUID,
    "decisionStepUpGrantId" UUID,
    "decisionReasonCode" TEXT,
    "decidedAt" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BankReceivingAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BankStatementImport" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "receivingAccountId" UUID NOT NULL,
    "currency" "Currency" NOT NULL,
    "contentSha256" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "rowCount" INTEGER NOT NULL,
    "newCount" INTEGER NOT NULL,
    "duplicateCount" INTEGER NOT NULL,
    "conflictCount" INTEGER NOT NULL,
    "debitCount" INTEGER NOT NULL,
    "coverageFrom" DATE NOT NULL,
    "coverageTo" DATE NOT NULL,
    "bankOpeningBalanceMicros" BIGINT,
    "bankClosingBalanceMicros" BIGINT,
    "importedByUserId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BankStatementImport_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BankTransaction" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "importId" UUID NOT NULL,
    "receivingAccountId" UUID NOT NULL,
    "currency" "Currency" NOT NULL,
    "rowNumber" INTEGER NOT NULL,
    "direction" TEXT NOT NULL,
    "amountMicros" BIGINT NOT NULL,
    "bankTransactionRef" TEXT,
    "bankReference" TEXT NOT NULL,
    "bankReferenceNormalized" TEXT NOT NULL,
    "bookingDate" DATE NOT NULL,
    "valueDate" DATE NOT NULL,
    "description" TEXT,
    "rowDigest" TEXT NOT NULL,
    "identityKey" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BankTransaction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReconciliationMatch" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "status" TEXT NOT NULL DEFAULT 'PROPOSED',
    "bankTransactionId" UUID NOT NULL,
    "currency" "Currency" NOT NULL,
    "receivingAccountId" UUID NOT NULL,
    "fundingRequestId" UUID NOT NULL,
    "ledgerTransactionId" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "amountMicros" BIGINT NOT NULL,
    "candidateClass" TEXT NOT NULL,
    "requiresReview" BOOLEAN NOT NULL,
    "detailsHash" TEXT NOT NULL,
    "proposedByUserId" UUID NOT NULL,
    "proposeStepUpGrantId" UUID NOT NULL,
    "proposeReasonCode" TEXT NOT NULL,
    "decidedByUserId" UUID,
    "decisionStepUpGrantId" UUID,
    "decisionReasonCode" TEXT,
    "decidedAt" TIMESTAMPTZ(6),
    "reopenProposedByUserId" UUID,
    "reopenStepUpGrantId" UUID,
    "reopenReasonCode" TEXT,
    "reopenProposedAt" TIMESTAMPTZ(6),
    "reopenDecidedByUserId" UUID,
    "reopenDecisionStepUpGrantId" UUID,
    "reopenDecisionReasonCode" TEXT,
    "reopenDecidedAt" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReconciliationMatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReconciliationException" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "currency" "Currency" NOT NULL,
    "bankTransactionId" UUID,
    "receivingAccountId" UUID,
    "fundingRequestId" UUID,
    "openReasonCode" TEXT NOT NULL,
    "openedByUserId" UUID NOT NULL,
    "resolutionCode" TEXT,
    "detailsHash" TEXT,
    "resolutionProposedByUserId" UUID,
    "proposeStepUpGrantId" UUID,
    "resolutionProposedAt" TIMESTAMPTZ(6),
    "resolvedByUserId" UUID,
    "decisionStepUpGrantId" UUID,
    "resolvedAt" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReconciliationException_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BankReceivingAccount_proposeStepUpGrantId_key" ON "BankReceivingAccount"("proposeStepUpGrantId");

-- CreateIndex
CREATE UNIQUE INDEX "BankReceivingAccount_decisionStepUpGrantId_key" ON "BankReceivingAccount"("decisionStepUpGrantId");

-- CreateIndex
CREATE INDEX "BankReceivingAccount_currency_status_idx" ON "BankReceivingAccount"("currency", "status");

-- CreateIndex
CREATE INDEX "BankReceivingAccount_ledgerAccountId_currency_idx" ON "BankReceivingAccount"("ledgerAccountId", "currency");

-- CreateIndex
CREATE INDEX "BankReceivingAccount_proposedByUserId_idx" ON "BankReceivingAccount"("proposedByUserId");

-- CreateIndex
CREATE INDEX "BankReceivingAccount_decidedByUserId_idx" ON "BankReceivingAccount"("decidedByUserId");

-- CreateIndex
CREATE UNIQUE INDEX "BankReceivingAccount_id_currency_key" ON "BankReceivingAccount"("id", "currency");

-- CreateIndex
CREATE INDEX "BankStatementImport_receivingAccountId_createdAt_idx" ON "BankStatementImport"("receivingAccountId", "createdAt");

-- CreateIndex
CREATE INDEX "BankStatementImport_currency_createdAt_idx" ON "BankStatementImport"("currency", "createdAt");

-- CreateIndex
CREATE INDEX "BankStatementImport_importedByUserId_idx" ON "BankStatementImport"("importedByUserId");

-- CreateIndex
CREATE UNIQUE INDEX "BankStatementImport_receivingAccountId_contentSha256_key" ON "BankStatementImport"("receivingAccountId", "contentSha256");

-- CreateIndex
CREATE UNIQUE INDEX "BankStatementImport_id_receivingAccountId_currency_key" ON "BankStatementImport"("id", "receivingAccountId", "currency");

-- CreateIndex
CREATE INDEX "BankTransaction_importId_rowNumber_idx" ON "BankTransaction"("importId", "rowNumber");

-- CreateIndex
CREATE INDEX "BankTransaction_currency_bankReferenceNormalized_idx" ON "BankTransaction"("currency", "bankReferenceNormalized");

-- CreateIndex
CREATE INDEX "BankTransaction_currency_amountMicros_valueDate_idx" ON "BankTransaction"("currency", "amountMicros", "valueDate");

-- CreateIndex
CREATE INDEX "BankTransaction_receivingAccountId_valueDate_idx" ON "BankTransaction"("receivingAccountId", "valueDate");

-- CreateIndex
CREATE UNIQUE INDEX "BankTransaction_receivingAccountId_identityKey_key" ON "BankTransaction"("receivingAccountId", "identityKey");

-- CreateIndex
CREATE UNIQUE INDEX "BankTransaction_id_currency_key" ON "BankTransaction"("id", "currency");

-- CreateIndex
CREATE UNIQUE INDEX "ReconciliationMatch_proposeStepUpGrantId_key" ON "ReconciliationMatch"("proposeStepUpGrantId");

-- CreateIndex
CREATE UNIQUE INDEX "ReconciliationMatch_decisionStepUpGrantId_key" ON "ReconciliationMatch"("decisionStepUpGrantId");

-- CreateIndex
CREATE UNIQUE INDEX "ReconciliationMatch_reopenStepUpGrantId_key" ON "ReconciliationMatch"("reopenStepUpGrantId");

-- CreateIndex
CREATE UNIQUE INDEX "ReconciliationMatch_reopenDecisionStepUpGrantId_key" ON "ReconciliationMatch"("reopenDecisionStepUpGrantId");

-- CreateIndex
CREATE INDEX "ReconciliationMatch_status_createdAt_idx" ON "ReconciliationMatch"("status", "createdAt");

-- CreateIndex
CREATE INDEX "ReconciliationMatch_bankTransactionId_idx" ON "ReconciliationMatch"("bankTransactionId");

-- CreateIndex
CREATE INDEX "ReconciliationMatch_fundingRequestId_idx" ON "ReconciliationMatch"("fundingRequestId");

-- CreateIndex
CREATE INDEX "ReconciliationMatch_ledgerTransactionId_idx" ON "ReconciliationMatch"("ledgerTransactionId");

-- CreateIndex
CREATE INDEX "ReconciliationMatch_receivingAccountId_currency_idx" ON "ReconciliationMatch"("receivingAccountId", "currency");

-- CreateIndex
CREATE INDEX "ReconciliationMatch_tenantId_idx" ON "ReconciliationMatch"("tenantId");

-- CreateIndex
CREATE INDEX "ReconciliationMatch_proposedByUserId_idx" ON "ReconciliationMatch"("proposedByUserId");

-- CreateIndex
CREATE INDEX "ReconciliationMatch_decidedByUserId_idx" ON "ReconciliationMatch"("decidedByUserId");

-- CreateIndex
CREATE INDEX "ReconciliationMatch_reopenProposedByUserId_idx" ON "ReconciliationMatch"("reopenProposedByUserId");

-- CreateIndex
CREATE INDEX "ReconciliationMatch_reopenDecidedByUserId_idx" ON "ReconciliationMatch"("reopenDecidedByUserId");

-- CreateIndex
CREATE UNIQUE INDEX "ReconciliationException_proposeStepUpGrantId_key" ON "ReconciliationException"("proposeStepUpGrantId");

-- CreateIndex
CREATE UNIQUE INDEX "ReconciliationException_decisionStepUpGrantId_key" ON "ReconciliationException"("decisionStepUpGrantId");

-- CreateIndex
CREATE INDEX "ReconciliationException_status_createdAt_idx" ON "ReconciliationException"("status", "createdAt");

-- CreateIndex
CREATE INDEX "ReconciliationException_currency_status_idx" ON "ReconciliationException"("currency", "status");

-- CreateIndex
CREATE INDEX "ReconciliationException_bankTransactionId_idx" ON "ReconciliationException"("bankTransactionId");

-- CreateIndex
CREATE INDEX "ReconciliationException_fundingRequestId_idx" ON "ReconciliationException"("fundingRequestId");

-- CreateIndex
CREATE INDEX "ReconciliationException_receivingAccountId_idx" ON "ReconciliationException"("receivingAccountId");

-- CreateIndex
CREATE INDEX "ReconciliationException_openedByUserId_idx" ON "ReconciliationException"("openedByUserId");

-- CreateIndex
CREATE INDEX "ReconciliationException_resolutionProposedByUserId_idx" ON "ReconciliationException"("resolutionProposedByUserId");

-- CreateIndex
CREATE INDEX "ReconciliationException_resolvedByUserId_idx" ON "ReconciliationException"("resolvedByUserId");

-- AddForeignKey
ALTER TABLE "BankReceivingAccount" ADD CONSTRAINT "BankReceivingAccount_ledgerAccountId_currency_fkey" FOREIGN KEY ("ledgerAccountId", "currency") REFERENCES "LedgerAccount"("id", "currency") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "BankReceivingAccount" ADD CONSTRAINT "BankReceivingAccount_proposedByUserId_fkey" FOREIGN KEY ("proposedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "BankReceivingAccount" ADD CONSTRAINT "BankReceivingAccount_proposeStepUpGrantId_fkey" FOREIGN KEY ("proposeStepUpGrantId") REFERENCES "StepUpGrant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "BankReceivingAccount" ADD CONSTRAINT "BankReceivingAccount_decidedByUserId_fkey" FOREIGN KEY ("decidedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "BankReceivingAccount" ADD CONSTRAINT "BankReceivingAccount_decisionStepUpGrantId_fkey" FOREIGN KEY ("decisionStepUpGrantId") REFERENCES "StepUpGrant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "BankStatementImport" ADD CONSTRAINT "BankStatementImport_receivingAccountId_currency_fkey" FOREIGN KEY ("receivingAccountId", "currency") REFERENCES "BankReceivingAccount"("id", "currency") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "BankStatementImport" ADD CONSTRAINT "BankStatementImport_importedByUserId_fkey" FOREIGN KEY ("importedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "BankTransaction" ADD CONSTRAINT "BankTransaction_importId_receivingAccountId_currency_fkey" FOREIGN KEY ("importId", "receivingAccountId", "currency") REFERENCES "BankStatementImport"("id", "receivingAccountId", "currency") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "BankTransaction" ADD CONSTRAINT "BankTransaction_receivingAccountId_currency_fkey" FOREIGN KEY ("receivingAccountId", "currency") REFERENCES "BankReceivingAccount"("id", "currency") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ReconciliationMatch" ADD CONSTRAINT "ReconciliationMatch_bankTransactionId_currency_fkey" FOREIGN KEY ("bankTransactionId", "currency") REFERENCES "BankTransaction"("id", "currency") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ReconciliationMatch" ADD CONSTRAINT "ReconciliationMatch_receivingAccountId_currency_fkey" FOREIGN KEY ("receivingAccountId", "currency") REFERENCES "BankReceivingAccount"("id", "currency") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ReconciliationMatch" ADD CONSTRAINT "ReconciliationMatch_fundingRequestId_fkey" FOREIGN KEY ("fundingRequestId") REFERENCES "PrepaidFundingRequest"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ReconciliationMatch" ADD CONSTRAINT "ReconciliationMatch_ledgerTransactionId_fkey" FOREIGN KEY ("ledgerTransactionId") REFERENCES "LedgerTransaction"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ReconciliationMatch" ADD CONSTRAINT "ReconciliationMatch_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ReconciliationMatch" ADD CONSTRAINT "ReconciliationMatch_proposedByUserId_fkey" FOREIGN KEY ("proposedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ReconciliationMatch" ADD CONSTRAINT "ReconciliationMatch_proposeStepUpGrantId_fkey" FOREIGN KEY ("proposeStepUpGrantId") REFERENCES "StepUpGrant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ReconciliationMatch" ADD CONSTRAINT "ReconciliationMatch_decidedByUserId_fkey" FOREIGN KEY ("decidedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ReconciliationMatch" ADD CONSTRAINT "ReconciliationMatch_decisionStepUpGrantId_fkey" FOREIGN KEY ("decisionStepUpGrantId") REFERENCES "StepUpGrant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ReconciliationMatch" ADD CONSTRAINT "ReconciliationMatch_reopenProposedByUserId_fkey" FOREIGN KEY ("reopenProposedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ReconciliationMatch" ADD CONSTRAINT "ReconciliationMatch_reopenStepUpGrantId_fkey" FOREIGN KEY ("reopenStepUpGrantId") REFERENCES "StepUpGrant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ReconciliationMatch" ADD CONSTRAINT "ReconciliationMatch_reopenDecidedByUserId_fkey" FOREIGN KEY ("reopenDecidedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ReconciliationMatch" ADD CONSTRAINT "ReconciliationMatch_reopenDecisionStepUpGrantId_fkey" FOREIGN KEY ("reopenDecisionStepUpGrantId") REFERENCES "StepUpGrant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ReconciliationException" ADD CONSTRAINT "ReconciliationException_bankTransactionId_fkey" FOREIGN KEY ("bankTransactionId") REFERENCES "BankTransaction"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ReconciliationException" ADD CONSTRAINT "ReconciliationException_receivingAccountId_fkey" FOREIGN KEY ("receivingAccountId") REFERENCES "BankReceivingAccount"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ReconciliationException" ADD CONSTRAINT "ReconciliationException_fundingRequestId_fkey" FOREIGN KEY ("fundingRequestId") REFERENCES "PrepaidFundingRequest"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ReconciliationException" ADD CONSTRAINT "ReconciliationException_openedByUserId_fkey" FOREIGN KEY ("openedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ReconciliationException" ADD CONSTRAINT "ReconciliationException_resolutionProposedByUserId_fkey" FOREIGN KEY ("resolutionProposedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ReconciliationException" ADD CONSTRAINT "ReconciliationException_proposeStepUpGrantId_fkey" FOREIGN KEY ("proposeStepUpGrantId") REFERENCES "StepUpGrant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ReconciliationException" ADD CONSTRAINT "ReconciliationException_resolvedByUserId_fkey" FOREIGN KEY ("resolvedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ReconciliationException" ADD CONSTRAINT "ReconciliationException_decisionStepUpGrantId_fkey" FOREIGN KEY ("decisionStepUpGrantId") REFERENCES "StepUpGrant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;


-- ============================ B. pure helpers (owner telvyn_ledger_fn) ========
GRANT CREATE ON SCHEMA "billing" TO telvyn_ledger_fn, telvyn_fin_gov;
SET LOCAL ROLE telvyn_ledger_fn;
-- B1. Reference / identifier normalization (R6): upper case, [A-Z0-9] only. Equal to
--     regexp_replace(ref, '[./-]', '', 'g') on every PrepaidFundingRequest reference
--     (CHECK ^[A-Z0-9][A-Z0-9./-]{3,34}$), so the funding live-reference index serves it.
CREATE FUNCTION "billing"."bank_recon_normalize"(p_value text)
  RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT regexp_replace(upper(p_value), '[^A-Z0-9]', '', 'g')
$fn$;
-- B2. v1 binding hash: 'v1:' || SHA-256 hex of the canonical JSON (strings and booleans only).
CREATE FUNCTION "billing"."bank_recon_hash"(p_binding jsonb)
  RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT 'v1:' || encode(sha256(convert_to("billing"."canonical_json"(p_binding), 'UTF8')), 'hex')
$fn$;
-- B3. Account fingerprint (R2): the full identifier never leaves this expression.
CREATE FUNCTION "billing"."bank_recon_fingerprint"(p_identifier text)
  RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT 'v1:' || encode(sha256(convert_to('telvyn.bank_account:' || "billing"."bank_recon_normalize"(p_identifier), 'UTF8')), 'hex')
$fn$;
-- B4. Printable, bounded, formula-safe operator text (R3): no control characters, no
--     leading = + - @ (spreadsheet formula injection), no leading / trailing blank.
CREATE FUNCTION "billing"."bank_recon_safe_text"(p_value text, p_max integer)
  RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT p_value IS NOT NULL AND char_length(p_value) BETWEEN 1 AND p_max
     AND p_value !~ '[[:cntrl:]]' AND p_value !~ '^[=+@-]' AND p_value = btrim(p_value)
$fn$;
REVOKE ALL ON FUNCTION "billing"."bank_recon_normalize"(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_hash"(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_fingerprint"(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_safe_text"(text, integer) FROM PUBLIC;
-- CHECK expressions run with the writer's EXECUTE privilege (owner fixtures in tests).
GRANT EXECUTE ON FUNCTION "billing"."bank_recon_normalize"(text) TO telvyn_migrator;
GRANT EXECUTE ON FUNCTION "billing"."bank_recon_safe_text"(text, integer) TO telvyn_migrator;
-- The migration self-test (section K) exercises the fingerprint.
GRANT EXECUTE ON FUNCTION "billing"."bank_recon_fingerprint"(text) TO telvyn_migrator;
RESET ROLE;

-- ============================ C. integrity ====================================
ALTER TABLE "BankReceivingAccount"
  ADD CONSTRAINT "BankReceivingAccount_status_chk" CHECK ("status" IN ('PENDING', 'ACTIVE', 'REJECTED')),
  ADD CONSTRAINT "BankReceivingAccount_label_chk" CHECK ("billing"."bank_recon_safe_text"("label", 64)),
  ADD CONSTRAINT "BankReceivingAccount_hint_chk" CHECK ("accountHint" ~ '^[A-Z0-9]{4}$'),
  ADD CONSTRAINT "BankReceivingAccount_fingerprint_chk" CHECK ("accountFingerprint" ~ '^v1:[0-9a-f]{64}$'),
  ADD CONSTRAINT "BankReceivingAccount_window_chk" CHECK ("valueDateWindowDays" BETWEEN 0 AND 10),
  ADD CONSTRAINT "BankReceivingAccount_details_hash_chk" CHECK ("detailsHash" ~ '^v1:[0-9a-f]{64}$'),
  ADD CONSTRAINT "BankReceivingAccount_reason_chk"
    CHECK ("decisionReasonCode" IS NULL OR "decisionReasonCode" ~ '^[A-Z][A-Z0-9_]{2,63}$'),
  ADD CONSTRAINT "BankReceivingAccount_outcome_chk" CHECK (
    ("status" = 'PENDING' AND "decidedByUserId" IS NULL AND "decisionStepUpGrantId" IS NULL
       AND "decisionReasonCode" IS NULL AND "decidedAt" IS NULL)
    OR ("status" IN ('ACTIVE', 'REJECTED') AND "decidedByUserId" IS NOT NULL
       AND "decidedByUserId" <> "proposedByUserId" AND "decisionStepUpGrantId" IS NOT NULL
       AND "decisionReasonCode" IS NOT NULL AND "decidedAt" IS NOT NULL));
-- One registration per real account unless it was rejected (a corrected one may follow).
CREATE UNIQUE INDEX "BankReceivingAccount_fingerprint_live_key"
  ON "BankReceivingAccount"("accountFingerprint") WHERE "status" <> 'REJECTED';

ALTER TABLE "BankStatementImport"
  ADD CONSTRAINT "BankStatementImport_sha_chk" CHECK ("contentSha256" ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT "BankStatementImport_file_name_chk" CHECK ("fileName" ~ '^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$'),
  ADD CONSTRAINT "BankStatementImport_counts_chk" CHECK (
    "rowCount" BETWEEN 1 AND 5000 AND "newCount" >= 0 AND "duplicateCount" >= 0
    AND "rowCount" = "newCount" + "duplicateCount"
    AND "conflictCount" BETWEEN 0 AND "newCount" AND "debitCount" BETWEEN 0 AND "newCount"),
  ADD CONSTRAINT "BankStatementImport_coverage_chk" CHECK ("coverageFrom" <= "coverageTo"),
  ADD CONSTRAINT "BankStatementImport_balances_chk" CHECK (
    ("bankOpeningBalanceMicros" IS NULL OR abs("bankOpeningBalanceMicros") <= 1000000000000000)
    AND ("bankClosingBalanceMicros" IS NULL OR abs("bankClosingBalanceMicros") <= 1000000000000000));

ALTER TABLE "BankTransaction"
  ADD CONSTRAINT "BankTransaction_direction_chk" CHECK ("direction" IN ('CREDIT', 'DEBIT')),
  ADD CONSTRAINT "BankTransaction_amount_chk" CHECK ("amountMicros" > 0 AND "amountMicros" <= 1000000000000000),
  ADD CONSTRAINT "BankTransaction_bank_ref_chk"
    CHECK ("bankTransactionRef" IS NULL OR "bankTransactionRef" ~ '^[A-Za-z0-9._:/-]{1,64}$'),
  ADD CONSTRAINT "BankTransaction_reference_chk" CHECK ("billing"."bank_recon_safe_text"("bankReference", 140)),
  ADD CONSTRAINT "BankTransaction_reference_normalized_chk"
    CHECK ("bankReferenceNormalized" ~ '^[A-Z0-9]{1,140}$'
           AND "bankReferenceNormalized" = "billing"."bank_recon_normalize"("bankReference")),
  ADD CONSTRAINT "BankTransaction_description_chk"
    CHECK ("description" IS NULL OR "billing"."bank_recon_safe_text"("description", 140)),
  ADD CONSTRAINT "BankTransaction_dates_chk"
    CHECK ("bookingDate" >= DATE '2000-01-01' AND "valueDate" >= DATE '2000-01-01'),
  ADD CONSTRAINT "BankTransaction_row_chk" CHECK ("rowNumber" BETWEEN 1 AND 5000),
  ADD CONSTRAINT "BankTransaction_digest_chk" CHECK ("rowDigest" ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT "BankTransaction_identity_chk" CHECK (
    "identityKey" ~ '^(bank:[A-Za-z0-9._:/-]{1,64}(#conflict:[0-9a-f]{64})?|row:[0-9a-f]{64}#[1-9][0-9]{0,3})$');

ALTER TABLE "ReconciliationMatch"
  ADD CONSTRAINT "ReconciliationMatch_status_chk"
    CHECK ("status" IN ('PROPOSED', 'CONFIRMED', 'REJECTED', 'REOPEN_PROPOSED', 'REOPENED')),
  ADD CONSTRAINT "ReconciliationMatch_class_chk"
    CHECK ("candidateClass" IN ('EXACT', 'REFERENCE_VARIANT', 'AMBIGUOUS', 'AMOUNT_DATE_ONLY')),
  ADD CONSTRAINT "ReconciliationMatch_review_chk" CHECK ("requiresReview" = ("candidateClass" <> 'EXACT')),
  ADD CONSTRAINT "ReconciliationMatch_amount_chk" CHECK ("amountMicros" > 0),
  ADD CONSTRAINT "ReconciliationMatch_details_hash_chk" CHECK ("detailsHash" ~ '^v1:[0-9a-f]{64}$'),
  ADD CONSTRAINT "ReconciliationMatch_reason_chk" CHECK (
    "proposeReasonCode" IN ('EXACT_MATCH', 'REFERENCE_VERIFIED')
    AND ("candidateClass" = 'EXACT' OR "proposeReasonCode" = 'REFERENCE_VERIFIED')
    AND ("decisionReasonCode" IS NULL OR "decisionReasonCode" ~ '^[A-Z][A-Z0-9_]{2,63}$')
    AND ("reopenReasonCode" IS NULL OR "reopenReasonCode" ~ '^[A-Z][A-Z0-9_]{2,63}$')
    AND ("reopenDecisionReasonCode" IS NULL OR "reopenDecisionReasonCode" ~ '^[A-Z][A-Z0-9_]{2,63}$')),
  ADD CONSTRAINT "ReconciliationMatch_outcome_chk" CHECK (
    ("decidedByUserId" IS NULL OR "decidedByUserId" <> "proposedByUserId")
    AND ("reopenDecidedByUserId" IS NULL OR "reopenDecidedByUserId" <> "reopenProposedByUserId")
    AND (("decidedByUserId" IS NULL) = ("decisionStepUpGrantId" IS NULL)
         AND ("decidedByUserId" IS NULL) = ("decisionReasonCode" IS NULL)
         AND ("decidedByUserId" IS NULL) = ("decidedAt" IS NULL))
    AND (("reopenProposedByUserId" IS NULL) = ("reopenStepUpGrantId" IS NULL)
         AND ("reopenProposedByUserId" IS NULL) = ("reopenReasonCode" IS NULL)
         AND ("reopenProposedByUserId" IS NULL) = ("reopenProposedAt" IS NULL))
    AND (("reopenDecidedByUserId" IS NULL) = ("reopenDecisionStepUpGrantId" IS NULL)
         AND ("reopenDecidedByUserId" IS NULL) = ("reopenDecisionReasonCode" IS NULL)
         AND ("reopenDecidedByUserId" IS NULL) = ("reopenDecidedAt" IS NULL))
    AND (("status" = 'PROPOSED' AND "decidedByUserId" IS NULL AND "reopenProposedByUserId" IS NULL
            AND "reopenDecidedByUserId" IS NULL)
      OR ("status" = 'REJECTED' AND "decidedByUserId" IS NOT NULL AND "reopenProposedByUserId" IS NULL
            AND "reopenDecidedByUserId" IS NULL)
      OR ("status" = 'CONFIRMED' AND "decidedByUserId" IS NOT NULL
            AND ("reopenProposedByUserId" IS NULL) = ("reopenDecidedByUserId" IS NULL))
      OR ("status" = 'REOPEN_PROPOSED' AND "decidedByUserId" IS NOT NULL AND "reopenProposedByUserId" IS NOT NULL
            AND "reopenDecidedByUserId" IS NULL)
      OR ("status" = 'REOPENED' AND "decidedByUserId" IS NOT NULL AND "reopenProposedByUserId" IS NOT NULL
            AND "reopenDecidedByUserId" IS NOT NULL)));
-- R7: one live match per bank transaction and per funding request.
CREATE UNIQUE INDEX "ReconciliationMatch_live_bank_transaction_key"
  ON "ReconciliationMatch"("bankTransactionId") WHERE "status" IN ('PROPOSED', 'CONFIRMED', 'REOPEN_PROPOSED');
CREATE UNIQUE INDEX "ReconciliationMatch_live_funding_request_key"
  ON "ReconciliationMatch"("fundingRequestId") WHERE "status" IN ('PROPOSED', 'CONFIRMED', 'REOPEN_PROPOSED');

ALTER TABLE "ReconciliationException"
  ADD CONSTRAINT "ReconciliationException_kind_chk" CHECK ("kind" IN (
    'AMOUNT_MISMATCH', 'CURRENCY_MISMATCH', 'AMBIGUOUS_REFERENCE', 'DATE_DISCREPANCY', 'DUPLICATE_EVIDENCE',
    'IDENTITY_CONFLICT', 'UNMATCHED_RECEIPT', 'UNMATCHED_FUNDING', 'OTHER')),
  ADD CONSTRAINT "ReconciliationException_status_chk" CHECK ("status" IN ('OPEN', 'RESOLUTION_PROPOSED', 'RESOLVED')),
  ADD CONSTRAINT "ReconciliationException_subject_chk" CHECK (
    ("bankTransactionId" IS NOT NULL OR "fundingRequestId" IS NOT NULL)
    AND (("bankTransactionId" IS NULL) = ("receivingAccountId" IS NULL))
    AND ("kind" NOT IN ('DUPLICATE_EVIDENCE', 'IDENTITY_CONFLICT', 'UNMATCHED_RECEIPT') OR "bankTransactionId" IS NOT NULL)
    AND ("kind" <> 'UNMATCHED_FUNDING' OR ("fundingRequestId" IS NOT NULL AND "bankTransactionId" IS NULL))),
  ADD CONSTRAINT "ReconciliationException_reason_chk" CHECK ("openReasonCode" ~ '^[A-Z][A-Z0-9_]{2,63}$'),
  ADD CONSTRAINT "ReconciliationException_resolution_chk" CHECK ("resolutionCode" IS NULL OR "resolutionCode" IN (
    'NOT_CUSTOMER_FUNDING', 'DUPLICATE_EVIDENCE_CONFIRMED', 'BANK_ERROR_CONFIRMED', 'REFERRED_FOR_CORRECTION',
    'NO_ACTION_REQUIRED')),
  ADD CONSTRAINT "ReconciliationException_details_hash_chk"
    CHECK ("detailsHash" IS NULL OR "detailsHash" ~ '^v1:[0-9a-f]{64}$'),
  ADD CONSTRAINT "ReconciliationException_outcome_chk" CHECK (
    ("status" = 'OPEN' AND "resolutionCode" IS NULL AND "detailsHash" IS NULL AND "resolutionProposedByUserId" IS NULL
       AND "proposeStepUpGrantId" IS NULL AND "resolutionProposedAt" IS NULL AND "resolvedByUserId" IS NULL
       AND "decisionStepUpGrantId" IS NULL AND "resolvedAt" IS NULL)
    OR ("status" = 'RESOLUTION_PROPOSED' AND "resolutionCode" IS NOT NULL AND "detailsHash" IS NOT NULL
       AND "resolutionProposedByUserId" IS NOT NULL AND "proposeStepUpGrantId" IS NOT NULL
       AND "resolutionProposedAt" IS NOT NULL AND "resolvedByUserId" IS NULL AND "decisionStepUpGrantId" IS NULL
       AND "resolvedAt" IS NULL)
    OR ("status" = 'RESOLVED' AND "resolutionCode" IS NOT NULL AND "detailsHash" IS NOT NULL
       AND "resolutionProposedByUserId" IS NOT NULL AND "proposeStepUpGrantId" IS NOT NULL
       AND "resolutionProposedAt" IS NOT NULL AND "resolvedByUserId" IS NOT NULL
       AND "resolvedByUserId" <> "resolutionProposedByUserId" AND "decisionStepUpGrantId" IS NOT NULL
       AND "resolvedAt" IS NOT NULL));
-- R7: one unresolved exception per (kind, bank transaction) and per (kind, funding request).
CREATE UNIQUE INDEX "ReconciliationException_open_bank_key"
  ON "ReconciliationException"("kind", "bankTransactionId") WHERE "status" <> 'RESOLVED' AND "bankTransactionId" IS NOT NULL;
CREATE UNIQUE INDEX "ReconciliationException_open_funding_key"
  ON "ReconciliationException"("kind", "fundingRequestId") WHERE "status" <> 'RESOLVED' AND "fundingRequestId" IS NOT NULL;

-- Candidate search on approved fundings by exact amount (R6); the reference side uses
-- the existing PrepaidFundingRequest_live_bank_reference_key.
CREATE INDEX "PrepaidFundingRequest_approved_amount_idx"
  ON "PrepaidFundingRequest"("currency", "amountMinor", "valueDate") WHERE "status" = 'APPROVED';

-- C1. Guards (SECURITY INVOKER, every writer). RC091 binding / edge, RC092 never deleted.
CREATE FUNCTION "billing"."bank_recon_evidence_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'reconciliation evidence is never deleted' USING ERRCODE = 'RC092';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'imported bank evidence is immutable' USING ERRCODE = 'RC091';
  END IF;
  NEW."createdAt" := now();
  RETURN NEW;
END
$fn$;

CREATE FUNCTION "billing"."bank_receiving_account_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'receiving accounts are never deleted' USING ERRCODE = 'RC092';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'PENDING' THEN
      RAISE EXCEPTION 'a receiving account is registered PENDING' USING ERRCODE = 'RC091';
    END IF;
    NEW."createdAt" := now();
    NEW."updatedAt" := now();
    RETURN NEW;
  END IF;
  IF OLD."status" <> 'PENDING' OR NEW."status" NOT IN ('ACTIVE', 'REJECTED')
     OR (to_jsonb(NEW) - ARRAY['status', 'decidedByUserId', 'decisionStepUpGrantId', 'decisionReasonCode', 'decidedAt', 'updatedAt'])
        IS DISTINCT FROM
        (to_jsonb(OLD) - ARRAY['status', 'decidedByUserId', 'decisionStepUpGrantId', 'decisionReasonCode', 'decidedAt', 'updatedAt']) THEN
    RAISE EXCEPTION 'the receiving-account mapping is immutable; only PENDING is decided once' USING ERRCODE = 'RC091';
  END IF;
  NEW."decidedAt" := now();
  NEW."updatedAt" := now();
  RETURN NEW;
END
$fn$;

CREATE FUNCTION "billing"."reconciliation_match_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_mutable text[];
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'reconciliation matches are never deleted' USING ERRCODE = 'RC092';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'PROPOSED' THEN
      RAISE EXCEPTION 'a match is created PROPOSED' USING ERRCODE = 'RC091';
    END IF;
    NEW."createdAt" := now();
    NEW."updatedAt" := now();
    RETURN NEW;
  END IF;
  IF OLD."status" = 'PROPOSED' AND NEW."status" IN ('CONFIRMED', 'REJECTED') THEN
    v_mutable := ARRAY['status', 'decidedByUserId', 'decisionStepUpGrantId', 'decisionReasonCode', 'decidedAt', 'updatedAt'];
    NEW."decidedAt" := now();
  ELSIF OLD."status" = 'CONFIRMED' AND NEW."status" = 'REOPEN_PROPOSED' THEN
    -- A new reopen attempt replaces a previously REJECTED attempt (its audit rows keep it).
    v_mutable := ARRAY['status', 'reopenProposedByUserId', 'reopenStepUpGrantId', 'reopenReasonCode', 'reopenProposedAt',
                       'reopenDecidedByUserId', 'reopenDecisionStepUpGrantId', 'reopenDecisionReasonCode', 'reopenDecidedAt',
                       'updatedAt'];
    NEW."reopenProposedAt" := now();
  ELSIF OLD."status" = 'REOPEN_PROPOSED' AND NEW."status" IN ('REOPENED', 'CONFIRMED') THEN
    v_mutable := ARRAY['status', 'reopenDecidedByUserId', 'reopenDecisionStepUpGrantId', 'reopenDecisionReasonCode',
                       'reopenDecidedAt', 'updatedAt'];
    NEW."reopenDecidedAt" := now();
  ELSE
    RAISE EXCEPTION 'match transition % -> % is not allowed', OLD."status", NEW."status" USING ERRCODE = 'RC091';
  END IF;
  IF (to_jsonb(NEW) - v_mutable) IS DISTINCT FROM (to_jsonb(OLD) - v_mutable) THEN
    RAISE EXCEPTION 'match bindings and earlier decisions are immutable' USING ERRCODE = 'RC091';
  END IF;
  NEW."updatedAt" := now();
  RETURN NEW;
END
$fn$;

CREATE FUNCTION "billing"."reconciliation_exception_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_mutable text[] := ARRAY['status', 'resolutionCode', 'detailsHash', 'resolutionProposedByUserId', 'proposeStepUpGrantId',
                            'resolutionProposedAt', 'resolvedByUserId', 'decisionStepUpGrantId', 'resolvedAt', 'updatedAt'];
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'reconciliation exceptions are never deleted' USING ERRCODE = 'RC092';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'OPEN' THEN
      RAISE EXCEPTION 'an exception is opened OPEN' USING ERRCODE = 'RC091';
    END IF;
    NEW."createdAt" := now();
    NEW."updatedAt" := now();
    RETURN NEW;
  END IF;
  IF NOT ((OLD."status" = 'OPEN' AND NEW."status" = 'RESOLUTION_PROPOSED')
          OR (OLD."status" = 'RESOLUTION_PROPOSED' AND NEW."status" IN ('RESOLVED', 'OPEN'))) THEN
    RAISE EXCEPTION 'exception transition % -> % is not allowed', OLD."status", NEW."status" USING ERRCODE = 'RC091';
  END IF;
  IF OLD."status" = 'RESOLUTION_PROPOSED' AND NEW."status" = 'RESOLVED'
     AND (NEW."resolutionCode" IS DISTINCT FROM OLD."resolutionCode" OR NEW."detailsHash" IS DISTINCT FROM OLD."detailsHash"
          OR NEW."resolutionProposedByUserId" IS DISTINCT FROM OLD."resolutionProposedByUserId"
          OR NEW."proposeStepUpGrantId" IS DISTINCT FROM OLD."proposeStepUpGrantId"
          OR NEW."resolutionProposedAt" IS DISTINCT FROM OLD."resolutionProposedAt") THEN
    RAISE EXCEPTION 'the reviewed resolution is immutable' USING ERRCODE = 'RC091';
  END IF;
  IF (to_jsonb(NEW) - v_mutable) IS DISTINCT FROM (to_jsonb(OLD) - v_mutable) THEN
    RAISE EXCEPTION 'exception bindings are immutable' USING ERRCODE = 'RC091';
  END IF;
  IF NEW."status" = 'RESOLUTION_PROPOSED' THEN NEW."resolutionProposedAt" := now(); END IF;
  IF NEW."status" = 'RESOLVED' THEN NEW."resolvedAt" := now(); END IF;
  NEW."updatedAt" := now();
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION "billing"."bank_recon_evidence_guard"() FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_receiving_account_guard"() FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."reconciliation_match_guard"() FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."reconciliation_exception_guard"() FROM PUBLIC;

CREATE TRIGGER "bank_receiving_account_guard" BEFORE INSERT OR UPDATE OR DELETE ON "BankReceivingAccount"
  FOR EACH ROW EXECUTE FUNCTION "billing"."bank_receiving_account_guard"();
CREATE TRIGGER "bank_receiving_account_no_truncate" BEFORE TRUNCATE ON "BankReceivingAccount"
  FOR EACH STATEMENT EXECUTE FUNCTION "billing"."bank_receiving_account_guard"();
CREATE TRIGGER "bank_receiving_account_writer_guard" BEFORE INSERT OR UPDATE OR DELETE ON "BankReceivingAccount"
  FOR EACH ROW EXECUTE FUNCTION "billing"."trust_writer_guard"('telvyn_ledger_fn');
CREATE TRIGGER "bank_statement_import_guard" BEFORE INSERT OR UPDATE OR DELETE ON "BankStatementImport"
  FOR EACH ROW EXECUTE FUNCTION "billing"."bank_recon_evidence_guard"();
CREATE TRIGGER "bank_statement_import_no_truncate" BEFORE TRUNCATE ON "BankStatementImport"
  FOR EACH STATEMENT EXECUTE FUNCTION "billing"."bank_recon_evidence_guard"();
CREATE TRIGGER "bank_statement_import_writer_guard" BEFORE INSERT OR UPDATE OR DELETE ON "BankStatementImport"
  FOR EACH ROW EXECUTE FUNCTION "billing"."trust_writer_guard"('telvyn_ledger_fn');
CREATE TRIGGER "bank_transaction_guard" BEFORE INSERT OR UPDATE OR DELETE ON "BankTransaction"
  FOR EACH ROW EXECUTE FUNCTION "billing"."bank_recon_evidence_guard"();
CREATE TRIGGER "bank_transaction_no_truncate" BEFORE TRUNCATE ON "BankTransaction"
  FOR EACH STATEMENT EXECUTE FUNCTION "billing"."bank_recon_evidence_guard"();
CREATE TRIGGER "bank_transaction_writer_guard" BEFORE INSERT OR UPDATE OR DELETE ON "BankTransaction"
  FOR EACH ROW EXECUTE FUNCTION "billing"."trust_writer_guard"('telvyn_ledger_fn');
CREATE TRIGGER "reconciliation_match_guard" BEFORE INSERT OR UPDATE OR DELETE ON "ReconciliationMatch"
  FOR EACH ROW EXECUTE FUNCTION "billing"."reconciliation_match_guard"();
CREATE TRIGGER "reconciliation_match_no_truncate" BEFORE TRUNCATE ON "ReconciliationMatch"
  FOR EACH STATEMENT EXECUTE FUNCTION "billing"."reconciliation_match_guard"();
CREATE TRIGGER "reconciliation_match_writer_guard" BEFORE INSERT OR UPDATE OR DELETE ON "ReconciliationMatch"
  FOR EACH ROW EXECUTE FUNCTION "billing"."trust_writer_guard"('telvyn_ledger_fn');
CREATE TRIGGER "reconciliation_exception_guard" BEFORE INSERT OR UPDATE OR DELETE ON "ReconciliationException"
  FOR EACH ROW EXECUTE FUNCTION "billing"."reconciliation_exception_guard"();
CREATE TRIGGER "reconciliation_exception_no_truncate" BEFORE TRUNCATE ON "ReconciliationException"
  FOR EACH STATEMENT EXECUTE FUNCTION "billing"."reconciliation_exception_guard"();
CREATE TRIGGER "reconciliation_exception_writer_guard" BEFORE INSERT OR UPDATE OR DELETE ON "ReconciliationException"
  FOR EACH ROW EXECUTE FUNCTION "billing"."trust_writer_guard"('telvyn_ledger_fn');

-- C2. FA006 superset (R11): ALLOWED prepaid.funding.* and bank_recon.* audit rows come
--     only from the definer owner, and the definer owner audits only those domains.
CREATE OR REPLACE FUNCTION "billing"."financial_audit_funding_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF (starts_with(NEW."operation", 'prepaid.funding.') OR starts_with(NEW."operation", 'bank_recon.'))
     AND NEW."decision" = 'ALLOWED'::public."FinancialAuditDecision"
     AND current_user <> 'telvyn_ledger_fn'
     AND pg_catalog.pg_get_userbyid((SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID)) <> current_user THEN
    RAISE EXCEPTION 'ALLOWED funding and reconciliation audit events are written only by their definer functions' USING ERRCODE = 'FA006';
  END IF;
  IF current_user = 'telvyn_ledger_fn'
     AND NOT (starts_with(NEW."operation", 'prepaid.funding.') OR starts_with(NEW."operation", 'bank_recon.')) THEN
    RAISE EXCEPTION 'the funding and reconciliation functions audit their own operations only' USING ERRCODE = 'FA006';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE INDEX "FinancialAuditEvent_bank_recon_entity_idx" ON "FinancialAuditEvent" ((("details" ->> 'entityId')), "createdAt")
  WHERE starts_with("operation", 'bank_recon.');

-- C3. Governed permission policies (R8). No assignment is created.
INSERT INTO "FinancialPermissionPolicy" ("permissionKey", "allowedTenantTypes", "grantPath") VALUES
  ('billing.recon.read',    ARRAY['PLATFORM']::"TenantType"[], 'GOVERNED'),
  ('billing.recon.import',  ARRAY['PLATFORM']::"TenantType"[], 'GOVERNED'),
  ('billing.recon.propose', ARRAY['PLATFORM']::"TenantType"[], 'GOVERNED'),
  ('billing.recon.approve', ARRAY['PLATFORM']::"TenantType"[], 'GOVERNED');

-- ============================ D. privileges for the definer owner =============
GRANT SELECT, INSERT ON "BankReceivingAccount", "BankStatementImport", "BankTransaction",
  "ReconciliationMatch", "ReconciliationException" TO telvyn_ledger_fn;
GRANT UPDATE ("status", "decidedByUserId", "decisionStepUpGrantId", "decisionReasonCode", "decidedAt", "updatedAt")
  ON "BankReceivingAccount" TO telvyn_ledger_fn;
GRANT UPDATE ("status", "decidedByUserId", "decisionStepUpGrantId", "decisionReasonCode", "decidedAt",
              "reopenProposedByUserId", "reopenStepUpGrantId", "reopenReasonCode", "reopenProposedAt",
              "reopenDecidedByUserId", "reopenDecisionStepUpGrantId", "reopenDecisionReasonCode", "reopenDecidedAt",
              "updatedAt") ON "ReconciliationMatch" TO telvyn_ledger_fn;
GRANT UPDATE ("status", "resolutionCode", "detailsHash", "resolutionProposedByUserId", "proposeStepUpGrantId",
              "resolutionProposedAt", "resolvedByUserId", "decisionStepUpGrantId", "resolvedAt", "updatedAt")
  ON "ReconciliationException" TO telvyn_ledger_fn;

-- ============================ E. actor hold (owner telvyn_fin_gov) ============
-- Same lock order and conditions as funding_actor_hold (13-3C F3), parameterized by
-- one of the four reconciliation keys. The ACTIVE assignment is held FOR SHARE until
-- the transaction ends, so a concurrent revocation waits. ACTOR raises RC001 / RC002;
-- PROPOSER (the maker, re-checked when the checker decides) raises RC021.
SET LOCAL ROLE telvyn_fin_gov;
CREATE FUNCTION "billing"."bank_recon_actor_hold"(p_user_id uuid, p_tenant_id uuid, p_key text, p_role text)
  RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_lock_membership uuid;
  v_membership uuid;
BEGIN
  IF p_role NOT IN ('ACTOR', 'PROPOSER') OR p_user_id IS NULL OR p_tenant_id IS NULL
     OR p_key NOT IN ('billing.recon.read', 'billing.recon.import', 'billing.recon.propose', 'billing.recon.approve') THEN
    RAISE EXCEPTION 'bank_recon_actor_hold: invalid arguments' USING ERRCODE = 'RC004';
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
    IF p_role = 'PROPOSER' THEN
      RAISE EXCEPTION 'the proposer is no longer eligible' USING ERRCODE = 'RC021';
    END IF;
    RAISE EXCEPTION 'bank reconciliation requires an active MFA-enabled platform member' USING ERRCODE = 'RC001';
  END IF;
  PERFORM 1 FROM public."FinancialPermissionAssignment" a
    JOIN public."FinancialPermissionPolicy" pol ON pol."permissionKey" = a."permissionKey"
   WHERE a."membershipId" = v_membership AND a."permissionKey" = p_key AND a."status" = 'ACTIVE'
     AND 'PLATFORM'::public."TenantType" = ANY (pol."allowedTenantTypes")
     FOR SHARE OF a;
  IF NOT FOUND THEN
    IF p_role = 'PROPOSER' THEN
      RAISE EXCEPTION 'the proposer no longer holds %', p_key USING ERRCODE = 'RC021';
    END IF;
    RAISE EXCEPTION 'permission % required', p_key USING ERRCODE = 'RC002';
  END IF;
  RETURN v_membership;
END
$fn$;
REVOKE ALL ON FUNCTION "billing"."bank_recon_actor_hold"(uuid, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "billing"."bank_recon_actor_hold"(uuid, uuid, text, text) TO telvyn_ledger_fn;
RESET ROLE;

-- ============================ F. shared helpers (owner telvyn_ledger_fn) ======
SET LOCAL ROLE telvyn_ledger_fn;

-- F1. Deterministic lock order (DL-1 pattern): party locks (tenants, then users,
--     ascending) before anything else, then item locks (ascending). Advisory locks are
--     re-entrant, so bank_recon_actor_hold re-taking them is harmless.
CREATE FUNCTION "billing"."bank_recon_lock"(p_tenants uuid[], p_users uuid[], p_items text[])
  RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_key bigint;
BEGIN
  FOR v_key IN
    SELECT s.k FROM (
      SELECT DISTINCT 1 AS cls, t::text AS id, hashtextextended('telvyn.fin_gov.tenant:' || t::text, 0) AS k
        FROM unnest(p_tenants) AS t WHERE t IS NOT NULL
      UNION
      SELECT DISTINCT 2 AS cls, u::text AS id, hashtextextended('telvyn.fin_gov.user:' || u::text, 0) AS k
        FROM unnest(p_users) AS u WHERE u IS NOT NULL
      UNION
      SELECT DISTINCT 3 AS cls, i AS id, hashtextextended('telvyn.recon.item:' || i, 0) AS k
        FROM unnest(p_items) AS i WHERE i IS NOT NULL) AS s
     ORDER BY s.cls, s.id
  LOOP
    PERFORM pg_advisory_xact_lock(v_key);
  END LOOP;
END
$fn$;

-- F2. One ALLOWED audit event per reconciliation change (R11), written by the definer
--     owner only. tenantId = the actor's PLATFORM tenant; entityId / toStatus bind the
--     row to the change (RC090). No identifier, credential or description is recorded.
CREATE FUNCTION "billing"."bank_recon_audit"(
    p_operation text, p_permission text, p_reason_code text, p_actor_user_id uuid, p_actor_tenant_id uuid,
    p_grant_id uuid, p_entity_id uuid, p_from_status text, p_to_status text, p_details jsonb, p_ledger_transaction_id uuid)
  RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  INSERT INTO public."FinancialAuditEvent"
    ("operation", "decision", "actorUserId", "actorTenantId", "tenantId", "billingAccountId", "permission",
     "stepUpGrantId", "reasonCode", "before", "after", "details", "ledgerTransactionId")
  VALUES
    (p_operation, 'ALLOWED', p_actor_user_id, p_actor_tenant_id, p_actor_tenant_id, NULL, p_permission,
     p_grant_id, p_reason_code,
     CASE WHEN p_from_status IS NULL THEN NULL ELSE jsonb_build_object('status', p_from_status) END,
     jsonb_build_object('status', p_to_status),
     coalesce(p_details, '{}'::jsonb) || jsonb_build_object('entityId', p_entity_id::text, 'toStatus', p_to_status),
     p_ledger_transaction_id);
END
$fn$;

-- F3. The cash_clearing account of a currency (R2): the only mapping target.
CREATE FUNCTION "billing"."bank_recon_clearing_account"(p_currency public."Currency")
  RETURNS uuid LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT l."id" FROM public."LedgerAccount" l
   WHERE l."tenantId" IS NULL AND l."billingAccountId" IS NULL AND l."currency" = p_currency
     AND l."code" = 'cash_clearing:' || p_currency::text AND l."type" = 'ASSET' AND l."normalBalance" = 'DEBIT'
     AND l."status" = 'ACTIVE'
$fn$;

-- F4. Funding micros (R5): amountMinor x 10^(6 - minor digits).
CREATE FUNCTION "billing"."bank_recon_funding_micros"(p_amount_minor bigint, p_currency public."Currency")
  RETURNS bigint LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT p_amount_minor * (power(10::numeric, 6 - "billing"."currency_minor_digits"(p_currency)))::bigint
$fn$;

-- F5. Ledger verification (R12): the ledger transaction id of an APPROVED funding whose
--     posting is exactly +micros on cash_clearing:<cur> and -micros on the funded
--     billing account's customer_funds account, operation prepaid.funding.manual, owner
--     = the funding tenant, currency = the funding currency. NULL otherwise.
CREATE FUNCTION "billing"."bank_recon_verified_posting"(p_funding_id uuid)
  RETURNS uuid LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT t."id"
    FROM public."PrepaidFundingRequest" f
    JOIN public."LedgerTransaction" t ON t."id" = f."ledgerTransactionId"
    JOIN public."BillingAccount" b ON b."id" = f."billingAccountId"
   WHERE f."id" = p_funding_id AND f."status" = 'APPROVED'
     AND t."operation" = 'prepaid.funding.manual' AND t."currency" = f."currency"
     AND t."ownerTenantId" = f."tenantId" AND t."reversalOfId" IS NULL
     AND (SELECT count(*) FROM public."LedgerLeg" g WHERE g."transactionId" = t."id") = 2
     AND EXISTS (SELECT 1 FROM public."LedgerLeg" g
                  WHERE g."transactionId" = t."id"
                    AND g."accountId" = "billing"."bank_recon_clearing_account"(f."currency")
                    AND g."amountMicros" = "billing"."bank_recon_funding_micros"(f."amountMinor", f."currency"))
     AND EXISTS (SELECT 1 FROM public."LedgerLeg" g
                   JOIN public."LedgerAccount" l ON l."id" = g."accountId"
                  WHERE g."transactionId" = t."id" AND l."billingAccountId" = f."billingAccountId"
                    AND l."tenantId" = f."tenantId" AND l."code" = 'customer_funds:' || b."accountNumber"
                    AND g."amountMicros" = -"billing"."bank_recon_funding_micros"(f."amountMinor", f."currency"))
$fn$;

-- F6. Item predicates.
CREATE FUNCTION "billing"."bank_recon_funding_live"(p_funding_id uuid)
  RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT EXISTS (SELECT 1 FROM public."ReconciliationMatch" m
                  WHERE m."fundingRequestId" = p_funding_id AND m."status" IN ('PROPOSED', 'CONFIRMED', 'REOPEN_PROPOSED'))
$fn$;
CREATE FUNCTION "billing"."bank_recon_bank_live"(p_bank_transaction_id uuid)
  RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT EXISTS (SELECT 1 FROM public."ReconciliationMatch" m
                  WHERE m."bankTransactionId" = p_bank_transaction_id AND m."status" IN ('PROPOSED', 'CONFIRMED', 'REOPEN_PROPOSED'))
$fn$;
-- Explained (R7): a RESOLVED exception that accounts for the receipt without a funding.
CREATE FUNCTION "billing"."bank_recon_bank_explained"(p_bank_transaction_id uuid)
  RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT EXISTS (SELECT 1 FROM public."ReconciliationException" e
                  WHERE e."bankTransactionId" = p_bank_transaction_id AND e."status" = 'RESOLVED'
                    AND e."resolutionCode" IN ('NOT_CUSTOMER_FUNDING', 'DUPLICATE_EVIDENCE_CONFIRMED', 'BANK_ERROR_CONFIRMED'))
$fn$;
-- Blocked (R4): unresolved identity conflict or duplicate evidence — investigate first.
CREATE FUNCTION "billing"."bank_recon_bank_blocked"(p_bank_transaction_id uuid)
  RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT EXISTS (SELECT 1 FROM public."ReconciliationException" e
                  WHERE e."bankTransactionId" = p_bank_transaction_id AND e."status" <> 'RESOLVED'
                    AND e."kind" IN ('IDENTITY_CONFLICT', 'DUPLICATE_EVIDENCE'))
$fn$;

-- F7. Deterministic candidate class (R6) of (bank transaction, funding request).
--     NONE = not a candidate. Mismatch classes are never matchable.
CREATE FUNCTION "billing"."bank_recon_classify"(p_bank_transaction_id uuid, p_funding_id uuid)
  RETURNS text LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  b public."BankTransaction"%ROWTYPE;
  f public."PrepaidFundingRequest"%ROWTYPE;
  v_window integer;
  v_f_micros bigint;
  v_ref_eq boolean;
  v_amt_eq boolean;
  v_date_ok boolean;
  v_f_norm text;
BEGIN
  SELECT * INTO b FROM public."BankTransaction" x WHERE x."id" = p_bank_transaction_id;
  SELECT * INTO f FROM public."PrepaidFundingRequest" x WHERE x."id" = p_funding_id;
  IF b."id" IS NULL OR f."id" IS NULL OR b."direction" <> 'CREDIT' OR f."status" <> 'APPROVED' THEN
    RETURN 'NONE';
  END IF;
  SELECT a."valueDateWindowDays" INTO v_window FROM public."BankReceivingAccount" a WHERE a."id" = b."receivingAccountId";
  v_f_norm := "billing"."bank_recon_normalize"(f."bankReference");
  v_f_micros := "billing"."bank_recon_funding_micros"(f."amountMinor", f."currency");
  v_ref_eq := b."bankReferenceNormalized" = v_f_norm;
  v_amt_eq := b."currency" = f."currency" AND b."amountMicros" = v_f_micros;
  v_date_ok := abs(b."valueDate" - f."valueDate") <= v_window;
  IF b."currency" <> f."currency" THEN
    RETURN CASE WHEN v_ref_eq THEN 'CURRENCY_MISMATCH' ELSE 'NONE' END;
  END IF;
  IF v_ref_eq AND NOT v_amt_eq THEN RETURN 'AMOUNT_MISMATCH'; END IF;
  IF v_ref_eq AND NOT v_date_ok THEN RETURN 'DATE_DISCREPANCY'; END IF;
  IF NOT v_ref_eq AND NOT (v_amt_eq AND v_date_ok) THEN RETURN 'NONE'; END IF;
  -- Ambiguity: another OPEN funding or OPEN bank credit could explain either side.
  IF EXISTS (
       SELECT 1 FROM public."PrepaidFundingRequest" f2
        WHERE f2."id" <> f."id" AND f2."status" = 'APPROVED' AND f2."currency" = b."currency"
          AND (regexp_replace(f2."bankReference", '[./-]', '', 'g') = b."bankReferenceNormalized"
               OR (f2."amountMinor" = f."amountMinor" AND abs(f2."valueDate" - b."valueDate") <= v_window))
          AND NOT "billing"."bank_recon_funding_live"(f2."id"))
     OR EXISTS (
       SELECT 1 FROM public."BankTransaction" b2
         JOIN public."BankReceivingAccount" a2 ON a2."id" = b2."receivingAccountId"
        WHERE b2."id" <> b."id" AND b2."direction" = 'CREDIT' AND b2."currency" = f."currency"
          AND (b2."bankReferenceNormalized" = v_f_norm
               OR (b2."amountMicros" = v_f_micros AND abs(b2."valueDate" - f."valueDate") <= a2."valueDateWindowDays"))
          AND NOT "billing"."bank_recon_bank_live"(b2."id")
          AND NOT "billing"."bank_recon_bank_explained"(b2."id")) THEN
    RETURN 'AMBIGUOUS';
  END IF;
  IF NOT v_ref_eq THEN RETURN 'AMOUNT_DATE_ONLY'; END IF;
  IF upper(b."bankReference") <> f."bankReference" THEN RETURN 'REFERENCE_VARIANT'; END IF;
  RETURN 'EXACT';
END
$fn$;

-- F8. Derived state of a bank transaction (R7 / R13).
CREATE FUNCTION "billing"."bank_recon_bank_state"(p_bank_transaction_id uuid)
  RETURNS text LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT CASE
    WHEN b."direction" = 'DEBIT' THEN 'EXCLUDED_DEBIT'
    WHEN EXISTS (SELECT 1 FROM public."ReconciliationMatch" m WHERE m."bankTransactionId" = b."id"
                    AND m."status" IN ('CONFIRMED', 'REOPEN_PROPOSED')) THEN 'RECONCILED'
    WHEN EXISTS (SELECT 1 FROM public."ReconciliationMatch" m WHERE m."bankTransactionId" = b."id"
                    AND m."status" = 'PROPOSED') THEN 'MATCH_PROPOSED'
    WHEN "billing"."bank_recon_bank_explained"(b."id") THEN 'EXPLAINED'
    WHEN EXISTS (SELECT 1 FROM public."ReconciliationException" e WHERE e."bankTransactionId" = b."id"
                    AND e."status" = 'RESOLVED' AND e."resolutionCode" = 'REFERRED_FOR_CORRECTION') THEN 'REFERRED'
    WHEN EXISTS (SELECT 1 FROM public."ReconciliationException" e WHERE e."bankTransactionId" = b."id"
                    AND e."status" <> 'RESOLVED') THEN 'EXCEPTION'
    ELSE 'UNMATCHED' END
    FROM public."BankTransaction" b WHERE b."id" = p_bank_transaction_id
$fn$;

-- F9. Match binding hash (R10): the exact evidence the checker reviews.
CREATE FUNCTION "billing"."bank_recon_match_binding"(p_bank_transaction_id uuid, p_funding_id uuid, p_class text)
  RETURNS text LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT "billing"."bank_recon_hash"(jsonb_build_object(
           'action', 'MATCH',
           'bankTransactionId', b."id"::text, 'receivingAccountId', b."receivingAccountId"::text,
           'fundingRequestId', f."id"::text, 'ledgerTransactionId', coalesce(f."ledgerTransactionId"::text, ''),
           'tenantId', f."tenantId"::text, 'currency', b."currency"::text, 'amountMicros', b."amountMicros"::text,
           'fundingAmountMicros', "billing"."bank_recon_funding_micros"(f."amountMinor", f."currency")::text,
           'bankReference', b."bankReference", 'fundingBankReference', f."bankReference",
           'bankValueDate', to_char(b."valueDate", 'YYYY-MM-DD'), 'fundingValueDate', to_char(f."valueDate", 'YYYY-MM-DD'),
           'candidateClass', p_class))
    FROM public."BankTransaction" b, public."PrepaidFundingRequest" f
   WHERE b."id" = p_bank_transaction_id AND f."id" = p_funding_id
$fn$;

-- F10. Exception subject check and insert (R7). Used by the importer and by the maker.
CREATE FUNCTION "billing"."bank_recon_exception_insert"(
    p_kind text, p_bank_transaction_id uuid, p_funding_id uuid, p_reason_code text,
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_permission text)
  RETURNS uuid LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_id uuid;
  v_currency public."Currency";
  v_account uuid;
BEGIN
  IF p_bank_transaction_id IS NOT NULL THEN
    SELECT b."currency", b."receivingAccountId" INTO v_currency, v_account
      FROM public."BankTransaction" b WHERE b."id" = p_bank_transaction_id;
    IF v_currency IS NULL THEN
      RAISE EXCEPTION 'bank transaction not found' USING ERRCODE = 'RC008';
    END IF;
  END IF;
  IF p_funding_id IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM public."PrepaidFundingRequest" f WHERE f."id" = p_funding_id AND f."status" = 'APPROVED') THEN
      RAISE EXCEPTION 'funding request not found or not posted' USING ERRCODE = 'RC041';
    END IF;
    IF v_currency IS NULL THEN
      SELECT f."currency" INTO v_currency FROM public."PrepaidFundingRequest" f WHERE f."id" = p_funding_id;
    END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM public."ReconciliationException" e
              WHERE e."kind" = p_kind AND e."status" <> 'RESOLVED'
                AND ((p_bank_transaction_id IS NOT NULL AND e."bankTransactionId" = p_bank_transaction_id)
                  OR (p_funding_id IS NOT NULL AND e."fundingRequestId" = p_funding_id))) THEN
    RETURN NULL;
  END IF;
  INSERT INTO public."ReconciliationException"
    ("kind", "status", "currency", "bankTransactionId", "receivingAccountId", "fundingRequestId", "openReasonCode", "openedByUserId")
  VALUES (p_kind, 'OPEN', v_currency, p_bank_transaction_id, v_account, p_funding_id, p_reason_code, p_actor_user_id)
  RETURNING "id" INTO v_id;
  PERFORM "billing"."bank_recon_audit"('bank_recon.exception.open', p_permission, p_reason_code, p_actor_user_id,
    p_actor_tenant_id, NULL, v_id, NULL, 'OPEN',
    jsonb_build_object('kind', p_kind, 'currency', v_currency::text,
                       'bankTransactionId', coalesce(p_bank_transaction_id::text, ''),
                       'fundingRequestId', coalesce(p_funding_id::text, ''),
                       'receivingAccountId', coalesce(v_account::text, '')), NULL);
  RETURN v_id;
END
$fn$;

-- ============================ G. workflow definers (EXECUTE telvyn_finance) ===
-- Common contract: arguments validated (RC004); actor hold (RC001 / RC002); step-up
-- consumed in THIS transaction for the purpose and the exact details (RC003); state
-- re-read under the deterministic locks; ALLOWED audit in the same transaction.

-- G1. Maker: register a receiving account (purpose bank_recon.account.propose).
--     p_account_identifier is used only to derive the fingerprint and hint here.
CREATE FUNCTION "billing"."bank_recon_account_propose"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid,
    p_currency public."Currency", p_label text, p_account_identifier text, p_value_date_window_days integer)
  RETURNS TABLE (receiving_account_id uuid, status text, details_hash text, account_hint text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '2s' AS $fn$
#variable_conflict use_column
DECLARE
  v_fp text;
  v_hint text;
  v_ledger uuid;
  v_hash text;
  v_id uuid;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_session_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_currency IS NULL OR NOT "billing"."bank_recon_safe_text"(p_label, 64)
     OR p_account_identifier IS NULL OR p_account_identifier !~ '^[A-Z0-9]{8,34}$'
     OR p_value_date_window_days IS NULL OR p_value_date_window_days NOT BETWEEN 0 AND 10 THEN
    RAISE EXCEPTION 'invalid receiving account' USING ERRCODE = 'RC004';
  END IF;
  v_fp := "billing"."bank_recon_fingerprint"(p_account_identifier);
  v_hint := right(p_account_identifier, 4);
  PERFORM "billing"."bank_recon_lock"(ARRAY[p_actor_tenant_id], ARRAY[p_actor_user_id], ARRAY['fingerprint:' || v_fp]);
  PERFORM "billing"."bank_recon_actor_hold"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.propose', 'ACTOR');
  IF NOT "billing"."funding_step_up_ok"(p_step_up_grant_id, p_actor_user_id, p_actor_tenant_id, p_session_id,
       'bank_recon.account.propose',
       jsonb_build_object('currency', p_currency::text, 'label', p_label, 'accountIdentifier', p_account_identifier,
                          'valueDateWindowDays', p_value_date_window_days::text)) THEN
    RAISE EXCEPTION 'a bank_recon.account.propose step-up consumed in this transaction is required' USING ERRCODE = 'RC003';
  END IF;
  v_ledger := "billing"."bank_recon_clearing_account"(p_currency);
  IF v_ledger IS NULL THEN
    RAISE EXCEPTION 'no cash_clearing account for %', p_currency USING ERRCODE = 'RC005';
  END IF;
  IF EXISTS (SELECT 1 FROM public."BankReceivingAccount" a WHERE a."accountFingerprint" = v_fp AND a."status" <> 'REJECTED') THEN
    RAISE EXCEPTION 'this bank account is already registered' USING ERRCODE = 'RC047';
  END IF;
  v_hash := "billing"."bank_recon_hash"(jsonb_build_object(
    'action', 'REGISTER', 'currency', p_currency::text, 'label', p_label, 'accountFingerprint', v_fp,
    'accountHint', v_hint, 'ledgerAccountId', v_ledger::text, 'valueDateWindowDays', p_value_date_window_days::text));
  INSERT INTO public."BankReceivingAccount"
    ("status", "currency", "ledgerAccountId", "label", "accountHint", "accountFingerprint", "valueDateWindowDays",
     "detailsHash", "proposedByUserId", "proposeStepUpGrantId")
  VALUES ('PENDING', p_currency, v_ledger, p_label, v_hint, v_fp, p_value_date_window_days, v_hash,
          p_actor_user_id, p_step_up_grant_id)
  RETURNING "id" INTO v_id;
  PERFORM "billing"."bank_recon_audit"('bank_recon.account.propose', 'billing.recon.propose', 'ACCOUNT_PROPOSED',
    p_actor_user_id, p_actor_tenant_id, p_step_up_grant_id, v_id, NULL, 'PENDING',
    jsonb_build_object('receivingAccountId', v_id::text, 'currency', p_currency::text, 'accountHint', v_hint,
                       'accountFingerprint', v_fp, 'ledgerAccountId', v_ledger::text,
                       'valueDateWindowDays', p_value_date_window_days::text, 'detailsHash', v_hash), NULL);
  RETURN QUERY SELECT v_id, 'PENDING'::text, v_hash, v_hint;
END
$fn$;

-- G2. Checker: approve or reject a registration (purpose bank_recon.account.decide).
CREATE FUNCTION "billing"."bank_recon_account_decide"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid,
    p_receiving_account_id uuid, p_decision text, p_reason_code text, p_expected_details_hash text)
  RETURNS TABLE (receiving_account_id uuid, status text, decided_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '2s' AS $fn$
#variable_conflict use_column
DECLARE
  a public."BankReceivingAccount"%ROWTYPE;
  v_maker uuid;
  v_to text;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_session_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_receiving_account_id IS NULL OR p_decision IS NULL OR p_decision NOT IN ('APPROVE', 'REJECT')
     OR p_reason_code IS NULL OR p_reason_code !~ '^[A-Z][A-Z0-9_]{2,63}$'
     OR p_expected_details_hash IS NULL OR p_expected_details_hash !~ '^v1:[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid receiving-account decision' USING ERRCODE = 'RC004';
  END IF;
  SELECT x."proposedByUserId" INTO v_maker FROM public."BankReceivingAccount" x WHERE x."id" = p_receiving_account_id;
  PERFORM "billing"."bank_recon_lock"(ARRAY[p_actor_tenant_id], ARRAY[p_actor_user_id, v_maker],
                                      ARRAY['account:' || p_receiving_account_id::text]);
  PERFORM "billing"."bank_recon_actor_hold"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.approve', 'ACTOR');
  IF NOT "billing"."funding_step_up_ok"(p_step_up_grant_id, p_actor_user_id, p_actor_tenant_id, p_session_id,
       'bank_recon.account.decide',
       jsonb_build_object('receivingAccountId', p_receiving_account_id::text, 'decision', p_decision,
                          'reasonCode', p_reason_code, 'expectedDetailsHash', p_expected_details_hash)) THEN
    RAISE EXCEPTION 'a bank_recon.account.decide step-up consumed in this transaction is required' USING ERRCODE = 'RC003';
  END IF;
  SELECT x.* INTO a FROM public."BankReceivingAccount" x WHERE x."id" = p_receiving_account_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'receiving account not found' USING ERRCODE = 'RC008';
  END IF;
  IF a."status" <> 'PENDING' THEN
    RAISE EXCEPTION 'receiving account already decided' USING ERRCODE = 'RC009';
  END IF;
  IF a."proposedByUserId" = p_actor_user_id THEN
    RAISE EXCEPTION 'the maker cannot decide their own proposal' USING ERRCODE = 'RC020';
  END IF;
  IF a."detailsHash" <> p_expected_details_hash THEN
    RAISE EXCEPTION 'the reviewed details are stale' USING ERRCODE = 'RC012';
  END IF;
  IF p_decision = 'APPROVE' THEN
    PERFORM "billing"."bank_recon_actor_hold"(a."proposedByUserId", p_actor_tenant_id, 'billing.recon.propose', 'PROPOSER');
    IF a."ledgerAccountId" IS DISTINCT FROM "billing"."bank_recon_clearing_account"(a."currency") THEN
      RAISE EXCEPTION 'the mapped ledger account is not cash_clearing:%', a."currency" USING ERRCODE = 'RC040';
    END IF;
    v_to := 'ACTIVE';
  ELSE
    v_to := 'REJECTED';
  END IF;
  UPDATE public."BankReceivingAccount" x
     SET "status" = v_to, "decidedByUserId" = p_actor_user_id, "decisionStepUpGrantId" = p_step_up_grant_id,
         "decisionReasonCode" = p_reason_code, "decidedAt" = now()
   WHERE x."id" = a."id";
  PERFORM "billing"."bank_recon_audit"(
    CASE WHEN v_to = 'ACTIVE' THEN 'bank_recon.account.approve' ELSE 'bank_recon.account.reject' END,
    'billing.recon.approve', p_reason_code, p_actor_user_id, p_actor_tenant_id, p_step_up_grant_id, a."id",
    'PENDING', v_to,
    jsonb_build_object('receivingAccountId', a."id"::text, 'currency', a."currency"::text, 'accountHint', a."accountHint",
                       'proposedByUserId', a."proposedByUserId"::text, 'detailsHash', a."detailsHash"), NULL);
  RETURN QUERY SELECT a."id", v_to, now();
END
$fn$;

-- G3. Import one statement (R3/R4). Governed key billing.recon.import, no step-up (it
--     records evidence and decides nothing). The financial service parses the CSV; the
--     database re-validates every row, derives digests and identities, and never
--     merges a conflicting identity. A preview is this call in a rolled-back transaction.
CREATE FUNCTION "billing"."bank_recon_import"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_receiving_account_id uuid, p_content_sha256 text,
    p_file_name text, p_rows jsonb, p_bank_opening_micros bigint, p_bank_closing_micros bigint)
  RETURNS TABLE (import_id uuid, row_count integer, new_count integer, duplicate_count integer, conflict_count integer,
                 debit_count integer, exception_count integer, coverage_from date, coverage_to date)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '2s' AS $fn$
#variable_conflict use_column
DECLARE
  a public."BankReceivingAccount"%ROWTYPE;
  r record;
  v_import uuid := uuidv7();
  v_rows integer;
  v_new integer := 0;
  v_dup integer := 0;
  v_conflict integer := 0;
  v_debit integer := 0;
  v_exc integer := 0;
  v_from date;
  v_to date;
  v_scale bigint;
  v_txn text; v_acct text; v_ref text; v_book text; v_value text; v_cur text; v_dir text; v_amt text; v_desc text;
  v_book_d date; v_value_d date; v_micros bigint;
  v_digest text;
  v_key text;
  v_n integer;
  v_seen jsonb := '{}'::jsonb;
  v_existing record;
  v_id uuid;
  v_exc_id uuid;
  v_conflict_with text;
  v_plan jsonb := '[]'::jsonb;
  v_file jsonb := '{}'::jsonb;
  v_ids jsonb := '{}'::jsonb;
  v_p jsonb;
  v_row jsonb;
  v_other uuid;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_receiving_account_id IS NULL
     OR p_content_sha256 IS NULL OR p_content_sha256 !~ '^[0-9a-f]{64}$'
     OR p_file_name IS NULL OR p_file_name !~ '^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$'
     OR p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array'
     OR (p_bank_opening_micros IS NOT NULL AND abs(p_bank_opening_micros) > 1000000000000000)
     OR (p_bank_closing_micros IS NOT NULL AND abs(p_bank_closing_micros) > 1000000000000000) THEN
    RAISE EXCEPTION 'invalid statement import' USING ERRCODE = 'RC004';
  END IF;
  v_rows := jsonb_array_length(p_rows);
  IF v_rows < 1 OR v_rows > 5000 THEN
    RAISE EXCEPTION 'a statement holds 1 to 5000 rows' USING ERRCODE = 'RC030';
  END IF;
  PERFORM "billing"."bank_recon_lock"(ARRAY[p_actor_tenant_id], ARRAY[p_actor_user_id],
                                      ARRAY['account:' || p_receiving_account_id::text]);
  PERFORM "billing"."bank_recon_actor_hold"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.import', 'ACTOR');
  SELECT x.* INTO a FROM public."BankReceivingAccount" x WHERE x."id" = p_receiving_account_id;
  IF NOT FOUND OR a."status" <> 'ACTIVE' THEN
    RAISE EXCEPTION 'receiving account not found or not ACTIVE' USING ERRCODE = 'RC005';
  END IF;
  IF EXISTS (SELECT 1 FROM public."BankStatementImport" i
              WHERE i."receivingAccountId" = a."id" AND i."contentSha256" = p_content_sha256) THEN
    RAISE EXCEPTION 'this file was already imported for this receiving account' USING ERRCODE = 'RC031';
  END IF;
  v_scale := (power(10::numeric, 6 - "billing"."currency_minor_digits"(a."currency")))::bigint;

  -- Pass 1: validate every row and the coverage period before writing anything.
  FOR r IN SELECT e.value AS row, e.ordinality::integer AS n FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS e LOOP
    IF jsonb_typeof(r.row) <> 'object'
       OR EXISTS (SELECT 1 FROM jsonb_object_keys(r.row) k
                   WHERE k NOT IN ('bankTransactionId', 'accountIdentifier', 'bankReference', 'bookingDate', 'valueDate',
                                   'currency', 'direction', 'amountMicros', 'description')) THEN
      RAISE EXCEPTION 'row %: unexpected shape', r.n USING ERRCODE = 'RC030';
    END IF;
    v_txn := r.row ->> 'bankTransactionId'; v_acct := r.row ->> 'accountIdentifier'; v_ref := r.row ->> 'bankReference';
    v_book := r.row ->> 'bookingDate'; v_value := r.row ->> 'valueDate'; v_cur := r.row ->> 'currency';
    v_dir := r.row ->> 'direction'; v_amt := r.row ->> 'amountMicros'; v_desc := r.row ->> 'description';
    IF (v_txn IS NOT NULL AND v_txn !~ '^[A-Za-z0-9._:/-]{1,64}$')
       OR v_acct IS NULL OR v_acct !~ '^[A-Z0-9]{8,34}$'
       OR NOT "billing"."bank_recon_safe_text"(v_ref, 140) OR "billing"."bank_recon_normalize"(v_ref) = ''
       OR v_book IS NULL OR v_book !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       OR v_value IS NULL OR v_value !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       OR v_dir IS NULL OR v_dir NOT IN ('CREDIT', 'DEBIT')
       OR v_amt IS NULL OR v_amt !~ '^[1-9][0-9]{0,15}$'
       OR (v_desc IS NOT NULL AND NOT "billing"."bank_recon_safe_text"(v_desc, 140)) THEN
      RAISE EXCEPTION 'row %: invalid field', r.n USING ERRCODE = 'RC030';
    END IF;
    BEGIN
      v_book_d := v_book::date;
      v_value_d := v_value::date;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'row %: invalid date', r.n USING ERRCODE = 'RC030';
    END;
    IF to_char(v_book_d, 'YYYY-MM-DD') <> v_book OR to_char(v_value_d, 'YYYY-MM-DD') <> v_value
       OR v_book_d < DATE '2000-01-01' OR v_value_d < DATE '2000-01-01'
       OR v_book_d > current_date OR v_value_d > current_date THEN
      RAISE EXCEPTION 'row %: date out of range', r.n USING ERRCODE = 'RC030';
    END IF;
    v_micros := v_amt::bigint;
    IF v_micros > 1000000000000000 OR v_micros % v_scale <> 0 THEN
      RAISE EXCEPTION 'row %: amount out of range or finer than the currency', r.n USING ERRCODE = 'RC030';
    END IF;
    IF v_cur IS DISTINCT FROM a."currency"::text
       OR "billing"."bank_recon_fingerprint"(v_acct) <> a."accountFingerprint" THEN
      RAISE EXCEPTION 'row %: the row belongs to another receiving account or currency', r.n USING ERRCODE = 'RC032';
    END IF;
    v_from := least(coalesce(v_from, v_book_d), v_book_d);
    v_to := greatest(coalesce(v_to, v_book_d), v_book_d);
  END LOOP;


  -- Pass 2: identities (R4), in file order, planned before anything is written so the
  -- immutable import row carries its final counts.
  FOR r IN SELECT e.value AS row, e.ordinality::integer AS n FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS e LOOP
    v_txn := r.row ->> 'bankTransactionId'; v_ref := r.row ->> 'bankReference';
    v_book := r.row ->> 'bookingDate'; v_value := r.row ->> 'valueDate'; v_dir := r.row ->> 'direction';
    v_amt := r.row ->> 'amountMicros';
    v_digest := encode(sha256(convert_to("billing"."canonical_json"(jsonb_build_object(
      'bankTransactionId', coalesce(v_txn, ''), 'accountFingerprint', a."accountFingerprint", 'bankReference', v_ref,
      'bookingDate', v_book, 'valueDate', v_value, 'currency', a."currency"::text, 'direction', v_dir,
      'amountMicros', v_amt)), 'UTF8')), 'hex');
    v_conflict_with := NULL;
    v_n := 1;
    IF v_txn IS NOT NULL THEN
      v_key := 'bank:' || v_txn;
      IF v_file ? v_key THEN
        IF (v_file -> v_key ->> 'digest') = v_digest THEN CONTINUE; END IF;
        v_conflict_with := 'row:' || (v_file -> v_key ->> 'n');
      ELSE
        SELECT b."id", b."rowDigest" INTO v_existing FROM public."BankTransaction" b
         WHERE b."receivingAccountId" = a."id" AND b."identityKey" = v_key;
        IF v_existing."id" IS NOT NULL THEN
          IF v_existing."rowDigest" = v_digest THEN CONTINUE; END IF; -- overlapping statement
          v_conflict_with := 'id:' || v_existing."id"::text;
        END IF;
      END IF;
      IF v_conflict_with IS NOT NULL THEN
        v_key := v_key || '#conflict:' || v_digest;
        IF v_file ? v_key OR EXISTS (SELECT 1 FROM public."BankTransaction" b
                                      WHERE b."receivingAccountId" = a."id" AND b."identityKey" = v_key) THEN
          CONTINUE; -- this conflicting version is already recorded
        END IF;
      END IF;
    ELSE
      v_n := coalesce((v_seen ->> v_digest)::integer, 0) + 1;
      v_seen := v_seen || jsonb_build_object(v_digest, v_n::text);
      v_key := 'row:' || v_digest || '#' || v_n::text;
      IF EXISTS (SELECT 1 FROM public."BankTransaction" b WHERE b."receivingAccountId" = a."id" AND b."identityKey" = v_key) THEN
        CONTINUE;
      END IF;
    END IF;
    v_file := v_file || jsonb_build_object(v_key, jsonb_build_object('digest', v_digest, 'n', r.n::text));
    v_plan := v_plan || jsonb_build_array(jsonb_build_object(
      'n', r.n::text, 'key', v_key, 'digest', v_digest, 'conflictWith', v_conflict_with,
      'duplicateEvidence', (v_txn IS NULL AND v_n > 1)));
    v_new := v_new + 1;
    IF v_dir = 'DEBIT' THEN v_debit := v_debit + 1; END IF;
    IF v_conflict_with IS NOT NULL THEN v_conflict := v_conflict + 1; END IF;
  END LOOP;
  v_dup := v_rows - v_new;

  INSERT INTO public."BankStatementImport"
    ("id", "receivingAccountId", "currency", "contentSha256", "fileName", "rowCount", "newCount", "duplicateCount",
     "conflictCount", "debitCount", "coverageFrom", "coverageTo", "bankOpeningBalanceMicros", "bankClosingBalanceMicros",
     "importedByUserId")
  VALUES (v_import, a."id", a."currency", p_content_sha256, p_file_name, v_rows, v_new, v_dup, v_conflict, v_debit,
          v_from, v_to, p_bank_opening_micros, p_bank_closing_micros, p_actor_user_id);
  PERFORM "billing"."bank_recon_audit"('bank_recon.import', 'billing.recon.import', 'STATEMENT_IMPORTED',
    p_actor_user_id, p_actor_tenant_id, NULL, v_import, NULL, 'IMPORTED',
    jsonb_build_object('importId', v_import::text, 'receivingAccountId', a."id"::text, 'currency', a."currency"::text,
                       'contentSha256', p_content_sha256, 'rowCount', v_rows::text, 'newCount', v_new::text,
                       'duplicateCount', v_dup::text, 'conflictCount', v_conflict::text, 'debitCount', v_debit::text,
                       'coverageFrom', to_char(v_from, 'YYYY-MM-DD'), 'coverageTo', to_char(v_to, 'YYYY-MM-DD')), NULL);

  -- Pass 3: write the planned rows, then open the exceptions they need.
  FOR v_p IN SELECT e.value FROM jsonb_array_elements(v_plan) AS e LOOP
    v_row := p_rows -> ((v_p ->> 'n')::integer - 1);
    INSERT INTO public."BankTransaction"
      ("importId", "receivingAccountId", "currency", "rowNumber", "direction", "amountMicros", "bankTransactionRef",
       "bankReference", "bankReferenceNormalized", "bookingDate", "valueDate", "description", "rowDigest", "identityKey")
    VALUES (v_import, a."id", a."currency", (v_p ->> 'n')::integer, v_row ->> 'direction', (v_row ->> 'amountMicros')::bigint,
            v_row ->> 'bankTransactionId', v_row ->> 'bankReference', "billing"."bank_recon_normalize"(v_row ->> 'bankReference'),
            (v_row ->> 'bookingDate')::date, (v_row ->> 'valueDate')::date, v_row ->> 'description',
            v_p ->> 'digest', v_p ->> 'key')
    RETURNING "id" INTO v_id;
    v_ids := v_ids || jsonb_build_object(v_p ->> 'n', v_id::text);
    IF v_p ->> 'conflictWith' IS NOT NULL THEN
      IF starts_with(v_p ->> 'conflictWith', 'id:') THEN
        v_other := substr(v_p ->> 'conflictWith', 4)::uuid;
      ELSE
        v_other := (v_ids ->> substr(v_p ->> 'conflictWith', 5))::uuid;
      END IF;
      v_exc_id := "billing"."bank_recon_exception_insert"('IDENTITY_CONFLICT', v_id, NULL, 'IMPORT_DETECTED',
        p_actor_user_id, p_actor_tenant_id, 'billing.recon.import');
      IF v_exc_id IS NOT NULL THEN v_exc := v_exc + 1; END IF;
      v_exc_id := "billing"."bank_recon_exception_insert"('IDENTITY_CONFLICT', v_other, NULL, 'IMPORT_DETECTED',
        p_actor_user_id, p_actor_tenant_id, 'billing.recon.import');
      IF v_exc_id IS NOT NULL THEN v_exc := v_exc + 1; END IF;
    ELSIF (v_p ->> 'duplicateEvidence')::boolean THEN
      v_exc_id := "billing"."bank_recon_exception_insert"('DUPLICATE_EVIDENCE', v_id, NULL, 'IMPORT_DETECTED',
        p_actor_user_id, p_actor_tenant_id, 'billing.recon.import');
      IF v_exc_id IS NOT NULL THEN v_exc := v_exc + 1; END IF;
    END IF;
  END LOOP;
  RETURN QUERY SELECT v_import, v_rows, v_new, v_dup, v_conflict, v_debit, v_exc, v_from, v_to;
END
$fn$;

-- G4. Match invariants (R6 / R12), checked at proposal AND again at confirmation.
--     Returns the verified ledger transaction id; raises the precise refusal.
CREATE FUNCTION "billing"."bank_recon_match_check"(p_bank_transaction_id uuid, p_funding_id uuid, p_class text)
  RETURNS uuid LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  b public."BankTransaction"%ROWTYPE;
  f public."PrepaidFundingRequest"%ROWTYPE;
  a public."BankReceivingAccount"%ROWTYPE;
  v_txn uuid;
BEGIN
  SELECT * INTO b FROM public."BankTransaction" x WHERE x."id" = p_bank_transaction_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'bank transaction not found' USING ERRCODE = 'RC008'; END IF;
  SELECT * INTO f FROM public."PrepaidFundingRequest" x WHERE x."id" = p_funding_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'funding request not found' USING ERRCODE = 'RC008'; END IF;
  SELECT * INTO a FROM public."BankReceivingAccount" x WHERE x."id" = b."receivingAccountId";
  IF a."status" <> 'ACTIVE' THEN
    RAISE EXCEPTION 'receiving account is not ACTIVE' USING ERRCODE = 'RC005';
  END IF;
  IF b."direction" <> 'CREDIT' OR "billing"."bank_recon_bank_explained"(b."id") OR "billing"."bank_recon_bank_blocked"(b."id") THEN
    RAISE EXCEPTION 'bank transaction is not reconcilable (debit, explained, or under investigation)' USING ERRCODE = 'RC042';
  END IF;
  IF f."status" <> 'APPROVED' OR f."ledgerTransactionId" IS NULL THEN
    RAISE EXCEPTION 'only an APPROVED, posted funding request is reconcilable' USING ERRCODE = 'RC041';
  END IF;
  v_txn := "billing"."bank_recon_verified_posting"(f."id");
  IF v_txn IS NULL OR v_txn <> f."ledgerTransactionId" OR a."ledgerAccountId" <> "billing"."bank_recon_clearing_account"(f."currency") THEN
    RAISE EXCEPTION 'the funding ledger posting does not verify' USING ERRCODE = 'RC040';
  END IF;
  IF b."currency" <> f."currency" OR a."currency" <> f."currency"
     OR b."amountMicros" <> "billing"."bank_recon_funding_micros"(f."amountMinor", f."currency")
     OR abs(b."valueDate" - f."valueDate") > a."valueDateWindowDays" THEN
    RAISE EXCEPTION 'amount, currency or value date do not match exactly' USING ERRCODE = 'RC043';
  END IF;
  IF p_class NOT IN ('EXACT', 'REFERENCE_VARIANT', 'AMBIGUOUS', 'AMOUNT_DATE_ONLY') THEN
    RAISE EXCEPTION 'candidate class % cannot be matched', p_class USING ERRCODE = 'RC043';
  END IF;
  RETURN v_txn;
END
$fn$;

-- G5. Maker: propose a one-to-one match (purpose bank_recon.match.propose).
CREATE FUNCTION "billing"."bank_recon_match_propose"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid,
    p_bank_transaction_id uuid, p_funding_request_id uuid, p_reason_code text)
  RETURNS TABLE (match_id uuid, status text, candidate_class text, requires_review boolean, details_hash text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '2s' AS $fn$
#variable_conflict use_column
DECLARE
  b public."BankTransaction"%ROWTYPE;
  f public."PrepaidFundingRequest"%ROWTYPE;
  v_class text;
  v_txn uuid;
  v_hash text;
  v_id uuid;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_session_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_bank_transaction_id IS NULL OR p_funding_request_id IS NULL
     OR p_reason_code IS NULL OR p_reason_code NOT IN ('EXACT_MATCH', 'REFERENCE_VERIFIED') THEN
    RAISE EXCEPTION 'invalid match proposal' USING ERRCODE = 'RC004';
  END IF;
  PERFORM "billing"."bank_recon_lock"(ARRAY[p_actor_tenant_id], ARRAY[p_actor_user_id],
    ARRAY['bank:' || p_bank_transaction_id::text, 'funding:' || p_funding_request_id::text]);
  PERFORM "billing"."bank_recon_actor_hold"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.propose', 'ACTOR');
  IF NOT "billing"."funding_step_up_ok"(p_step_up_grant_id, p_actor_user_id, p_actor_tenant_id, p_session_id,
       'bank_recon.match.propose',
       jsonb_build_object('bankTransactionId', p_bank_transaction_id::text, 'fundingRequestId', p_funding_request_id::text,
                          'reasonCode', p_reason_code)) THEN
    RAISE EXCEPTION 'a bank_recon.match.propose step-up consumed in this transaction is required' USING ERRCODE = 'RC003';
  END IF;
  IF "billing"."bank_recon_bank_live"(p_bank_transaction_id) OR "billing"."bank_recon_funding_live"(p_funding_request_id) THEN
    RAISE EXCEPTION 'the receipt or the funding is already in a live match' USING ERRCODE = 'RC045';
  END IF;
  v_class := "billing"."bank_recon_classify"(p_bank_transaction_id, p_funding_request_id);
  v_txn := "billing"."bank_recon_match_check"(p_bank_transaction_id, p_funding_request_id, v_class);
  IF v_class <> 'EXACT' AND p_reason_code <> 'REFERENCE_VERIFIED' THEN
    RAISE EXCEPTION 'a % candidate needs reason REFERENCE_VERIFIED', v_class USING ERRCODE = 'RC044';
  END IF;
  SELECT * INTO b FROM public."BankTransaction" x WHERE x."id" = p_bank_transaction_id;
  SELECT * INTO f FROM public."PrepaidFundingRequest" x WHERE x."id" = p_funding_request_id;
  v_hash := "billing"."bank_recon_match_binding"(b."id", f."id", v_class);
  INSERT INTO public."ReconciliationMatch"
    ("status", "bankTransactionId", "currency", "receivingAccountId", "fundingRequestId", "ledgerTransactionId", "tenantId",
     "amountMicros", "candidateClass", "requiresReview", "detailsHash", "proposedByUserId", "proposeStepUpGrantId",
     "proposeReasonCode")
  VALUES ('PROPOSED', b."id", b."currency", b."receivingAccountId", f."id", v_txn, f."tenantId", b."amountMicros", v_class,
          v_class <> 'EXACT', v_hash, p_actor_user_id, p_step_up_grant_id, p_reason_code)
  RETURNING "id" INTO v_id;
  PERFORM "billing"."bank_recon_audit"('bank_recon.match.propose', 'billing.recon.propose', p_reason_code,
    p_actor_user_id, p_actor_tenant_id, p_step_up_grant_id, v_id, NULL, 'PROPOSED',
    jsonb_build_object('matchId', v_id::text, 'bankTransactionId', b."id"::text, 'fundingRequestId', f."id"::text,
                       'fundingTenantId', f."tenantId"::text, 'receivingAccountId', b."receivingAccountId"::text,
                       'currency', b."currency"::text, 'amountMicros', b."amountMicros"::text,
                       'candidateClass', v_class, 'detailsHash', v_hash), v_txn);
  RETURN QUERY SELECT v_id, 'PROPOSED'::text, v_class, v_class <> 'EXACT', v_hash;
END
$fn$;

-- G6. Checker: confirm or reject a proposed match (purpose bank_recon.match.decide).
--     Confirmation re-verifies every invariant, the binding and the maker's authority.
CREATE FUNCTION "billing"."bank_recon_match_decide"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid,
    p_match_id uuid, p_decision text, p_reason_code text, p_expected_details_hash text)
  RETURNS TABLE (match_id uuid, status text, ledger_transaction_id uuid, decided_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '2s' AS $fn$
#variable_conflict use_column
DECLARE
  m public."ReconciliationMatch"%ROWTYPE;
  v_ref record;
  v_class text;
  v_to text;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_session_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_match_id IS NULL OR p_decision IS NULL OR p_decision NOT IN ('CONFIRM', 'REJECT')
     OR p_reason_code IS NULL OR p_reason_code !~ '^[A-Z][A-Z0-9_]{2,63}$'
     OR p_expected_details_hash IS NULL OR p_expected_details_hash !~ '^v1:[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid match decision' USING ERRCODE = 'RC004';
  END IF;
  SELECT x."proposedByUserId", x."bankTransactionId", x."fundingRequestId" INTO v_ref
    FROM public."ReconciliationMatch" x WHERE x."id" = p_match_id;
  PERFORM "billing"."bank_recon_lock"(ARRAY[p_actor_tenant_id], ARRAY[p_actor_user_id, v_ref."proposedByUserId"],
    ARRAY['bank:' || v_ref."bankTransactionId"::text, 'funding:' || v_ref."fundingRequestId"::text]);
  PERFORM "billing"."bank_recon_actor_hold"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.approve', 'ACTOR');
  IF NOT "billing"."funding_step_up_ok"(p_step_up_grant_id, p_actor_user_id, p_actor_tenant_id, p_session_id,
       'bank_recon.match.decide',
       jsonb_build_object('matchId', p_match_id::text, 'decision', p_decision, 'reasonCode', p_reason_code,
                          'expectedDetailsHash', p_expected_details_hash)) THEN
    RAISE EXCEPTION 'a bank_recon.match.decide step-up consumed in this transaction is required' USING ERRCODE = 'RC003';
  END IF;
  SELECT x.* INTO m FROM public."ReconciliationMatch" x WHERE x."id" = p_match_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'match not found' USING ERRCODE = 'RC008'; END IF;
  IF m."status" <> 'PROPOSED' THEN RAISE EXCEPTION 'match already decided' USING ERRCODE = 'RC009'; END IF;
  IF m."proposedByUserId" = p_actor_user_id THEN
    RAISE EXCEPTION 'the maker cannot decide their own proposal' USING ERRCODE = 'RC020';
  END IF;
  IF m."detailsHash" <> p_expected_details_hash THEN
    RAISE EXCEPTION 'the reviewed details are stale' USING ERRCODE = 'RC012';
  END IF;
  IF p_decision = 'CONFIRM' THEN
    PERFORM "billing"."bank_recon_actor_hold"(m."proposedByUserId", p_actor_tenant_id, 'billing.recon.propose', 'PROPOSER');
    -- Re-verify at execution (R6 / R12): same class family, same binding, ledger intact.
    PERFORM "billing"."bank_recon_match_check"(m."bankTransactionId", m."fundingRequestId", m."candidateClass");
    v_class := "billing"."bank_recon_classify"(m."bankTransactionId", m."fundingRequestId");
    -- A changed class (e.g. EXACT became AMBIGUOUS) means the checker reviewed other evidence.
    IF v_class <> m."candidateClass"
       OR "billing"."bank_recon_verified_posting"(m."fundingRequestId") IS DISTINCT FROM m."ledgerTransactionId"
       OR "billing"."bank_recon_match_binding"(m."bankTransactionId", m."fundingRequestId", m."candidateClass") <> m."detailsHash" THEN
      RAISE EXCEPTION 'the reviewed evidence changed' USING ERRCODE = 'RC012';
    END IF;
    v_to := 'CONFIRMED';
  ELSE
    v_to := 'REJECTED';
  END IF;
  UPDATE public."ReconciliationMatch" x
     SET "status" = v_to, "decidedByUserId" = p_actor_user_id, "decisionStepUpGrantId" = p_step_up_grant_id,
         "decisionReasonCode" = p_reason_code
   WHERE x."id" = m."id";
  PERFORM "billing"."bank_recon_audit"(
    CASE WHEN v_to = 'CONFIRMED' THEN 'bank_recon.match.confirm' ELSE 'bank_recon.match.reject' END,
    'billing.recon.approve', p_reason_code, p_actor_user_id, p_actor_tenant_id, p_step_up_grant_id, m."id",
    'PROPOSED', v_to,
    jsonb_build_object('matchId', m."id"::text, 'bankTransactionId', m."bankTransactionId"::text,
                       'fundingRequestId', m."fundingRequestId"::text, 'fundingTenantId', m."tenantId"::text,
                       'receivingAccountId', m."receivingAccountId"::text, 'currency', m."currency"::text,
                       'amountMicros', m."amountMicros"::text, 'candidateClass', m."candidateClass",
                       'proposedByUserId', m."proposedByUserId"::text, 'detailsHash', m."detailsHash"),
    m."ledgerTransactionId");
  RETURN QUERY SELECT m."id", v_to, m."ledgerTransactionId", now();
END
$fn$;

-- G7. Reopen binding (R10): the confirmed match and the reason for reopening it.
CREATE FUNCTION "billing"."bank_recon_reopen_binding"(p_match_id uuid, p_reason_code text, p_match_hash text)
  RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT "billing"."bank_recon_hash"(jsonb_build_object('action', 'REOPEN', 'matchId', p_match_id::text,
                                                        'reasonCode', p_reason_code, 'matchDetailsHash', p_match_hash))
$fn$;

-- G8. Maker: propose reopening a CONFIRMED match (purpose bank_recon.reopen.propose).
CREATE FUNCTION "billing"."bank_recon_reopen_propose"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid,
    p_match_id uuid, p_reason_code text)
  RETURNS TABLE (match_id uuid, status text, details_hash text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '2s' AS $fn$
#variable_conflict use_column
DECLARE
  m public."ReconciliationMatch"%ROWTYPE;
  v_ref record;
  v_hash text;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_session_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_match_id IS NULL OR p_reason_code IS NULL OR p_reason_code !~ '^[A-Z][A-Z0-9_]{2,63}$' THEN
    RAISE EXCEPTION 'invalid reopen proposal' USING ERRCODE = 'RC004';
  END IF;
  SELECT x."bankTransactionId", x."fundingRequestId" INTO v_ref FROM public."ReconciliationMatch" x WHERE x."id" = p_match_id;
  PERFORM "billing"."bank_recon_lock"(ARRAY[p_actor_tenant_id], ARRAY[p_actor_user_id],
    ARRAY['bank:' || v_ref."bankTransactionId"::text, 'funding:' || v_ref."fundingRequestId"::text]);
  PERFORM "billing"."bank_recon_actor_hold"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.propose', 'ACTOR');
  IF NOT "billing"."funding_step_up_ok"(p_step_up_grant_id, p_actor_user_id, p_actor_tenant_id, p_session_id,
       'bank_recon.reopen.propose', jsonb_build_object('matchId', p_match_id::text, 'reasonCode', p_reason_code)) THEN
    RAISE EXCEPTION 'a bank_recon.reopen.propose step-up consumed in this transaction is required' USING ERRCODE = 'RC003';
  END IF;
  SELECT x.* INTO m FROM public."ReconciliationMatch" x WHERE x."id" = p_match_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'match not found' USING ERRCODE = 'RC008'; END IF;
  IF m."status" <> 'CONFIRMED' THEN
    RAISE EXCEPTION 'only a CONFIRMED match can be reopened' USING ERRCODE = 'RC009';
  END IF;
  UPDATE public."ReconciliationMatch" x
     SET "status" = 'REOPEN_PROPOSED', "reopenProposedByUserId" = p_actor_user_id, "reopenStepUpGrantId" = p_step_up_grant_id,
         "reopenReasonCode" = p_reason_code, "reopenProposedAt" = now(),
         "reopenDecidedByUserId" = NULL, "reopenDecisionStepUpGrantId" = NULL, "reopenDecisionReasonCode" = NULL,
         "reopenDecidedAt" = NULL
   WHERE x."id" = m."id";
  v_hash := "billing"."bank_recon_reopen_binding"(m."id", p_reason_code, m."detailsHash");
  PERFORM "billing"."bank_recon_audit"('bank_recon.reopen.propose', 'billing.recon.propose', p_reason_code,
    p_actor_user_id, p_actor_tenant_id, p_step_up_grant_id, m."id", 'CONFIRMED', 'REOPEN_PROPOSED',
    jsonb_build_object('matchId', m."id"::text, 'bankTransactionId', m."bankTransactionId"::text,
                       'fundingRequestId', m."fundingRequestId"::text, 'currency', m."currency"::text,
                       'amountMicros', m."amountMicros"::text, 'detailsHash', v_hash), m."ledgerTransactionId");
  RETURN QUERY SELECT m."id", 'REOPEN_PROPOSED'::text, v_hash;
END
$fn$;

-- G9. Checker: approve (REOPENED) or reject (back to CONFIRMED) a reopen proposal.
CREATE FUNCTION "billing"."bank_recon_reopen_decide"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid,
    p_match_id uuid, p_decision text, p_reason_code text, p_expected_details_hash text)
  RETURNS TABLE (match_id uuid, status text, decided_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '2s' AS $fn$
#variable_conflict use_column
DECLARE
  m public."ReconciliationMatch"%ROWTYPE;
  v_ref record;
  v_to text;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_session_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_match_id IS NULL OR p_decision IS NULL OR p_decision NOT IN ('APPROVE', 'REJECT')
     OR p_reason_code IS NULL OR p_reason_code !~ '^[A-Z][A-Z0-9_]{2,63}$'
     OR p_expected_details_hash IS NULL OR p_expected_details_hash !~ '^v1:[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid reopen decision' USING ERRCODE = 'RC004';
  END IF;
  SELECT x."reopenProposedByUserId", x."bankTransactionId", x."fundingRequestId" INTO v_ref
    FROM public."ReconciliationMatch" x WHERE x."id" = p_match_id;
  PERFORM "billing"."bank_recon_lock"(ARRAY[p_actor_tenant_id], ARRAY[p_actor_user_id, v_ref."reopenProposedByUserId"],
    ARRAY['bank:' || v_ref."bankTransactionId"::text, 'funding:' || v_ref."fundingRequestId"::text]);
  PERFORM "billing"."bank_recon_actor_hold"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.approve', 'ACTOR');
  IF NOT "billing"."funding_step_up_ok"(p_step_up_grant_id, p_actor_user_id, p_actor_tenant_id, p_session_id,
       'bank_recon.reopen.decide',
       jsonb_build_object('matchId', p_match_id::text, 'decision', p_decision, 'reasonCode', p_reason_code,
                          'expectedDetailsHash', p_expected_details_hash)) THEN
    RAISE EXCEPTION 'a bank_recon.reopen.decide step-up consumed in this transaction is required' USING ERRCODE = 'RC003';
  END IF;
  SELECT x.* INTO m FROM public."ReconciliationMatch" x WHERE x."id" = p_match_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'match not found' USING ERRCODE = 'RC008'; END IF;
  IF m."status" <> 'REOPEN_PROPOSED' THEN RAISE EXCEPTION 'no reopen proposal to decide' USING ERRCODE = 'RC009'; END IF;
  IF m."reopenProposedByUserId" = p_actor_user_id THEN
    RAISE EXCEPTION 'the maker cannot decide their own proposal' USING ERRCODE = 'RC020';
  END IF;
  IF "billing"."bank_recon_reopen_binding"(m."id", m."reopenReasonCode", m."detailsHash") <> p_expected_details_hash THEN
    RAISE EXCEPTION 'the reviewed details are stale' USING ERRCODE = 'RC012';
  END IF;
  IF p_decision = 'APPROVE' THEN
    PERFORM "billing"."bank_recon_actor_hold"(m."reopenProposedByUserId", p_actor_tenant_id, 'billing.recon.propose', 'PROPOSER');
    v_to := 'REOPENED';
  ELSE
    v_to := 'CONFIRMED';
  END IF;
  UPDATE public."ReconciliationMatch" x
     SET "status" = v_to, "reopenDecidedByUserId" = p_actor_user_id, "reopenDecisionStepUpGrantId" = p_step_up_grant_id,
         "reopenDecisionReasonCode" = p_reason_code, "reopenDecidedAt" = now()
   WHERE x."id" = m."id";
  PERFORM "billing"."bank_recon_audit"(
    CASE WHEN v_to = 'REOPENED' THEN 'bank_recon.reopen.approve' ELSE 'bank_recon.reopen.reject' END,
    'billing.recon.approve', p_reason_code, p_actor_user_id, p_actor_tenant_id, p_step_up_grant_id, m."id",
    'REOPEN_PROPOSED', v_to,
    jsonb_build_object('matchId', m."id"::text, 'bankTransactionId', m."bankTransactionId"::text,
                       'fundingRequestId', m."fundingRequestId"::text, 'currency', m."currency"::text,
                       'amountMicros', m."amountMicros"::text, 'reopenProposedByUserId', m."reopenProposedByUserId"::text,
                       'detailsHash', p_expected_details_hash), m."ledgerTransactionId");
  RETURN QUERY SELECT m."id", v_to, now();
END
$fn$;

-- G10. Maker: open an exception (governed key, no step-up: it records a finding).
CREATE FUNCTION "billing"."bank_recon_exception_open"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_kind text, p_bank_transaction_id uuid, p_funding_request_id uuid,
    p_reason_code text)
  RETURNS TABLE (exception_id uuid, status text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '2s' AS $fn$
#variable_conflict use_column
DECLARE
  v_id uuid;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_kind IS NULL
     OR p_kind NOT IN ('AMOUNT_MISMATCH', 'CURRENCY_MISMATCH', 'AMBIGUOUS_REFERENCE', 'DATE_DISCREPANCY',
                       'DUPLICATE_EVIDENCE', 'IDENTITY_CONFLICT', 'UNMATCHED_RECEIPT', 'UNMATCHED_FUNDING', 'OTHER')
     OR (p_bank_transaction_id IS NULL AND p_funding_request_id IS NULL)
     OR (p_kind IN ('DUPLICATE_EVIDENCE', 'IDENTITY_CONFLICT', 'UNMATCHED_RECEIPT') AND p_bank_transaction_id IS NULL)
     OR (p_kind = 'UNMATCHED_FUNDING' AND (p_funding_request_id IS NULL OR p_bank_transaction_id IS NOT NULL))
     OR p_reason_code IS NULL OR p_reason_code !~ '^[A-Z][A-Z0-9_]{2,63}$' THEN
    RAISE EXCEPTION 'invalid exception' USING ERRCODE = 'RC004';
  END IF;
  PERFORM "billing"."bank_recon_lock"(ARRAY[p_actor_tenant_id], ARRAY[p_actor_user_id],
    ARRAY['bank:' || p_bank_transaction_id::text, 'funding:' || p_funding_request_id::text]);
  PERFORM "billing"."bank_recon_actor_hold"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.propose', 'ACTOR');
  v_id := "billing"."bank_recon_exception_insert"(p_kind, p_bank_transaction_id, p_funding_request_id, p_reason_code,
    p_actor_user_id, p_actor_tenant_id, 'billing.recon.propose');
  IF v_id IS NULL THEN
    RAISE EXCEPTION 'an unresolved % exception already exists for this item', p_kind USING ERRCODE = 'RC046';
  END IF;
  RETURN QUERY SELECT v_id, 'OPEN'::text;
END
$fn$;

-- G11. Maker: propose a resolution (purpose bank_recon.exception.propose).
CREATE FUNCTION "billing"."bank_recon_exception_propose"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid,
    p_exception_id uuid, p_resolution_code text)
  RETURNS TABLE (exception_id uuid, status text, details_hash text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '2s' AS $fn$
#variable_conflict use_column
DECLARE
  e public."ReconciliationException"%ROWTYPE;
  v_ref record;
  v_hash text;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_session_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_exception_id IS NULL OR p_resolution_code IS NULL
     OR p_resolution_code NOT IN ('NOT_CUSTOMER_FUNDING', 'DUPLICATE_EVIDENCE_CONFIRMED', 'BANK_ERROR_CONFIRMED',
                                  'REFERRED_FOR_CORRECTION', 'NO_ACTION_REQUIRED') THEN
    RAISE EXCEPTION 'invalid resolution proposal' USING ERRCODE = 'RC004';
  END IF;
  SELECT x."bankTransactionId", x."fundingRequestId" INTO v_ref FROM public."ReconciliationException" x WHERE x."id" = p_exception_id;
  PERFORM "billing"."bank_recon_lock"(ARRAY[p_actor_tenant_id], ARRAY[p_actor_user_id],
    ARRAY['bank:' || v_ref."bankTransactionId"::text, 'funding:' || v_ref."fundingRequestId"::text]);
  PERFORM "billing"."bank_recon_actor_hold"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.propose', 'ACTOR');
  IF NOT "billing"."funding_step_up_ok"(p_step_up_grant_id, p_actor_user_id, p_actor_tenant_id, p_session_id,
       'bank_recon.exception.propose',
       jsonb_build_object('exceptionId', p_exception_id::text, 'resolutionCode', p_resolution_code)) THEN
    RAISE EXCEPTION 'a bank_recon.exception.propose step-up consumed in this transaction is required' USING ERRCODE = 'RC003';
  END IF;
  SELECT x.* INTO e FROM public."ReconciliationException" x WHERE x."id" = p_exception_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'exception not found' USING ERRCODE = 'RC008'; END IF;
  IF e."status" <> 'OPEN' THEN RAISE EXCEPTION 'exception is not OPEN' USING ERRCODE = 'RC009'; END IF;
  IF p_resolution_code IN ('NOT_CUSTOMER_FUNDING', 'DUPLICATE_EVIDENCE_CONFIRMED', 'BANK_ERROR_CONFIRMED')
     AND (e."bankTransactionId" IS NULL OR "billing"."bank_recon_bank_live"(e."bankTransactionId")) THEN
    RAISE EXCEPTION 'an explaining resolution needs an unmatched bank transaction' USING ERRCODE = 'RC042';
  END IF;
  v_hash := "billing"."bank_recon_hash"(jsonb_build_object(
    'action', 'RESOLVE', 'exceptionId', e."id"::text, 'kind', e."kind", 'currency', e."currency"::text,
    'bankTransactionId', coalesce(e."bankTransactionId"::text, ''), 'fundingRequestId', coalesce(e."fundingRequestId"::text, ''),
    'resolutionCode', p_resolution_code));
  UPDATE public."ReconciliationException" x
     SET "status" = 'RESOLUTION_PROPOSED', "resolutionCode" = p_resolution_code, "detailsHash" = v_hash,
         "resolutionProposedByUserId" = p_actor_user_id, "proposeStepUpGrantId" = p_step_up_grant_id,
         "resolutionProposedAt" = now()
   WHERE x."id" = e."id";
  PERFORM "billing"."bank_recon_audit"('bank_recon.exception.propose', 'billing.recon.propose', p_resolution_code,
    p_actor_user_id, p_actor_tenant_id, p_step_up_grant_id, e."id", 'OPEN', 'RESOLUTION_PROPOSED',
    jsonb_build_object('exceptionId', e."id"::text, 'kind', e."kind", 'currency', e."currency"::text,
                       'bankTransactionId', coalesce(e."bankTransactionId"::text, ''),
                       'fundingRequestId', coalesce(e."fundingRequestId"::text, ''), 'resolutionCode', p_resolution_code,
                       'detailsHash', v_hash), NULL);
  RETURN QUERY SELECT e."id", 'RESOLUTION_PROPOSED'::text, v_hash;
END
$fn$;

-- G12. Checker: approve (RESOLVED) or reject (back to OPEN) a resolution proposal.
CREATE FUNCTION "billing"."bank_recon_exception_decide"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid,
    p_exception_id uuid, p_decision text, p_reason_code text, p_expected_details_hash text)
  RETURNS TABLE (exception_id uuid, status text, decided_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '2s' AS $fn$
#variable_conflict use_column
DECLARE
  e public."ReconciliationException"%ROWTYPE;
  v_ref record;
  v_to text;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_session_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_exception_id IS NULL OR p_decision IS NULL OR p_decision NOT IN ('APPROVE', 'REJECT')
     OR p_reason_code IS NULL OR p_reason_code !~ '^[A-Z][A-Z0-9_]{2,63}$'
     OR p_expected_details_hash IS NULL OR p_expected_details_hash !~ '^v1:[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid resolution decision' USING ERRCODE = 'RC004';
  END IF;
  SELECT x."resolutionProposedByUserId", x."bankTransactionId", x."fundingRequestId" INTO v_ref
    FROM public."ReconciliationException" x WHERE x."id" = p_exception_id;
  PERFORM "billing"."bank_recon_lock"(ARRAY[p_actor_tenant_id], ARRAY[p_actor_user_id, v_ref."resolutionProposedByUserId"],
    ARRAY['bank:' || v_ref."bankTransactionId"::text, 'funding:' || v_ref."fundingRequestId"::text]);
  PERFORM "billing"."bank_recon_actor_hold"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.approve', 'ACTOR');
  IF NOT "billing"."funding_step_up_ok"(p_step_up_grant_id, p_actor_user_id, p_actor_tenant_id, p_session_id,
       'bank_recon.exception.decide',
       jsonb_build_object('exceptionId', p_exception_id::text, 'decision', p_decision, 'reasonCode', p_reason_code,
                          'expectedDetailsHash', p_expected_details_hash)) THEN
    RAISE EXCEPTION 'a bank_recon.exception.decide step-up consumed in this transaction is required' USING ERRCODE = 'RC003';
  END IF;
  SELECT x.* INTO e FROM public."ReconciliationException" x WHERE x."id" = p_exception_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'exception not found' USING ERRCODE = 'RC008'; END IF;
  IF e."status" <> 'RESOLUTION_PROPOSED' THEN
    RAISE EXCEPTION 'no resolution proposal to decide' USING ERRCODE = 'RC009';
  END IF;
  IF e."resolutionProposedByUserId" = p_actor_user_id THEN
    RAISE EXCEPTION 'the maker cannot decide their own proposal' USING ERRCODE = 'RC020';
  END IF;
  IF e."detailsHash" <> p_expected_details_hash THEN
    RAISE EXCEPTION 'the reviewed details are stale' USING ERRCODE = 'RC012';
  END IF;
  IF p_decision = 'APPROVE' THEN
    PERFORM "billing"."bank_recon_actor_hold"(e."resolutionProposedByUserId", p_actor_tenant_id, 'billing.recon.propose', 'PROPOSER');
    IF e."resolutionCode" IN ('NOT_CUSTOMER_FUNDING', 'DUPLICATE_EVIDENCE_CONFIRMED', 'BANK_ERROR_CONFIRMED')
       AND "billing"."bank_recon_bank_live"(e."bankTransactionId") THEN
      RAISE EXCEPTION 'the bank transaction is now in a live match' USING ERRCODE = 'RC042';
    END IF;
    UPDATE public."ReconciliationException" x
       SET "status" = 'RESOLVED', "resolvedByUserId" = p_actor_user_id, "decisionStepUpGrantId" = p_step_up_grant_id,
           "resolvedAt" = now()
     WHERE x."id" = e."id";
    v_to := 'RESOLVED';
  ELSE
    UPDATE public."ReconciliationException" x
       SET "status" = 'OPEN', "resolutionCode" = NULL, "detailsHash" = NULL, "resolutionProposedByUserId" = NULL,
           "proposeStepUpGrantId" = NULL, "resolutionProposedAt" = NULL
     WHERE x."id" = e."id";
    v_to := 'OPEN';
  END IF;
  PERFORM "billing"."bank_recon_audit"(
    CASE WHEN v_to = 'RESOLVED' THEN 'bank_recon.exception.resolve' ELSE 'bank_recon.exception.reject' END,
    'billing.recon.approve', p_reason_code, p_actor_user_id, p_actor_tenant_id, p_step_up_grant_id, e."id",
    'RESOLUTION_PROPOSED', v_to,
    jsonb_build_object('exceptionId', e."id"::text, 'kind', e."kind", 'currency', e."currency"::text,
                       'bankTransactionId', coalesce(e."bankTransactionId"::text, ''),
                       'fundingRequestId', coalesce(e."fundingRequestId"::text, ''),
                       'resolutionCode', e."resolutionCode", 'proposedByUserId', e."resolutionProposedByUserId"::text,
                       'proposeStepUpGrantId', e."proposeStepUpGrantId"::text, 'detailsHash', e."detailsHash"), NULL);
  RETURN QUERY SELECT e."id", v_to, now();
END
$fn$;

-- G13. RC090: a reconciliation row cannot commit without its same-transaction ALLOWED audit.
CREATE FUNCTION "billing"."bank_recon_audit_required"() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_entity uuid;
  v_status text;
BEGIN
  IF TG_TABLE_NAME = 'BankTransaction' THEN
    v_entity := NEW."importId"; v_status := 'IMPORTED';
  ELSIF TG_TABLE_NAME = 'BankStatementImport' THEN
    v_entity := NEW."id"; v_status := 'IMPORTED';
  ELSIF TG_TABLE_NAME = 'BankReceivingAccount' THEN
    SELECT x."status" INTO v_status FROM public."BankReceivingAccount" x WHERE x."id" = NEW."id"; v_entity := NEW."id";
  ELSIF TG_TABLE_NAME = 'ReconciliationMatch' THEN
    SELECT x."status" INTO v_status FROM public."ReconciliationMatch" x WHERE x."id" = NEW."id"; v_entity := NEW."id";
  ELSE
    SELECT x."status" INTO v_status FROM public."ReconciliationException" x WHERE x."id" = NEW."id"; v_entity := NEW."id";
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public."FinancialAuditEvent" e
     WHERE starts_with(e."operation", 'bank_recon.')
       AND (e."details" ->> 'entityId') = v_entity::text
       AND e."createdAt" = transaction_timestamp()
       AND (e."details" ->> 'toStatus') = v_status
       AND e."decision" = 'ALLOWED'::public."FinancialAuditDecision") THEN
    RAISE EXCEPTION 'a reconciliation change requires its ALLOWED financial audit event' USING ERRCODE = 'RC090';
  END IF;
  RETURN NULL;
END
$fn$;

-- ============================ H. read definers (EXECUTE telvyn_app) ===========
-- Every read: billing.financial_read_authorize(..., 'billing.recon.read', 'PLATFORM', limit)
-- (RD001 not authorized, RD003 invalid). Platform members only (R9); no tenant scope.

-- H1. Receiving accounts with their statement coverage (R13).
CREATE FUNCTION "billing"."bank_recon_accounts_read"(p_actor_user_id uuid, p_actor_tenant_id uuid)
  RETURNS TABLE (id uuid, status text, currency public."Currency", label text, account_hint text,
                 ledger_account_id uuid, ledger_account_code text, value_date_window_days integer, details_hash text,
                 proposed_by_user_id uuid, decided_by_user_id uuid, decision_reason_code text, decided_at timestamptz,
                 created_at timestamptz, import_count bigint, coverage_from date, coverage_to date,
                 latest_import_at timestamptz, latest_bank_closing_micros bigint)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.read', 'PLATFORM', NULL);
  RETURN QUERY
    SELECT a."id", a."status", a."currency", a."label", a."accountHint", a."ledgerAccountId", l."code",
           a."valueDateWindowDays", a."detailsHash", a."proposedByUserId", a."decidedByUserId", a."decisionReasonCode",
           a."decidedAt", a."createdAt", s.cnt, s.cov_from, s.cov_to, s.latest_at, s.latest_close
      FROM public."BankReceivingAccount" a
      JOIN public."LedgerAccount" l ON l."id" = a."ledgerAccountId"
      LEFT JOIN LATERAL (
        SELECT count(*) AS cnt, min(i."coverageFrom") AS cov_from, max(i."coverageTo") AS cov_to,
               max(i."createdAt") AS latest_at,
               (SELECT i2."bankClosingBalanceMicros" FROM public."BankStatementImport" i2
                 WHERE i2."receivingAccountId" = a."id" AND i2."bankClosingBalanceMicros" IS NOT NULL
                 ORDER BY i2."coverageTo" DESC, i2."id" DESC LIMIT 1) AS latest_close
          FROM public."BankStatementImport" i WHERE i."receivingAccountId" = a."id") s ON true
     ORDER BY a."currency", a."createdAt", a."id"
     LIMIT 200;
END
$fn$;

-- H2. Imports, newest first (keyset on id; UUIDv7 is time-ordered).
CREATE FUNCTION "billing"."bank_recon_imports_read"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_receiving_account_id uuid, p_import_id uuid, p_cursor uuid, p_limit integer)
  RETURNS TABLE (id uuid, receiving_account_id uuid, account_hint text, currency public."Currency", file_name text,
                 content_sha256 text, row_count integer, new_count integer, duplicate_count integer, conflict_count integer,
                 debit_count integer, coverage_from date, coverage_to date, bank_opening_balance_micros bigint,
                 bank_closing_balance_micros bigint, imported_by_user_id uuid, created_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.read', 'PLATFORM', p_limit);
  IF p_limit IS NULL THEN RAISE EXCEPTION 'financial read: limit is required' USING ERRCODE = 'RD003'; END IF;
  RETURN QUERY
    SELECT i."id", i."receivingAccountId", a."accountHint", i."currency", i."fileName", i."contentSha256", i."rowCount",
           i."newCount", i."duplicateCount", i."conflictCount", i."debitCount", i."coverageFrom", i."coverageTo",
           i."bankOpeningBalanceMicros", i."bankClosingBalanceMicros", i."importedByUserId", i."createdAt"
      FROM public."BankStatementImport" i
      JOIN public."BankReceivingAccount" a ON a."id" = i."receivingAccountId"
     WHERE (p_receiving_account_id IS NULL OR i."receivingAccountId" = p_receiving_account_id)
       AND (p_import_id IS NULL OR i."id" = p_import_id)
       AND (p_cursor IS NULL OR i."id" < p_cursor)
     ORDER BY i."id" DESC
     LIMIT p_limit;
END
$fn$;

-- H3. Bank transactions with their derived state.
CREATE FUNCTION "billing"."bank_recon_transactions_read"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_receiving_account_id uuid, p_currency public."Currency",
    p_import_id uuid, p_state text, p_bank_transaction_id uuid, p_cursor uuid, p_limit integer)
  RETURNS TABLE (id uuid, import_id uuid, receiving_account_id uuid, account_hint text, currency public."Currency",
                 row_number integer, direction text, amount_micros bigint, bank_transaction_ref text, bank_reference text,
                 bank_reference_normalized text, booking_date date, value_date date, description text, identity_key text,
                 state text, live_match_id uuid, live_match_status text, unresolved_exception_count bigint,
                 created_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.read', 'PLATFORM', p_limit);
  IF p_limit IS NULL THEN RAISE EXCEPTION 'financial read: limit is required' USING ERRCODE = 'RD003'; END IF;
  IF p_state IS NOT NULL AND p_state NOT IN ('UNMATCHED', 'MATCH_PROPOSED', 'RECONCILED', 'EXPLAINED', 'REFERRED',
                                             'EXCEPTION', 'EXCLUDED_DEBIT') THEN
    RAISE EXCEPTION 'financial read: invalid state filter' USING ERRCODE = 'RD002';
  END IF;
  RETURN QUERY
    SELECT b."id", b."importId", b."receivingAccountId", a."accountHint", b."currency", b."rowNumber", b."direction",
           b."amountMicros", b."bankTransactionRef", b."bankReference", b."bankReferenceNormalized", b."bookingDate",
           b."valueDate", b."description", b."identityKey", st.state, lm."id", lm."status",
           (SELECT count(*) FROM public."ReconciliationException" e
             WHERE e."bankTransactionId" = b."id" AND e."status" <> 'RESOLVED'),
           b."createdAt"
      FROM public."BankTransaction" b
      JOIN public."BankReceivingAccount" a ON a."id" = b."receivingAccountId"
      CROSS JOIN LATERAL (SELECT "billing"."bank_recon_bank_state"(b."id") AS state) st
      LEFT JOIN LATERAL (SELECT m."id", m."status" FROM public."ReconciliationMatch" m
                          WHERE m."bankTransactionId" = b."id" AND m."status" IN ('PROPOSED', 'CONFIRMED', 'REOPEN_PROPOSED')
                          LIMIT 1) lm ON true
     WHERE (p_receiving_account_id IS NULL OR b."receivingAccountId" = p_receiving_account_id)
       AND (p_currency IS NULL OR b."currency" = p_currency)
       AND (p_import_id IS NULL OR b."importId" = p_import_id)
       AND (p_bank_transaction_id IS NULL OR b."id" = p_bank_transaction_id)
       AND (p_state IS NULL OR st.state = p_state)
       AND (p_cursor IS NULL OR b."id" < p_cursor)
     ORDER BY b."id" DESC
     LIMIT p_limit;
END
$fn$;

-- H4. Posted fundings and their reconciliation state (R12 verification shown, not assumed).
CREATE FUNCTION "billing"."bank_recon_fundings_read"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_currency public."Currency", p_state text, p_funding_request_id uuid,
    p_cursor uuid, p_limit integer)
  RETURNS TABLE (id uuid, tenant_id uuid, billing_account_id uuid, account_number text, currency public."Currency",
                 amount_minor bigint, amount_micros bigint, bank_reference text, value_date date, decided_at timestamptz,
                 ledger_transaction_id uuid, posting_verified boolean, reconciliation_state text, live_match_id uuid,
                 live_match_status text, unresolved_exception_count bigint)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.read', 'PLATFORM', p_limit);
  IF p_limit IS NULL THEN RAISE EXCEPTION 'financial read: limit is required' USING ERRCODE = 'RD003'; END IF;
  IF p_state IS NOT NULL AND p_state NOT IN ('UNRECONCILED', 'MATCH_PROPOSED', 'RECONCILED') THEN
    RAISE EXCEPTION 'financial read: invalid state filter' USING ERRCODE = 'RD002';
  END IF;
  RETURN QUERY
    SELECT f."id", f."tenantId", f."billingAccountId", ba."accountNumber", f."currency", f."amountMinor",
           "billing"."bank_recon_funding_micros"(f."amountMinor", f."currency"), f."bankReference", f."valueDate",
           f."decidedAt", f."ledgerTransactionId",
           "billing"."bank_recon_verified_posting"(f."id") IS NOT DISTINCT FROM f."ledgerTransactionId",
           CASE WHEN lm."status" IN ('CONFIRMED', 'REOPEN_PROPOSED') THEN 'RECONCILED'
                WHEN lm."status" = 'PROPOSED' THEN 'MATCH_PROPOSED' ELSE 'UNRECONCILED' END,
           lm."id", lm."status",
           (SELECT count(*) FROM public."ReconciliationException" e
             WHERE e."fundingRequestId" = f."id" AND e."status" <> 'RESOLVED')
      FROM public."PrepaidFundingRequest" f
      JOIN public."BillingAccount" ba ON ba."id" = f."billingAccountId"
      LEFT JOIN LATERAL (SELECT m."id", m."status" FROM public."ReconciliationMatch" m
                          WHERE m."fundingRequestId" = f."id" AND m."status" IN ('PROPOSED', 'CONFIRMED', 'REOPEN_PROPOSED')
                          LIMIT 1) lm ON true
     WHERE f."status" = 'APPROVED'
       AND (p_currency IS NULL OR f."currency" = p_currency)
       AND (p_funding_request_id IS NULL OR f."id" = p_funding_request_id)
       AND (p_state IS NULL
            OR (p_state = 'RECONCILED' AND lm."status" IN ('CONFIRMED', 'REOPEN_PROPOSED'))
            OR (p_state = 'MATCH_PROPOSED' AND lm."status" = 'PROPOSED')
            OR (p_state = 'UNRECONCILED' AND lm."id" IS NULL))
       AND (p_cursor IS NULL OR f."id" < p_cursor)
     ORDER BY f."id" DESC
     LIMIT p_limit;
END
$fn$;

-- H5. Candidate fundings for one bank credit (R6), at most 20, best first.
CREATE FUNCTION "billing"."bank_recon_candidates_read"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_bank_transaction_id uuid)
  RETURNS TABLE (funding_request_id uuid, tenant_id uuid, billing_account_id uuid, currency public."Currency",
                 amount_micros bigint, bank_reference text, value_date date, value_date_difference_days integer,
                 ledger_transaction_id uuid, posting_verified boolean, candidate_class text, matchable boolean,
                 requires_review boolean)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  b public."BankTransaction"%ROWTYPE;
  v_window integer;
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.read', 'PLATFORM', NULL);
  IF p_bank_transaction_id IS NULL THEN
    RAISE EXCEPTION 'financial read: bank transaction id is required' USING ERRCODE = 'RD003';
  END IF;
  SELECT x.* INTO b FROM public."BankTransaction" x WHERE x."id" = p_bank_transaction_id;
  IF NOT FOUND OR b."direction" <> 'CREDIT' THEN
    RETURN;
  END IF;
  SELECT a."valueDateWindowDays" INTO v_window FROM public."BankReceivingAccount" a WHERE a."id" = b."receivingAccountId";
  RETURN QUERY
    SELECT c.fid, c.tid, c.baid, c.cur, c.micros, c.ref, c.vd, c.diff, c.txn,
           "billing"."bank_recon_verified_posting"(c.fid) IS NOT DISTINCT FROM c.txn,
           c.cls, c.cls IN ('EXACT', 'REFERENCE_VARIANT', 'AMBIGUOUS', 'AMOUNT_DATE_ONLY'), c.cls <> 'EXACT'
      FROM (
        SELECT f."id" AS fid, f."tenantId" AS tid, f."billingAccountId" AS baid, f."currency" AS cur,
               "billing"."bank_recon_funding_micros"(f."amountMinor", f."currency") AS micros, f."bankReference" AS ref,
               f."valueDate" AS vd, (f."valueDate" - b."valueDate")::integer AS diff, f."ledgerTransactionId" AS txn,
               "billing"."bank_recon_classify"(b."id", f."id") AS cls
          FROM (
            SELECT f0.* FROM public."PrepaidFundingRequest" f0
             WHERE f0."status" = 'APPROVED'
               AND (regexp_replace(f0."bankReference", '[./-]', '', 'g') = b."bankReferenceNormalized"
                    OR (f0."currency" = b."currency"
                        AND "billing"."bank_recon_funding_micros"(f0."amountMinor", f0."currency") = b."amountMicros"
                        AND f0."valueDate" BETWEEN b."valueDate" - v_window AND b."valueDate" + v_window))
               AND NOT "billing"."bank_recon_funding_live"(f0."id")
             ORDER BY f0."id" DESC
             LIMIT 200) f) c
     WHERE c.cls <> 'NONE'
     ORDER BY CASE c.cls WHEN 'EXACT' THEN 1 WHEN 'REFERENCE_VARIANT' THEN 2 WHEN 'AMBIGUOUS' THEN 3
                         WHEN 'AMOUNT_DATE_ONLY' THEN 4 WHEN 'AMOUNT_MISMATCH' THEN 5 WHEN 'DATE_DISCREPANCY' THEN 6
                         ELSE 7 END, abs(c.diff), c.fid
     LIMIT 20;
END
$fn$;

-- H6. Matches with both sides of the evidence.
CREATE FUNCTION "billing"."bank_recon_matches_read"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_status text, p_match_id uuid, p_cursor uuid, p_limit integer)
  RETURNS TABLE (id uuid, status text, bank_transaction_id uuid, funding_request_id uuid, ledger_transaction_id uuid,
                 tenant_id uuid, receiving_account_id uuid, account_hint text, currency public."Currency", amount_micros bigint,
                 candidate_class text, requires_review boolean, details_hash text, bank_reference text,
                 funding_bank_reference text, bank_value_date date, funding_value_date date,
                 proposed_by_user_id uuid, propose_reason_code text, created_at timestamptz,
                 decided_by_user_id uuid, decision_reason_code text, decided_at timestamptz,
                 reopen_proposed_by_user_id uuid, reopen_reason_code text, reopen_proposed_at timestamptz,
                 reopen_decided_by_user_id uuid, reopen_decision_reason_code text, reopen_decided_at timestamptz,
                 reopen_details_hash text)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.read', 'PLATFORM', p_limit);
  IF p_limit IS NULL THEN RAISE EXCEPTION 'financial read: limit is required' USING ERRCODE = 'RD003'; END IF;
  IF p_status IS NOT NULL AND p_status NOT IN ('PROPOSED', 'CONFIRMED', 'REJECTED', 'REOPEN_PROPOSED', 'REOPENED') THEN
    RAISE EXCEPTION 'financial read: invalid status filter' USING ERRCODE = 'RD002';
  END IF;
  RETURN QUERY
    SELECT m."id", m."status", m."bankTransactionId", m."fundingRequestId", m."ledgerTransactionId", m."tenantId",
           m."receivingAccountId", a."accountHint", m."currency", m."amountMicros", m."candidateClass", m."requiresReview",
           m."detailsHash", b."bankReference", f."bankReference", b."valueDate", f."valueDate",
           m."proposedByUserId", m."proposeReasonCode", m."createdAt",
           m."decidedByUserId", m."decisionReasonCode", m."decidedAt",
           m."reopenProposedByUserId", m."reopenReasonCode", m."reopenProposedAt",
           m."reopenDecidedByUserId", m."reopenDecisionReasonCode", m."reopenDecidedAt",
           CASE WHEN m."reopenReasonCode" IS NULL THEN NULL
                ELSE "billing"."bank_recon_reopen_binding"(m."id", m."reopenReasonCode", m."detailsHash") END
      FROM public."ReconciliationMatch" m
      JOIN public."BankTransaction" b ON b."id" = m."bankTransactionId"
      JOIN public."PrepaidFundingRequest" f ON f."id" = m."fundingRequestId"
      JOIN public."BankReceivingAccount" a ON a."id" = m."receivingAccountId"
     WHERE (p_status IS NULL OR m."status" = p_status)
       AND (p_match_id IS NULL OR m."id" = p_match_id)
       AND (p_cursor IS NULL OR m."id" < p_cursor)
     ORDER BY m."id" DESC
     LIMIT p_limit;
END
$fn$;

-- H7. Exceptions with their subjects and age.
CREATE FUNCTION "billing"."bank_recon_exceptions_read"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_status text, p_kind text, p_exception_id uuid, p_cursor uuid,
    p_limit integer)
  RETURNS TABLE (id uuid, kind text, status text, currency public."Currency", bank_transaction_id uuid,
                 receiving_account_id uuid, account_hint text, bank_amount_micros bigint, bank_direction text,
                 bank_reference text, bank_value_date date, funding_request_id uuid, funding_amount_micros bigint,
                 funding_bank_reference text, funding_value_date date, open_reason_code text, opened_by_user_id uuid,
                 created_at timestamptz, age_days integer, resolution_code text, details_hash text,
                 resolution_proposed_by_user_id uuid, resolution_proposed_at timestamptz, resolved_by_user_id uuid,
                 resolved_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.read', 'PLATFORM', p_limit);
  IF p_limit IS NULL THEN RAISE EXCEPTION 'financial read: limit is required' USING ERRCODE = 'RD003'; END IF;
  IF (p_status IS NOT NULL AND p_status NOT IN ('OPEN', 'RESOLUTION_PROPOSED', 'RESOLVED', 'UNRESOLVED'))
     OR (p_kind IS NOT NULL AND p_kind !~ '^[A-Z_]{3,32}$') THEN
    RAISE EXCEPTION 'financial read: invalid filter' USING ERRCODE = 'RD002';
  END IF;
  RETURN QUERY
    SELECT e."id", e."kind", e."status", e."currency", e."bankTransactionId", e."receivingAccountId", a."accountHint",
           b."amountMicros", b."direction", b."bankReference", b."valueDate", e."fundingRequestId",
           CASE WHEN f."id" IS NULL THEN NULL ELSE "billing"."bank_recon_funding_micros"(f."amountMinor", f."currency") END,
           f."bankReference", f."valueDate", e."openReasonCode", e."openedByUserId", e."createdAt",
           (current_date - (e."createdAt" AT TIME ZONE 'UTC')::date)::integer,
           e."resolutionCode", e."detailsHash", e."resolutionProposedByUserId", e."resolutionProposedAt",
           e."resolvedByUserId", e."resolvedAt"
      FROM public."ReconciliationException" e
      LEFT JOIN public."BankTransaction" b ON b."id" = e."bankTransactionId"
      LEFT JOIN public."BankReceivingAccount" a ON a."id" = e."receivingAccountId"
      LEFT JOIN public."PrepaidFundingRequest" f ON f."id" = e."fundingRequestId"
     WHERE (p_status IS NULL OR e."status" = p_status OR (p_status = 'UNRESOLVED' AND e."status" <> 'RESOLVED'))
       AND (p_kind IS NULL OR e."kind" = p_kind)
       AND (p_exception_id IS NULL OR e."id" = p_exception_id)
       AND (p_cursor IS NULL OR e."id" < p_cursor)
     ORDER BY e."id" DESC
     LIMIT p_limit;
END
$fn$;

-- H8. Per-currency summary (R13). Never aggregated across currencies; the bank-reported
--     balance is shown beside, never compared with, the cash_clearing ledger balance.
CREATE FUNCTION "billing"."bank_recon_summary_read"(p_actor_user_id uuid, p_actor_tenant_id uuid)
  RETURNS TABLE (currency public."Currency", receiving_account_count bigint,
                 imported_credit_count bigint, imported_credit_micros numeric,
                 reconciled_count bigint, reconciled_micros numeric,
                 match_proposed_count bigint, match_proposed_micros numeric,
                 explained_count bigint, explained_micros numeric,
                 referred_count bigint, referred_micros numeric,
                 exception_receipt_count bigint, exception_receipt_micros numeric,
                 unmatched_receipt_count bigint, unmatched_receipt_micros numeric,
                 unmatched_receipt_aged_0_7 bigint, unmatched_receipt_aged_8_30 bigint, unmatched_receipt_aged_over_30 bigint,
                 oldest_unmatched_receipt_days integer,
                 excluded_debit_count bigint, excluded_debit_micros numeric,
                 posted_funding_count bigint, posted_funding_micros numeric,
                 reconciled_funding_count bigint, reconciled_funding_micros numeric,
                 unreconciled_funding_count bigint, unreconciled_funding_micros numeric,
                 oldest_unreconciled_funding_days integer,
                 unresolved_exception_count bigint, oldest_unresolved_exception_days integer,
                 cash_clearing_balance_micros numeric,
                 coverage_from date, coverage_to date)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.read', 'PLATFORM', NULL);
  RETURN QUERY
    WITH cur AS (
      SELECT DISTINCT x.c FROM (
        SELECT a."currency" AS c FROM public."BankReceivingAccount" a WHERE a."status" = 'ACTIVE'
        UNION ALL
        SELECT f."currency" FROM public."PrepaidFundingRequest" f WHERE f."status" = 'APPROVED') x),
    bt AS (
      SELECT b."currency" AS c, b."amountMicros" AS amt, b."valueDate" AS vd, "billing"."bank_recon_bank_state"(b."id") AS st
        FROM public."BankTransaction" b),
    fu AS (
      SELECT f."currency" AS c, "billing"."bank_recon_funding_micros"(f."amountMinor", f."currency") AS amt,
             f."valueDate" AS vd,
             EXISTS (SELECT 1 FROM public."ReconciliationMatch" m WHERE m."fundingRequestId" = f."id"
                        AND m."status" IN ('CONFIRMED', 'REOPEN_PROPOSED')) AS rec
        FROM public."PrepaidFundingRequest" f WHERE f."status" = 'APPROVED')
    SELECT cur.c,
           (SELECT count(*) FROM public."BankReceivingAccount" a WHERE a."currency" = cur.c AND a."status" = 'ACTIVE'),
           (SELECT count(*) FROM bt WHERE bt.c = cur.c AND bt.st <> 'EXCLUDED_DEBIT'),
           (SELECT coalesce(sum(bt.amt), 0) FROM bt WHERE bt.c = cur.c AND bt.st <> 'EXCLUDED_DEBIT'),
           (SELECT count(*) FROM bt WHERE bt.c = cur.c AND bt.st = 'RECONCILED'),
           (SELECT coalesce(sum(bt.amt), 0) FROM bt WHERE bt.c = cur.c AND bt.st = 'RECONCILED'),
           (SELECT count(*) FROM bt WHERE bt.c = cur.c AND bt.st = 'MATCH_PROPOSED'),
           (SELECT coalesce(sum(bt.amt), 0) FROM bt WHERE bt.c = cur.c AND bt.st = 'MATCH_PROPOSED'),
           (SELECT count(*) FROM bt WHERE bt.c = cur.c AND bt.st = 'EXPLAINED'),
           (SELECT coalesce(sum(bt.amt), 0) FROM bt WHERE bt.c = cur.c AND bt.st = 'EXPLAINED'),
           (SELECT count(*) FROM bt WHERE bt.c = cur.c AND bt.st = 'REFERRED'),
           (SELECT coalesce(sum(bt.amt), 0) FROM bt WHERE bt.c = cur.c AND bt.st = 'REFERRED'),
           (SELECT count(*) FROM bt WHERE bt.c = cur.c AND bt.st = 'EXCEPTION'),
           (SELECT coalesce(sum(bt.amt), 0) FROM bt WHERE bt.c = cur.c AND bt.st = 'EXCEPTION'),
           (SELECT count(*) FROM bt WHERE bt.c = cur.c AND bt.st = 'UNMATCHED'),
           (SELECT coalesce(sum(bt.amt), 0) FROM bt WHERE bt.c = cur.c AND bt.st = 'UNMATCHED'),
           (SELECT count(*) FROM bt WHERE bt.c = cur.c AND bt.st = 'UNMATCHED' AND current_date - bt.vd <= 7),
           (SELECT count(*) FROM bt WHERE bt.c = cur.c AND bt.st = 'UNMATCHED' AND current_date - bt.vd BETWEEN 8 AND 30),
           (SELECT count(*) FROM bt WHERE bt.c = cur.c AND bt.st = 'UNMATCHED' AND current_date - bt.vd > 30),
           (SELECT max(current_date - bt.vd) FROM bt WHERE bt.c = cur.c AND bt.st = 'UNMATCHED')::integer,
           (SELECT count(*) FROM bt WHERE bt.c = cur.c AND bt.st = 'EXCLUDED_DEBIT'),
           (SELECT coalesce(sum(bt.amt), 0) FROM bt WHERE bt.c = cur.c AND bt.st = 'EXCLUDED_DEBIT'),
           (SELECT count(*) FROM fu WHERE fu.c = cur.c),
           (SELECT coalesce(sum(fu.amt), 0) FROM fu WHERE fu.c = cur.c),
           (SELECT count(*) FROM fu WHERE fu.c = cur.c AND fu.rec),
           (SELECT coalesce(sum(fu.amt), 0) FROM fu WHERE fu.c = cur.c AND fu.rec),
           (SELECT count(*) FROM fu WHERE fu.c = cur.c AND NOT fu.rec),
           (SELECT coalesce(sum(fu.amt), 0) FROM fu WHERE fu.c = cur.c AND NOT fu.rec),
           (SELECT max(current_date - fu.vd) FROM fu WHERE fu.c = cur.c AND NOT fu.rec)::integer,
           (SELECT count(*) FROM public."ReconciliationException" e WHERE e."currency" = cur.c AND e."status" <> 'RESOLVED'),
           (SELECT max(current_date - (e."createdAt" AT TIME ZONE 'UTC')::date) FROM public."ReconciliationException" e
             WHERE e."currency" = cur.c AND e."status" <> 'RESOLVED')::integer,
           (SELECT coalesce(sum(g."amountMicros"), 0) FROM public."LedgerLeg" g
             WHERE g."accountId" = "billing"."bank_recon_clearing_account"(cur.c)),
           (SELECT min(i."coverageFrom") FROM public."BankStatementImport" i WHERE i."currency" = cur.c),
           (SELECT max(i."coverageTo") FROM public."BankStatementImport" i WHERE i."currency" = cur.c)
      FROM cur
     ORDER BY cur.c;
END
$fn$;

-- H9. Reconciliation decision history (audit rows, ALLOWED and DENIED), newest first.
CREATE FUNCTION "billing"."bank_recon_history_read"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_entity_id uuid, p_cursor uuid, p_limit integer)
  RETURNS TABLE (id uuid, operation text, decision public."FinancialAuditDecision", actor_user_id uuid, permission text,
                 step_up_grant_id uuid, reason_code text, before jsonb, after jsonb, details jsonb,
                 ledger_transaction_id uuid, correlation_id text, created_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.read', 'PLATFORM', p_limit);
  IF p_limit IS NULL THEN RAISE EXCEPTION 'financial read: limit is required' USING ERRCODE = 'RD003'; END IF;
  RETURN QUERY
    SELECT e."id", e."operation", e."decision", e."actorUserId", e."permission", e."stepUpGrantId", e."reasonCode",
           e."before", e."after", e."details", e."ledgerTransactionId", e."correlationId", e."createdAt"
      FROM public."FinancialAuditEvent" e
     WHERE starts_with(e."operation", 'bank_recon.')
       AND (p_entity_id IS NULL OR (e."details" ->> 'entityId') = p_entity_id::text)
       AND (p_cursor IS NULL OR e."id" < p_cursor)
     ORDER BY e."id" DESC
     LIMIT p_limit;
END
$fn$;

-- ============================ I. EXECUTE (granted by the owner, after creation) =
REVOKE ALL ON FUNCTION "billing"."bank_recon_lock"(uuid[], uuid[], text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_audit"(text, text, text, uuid, uuid, uuid, uuid, text, text, jsonb, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_clearing_account"(public."Currency") FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_funding_micros"(bigint, public."Currency") FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_verified_posting"(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_funding_live"(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_bank_live"(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_bank_explained"(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_bank_blocked"(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_classify"(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_bank_state"(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_match_binding"(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_exception_insert"(text, uuid, uuid, text, uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_match_check"(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_reopen_binding"(uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_audit_required"() FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_account_propose"(uuid, uuid, uuid, uuid, public."Currency", text, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_account_decide"(uuid, uuid, uuid, uuid, uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_import"(uuid, uuid, uuid, text, text, jsonb, bigint, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_match_propose"(uuid, uuid, uuid, uuid, uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_match_decide"(uuid, uuid, uuid, uuid, uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_reopen_propose"(uuid, uuid, uuid, uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_reopen_decide"(uuid, uuid, uuid, uuid, uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_exception_open"(uuid, uuid, text, uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_exception_propose"(uuid, uuid, uuid, uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_exception_decide"(uuid, uuid, uuid, uuid, uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_accounts_read"(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_imports_read"(uuid, uuid, uuid, uuid, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_transactions_read"(uuid, uuid, uuid, public."Currency", uuid, text, uuid, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_fundings_read"(uuid, uuid, public."Currency", text, uuid, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_candidates_read"(uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_matches_read"(uuid, uuid, text, uuid, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_exceptions_read"(uuid, uuid, text, text, uuid, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_summary_read"(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."bank_recon_history_read"(uuid, uuid, uuid, uuid, integer) FROM PUBLIC;
-- The schema owner creates the constraint triggers below (CREATE TRIGGER checks EXECUTE).
GRANT EXECUTE ON FUNCTION "billing"."bank_recon_audit_required"() TO telvyn_migrator;
-- Writers: the financial service only.
GRANT EXECUTE ON FUNCTION "billing"."bank_recon_account_propose"(uuid, uuid, uuid, uuid, public."Currency", text, text, integer) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."bank_recon_account_decide"(uuid, uuid, uuid, uuid, uuid, text, text, text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."bank_recon_import"(uuid, uuid, uuid, text, text, jsonb, bigint, bigint) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."bank_recon_match_propose"(uuid, uuid, uuid, uuid, uuid, uuid, text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."bank_recon_match_decide"(uuid, uuid, uuid, uuid, uuid, text, text, text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."bank_recon_reopen_propose"(uuid, uuid, uuid, uuid, uuid, text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."bank_recon_reopen_decide"(uuid, uuid, uuid, uuid, uuid, text, text, text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."bank_recon_exception_open"(uuid, uuid, text, uuid, uuid, text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."bank_recon_exception_propose"(uuid, uuid, uuid, uuid, uuid, text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."bank_recon_exception_decide"(uuid, uuid, uuid, uuid, uuid, text, text, text) TO telvyn_finance;
-- Readers: the general API only.
GRANT EXECUTE ON FUNCTION "billing"."bank_recon_accounts_read"(uuid, uuid) TO telvyn_app;
GRANT EXECUTE ON FUNCTION "billing"."bank_recon_imports_read"(uuid, uuid, uuid, uuid, uuid, integer) TO telvyn_app;
GRANT EXECUTE ON FUNCTION "billing"."bank_recon_transactions_read"(uuid, uuid, uuid, public."Currency", uuid, text, uuid, uuid, integer) TO telvyn_app;
GRANT EXECUTE ON FUNCTION "billing"."bank_recon_fundings_read"(uuid, uuid, public."Currency", text, uuid, uuid, integer) TO telvyn_app;
GRANT EXECUTE ON FUNCTION "billing"."bank_recon_candidates_read"(uuid, uuid, uuid) TO telvyn_app;
GRANT EXECUTE ON FUNCTION "billing"."bank_recon_matches_read"(uuid, uuid, text, uuid, uuid, integer) TO telvyn_app;
GRANT EXECUTE ON FUNCTION "billing"."bank_recon_exceptions_read"(uuid, uuid, text, text, uuid, uuid, integer) TO telvyn_app;
GRANT EXECUTE ON FUNCTION "billing"."bank_recon_summary_read"(uuid, uuid) TO telvyn_app;
GRANT EXECUTE ON FUNCTION "billing"."bank_recon_history_read"(uuid, uuid, uuid, uuid, integer) TO telvyn_app;
RESET ROLE;
REVOKE CREATE ON SCHEMA "billing" FROM telvyn_ledger_fn, telvyn_fin_gov;

-- RC090 (deferred): every reconciliation write commits with its ALLOWED audit.
CREATE CONSTRAINT TRIGGER "bank_receiving_account_audit_required" AFTER INSERT OR UPDATE ON "BankReceivingAccount"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "billing"."bank_recon_audit_required"();
CREATE CONSTRAINT TRIGGER "bank_statement_import_audit_required" AFTER INSERT ON "BankStatementImport"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "billing"."bank_recon_audit_required"();
CREATE CONSTRAINT TRIGGER "bank_transaction_audit_required" AFTER INSERT ON "BankTransaction"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "billing"."bank_recon_audit_required"();
CREATE CONSTRAINT TRIGGER "reconciliation_match_audit_required" AFTER INSERT OR UPDATE ON "ReconciliationMatch"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "billing"."bank_recon_audit_required"();
CREATE CONSTRAINT TRIGGER "reconciliation_exception_audit_required" AFTER INSERT OR UPDATE ON "ReconciliationException"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "billing"."bank_recon_audit_required"();

-- ============================ J. runtime privileges ===========================
-- No runtime identity reads or writes the reconciliation tables directly: writes go
-- through the G definers (telvyn_finance), reads through the H definers (telvyn_app).
REVOKE ALL ON "BankReceivingAccount", "BankStatementImport", "BankTransaction", "ReconciliationMatch",
  "ReconciliationException" FROM telvyn_app, telvyn_finance, telvyn_authn;

-- ============================ K. fail-closed assertions =======================
DO $$
DECLARE
  v int;
  v_fn text;
  v_role text;
  v_t text;
BEGIN
  -- Normalization equals the funding live-reference normalization on funding references.
  IF "billing"."bank_recon_normalize"('ab-12/3.x y') <> 'AB123XY'
     OR "billing"."bank_recon_normalize"('REF-2026/07.1') <> regexp_replace('REF-2026/07.1', '[./-]', '', 'g') THEN
    RAISE EXCEPTION 'ASSERT: bank_recon_normalize';
  END IF;
  IF "billing"."bank_recon_fingerprint"('gb 29 nwbk 6016 1331 9268 19') <> "billing"."bank_recon_fingerprint"('GB29NWBK60161331926819')
     OR "billing"."bank_recon_fingerprint"('GB29NWBK60161331926819') !~ '^v1:[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'ASSERT: bank_recon_fingerprint';
  END IF;
  IF NOT "billing"."bank_recon_safe_text"('INV 2026-001', 140) OR "billing"."bank_recon_safe_text"('=HYPERLINK(1)', 140)
     OR "billing"."bank_recon_safe_text"('-1', 140) OR "billing"."bank_recon_safe_text"('@SUM', 140)
     OR "billing"."bank_recon_safe_text"('+1', 140) OR "billing"."bank_recon_safe_text"(E'a\tb', 140)
     OR "billing"."bank_recon_safe_text"(' a', 140) THEN
    RAISE EXCEPTION 'ASSERT: bank_recon_safe_text';
  END IF;

  -- Policies: exactly the four keys, GOVERNED, PLATFORM-only; nobody holds them.
  SELECT count(*) INTO v FROM public."FinancialPermissionPolicy" p
   WHERE p."permissionKey" IN ('billing.recon.read', 'billing.recon.import', 'billing.recon.propose', 'billing.recon.approve')
     AND p."grantPath" = 'GOVERNED' AND p."allowedTenantTypes" = ARRAY['PLATFORM']::public."TenantType"[];
  IF v <> 4 THEN RAISE EXCEPTION 'ASSERT: billing.recon.* policies'; END IF;
  IF EXISTS (SELECT 1 FROM public."FinancialPermissionAssignment" a WHERE a."permissionKey" LIKE 'billing.recon.%') THEN
    RAISE EXCEPTION 'ASSERT: no one may hold billing.recon.* after the migration';
  END IF;
  IF EXISTS (SELECT 1 FROM public."FinancialOperation" o WHERE o."key" LIKE 'bank_recon%') THEN
    RAISE EXCEPTION 'ASSERT: reconciliation adds no ledger operation';
  END IF;

  -- Definers: owner, SECURITY DEFINER, fixed search_path, EXECUTE exactly as intended.
  FOR v_fn, v_role IN SELECT t.fn, t.role FROM (VALUES
    ('billing.bank_recon_account_propose(uuid,uuid,uuid,uuid,"Currency",text,text,integer)', 'telvyn_finance'),
    ('billing.bank_recon_account_decide(uuid,uuid,uuid,uuid,uuid,text,text,text)', 'telvyn_finance'),
    ('billing.bank_recon_import(uuid,uuid,uuid,text,text,jsonb,bigint,bigint)', 'telvyn_finance'),
    ('billing.bank_recon_match_propose(uuid,uuid,uuid,uuid,uuid,uuid,text)', 'telvyn_finance'),
    ('billing.bank_recon_match_decide(uuid,uuid,uuid,uuid,uuid,text,text,text)', 'telvyn_finance'),
    ('billing.bank_recon_reopen_propose(uuid,uuid,uuid,uuid,uuid,text)', 'telvyn_finance'),
    ('billing.bank_recon_reopen_decide(uuid,uuid,uuid,uuid,uuid,text,text,text)', 'telvyn_finance'),
    ('billing.bank_recon_exception_open(uuid,uuid,text,uuid,uuid,text)', 'telvyn_finance'),
    ('billing.bank_recon_exception_propose(uuid,uuid,uuid,uuid,uuid,text)', 'telvyn_finance'),
    ('billing.bank_recon_exception_decide(uuid,uuid,uuid,uuid,uuid,text,text,text)', 'telvyn_finance'),
    ('billing.bank_recon_accounts_read(uuid,uuid)', 'telvyn_app'),
    ('billing.bank_recon_imports_read(uuid,uuid,uuid,uuid,uuid,integer)', 'telvyn_app'),
    ('billing.bank_recon_transactions_read(uuid,uuid,uuid,"Currency",uuid,text,uuid,uuid,integer)', 'telvyn_app'),
    ('billing.bank_recon_fundings_read(uuid,uuid,"Currency",text,uuid,uuid,integer)', 'telvyn_app'),
    ('billing.bank_recon_candidates_read(uuid,uuid,uuid)', 'telvyn_app'),
    ('billing.bank_recon_matches_read(uuid,uuid,text,uuid,uuid,integer)', 'telvyn_app'),
    ('billing.bank_recon_exceptions_read(uuid,uuid,text,text,uuid,uuid,integer)', 'telvyn_app'),
    ('billing.bank_recon_summary_read(uuid,uuid)', 'telvyn_app'),
    ('billing.bank_recon_history_read(uuid,uuid,uuid,uuid,integer)', 'telvyn_app')) AS t(fn, role)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_fn::regprocedure AND p.prosecdef
                     AND pg_get_userbyid(p.proowner) = 'telvyn_ledger_fn'
                     AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig))
       OR NOT has_function_privilege(v_role, v_fn::regprocedure, 'EXECUTE')
       OR has_function_privilege(CASE v_role WHEN 'telvyn_app' THEN 'telvyn_finance' ELSE 'telvyn_app' END,
                                 v_fn::regprocedure, 'EXECUTE')
       OR has_function_privilege('telvyn_authn', v_fn::regprocedure, 'EXECUTE')
       OR has_function_privilege('public', v_fn::regprocedure, 'EXECUTE') THEN
      RAISE EXCEPTION 'ASSERT: % has the wrong owner, attributes or EXECUTE privileges', v_fn;
    END IF;
  END LOOP;
  FOR v_fn IN SELECT t.fn FROM (VALUES
    ('billing.bank_recon_actor_hold(uuid,uuid,text,text)'), ('billing.bank_recon_lock(uuid[],uuid[],text[])'),
    ('billing.bank_recon_audit(text,text,text,uuid,uuid,uuid,uuid,text,text,jsonb,uuid)'),
    ('billing.bank_recon_exception_insert(text,uuid,uuid,text,uuid,uuid,text)'),
    ('billing.bank_recon_match_check(uuid,uuid,text)'), ('billing.bank_recon_classify(uuid,uuid)'),
    ('billing.bank_recon_verified_posting(uuid)'), ('billing.bank_recon_audit_required()')) AS t(fn)
  LOOP
    IF has_function_privilege('telvyn_finance', v_fn::regprocedure, 'EXECUTE')
       OR has_function_privilege('telvyn_app', v_fn::regprocedure, 'EXECUTE')
       OR has_function_privilege('telvyn_authn', v_fn::regprocedure, 'EXECUTE')
       OR has_function_privilege('public', v_fn::regprocedure, 'EXECUTE') THEN
      RAISE EXCEPTION 'ASSERT: % must not be executable by a runtime identity', v_fn;
    END IF;
  END LOOP;

  -- Tables: no runtime privilege; guards, writer guards and deferred audit triggers present.
  FOREACH v_t IN ARRAY ARRAY['BankReceivingAccount', 'BankStatementImport', 'BankTransaction', 'ReconciliationMatch',
                             'ReconciliationException'] LOOP
    FOREACH v_role IN ARRAY ARRAY['telvyn_app', 'telvyn_finance', 'telvyn_authn'] LOOP
      IF has_table_privilege(v_role, format('public.%I', v_t), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
         OR has_any_column_privilege(v_role, format('public.%I', v_t), 'SELECT,INSERT,UPDATE') THEN
        RAISE EXCEPTION 'ASSERT: % must hold no privilege on %', v_role, v_t;
      END IF;
    END LOOP;
    SELECT count(*) INTO v FROM pg_trigger
     WHERE tgrelid = format('public.%I', v_t)::regclass AND NOT tgisinternal
       AND (tgname LIKE '%\_guard' OR tgname LIKE '%\_no\_truncate' OR tgname LIKE '%\_audit\_required');
    IF v <> 4 THEN RAISE EXCEPTION 'ASSERT: % triggers missing (found %)', v_t, v; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = format('public.%I', v_t)::regclass
                      AND tgname LIKE '%\_audit\_required' AND tgdeferrable AND tginitdeferred) THEN
      RAISE EXCEPTION 'ASSERT: RC090 must be deferred on %', v_t;
    END IF;
  END LOOP;
  IF position('bank_recon.' IN (SELECT prosrc FROM pg_proc WHERE oid = 'billing.financial_audit_funding_guard()'::regprocedure)) = 0 THEN
    RAISE EXCEPTION 'ASSERT: FA006 superset missing';
  END IF;
END
$$;
