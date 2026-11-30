-- Phase 13-3B — governance function ACL correction (ADR-0024 §Implementation note).
--
-- 20261130210000 issued its REVOKE ... FROM PUBLIC / GRANT EXECUTE statements for
-- the telvyn_fin_gov-owned functions after RESET ROLE, i.e. as a non-owner, where
-- PostgreSQL treats them as no-ops (warning only). This migration re-issues them
-- AS THE OWNER. Detected by scripts/db/ledger-drift-check.sql (TB-R2 allow-list)
-- before any commit. The intervening state was inert: every entry point requires
-- an ACTIVE billing.governance.* assignment, none can exist before this migration
-- in the same deploy, and the trigger functions cannot be called directly.
-- Additive only; 20261130210000 is not edited.

SET LOCAL ROLE telvyn_fin_gov;

REVOKE ALL ON FUNCTION "billing"."fin_gov_actor_check"(uuid, uuid, uuid, uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_subject_valid"(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_expire_locked"(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_revoke_for"(uuid[], text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_membership_revoke_trg"() FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_user_revoke_trg"() FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_request_create"(uuid, uuid, uuid, uuid, uuid, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_request_approve"(uuid, uuid, uuid, uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_request_reject"(uuid, uuid, uuid, uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_request_cancel"(uuid, uuid, uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_assignment_revoke"(uuid, uuid, uuid, uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "billing"."fin_gov_expire_due"(integer) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION "billing"."fin_gov_request_create"(uuid, uuid, uuid, uuid, uuid, text, text, text, text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."fin_gov_request_approve"(uuid, uuid, uuid, uuid, uuid, text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."fin_gov_request_reject"(uuid, uuid, uuid, uuid, uuid, text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."fin_gov_request_cancel"(uuid, uuid, uuid, uuid, uuid) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."fin_gov_assignment_revoke"(uuid, uuid, uuid, uuid, uuid, text) TO telvyn_finance;
GRANT EXECUTE ON FUNCTION "billing"."fin_gov_expire_due"(integer) TO telvyn_finance;

RESET ROLE;

-- Fail closed if any governance function is still executable beyond its owner
-- and (for the six entry points) telvyn_finance.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
     WHERE n.nspname = 'billing' AND pg_get_userbyid(p.proowner) = 'telvyn_fin_gov'
       AND a.privilege_type = 'EXECUTE'
       AND NOT (a.grantee = p.proowner
                OR (a.grantee = 'telvyn_finance'::regrole
                    AND p.proname IN ('fin_gov_request_create', 'fin_gov_request_approve', 'fin_gov_request_reject',
                                      'fin_gov_request_cancel', 'fin_gov_assignment_revoke', 'fin_gov_expire_due')))) THEN
    RAISE EXCEPTION 'a telvyn_fin_gov function is still executable beyond its allow-list';
  END IF;
END
$$;
