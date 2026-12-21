-- =============================================================================
-- Telvyn - CI EPHEMERAL runtime grant matrix (Slice 13-1A.7A).
-- Companion to scripts/db/ci-bootstrap-roles.sql.
--
-- RUN ORDER: AFTER ci-bootstrap-roles.sql AND after `prisma migrate deploy`
-- (run as telvyn_migrator) has created the application tables.
--
-- Grants the restricted runtime role (telvyn_app) the minimum table privileges
-- for the EXISTING application modules in the ephemeral CI database. Same
-- security rules as scripts/db/ledger-dev-grants.sql: append-only audit/event
-- tables stay immutable to runtime (SELECT+INSERT only); runtime gets nothing on
-- _prisma_migrations; NO blanket future-table grant / NO default privileges.
--
-- RUN AS: the ephemeral CI bootstrap administrator.
-- SAFETY: requires -v ci_ephemeral=1 and -v db_name=<database> (asserted).
-- =============================================================================

\set ON_ERROR_STOP on

-- Require the explicit ephemeral-CI flag (fail closed - NON-ZERO exit - if absent/!=1).
SELECT NOT :{?ci_ephemeral} AS _need_flag \gset
\if :_need_flag
  \set ci_ephemeral 0
\endif
SELECT set_config('telvyn.ci_ephemeral', :'ci_ephemeral', false);
DO $$ BEGIN
  IF current_setting('telvyn.ci_ephemeral', true) IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'ABORT: ci-bootstrap-grants.sql requires -v ci_ephemeral=1 (ephemeral CI context only).';
  END IF;
END $$;

SELECT set_config('telvyn.ci_db', :'db_name', false);
DO $$
DECLARE
  t text;
  target text := current_setting('telvyn.ci_db');
  -- Append-only tables: runtime may read + insert, never update/delete
  -- (audit/security immutability). Verified against app code (no update/delete).
  immutable_tables text[] := ARRAY[
    'AuditLog', 'SecurityEvent', 'LoginAttempt', 'HealthEvent', 'FraudEvent'
  ];
  -- Financial ledger tables (Phase 13-1B+C): runtime gets NO direct DML at all —
  -- the ONLY sanctioned write path is EXECUTE billing.ledger_post (SECURITY
  -- DEFINER), granted by the ledger migration itself; reads are via restricted
  -- projections in a later slice. They are explicitly EXCLUDED from this generic
  -- runtime grant loop so telvyn_app can never INSERT/UPDATE/DELETE/SELECT them.
  ledger_tables text[] := ARRAY[
    'LedgerAccount', 'LedgerTransaction', 'LedgerLeg', 'IdempotencyKey'
  ];
  -- Commercial billing tables with NO runtime privilege (Phase 13-2B S3, owner
  -- decision E — least privilege). Excluded from this loop and actively revoked
  -- so a re-run can never widen access. They stay without runtime privilege:
  -- provisioning (S5) and lifecycle transitions (S6, ADR-0022 Amendment 6
  -- superseding the BA-13 runtime-UPDATE clause) run only through SECURITY
  -- DEFINER functions.
  no_runtime_tables text[] := ARRAY[
    'BillingAccount',
    'BillingAccountTransition',
    -- Phase 13-3A (ADR-0023 TB-R7/R8): owner-only catalogue and the definer-only
    -- posting authorization.
    'FinancialOperation',
    'LedgerPostingAuthorization',
    -- Phase 13-3C (ADR-0026 F4/F9): funding requests are written only by the
    -- telvyn_ledger_fn definer functions; confirmations and the authn outbox belong
    -- to telvyn_authn. The general runtime holds nothing on any of them.
    'PrepaidFundingRequest',
    'StepUpConfirmation',
    'AuthnMessageOutbox',
    -- Phase 13-3E (ADR-0028 R9): bank reconciliation evidence and decisions are
    -- written only by the telvyn_ledger_fn definers and read only through the
    -- billing.recon.read definers.
    'BankReceivingAccount',
    'BankStatementImport',
    'BankTransaction',
    'ReconciliationMatch',
    'ReconciliationException',
    -- Step 14 slice 3 (ADR-0033 Q13/Q14): the customer tariff foundation is inert and
    -- value-free; no runtime identity reads or writes it until a later slice grants
    -- exactly what it needs. Step 14 slice 4 (migration 57) reads them only through the
    -- definer billing.rating_admission_resolve (EXECUTE telvyn_app, granted by the migration);
    -- this script never grants a tariff table to the runtime.
    'RatingPolicy',
    'Tariff',
    'TariffVersion',
    'TariffRate',
    'TariffAssignment'
  ];
  -- Financial step-up grants (Phase 13-2B S1, BA-15). Phase 13-3A (ADR-0023
  -- TB-R5/R12): the GENERAL runtime role holds NOTHING here - issuance belongs to
  -- telvyn_authn, consumption to telvyn_finance (granted by the migration; this
  -- script only ever revokes from telvyn_app, so a re-run cannot re-widen it).
  step_up_tables text[] := ARRAY[
    'StepUpGrant'
  ];
  -- Financial audit events (Phase 13-2B S2, BA-14). Phase 13-3A (ADR-0023
  -- TB-R6/R12): the GENERAL runtime role holds NOTHING here - telvyn_finance
  -- appends (granted by the migration); this script only revokes from telvyn_app.
  financial_audit_tables text[] := ARRAY[
    'FinancialAuditEvent'
  ];
  -- Financial permission governance (Phase 13-3B, ADR-0024 G-R6): every write goes
  -- through the telvyn_fin_gov definer functions. The GENERAL runtime role keeps
  -- only the migration-defined column read of FinancialPermissionAssignment (the
  -- TenantGuard effective-authority columns); this script never widens it.
  governance_tables text[] := ARRAY[
    'FinancialPermissionPolicy',
    'FinancialPermissionRequest',
    'FinancialPermissionAssignment',
    'FinancialPermissionEvent'
  ];
BEGIN
  IF current_database() <> target THEN
    RAISE EXCEPTION 'ABORT: connected to %, expected %. Refusing to grant.', current_database(), target;
  END IF;

  FOR t IN
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'
    ORDER BY tablename
  LOOP
    IF t = ANY(ledger_tables) THEN
      CONTINUE;  -- ledger tables: runtime has EXECUTE on ledger_post only, no table DML
    ELSIF t = ANY(no_runtime_tables) THEN
      EXECUTE format('REVOKE ALL ON public.%I FROM telvyn_app', t);
    ELSIF t = ANY(step_up_tables) THEN
      EXECUTE format('REVOKE ALL ON public.%I FROM telvyn_app', t);
    ELSIF t = ANY(financial_audit_tables) THEN
      EXECUTE format('REVOKE ALL ON public.%I FROM telvyn_app', t);
    ELSIF t = ANY(governance_tables) THEN
      EXECUTE format('REVOKE ALL ON public.%I FROM telvyn_app', t);
      IF t = 'FinancialPermissionAssignment' THEN
        EXECUTE 'GRANT SELECT ("id", "membershipId", "permissionKey", "status") ON public."FinancialPermissionAssignment" TO telvyn_app';
      END IF;
    ELSIF t = 'User' THEN
      -- TB-RR-1 (20261201090200): the TOTP material ("mfaSecretEnc", "mfaLastTotpStep")
      -- is unreadable to the general runtime; every other column stays readable and
      -- INSERT / DELETE stay table-level (the AZ010 guard owns the MFA columns).
      EXECUTE 'REVOKE ALL ON public."User" FROM telvyn_app';
      EXECUTE 'GRANT INSERT, DELETE ON public."User" TO telvyn_app';
      -- 20261201090300: UPDATE per column - never the MFA columns or the key (no AZ010 equality oracle).
      -- 20261210000500 (EMAIL-VERIFY-001): never "emailVerifiedAt" either - only the definer
      -- billing.email_verification_confirm (owner telvyn_identity_fn) records a verification.
      EXECUTE 'GRANT UPDATE ("tenantId", "email", "passwordHash", "fullName", "status", '
              '"failedLogins", "lockedUntil", "createdAt", "updatedAt", "deletedAt") ON public."User" TO telvyn_app';
      EXECUTE 'GRANT SELECT ("id", "tenantId", "email", "passwordHash", "fullName", "status", "emailVerifiedAt", "mfaEnabled", '
              '"failedLogins", "lockedUntil", "createdAt", "updatedAt", "deletedAt") ON public."User" TO telvyn_app';
    ELSIF t = ANY(immutable_tables) THEN
      EXECUTE format('GRANT SELECT, INSERT ON public.%I TO telvyn_app', t);
    ELSE
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO telvyn_app', t);
    END IF;
  END LOOP;

  -- Runtime must NOT touch migration metadata.
  EXECUTE 'REVOKE ALL ON public."_prisma_migrations" FROM telvyn_app';
END
$$;

-- No sequences in this schema (uuidv7() PKs); if ever introduced, grant
-- USAGE, SELECT on them explicitly here - never a blanket future grant.
