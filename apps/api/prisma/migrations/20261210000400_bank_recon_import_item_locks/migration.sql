-- =============================================================================
-- Phase 13-3F / WS-A - RECON-LOCK-001 (part 1 of 2): item locks for stored bank
-- transactions touched by a statement import (ADR-0028 R4 / R11; 13-3E review L4 part).
--
-- billing.bank_recon_import opens IDENTITY_CONFLICT exceptions on bank transactions stored
-- by earlier imports ('id:<uuid>' conflicts) without taking their 'bank:<id>' item lock,
-- which every other writer of those rows takes (exception open / propose / decide, match
-- propose / decide, reopen propose / decide). Today the exclusive platform governance lock
-- serializes all of them anyway; this makes the import correct on its own, which is the
-- precondition for any narrowing of that lock (part 2, an owner decision - see ADR-0028
-- addendum A12).
--
-- The function is replaced in place (CREATE OR REPLACE keeps its owner telvyn_recon_fn,
-- EXECUTE grants, lock_timeout 2s and search_path). Its body is unchanged except for one
-- bank_recon_lock call before the exceptions are opened. Item keys are sorted by
-- bank_recon_lock and 'account:' < 'bank:', so the lock order stays tenant -> user ->
-- items (sorted). Runs as telvyn_migrator inside the migration window.
-- =============================================================================

DO $$
BEGIN
  IF NOT pg_has_role(current_user, 'telvyn_recon_fn', 'SET') THEN
    RAISE EXCEPTION 'migration window not open - run scripts/db/ledger-migration-pre.sql first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = to_regprocedure('billing.bank_recon_import(uuid,uuid,uuid,text,text,jsonb,bigint,bigint)')
                   AND proowner = 'telvyn_recon_fn'::regrole AND prosrc NOT LIKE '%RECON-LOCK-001%') THEN
    RAISE EXCEPTION 'migration order is broken (20261210000000_recon_owner_role must run first)';
  END IF;
END
$$;

-- CREATE OR REPLACE needs CREATE on the schema as well as ownership (granted for this
-- statement only, as in 20261210000100).
GRANT CREATE ON SCHEMA "billing" TO telvyn_recon_fn;
SET LOCAL ROLE telvyn_recon_fn;

CREATE OR REPLACE FUNCTION billing.bank_recon_import(p_actor_user_id uuid, p_actor_tenant_id uuid, p_receiving_account_id uuid, p_content_sha256 text, p_file_name text, p_rows jsonb, p_bank_opening_micros bigint, p_bank_closing_micros bigint)
 RETURNS TABLE(import_id uuid, row_count integer, new_count integer, duplicate_count integer, conflict_count integer, debit_count integer, exception_count integer, coverage_from date, coverage_to date)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET lock_timeout TO '2s'
AS $function$
#variable_conflict use_column
DECLARE
  a public."BankReceivingAccount"%ROWTYPE;
  r record;
  v_import uuid := uuidv7();
  v_rows integer;
  v_new integer := 0;
  v_dup integer := 0;
  v_conflict integer := 0;
  v_debit integer := 0;
  v_exc integer := 0;
  v_from date;
  v_to date;
  v_scale bigint;
  v_txn text; v_acct text; v_ref text; v_book text; v_value text; v_cur text; v_dir text; v_amt text; v_desc text;
  v_book_d date; v_value_d date; v_micros bigint;
  v_id uuid;
  v_exc_id uuid;
  v_other uuid;
  v_ns integer[];
  v_keys text[];
  v_digests text[];
  v_conflicts text[];
  v_dup_evidence boolean[];
  i integer;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_tenant_id IS NULL OR p_receiving_account_id IS NULL
     OR p_content_sha256 IS NULL OR p_content_sha256 !~ '^[0-9a-f]{64}$'
     OR p_file_name IS NULL OR p_file_name !~ '^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$'
     OR p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array'
     OR (p_bank_opening_micros IS NOT NULL AND abs(p_bank_opening_micros) > 1000000000000000)
     OR (p_bank_closing_micros IS NOT NULL AND abs(p_bank_closing_micros) > 1000000000000000) THEN
    RAISE EXCEPTION 'invalid statement import' USING ERRCODE = 'RC004';
  END IF;
  v_rows := jsonb_array_length(p_rows);
  IF v_rows < 1 OR v_rows > 2000 THEN
    RAISE EXCEPTION 'a statement holds 1 to 2000 rows' USING ERRCODE = 'RC030';
  END IF;
  PERFORM "billing"."bank_recon_lock"(ARRAY[p_actor_tenant_id], ARRAY[p_actor_user_id],
                                      ARRAY['account:' || p_receiving_account_id::text]);
  PERFORM "billing"."bank_recon_actor_hold"(p_actor_user_id, p_actor_tenant_id, 'billing.recon.import', 'ACTOR');
  SELECT x.* INTO a FROM public."BankReceivingAccount" x WHERE x."id" = p_receiving_account_id;
  IF NOT FOUND OR a."status" <> 'ACTIVE' THEN
    RAISE EXCEPTION 'receiving account not found or not ACTIVE' USING ERRCODE = 'RC005';
  END IF;
  IF EXISTS (SELECT 1 FROM public."BankStatementImport" i
              WHERE i."receivingAccountId" = a."id" AND i."contentSha256" = p_content_sha256) THEN
    RAISE EXCEPTION 'this file was already imported for this receiving account' USING ERRCODE = 'RC031';
  END IF;
  v_scale := (power(10::numeric, 6 - "billing"."currency_minor_digits"(a."currency")))::bigint;

  -- Pass 1: validate every row and the coverage period before writing anything.
  FOR r IN SELECT e.value AS row, e.ordinality::integer AS n FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS e LOOP
    IF jsonb_typeof(r.row) <> 'object'
       OR EXISTS (SELECT 1 FROM jsonb_object_keys(r.row) k
                   WHERE k NOT IN ('bankTransactionId', 'accountIdentifier', 'bankReference', 'bookingDate', 'valueDate',
                                   'currency', 'direction', 'amountMicros', 'description')) THEN
      RAISE EXCEPTION 'row %: unexpected shape', r.n USING ERRCODE = 'RC030';
    END IF;
    v_txn := r.row ->> 'bankTransactionId'; v_acct := r.row ->> 'accountIdentifier'; v_ref := r.row ->> 'bankReference';
    v_book := r.row ->> 'bookingDate'; v_value := r.row ->> 'valueDate'; v_cur := r.row ->> 'currency';
    v_dir := r.row ->> 'direction'; v_amt := r.row ->> 'amountMicros'; v_desc := r.row ->> 'description';
    IF (v_txn IS NOT NULL AND v_txn !~ '^[A-Za-z0-9._:/-]{1,64}$')
       OR v_acct IS NULL OR v_acct !~ '^[A-Z0-9]{8,34}$'
       OR NOT "billing"."bank_recon_safe_text"(v_ref, 140) OR "billing"."bank_recon_normalize"(v_ref) = ''
       OR v_book IS NULL OR v_book !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       OR v_value IS NULL OR v_value !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       OR v_dir IS NULL OR v_dir NOT IN ('CREDIT', 'DEBIT')
       OR v_amt IS NULL OR v_amt !~ '^[1-9][0-9]{0,15}$'
       OR (v_desc IS NOT NULL AND NOT "billing"."bank_recon_safe_text"(v_desc, 140)) THEN
      RAISE EXCEPTION 'row %: invalid field', r.n USING ERRCODE = 'RC030';
    END IF;
    BEGIN
      v_book_d := v_book::date;
      v_value_d := v_value::date;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'row %: invalid date', r.n USING ERRCODE = 'RC030';
    END;
    IF to_char(v_book_d, 'YYYY-MM-DD') <> v_book OR to_char(v_value_d, 'YYYY-MM-DD') <> v_value
       OR v_book_d < DATE '2000-01-01' OR v_value_d < DATE '2000-01-01'
       OR v_book_d > current_date OR v_value_d > current_date THEN
      RAISE EXCEPTION 'row %: date out of range', r.n USING ERRCODE = 'RC030';
    END IF;
    v_micros := v_amt::bigint;
    IF v_micros > 1000000000000000 OR v_micros % v_scale <> 0 THEN
      RAISE EXCEPTION 'row %: amount out of range or finer than the currency', r.n USING ERRCODE = 'RC030';
    END IF;
    IF v_cur IS DISTINCT FROM a."currency"::text
       OR "billing"."bank_recon_fingerprint"(v_acct) <> a."accountFingerprint" THEN
      RAISE EXCEPTION 'row %: the row belongs to another receiving account or currency', r.n USING ERRCODE = 'RC032';
    END IF;
    v_from := least(coalesce(v_from, v_book_d), v_book_d);
    v_to := greatest(coalesce(v_to, v_book_d), v_book_d);
  END LOOP;


  -- Pass 2 (R4): identities, planned set-based in file order before anything is written,
  -- so the immutable import row carries its final counts. Same rules as migration 40:
  --   with a bank transaction id: the first row of an id not yet stored is the base; a
  --   row identical to the base (or to the stored row) is a duplicate; each distinct
  --   different version is recorded once as a conflict against the base (row:<n>) or the
  --   stored row (id:<uuid>), unless that conflicting version is already stored;
  --   without an id: the k-th identical row in the file has identity row:<digest>#k and
  --   is new unless stored; k > 1 is duplicate evidence.
  WITH src AS (
    SELECT e.ordinality::integer AS n, e.value ->> 'bankTransactionId' AS txn, e.value ->> 'direction' AS dir,
           encode(sha256(convert_to("billing"."canonical_json"(jsonb_build_object(
             'bankTransactionId', coalesce(e.value ->> 'bankTransactionId', ''), 'accountFingerprint', a."accountFingerprint",
             'bankReference', e.value ->> 'bankReference', 'bookingDate', e.value ->> 'bookingDate',
             'valueDate', e.value ->> 'valueDate', 'currency', a."currency"::text, 'direction', e.value ->> 'direction',
             'amountMicros', e.value ->> 'amountMicros')), 'UTF8')), 'hex') AS d
      FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS e
  ), with_id AS (
    SELECT s.n, s.txn, s.dir, s.d, ex."id" AS e_id, ex."rowDigest" AS e_d,
           first_value(s.n) OVER (PARTITION BY s.txn ORDER BY s.n) AS base_n,
           first_value(s.d) OVER (PARTITION BY s.txn ORDER BY s.n) AS base_d,
           row_number() OVER (PARTITION BY s.txn, s.d ORDER BY s.n) AS dn
      FROM src s
      LEFT JOIN public."BankTransaction" ex
        ON ex."receivingAccountId" = a."id" AND ex."identityKey" = 'bank:' || s.txn
     WHERE s.txn IS NOT NULL
  ), plan_id AS (
    SELECT w.n, w.dir, w.d,
           CASE WHEN w.e_id IS NULL AND w.n = w.base_n THEN 'bank:' || w.txn
                ELSE 'bank:' || w.txn || '#conflict:' || w.d END AS k,
           CASE WHEN w.e_id IS NULL AND w.n = w.base_n THEN NULL
                WHEN w.e_id IS NOT NULL THEN 'id:' || w.e_id::text
                ELSE 'row:' || w.base_n::text END AS conflict_with,
           false AS dup_evidence
      FROM with_id w
     WHERE (w.e_id IS NULL AND w.n = w.base_n)
        OR (w.dn = 1 AND w.d <> coalesce(w.e_d, w.base_d)
            AND NOT EXISTS (SELECT 1 FROM public."BankTransaction" b
                             WHERE b."receivingAccountId" = a."id" AND b."identityKey" = 'bank:' || w.txn || '#conflict:' || w.d))
  ), no_id AS (
    SELECT s.n, s.dir, s.d, row_number() OVER (PARTITION BY s.d ORDER BY s.n) AS occ
      FROM src s WHERE s.txn IS NULL
  ), plan_row AS (
    SELECT x.n, x.dir, x.d, 'row:' || x.d || '#' || x.occ::text AS k, NULL::text AS conflict_with, x.occ > 1 AS dup_evidence
      FROM no_id x
     WHERE NOT EXISTS (SELECT 1 FROM public."BankTransaction" b
                        WHERE b."receivingAccountId" = a."id" AND b."identityKey" = 'row:' || x.d || '#' || x.occ::text)
  ), plan AS (
    SELECT * FROM plan_id UNION ALL SELECT * FROM plan_row
  )
  SELECT coalesce(array_agg(p.n ORDER BY p.n), '{}'), coalesce(array_agg(p.k ORDER BY p.n), '{}'),
         coalesce(array_agg(p.d ORDER BY p.n), '{}'), coalesce(array_agg(p.conflict_with ORDER BY p.n), '{}'),
         coalesce(array_agg(p.dup_evidence ORDER BY p.n), '{}'),
         count(*)::integer, (count(*) FILTER (WHERE p.dir = 'DEBIT'))::integer,
         (count(*) FILTER (WHERE p.conflict_with IS NOT NULL))::integer
    INTO v_ns, v_keys, v_digests, v_conflicts, v_dup_evidence, v_new, v_debit, v_conflict
    FROM plan p;
  v_dup := v_rows - v_new;

  INSERT INTO public."BankStatementImport"
    ("id", "receivingAccountId", "currency", "contentSha256", "fileName", "rowCount", "newCount", "duplicateCount",
     "conflictCount", "debitCount", "coverageFrom", "coverageTo", "bankOpeningBalanceMicros", "bankClosingBalanceMicros",
     "importedByUserId")
  VALUES (v_import, a."id", a."currency", p_content_sha256, p_file_name, v_rows, v_new, v_dup, v_conflict, v_debit,
          v_from, v_to, p_bank_opening_micros, p_bank_closing_micros, p_actor_user_id);
  PERFORM "billing"."bank_recon_audit"('bank_recon.import', 'billing.recon.import', 'STATEMENT_IMPORTED',
    p_actor_user_id, p_actor_tenant_id, NULL, v_import, NULL, 'IMPORTED',
    jsonb_build_object('importId', v_import::text, 'receivingAccountId', a."id"::text, 'currency', a."currency"::text,
                       'contentSha256', p_content_sha256, 'rowCount', v_rows::text, 'newCount', v_new::text,
                       'duplicateCount', v_dup::text, 'conflictCount', v_conflict::text, 'debitCount', v_debit::text,
                       'coverageFrom', to_char(v_from, 'YYYY-MM-DD'), 'coverageTo', to_char(v_to, 'YYYY-MM-DD')), NULL);

  -- Pass 3: write the planned rows in file order (one statement), then open the
  -- exceptions they need (conflicts and duplicate evidence only).
  INSERT INTO public."BankTransaction"
    ("importId", "receivingAccountId", "currency", "rowNumber", "direction", "amountMicros", "bankTransactionRef",
     "bankReference", "bankReferenceNormalized", "bookingDate", "valueDate", "description", "rowDigest", "identityKey")
  SELECT v_import, a."id", a."currency", u.n, x.r ->> 'direction', (x.r ->> 'amountMicros')::bigint,
         x.r ->> 'bankTransactionId', x.r ->> 'bankReference', "billing"."bank_recon_normalize"(x.r ->> 'bankReference'),
         (x.r ->> 'bookingDate')::date, (x.r ->> 'valueDate')::date, x.r ->> 'description', u.d, u.k
    FROM unnest(v_ns, v_keys, v_digests) WITH ORDINALITY AS u(n, k, d, ord)
    CROSS JOIN LATERAL (SELECT p_rows -> (u.n - 1) AS r) AS x
   ORDER BY u.ord;
  -- RECON-LOCK-001 (13-3F): take the item lock of every stored bank transaction this import
  -- opens an IDENTITY_CONFLICT exception on, exactly like bank_recon_exception_open and the
  -- match / exception / reopen decisions do ('bank:<id>'). Item keys are taken in sorted
  -- order and 'account:' sorts before 'bank:', so the global lock order is unchanged.
  PERFORM "billing"."bank_recon_lock"(NULL::uuid[], NULL::uuid[],
    (SELECT array_agg(DISTINCT 'bank:' || substr(c, 4)) FROM unnest(v_conflicts) AS c WHERE starts_with(c, 'id:')));
  FOR i IN 1 .. coalesce(array_length(v_ns, 1), 0) LOOP
    CONTINUE WHEN v_conflicts[i] IS NULL AND NOT v_dup_evidence[i];
    SELECT b."id" INTO v_id FROM public."BankTransaction" b WHERE b."importId" = v_import AND b."rowNumber" = v_ns[i];
    IF v_conflicts[i] IS NOT NULL THEN
      IF starts_with(v_conflicts[i], 'id:') THEN
        v_other := substr(v_conflicts[i], 4)::uuid;
      ELSE
        SELECT b."id" INTO v_other FROM public."BankTransaction" b
         WHERE b."importId" = v_import AND b."rowNumber" = substr(v_conflicts[i], 5)::integer;
      END IF;
      v_exc_id := "billing"."bank_recon_exception_insert"('IDENTITY_CONFLICT', v_id, NULL, 'IMPORT_DETECTED',
        p_actor_user_id, p_actor_tenant_id, 'billing.recon.import');
      IF v_exc_id IS NOT NULL THEN v_exc := v_exc + 1; END IF;
      v_exc_id := "billing"."bank_recon_exception_insert"('IDENTITY_CONFLICT', v_other, NULL, 'IMPORT_DETECTED',
        p_actor_user_id, p_actor_tenant_id, 'billing.recon.import');
      IF v_exc_id IS NOT NULL THEN v_exc := v_exc + 1; END IF;
    ELSE
      v_exc_id := "billing"."bank_recon_exception_insert"('DUPLICATE_EVIDENCE', v_id, NULL, 'IMPORT_DETECTED',
        p_actor_user_id, p_actor_tenant_id, 'billing.recon.import');
      IF v_exc_id IS NOT NULL THEN v_exc := v_exc + 1; END IF;
    END IF;
  END LOOP;
  RETURN QUERY SELECT v_import, v_rows, v_new, v_dup, v_conflict, v_debit, v_exc, v_from, v_to;
END
$function$;

RESET ROLE;
REVOKE CREATE ON SCHEMA "billing" FROM telvyn_recon_fn;

DO $$
DECLARE v_txt text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc p
                  WHERE p.oid = 'billing.bank_recon_import(uuid,uuid,uuid,text,text,jsonb,bigint,bigint)'::regprocedure
                    AND p.prosecdef AND p.proowner = 'telvyn_recon_fn'::regrole
                    AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig) AND 'lock_timeout=2s' = ANY (p.proconfig)
                    AND p.prosrc LIKE '%RECON-LOCK-001%'
                    AND p.prosrc LIKE '%"billing"."bank_recon_actor_hold"(p_actor_user_id, p_actor_tenant_id, ''billing.recon.import'', ''ACTOR'')%') THEN
    RAISE EXCEPTION 'ASSERT: bank_recon_import must stay a hardened definer of telvyn_recon_fn with the item locks';
  END IF;
  SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee)) INTO v_txt
    FROM pg_proc p, aclexplode(p.proacl) a
   WHERE p.oid = 'billing.bank_recon_import(uuid,uuid,uuid,text,text,jsonb,bigint,bigint)'::regprocedure
     AND a.privilege_type = 'EXECUTE';
  IF v_txt IS DISTINCT FROM 'telvyn_finance,telvyn_recon_fn' THEN
    RAISE EXCEPTION 'ASSERT: bank_recon_import EXECUTE grantees: %', coalesce(v_txt, '<none>');
  END IF;
  IF has_schema_privilege('telvyn_recon_fn', 'billing', 'CREATE') THEN
    RAISE EXCEPTION 'ASSERT: telvyn_recon_fn kept CREATE on schema billing';
  END IF;
END
$$;
