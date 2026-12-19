-- Step 13 RLS verification lane — the RLS policy set, applied to the EPHEMERAL ci-rls
-- database ONLY. VERIFICATION ONLY: this is not a migration, is never run by
-- `prisma migrate`, and must never be applied to any other database (the guard below
-- refuses). ADR-0030 stays Proposed; production RLS is not activated by anything here.
--
-- Shape = the archived WS-E prototype's step-1 policy set (feat/ws-e-rls-prototype 88967e2,
-- migrations 20261211000000 / 000100; revalidated on 54 migrations, RLS-REVALIDATION-54),
-- CORRECTED to the A1 ownership model (ADR-0030 §11, owner-approved direction, Proposed):
--   * the 8 protected tables move from the LOGIN deploy role to NOLOGIN telvyn_schema_owner,
--     then get ENABLE + FORCE ROW LEVEL SECURITY (A1.2, A1.3) — the prototype was
--     "enabled, not forced, migrator-owned";
--   * schema telvyn_rls and its SECURITY INVOKER helpers are owned by telvyn_schema_owner;
--   * the definer readers are owned by NOLOGIN telvyn_rls_definer (never by the table owner);
--   * the E2E fixture identity is the non-owner telvyn_fixture with tenant-keyed SELECT /
--     INSERT policies (A1.4) — never USING (true), never a member of the owner.
-- Every change is made by the real telvyn_migrator LOGIN session through
-- SET ROLE inside the deployment window (ci-rls-window-pre.sql / -post.sql), never by a
-- superuser `SET ROLE` (GOV-AUTH-001).
--
-- Run as telvyn_migrator, in ONE transaction:
--   psql "$MIGRATOR_DATABASE_URL" -v ON_ERROR_STOP=1 -1 -f scripts/db/rls-verification/ci-rls-apply.sql
\set ON_ERROR_STOP on

DO $$
BEGIN
  IF current_database() <> 'telvyn_rls_verify'
     OR current_setting('telvyn.e2e_instance', true) IS DISTINCT FROM 'telvyn-e2e/ci-rls' THEN
    RAISE EXCEPTION 'ABORT: not the marked ci-rls verification database; refusing';
  END IF;
  -- Designated instance (PR #74 follow-up): the server-port rule of ci-rls-mark-instance.sql,
  -- so a marker set by hand on a cluster with another server port is refused as well.
  -- `port` is the server's own port inside its container (the lane service: 5432), whatever
  -- host port publishes it, and is readable by every role (also the migrator login).
  IF current_setting('port') IS DISTINCT FROM '5432' THEN
    RAISE EXCEPTION 'ABORT: not the designated ci-rls server port; refusing';
  END IF;
  -- Cluster dedication (review M-1). The migrator login cannot read data_directory; that
  -- check is enforced by ci-rls-window-pre.sql, without which the SET-only window checked
  -- below does not exist. The database-set check is readable by any role.
  IF EXISTS (SELECT 1 FROM pg_database
              WHERE datname NOT IN ('postgres', 'template0', 'template1', 'telvyn_rls_verify')) THEN
    RAISE EXCEPTION 'ABORT: the cluster holds another database (a dedicated ephemeral cluster is required); refusing';
  END IF;
  IF session_user <> 'telvyn_migrator' OR current_user <> 'telvyn_migrator' THEN
    RAISE EXCEPTION 'ABORT: must run as the telvyn_migrator login (no superuser SET ROLE)';
  END IF;
  IF NOT pg_has_role('telvyn_migrator', 'telvyn_schema_owner', 'SET')
     OR pg_has_role('telvyn_migrator', 'telvyn_schema_owner', 'USAGE') THEN
    RAISE EXCEPTION 'ABORT: the deployment window is not open as SET-only';
  END IF;
  IF to_regnamespace('telvyn_rls') IS NOT NULL THEN
    RAISE EXCEPTION 'ABORT: schema telvyn_rls already exists (apply once, on a fresh database)';
  END IF;
END $$;

-- A1.2: ownership transfer of the protected set, by the current (LOGIN) owner, to the NOLOGIN owner.
ALTER TABLE public."SipTrunk"         OWNER TO telvyn_schema_owner;
ALTER TABLE public."RoutingProfile"   OWNER TO telvyn_schema_owner;
ALTER TABLE public."LcrPolicy"        OWNER TO telvyn_schema_owner;
ALTER TABLE public."SpendLimit"       OWNER TO telvyn_schema_owner;
ALTER TABLE public."VelocityLimit"    OWNER TO telvyn_schema_owner;
ALTER TABLE public."DestinationRule"  OWNER TO telvyn_schema_owner;
ALTER TABLE public."SpendReservation" OWNER TO telvyn_schema_owner;
ALTER TABLE public."FraudEvent"       OWNER TO telvyn_schema_owner;

-- Grants on objects that stay migrator-owned in this lane (outside the protected set).
GRANT SELECT ("userId", "tenantId", "status", "deletedAt") ON public."Membership" TO telvyn_rls_definer;
GRANT SELECT ("id", "type", "status", "deletedAt") ON public."Tenant" TO telvyn_rls_definer;
-- Gate B of the ci-rls profile reads migration names + checksums through the fixture session.
GRANT SELECT ON public."_prisma_migrations" TO telvyn_fixture;

SET ROLE telvyn_schema_owner;

CREATE SCHEMA telvyn_rls;
REVOKE ALL ON SCHEMA telvyn_rls FROM PUBLIC;
GRANT USAGE ON SCHEMA telvyn_rls TO telvyn_app, telvyn_fixture, telvyn_rls_definer;

CREATE FUNCTION telvyn_rls.tenant_id() RETURNS uuid LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid $$;
CREATE FUNCTION telvyn_rls.user_id() RETURNS uuid LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT NULLIF(current_setting('app.user_id', true), '')::uuid $$;
REVOKE ALL ON FUNCTION telvyn_rls.tenant_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION telvyn_rls.user_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telvyn_rls.tenant_id() TO telvyn_app, telvyn_fixture, telvyn_rls_definer;
GRANT EXECUTE ON FUNCTION telvyn_rls.user_id() TO telvyn_app, telvyn_fixture, telvyn_rls_definer;

-- ENABLE + FORCE, then one policy per command for telvyn_app (FraudEvent is append-only:
-- SELECT + INSERT only, matching its grants) and SELECT + INSERT for the fixture role.
DO $$
DECLARE
  t text;
  k constant text := '("tenantId" = (SELECT telvyn_rls.tenant_id()))';
BEGIN
  FOREACH t IN ARRAY ARRAY['SipTrunk','RoutingProfile','LcrPolicy','SpendLimit','VelocityLimit','DestinationRule','SpendReservation','FraudEvent'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_select ON public.%I FOR SELECT TO telvyn_app USING %s', t, k);
    EXECUTE format('CREATE POLICY tenant_insert ON public.%I FOR INSERT TO telvyn_app WITH CHECK %s', t, k);
    IF t <> 'FraudEvent' THEN
      EXECUTE format('CREATE POLICY tenant_update ON public.%I FOR UPDATE TO telvyn_app USING %s WITH CHECK %s', t, k, k);
      EXECUTE format('CREATE POLICY tenant_delete ON public.%I FOR DELETE TO telvyn_app USING %s', t, k);
    END IF;
    EXECUTE format('CREATE POLICY fixture_select ON public.%I FOR SELECT TO telvyn_fixture USING %s', t, k);
    EXECUTE format('CREATE POLICY fixture_insert ON public.%I FOR INSERT TO telvyn_fixture WITH CHECK %s', t, k);
    EXECUTE format('GRANT SELECT, INSERT ON public.%I TO telvyn_fixture', t);
  END LOOP;
END $$;

-- Definer reader role: column grants + SELECT-only USING (true) policies (A1.2 item 4).
GRANT SELECT ("id", "tenantId", "name", "host", "transport", "credentialId", "carrierId", "deletedAt") ON public."SipTrunk" TO telvyn_rls_definer;
GRANT SELECT ("id", "tenantId", "name", "deletedAt") ON public."RoutingProfile" TO telvyn_rls_definer;
GRANT SELECT ("id", "tenantId", "status", "expiresAt", "amountMicros") ON public."SpendReservation" TO telvyn_rls_definer;
CREATE POLICY definer_read ON public."SipTrunk" FOR SELECT TO telvyn_rls_definer USING (true);
CREATE POLICY definer_read ON public."RoutingProfile" FOR SELECT TO telvyn_rls_definer USING (true);
CREATE POLICY definer_read ON public."SpendReservation" FOR SELECT TO telvyn_rls_definer USING (true);

-- The definer role creates its own functions (so the table owner never owns a definer);
-- CREATE on telvyn_rls exists only for this step and is revoked below in this transaction.
GRANT CREATE ON SCHEMA telvyn_rls TO telvyn_rls_definer;
RESET ROLE;

SET ROLE telvyn_rls_definer;

-- The request context names an ACTIVE member of an ACTIVE, non-deleted PLATFORM tenant.
-- MEMBERSHIP-LEVEL ONLY: no permission is checked here. ADR-0030 §5's per-permission check
-- is required of the real A1 implementation slice and is not proven by this lane (§11.9).
CREATE FUNCTION telvyn_rls.is_platform_actor() RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$
    SELECT EXISTS (
      SELECT 1
        FROM public."Membership" m
        JOIN public."Tenant" t ON t."id" = m."tenantId"
       WHERE m."userId" = telvyn_rls.user_id()
         AND m."tenantId" = telvyn_rls.tenant_id()
         AND m."status" = 'ACTIVE' AND m."deletedAt" IS NULL
         AND t."type" = 'PLATFORM' AND t."status" = 'ACTIVE' AND t."deletedAt" IS NULL)
  $$;

CREATE FUNCTION telvyn_rls.platform_sip_trunks(p_ids uuid[])
  RETURNS TABLE ("id" uuid, "tenantId" uuid, "name" text, "host" text, "transport" text,
                 "credentialId" uuid, "carrierId" uuid, "deletedAt" timestamp)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$
  BEGIN
    IF NOT telvyn_rls.is_platform_actor() THEN
      RAISE EXCEPTION 'RLS001: platform actor required' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY SELECT s."id", s."tenantId", s."name", s."host", s."transport"::text, s."credentialId", s."carrierId", s."deletedAt"
                   FROM public."SipTrunk" s WHERE s."id" = ANY (p_ids);
  END $$;

CREATE FUNCTION telvyn_rls.platform_routing_profiles(p_ids uuid[])
  RETURNS TABLE ("id" uuid, "tenantId" uuid, "name" text, "deletedAt" timestamp)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$
  BEGIN
    IF NOT telvyn_rls.is_platform_actor() THEN
      RAISE EXCEPTION 'RLS001: platform actor required' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY SELECT r."id", r."tenantId", r."name", r."deletedAt" FROM public."RoutingProfile" r WHERE r."id" = ANY (p_ids);
  END $$;

-- Worker sweep enumerator: ACTIVE holds past their TTL across tenants (platform actor only);
-- each expiry is then written under THAT tenant's own context (per-tenant iteration).
CREATE FUNCTION telvyn_rls.spend_reservations_due(p_now timestamp, p_limit integer)
  RETURNS TABLE ("id" uuid, "tenantId" uuid, "amountMicros" bigint)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$
  BEGIN
    IF NOT telvyn_rls.is_platform_actor() THEN
      RAISE EXCEPTION 'RLS001: platform actor required' USING ERRCODE = '42501';
    END IF;
    IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
      RAISE EXCEPTION 'RLS002: limit must be 1..1000' USING ERRCODE = '22023';
    END IF;
    RETURN QUERY SELECT r."id", r."tenantId", r."amountMicros" FROM public."SpendReservation" r
                  WHERE r."status" = 'ACTIVE' AND r."expiresAt" <= p_now
                  ORDER BY r."expiresAt", r."id" LIMIT p_limit;
  END $$;

REVOKE ALL ON FUNCTION telvyn_rls.is_platform_actor() FROM PUBLIC;
REVOKE ALL ON FUNCTION telvyn_rls.platform_sip_trunks(uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION telvyn_rls.platform_routing_profiles(uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION telvyn_rls.spend_reservations_due(timestamp, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telvyn_rls.platform_sip_trunks(uuid[]) TO telvyn_app;
GRANT EXECUTE ON FUNCTION telvyn_rls.platform_routing_profiles(uuid[]) TO telvyn_app;
GRANT EXECUTE ON FUNCTION telvyn_rls.spend_reservations_due(timestamp, integer) TO telvyn_app;
RESET ROLE;

SET ROLE telvyn_schema_owner;
REVOKE CREATE ON SCHEMA telvyn_rls FROM telvyn_rls_definer;
RESET ROLE;

SELECT 'CI_RLS_APPLY_OK' AS result;
