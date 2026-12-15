-- Step 13 RLS verification lane (VERIFICATION ONLY; ADR-0030 stays Proposed).
-- Marks the EPHEMERAL GitHub Actions database of .github/workflows/rls-verification.yml as
-- the `ci-rls` test instance (database-level setting telvyn.e2e_instance, read by E2E
-- Gate B in apps/api/test/e2e-target-guard.ts). Accepts exactly ONE (database, marker) pair;
-- it never marks any other database. Kept separate from scripts/db/e2e-instance-marker.sql
-- so the existing five pairs stay unchanged.
--
-- Run as the ephemeral CI bootstrap administrator, connected to the target database:
--   psql "$CI_PG_ADMIN_URL" -v ON_ERROR_STOP=1 -v ci_rls=1 \
--     -f scripts/db/rls-verification/ci-rls-mark-instance.sql
\set ON_ERROR_STOP on

SELECT NOT :{?ci_rls} AS _need_flag \gset
\if :_need_flag
  \set ci_rls 0
\endif
SELECT set_config('telvyn_mark.ci_rls', :'ci_rls', false);

DO $$
BEGIN
  IF current_setting('telvyn_mark.ci_rls') <> '1' THEN
    RAISE EXCEPTION 'ci-rls marker: requires -v ci_rls=1 (ephemeral RLS verification lane only); refusing';
  END IF;
  IF current_database() <> 'telvyn_rls_verify' THEN
    RAISE EXCEPTION 'ci-rls marker: connected database is not telvyn_rls_verify; refusing';
  END IF;
  IF current_setting('server_version_num')::int < 180000 THEN
    RAISE EXCEPTION 'ci-rls marker: server is older than PostgreSQL 18; refusing';
  END IF;
  IF inet_server_port() IS DISTINCT FROM 5432 THEN
    RAISE EXCEPTION 'ci-rls marker: unexpected server port; refusing';
  END IF;
  -- Cluster dedication (review M-1): the roles and memberships this lane creates are
  -- CLUSTER-wide, so the database name and marker are not enough. Only the ephemeral
  -- service of rls-verification.yml runs with this data directory (its PGDATA); the
  -- Launch Control / local clusters use the image default /var/lib/postgresql/18/docker.
  -- Reading data_directory needs the bootstrap administrator; any other caller errors
  -- (fail closed).
  IF current_setting('data_directory') IS DISTINCT FROM '/var/lib/postgresql/telvyn-ci-rls-ephemeral' THEN
    RAISE EXCEPTION 'ci-rls marker: not the dedicated ephemeral ci-rls cluster (data_directory); refusing';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_database
              WHERE datname NOT IN ('postgres', 'template0', 'template1', 'telvyn_rls_verify')) THEN
    RAISE EXCEPTION 'ci-rls marker: the cluster holds another database (a dedicated ephemeral cluster is required); refusing';
  END IF;
  EXECUTE format('ALTER DATABASE %I SET telvyn.e2e_instance = %L', 'telvyn_rls_verify', 'telvyn-e2e/ci-rls');
END $$;

SELECT 'CI_RLS_INSTANCE_MARKER_OK' AS result;
