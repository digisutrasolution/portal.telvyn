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
