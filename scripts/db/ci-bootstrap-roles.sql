-- =============================================================================
-- Telvyn - CI EPHEMERAL least-privilege role bootstrap (Slice 13-1A.7A).
--
-- Creates the three ledger roles in a FRESH, ephemeral CI PostgreSQL service so
-- the restricted-role model (same as the isolated dev cluster) is exercised in
-- ordinary remote CI, before `prisma migrate deploy` runs as telvyn_migrator.
--
-- Companion: scripts/db/ci-bootstrap-grants.sql (post-migration runtime grants).
-- Mirrors the security model of scripts/db/ledger-dev-bootstrap.sql; it does NOT
-- replace or weaken that script's isolated-target guard.
--
-- RUN AS: the ephemeral CI bootstrap administrator (the POSTGRES_USER of the
-- throwaway CI postgres service). Contains NO passwords - login-role passwords
-- are set by a separate, masked CI step with per-run ephemeral credentials.
--
-- SAFETY: this script refuses to run unless the caller passes BOTH
--   -v ci_ephemeral=1        (explicit ephemeral-CI execution context)
--   -v db_name=<database>    (asserted against the live connection)
-- An env/flag alone is not treated as isolation proof: role creation is
-- fail-closed on any pre-existing managed role with unexpected attributes,
-- on an already-migrated database, and on a cluster that holds any database
-- not named telvyn* (server-identity guard (d)). Since the S13 bootstrap-identity
-- slice it ALSO requires the per-invocation server-identity declaration
--   -v env_identity=<class>/<name> -v server_port=<port> [-v other_dbs=...] [-v system_id=...]
-- checked against the live server before any role change (SERVER-IDENTITY GUARD below).
-- =============================================================================

\set ON_ERROR_STOP on

-- Require the explicit ephemeral-CI flag (fail closed - NON-ZERO exit - if
-- absent or != 1). Default to 0 when unset, then assert via RAISE so a missing
-- flag aborts the CI step (a \quit would exit 0 and silently skip the bootstrap).
SELECT NOT :{?ci_ephemeral} AS _need_flag \gset
\if :_need_flag
  \set ci_ephemeral 0
\endif
SELECT set_config('telvyn.ci_ephemeral', :'ci_ephemeral', false);
DO $$ BEGIN
  IF current_setting('telvyn.ci_ephemeral', true) IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'ABORT: ci-bootstrap-roles.sql requires -v ci_ephemeral=1 (ephemeral CI context only).';
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 0. Identity assertion (DB name must match the one the caller declares).
-- ----------------------------------------------------------------------------
SELECT set_config('telvyn.ci_db', :'db_name', false);
DO $$
DECLARE target text := current_setting('telvyn.ci_db');
BEGIN
  -- (a) DB identity matches the caller's declared name.
  IF current_database() <> target THEN
    RAISE EXCEPTION 'ABORT: connected to %, expected %. Refusing CI bootstrap.', current_database(), target;
  END IF;
  -- (b) Expected PostgreSQL major version (design requires PG >= 18).
  IF current_setting('server_version_num')::int < 180000 THEN
    RAISE EXCEPTION 'ABORT: PostgreSQL % (< 18). Refusing CI bootstrap.', current_setting('server_version');
  END IF;
  -- (c) Fresh, pre-migration state: an initialized/migrated database (a shared
  --     dev/prod DB) has _prisma_migrations. The CI bootstrap runs BEFORE
  --     migrations, so its absence is an additional guard that this is a fresh
  --     ephemeral CI database - a redirected DATABASE_URL to a populated DB is
  --     refused here, not only by the db-name/flag checks.
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = '_prisma_migrations') THEN
    RAISE EXCEPTION 'ABORT: _prisma_migrations present - not a fresh pre-migration database. Refusing CI bootstrap.';
  END IF;
  -- (d) Server identity (INC-DB-001; PR #74 follow-up). The roles below are
  --     CLUSTER-wide, so a fresh database alone does not make the cluster safe:
  --     a new database created on a shared cluster of another project would pass
  --     (a)-(c). Every caller runs this on a Telvyn-only cluster: the ephemeral
  --     GitHub Actions services (database telvyn / telvyn_rls_verify), the Launch
  --     Control workstation clusters (telvyn_ws_*), the local verification
  --     clusters (telvyn_safety_verify, telvyn_clean_verify and their
  --     telvyn_* scratch databases). Refuse any cluster that holds a database
  --     whose name does not start with "telvyn" (other than postgres /
  --     template0 / template1). A name rule, not proof of isolation: it refuses
  --     another project's cluster, and does not by itself make a Telvyn
  --     long-lived cluster disposable (that is (c) plus the callers' own guards).
  IF EXISTS (SELECT 1 FROM pg_database
              WHERE datname NOT IN ('postgres', 'template0', 'template1')
                AND left(datname, 6) <> 'telvyn') THEN
    RAISE EXCEPTION 'ABORT: the cluster holds a non-Telvyn database (%); refusing CI bootstrap on a shared cluster.',
      (SELECT string_agg(datname, ',' ORDER BY datname) FROM pg_database
        WHERE datname NOT IN ('postgres', 'template0', 'template1') AND left(datname, 6) <> 'telvyn');
  END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- BEGIN SERVER-IDENTITY GUARD (S13 bootstrap identity; byte-identical in
-- scripts/db/ci-bootstrap-roles.sql and scripts/db/trust-roles-bootstrap.sql,
-- pinned by apps/api/test/rls-lane-static.unit.test.ts).
--
-- The roles below are CLUSTER-wide, so the caller must declare WHICH server and
-- environment it means, per invocation, and the declaration must match the live
-- server before any CREATE / ALTER ROLE or GRANT runs:
--   -v env_identity=<class>/<name>  class ci | launch | verify | env; equal to the
--                                   database-level marker telvyn.env_identity of
--                                   the connected database (set once by the
--                                   environment's administrator, docs/DEVOPS.md
--                                   "Bootstrap server identity")
--   -v server_port=<port>           the server's own port (current_setting('port'))
--   -v other_dbs=<a,b,...>          every other database the cluster holds besides
--                                   postgres / template0 / template1 (default none);
--                                   an undeclared or a missing database refuses
--   -v system_id=<id>               pg_control_system().system_identifier recorded
--                                   for the environment; REQUIRED for class env
--                                   (staging / production), checked when given
-- Only a SUPERUSER or CREATEROLE login (the bootstrap administrator) may run it.
-- An interlock against a misdirected run, not a security boundary: whoever can
-- set the marker on a server can also declare it.
-- ----------------------------------------------------------------------------
SELECT NOT :{?env_identity} AS _need_env_identity \gset
\if :_need_env_identity
  \set env_identity ''
\endif
SELECT NOT :{?server_port} AS _need_server_port \gset
\if :_need_server_port
  \set server_port ''
\endif
SELECT NOT :{?other_dbs} AS _need_other_dbs \gset
\if :_need_other_dbs
  \set other_dbs ''
\endif
SELECT NOT :{?system_id} AS _need_system_id \gset
\if :_need_system_id
  \set system_id ''
\endif
SELECT set_config('telvyn_boot.env_identity', :'env_identity', false),
       set_config('telvyn_boot.server_port', :'server_port', false),
       set_config('telvyn_boot.other_dbs', :'other_dbs', false),
       set_config('telvyn_boot.system_id', :'system_id', false);
DO $guard$
DECLARE
  v_ident   text := current_setting('telvyn_boot.env_identity');
  v_port    text := current_setting('telvyn_boot.server_port');
  v_sysid   text := current_setting('telvyn_boot.system_id');
  v_others  text[] := CASE WHEN current_setting('telvyn_boot.other_dbs') = '' THEN ARRAY[]::text[]
                           ELSE string_to_array(current_setting('telvyn_boot.other_dbs'), ',') END;
  v_marker  text;
  v_list    text;
BEGIN
  -- (i) Only the bootstrap administrator: no role mutation attempt by a lesser login.
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolcreaterole)) THEN
    RAISE EXCEPTION 'ABORT: bootstrap identity: % is not the bootstrap administrator (SUPERUSER or CREATEROLE); refusing.', current_user;
  END IF;
  -- (ii) A complete, well-formed declaration.
  IF v_ident = '' OR v_port = '' THEN
    RAISE EXCEPTION 'ABORT: bootstrap identity: declare -v env_identity=<class>/<name> and -v server_port=<port>; refusing.';
  END IF;
  IF v_ident !~ '^(ci|launch|verify|env)/[a-z0-9][a-z0-9-]*$' THEN
    RAISE EXCEPTION 'ABORT: bootstrap identity: env_identity % is not ci|launch|verify|env/<name>; refusing.', v_ident;
  END IF;
  IF v_ident LIKE 'env/%' AND v_sysid = '' THEN
    RAISE EXCEPTION 'ABORT: bootstrap identity: class env requires -v system_id=<recorded system identifier>; refusing.';
  END IF;
  -- (iii) Server port.
  IF current_setting('port') IS DISTINCT FROM v_port THEN
    RAISE EXCEPTION 'ABORT: bootstrap identity: server port % is not the declared %; refusing.', current_setting('port'), v_port;
  END IF;
  -- (iv) Server-side marker on the connected database (database level only).
  SELECT substr(c, strpos(c, '=') + 1) INTO v_marker
    FROM pg_db_role_setting s CROSS JOIN LATERAL unnest(s.setconfig) AS c
   WHERE s.setrole = 0
     AND s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
     AND split_part(c, '=', 1) = 'telvyn.env_identity';
  IF v_marker IS DISTINCT FROM v_ident THEN
    RAISE EXCEPTION 'ABORT: bootstrap identity: database marker telvyn.env_identity is %, declared %; refusing.', coalesce(v_marker, '<missing>'), v_ident;
  END IF;
  -- (v) The set of databases equals the declaration.
  SELECT string_agg(datname, ',' ORDER BY datname) INTO v_list FROM pg_database
   WHERE datname NOT IN ('postgres', 'template0', 'template1')
     AND datname <> current_database() AND NOT (datname = ANY (v_others));
  IF v_list IS NOT NULL THEN
    RAISE EXCEPTION 'ABORT: bootstrap identity: the cluster holds undeclared database(s) %; refusing.', v_list;
  END IF;
  SELECT string_agg(d, ',' ORDER BY d) INTO v_list FROM unnest(v_others) AS d
   WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = d);
  IF v_list IS NOT NULL THEN
    RAISE EXCEPTION 'ABORT: bootstrap identity: declared database(s) % not on this server; refusing.', v_list;
  END IF;
  -- (vi) Data-directory identity (initdb system identifier), when declared.
  IF v_sysid <> '' AND (SELECT system_identifier::text FROM pg_control_system()) IS DISTINCT FROM v_sysid THEN
    RAISE EXCEPTION 'ABORT: bootstrap identity: system identifier is not the declared one; refusing.';
  END IF;
  RAISE NOTICE 'BOOTSTRAP_IDENTITY_OK env_identity=% port=% databases=% system_id=%',
    v_ident, v_port, current_database() || CASE WHEN cardinality(v_others) > 0 THEN ',' || array_to_string(v_others, ',') ELSE '' END,
    CASE WHEN v_sysid = '' THEN 'not-declared' ELSE 'match' END;
END
$guard$;
-- END SERVER-IDENTITY GUARD
-- ----------------------------------------------------------------------------

-- ----------------------------------------------------------------------------
-- 1. Role creation (idempotent; fail-closed on unexpected elevated attributes).
--    Login roles are created WITHOUT a password here; the separate masked CI
--    step sets per-run ephemeral passwords. telvyn_ledger_fn is NOLOGIN.
-- ----------------------------------------------------------------------------
DO $$
DECLARE r pg_roles%ROWTYPE;
BEGIN
  -- telvyn_migrator - owns the application schema objects, runs the migrations.
  SELECT * INTO r FROM pg_roles WHERE rolname = 'telvyn_migrator';
  IF NOT FOUND THEN
    CREATE ROLE telvyn_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT;
  ELSE
    IF r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolbypassrls OR r.rolreplication THEN
      RAISE EXCEPTION 'ABORT: telvyn_migrator exists with elevated attributes; refusing to adopt.';
    END IF;
    ALTER ROLE telvyn_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT;
  END IF;

  -- telvyn_ledger_fn - future SECURITY DEFINER function owner (13-1B+C). NOLOGIN,
  -- no privileges here (no ledger objects exist in this slice).
  SELECT * INTO r FROM pg_roles WHERE rolname = 'telvyn_ledger_fn';
  IF NOT FOUND THEN
    CREATE ROLE telvyn_ledger_fn NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT;
  ELSE
    IF r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolbypassrls OR r.rolreplication OR r.rolcanlogin THEN
      RAISE EXCEPTION 'ABORT: telvyn_ledger_fn exists with unexpected attributes; refusing to adopt.';
    END IF;
    ALTER ROLE telvyn_ledger_fn NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT;
  END IF;

  -- telvyn_app - restricted runtime application role.
  SELECT * INTO r FROM pg_roles WHERE rolname = 'telvyn_app';
  IF NOT FOUND THEN
    CREATE ROLE telvyn_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT;
  ELSE
    IF r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolbypassrls OR r.rolreplication THEN
      RAISE EXCEPTION 'ABORT: telvyn_app exists with elevated attributes; refusing to adopt.';
    END IF;
    ALTER ROLE telvyn_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT;
  END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 2. Membership guard - no managed role may be a member of another managed role
--    (no SET ROLE escalation). This bootstrap grants NO role memberships.
-- ----------------------------------------------------------------------------
DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n
  FROM pg_auth_members m
  JOIN pg_roles child  ON child.oid  = m.member
  JOIN pg_roles parent ON parent.oid = m.roleid
  WHERE child.rolname IN ('telvyn_migrator','telvyn_app','telvyn_ledger_fn');
  IF n > 0 THEN
    RAISE EXCEPTION 'ABORT: a managed role unexpectedly holds a role membership; refusing (SET ROLE escalation risk).';
  END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 3. PUBLIC hardening + explicit least-privilege grants.
-- ----------------------------------------------------------------------------
REVOKE ALL ON DATABASE :"db_name" FROM PUBLIC;
REVOKE ALL ON SCHEMA  public      FROM PUBLIC;

-- Migrator: connect, use + CREATE in public (owns the objects it creates).
GRANT CONNECT ON DATABASE :"db_name" TO telvyn_migrator;
GRANT USAGE, CREATE ON SCHEMA public TO telvyn_migrator;

-- App: connect + USE public, NO CREATE (no DDL / object creation).
GRANT CONNECT ON DATABASE :"db_name" TO telvyn_app;
GRANT USAGE ON SCHEMA public         TO telvyn_app;

-- Ledger function owner (telvyn_ledger_fn, Phase 13-1B+C): CONNECT + USAGE on
-- public so the SECURITY DEFINER billing.ledger_post it owns can reach the public
-- ledger tables and the "Currency" enum. An ADMIN-granted persistent ROLE
-- privilege (telvyn_migrator does not own schema public and cannot grant USAGE on
-- it, so the ledger migration deliberately does not). Still NO table/DDL
-- privileges here; the ledger per-table DML grants + function ownership transfer
-- are done by the ledger migration itself.
GRANT CONNECT ON DATABASE :"db_name" TO telvyn_ledger_fn;
GRANT USAGE ON SCHEMA public         TO telvyn_ledger_fn;
-- NO ALTER DEFAULT PRIVILEGES - future financial tables are not auto-exposed.
