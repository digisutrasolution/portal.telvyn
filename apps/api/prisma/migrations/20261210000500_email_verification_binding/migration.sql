-- =============================================================================
-- Phase 13-3F / WS-A — EMAIL-VERIFY-001: email verification bound in the database.
--
-- Before: the general runtime (telvyn_app) could write "User"."email" and
-- "User"."emailVerifiedAt" freely. Changing a user's email kept the old verification,
-- and the general API could mark any address verified. Step-up confirmation delivery
-- (13-3C-V) trusts "emailVerifiedAt"; the EMAIL_CHANGED governance revocation only
-- protected the funding purposes.
--
-- After:
--   EV001  billing.user_email_verification_guard (BEFORE INSERT OR UPDATE on "User",
--          SECURITY INVOKER, owner telvyn_migrator):
--            * an email change always clears "emailVerifiedAt", for every writer;
--            * only telvyn_identity_fn (the definer below) and telvyn_migrator
--              (fixtures / seed) may set a non-NULL "emailVerifiedAt"; clearing it stays
--              allowed for everyone who may update the row.
--   billing.user_email_change_tokens (AFTER UPDATE OF "email", SECURITY DEFINER, owner
--          telvyn_identity_fn): an email change marks every open VERIFY_EMAIL token of the
--          user used, so a link sent to the old address can never verify the new one.
--   EV002 / EV003  billing.email_verification_confirm(token_hash) (SECURITY DEFINER,
--          owner telvyn_identity_fn, EXECUTE telvyn_app only): consumes one open,
--          unexpired VERIFY_EMAIL token and sets "emailVerifiedAt" atomically. Lock
--          order is the user row, then the token row, the same as an email change.
--   telvyn_app loses UPDATE ("emailVerifiedAt") on "User" (ci-bootstrap-grants.sql
--          no longer grants it either).
--
-- Residual (recorded as EMAIL-VERIFY-002): the general API still mints the verification
-- token and queues the email, so a compromised API can verify an address it controls.
-- Moving issuance into the authentication-trust process is a separate change.
-- Additive. No existing row is changed. Runs as telvyn_migrator inside the migration
-- window (scripts/db/ledger-migration-pre.sql grants SET on telvyn_identity_fn).
-- =============================================================================

DO $$
BEGIN
  IF NOT pg_has_role(current_user, 'telvyn_identity_fn', 'SET') THEN
    RAISE EXCEPTION 'migration window not open - run scripts/db/ledger-migration-pre.sql first';
  END IF;
  IF to_regprocedure('billing.email_verification_confirm(text)') IS NOT NULL
     OR to_regprocedure('billing.user_email_verification_guard()') IS NOT NULL
     OR to_regprocedure('billing.user_email_change_tokens()') IS NOT NULL
     OR to_regprocedure('billing.financial_audit_operation_allowlist()') IS NULL THEN
    RAISE EXCEPTION 'migration order is broken (20261210000300 must run first; 000500 must not run twice)';
  END IF;
END
$$;

-- ============================ owner privileges (column level) =================
GRANT USAGE ON SCHEMA "billing" TO telvyn_identity_fn; -- name resolution only (CREATE is temporary, below)
GRANT SELECT ("id", "deletedAt", "emailVerifiedAt") ON public."User" TO telvyn_identity_fn;
GRANT UPDATE ("emailVerifiedAt", "updatedAt") ON public."User" TO telvyn_identity_fn;
GRANT SELECT ("id", "userId", "type", "tokenHash", "expiresAt", "usedAt") ON public."EmailToken" TO telvyn_identity_fn;
GRANT UPDATE ("usedAt") ON public."EmailToken" TO telvyn_identity_fn;

-- ============================ EV001 guard (invoker, owner telvyn_migrator) =====
CREATE FUNCTION "billing"."user_email_verification_guard"()
  RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW."email" IS DISTINCT FROM OLD."email" THEN
    NEW."emailVerifiedAt" := NULL;
    RETURN NEW;
  END IF;
  IF NEW."emailVerifiedAt" IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW."emailVerifiedAt" IS DISTINCT FROM OLD."emailVerifiedAt")
     AND current_user NOT IN ('telvyn_identity_fn', 'telvyn_migrator') THEN
    RAISE EXCEPTION 'email verification is recorded only by billing.email_verification_confirm'
      USING ERRCODE = 'EV001';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION "billing"."user_email_verification_guard"() FROM PUBLIC;
CREATE TRIGGER "user_email_verification_guard" BEFORE INSERT OR UPDATE ON public."User"
  FOR EACH ROW EXECUTE FUNCTION "billing"."user_email_verification_guard"();

-- ============================ definers (owner telvyn_identity_fn) ==============
GRANT CREATE ON SCHEMA "billing" TO telvyn_identity_fn;
SET LOCAL ROLE telvyn_identity_fn;

CREATE FUNCTION "billing"."user_email_change_tokens"()
  RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  UPDATE public."EmailToken" t SET "usedAt" = (now() AT TIME ZONE 'UTC')
   WHERE t."userId" = NEW."id" AND t."type" = 'VERIFY_EMAIL'::public."EmailTokenType" AND t."usedAt" IS NULL;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION "billing"."user_email_change_tokens"() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "billing"."user_email_change_tokens"() TO telvyn_migrator; -- to create the trigger

CREATE FUNCTION "billing"."email_verification_confirm"(p_token_hash text)
  RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '2s' AS $fn$
DECLARE
  v_now timestamp(3) := (now() AT TIME ZONE 'UTC');
  v_user uuid;
  v_token uuid;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid verification token' USING ERRCODE = 'EV002';
  END IF;
  SELECT t."userId" INTO v_user FROM public."EmailToken" t WHERE t."tokenHash" = p_token_hash;
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'invalid or expired verification token' USING ERRCODE = 'EV003';
  END IF;
  -- Lock order: the user row, then the token (an email change locks the user row and
  -- then invalidates the tokens).
  PERFORM 1 FROM public."User" u WHERE u."id" = v_user AND u."deletedAt" IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invalid or expired verification token' USING ERRCODE = 'EV003';
  END IF;
  SELECT t."id" INTO v_token FROM public."EmailToken" t
   WHERE t."tokenHash" = p_token_hash AND t."userId" = v_user
     AND t."type" = 'VERIFY_EMAIL'::public."EmailTokenType" AND t."usedAt" IS NULL AND t."expiresAt" >= v_now
   FOR UPDATE;
  IF v_token IS NULL THEN
    RAISE EXCEPTION 'invalid or expired verification token' USING ERRCODE = 'EV003';
  END IF;
  UPDATE public."EmailToken" SET "usedAt" = v_now WHERE "id" = v_token;
  UPDATE public."User" SET "emailVerifiedAt" = v_now, "updatedAt" = v_now WHERE "id" = v_user;
  RETURN v_user;
END
$fn$;
REVOKE ALL ON FUNCTION "billing"."email_verification_confirm"(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "billing"."email_verification_confirm"(text) TO telvyn_app;

RESET ROLE;
REVOKE CREATE ON SCHEMA "billing" FROM telvyn_identity_fn;

CREATE TRIGGER "user_email_change_tokens" AFTER UPDATE OF "email" ON public."User"
  FOR EACH ROW WHEN (OLD."email" IS DISTINCT FROM NEW."email")
  EXECUTE FUNCTION "billing"."user_email_change_tokens"();

-- ============================ general runtime ==================================
REVOKE UPDATE ("emailVerifiedAt") ON public."User" FROM telvyn_app;

-- ============================ assertions =======================================
DO $$
DECLARE v_txt text;
BEGIN
  IF (SELECT count(*) FROM pg_proc p
       WHERE p.oid IN ('billing.email_verification_confirm(text)'::regprocedure, 'billing.user_email_change_tokens()'::regprocedure)
         AND p.prosecdef AND p.proowner = 'telvyn_identity_fn'::regrole
         AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig)) <> 2 THEN
    RAISE EXCEPTION 'ASSERT: the email-verification definers must be hardened and owned by telvyn_identity_fn';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'billing.user_email_verification_guard()'::regprocedure
                   AND NOT p.prosecdef AND p.proowner = 'telvyn_migrator'::regrole
                   AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig)) THEN
    RAISE EXCEPTION 'ASSERT: user_email_verification_guard must be a hardened invoker function owned by telvyn_migrator';
  END IF;
  SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
    FROM pg_proc p, aclexplode(p.proacl) a
   WHERE p.oid = 'billing.email_verification_confirm(text)'::regprocedure AND a.privilege_type = 'EXECUTE';
  IF v_txt IS DISTINCT FROM 'telvyn_app,telvyn_identity_fn' THEN
    RAISE EXCEPTION 'ASSERT: email_verification_confirm EXECUTE grantees: %', coalesce(v_txt, '<none>');
  END IF;
  FOREACH v_txt IN ARRAY ARRAY['telvyn_app', 'telvyn_authn', 'telvyn_finance', 'public'] LOOP
    IF has_function_privilege(v_txt, 'billing.user_email_change_tokens()', 'EXECUTE')
       OR has_function_privilege(v_txt, 'billing.user_email_verification_guard()', 'EXECUTE') THEN
      RAISE EXCEPTION 'ASSERT: % may execute an email-verification trigger function', v_txt;
    END IF;
  END LOOP;
  IF has_column_privilege('telvyn_app', 'public."User"', 'emailVerifiedAt', 'UPDATE') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_app may still UPDATE "User"."emailVerifiedAt"';
  END IF;
  IF has_table_privilege('telvyn_identity_fn', 'public."User"', 'INSERT,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR has_column_privilege('telvyn_identity_fn', 'public."User"', 'email', 'UPDATE')
     OR has_column_privilege('telvyn_identity_fn', 'public."User"', 'passwordHash', 'SELECT')
     OR has_column_privilege('telvyn_identity_fn', 'public."User"', 'mfaSecretEnc', 'SELECT')
     OR has_table_privilege('telvyn_identity_fn', 'public."EmailToken"', 'INSERT,DELETE,TRUNCATE')
     OR has_schema_privilege('telvyn_identity_fn', 'billing', 'CREATE') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_identity_fn holds more than the verification columns';
  END IF;
  IF (SELECT count(*) FROM pg_trigger
       WHERE tgrelid = 'public."User"'::regclass AND tgenabled = 'O'
         AND tgname IN ('user_email_verification_guard', 'user_email_change_tokens')) <> 2 THEN
    RAISE EXCEPTION 'ASSERT: email-verification triggers missing';
  END IF;
END
$$;
