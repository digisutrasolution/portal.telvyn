-- =============================================================================
-- Telvyn - financial trust-boundary runtime identities (Phase 13-3A, ADR-0023 TB-R1).
--
-- Creates (idempotently) the two additional least-privilege runtime LOGIN roles:
--   telvyn_authn    MFA state + step-up grant issuance (trusted authentication)
--   telvyn_finance  financial execution (financial functions, grant consumption,
--                   financial audit)
-- and gives them CONNECT on the target database + USAGE on schema public only.
-- Every table / column / function privilege is granted by the migration
-- 20261130190000_financial_trust_boundary (owner-managed, drift-checked).
--
-- RUN AS: the cluster/bootstrap administrator, BEFORE `prisma migrate deploy`
-- applies 20261130190000 (that migration fails closed if the roles are missing or
-- elevated). Safe to re-run. Contains NO passwords: login passwords are set by a
-- separate masked step (CI) or by the operator from the secret manager.
--
-- SAFETY: refuses to run unless the caller passes
--   -v confirm_target=1      (explicit intent)
--   -v db_name=<database>    (asserted against the live connection)
--   -v env_identity=<class>/<name> -v server_port=<port> [-v other_dbs=a,b]
--   [-v system_id=<id>, required for class env = staging / production]
--                            (server-identity declaration, checked against the live
--                            server, its marker and its databases - SERVER-IDENTITY GUARD)
-- and fails closed on any pre-existing role with elevated attributes or with any
-- role membership (SET ROLE escalation). Every caller (CI workflows, ws-env.ps1,
-- the verification runbooks, deploy runbook step 4.1) passes the declaration.
-- =============================================================================

\set ON_ERROR_STOP on

SELECT NOT :{?confirm_target} AS _need_flag \gset
\if :_need_flag
  \set confirm_target 0
\endif
SELECT set_config('telvyn.confirm_target', :'confirm_target', false);
SELECT set_config('telvyn.trust_db', :'db_name', false);
DO $$
BEGIN
  IF current_setting('telvyn.confirm_target', true) IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'ABORT: trust-roles-bootstrap.sql requires -v confirm_target=1.';
  END IF;
  IF current_database() <> current_setting('telvyn.trust_db') THEN
    RAISE EXCEPTION 'ABORT: connected to %, expected %. Refusing.', current_database(), current_setting('telvyn.trust_db');
  END IF;
  IF current_setting('server_version_num')::int < 180000 THEN
    RAISE EXCEPTION 'ABORT: PostgreSQL % (< 18). Refusing.', current_setting('server_version');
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

DO $$
DECLARE
  r pg_roles%ROWTYPE;
  v_name text;
BEGIN
  FOREACH v_name IN ARRAY ARRAY['telvyn_authn', 'telvyn_finance'] LOOP
    SELECT * INTO r FROM pg_roles WHERE rolname = v_name;
    IF NOT FOUND THEN
      EXECUTE format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT', v_name);
    ELSE
      IF r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolbypassrls OR r.rolreplication THEN
        RAISE EXCEPTION 'ABORT: % exists with elevated attributes; refusing to adopt.', v_name;
      END IF;
      EXECUTE format('ALTER ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT', v_name);
    END IF;
  END LOOP;

  -- Phase 13-3B (ADR-0024): NOLOGIN owner of the financial-governance
  -- SECURITY DEFINER functions. Never a login, never a member of anything.
  SELECT * INTO r FROM pg_roles WHERE rolname = 'telvyn_fin_gov';
  IF NOT FOUND THEN
    CREATE ROLE telvyn_fin_gov NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT;
  ELSIF r.rolcanlogin OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolbypassrls OR r.rolreplication THEN
    RAISE EXCEPTION 'ABORT: telvyn_fin_gov exists with elevated attributes; refusing to adopt.';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles c ON c.oid = m.member
              WHERE c.rolname = 'telvyn_fin_gov') THEN
    RAISE EXCEPTION 'ABORT: telvyn_fin_gov holds a role membership; refusing.';
  END IF;

  -- Phase 13-3F (RECON-OWNER-001): NOLOGIN owner of the bank-reconciliation
  -- SECURITY DEFINER functions (ADR-0028). Separate from telvyn_ledger_fn so the
  -- reconciliation definers hold no ledger / funding write privilege. Never a login,
  -- never a member of anything.
  SELECT * INTO r FROM pg_roles WHERE rolname = 'telvyn_recon_fn';
  IF NOT FOUND THEN
    CREATE ROLE telvyn_recon_fn NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT;
  ELSIF r.rolcanlogin OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolbypassrls OR r.rolreplication THEN
    RAISE EXCEPTION 'ABORT: telvyn_recon_fn exists with elevated attributes; refusing to adopt.';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles c ON c.oid = m.member
              WHERE c.rolname = 'telvyn_recon_fn') THEN
    RAISE EXCEPTION 'ABORT: telvyn_recon_fn holds a role membership; refusing.';
  END IF;

  -- Phase 13-3F (EMAIL-VERIFY-001): NOLOGIN owner of the email-verification SECURITY
  -- DEFINER functions. It holds only the identity columns those functions need: never
  -- a login, never a member of anything.
  SELECT * INTO r FROM pg_roles WHERE rolname = 'telvyn_identity_fn';
  IF NOT FOUND THEN
    CREATE ROLE telvyn_identity_fn NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT;
  ELSIF r.rolcanlogin OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolbypassrls OR r.rolreplication THEN
    RAISE EXCEPTION 'ABORT: telvyn_identity_fn exists with elevated attributes; refusing to adopt.';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles c ON c.oid = m.member
              WHERE c.rolname = 'telvyn_identity_fn') THEN
    RAISE EXCEPTION 'ABORT: telvyn_identity_fn holds a role membership; refusing.';
  END IF;

  -- No runtime identity may be a member of any role, nor may any runtime identity
  -- be granted to another role (no SET ROLE path between trust domains).
  IF EXISTS (
    SELECT 1 FROM pg_auth_members m
      JOIN pg_roles child ON child.oid = m.member
      JOIN pg_roles parent ON parent.oid = m.roleid
     WHERE child.rolname IN ('telvyn_app', 'telvyn_authn', 'telvyn_finance')
        OR parent.rolname IN ('telvyn_app', 'telvyn_authn', 'telvyn_finance')
  ) THEN
    RAISE EXCEPTION 'ABORT: a runtime identity holds or confers a role membership; refusing.';
  END IF;
END
$$;

GRANT CONNECT ON DATABASE :"db_name" TO telvyn_authn, telvyn_finance;
GRANT USAGE ON SCHEMA public TO telvyn_authn, telvyn_finance;
-- Governance function owner: schema USAGE only (persistent role bootstrap grant,
-- like telvyn_ledger_fn); its table/column privileges are migration-owned.
GRANT USAGE ON SCHEMA public TO telvyn_fin_gov;
-- Reconciliation function owner (13-3F, RECON-OWNER-001): same shape as telvyn_fin_gov.
GRANT USAGE ON SCHEMA public TO telvyn_recon_fn;
-- Email-verification function owner (13-3F, EMAIL-VERIFY-001): same shape.
GRANT USAGE ON SCHEMA public TO telvyn_identity_fn;
-- NO table, sequence, function or default privileges here (migration-owned).
