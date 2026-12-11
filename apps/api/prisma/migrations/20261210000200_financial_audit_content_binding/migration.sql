-- =============================================================================
-- Phase 13-3F / WS-A — RR-2-AUD-META: financial audit content completeness
-- (ADR-0026 F15 residual; ADR-0023 trust boundary; FINANCIAL_FOUNDATION_ACCEPTANCE R11).
--
-- Before: FA007 bound every ALLOWED billing_account.provision / .transition row to a
-- real same-transaction change, actor and tenant, but the financial identity
-- (telvyn_finance) still composed the row's content (permission, reason, before / after,
-- details, step-up grant, network fields) and could write ALLOWED rows under any other
-- operation name.
--
-- After:
--   FA008 (BEFORE INSERT, SECURITY INVOKER, owner telvyn_migrator)
--     * telvyn_finance may write ALLOWED rows ONLY for billing_account.provision,
--       billing_account.transition and ledger_context.mint (its whole ALLOWED catalogue;
--       prepaid.funding.* / bank_recon.* were already definer-only, FA006);
--     * telvyn_finance never writes ipAddress / userAgent (writer rule O6 now enforced
--       by the database, for ALLOWED and DENIED rows).
--   FA009 (deferred constraint trigger, SECURITY DEFINER, owner telvyn_ledger_fn) — every
--   ALLOWED row of those three operations, whoever writes it, must equal the change:
--     * provision: permission billing.account.provision, reason ACCOUNT_PROVISIONED, no
--       before, `after` = the account (number, currency, mode, status, default flag,
--       label, its customer_funds ledger account), details = {fingerprintVersion v1};
--     * transition: permission = the edge's permission, reason = the transition's reason,
--       before / after = the transition's statuses (+ account number), details =
--       {transitionId, fingerprintVersion v1};
--     * provision / transition: the step-up grant is the actor's own grant for that
--       purpose, consumed in this transaction;
--     * mint: the same-transaction LedgerPostingAuthorization named in details binds the
--       actor, tenants, billing account, step-up grant, operation, currency and ledger
--       account count; permission = the operation's catalogue permission; one row per
--       authorization;
--     * no ledgerTransactionId on any of them.
--
-- Residual (documented, not closable in the database): correlationId is free text chosen
-- by the caller (it is only a correlation hint); the details.accountStatus of a mint row is
-- range-checked, not bound (the account may legitimately change later in the transaction).
--
-- No row, grant or existing function is changed. Additive. Runs as telvyn_migrator inside
-- the migration window (scripts/db/ledger-migration-pre.sql).
-- =============================================================================

DO $$
BEGIN
  IF NOT pg_has_role(current_user, 'telvyn_ledger_fn', 'SET') THEN
    RAISE EXCEPTION 'migration window not open - run scripts/db/ledger-migration-pre.sql first';
  END IF;
  IF to_regprocedure('billing.financial_audit_change_bound()') IS NULL
     OR to_regprocedure('billing.billing_account_edge_permission("BillingAccountStatus","BillingAccountStatus")') IS NULL
     OR to_regprocedure('billing.financial_audit_finance_allowlist()') IS NOT NULL
     OR to_regprocedure('billing.financial_audit_content_bound()') IS NOT NULL THEN
    RAISE EXCEPTION 'migration order is broken';
  END IF;
  -- Existing ALLOWED rows already satisfy the new rules (proved here so the triggers never
  -- describe history they would have refused).
  IF EXISTS (SELECT 1 FROM public."FinancialAuditEvent" e
              WHERE e."decision" = 'ALLOWED'::public."FinancialAuditDecision"
                AND e."operation" IN ('billing_account.provision', 'billing_account.transition', 'ledger_context.mint')
                AND (e."ipAddress" IS NOT NULL OR e."userAgent" IS NOT NULL OR e."ledgerTransactionId" IS NOT NULL)) THEN
    RAISE EXCEPTION 'existing provision / transition / mint audit rows carry network data or a ledger transaction';
  END IF;
END
$$;

-- ============================ FA008: finance allow-list =======================
CREATE FUNCTION "billing"."financial_audit_finance_allowlist"()
  RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF current_user = 'telvyn_finance' THEN
    IF NEW."ipAddress" IS NOT NULL OR NEW."userAgent" IS NOT NULL THEN
      RAISE EXCEPTION 'the financial service records no network data in financial audit' USING ERRCODE = 'FA008';
    END IF;
    IF NEW."decision" = 'ALLOWED'::public."FinancialAuditDecision"
       AND NEW."operation" NOT IN ('billing_account.provision', 'billing_account.transition', 'ledger_context.mint') THEN
      RAISE EXCEPTION 'the financial service may not record ALLOWED %', NEW."operation" USING ERRCODE = 'FA008';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION "billing"."financial_audit_finance_allowlist"() FROM PUBLIC;
CREATE TRIGGER "financial_audit_finance_allowlist" BEFORE INSERT ON public."FinancialAuditEvent"
  FOR EACH ROW EXECUTE FUNCTION "billing"."financial_audit_finance_allowlist"();

-- ============================ FA009: content bound to the change ==============
GRANT CREATE ON SCHEMA "billing" TO telvyn_ledger_fn;
SET LOCAL ROLE telvyn_ledger_fn;

CREATE FUNCTION "billing"."financial_audit_content_bound"()
  RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_ok boolean := false;
  v_auth uuid;
BEGIN
  IF NEW."decision" <> 'ALLOWED'::public."FinancialAuditDecision"
     OR NEW."operation" NOT IN ('billing_account.provision', 'billing_account.transition', 'ledger_context.mint') THEN
    RETURN NULL;
  END IF;
  IF NEW."ledgerTransactionId" IS NOT NULL THEN
    RAISE EXCEPTION 'an ALLOWED % audit row names no ledger transaction', NEW."operation" USING ERRCODE = 'FA009';
  END IF;

  IF NEW."operation" IN ('billing_account.provision', 'billing_account.transition') THEN
    -- The actor's own step-up grant for this purpose, consumed in this transaction.
    IF NOT EXISTS (SELECT 1 FROM public."StepUpGrant" g
                    WHERE g."id" = NEW."stepUpGrantId" AND g."userId" = NEW."actorUserId"
                      AND g."tenantId" = NEW."actorTenantId" AND g."purpose" = NEW."operation"
                      AND g."consumedAt" = transaction_timestamp()) THEN
      RAISE EXCEPTION 'an ALLOWED % audit row must name the step-up grant consumed for it', NEW."operation" USING ERRCODE = 'FA009';
    END IF;
  END IF;

  IF NEW."operation" = 'billing_account.provision' THEN
    SELECT NEW."permission" = 'billing.account.provision'
       AND NEW."reasonCode" = 'ACCOUNT_PROVISIONED'
       AND NEW."before" IS NULL
       AND NEW."details" = jsonb_build_object('fingerprintVersion', 'v1')
       AND NEW."after" = jsonb_build_object(
             'accountNumber', b."accountNumber", 'currency', b."currency"::text, 'mode', b."mode"::text,
             'status', 'ACTIVE', 'isDefault', b."isDefault", 'label', b."label",
             'ledgerAccountId', l."id"::text, 'ledgerTaxonomy', 'customer_funds')
      INTO v_ok
      FROM public."BillingAccount" b
      JOIN public."LedgerAccount" l ON l."billingAccountId" = b."id" AND l."code" = 'customer_funds:' || b."accountNumber"
     WHERE b."id" = NEW."billingAccountId" AND b."tenantId" = NEW."tenantId";
  ELSIF NEW."operation" = 'billing_account.transition' THEN
    SELECT NEW."permission" = "billing"."billing_account_edge_permission"(t."fromStatus", t."toStatus")
       AND NEW."reasonCode" = t."reasonCode"
       AND NEW."before" = jsonb_build_object('status', t."fromStatus"::text)
       AND NEW."after" = jsonb_build_object('status', t."toStatus"::text, 'accountNumber', b."accountNumber")
       AND NEW."details" = jsonb_build_object('transitionId', t."id"::text, 'fingerprintVersion', 'v1')
      INTO v_ok
      FROM public."BillingAccountTransition" t
      JOIN public."BillingAccount" b ON b."id" = t."billingAccountId"
     WHERE t."billingAccountId" = NEW."billingAccountId" AND t."tenantId" = NEW."tenantId"
       AND t."idempotencyKey" = NEW."idempotencyKey" AND t."createdAt" = transaction_timestamp();
  ELSE
    IF jsonb_typeof(NEW."details") <> 'object'
       OR (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(NEW."details") AS k)
          IS DISTINCT FROM ARRAY['accountStatus', 'authorizationId', 'currency', 'ledgerAccountCount', 'operation']
       OR NEW."details" ->> 'authorizationId' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR NEW."details" ->> 'accountStatus' NOT IN ('ACTIVE', 'SUSPENDED', 'CLOSING')
       OR jsonb_typeof(NEW."details" -> 'ledgerAccountCount') <> 'number' THEN
      RAISE EXCEPTION 'an ALLOWED ledger_context.mint audit row has malformed details' USING ERRCODE = 'FA009';
    END IF;
    v_auth := (NEW."details" ->> 'authorizationId')::uuid;
    SELECT NEW."permission" = o."permission"
       AND NEW."reasonCode" = 'LEDGER_CONTEXT_MINTED'
       AND NEW."before" IS NULL AND NEW."after" IS NULL
       AND a."actorUserId" = NEW."actorUserId" AND a."actorTenantId" = NEW."actorTenantId"
       AND a."tenantId" = NEW."tenantId"
       AND a."billingAccountId" IS NOT DISTINCT FROM NEW."billingAccountId"
       AND a."stepUpGrantId" IS NOT DISTINCT FROM NEW."stepUpGrantId"
       AND NEW."details" ->> 'operation' = a."operation"
       AND NEW."details" ->> 'currency' = a."currency"::text
       AND (NEW."details" ->> 'ledgerAccountCount')::numeric = cardinality(a."ledgerAccountIds")
      INTO v_ok
      FROM public."LedgerPostingAuthorization" a
      JOIN public."FinancialOperation" o ON o."key" = a."operation"
     WHERE a."id" = v_auth AND a."createdAt" = transaction_timestamp();
    IF v_ok AND (SELECT count(*) FROM public."FinancialAuditEvent" e
                  WHERE e."billingAccountId" IS NOT DISTINCT FROM NEW."billingAccountId"
                    AND e."createdAt" = transaction_timestamp() AND e."operation" = 'ledger_context.mint'
                    AND e."decision" = 'ALLOWED'::public."FinancialAuditDecision"
                    AND e."details" ->> 'authorizationId' = v_auth::text) <> 1 THEN
      v_ok := false;
    END IF;
  END IF;

  IF v_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'an ALLOWED % audit row must describe its change exactly (content binding)', NEW."operation"
      USING ERRCODE = 'FA009';
  END IF;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION "billing"."financial_audit_content_bound"() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "billing"."financial_audit_content_bound"() TO telvyn_migrator;

RESET ROLE;
REVOKE CREATE ON SCHEMA "billing" FROM telvyn_ledger_fn;

CREATE CONSTRAINT TRIGGER "financial_audit_content_bound" AFTER INSERT ON public."FinancialAuditEvent"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "billing"."financial_audit_content_bound"();

-- ============================ assertions =======================================
DO $$
DECLARE v_txt text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'billing.financial_audit_content_bound()'::regprocedure
                   AND p.prosecdef AND p.proowner = 'telvyn_ledger_fn'::regrole
                   AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig)) THEN
    RAISE EXCEPTION 'ASSERT: financial_audit_content_bound must be a hardened definer owned by telvyn_ledger_fn';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'billing.financial_audit_finance_allowlist()'::regprocedure
                   AND NOT p.prosecdef AND p.proowner = 'telvyn_migrator'::regrole
                   AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig)) THEN
    RAISE EXCEPTION 'ASSERT: financial_audit_finance_allowlist must be a hardened invoker function owned by telvyn_migrator';
  END IF;
  FOREACH v_txt IN ARRAY ARRAY['telvyn_app', 'telvyn_authn', 'telvyn_finance', 'public'] LOOP
    IF has_function_privilege(v_txt, 'billing.financial_audit_content_bound()', 'EXECUTE')
       OR has_function_privilege(v_txt, 'billing.financial_audit_finance_allowlist()', 'EXECUTE') THEN
      RAISE EXCEPTION 'ASSERT: % may execute an audit trigger function', v_txt;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'financial_audit_content_bound'
                   AND tgrelid = 'public."FinancialAuditEvent"'::regclass AND tgdeferrable AND tginitdeferred AND tgenabled = 'O')
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'financial_audit_finance_allowlist'
                      AND tgrelid = 'public."FinancialAuditEvent"'::regclass AND (tgtype & 7) = 7 AND tgenabled = 'O') THEN
    RAISE EXCEPTION 'ASSERT: FA008 / FA009 triggers missing';
  END IF;
END
$$;
