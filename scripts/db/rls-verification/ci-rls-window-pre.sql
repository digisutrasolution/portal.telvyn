-- Step 13 RLS verification lane (VERIFICATION ONLY; ADR-0030 stays Proposed).
-- Opens the A1 deployment window (ADR-0030 §11 A1.2 item 2, A1.5) on the marked ci-rls
-- database only — the same pattern as scripts/db/ledger-migration-pre.sql:
--   * telvyn_migrator joins telvyn_schema_owner and telvyn_rls_definer
--     WITH ADMIN FALSE, INHERIT FALSE, SET TRUE (SET ROLE only, no inherited rights);
--   * telvyn_schema_owner gets CREATE on the database (CREATE SCHEMA telvyn_rls) and on
--     schema public (required of the NEW owner by ALTER TABLE ... OWNER TO).
-- Everything here is revoked by ci-rls-window-post.sql, which the workflow always runs.
--
-- Run as the ephemeral CI bootstrap administrator:
--   psql "$CI_PG_ADMIN_URL" -v ON_ERROR_STOP=1 -f scripts/db/rls-verification/ci-rls-window-pre.sql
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
  -- Cluster dedication (review M-1): role memberships are cluster-wide. See ci-rls-mark-instance.sql.
  IF current_setting('data_directory') IS DISTINCT FROM '/var/lib/postgresql/telvyn-ci-rls-ephemeral' THEN
    RAISE EXCEPTION 'ABORT: not the dedicated ephemeral ci-rls cluster (data_directory); refusing';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_database
              WHERE datname NOT IN ('postgres', 'template0', 'template1', 'telvyn_rls_verify')) THEN
    RAISE EXCEPTION 'ABORT: the cluster holds another database (a dedicated ephemeral cluster is required); refusing';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
              WHERE g.rolname IN ('telvyn_schema_owner', 'telvyn_rls_definer')) THEN
    RAISE EXCEPTION 'ABORT: a deployment window is already open';
  END IF;
END $$;

GRANT CREATE ON DATABASE telvyn_rls_verify TO telvyn_schema_owner;
GRANT CREATE ON SCHEMA public TO telvyn_schema_owner;
GRANT telvyn_schema_owner TO telvyn_migrator WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;
GRANT telvyn_rls_definer TO telvyn_migrator WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;

DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM pg_auth_members m
    JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles c ON c.oid = m.member
   WHERE g.rolname IN ('telvyn_schema_owner', 'telvyn_rls_definer') AND c.rolname = 'telvyn_migrator'
     AND NOT m.admin_option AND NOT m.inherit_option AND m.set_option;
  IF n <> 2 THEN
    RAISE EXCEPTION 'ABORT: window memberships must be exactly 2 x (ADMIN FALSE, INHERIT FALSE, SET TRUE); got %', n;
  END IF;
END $$;

SELECT 'CI_RLS_WINDOW_OPEN' AS result;
