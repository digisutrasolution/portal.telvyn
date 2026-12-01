-- =============================================================================
-- TB-RR-1 process isolation (ADR-0025 I8): the general runtime cannot READ the
-- TOTP material.
--
-- Writes are already closed: the AZ010 guard (20261130190000 C2) refuses any
-- telvyn_app INSERT/UPDATE that sets or changes "mfaEnabled", "mfaSecretEnc" or
-- "mfaLastTotpStep". Reads were not: telvyn_app held table-level SELECT on
-- "User", so a compromised general API could read every "mfaSecretEnc". Secrets
-- in the new "m1:" envelope need MFA_ENCRYPTION_KEY (authentication service
-- only), but LEGACY ciphertext is decryptable with APP_ENCRYPTION_KEY, which the
-- general API holds - a compromised API could derive TOTP codes and obtain
-- genuine step-up evidence from the authentication service.
--
-- After: telvyn_app reads every "User" column EXCEPT "mfaSecretEnc" and
-- "mfaLastTotpStep" (column grants). The general API names its columns
-- (src/auth/user-columns.ts). INSERT / UPDATE / DELETE are unchanged (AZ010 still
-- guards the MFA columns; referencing them in an expression or RETURNING now
-- needs the SELECT it no longer has).
--
-- Runs as telvyn_migrator (owner of public tables). No row is modified. No
-- migration window is required.
-- =============================================================================

DO $$
BEGIN
  IF current_setting('server_version_num')::int < 180000 THEN
    RAISE EXCEPTION 'process isolation requires PostgreSQL 18+';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'telvyn_app') THEN
    RAISE EXCEPTION 'runtime identity telvyn_app missing - run scripts/db/trust-roles-bootstrap.sql first';
  END IF;
END
$$;

-- Revoking the table-level SELECT also drops any column-level SELECT, so the
-- column grant follows it.
REVOKE SELECT ON "User" FROM telvyn_app;
GRANT SELECT ("id", "tenantId", "email", "passwordHash", "fullName", "status", "emailVerifiedAt", "mfaEnabled",
              "failedLogins", "lockedUntil", "createdAt", "updatedAt", "deletedAt") ON "User" TO telvyn_app;

-- Fail closed: exactly the documented read set, every other column denied.
DO $$
DECLARE
  r record;
  v_allowed text[] := ARRAY['id','tenantId','email','passwordHash','fullName','status','emailVerifiedAt','mfaEnabled',
                            'failedLogins','lockedUntil','createdAt','updatedAt','deletedAt'];
BEGIN
  IF has_table_privilege('telvyn_app', 'public."User"', 'SELECT') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_app still holds table-level SELECT on User';
  END IF;
  FOR r IN SELECT a.attname FROM pg_attribute a
            WHERE a.attrelid = 'public."User"'::regclass AND a.attnum > 0 AND NOT a.attisdropped LOOP
    IF has_column_privilege('telvyn_app', 'public."User"', r.attname, 'SELECT') IS DISTINCT FROM (r.attname = ANY (v_allowed)) THEN
      RAISE EXCEPTION 'ASSERT: telvyn_app SELECT on User.% is wrong', r.attname;
    END IF;
  END LOOP;
  IF has_column_privilege('telvyn_app', 'public."User"', 'mfaSecretEnc', 'SELECT')
     OR has_column_privilege('telvyn_app', 'public."User"', 'mfaLastTotpStep', 'SELECT') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_app can read TOTP material';
  END IF;
END
$$;
