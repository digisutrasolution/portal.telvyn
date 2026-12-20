-- =============================================================================
-- Step 14 slice 3 — customer sell tariff foundation schema (INERT, VALUE-FREE).
-- ADR-0033 §4 (Proposed; owner decisions 2026-12-19: Q13 "accept the customer tariff
-- foundation architecture, versioned and effective-dated. Commercial values remain
-- unapproved."; Q14 "refuse billable calls with no valid tariff; no silent default and
-- no zero-cost fallback."). Design: docs/telecom/CUSTOMER-SELL-TARIFF-FOUNDATION.md §3-§5;
-- slice: docs/telecom/RESERVATION-RENEWAL-DESIGN.md §12 slice 3.
--
-- Creates the platform-authored, versioned, effective-dated tariff model:
--   RatingPolicy      versioned rounding / increment parameter set (every parameter NULL
--                     while DRAFT; publish refused while any is NULL; immutable once PUBLISHED)
--   Tariff            a named price plan in exactly ONE currency (platform-owned)
--   TariffVersion     DRAFT -> PUBLISHED -> RETIRED, effectiveFrom (implicit end = the next
--                     published version), pinned RatingPolicy, maker-checker, immutable once
--                     PUBLISHED, publish refused when effectiveFrom is in the past or the
--                     version has no live rate; only a version that has not yet taken effect
--                     can be RETIRED (a version in effect is superseded, never withdrawn)
--   TariffRate        rows of a version: direction, E.164 digit prefix, integer micros rate and
--                     optional connect fee, currency-tagged through a composite FK; replaced
--                     (soft delete + insert, both stamped by user), never edited; frozen with
--                     their version
--   TariffAssignment  tenant-owned, effective-dated BillingAccount -> Tariff link;
--                     non-overlapping per billing account (guarded insert, see section C);
--                     never starts, ends or disappears in the past; never created on, or
--                     extended for, a CLOSED account
--
-- VALUE-FREE: no row is inserted (no seed, no default tariff - Q14), no price, currency,
-- increment, minimum, rounding mode or time basis is chosen, and no column default implies
-- a commercial value (only id / status / createdAt / updatedAt have defaults; asserted below).
-- Every CUSTOMER-SELL-TARIFF-FOUNDATION.md §9 parameter stays PENDING VALUE.
--
-- INERT: no API, permission, FinancialOperation, grant to a runtime identity, or code path
-- reads or writes these tables. Runtime identities (telvyn_app / telvyn_authn /
-- telvyn_finance) hold NO privilege on them (explicitly revoked here and by the grant
-- scripts). The future tariff management / estimate slices add their least-privilege
-- access with their own authorization.
--
-- Guards: five SECURITY INVOKER trigger functions in schema billing (owner: the migration
-- role, which owns the schema) plus a TRUNCATE guard, pinned search_path, no PUBLIC EXECUTE.
-- SQLSTATEs TR001-TR019.
-- Every guard that depends on a parent row's state reads that row FOR SHARE (or FOR NO KEY
-- UPDATE), so a concurrent parent change (retire, soft delete, publish, account close) and the
-- dependent write serialize instead of both committing (write skew; AGENT-12 review M1).
-- Writes whose guard checks a parent or child row are refused under REPEATABLE READ (TR010).
-- Maker-checker: the approver is neither the author, nor the last editor, nor the creator or
-- soft-deleter of any rate of the version (rates are replaced, never edited) (TR018), and the
-- publishing UPDATE may change nothing but status and approver. TRUNCATE is refused (TR019).
-- Runs as telvyn_migrator; needs no role from the migration window.
-- Rollback: previous release + a forward migration dropping the five tables, their six guard
-- functions and the four enum types (they hold no rows and nothing references them).
-- =============================================================================

-- ============================ 0. preconditions ================================
DO $$
BEGIN
  IF current_setting('server_version_num')::int < 180000 THEN
    RAISE EXCEPTION 'the customer tariff foundation requires PostgreSQL 18+';
  END IF;
  IF to_regnamespace('billing') IS NULL
     OR to_regclass('public."BillingAccount"') IS NULL
     OR to_regclass('public."LedgerTransaction_reversalOfId_one_reversal_key"') IS NULL THEN
    RAISE EXCEPTION 'migration order is broken (20261216000000_funding_correction_nonposting_prereqs must run first)';
  END IF;
  IF to_regclass('public."Tariff"') IS NOT NULL OR to_regclass('public."TariffVersion"') IS NOT NULL
     OR to_regclass('public."TariffRate"') IS NOT NULL OR to_regclass('public."TariffAssignment"') IS NOT NULL
     OR to_regclass('public."RatingPolicy"') IS NOT NULL
     OR to_regtype('public."TariffLifecycleStatus"') IS NOT NULL THEN
    RAISE EXCEPTION 'tariff foundation objects already exist';
  END IF;
END
$$;

-- The FK builds lock "User", "Tenant" and "BillingAccount" briefly; fail fast when busy.
SET LOCAL lock_timeout = '5s';

-- ============================ A. Prisma-managed DDL ===========================
-- CreateEnum
CREATE TYPE "TariffLifecycleStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'RETIRED');

-- CreateEnum
CREATE TYPE "TariffStatus" AS ENUM ('ACTIVE', 'RETIRED');

-- CreateEnum
CREATE TYPE "TariffDirection" AS ENUM ('OUTBOUND', 'INBOUND');

-- CreateEnum
CREATE TYPE "RatingTimeBasis" AS ENUM ('ANSWERED_AT', 'INVITED_AT');

-- CreateTable
CREATE TABLE "RatingPolicy" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "versionNo" INTEGER NOT NULL,
    "status" "TariffLifecycleStatus" NOT NULL DEFAULT 'DRAFT',
    "minimumBilledSeconds" INTEGER,
    "initialIncrementSeconds" INTEGER,
    "subsequentIncrementSeconds" INTEGER,
    "subSecondMode" TEXT,
    "residualMicrosMode" TEXT,
    "chargeUnanswered" BOOLEAN,
    "chargeFailedAfterAnswer" BOOLEAN,
    "ratingTimeBasis" "RatingTimeBasis",
    "authorUserId" UUID NOT NULL,
    "lastEditorUserId" UUID NOT NULL,
    "approverUserId" UUID,
    "publishedAt" TIMESTAMPTZ(6),
    "retiredAt" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMPTZ(6),

    CONSTRAINT "RatingPolicy_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Tariff" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "name" TEXT NOT NULL,
    "currency" "Currency" NOT NULL,
    "status" "TariffStatus" NOT NULL DEFAULT 'ACTIVE',
    "authorUserId" UUID NOT NULL,
    "retiredAt" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMPTZ(6),

    CONSTRAINT "Tariff_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TariffVersion" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "tariffId" UUID NOT NULL,
    "currency" "Currency" NOT NULL,
    "versionNo" INTEGER NOT NULL,
    "status" "TariffLifecycleStatus" NOT NULL DEFAULT 'DRAFT',
    "effectiveFrom" TIMESTAMPTZ(6) NOT NULL,
    "ratingPolicyId" UUID,
    "authorUserId" UUID NOT NULL,
    "lastEditorUserId" UUID NOT NULL,
    "approverUserId" UUID,
    "publishedAt" TIMESTAMPTZ(6),
    "retiredAt" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMPTZ(6),

    CONSTRAINT "TariffVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TariffRate" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "versionId" UUID NOT NULL,
    "currency" "Currency" NOT NULL,
    "direction" "TariffDirection" NOT NULL,
    "matchPrefix" TEXT NOT NULL,
    "destinationGroup" TEXT,
    "ratePerMinuteMicros" BIGINT NOT NULL,
    "connectFeeMicros" BIGINT,
    "editorUserId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMPTZ(6),
    "deletedByUserId" UUID,

    CONSTRAINT "TariffRate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TariffAssignment" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "tenantId" UUID NOT NULL,
    "billingAccountId" UUID NOT NULL,
    "tariffId" UUID NOT NULL,
    "effectiveFrom" TIMESTAMPTZ(6) NOT NULL,
    "effectiveTo" TIMESTAMPTZ(6),
    "createdByUserId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMPTZ(6),

    CONSTRAINT "TariffAssignment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "RatingPolicy_versionNo_key" ON "RatingPolicy"("versionNo");

-- CreateIndex
CREATE INDEX "RatingPolicy_status_idx" ON "RatingPolicy"("status");

-- CreateIndex
CREATE INDEX "RatingPolicy_authorUserId_idx" ON "RatingPolicy"("authorUserId");

-- CreateIndex
CREATE INDEX "RatingPolicy_approverUserId_idx" ON "RatingPolicy"("approverUserId");

-- CreateIndex
CREATE INDEX "RatingPolicy_lastEditorUserId_idx" ON "RatingPolicy"("lastEditorUserId");

-- CreateIndex
CREATE UNIQUE INDEX "Tariff_id_currency_key" ON "Tariff"("id", "currency");

-- CreateIndex
CREATE INDEX "Tariff_status_idx" ON "Tariff"("status");

-- CreateIndex
CREATE INDEX "Tariff_authorUserId_idx" ON "Tariff"("authorUserId");

-- CreateIndex
CREATE UNIQUE INDEX "TariffVersion_tariffId_versionNo_key" ON "TariffVersion"("tariffId", "versionNo");

-- CreateIndex
CREATE UNIQUE INDEX "TariffVersion_id_currency_key" ON "TariffVersion"("id", "currency");

-- CreateIndex
CREATE INDEX "TariffVersion_tariffId_currency_idx" ON "TariffVersion"("tariffId", "currency");

-- CreateIndex
CREATE INDEX "TariffVersion_tariffId_status_effectiveFrom_idx" ON "TariffVersion"("tariffId", "status", "effectiveFrom");

-- CreateIndex
CREATE INDEX "TariffVersion_ratingPolicyId_idx" ON "TariffVersion"("ratingPolicyId");

-- CreateIndex
CREATE INDEX "TariffVersion_authorUserId_idx" ON "TariffVersion"("authorUserId");

-- CreateIndex
CREATE INDEX "TariffVersion_approverUserId_idx" ON "TariffVersion"("approverUserId");

-- CreateIndex
CREATE INDEX "TariffVersion_lastEditorUserId_idx" ON "TariffVersion"("lastEditorUserId");

-- CreateIndex
CREATE INDEX "TariffRate_versionId_currency_idx" ON "TariffRate"("versionId", "currency");

-- CreateIndex
CREATE INDEX "TariffRate_editorUserId_idx" ON "TariffRate"("editorUserId");

-- CreateIndex
CREATE INDEX "TariffRate_deletedByUserId_idx" ON "TariffRate"("deletedByUserId");

-- CreateIndex
CREATE INDEX "TariffAssignment_billingAccountId_effectiveFrom_idx" ON "TariffAssignment"("billingAccountId", "effectiveFrom");

-- CreateIndex
CREATE INDEX "TariffAssignment_billingAccountId_tenantId_idx" ON "TariffAssignment"("billingAccountId", "tenantId");

-- CreateIndex
CREATE INDEX "TariffAssignment_tenantId_idx" ON "TariffAssignment"("tenantId");

-- CreateIndex
CREATE INDEX "TariffAssignment_tariffId_idx" ON "TariffAssignment"("tariffId");

-- CreateIndex
CREATE INDEX "TariffAssignment_createdByUserId_idx" ON "TariffAssignment"("createdByUserId");

-- AddForeignKey
ALTER TABLE "RatingPolicy" ADD CONSTRAINT "RatingPolicy_authorUserId_fkey" FOREIGN KEY ("authorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "RatingPolicy" ADD CONSTRAINT "RatingPolicy_approverUserId_fkey" FOREIGN KEY ("approverUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "RatingPolicy" ADD CONSTRAINT "RatingPolicy_lastEditorUserId_fkey" FOREIGN KEY ("lastEditorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Tariff" ADD CONSTRAINT "Tariff_authorUserId_fkey" FOREIGN KEY ("authorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "TariffVersion" ADD CONSTRAINT "TariffVersion_tariffId_currency_fkey" FOREIGN KEY ("tariffId", "currency") REFERENCES "Tariff"("id", "currency") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "TariffVersion" ADD CONSTRAINT "TariffVersion_ratingPolicyId_fkey" FOREIGN KEY ("ratingPolicyId") REFERENCES "RatingPolicy"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "TariffVersion" ADD CONSTRAINT "TariffVersion_authorUserId_fkey" FOREIGN KEY ("authorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "TariffVersion" ADD CONSTRAINT "TariffVersion_approverUserId_fkey" FOREIGN KEY ("approverUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "TariffVersion" ADD CONSTRAINT "TariffVersion_lastEditorUserId_fkey" FOREIGN KEY ("lastEditorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "TariffRate" ADD CONSTRAINT "TariffRate_versionId_currency_fkey" FOREIGN KEY ("versionId", "currency") REFERENCES "TariffVersion"("id", "currency") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "TariffRate" ADD CONSTRAINT "TariffRate_editorUserId_fkey" FOREIGN KEY ("editorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "TariffRate" ADD CONSTRAINT "TariffRate_deletedByUserId_fkey" FOREIGN KEY ("deletedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "TariffAssignment" ADD CONSTRAINT "TariffAssignment_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "TariffAssignment" ADD CONSTRAINT "TariffAssignment_billingAccountId_tenantId_fkey" FOREIGN KEY ("billingAccountId", "tenantId") REFERENCES "BillingAccount"("id", "tenantId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "TariffAssignment" ADD CONSTRAINT "TariffAssignment_tariffId_fkey" FOREIGN KEY ("tariffId") REFERENCES "Tariff"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "TariffAssignment" ADD CONSTRAINT "TariffAssignment_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ============================ B. shape constraints (raw SQL) ==================
-- Shape only: no CHECK names or implies a commercial value. Allowed rounding-mode names
-- (OD-C03) are not enumerated: only an identifier shape is enforced until they are decided.
ALTER TABLE "RatingPolicy"
  ADD CONSTRAINT "RatingPolicy_versionNo_check" CHECK ("versionNo" > 0),
  ADD CONSTRAINT "RatingPolicy_minimumBilledSeconds_check" CHECK ("minimumBilledSeconds" IS NULL OR "minimumBilledSeconds" >= 0),
  ADD CONSTRAINT "RatingPolicy_initialIncrementSeconds_check" CHECK ("initialIncrementSeconds" IS NULL OR "initialIncrementSeconds" > 0),
  ADD CONSTRAINT "RatingPolicy_subsequentIncrementSeconds_check" CHECK ("subsequentIncrementSeconds" IS NULL OR "subsequentIncrementSeconds" > 0),
  ADD CONSTRAINT "RatingPolicy_subSecondMode_check" CHECK ("subSecondMode" IS NULL OR "subSecondMode" ~ '^[A-Z][A-Z0-9_]{0,31}$'),
  ADD CONSTRAINT "RatingPolicy_residualMicrosMode_check" CHECK ("residualMicrosMode" IS NULL OR "residualMicrosMode" ~ '^[A-Z][A-Z0-9_]{0,31}$'),
  -- Publish is refused while any parameter is NULL (CUSTOMER-SELL-TARIFF-FOUNDATION §3).
  ADD CONSTRAINT "RatingPolicy_publish_complete_check" CHECK (
    "status" = 'DRAFT' OR (
      "minimumBilledSeconds" IS NOT NULL AND "initialIncrementSeconds" IS NOT NULL
      AND "subsequentIncrementSeconds" IS NOT NULL AND "subSecondMode" IS NOT NULL
      AND "residualMicrosMode" IS NOT NULL AND "chargeUnanswered" IS NOT NULL
      AND "chargeFailedAfterAnswer" IS NOT NULL AND "ratingTimeBasis" IS NOT NULL)),
  -- Maker-checker: an approver exists exactly when published or retired, and is neither the
  -- author nor the last editor.
  ADD CONSTRAINT "RatingPolicy_approver_check" CHECK ((("status" = 'DRAFT') = ("approverUserId" IS NULL))
                                                    AND ("approverUserId" IS NULL OR ("approverUserId" <> "authorUserId"
                                                         AND "approverUserId" <> "lastEditorUserId"))),
  ADD CONSTRAINT "RatingPolicy_publishedAt_check" CHECK (("status" = 'DRAFT') = ("publishedAt" IS NULL)),
  ADD CONSTRAINT "RatingPolicy_retiredAt_check" CHECK (("status" = 'RETIRED') = ("retiredAt" IS NOT NULL)),
  -- Published history is never hidden: only a DRAFT can be soft-deleted.
  ADD CONSTRAINT "RatingPolicy_soft_delete_check" CHECK ("deletedAt" IS NULL OR "status" = 'DRAFT');

ALTER TABLE "Tariff"
  ADD CONSTRAINT "Tariff_name_check" CHECK (char_length("name") BETWEEN 1 AND 128 AND "name" = btrim("name")
                                            AND "name" !~ '[[:cntrl:]]'),
  ADD CONSTRAINT "Tariff_retiredAt_check" CHECK (("status" = 'RETIRED') = ("retiredAt" IS NOT NULL));
-- One live tariff per name, ignoring case.
CREATE UNIQUE INDEX "Tariff_name_live_key" ON "Tariff" (lower("name")) WHERE "deletedAt" IS NULL;

ALTER TABLE "TariffVersion"
  ADD CONSTRAINT "TariffVersion_versionNo_check" CHECK ("versionNo" > 0),
  ADD CONSTRAINT "TariffVersion_ratingPolicy_check" CHECK ("status" = 'DRAFT' OR "ratingPolicyId" IS NOT NULL),
  ADD CONSTRAINT "TariffVersion_approver_check" CHECK ((("status" = 'DRAFT') = ("approverUserId" IS NULL))
                                                     AND ("approverUserId" IS NULL OR ("approverUserId" <> "authorUserId"
                                                          AND "approverUserId" <> "lastEditorUserId"))),
  ADD CONSTRAINT "TariffVersion_publishedAt_check" CHECK (("status" = 'DRAFT') = ("publishedAt" IS NULL)),
  ADD CONSTRAINT "TariffVersion_retiredAt_check" CHECK (("status" = 'RETIRED') = ("retiredAt" IS NOT NULL)),
  ADD CONSTRAINT "TariffVersion_soft_delete_check" CHECK ("deletedAt" IS NULL OR "status" = 'DRAFT');
-- Resolution ("the PUBLISHED version with the greatest effectiveFrom <= t") is unambiguous:
-- no two published / retired versions of a tariff share an effectiveFrom.
CREATE UNIQUE INDEX "TariffVersion_tariffId_effectiveFrom_published_key"
  ON "TariffVersion" ("tariffId", "effectiveFrom") WHERE "status" <> 'DRAFT';

ALTER TABLE "TariffRate"
  ADD CONSTRAINT "TariffRate_matchPrefix_check" CHECK ("matchPrefix" ~ '^[0-9]{1,15}$'),
  ADD CONSTRAINT "TariffRate_destinationGroup_check" CHECK ("destinationGroup" IS NULL OR "destinationGroup" ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$'),
  -- Integer micros of the row's currency, never negative. Whether 0 means "free" or
  -- "unsupported" is OWNER-UNDECIDED (OD-C17 C17-b); the estimate slice decides, not this schema.
  ADD CONSTRAINT "TariffRate_ratePerMinuteMicros_check" CHECK ("ratePerMinuteMicros" >= 0),
  -- NULL connectFeeMicros means "not set", never 0: the rater must refuse it, not default it.
  ADD CONSTRAINT "TariffRate_connectFeeMicros_check" CHECK ("connectFeeMicros" IS NULL OR "connectFeeMicros" >= 0),
  -- Every rate change is recorded by user: the creator (editorUserId) and the soft-deleter.
  ADD CONSTRAINT "TariffRate_deletedBy_check" CHECK (("deletedAt" IS NULL) = ("deletedByUserId" IS NULL));
-- One live rate per (version, direction, prefix): longest-prefix match stays deterministic.
CREATE UNIQUE INDEX "TariffRate_versionId_direction_matchPrefix_live_key"
  ON "TariffRate" ("versionId", "direction", "matchPrefix") WHERE "deletedAt" IS NULL;

ALTER TABLE "TariffAssignment"
  ADD CONSTRAINT "TariffAssignment_effective_range_check" CHECK ("effectiveTo" IS NULL OR "effectiveTo" > "effectiveFrom");

-- ============================ C. guards (SECURITY INVOKER triggers) ===========
-- TR001 initial state   TR002 identity immutable   TR003 frozen row      TR004 transition
-- TR005 policy not published at publish             TR006 publish in the past
-- TR007 rate write outside a live DRAFT version     TR008 hard delete
-- TR009 overlapping assignment                      TR010 REPEATABLE READ write
-- TR011 tariff not usable (retired / deleted)       TR012 tariff soft delete refused
-- TR013 publishing UPDATE changed content           TR014 assignment history rewrite
-- TR015 retiring a version that has taken effect    TR016 publish without a live rate
-- TR017 assignment to / extension on a CLOSED billing account
-- TR018 approver is an author / editor of what is published (maker-checker)
-- TR019 TRUNCATE of a tariff table
-- Decision times use clock_timestamp() (the instant of the statement, not of the transaction).
-- Every write whose guard checks a parent or child row under a row lock is refused under
-- REPEATABLE READ (TR010): a REPEATABLE READ snapshot cannot see the row a concurrent writer
-- committed after it was taken, so the check could pass on stale data (write skew; AGENT-12 N1).
-- READ COMMITTED re-reads after each lock wait; SERIALIZABLE is protected by SSI.

CREATE FUNCTION "billing"."rating_policy_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'rating policies are never hard-deleted' USING ERRCODE = 'TR008';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'DRAFT' OR NEW."deletedAt" IS NOT NULL OR NEW."lastEditorUserId" <> NEW."authorUserId" THEN
      RAISE EXCEPTION 'a rating policy must be created as a live DRAFT whose last editor is its author' USING ERRCODE = 'TR001';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."versionNo" <> OLD."versionNo" OR NEW."authorUserId" <> OLD."authorUserId"
     OR NEW."createdAt" <> OLD."createdAt" THEN
    RAISE EXCEPTION 'rating policy identity is immutable' USING ERRCODE = 'TR002';
  END IF;
  IF OLD."deletedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'a deleted rating policy cannot change' USING ERRCODE = 'TR003';
  END IF;
  IF OLD."status" = 'DRAFT' THEN
    IF NEW."status" = 'RETIRED' THEN
      RAISE EXCEPTION 'a DRAFT rating policy cannot be retired' USING ERRCODE = 'TR004';
    END IF;
    IF NEW."status" = 'PUBLISHED' THEN
      -- The approver approves exactly what is stored: the publishing UPDATE changes nothing else.
      IF (NEW."minimumBilledSeconds", NEW."initialIncrementSeconds", NEW."subsequentIncrementSeconds",
          NEW."subSecondMode", NEW."residualMicrosMode", NEW."chargeUnanswered", NEW."chargeFailedAfterAnswer",
          NEW."ratingTimeBasis", NEW."lastEditorUserId", NEW."deletedAt", NEW."retiredAt")
         IS DISTINCT FROM
         (OLD."minimumBilledSeconds", OLD."initialIncrementSeconds", OLD."subsequentIncrementSeconds",
          OLD."subSecondMode", OLD."residualMicrosMode", OLD."chargeUnanswered", OLD."chargeFailedAfterAnswer",
          OLD."ratingTimeBasis", OLD."lastEditorUserId", OLD."deletedAt", OLD."retiredAt") THEN
        RAISE EXCEPTION 'the publishing update may change only status and approver' USING ERRCODE = 'TR013';
      END IF;
      -- Maker-checker (the CHECK constraint stays as a backstop). A policy is one row: its
      -- editor stamps are the author and the last editor.
      IF NEW."approverUserId" = NEW."authorUserId" OR NEW."approverUserId" = NEW."lastEditorUserId" THEN
        RAISE EXCEPTION 'the approver authored or last edited this rating policy' USING ERRCODE = 'TR018';
      END IF;
      NEW."publishedAt" := clock_timestamp();  -- completeness is a CHECK constraint
    END IF;
  ELSIF OLD."status" = 'PUBLISHED' AND NEW."status" = 'RETIRED' THEN
    IF (NEW."minimumBilledSeconds", NEW."initialIncrementSeconds", NEW."subsequentIncrementSeconds",
        NEW."subSecondMode", NEW."residualMicrosMode", NEW."chargeUnanswered", NEW."chargeFailedAfterAnswer",
        NEW."ratingTimeBasis", NEW."lastEditorUserId", NEW."approverUserId", NEW."publishedAt", NEW."deletedAt")
       IS DISTINCT FROM
       (OLD."minimumBilledSeconds", OLD."initialIncrementSeconds", OLD."subsequentIncrementSeconds",
        OLD."subSecondMode", OLD."residualMicrosMode", OLD."chargeUnanswered", OLD."chargeFailedAfterAnswer",
        OLD."ratingTimeBasis", OLD."lastEditorUserId", OLD."approverUserId", OLD."publishedAt", OLD."deletedAt") THEN
      RAISE EXCEPTION 'a published rating policy is immutable' USING ERRCODE = 'TR003';
    END IF;
    NEW."retiredAt" := clock_timestamp();
  ELSIF NEW."status" = OLD."status" THEN
    RAISE EXCEPTION 'a % rating policy is immutable', OLD."status" USING ERRCODE = 'TR003';
  ELSE
    RAISE EXCEPTION 'rating policy transition % -> % is not allowed', OLD."status", NEW."status" USING ERRCODE = 'TR004';
  END IF;
  NEW."updatedAt" := clock_timestamp();
  RETURN NEW;
END
$fn$;

-- Retire and soft delete UPDATE the tariff row, which takes a row lock that conflicts with the
-- FOR SHARE reads of the version and assignment guards: whichever commits first is seen by the other.
CREATE FUNCTION "billing"."tariff_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'tariffs are never hard-deleted' USING ERRCODE = 'TR008';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'ACTIVE' OR NEW."retiredAt" IS NOT NULL OR NEW."deletedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'a tariff must be created live and ACTIVE' USING ERRCODE = 'TR001';
    END IF;
    RETURN NEW;
  END IF;
  IF current_setting('transaction_isolation') = 'repeatable read' THEN
    RAISE EXCEPTION 'tariff changes cannot run under REPEATABLE READ' USING ERRCODE = 'TR010';
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."currency" <> OLD."currency" OR NEW."authorUserId" <> OLD."authorUserId"
     OR NEW."createdAt" <> OLD."createdAt" THEN
    RAISE EXCEPTION 'tariff identity and currency are immutable' USING ERRCODE = 'TR002';
  END IF;
  IF OLD."deletedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'a deleted tariff cannot change' USING ERRCODE = 'TR003';
  END IF;
  IF OLD."status" = 'RETIRED' AND NEW."status" <> 'RETIRED' THEN
    RAISE EXCEPTION 'a RETIRED tariff cannot be re-activated' USING ERRCODE = 'TR004';
  END IF;
  IF OLD."status" = 'ACTIVE' AND NEW."status" = 'RETIRED' THEN
    NEW."retiredAt" := clock_timestamp();
  ELSIF NEW."retiredAt" IS DISTINCT FROM OLD."retiredAt" THEN
    RAISE EXCEPTION 'retiredAt is maintained by the database' USING ERRCODE = 'TR003';
  END IF;
  IF NEW."deletedAt" IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM public."TariffVersion" v WHERE v."tariffId" = OLD."id" AND v."status" <> 'DRAFT')
       OR EXISTS (SELECT 1 FROM public."TariffAssignment" a WHERE a."tariffId" = OLD."id" AND a."deletedAt" IS NULL) THEN
      RAISE EXCEPTION 'a tariff with published history or a live assignment cannot be deleted' USING ERRCODE = 'TR012';
    END IF;
  END IF;
  NEW."updatedAt" := clock_timestamp();
  RETURN NEW;
END
$fn$;

CREATE FUNCTION "billing"."tariff_version_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_status  text;
  v_deleted timestamptz;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'tariff versions are never hard-deleted' USING ERRCODE = 'TR008';
  END IF;
  IF current_setting('transaction_isolation') = 'repeatable read' THEN
    RAISE EXCEPTION 'tariff version writes cannot run under REPEATABLE READ' USING ERRCODE = 'TR010';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'DRAFT' OR NEW."deletedAt" IS NOT NULL OR NEW."lastEditorUserId" <> NEW."authorUserId" THEN
      RAISE EXCEPTION 'a tariff version must be created as a live DRAFT whose last editor is its author' USING ERRCODE = 'TR001';
    END IF;
    SELECT x."status"::text, x."deletedAt" INTO v_status, v_deleted FROM public."Tariff" x WHERE x."id" = NEW."tariffId" FOR SHARE;
    IF FOUND AND (v_status <> 'ACTIVE' OR v_deleted IS NOT NULL) THEN
      RAISE EXCEPTION 'the tariff is retired or deleted' USING ERRCODE = 'TR011';
    END IF;
    RETURN NEW;  -- (a missing tariff is left to the FK: 23503)
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."tariffId" <> OLD."tariffId" OR NEW."currency" <> OLD."currency"
     OR NEW."versionNo" <> OLD."versionNo" OR NEW."authorUserId" <> OLD."authorUserId"
     OR NEW."createdAt" <> OLD."createdAt" THEN
    RAISE EXCEPTION 'tariff version identity is immutable' USING ERRCODE = 'TR002';
  END IF;
  IF OLD."deletedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'a deleted tariff version cannot change' USING ERRCODE = 'TR003';
  END IF;
  IF OLD."status" = 'DRAFT' THEN
    IF NEW."status" = 'RETIRED' THEN
      RAISE EXCEPTION 'a DRAFT tariff version cannot be retired' USING ERRCODE = 'TR004';
    END IF;
    IF NEW."status" = 'PUBLISHED' THEN
      IF (NEW."effectiveFrom", NEW."ratingPolicyId", NEW."lastEditorUserId", NEW."deletedAt", NEW."retiredAt")
         IS DISTINCT FROM (OLD."effectiveFrom", OLD."ratingPolicyId", OLD."lastEditorUserId", OLD."deletedAt", OLD."retiredAt") THEN
        RAISE EXCEPTION 'the publishing update may change only status and approver' USING ERRCODE = 'TR013';
      END IF;
      SELECT x."status"::text, x."deletedAt" INTO v_status, v_deleted FROM public."Tariff" x WHERE x."id" = NEW."tariffId" FOR SHARE;
      IF v_status IS DISTINCT FROM 'ACTIVE' OR v_deleted IS NOT NULL THEN
        RAISE EXCEPTION 'the tariff is retired or deleted' USING ERRCODE = 'TR011';
      END IF;
      IF NEW."ratingPolicyId" IS NOT NULL THEN
        v_status := NULL;
        SELECT x."status"::text INTO v_status FROM public."RatingPolicy" x WHERE x."id" = NEW."ratingPolicyId" FOR SHARE;
        IF v_status IS DISTINCT FROM 'PUBLISHED' THEN
          RAISE EXCEPTION 'a version can only be published with a PUBLISHED rating policy' USING ERRCODE = 'TR005';
        END IF;
      END IF;
      IF NEW."effectiveFrom" < clock_timestamp() THEN
        RAISE EXCEPTION 'a version cannot be published with an effectiveFrom in the past' USING ERRCODE = 'TR006';
      END IF;
      -- Rate writers hold this row FOR NO KEY UPDATE until they commit, and this UPDATE holds it
      -- against them afterwards, so the checks below see every committed rate and no later one.
      IF NOT EXISTS (SELECT 1 FROM public."TariffRate" r WHERE r."versionId" = NEW."id" AND r."deletedAt" IS NULL) THEN
        RAISE EXCEPTION 'a version without a live rate cannot be published' USING ERRCODE = 'TR016';
      END IF;
      -- Maker-checker over every recorded edit (AGENT-12 N2): the approver is not the author, not
      -- the last editor, and neither created nor soft-deleted ANY rate of this version (live or
      -- deleted). Rates are replaced, never edited, so these stamps are the complete rate history.
      IF NEW."approverUserId" = NEW."authorUserId" OR NEW."approverUserId" = NEW."lastEditorUserId"
         OR EXISTS (SELECT 1 FROM public."TariffRate" r
                     WHERE r."versionId" = NEW."id"
                       AND (r."editorUserId" = NEW."approverUserId" OR r."deletedByUserId" = NEW."approverUserId")) THEN
        RAISE EXCEPTION 'the approver authored or edited this tariff version' USING ERRCODE = 'TR018';
      END IF;
      NEW."publishedAt" := clock_timestamp();  -- policy presence is a CHECK constraint
    END IF;
  ELSIF OLD."status" = 'PUBLISHED' AND NEW."status" = 'RETIRED' THEN
    IF (NEW."effectiveFrom", NEW."ratingPolicyId", NEW."lastEditorUserId", NEW."approverUserId", NEW."publishedAt", NEW."deletedAt")
       IS DISTINCT FROM (OLD."effectiveFrom", OLD."ratingPolicyId", OLD."lastEditorUserId", OLD."approverUserId", OLD."publishedAt", OLD."deletedAt") THEN
      RAISE EXCEPTION 'a published tariff version is immutable' USING ERRCODE = 'TR003';
    END IF;
    -- Fail closed: resolution takes the PUBLISHED version with the greatest effectiveFrom <= t, so
    -- withdrawing a version in effect would silently revert to an older price. Only a version that
    -- never took effect may be retired; one in effect is superseded by publishing a newer version.
    IF OLD."effectiveFrom" <= clock_timestamp() THEN
      RAISE EXCEPTION 'a version that has taken effect cannot be retired; publish a newer version' USING ERRCODE = 'TR015';
    END IF;
    NEW."retiredAt" := clock_timestamp();
  ELSIF NEW."status" = OLD."status" THEN
    RAISE EXCEPTION 'a % tariff version is immutable', OLD."status" USING ERRCODE = 'TR003';
  ELSE
    RAISE EXCEPTION 'tariff version transition % -> % is not allowed', OLD."status", NEW."status" USING ERRCODE = 'TR004';
  END IF;
  NEW."updatedAt" := clock_timestamp();
  RETURN NEW;
END
$fn$;

-- Rates are written only into a live DRAFT version, and are REPLACED, never edited: the only
-- UPDATE is the soft delete, which records its user (deletedByUserId). Every rate change is thus
-- stamped by user (creator or deleter) for the publish maker-checker check (TR018). The parent
-- row is locked FOR NO KEY UPDATE (conflicting with the publish UPDATE and serializing rate
-- writers of one version), and the acting user becomes the version's last editor.
CREATE FUNCTION "billing"."tariff_rate_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_status  text;
  v_deleted timestamptz;
  v_actor   uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'tariff rates are never hard-deleted' USING ERRCODE = 'TR008';
  END IF;
  IF current_setting('transaction_isolation') = 'repeatable read' THEN
    RAISE EXCEPTION 'tariff rate writes cannot run under REPEATABLE READ' USING ERRCODE = 'TR010';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."deletedAt" IS NOT NULL OR NEW."deletedByUserId" IS NOT NULL THEN
      RAISE EXCEPTION 'a tariff rate must be created live' USING ERRCODE = 'TR001';
    END IF;
    v_actor := NEW."editorUserId";
  ELSE
    IF NEW."id" <> OLD."id" OR NEW."versionId" <> OLD."versionId" OR NEW."currency" <> OLD."currency"
       OR NEW."editorUserId" <> OLD."editorUserId" OR NEW."createdAt" <> OLD."createdAt" THEN
      RAISE EXCEPTION 'tariff rate identity and editor are immutable' USING ERRCODE = 'TR002';
    END IF;
    IF OLD."deletedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'a deleted tariff rate cannot change' USING ERRCODE = 'TR003';
    END IF;
    v_actor := NEW."deletedByUserId";
  END IF;
  SELECT x."status"::text, x."deletedAt" INTO v_status, v_deleted
    FROM public."TariffVersion" x WHERE x."id" = NEW."versionId" FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN NEW;  -- (a missing version is left to the FK: 23503)
  END IF;
  IF v_status <> 'DRAFT' OR v_deleted IS NOT NULL THEN
    RAISE EXCEPTION 'rates can only change in a live DRAFT version' USING ERRCODE = 'TR007';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW."deletedAt" IS NULL OR NEW."deletedByUserId" IS NULL
       OR (NEW."direction", NEW."matchPrefix", NEW."destinationGroup", NEW."ratePerMinuteMicros", NEW."connectFeeMicros")
          IS DISTINCT FROM (OLD."direction", OLD."matchPrefix", OLD."destinationGroup", OLD."ratePerMinuteMicros", OLD."connectFeeMicros") THEN
      RAISE EXCEPTION 'a tariff rate is replaced, never edited: soft-delete it (with deletedByUserId) and insert a new one' USING ERRCODE = 'TR003';
    END IF;
    NEW."deletedAt" := clock_timestamp();
    NEW."updatedAt" := NEW."deletedAt";
  END IF;
  UPDATE public."TariffVersion" SET "lastEditorUserId" = v_actor
   WHERE "id" = NEW."versionId" AND "lastEditorUserId" IS DISTINCT FROM v_actor;
  RETURN NEW;
END
$fn$;

-- Non-overlap per billing account (design: "exclusion constraint or guarded insert"). An
-- EXCLUDE constraint on (uuid =, range &&) needs the btree_gist extension, which is not
-- installed (an infrastructure decision); the guard serializes writers per billing account
-- with a transaction advisory lock and then checks against committed rows. Under READ
-- COMMITTED that check sees every committed writer; SERIALIZABLE is protected by SSI;
-- REPEATABLE READ cannot see a concurrent writer's row, so it is refused (TR010).
-- History is never rewritten (TR014): an assignment starts at or after the decision time, its
-- end is never set or moved into the past, and one that has taken effect is ended, not deleted.
-- The tariff and the billing account are read FOR SHARE (conflicting with retire / soft delete /
-- account close): a CLOSED account gets no new assignment and no extension (TR017); ending or
-- shortening one stays possible. CLOSING accounts stay assignable (owner question).
CREATE FUNCTION "billing"."tariff_assignment_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_status  text;
  v_deleted timestamptz;
  v_now     timestamptz := clock_timestamp();
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'tariff assignments are never hard-deleted' USING ERRCODE = 'TR008';
  END IF;
  IF current_setting('transaction_isolation') = 'repeatable read' THEN
    RAISE EXCEPTION 'tariff assignments cannot be written under REPEATABLE READ' USING ERRCODE = 'TR010';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."deletedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'a tariff assignment must be created live' USING ERRCODE = 'TR001';
    END IF;
    IF NEW."effectiveFrom" < v_now THEN
      RAISE EXCEPTION 'a tariff assignment cannot start in the past' USING ERRCODE = 'TR014';
    END IF;
    SELECT x."status"::text, x."deletedAt" INTO v_status, v_deleted FROM public."Tariff" x WHERE x."id" = NEW."tariffId" FOR SHARE;
    IF FOUND AND (v_status <> 'ACTIVE' OR v_deleted IS NOT NULL) THEN
      RAISE EXCEPTION 'the tariff is retired or deleted' USING ERRCODE = 'TR011';
    END IF;
    v_status := NULL;
    SELECT b."status"::text INTO v_status FROM public."BillingAccount" b
     WHERE b."id" = NEW."billingAccountId" AND b."tenantId" = NEW."tenantId" FOR SHARE;
    IF v_status = 'CLOSED' THEN
      RAISE EXCEPTION 'a CLOSED billing account cannot be assigned a tariff' USING ERRCODE = 'TR017';
    END IF;
  ELSE
    IF NEW."id" <> OLD."id" OR NEW."tenantId" <> OLD."tenantId" OR NEW."billingAccountId" <> OLD."billingAccountId"
       OR NEW."tariffId" <> OLD."tariffId" OR NEW."effectiveFrom" <> OLD."effectiveFrom"
       OR NEW."createdByUserId" <> OLD."createdByUserId" OR NEW."createdAt" <> OLD."createdAt" THEN
      RAISE EXCEPTION 'tariff assignment identity and start are immutable' USING ERRCODE = 'TR002';
    END IF;
    IF OLD."deletedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'a deleted tariff assignment cannot change' USING ERRCODE = 'TR003';
    END IF;
    IF NEW."effectiveTo" IS DISTINCT FROM OLD."effectiveTo"
       AND ((OLD."effectiveTo" IS NOT NULL AND OLD."effectiveTo" < v_now)
            OR (NEW."effectiveTo" IS NOT NULL AND NEW."effectiveTo" < v_now)) THEN
      RAISE EXCEPTION 'an assignment end cannot be set to, or moved from, the past' USING ERRCODE = 'TR014';
    END IF;
    IF NEW."deletedAt" IS NOT NULL AND OLD."effectiveFrom" <= v_now THEN
      RAISE EXCEPTION 'an assignment that has taken effect is ended (effectiveTo), never deleted' USING ERRCODE = 'TR014';
    END IF;
    -- Extending (a later end, or removing the end) on a CLOSED account is a new commitment: refused.
    IF NEW."deletedAt" IS NULL AND OLD."effectiveTo" IS NOT NULL
       AND (NEW."effectiveTo" IS NULL OR NEW."effectiveTo" > OLD."effectiveTo") THEN
      v_status := NULL;
      SELECT b."status"::text INTO v_status FROM public."BillingAccount" b
       WHERE b."id" = NEW."billingAccountId" AND b."tenantId" = NEW."tenantId" FOR SHARE;
      IF v_status = 'CLOSED' THEN
        RAISE EXCEPTION 'an assignment of a CLOSED billing account cannot be extended' USING ERRCODE = 'TR017';
      END IF;
    END IF;
    NEW."updatedAt" := v_now;
  END IF;
  IF NEW."deletedAt" IS NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('telvyn.tariff_assignment:' || NEW."billingAccountId"::text, 0));
    IF EXISTS (SELECT 1 FROM public."TariffAssignment" a
                WHERE a."billingAccountId" = NEW."billingAccountId" AND a."deletedAt" IS NULL AND a."id" <> NEW."id"
                  AND tstzrange(a."effectiveFrom", a."effectiveTo", '[)') && tstzrange(NEW."effectiveFrom", NEW."effectiveTo", '[)')) THEN
      RAISE EXCEPTION 'the billing account already has a tariff assignment in this period' USING ERRCODE = 'TR009';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;

-- TRUNCATE bypasses the row guards (no TR008, no history rules), so it is refused for every
-- role, the owner included (AGENT-12 N3; the BL011 / FA003 / FG091 pattern). The single,
-- test-only exception follows the FG095 precedent: it needs BOTH the admin-set DATABASE marker
-- telvyn.e2e_instance (ALTER DATABASE, read from pg_db_role_setting - never from the session;
-- only the approved disposable E2E instances carry it, production never does) AND a
-- transaction-local opt-in (SET LOCAL telvyn.tariff_e2e_cleanup = 'on'). Only the table owner
-- holds TRUNCATE at all; runtime identities have no privilege on these tables.
CREATE FUNCTION "billing"."tariff_truncate_guard"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF coalesce(current_setting('telvyn.tariff_e2e_cleanup', true), '') = 'on'
     AND EXISTS (SELECT 1 FROM pg_catalog.pg_db_role_setting s
                   JOIN pg_catalog.pg_database d ON d.oid = s.setdatabase
                  CROSS JOIN LATERAL unnest(s.setconfig) c
                  WHERE d.datname = current_database() AND s.setrole = 0 AND c LIKE 'telvyn.e2e_instance=_%') THEN
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'tariff tables are never truncated (%)', TG_TABLE_NAME USING ERRCODE = 'TR019';
END
$fn$;

CREATE TRIGGER "rating_policy_guard" BEFORE INSERT OR UPDATE OR DELETE ON "RatingPolicy"
  FOR EACH ROW EXECUTE FUNCTION "billing"."rating_policy_guard"();
CREATE TRIGGER "tariff_guard" BEFORE INSERT OR UPDATE OR DELETE ON "Tariff"
  FOR EACH ROW EXECUTE FUNCTION "billing"."tariff_guard"();
CREATE TRIGGER "tariff_version_guard" BEFORE INSERT OR UPDATE OR DELETE ON "TariffVersion"
  FOR EACH ROW EXECUTE FUNCTION "billing"."tariff_version_guard"();
CREATE TRIGGER "tariff_rate_guard" BEFORE INSERT OR UPDATE OR DELETE ON "TariffRate"
  FOR EACH ROW EXECUTE FUNCTION "billing"."tariff_rate_guard"();
CREATE TRIGGER "tariff_assignment_guard" BEFORE INSERT OR UPDATE OR DELETE ON "TariffAssignment"
  FOR EACH ROW EXECUTE FUNCTION "billing"."tariff_assignment_guard"();
CREATE TRIGGER "tariff_truncate_guard" BEFORE TRUNCATE ON "RatingPolicy"
  FOR EACH STATEMENT EXECUTE FUNCTION "billing"."tariff_truncate_guard"();
CREATE TRIGGER "tariff_truncate_guard" BEFORE TRUNCATE ON "Tariff"
  FOR EACH STATEMENT EXECUTE FUNCTION "billing"."tariff_truncate_guard"();
CREATE TRIGGER "tariff_truncate_guard" BEFORE TRUNCATE ON "TariffVersion"
  FOR EACH STATEMENT EXECUTE FUNCTION "billing"."tariff_truncate_guard"();
CREATE TRIGGER "tariff_truncate_guard" BEFORE TRUNCATE ON "TariffRate"
  FOR EACH STATEMENT EXECUTE FUNCTION "billing"."tariff_truncate_guard"();
CREATE TRIGGER "tariff_truncate_guard" BEFORE TRUNCATE ON "TariffAssignment"
  FOR EACH STATEMENT EXECUTE FUNCTION "billing"."tariff_truncate_guard"();

REVOKE ALL ON FUNCTION "billing"."rating_policy_guard"() FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."tariff_guard"() FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."tariff_version_guard"() FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."tariff_rate_guard"() FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."tariff_assignment_guard"() FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."tariff_truncate_guard"() FROM PUBLIC;

-- ============================ D. least privilege ==============================
-- No runtime identity holds anything on the tariff tables in this slice (the grant scripts
-- exclude them from their generic loop and revoke as well).
REVOKE ALL ON "RatingPolicy", "Tariff", "TariffVersion", "TariffRate", "TariffAssignment" FROM PUBLIC;
REVOKE ALL ON "RatingPolicy", "Tariff", "TariffVersion", "TariffRate", "TariffAssignment" FROM telvyn_app;
REVOKE ALL ON "RatingPolicy", "Tariff", "TariffVersion", "TariffRate", "TariffAssignment" FROM telvyn_authn;
REVOKE ALL ON "RatingPolicy", "Tariff", "TariffVersion", "TariffRate", "TariffAssignment" FROM telvyn_finance;

-- ============================ E. assertions ====================================
DO $$
DECLARE
  v_t   text;
  v_txt text;
  v     bigint;
BEGIN
  FOREACH v_t IN ARRAY ARRAY['RatingPolicy', 'Tariff', 'TariffVersion', 'TariffRate', 'TariffAssignment'] LOOP
    -- Owned by the migration role; no ACL entry for anyone else.
    IF NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = format('public.%I', v_t)::regclass
                     AND pg_get_userbyid(c.relowner) = current_user) THEN
      RAISE EXCEPTION 'ASSERT: % must be owned by %', v_t, current_user;
    END IF;
    SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',') INTO v_txt
      FROM pg_class c, aclexplode(c.relacl) a
     WHERE c.oid = format('public.%I', v_t)::regclass AND a.grantee <> c.relowner;
    IF v_txt IS NOT NULL THEN
      RAISE EXCEPTION 'ASSERT: % grants privileges to %', v_t, v_txt;
    END IF;
    IF EXISTS (SELECT 1 FROM unnest(ARRAY['telvyn_app', 'telvyn_authn', 'telvyn_finance']) r(who)
                WHERE has_any_column_privilege(r.who, format('public.%I', v_t), 'SELECT')
                   OR has_any_column_privilege(r.who, format('public.%I', v_t), 'INSERT')
                   OR has_any_column_privilege(r.who, format('public.%I', v_t), 'UPDATE')
                   OR has_table_privilege(r.who, format('public.%I', v_t), 'DELETE')
                   OR has_table_privilege(r.who, format('public.%I', v_t), 'TRUNCATE')) THEN
      RAISE EXCEPTION 'ASSERT: a runtime identity holds a privilege on %', v_t;
    END IF;
    -- Value-free: only id / status / createdAt / updatedAt carry a column default.
    SELECT string_agg(a.attname, ',') INTO v_txt
      FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE a.attrelid = format('public.%I', v_t)::regclass AND NOT a.attisdropped
       AND a.attname NOT IN ('id', 'status', 'createdAt', 'updatedAt');
    IF v_txt IS NOT NULL THEN
      RAISE EXCEPTION 'ASSERT: %.% has a column default (no value may be implied)', v_t, v_txt;
    END IF;
    -- No seed, no default tariff (Q14).
    EXECUTE format('SELECT count(*) FROM public.%I', v_t) INTO v;
    IF v <> 0 THEN
      RAISE EXCEPTION 'ASSERT: % holds % row(s); the tariff foundation is value-free', v_t, v;
    END IF;
  END LOOP;

  FOREACH v_t IN ARRAY ARRAY['rating_policy_guard', 'tariff_guard', 'tariff_version_guard', 'tariff_rate_guard',
                             'tariff_assignment_guard', 'tariff_truncate_guard'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure(format('billing.%I()', v_t))
                     AND NOT p.prosecdef AND p.prorettype = 'trigger'::regtype AND p.proacl IS NOT NULL
                     AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'ASSERT: billing.% must be an INVOKER trigger function with a pinned search_path and no default ACL', v_t;
    END IF;
    IF has_function_privilege('public', format('billing.%I()', v_t), 'EXECUTE') THEN
      RAISE EXCEPTION 'ASSERT: PUBLIC may execute billing.%', v_t;
    END IF;
  END LOOP;
  SELECT count(*) INTO v FROM pg_trigger g
   WHERE g.tgname IN ('rating_policy_guard', 'tariff_guard', 'tariff_version_guard', 'tariff_rate_guard', 'tariff_assignment_guard')
     AND g.tgenabled = 'O' AND NOT g.tgisinternal
     AND g.tgrelid IN ('public."RatingPolicy"'::regclass, 'public."Tariff"'::regclass, 'public."TariffVersion"'::regclass,
                       'public."TariffRate"'::regclass, 'public."TariffAssignment"'::regclass);
  IF v <> 5 THEN
    RAISE EXCEPTION 'ASSERT: expected 5 enabled tariff guard triggers, found %', v;
  END IF;
  -- BEFORE TRUNCATE FOR EACH STATEMENT (tgtype 34) on every tariff table.
  SELECT count(*) INTO v FROM pg_trigger g
   WHERE g.tgname = 'tariff_truncate_guard' AND g.tgenabled = 'O' AND NOT g.tgisinternal AND g.tgtype = 34
     AND g.tgfoid = 'billing.tariff_truncate_guard()'::regprocedure
     AND g.tgrelid IN ('public."RatingPolicy"'::regclass, 'public."Tariff"'::regclass, 'public."TariffVersion"'::regclass,
                       'public."TariffRate"'::regclass, 'public."TariffAssignment"'::regclass);
  IF v <> 5 THEN
    RAISE EXCEPTION 'ASSERT: expected 5 enabled tariff TRUNCATE guard triggers, found %', v;
  END IF;

  -- Inert: no permission or catalogue operation for tariffs exists.
  IF EXISTS (SELECT 1 FROM public."Permission" p WHERE p."key" LIKE 'tariff.%')
     OR EXISTS (SELECT 1 FROM public."FinancialOperation" o WHERE o."key" LIKE 'tariff%' OR o."key" LIKE 'usage%') THEN
    RAISE EXCEPTION 'ASSERT: a tariff permission or financial operation exists (none is authorized)';
  END IF;
END
$$;
