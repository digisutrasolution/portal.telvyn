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
-- SAFETY: refuses to run unless the caller passes BOTH
--   -v confirm_target=1      (explicit intent)
--   -v db_name=<database>    (asserted against the live connection)
-- and fails closed on any pre-existing role with elevated attributes or with any
-- role membership (SET ROLE escalation).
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
-- NO table, sequence, function or default privileges here (migration-owned).
