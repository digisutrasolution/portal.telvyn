-- ADR-0030 prototype (WS-E, SEC-RLS-001): the narrow, explicit cross-tenant paths (ADR-0030 section 5)
-- for the step-1 tables. PROTOTYPE ONLY - profile ws-e.
--
-- Cross-tenant access exists only inside SECURITY DEFINER functions owned by the NOLOGIN role
-- telvyn_rls_definer (created by prisma/rls/prototype/roles-pre.sql; no LOGIN role is a member at
-- runtime). Each function re-verifies IN THE DATABASE that the request context names an ACTIVE
-- member of an ACTIVE PLATFORM tenant, and returns only the columns its caller needs. There is no
-- role-wide bypass: telvyn_rls_definer has column-level SELECT and a SELECT-only policy, and is
-- reachable only through these functions (EXECUTE granted to telvyn_app only).

GRANT USAGE ON SCHEMA telvyn_rls TO telvyn_rls_definer;
GRANT EXECUTE ON FUNCTION telvyn_rls.tenant_id() TO telvyn_rls_definer;
GRANT EXECUTE ON FUNCTION telvyn_rls.user_id() TO telvyn_rls_definer;

GRANT SELECT ("id", "tenantId", "name", "host", "transport", "credentialId", "carrierId", "deletedAt") ON "SipTrunk" TO telvyn_rls_definer;
GRANT SELECT ("id", "tenantId", "name", "deletedAt") ON "RoutingProfile" TO telvyn_rls_definer;
GRANT SELECT ("id", "tenantId", "status", "expiresAt", "amountMicros") ON "SpendReservation" TO telvyn_rls_definer;
GRANT SELECT ("userId", "tenantId", "status", "deletedAt") ON "Membership" TO telvyn_rls_definer;
GRANT SELECT ("id", "type", "status", "deletedAt") ON "Tenant" TO telvyn_rls_definer;

CREATE POLICY definer_read ON "SipTrunk" FOR SELECT TO telvyn_rls_definer USING (true);
CREATE POLICY definer_read ON "RoutingProfile" FOR SELECT TO telvyn_rls_definer USING (true);
CREATE POLICY definer_read ON "SpendReservation" FOR SELECT TO telvyn_rls_definer USING (true);

-- The request context names an ACTIVE member of an ACTIVE, non-deleted PLATFORM tenant.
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

-- Platform engine administration: tenant-owned trunks by id (secret-free columns).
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

-- Platform engine administration: tenant-owned routing profiles by id.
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

-- Fraud maintenance sweep (platform-triggered): ACTIVE holds past their TTL. Returns only what the
-- sweeper needs; each expiry is then written under THAT tenant's context (per-tenant iteration).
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

-- ACL first, while telvyn_migrator still owns the functions (its membership in the definer role is
-- SET-only, INHERIT FALSE, so it cannot GRANT/REVOKE afterwards); ALTER OWNER carries the ACL over.
REVOKE ALL ON FUNCTION telvyn_rls.is_platform_actor() FROM PUBLIC;
REVOKE ALL ON FUNCTION telvyn_rls.platform_sip_trunks(uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION telvyn_rls.platform_routing_profiles(uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION telvyn_rls.spend_reservations_due(timestamp, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telvyn_rls.platform_sip_trunks(uuid[]) TO telvyn_app;
GRANT EXECUTE ON FUNCTION telvyn_rls.platform_routing_profiles(uuid[]) TO telvyn_app;
GRANT EXECUTE ON FUNCTION telvyn_rls.spend_reservations_due(timestamp, integer) TO telvyn_app;
-- ALTER ... OWNER TO requires the new owner to hold CREATE on the schema: granted only for the
-- ownership transfer and revoked in the same migration (verified by rls-checks.sql).
GRANT CREATE ON SCHEMA telvyn_rls TO telvyn_rls_definer;
ALTER FUNCTION telvyn_rls.is_platform_actor() OWNER TO telvyn_rls_definer;
ALTER FUNCTION telvyn_rls.platform_sip_trunks(uuid[]) OWNER TO telvyn_rls_definer;
ALTER FUNCTION telvyn_rls.platform_routing_profiles(uuid[]) OWNER TO telvyn_rls_definer;
ALTER FUNCTION telvyn_rls.spend_reservations_due(timestamp, integer) OWNER TO telvyn_rls_definer;
REVOKE CREATE ON SCHEMA telvyn_rls FROM telvyn_rls_definer;
