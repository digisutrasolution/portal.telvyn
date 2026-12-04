-- ADR-0030 prototype step 1 (WS-E, SEC-RLS-001): PostgreSQL row-level security for the
-- required-owner telecom + fraud tables. PROTOTYPE ONLY - profile ws-e; not for main until the
-- app data path (RlsPrisma, ADR-0030 section 4) and the gates of section 7 are complete.
--
-- Fail closed: no tenant context => no row is visible and every write is refused.
-- Context is transaction-local (set_config(..., true)); NULLIF makes 'never set' and
-- 'set then reset' both NULL. Policies apply to telvyn_app only (the only role with grants on
-- these tables); FORCE makes them bind the table owner too. No role gets BYPASSRLS and no
-- USING (true) policy exists.

CREATE SCHEMA telvyn_rls;
REVOKE ALL ON SCHEMA telvyn_rls FROM PUBLIC;
GRANT USAGE ON SCHEMA telvyn_rls TO telvyn_app;

CREATE FUNCTION telvyn_rls.tenant_id() RETURNS uuid LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid $$;
REVOKE ALL ON FUNCTION telvyn_rls.tenant_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telvyn_rls.tenant_id() TO telvyn_app;

CREATE FUNCTION telvyn_rls.user_id() RETURNS uuid LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT NULLIF(current_setting('app.user_id', true), '')::uuid $$;
REVOKE ALL ON FUNCTION telvyn_rls.user_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telvyn_rls.user_id() TO telvyn_app;

ALTER TABLE "SipTrunk" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SipTrunk" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_select ON "SipTrunk" FOR SELECT TO telvyn_app USING ("tenantId" = (SELECT telvyn_rls.tenant_id()));
CREATE POLICY tenant_insert ON "SipTrunk" FOR INSERT TO telvyn_app WITH CHECK ("tenantId" = (SELECT telvyn_rls.tenant_id()));
CREATE POLICY tenant_update ON "SipTrunk" FOR UPDATE TO telvyn_app USING ("tenantId" = (SELECT telvyn_rls.tenant_id())) WITH CHECK ("tenantId" = (SELECT telvyn_rls.tenant_id()));
CREATE POLICY tenant_delete ON "SipTrunk" FOR DELETE TO telvyn_app USING ("tenantId" = (SELECT telvyn_rls.tenant_id()));

ALTER TABLE "RoutingProfile" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "RoutingProfile" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_select ON "RoutingProfile" FOR SELECT TO telvyn_app USING ("tenantId" = (SELECT telvyn_rls.tenant_id()));
CREATE POLICY tenant_insert ON "RoutingProfile" FOR INSERT TO telvyn_app WITH CHECK ("tenantId" = (SELECT telvyn_rls.tenant_id()));
CREATE POLICY tenant_update ON "RoutingProfile" FOR UPDATE TO telvyn_app USING ("tenantId" = (SELECT telvyn_rls.tenant_id())) WITH CHECK ("tenantId" = (SELECT telvyn_rls.tenant_id()));
CREATE POLICY tenant_delete ON "RoutingProfile" FOR DELETE TO telvyn_app USING ("tenantId" = (SELECT telvyn_rls.tenant_id()));

ALTER TABLE "LcrPolicy" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "LcrPolicy" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_select ON "LcrPolicy" FOR SELECT TO telvyn_app USING ("tenantId" = (SELECT telvyn_rls.tenant_id()));
CREATE POLICY tenant_insert ON "LcrPolicy" FOR INSERT TO telvyn_app WITH CHECK ("tenantId" = (SELECT telvyn_rls.tenant_id()));
CREATE POLICY tenant_update ON "LcrPolicy" FOR UPDATE TO telvyn_app USING ("tenantId" = (SELECT telvyn_rls.tenant_id())) WITH CHECK ("tenantId" = (SELECT telvyn_rls.tenant_id()));
CREATE POLICY tenant_delete ON "LcrPolicy" FOR DELETE TO telvyn_app USING ("tenantId" = (SELECT telvyn_rls.tenant_id()));

ALTER TABLE "SpendLimit" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SpendLimit" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_select ON "SpendLimit" FOR SELECT TO telvyn_app USING ("tenantId" = (SELECT telvyn_rls.tenant_id()));
CREATE POLICY tenant_insert ON "SpendLimit" FOR INSERT TO telvyn_app WITH CHECK ("tenantId" = (SELECT telvyn_rls.tenant_id()));
CREATE POLICY tenant_update ON "SpendLimit" FOR UPDATE TO telvyn_app USING ("tenantId" = (SELECT telvyn_rls.tenant_id())) WITH CHECK ("tenantId" = (SELECT telvyn_rls.tenant_id()));
CREATE POLICY tenant_delete ON "SpendLimit" FOR DELETE TO telvyn_app USING ("tenantId" = (SELECT telvyn_rls.tenant_id()));

ALTER TABLE "VelocityLimit" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "VelocityLimit" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_select ON "VelocityLimit" FOR SELECT TO telvyn_app USING ("tenantId" = (SELECT telvyn_rls.tenant_id()));
CREATE POLICY tenant_insert ON "VelocityLimit" FOR INSERT TO telvyn_app WITH CHECK ("tenantId" = (SELECT telvyn_rls.tenant_id()));
CREATE POLICY tenant_update ON "VelocityLimit" FOR UPDATE TO telvyn_app USING ("tenantId" = (SELECT telvyn_rls.tenant_id())) WITH CHECK ("tenantId" = (SELECT telvyn_rls.tenant_id()));
CREATE POLICY tenant_delete ON "VelocityLimit" FOR DELETE TO telvyn_app USING ("tenantId" = (SELECT telvyn_rls.tenant_id()));

ALTER TABLE "DestinationRule" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "DestinationRule" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_select ON "DestinationRule" FOR SELECT TO telvyn_app USING ("tenantId" = (SELECT telvyn_rls.tenant_id()));
CREATE POLICY tenant_insert ON "DestinationRule" FOR INSERT TO telvyn_app WITH CHECK ("tenantId" = (SELECT telvyn_rls.tenant_id()));
CREATE POLICY tenant_update ON "DestinationRule" FOR UPDATE TO telvyn_app USING ("tenantId" = (SELECT telvyn_rls.tenant_id())) WITH CHECK ("tenantId" = (SELECT telvyn_rls.tenant_id()));
CREATE POLICY tenant_delete ON "DestinationRule" FOR DELETE TO telvyn_app USING ("tenantId" = (SELECT telvyn_rls.tenant_id()));

ALTER TABLE "SpendReservation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SpendReservation" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_select ON "SpendReservation" FOR SELECT TO telvyn_app USING ("tenantId" = (SELECT telvyn_rls.tenant_id()));
CREATE POLICY tenant_insert ON "SpendReservation" FOR INSERT TO telvyn_app WITH CHECK ("tenantId" = (SELECT telvyn_rls.tenant_id()));
CREATE POLICY tenant_update ON "SpendReservation" FOR UPDATE TO telvyn_app USING ("tenantId" = (SELECT telvyn_rls.tenant_id())) WITH CHECK ("tenantId" = (SELECT telvyn_rls.tenant_id()));
CREATE POLICY tenant_delete ON "SpendReservation" FOR DELETE TO telvyn_app USING ("tenantId" = (SELECT telvyn_rls.tenant_id()));

ALTER TABLE "FraudEvent" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "FraudEvent" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_select ON "FraudEvent" FOR SELECT TO telvyn_app USING ("tenantId" = (SELECT telvyn_rls.tenant_id()));
CREATE POLICY tenant_insert ON "FraudEvent" FOR INSERT TO telvyn_app WITH CHECK ("tenantId" = (SELECT telvyn_rls.tenant_id()));
