-- Step 13 RLS verification lane (VERIFICATION ONLY). Parent rows for the DB-level RLS gates
-- on the EPHEMERAL ci-rls database: tenants, users, memberships and a carrier — none of them
-- in the protected set. This is data seeding by the bootstrap administrator, not evidence of
-- any privilege; every protected-table row is written later by the non-owner fixture role
-- (telvyn_fixture) under its tenant's context (apps/api/test/rls/rls-gates.rls.ts).
-- The ids are the fixed constants of apps/api/test/rls/rls-fixture-ids.ts.
--
--   psql "$CI_PG_ADMIN_URL" -v ON_ERROR_STOP=1 -1 -f scripts/db/rls-verification/ci-rls-fixtures.sql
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
  -- Cluster dedication (review M-1): see ci-rls-mark-instance.sql.
  IF current_setting('data_directory') IS DISTINCT FROM '/var/lib/postgresql/telvyn-ci-rls-ephemeral' THEN
    RAISE EXCEPTION 'ABORT: not the dedicated ephemeral ci-rls cluster (data_directory); refusing';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_database
              WHERE datname NOT IN ('postgres', 'template0', 'template1', 'telvyn_rls_verify')) THEN
    RAISE EXCEPTION 'ABORT: the cluster holds another database (a dedicated ephemeral cluster is required); refusing';
  END IF;
END $$;

-- PLATFORM tenant P (member: user PU), CUSTOMER tenants A (member: user CU) and B.
INSERT INTO "Tenant" ("id", "slug", "name", "type", "updatedAt") VALUES
  ('01960000-0000-7000-8000-000000000a00', 'rls-ci-p', 'RLS CI platform', 'PLATFORM', now()),
  ('01960000-0000-7000-8000-000000000a01', 'rls-ci-a', 'RLS CI tenant A', 'CUSTOMER', now()),
  ('01960000-0000-7000-8000-000000000a02', 'rls-ci-b', 'RLS CI tenant B', 'CUSTOMER', now());
INSERT INTO "User" ("id", "email", "passwordHash", "updatedAt") VALUES
  ('01960000-0000-7000-8000-000000000b00', 'rls-ci-pu@rls-verify.invalid', 'not-a-password-hash', now()),
  ('01960000-0000-7000-8000-000000000b01', 'rls-ci-cu@rls-verify.invalid', 'not-a-password-hash', now());
INSERT INTO "Membership" ("userId", "tenantId", "updatedAt") VALUES
  ('01960000-0000-7000-8000-000000000b00', '01960000-0000-7000-8000-000000000a00', now()),
  ('01960000-0000-7000-8000-000000000b01', '01960000-0000-7000-8000-000000000a01', now());
INSERT INTO "Carrier" ("id", "name", "updatedAt") VALUES
  ('01960000-0000-7000-8000-000000000c00', 'rls-ci-carrier', now());

SELECT 'CI_RLS_FIXTURES_OK' AS result;
