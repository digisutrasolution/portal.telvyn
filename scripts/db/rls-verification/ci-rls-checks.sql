-- Step 13 RLS verification lane (VERIFICATION ONLY). Read-only invariants of the applied
-- A1-shaped policy set on the EPHEMERAL ci-rls database (ADR-0030 §2.2, §7.4, §11 A1.2-A1.4).
-- Additive to scripts/db/ledger-drift-check.sql and ci-privilege-check.sql. Both pass unchanged
-- BEFORE the RLS apply. AFTER it, ci-privilege-check.sql passes unchanged, while the unchanged
-- drift check fails by design at its first drift, the TB-R2 allow-list for telvyn_app EXECUTE on
-- telvyn_rls (the A1.7(d) pin an implementation must add); the workflow asserts that failure and
-- then runs a lane-local copy with that one allow-list line added, which passes. RAISEs on any
-- violation; prints
-- CI_RLS_CHECK_OK plus the policy and function checksums.
--
--   psql "$CI_PG_ADMIN_URL" -v ON_ERROR_STOP=1 -f scripts/db/rls-verification/ci-rls-checks.sql
\set ON_ERROR_STOP on

DO $$
DECLARE
  rls_tables constant text[] := ARRAY['SipTrunk','RoutingProfile','LcrPolicy','SpendLimit','VelocityLimit','DestinationRule','SpendReservation','FraudEvent'];
  n integer;
BEGIN
  IF current_database() <> 'telvyn_rls_verify'
     OR current_setting('telvyn.e2e_instance', true) IS DISTINCT FROM 'telvyn-e2e/ci-rls' THEN
    RAISE EXCEPTION 'CI_RLS_CHECK: not the marked ci-rls verification database';
  END IF;
  -- Designated instance (PR #74 follow-up): the server-port rule of ci-rls-mark-instance.sql,
  -- so a marker set by hand on a cluster with another server port is refused as well.
  -- `port` is the server's own port inside its container (the lane service: 5432), whatever
  -- host port publishes it, and is readable by every role (also the migrator login).
  IF current_setting('port') IS DISTINCT FROM '5432' THEN
    RAISE EXCEPTION 'CI_RLS_CHECK: not the designated ci-rls server port';
  END IF;
  -- Cluster dedication (review M-1): see ci-rls-mark-instance.sql.
  IF current_setting('data_directory') IS DISTINCT FROM '/var/lib/postgresql/telvyn-ci-rls-ephemeral' THEN
    RAISE EXCEPTION 'CI_RLS_CHECK: not the dedicated ephemeral ci-rls cluster (data_directory)';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_database
              WHERE datname NOT IN ('postgres', 'template0', 'template1', 'telvyn_rls_verify')) THEN
    RAISE EXCEPTION 'CI_RLS_CHECK: the cluster holds another database (a dedicated ephemeral cluster is required)';
  END IF;

  -- A1.2 / A1.3: every protected table is owned by the NOLOGIN owner with ENABLE + FORCE.
  SELECT count(*) INTO n FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace
   WHERE s.nspname = 'public' AND c.relname = ANY (rls_tables)
     AND pg_get_userbyid(c.relowner) = 'telvyn_schema_owner' AND c.relrowsecurity AND c.relforcerowsecurity;
  IF n <> 8 THEN RAISE EXCEPTION 'CI_RLS_CHECK: % of 8 protected tables are owner-moved + ENABLE + FORCE', n; END IF;
  SELECT count(*) INTO n FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace
   WHERE c.relrowsecurity AND NOT (s.nspname = 'public' AND c.relname = ANY (rls_tables));
  IF n <> 0 THEN RAISE EXCEPTION 'CI_RLS_CHECK: RLS enabled on % relation(s) outside the protected set', n; END IF;

  -- §2.2: no LOGIN role owns a protected table; no LOGIN role but the bootstrap admin bypasses RLS.
  SELECT count(*) INTO n FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
   WHERE c.relname = ANY (rls_tables) AND r.rolcanlogin;
  IF n <> 0 THEN RAISE EXCEPTION 'CI_RLS_CHECK: a LOGIN role owns % protected table(s)', n; END IF;
  SELECT count(*) INTO n FROM pg_roles r
   WHERE r.rolcanlogin AND (r.rolbypassrls OR r.rolsuper)
     AND r.oid <> (SELECT datdba FROM pg_database WHERE datname = current_database());
  IF n <> 0 THEN RAISE EXCEPTION 'CI_RLS_CHECK: % LOGIN role(s) other than the bootstrap admin bypass RLS', n; END IF;

  -- The owner roles are restricted NOLOGIN roles with no member at rest (window closed).
  SELECT count(*) INTO n FROM pg_roles
   WHERE rolname IN ('telvyn_schema_owner', 'telvyn_rls_definer')
     AND NOT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb;
  IF n <> 2 THEN RAISE EXCEPTION 'CI_RLS_CHECK: an owner role is missing or not a restricted NOLOGIN role'; END IF;
  SELECT count(*) INTO n FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
   WHERE g.rolname IN ('telvyn_schema_owner', 'telvyn_rls_definer');
  IF n <> 0 THEN RAISE EXCEPTION 'CI_RLS_CHECK: the owner roles have % member(s) at rest', n; END IF;
  IF has_database_privilege('telvyn_schema_owner', current_database(), 'CREATE')
     OR has_schema_privilege('telvyn_schema_owner', 'public', 'CREATE')
     OR has_schema_privilege('telvyn_rls_definer', 'telvyn_rls', 'CREATE') THEN
    RAISE EXCEPTION 'CI_RLS_CHECK: a deployment-window CREATE grant remains';
  END IF;

  -- A1.2: the table owner owns schema telvyn_rls and its invoker helpers, and NO definer anywhere.
  IF pg_get_userbyid((SELECT nspowner FROM pg_namespace WHERE nspname = 'telvyn_rls')) <> 'telvyn_schema_owner' THEN
    RAISE EXCEPTION 'CI_RLS_CHECK: schema telvyn_rls is not owned by telvyn_schema_owner';
  END IF;
  SELECT count(*) INTO n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
   WHERE s.nspname = 'telvyn_rls' AND p.proname IN ('tenant_id', 'user_id')
     AND NOT p.prosecdef AND pg_get_userbyid(p.proowner) = 'telvyn_schema_owner'
     AND NOT has_function_privilege('public', p.oid, 'EXECUTE');
  IF n <> 2 THEN RAISE EXCEPTION 'CI_RLS_CHECK: context helpers are not 2 owner-held SECURITY INVOKER functions'; END IF;
  SELECT count(*) INTO n FROM pg_proc WHERE prosecdef AND pg_get_userbyid(proowner) = 'telvyn_schema_owner';
  IF n <> 0 THEN RAISE EXCEPTION 'CI_RLS_CHECK: the table owner owns % SECURITY DEFINER function(s)', n; END IF;

  -- Definer readers: SECURITY DEFINER, NOLOGIN owner, pinned search_path, no PUBLIC EXECUTE.
  SELECT count(*) INTO n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
   WHERE s.nspname = 'telvyn_rls' AND p.prosecdef
     AND pg_get_userbyid(p.proowner) = 'telvyn_rls_definer'
     AND p.proconfig @> ARRAY['search_path=pg_catalog, public']
     AND NOT has_function_privilege('public', p.oid, 'EXECUTE');
  IF n <> 4 THEN RAISE EXCEPTION 'CI_RLS_CHECK: expected 4 hardened definer functions, found %', n; END IF;
  IF has_function_privilege('telvyn_app', 'telvyn_rls.is_platform_actor()', 'EXECUTE') THEN
    RAISE EXCEPTION 'CI_RLS_CHECK: telvyn_app can call the internal is_platform_actor() helper';
  END IF;

  -- Policies: 30 for telvyn_app, 16 for telvyn_fixture, 3 SELECT-only definer reads; no ALL policy.
  SELECT count(*) INTO n FROM pg_policies WHERE schemaname = 'public' AND tablename = ANY (rls_tables);
  IF n <> 49 THEN RAISE EXCEPTION 'CI_RLS_CHECK: expected 49 policies, found %', n; END IF;
  SELECT count(*) INTO n FROM pg_policies WHERE schemaname = 'public' AND cmd = 'ALL';
  IF n <> 0 THEN RAISE EXCEPTION 'CI_RLS_CHECK: % ALL-command policy(ies)', n; END IF;
  SELECT count(*) INTO n FROM pg_policies p
   WHERE p.schemaname = 'public' AND p.tablename = ANY (rls_tables)
     AND ('telvyn_app' = ANY (p.roles) OR 'telvyn_fixture' = ANY (p.roles))
     AND NOT (coalesce(p.qual, '') || coalesce(p.with_check, '')) LIKE '%telvyn_rls.tenant_id()%';
  IF n <> 0 THEN RAISE EXCEPTION 'CI_RLS_CHECK: % app/fixture policy(ies) not keyed on telvyn_rls.tenant_id()', n; END IF;
  SELECT count(*) INTO n FROM pg_policies
   WHERE schemaname = 'public' AND tablename = ANY (rls_tables)
     AND roles <> ARRAY['telvyn_app']::name[] AND roles <> ARRAY['telvyn_fixture']::name[] AND roles <> ARRAY['telvyn_rls_definer']::name[];
  IF n <> 0 THEN RAISE EXCEPTION 'CI_RLS_CHECK: % policy(ies) for an unexpected role set', n; END IF;
  SELECT count(*) INTO n FROM pg_policy pol CROSS JOIN LATERAL unnest(pol.polroles) AS r(oid) LEFT JOIN pg_roles ro ON ro.oid = r.oid
   WHERE (pg_get_expr(pol.polqual, pol.polrelid) = 'true' OR pg_get_expr(pol.polwithcheck, pol.polrelid) = 'true')
     AND (r.oid = 0 OR ro.rolcanlogin OR pol.polcmd <> 'r');
  IF n <> 0 THEN RAISE EXCEPTION 'CI_RLS_CHECK: % USING (true) policy(ies) reachable by a LOGIN role, PUBLIC or a write', n; END IF;

  -- Financial trust boundary (ADR-0023): authn / finance hold nothing on the protected set or telvyn_rls.
  SELECT count(*) INTO n
    FROM unnest(rls_tables) AS t(name)
   CROSS JOIN unnest(ARRAY['telvyn_authn', 'telvyn_finance']) AS g(role)
   CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) AS p(priv)
   WHERE has_table_privilege(g.role, format('public.%I', t.name), p.priv)
      OR has_any_column_privilege(g.role, format('public.%I', t.name), 'SELECT')
      OR has_any_column_privilege(g.role, format('public.%I', t.name), 'UPDATE');
  IF n <> 0 THEN RAISE EXCEPTION 'CI_RLS_CHECK: authn/finance hold % grant(s) on protected tables', n; END IF;
  SELECT count(*) INTO n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
   WHERE s.nspname = 'telvyn_rls'
     AND (has_function_privilege('telvyn_authn', p.oid, 'EXECUTE') OR has_function_privilege('telvyn_finance', p.oid, 'EXECUTE'));
  IF n <> 0 THEN RAISE EXCEPTION 'CI_RLS_CHECK: authn/finance can execute % telvyn_rls function(s)', n; END IF;
  -- No finance definer was re-owned or re-pathed by the apply: every billing SECURITY DEFINER
  -- function is still owned by a NOLOGIN role and pins its search_path.
  SELECT count(*) INTO n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace JOIN pg_roles r ON r.oid = p.proowner
   WHERE s.nspname = 'billing' AND p.prosecdef
     AND (r.rolcanlogin OR NOT EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%'));
  IF n <> 0 THEN RAISE EXCEPTION 'CI_RLS_CHECK: % billing definer(s) LOGIN-owned or without a pinned search_path', n; END IF;
END $$;

SELECT 'CI_RLS_CHECK_OK policy_md5=' || md5(string_agg(
         tablename || '|' || policyname || '|' || cmd || '|' || array_to_string(roles, ',') || '|' ||
         coalesce(qual, '') || '|' || coalesce(with_check, ''), E'\n' ORDER BY tablename, policyname))
  FROM pg_policies WHERE schemaname = 'public';
SELECT 'CI_RLS_FUNCTIONS_md5=' || md5(string_agg(p.proname || '|' || pg_get_functiondef(p.oid), E'\n' ORDER BY p.proname))
  FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace WHERE s.nspname = 'telvyn_rls';
SELECT 'billing_definers=' || count(*) FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
 WHERE s.nspname = 'billing' AND p.prosecdef;
