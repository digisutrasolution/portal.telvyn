-- ADR-0030 prototype: admin step BEFORE `migrate` (profile ws-e only). Idempotent.
-- Creates the NOLOGIN owner of the RLS definer functions and lets telvyn_migrator SET ROLE to it
-- for the duration of the migration only (same pattern as ledger-migration-pre.sql).
\set ON_ERROR_STOP 1
DO $$ BEGIN IF current_setting('telvyn.e2e_instance', true) IS DISTINCT FROM 'telvyn-launch/ws-e' THEN
  RAISE EXCEPTION 'roles-pre.sql refuses to run outside profile ws-e'; END IF; END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'telvyn_rls_definer') THEN
    CREATE ROLE telvyn_rls_definer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT;
  END IF;
END $$;
GRANT USAGE ON SCHEMA public TO telvyn_rls_definer;
GRANT telvyn_rls_definer TO telvyn_migrator WITH INHERIT FALSE, SET TRUE;
SELECT 'RLS_ROLES_PRE_OK';
