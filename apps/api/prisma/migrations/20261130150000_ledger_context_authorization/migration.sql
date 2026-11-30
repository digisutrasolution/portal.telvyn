-- Phase 13-2B S7 — trusted ledger-context authorization (ADR-0022 BA-09,
-- Amendment 8 S7-R1..R9).
--
-- One SECURITY DEFINER function, billing.ledger_context_authorize, the database
-- half of FinancialAuthorizationService.mintLedgerContext. Inside the caller's
-- transaction it re-verifies the claimed actor, the explicit financial
-- permission, the step-up grant consumed in THIS transaction, account scope and
-- lifecycle, then locks the BillingAccount (BA-07 ordered lock primitive, 2 s
-- lock_timeout) and returns the facts the in-process context is bound to: owner
-- tenant, currency, status and the linked ledger accounts in the account
-- currency. It reads and locks; it writes nothing. ledger_post is unchanged.
--
-- No posting operation, no posting permission and no posting-matrix entry is
-- added (BA-11 entries stay open). Honest limit (as in S5/S6/S8): the function
-- re-verifies a CLAIMED actor; it cannot authenticate the caller. A holder of the
-- runtime credential can already call billing.ledger_post directly (13-1 §19).
--
-- SQLSTATEs: LC001 not authorized (actor / permission / MFA / scope);
--            LC002 step-up grant not consumed in this transaction;
--            LC003 invalid arguments;
--            LC004 account unknown or out of scope (identical);
--            LC005 account status not allowed for the operation;
--            LC006 no linked ledger account in the account currency.

CREATE FUNCTION "billing"."ledger_context_authorize"(
    p_actor_user_id      uuid,
    p_actor_tenant_id    uuid,
    p_scope              text,
    p_permission         text,
    p_step_up_purpose    text,
    p_step_up_grant_id   uuid,
    p_billing_account_id uuid,
    p_allowed_statuses   public."BillingAccountStatus"[])
  RETURNS TABLE (billing_account_id uuid, tenant_id uuid, currency public."Currency",
                 mode public."BillingMode", status public."BillingAccountStatus",
                 ledger_account_ids uuid[])
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_type   public."TenantType";
  v_lock   record;
  v_acct   record;
  v_ledger uuid[];
BEGIN
  -- 1. Arguments. Financial keys only (billing.<resource>.<action>); CLOSED is
  --    never an allowed status (BA-06: no postings to a closed account).
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_step_up_grant_id IS NULL
     OR p_billing_account_id IS NULL
     OR p_scope IS NULL OR p_scope NOT IN ('TENANT', 'PLATFORM')
     OR p_permission IS NULL OR p_permission !~ '^billing\.[a-z_]+\.[a-z_]+$'
     OR p_step_up_purpose IS NULL OR p_step_up_purpose !~ '^[a-z][a-z0-9_.]{2,63}$'
     OR p_allowed_statuses IS NULL OR cardinality(p_allowed_statuses) = 0
     OR array_position(p_allowed_statuses, NULL) IS NOT NULL
     OR 'CLOSED'::public."BillingAccountStatus" = ANY (p_allowed_statuses) THEN
    RAISE EXCEPTION 'ledger context: invalid arguments' USING ERRCODE = 'LC003';
  END IF;

  -- 2. Actor: active user with MFA, active membership in an active tenant, and
  --    the EXACT permission key held through an explicit role (no wildcard row
  --    matches — BA-08). The scope must match the actor tenant's type.
  v_type := "billing"."financial_read_actor_scope"(p_actor_user_id, p_actor_tenant_id, p_permission);
  IF v_type IS NULL
     OR (p_scope = 'PLATFORM' AND v_type <> 'PLATFORM')
     OR (p_scope = 'TENANT' AND v_type NOT IN ('CUSTOMER', 'RESELLER')) THEN
    RAISE EXCEPTION 'ledger context: not authorized' USING ERRCODE = 'LC001';
  END IF;

  -- 3. Step-up: the grant belongs to this actor, tenant and purpose and was
  --    consumed by THIS transaction (S5 BP003 pattern).
  PERFORM 1 FROM public."StepUpGrant" g
   WHERE g."id" = p_step_up_grant_id AND g."userId" = p_actor_user_id
     AND g."tenantId" = p_actor_tenant_id AND g."purpose" = p_step_up_purpose
     AND g."consumedAt" = transaction_timestamp();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ledger context: step-up required' USING ERRCODE = 'LC002';
  END IF;

  -- 4. Lock the account (ascending-id primitive, lock_timeout 2 s → 55P03). An
  --    unknown id and another tenant's id (tenant scope) are the same refusal.
  SELECT * INTO v_lock FROM "billing"."billing_account_lock_ordered"(ARRAY[p_billing_account_id]);
  IF NOT FOUND OR (p_scope = 'TENANT' AND v_lock.tenant_id <> p_actor_tenant_id) THEN
    RAISE EXCEPTION 'ledger context: account not found' USING ERRCODE = 'LC004';
  END IF;

  -- 5. Lifecycle, re-read under the lock.
  IF NOT (v_lock.status = ANY (p_allowed_statuses)) THEN
    RAISE EXCEPTION 'ledger context: account status not allowed' USING ERRCODE = 'LC005';
  END IF;

  SELECT b."currency", b."mode" INTO v_acct
    FROM public."BillingAccount" b WHERE b."id" = p_billing_account_id;

  -- 6. The ledger accounts the context may touch: linked to this account and in
  --    its currency (BA-04 / BA-10).
  SELECT array_agg(l."id" ORDER BY l."id") INTO v_ledger
    FROM public."LedgerAccount" l
   WHERE l."billingAccountId" = p_billing_account_id AND l."currency" = v_acct.currency;
  IF v_ledger IS NULL THEN
    RAISE EXCEPTION 'ledger context: no linked ledger account' USING ERRCODE = 'LC006';
  END IF;

  RETURN QUERY SELECT p_billing_account_id, v_lock.tenant_id, v_acct.currency, v_acct.mode, v_lock.status, v_ledger;
END
$fn$;

-- Ownership and ACL (S4 note: grant EXECUTE only after the owner transfer).
-- Resulting ACL (drift-checked): {telvyn_ledger_fn, telvyn_app}.
REVOKE EXECUTE ON FUNCTION "billing"."ledger_context_authorize"(uuid, uuid, text, text, text, uuid, uuid, public."BillingAccountStatus"[]) FROM PUBLIC;
GRANT CREATE ON SCHEMA "billing" TO telvyn_ledger_fn;
ALTER FUNCTION "billing"."ledger_context_authorize"(uuid, uuid, text, text, text, uuid, uuid, public."BillingAccountStatus"[]) OWNER TO telvyn_ledger_fn;
REVOKE CREATE ON SCHEMA "billing" FROM telvyn_ledger_fn;
SET LOCAL ROLE telvyn_ledger_fn;
GRANT EXECUTE ON FUNCTION "billing"."ledger_context_authorize"(uuid, uuid, text, text, text, uuid, uuid, public."BillingAccountStatus"[]) TO telvyn_app;
RESET ROLE;
