-- ADR-0030 prototype: SAFE CLEANUP of the persistent prototype on profile ws-e ONLY.
-- Run as the bootstrap admin, never on any other database:
--   Get-Content -Raw apps/api/prisma/rls/prototype/cleanup.sql |
--     docker exec -i telvyn-ws-e-pg psql -U telvyn -d telvyn_ws_e -X -q -v ON_ERROR_STOP=1 -f -
-- Scope: drops the 33 prototype policies, DISABLEs RLS on the 8 step-1 tables, drops the telvyn_rls
-- schema (6 functions) and the NOLOGIN role telvyn_rls_definer, and removes the two prototype
-- rows from _prisma_migrations so the 47 original migrations are again the whole history.
-- Touches nothing else: no table data, no other grant, no other role, no historical migration.
-- One transaction: either everything is removed or nothing is.
-- IMPORTANT: the app at feat/ws-e-rls-prototype CALLS the telvyn_rls definer functions; after this
-- cleanup run the app only from a commit without the prototype (e.g. main / 659478d).
-- Afterwards re-run the unchanged checks:  powershell -File scripts/launch/ws-env.ps1 -Workstream ws-e -Action checks
\set ON_ERROR_STOP 1
BEGIN;
DO $$
BEGIN
  IF current_setting('telvyn.e2e_instance', true) IS DISTINCT FROM 'telvyn-launch/ws-e' OR current_database() <> 'telvyn_ws_e' THEN
    RAISE EXCEPTION 'cleanup.sql: not profile ws-e (refusing)';
  END IF;
END $$;

DROP POLICY IF EXISTS tenant_select ON "SipTrunk";
DROP POLICY IF EXISTS tenant_insert ON "SipTrunk";
DROP POLICY IF EXISTS tenant_update ON "SipTrunk";
DROP POLICY IF EXISTS tenant_delete ON "SipTrunk";
DROP POLICY IF EXISTS definer_read  ON "SipTrunk";
DROP POLICY IF EXISTS tenant_select ON "RoutingProfile";
DROP POLICY IF EXISTS tenant_insert ON "RoutingProfile";
DROP POLICY IF EXISTS tenant_update ON "RoutingProfile";
DROP POLICY IF EXISTS tenant_delete ON "RoutingProfile";
DROP POLICY IF EXISTS definer_read  ON "RoutingProfile";
DROP POLICY IF EXISTS tenant_select ON "LcrPolicy";
DROP POLICY IF EXISTS tenant_insert ON "LcrPolicy";
DROP POLICY IF EXISTS tenant_update ON "LcrPolicy";
DROP POLICY IF EXISTS tenant_delete ON "LcrPolicy";
DROP POLICY IF EXISTS tenant_select ON "SpendLimit";
DROP POLICY IF EXISTS tenant_insert ON "SpendLimit";
DROP POLICY IF EXISTS tenant_update ON "SpendLimit";
DROP POLICY IF EXISTS tenant_delete ON "SpendLimit";
DROP POLICY IF EXISTS tenant_select ON "VelocityLimit";
DROP POLICY IF EXISTS tenant_insert ON "VelocityLimit";
DROP POLICY IF EXISTS tenant_update ON "VelocityLimit";
DROP POLICY IF EXISTS tenant_delete ON "VelocityLimit";
DROP POLICY IF EXISTS tenant_select ON "DestinationRule";
DROP POLICY IF EXISTS tenant_insert ON "DestinationRule";
DROP POLICY IF EXISTS tenant_update ON "DestinationRule";
DROP POLICY IF EXISTS tenant_delete ON "DestinationRule";
DROP POLICY IF EXISTS tenant_select ON "SpendReservation";
DROP POLICY IF EXISTS tenant_insert ON "SpendReservation";
DROP POLICY IF EXISTS tenant_update ON "SpendReservation";
DROP POLICY IF EXISTS tenant_delete ON "SpendReservation";
DROP POLICY IF EXISTS definer_read  ON "SpendReservation";
DROP POLICY IF EXISTS tenant_select ON "FraudEvent";
DROP POLICY IF EXISTS tenant_insert ON "FraudEvent";

ALTER TABLE "SipTrunk"         DISABLE ROW LEVEL SECURITY;
ALTER TABLE "RoutingProfile"   DISABLE ROW LEVEL SECURITY;
ALTER TABLE "LcrPolicy"        DISABLE ROW LEVEL SECURITY;
ALTER TABLE "SpendLimit"       DISABLE ROW LEVEL SECURITY;
ALTER TABLE "VelocityLimit"    DISABLE ROW LEVEL SECURITY;
ALTER TABLE "DestinationRule"  DISABLE ROW LEVEL SECURITY;
ALTER TABLE "SpendReservation" DISABLE ROW LEVEL SECURITY;
ALTER TABLE "FraudEvent"       DISABLE ROW LEVEL SECURITY;

-- Functions first (owned by telvyn_rls_definer), then the column grants, then the role.
DROP SCHEMA IF EXISTS telvyn_rls CASCADE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'telvyn_rls_definer') THEN
    REVOKE SELECT ("id", "tenantId", "name", "host", "transport", "credentialId", "carrierId", "deletedAt") ON "SipTrunk" FROM telvyn_rls_definer;
    REVOKE SELECT ("id", "tenantId", "name", "deletedAt") ON "RoutingProfile" FROM telvyn_rls_definer;
    REVOKE SELECT ("id", "tenantId", "status", "expiresAt", "amountMicros") ON "SpendReservation" FROM telvyn_rls_definer;
    REVOKE SELECT ("userId", "tenantId", "status", "deletedAt") ON "Membership" FROM telvyn_rls_definer;
    REVOKE SELECT ("id", "type", "status", "deletedAt") ON "Tenant" FROM telvyn_rls_definer;
    REVOKE USAGE ON SCHEMA public FROM telvyn_rls_definer;
    DROP ROLE telvyn_rls_definer;
  END IF;
END $$;

DELETE FROM _prisma_migrations
 WHERE migration_name IN ('20261211000000_rls_telecom_fraud_prototype', '20261211000100_rls_prototype_definer_paths');

-- Post-conditions (raise -> whole cleanup rolls back).
DO $$
DECLARE n integer;
BEGIN
  SELECT count(*) INTO n FROM pg_policies;                                   IF n <> 0 THEN RAISE EXCEPTION 'cleanup: % policies remain', n; END IF;
  SELECT count(*) INTO n FROM pg_class WHERE relrowsecurity;                 IF n <> 0 THEN RAISE EXCEPTION 'cleanup: % tables still have RLS', n; END IF;
  SELECT count(*) INTO n FROM pg_namespace WHERE nspname = 'telvyn_rls';     IF n <> 0 THEN RAISE EXCEPTION 'cleanup: telvyn_rls schema remains'; END IF;
  SELECT count(*) INTO n FROM pg_roles WHERE rolname = 'telvyn_rls_definer'; IF n <> 0 THEN RAISE EXCEPTION 'cleanup: telvyn_rls_definer remains'; END IF;
  SELECT count(*) INTO n FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;
  IF n <> 47 THEN RAISE EXCEPTION 'cleanup: expected 47 applied migrations, found %', n; END IF;
END $$;
COMMIT;
SELECT 'RLS_CLEANUP_OK';
