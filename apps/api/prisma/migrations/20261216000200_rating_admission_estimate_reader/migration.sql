-- =============================================================================
-- Step 14 slice 4 - server-computed admission estimate: the narrow read path
-- (ADR-0033 Proposed; owner rules Q2 / Q14 of 2026-12-19; owner authorization
-- 2026-12-22 "Authorize, default-off"). Design: docs/telecom/RESERVATION-RENEWAL-DESIGN.md
-- §12 row 4, docs/telecom/CUSTOMER-SELL-TARIFF-FOUNDATION.md §4 / §6.
--
-- Adds ONE read-only SECURITY DEFINER function,
--   billing.rating_admission_resolve(tenant uuid, destination digits text, direction "TariffDirection")
-- that resolves, at the database's own transaction time (now()), the chain
--   tenant -> its single ACTIVE default BillingAccount -> the live TariffAssignment containing t
--   -> the Tariff -> the PUBLISHED TariffVersion with the greatest effectiveFrom <= t
--   -> its RatingPolicy -> the longest live TariffRate prefix of the destination (exact preferred,
--   the LCR 12J-8 rule; the candidate prefixes are probed through the live unique index)
-- and returns exactly one row with what it found (NULL from the first missing link on). It
-- decides nothing: the pure TypeScript estimator (apps/api/src/rating/admission-estimate.ts)
-- turns the row into Money or a fail-closed DENY reason. Being STABLE, every query in it reads
-- the calling statement's snapshot, so the chain is consistent.
--
-- VALUE-FREE: no row is inserted, no price / currency / increment / rounding / window / cap is
-- chosen or defaulted. With no tariff rows anywhere (the state on main), every call resolves to
-- "no assignment" -> no_tariff_assigned; the caller's rollout switch RATING_ADMISSION_MODE
-- defaults to off, where this function is never called.
--
-- Least privilege:
--   - owner telvyn_ledger_fn (NOLOGIN definer owner of the billing readers), pinned
--     search_path, no jit setting (R15 restricts jit=off to the reconciliation readers);
--   - telvyn_ledger_fn gets column-level SELECT on exactly the tariff columns the resolution
--     reads (no author / editor / approver columns, no write); its existing BillingAccount
--     column reads (id, tenantId, currency, status, isDefault) are reused unchanged;
--   - EXECUTE to telvyn_app only (the call-authorization path); telvyn_authn, telvyn_finance
--     and PUBLIC get nothing; no runtime identity gains any table privilege (the tariff tables
--     stay 42501 for all three).
-- Runs as telvyn_migrator inside the migration window (scripts/db/ledger-migration-pre.sql).
-- Never edits migration 55 or 56.
-- Rollback: previous release + a forward migration dropping the function and revoking the
-- column grants (nothing references either; no data).
-- =============================================================================

DO $$
BEGIN
  IF NOT pg_has_role(current_user, 'telvyn_ledger_fn', 'SET') THEN
    RAISE EXCEPTION 'migration window not open - run scripts/db/ledger-migration-pre.sql first';
  END IF;
  IF to_regclass('public."TariffAssignment"') IS NULL OR to_regtype('public."TariffDirection"') IS NULL
     OR to_regprocedure('billing.tariff_truncate_guard()') IS NULL THEN
    RAISE EXCEPTION 'migration order is broken (20261216000100_customer_tariff_foundation must run first)';
  END IF;
  IF to_regprocedure('billing.rating_admission_resolve(uuid,text,"TariffDirection")') IS NOT NULL THEN
    RAISE EXCEPTION 'billing.rating_admission_resolve already exists';
  END IF;
END
$$;

-- Read-only, column-scoped reads for the definer owner (the table owner telvyn_migrator grants).
GRANT SELECT ("id", "tenantId", "billingAccountId", "tariffId", "effectiveFrom", "effectiveTo", "deletedAt")
  ON "TariffAssignment" TO telvyn_ledger_fn;
GRANT SELECT ("id", "currency", "status", "deletedAt") ON "Tariff" TO telvyn_ledger_fn;
GRANT SELECT ("id", "tariffId", "status", "effectiveFrom", "ratingPolicyId", "deletedAt")
  ON "TariffVersion" TO telvyn_ledger_fn;
GRANT SELECT ("id", "status", "minimumBilledSeconds", "initialIncrementSeconds", "subsequentIncrementSeconds", "deletedAt")
  ON "RatingPolicy" TO telvyn_ledger_fn;
GRANT SELECT ("versionId", "direction", "matchPrefix", "ratePerMinuteMicros", "connectFeeMicros", "deletedAt")
  ON "TariffRate" TO telvyn_ledger_fn;

GRANT CREATE ON SCHEMA "billing" TO telvyn_ledger_fn;
SET LOCAL ROLE telvyn_ledger_fn;

CREATE FUNCTION "billing"."rating_admission_resolve"(p_tenant_id uuid, p_destination_digits text, p_direction public."TariffDirection")
  RETURNS TABLE (resolved_at timestamptz, default_account_count integer,
                 billing_account_id uuid, billing_account_currency public."Currency",
                 tariff_id uuid, tariff_currency public."Currency", tariff_usable boolean,
                 tariff_version_id uuid,
                 rating_policy_id uuid, rating_policy_status text, minimum_billed_seconds integer,
                 initial_increment_seconds integer, subsequent_increment_seconds integer,
                 matched_prefix text, rate_per_minute_micros bigint, connect_fee_micros bigint)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_t        timestamptz := now();
  v_prefixes text[];
BEGIN
  IF p_tenant_id IS NULL OR p_direction IS NULL THEN
    RAISE EXCEPTION 'rating resolve: tenant and direction are required' USING ERRCODE = 'RA001';
  END IF;
  IF p_destination_digits IS NULL OR p_destination_digits !~ '^[0-9]{1,15}$' THEN
    RAISE EXCEPTION 'rating resolve: destination must be 1-15 E.164 digits' USING ERRCODE = 'RA002';
  END IF;
  resolved_at := v_t;

  -- 1. The tenant's ACTIVE default billing account. A default is unique per (tenant, currency)
  --    (BillingAccount_tenantId_currency_default_key), so a multi-currency tenant can have several;
  --    choosing one would be a currency rule (OD-C10, undecided): only exactly one resolves.
  SELECT count(*)::integer INTO default_account_count
    FROM public."BillingAccount" b
   WHERE b."tenantId" = p_tenant_id AND b."isDefault" AND b."status" = 'ACTIVE';
  IF default_account_count <> 1 THEN RETURN NEXT; RETURN; END IF;
  SELECT b."id", b."currency" INTO billing_account_id, billing_account_currency
    FROM public."BillingAccount" b
   WHERE b."tenantId" = p_tenant_id AND b."isDefault" AND b."status" = 'ACTIVE';

  -- 2. The live assignment whose [effectiveFrom, effectiveTo) contains t (non-overlapping: TR009).
  SELECT a."tariffId" INTO tariff_id
    FROM public."TariffAssignment" a
   WHERE a."billingAccountId" = billing_account_id AND a."tenantId" = p_tenant_id AND a."deletedAt" IS NULL
     AND a."effectiveFrom" <= v_t AND (a."effectiveTo" IS NULL OR a."effectiveTo" > v_t)
   ORDER BY a."effectiveFrom" DESC
   LIMIT 1;
  IF tariff_id IS NULL THEN RETURN NEXT; RETURN; END IF;

  -- 3. The tariff (one currency; usable = ACTIVE and not soft-deleted).
  SELECT x."currency", (x."status" = 'ACTIVE' AND x."deletedAt" IS NULL) INTO tariff_currency, tariff_usable
    FROM public."Tariff" x WHERE x."id" = tariff_id;
  IF NOT coalesce(tariff_usable, false) THEN RETURN NEXT; RETURN; END IF;

  -- 4. The PUBLISHED version with the greatest effectiveFrom <= t (DRAFT, RETIRED and future
  --    versions never price a call).
  SELECT v."id", v."ratingPolicyId" INTO tariff_version_id, rating_policy_id
    FROM public."TariffVersion" v
   WHERE v."tariffId" = tariff_id AND v."status" = 'PUBLISHED' AND v."deletedAt" IS NULL AND v."effectiveFrom" <= v_t
   ORDER BY v."effectiveFrom" DESC
   LIMIT 1;
  IF tariff_version_id IS NULL THEN RETURN NEXT; RETURN; END IF;

  -- 5. The pinned rating policy (status and the increment parameters as data; no value chosen here).
  SELECT p."status"::text, p."minimumBilledSeconds", p."initialIncrementSeconds", p."subsequentIncrementSeconds"
    INTO rating_policy_status, minimum_billed_seconds, initial_increment_seconds, subsequent_increment_seconds
    FROM public."RatingPolicy" p WHERE p."id" = rating_policy_id AND p."deletedAt" IS NULL;

  -- 6. Longest live prefix for the direction (exact preferred = longest). Every candidate prefix of
  --    the destination is probed through TariffRate_versionId_direction_matchPrefix_live_key.
  SELECT array_agg(left(p_destination_digits, n)) INTO v_prefixes
    FROM generate_series(1, length(p_destination_digits)) AS g(n);
  SELECT r."matchPrefix", r."ratePerMinuteMicros", r."connectFeeMicros"
    INTO matched_prefix, rate_per_minute_micros, connect_fee_micros
    FROM public."TariffRate" r
   WHERE r."versionId" = tariff_version_id AND r."direction" = p_direction AND r."deletedAt" IS NULL
     AND r."matchPrefix" = ANY (v_prefixes)
   ORDER BY length(r."matchPrefix") DESC
   LIMIT 1;
  RETURN NEXT;
END
$fn$;
REVOKE ALL ON FUNCTION "billing"."rating_admission_resolve"(uuid, text, public."TariffDirection") FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "billing"."rating_admission_resolve"(uuid, text, public."TariffDirection") TO telvyn_app;

RESET ROLE;
REVOKE CREATE ON SCHEMA "billing" FROM telvyn_ledger_fn;

-- ============================ assertions ======================================
DO $$
DECLARE
  v_txt text;
  v_t   text;
BEGIN
  SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
    FROM pg_proc p, aclexplode(p.proacl) a
   WHERE p.oid = 'billing.rating_admission_resolve(uuid,text,"TariffDirection")'::regprocedure AND a.privilege_type = 'EXECUTE';
  IF v_txt IS DISTINCT FROM 'telvyn_app,telvyn_ledger_fn' THEN
    RAISE EXCEPTION 'ASSERT: rating_admission_resolve EXECUTE grantees: %', coalesce(v_txt, '<none>');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'billing.rating_admission_resolve(uuid,text,"TariffDirection")'::regprocedure
                   AND p.prosecdef AND p.provolatile = 's' AND pg_get_userbyid(p.proowner) = 'telvyn_ledger_fn'
                   AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']) THEN
    RAISE EXCEPTION 'ASSERT: rating_admission_resolve must be a STABLE hardened definer owned by telvyn_ledger_fn';
  END IF;
  IF has_function_privilege('telvyn_finance', 'billing.rating_admission_resolve(uuid,text,"TariffDirection")'::regprocedure, 'EXECUTE')
     OR has_function_privilege('telvyn_authn', 'billing.rating_admission_resolve(uuid,text,"TariffDirection")'::regprocedure, 'EXECUTE') THEN
    RAISE EXCEPTION 'ASSERT: only telvyn_app may execute rating_admission_resolve';
  END IF;
  IF has_schema_privilege('telvyn_ledger_fn', 'billing', 'CREATE') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_ledger_fn must not keep CREATE on billing';
  END IF;
  FOREACH v_t IN ARRAY ARRAY['RatingPolicy', 'Tariff', 'TariffVersion', 'TariffRate', 'TariffAssignment'] LOOP
    -- The definer owner reads columns only: no table-level privilege, no write of any kind.
    IF has_table_privilege('telvyn_ledger_fn', format('public.%I', v_t), 'SELECT')
       OR has_any_column_privilege('telvyn_ledger_fn', format('public.%I', v_t), 'INSERT')
       OR has_any_column_privilege('telvyn_ledger_fn', format('public.%I', v_t), 'UPDATE')
       OR has_table_privilege('telvyn_ledger_fn', format('public.%I', v_t), 'DELETE')
       OR has_table_privilege('telvyn_ledger_fn', format('public.%I', v_t), 'TRUNCATE') THEN
      RAISE EXCEPTION 'ASSERT: telvyn_ledger_fn must hold only column-level SELECT on %', v_t;
    END IF;
    -- No runtime identity gains anything on the tariff tables.
    IF EXISTS (SELECT 1 FROM unnest(ARRAY['telvyn_app', 'telvyn_authn', 'telvyn_finance']) r(who)
                WHERE has_any_column_privilege(r.who, format('public.%I', v_t), 'SELECT')
                   OR has_any_column_privilege(r.who, format('public.%I', v_t), 'INSERT')
                   OR has_any_column_privilege(r.who, format('public.%I', v_t), 'UPDATE')
                   OR has_table_privilege(r.who, format('public.%I', v_t), 'DELETE')
                   OR has_table_privilege(r.who, format('public.%I', v_t), 'TRUNCATE')) THEN
      RAISE EXCEPTION 'ASSERT: a runtime identity holds a privilege on %', v_t;
    END IF;
  END LOOP;
END
$$;
