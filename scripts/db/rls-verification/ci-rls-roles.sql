-- Step 13 RLS verification lane (VERIFICATION ONLY; ADR-0030 stays Proposed).
-- Creates the three roles of the corrected A1 ownership model (ADR-0030 §11) on the
-- marked, EPHEMERAL ci-rls database only:
--   telvyn_schema_owner  NOLOGIN owner of the protected tables and of schema telvyn_rls
--                        (A1.2). Owns no SECURITY DEFINER function.
--   telvyn_rls_definer   NOLOGIN owner of the platform/worker definer readers (A1.2 item 4,
--                        ADR-0030 §5 "telvyn_platform_reader"); SELECT-only USING (true)
--                        policies, column grants, no member.
--   telvyn_fixture       LOGIN, non-owner E2E fixture identity (A1.4). Created ONLY here,
--                        on a database carrying the ci-rls marker. No password in this
--                        file: the workflow sets a per-run, masked password.
-- Fails closed if any of them already exists (a fresh ephemeral cluster is expected).
--
-- Run as the ephemeral CI bootstrap administrator AFTER ci-rls-mark-instance.sql:
--   psql "$CI_PG_ADMIN_URL" -v ON_ERROR_STOP=1 -f scripts/db/rls-verification/ci-rls-roles.sql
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
  IF current_setting('server_version_num')::int < 180000 THEN
    RAISE EXCEPTION 'ABORT: PostgreSQL % (< 18); refusing', current_setting('server_version');
  END IF;
  -- Cluster dedication (review M-1): roles are cluster-wide. See ci-rls-mark-instance.sql.
  IF current_setting('data_directory') IS DISTINCT FROM '/var/lib/postgresql/telvyn-ci-rls-ephemeral' THEN
    RAISE EXCEPTION 'ABORT: not the dedicated ephemeral ci-rls cluster (data_directory); refusing';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_database
              WHERE datname NOT IN ('postgres', 'template0', 'template1', 'telvyn_rls_verify')) THEN
    RAISE EXCEPTION 'ABORT: the cluster holds another database (a dedicated ephemeral cluster is required); refusing';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('telvyn_schema_owner', 'telvyn_rls_definer', 'telvyn_fixture')) THEN
    RAISE EXCEPTION 'ABORT: an RLS verification role already exists; a fresh ephemeral cluster is required';
  END IF;
  CREATE ROLE telvyn_schema_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT;
  CREATE ROLE telvyn_rls_definer  NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT;
  CREATE ROLE telvyn_fixture      LOGIN   NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT;
END $$;

GRANT CONNECT ON DATABASE telvyn_rls_verify TO telvyn_fixture;
GRANT USAGE ON SCHEMA public TO telvyn_schema_owner, telvyn_rls_definer, telvyn_fixture;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid IN (m.member, m.roleid)
              WHERE r.rolname IN ('telvyn_schema_owner', 'telvyn_rls_definer', 'telvyn_fixture')) THEN
    RAISE EXCEPTION 'ABORT: an RLS verification role holds or confers a membership';
  END IF;
END $$;

SELECT 'CI_RLS_ROLES_OK' AS result;
