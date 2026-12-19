-- Step 13 RLS verification lane (VERIFICATION ONLY; ADR-0030 stays Proposed).
-- Closes the A1 deployment window opened by ci-rls-window-pre.sql and asserts the at-rest
-- state (ADR-0030 §11 A1.2 item 2): no member of telvyn_schema_owner / telvyn_rls_definer,
-- no leftover CREATE grant. Idempotent; the workflow runs it with `if: always()`.
--
-- Run as the ephemeral CI bootstrap administrator:
--   psql "$CI_PG_ADMIN_URL" -v ON_ERROR_STOP=1 -f scripts/db/rls-verification/ci-rls-window-post.sql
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

REVOKE telvyn_schema_owner FROM telvyn_migrator;
REVOKE telvyn_rls_definer FROM telvyn_migrator;
REVOKE CREATE ON DATABASE telvyn_rls_verify FROM telvyn_schema_owner;
REVOKE CREATE ON SCHEMA public FROM telvyn_schema_owner;

DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
   WHERE g.rolname IN ('telvyn_schema_owner', 'telvyn_rls_definer');
  IF n <> 0 THEN RAISE EXCEPTION 'ABORT: % membership(s) of the owner roles remain after the window', n; END IF;
  IF has_database_privilege('telvyn_schema_owner', current_database(), 'CREATE')
     OR has_schema_privilege('telvyn_schema_owner', 'public', 'CREATE')
     OR has_schema_privilege('telvyn_rls_definer', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'ABORT: a window CREATE grant remains';
  END IF;
  IF to_regnamespace('telvyn_rls') IS NOT NULL AND has_schema_privilege('telvyn_rls_definer', 'telvyn_rls', 'CREATE') THEN
    RAISE EXCEPTION 'ABORT: telvyn_rls_definer still holds CREATE on schema telvyn_rls';
  END IF;
END $$;

SELECT 'CI_RLS_WINDOW_CLOSED members=0' AS result;
