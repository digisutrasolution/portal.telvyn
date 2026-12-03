-- =============================================================================
-- Phase 13-3E security-review fix: segregation of duties between the people who
-- produced the evidence and the people who reconcile it (ADR-0028 R10, addendum A6).
--
-- Found by the 13-3E independent security review: maker-checker only required the match
-- proposer and decider to differ. A platform user who approved a funding that never
-- arrived could import a statement row that matches it exactly and propose the match;
-- an honest checker then sees an EXACT candidate. The reconciliation would hide the
-- missing money - the very thing it exists to catch.
--
-- New rule (RC020 SEPARATION_OF_DUTIES), enforced in the database:
--   * the user who imported the bank transaction's statement, and
--   * the user who requested or decided (approved) the funding request
--   may neither PROPOSE nor CONFIRM a match between them. Rejecting stays open to any
--   eligible checker (it can only keep money unreconciled).
-- bank_recon_match_propose / bank_recon_match_decide are re-created with one added call;
-- everything else (arguments, return types, lock order, actor hold, step-up binding,
-- invariants, audit, ACL) is unchanged (CREATE OR REPLACE by the owner keeps the ACL).
-- Additive: migration 40 stays as applied. Runs as telvyn_migrator inside the migration
-- window (scripts/db/ledger-migration-pre.sql).
-- =============================================================================

DO $$
BEGIN
  IF NOT pg_has_role(current_user, 'telvyn_ledger_fn', 'SET') THEN
    RAISE EXCEPTION 'migration window not open - run scripts/db/ledger-migration-pre.sql first';
  END IF;
  IF to_regprocedure('billing.bank_recon_match_propose(uuid,uuid,uuid,uuid,uuid,uuid,text)') IS NULL OR to_regprocedure('billing.bank_recon_match_decide(uuid,uuid,uuid,uuid,uuid,text,text,text)') IS NULL
     OR to_regprocedure('billing.bank_recon_match_sod(uuid,uuid,uuid)') IS NOT NULL THEN
    RAISE EXCEPTION 'migration order is broken';
  END IF;
END
$$;

GRANT CREATE ON SCHEMA "billing" TO telvyn_ledger_fn;
SET LOCAL ROLE telvyn_ledger_fn;

-- Internal helper (no runtime EXECUTE): refuse an actor who produced the evidence.
CREATE FUNCTION "billing"."bank_recon_match_sod"(p_actor_user_id uuid, p_bank_transaction_id uuid, p_funding_id uuid)
  RETURNS void LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF EXISTS (SELECT 1 FROM public."BankTransaction" b
               JOIN public."BankStatementImport" i ON i."id" = b."importId"
              WHERE b."id" = p_bank_transaction_id AND i."importedByUserId" = p_actor_user_id) THEN
    RAISE EXCEPTION 'the importer of the bank evidence cannot reconcile it' USING ERRCODE = 'RC020';
  END IF;
  IF EXISTS (SELECT 1 FROM public."PrepaidFundingRequest" f
              WHERE f."id" = p_funding_id
                AND (f."requesterUserId" = p_actor_user_id OR f."decidedByUserId" = p_actor_user_id)) THEN
    RAISE EXCEPTION 'the requester or approver of the funding cannot reconcile it' USING ERRCODE = 'RC020';
  END IF;
END
$fn$;
REVOKE ALL ON FUNCTION "billing"."bank_recon_match_sod"(uuid, uuid, uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION "billing"."bank_recon_match_propose"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid,
    p_bank_transaction_id uuid, p_funding_request_id uuid, p_reason_code text)
  RETURNS TABLE (match_id uuid, status text, candidate_class text, requires_review boolean, details_hash text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '2s' AS $fn$
#variable_conflict use_column
DECLARE
  b public."BankTransaction"%ROWTYPE;
  f public."PrepaidFundingRequest"%ROWTYPE;
  v_class text;
  v_txn uuid;
  v_hash text;
  v_id uuid;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_session_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_bank_transaction_id IS NULL OR p_funding_request_id IS NULL
     OR p_reason_code IS NULL OR p_reason_code NOT IN ('EXACT_MATCH', 'REFERENCE_VERIFIED') THEN
    RAISE EXCEPTION 'invalid match proposal' USING ERRCODE = 'RC004';
  END IF;
  PERFORM "billing"."bank_recon_lock"(ARRAY[p_actor_tenant_id], ARRAY[p_actor_user_id],
    ARRAY['bank:' || p_bank_transaction_id::text, 'funding:' || p_funding_request_id::text]);
  PERFORM "billing"."bank_recon_actor_hold"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.propose', 'ACTOR');
  IF NOT "billing"."funding_step_up_ok"(p_step_up_grant_id, p_actor_user_id, p_actor_tenant_id, p_session_id,
       'bank_recon.match.propose',
       jsonb_build_object('bankTransactionId', p_bank_transaction_id::text, 'fundingRequestId', p_funding_request_id::text,
                          'reasonCode', p_reason_code)) THEN
    RAISE EXCEPTION 'a bank_recon.match.propose step-up consumed in this transaction is required' USING ERRCODE = 'RC003';
  END IF;
  IF "billing"."bank_recon_bank_live"(p_bank_transaction_id) OR "billing"."bank_recon_funding_live"(p_funding_request_id) THEN
    RAISE EXCEPTION 'the receipt or the funding is already in a live match' USING ERRCODE = 'RC045';
  END IF;
  v_class := "billing"."bank_recon_classify"(p_bank_transaction_id, p_funding_request_id);
  v_txn := "billing"."bank_recon_match_check"(p_bank_transaction_id, p_funding_request_id, v_class);
  PERFORM "billing"."bank_recon_match_sod"(p_actor_user_id, p_bank_transaction_id, p_funding_request_id);
  IF v_class <> 'EXACT' AND p_reason_code <> 'REFERENCE_VERIFIED' THEN
    RAISE EXCEPTION 'a % candidate needs reason REFERENCE_VERIFIED', v_class USING ERRCODE = 'RC044';
  END IF;
  SELECT * INTO b FROM public."BankTransaction" x WHERE x."id" = p_bank_transaction_id;
  SELECT * INTO f FROM public."PrepaidFundingRequest" x WHERE x."id" = p_funding_request_id;
  v_hash := "billing"."bank_recon_match_binding"(b."id", f."id", v_class);
  INSERT INTO public."ReconciliationMatch"
    ("status", "bankTransactionId", "currency", "receivingAccountId", "fundingRequestId", "ledgerTransactionId", "tenantId",
     "amountMicros", "candidateClass", "requiresReview", "detailsHash", "proposedByUserId", "proposeStepUpGrantId",
     "proposeReasonCode")
  VALUES ('PROPOSED', b."id", b."currency", b."receivingAccountId", f."id", v_txn, f."tenantId", b."amountMicros", v_class,
          v_class <> 'EXACT', v_hash, p_actor_user_id, p_step_up_grant_id, p_reason_code)
  RETURNING "id" INTO v_id;
  PERFORM "billing"."bank_recon_audit"('bank_recon.match.propose', 'billing.recon.propose', p_reason_code,
    p_actor_user_id, p_actor_tenant_id, p_step_up_grant_id, v_id, NULL, 'PROPOSED',
    jsonb_build_object('matchId', v_id::text, 'bankTransactionId', b."id"::text, 'fundingRequestId', f."id"::text,
                       'fundingTenantId', f."tenantId"::text, 'receivingAccountId', b."receivingAccountId"::text,
                       'currency', b."currency"::text, 'amountMicros', b."amountMicros"::text,
                       'candidateClass', v_class, 'detailsHash', v_hash), v_txn);
  RETURN QUERY SELECT v_id, 'PROPOSED'::text, v_class, v_class <> 'EXACT', v_hash;
END
$fn$;

CREATE OR REPLACE FUNCTION "billing"."bank_recon_match_decide"(
    p_actor_user_id uuid, p_actor_tenant_id uuid, p_session_id uuid, p_step_up_grant_id uuid,
    p_match_id uuid, p_decision text, p_reason_code text, p_expected_details_hash text)
  RETURNS TABLE (match_id uuid, status text, ledger_transaction_id uuid, decided_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '2s' AS $fn$
#variable_conflict use_column
DECLARE
  m public."ReconciliationMatch"%ROWTYPE;
  v_ref record;
  v_class text;
  v_to text;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_session_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_match_id IS NULL OR p_decision IS NULL OR p_decision NOT IN ('CONFIRM', 'REJECT')
     OR p_reason_code IS NULL OR p_reason_code !~ '^[A-Z][A-Z0-9_]{2,63}$'
     OR p_expected_details_hash IS NULL OR p_expected_details_hash !~ '^v1:[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid match decision' USING ERRCODE = 'RC004';
  END IF;
  SELECT x."proposedByUserId", x."bankTransactionId", x."fundingRequestId" INTO v_ref
    FROM public."ReconciliationMatch" x WHERE x."id" = p_match_id;
  PERFORM "billing"."bank_recon_lock"(ARRAY[p_actor_tenant_id], ARRAY[p_actor_user_id, v_ref."proposedByUserId"],
    ARRAY['bank:' || v_ref."bankTransactionId"::text, 'funding:' || v_ref."fundingRequestId"::text]);
  PERFORM "billing"."bank_recon_actor_hold"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.approve', 'ACTOR');
  IF NOT "billing"."funding_step_up_ok"(p_step_up_grant_id, p_actor_user_id, p_actor_tenant_id, p_session_id,
       'bank_recon.match.decide',
       jsonb_build_object('matchId', p_match_id::text, 'decision', p_decision, 'reasonCode', p_reason_code,
                          'expectedDetailsHash', p_expected_details_hash)) THEN
    RAISE EXCEPTION 'a bank_recon.match.decide step-up consumed in this transaction is required' USING ERRCODE = 'RC003';
  END IF;
  SELECT x.* INTO m FROM public."ReconciliationMatch" x WHERE x."id" = p_match_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'match not found' USING ERRCODE = 'RC008'; END IF;
  IF m."status" <> 'PROPOSED' THEN RAISE EXCEPTION 'match already decided' USING ERRCODE = 'RC009'; END IF;
  IF m."proposedByUserId" = p_actor_user_id THEN
    RAISE EXCEPTION 'the maker cannot decide their own proposal' USING ERRCODE = 'RC020';
  END IF;
  IF m."detailsHash" <> p_expected_details_hash THEN
    RAISE EXCEPTION 'the reviewed details are stale' USING ERRCODE = 'RC012';
  END IF;
  IF p_decision = 'CONFIRM' THEN
    PERFORM "billing"."bank_recon_actor_hold"(m."proposedByUserId", p_actor_tenant_id, 'billing.recon.propose', 'PROPOSER');
    PERFORM "billing"."bank_recon_match_sod"(p_actor_user_id, m."bankTransactionId", m."fundingRequestId");
    -- Re-verify at execution (R6 / R12): same class family, same binding, ledger intact.
    PERFORM "billing"."bank_recon_match_check"(m."bankTransactionId", m."fundingRequestId", m."candidateClass");
    v_class := "billing"."bank_recon_classify"(m."bankTransactionId", m."fundingRequestId");
    -- A changed class (e.g. EXACT became AMBIGUOUS) means the checker reviewed other evidence.
    IF v_class <> m."candidateClass"
       OR "billing"."bank_recon_verified_posting"(m."fundingRequestId") IS DISTINCT FROM m."ledgerTransactionId"
       OR "billing"."bank_recon_match_binding"(m."bankTransactionId", m."fundingRequestId", m."candidateClass") <> m."detailsHash" THEN
      RAISE EXCEPTION 'the reviewed evidence changed' USING ERRCODE = 'RC012';
    END IF;
    v_to := 'CONFIRMED';
  ELSE
    v_to := 'REJECTED';
  END IF;
  UPDATE public."ReconciliationMatch" x
     SET "status" = v_to, "decidedByUserId" = p_actor_user_id, "decisionStepUpGrantId" = p_step_up_grant_id,
         "decisionReasonCode" = p_reason_code
   WHERE x."id" = m."id";
  PERFORM "billing"."bank_recon_audit"(
    CASE WHEN v_to = 'CONFIRMED' THEN 'bank_recon.match.confirm' ELSE 'bank_recon.match.reject' END,
    'billing.recon.approve', p_reason_code, p_actor_user_id, p_actor_tenant_id, p_step_up_grant_id, m."id",
    'PROPOSED', v_to,
    jsonb_build_object('matchId', m."id"::text, 'bankTransactionId', m."bankTransactionId"::text,
                       'fundingRequestId', m."fundingRequestId"::text, 'fundingTenantId', m."tenantId"::text,
                       'receivingAccountId', m."receivingAccountId"::text, 'currency', m."currency"::text,
                       'amountMicros', m."amountMicros"::text, 'candidateClass', m."candidateClass",
                       'proposedByUserId', m."proposedByUserId"::text, 'detailsHash', m."detailsHash"),
    m."ledgerTransactionId");
  RETURN QUERY SELECT m."id", v_to, m."ledgerTransactionId", now();
END
$fn$;

RESET ROLE;
REVOKE CREATE ON SCHEMA "billing" FROM telvyn_ledger_fn;

DO $$
DECLARE
  v_txt text;
  v_sig text;
BEGIN
  FOREACH v_sig IN ARRAY ARRAY['billing.bank_recon_match_propose(uuid,uuid,uuid,uuid,uuid,uuid,text)', 'billing.bank_recon_match_decide(uuid,uuid,uuid,uuid,uuid,text,text,text)'] LOOP
    SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
      FROM pg_proc p, aclexplode(p.proacl) a
     WHERE p.oid = to_regprocedure(v_sig) AND a.privilege_type = 'EXECUTE';
    IF v_txt IS DISTINCT FROM 'telvyn_finance,telvyn_ledger_fn' THEN
      RAISE EXCEPTION 'ASSERT: % EXECUTE grantees changed: %', v_sig, coalesce(v_txt, '<none>');
    END IF;
    SELECT prosrc INTO v_txt FROM pg_proc WHERE oid = to_regprocedure(v_sig);
    IF v_txt NOT LIKE '%bank_recon_match_sod%' OR v_txt NOT LIKE '%bank_recon_actor_hold%'
       OR v_txt NOT LIKE '%funding_step_up_ok%' THEN
      RAISE EXCEPTION 'ASSERT: % must keep actor hold, step-up and segregation of duties', v_sig;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig) AND p.prosecdef
                     AND pg_get_userbyid(p.proowner) = 'telvyn_ledger_fn'
                     AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig) AND 'lock_timeout=2s' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'ASSERT: % lost its owner or hardening', v_sig;
    END IF;
  END LOOP;
  FOREACH v_sig IN ARRAY ARRAY['telvyn_app', 'telvyn_finance', 'telvyn_authn', 'public'] LOOP
    IF has_function_privilege(v_sig, 'billing.bank_recon_match_sod(uuid,uuid,uuid)'::regprocedure, 'EXECUTE') THEN
      RAISE EXCEPTION 'ASSERT: % must not execute bank_recon_match_sod', v_sig;
    END IF;
  END LOOP;
  IF has_schema_privilege('telvyn_ledger_fn', 'billing', 'CREATE') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_ledger_fn must not keep CREATE on billing';
  END IF;
END
$$;
