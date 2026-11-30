-- Phase 13-2B S8 — restricted financial metadata reads (ADR-0022 Amendment 5
-- BA-01 / BA-12 / BA-13, Amendment 7).
--
-- Additive only: functions, grants. No table, column or data change.
--
--   * Every financial read runs through a SECURITY DEFINER read function owned by
--     telvyn_ledger_fn (hardened search_path, schema-qualified, no dynamic SQL,
--     PUBLIC revoked) that re-verifies the actor in the database: an ACTIVE,
--     MFA-enabled user with an ACTIVE membership in an ACTIVE tenant that holds
--     the explicit read permission through role rows (wildcards never match).
--   * The runtime role keeps NO table privilege on BillingAccount,
--     BillingAccountTransition, FinancialAuditEvent or any ledger table; it gets
--     EXECUTE on the read functions only.
--   * Scope is explicit: 'TENANT' reads only the actor's own tenant (whatever its
--     type); 'PLATFORM' requires the actor to act under the PLATFORM tenant and is
--     the only cross-tenant path. Financial-audit reads are platform-only.
--   * Projections are fixed column lists (no provisioning keys / fingerprints /
--     provisioning actor; no step-up grant id, idempotency key, IP or user agent;
--     lifecycle actor ids only on the platform path). Balances are NOT exposed
--     (BA-12: balance/statement functions before 13-3).
--   * Keyset pagination on UUIDv7 ids (newest first), p_limit 1..101 (the service
--     fetches page size + 1), bounded audit date ranges (<= 92 days).
--
-- SQLSTATEs: RD001 not authorized; RD002 invalid filter for the scope;
--            RD003 invalid arguments. Out-of-scope or unknown ids return no row.

-- ---------------------------------------------------------------------------
-- A. Authority helper (SECURITY INVOKER; owner-only EXECUTE).
--    Returns the actor tenant's type when the actor may use p_key, else NULL.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "billing"."financial_read_actor_scope"(
    p_user_id uuid, p_tenant_id uuid, p_key text)
  RETURNS public."TenantType" LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT t."type"
    FROM public."Tenant" t
    JOIN public."Membership" m ON m."tenantId" = t."id"
    JOIN public."User" u ON u."id" = m."userId"
   WHERE t."id" = p_tenant_id AND t."status" = 'ACTIVE' AND t."deletedAt" IS NULL
     AND m."userId" = p_user_id AND m."status" = 'ACTIVE' AND m."deletedAt" IS NULL
     AND u."status" = 'ACTIVE' AND u."deletedAt" IS NULL AND u."mfaEnabled"
     AND "billing"."billing_account_actor_has_permission"(p_user_id, p_tenant_id, p_key)
$fn$;

-- Shared guard: validates the scope argument and the actor; returns the actor's
-- tenant type. Raises RD003 / RD001.
CREATE FUNCTION "billing"."financial_read_authorize"(
    p_user_id uuid, p_tenant_id uuid, p_key text, p_scope text, p_limit integer)
  RETURNS public."TenantType" LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_type public."TenantType";
BEGIN
  IF p_user_id IS NULL OR p_tenant_id IS NULL OR p_scope IS NULL OR p_scope NOT IN ('TENANT', 'PLATFORM')
     OR (p_limit IS NOT NULL AND (p_limit < 1 OR p_limit > 101)) THEN
    RAISE EXCEPTION 'financial read: invalid arguments' USING ERRCODE = 'RD003';
  END IF;
  v_type := "billing"."financial_read_actor_scope"(p_user_id, p_tenant_id, p_key);
  IF v_type IS NULL OR (p_scope = 'PLATFORM' AND v_type <> 'PLATFORM') THEN
    RAISE EXCEPTION 'financial read: not authorized' USING ERRCODE = 'RD001';
  END IF;
  RETURN v_type;
END
$fn$;

-- ---------------------------------------------------------------------------
-- B. BillingAccount list (billing.account.read).
-- ---------------------------------------------------------------------------
CREATE FUNCTION "billing"."billing_account_read_list"(
    p_actor_user_id   uuid,
    p_actor_tenant_id uuid,
    p_scope           text,
    p_tenant_id       uuid,
    p_status          public."BillingAccountStatus",
    p_currency        public."Currency",
    p_cursor          uuid,
    p_limit           integer)
  RETURNS TABLE (id uuid, tenant_id uuid, account_number text, label text, currency public."Currency",
                 mode public."BillingMode", status public."BillingAccountStatus",
                 status_changed_at timestamptz, is_default boolean, created_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_tenant uuid;
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.account.read', p_scope, p_limit);
  IF p_limit IS NULL THEN
    RAISE EXCEPTION 'financial read: limit is required' USING ERRCODE = 'RD003';
  END IF;
  IF p_scope = 'TENANT' THEN
    IF p_tenant_id IS NOT NULL THEN
      RAISE EXCEPTION 'financial read: tenant filter is platform-only' USING ERRCODE = 'RD002';
    END IF;
    v_tenant := p_actor_tenant_id;
  ELSE
    v_tenant := p_tenant_id; -- NULL = all tenants (platform only)
  END IF;
  RETURN QUERY
    SELECT b."id", b."tenantId", b."accountNumber", b."label", b."currency", b."mode", b."status",
           b."statusChangedAt", b."isDefault", b."createdAt"
      FROM public."BillingAccount" b
     WHERE (v_tenant IS NULL OR b."tenantId" = v_tenant)
       AND (p_status IS NULL OR b."status" = p_status)
       AND (p_currency IS NULL OR b."currency" = p_currency)
       AND (p_cursor IS NULL OR b."id" < p_cursor)
     ORDER BY b."id" DESC
     LIMIT p_limit;
END
$fn$;

-- ---------------------------------------------------------------------------
-- C. One BillingAccount (billing.account.read). No row when unknown or out of scope.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "billing"."billing_account_read"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_scope text, p_billing_account_id uuid)
  RETURNS TABLE (id uuid, tenant_id uuid, account_number text, label text, currency public."Currency",
                 mode public."BillingMode", status public."BillingAccountStatus",
                 status_changed_at timestamptz, is_default boolean, created_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.account.read', p_scope, NULL);
  IF p_billing_account_id IS NULL THEN
    RAISE EXCEPTION 'financial read: account id is required' USING ERRCODE = 'RD003';
  END IF;
  RETURN QUERY
    SELECT b."id", b."tenantId", b."accountNumber", b."label", b."currency", b."mode", b."status",
           b."statusChangedAt", b."isDefault", b."createdAt"
      FROM public."BillingAccount" b
     WHERE b."id" = p_billing_account_id
       AND (p_scope = 'PLATFORM' OR b."tenantId" = p_actor_tenant_id);
END
$fn$;

-- ---------------------------------------------------------------------------
-- D. Ledger accounts linked to one BillingAccount (billing.account.read):
--    identity metadata only — no legs, no balances (BA-12, R7).
-- ---------------------------------------------------------------------------
CREATE FUNCTION "billing"."billing_account_ledger_accounts_read"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_scope text, p_billing_account_id uuid)
  RETURNS TABLE (id uuid, code text, currency public."Currency", type public."LedgerAccountType",
                 normal_balance public."LedgerNormalBalance", status public."LedgerAccountStatus",
                 created_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.account.read', p_scope, NULL);
  IF p_billing_account_id IS NULL THEN
    RAISE EXCEPTION 'financial read: account id is required' USING ERRCODE = 'RD003';
  END IF;
  RETURN QUERY
    SELECT a."id", a."code", a."currency", a."type", a."normalBalance", a."status", a."createdAt"
      FROM public."LedgerAccount" a
      JOIN public."BillingAccount" b ON b."id" = a."billingAccountId" AND b."tenantId" = a."tenantId"
     WHERE b."id" = p_billing_account_id
       AND (p_scope = 'PLATFORM' OR b."tenantId" = p_actor_tenant_id)
     ORDER BY a."id";
END
$fn$;

-- ---------------------------------------------------------------------------
-- E. Lifecycle history of one BillingAccount (billing.lifecycle.read).
--    Actor ids only on the platform path. found = false when the account is
--    unknown or out of scope (one sentinel row, so "empty" and "not found" differ
--    only for an account the caller may see).
-- ---------------------------------------------------------------------------
CREATE FUNCTION "billing"."billing_account_transitions_read"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_scope text, p_billing_account_id uuid,
    p_cursor uuid, p_limit integer)
  RETURNS TABLE (found boolean, id uuid, from_status public."BillingAccountStatus",
                 to_status public."BillingAccountStatus", reason_code text, created_at timestamptz,
                 actor_user_id uuid, actor_tenant_id uuid)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.lifecycle.read', p_scope, p_limit);
  IF p_billing_account_id IS NULL OR p_limit IS NULL THEN
    RAISE EXCEPTION 'financial read: account id and limit are required' USING ERRCODE = 'RD003';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public."BillingAccount" b
     WHERE b."id" = p_billing_account_id AND (p_scope = 'PLATFORM' OR b."tenantId" = p_actor_tenant_id)
  ) THEN
    RETURN QUERY SELECT false, NULL::uuid, NULL::public."BillingAccountStatus", NULL::public."BillingAccountStatus",
                        NULL::text, NULL::timestamptz, NULL::uuid, NULL::uuid;
    RETURN;
  END IF;
  RETURN QUERY
    SELECT true, t."id", t."fromStatus", t."toStatus", t."reasonCode", t."createdAt",
           CASE WHEN p_scope = 'PLATFORM' THEN t."actorUserId" END,
           CASE WHEN p_scope = 'PLATFORM' THEN t."actorTenantId" END
      FROM public."BillingAccountTransition" t
     WHERE t."billingAccountId" = p_billing_account_id
       AND (p_cursor IS NULL OR t."id" < p_cursor)
     ORDER BY t."id" DESC
     LIMIT p_limit;
END
$fn$;

-- ---------------------------------------------------------------------------
-- F. Financial audit events (billing.audit.read) — PLATFORM scope only.
--    Masked projection: no step-up grant id, idempotency key, ledger transaction
--    id, IP address or user agent.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "billing"."financial_audit_read"(
    p_actor_user_id      uuid,
    p_actor_tenant_id    uuid,
    p_tenant_id          uuid,
    p_billing_account_id uuid,
    p_operation          text,
    p_decision           public."FinancialAuditDecision",
    p_from               timestamptz,
    p_to                 timestamptz,
    p_cursor             uuid,
    p_limit              integer)
  RETURNS TABLE (id uuid, created_at timestamptz, operation text, decision public."FinancialAuditDecision",
                 tenant_id uuid, billing_account_id uuid, actor_user_id uuid, actor_tenant_id uuid,
                 permission text, reason_code text, before jsonb, after jsonb, details jsonb,
                 correlation_id text)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  PERFORM "billing"."financial_read_authorize"(p_actor_user_id, p_actor_tenant_id, 'billing.audit.read', 'PLATFORM', p_limit);
  IF p_limit IS NULL
     OR (p_operation IS NOT NULL AND p_operation !~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$')
     OR (p_from IS NOT NULL AND p_to IS NOT NULL AND (p_to <= p_from OR p_to - p_from > interval '92 days')) THEN
    RAISE EXCEPTION 'financial read: invalid audit filter' USING ERRCODE = 'RD003';
  END IF;
  RETURN QUERY
    SELECT e."id", e."createdAt", e."operation", e."decision", e."tenantId", e."billingAccountId",
           e."actorUserId", e."actorTenantId", e."permission", e."reasonCode",
           e."before"::jsonb, e."after"::jsonb, e."details"::jsonb, e."correlationId"
      FROM public."FinancialAuditEvent" e
     WHERE (p_tenant_id IS NULL OR e."tenantId" = p_tenant_id)
       AND (p_billing_account_id IS NULL OR e."billingAccountId" = p_billing_account_id)
       AND (p_operation IS NULL OR e."operation" = p_operation)
       AND (p_decision IS NULL OR e."decision" = p_decision)
       AND (p_from IS NULL OR e."createdAt" >= p_from)
       AND (p_to IS NULL OR e."createdAt" < p_to)
       AND (p_cursor IS NULL OR e."id" < p_cursor)
     ORDER BY e."id" DESC
     LIMIT p_limit;
END
$fn$;

-- ---------------------------------------------------------------------------
-- G. Privileges.
-- ---------------------------------------------------------------------------
-- Function owner: column-scoped reads it does not already hold (audit projection,
-- account ownership filter). Read-only; no new write privilege.
GRANT SELECT ("id", "createdAt", "tenantId", "actorTenantId", "permission", "reasonCode",
              "before", "after", "details", "correlationId")
  ON "FinancialAuditEvent" TO telvyn_ledger_fn;

REVOKE ALL ON FUNCTION "billing"."financial_read_actor_scope"(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."financial_read_authorize"(uuid, uuid, text, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."billing_account_read_list"(uuid, uuid, text, uuid, "BillingAccountStatus", "Currency", uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."billing_account_read"(uuid, uuid, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."billing_account_ledger_accounts_read"(uuid, uuid, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."billing_account_transitions_read"(uuid, uuid, text, uuid, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."financial_audit_read"(uuid, uuid, uuid, uuid, text, "FinancialAuditDecision", timestamptz, timestamptz, uuid, integer) FROM PUBLIC;

-- Ownership: telvyn_ledger_fn (CREATE on the schema only for the transfer window).
GRANT CREATE ON SCHEMA "billing" TO telvyn_ledger_fn;
ALTER FUNCTION "billing"."financial_read_actor_scope"(uuid, uuid, text) OWNER TO telvyn_ledger_fn;
ALTER FUNCTION "billing"."financial_read_authorize"(uuid, uuid, text, text, integer) OWNER TO telvyn_ledger_fn;
ALTER FUNCTION "billing"."billing_account_read_list"(uuid, uuid, text, uuid, "BillingAccountStatus", "Currency", uuid, integer) OWNER TO telvyn_ledger_fn;
ALTER FUNCTION "billing"."billing_account_read"(uuid, uuid, text, uuid) OWNER TO telvyn_ledger_fn;
ALTER FUNCTION "billing"."billing_account_ledger_accounts_read"(uuid, uuid, text, uuid) OWNER TO telvyn_ledger_fn;
ALTER FUNCTION "billing"."billing_account_transitions_read"(uuid, uuid, text, uuid, uuid, integer) OWNER TO telvyn_ledger_fn;
ALTER FUNCTION "billing"."financial_audit_read"(uuid, uuid, uuid, uuid, text, "FinancialAuditDecision", timestamptz, timestamptz, uuid, integer) OWNER TO telvyn_ledger_fn;
REVOKE CREATE ON SCHEMA "billing" FROM telvyn_ledger_fn;

-- Runtime EXECUTE on the five read entry points only, granted by the owner after
-- the transfer (an EXECUTE granted while the migrator owned the function would be
-- rewritten by ALTER OWNER — S4 lesson).
SET LOCAL ROLE telvyn_ledger_fn;
GRANT EXECUTE ON FUNCTION "billing"."billing_account_read_list"(uuid, uuid, text, uuid, "BillingAccountStatus", "Currency", uuid, integer) TO telvyn_app;
GRANT EXECUTE ON FUNCTION "billing"."billing_account_read"(uuid, uuid, text, uuid) TO telvyn_app;
GRANT EXECUTE ON FUNCTION "billing"."billing_account_ledger_accounts_read"(uuid, uuid, text, uuid) TO telvyn_app;
GRANT EXECUTE ON FUNCTION "billing"."billing_account_transitions_read"(uuid, uuid, text, uuid, uuid, integer) TO telvyn_app;
GRANT EXECUTE ON FUNCTION "billing"."financial_audit_read"(uuid, uuid, uuid, uuid, text, "FinancialAuditDecision", timestamptz, timestamptz, uuid, integer) TO telvyn_app;
RESET ROLE;
